#!/bin/bash
# Installs / updates the MiniPlayer Iran front door on the storage server (bl-store).
set -euo pipefail
cd "$(dirname "$0")"
scp -q mp-iran.conf bl-store:/etc/nginx/conf.d/mp-iran.conf
scp -q mp-iran-ranges.conf bl-store:/etc/nginx/mp-iran-ranges.conf
scp -q mp-backup-headers.conf bl-store:/etc/nginx/mp-backup-headers.conf
scp -q mp-home-headers.conf bl-store:/etc/nginx/mp-home-headers.conf
ssh bl-store 'set -e
  mkdir -p /var/cache/mp/songs /var/cache/mp/art /var/cache/mp/static /var/www/acme
  rm -rf /var/cache/mp/auth
  chown -R www-data:www-data /var/cache/mp
  rm -f /etc/nginx/conf.d/mp-acme.conf /etc/nginx/sites-enabled/default
  mkdir -p /etc/letsencrypt/renewal-hooks/deploy
  printf "#!/bin/sh\nsystemctl reload nginx\n" > /etc/letsencrypt/renewal-hooks/deploy/reload-nginx
  chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx
  nginx -t && systemctl reload nginx && echo "storage: nginx reloaded"'
