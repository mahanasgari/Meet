#!/usr/bin/env bash
# On bl-store: checks one stored catalog backup after mp-store-receive.sh has
# answered (a check takes long on this busy disk; Germany doesn't wait for it).
# Writes "<archive>.check": "check=ok songs=N", "check=FAILED ..." or
# "check=unchecked ..."; the next night's receive reports it.
set -uo pipefail
ARCHIVE=$1
CHK=$(dirname "$ARCHIVE")/.check-$(basename "$ARCHIVE")
trap 'rm -rf "$CHK"' EXIT
rm -rf "$CHK"; mkdir -p "$CHK"
if ! zstd -q -dc -- "$ARCHIVE" | tar -C "$CHK" -x || [ ! -f "$CHK/catalog.db" ]; then
  echo "check=FAILED archive unreadable" > "$ARCHIVE.check"
  exit 0
fi
python3 -I /usr/local/lib/mp-catalog-check.py "$CHK/catalog.db" 2>&1 | tail -1 > "$ARCHIVE.check.tmp"
mv -f "$ARCHIVE.check.tmp" "$ARCHIVE.check"
