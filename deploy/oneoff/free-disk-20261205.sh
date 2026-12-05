#!/usr/bin/env bash
# Germany (bl-de) and Istanbul (bl-main) disks hit 100%: their music bots
# crash-loop with SQLite disk I/O errors. Frees space and restarts them.
# Deletes nothing of nisha / storage-manager / Cursor / the old git backups.
set -uo pipefail

echo "== Germany"
ssh bl-de 'set -u
  # Istanbul pushes a copy of its own data here every night; all three are in Telegram too.
  rm -f -- /root/mp-backups/mp-home-*.tar.gz
  journalctl --vacuum-size=100M >/dev/null 2>&1
  # The crash loop wrote a huge container log.
  truncate -s 0 "$(docker inspect -f "{{.LogPath}}" music-bot)"
  df -h / | tail -1
  docker restart music-bot >/dev/null && echo "music-bot restarted"' 2>&1

echo "== Istanbul"
ssh bl-main 'set -u
  ( crontab -l | grep -v "/usr/local/bin/mp-backup.sh" ) | crontab -
  echo "nightly push to Germany turned off"
  journalctl --vacuum-size=200M 2>&1 | tail -1
  docker builder prune -af >/dev/null 2>&1
  truncate -s 0 "$(docker inspect -f "{{.LogPath}}" meet-music-bot-1)"
  df -h / | tail -1
  docker restart meet-music-bot-1 >/dev/null && echo "meet-music-bot-1 restarted"' 2>&1
