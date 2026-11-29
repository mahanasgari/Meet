#!/bin/bash
# Copies yt-guard.sh to every music server (cron entries stay as they are).
set -euo pipefail
cd "$(dirname "$0")"
sh -n yt-guard.sh
for h in bl-de bl-us bl-tr bl-main; do
  scp -q yt-guard.sh "$h:/usr/local/bin/yt-guard.sh.new"
  ssh "$h" 'cp -p /usr/local/bin/yt-guard.sh /usr/local/bin/yt-guard.sh.bak 2>/dev/null; mv /usr/local/bin/yt-guard.sh.new /usr/local/bin/yt-guard.sh && chmod 755 /usr/local/bin/yt-guard.sh && echo "$(hostname): yt-guard updated"'
done
