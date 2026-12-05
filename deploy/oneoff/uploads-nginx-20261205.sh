#!/usr/bin/env bash
# Song uploads (60 MB a file): let them through the web fronts.
#  - Germany, Turkey, US: a /extractor/uploads location allowing 64 MB (the
#    rest of /extractor/ stays at 2 MB) in every site that serves /extractor/.
#  - Iran storage + Iran door/API: 20 MB -> 64 MB.
# Each server: nginx -t first; on a failed check the old files come back.
set -uo pipefail
cd "$(dirname "$0")/.."

read -r -d '' ADD <<'PY'
import re, sys, glob
block = '''    # Listeners' song uploads (the bot allows 60 MB a file and checks it).
    location = /extractor/uploads {
        proxy_pass http://127.0.0.1:4100/uploads$is_args$args;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_request_buffering off;
        proxy_read_timeout 300s;
        client_max_body_size 64m;
    }
'''
for f in glob.glob('/etc/nginx/sites-enabled/*'):
    s = open(f).read()
    if 'location /extractor/ {' not in s or 'location = /extractor/uploads' in s:
        continue
    open(f + '.pre-uploads', 'w').write(s)
    s = s.replace('    location /extractor/ {', block + '    location /extractor/ {')
    open(f, 'w').write(s)
    print('   ' + f)
PY

for h in bl-de bl-tr bl-us; do
  echo "== $h"
  ssh $h "python3 -c \"\$(cat)\" && if nginx -t 2>/dev/null; then systemctl reload nginx && echo '   reloaded'; else for b in /etc/nginx/sites-enabled/*.pre-uploads; do [ -f \"\$b\" ] && mv \"\$b\" \"\${b%.pre-uploads}\"; done; nginx -t; echo '   FAILED: restored'; fi; rm -f /etc/nginx/sites-enabled/*.pre-uploads" <<<"$ADD" 2>&1
done

echo "== Iran storage"
scp -q iran-front/mp-iran.conf bl-store:/tmp/mp-iran.conf
ssh bl-store 'cp /etc/nginx/conf.d/mp-iran.conf /root/mp-iran.conf.bak && mv /tmp/mp-iran.conf /etc/nginx/conf.d/mp-iran.conf
  if nginx -t 2>/dev/null; then systemctl reload nginx; echo "   reloaded"; else cp /root/mp-iran.conf.bak /etc/nginx/conf.d/mp-iran.conf; nginx -t; echo "   FAILED: restored"; fi' 2>&1

echo "== Iran door + API"
scp -q iran-front/mp-iran-door.conf iran-front/mp-iran-api.conf bl-iran:/tmp/
ssh bl-iran 'cd /etc/nginx/conf.d && cp mp-iran-door.conf /root/mp-iran-door.conf.bak && cp mp-iran-api.conf /root/mp-iran-api.conf.bak
  mv /tmp/mp-iran-door.conf /tmp/mp-iran-api.conf /etc/nginx/conf.d/
  if nginx -t 2>/dev/null; then systemctl reload nginx; echo "   reloaded"; else cp /root/mp-iran-door.conf.bak mp-iran-door.conf; cp /root/mp-iran-api.conf.bak mp-iran-api.conf; nginx -t; echo "   FAILED: restored"; fi' 2>&1
