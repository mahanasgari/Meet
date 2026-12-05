#!/usr/bin/env bash
# Puts the current backup scripts in place (after install-store.sh ran once)
# and runs one backup now (not with --no-run).
set -euo pipefail
cd "$(dirname "$0")"
scp -q mp-store-receive.sh bl-store:/usr/local/bin/mp-store-receive.sh
scp -q mp-catalog-check.py mp-catalog-check.sh bl-store:/usr/local/lib/
ssh bl-store 'chmod 755 /usr/local/bin/mp-store-receive.sh; chmod 644 /usr/local/lib/mp-catalog-check.py; chmod 755 /usr/local/lib/mp-catalog-check.sh'
scp -q mp-home-backup.sh bl-de:/usr/local/bin/mp-home-backup.sh
if [ "${1:-}" = "--no-run" ]; then
  ssh bl-de 'chmod 755 /usr/local/bin/mp-home-backup.sh'; echo "   installed (runs tonight at 23:30 UTC)"; exit 0
fi
ssh bl-de 'chmod 755 /usr/local/bin/mp-home-backup.sh; setsid -f /usr/local/bin/mp-home-backup.sh </dev/null >/dev/null 2>&1; echo "   backup started (about 15 min): ssh bl-de tail /var/log/mp-home-backup.log"'
