#!/usr/bin/env bash
# On bl-store (Iran, 500 GB): forced command for Germany's backup key. Stores
# the nightly home backup read from stdin; keeps 14 nights.
# authorized_keys: command="/usr/local/bin/mp-store-receive.sh",restrict,from="2.31.7.202" ssh-ed25519 ...
#
# Commands (ssh <store> "<command>"):
#   <NAME>                      legacy: store stdin as NAME, whole (data-*.tar.zst)
#   put <NAME>                  stream stdin into NAME.part (the catalog is
#                               piped here straight from tar|zstd, nothing
#                               lands on Germany's disk); answers
#                               "put NAME BYTES sha=<sha256>"
#   commit <NAME> <BYTES> <SHA> rename NAME.part to NAME when its size and
#                               sha256 are what Germany counted while sending;
#                               prune to 14 nights, start the catalog check
#   ping                        "pong free=<GB>"
#   catalog-status              the last catalog backup made here from the
#                               store's own copy (mp-store-catalog-backup.sh):
#                               catalog-latest.json, or {"none":true}
set -euo pipefail
DIR=${MP_STORE_DIR:-/srv/mp-backups}
KEEP=14
MAX_BYTES=$((24 * 1024 * 1024 * 1024))
CMD="${SSH_ORIGINAL_COMMAND:-}"
die() { echo "error $*" >&2; exit 1; }
NAME_RE='^(catalog-[0-9]{8}-[0-9]{6}\.(db|tar)|data-[0-9]{8}-[0-9]{6}\.tar)\.zst$'
read -r VERB ARG1 ARG2 ARG3 EXTRA <<<"$CMD"
[ -z "${EXTRA:-}" ] || die "bad command"
mkdir -p "$DIR"; chmod 700 "$DIR"
trap 'rm -f "$DIR/.incoming-$$"' EXIT

prune() { # keep the newest $KEEP nights (catalog + data share a stamp)
  ls -1 "$DIR" | grep -E '^catalog-.*\.zst$' | sort | head -n -"$KEEP" | while read -r old; do
    s=${old#catalog-}; s=${s%.zst}; s=${s%.db}; s=${s%.tar}
    rm -f -- "$DIR/$old" "$DIR/$old.check" "$DIR/$old.sha" "$DIR/data-$s.tar.zst"
  done
  find "$DIR" -maxdepth 1 \( -name '*.part' -o -name '*.part.sha' \) -mmin +1440 -delete 2>/dev/null || true
}
finish() { # <NAME> <BYTES> <extra>: check scheduling + answer
  local NAME=$1 BYTES=$2 SHA=${3:-} CHECK=""
  # The catalog comes as catalog.db + catalog.db-wal (Germany keeps no full
  # copy). It's checked after this answers (mp-catalog-check.sh: unpack +
  # quick_check, ~1-3 h on this busy disk); the answer carries the result of
  # the previous night's check, so a bad backup still fails a night later.
  if [[ "$NAME" == catalog-*.tar.zst ]]; then
    local prev
    prev=$(ls -1t "$DIR"/catalog-*.tar.zst.check 2>/dev/null | head -1 || true)
    CHECK="check=pending prev=$( [ -n "$prev" ] && head -c 120 "$prev" | tr -d '\n' || echo none)"
  fi
  prune
  if [[ "$NAME" == catalog-*.tar.zst ]]; then
    setsid -f nice -n 10 ionice -c2 -n7 /usr/local/lib/mp-catalog-check.sh "$DIR/$NAME" </dev/null >/dev/null 2>&1
  fi
  echo "stored $NAME $BYTES${SHA:+ sha=$SHA}${CHECK:+ $CHECK}"
}
# Writes stdin to [file], sha256 on the way; sets BYTES and SHA.
receive() {
  local file=$1
  trap 'rm -f "$file"' ERR
  SHA=$(head -c "$((MAX_BYTES + 1))" | tee "$file" | sha256sum | cut -d' ' -f1)
  BYTES=$(stat -c %s -- "$file")
  [ "$BYTES" -gt 0 ] || { rm -f "$file"; die "empty upload"; }
  [ "$BYTES" -le "$MAX_BYTES" ] || { rm -f "$file"; die "too large"; }
  zstd -q -t -- "$file" || { rm -f "$file"; die "not a valid zstd file"; }
  chmod 600 "$file"
  trap - ERR
}

case "$VERB" in
  ping) echo "pong free=$(( $(stat -f -c '%a*%S' "$DIR") >> 30 ))"; exit 0 ;;
  catalog-status)
    if [ -f "$DIR/catalog-latest.json" ]; then cat "$DIR/catalog-latest.json"; else echo '{"none":true}'; fi
    exit 0 ;;
  put)
    [[ "${ARG1:-}" =~ $NAME_RE ]] || die "bad name"
    rm -f -- "$DIR/$ARG1.part" "$DIR/$ARG1.part.sha"
    receive "$DIR/$ARG1.part"
    echo "$SHA $BYTES" > "$DIR/$ARG1.part.sha"
    echo "put $ARG1 $BYTES sha=$SHA"
    ;;
  commit)
    [[ "${ARG1:-}" =~ $NAME_RE ]] || die "bad name"
    [[ "${ARG2:-}" =~ ^[0-9]+$ && "${ARG3:-}" =~ ^[0-9a-f]{64}$ ]] || die "bad commit"
    [ -f "$DIR/$ARG1.part" ] || die "no partial file"
    [ "$(stat -c %s -- "$DIR/$ARG1.part")" = "$ARG2" ] || die "size mismatch"
    [ "$(cut -d' ' -f1 "$DIR/$ARG1.part.sha" 2>/dev/null)" = "$ARG3" ] || die "sha256 mismatch"
    mv -f -- "$DIR/$ARG1.part" "$DIR/$ARG1"
    rm -f -- "$DIR/$ARG1.part.sha"
    echo "$ARG3 $ARG2" > "$DIR/$ARG1.sha"
    finish "$ARG1" "$ARG2" "$ARG3"
    ;;
  *)
    # Legacy: one bare file name, whole file on stdin.
    [[ "$CMD" =~ $NAME_RE ]] || die "bad name"
    receive "$DIR/.incoming-$$"
    mv -f -- "$DIR/.incoming-$$" "$DIR/$CMD"
    finish "$CMD" "$BYTES"
    ;;
esac
