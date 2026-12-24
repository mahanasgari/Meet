// Recommender v2: each song's own-signal neighbours ("content" neighbours:
// sound, tags, artists, Last.fm / ListenBrainz), worked out from what this
// catalog holds locally.
//
//  - NeighborFinder.find(seed): the scored neighbour list of one song.
//    With an AudioIndex it also searches every analysed song for the ones that
//    sound alike (a linear scan of ~128k small vectors, a few ms); without one
//    ("light", at request time) it scores only candidates found by indexed
//    lookups.
//  - SqlNeighborStore: the precomputed lists in rec_neighbors (one row per
//    seed song, a compact text list), a LOCAL table: never synced, rebuilt by
//    each server that wants it (catalog_sync.js isLocal).
//  - RecBuilder: the background job filling rec_neighbors for the songs our
//    listeners play, a few ms at a time with pauses, resumable (meta
//    "rec_build"), passive WAL checkpoints only.
//
// Co-listening is not stored here: it changes every half hour and lives in
// the Recommender's model (recommend.js); recommend_v2.js adds it at request
// time, together with YouTube's related lists.
import { AUDIO_FEATURES, AUDIO_SQL_COLS, audioScore, audioSim, camelot, langMatch, oursScore, songLang, soundProfile, tagIdf, tagSim, usefulTag, DEFAULT_WEIGHTS } from "./rec_signals.js";

const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const F = AUDIO_FEATURES.length;
const LANG_CODE = { fa: 1, en: 2, tr: 3, ar: 4 };
const LANG_NAME = [null, "fa", "en", "tr", "ar"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const parse = (s, fallback = null) => {
  if (s == null) return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
};
/** Version of the neighbour formula: rows of another version are rebuilt. */
export const NEIGHBOR_VERSION = 1;

/** First artist name of a songs.artist / artists_json pair. */
const firstArtist = (artist, artistsJson) => {
  if (artist) return String(artist);
  const a = parse(artistsJson, [])[0];
  return typeof a === "string" ? a : a?.name ?? "";
};

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

/** Rows of [sql] (one "IN (?)" placeholder) for [ids], 400 at a time; [] when a table is missing (slim copies) unless [strict]. */
function inChunks(db, sql, ids, chunk = 400, strict = false) {
  const out = [];
  try {
    for (let i = 0; i < ids.length; i += chunk) {
      const part = ids.slice(i, i + chunk);
      out.push(...db.prepare(sql.replace("(?)", `(${part.map(() => "?").join(",")})`)).all(...part));
    }
  } catch (e) {
    if (strict || !/no such table/i.test(e.message)) throw e;
  }
  return out;
}

// ------------------------------------------------------------------ batched song facts

/**
 * What the scorers need about many songs, in a few batched indexed queries:
 * Map id -> { title, artist, status, lang, artistIds, profile, row, tags }.
 * Songs this copy has no title for are left out (home is thinned).
 */
export function songFeatures(db, ids, { tags = true, analysis = true, persian = null } = {}) {
  const out = new Map();
  const uniq = [...new Set(ids)].filter((x) => YT_ID.test(x));
  if (!uniq.length) return out;
  const S = new Map(inChunks(db, "SELECT video_id, title, artist, artists_json, status FROM songs WHERE video_id IN (?)", uniq).map((r) => [r.video_id, r]));
  const T = new Map(inChunks(db, "SELECT video_id, title, artists_json FROM tracks WHERE video_id IN (?)", uniq).map((r) => [r.video_id, r]));
  const A = new Map();
  for (const r of inChunks(db, "SELECT video_id, artist_id, position FROM song_artists WHERE video_id IN (?)", uniq)) {
    (A.get(r.video_id) ?? A.set(r.video_id, []).get(r.video_id)).push(r);
  }
  for (const id of uniq) {
    const s = S.get(id), t = T.get(id);
    const title = s?.title ?? t?.title ?? null;
    if (!title) continue;
    const artist = firstArtist(s?.artist, s?.artists_json) || firstArtist(null, t?.artists_json) || "";
    const artistIds = (A.get(id) ?? []).sort((a, b) => (a.position ?? 0) - (b.position ?? 0)).map((r) => r.artist_id);
    const fa = persian ? artistIds.some((a) => persian.has(a)) : false;
    out.set(id, { id, title, artist, status: s?.status ?? null, artistIds, lang: songLang(title, artist, fa), profile: null, row: null, tags: [] });
  }
  const have = [...out.keys()];
  if (analysis && have.length) {
    for (const r of inChunks(db, `SELECT video_id, ${AUDIO_SQL_COLS} FROM song_analysis WHERE video_id IN (?) AND analyzed_at IS NOT NULL AND error IS NULL`, have)) {
      const f = out.get(r.video_id);
      f.row = r;
      f.profile = soundProfile(r);
    }
  }
  if (tags && have.length) {
    for (const r of inChunks(db, "SELECT video_id, tag, weight FROM song_tags WHERE video_id IN (?)", have)) {
      if (usefulTag(r.tag)) out.get(r.video_id).tags.push({ tag: r.tag, weight: r.weight });
    }
  }
  return out;
}

/** Ids of Persian artists (persian_artists, a few thousand rows), or an empty set. */
export function persianArtistSet(db) {
  try { return new Set(db.prepare("SELECT artist_id FROM persian_artists").all().map((r) => r.artist_id)); } catch { return new Set(); }
}

// ------------------------------------------------------------------ audio index

/**
 * Every analysed, titled song's sound vector in typed arrays (~128k songs:
 * ~6 MB of floats + the ids). Loaded in slices with pauses; knn() is a linear
 * scan with a language penalty.
 */
export class AudioIndex {
  ids = [];
  vec = new Float32Array(0);
  bpm = new Float32Array(0);
  cam = new Int8Array(0); // camelot n, negative = minor, 0 unknown
  lang = new Uint8Array(0);
  pos = new Map(); // id -> index
  loadedAt = 0;

  get size() { return this.ids.length; }

  /** Reads song_analysis by rowid in slices of [chunk], pausing [pauseMs] between them. */
  async load(db, { chunk = 2000, pauseMs = 30, maxRows = 400_000, persian = persianArtistSet(db), now = Date.now() } = {}) {
    // Typed arrays sized from the table's top rowid (grown if needed): little garbage on a small heap.
    let cap = Math.max(64, Math.min(maxRows, Number(db.prepare("SELECT MAX(rowid) n FROM song_analysis").get()?.n) || 0));
    let vec = new Float32Array(cap * F), bpm = new Float32Array(cap), cam = new Int8Array(cap), lang = new Uint8Array(cap);
    const ids = [];
    const grow = () => {
      cap *= 2;
      const g = (A, a, m = 1) => { const b = new A(cap * m); b.set(a); return b; };
      vec = g(Float32Array, vec, F); bpm = g(Float32Array, bpm); cam = g(Int8Array, cam); lang = g(Uint8Array, lang);
    };
    const q = db.prepare(`SELECT a.rowid r, a.video_id, ${AUDIO_SQL_COLS.split(", ").map((c) => `a.${c}`).join(", ")},
      s.title st, s.artist sa, s.artists_json sj, t.title tt, t.artists_json tj,
      (SELECT artist_id FROM song_artists WHERE video_id=a.video_id ORDER BY position LIMIT 1) aid
      FROM song_analysis a LEFT JOIN songs s ON s.video_id=a.video_id LEFT JOIN tracks t ON t.video_id=a.video_id
      WHERE a.rowid > ? AND a.analyzed_at IS NOT NULL AND a.error IS NULL ORDER BY a.rowid LIMIT ?`);
    let after = 0;
    while (ids.length < maxRows) {
      const rows = q.all(after, chunk);
      if (!rows.length) break;
      after = rows.at(-1).r;
      for (const r of rows) {
        const title = r.st ?? r.tt;
        if (!title || ids.length >= maxRows) continue; // not playable here: never suggested
        const p = soundProfile(r);
        if (!p) continue;
        const n = ids.length;
        if (n >= cap) grow();
        ids.push(r.video_id);
        vec.set(p.v, n * F);
        bpm[n] = r.bpm > 0 ? r.bpm : NaN;
        cam[n] = p.cam ? (p.cam.major ? p.cam.n : -p.cam.n) : 0;
        const artist = firstArtist(r.sa, r.sj) || firstArtist(null, r.tj);
        lang[n] = LANG_CODE[songLang(title, artist, persian.has(r.aid))] ?? 0;
      }
      if (rows.length < chunk) break;
      if (pauseMs) await sleep(pauseMs);
    }
    const n = ids.length;
    this.ids = ids;
    this.vec = vec.slice(0, n * F);
    this.bpm = bpm.slice(0, n);
    this.cam = cam.slice(0, n);
    this.lang = lang.slice(0, n);
    this.pos = new Map(ids.map((id, i) => [id, i]));
    this.loadedAt = now;
    return this;
  }

  /** Memory held, bytes (rough). */
  bytes() { return this.vec.byteLength + this.bpm.byteLength + this.cam.byteLength + this.lang.byteLength + this.ids.length * 80; }

  profileAt(i) {
    const c = this.cam[i];
    return { v: this.vec.subarray(i * F, i * F + F), bpm: Number.isNaN(this.bpm[i]) ? null : this.bpm[i], cam: c ? { n: Math.abs(c), major: c > 0 } : null };
  }

  /**
   * The [k] songs whose sound is closest to [profile] (mean absolute
   * difference; another known language counts as 0.08 further). Returns
   * [{ id, sim }] closest first (sim = audioSim), [exclude] left out.
   */
  knn(profile, { k = 80, lang = null, exclude = new Set() } = {}) {
    if (!profile || !this.ids.length) return [];
    const v = profile.v, L = LANG_CODE[lang] ?? 0;
    const bestD = new Float64Array(k).fill(Infinity), bestI = new Int32Array(k).fill(-1);
    let worst = Infinity, worstAt = 0, filled = 0;
    const n = this.ids.length;
    for (let i = 0; i < n; i++) {
      if (exclude.size && exclude.has(this.ids[i])) continue;
      const o = i * F;
      let sum = 0, cnt = 0;
      for (let f = 0; f < F; f++) {
        const a = v[f], b = this.vec[o + f];
        if (a !== a || b !== b) continue;
        sum += a > b ? a - b : b - a;
        cnt++;
      }
      if (cnt < 4) continue;
      let d = sum / cnt;
      const li = this.lang[i];
      if (L && li && li !== L && !((L === 1 && li === 4) || (L === 4 && li === 1))) d += 0.08;
      if (filled < k) {
        bestD[filled] = d; bestI[filled] = i; filled++;
        if (filled === k) { worst = -1; for (let j = 0; j < k; j++) if (bestD[j] > worst) { worst = bestD[j]; worstAt = j; } }
      } else if (d < worst) {
        bestD[worstAt] = d; bestI[worstAt] = i;
        worst = -1;
        for (let j = 0; j < k; j++) if (bestD[j] > worst) { worst = bestD[j]; worstAt = j; }
      }
    }
    const out = [];
    for (let j = 0; j < filled; j++) {
      const i = bestI[j];
      out.push({ id: this.ids[i], d: bestD[j], sim: audioSim(profile, this.profileAt(i)) ?? 0 });
    }
    return out.sort((a, b) => a.d - b.d || (a.id < b.id ? -1 : 1)).map(({ id, sim }) => ({ id, sim }));
  }
}

// ------------------------------------------------------------------ finder

/**
 * One song's own-signal neighbours: [{ id, parts: { audio, tag, artist, ext, lang } }]
 * best first (parts 0..1, see rec_signals.oursScore). Co-listening is added later.
 */
export class NeighborFinder {
  #db;
  #audio;
  #persian = null;
  #persianAt = 0;
  #idf = new Map();
  #tagTotal = null;
  #weights;
  #now;
  #sql = new Map();

  constructor({ db, audioIndex = null, weights = DEFAULT_WEIGHTS, now = () => Date.now() }) {
    this.#db = db;
    this.#audio = audioIndex;
    this.#weights = weights;
    this.#now = now;
  }

  set audioIndex(ix) { this.#audio = ix; }
  get audioIndex() { return this.#audio; }

  #q(text) {
    let s = this.#sql.get(text);
    if (!s) this.#sql.set(text, (s = this.#db.prepare(text)));
    return s;
  }

  #tryAll(text, ...args) {
    try { return this.#q(text).all(...args); } catch { return []; } // a table this copy lacks
  }

  persian() {
    if (!this.#persian || this.#now() - this.#persianAt > 6 * 3600_000) {
      this.#persian = persianArtistSet(this.#db);
      this.#persianAt = this.#now();
    }
    return this.#persian;
  }

  /** idf of a tag from a capped count of its songs (index song_tags_tag_w; cached). */
  idf(tag) {
    const k = tag.toLowerCase();
    let v = this.#idf.get(k);
    if (v == null) {
      if (this.#tagTotal == null) {
        // Songs with tags, roughly: rows / 6 (a song has ~6 tags). MAX(rowid) is instant.
        const r = this.#tryAll("SELECT MAX(rowid) n FROM song_tags")[0];
        this.#tagTotal = Math.max(1000, Math.round((r?.n ?? 0) / 6));
      }
      const df = this.#tryAll("SELECT COUNT(*) n FROM (SELECT 1 FROM song_tags WHERE tag=? LIMIT 20001)", tag)[0]?.n ?? 0;
      v = tagIdf(df, this.#tagTotal);
      if (this.#idf.size > 20_000) this.#idf.clear();
      this.#idf.set(k, v);
    }
    return v;
  }

  /**
   * [light]: request-time mode (fewer candidates, no sound search even with an
   * index). [k]: neighbours kept.
   */
  find(seed, { k = 40, light = false } = {}) {
    if (!YT_ID.test(seed)) return [];
    const db = this.#db;
    const persian = this.persian();
    const seedF = songFeatures(db, [seed], { persian }).get(seed);
    const cands = new Map(); // id -> parts
    const part = (id, name, v) => {
      if (id === seed || !YT_ID.test(id) || !(v > 0)) return;
      let p = cands.get(id);
      if (!p) cands.set(id, (p = {}));
      if (v > (p[name] ?? 0)) p[name] = Math.min(1, v);
    };
    const lim = light ? 40 : 100;

    // Last.fm / ListenBrainz similar recordings, both directions.
    for (const r of this.#tryAll("SELECT similar_id id, match FROM lastfm_similar WHERE video_id=? ORDER BY match DESC LIMIT ?", seed, lim)) part(r.id, "ext", r.match ?? 0);
    for (const r of this.#tryAll("SELECT video_id id, match FROM lastfm_similar WHERE similar_id=? ORDER BY match DESC LIMIT ?", seed, lim)) part(r.id, "ext", r.match ?? 0);
    const lb = this.#tryAll("SELECT similar_id id, score FROM lb_similar WHERE video_id=? ORDER BY score DESC LIMIT ?", seed, lim);
    const lbMax = lb[0]?.score;
    if (lbMax > 0) for (const r of lb) part(r.id, "ext", 0.8 * (r.score ?? 0) / lbMax);

    // Artists: the same (1) and similar ones (YouTube Music rank, Last.fm match, ListenBrainz score).
    const artistIds = seedF?.artistIds ?? this.#tryAll("SELECT artist_id FROM song_artists WHERE video_id=? ORDER BY position", seed).map((r) => r.artist_id);
    const perSame = light ? 15 : 30, perSimilar = light ? 4 : 8, nSimilar = light ? 6 : 12;
    const songsOf = (aid, n) => this.#tryAll("SELECT video_id FROM song_artists WHERE artist_id=? LIMIT ?", aid, n).map((r) => r.video_id);
    const seenArtists = new Set(artistIds);
    for (const aid of artistIds.slice(0, 3)) for (const id of songsOf(aid, perSame)) part(id, "artist", 1);
    const similar = [];
    for (const aid of artistIds.slice(0, 2)) {
      for (const r of this.#tryAll("SELECT related_id id, rank FROM artist_related WHERE artist_id=? ORDER BY rank LIMIT ?", aid, nSimilar)) similar.push([r.id, 0.7 / (1 + (r.rank ?? 0) / 5)]);
      for (const r of this.#tryAll("SELECT similar_id id, match FROM lastfm_artist_similar WHERE artist_id=? ORDER BY match DESC LIMIT ?", aid, nSimilar)) similar.push([r.id, 0.7 * (r.match ?? 0)]);
      const rows = this.#tryAll("SELECT similar_id id, score FROM lb_artist_similar WHERE artist_id=? ORDER BY score DESC LIMIT ?", aid, nSimilar);
      for (const r of rows) if (rows[0].score > 0) similar.push([r.id, 0.5 * (r.score ?? 0) / rows[0].score]);
    }
    similar.sort((a, b) => b[1] - a[1]);
    let usedSimilar = 0;
    for (const [aid, w] of similar) {
      if (seenArtists.has(aid) || usedSimilar >= nSimilar) continue;
      seenArtists.add(aid);
      usedSimilar++;
      for (const id of songsOf(aid, perSimilar)) part(id, "artist", w);
    }

    // Tags: the seed's most telling tags (weight x idf), each tag's best songs.
    const seedTags = seedF?.tags ?? [];
    const telling = seedTags.map((t) => ({ ...t, w: (t.weight ?? 0.5) * this.idf(t.tag) }))
      .sort((a, b) => b.w - a.w).slice(0, light ? 3 : 5);
    for (const t of telling) {
      for (const r of this.#tryAll("SELECT video_id FROM song_tags WHERE tag=? ORDER BY weight DESC LIMIT ?", t.tag, light ? 25 : 50)) {
        if (!cands.has(r.video_id) && r.video_id !== seed) cands.set(r.video_id, {});
      }
    }

    // Sound: the closest analysed songs (full builds only).
    let knn = [];
    if (!light && this.#audio?.size && seedF?.profile) {
      knn = this.#audio.knn(seedF.profile, { k: 80, lang: seedF.lang, exclude: new Set([seed]) });
      for (const r of knn) if (!cands.has(r.id)) cands.set(r.id, {});
    }

    // Score every candidate on every feature (batched lookups), keep the best k.
    const ids = [...cands.keys()].slice(0, light ? 200 : 500);
    const feats = songFeatures(db, ids, { persian });
    const idfMap = new Map();
    for (const f of [seedF, ...feats.values()]) for (const t of f?.tags ?? []) {
      const k2 = t.tag.toLowerCase();
      if (!idfMap.has(k2)) idfMap.set(k2, this.idf(t.tag));
    }
    const out = [];
    for (const id of ids) {
      const f = feats.get(id);
      if (!f) continue; // no title here: can't be shown
      const p = cands.get(id);
      if (seedF) {
        const a = audioSim(seedF.profile, f.profile);
        if (a != null) p.audio = audioScore(a);
        const t = tagSim(seedTags, f.tags, idfMap);
        if (t > 0) p.tag = t;
        p.lang = langMatch(seedF.lang, f.lang);
      }
      const s = oursScore(p, this.#weights);
      if (s > 0) out.push({ id, parts: p, s });
    }
    out.sort((a, b) => b.s - a.s || (a.id < b.id ? -1 : 1));
    return out.slice(0, k).map(({ id, parts }) => ({ id, parts }));
  }
}

// ------------------------------------------------------------------ storage

const PART_KEYS = ["audio", "tag", "artist", "ext", "lang"];
/** "id,audio,tag,artist,ext,lang;..." with each part as 0..100 (empty = 0, lang empty = 100). */
export function encodeNeighbors(list) {
  return list.map(({ id, parts }) => [id, ...PART_KEYS.map((k) => {
    const v = parts[k];
    if (k === "lang") return v == null || v >= 1 ? "" : Math.round(v * 100);
    return v > 0 ? Math.round(v * 100) : "";
  })].join(",")).join(";");
}
export function decodeNeighbors(text) {
  if (!text) return [];
  return text.split(";").map((e) => {
    const [id, ...vals] = e.split(",");
    const parts = {};
    PART_KEYS.forEach((k, i) => {
      const s = vals[i];
      if (k === "lang") parts.lang = s ? Number(s) / 100 : 1;
      else if (s) parts[k] = Number(s) / 100;
    });
    return { id, parts };
  }).filter((x) => YT_ID.test(x.id));
}

/** rec_neighbors (catalog.js v31). Every method copes with the table missing (read-only copies). */
export class SqlNeighborStore {
  #db;
  #ok = null;
  #sql = new Map();
  constructor(db) { this.#db = db; }
  #q(text) {
    let s = this.#sql.get(text);
    if (!s) this.#sql.set(text, (s = this.#db.prepare(text)));
    return s;
  }
  get available() {
    if (this.#ok === null) this.#ok = hasTable(this.#db, "rec_neighbors");
    return this.#ok;
  }
  /** { builtAt, ver, list } or null. */
  get(seed) {
    if (!this.available) return null;
    const r = this.#q("SELECT built_at, ver, data FROM rec_neighbors WHERE video_id=?").get(seed);
    return r ? { builtAt: r.built_at, ver: r.ver, list: decodeNeighbors(r.data) } : null;
  }
  /** built_at and ver only (the builder's staleness check). */
  meta(seed) {
    if (!this.available) return null;
    return this.#q("SELECT built_at builtAt, ver FROM rec_neighbors WHERE video_id=?").get(seed) ?? null;
  }
  /** One short transaction for [rows]: [{ seed, list }]. */
  put(rows, now, extra = null) {
    if (!this.available || !rows.length) return;
    const ins = this.#q("INSERT OR REPLACE INTO rec_neighbors(video_id, built_at, ver, n, data) VALUES(?,?,?,?,?)");
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      for (const { seed, list } of rows) ins.run(seed, now, NEIGHBOR_VERSION, list.length, encodeNeighbors(list));
      extra?.();
      this.#db.exec("COMMIT");
    } catch (e) {
      try { this.#db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw e;
    }
  }
  /** Deletes up to [limit] rows built before [before]; how many went. */
  dropOlder(before, limit = 200) {
    if (!this.available) return 0;
    return Number(this.#q("DELETE FROM rec_neighbors WHERE rowid IN (SELECT rowid FROM rec_neighbors WHERE built_at < ? LIMIT ?)").run(before, limit).changes);
  }
  /** Row count and stored bytes (a scan of this small table: admin only). */
  size() {
    if (!this.available) return { rows: 0, bytes: 0 };
    const r = this.#q("SELECT COUNT(*) rows, COALESCE(SUM(length(data)), 0) + COUNT(*) * 40 bytes FROM rec_neighbors").get();
    return { rows: Number(r.rows), bytes: Number(r.bytes) };
  }
}

/** Neighbour lists worked out on demand and kept in memory (evaluation, tests, read-only copies). */
export class MemoryNeighborStore {
  #finder;
  #cache = new Map();
  #max;
  constructor(finder, { max = 50_000 } = {}) { this.#finder = finder; this.#max = max; }
  get available() { return true; }
  get(seed) {
    let hit = this.#cache.get(seed);
    if (!hit) {
      hit = { builtAt: 0, ver: NEIGHBOR_VERSION, list: this.#finder.find(seed) };
      if (this.#cache.size >= this.#max) this.#cache.clear();
      this.#cache.set(seed, hit);
    }
    return hit;
  }
}

// ------------------------------------------------------------------ builder

/**
 * Fills rec_neighbors for the songs our listeners play (most listened
 * first), [budgetMs] of work per step then a [pauseMs] pause, one short
 * transaction per step, a PASSIVE checkpoint every [checkpointEvery] steps.
 * Rows are redone after [rebuildDays]; rows nobody needs any more (not
 * rebuilt for [dropDays]) are deleted at the end of a pass. Where it got to is
 * kept in meta "rec_build", so a restart goes on from there.
 */
export class RecBuilder {
  #catalog;
  #seeds;
  #store;
  #finder;
  #opts;
  #timer = null;
  #running = false;
  #stopped = false;
  state = { pass: 0, pos: 0, built: 0, steps: 0, lastPassAt: null, lastStepMs: 0, seeds: 0, phase: "idle", error: null };

  /** [seeds]: () => song ids to build, most important first (recommend_v2 seedsToBuild). */
  constructor({ catalog, seeds, store = new SqlNeighborStore(catalog.db), weights = DEFAULT_WEIGHTS, now = () => Date.now(), log = console, ...opts }) {
    this.#catalog = catalog;
    this.#seeds = seeds;
    this.#store = store;
    this.#finder = new NeighborFinder({ db: catalog.db, weights, now });
    this.now = now;
    this.log = log;
    this.#opts = {
      budgetMs: 40, pauseMs: 1500, maxSongs: 40_000, k: 40, rebuildDays: 7, dropDays: 30,
      checkpointEvery: 20, passEveryMs: 6 * 3600_000, startDelayMs: 10 * 60_000, indexMaxAgeMs: 24 * 3600_000,
      sleep, ...opts,
    };
  }

  get available() { return this.#store.available; }
  get finder() { return this.#finder; }

  start() {
    if (!this.available || this.#timer || this.#stopped) return false;
    this.#timer = setTimeout(() => this.#loop(), this.#opts.startDelayMs);
    this.#timer.unref?.();
    return true;
  }

  stop() {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  async #loop() {
    this.#timer = null;
    try { await this.runPass(); } catch (e) {
      this.state.error = String(e?.message || e).slice(0, 200);
      this.log.error?.(`[rec-build] ${this.state.error}`);
    }
    if (this.#stopped) return;
    this.#timer = setTimeout(() => this.#loop(), this.#opts.passEveryMs);
    this.#timer.unref?.();
  }

  #cursor() {
    const r = this.#catalog.db.prepare("SELECT value FROM meta WHERE key='rec_build'").get();
    return parse(r?.value, null);
  }
  #saveCursor(v) {
    this.#catalog.db.prepare("INSERT INTO meta(key, value) VALUES('rec_build', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(v));
  }

  /** Whether [seed]'s row is missing, of another formula version, or old. */
  #stale(seed, now) {
    const m = this.#store.meta(seed);
    return !m || m.ver !== NEIGHBOR_VERSION || m.builtAt < now - this.#opts.rebuildDays * 864e5;
  }

  /** One whole pass (resumes a pass a restart cut short). Returns what it did. */
  async runPass() {
    if (this.#running || !this.available) return null;
    this.#running = true;
    const o = this.#opts;
    try {
      const now = this.now();
      this.state.phase = "index";
      const ix = this.#finder.audioIndex;
      if (!ix || now - ix.loadedAt > o.indexMaxAgeMs) {
        this.#finder.audioIndex = await new AudioIndex().load(this.#catalog.db, { now, pauseMs: o.indexPauseMs ?? 30 });
      }
      this.state.phase = "build";
      const seeds = this.#seeds().filter((x) => YT_ID.test(x)).slice(0, o.maxSongs);
      this.state.seeds = seeds.length;
      const cur = this.#cursor();
      let pos = cur && now - (cur.startedAt ?? 0) < 2 * 864e5 ? Math.min(cur.pos ?? 0, seeds.length) : 0;
      const startedAt = cur && pos > 0 ? cur.startedAt : now;
      let built = 0;
      while (pos < seeds.length && !this.#stopped) {
        const t0 = performance.now();
        const rows = [];
        const at = this.now();
        do { // at least one seed a step, more while the step is within budget
          const seed = seeds[pos++];
          if (this.#stale(seed, at)) rows.push({ seed, list: this.#finder.find(seed, { k: o.k }) });
        } while (pos < seeds.length && performance.now() - t0 < o.budgetMs);
        this.#store.put(rows, at, () => this.#saveCursor({ startedAt, pos }));
        if (!rows.length) this.#saveCursor({ startedAt, pos });
        built += rows.length;
        this.state.pos = pos;
        this.state.built += rows.length;
        this.state.lastStepMs = Math.round(performance.now() - t0);
        if (++this.state.steps % o.checkpointEvery === 0) this.#checkpoint();
        if (rows.length) await o.sleep(o.pauseMs);
        else await o.sleep(Math.min(50, o.pauseMs)); // only staleness checks: a short breath
      }
      // Rows nobody rebuilt for a month: their songs aren't played any more.
      this.state.phase = "drop";
      let dropped = 0;
      for (let n; (n = this.#store.dropOlder(now - o.dropDays * 864e5, 200)) > 0 && !this.#stopped;) {
        dropped += n;
        await o.sleep(o.pauseMs);
      }
      this.#checkpoint();
      if (pos >= seeds.length) this.#saveCursor({ startedAt: now, pos: 0, doneAt: this.now() });
      this.state.pass++;
      this.state.lastPassAt = this.now();
      this.state.phase = "idle";
      this.state.error = null;
      return { seeds: seeds.length, built, dropped };
    } finally {
      this.#running = false;
      if (this.state.phase !== "idle") this.state.phase = "stopped";
    }
  }

  #checkpoint() {
    try { this.#catalog.db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch { /* busy: next time */ }
  }

  stats() {
    const ix = this.#finder.audioIndex;
    return {
      ...this.state,
      table: this.#store.size?.() ?? null,
      audioIndex: ix ? { songs: ix.size, bytes: ix.bytes(), loadedAt: ix.loadedAt } : null,
      options: Object.fromEntries(Object.entries(this.#opts).filter(([, v]) => typeof v !== "function")),
    };
  }
}

export const _private = { LANG_NAME, camelot };
