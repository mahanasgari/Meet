// In-memory cache for calls to slow third-party upstreams (YouTube search,
// innertube, thumbnails): LRU with entry + byte caps, TTL, coalescing of
// identical in-flight calls, stale-while-revalidate, short negative caching.

export class UpstreamCache {
  /**
   * @param {object} [o]
   * @param {number} [o.maxEntries]
   * @param {number} [o.maxBytes]
   * @param {number} [o.staleFactor] serve a stale entry up to ttl*staleFactor old
   * @param {number} [o.negativeMs]  how long a failure is remembered
   * @param {() => number} [o.now]
   */
  constructor({ maxEntries = 2000, maxBytes = 40 * 1024 * 1024, staleFactor = 2, negativeMs = 30_000, now = Date.now } = {}) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.staleFactor = staleFactor;
    this.negativeMs = negativeMs;
    this.now = now;
    /** @type {Map<string, {value: any, bytes: number, at: number, ttl: number, retryAt: number}>} */
    this.entries = new Map(); // insertion order = LRU order
    /** @type {Map<string, Promise<any>>} */
    this.inflight = new Map();
    /** @type {Map<string, {until: number, error: any}>} */
    this.negative = new Map();
    this.bytes = 0;
    /** @type {Map<string, {hit: number, miss: number, stale: number, coalesced: number, error: number, negative: number}>} */
    this.stats = new Map();
  }

  _stat(route) {
    let s = this.stats.get(route);
    if (!s) this.stats.set(route, (s = { hit: 0, miss: 0, stale: 0, coalesced: 0, error: 0, negative: 0 }));
    return s;
  }

  _drop(key) {
    const e = this.entries.get(key);
    if (!e) return;
    this.bytes -= e.bytes;
    this.entries.delete(key);
  }

  _store(key, value, bytes, ttl, maxEntryBytes) {
    this._drop(key);
    if (bytes > this.maxBytes || bytes > maxEntryBytes) return;
    this.entries.set(key, { value, bytes, at: this.now(), ttl, retryAt: 0 });
    this.bytes += bytes;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      this._drop(this.entries.keys().next().value);
    }
  }

  /**
   * Cached value for [key], loading it with [load] when missing/expired.
   * [load] resolves `{ value, bytes?, cache? }` (cache:false = answer but do
   * not store, e.g. a 4xx) or throws (failure is remembered for negativeMs and
   * rethrown to every caller in that window).
   * @returns {Promise<{ value: any, state: "HIT" | "MISS" | "STALE" | "COALESCED" }>}
   */
  async get(key, load, { ttlMs, route = "-", maxEntryBytes = Infinity } = {}) {
    const st = this._stat(route);
    const now = this.now();
    const e = this.entries.get(key);
    if (e) {
      const age = now - e.at;
      if (age <= e.ttl) {
        this.entries.delete(key);
        this.entries.set(key, e); // refresh LRU position
        st.hit++;
        return { value: e.value, state: "HIT" };
      }
      if (age <= e.ttl * this.staleFactor) {
        this.entries.delete(key);
        this.entries.set(key, e);
        if (now >= e.retryAt && !this.inflight.has(key)) {
          this._run(key, load, ttlMs, maxEntryBytes, st).catch(() => {
            e.retryAt = this.now() + this.negativeMs; // keep serving stale, don't hammer
          });
        }
        st.stale++;
        return { value: e.value, state: "STALE" };
      }
      this._drop(key);
    }
    const neg = this.negative.get(key);
    if (neg) {
      if (neg.until > now) {
        st.negative++;
        throw neg.error;
      }
      this.negative.delete(key);
    }
    const running = this.inflight.get(key);
    if (running) {
      st.coalesced++;
      const r = await running;
      return { value: r.value, state: "COALESCED" };
    }
    st.miss++;
    const r = await this._run(key, load, ttlMs, maxEntryBytes, st);
    return { value: r.value, state: "MISS" };
  }

  _run(key, load, ttlMs, maxEntryBytes, st) {
    const p = (async () => {
      try {
        const r = await load();
        if (r.cache !== false) this._store(key, r.value, r.bytes ?? 0, ttlMs, maxEntryBytes);
        return r;
      } catch (error) {
        st.error++;
        this.negative.set(key, { until: this.now() + this.negativeMs, error });
        if (this.negative.size > 1000) this.negative.delete(this.negative.keys().next().value);
        throw error;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, p);
    return p;
  }

  /** One log line per route since the last call (null when idle); resets counters. */
  summary() {
    const parts = [];
    for (const [route, s] of this.stats) {
      if (s.hit + s.miss + s.stale + s.coalesced + s.error + s.negative === 0) continue;
      parts.push(`${route} hit=${s.hit} stale=${s.stale} miss=${s.miss} coalesced=${s.coalesced} err=${s.error} negHit=${s.negative}`);
    }
    this.stats.clear();
    return parts.length ? `[upstream-cache] ${parts.join(" | ")} (entries=${this.entries.size} ${(this.bytes / 1048576).toFixed(1)}MB)` : null;
  }
}

/** Stable JSON: sorted keys, volatile fields removed at any depth. */
export function stableJson(v, drop = VOLATILE_KEYS) {
  if (Array.isArray(v)) return `[${v.map((x) => stableJson(x, drop)).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v)
      .filter((k) => !drop.has(k) && v[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(v[k], drop)}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** Fields that identify a visitor/session/moment, not the question asked. */
export const VOLATILE_KEYS = new Set([
  "visitorData",
  "clickTracking",
  "clickTrackingParams",
  "clientScreenNonce",
  "timeZone",
  "utcOffsetMinutes",
  "requestTimeMs",
  "timestamp",
  "ts",
  "playbackContext",
  "adSignalsInfo",
  "request",
  "user",
  "remoteHost",
  "deviceMake",
  "deviceModel",
  "userAgent",
  "osName",
  "osVersion",
  "browserName",
  "browserVersion",
  "originalUrl",
  "configInfo",
]);
