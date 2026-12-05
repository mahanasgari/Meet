#!/usr/bin/env bash
# Song uploads go live: new bot version on Germany (uploads) and the mirrors
# (they forward /uploads to Germany), web fronts let 60 MB uploads through,
# and the backup scripts from today (catalog checked after answering; the
# uploads list in the nightly backup) without running a backup now.
set -uo pipefail
cd "$(dirname "$0")/.."
for h in bl-de bl-tr bl-us; do
  echo "== $h: new version"
  ssh $h 'bash /usr/local/bin/update-worker.sh >/dev/null 2>&1 || true
    for i in $(seq 1 30); do curl -sf -m 5 127.0.0.1:4100/health >/dev/null && break; sleep 5; done
    echo "   $(curl -s -m 5 127.0.0.1:4100/health | head -c 60)"' 2>&1
done
bash oneoff/uploads-nginx-20261205.sh
echo "== backup scripts"
bash home-backup/update.sh --no-run
echo "== check: Germany answers /uploads (expects 401 sign_in)"
curl -s -m 20 https://music.cloudproducts.ir/extractor/uploads | head -c 120; echo
