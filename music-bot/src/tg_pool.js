// Several Telegram store targets (channel + bot each) behind the TgStore
// interface. New songs are spread over the targets (smooth weighted
// round-robin, weight shrunk by recent failures, skipped while a target is in
// FLOOD_WAIT); each stored song remembers its target (songs.tg_chan, the
// channel id as text) and every read goes to that target. The first target is
// the primary: rows with no recorded channel, videos and listener uploads
// live there.
import { TgStore } from "./tg_store.js";

const HISTORY = 20; // recent upload outcomes kept per target
const MIN_FACTOR = 0.1;

/**
 * TG_STORE_TARGETS: comma-separated "channelId:BOT_TOKEN_ENV_NAME[:weight]"
 * for the targets after the primary (TG_STORE_CHANNEL + TG_STORE_BOT_TOKEN).
 * Tokens are read from the named env vars only. Bad or unusable entries are
 * skipped (and reported through [warn]).
 */
export function parseTargets(spec, env = process.env, warn = () => {}) {
  const out = [];
  for (const raw of String(spec || "").split(",")) {
    const part = raw.trim();
    if (!part) continue;
    const [channel, tokenVar, w] = part.split(":").map((x) => x.trim());
    const weight = w === undefined || w === "" ? 1 : Number(w);
    if (!/^-?\d+$/.test(channel || "") || !/^[A-Z][A-Z0-9_]*$/.test(tokenVar || "") || !(weight > 0)) {
      warn(`TG_STORE_TARGETS: skipped an entry that is not channelId:ENV_NAME[:weight]`);
      continue;
    }
    if (!env[tokenVar]) {
      warn(`TG_STORE_TARGETS: ${tokenVar} is not set, target ${channel} skipped`);
      continue;
    }
    out.push({ channel, tokenVar, token: env[tokenVar], weight });
  }
  return out;
}

export class TgPool {
  /**
   * @param {object} o
   * @param {{id: string, store: TgStore, weight?: number}[]} o.targets first is the primary
   */
  constructor({ targets, now = Date.now, log = console } = {}) {
    if (!targets?.length) throw new Error("TgPool needs a target");
    this.now = now;
    this.log = log;
    this.targets = targets.map((t) => ({
      id: String(t.id), store: t.store, weight: Number(t.weight) > 0 ? Number(t.weight) : 1,
      current: 0, outcomes: [], uploads: 0, failures: 0,
    }));
    this.primary = this.targets[0];
  }

  get size() { return this.targets.length; }
  get ready() { return this.targets.some((t) => t.store.ready); }

  async connect() {
    const r = await Promise.allSettled(this.targets.map((t) => t.store.connect()));
    // The primary decides: a pool whose primary is down can't read old songs.
    if (r[0].status === "rejected" && !this.ready) throw r[0].reason;
  }

  /** The target holding [chan] (null/undefined: the primary, where older songs live). */
  targetFor(chan) {
    if (chan === null || chan === undefined || chan === "") return this.primary;
    const t = this.targets.find((x) => x.id === String(chan));
    if (!t) throw new Error(`unknown telegram target ${chan}`);
    return t;
  }

  #factor(t) {
    if (!t.outcomes.length) return 1;
    const bad = t.outcomes.filter((ok) => !ok).length;
    return Math.max(MIN_FACTOR, 1 - (bad / t.outcomes.length) * (1 - MIN_FACTOR));
  }

  #backedOff(t) {
    return (t.store.floodUntil || 0) > this.now();
  }

  /** Targets in the order uploads should try them: the best pick first, then the rest by weight. */
  pickOrder() {
    const live = this.targets.filter((t) => !this.#backedOff(t));
    // Everyone rate-limited: the one that frees up soonest goes first.
    if (!live.length) return [...this.targets].sort((a, b) => a.store.floodUntil - b.store.floodUntil);
    // Smooth weighted round-robin over the live ones.
    const eff = new Map(live.map((t) => [t, t.weight * this.#factor(t)]));
    const total = [...eff.values()].reduce((a, b) => a + b, 0);
    let best = null;
    for (const t of live) {
      t.current += eff.get(t);
      if (!best || t.current > best.current) best = t;
    }
    best.current -= total;
    return [best, ...live.filter((t) => t !== best).sort((a, b) => eff.get(b) - eff.get(a))];
  }

  #record(t, ok) {
    t.outcomes.push(ok);
    if (t.outcomes.length > HISTORY) t.outcomes.shift();
    if (ok) t.uploads++; else t.failures++;
  }

  /** Uploads to the next target; a target that can't connect or upload hands the song to the next one. */
  async uploadAudio(path, meta, { primaryOnly = false } = {}) {
    const order = primaryOnly ? [this.primary] : this.pickOrder();
    let lastErr;
    for (const t of order) {
      try {
        const r = await t.store.uploadAudio(path, meta);
        this.#record(t, true);
        return { ...r, chan: t.id };
      } catch (e) {
        this.#record(t, false);
        lastErr = e;
        this.log.error?.(`[tg-pool] ${t.id}: ${String(e?.message || e).slice(0, 120)}`);
        // A failed upload of this very file (bad file, size) would fail
        // everywhere; only connection/rate-limit trouble moves on.
        if (!/connect|unavailable|flood|timeout|ETIMEDOUT|ECONN/i.test(String(e?.message || e))) break;
      }
    }
    throw lastErr;
  }

  // Videos and listener uploads aren't spread: their tables have no channel column.
  uploadVideo(path, meta) { return this.primary.store.uploadVideo(path, meta); }

  open(msgId, chan) { return this.targetFor(chan).store.open(msgId); }
  editCaption(msgId, caption, chan) { return this.targetFor(chan).store.editCaption(msgId, caption); }
  delete(msgId, chan) { return this.targetFor(chan).store.delete(msgId); }
  /** Copies a song/video message from its own channel into a backup channel. */
  forwardTo(msgId, toChannelId, chan) { return this.targetFor(chan).store.forwardTo(msgId, toChannelId); }

  async close() { await Promise.allSettled(this.targets.map((t) => t.store.close())); }

  /** For /admin/stats. */
  stats() {
    return this.targets.map((t) => ({
      id: t.id, ready: t.store.ready, weight: t.weight, factor: Number(this.#factor(t).toFixed(2)),
      floodUntil: this.#backedOff(t) ? new Date(t.store.floodUntil).toISOString() : null,
      uploads: t.uploads, failures: t.failures,
    }));
  }
}

/** Builds the pool from env, or returns null when TG_STORE_TARGETS adds nothing (today's single store). */
export function poolFromEnv({ env = process.env, primary, sessionDir, minUploadIntervalMs, log = console, Store = TgStore }) {
  const extra = parseTargets(env.TG_STORE_TARGETS, env, (m) => log.warn?.(m));
  const seen = new Set([String(primary.channelId)]);
  const targets = [{ id: String(primary.channelId), store: primary, weight: Number(env.TG_STORE_PRIMARY_WEIGHT) || 1 }];
  for (const x of extra) {
    if (seen.has(x.channel)) { log.warn?.(`TG_STORE_TARGETS: ${x.channel} listed twice, skipped`); continue; }
    seen.add(x.channel);
    // Own session file per target: two connections must not share an auth key.
    targets.push({
      id: x.channel, weight: x.weight,
      store: new Store({
        apiId: primary.apiId, apiHash: primary.apiHash, botToken: x.token, channelId: Number(x.channel),
        sessionFile: `${sessionDir}/tg.${targets.length}.session`, minUploadIntervalMs,
      }),
    });
  }
  return targets.length > 1 ? new TgPool({ targets, log }) : null;
}
