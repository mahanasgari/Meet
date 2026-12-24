// Recommender v2: the pure parts (no database). Feature similarity between two
// songs, the "ours" score from those features, the blend with YouTube's
// related lists, mood and discovery factors and the MMR diversity pass.
// Every function here is deterministic and cheap; recommend_v2.js and
// rec_neighbors.js feed them rows read with indexed lookups.
import { guessLang } from "./discover.js";

/** Analysis columns used as the sound vector (all 0..1 in song_analysis). */
export const AUDIO_FEATURES = [
  "energy", "danceability", "valence", "arousal", "happy", "sad", "relaxed",
  "aggressive", "party", "acoustic", "electronic", "instrumental",
];
export const AUDIO_SQL_COLS = ["bpm", "key", "scale", ...AUDIO_FEATURES].join(", ");

/** Weights of the "ours" score (see docs/recommender-v2.md). Env REC_W_<NAME> overrides each. */
export const DEFAULT_WEIGHTS = Object.freeze({
  co: 1.5, // co-listening (sessions of our listeners)
  ext: 0.9, // Last.fm / ListenBrainz similar recordings
  tag: 0.7, // tag / genre overlap (song_tags, idf weighted)
  artist: 0.5, // same artist (1) or similar artist (rank based)
  audio: 0.6, // sound-alike (song_analysis)
});

export function weightsFromEnv(env = process.env) {
  const w = { ...DEFAULT_WEIGHTS };
  for (const k of Object.keys(w)) {
    const v = Number(env[`REC_W_${k.toUpperCase()}`]);
    if (env[`REC_W_${k.toUpperCase()}`] != null && Number.isFinite(v) && v >= 0) w[k] = v;
  }
  return w;
}

/** YouTube's share of the blend when our signals are strong (env REC_YT_WEIGHT, 0..1, default 0.35). */
export function ytWeightFromEnv(env = process.env) {
  const v = Number(env.REC_YT_WEIGHT);
  return env.REC_YT_WEIGHT != null && env.REC_YT_WEIGHT !== "" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.35;
}

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

// ------------------------------------------------------------------ audio

/** Float vector of a song_analysis row (null when the row is missing or unanalysed). */
export function audioVector(row) {
  if (!row) return null;
  const v = new Float32Array(AUDIO_FEATURES.length);
  let n = 0;
  for (let i = 0; i < AUDIO_FEATURES.length; i++) {
    const x = row[AUDIO_FEATURES[i]];
    if (x == null || !Number.isFinite(x)) v[i] = NaN;
    else { v[i] = x; n++; }
  }
  return n >= 4 ? v : null;
}

/** 0..1: 1 - mean absolute difference over the features both songs have (null when fewer than 4 shared). */
export function timbreSim(a, b) {
  if (!a || !b) return null;
  let sum = 0, n = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x !== x || y !== y) continue; // NaN
    sum += Math.abs(x - y);
    n++;
  }
  return n >= 4 ? 1 - sum / n : null;
}

/** Tempo closeness 0..1, half/double time count as the same groove. null when unknown. */
export function tempoSim(bpmA, bpmB) {
  if (!(bpmA > 0) || !(bpmB > 0)) return null;
  const r = Math.min(...[bpmB, bpmB * 2, bpmB / 2].map((b) => Math.abs(Math.log(bpmA / b))));
  return clamp01(1 - r / Math.log(1.25)); // 25% apart = 0
}

const PITCH = { C: 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, F: 5, "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11 };
/** Camelot wheel position 1..12 of a key ("A", "minor"), null when unknown. */
export function camelot(key, scale) {
  const p = PITCH[key];
  if (p == null || (scale !== "major" && scale !== "minor")) return null;
  // Major: C=8B, G=9B ... (fifths). Minor: A=8A, E=9A ...
  const ref = scale === "major" ? 0 : 9;
  const fifths = (((p - ref) * 7) % 12 + 12) % 12;
  return { n: ((fifths + 7) % 12) + 1, major: scale === "major" };
}

/** Harmonic compatibility 0..1: same key 1, neighbour or relative 0.8, otherwise 0.4. null when unknown. */
export function keySim(a, b) {
  if (!a || !b) return null;
  const d = Math.min(Math.abs(a.n - b.n), 12 - Math.abs(a.n - b.n));
  if (d === 0 && a.major === b.major) return 1;
  if ((d === 1 && a.major === b.major) || (d === 0 && a.major !== b.major)) return 0.8;
  return 0.4;
}

/** A compact sound profile of an analysis row: { v, bpm, cam }. null without a usable vector. */
export function soundProfile(row) {
  const v = audioVector(row);
  if (!v) return null;
  return { v, bpm: row.bpm ?? null, cam: camelot(row.key, row.scale) };
}

/** Sound-alike 0..1 of two profiles: 0.8 timbre/mood + 0.1 tempo + 0.1 key (missing parts reweighted). */
export function audioSim(pa, pb) {
  if (!pa || !pb) return null;
  const t = timbreSim(pa.v, pb.v);
  if (t == null) return null;
  let sum = 0.8 * t, w = 0.8;
  const tp = tempoSim(pa.bpm, pb.bpm);
  if (tp != null) { sum += 0.1 * tp; w += 0.1; }
  const k = keySim(pa.cam, pb.cam);
  if (k != null) { sum += 0.1 * k; w += 0.1; }
  return sum / w;
}

/**
 * Audio similarity in "neighbour" scale: songs are mostly 0.7..0.95 alike on
 * raw numbers, so only the part above [floor] counts, stretched to 0..1.
 */
export const audioScore = (sim, floor = 0.8) => (sim == null ? 0 : clamp01((sim - floor) / (1 - floor)));

// ------------------------------------------------------------------ tags

/** Tags that say nothing about how a song sounds (sources, places, years...). */
const NOISE_TAG = /^(seen live|favorites?|favourites?|my favorites?|spotify|youtube|albums i own|\d{2,4}s?|under \d+ listeners|beautiful|awesome|love at first listen)$/i;
export const usefulTag = (t) => typeof t === "string" && t.length >= 2 && t.length <= 40 && !NOISE_TAG.test(t.trim());

/**
 * Weighted cosine of two tag lists [{tag, weight}] with idf(tag) (Map tag -> idf,
 * missing = 1). 0..1; 0 when either list is empty.
 */
export function tagSim(a, b, idf = null) {
  if (!a?.length || !b?.length) return 0;
  const vec = (list) => {
    const m = new Map();
    for (const { tag, weight } of list) {
      if (!usefulTag(tag)) continue;
      const k = tag.toLowerCase();
      const w = (weight ?? 0.5) * (idf?.get(k) ?? 1);
      if (w > (m.get(k) ?? 0)) m.set(k, w);
    }
    return m;
  };
  const x = vec(a), y = vec(b);
  let dot = 0, nx = 0, ny = 0;
  for (const [k, w] of x) { nx += w * w; const o = y.get(k); if (o) dot += w * o; }
  for (const w of y.values()) ny += w * w;
  return nx && ny ? clamp01(dot / Math.sqrt(nx * ny)) : 0;
}

/** Inverse document frequency of a tag that [df] songs of [total] carry, scaled to ~0.2..1. */
export function tagIdf(df, total) {
  if (!(df > 0) || !(total > 0)) return 1;
  const max = Math.log(1 + total);
  return Math.max(0.2, Math.log(1 + total / df) / max);
}

// ------------------------------------------------------------------ language

/** "fa" | "ar" | "tr" | "en" | null: script of title/artist, or Persian when the artist is a known Persian artist. */
export function songLang(title, artist, persianArtist = false) {
  if (persianArtist) return "fa";
  return guessLang(title, artist);
}

/** Language factor in similarTo: unknown or same 1, different 0.55 (fa/ar count as close: 0.8). */
export function langMatch(a, b) {
  if (!a || !b || a === b) return 1;
  if ((a === "fa" && b === "ar") || (a === "ar" && b === "fa")) return 0.8;
  return 0.55;
}

// ------------------------------------------------------------------ the "ours" score

/**
 * Score of a neighbour from its parts (each 0..1):
 *   co: co-listening, ext: Last.fm/ListenBrainz similarity, tag: tag overlap,
 *   artist: same/similar artist, audio: audioScore(), lang: langMatch()
 * Audio alone is a weak signal (very different songs can measure alike), so it
 * counts fully only when tags, artists, listeners or external lists agree.
 */
export function oursScore(p, w = DEFAULT_WEIGHTS) {
  const co = p.co ?? 0, ext = p.ext ?? 0, tag = p.tag ?? 0, artist = p.artist ?? 0, audio = p.audio ?? 0;
  const support = co > 0 || ext > 0 || tag >= 0.15 || artist > 0;
  const s = w.co * co + w.ext * ext + w.tag * tag + w.artist * artist + w.audio * audio * (support ? 1 : 0.5);
  return s * (p.lang ?? 1);
}

/** The largest score oursScore can give (all parts 1), to put it on 0..1. */
export const oursMax = (w = DEFAULT_WEIGHTS) => w.co + w.ext + w.tag + w.artist + w.audio;

/**
 * How much our own signals know about a seed, 0..1, from its neighbour list:
 * sqrt(strong / 5 + content / 20), capped at 1: "strong" = co-listened
 * (co >= 0.2) or externally confirmed (ext >= 0.3); "content" = sound or
 * tags only; the same/similar artists' songs don't count (nothing new). Drives the YouTube share in blend().
 */
export function oursConfidence(list) {
  let strong = 0, content = 0;
  for (const p of list) {
    if ((p.co ?? 0) >= 0.2 || (p.ext ?? 0) >= 0.3) strong++;
    else if ((p.tag ?? 0) >= 0.3 || (p.audio ?? 0) >= 0.5) content++; // the artist's own songs say nothing new
  }
  return Math.sqrt(clamp01(strong / 5 + content / 20));
}

/** YouTube's effective share: [base] when we're confident, all of it when we know nothing. */
export const effectiveYtWeight = (base, confidence) => clamp01(base + (1 - base) * (1 - clamp01(confidence)));

/**
 * Blend two 0..1 scores. Both lists agreeing gets a small bonus (up to +10%).
 * source: "both" when each side gave at least 0.05, else the one that did.
 */
export function blend(ours, yt, ytW) {
  const o = ours ?? 0, y = yt ?? 0;
  const score = (1 - ytW) * o + ytW * y + 0.1 * Math.min(o, y);
  const source = o >= 0.05 && y >= 0.05 ? "both" : y > o ? "youtube" : "ours";
  return { score, source };
}

/** 0..1 YouTube score of a related row: rank 0 = 1, decaying; "next" (autoplay) a bit below "related". */
export const ytEdgeScore = (kind, rank) => (kind === "next" ? 0.7 : 1) / (1 + (rank ?? 0) / 10);

// ------------------------------------------------------------------ user-side factors

/** How well an analysis row fits an app mood (chill, happy, sad, party, romantic, energy, focus, sleep), 0..1; null unknown. */
export function moodFit(row, mood) {
  if (!row) return null;
  const g = (k) => (row[k] == null ? null : row[k]);
  const avg = (...xs) => {
    const v = xs.filter((x) => x != null);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  };
  const inv = (x) => (x == null ? null : 1 - x);
  switch (mood) {
    case "chill": case "relaxed": return avg(g("relaxed"), inv(g("aggressive")), inv(g("energy")));
    case "happy": return avg(g("happy"), g("valence"));
    case "sad": return avg(g("sad"), inv(g("valence")));
    case "party": case "dance": return avg(g("party"), g("danceability"));
    case "energy": case "energetic": return avg(g("energy"), g("arousal"), g("aggressive"));
    case "romantic": return avg(g("relaxed"), g("sad"), inv(g("aggressive")), g("acoustic"));
    case "focus": return avg(g("instrumental"), g("relaxed"), inv(g("party")));
    case "sleep": return avg(g("relaxed"), inv(g("energy")), g("acoustic"), inv(g("arousal")));
    default: return null;
  }
}

/** Multiplier for the asked moods: 1 when none asked or unknown, 0.75..1.35 by the best fit. */
export function moodFactor(row, moods) {
  if (!moods?.length) return 1;
  let best = null;
  for (const m of moods) {
    const f = moodFit(row, m);
    if (f != null && (best == null || f > best)) best = f;
  }
  return best == null ? 1 : 0.75 + 0.6 * best;
}

/**
 * Discovery (0 familiar .. 1 adventurous, the app's slider, default 0.4):
 *  - an artist the listener already plays: 1 + 0.6 (0.4 - d)
 *  - a song's popularity pop (0..1): 1 + 0.4 (0.4 - d) (2 pop - 1)
 */
export function familiarFactor(knownArtist, d) {
  return knownArtist ? 1 + 0.6 * (0.4 - d) : 1 + 0.3 * (d - 0.4);
}
export const popularityFactor = (pop, d) => 1 + 0.4 * (0.4 - d) * (2 * clamp01(pop) - 1);

/** 0..1 log-scaled listeners (Last.fm / ListenBrainz users). */
export const popScore = (listeners) => (listeners > 0 ? Math.min(1, Math.log10(1 + listeners) / 7) : 0);

/**
 * Language factor in forUser. [langs] the listener's chosen languages (strict:
 * others are dropped, unknown kept at 0.8); else [share] their learned mix.
 * Returns 0 to drop.
 */
export function userLangFactor(lang, { langs = null, share = null } = {}) {
  if (langs?.size) return lang == null ? 0.8 : langs.has(lang) ? 1 : 0;
  if (!share || !share.size || lang == null) return lang == null ? 0.9 : 1;
  let max = 0;
  for (const v of share.values()) max = Math.max(max, v);
  const s = share.get(lang) ?? 0;
  return 0.4 + 0.6 * (max > 0 ? s / max : 0);
}

// ------------------------------------------------------------------ diversity

/**
 * Maximal marginal relevance: picks [limit] items greedily maximising
 *   lambda * score - (1 - lambda) * max redundancy(item, picked)
 * with at most [perArtist] per artist key. items: [{ score, artistKey, ... }]
 * sorted by score, best first;
 * redundancy(a, b) 0..1. Stable for equal values (input order).
 */
export function mmr(items, { limit, lambda = 0.75, perArtist = 2, redundancy }) {
  const pool = items.slice();
  const out = [];
  const perA = new Map();
  const top = pool.reduce((m, x) => Math.max(m, x.score), 0) || 1;
  while (out.length < limit && pool.length) {
    let best = -1, bestV = -Infinity;
    for (let i = 0; i < pool.length; i++) {
      const c = pool[i];
      if (c.artistKey && (perA.get(c.artistKey) ?? 0) >= perArtist) continue;
      let red = 0;
      if (redundancy) for (const p of out) { const r = redundancy(c, p); if (r > red) red = r; if (red >= 1) break; }
      const v = lambda * (c.score / top) - (1 - lambda) * red;
      if (v > bestV) { bestV = v; best = i; }
      // Sorted by score: once even a non-redundant later pick can't win, stop looking.
      if ((c.score / top) * lambda < bestV) break;
    }
    if (best < 0) break;
    const [c] = pool.splice(best, 1);
    out.push(c);
    if (c.artistKey) perA.set(c.artistKey, (perA.get(c.artistKey) ?? 0) + 1);
  }
  return out;
}

/** Lower-case first artist name: the per-artist cap's key ("" = unknown, no cap). */
export const artistKey = (artist) => String(artist ?? "").split(",")[0].trim().toLowerCase();
