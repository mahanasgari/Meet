#!/usr/bin/env bash
# Listening history on the dashboard only covered "since last midnight":
# Istanbul's old /root/miniplayer-sync.sh (from 2026-10-04, when Istanbul was
# home) drained every server's users/*.jsonl into Istanbul at 20:30 UTC each
# night, Germany included, after home moved to Germany (2026-11-22).
#   1. Turn that nightly job off (line commented out; crontab backed up).
#   2. Append Istanbul's copy of each file to Germany's (nothing there is in
#      both: Germany only has what came after the last drain). Istanbul's copy
#      is kept as a backup.
set -euo pipefail
G=/var/lib/docker/volumes/music_shares/_data/users

echo "== 1. Istanbul: nightly drain job off"
ssh bl-main 'crontab -l > /root/crontab-before-sync-off.bak
  crontab -l | sed "s|^30 20 \* \* \* /root/miniplayer-sync.sh|# off 2026-12-06, home is Germany: &|" | crontab -
  crontab -l | grep miniplayer-sync'

echo "== 2. Istanbul's history back to Germany"
I=$(ssh bl-main 'docker volume inspect -f "{{.Mountpoint}}" meet_music_shares')/users
for f in $(ssh bl-main "cd $I && ls *.jsonl"); do
  before=$(ssh bl-de "wc -l < $G/$f 2>/dev/null || echo 0")
  ssh bl-main "cat $I/$f" | ssh bl-de "cat >> $G/$f && chown 1000:1000 $G/$f"
  after=$(ssh bl-de "wc -l < $G/$f")
  echo "   ${f:0:6}…  $before -> $after lines"
done
echo "done"
