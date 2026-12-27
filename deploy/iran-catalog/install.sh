#!/usr/bin/env bash
# Installs the Iran catalog server on bl-store and points nginx at it.
# Usage (from the repo root): bash deploy/iran-catalog/install.sh
# The token is copied from Germany's container to bl-store without being shown.
set -euo pipefail
cd "$(dirname "$0")/../.."
SRC=music-bot/src
FILES="iran_catalog_main.mjs iran_catalog.js catalog.js blocked_songs.js song_meta.js search_text.js mood_model.js lastfm.js persian.js persian_chart.js lyric_timing.js lyric_votes.js http_common.js client_ip.js invites.js sessions.js google_auth.js smart_search.js catalog_reads.js discover.js mood_songs.js recommend.js steps.js song_related.js rec_neighbors.js rec_signals.js recommend_v2.js server_keys.js"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
for f in $FILES; do cp "$SRC/$f" "$tmp/"; done
cp deploy/iran-catalog/mp-iran-catalog.service deploy/iran-catalog/mp-iran-catalog.nginx.conf "$tmp/"
for i in 1 2 3 4; do scp -q "$tmp"/* bl-store:/tmp/ && break; sleep 5; done
if ! ssh bl-store 'test -s /etc/mp-iran-catalog.env'; then
  ssh bl-de 'docker exec music-bot printenv MUSIC_API_TOKEN' | ssh bl-store 'umask 077; t=$(cat); [ -n "$t" ] && printf "MUSIC_API_TOKEN=%s\n" "$t" > /etc/mp-iran-catalog.env'
fi
ssh bl-store "set -e
  mkdir -p /opt/mp-iran-catalog
  cd /tmp; for f in $FILES; do install -m 644 \$f /opt/mp-iran-catalog/\$f; rm -f \$f; done
  install -m 644 mp-iran-catalog.service /etc/systemd/system/; rm -f mp-iran-catalog.service
  install -m 644 mp-iran-catalog.nginx.conf /etc/nginx/; rm -f mp-iran-catalog.nginx.conf
  chmod 600 /etc/mp-iran-catalog.env
  systemctl daemon-reload; systemctl enable mp-iran-catalog >/dev/null 2>&1; systemctl restart mp-iran-catalog
  sleep 3; systemctl is-active mp-iran-catalog
  curl -s -m 10 http://127.0.0.1:8096/health; echo
  nginx -t && systemctl reload nginx"
