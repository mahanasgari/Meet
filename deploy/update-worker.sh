#!/usr/bin/env bash
# Update a worker music-bot to the latest GHCR image, keeping its env
# (usage: ssh worker "bash -s" < deploy/update-worker.sh).
set -e
IMG=ghcr.io/mahanasgari/meet-music-bot:latest
RUNNING=$(docker inspect music-bot -f '{{.Image}}')
# Read before the pull: afterwards the old image has lost its address.
WAS=$(docker image inspect "$RUNNING" -f '{{range .RepoDigests}}{{println .}}{{end}}' 2>/dev/null | head -1)
docker pull -q "$IMG" >/dev/null
# To go back: the replaced image's address is in /root/music-bot.previous
# (docker pull it, then the docker run line below with it). With room on the
# disk it also stays here as music-bot:previous. A run that only changes env
# keeps what was written before.
if [ "$RUNNING" != "$(docker image inspect "$IMG" -f '{{.Id}}')" ]; then
  [ -z "$WAS" ] || echo "$WAS" > /root/music-bot.previous
  if [ "$(df --output=avail -k / | tail -1)" -gt 3000000 ]; then docker tag "$RUNNING" music-bot:previous
  else docker rmi music-bot:previous >/dev/null 2>&1 || true; fi
fi
MEM=$(docker inspect music-bot -f '{{.HostConfig.Memory}}')
umask 077
# Container env, plus any keys added to the env file by hand (file wins).
docker inspect music-bot -f '{{range .Config.Env}}{{println .}}{{end}}' \
  | grep -vE '^(PATH|NODE_VERSION|YARN_VERSION|NODE_ENV)=' | grep . > /root/music-bot.next.env
if [ -f /root/music-bot.current.env ]; then
  while IFS= read -r line; do
    k="${line%%=*}"; [ -n "$k" ] || continue
    sed -i "/^$k=/d" /root/music-bot.next.env; echo "$line" >> /root/music-bot.next.env
  done < /root/music-bot.current.env
fi
# Keys listed in /root/music-bot.unset (one per line) are removed for good.
if [ -f /root/music-bot.unset ]; then
  while IFS= read -r k; do [ -n "$k" ] && sed -i "/^$k=/d" /root/music-bot.next.env; done < /root/music-bot.unset
fi
mv /root/music-bot.next.env /root/music-bot.current.env
# Home lives on Germany. Mirrors reach it directly as hetzshib.buymepizza.ir
# (miniplayer.ir is the Iran door since 2026-11-29, music.cloudproducts.ir
# Cloudflare for users). Boxes with /root/music-bot.is-home
# must not get HOME_URL (they ARE home). Everyone else points at Germany.
if [ -f /root/music-bot.is-home ]; then
  sed -i '/^HOME_URL=/d' /root/music-bot.current.env
else
  sed -i '/^HOME_URL=/d' /root/music-bot.current.env
  echo 'HOME_URL=https://hetzshib.buymepizza.ir/extractor' >> /root/music-bot.current.env
fi
docker rm -f music-bot >/dev/null
docker run -d --name music-bot --restart unless-stopped --memory "$MEM" \
  --log-opt max-size=20m --log-opt max-file=3 \
  --add-host host.docker.internal:host-gateway -p 127.0.0.1:4100:4100 \
  --env-file /root/music-bot.current.env -v music_shares:/shares "$IMG" >/dev/null
sleep 8
docker exec -u root music-bot sh -c 'mkdir -p /shares/users && chown -R node:node /shares'
# Older images are left untagged; each is ~1 GB and they filled
# Germany's disk once (2026-10-29).
docker image prune -f >/dev/null 2>&1 || true
for _ in 1 2 3 4 5 6; do curl -s -m 5 127.0.0.1:4100/health && break; sleep 5; done; echo
