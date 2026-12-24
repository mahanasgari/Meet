// Reads from the store's full catalog copy (mp-iran-catalog on bl-store) for
// songs home no longer keeps: home is thinned to the songs people use, the
// store keeps every one (catalog_prune.js). Same JSON home gives.
//
// STORE_READ_URL = https://storage.miniplayer.ir/_catalog_read (nginx there:
// Germany's IP only, straight to the reader; it never sends a miss back here,
// so there is no loop). Auth: the server key (MUSIC_API_TOKEN, the same there).

const YT_ID = /^[A-Za-z0-9_-]{11}$/;

export class StoreReads {
  constructor({ url, token, fetchImpl = fetch, timeoutMs = 1500, now = Date.now, maxCache = 2000, ttlMs = 10 * 60_000, log = console }) {
    if (!url || !token) throw new Error("StoreReads: url and token");
    this.url = url.replace(/\/+$/, "");
    this.token = token;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.maxCache = maxCache;
    this.ttlMs = ttlMs;
    this.log = log;
    this.cache = new Map(); // key -> { at, status, body }
    this.stats = { asked: 0, found: 0, missed: 0, failed: 0, cached: 0 };
  }

  /**
   * GET [path]?id=[id] from the store: { status, body } for 200 and 404, or
   * null when the store didn't answer in time (the caller answers itself).
   */
  async song(path, id, { user = null } = {}) {
    if (!YT_ID.test(id || "")) return null;
    const key = `${path} ${id} ${user || ""}`;
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < this.ttlMs) {
      this.stats.cached++;
      return { status: hit.status, body: hit.body };
    }
    this.stats.asked++;
    try {
      const headers = { Authorization: `Bearer ${this.token}`, Accept: "application/json" };
      if (user && /^[a-f0-9]{12}$/.test(user)) headers["X-MP-User"] = user;
      const r = await this.fetch(`${this.url}${path}?id=${encodeURIComponent(id)}`, { headers, signal: AbortSignal.timeout(this.timeoutMs) });
      if (r.status !== 200 && r.status !== 404) {
        r.body?.cancel?.().catch?.(() => {});
        this.stats.failed++;
        return null;
      }
      const body = await r.json();
      this.stats[r.status === 200 ? "found" : "missed"]++;
      this.cache.set(key, { at: this.now(), status: r.status, body });
      if (this.cache.size > this.maxCache) this.cache.delete(this.cache.keys().next().value);
      return { status: r.status, body };
    } catch (e) {
      this.stats.failed++;
      if (this.stats.failed % 50 === 1) this.log.warn?.(`[store-reads] ${path}: ${String(e?.message || e).slice(0, 120)}`);
      return null;
    }
  }
}
