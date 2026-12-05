#!/usr/bin/env bash
# Park a stopped Docker Compose project from Istanbul (bl-main) in Iran storage
# (bl-store:/srv/parked-projects/<project>/) and the Telegram backup channel,
# so it can be removed from Istanbul and brought back later (restore-project.sh).
# Run from the admin PC: park-project.sh <compose-project> <source-dir>
# Removes nothing; prints the checksums both copies matched.
#
# Per project, two files:
#   <p>-images-<stamp>.tar.zst  docker save of the project's own images
#   <p>-data-<stamp>.tar.zst    volumes/<vol>/ (each volume's _data), source/
#                               (the compose folder), MANIFEST.txt (containers,
#                               images + ids, public images by digest, volumes)
set -euo pipefail
P=${1:?project}; SRC=${2:?source dir}
H=bl-main; STORE=bl-store
CHANNEL=${MP_BACKUP_TG_CHANNEL:--1004441859458}
STAMP=$(date -u +%Y%m%d-%H%M%S)
W=/var/lib/docker/volumes/meet_music_shares/_data/parkbak   # = /shares/parkbak in the bot
log() { echo "$(date -u +%H:%M:%S) [$P] $*"; }

# The Telegram uploader the home backup uses (Germany), into Istanbul's bot.
if ! ssh $H 'test -f /usr/local/lib/tg-upload.mjs'; then
  ssh bl-de 'cat /usr/local/lib/tg-upload.mjs' | ssh $H 'cat > /usr/local/lib/tg-upload.mjs'
fi

log "packing on $H"
ssh $H bash -s -- "$P" "$SRC" "$STAMP" "$W" <<'REMOTE'
set -euo pipefail
P=$1; SRC=$2; STAMP=$3; W=$4
running=$(docker ps -q --filter label=com.docker.compose.project=$P)
[ -z "$running" ] || { echo "project $P is running: stop it first"; exit 1; }
rm -rf "$W/$P"; mkdir -p "$W/$P/stage/volumes"
cd "$W/$P"
ids=$(docker ps -aq --filter label=com.docker.compose.project=$P)
imgs=$(docker inspect -f '{{.Config.Image}}' $ids | sort -u)
own=$(for i in $imgs; do case "$i" in postgres:*|redis:*|nginx:*|*/*) ;; *) echo "$i";; esac; done)
pub=$(for i in $imgs; do echo "$own" | grep -qx "$i" || echo "$i"; done)
{
  echo "project: $P   packed: $STAMP UTC on $(hostname)"
  echo "source: $SRC"
  echo; echo "containers:"; docker ps -a --filter label=com.docker.compose.project=$P --format '  {{.Names}}  {{.Image}}  {{.Status}}'
  echo; echo "own images (in the images file):"; for i in $own; do echo "  $i $(docker image inspect -f '{{.Id}}' $i)"; done
  echo; echo "public images (pull these):"; for i in $pub; do echo "  $i $(docker image inspect -f '{{index .RepoDigests 0}}' $i 2>/dev/null)"; done
  echo; echo "volumes:"; docker volume ls -q --filter label=com.docker.compose.project=$P | sed 's/^/  /'
} > stage/MANIFEST.txt
docker save $own | zstd -q -T0 -10 -o "$P-images-$STAMP.tar.zst"
for v in $(docker volume ls -q --filter label=com.docker.compose.project=$P); do
  tar -C /var/lib/docker/volumes/$v -cf stage/volumes/$v.tar _data
done
tar -C "$(dirname "$SRC")" -cf stage/source.tar "$(basename "$SRC")"
tar -C stage -cf - . | zstd -q -T0 -10 -o "$P-data-$STAMP.tar.zst"
rm -rf stage
zstd -q -t "$P-images-$STAMP.tar.zst" "$P-data-$STAMP.tar.zst"
sha256sum "$P-images-$STAMP.tar.zst" "$P-data-$STAMP.tar.zst" > SHA256SUMS
ls -la --block-size=M | grep zst
REMOTE

C=$(ssh $H 'docker ps --format "{{.Names}}" | grep -m1 music-bot')
ssh $H "docker cp /usr/local/lib/tg-upload.mjs $C:/app/tg-upload.mjs"
for kind in images data; do
  f="$P-$kind-$STAMP.tar.zst"
  # Over 1900 MB goes in parts (Telegram's 2 GB file limit).
  parts=$(ssh $H "cd $W/$P && if [ \$(stat -c %s $f) -gt 1992294400 ]; then split -b 1900M -d $f $f.part && rm $f && ls $f.part*; else echo $f; fi")
  for part in $parts; do
    sum=$(ssh $H "sha256sum $W/$P/$part | cut -c1-16")
    out=$(ssh $H "docker exec -u 0 -w /app $C node tg-upload.mjs '$CHANNEL' /shares/parkbak/$P/$part 'Parked project $P ($STAMP UTC, from Istanbul): $part. Restore: deploy/park/restore-project.sh. sha256 starts $sum.' 2>&1 | grep -v Experimental | tail -1")
    echo "$out" | grep -q SENT || { log "Telegram upload failed for $part: $out"; exit 1; }
    log "telegram: $part -> $(echo "$out" | grep -o 'message [0-9]*')"
    ssh $STORE "mkdir -p /srv/parked-projects/$P && chmod 700 /srv/parked-projects"
    ssh $H "cat $W/$P/$part" | ssh $STORE "cat > /srv/parked-projects/$P/$part.incoming && mv /srv/parked-projects/$P/$part.incoming /srv/parked-projects/$P/$part"
    a=$(ssh $H "sha256sum < $W/$P/$part | cut -d' ' -f1"); b=$(ssh $STORE "sha256sum < /srv/parked-projects/$P/$part | cut -d' ' -f1")
    [ "$a" = "$b" ] || { log "Iran storage copy differs for $part"; exit 1; }
    log "iran storage: $part ok (${a:0:16})"
    ssh $H "echo '$part telegram $(echo "$out" | grep -o 'message [0-9]*') sha256 $a' >> $W/$P/UPLOADED"
  done
done
ssh $H "cat $W/$P/UPLOADED" | ssh $STORE "cat > /srv/parked-projects/$P/UPLOADED-$STAMP.txt"
ssh $H "docker exec -u 0 $C rm -f /app/tg-upload.mjs; rm -rf $W/$P"
log "parked: Telegram + Iran storage (/srv/parked-projects/$P). Nothing removed from Istanbul."
