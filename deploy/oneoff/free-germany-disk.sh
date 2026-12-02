#!/usr/bin/env bash
# Germany's disk filled up (2026-12-02): the catalog couldn't open, music-bot
# crash-looped. Frees ~2.5 GB of things that come back on their own:
#  - system journal down to 100 MB
#  - the oldest 2 GB of the song disk cache (copies of songs kept in Telegram)
# (Song ids can start with "-": every command gets -- before the name.)
# Usage: bash deploy/oneoff/free-germany-disk.sh
ssh bl-de 'set -e
journalctl -D /var/log/journal --vacuum-size=100M 2>&1 | tail -1
cd /var/lib/docker/volumes/music_shares/_data/archive/cache
total=0; n=0
for f in $(ls -tr -- .); do
  [ $total -ge $((2*1024*1024*1024)) ] && break
  s=$(stat -c %s -- "$f"); rm -f -- "$f"; total=$((total+s)); n=$((n+1))
done
echo "removed $n cached songs ($((total/1024/1024)) MB)"
df -h / | tail -1
docker restart music-bot >/dev/null && echo "music-bot restarted"'
