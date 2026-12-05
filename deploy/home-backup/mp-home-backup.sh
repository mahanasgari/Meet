#!/bin/bash
# Nightly on Germany (home since 2026-11): the real home data -> private
# Telegram backup channel and bl-store (Iran, 500 GB; keeps 14 nights).
# Nothing stays on Germany's small disk.
#
#   catalog-<stamp>.tar.zst  the song catalog: catalog.db + catalog.db-wal,
#                            read while a read transaction holds them steady
#                            (no full copy on Germany's disk); bl-store
#                            unpacks and checks it
#   data-<stamp>.tar.zst     accounts, users, invites, shared docs, explore,
#                            uploaded-song list + covers,
#                            song links, monitor alerts, usage/metrics
#
# Left out: the song cache (songs are in Telegram already), chords and HD
# thumbnails (rebuilt), app/ and web/ (republished by scripts/release.sh)
# and youtube_cookies.txt (a login secret).
#
# Restore: zstd -dc catalog-*.tar.zst | tar -x  (catalog.db + catalog.db-wal:
#          SQLite replays the WAL on first open; keep both files together)
#          zstd -dc data-*.tar.zst | tar -x
# Writes monitor/backup.json: the panel and the bot alert on a failure or
# when the last backup is over 26 h old.
set -Eeo pipefail
CHANNEL=${MP_BACKUP_TG_CHANNEL:--1004441859458}
C=music-bot
V=/var/lib/docker/volumes/music_shares/_data
W=$V/dbbak                       # = /shares/dbbak inside the container
STORE=root@109.122.251.51          # bl-store: forced command mp-store-receive.sh
STORE_KEY=/root/.ssh/mp_store_ed25519
STATUS=$V/monitor/backup.json
LOG=/var/log/mp-home-backup.log
STAMP=$(date -u +%Y%m%d-%H%M%S)
exec >>"$LOG" 2>&1
BYTES=0
FILES=""
say() { echo "$(date -u '+%F %T') $*"; }

status() { # <true|false> <detail>
  local kept=0
  python3 -I -c 'import json,sys,datetime
ok,b,f,k,d=sys.argv[1:6]
print(json.dumps({"at":datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
  "ok":ok=="true","bytes":int(b),"file":f,"kept":int(k),"detail":d}))' \
    "$1" "$BYTES" "$FILES" "$kept" "$2" > "$STATUS.tmp"
  chown 1000:1000 "$STATUS.tmp"; chmod 644 "$STATUS.tmp"; mv -f "$STATUS.tmp" "$STATUS"
}
fail() { say "FAILED: $*"; status false "$*"; exit 1; }
cleanup() {
  rm -rf "$W"
  docker exec -u 0 "$C" rm -f /app/tg-upload.mjs /app/mp-hold.mjs 2>/dev/null || true
}
trap cleanup EXIT
trap 'fail "step failed (line $LINENO): $BASH_COMMAND"' ERR

say "start $STAMP"
docker inspect -f '{{.State.Running}}' "$C" | grep -q true || fail "music-bot is not running"
# Room for the compressed files only (about a quarter of the catalog).
need=$(( $(stat -c %s "$V/catalog/catalog.db") * 4 / 10 + 1024 * 1024 * 1024 ))
free=$(( $(stat -f -c '%a*%S' "$V" ) ))
[ "$free" -gt "$need" ] || fail "not enough disk: $((free >> 20)) MB free, need $((need >> 20)) MB"

rm -rf "$W"; mkdir -p "$W"; chown 1000:1000 "$W"

# 1. The catalog, without a copy on this disk: a read transaction in the
#    container's own Node holds a snapshot, so WAL frames up to it stay in
#    catalog.db-wal (a checkpoint only writes pages the WAL still has, and the
#    WAL can't restart under a reader). The two files read together replay to
#    that snapshot or later. A frame cut off at the end is ignored by SQLite.
cat > "$W/mp-hold.mjs" <<'JS'
import { DatabaseSync } from "node:sqlite";
const d = new DatabaseSync("/shares/catalog/catalog.db");
d.exec("BEGIN");
const songs = d.prepare("SELECT COUNT(*) n FROM songs").get().n;
const stored = d.prepare("SELECT COUNT(*) n FROM songs WHERE status='stored'").get().n;
console.log(`held songs ${songs} stored ${stored}`);
process.stdin.resume();
process.stdin.on("end", () => { d.exec("COMMIT"); d.close(); process.exit(0); });
JS
docker cp "$W/mp-hold.mjs" "$C:/app/mp-hold.mjs"
rm -f "$W/mp-hold.mjs"
CAT=$W/catalog-$STAMP.tar.zst
coproc HOLD { docker exec -i "$C" node /app/mp-hold.mjs 2>/dev/null; }
read -r -t 120 held <&"${HOLD[0]}" || held=""
case "$held" in held\ *) ;; *) fail "catalog hold did not start: $held" ;; esac
check="quick_check ok ${held#held }"
say "catalog held: ${held#held }"
files=(catalog.db); [ -f "$V/catalog/catalog.db-wal" ] && files+=(catalog.db-wal)
# tar exit 1 = "file changed as we read it" (the WAL grows): expected.
{ tar -C "$V/catalog" --warning=no-file-changed -cf - "${files[@]}" || [ $? -le 1 ]; } \
  | nice ionice -c3 zstd -q -10 -T2 -o "$CAT"
hold_in=${HOLD[1]}; exec {hold_in}>&-
wait "$HOLD_PID" 2>/dev/null || true
docker exec -u 0 "$C" rm -f /app/mp-hold.mjs 2>/dev/null || true

# 2. The small data files that exist.
items=()
for f in accounts users invites.json shares.json shared explore song-links.json usage.json metrics.json reports.jsonl monitor uploads; do
  [ -e "$V/$f" ] && items+=("$f")
done
# uploads/: listeners' song list (uploads.db) and covers; the songs are in Telegram.
tar -C "$V" -cf "$W/data.tar" --exclude='monitor/*.tmp' --exclude='uploads/tmp' "${items[@]}"

# 3. Compress.
DATA=$W/data-$STAMP.tar.zst
nice zstd -q -10 "$W/data.tar" -o "$DATA"
rm -f "$W/data.tar"
chown 1000:1000 "$CAT" "$DATA"
BYTES=$(( $(stat -c %s "$CAT") + $(stat -c %s "$DATA") ))
FILES="$(basename "$CAT") + $(basename "$DATA")"
say "compressed: $FILES ($((BYTES >> 20)) MB)"

# 4. Upload both to the private backup channel (as the store bot, MTProto: up
#    to 2 GB a file; bigger ones go as 1900 MB parts: cat the parts to restore).
#    A failed upload doesn't stop the copy to bl-store; the backup still
#    reports the failure at the end.
docker cp /usr/local/lib/tg-upload.mjs "$C:/app/tg-upload.mjs"
info="${check#quick_check ok }"
TG_ERR=""
tg_send() { # <file> <caption>
  local out
  out=$(docker exec -w /app "$C" node tg-upload.mjs "$CHANNEL" "/shares/dbbak/$(basename "$1")" "$2" 2>&1 \
    | grep -v Experimental | tail -3 | tr '\n' ' ') || true
  say "telegram $(basename "$1"): $out"
  echo "$out" | grep -q 'SENT' || TG_ERR="${TG_ERR}$(basename "$1"): ${out:0:200}; "
}
for f in "$CAT" "$DATA"; do
  sum=$(sha256sum "$f" | cut -c1-16)
  cap="MiniPlayer home backup $STAMP UTC (Germany): $(basename "$f"), $info. zstd; sha256 starts $sum."
  if [ "$(stat -c %s "$f")" -le $((1900 * 1024 * 1024)) ]; then
    tg_send "$f" "$cap"
  else
    split -b 1900M -d -a 2 "$f" "$f.part"
    chown 1000:1000 "$f".part*
    for p in "$f".part*; do
      tg_send "$p" "$cap Part $(basename "$p"): cat the parts in order."
      rm -f "$p"
    done
  fi
done

# 5. To bl-store (keeps 14 nights), then nothing left here.
for f in "$CAT" "$DATA"; do
  out=$(ssh -i "$STORE_KEY" -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 -o ServerAliveInterval=30 -o ServerAliveCountMax=20 \
    "$STORE" "$(basename "$f")" < "$f" 2>&1 | tail -1)
  say "bl-store: $out"
  echo "$out" | grep -q '^stored ' || fail "copy to bl-store of $(basename "$f"): $out"
  # bl-store checks each catalog after answering; this reports last night's.
  case "$out" in *check=FAILED*) fail "last night's catalog check on bl-store: $out" ;; esac
  rm -f "$f"
done

[ -z "$TG_ERR" ] || fail "Telegram upload (bl-store copy is fine): $TG_ERR"
status true ""
say "DONE"
tail -n 300 "$LOG" > "$LOG.tmp" && cat "$LOG.tmp" > "$LOG" && rm -f "$LOG.tmp"
