#!/bin/bash
# Installs / updates the MiniPlayer Iran front door on the storage server (bl-store).
set -euo pipefail
cd "$(dirname "$0")"
# Songs taken down: the id readings and the script that writes the list.
scp -q mp-ids.conf bl-store:/etc/nginx/conf.d/mp-ids.conf
scp -q mp-blocked-map.py bl-store:/usr/local/bin/mp-blocked-map
scp -q mp-blocked-map.service mp-blocked-map.timer bl-store:/etc/systemd/system/
ssh bl-store 'chmod 755 /usr/local/bin/mp-blocked-map && /usr/local/bin/mp-blocked-map --init'
scp -q mp-iran.conf bl-store:/etc/nginx/conf.d/mp-iran.conf
scp -q mp-client-ip.conf bl-store:/etc/nginx/conf.d/mp-client-ip.conf
scp -q mp-iran-ranges.conf bl-store:/etc/nginx/mp-iran-ranges.conf
scp -q mp-backup-headers.conf bl-store:/etc/nginx/mp-backup-headers.conf
scp -q mp-home-headers.conf bl-store:/etc/nginx/mp-home-headers.conf
scp -q mp-us-headers.conf bl-store:/etc/nginx/mp-us-headers.conf
scp -q mp-edge-stats.py bl-store:/usr/local/bin/mp-edge-stats
ssh bl-store 'set -e
  mkdir -p /var/cache/mp/songs /var/cache/mp/art /var/cache/mp/static /var/www/acme
  rm -rf /var/cache/mp/auth
  chown -R www-data:www-data /var/cache/mp
  rm -f /etc/nginx/conf.d/mp-acme.conf /etc/nginx/sites-enabled/default
  mkdir -p /etc/letsencrypt/renewal-hooks/deploy
  printf "#!/bin/sh\nsystemctl reload nginx\n" > /etc/letsencrypt/renewal-hooks/deploy/reload-nginx
  chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx
  chmod 755 /usr/local/bin/mp-edge-stats
  echo "* * * * * root /usr/local/bin/mp-edge-stats storage" > /etc/cron.d/mp-edge-stats
  /usr/local/bin/mp-edge-stats storage
  nginx -t
  # A reload is refused at runtime when a cache path changed (nginx -t passes): restart then.
  : > /tmp/mp-reload.mark; systemctl reload nginx; sleep 2
  if [ /var/log/nginx/error.log -nt /tmp/mp-reload.mark ] && tail -3 /var/log/nginx/error.log | grep -q emerg; then systemctl restart nginx; echo "storage: nginx restarted"; else echo "storage: nginx reloaded"; fi
  systemctl daemon-reload
  systemctl enable --now mp-blocked-map.timer >/dev/null 2>&1
  systemctl start mp-blocked-map.service'

# The 4 GB Iran server: the door (https://miniplayer.ir, 80/443) + the API
# layer the storage server uses (9443). The VPN relay (docker ir-relay) keeps
# its other ports; 80/443 were taken off it on 2026-11-29.
for i in 1 2 3 4; do scp -q mp-edge-stats.py mp-client-ip.conf mp-iran-api.conf mp-iran-door.conf mp-iran-cached.conf mp-home-headers.conf mp-backup-headers.conf mp-store-headers.conf mp-iran-ranges.conf mp-ids.conf mp-blocked-map.py mp-blocked-map.service mp-blocked-map.timer bl-iran:/tmp/ && break; sleep 4; done
for i in 1 2 3 4; do ssh bl-iran 'set -e
  cd /tmp
  mv mp-blocked-map.py /usr/local/bin/mp-blocked-map; chmod 755 /usr/local/bin/mp-blocked-map
  mv mp-blocked-map.service mp-blocked-map.timer /etc/systemd/system/
  mv mp-ids.conf /etc/nginx/conf.d/
  /usr/local/bin/mp-blocked-map --init
  mv mp-client-ip.conf mp-iran-api.conf mp-iran-door.conf /etc/nginx/conf.d/
  mv mp-edge-stats.py /usr/local/bin/mp-edge-stats; chmod 755 /usr/local/bin/mp-edge-stats
  echo "* * * * * root /usr/local/bin/mp-edge-stats door" > /etc/cron.d/mp-edge-stats
  /usr/local/bin/mp-edge-stats door
  mv mp-iran-cached.conf mp-home-headers.conf mp-backup-headers.conf mp-store-headers.conf mp-iran-ranges.conf /etc/nginx/
  rm -f /etc/nginx/sites-enabled/default
  mkdir -p /var/www/acme
  [ -f /etc/nginx/mp-lan.key ] || openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -subj "/CN=mp-iran-api" -keyout /etc/nginx/mp-lan.key -out /etc/nginx/mp-lan.crt 2>/dev/null
  if grep -qE "listen (80|443);" /root/ir-relay/nginx.conf; then echo "refusing: the VPN relay still uses 80/443"; exit 1; fi
  mkdir -p /etc/letsencrypt/renewal-hooks/deploy
  printf "#!/bin/sh\nsystemctl reload nginx\n" > /etc/letsencrypt/renewal-hooks/deploy/reload-nginx
  chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx
  nginx -t
  systemctl enable nginx >/dev/null 2>&1
  systemctl restart nginx
  systemctl daemon-reload
  systemctl enable --now mp-blocked-map.timer >/dev/null 2>&1
  systemctl start mp-blocked-map.service
  docker ps --format "{{.Names}} {{.Status}}" | grep ir-relay
  ss -ltn | grep -E ":(80|443|9443) " | awk "{print \$4}" | tr "\n" " "; echo
  echo "iran: door + API layer up"' && break; sleep 4; done
