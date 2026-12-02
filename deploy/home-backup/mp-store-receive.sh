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
[[ "$NAME" =~ ^(catalog-[0-9]{8}-[0-9]{6}\.db|data-[0-9]{8}-[0-9]{6}\.tar)\.zst$ ]] || die "bad name"
mkdir -p "$DIR"; chmod 700 "$DIR"
TMP="$DIR/.incoming-$$"
trap 'rm -f "$TMP"' EXIT
head -c "$((MAX_BYTES + 1))" > "$TMP" || die "write failed"
BYTES=$(stat -c %s -- "$TMP")
[ "$BYTES" -gt 0 ] || die "empty upload"
[ "$BYTES" -le "$MAX_BYTES" ] || die "too large"
zstd -q -t -- "$TMP" || die "not a valid zstd file"
chmod 600 "$TMP"
mv -f -- "$TMP" "$DIR/$NAME"
# Keep the newest $KEEP nights (catalog + data share a stamp).
ls -1 "$DIR" | grep -E '^catalog-' | sort | head -n -"$KEEP" | while read -r old; do
  s=${old#catalog-}; s=${s%.db.zst}
  rm -f -- "$DIR/$old" "$DIR/data-$s.tar.zst"
done
echo "stored $NAME $BYTES"
