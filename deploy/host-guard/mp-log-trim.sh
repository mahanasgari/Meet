#!/bin/bash
# Hourly (cron): a music container's log over 100 MB keeps only its last
# 20 MB. A crash loop once wrote GBs of log and helped fill Germany's disk.
# Only MiniPlayer's own containers (music-*, meet-*, *analyzer*): other
# projects' containers on these servers are left alone.
set -u
for c in $(docker ps -a --format '{{.Names}}' | grep -E '^(music-|meet-)|analyzer'); do
  f=$(docker inspect -f '{{.LogPath}}' "$c" 2>/dev/null) || continue
  [ -f "$f" ] || continue
  size=$(stat -c %s "$f")
  if [ "$size" -gt $((100 * 1024 * 1024)) ]; then
    tail -c $((20 * 1024 * 1024)) "$f" > "$f.trim" && cat "$f.trim" > "$f"
    rm -f "$f.trim"
    echo "$(date -u '+%F %T') $c: log $((size >> 20)) MB -> 20 MB"
  fi
done
