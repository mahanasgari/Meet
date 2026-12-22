// Pushes Germany's catalog changes to the storage server in Iran (bl-store),
// which keeps a full master copy of the catalog (deploy/catalog-store/).
//
// Germany records its changes in the sync outbox (catalog_sync.js). Every
// 60 s this asks the store how far it has them (GET <url>/position), reads
// the outbox rows after that in batches of 1-5 MB, gzips and POSTs them
// (<url>/apply). Nothing is kept here but the store's answer: after any
// failure, restart or replay the next round starts from what the store says
// (the store skips rows it already has).
//
// Changes Germany applied from other servers are not in its own outbox
// (they never echo), so index.js hands them to relay(origin, rows); they are
// spooled in a small file and pushed the same way under their own origin.
//
// The link to Iran is slow and flaky (3-8 Mbit/s): batches shrink after a
// failed one, grow back after good ones, each request has a long timeout,
// and between batches the event loop gets a turn (setImmediate).
//
// Env: STORE_PUSH=1 (on), STORE_PUSH_URL (e.g. https://storage.miniplayer.ir/_catalog),
//      STORE_PUSH_KEY (sent as X-Store-Key).
import { mkdirSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { encodeRows } from "./catalog_sync.js";

const gzipAsync = promisify(gzip);
const MIN_BATCH = 1 * 1024 * 1024;
const MAX_BATCH = 5 * 1024 * 1024;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;
const yieldLoop = () => new Promise((r) => setImmediate(r));

export const retryMs = (fails) => Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, Math.min(fails, 20) - 1));

/** Spool of rows applied from other servers, waiting to go to the store. */
class Relay {
  constructor(file) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS relay (origin TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, tbl TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY (origin, seq));`);
  }
  add(origin, rows) {
    const ins = this.db.prepare("INSERT OR IGNORE INTO relay(origin, seq, at, tbl, data) VALUES(?,?,?,?,?)");
    this.db.exec("BEGIN");
    try {
      for (const r of rows) ins.run(origin, r.seq, r.at, r.tbl, r.data);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  origins() {
    return this.db.prepare("SELECT DISTINCT origin FROM relay").all().map((r) => r.origin);
  }
  read(origin, since, maxBytes) {
    const rows = [];
    let size = 0;
    for (const r of this.db.prepare("SELECT seq, at, tbl, data FROM relay WHERE origin=? AND seq>? ORDER BY seq LIMIT 2000").iterate(origin, since)) {
      if (rows.length && size + r.data.length > maxBytes) break;
      rows.push(r);
      size += r.data.length;
    }
    return rows;
  }
  /** Drops what the store has (<= [upTo]) and anything older than [keepMs]. */
  trim(origin, upTo, now, keepMs) {
    this.db.prepare("DELETE FROM relay WHERE origin=? AND (seq<=? OR at<?)").run(origin, upTo, now - keepMs);
  }
  pending(origin, since) {
    return Number(this.db.prepare("SELECT COUNT(*) n FROM relay WHERE origin=? AND seq>?").get(origin, since).n);
  }
  close() {
    this.db.close();
  }
}

/**
 * [feed]: Germany's ChangeFeed. Returns { stop, status, relay, tick }.
 * opts: url, key, fetchImpl, intervalMs, relayFile, allowGap, log, now,
 *       timeoutMs, maxBatchBytes.
 */
/**
 * A small fetch for the store link without undici's own 5-minute limit on
 * the answer's headers: the store answers /apply only after applying the
 * batch, which took 4-13 min on bl-store's disk, so every such batch read as
 * "fetch failed" (the store committed it anyway) and the round backed off.
 * The caller's [signal] is the only time limit. Supports what store_push
 * uses: method, headers, Buffer/Uint8Array body; .ok .status .json() .text().
 */
export function longFetch(url, { method = "GET", headers = {}, body = null, signal } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(u, { method, headers: body ? { ...headers, "content-length": body.length } : headers });
    const abort = () => req.destroy(signal.reason instanceof Error ? signal.reason : new Error("The operation was aborted due to timeout"));
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    req.on("error", (e) => {
      signal?.removeEventListener("abort", abort);
      reject(e);
    });
    req.on("response", (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => {
        signal?.removeEventListener("abort", abort);
        const buf = Buffer.concat(chunks);
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: async () => buf.toString("utf8"), json: async () => JSON.parse(buf.toString("utf8")) });
      });
    });
    req.end(body ? Buffer.from(body.buffer ?? body, body.byteOffset ?? 0, body.length) : undefined);
  });
}

export function createStorePush({ feed, url, key, fetchImpl = longFetch, intervalMs = 60_000, relayFile = null, allowGap = false, log = console, now = Date.now, timeoutMs = 600_000, maxBatchBytes = MAX_BATCH, summaryMs = 10 * 60_000, maxBatchesPerTick = 60 }) {
  const base = String(url || "").replace(/\/+$/, "");
  const relayDb = relayFile ? new Relay(relayFile) : null;
  const st = {
    enabled: true,
    position: null, // store's position for Germany's own origin
    lastSeq: 0,
    pendingRows: 0,
    lagSeconds: 0,
    lastError: null,
    lastErrorAt: null,
    lastOkAt: null,
    // When the store's position last moved forward. During a long catch-up
    // a whole round rarely ends clean (the store's slow disk), but this moves.
    lastProgressAt: null,
    fails: 0,
    nextTryAt: 0,
    batchBytes: Math.min(maxBatchBytes, 4 * 1024 * 1024),
    sent: { batches: 0, rows: 0, bytes: 0, gzBytes: 0 },
    relayed: {}, // origin -> position at the store
    relayErrors: {}, // origin -> { error, at (first failure) }: kept apart from the round's own result
  };
  const summary = { batches: 0, rows: 0, gzBytes: 0, errors: 0 };
  let running = false;
  let timer = null;
  let sumTimer = null;
  let stopped = false;
  const headers = { "x-store-key": key };

  async function getPosition(origin) {
    // As long as a batch: the store answers only after the batch it is
    // applying (one blocking transaction, minutes on bl-store's disk); 20 s
    // failed every round while it caught up (2026-12-21).
    const r = await fetchImpl(`${base}/position?origin=${encodeURIComponent(origin)}`, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new Error(`position HTTP ${r.status}`);
    const j = await r.json();
    if (!Number.isFinite(j.position)) throw new Error("bad position answer");
    return Number(j.position);
  }

  async function post(origin, rows) {
    const raw = encodeRows(rows);
    const body = await gzipAsync(raw);
    const r = await fetchImpl(`${base}/apply?origin=${encodeURIComponent(origin)}${allowGap ? "&allow_gap=1" : ""}`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/octet-stream", "content-encoding": "gzip" },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) {
      let detail = "";
      try {
        detail = (await r.text()).slice(0, 120);
      } catch {}
      throw new Error(`apply HTTP ${r.status} ${detail}`.trim());
    }
    const j = await r.json();
    if (!Number.isFinite(j.position)) throw new Error("bad apply answer");
    st.sent.batches++;
    st.sent.rows += rows.length;
    st.sent.bytes += raw.length;
    st.sent.gzBytes += body.length;
    summary.batches++;
    summary.rows += rows.length;
    summary.gzBytes += body.length;
    return Number(j.position);
  }

  /** Pushes everything pending for one origin; [readRows](since, maxBytes) gives the rows. */
  async function pushOrigin(origin, readRows, onPosition) {
    let pos = await getPosition(origin);
    onPosition(pos);
    for (let i = 0; i < maxBatchesPerTick && !stopped; i++) {
      const rows = readRows(pos, st.batchBytes);
      if (!rows.length) return pos;
      if (i === 0 && rows[0].seq > pos + 1 && !allowGap) {
        throw new Error(`gap for ${origin}: store at ${pos}, outbox starts at ${rows[0].seq}`);
      }
      if (rows[0].at != null) st.lagSeconds = Math.max(0, Math.round((now() - rows[0].at) / 1000));
      const next = await post(origin, rows);
      pos = Math.max(pos, next);
      onPosition(pos);
      st.batchBytes = Math.min(maxBatchBytes, Math.round(st.batchBytes * 1.5)); // good link: bigger batches
      await yieldLoop();
    }
    return pos;
  }

  async function tick() {
    if (running || stopped) return;
    if (now() < st.nextTryAt) return;
    running = true;
    try {
      st.lagSeconds = 0;
      const own = feed.origin;
      const first = feed.firstSeq();
      const pos = await pushOrigin(
        own,
        (since, maxBytes) => {
          // The outbox is pruned after a few days: a store further behind than that needs a fresh seed.
          if (first > 0 && since + 1 < first && !allowGap) throw new Error(`too_far_behind: store at ${since}, outbox starts at ${first}`);
          return feed.read(since, { maxBytes });
        },
        (p) => {
          if (st.position == null || p > st.position) st.lastProgressAt = now();
          st.position = p;
        },
      );
      st.lastSeq = feed.lastSeq();
      st.pendingRows = Math.max(0, st.lastSeq - pos);
      if (relayDb) {
        // Each relayed origin on its own: one stuck peer (a gap, an old
        // table layout) used to fail the round and hold back every other
        // (Turkey blocked the US, 2026-12-22).
        for (const origin of relayDb.origins()) {
          try {
            const p = await pushOrigin(origin, (since, maxBytes) => relayDb.read(origin, since, maxBytes), (v) => (st.relayed[origin] = v));
            relayDb.trim(origin, p, now(), 7 * 864e5);
            st.pendingRows += relayDb.pending(origin, p);
            delete st.relayErrors[origin];
          } catch (e) {
            const msg = String(e?.message || e).slice(0, 200);
            if (st.relayErrors[origin]?.error !== msg) log.error?.(`[store-push] relay ${origin}: ${msg}`);
            st.relayErrors[origin] = { error: msg, at: st.relayErrors[origin]?.at ?? now() };
            if (stopped) throw e;
          }
        }
      }
      if (st.pendingRows === 0) st.lagSeconds = 0;
      st.fails = 0;
      st.lastError = null;
      st.lastOkAt = now();
    } catch (e) {
      st.fails++;
      st.lastError = String(e?.message || e).slice(0, 200);
      st.lastErrorAt = now();
      st.batchBytes = Math.max(MIN_BATCH, Math.round(st.batchBytes / 2)); // flaky link: smaller batches
      st.nextTryAt = now() + (st.fails > 1 ? retryMs(st.fails) : 0);
      summary.errors++;
      if (st.fails <= 3 || st.fails % 20 === 0) log.error?.(`[store-push] ${st.lastError} (failed ${st.fails}x in a row)`);
    } finally {
      running = false;
    }
  }

  function status() {
    try {
      st.lastSeq = feed.lastSeq();
    } catch {}
    return { ...st, sent: { ...st.sent }, relayed: { ...st.relayed }, relayErrors: { ...st.relayErrors }, retryInS: Math.max(0, Math.round((st.nextTryAt - now()) / 1000)) };
  }

  timer = setInterval(tick, intervalMs);
  timer.unref?.();
  setTimeout(tick, 5000).unref?.();
  sumTimer = setInterval(() => {
    const s = status();
    log.log?.(`[store-push] position ${s.position}/${s.lastSeq} lag ${s.lagSeconds}s; ${summary.batches} batches, ${summary.rows} rows, ${(summary.gzBytes / 1048576).toFixed(1)} MB sent, ${summary.errors} errors${s.lastError ? `; last error: ${s.lastError}` : ""}`);
    summary.batches = summary.rows = summary.gzBytes = summary.errors = 0;
  }, summaryMs);
  sumTimer.unref?.();

  return {
    tick,
    status,
    /** Rows this server applied from another server's outbox (so they reach the store too). */
    relay(origin, rows) {
      try {
        relayDb?.add(origin, rows);
      } catch (e) {
        log.error?.(`[store-push] relay spool: ${e.message}`);
      }
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      clearInterval(sumTimer);
      relayDb?.close();
    },
  };
}

let current = null;

/** Starts the push when STORE_PUSH=1 (or opts.enabled) and url + key are set; returns it or null. */
export function start(opts = {}) {
  const env = opts.env || process.env;
  const enabled = opts.enabled ?? env.STORE_PUSH === "1";
  const url = opts.url ?? env.STORE_PUSH_URL;
  const key = opts.key ?? env.STORE_PUSH_KEY;
  if (!enabled || !opts.feed) return null;
  if (!url || !key) {
    (opts.log || console).error?.("[store-push] STORE_PUSH=1 but STORE_PUSH_URL / STORE_PUSH_KEY missing: not started");
    return null;
  }
  current?.stop();
  // Iran storage's disk applies ~2-4 changes a second (13 GB catalog, ~45
  // indexes): a 1 MB batch can take minutes. The store commits it even when
  // we stop waiting, but every timeout counts as a failure and backs off.
  const timeoutMs = Number(env.STORE_PUSH_TIMEOUT_S) > 0 ? Number(env.STORE_PUSH_TIMEOUT_S) * 1000 : undefined;
  current = createStorePush({ allowGap: env.STORE_PUSH_ALLOW_GAP === "1", relayFile: env.STORE_PUSH_RELAY_FILE || null, ...(timeoutMs ? { timeoutMs } : {}), ...opts, url, key });
  return current;
}

export function stop() {
  current?.stop();
  current = null;
}

/** For /admin/stats. */
export function storePushStatus() {
  return current ? current.status() : { enabled: false };
}
