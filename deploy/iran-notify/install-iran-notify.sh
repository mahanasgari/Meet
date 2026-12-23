#!/usr/bin/env bash
# The code sender (mp-notify) on bl-iran + its nginx location on 9443.
# Run from anywhere: bash deploy/iran-notify/install-iran-notify.sh
# Needs there: /opt/mp-catalog/node (iran-catalog/install-iran.sh), postfix on
# 127.0.0.1:25, /etc/mp-sms.env (AMOOTSMS_TOKEN, AMOOTSMS_OTP_PATTERN=8048).
# Secrets stay on the server and are never shown.
#
# Then on Germany (the key and certificate go server to server, unseen):
#   ssh bl-iran 'grep ^NOTIFY_KEY= /etc/mp-notify.env' | ssh bl-de 'umask 077; k=$(cat); [ -n "$k" ] || exit 1
#     f=/root/music-bot.current.env; sed -i "/^NOTIFY_KEY=/d" $f; printf "%s\n" "$k" >> $f'
#   ssh bl-iran 'cat /etc/nginx/mp-lan.crt' | ssh bl-de 'docker exec -i -u root music-bot sh -c "cat > /shares/mp-notify-ca.crt && chmod 644 /shares/mp-notify-ca.crt"'
# add to /root/music-bot.current.env there:
#   NOTIFY_URL=https://91.216.159.91:9443/_notify
#   NOTIFY_CA=/shares/mp-notify-ca.crt
#   SMS_ENABLED=1
#   EMAIL_ENABLED=1
# and restart with update-worker.sh.
set -euo pipefail
cd "$(dirname "$0")"
retry() { for i in 1 2 3 4; do "$@" && return 0; sleep 5; done; return 1; }

retry scp -q mp-notify.mjs mp-notify.service ../iran-front/mp-iran-api.conf bl-iran:/tmp/
ssh bl-iran 'set -e
  test -x /opt/mp-catalog/node || { echo "missing /opt/mp-catalog/node"; exit 1; }
  grep -q "^AMOOTSMS_TOKEN=." /etc/mp-sms.env || { echo "missing AMOOTSMS_TOKEN in /etc/mp-sms.env"; exit 1; }
  grep -q "^AMOOTSMS_OTP_PATTERN=." /etc/mp-sms.env || { echo "missing AMOOTSMS_OTP_PATTERN in /etc/mp-sms.env"; exit 1; }
  chmod 600 /etc/mp-sms.env
  [ -s /etc/mp-notify.env ] || (umask 077; printf "NOTIFY_KEY=%s\nMAIL_FROM=\"MiniPlayer <no-reply@miniplayer.ir>\"\n" "$(openssl rand -hex 32)" > /etc/mp-notify.env)
  mkdir -p /opt/mp-notify
  install -m 644 /tmp/mp-notify.mjs /opt/mp-notify/
  install -m 644 /tmp/mp-notify.service /etc/systemd/system/
  cp /etc/nginx/conf.d/mp-iran-api.conf /root/mp-iran-api.conf.bak
  install -m 644 /tmp/mp-iran-api.conf /etc/nginx/conf.d/mp-iran-api.conf
  nginx -t || { cp /root/mp-iran-api.conf.bak /etc/nginx/conf.d/mp-iran-api.conf; exit 1; }
  rm -f /tmp/mp-notify.mjs /tmp/mp-notify.service /tmp/mp-iran-api.conf
  systemctl daemon-reload
  systemctl enable mp-notify >/dev/null 2>&1
  systemctl restart mp-notify
  systemctl reload nginx
  sleep 2; systemctl is-active mp-notify'
