#!/usr/bin/env bash
# Makes home's catalog.db small again after catalog_prune.js (Germany, at a
# quiet hour: the bot is stopped meanwhile). punch-free-pages.py beside it
# makes the room, VACUUM INTO writes the small file, and the old one is only
# removed (--finish) once the bot has run on the new one.
#   shrink-catalog.sh            # shrink, swap, start the bot
#   shrink-catalog.sh --back     # the old file again (loses what came since)
#   shrink-catalog.sh --finish   # delete the old file
# For a rehearsal: DIR=<folder with a catalog.db> BOT= PRUNER=
set -euo pipefail
DIR=${DIR:-/var/lib/docker/volumes/music_shares/_data/catalog}
BOT=${BOT-music-bot}; PRUNER=${PRUNER-mp-prune}
IMG=${IMG:-ghcr.io/mahanasgari/meet-music-bot:latest}
HERE=$(cd "$(dirname "$0")" && pwd)
OLD=$DIR/catalog.old.db; NEW=$DIR/catalog.new.db; DB=$DIR/catalog.db
say() { echo "$(date -u +%T) $*"; }
up() {
  [ -n "$BOT" ] || return 0
  docker start "$BOT" >/dev/null
  for _ in $(seq 30); do curl -sf -m 5 127.0.0.1:4100/health >/dev/null && { say "bot is up"; return 0; }; sleep 2; done
  say "THE BOT DOES NOT ANSWER"; return 1
}
down() {
  [ -z "$PRUNER" ] || docker stop -t 60 "$PRUNER" >/dev/null 2>&1 || true
  [ -z "$BOT" ] || docker stop -t 30 "$BOT" >/dev/null
}
sql() { docker run --rm -i --name "${SQLNAME:-mp-shrink}" --network none --user node --memory 700m -v "$DIR:/c" --entrypoint node "$IMG" --no-warnings --input-type=module -; }

case "${1:-}" in
  --finish)
    [ -f "$OLD" ] || { echo "nothing to delete"; exit 0; }
    if [ -n "$BOT" ]; then curl -sf -m 10 127.0.0.1:4100/health >/dev/null; fi
    rm -f "$OLD" "$OLD-wal" "$OLD-shm"; df -h "$DIR" | tail -1; exit ;;
  --back)
    [ -f "$OLD" ] || { echo "no old file"; exit 1; }
    down; rm -f "$DB-wal" "$DB-shm"; mv "$DB" "$NEW"; mv "$OLD" "$DB"; up; exit ;;
  "") ;;
  *) echo "unknown: $1"; exit 2 ;;
esac

[ ! -e "$OLD" ] || { echo "$OLD exists: --finish or --back first"; exit 1; }
rm -f "$NEW" "$NEW-journal"
swapped=
trap '[ -n "$swapped" ] || { say "stopped early: the old file stays"; rm -f "$NEW" "$NEW-journal"; up; }' EXIT
say "stopping"; down
sql <<'JS'
import { DatabaseSync } from "node:sqlite";
const d = new DatabaseSync("/c/catalog.db");
const r = d.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
if (r.busy) throw new Error("catalog busy");
d.close();
JS
python3 "$HERE/punch-free-pages.py" "$DB" --punch
need=$(( $(du -k "$DB" | cut -f1) * 11 / 10 + 700000 ))
room=$(df --output=avail -k "$DIR" | tail -1)
say "needs $((need / 1024)) MB, free $((room / 1024)) MB"
[ "$room" -gt "$need" ] || exit 1
say "writing the small file"
sql <<'JS'
import { DatabaseSync } from "node:sqlite";
const d = new DatabaseSync("/c/catalog.db");
d.exec("PRAGMA cache_size=-300000; PRAGMA temp_store=FILE; VACUUM INTO '/c/catalog.new.db'");
d.close();
const n = new DatabaseSync("/c/catalog.new.db");
n.exec("PRAGMA cache_size=-300000");
const ok = n.prepare("PRAGMA quick_check").get().quick_check;
if (ok !== "ok") throw new Error(`new file: ${ok}`);
n.exec("ATTACH '/c/catalog.db' AS o");
const one = (q) => JSON.stringify(n.prepare(q).get());
for (const p of ["user_version", "application_id", "encoding"]) if (one(`PRAGMA main.${p}`) !== one(`PRAGMA o.${p}`)) throw new Error(p);
if (one("SELECT group_concat(x) s FROM (SELECT name||coalesce(sql,'') x FROM main.sqlite_master ORDER BY type,name)") !== one("SELECT group_concat(x) s FROM (SELECT name||coalesce(sql,'') x FROM o.sqlite_master ORDER BY type,name)")) throw new Error("tables differ");
let total = 0;
for (const { name } of n.prepare("SELECT name FROM main.sqlite_master WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%'").all()) {
  const q = (s) => `SELECT COUNT(*) c FROM ${s}."${name}"`;
  if (one(q("main")) !== one(q("o"))) throw new Error(`${name}: rows differ`);
  total += Number(n.prepare(q("main")).get().c);
}
// The search index points at tracks by rowid: they must not have moved.
for (const t of ["tracks", "songs"]) {
  if (!n.prepare("SELECT 1 FROM main.sqlite_master WHERE name=?").get(t)) continue;
  const top = Number(n.prepare(`SELECT MAX(rowid) m FROM main."${t}"`).get().m);
  const a = n.prepare(`SELECT rowid r, video_id v FROM main."${t}" WHERE rowid >= ? LIMIT 1`);
  const b = n.prepare(`SELECT rowid r, video_id v FROM o."${t}" WHERE rowid >= ? LIMIT 1`);
  for (let i = 0; i < 2000; i++) {
    const at = Math.floor(Math.random() * top);
    if (JSON.stringify(a.get(at)) !== JSON.stringify(b.get(at))) throw new Error(`${t}: rowids moved`);
  }
}
n.exec("DETACH o; PRAGMA journal_mode=WAL");
n.close();
console.log(`same: ${total} rows in every table, rowids in place`);
JS
rm -f "$DB-wal" "$DB-shm"
mv "$DB" "$OLD"; mv "$NEW" "$DB"; swapped=1
say "swapped: $(du -m "$OLD" | cut -f1) MB on disk -> $(du -m "$DB" | cut -f1) MB"
up || { say "going back"; rm -f "$DB-wal" "$DB-shm"; mv "$DB" "$NEW"; mv "$OLD" "$DB"; up; exit 1; }
df -h "$DIR" | tail -1
say "check the app, then: $0 --finish"
