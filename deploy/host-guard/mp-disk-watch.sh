#!/bin/bash
# Every 10 minutes (cron), from the server itself: tells the admin on
# Telegram when this disk is 85% full, and again when it's back under 80%.
# The music bot's own alert can't fire once a full disk has stopped it
# (Germany and Istanbul, 2026-12-04).
# /root/home-watch.env (mode 600): BOT_TOKEN=..., CHAT_ID=...
set -u
. /root/home-watch.env
NAME=${1:-$(hostname)}
STATE=/var/lib/mp-disk-watch; mkdir -p "$STATE"
read -r pct free <<<"$(df -P / | awk 'NR==2 {gsub("%","",$5); printf "%s %.1f", $5, $4/1048576}')"
send() {
  curl -s -m 20 -o /dev/null "https://api.telegram.org/bot$BOT_TOKEN/sendMessage" \
    --data-urlencode "chat_id=$CHAT_ID" --data-urlencode "text=$1"
}
if [ "$pct" -ge 85 ] && [ ! -f "$STATE/alerted" ]; then
  send "🟠 Disk on $NAME is $pct% full ($free GB left). At 100% the music bot stops."
  touch "$STATE/alerted"
elif [ "$pct" -lt 80 ] && [ -f "$STATE/alerted" ]; then
  send "🟢 Disk on $NAME back to $pct% ($free GB free)."
  rm -f "$STATE/alerted"
fi
