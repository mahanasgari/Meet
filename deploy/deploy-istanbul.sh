#!/bin/bash
# Updates Istanbul (the old main server, mirror "istanbul") from this repo:
# copies the music bot's source and rebuilds its container with the noproxy
# compose (the plain one 502s Meet). Its settings: /root/music-keys.env.
set -euo pipefail
cd "$(dirname "$0")/../music-bot"
scp -q src/*.js src/*.html bl-main:/root/Projects/Meet/music-bot/src/
ssh bl-main 'cd /root/Projects/Meet && : > /root/mb-deploy.log && setsid -f nohup sh -c "docker compose -f docker-compose.yml -f docker-compose.noproxy.yml up -d --build --no-deps music-bot > /root/mb-deploy.log 2>&1; sleep 15; docker exec -u 0 meet-music-bot-1 chown -R 1000:1000 /shares; docker builder prune -f; docker image prune -f; echo DEPLOY-DONE >> /root/mb-deploy.log" </dev/null >/dev/null 2>&1
for i in $(seq 1 90); do grep -q DEPLOY-DONE /root/mb-deploy.log && break; sleep 10; done
echo "istanbul: $(docker inspect -f "{{.State.Status}}" meet-music-bot-1), $(df -h / | tail -1 | awk "{print \$4}") free"'
