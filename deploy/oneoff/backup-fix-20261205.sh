#!/usr/bin/env bash
# Germany: new version (keeps no standing catalog snapshot on its small disk),
# the backup script that logs Telegram errors and splits big files, removes
# the 6.1 GB catalog-snapshot.db (a spare copy for new servers; Turkey and the
# US have their own), then runs one backup and waits for its result.
set -uo pipefail
cd "$(dirname "$0")/.."
scp -q home-backup/mp-home-backup.sh bl-de:/usr/local/bin/mp-home-backup.sh
ssh bl-de 'chmod 755 /usr/local/bin/mp-home-backup.sh
  bash /usr/local/bin/update-worker.sh >/dev/null 2>&1 || true
  for i in $(seq 1 30); do curl -sf -m 5 127.0.0.1:4100/health >/dev/null && break; sleep 5; done
  echo "bot: $(curl -s -m 5 127.0.0.1:4100/health | head -c 60)"
  rm -f /var/lib/docker/volumes/music_shares/_data/catalog/catalog-snapshot.db
  df -h / | tail -1
  setsid -f /usr/local/bin/mp-home-backup.sh </dev/null >/dev/null 2>&1
  echo "backup running (about 10 min)..."
  sleep 5
  until tail -1 /var/log/mp-home-backup.log | grep -qE "DONE|FAILED"; do sleep 20; done
  tail -9 /var/log/mp-home-backup.log
  df -h / | tail -1'
ssh bl-store 'ls -la /srv/mp-backups | tail -3'
