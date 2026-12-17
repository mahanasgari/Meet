#!/usr/bin/env bash
# Compares per-table MAX(rowid) (+COUNT on small tables) of Germany and the store.
# Run from the PC:  MP_TOKEN=<master token> STORE_KEY=<store key> bash verify.sh
# Germany: GET /admin/catalog-rowids (read-only, a few ms; see music-bot/src/catalog_counts.js)
# Store:   GET /rowids through ssh -> 127.0.0.1:8095 (nothing public needed)
# Tables may differ by what changed since the store's last position: it prints
# "behind" (store lower, normal while lag > 0) vs "AHEAD/DIFF" (investigate).
set -euo pipefail
HOME_URL=${HOME_URL:-https://music.cloudproducts.ir/extractor}
: "${MP_TOKEN:?}" "${STORE_KEY:?}"
G=$(mktemp); S=$(mktemp); trap 'rm -f "$G" "$S"' EXIT
curl -fsS --max-time 20 -H "Authorization: Bearer $MP_TOKEN" "$HOME_URL/admin/catalog-rowids" > "$G"
ssh -o BatchMode=yes bl-store "curl -fsS --max-time 60 -H 'X-Store-Key: $STORE_KEY' http://127.0.0.1:8095/rowids" > "$S"
python3 -I - "$G" "$S" <<'PY'
import json, sys
g, s = (json.load(open(p)) for p in sys.argv[1:3])
print("positions germany:", g["positions"], " store:", s["positions"])
bad = 0
for t in sorted(set(g["tables"]) | set(s["tables"])):
    a, b = g["tables"].get(t), s["tables"].get(t)
    if not a or not b:
        print(f"{t:28} MISSING on {'germany' if not a else 'store'}"); bad += 1; continue
    ga, sb = a.get("maxRowid"), b.get("maxRowid")
    ca, cb = a.get("count"), b.get("count")
    if ga == sb and ca == cb: continue
    tag = "behind" if (sb or 0) < (ga or 0) else "AHEAD/DIFF"
    print(f"{t:28} {tag}: germany max={ga} count={ca}  store max={sb} count={cb}")
    bad += tag != "behind"
print("OK" if not bad else f"{bad} table(s) to look at")
sys.exit(1 if bad else 0)
PY
