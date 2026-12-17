#!/usr/bin/env bash
# Seeds the store's full catalog copy from the newest verified backup.
# Run as root ON bl-store, with the receiver STOPPED:
#   systemctl stop mp-catalog-store; bash seed.sh [archive.tar.zst]
#
# What it does
#  1. picks the newest /srv/mp-backups/catalog-*.tar.zst that has a
#     ".check" file starting "check=ok" (skips .part files); or the archive
#     given as $1
#  2. extracts catalog.db + catalog.db-wal into /srv/mp-catalog/ (nice, ionice
#     -c2 -n7), then opens it once so SQLite replays the WAL, and checkpoints
#  3. reads the position to resume from (see rule) and prints it
#
# THE RULE (why no change is lost or applied twice wrongly)
#  The backup is a read snapshot of Germany's live catalog.db (+ WAL). Germany
#  writes a change to the catalog, later flushes it into its outbox, and only
#  after that stores the outbox seq in the catalog's own meta row
#  `sync_from:<Germany's origin>` ("home"; the origin = ARCHIVE_SERVER_ID, or
#  "home"). So in the snapshot:
#     every change in outbox seq <= P is already in the data (P = that meta value);
#     changes after P may or may not be (committed, not yet flushed).
#  The store therefore starts at P: rows P+1... are replayed. Rows already
#  in the data are no-ops (insert-over-existing and update-with-same-values
#  are applied as REPLACE; delete of a missing row is skipped), and an older
#  row replayed over a newer value is corrected by the later rows that follow,
#  so the copy converges. Nothing needs setting: the position IS the meta row
#  in the seeded file, which is what the receiver's GET /position answers.
#  The same meta holds sync_from:<other origin> rows (what Germany had applied
#  from workers at backup time); the pusher relays those under their origins.
#  Needs: Germany's outbox must still hold seq P+1 (SYNC_KEEP_DAYS, now 2 days):
#  seed from a backup younger than that or the pusher reports too_far_behind.
#  Override: START_POS=<n> bash seed.sh   (writes sync_from:home = n)
set -euo pipefail
DEST=${DEST:-/srv/mp-catalog}
BACK=${BACK:-/srv/mp-backups}
ORIGIN=${ORIGIN:-home}
ARCHIVE=${1:-}

if [ -z "$ARCHIVE" ]; then
  for c in $(ls -1t "$BACK"/catalog-*.tar.zst 2>/dev/null); do
    if [ -f "$c.check" ] && head -c 8 "$c.check" | grep -q '^check=ok'; then ARCHIVE=$c; break; fi
  done
fi
[ -n "$ARCHIVE" ] && [ -f "$ARCHIVE" ] || { echo "no verified catalog backup found in $BACK" >&2; exit 1; }
systemctl is-active --quiet mp-catalog-store && { echo "stop mp-catalog-store first" >&2; exit 1; }
[ -e "$DEST/catalog-full.db" ] && { echo "$DEST/catalog-full.db exists: move it away first (no overwrite)" >&2; exit 1; }
echo "seed from $ARCHIVE ($(cat "$ARCHIVE.check" 2>/dev/null))"

need=$(( $(stat -c %s "$ARCHIVE") * 6 ))
avail=$(df -B1 --output=avail "$(dirname "$DEST")" | tail -1)
[ "$avail" -gt "$need" ] || { echo "not enough free space ($avail < $need)" >&2; exit 1; }

mkdir -p "$DEST/.seed"
rm -rf "$DEST/.seed"/*
nice -n 10 ionice -c2 -n7 bash -c 'zstd -q -dc -- "$1" | tar -C "$2" -x' _ "$ARCHIVE" "$DEST/.seed"
[ -f "$DEST/.seed/catalog.db" ] || { echo "catalog.db not in archive" >&2; exit 1; }

# Open once (replays the WAL), integrity is checked by the nightly check already;
# read the position, checkpoint so the WAL file is gone.
POS=$(nice -n 10 ionice -c2 -n7 python3 -I - "$DEST/.seed/catalog.db" "$ORIGIN" "${START_POS:-}" <<'PY'
import sqlite3, sys
f, origin, force = sys.argv[1:4]
c = sqlite3.connect(f)
key = "sync_from:" + origin
if force:
    c.execute("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, force))
    c.commit()
r = c.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
if not r:
    sys.exit("meta has no " + key + " (backup without sync position; pass START_POS)")
c.execute("PRAGMA wal_checkpoint(TRUNCATE)")
print(int(r[0]))
PY
)
[ -n "$POS" ] || exit 1
mv "$DEST/.seed/catalog.db" "$DEST/catalog-full.db"
rm -rf "$DEST/.seed"
echo "seeded $DEST/catalog-full.db; position sync_from:$ORIGIN = $POS"
echo "next: systemctl start mp-catalog-store; curl -s -H \"X-Store-Key: \$KEY\" 127.0.0.1:8095/position?origin=$ORIGIN"
