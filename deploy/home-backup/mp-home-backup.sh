#!/bin/bash
# Nightly on Germany (home since 2026-11): the real home data -> private
# Telegram backup channel and bl-store (Iran, 500 GB; keeps 14 nights).
# Nothing big stays on Germany's small disk: the catalog (12 GB, ~3.5 GB
# compressed) is never written here. tar | zstd streams over ssh into
# bl-store's NAME.part (sha256 counted on both ends, then renamed by "commit")
# and, at the same time, is cut into <=1900 MB parts that go to Telegram one
# at a time through a small temp file (deleted after each upload). Needs
# ~2.2 GB free for one part; with less, the catalog skips Telegram (the
# bl-store copy is still made) and backup.json says so.
#
#   mp-home-backup.sh --dry-run   checks only (disk, container, bl-store ssh
#                                 + free space, plan); writes nothing, no status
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
DRY=0; [ "${1:-}" = "--dry-run" ] && DRY=1
CHANNEL=${MP_BACKUP_TG_CHANNEL:--1004441859458}
PART_MB=1900
NEED_PART=$(( 2200 * 1024 * 1024 ))   # one Telegram part + room
MIN_FREE=$(( 300 * 1024 * 1024 ))     # the small data file and the WAL alone
C=music-bot
V=/var/lib/docker/volumes/music_shares/_data
W=$V/dbbak                       # = /shares/dbbak inside the container
STORE=root@109.122.251.51          # bl-store: forced command mp-store-receive.sh
STORE_KEY=/root/.ssh/mp_store_ed25519
STATUS=$V/monitor/backup.json
LOG=/var/log/mp-home-backup.log
STAMP=$(date -u +%Y%m%d-%H%M%S)
[ "$DRY" = 1 ] || exec >>"$LOG" 2>&1
BYTES=0
FILES=""
TG_NOTE=""      # Telegram skipped/partial (recorded in backup.json detail)
TG_STATE=ok
say() { echo "$(date -u '+%F %T') $*"; }

status() { # <true|false> <detail>
  [ "$DRY" = 1 ] && return 0
  python3 -I -c 'import json,sys,datetime
ok,b,f,k,d,t=sys.argv[1:7]
print(json.dumps({"at":datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
  "ok":ok=="true","bytes":int(b),"file":f,"kept":int(k),"detail":d,"telegram":t}))' \
    "$1" "$BYTES" "$FILES" 0 "$2" "$TG_STATE" > "$STATUS.tmp"
  chown 1000:1000 "$STATUS.tmp"; chmod 644 "$STATUS.tmp"; mv -f "$STATUS.tmp" "$STATUS"
}
fail() { say "FAILED: $*"; status false "$*"; exit 1; }
FIFO_DIR=""
cleanup() {
  jobs -p | xargs -r kill 2>/dev/null || true
  [ -z "$FIFO_DIR" ] || rm -rf "$FIFO_DIR"
  [ "$DRY" = 1 ] || rm -rf "$W"
  docker exec -u 0 "$C" rm -f /app/tg-upload.mjs /app/mp-hold.mjs 2>/dev/null || true
}
trap cleanup EXIT
trap 'fail "step failed (line $LINENO): $BASH_COMMAND"' ERR

ssh_store() { # <command> [stdin from caller]
  ssh -i "$STORE_KEY" -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 \
    -o ServerAliveInterval=30 -o ServerAliveCountMax=20 "$STORE" "$@"
}
free_bytes() { echo $(( $(stat -f -c '%a*%S' "$V") )); }

say "start $STAMP$([ "$DRY" = 1 ] && echo " (dry-run)")"
docker inspect -f '{{.State.Running}}' "$C" | grep -q true || fail "music-bot is not running"
free=$(free_bytes)
[ "$free" -gt "$MIN_FREE" ] || fail "not enough disk: $((free >> 20)) MB free, need $((MIN_FREE >> 20)) MB"
TG_CAT=1
if [ "$free" -le "$NEED_PART" ] || [ "${MP_BACKUP_NO_TG:-0}" = 1 ]; then
  TG_CAT=0
  TG_NOTE="catalog not sent to Telegram: only $((free >> 20)) MB free, a part needs $((NEED_PART >> 20)) MB (bl-store copy ok)"
  [ "${MP_BACKUP_NO_TG:-0}" = 1 ] && TG_NOTE="catalog not sent to Telegram (MP_BACKUP_NO_TG=1)"
  TG_STATE=skipped
fi

if [ "$DRY" = 1 ]; then
  say "dry-run: disk free $((free >> 20)) MB; catalog.db $(( $(stat -c %s "$V/catalog/catalog.db") >> 20 )) MB"
  say "dry-run: bl-store: $(ssh_store ping 2>&1 | tail -1)"
  say "dry-run: catalog -> ssh bl-store put + $([ "$TG_CAT" = 1 ] && echo "Telegram in ${PART_MB} MB parts" || echo "NO Telegram ($TG_NOTE)")"
  exit 0
fi

rm -rf "$W"; mkdir -p "$W"; chown 1000:1000 "$W"

# 1. The small data files that exist.
items=()
for f in accounts users invites.json shares.json shared explore song-links.json usage.json metrics.json reports.jsonl monitor uploads; do
  [ -e "$V/$f" ] && items+=("$f")
done
# uploads/: listeners' song list (uploads.db) and covers; the songs are in Telegram.
tar -C "$V" -cf "$W/data.tar" --exclude='monitor/*.tmp' --exclude='uploads/tmp' "${items[@]}"
DATA=$W/data-$STAMP.tar.zst
nice zstd -q -10 "$W/data.tar" -o "$DATA"
rm -f "$W/data.tar"
chown 1000:1000 "$DATA"

# 2. The catalog, never written here: a read transaction in the container's
#    own Node holds a snapshot, so WAL frames up to it stay in
#    catalog.db-wal (a checkpoint only writes pages the WAL still has, and the
#    WAL can't restart under a reader). The two files read together replay to
#    that snapshot or later. A frame cut off at the end is ignored by SQLite.
#    The hold lasts as long as the stream (ssh to Iran + Telegram parts).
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
docker cp /usr/local/lib/tg-upload.mjs "$C:/app/tg-upload.mjs"

TG_ERR=""
tg_send() { # <file> <caption>
  local out
  out=$(docker exec -w /app "$C" node tg-upload.mjs "$CHANNEL" "/shares/dbbak/$(basename "$1")" "$2" 2>&1 \
    | grep -v Experimental | tail -3 | tr '\n' ' ') || true
  say "telegram $(basename "$1"): $out"
  echo "$out" | grep -q 'SENT' || TG_ERR="${TG_ERR}$(basename "$1"): ${out:0:200}; "
}

CATNAME=catalog-$STAMP.tar.zst
coproc HOLD { docker exec -i "$C" node /app/mp-hold.mjs 2>/dev/null; }
read -r -t 120 held <&"${HOLD[0]}" || held=""
case "$held" in held\ *) ;; *) fail "catalog hold did not start: $held" ;; esac
info="${held#held }"
say "catalog held: $info"

FIFO_DIR=$(mktemp -d /run/mp-backup.XXXXXX)
mkfifo "$FIFO_DIR/ssh" "$FIFO_DIR/sum"
# Readers first: ssh to bl-store, and a counter (bytes + sha256 as sent).
ssh_store "put $CATNAME" < "$FIFO_DIR/ssh" > "$FIFO_DIR/put.out" 2>&1 &
SSH_PID=$!
python3 -I -c '
import hashlib,sys
h=hashlib.sha256(); n=0
while True:
    b=sys.stdin.buffer.read(1<<20)
    if not b: break
    h.update(b); n+=len(b)
print(n, h.hexdigest())' < "$FIFO_DIR/sum" > "$FIFO_DIR/sum.out" &
SUM_PID=$!

# Telegram parts: split calls this per part with the part on stdin ($FILE =
# its name). Always drains stdin so the stream to bl-store never stalls on a
# Telegram problem; the part file is deleted right after its upload.
tg_part() {
  local f="$W/$FILE"
  if [ "$(free_bytes)" -le $(( ${PART_MB} * 1024 * 1024 + 256 * 1024 * 1024 )) ]; then
    cat >/dev/null; echo "low-disk $FILE" >> "$FIFO_DIR/tg.skipped"; return 0
  fi
  if ! cat > "$f"; then rm -f "$f"; echo "write-failed $FILE" >> "$FIFO_DIR/tg.skipped"; return 0; fi
  chown 1000:1000 "$f"
  local out
  out=$(docker exec -w /app "$C" node tg-upload.mjs "$CHANNEL" "/shares/dbbak/$FILE" \
    "MiniPlayer home backup $STAMP UTC (Germany): $CATNAME, $info. zstd. Part $FILE: cat the parts in order." 2>&1 \
    | grep -v Experimental | tail -3 | tr '\n' ' ') || true
  say "telegram $FILE: $out" >> "$LOG"
  echo "$out" | grep -q 'SENT' || echo "$FILE: ${out:0:200}" >> "$FIFO_DIR/tg.errors"
  rm -f "$f"
}
export -f tg_part say free_bytes
export W C CHANNEL STAMP CATNAME info FIFO_DIR V PART_MB LOG

files=(catalog.db); [ -f "$V/catalog/catalog.db-wal" ] && files+=(catalog.db-wal)
# split runs --filter with $SHELL; from cron that is /bin/sh (dash), which
# drops bash's exported functions ("tg_part: command not found").
if [ "$TG_CAT" = 1 ]; then SINK=(env SHELL=/bin/bash split -b "${PART_MB}M" -d -a 2 --filter='bash -c tg_part' - "$CATNAME.part")
else SINK=(cat); fi
# tar exit 1 = "file changed as we read it" (the WAL grows): expected.
trap - ERR; set +e
{ tar -C "$V/catalog" --warning=no-file-changed -cf - "${files[@]}"; rc=$?; [ $rc -le 1 ] || exit $rc; } \
  | nice ionice -c3 zstd -q -10 -T2 \
  | tee "$FIFO_DIR/ssh" "$FIFO_DIR/sum" \
  | { "${SINK[@]}" >/dev/null; }
pipe_rc=("${PIPESTATUS[@]}")
set -e; trap 'fail "step failed (line $LINENO): $BASH_COMMAND"' ERR
hold_in=${HOLD[1]}; exec {hold_in}>&-
wait "$HOLD_PID" 2>/dev/null || true
docker exec -u 0 "$C" rm -f /app/mp-hold.mjs 2>/dev/null || true
wait "$SUM_PID" || true
ssh_rc=0; wait "$SSH_PID" || ssh_rc=$?
say "stream done: tar/zstd/tee/sink exit ${pipe_rc[*]}, ssh exit $ssh_rc"
for r in "${pipe_rc[@]}"; do [ "$r" = 0 ] || fail "catalog stream failed (exit codes ${pipe_rc[*]}, ssh $ssh_rc): $(tail -c 200 "$FIFO_DIR/put.out")"; done
[ "$ssh_rc" = 0 ] || fail "ssh to bl-store (put): $(tail -c 200 "$FIFO_DIR/put.out")"

read -r sent_bytes sent_sha < "$FIFO_DIR/sum.out"
put=$(tail -1 "$FIFO_DIR/put.out")
say "bl-store: $put (sent $sent_bytes bytes sha $sent_sha)"
[ "$put" = "put $CATNAME $sent_bytes sha=$sent_sha" ] || fail "bl-store did not receive the catalog intact: '$put' vs sent $sent_bytes $sent_sha"
out=$(ssh_store "commit $CATNAME $sent_bytes $sent_sha" 2>&1 | tail -1)
say "bl-store: $out"
echo "$out" | grep -q '^stored ' || fail "commit on bl-store of $CATNAME: $out"
# bl-store checks each catalog after answering; this reports last night's.
case "$out" in *check=FAILED*) fail "last night's catalog check on bl-store: $out" ;; esac

# Telegram problems with the catalog parts
if [ -s "$FIFO_DIR/tg.skipped" ]; then
  TG_STATE=partial
  TG_NOTE="catalog Telegram parts skipped ($(tr '\n' ' ' < "$FIFO_DIR/tg.skipped")); bl-store copy ok"
fi
[ -s "$FIFO_DIR/tg.errors" ] && TG_ERR="${TG_ERR}$(tr '\n' ' ' < "$FIFO_DIR/tg.errors")"

# 3. The small data file: Telegram, then bl-store (whole file, legacy command).
BYTES=$(( sent_bytes + $(stat -c %s "$DATA") ))
FILES="$CATNAME + $(basename "$DATA")"
say "catalog $((sent_bytes >> 20)) MB, data $(( $(stat -c %s "$DATA") >> 20 )) MB"
sum=$(sha256sum "$DATA" | cut -c1-16)
tg_send "$DATA" "MiniPlayer home backup $STAMP UTC (Germany): $(basename "$DATA"). zstd; sha256 starts $sum."
out=$(ssh_store "$(basename "$DATA")" < "$DATA" 2>&1 | tail -1)
say "bl-store: $out"
echo "$out" | grep -q '^stored ' || fail "copy to bl-store of $(basename "$DATA"): $out"
rm -f "$DATA"

[ -z "$TG_ERR" ] || fail "Telegram upload (bl-store copy is fine): $TG_ERR"
status true "$TG_NOTE"
say "DONE${TG_NOTE:+ ($TG_NOTE)}"
tail -n 300 "$LOG" > "$LOG.tmp" && cat "$LOG.tmp" > "$LOG" && rm -f "$LOG.tmp"
