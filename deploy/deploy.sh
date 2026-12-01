#!/bin/bash
set -e

export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# Node comes from nvm; use the newest installed version.
NODE_BIN=$(ls -d /home/kilango/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1)
[ -n "$NODE_BIN" ] && export PATH="$NODE_BIN:$PATH"

REPO=/home/kilango/Git/vatsim-logbook
LOG=/var/log/vatsim/deploy.log

exec >> "$LOG" 2>&1
echo "--- Deploy started at $(date) ---"

cd "$REPO"
git pull origin master

cd "$REPO/frontend"
npm install --silent
npm run build

cd "$REPO"
# -n: fail instead of waiting for a password (needs /etc/sudoers.d/vatsim-deploy)
sudo -n /usr/bin/supervisorctl restart vatsim

echo "--- Deploy finished at $(date) ---"
