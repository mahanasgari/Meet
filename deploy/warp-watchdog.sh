#!/usr/bin/env bash
# WARP watchdog (bl-de, bl-us, bl-tr; systemd timer every 5 min).
#
# The servers reach YouTube through Cloudflare WARP in proxy mode on
# 127.0.0.1:40000 (containers via socat 172.17.0.1:14000). On 2026-12-11
# home's WARP lost its registration after its daemon restarted ("Registration
# Missing due to: Daemon Startup"); the mirrors relay searches to home, so
# search failed everywhere. This checks YouTube through the proxy and, if it
# stays down, registers again when needed and reconnects, in proxy mode only
# (full-tunnel mode would reroute the whole server, SSH included).
set -u
LOG=/var/log/warp-watchdog.log
W="warp-cli --accept-tos"
log() { echo "$(date -u +%FT%TZ) $*" >> "$LOG"; }
ok() {
  curl -s -m 12 -x socks5h://127.0.0.1:40000 -o /dev/null -w '%{http_code}' https://www.youtube.com/ \
    | grep -q '^[23]'
}

ok && exit 0
sleep 20
ok && exit 0 # a passing blip

st=$($W status 2>&1 | tr '\n' ' ')
log "YouTube through WARP failed twice; status: ${st:0:160}"

if echo "$st" | grep -qi "registration missing"; then
  if $W registration new >> "$LOG" 2>&1; then
    log "registered again"
  else
    log "registration failed"
    exit 1
  fi
fi

# Proxy mode only, before any connect.
$W mode proxy >> "$LOG" 2>&1
$W proxy port 40000 >> "$LOG" 2>&1
if ! $W settings 2>/dev/null | grep -q "WarpProxy on port 40000"; then
  log "not in proxy mode on port 40000: not connecting"
  exit 1
fi

$W connect >> "$LOG" 2>&1
for _ in $(seq 1 20); do
  if ok; then
    log "WARP back"
    exit 0
  fi
  sleep 3
done
log "WARP still down after reconnecting"
exit 1
