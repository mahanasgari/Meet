#!/bin/sh
# yt-guard: keeps a MiniPlayer music server unblocked by YouTube.
#  - Every run: fetch a test song through the WARP proxy; if YouTube answers
#    "Sign in to confirm you're not a bot", get a fresh Cloudflare WARP
#    address (YouTube blocks per IP) and check again.
#  - Every run: YouTube also answers "Video unavailable" to an address it
#    distrusts (the same songs download from another server). Many of those
#    and no song stored in 10 minutes: a fresh address, checked against one
#    of the refused songs (at most every 30 min).
#  - Once a day: update yt-dlp inside the container.
# Install: /usr/local/bin/yt-guard.sh + cron "*/10 * * * * /usr/local/bin/yt-guard.sh"
# (repo: deploy/yt-guard/, install.sh copies it to every server).
CONTAINER=${YT_GUARD_CONTAINER:-music-bot}
PROXY=${YT_GUARD_PROXY:-socks5h://host.docker.internal:14000}
VIDEO=${YT_GUARD_VIDEO:-https://www.youtube.com/watch?v=jNQXAC9IVRw}
REFUSE_MIN=${YT_GUARD_REFUSE_MIN:-8}
LOG=/var/log/yt-guard.log
STAMP=/var/lib/yt-guard.updated
RSTAMP=/var/lib/yt-guard.rotated
log() { echo "$(date -u +%FT%TZ) $*" >> "$LOG"; }

probe() { # [url] [format]
  docker exec "$CONTAINER" yt-dlp --js-runtimes node --proxy "$PROXY" \
    --no-warnings --no-playlist -f "${2:-bestaudio}" --simulate --print id "${1:-$VIDEO}" 2>&1
}

rotate() {
  warp-cli --accept-tos registration delete >/dev/null 2>&1
  warp-cli --accept-tos registration new >/dev/null 2>&1
  warp-cli --accept-tos mode proxy >/dev/null 2>&1
  warp-cli --accept-tos proxy port 40000 >/dev/null 2>&1
  warp-cli --accept-tos connect >/dev/null 2>&1
  sleep 8
  ip=$(curl -s -m 10 --socks5-hostname 127.0.0.1:40000 https://www.cloudflare.com/cdn-cgi/trace | sed -n 's/^ip=//p')
}

# Daily yt-dlp update (YouTube changes often; old versions get flagged).
if [ ! -f "$STAMP" ] || [ -n "$(find "$STAMP" -mmin +1440 2>/dev/null)" ]; then
  out=$(docker exec -u root "$CONTAINER" yt-dlp -U 2>&1 | tail -1)
  log "update: $out"
  mkdir -p "$(dirname "$STAMP")"; touch "$STAMP"
fi

out=$(probe)
case "$out" in
  *"confirm you"*|*"not a bot"*|*"HTTP Error 429"*)
    log "blocked ($(echo "$out" | tail -1 | cut -c1-80)); rotating WARP"
    for i in 1 2 3; do
      rotate
      out=$(probe)
      case "$out" in
        *"confirm you"*|*"not a bot"*|*"HTTP Error 429"*) log "try $i: $ip still blocked" ;;
        *) log "try $i: unblocked with $ip"; touch "$RSTAMP"; exit 0 ;;
      esac
    done
    log "still blocked after 3 new addresses"
    exit 0
    ;;
  *ERROR*) log "probe error: $(echo "$out" | tail -1 | cut -c1-100)" ;;
esac

# Refused, not blocked: count the last 10 minutes of the archive's work.
logs=$(docker logs --since 10m "$CONTAINER" 2>&1)
refused=$(printf '%s\n' "$logs" | grep -c 'failed: ERROR: \[youtube\] [A-Za-z0-9_-]*: Video unavailable')
stored=$(printf '%s\n' "$logs" | grep -c '\[archive\] stored [A-Za-z0-9_-]\{11\}$')
if [ "$refused" -ge "$REFUSE_MIN" ] && [ "$stored" -eq 0 ]; then
  if [ -f "$RSTAMP" ] && [ -z "$(find "$RSTAMP" -mmin +30 2>/dev/null)" ]; then
    log "refused $refused, stored 0 in 10 min; rotated less than 30 min ago, waiting"
    exit 0
  fi
  vid=$(printf '%s\n' "$logs" | grep -o '\[youtube\] [A-Za-z0-9_-]\{11\}: Video unavailable' | tail -1 | cut -d' ' -f2 | tr -d ':')
  mkdir -p "$(dirname "$RSTAMP")"; touch "$RSTAMP"
  log "refused $refused, stored 0 in 10 min; rotating WARP (test song $vid)"
  for i in 1 2 3; do
    rotate
    out=$(probe "https://www.youtube.com/watch?v=$vid" "bestaudio[ext=m4a]/bestaudio")
    case "$out" in
      *"Video unavailable"*) log "try $i: $ip still refused" ;;
      *ERROR*) log "try $i: $ip error: $(echo "$out" | tail -1 | cut -c1-80)" ;;
      *) log "try $i: $ip gets $vid"; exit 0 ;;
    esac
  done
  log "still refused after 3 new addresses"
fi
