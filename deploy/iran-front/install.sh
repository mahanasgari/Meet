#!/bin/bash
# Installs / updates the MiniPlayer Iran front door on the storage server (bl-store).
set -euo pipefail
cd "$(dirname "$0")"
scp -q mp-iran.conf bl-store:/etc/nginx/conf.d/mp-iran.conf
scp -q mp-iran-ranges.conf bl-store:/etc/nginx/mp-iran-ranges.conf
scp -q mp-backup-headers.conf bl-store:/etc/nginx/mp-backup-headers.conf
scp -q mp-home-headers.conf bl-store:/etc/nginx/mp-home-headers.conf
scp -q mp-us-headers.conf bl-store:/etc/nginx/mp-us-headers.conf
ssh bl-store 'set -e
  mkdir -p /var/cache/mp/songs /var/cache/mp/art /var/cache/mp/static /var/www/acme
  rm -rf /var/cache/mp/auth
  chown -R www-data:www-data /var/cache/mp
  rm -f /etc/nginx/conf.d/mp-acme.conf /etc/nginx/sites-enabled/default
  mkdir -p /etc/letsencrypt/renewal-hooks/deploy
  printf "#!/bin/sh\nsystemctl reload nginx\n" > /etc/letsencrypt/renewal-hooks/deploy/reload-nginx
  chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx
  nginx -t
  # A reload is refused at runtime when a cache path changed (nginx -t passes): restart then.
  : > /tmp/mp-reload.mark; systemctl reload nginx; sleep 2
  if [ /var/log/nginx/error.log -nt /tmp/mp-reload.mark ] && tail -3 /var/log/nginx/error.log | grep -q emerg; then systemctl restart nginx; echo "storage: nginx restarted"; else echo "storage: nginx reloaded"; fi'

# The 4 GB Iran server: API layer on 9443 only (80/443 = the VPN relay, untouched).
for i in 1 2 3; do scp -q mp-iran-api.conf mp-home-headers.conf mp-backup-headers.conf bl-iran:/tmp/ && break; sleep 3; done
for i in 1 2 3; do ssh bl-iran 'set -e
  mv /tmp/mp-iran-api.conf /etc/nginx/conf.d/mp-iran-api.conf
  mv /tmp/mp-home-headers.conf /tmp/mp-backup-headers.conf /etc/nginx/
  rm -f /etc/nginx/sites-enabled/default        # it listens on 80: the VPN relay owns 80
  [ -f /etc/nginx/mp-lan.key ] || openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -subj "/CN=mp-iran-api" -keyout /etc/nginx/mp-lan.key -out /etc/nginx/mp-lan.crt 2>/dev/null
  nginx -t
  if grep -rqE "listen +(\[::\]:)?(80|443)( |;)" /etc/nginx/conf.d /etc/nginx/sites-enabled; then echo "refusing: something listens on 80/443"; exit 1; fi
  systemctl enable nginx >/dev/null 2>&1
  systemctl restart nginx
  docker ps --format "{{.Names}} {{.Status}}" | grep ir-relay
  ss -ltn | grep -E ":9443 "
  echo "iran: API layer up"' && break; sleep 3; done
