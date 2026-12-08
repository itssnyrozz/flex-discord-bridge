#!/usr/bin/env bash
# Installation du pont Discord <-> Roblox sur un VPS Ubuntu 22.04 / 24.04 (à lancer en root).
#   bash /opt/flex-bridge/install.sh
# Installe Node.js 20 + Caddy (HTTPS automatique), crée le service systemd "flex-bridge",
# demande les identifiants (token Discord, ID du serveur, clé Roblox) et génère le mot de passe partagé.
set -euo pipefail

APP_DIR=/opt/flex-bridge
DATA_DIR=/var/lib/flex-bridge
cd "$APP_DIR"

if [ "$(id -u)" -ne 0 ]; then echo "Lance ce script en root (sudo bash install.sh)."; exit 1; fi

echo "==> Mise à jour du système"
apt-get update -y
apt-get install -y curl ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https ufw openssl

echo "==> Node.js 20"
if ! command -v node >/dev/null || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi
node -v

echo "==> Caddy (HTTPS)"
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y
  apt-get install -y caddy
fi

echo "==> Dépendances du bot"
npm install --omit=dev

echo "==> Utilisateur système et dossier de données"
id -u flexbridge >/dev/null 2>&1 || useradd --system --home "$DATA_DIR" --shell /usr/sbin/nologin flexbridge
mkdir -p "$DATA_DIR"
chown -R flexbridge:flexbridge "$DATA_DIR"

if [ ! -f "$APP_DIR/.env" ]; then
  echo
  echo "==> Configuration (colle les valeurs puis Entrée)"
  read -rp "Token du bot Discord (DISCORD_TOKEN) : " DISCORD_TOKEN
  read -rp "ID du serveur Discord (GUILD_ID) : " GUILD_ID
  read -rp "Clé API Roblox Open Cloud (ROBLOX_API_KEY) : " ROBLOX_API_KEY
  read -rp "ID de l'univers Roblox [10781599089] : " UNIVERSE
  UNIVERSE=${UNIVERSE:-10781599089}
  BRIDGE_SECRET=$(openssl rand -hex 32)
  cat > "$APP_DIR/.env" <<EOF
DISCORD_TOKEN=$DISCORD_TOKEN
GUILD_ID=$GUILD_ID
ROBLOX_UNIVERSE_ID=$UNIVERSE
ROBLOX_API_KEY=$ROBLOX_API_KEY
BRIDGE_SECRET=$BRIDGE_SECRET
PORT=3000
DATA_DIR=$DATA_DIR
EOF
fi
chown root:flexbridge "$APP_DIR/.env"
chmod 640 "$APP_DIR/.env"

echo "==> Service systemd"
cat > /etc/systemd/system/flex-bridge.service <<EOF
[Unit]
Description=Pont Discord <-> Roblox (Follower Flex)
After=network-online.target
Wants=network-online.target

[Service]
User=flexbridge
WorkingDirectory=$APP_DIR
EnvironmentFile=$APP_DIR/.env
ExecStart=$(command -v node) src/index.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now flex-bridge
systemctl restart flex-bridge

echo "==> HTTPS (adresse gratuite basée sur l'IP)"
IP=$(curl -fsS https://api.ipify.org)
HOST="$(echo "$IP" | tr '.' '-').sslip.io"
cat > /etc/caddy/Caddyfile <<EOF
$HOST {
	reverse_proxy 127.0.0.1:3000
}
EOF
systemctl restart caddy

echo "==> Pare-feu"
ufw allow 22/tcp >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null

sleep 8
echo
echo "=================================================================="
echo " Installation terminée."
echo " Adresse du pont (à mettre dans DiscordConfig.URL) :"
echo "     https://$HOST"
echo " Mot de passe partagé (Secret du jeu 'discord_bridge_secret') :"
echo "     $(grep ^BRIDGE_SECRET "$APP_DIR/.env" | cut -d= -f2)"
echo
echo " Test : curl https://$HOST/health"
curl -fsS "https://$HOST/health" || echo " (le certificat HTTPS peut mettre 1 minute à arriver, refais le test)"
echo
echo " Journal du bot : journalctl -u flex-bridge -f"
echo "=================================================================="
