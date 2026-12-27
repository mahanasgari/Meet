// Recommender v2 ("ours first, YouTube second"). Same public API and answer
// shapes as recommend.js (v1), which it builds on: v1 keeps the listening
// model (plays, sync files, co-listening, skips, likes); v2 adds our own
// content neighbours (rec_neighbors.js: sound, tags, artists, Last.fm /
// ListenBrainz), blends YouTube Music's related lists in as the second
// source, ranks for the listener (taste, language, mood, discovery) and
// spreads the list (MMR, two per artist). Turned on with RECOMMENDER=v2;
// anything that throws falls back to v1's answer.
//
// Design, formulas and knobs: docs/recommender-v2.md.
import { NeighborFinder, SqlNeighborStore, songFeatures, persianArtistSet } from "./rec_neighbors.js";
import {
  DEFAULT_WEIGHTS, artistKey, audioScore, blend, effectiveYtWeight, familiarFactor, mmr, moodFactor,
  oursConfidence, oursScore, popScore, popularityFactor, timbreSim, userLangFactor, ytEdgeScore,
} from "./rec_signals.js";

const DAY = 864e5;
const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const NB_TTL_MS = 20 * 60_000;
const NB_CACHE_MAX = 3000;
const UNTITLED = /^(unknown|untitled|n\/?a)$/i;
const APP_MOODS = new Set(["chill", "happy", "sad", "party", "romantic", "energy", "focus", "sleep", "relaxed", "dance", "energetic"]);
/** App mood -> the mood model's felt list used as extra candidates. */
const MOOD_LIST = { chill: "chill", relaxed: "chill", happy: "happy", sad: "sad", party: "dance", dance: "dance", energy: "energetic", energetic: "energetic", romantic: "chill", focus: "chill", sleep: "chill" };
const LANGS = new Set(["fa", "en", "tr", "ar"]);

const cleanId = (s) => String(s ?? "").trim().replace(/^yt_/, "");

/** The listener's on-device choices, as /recommend's query params or forUser options. */
export function normPrefs(o = {}) {
  const list = (v) => (Array.isArray(v) ? v : String(v ?? "").split(",")).map((s) => String(s).trim()).filter(Boolean);
  const d = Number(o.discovery);
  return {
    langs: new Set(list(o.langs).map((s) => s.toLowerCase()).filter((s) => LANGS.has(s))),
    moods: [...new Set(list(o.moods).map((s) => s.toLowerCase()).filter((s) => APP_MOODS.has(s)))].slice(0, 4),
    discovery: o.discovery != null && o.discovery !== "" && Number.isFinite(d) ? Math.min(1, Math.max(0, d)) : 0.4,
    dislikedTracks: new Set(list(o.dislikedTracks).map(cleanId).filter((x) => YT_ID.test(x)).slice(0, 500)),
    dislikedArtists: new Set(list(o.dislikedArtists).map((s) => s.toLowerCase()).slice(0, 200)),
  };
}

export class RecommenderV2 {
  version = "v2";
  #catalog;
  #base;
  #store;
  #live;
  #w;
  #ytW;
  #mode;
  #now;
  #liveBudget;
  #nb = new Map();
  #nbBuiltAt = null;
  #sql = new Map();
  #persian = null;
  #persianAt = 0;
  #log;

  /**
   * [base]: the v1 Recommender (its model and fallbacks). [store]: precomputed
   * neighbour lists (default rec_neighbors when the table exists). [ytWeight]:
   * YouTube's share when our signals are strong. [mode]: "blend" (default),
   * "youtube" (YouTube lists only) or "ours" (no YouTube): for comparisons.
   */
  constructor({ catalog, base, store, weights = DEFAULT_WEIGHTS, ytWeight = 0.35, mode = "blend", now = () => Date.now(), liveBudget = 3, log = console }) {
    this.#catalog = catalog;
    this.#base = base;
    const sql = store === undefined ? new SqlNeighborStore(catalog.db) : store;
    this.#store = sql && sql.available ? sql : null;
    this.#live = new NeighborFinder({ db: catalog.db, weights, now });
    this.#w = weights;
    this.#ytW = ytWeight;
    this.#mode = mode;
    this.#now = now;
    this.#liveBudget = liveBudget;
    this.#log = log;
  }

  // ------------------------------------------------------------ v1's parts

  build(opts) { return this.#base.build(opts); }
  stats() { return { ...this.#base.stats(), version: "v2", neighborTable: Boolean(this.#store), ytWeight: this.#ytW, mode: this.#mode }; }
  users() { return this.#base.users(); }
  historyOf(uid, opts) { return this.#base.historyOf(uid, opts); }

  #q(text) {
    let s = this.#sql.get(text);
    if (!s) this.#sql.set(text, (s = this.#catalog.db.prepare(text)));
    return s;
  }

  #persianSet() {
    if (!this.#persian || this.#now() - this.#persianAt > 6 * 3600_000) {
      this.#persian = persianArtistSet(this.#catalog.db);
      this.#persianAt = this.#now();
    }
    return this.#persian;
  }

  /** Songs the background builder should precompute, most listened first (rec_neighbors.js RecBuilder). */
  seedsToBuild() {
    const m = this.#base.model();
    const w = new Map();
    for (const songs of m.perUser.values()) {
      for (const [id, s] of songs) w.set(id, (w.get(id) ?? 0) + s.weight + 0.1 * (s.count ?? 0));
    }
    for (const id of m.neighbors.keys()) if (!w.has(id)) w.set(id, 0);
    return [...w].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([id]) => id);
  }

  // ------------------------------------------------------------ neighbours of one song

  #skipFactor(m, id, seed) {
    const f = m.songFb.get(id);
    const rate = f ? f.skips / (f.skips + f.plays + 2) : 0;
    const after = seed ? (m.badNext.get(seed)?.get(id) ?? 0) : 0;
    return (1 - 0.7 * rate) / (1 + after);
  }

  /**
   * One seed's blended neighbours (cached 20 min, and until the listening
   * model is rebuilt): { list: [{ id, score, source, ours, yt, ytKind, parts }],
   * confidence, ytWeight, contentFrom: "table" | "live" | "none" | "off" }.
   * [ctx.liveLeft]: how many request-time content searches may still run.
   */
  #neighbours(seed, ctx = { liveLeft: 1 }) {
    const m = this.#base.model();
    const now = this.#now();
    if (this.#nbBuiltAt !== m.builtAt) {
      this.#nb.clear();
      this.#nbBuiltAt = m.builtAt;
    }
    const hit = this.#nb.get(seed);
    if (hit && now - hit.at < NB_TTL_MS && (hit.v.contentFrom !== "none" || ctx.liveLeft <= 0)) return hit.v;

    const useOurs = this.#mode !== "youtube";
    const useYt = this.#mode !== "ours";
    const parts = new Map();
    let contentFrom = useOurs ? "none" : "off";
    if (useOurs) {
      const row = this.#store?.get(seed);
      let content = row?.list ?? null;
      if (content?.length) contentFrom = "table";
      else if (ctx.liveLeft > 0) {
        ctx.liveLeft--;
        content = this.#live.find(seed, { k: 40, light: true });
        contentFrom = "live";
      }
      for (const x of content ?? []) parts.set(x.id, { ...x.parts });
      for (const nb of m.neighbors.get(seed) ?? []) {
        if (nb.id === seed || !YT_ID.test(nb.id)) continue;
        const p = parts.get(nb.id) ?? parts.set(nb.id, {}).get(nb.id);
        p.co = Math.min(1, nb.sim);
      }
    }
    const yt = new Map();
    if (useYt) {
      for (const r of this.#q("SELECT related_id id, kind, rank FROM related WHERE video_id=? LIMIT 200").all(seed)) {
        if (r.id === seed || !YT_ID.test(r.id) || (r.kind !== "related" && r.kind !== "next")) continue;
        const s = ytEdgeScore(r.kind, r.rank);
        if (s > (yt.get(r.id)?.s ?? 0)) yt.set(r.id, { s, kind: r.kind });
      }
    }
    const ours = new Map();
    let max = 0;
    for (const [id, p] of parts) {
      const s = oursScore(p, this.#w);
      if (s > 0) {
        ours.set(id, s);
        if (s > max) max = s;
      }
    }
    const confidence = useOurs ? oursConfidence(parts.values()) : 0;
    const ytWeight = !useOurs ? 1 : !useYt ? 0 : effectiveYtWeight(this.#ytW, confidence);
    const list = [];
    for (const id of new Set([...ours.keys(), ...yt.keys()])) {
      const o = max > 0 ? (ours.get(id) ?? 0) / max : 0;
      const y = yt.get(id)?.s ?? 0;
      const b = blend(o, y, ytWeight);
      const score = b.score * this.#skipFactor(m, id, seed);
      if (score > 0) list.push({ id, score, source: b.source, ours: o, yt: y, ytKind: yt.get(id)?.kind ?? null, parts: parts.get(id) ?? {} });
    }
    list.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
    const v = { list: list.slice(0, 200), confidence, ytWeight, contentFrom };
    if (this.#nb.size >= NB_CACHE_MAX) this.#nb.clear();
    this.#nb.set(seed, { at: now, v });
    return v;
  }

  /** Short reasons for one neighbour of [seed], strongest first. */
  #reasons(x, ytWeight, seedTitle, seedArtist, candArtist) {
    const w = this.#w;
    const p = x.parts ?? {};
    const oursShare = (1 - ytWeight) * x.ours;
    const oSum = oursScore(p, w) || 1;
    const out = [];
    const add = (v, text) => { if (v > 0.01) out.push([v, text]); };
    add(oursShare * (w.co * (p.co ?? 0)) / oSum, `Friends who play ${seedTitle} also play this`);
    add(oursShare * (w.ext * (p.ext ?? 0)) / oSum, `Fans of ${seedTitle} also like this`);
    add(oursShare * (w.tag * (p.tag ?? 0)) / oSum, `Same style as ${seedTitle}`);
    add(oursShare * (w.audio * (p.audio ?? 0)) / oSum, `Sounds like ${seedTitle}`);
    if ((p.artist ?? 0) >= 1) add(oursShare * w.artist / oSum, `Also by ${candArtist || seedArtist || "this artist"}`);
    else add(oursShare * (w.artist * (p.artist ?? 0)) / oSum, seedArtist ? `By an artist like ${seedArtist}` : "By a similar artist");
    add(ytWeight * x.yt, x.ytKind === "next" ? `Up next after ${seedTitle} on YouTube Music` : `Related to ${seedTitle} on YouTube Music`);
    return out.sort((a, b) => b[0] - a[0]).map(([, t]) => t);
  }

  /** Titles, artists, status, language and sound of [ids]; sync-file titles fill in songs this copy lacks. */
  #features(ids, opts = {}) {
    const feats = songFeatures(this.#catalog.db, ids, { tags: false, persian: this.#persianSet(), ...opts });
    const titles = this.#base.model().titles;
    for (const id of ids) {
      if (feats.has(id)) continue;
      const t = titles?.get(id);
      if (t?.title) feats.set(id, { id, title: t.title, artist: t.artist ?? "", status: null, artistIds: [], lang: null, profile: null, row: null, tags: [] });
    }
    return feats;
  }

  /** 0..1 popularity (Last.fm listeners, ListenBrainz users) of [ids]: Map. */
  #popularity(ids) {
    const out = new Map();
    const uniq = [...new Set(ids)];
    for (let i = 0; i < uniq.length; i += 400) {
      const part = uniq.slice(i, i + 400);
      const ph = part.map(() => "?").join(",");
      const put = (id, n) => { if (n > (out.get(id) ?? 0)) out.set(id, n); };
      try { for (const r of this.#catalog.db.prepare(`SELECT video_id, listeners FROM lastfm_tracks WHERE video_id IN (${ph})`).all(...part)) put(r.video_id, r.listeners ?? 0); } catch { /* table missing */ }
      try { for (const r of this.#catalog.db.prepare(`SELECT video_id, lb_users FROM mb_recordings WHERE video_id IN (${ph})`).all(...part)) put(r.video_id, r.lb_users ?? 0); } catch { /* table missing */ }
    }
    for (const [id, n] of out) out.set(id, popScore(n));
    return out;
  }

  #showable(f) {
    return f?.title && !UNTITLED.test(f.title.trim()) && f.status !== "unavailable" && f.status !== "failed";
  }

  // ------------------------------------------------------------ similarTo

  /** Songs like this one: [{ videoId, title, artist, score (0..1), reasons, archived, source }]. */
  similarTo(videoId, { limit = 20 } = {}) {
    try {
      return this.#similar(videoId, { limit }).items;
    } catch (e) {
      this.#log.error?.(`[recommend-v2] similarTo ${videoId}: ${e.message}`);
      return this.#base.similarTo(videoId, { limit });
    }
  }

  #similar(videoId, { limit, debug = false }) {
    const nb = this.#neighbours(videoId, { liveLeft: 1 });
    const pool = nb.list.slice(0, Math.max(60, limit * 3));
    const feats = this.#features([videoId, ...pool.map((x) => x.id)]);
    const pop = this.#popularity(pool.map((x) => x.id));
    const seed = feats.get(videoId);
    const seedTitle = seed?.title ?? "this song";
    const items = [];
    for (const x of pool) {
      const f = feats.get(x.id);
      if (!this.#showable(f)) continue;
      const reasons = this.#reasons(x, nb.ytWeight, seedTitle, seed?.artist, f.artist);
      items.push({
        videoId: x.id, title: f.title, artist: f.artist || null, score: x.score * (1 + 0.05 * (pop.get(x.id) ?? 0)),
        reasons: reasons.slice(0, 3), archived: f.status === "stored", source: x.source, artistKey: artistKey(f.artist),
        ...(debug ? { why: { ours: round(x.ours), yt: round(x.yt), parts: roundAll(x.parts), pop: round(pop.get(x.id) ?? 0) } } : {}),
      });
    }
    items.sort((a, b) => b.score - a.score || (a.videoId < b.videoId ? -1 : 1));
    const picked = mmr(items, { limit, lambda: 1, perArtist: 3 });
    const top = picked[0]?.score || 0;
    for (const it of picked) {
      it.score = top > 0 ? it.score / top : 0;
      delete it.artistKey;
    }
    return { items: picked, nb };
  }

  // ------------------------------------------------------------ forUser

  /** Long-term taste (recency-weighted, damped by evidence) blended with the last 6 hours. */
  #blendSeeds(mine, fb, now) {
    const blended = new Map();
    const touch = (id, w, s) => {
      const cur = blended.get(id) ?? { weight: 0, count: s?.count ?? 0, last: s?.last ?? 0 };
      cur.weight += w;
      cur.count = Math.max(cur.count, s?.count ?? 0);
      cur.last = Math.max(cur.last, s?.last ?? 0);
      blended.set(id, cur);
    };
    // A song the listener disliked, or skips more often than finishes, isn't a seed.
    const bad = (id) => fb?.liked.get(id) === false || (fb?.skips.get(id) ?? 0) > (fb?.full.get(id) ?? 0) + 1;
    const usable = [...mine].filter(([id]) => !bad(id));
    const long = usable.sort((a, b) => b[1].weight - a[1].weight || (a[0] < b[0] ? -1 : 1)).slice(0, 15);
    for (const [id, s] of long) touch(id, 0.65 * s.weight * Math.min(1, (s.count || 1) / 3), s);
    const recent = usable.filter(([, s]) => now - s.last < 6 * 3600_000)
      .sort((a, b) => b[1].last - a[1].last || (a[0] < b[0] ? -1 : 1)).slice(0, 12);
    for (const [i, [id, s]] of recent.entries()) touch(id, 0.35 * (1 / (1 + i)) * Math.max(s.weight, 0.4), s);
    return [...blended].map(([id, s]) => ({ videoId: id, weight: s.weight, count: s.count, last: s.last }))
      .sort((a, b) => b.weight - a.weight || (a.videoId < b.videoId ? -1 : 1)).slice(0, 15);
  }

  /** Cold start: a few songs of each named artist (artists table, else songs.artist). */
  #seedsFromArtists(names, perArtist = 5) {
    const out = [];
    const seen = new Set();
    for (const raw of names) {
      const name = String(raw || "").trim();
      if (!name) continue;
      let n = 0;
      for (const a of this.#q("SELECT id FROM artists WHERE name = ? COLLATE NOCASE LIMIT 3").all(name)) {
        for (const r of this.#q(`SELECT sa.video_id id FROM song_artists sa LEFT JOIN songs s ON s.video_id = sa.video_id
          WHERE sa.artist_id = ? ORDER BY CASE WHEN s.status = 'stored' THEN 0 ELSE 1 END, COALESCE(s.plays, 0) DESC LIMIT ?`).all(a.id, perArtist)) {
          if (!seen.has(r.id)) { seen.add(r.id); out.push({ videoId: r.id, weight: 1, label: name }); n++; }
        }
      }
      if (n) continue;
      for (const r of this.#q("SELECT video_id id FROM songs WHERE artist = ? COLLATE NOCASE AND status = 'stored' ORDER BY COALESCE(plays, 0) DESC LIMIT ?").all(name, perArtist)) {
        if (!seen.has(r.id)) { seen.add(r.id); out.push({ videoId: r.id, weight: 1, label: name }); }
      }
    }
    return out;
  }

  /** Looks up the songs around this listener's own, with other requests in between; forUser is quick after it. */
  async prepare(uid) {
    if (!this.#base.background) return;
    await this.#base.ready();
    const m = this.#base.model();
    const mine = uid ? m.perUser.get(uid) : null;
    if (!mine?.size) return;
    const ctx = { liveLeft: this.#liveBudget };
    for (const s of this.#blendSeeds(mine, m.feedback.get(uid) ?? null, this.#now())) {
      await new Promise((r) => setImmediate(r));
      this.#neighbours(s.videoId, ctx);
    }
  }

  /**
   * Picks for one listener: { uid, seeds, items: [{ videoId, title, artist,
   * score, reasons (1-2), archived, source }] }. Options besides v1's limit and
   * seedArtists: langs, moods, discovery (0..1), dislikedTracks, dislikedArtists.
   */
  forUser(uid, opts = {}) {
    try {
      return this.#forUser(uid, opts);
    } catch (e) {
      this.#log.error?.(`[recommend-v2] forUser: ${e.message}`);
      return this.#base.forUser(uid, { limit: opts.limit, seedArtists: opts.seedArtists });
    }
  }

  #forUser(uid, { limit = 30, seedArtists = [], debug = false, ...rest } = {}) {
    const m = this.#base.model();
    const now = this.#now();
    const prefs = normPrefs(rest);
    const d = prefs.discovery;
    const mine = uid ? m.perUser.get(uid) : null;
    const fb = uid ? m.feedback.get(uid) : null;
    const artistsIn = (Array.isArray(seedArtists) ? seedArtists : []).map((s) => String(s || "").trim()).filter(Boolean).slice(0, 12);

    let seeds = [];
    let cold = false;
    if (mine?.size) seeds = this.#blendSeeds(mine, fb, now);
    if (!seeds.length && artistsIn.length) {
      seeds = this.#seedsFromArtists(artistsIn);
      cold = true;
    }
    const seedFeats = this.#features(seeds.map((s) => s.videoId));
    for (const s of seeds) s.title = seedFeats.get(s.videoId)?.title ?? s.label ?? null;

    const cands = new Map();
    const touch = (id) => cands.get(id) ?? cands.set(id, { agg: 0, oursW: 0, ytW: 0, seeds: new Map(), best: null, extra: null }).get(id);
    const ctx = { liveLeft: this.#liveBudget };
    const nbOf = new Map();
    for (const seed of seeds) {
      const nb = this.#neighbours(seed.videoId, ctx);
      nbOf.set(seed.videoId, nb);
      for (const x of nb.list.slice(0, 60)) {
        const w = seed.weight * x.score;
        const c = touch(x.id);
        c.agg += w;
        c.oursW += seed.weight * (1 - nb.ytWeight) * x.ours;
        c.ytW += seed.weight * nb.ytWeight * x.yt;
        c.seeds.set(seed.videoId, (c.seeds.get(seed.videoId) ?? 0) + w);
        if (!c.best || w > c.best.w) c.best = { w, seed, x, ytWeight: nb.ytWeight };
      }
    }
    const meanW = seeds.length ? seeds.reduce((a, s) => a + s.weight, 0) / seeds.length : 1;
    // Friends' recent plays: a small prior everywhere (the whole list when we know nothing).
    const popMax = Math.max(1, ...m.recent.values());
    for (const [id, n] of m.recent) {
      const c = touch(id);
      const w = 0.1 * meanW * (n / popMax) * (seeds.length ? 1 : 10);
      c.agg += w;
      c.oursW += w;
      c.extra ??= "Popular with friends";
    }
    // Moods the listener asked for: the mood model's best songs join in.
    for (const mood of prefs.moods) {
      let list = [];
      try { list = this.#catalog.mood?.candidates(MOOD_LIST[mood]) ?? []; } catch { list = []; }
      list.slice(0, 60).forEach((r, i) => {
        const c = touch(r.id);
        const w = 0.3 * meanW * (1 - i / 60);
        c.agg += w;
        c.oursW += w;
        c.extra ??= `Fits your ${mood} mood`;
      });
    }

    // Songs like ones the listener disliked, or keeps skipping, sink.
    const negatives = [...prefs.dislikedTracks].map((id) => [id, 0.5]);
    if (fb) {
      for (const [id, v] of fb.liked) if (v === false) negatives.push([id, 0.5]);
      for (const [id, n] of fb.skips) if (n >= 2 && !fb.full.get(id)) negatives.push([id, 0.25]);
    }
    for (const [neg, strength] of negatives.slice(0, 20)) {
      for (const x of this.#neighbours(neg, { liveLeft: 0 }).list.slice(0, 30)) {
        const c = cands.get(x.id);
        if (c) c.agg *= 1 - strength * Math.min(1, x.score);
      }
    }

    // Already known, liked, disliked or skipped without playing through: not a suggestion.
    const seedIds = new Set(seeds.map((s) => s.videoId));
    const rejected = (id) => fb?.liked.get(id) === false || ((fb?.skips.get(id) ?? 0) > 0 && !fb?.full.get(id));
    const known = (id) => {
      const s = mine?.get(id);
      return (s && (now - s.last < 7 * DAY || s.count > 3)) || rejected(id) || fb?.liked.get(id) === true
        || prefs.dislikedTracks.has(id) || (cold && seedIds.has(id));
    };
    const pool = [...cands].filter(([id, c]) => c.agg > 0 && !known(id))
      .sort((a, b) => b[1].agg - a[1].agg || (a[0] < b[0] ? -1 : 1)).slice(0, 300);

    // Ranking: taste (sound of the seeds), language, mood, familiar vs new, popularity.
    const history = mine ? [...mine].sort((a, b) => b[1].weight - a[1].weight).slice(0, 60).map(([id]) => id) : [];
    const feats = this.#features([...pool.map(([id]) => id), ...history.filter((id) => !seedFeats.has(id))]);
    for (const [id, f] of seedFeats) if (!feats.has(id)) feats.set(id, f);
    const pop = this.#popularity(pool.map(([id]) => id));
    const taste = tasteVector(seeds.map((s) => [feats.get(s.videoId)?.profile?.v, s.weight]));
    const share = new Map();
    for (const id of history.length ? history : [...seedIds]) {
      const l = feats.get(id)?.lang;
      if (l) share.set(l, (share.get(l) ?? 0) + 1);
    }
    const knownArtistIds = mine ? this.#catalog.artistIdsOfSongs?.(mine.keys(), 600) ?? new Set() : new Set();
    const knownArtistNames = new Set(history.map((id) => artistKey(feats.get(id)?.artist)).filter(Boolean));
    if (cold) for (const a of artistsIn) knownArtistNames.add(a.toLowerCase());

    const items = [];
    for (const [id, c] of pool) {
      const f = feats.get(id);
      if (!this.#showable(f)) continue;
      const ak = artistKey(f.artist);
      if (ak && prefs.dislikedArtists.has(ak)) continue;
      const langF = userLangFactor(f.lang, { langs: prefs.langs, share });
      if (langF <= 0) continue;
      const sim = taste && f.profile ? timbreSim(f.profile.v, taste) : null;
      const tasteF = sim == null ? 1 : 0.85 + 0.3 * audioScore(sim, 0.7);
      const moodF = moodFactor(f.row, prefs.moods);
      const knownArtist = f.artistIds.some((a) => knownArtistIds.has(a)) || (ak && knownArtistNames.has(ak));
      const famF = familiarFactor(knownArtist, d);
      const popF = popularityFactor(pop.get(id) ?? 0, d);
      const score = c.agg * tasteF * langF * moodF * famF * popF;
      const total = c.oursW + c.ytW;
      const ytShare = total > 0 ? c.ytW / total : 0;
      const source = ytShare >= 0.8 ? "youtube" : ytShare <= 0.2 ? "ours" : "both";
      items.push({
        videoId: id, title: f.title, artist: f.artist || null, score, archived: f.status === "stored", source,
        artistKey: ak, c, f,
        ...(debug ? { why: { agg: round(c.agg), taste: round(tasteF), lang: round(langF), mood: round(moodF), familiar: round(famF), popularity: round(popF), ytShare: round(ytShare), best: c.best ? { seed: c.best.seed.videoId, ours: round(c.best.x.ours), yt: round(c.best.x.yt), parts: roundAll(c.best.x.parts) } : null } } : {}),
      });
    }
    items.sort((a, b) => b.score - a.score || (a.videoId < b.videoId ? -1 : 1));
    const redundancy = (a, b) => {
      let r = 0;
      if (a.c.best && b.c.best && a.c.best.seed === b.c.best.seed) r += 0.25;
      if (a.f.profile && b.f.profile) {
        const s = timbreSim(a.f.profile.v, b.f.profile.v);
        if (s != null && s > 0.97) r += 0.35;
      }
      return r;
    };
    const picked = mmr(items, { limit, lambda: 0.8 - 0.2 * d, perArtist: 2, redundancy });
    const top = picked[0]?.score || 0;
    const out = picked.map((it) => {
      const { c } = it;
      const reasons = [];
      if (c.best) {
        const seedTitle = c.best.seed.title ?? (cold ? "a seed artist" : "a song you played");
        reasons.push(cold ? `Because you like ${c.best.seed.label ?? seedTitle}` : `Because you played ${seedTitle}`);
        const sig = this.#reasons(c.best.x, c.best.ytWeight, seedTitle, seedFeats.get(c.best.seed.videoId)?.artist, it.f.artist)[0];
        if (sig) reasons.push(sig);
      } else if (c.extra) reasons.push(c.extra);
      if (reasons.length < 2 && c.extra && !reasons.includes(c.extra)) reasons.push(c.extra);
      return {
        videoId: it.videoId, title: it.title, artist: it.artist, score: top > 0 ? it.score / top : 0,
        reasons: reasons.slice(0, 2), archived: it.archived, source: it.source,
        ...(debug ? { why: it.why } : {}),
      };
    });
    const seedsOut = seeds.slice(0, 10).map(({ videoId, title, weight, count, last }) => ({ videoId, title: title ?? null, weight, count, last }));
    return debug
      ? { uid, seeds: seedsOut, items: out, debug: { prefs: { ...prefs, langs: [...prefs.langs], dislikedTracks: prefs.dislikedTracks.size, dislikedArtists: prefs.dislikedArtists.size }, langShare: Object.fromEntries(share), cold, neighbours: Object.fromEntries([...nbOf].map(([id, nb]) => [id, { confidence: round(nb.confidence), ytWeight: round(nb.ytWeight), contentFrom: nb.contentFrom, n: nb.list.length }])) } }
      : { uid, seeds: seedsOut, items: out };
  }

  // ------------------------------------------------------------ admin explain

  /** Why these songs are like [videoId]: scores, parts and the YouTube share. */
  explainSimilar(videoId, { limit = 25 } = {}) {
    const { items, nb } = this.#similar(videoId, { limit, debug: true });
    return { version: "v2", seed: videoId, ytWeightBase: this.#ytW, ytWeight: round(nb.ytWeight), confidence: round(nb.confidence), contentFrom: nb.contentFrom, weights: this.#w, items };
  }

  /** forUser with every factor of every pick, and v1's list next to it. */
  explainUser(uid, opts = {}) {
    const v2 = this.#forUser(uid, { ...opts, debug: true });
    let v1 = null;
    try { v1 = this.#base.forUser(uid, { limit: opts.limit ?? 30, seedArtists: opts.seedArtists }).items.map((i) => ({ videoId: i.videoId, title: i.title, artist: i.artist, score: round(i.score), reason: i.reasons?.[0] ?? "" })); } catch { v1 = null; }
    return { version: "v2", ...v2, v1 };
  }
}

/** Weighted mean of sound vectors (NaN parts skipped), or null. */
function tasteVector(pairs) {
  let acc = null, wsum = null;
  for (const [v, w] of pairs) {
    if (!v || !(w > 0)) continue;
    if (!acc) { acc = new Float64Array(v.length); wsum = new Float64Array(v.length); }
    for (let i = 0; i < v.length; i++) if (v[i] === v[i]) { acc[i] += w * v[i]; wsum[i] += w; }
  }
  if (!acc) return null;
  const out = new Float32Array(acc.length);
  for (let i = 0; i < acc.length; i++) out[i] = wsum[i] > 0 ? acc[i] / wsum[i] : NaN;
  return out;
}

const round = (x) => (typeof x === "number" ? Math.round(x * 1000) / 1000 : x);
const roundAll = (o) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, round(v)]));

/**
 * The recommender the routes use: v1, or v2 on top of it (RECOMMENDER=v2).
 * Both share one v1 instance (one listening model in memory).
 */
export function chooseRecommender(base, v2, version = process.env.RECOMMENDER) {
  return version === "v2" && v2 ? v2 : base;
}
