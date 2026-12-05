#!/usr/bin/env bash
# The storage plan (2026-12-05), run from the PC after free-disk-20261205.sh:
#  1. Germany: new version (change history kept 2 days and its file shrinks,
#     WAL files capped at 64 MB, disk alert at 85%), song cache 5 -> 2 GB, and
#     a key for the Iran storage server to fill its song cache.
#  2. Iran storage: that key, songs cached under their video id, the local
#     fill location, and mp-prefill (archived songs, most played first,
#     then Persian, then all; ~250 KB/s on average; stops at 380 GB).
#  3. Every server: hourly trim of the music containers' logs; Germany and
#     Istanbul: their own disk alert on Telegram (85%).
#  4. Nightly backups to Iran storage + Telegram (home-backup/install-store.sh).
# The key goes from Germany to the store through this pipe; never printed or saved here.
set -uo pipefail
cd "$(dirname "$0")/.."
ok() { echo "   $*"; }

echo "== 1. Germany: settings + new version (the first start compacts sync-out.db: a minute or two)"
ssh bl-de 'set -e
  f=/root/music-bot.current.env; umask 077
  grep -q "^PREFILL_KEY=" $f || echo "PREFILL_KEY=$(openssl rand -hex 32)" >> $f
  sed -i "/^ARCHIVE_CACHE_GB=/d" $f; echo "ARCHIVE_CACHE_GB=2" >> $f
  bash /usr/local/bin/update-worker.sh >/dev/null 2>&1 || true
  for i in $(seq 1 40); do curl -sf -m 5 127.0.0.1:4100/health >/dev/null && break; sleep 6; done
  curl -s -m 5 127.0.0.1:4100/health | head -c 200; echo
  ls -la /var/lib/docker/volumes/music_shares/_data/catalog/ | grep -E "sync-out.db$|catalog.db-wal$"
  df -h / | tail -1' 2>&1

echo "== 2. Iran storage: key, nginx, mp-prefill"
ssh bl-de 'sed -n "s/^PREFILL_KEY=//p" /root/music-bot.current.env' \
  | ssh bl-store 'umask 077; read -r k; [ ${#k} -ge 32 ] || { echo "no key from Germany"; exit 1; }
      printf "proxy_set_header X-MP-Prefill \"%s\";\n" "$k" > /etc/nginx/mp-prefill-key.conf; echo "   key in place"' 2>&1
scp -q iran-front/mp-iran.conf bl-store:/etc/nginx/conf.d/mp-iran.conf
scp -q iran-front/mp-prefill.py bl-store:/usr/local/bin/mp-prefill
ssh bl-store 'set -e
  chmod 755 /usr/local/bin/mp-prefill
  nginx -t 2>&1 | tail -1
  systemctl reload nginx
  cat > /etc/systemd/system/mp-prefill.service <<UNIT
[Unit]
Description=MiniPlayer: fill the song cache ahead of listeners
After=nginx.service

[Service]
ExecStart=/usr/bin/python3 -I /usr/local/bin/mp-prefill
User=www-data
StateDirectory=mp-prefill
Restart=always
RestartSec=60
Nice=10
IOSchedulingClass=idle

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable --now mp-prefill >/dev/null 2>&1
  systemctl restart mp-prefill
  sleep 3
  printf "   list: "; curl -s -m 60 "http://127.0.0.1:8090/list?phase=played&limit=2" | head -c 160; echo
  systemctl is-active mp-prefill' 2>&1

echo "== 3. Log trim everywhere; disk alert on Germany and Istanbul"
for h in bl-de bl-main bl-tr bl-us bl-iran bl-store; do
  scp -q host-guard/mp-log-trim.sh $h:/usr/local/bin/mp-log-trim 2>/dev/null &&
  ssh $h 'chmod 755 /usr/local/bin/mp-log-trim
    echo "17 * * * * root /usr/local/bin/mp-log-trim >> /var/log/mp-log-trim.log 2>&1" > /etc/cron.d/mp-log-trim
    /usr/local/bin/mp-log-trim >> /var/log/mp-log-trim.log 2>&1; echo "   $(hostname): log trim on"' 2>&1 ||
  echo "   $h: not reached"
done
ssh bl-main 'test -s /root/home-watch.env' 2>/dev/null ||
  ssh bl-de 'cat /root/home-watch.env' | ssh bl-main 'umask 077; cat > /root/home-watch.env'
for pair in bl-de:Germany bl-main:Istanbul; do
  h=${pair%%:*}; name=${pair#*:}
  scp -q host-guard/mp-disk-watch.sh $h:/usr/local/bin/mp-disk-watch &&
  ssh $h "chmod 755 /usr/local/bin/mp-disk-watch
    echo '*/10 * * * * root /usr/local/bin/mp-disk-watch $name' > /etc/cron.d/mp-disk-watch
    /usr/local/bin/mp-disk-watch $name; echo '   $name: disk alert on'" 2>&1
done

echo "== 4. Nightly backups to Iran storage + Telegram"
bash home-backup/install-store.sh
