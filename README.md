# Pont Discord ↔ Roblox — Follower Flex Hangout

Petit serveur Node.js qui relie le serveur Discord au jeu Roblox :

- les salons **publics** du Discord s'affichent dans le jeu (menu Discord du hub) ;
- les nouveaux messages arrivent en direct dans le jeu ;
- les joueurs qui ont **lié leur compte** peuvent écrire depuis le jeu (le message part sur Discord avec leur pseudo et leur avatar Roblox) ;
- liaison : le jeu affiche un code, le joueur tape `/link CODE` sur Discord.

Tout le texte est filtré par Roblox côté jeu (obligatoire). Le jeu ne montre le menu Discord qu'aux joueurs que Roblox autorise (âge / pays).

---

## 1. Créer le bot Discord

1. https://discord.com/developers/applications → **New Application** (nom : par ex. « Flex Bridge »).
2. Onglet **Bot** :
   - **Reset Token** → copier le token (variable `DISCORD_TOKEN`).
   - Activer **Message Content Intent** et **Server Members Intent**.
3. Onglet **OAuth2 → URL Generator** :
   - Scopes : `bot`, `applications.commands`
   - Permissions : `View Channels`, `Send Messages`, `Read Message History`, `Manage Webhooks`
   - Ouvrir l'URL générée et ajouter le bot au serveur.
4. Dans Discord (Paramètres → Avancés → Mode développeur), clic droit sur le serveur → **Copier l'identifiant** (`GUILD_ID`).

## 2. Clé Roblox Open Cloud (fournie par le propriétaire du jeu)

Creator Dashboard → **Open Cloud → API Keys → Create API Key** :
- Accès : **Messaging Service API** → expérience *Follower Flex Hangout* → `universe-messaging-service:publish`
- Adresse IP : `0.0.0.0/0` (ou l'IP de l'hébergeur)
→ variable `ROBLOX_API_KEY`.

## 3. Héberger

Node.js 20 ou plus. Variables d'environnement (voir `.env.example`) :

| Variable | Valeur |
|---|---|
| `DISCORD_TOKEN` | token du bot |
| `GUILD_ID` | identifiant du serveur Discord |
| `ROBLOX_UNIVERSE_ID` | `10781599089` |
| `ROBLOX_API_KEY` | clé Open Cloud (étape 2) |
| `BRIDGE_SECRET` | longue chaîne aléatoire (40+ caractères), à donner au propriétaire du jeu |
| `PORT` | souvent fourni par l'hébergeur |
| `DATA_DIR` | dossier **persistant** (les liaisons y sont gardées dans `links.json`) |

Lancer :
```
npm install
npm start
```
ou avec Docker : `docker build -t flex-bridge . && docker run -d --env-file .env -v flexdata:/app/data -p 3000:3000 flex-bridge`

Le serveur doit être joignable en **HTTPS** depuis Internet (les serveurs Roblox l'appellent).
Test : `https://ton-adresse/health` doit répondre `{"ok":true,"discord":true}`.

**À renvoyer au propriétaire du jeu :** l'adresse HTTPS publique et le `BRIDGE_SECRET`.

## 4. Brancher le jeu (propriétaire du jeu, dans Roblox)

1. `ServerScriptService.DiscordConfig` → mettre l'adresse dans `URL` (sans `/` final).
2. Creator Dashboard → l'expérience → **Secrets** → ajouter `discord_bridge_secret` = le `BRIDGE_SECRET`,
   domaine autorisé = le domaine de l'hébergeur.
   (Pour tester dans Studio : Paramètres du jeu → Sécurité → Secrets, même nom.)
3. Publier la place.

## Routes HTTP (toutes avec l'en-tête `x-bridge-secret`)

| Route | Rôle |
|---|---|
| `GET /health` | état (sans secret) |
| `GET /channels` | salons publics (visibles par @everyone) |
| `GET /messages?channel=ID` | 50 derniers messages d'un salon |
| `POST /send` | `{channel, robloxUserId, robloxName, text}` — message depuis le jeu (compte lié obligatoire) |
| `POST /link/start` | `{robloxUserId, robloxName}` → code à 6 chiffres (10 min) |
| `GET /link/status?robloxUserId=` | compte lié ou non |

Les messages Discord sont poussés au jeu sur le topic MessagingService `DiscordBridge`.
Les mentions (`@everyone`, `@rôle`, `@pseudo`) envoyées depuis le jeu sont désactivées.
