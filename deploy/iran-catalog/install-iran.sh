#!/usr/bin/env bash
# The slim catalog copy + Iran catalog (search, moods, trending, suggestions)
# on bl-iran, fed by the Iran store (bl-store). Run from the repo root:
#   bash deploy/iran-catalog/install-iran.sh code    # programs, units, keys, nginx (no copy yet)
#   bash deploy/iran-catalog/install-iran.sh copy    # ship /srv/mp-catalog/slim-build.db and start
# Secrets go server to server and are never shown.
set -euo pipefail
cd "$(dirname "$0")/../.."
SRC=music-bot/src
STORE_FILES="deploy/catalog-store/mp-catalog-store.mjs $SRC/catalog_sync.js $SRC/catalog_counts.js $SRC/search_text.js $SRC/store_push.js $SRC/users_push.js"
CAT_FILES="iran_catalog_main.mjs iran_catalog.js catalog.js blocked_songs.js song_meta.js search_text.js mood_model.js lastfm.js persian.js persian_chart.js lyric_timing.js lyric_votes.js http_common.js client_ip.js invites.js sessions.js google_auth.js smart_search.js catalog_reads.js discover.js mood_songs.js recommend.js steps.js song_related.js rec_neighbors.js rec_signals.js recommend_v2.js server_keys.js"
retry() { for i in 1 2 3 4; do "$@" && return 0; sleep 5; done; return 1; }

code() {
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  mkdir "$tmp/store" "$tmp/cat"
  cp $STORE_FILES "$tmp/store/"
  for f in $CAT_FILES; do cp "$SRC/$f" "$tmp/cat/"; done
  cp deploy/iran-catalog/mp-slim-store.service deploy/iran-catalog/mp-iran-catalog-slim.service "$tmp/"
  # Node 24 (as on bl-store): bl-iran has none and can't reach nodejs.org.
  if ! ssh bl-iran 'test -x /opt/mp-catalog/node'; then
    ssh bl-iran 'mkdir -p /opt/mp-catalog'
    retry scp -3 -q bl-store:/opt/mp-catalog/node bl-iran:/opt/mp-catalog/node
    ssh bl-iran 'chmod 755 /opt/mp-catalog/node; /opt/mp-catalog/node -v'
  fi
  retry scp -q -r "$tmp/store" "$tmp/cat" "$tmp"/*.service bl-iran:/tmp/
  ssh bl-iran 'set -e
    mkdir -p /opt/mp-catalog /opt/mp-iran-catalog /srv/mp-slim/users
    install -m 644 /tmp/store/* /opt/mp-catalog/; install -m 644 /tmp/cat/* /opt/mp-iran-catalog/
    install -m 644 /tmp/mp-slim-store.service /tmp/mp-iran-catalog-slim.service /etc/systemd/system/
    rm -rf /tmp/store /tmp/cat /tmp/mp-slim-store.service /tmp/mp-iran-catalog-slim.service
    # The key the store uses to push here (made once, here).
    [ -s /etc/mp-slim-store.env ] || (umask 077; printf "STORE_PUSH_KEY=%s\n" "$(openssl rand -hex 32)" > /etc/mp-slim-store.env)
    systemctl daemon-reload'
  # Same listener-token secret as everywhere (bl-store has it).
  if ! ssh bl-iran 'test -s /etc/mp-iran-catalog.env'; then
    ssh bl-store 'cat /etc/mp-iran-catalog.env' | ssh bl-iran 'umask 077; cat > /etc/mp-iran-catalog.env'
  fi
  # The store: forward to bl-iran (name in the LAN certificate), trust that certificate.
  ssh bl-iran 'cat /etc/nginx/mp-lan.crt' | ssh bl-store 'cat > /etc/mp-iran-lan.crt'
  ssh bl-iran 'sed -n "s/^STORE_PUSH_KEY=//p" /etc/mp-slim-store.env' | ssh bl-store 'umask 077; k=$(cat); [ -n "$k" ] && printf "FORWARD_KEY=%s\nFORWARD_URL=https://mp-iran-api:9443/_slim\n" "$k" > /etc/mp-catalog-forward.env
    grep -q " mp-iran-api$" /etc/hosts || echo "91.216.159.91 mp-iran-api" >> /etc/hosts
    mkdir -p /etc/systemd/system/mp-catalog-store.service.d
    printf "[Service]\nEnvironmentFile=/etc/mp-catalog-forward.env\nEnvironment=NODE_EXTRA_CA_CERTS=/etc/mp-iran-lan.crt\n" > /etc/systemd/system/mp-catalog-store.service.d/forward.conf
    systemctl daemon-reload'
  echo "code installed; forwarding starts when mp-catalog-store restarts (spools until bl-iran answers)"
}

copy() {
  # bl-store -> bl-iran directly (same data centre), with this PC's ssh agent.
  ssh bl-iran 'systemctl stop mp-iran-catalog-slim mp-slim-store 2>/dev/null || true; rm -f /srv/mp-slim/slim.db*'
  ssh -A bl-store 'scp -q -o StrictHostKeyChecking=accept-new /srv/mp-catalog/slim-build.db root@91.216.159.91:/srv/mp-slim/slim.db'
  # The search index in one go (~8 min for 2.6 M songs); the store's own
  # background pass is gentle and would take about a day.
  scp -q deploy/iran-catalog/fts-fill.mjs bl-iran:/opt/mp-catalog/fts-fill.mjs
  ssh bl-iran 'cd /opt/mp-catalog && nice -n 10 ./node fts-fill.mjs /srv/mp-slim/slim.db | tail -1'
  ssh bl-iran 'set -e; systemctl enable --now mp-slim-store >/dev/null 2>&1; sleep 5; systemctl is-active mp-slim-store
    systemctl enable --now mp-iran-catalog-slim >/dev/null 2>&1; sleep 3; systemctl is-active mp-iran-catalog-slim'
}

"${1:?code|copy}"
