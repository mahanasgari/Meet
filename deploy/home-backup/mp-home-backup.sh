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
#                            uploaded-song list + covers, profile photos, friends, support,
#                            song links, monitor alerts, usage/metrics,
#                            payments, signed-in devices,
#                            content reports. Every database in it is one
#                            consistent file (VACUUM INTO, no -wal)
#
# Messages between friends are deleted after 90 days, or when they say so, and
# are in no backup: they are never written into the copy (see LEFT_OUT).
# Left out too: receipt pictures (unless MP_BACKUP_RECEIPTS_MAX_MB is set), the song cache (songs are in Telegram already), chords and HD
# thumbnails (rebuilt), app/ and web/ (republished by scripts/release.sh)
# and youtube_cookies.txt (a login secret).
#
# Restore: zstd -dc catalog-*.tar.zst | tar -x  (catalog.db + catalog.db-wal:
#          SQLite replays the WAL on first open; keep both files together)
#          zstd -dc data-*.tar.zst | tar -x
#          With the server stopped, and without the *.db-wal and *.db-shm files
#          that lay beside the lost databases: they don't belong to the copies.
#          friends.db: nothing else to do by hand. The server sees that it is a
#          copy and tells the apps to keep the messages they have. (Only one
#          made by an older version of this script doesn't say so: set PRAGMA
#          user_version=1 in it.)
# Writes monitor/backup.json: the panel and the bot alert on a failure or
# when the last backup is over 26 h old.
set -Eeo pipefail
DRY=0; [ "${1:-}" = "--dry-run" ] && DRY=1
CHANNEL=${MP_BACKUP_TG_CHANNEL:--1004441859458}
PART_MB=1900
NEED_PART=$(( 2200 * 1024 * 1024 ))   # one Telegram part + room
MIN_FREE=$(( 300 * 1024 * 1024 ))     # the small data file and the WAL alone
# The catalog hold keeps every write the music bot makes in catalog.db-wal
# until the stream ends (~2 h; the bot writes ~2.5 GB/h). On 2026-12-20 that
# filled the disk and stopped the music bot for 38 h. So: no catalog copy
# below CAT_MIN_FREE, and mp-hold.mjs lets go (copy cancelled) below
# HOLD_LOW_MB. The bot matters more than one night's copy: bl-store keeps
# its own live catalog (store push) and 14 nights of copies.
CAT_MIN_FREE=$(( 3 * 1024 * 1024 * 1024 ))
HOLD_LOW_MB=1536
# Receipt pictures (up to 3 MB each, deleted 90 days after the decision) stay
# on home only. With a limit set here they go into the data file up to this
# much, newest first: the file must stay under
# Telegram's 2 GB and fit on Germany's disk. More than that: the rest is
# backed up and the run counts as failed, so the panel says so.
RECEIPTS_MAX_MB=${MP_BACKUP_RECEIPTS_MAX_MB:-0}
CAT_CANCEL=""
CAT_SKIP_OK=0
sent_bytes=0
C=music-bot
V=${MP_BACKUP_SHARES:-/var/lib/docker/volumes/music_shares/_data}
W=$V/dbbak                       # = /shares/dbbak inside the container
STORE=root@109.122.251.51          # bl-store: forced command mp-store-receive.sh
STORE_KEY=/root/.ssh/mp_store_ed25519
STATUS=$V/monitor/backup.json
LOG=${MP_BACKUP_LOG:-/var/log/mp-home-backup.log}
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
if [ "$free" -le $(( NEED_PART + CAT_MIN_FREE )) ] || [ "${MP_BACKUP_NO_TG:-0}" = 1 ]; then
  TG_CAT=0
  TG_NOTE="catalog not sent to Telegram: only $((free >> 20)) MB free, a part needs $((NEED_PART >> 20)) MB plus $((CAT_MIN_FREE >> 20)) MB for the WAL (bl-store copy ok)"
  [ "${MP_BACKUP_NO_TG:-0}" = 1 ] && TG_NOTE="catalog not sent to Telegram (MP_BACKUP_NO_TG=1)"
  TG_STATE=skipped
fi

if [ "$DRY" = 1 ]; then
  say "dry-run: disk free $((free >> 20)) MB; catalog.db $(( $(stat -c %s "$V/catalog/catalog.db") >> 20 )) MB"
  say "dry-run: bl-store: $(ssh_store ping 2>&1 | tail -1)"
  say "dry-run: catalog -> ssh bl-store put + $([ "$TG_CAT" = 1 ] && echo "Telegram in ${PART_MB} MB parts" || echo "NO Telegram ($TG_NOTE)")"
  exit 0
fi

rm -rf "$W"; mkdir -p -m 700 "$W/db"; chown 1000:1000 "$W" "$W/db"

# 1. The small data files that exist.
items=()
for f in accounts users invites.json shares.json shared explore song-links.json usage.json metrics.json reports.jsonl monitor uploads photos friends support pay sessions legal; do
  [ -e "$V/$f" ] && items+=("$f")
done
# uploads/: listeners' song list (uploads.db) and covers; the songs are in Telegram.
# photos/: profile photos; friends/: friend lists and requests; support/: chats.
# shared/: accounts, invites, launch codes, sign-up requests, ended sessions.
# pay/: orders, payments, prices; sessions/: devices; legal/: content reports.
#
# Databases are live (WAL): the container's own Node writes a consistent copy
# of each to dbbak/db (x.dbcopy, x.db in the tar), and tar takes those instead
# of the .db/-wal/-shm files.
dbs=$(docker exec -i "$C" node --input-type=module - "${items[@]}" 2>&1 <<'JS'
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
const root = process.env.MP_SHARES || "/shares";
// Tables that stay empty in the copy (null), or lose some rows (where) or the
// words in a column. version: tells the server where the file comes from
// (FROM_BACKUP in talks.js).
const LEFT_OUT = {
  "friends/friends.db": {
    version: 1,
    tables: { texts: null, text_words: null, talk_log: null, reactions: { where: "kind != 't'" } },
  },
  "legal/reports.db": {
    tables: { content_reports: { details: "CASE type WHEN 'message' THEN '(The words are not in the backup.)' ELSE details END",
      item: "CASE type WHEN 'message' THEN json_remove(item, '$.show') ELSE item END" } },
  },
};
/** Copies [file] table by table: what is left out is not even read. */
function copyWithout(file, out, { version = 0, tables }) {
  const db = new DatabaseSync(out);
  db.exec("PRAGMA busy_timeout=30000; PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF");
  db.prepare("ATTACH ? AS live").run(`${pathToFileURL(file).href}?mode=ro`);
  db.exec("BEGIN");
  const made = db.prepare("SELECT type, name, sql FROM live.sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type != 'table', rowid").all();
  const name = (s) => `"${s.replaceAll('"', '""')}"`;
  const fill = (table, { where = "1", ...columns } = {}) => {
    const all = db.prepare(`PRAGMA live.table_info(${name(table)})`).all().map((c) => columns[c.name] ?? name(c.name));
    db.exec(`INSERT INTO main.${name(table)} SELECT ${all.join(", ")} FROM live.${name(table)} WHERE ${where}`);
  };
  for (const { type, name: table, sql } of made) {
    db.exec(sql);
    if (type === "table" && tables[table] !== null) fill(table, tables[table]);
  }
  if (db.prepare("SELECT 1 FROM live.sqlite_schema WHERE name = 'sqlite_sequence'").get()) {
    db.exec("DELETE FROM main.sqlite_sequence");
    fill("sqlite_sequence"); // a number that was given is not given again
  }
  db.exec(`PRAGMA main.user_version=${version}; COMMIT; DETACH live`);
  const { integrity_check: ok } = db.prepare("PRAGMA integrity_check").get();
  if (ok !== "ok") throw new Error(`${out}: ${ok}`);
  db.close();
}
let n = 0;
for (const item of process.argv.slice(2)) {
  if (!statSync(join(root, item)).isDirectory()) continue;
  for (const f of readdirSync(join(root, item), { recursive: true })) {
    if (!f.endsWith(".db") || !existsSync(join(root, item, f))) continue;
    const out = join(root, "dbbak", "db", item, `${f}copy`);
    mkdirSync(dirname(out), { recursive: true });
    n++;
    const less = LEFT_OUT[join(item, f)];
    if (less) {
      copyWithout(join(root, item, f), out, less);
      continue;
    }
    const db = new DatabaseSync(join(root, item, f), { readOnly: true });
    db.exec(`PRAGMA busy_timeout=30000; VACUUM INTO '${out.replaceAll("'", "''")}'`);
    db.close();
  }
}
console.log(`copied ${n}`);
JS
) || fail "database copy: ${dbs:0:300}"
dbs=$(grep '^copied ' <<<"$dbs") || fail "database copy: no answer"
say "databases: $dbs"

# Receipt pictures after the payments database: every picture it names was
# saved before it. Never more than fits (see RECEIPTS_MAX_MB).
: > "$W/receipts"
RECEIPTS_LEFT=0
if [ "$RECEIPTS_MAX_MB" -gt 0 ] && [ -d "$V/pay-receipts" ]; then
  room=$(( $(free_bytes) - MIN_FREE ))
  max=$(( RECEIPTS_MAX_MB * 1024 * 1024 ))
  [ "$room" -ge "$max" ] || max=$(( room > 0 ? room : 0 ))
  find "$V/pay-receipts" -maxdepth 1 -type f -name 'r_*' ! -name '*.tmp' -printf '%T@ %s pay-receipts/%f\n' | sort -rn > "$W/receipts.all"
  RECEIPTS_LEFT=$(awk -v max="$max" -v out="$W/receipts" '
    { sum += $2; if (sum <= max) print $3 > out; else left++ } END { print left + 0 }' "$W/receipts.all")
  say "receipts: $(wc -l < "$W/receipts") pictures, $RECEIPTS_LEFT left out"
fi

DATA=$W/data-$STAMP.tar.zst
dbdirs=(); for f in "$W"/db/*; do [ -e "$f" ] && dbdirs+=("$(basename "$f")"); done
# tar exit 1 = "file changed/removed as we read it" (listening logs grow): fine.
trap - ERR; set +e
{ tar -C "$V" --warning=no-file-changed -cf - --exclude='monitor/*.tmp' --exclude='uploads/tmp' \
    --exclude='*.db' --exclude='*.db-wal' --exclude='*.db-shm' --exclude='*.db-journal' --transform='s/\.dbcopy$/.db/' \
    "${items[@]}" --files-from="$W/receipts" -C "$W/db" "${dbdirs[@]}"; rc=$?; [ $rc -le 1 ] || exit $rc; } \
  | nice zstd -q -10 -o "$DATA"
data_rc=("${PIPESTATUS[@]}")
set -e; trap 'fail "step failed (line $LINENO): $BASH_COMMAND"' ERR
for r in "${data_rc[@]}"; do [ "$r" = 0 ] || fail "data file: tar/zstd exit ${data_rc[*]}"; done
rm -rf "$W/db" "$W/receipts" "$W/receipts.all"
chown 1000:1000 "$DATA"

# 2. The catalog, never written here: a read transaction in the container's
#    own Node holds a snapshot, so WAL frames up to it stay in
#    catalog.db-wal (a checkpoint only writes pages the WAL still has, and the
#    WAL can't restart under a reader). The two files read together replay to
#    that snapshot or later. A frame cut off at the end is ignored by SQLite.
#    The hold lasts as long as the stream (ssh to Iran + Telegram parts).
docker cp /usr/local/lib/tg-upload.mjs "$C:/app/tg-upload.mjs"
TG_ERR=""
tg_send() { # <file> <caption>
  local out
  out=$(docker exec -w /app "$C" node tg-upload.mjs "$CHANNEL" "/shares/dbbak/$(basename "$1")" "$2" 2>&1 \
    | grep -v Experimental | tail -3 | tr '\n' ' ') || true
  say "telegram $(basename "$1"): $out"
  echo "$out" | grep -q 'SENT' || TG_ERR="${TG_ERR}$(basename "$1"): ${out:0:200}; "
}
# Since 2026-12-22 bl-store backs up the catalog from its own live copy
# (mp-store-catalog-backup.sh, 00:30 UTC) and this reports that result below.
# MP_BACKUP_STREAM_CATALOG=1 streams Germany's catalog as before (needs
# CAT_MIN_FREE; the hold lets go when the disk gets low).
[ "${MP_BACKUP_STREAM_CATALOG:-0}" = 1 ] && [ "${MP_BACKUP_NO_CATALOG:-0}" != 1 ] \
  || { CAT_CANCEL="catalog not streamed from Germany (bl-store backs it up itself)"; CAT_SKIP_OK=1; }
[ -n "$CAT_CANCEL" ] || [ "$free" -gt "$CAT_MIN_FREE" ] || CAT_CANCEL="catalog copy skipped: only $((free >> 20)) MB free, needs $((CAT_MIN_FREE >> 20)) MB for the WAL during the copy (bl-store has the live catalog)"
if [ -z "$CAT_CANCEL" ]; then
rm -f "$W/hold-released"
cat > "$W/mp-hold.mjs" <<'JS'
import { DatabaseSync } from "node:sqlite";
import { statfsSync, writeFileSync } from "node:fs";
const d = new DatabaseSync("/shares/catalog/catalog.db");
d.exec("BEGIN");
// Let go before the growing WAL fills the disk (or after 4 h): the copy is
// cancelled, the music bot keeps running.
const LOW = HOLD_LOW_MB * 1048576, started = Date.now();
setInterval(() => {
  let free = Infinity;
  try { const s = statfsSync("/shares"); free = s.bavail * s.bsize; } catch {}
  const why = free < LOW ? `disk down to ${Math.round(free / 1048576)} MB free`
    : Date.now() - started > 4 * 3600e3 ? "hold over 4 h" : "";
  if (!why) return;
  try { writeFileSync("/shares/dbbak/hold-released", why); } catch {}
  try { d.exec("COMMIT"); d.close(); } catch {}
  process.exit(0);
}, 10000);
const songs = d.prepare("SELECT COUNT(*) n FROM songs").get().n;
const stored = d.prepare("SELECT COUNT(*) n FROM songs WHERE status='stored'").get().n;
console.log(`held songs ${songs} stored ${stored}`);
process.stdin.resume();
process.stdin.on("end", () => { d.exec("COMMIT"); d.close(); process.exit(0); });
JS
sed -i "s/HOLD_LOW_MB/$HOLD_LOW_MB/" "$W/mp-hold.mjs"
docker cp "$W/mp-hold.mjs" "$C:/app/mp-hold.mjs"
rm -f "$W/mp-hold.mjs"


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
# The hold let go (low disk): stop reading, the copy would not be consistent.
( while sleep 5; do
    [ -e "$W/hold-released" ] && { pkill -f "tar -C $V/catalog" || true; break; }
  done ) &
WATCH_PID=$!
# tar exit 1 = "file changed as we read it" (the WAL grows): expected.
trap - ERR; set +e
{ tar -C "$V/catalog" --warning=no-file-changed -cf - "${files[@]}"; rc=$?; [ $rc -le 1 ] || exit $rc; } \
  | nice ionice -c3 zstd -q -10 -T2 \
  | tee "$FIFO_DIR/ssh" "$FIFO_DIR/sum" \
  | { "${SINK[@]}" >/dev/null; }
pipe_rc=("${PIPESTATUS[@]}")
set -e; trap 'fail "step failed (line $LINENO): $BASH_COMMAND"' ERR
# The hold may have let go already (low disk): its coproc is gone then.
if [ -n "${HOLD[1]:-}" ]; then hold_in=${HOLD[1]}; exec {hold_in}>&-; fi
wait "$HOLD_PID" 2>/dev/null || true
kill "$WATCH_PID" 2>/dev/null || true
docker exec -u 0 "$C" rm -f /app/mp-hold.mjs 2>/dev/null || true
wait "$SUM_PID" || true
ssh_rc=0; wait "$SSH_PID" || ssh_rc=$?
say "stream done: tar/zstd/tee/sink exit ${pipe_rc[*]}, ssh exit $ssh_rc"
if [ -e "$W/hold-released" ]; then
  CAT_CANCEL="catalog copy cancelled: $(cat "$W/hold-released") during the copy; music bot kept running (bl-store has the live catalog)"
  TG_STATE=skipped; sent_bytes=0
else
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
fi   # not cancelled during the copy
fi   # catalog copy attempted
[ -z "$CAT_CANCEL" ] || { TG_STATE=skipped; say "$CAT_CANCEL"; }

# 3. The small data file: Telegram, then bl-store (whole file, legacy command).
BYTES=$(( sent_bytes + $(stat -c %s "$DATA") ))
FILES="$([ "$sent_bytes" -gt 0 ] && echo "$CATNAME + ")$(basename "$DATA")"
say "catalog $((sent_bytes >> 20)) MB, data $(( $(stat -c %s "$DATA") >> 20 )) MB"
sum=$(sha256sum "$DATA" | cut -c1-16)
tg_send "$DATA" "MiniPlayer home backup $STAMP UTC (Germany): $(basename "$DATA"). zstd; sha256 starts $sum."
out=$(ssh_store "$(basename "$DATA")" < "$DATA" 2>&1 | tail -1)
say "bl-store: $out"
echo "$out" | grep -q '^stored ' || fail "copy to bl-store of $(basename "$DATA"): $out"
rm -f "$DATA"

[ "$RECEIPTS_LEFT" = 0 ] || fail "$RECEIPTS_LEFT oldest receipt pictures did not fit in the backup (limit $RECEIPTS_MAX_MB MB, or the disk is low); everything else is backed up"
[ -z "$CAT_CANCEL" ] || [ "$CAT_SKIP_OK" = 1 ] || fail "$CAT_CANCEL (data file backed up)"

# 4. The catalog backup bl-store makes itself: missing for 30 h or failed = a
#    failed backup here too (the panel and the bot alert on backup.json).
if [ "$CAT_SKIP_OK" = 1 ]; then
  st=$(ssh_store catalog-status 2>&1 | tail -1) || st=""
  verdict=$(python3 -I -c 'import json,sys,datetime
try:
    j=json.loads(sys.argv[1])
except Exception:
    print("bad no answer from bl-store about its catalog backup: "+sys.argv[1][:120]); sys.exit()
if j.get("none"):
    print("note no catalog backup made on bl-store yet"); sys.exit()
age=(datetime.datetime.now(datetime.timezone.utc)-datetime.datetime.fromisoformat(j["at"].replace("Z","+00:00"))).total_seconds()/3600
if not j.get("ok"):
    print("bad Iran catalog backup failed %.0f h ago: %s" % (age, j.get("detail","")[:160]))
elif age>30:
    print("bad Iran catalog backup is %.0f h old (%s)" % (age, j.get("file","")))
else:
    print("ok catalog backed up on bl-store %.0f h ago: %s, %d MB, %s songs" % (age, j.get("file",""), j.get("bytes",0)>>20, j.get("songs",0)))' "$st")
  say "bl-store catalog: ${verdict#* }"
  case "$verdict" in
    bad\ *) fail "${verdict#bad } (data file backed up)" ;;
    *) TG_NOTE="${verdict#* }" ;;
  esac
fi
[ -z "$TG_ERR" ] || fail "Telegram upload (bl-store copy is fine): $TG_ERR"
status true "${TG_NOTE:-$([ "$CAT_SKIP_OK" = 1 ] && echo "$CAT_CANCEL")}"
say "DONE${TG_NOTE:+ ($TG_NOTE)}"
tail -n 300 "$LOG" > "$LOG.tmp" && cat "$LOG.tmp" > "$LOG" && rm -f "$LOG.tmp"
