#!/usr/bin/env bash
# Two audio analyzers (BPM, key, mood for "sounds like" suggestions) on
# bl-store: 2 idle CPUs in Iran. The US one alone (1 busy CPU) managed ~2k
# songs a day while the archive grows ~9k.
# The credential is copied from the US analyzer, server to server through
# this pipe; it isn't written on this machine.
# Usage: bash deploy/analyzer/install-store.sh
set -euo pipefail
IMG=ghcr.io/mahanasgari/music-analyzer:latest
ssh bl-us "docker inspect music-analyzer -f '{{range .Config.Env}}{{println .}}{{end}}' | grep '^MUSIC_API_TOKEN='" \
  | ssh bl-store "umask 077; cat > /root/analyzer.env; echo HOME_URL=https://hetzshib.buymepizza.ir/extractor >> /root/analyzer.env; echo ANALYZER_BATCH=2 >> /root/analyzer.env"
ssh bl-store "set -e
docker pull -q $IMG >/dev/null
for i in 1 2; do
  docker rm -f music-analyzer-\$i >/dev/null 2>&1 || true
  docker run -d --name music-analyzer-\$i --restart unless-stopped --cpus 1 --memory 900m \
    --env-file /root/analyzer.env -e ARCHIVE_SERVER_ID=iran-store-\$i $IMG >/dev/null
done
sleep 60
for i in 1 2; do docker logs --tail 3 music-analyzer-\$i 2>&1; done"
