#!/usr/bin/env bash
# On bl-store (Iran, cron 00:30 UTC): the nightly catalog backup, made here
# from the store's own live copy (/srv/mp-catalog/catalog-full.db, kept in
# step with Germany by mp-catalog-store). Since 2026-12-22 Germany no longer
# streams the catalog: its 2 h read hold kept every write in catalog.db-wal
# and filled Germany's 38 GB disk (2026-12-20); Germany backs up only its
# small data file and reports this backup's result (catalog-status).
#
#   1. VACUUM INTO a snapshot: one read transaction on a read-only
#      connection, consistent while the store keeps applying (its WAL grows
#      meanwhile: fine on this 500 GB disk); no WAL in the copy
#   2. PRAGMA quick_check + song count on the snapshot ("check=ok songs=N",
#      the line mp-catalog-check.py writes; same SQLite as the store)
#   3. tar | zstd -> catalog-<stamp>.tar.zst (+ .sha "<sha256> <bytes>",
#      + .check), the same form Germany's backups had, so seed.sh can reseed
#      from it; keeps the newest 14 like mp-store-receive.sh
#   4. catalog-latest.json {at, ok, file, bytes, songs, detail}
#
# No Telegram copy from here: Telegram is blocked in Iran.
#
#   mp-store-catalog-backup.sh              (cron; logs to $LOG)
#   mp-store-catalog-backup.sh --foreground (log to the terminal)
set -Eeuo pipefail
DB=${CATALOG_DB:-/srv/mp-catalog/catalog-full.db}
DIR=${MP_STORE_DIR:-/srv/mp-backups}
NODE=${NODE:-/opt/mp-catalog/node}
KEEP=${KEEP:-14}
LOG=${LOG:-/var/log/mp-store-catalog-backup.log}
STATUS=$DIR/catalog-latest.json
[ "${1:-}" = "--foreground" ] || exec >>"$LOG" 2>&1
exec 9>"${LOCK:-/run/mp-store-catalog-backup.lock}"
flock -n 9 || { echo "$(date -u '+%F %T') already running"; exit 0; }

STAMP=$(date -u +%Y%m%d-%H%M%S)
NAME=catalog-$STAMP.tar.zst
SNAP=$DIR/.snap-$STAMP
SONGS=0
BYTES=0
say() { echo "$(date -u '+%F %T') $*"; }
status() { # <true|false> <detail>
  python3 -I -c 'import json,sys,datetime
ok,f,b,s,d=sys.argv[1:6]
print(json.dumps({"at":datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
  "ok":ok=="true","file":f,"bytes":int(b),"songs":int(s),"detail":d}))' \
    "$1" "$NAME" "$BYTES" "$SONGS" "$2" > "$STATUS.tmp"
  chmod 644 "$STATUS.tmp"; mv -f "$STATUS.tmp" "$STATUS"
}
fail() { say "FAILED: $*"; status false "$*"; exit 1; }
trap 'rm -rf "$SNAP" "$DIR/$NAME.tmp"' EXIT
trap 'fail "step failed (line $LINENO): $BASH_COMMAND"' ERR

say "start $STAMP"
[ -f "$DB" ] || fail "no catalog at $DB"
mkdir -p "$DIR"; chmod 700 "$DIR"
size=$(stat -c %s "$DB")
free=$(( $(stat -f -c '%a*%S' "$DIR") ))
# The snapshot plus the packed file (~40% of it) plus room for the store's WAL.
[ "$free" -gt $(( size * 2 )) ] || fail "not enough disk: $((free >> 30)) GB free, need $((size * 2 >> 30)) GB"

mkdir -p "$SNAP"
t0=$(date +%s)
nice -n 10 "$NODE" --no-warnings -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1], { readOnly: true });
db.exec("PRAGMA busy_timeout=600000");
db.prepare("VACUUM INTO ?").run(process.argv[2]);
db.close();' "$DB" "$SNAP/catalog.db"
say "snapshot $(( $(stat -c %s "$SNAP/catalog.db") >> 20 )) MB in $(( $(date +%s) - t0 )) s"

t0=$(date +%s)
check=$(nice -n 10 "$NODE" --no-warnings -e '
const { DatabaseSync } = require("node:sqlite");
try {
  const db = new DatabaseSync(process.argv[1], { readOnly: true });
  const r = db.prepare("PRAGMA quick_check").get().quick_check;
  console.log(r === "ok" ? `check=ok songs=${db.prepare("SELECT COUNT(*) n FROM songs").get().n}` : `check=FAILED ${String(r).slice(0, 80)}`);
} catch (e) { console.log(`check=FAILED ${String(e.message).slice(0, 80)}`); }' "$SNAP/catalog.db" 2>&1 | tail -1)
say "$check ($(( $(date +%s) - t0 )) s)"
case "$check" in check=ok*) ;; *) fail "snapshot check: $check" ;; esac
SONGS=$(sed -n 's/.*songs=\([0-9]*\).*/\1/p' <<<"$check")
SONGS=${SONGS:-0}

t0=$(date +%s)
nice -n 10 tar -C "$SNAP" -cf - catalog.db | nice -n 10 zstd -q -10 -T2 -o "$DIR/$NAME.tmp"
rm -rf "$SNAP"
zstd -q -t -- "$DIR/$NAME.tmp"
BYTES=$(stat -c %s "$DIR/$NAME.tmp")
sha=$(sha256sum "$DIR/$NAME.tmp" | cut -d' ' -f1)
chmod 600 "$DIR/$NAME.tmp"
mv -f "$DIR/$NAME.tmp" "$DIR/$NAME"
echo "$sha $BYTES" > "$DIR/$NAME.sha"
echo "$check" > "$DIR/$NAME.check"
say "packed $NAME $((BYTES >> 20)) MB in $(( $(date +%s) - t0 )) s, sha $sha"

# Keep the newest $KEEP catalogs (and the data files of the same nights).
ls -1 "$DIR" | grep -E '^catalog-[0-9]{8}-[0-9]{6}\.(db|tar)\.zst$' | sort | head -n -"$KEEP" | while read -r old; do
  s=${old#catalog-}; s=${s%%.*}
  rm -f -- "$DIR/$old" "$DIR/$old.check" "$DIR/$old.sha" "$DIR/data-$s.tar.zst"
  say "pruned $old"
done
# Half-received catalogs from Germany's old streaming backup.
find "$DIR" -maxdepth 1 -name 'catalog-*.part*' -mtime +2 -print -delete | sed 's/^/pruned /'

status true "$check"
say "DONE $NAME"
