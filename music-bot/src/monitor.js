// Home-server monitor: checks every music server (and any extra service)
// every couple of minutes, keeps 30 days of up/down history, pulls each
// worker's /admin/stats for the dashboard and raises alerts (saved, and
// sent to Telegram when a bot is configured).
import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runProbes } from "./probes.js";

const CHECK_MS = 2 * 60_000;
const KEEP_DAYS = 30;
const DOWN_AFTER = 3; // failed checks in a row before "down"
const HEALTH_TIMEOUT_MS = 25_000;
const LATE_MS = 20_000; // a check cycle starting this much late: home itself was stalled
const LAG_MS = 8_000; // the event loop stood still this long during a cycle
/** Targets served by this very process (the monitor runs inside home). */
const HOME_IDS = new Set(["home", "germany", "germany-cloudflare"]);
export const isHomeGroup = (t) => t?.role === "home" || HOME_IDS.has(t?.id);

/**
 * Was this check cycle spoiled by home's own stall (pure, for tests)?
 * lateMs: how late the cycle started; lagMs: worst event-loop delay seen during
 * it; results: [{id, role, ok}] health results of every target.
 * Returns {skipAll, skipOthers, reason}: skipAll = no failure counts this
 * cycle; skipOthers = failures of targets outside the home group don't count
 * (home, germany and germany-cloudflare all failed at once = home was frozen,
 * not everyone else down). A home-group target failing alone still counts.
 */
export function cycleVerdict({ lateMs = 0, lagMs = 0, results = [] } = {}) {
  if (lateMs > LATE_MS) return { skipAll: true, skipOthers: true, reason: `check started ${Math.round(lateMs / 1000)} s late` };
  if (lagMs > LAG_MS) return { skipAll: true, skipOthers: true, reason: `event loop stood still ${Math.round(lagMs / 1000)} s` };
  const home = results.filter(isHomeGroup);
  if (home.length && home.every((r) => !r.ok)) return { skipAll: false, skipOthers: true, reason: "home targets all failed together" };
  return { skipAll: false, skipOthers: false, reason: null };
}
const dayKey = (t) => new Date(t).toISOString().slice(0, 10);

/** An Iran edge server (label "Iran", "Iran (storage)"): nginx, no music bot. */
export const isEdge = (t) => /^iran\b/i.test(String(t?.label || ""));

/** "Germany" → "germany", "United States" → "united-states". */
export const slug = (s) =>
  String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "server";

/** "Meet=https://x/api/health,Other=https://y" → targets. */
export function parseServices(spec) {
  return String(spec || "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const i = p.indexOf("=");
      const label = i > 0 ? p.slice(0, i).trim() : p;
      const url = i > 0 ? p.slice(i + 1).trim() : p;
      return { id: slug(label), label, url, role: "service" };
    })
    .filter((t) => /^https?:\/\//.test(t.url));
}

/** Plain-language alert decisions for one check (pure, for tests). */
export function nextAlerts(prev, cur, label) {
  const out = [];
  if (prev.down !== cur.down) {
    if (cur.down) out.push({ level: "down", text: `${label} is down (${cur.error || "no answer"})` });
    else if (prev.downSince) {
      const mins = Math.max(1, Math.round((Date.parse(cur.checkedAt) - Date.parse(prev.downSince)) / 60_000));
      out.push({ level: "up", text: `${label} is back after ${mins} min` });
    }
  }
  if (prev.ytBlocked !== cur.ytBlocked && cur.ytBlocked !== undefined && prev.ytBlocked !== undefined) {
    out.push(
      cur.ytBlocked
        ? { level: "warn", text: `YouTube is failing on ${label}: ${cur.ytDetail || "test failed"}` }
        : { level: "up", text: `YouTube works again on ${label}` },
    );
  }
  return out;
}

const MB = 1024 ** 2;
const GB = 1024 ** 3;
const isNum = (n) => typeof n === "number" && Number.isFinite(n);

/**
 * Memory and disk alerts with hysteresis (pure). prev: last {memLow, diskLow}
 * (undefined on the first observation). Missing mem/disk keeps the old state.
 * Returns { state: {memLow, diskLow}, alerts }.
 */
export function resourceAlerts(prev, server, label) {
  const alerts = [];
  // prev undefined starts from "not low", so a low first reading warns once
  // and a healthy first reading is silent (no "OK again").
  const state = { memLow: !!prev?.memLow, diskLow: !!prev?.diskLow };

  const mem = server?.mem;
  if (isNum(mem?.free) && isNum(mem?.total) && mem.total > 0) {
    const low = mem.free < Math.max(150 * MB, 0.07 * mem.total);
    const ok = mem.free > Math.max(250 * MB, 0.12 * mem.total);
    if (state.memLow && ok) {
      state.memLow = false;
      alerts.push({ level: "up", text: `Memory OK again on ${label} (${Math.round(mem.free / MB)} MB free)` });
    } else if (!state.memLow && low) {
      state.memLow = true;
      alerts.push({
        level: "warn",
        text: `Memory low on ${label}: ${Math.round(mem.free / MB)} MB free of ${(mem.total / GB).toFixed(1)} GB`,
      });
    }
  }

  const disk = server?.disk;
  if (isNum(disk?.free) && isNum(disk?.total) && disk.total > 0) {
    // Warned early (85% used): a full disk crash-loops the server, and
    // builds, old images and nightly backups eat GBs between checks
    // (Germany went from fine to full overnight, 2026-12-04).
    const low = disk.free < Math.max(3 * GB, 0.15 * disk.total);
    const ok = disk.free > Math.max(4.5 * GB, 0.2 * disk.total);
    if (state.diskLow && ok) {
      state.diskLow = false;
      alerts.push({ level: "up", text: `Disk space OK again on ${label} (${(disk.free / GB).toFixed(1)} GB free)` });
    } else if (!state.diskLow && low) {
      state.diskLow = true;
      alerts.push({ level: "warn", text: `Disk almost full on ${label}: ${(disk.free / GB).toFixed(1)} GB left` });
    }
  }

  return { state, alerts };
}

/**
 * Iran storage copy alerts (pure). [sp]: Germany's /admin/stats storePush.
 * Refused batches (schema / gap / too far behind) can't fix themselves and
 * warn after 2 rounds; link trouble warns after 2 h without a good round or
 * 12 h behind. The store used to drop a schema mismatch silently: 2 days of
 * songs went missing unseen (2026-12-19). Returns { bad, alerts }.
 */
export function storePushAlerts(prevBad, sp, label, now = Date.now()) {
  if (!sp?.enabled) return { bad: false, alerts: [] };
  const err = sp.lastError || "";
  const refused = (sp.fails || 0) >= 2 && /schema|gap|too_far_behind/.test(err);
  // Moving forward counts as fine even when rounds end in errors.
  const lastGood = Math.max(sp.lastOkAt || 0, sp.lastProgressAt || 0);
  const stuck = (sp.fails || 0) >= 5 && (!lastGood || now - lastGood > 2 * 3600e3);
  const behind = (sp.lagSeconds || 0) > 12 * 3600;
  const bad = refused || stuck || behind;
  const alerts = [];
  if (bad && !prevBad) {
    const why = refused
      ? `the store refuses the changes (${err.slice(0, 160)})`
      : stuck
        ? `no progress for ${lastGood ? `${Math.round((now - lastGood) / 3600e3)} h` : "a while"} (${err.slice(0, 120) || "no answer"})`
        : `${Math.round(sp.lagSeconds / 3600)} h behind`;
    alerts.push({ level: "warn", text: `Iran storage catalog copy is not keeping up with ${label}: ${why}` });
  } else if (!bad && prevBad && !sp.fails) {
    alerts.push({ level: "up", text: `Iran storage catalog copy is up to date with ${label} again` });
  }
  return { bad: bad || (!!prevBad && !!sp.fails), alerts };
}

const PROBE_NAMES = { search: "Search", artist: "Artist pages", next: "Suggestions", audio: "Audio" };

/**
 * Probe alert decisions (pure). prevFails: {kind: consecutive failures}.
 * Returns { fails, alerts }: warn on the 2nd failure in a row, up on recovery.
 */
export function probeAlerts(prevFails, result, label) {
  const fails = {};
  const alerts = [];
  for (const [k, name] of Object.entries(PROBE_NAMES)) {
    const p = result?.[k];
    if (!p) {
      fails[k] = prevFails?.[k] || 0;
      continue;
    }
    const before = prevFails?.[k] || 0;
    fails[k] = p.ok ? 0 : before + 1;
    if (!p.ok && fails[k] === 2) alerts.push({ level: "warn", text: `${name} broken on ${label}: ${p.detail}` });
    else if (p.ok && before >= 2) alerts.push({ level: "up", text: `${name} works again on ${label}` });
  }
  return { fails, alerts };
}

export class Monitor {
  /**
   * @param {object} o
   * @param {string} o.dir           where history/alerts live
   * @param {string} o.token         master token (for workers' /admin/stats)
   * @param {() => object[]} o.targets  [{id,label,url,role}] (role home|worker|service)
   * @param {() => object} o.localStats  this server's stats (for role "home")
   * @param {(text: string) => Promise<boolean>} [o.notify]
   * @param {boolean} [o.probes]        run app-like probes (default true)
   * @param {number} [o.probeEveryMs]   per-target probe interval (default 10 min)
   * @param {object} [o.probeOpts]      overrides for PROBE_DEFAULTS
   * @param {Function} [o.runProbesImpl] test hook
   * @param {() => number} [o.now]      clock
   */
  constructor({ dir, token, targets, localStats, notify, probes = true, probeEveryMs = 10 * 60_000, probeOpts, runProbesImpl, now }) {
    this.probes = probes;
    this.probeEveryMs = probeEveryMs;
    this.probeOpts = probeOpts;
    this.runProbesImpl = runProbesImpl || runProbes;
    this.clock = now || Date.now;
    this.probeLast = new Map();
    this.probeBusy = new Set();
    this.dir = dir;
    this.token = token;
    this.targets = targets;
    this.localStats = localStats;
    this.notify = notify || (async () => false);
    this.state = new Map();
    this.alertsFile = join(dir, "alerts.json");
    try {
      this.alerts = JSON.parse(readFileSync(this.alertsFile, "utf8"));
    } catch {
      this.alerts = [];
    }
  }

  start() {
    mkdirSync(this.dir, { recursive: true });
    setTimeout(() => this.checkAll(), 20_000).unref();
    setInterval(() => this.checkAll(), CHECK_MS).unref();
  }

  /** Ids of the servers watched now (home, servers.json, extra services). */
  listedIds() {
    // Empty (nothing loaded yet): hide nothing.
    try {
      const ids = new Set(this.targets().map((t) => t.id));
      return ids.size ? ids : null;
    } catch {
      return null;
    }
  }

  /** False for a server taken off the list (its history and alerts stay on disk, unshown). */
  isListed(id, ids = this.listedIds()) {
    return id == null || !ids || ids.has(id);
  }

  /** The latest [n] alerts about servers still listed (and general ones). */
  recentAlerts(n = 10) {
    const ids = this.listedIds();
    const out = [];
    for (const a of this.alerts) {
      if (!this.isListed(a.server, ids)) continue;
      out.push(a);
      if (out.length >= n) break;
    }
    return out;
  }

  async checkAll() {
    if (this.running) return;
    this.running = true;
    const started = Date.now();
    // Late = the timer fired long after it was due (this process was frozen).
    const lateMs = this.lastDue ? started - this.lastDue : 0;
    this.lastDue = started + CHECK_MS;
    let lagMs = 0;
    let tick = Date.now();
    const lagTimer = setInterval(() => {
      const n = Date.now();
      lagMs = Math.max(lagMs, n - tick - 1000);
      tick = n;
    }, 1000);
    lagTimer.unref();
    try {
      const targets = this.targets();
      const results = new Map();
      let settle;
      const verdict = new Promise((r) => (settle = r));
      const report = (t, ok) => {
        if (results.has(t.id)) return;
        results.set(t.id, { id: t.id, role: t.role, ok });
        if (results.size >= targets.length) {
          settle(cycleVerdict({ lateMs, lagMs: Math.max(lagMs, Date.now() - tick - 1000), results: [...results.values()] }));
        }
      };
      const ctx = { verdict, report };
      if (!targets.length) settle(cycleVerdict({ lateMs, lagMs }));
      await Promise.all(targets.map((t) => this.checkOne(t, ctx).catch(() => undefined).finally(() => report(t, false))));
      const v = await verdict;
      if (v.skipAll || v.skipOthers) console.error(`[monitor] home stalled: ${v.reason}; failed checks not counted`);
      // A server taken off servers.json leaves the panel and the bot.
      const ids = new Set(targets.map((t) => t.id));
      for (const id of [...this.state.keys()]) if (!ids.has(id)) this.state.delete(id);
      this.prune();
    } finally {
      clearInterval(lagTimer);
      this.running = false;
    }
  }

  async checkOne(t, ctx = null) {
    const now = Date.now();
    const prev = this.state.get(t.id) || { fails: 0, down: false, downSince: null };
    const cur = {
      ...t,
      checkedAt: new Date(now).toISOString(),
      stats: prev.stats ?? null,
      raw: prev.raw ?? null,
      probes: prev.probes ?? null,
      probeHistory: prev.probeHistory ?? [],
      probeFails: prev.probeFails ?? {},
      resource: prev.resource,
    };
    let fresh = false; // stats fetched this check (not the carried-over copy)
    const healthUrl = t.role === "service" ? t.url : `${t.url}/health`;
    const t0 = Date.now();
    try {
      const r = await fetch(healthUrl, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS), redirect: "follow" });
      cur.ms = Date.now() - t0;
      cur.ok = r.ok;
      cur.error = r.ok ? null : `HTTP ${r.status}`;
      await r.arrayBuffer().catch(() => undefined);
    } catch (e) {
      cur.ms = null;
      cur.ok = false;
      cur.error = e?.name === "TimeoutError" ? "timeout" : String(e?.cause?.code || e?.message || e).slice(0, 80);
    }
    ctx?.report(t, cur.ok);
    if (t.role === "home") {
      cur.raw = this.localStats();
      fresh = true;
    } else if (t.role === "worker" && cur.ok && isEdge(t)) {
      // An Iran edge (nginx in front of Germany): its own small status file;
      // its /admin/stats would only be Germany's, counted twice.
      try {
        const r = await fetch(`${t.url}/edge-stats`, { signal: AbortSignal.timeout(15_000) });
        if (r.ok) {
          const j = await r.json();
          if (j && j.edge) {
            cur.raw = j;
            fresh = true;
          }
        }
      } catch {
        // keep the last stats
      }
    } else if (t.role === "worker" && cur.ok) {
      try {
        const r = await fetch(`${t.url}/admin/stats`, {
          headers: { Authorization: `Bearer ${this.token}` },
          signal: AbortSignal.timeout(20_000),
        });
        if (r.ok) {
          cur.raw = await r.json();
          fresh = true;
        }
      } catch {
        // keep the last stats
      }
    }
    // A cycle spoiled by home's own stall must not count against anyone.
    const v = ctx ? await ctx.verdict : null;
    const skip = !cur.ok && v && (v.skipAll || (v.skipOthers && !isHomeGroup(t)));
    if (skip) {
      cur.ok = prev.ok ?? true; // keep what was known
      cur.error = prev.error ?? null;
      cur.ms = prev.ms ?? null;
      cur.fails = prev.fails;
      cur.down = prev.down;
      cur.downSince = prev.downSince;
      cur.stalledSkip = true;
    } else {
      cur.fails = cur.ok ? 0 : prev.fails + 1;
      cur.down = cur.ok ? false : prev.down || cur.fails >= DOWN_AFTER;
    }
    if (!skip) cur.downSince = cur.down ? prev.downSince || cur.checkedAt : null;
    const yt = cur.raw?.metrics?.yt || [];
    // Two failed self-tests in a row = blocked; one success = fine again.
    if (yt.length) {
      cur.ytBlocked = yt[0].ok ? false : yt.length > 1 && !yt[1].ok ? true : prev.ytBlocked ?? false;
      cur.ytDetail = yt[0].detail;
    }
    if (fresh) {
      const res = resourceAlerts(prev.resource, cur.raw?.server, t.label);
      cur.resource = res.state;
      for (const a of res.alerts) await this.alert(a.level, t.id, a.text);
      if (t.role === "home") {
        const sp = storePushAlerts(prev.storeBad, cur.raw?.storePush, t.label, this.clock());
        cur.storeBad = sp.bad;
        for (const a of sp.alerts) await this.alert(a.level, t.id, a.text);
      }
    } else {
      cur.storeBad = prev.storeBad;
    }
    this.state.set(t.id, cur);
    // A skipped (stalled) check is left out of the history: no false red bar.
    if (!skip) appendFileSync(join(this.dir, `${dayKey(now)}.jsonl`), `${JSON.stringify([now, t.id, cur.ok ? 1 : 0, cur.ms])}\n`);
    for (const a of nextAlerts(prev, cur, t.label)) await this.alert(a.level, t.id, a.text);
    this.maybeProbe(t, cur);
  }

  /** Fire-and-forget probe run, at most every probeEveryMs per target. */
  maybeProbe(t, cur) {
    if (!this.probes || !cur.ok || (t.role !== "home" && t.role !== "worker")) return false;
    if (this.probeBusy.has(t.id)) return false;
    const now = this.clock();
    const last = this.probeLast.get(t.id);
    if (last !== undefined && now - last < this.probeEveryMs) return false;
    this.probeLast.set(t.id, now);
    this.probeBusy.add(t.id);
    const p = (async () => {
      try {
        const res = await this.runProbesImpl(t.url, { token: this.token, opts: this.probeOpts });
        // The state object may have been replaced by a later check; update the newest.
        const st = this.state.get(t.id) || cur;
        const { fails, alerts } = probeAlerts(st.probeFails, res, t.label);
        st.probes = res;
        st.probeFails = fails;
        st.probeHistory = [...(st.probeHistory || []), res].slice(-20);
        for (const a of alerts) await this.alert(a.level, t.id, a.text);
      } catch {
        // probes never break the monitor
      } finally {
        this.probeBusy.delete(t.id);
      }
    })();
    this.lastProbeRun = p;
    return true;
  }

  async alert(level, server, text) {
    const entry = { at: new Date().toISOString(), level, server, text };
    this.alerts.unshift(entry);
    this.alerts.length = Math.min(this.alerts.length, 300);
    try {
      const tmp = `${this.alertsFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.alerts));
      renameSync(tmp, this.alertsFile);
    } catch {
      // keep in memory
    }
    const icon = { down: "🔴", up: "🟢", warn: "🟠", info: "ℹ️" }[level] || "";
    return this.notify(`${icon} MiniPlayer: ${text}`).catch(() => false);
  }

  prune() {
    const cut = dayKey(Date.now() - KEEP_DAYS * 864e5);
    try {
      for (const f of readdirSync(this.dir)) {
        if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(0, 10) < cut) rmSync(join(this.dir, f));
      }
    } catch {
      // ignore
    }
  }

  /** {id: [[ts, up, ms]]} in 15-minute buckets (up = every check passed). */
  history(days = 7, now = Date.now()) {
    const from = now - days * 864e5;
    const buckets = new Map();
    for (let i = days; i >= 0; i--) {
      let text = "";
      try {
        text = readFileSync(join(this.dir, `${dayKey(now - i * 864e5)}.jsonl`), "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line) continue;
        let p;
        try {
          p = JSON.parse(line);
        } catch {
          continue;
        }
        const [ts, id, up, ms] = p;
        if (ts < from) continue;
        const b = Math.floor(ts / 900_000) * 900_000;
        const key = `${id}|${b}`;
        const v = buckets.get(key) || { id, b, up: 1, msSum: 0, msN: 0 };
        v.up = Math.min(v.up, up);
        if (ms != null) {
          v.msSum += ms;
          v.msN++;
        }
        buckets.set(key, v);
      }
    }
    const out = {};
    const ids = this.listedIds();
    for (const v of buckets.values()) {
      if (!this.isListed(v.id, ids)) continue;
      (out[v.id] ||= []).push([v.b, v.up, v.msN ? Math.round(v.msSum / v.msN) : null]);
    }
    for (const a of Object.values(out)) a.sort((x, y) => x[0] - y[0]);
    return out;
  }

  /** Fraction of passed checks per server over [hours]. */
  uptime(hours, now = Date.now()) {
    const from = now - hours * 3600_000;
    const acc = {};
    for (let i = Math.ceil(hours / 24); i >= 0; i--) {
      let text = "";
      try {
        text = readFileSync(join(this.dir, `${dayKey(now - i * 864e5)}.jsonl`), "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line) continue;
        try {
          const [ts, id, up] = JSON.parse(line);
          if (ts < from) continue;
          const a = (acc[id] ||= [0, 0]);
          a[0] += up;
          a[1]++;
        } catch {
          // skip
        }
      }
    }
    const ids = this.listedIds();
    return Object.fromEntries(
      Object.entries(acc)
        .filter(([id]) => this.isListed(id, ids))
        .map(([id, [u, n]]) => [id, n ? u / n : null]),
    );
  }
}
