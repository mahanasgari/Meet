#!/bin/bash
# Run from your PC: nightly backup of Germany's real data (catalog, accounts,
# invites, shared docs) to Telegram + bl-store (Iran, 500 GB, 14 nights);
# nothing kept on Germany's small disk. Retires Istanbul's stale nightly
# push and deletes its 3 old archives from Germany (/root/mp-backups, 3.6 GB;
# copies are in the Telegram backup channel). Starts the first backup now.
# Log: ssh bl-de tail -f /var/log/mp-home-backup.log
set -euo pipefail
cd "$(dirname "$0")"
bash -n mp-home-backup.sh; bash -n mp-store-receive.sh

echo "== bl-store: backup receiver"
scp -q mp-store-receive.sh bl-store:/usr/local/bin/mp-store-receive.sh
scp -q mp-catalog-check.py mp-catalog-check.sh bl-store:/usr/local/lib/
ssh bl-store 'chmod 755 /usr/local/bin/mp-store-receive.sh; mkdir -p /srv/mp-backups; chmod 700 /srv/mp-backups'

echo "== bl-store: nightly catalog backup from the store's own copy (00:30 UTC)"
scp -q ../catalog-store/mp-store-catalog-backup.sh bl-store:/usr/local/bin/mp-store-catalog-backup.sh
ssh bl-store 'chmod 755 /usr/local/bin/mp-store-catalog-backup.sh
  echo "30 0 * * * root /usr/local/bin/mp-store-catalog-backup.sh" > /etc/cron.d/mp-store-catalog-backup
  chmod 644 /etc/cron.d/mp-store-catalog-backup'

echo "== Germany: its own key for bl-store (can only drop backup files)"
ssh bl-de 'test -f /root/.ssh/mp_store_ed25519 || ssh-keygen -q -t ed25519 -N "" -C "germany-backup" -f /root/.ssh/mp_store_ed25519; cat /root/.ssh/mp_store_ed25519.pub' \
  | ssh bl-store 'k=$(cat); grep -qF "$k" /root/.ssh/authorized_keys 2>/dev/null || echo "command=\"/usr/local/bin/mp-store-receive.sh\",restrict,from=\"2.31.7.202\" $k" >> /root/.ssh/authorized_keys; echo "  key allowed"'

echo "== Germany: nightly backup"
scp -q mp-home-backup.sh bl-de:/usr/local/bin/mp-home-backup.sh
ssh bl-de 'set -e
  chmod 755 /usr/local/bin/mp-home-backup.sh
  # 23:30 UTC = 03:00 Tehran, the quietest hour.
  echo "30 23 * * * root /usr/local/bin/mp-home-backup.sh" > /etc/cron.d/mp-home-backup
  chmod 644 /etc/cron.d/mp-home-backup
  rm -f /etc/cron.d/mp-db-telegram
  rm -f /root/mp-backups/mp-home-*.tar.gz
  df -h / | tail -1
  setsid -f /usr/local/bin/mp-home-backup.sh </dev/null >/dev/null 2>&1
  echo "  installed; first backup running (about 15 min)"'

echo "== Istanbul: stale nightly push retired"
ssh bl-main 'crontab -l | sed "s|^0 22 \* \* \* /usr/local/bin/mp-backup.sh|# retired 2026-12-02 (home is Germany): &|" | crontab -
  crontab -l | grep -n "mp-backup" || true'
