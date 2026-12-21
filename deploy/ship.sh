#!/usr/bin/env bash
# Ships the launch API to a server:  bash deploy/ship.sh root@host ~/.ssh/key
# The first run creates the relayer wallet on the server and prints only its address.
set -euo pipefail
HOST="$1"; KEY="$2"
cd "$(dirname "$0")/.."
TS=$(date -u +%Y%m%d%H%M%S)
REL=/opt/openrattle-launcher/releases/$TS
SSH="ssh -i $KEY -o BatchMode=yes $HOST"
$SSH "mkdir -p $REL"
tar -cf - package.json package-lock.json src deploy/openrattle-launcher.service | $SSH "tar -xf - -C $REL"
$SSH "set -e
cd $REL && npm ci --omit=dev --no-audit --no-fund >/dev/null
if [ ! -f /etc/openrattle/launcher.env ]; then
  umask 077
  node -e \"const {generatePrivateKey}=require('viem/accounts');process.stdout.write('LAUNCH_ENABLED=1\nRELAYER_KEY='+generatePrivateKey()+'\n')\" > /etc/openrattle/launcher.env
fi
chmod 600 /etc/openrattle/launcher.env
cp $REL/deploy/openrattle-launcher.service /etc/systemd/system/openrattle-launcher.service
ln -sfn $REL /opt/openrattle-launcher/current
systemctl daemon-reload && systemctl enable -q openrattle-launcher && systemctl restart openrattle-launcher
sleep 2; systemctl is-active openrattle-launcher
echo shipped $REL"
