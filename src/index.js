// Pont Discord <-> Roblox pour Follower Flex Hangout.
//
//  Discord -> jeu : chaque message d'un salon public est poussé aux serveurs du jeu via
//                   Open Cloud MessagingService (topic "DiscordBridge").
//  Jeu -> Discord : le serveur Roblox (déjà filtré par Roblox) appelle POST /send ; le bot poste
//                   avec un webhook au nom et à l'avatar Roblox du joueur.
//  Liaison        : le jeu demande un code (POST /link/start), le joueur tape /link CODE sur Discord.
//
// Toutes les routes HTTP exigent l'en-tête  x-bridge-secret: <BRIDGE_SECRET>.

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  Client, GatewayIntentBits, Partials, ChannelType, PermissionFlagsBits,
  SlashCommandBuilder, Routes, REST, MessageFlags,
} = require("discord.js");

// ------------------------------------------------------------------ Config
function loadEnvFile() {
  const p = path.join(__dirname, "..", ".env");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
loadEnvFile();

const cfg = {
  token: process.env.DISCORD_TOKEN,
  guildId: process.env.GUILD_ID,
  universeId: process.env.ROBLOX_UNIVERSE_ID,
  robloxKey: process.env.ROBLOX_API_KEY,
  secret: process.env.BRIDGE_SECRET,
  port: Number(process.env.PORT || 3000),
  dataDir: process.env.DATA_DIR || path.join(__dirname, "..", "data"),
};
for (const k of ["token", "guildId", "universeId", "robloxKey", "secret"]) {
  if (!cfg[k]) { console.error(`[config] variable manquante : ${k}`); process.exit(1); }
}
if (cfg.secret.length < 24) { console.error("[config] BRIDGE_SECRET trop court (24 caractères minimum)"); process.exit(1); }

const TOPIC = "DiscordBridge";
const HISTORY = 50;          // messages gardés par salon
const MAX_TEXT = 300;        // longueur max envoyée au jeu (MessagingService : 1 Ko par message)
const CODE_TTL = 10 * 60e3;  // validité d'un code de liaison

// ------------------------------------------------------------------ Liaisons (fichier JSON)
fs.mkdirSync(cfg.dataDir, { recursive: true });
const linksFile = path.join(cfg.dataDir, "links.json");
let links = {}; // discordId -> { robloxId, robloxName }
try { links = JSON.parse(fs.readFileSync(linksFile, "utf8")); } catch { links = {}; }
const robloxToDiscord = () => {
  const m = new Map();
  for (const [d, v] of Object.entries(links)) m.set(String(v.robloxId), d);
  return m;
};
let byRoblox = robloxToDiscord();
function saveLinks() {
  fs.writeFileSync(linksFile + ".tmp", JSON.stringify(links, null, 2));
  fs.renameSync(linksFile + ".tmp", linksFile);
  byRoblox = robloxToDiscord();
}
const pendingCodes = new Map(); // code -> { robloxId, robloxName, expires }

// messages postés par le pont : id -> robloxId (pour que le jeu puisse les filtrer au nom du bon joueur)
const bridgeAuthors = new Map();

// ------------------------------------------------------------------ Discord
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
  ],
  partials: [Partials.Channel],
});

let guild = null;

function isPublic(channel) {
  if (!channel || !guild) return false;
  // ALLOWED_CHANNELS (ids séparés par des virgules) : seuls ces salons sont visibles dans le jeu
  const allow = (process.env.ALLOWED_CHANNELS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (allow.length && !allow.includes(channel.id)) return false;
  if (![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)) return false;
  const everyone = guild.roles.everyone;
  return channel.permissionsFor(everyone)?.has(PermissionFlagsBits.ViewChannel) ?? false;
}
function canEveryoneWrite(channel) {
  return channel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.SendMessages) ?? false;
}

function toItem(msg) {
  const linked = links[msg.author.id];
  const viaBridge = bridgeAuthors.get(msg.id);
  const text = (msg.cleanContent || "").replace(/\s+/g, " ").trim()
    || (msg.attachments.size ? "[image]" : msg.embeds.length ? "[intégration]" : "");
  return {
    id: msg.id,
    c: msg.channelId,
    a: (msg.member?.displayName || msg.author.globalName || msg.author.username).slice(0, 32),
    col: msg.member?.displayHexColor && msg.member.displayHexColor !== "#000000" ? msg.member.displayHexColor : null,
    r: viaBridge ? Number(viaBridge) : linked ? Number(linked.robloxId) : null,
    rb: Boolean(viaBridge || msg.webhookId),
    t: text.slice(0, MAX_TEXT),
    ts: Math.floor(msg.createdTimestamp / 1000),
  };
}

const history = new Map(); // channelId -> [item]
async function loadHistory(channel) {
  if (history.has(channel.id)) return history.get(channel.id);
  const fetched = await channel.messages.fetch({ limit: HISTORY });
  const list = [...fetched.values()].filter((m) => !m.system).sort((a, b) => a.createdTimestamp - b.createdTimestamp).map(toItem);
  history.set(channel.id, list);
  return list;
}
function remember(item) {
  const list = history.get(item.c);
  if (!list) return;
  list.push(item);
  while (list.length > HISTORY) list.shift();
}

async function publishToRoblox(payload) {
  const url = `https://apis.roblox.com/messaging-service/v1/universes/${cfg.universeId}/topics/${TOPIC}`;
  let message = JSON.stringify(payload);
  while (Buffer.byteLength(message) > 1000 && payload.t && payload.t.length > 10) {
    payload.t = payload.t.slice(0, Math.floor(payload.t.length * 0.8));
    message = JSON.stringify(payload);
  }
  const res = await fetch(url, {
    method: "POST",
    headers: { "x-api-key": cfg.robloxKey, "content-type": "application/json" },
    body: JSON.stringify({ message }),
  });
  if (!res.ok) console.warn(`[roblox] publish ${res.status} ${await res.text()}`);
}

client.on("messageCreate", async (msg) => {
  if (!guild || msg.guildId !== guild.id || msg.system) return;
  if (!isPublic(msg.channel)) return;
  // petit délai : un message posté par le pont doit d'abord être enregistré dans bridgeAuthors
  if (msg.webhookId) await new Promise((r) => setTimeout(r, 300));
  const item = toItem(msg);
  remember(item);
  publishToRoblox({ k: "msg", ...item }).catch((e) => console.warn("[roblox]", e.message));
});
client.on("messageDelete", (msg) => {
  const list = history.get(msg.channelId);
  if (!list) return;
  const i = list.findIndex((m) => m.id === msg.id);
  if (i >= 0) {
    list.splice(i, 1);
    publishToRoblox({ k: "del", id: msg.id, c: msg.channelId }).catch(() => {});
  }
});
client.on("channelCreate", () => publishToRoblox({ k: "chan" }).catch(() => {}));
client.on("channelUpdate", () => publishToRoblox({ k: "chan" }).catch(() => {}));
client.on("channelDelete", () => publishToRoblox({ k: "chan" }).catch(() => {}));

// ------------------------------------------------------------------ Commandes /link et /unlink
const commands = [
  new SlashCommandBuilder().setName("link").setDescription("Lie ton compte Roblox (code affiché dans le jeu)")
    .addStringOption((o) => o.setName("code").setDescription("Le code à 6 chiffres affiché dans le jeu").setRequired(true)),
  new SlashCommandBuilder().setName("unlink").setDescription("Délie ton compte Roblox"),
].map((c) => c.toJSON());

client.on("interactionCreate", async (it) => {
  if (!it.isChatInputCommand()) return;
  if (it.commandName === "link") {
    const code = it.options.getString("code", true).trim();
    const p = pendingCodes.get(code);
    if (!p || p.expires < Date.now()) {
      return it.reply({ content: "Code invalide ou expiré. Redemande un code dans le jeu (menu Discord).", flags: MessageFlags.Ephemeral });
    }
    pendingCodes.delete(code);
    // un compte Roblox ne peut être lié qu'à un seul Discord
    const previous = byRoblox.get(String(p.robloxId));
    if (previous) delete links[previous];
    links[it.user.id] = { robloxId: p.robloxId, robloxName: p.robloxName, at: Date.now() };
    saveLinks();
    return it.reply({ content: `Compte lié à **${p.robloxName}** sur Roblox. Tu peux écrire depuis le jeu !`, flags: MessageFlags.Ephemeral });
  }
  if (it.commandName === "unlink") {
    if (!links[it.user.id]) return it.reply({ content: "Ton compte n'est lié à aucun compte Roblox.", flags: MessageFlags.Ephemeral });
    delete links[it.user.id];
    saveLinks();
    return it.reply({ content: "Compte délié.", flags: MessageFlags.Ephemeral });
  }
});

client.once("ready", async () => {
  guild = await client.guilds.fetch(cfg.guildId);
  await guild.roles.fetch();
  await guild.channels.fetch();
  const rest = new REST().setToken(cfg.token);
  await rest.put(Routes.applicationGuildCommands(client.user.id, guild.id), { body: commands });
  console.log(`[discord] connecté : ${client.user.tag} sur ${guild.name}`);
});

// ------------------------------------------------------------------ Webhooks (envoi depuis le jeu)
const webhooks = new Map(); // channelId -> webhook
async function webhookFor(channel) {
  if (webhooks.has(channel.id)) return webhooks.get(channel.id);
  const existing = (await channel.fetchWebhooks()).find((w) => w.owner?.id === client.user.id && w.name === "Roblox");
  const hook = existing || (await channel.createWebhook({ name: "Roblox", reason: "Pont Discord <-> Roblox" }));
  webhooks.set(channel.id, hook);
  return hook;
}
const avatarCache = new Map();
async function avatarOf(robloxId) {
  if (avatarCache.has(robloxId)) return avatarCache.get(robloxId);
  try {
    const r = await fetch(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${robloxId}&size=150x150&format=Png`);
    const url = (await r.json()).data?.[0]?.imageUrl || null;
    avatarCache.set(robloxId, url);
    return url;
  } catch { return null; }
}

// ------------------------------------------------------------------ HTTP (appelé par les serveurs Roblox)
function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 10_000) req.destroy(); });
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}
function authorized(req) {
  const got = Buffer.from(String(req.headers["x-bridge-secret"] || ""));
  const want = Buffer.from(cfg.secret);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

const routes = {
  "GET /health": async () => [200, { ok: true, discord: Boolean(guild) }],

  "GET /channels": async () => {
    if (!guild) return [503, { error: "Discord pas encore connecté" }];
    const list = [];
    for (const ch of guild.channels.cache.values()) {
      if (!isPublic(ch)) continue;
      list.push({
        id: ch.id, name: ch.name, cat: ch.parent?.name || "", catPos: ch.parent?.rawPosition ?? -1,
        pos: ch.rawPosition, write: canEveryoneWrite(ch), news: ch.type === ChannelType.GuildAnnouncement,
      });
    }
    list.sort((a, b) => a.catPos - b.catPos || a.pos - b.pos);
    return [200, { guild: guild.name, channels: list }];
  },

  "GET /messages": async (req, url) => {
    if (!guild) return [503, { error: "Discord pas encore connecté" }];
    const ch = guild.channels.cache.get(url.searchParams.get("channel") || "");
    if (!isPublic(ch)) return [404, { error: "Salon introuvable" }];
    return [200, { messages: await loadHistory(ch) }];
  },

  "POST /link/start": async (req) => {
    const b = await readJson(req);
    const robloxId = Number(b.robloxUserId);
    if (!Number.isInteger(robloxId) || robloxId <= 0) return [400, { error: "robloxUserId invalide" }];
    for (const [c, p] of pendingCodes) if (p.robloxId === robloxId || p.expires < Date.now()) pendingCodes.delete(c);
    let code;
    do { code = String(crypto.randomInt(100000, 1000000)); } while (pendingCodes.has(code));
    pendingCodes.set(code, { robloxId, robloxName: String(b.robloxName || "").slice(0, 40), expires: Date.now() + CODE_TTL });
    return [200, { code, expiresIn: CODE_TTL / 1000 }];
  },

  "GET /link/status": async (req, url) => {
    const d = byRoblox.get(String(Number(url.searchParams.get("robloxUserId"))));
    if (!d) return [200, { linked: false }];
    let discordName = null;
    try { discordName = (await client.users.fetch(d)).username; } catch {}
    return [200, { linked: true, discordName }];
  },

  "POST /send": async (req) => {
    if (!guild) return [503, { error: "Discord pas encore connecté" }];
    const b = await readJson(req);
    const robloxId = Number(b.robloxUserId);
    if (!byRoblox.has(String(robloxId))) return [403, { error: "Compte non lié" }];
    const ch = guild.channels.cache.get(String(b.channel || ""));
    if (!isPublic(ch) || !canEveryoneWrite(ch)) return [403, { error: "Salon en lecture seule" }];
    const text = String(b.text || "").replace(/@/g, "@​").trim().slice(0, 300); // pas de @everyone / mentions
    if (!text) return [400, { error: "Message vide" }];
    const hook = await webhookFor(ch);
    const sent = await hook.send({
      content: text,
      username: `${String(b.robloxName || "Joueur").slice(0, 28)} (Roblox)`,
      avatarURL: (await avatarOf(Number(b.avatarUserId) > 0 ? Number(b.avatarUserId) : robloxId)) || undefined,
      allowedMentions: { parse: [] },
    });
    bridgeAuthors.set(sent.id, robloxId);
    if (bridgeAuthors.size > 5000) bridgeAuthors.delete(bridgeAuthors.keys().next().value);
    return [200, { ok: true, id: sent.id }];
  },
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const handler = routes[`${req.method} ${url.pathname}`];
  if (!handler) return send(res, 404, { error: "Route inconnue" });
  if (url.pathname !== "/health" && !authorized(req)) return send(res, 401, { error: "Non autorisé" });
  try {
    const [status, body] = await handler(req, url);
    send(res, status, body);
  } catch (e) {
    console.error(`[http] ${req.method} ${url.pathname}`, e);
    send(res, 500, { error: "Erreur interne" });
  }
}).listen(cfg.port, () => console.log(`[http] en écoute sur le port ${cfg.port}`));

client.login(cfg.token);
