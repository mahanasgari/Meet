#!/bin/bash
# Installs the IPv6-rotating proxy on Germany (bl-de). The /64 is read from
# the server's own global IPv6 address, so a new block (Hetzner reroll) only
# needs this script run again.
set -euo pipefail
cd "$(dirname "$0")"
python3 -m py_compile mp-v6proxy.py
scp -q mp-v6proxy.py bl-de:/usr/local/bin/mp-v6proxy.py
scp -q mp-v6proxy.service bl-de:/etc/systemd/system/mp-v6proxy.service
ssh bl-de 'set -e
  pfx=$(ip -6 addr show dev eth0 scope global | sed -n "s/.*inet6 \([0-9a-f:]*\)\/64.*/\1/p" | head -1 | sed "s/::[0-9a-f]*$/::\/64/")
  [ -n "$pfx" ] || { echo "no /64 found"; exit 1; }
  printf "MP_V6_PREFIX=%s\nMP_V6_LISTEN=172.17.0.1:14600\n" "$pfx" > /etc/mp-v6proxy.env
  chmod 755 /usr/local/bin/mp-v6proxy.py
  systemctl daemon-reload
  systemctl enable --now mp-v6proxy >/dev/null 2>&1
  systemctl restart mp-v6proxy
  sleep 2
  systemctl is-active mp-v6proxy
  cat /etc/mp-v6proxy.env
  ss -ltn | grep 14600'
