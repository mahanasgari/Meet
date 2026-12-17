# Catalog store (step 1): full catalog copy on bl-store, fed by Germany

```
Germany music-bot --(every 60 s, gzip 1-5 MB batches)--> storage.miniplayer.ir/_catalog/ (nginx, Germany IP + key)
                                                          --> 127.0.0.1:8095 mp-catalog-store.mjs --> /srv/mp-catalog/catalog-full.db
```
Germany keeps working exactly as before; the push only reads its outbox. Nothing on Germany is pruned in this step.

## Files
- `music-bot/src/store_push.js`, `music-bot/src/catalog_counts.js` (Germany, in the container image)
- `deploy/catalog-store/mp-catalog-store.mjs` + `music-bot/src/catalog_sync.js` + `music-bot/src/catalog_counts.js` (store)
- `mp-catalog-store.service`, `mp-catalog-store.nginx.conf`, `seed.sh`, `verify.sh`

## Facts checked on bl-store (read-only, 2026-12-17)
- 490 GB disk, 437 GB free; 2 GB RAM (~650 MB available); python3 3.10, zstd, nginx present.
- **Node is NOT installed** (and apt offers only Node 12; the receiver needs Node 24 for `node:sqlite` sessions, same as Germany's bot).
  Python's sqlite3 cannot apply SQLite session changesets, so Node is required.
- Backups: `/srv/mp-backups/catalog-*.tar.zst` (+ `.check`, `check=ok songs=N`), 2.2-3.1 GB each, containing `catalog.db` + `catalog.db-wal`.
  The newest verified ones are from 9 Dec. **Germany's outbox keeps only 2 days (SYNC_KEEP_DAYS)**, so seed from a backup
  younger than that: wait for tonight's backup (a `.part` of 17 Dec was still uploading) and its `.check`, or the pusher
  will report `too_far_behind` (then re-seed from a newer one, or temporarily set SYNC_KEEP_DAYS=10 on Germany before the next night).

## Deploy order
1. **Node on the store** (no deploy/restart of anything else):
   on the PC download `node-v24.x-linux-x64.tar.xz` (same major as Germany's `node -v` in the container), extract `bin/node`, then
   `ssh bl-store 'mkdir -p /opt/mp-catalog /srv/mp-catalog'; scp node bl-store:/opt/mp-catalog/node; ssh bl-store 'chmod 755 /opt/mp-catalog/node; /opt/mp-catalog/node -v'`
   (If the store reaches `ir.archive.ubuntu.com` only: apt has no Node 24 there; use the scp route. The binary needs glibc >= 2.28; Ubuntu 22.04 has 2.35.)
2. **Receiver files**: `scp deploy/catalog-store/mp-catalog-store.mjs music-bot/src/catalog_sync.js music-bot/src/catalog_counts.js deploy/catalog-store/seed.sh bl-store:/opt/mp-catalog/`
   and `scp deploy/catalog-store/mp-catalog-store.service bl-store:/etc/systemd/system/`.
3. **Key**: make one (`openssl rand -hex 24`), put it on the store in `/etc/mp-catalog-store.env` as `STORE_PUSH_KEY=...` (chmod 600) and keep it for Germany's env (step 7).
4. **Seed** (receiver stopped; takes an hour or more on this disk, nice/ionice'd, needs ~7x archive size free): `ssh bl-store 'bash /opt/mp-catalog/seed.sh'`.
   It prints `position sync_from:home = P`.
5. **Start**: `systemctl daemon-reload; systemctl enable --now mp-catalog-store`; check
   `curl -s -H "X-Store-Key: $KEY" 127.0.0.1:8095/position?origin=home` -> `{"position":P}`, and `systemctl show mp-catalog-store -p MemoryCurrent`.
6. **nginx on the store**: paste `mp-catalog-store.nginx.conf` into the 443 server block of `/etc/nginx/sites-enabled/*` (the file installed from `deploy/iran-front/mp-iran.conf`;
   also add it to that repo file so the next `install.sh` keeps it), `nginx -t && systemctl reload nginx`.
   Test from Germany: `curl -s -H "X-Store-Key: $KEY" https://storage.miniplayer.ir/_catalog/position?origin=home` (from anywhere else: 403).
7. **Germany** (only after 1-6 work): add the index.js hook lines (below), put in its env file
   `STORE_PUSH=1`, `STORE_PUSH_URL=https://storage.miniplayer.ir/_catalog`, `STORE_PUSH_KEY=...`, and restart via `update-worker.sh` as usual.
   Without `STORE_PUSH=1` the code does nothing.
8. **Verify**: `MP_TOKEN=... STORE_KEY=... bash deploy/catalog-store/verify.sh` (needs the `/admin/catalog-rowids` hook), and `/admin/stats` -> `storePush`.

## Rollback
- Germany: remove `STORE_PUSH=1` and restart (or `stop()`); nothing else changed. The outbox is untouched.
- Store: `systemctl disable --now mp-catalog-store`, remove the nginx location, `rm -r /srv/mp-catalog` (the backups in /srv/mp-backups are separate).
- A bad seed: stop the service, `mv catalog-full.db catalog-full.db.bad`, run `seed.sh` again (it refuses to overwrite).

## What to watch
- `/admin/stats` -> `storePush`: `position` vs `lastSeq`, `lagSeconds` (should stay < ~300 s), `lastError`, `fails`, `sent`.
  `too_far_behind` = re-seed; `gap ...` / HTTP 409 = outbox rows missing (seed again, or `STORE_PUSH_ALLOW_GAP=1` for a relayed origin only after checking `verify.sh`).
- Log line every 10 min on Germany: `[store-push] position X/Y lag Ns ...`; on the store `journalctl -u mp-catalog-store`.
- Store RAM (MemoryMax 250M; if it restarts with OOM, lower `cache_size` in the .mjs) and free disk (WAL up to 128 MB).
- Link usage: gzip changesets are small in normal use (the catalog changes by MBs per hour); a big crawl day can push hundreds of MB.
- Germany's `sync-out.db` growth is unchanged (still 2-day retention).
