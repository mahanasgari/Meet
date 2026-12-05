#!/usr/bin/env bash
# On bl-store (Iran, 500 GB): forced command for Germany's backup key. Stores
# one file of the nightly home backup read from stdin; keeps 14 nights.
# authorized_keys: command="/usr/local/bin/mp-store-receive.sh",restrict,from="2.31.7.202" ssh-ed25519 ...
set -euo pipefail
DIR=/srv/mp-backups
KEEP=14
MAX_BYTES=$((8 * 1024 * 1024 * 1024))
NAME="${SSH_ORIGINAL_COMMAND:-}"
die() { echo "error $*" >&2; exit 1; }
# A strict name only; never evaluated.
[[ "$NAME" =~ ^(catalog-[0-9]{8}-[0-9]{6}\.(db|tar)|data-[0-9]{8}-[0-9]{6}\.tar)\.zst$ ]] || die "bad name"
mkdir -p "$DIR"; chmod 700 "$DIR"
TMP="$DIR/.incoming-$$"
trap 'rm -f "$TMP"' EXIT
head -c "$((MAX_BYTES + 1))" > "$TMP" || die "write failed"
BYTES=$(stat -c %s -- "$TMP")
[ "$BYTES" -gt 0 ] || die "empty upload"
[ "$BYTES" -le "$MAX_BYTES" ] || die "too large"
zstd -q -t -- "$TMP" || die "not a valid zstd file"
chmod 600 "$TMP"
# The catalog comes as catalog.db + catalog.db-wal (Germany keeps no full
# copy). It's checked after this answers (mp-catalog-check.sh: unpack +
# quick_check, ~1-3 h on this busy disk); the answer carries the result of
# the previous night's check, so a bad backup still fails a night later.
CHECK=""
if [[ "$NAME" == catalog-*.tar.zst ]]; then
  prev=$(ls -1t "$DIR"/catalog-*.tar.zst.check 2>/dev/null | head -1 || true)
  CHECK="check=pending prev=$( [ -n "$prev" ] && head -c 120 "$prev" | tr -d '\n' || echo none)"
fi
mv -f -- "$TMP" "$DIR/$NAME"
# Keep the newest $KEEP nights (catalog + data share a stamp).
ls -1 "$DIR" | grep -E '^catalog-.*\.zst$' | sort | head -n -"$KEEP" | while read -r old; do
  s=${old#catalog-}; s=${s%.zst}; s=${s%.db}; s=${s%.tar}
  rm -f -- "$DIR/$old" "$DIR/$old.check" "$DIR/data-$s.tar.zst"
done
if [[ "$NAME" == catalog-*.tar.zst ]]; then
  setsid -f nice -n 10 ionice -c2 -n7 /usr/local/lib/mp-catalog-check.sh "$DIR/$NAME" </dev/null >/dev/null 2>&1
fi
echo "stored $NAME $BYTES${CHECK:+ $CHECK}"
