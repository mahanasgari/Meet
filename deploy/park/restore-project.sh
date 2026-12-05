#!/usr/bin/env bash
# Bring a parked project back to Istanbul (bl-main) from Iran storage.
# Run from the admin PC: restore-project.sh <project> [stamp]   (newest by default)
# Then on bl-main: cd <source dir> && docker compose up -d
#
# Loads the images, recreates each volume (compose labels kept, so compose
# adopts them) and puts the source folder back where it was. Refuses to
# overwrite an existing volume or folder. Without Iran storage, take the
# files from the Telegram backup channel (captions "Parked project <p>"),
# join .partNN pieces with cat, and put them in $W/<p>/ on bl-main.
set -euo pipefail
P=${1:?project}; STAMP=${2:-}
H=bl-main; STORE=bl-store
W=/root/parked-restore
D=/srv/parked-projects/$P
if [ -z "$STAMP" ]; then
  STAMP=$(ssh $STORE "ls $D | grep -o '[0-9]\{8\}-[0-9]\{6\}' | sort -u | tail -1")
fi
[ -n "$STAMP" ] || { echo "nothing parked for $P"; exit 1; }
echo "restoring $P from $STAMP"
ssh $H "mkdir -p $W/$P"
for kind in images data; do
  f="$P-$kind-$STAMP.tar.zst"
  ssh $STORE "cd $D && cat \$(ls $f $f.part* 2>/dev/null | sort)" | ssh $H "cat > $W/$P/$f"
  a=$(ssh $STORE "cd $D && cat \$(ls $f $f.part* 2>/dev/null | sort) | sha256sum | cut -d' ' -f1")
  b=$(ssh $H "sha256sum < $W/$P/$f | cut -d' ' -f1")
  [ "$a" = "$b" ] || { echo "copy of $f differs"; exit 1; }
done
ssh $H bash -s -- "$P" "$STAMP" "$W" <<'REMOTE'
set -euo pipefail
P=$1; STAMP=$2; W=$3
cd "$W/$P"
zstd -dc "$P-images-$STAMP.tar.zst" | docker load
mkdir -p data && zstd -dc "$P-data-$STAMP.tar.zst" | tar -C data -xf -
cat data/MANIFEST.txt
src=$(sed -n 's/^source: //p' data/MANIFEST.txt)
[ ! -e "$src" ] || { echo "$src already exists: not overwritten (source left in $W/$P/data/source.tar)"; src=""; }
[ -z "$src" ] || { mkdir -p "$(dirname "$src")"; tar -C "$(dirname "$src")" -xf data/source.tar; echo "source back in $src"; }
for t in data/volumes/*.tar; do
  [ -e "$t" ] || continue
  v=$(basename "$t" .tar)
  if docker volume inspect "$v" >/dev/null 2>&1; then echo "volume $v exists: not overwritten"; continue; fi
  docker volume create --label com.docker.compose.project=$P --label com.docker.compose.volume=${v#${P}_} "$v" >/dev/null
  tar -C /var/lib/docker/volumes/$v -xf "$t"
  echo "volume $v restored"
done
sed -n '/public images/,/^$/p' data/MANIFEST.txt | awk 'NR>1 && $1 {print $1}' | while read -r img; do docker pull -q "$img" || echo "pull $img later"; done
echo "done. Start it: cd ${src:-<source dir>} && docker compose up -d   (then: rm -rf $W/$P)"
REMOTE
