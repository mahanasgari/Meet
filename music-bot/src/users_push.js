// Home's listener files (shares/users: <syncId>.jsonl with skips, likes and
// completes, links.json) copied to the Iran store, so the recommender can run
// in Iran (song suggestions without asking Germany). Same link and key as
// store_push.js; only changed files travel (under 1 MB in all, 2026-12-22),
// with their modification times (the recommender reads only files touched in
// the last 90 days); files gone here are removed there.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { longFetch } from "./store_push.js";

const gzipAsync = promisify(gzip);
const FILE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;

/** { name: { size, mtimeMs } } of the plain files in [dir]. */
export function localFiles(dir) {
  const out = {};
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    if (!FILE_NAME.test(n) || n.endsWith(".tmp")) continue;
    try {
      const st = statSync(join(dir, n));
      if (st.isFile()) out[n] = { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
    } catch {}
  }
  return out;
}

/** Names whose size or time differ from [theirs]. */
export function changedFiles(mine, theirs) {
  return Object.keys(mine).filter((n) => !theirs[n] || theirs[n].size !== mine[n].size || theirs[n].mtimeMs !== mine[n].mtimeMs);
}

export function createUsersPush({ dir, url, key, fetchImpl = longFetch, intervalMs = 5 * 60_000, timeoutMs = 120_000, maxBatchBytes = 8 * 1024 * 1024, log = console, now = Date.now }) {
  const base = String(url).replace(/\/+$/, "");
  const headers = { "x-store-key": key };
  const st = { lastOkAt: null, lastError: null, fails: 0, files: 0, sent: 0, removed: 0 };
  let running = false;
  let stopped = false;

  async function tick() {
    if (running || stopped) return;
    running = true;
    try {
      const r = await fetchImpl(`${base}/files?dir=users`, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) throw new Error(`list HTTP ${r.status}`);
      const theirs = (await r.json()).files || {};
      const mine = localFiles(dir);
      const todo = changedFiles(mine, theirs);
      const gone = Object.keys(theirs).some((n) => !mine[n]);
      st.files = Object.keys(mine).length;
      // Batches by size; the last one carries the full list (removes what's gone here).
      const batches = [[]];
      let bytes = 0;
      for (const n of todo) {
        if (bytes > maxBatchBytes && batches.at(-1).length) {
          batches.push([]);
          bytes = 0;
        }
        batches.at(-1).push(n);
        bytes += mine[n].size;
      }
      if (!todo.length && !gone) {
        st.lastOkAt = now();
        st.lastError = null;
        st.fails = 0;
        return;
      }
      for (const [i, names] of batches.entries()) {
        const files = [];
        for (const name of names) {
          try {
            files.push({ name, mtimeMs: mine[name].mtimeMs, data: readFileSync(join(dir, name)).toString("base64") });
          } catch {} // removed meanwhile: the next round sends the list without it
        }
        const last = i === batches.length - 1;
        const body = await gzipAsync(Buffer.from(JSON.stringify({ files, ...(last ? { keep: Object.keys(mine) } : {}) })));
        const p = await fetchImpl(`${base}/files?dir=users`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json", "content-encoding": "gzip" },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!p.ok) throw new Error(`put HTTP ${p.status}`);
        const j = await p.json();
        st.sent += j.written || 0;
        st.removed += j.removed || 0;
      }
      st.lastOkAt = now();
      st.lastError = null;
      st.fails = 0;
    } catch (e) {
      st.fails++;
      st.lastError = String(e?.message || e).slice(0, 200);
      if (st.fails <= 3 || st.fails % 20 === 0) log.error?.(`[users-push] ${st.lastError} (failed ${st.fails}x in a row)`);
    } finally {
      running = false;
    }
  }

  const timer = intervalMs > 0 ? setInterval(tick, intervalMs) : null;
  timer?.unref?.();
  if (timer) setTimeout(tick, 30_000).unref?.();
  return {
    tick,
    status: () => ({ ...st }),
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
    },
  };
}

/** Started next to the store push (same STORE_PUSH_URL / STORE_PUSH_KEY); null when that is off. */
export function startUsersPush({ dir, env = process.env, ...opts }) {
  if (env.STORE_PUSH !== "1" || env.USERS_PUSH === "0" || !env.STORE_PUSH_URL || !env.STORE_PUSH_KEY) return null;
  return createUsersPush({ dir, url: env.STORE_PUSH_URL, key: env.STORE_PUSH_KEY, ...opts });
}
