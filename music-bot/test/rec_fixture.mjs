// Shared catalog fixture for the recommender v2 tests (not a test file itself).
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../src/catalog.js";
import { Recommender } from "../src/recommend.js";
import { RecommenderV2 } from "../src/recommend_v2.js";

export const MIN = 6e4;
export const DAY = 864e5;
export const NOW = Date.UTC(2026, 5, 1, 12);
/** An 11-character id from a short name ("a1" -> "a1_________"). */
export const vid = (name) => (name + "_".repeat(11)).slice(0, 11);

export function setup({ store, ytWeight = 0.35, mode, users = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "recv2-"));
  const usersDir = join(dir, "users");
  if (users) mkdirSync(usersDir);
  const catalog = new Catalog(join(dir, "c.db"));
  const base = new Recommender({ catalog, usersDir, now: () => NOW });
  const v2 = new RecommenderV2({ catalog, base, now: () => NOW, store, ytWeight, mode, log: { error() {} } });
  const cleanup = () => { catalog.close(); rmSync(dir, { recursive: true, force: true }); };
  return { dir, catalog, usersDir, base, v2, cleanup };
}

/** Default sound of a "style": every feature near [level], tempo [bpm]. */
export const sound = (level, { bpm = 100, key = "A", scale = "minor", ...over } = {}) => ({
  bpm, key, scale, energy: level, danceability: level, valence: level, arousal: level, happy: level,
  sad: 1 - level, relaxed: 1 - level, aggressive: level * 0.5, party: level, acoustic: 1 - level,
  electronic: level, instrumental: 0.1, ...over,
});

/**
 * A song stored with title/artist, its artist row and link, optional analysis
 * and tags. [only: "track"] = a crawled track only (no songs row).
 */
export function addSong(catalog, id, { title, artist, artistId = null, analysis = null, tags = [], only = null, status = null }) {
  const db = catalog.db;
  if (only === "track") {
    db.prepare("INSERT OR REPLACE INTO tracks(video_id,title,artists_json,first_seen,last_seen) VALUES(?,?,?,1,1)")
      .run(id, title, JSON.stringify([{ id: artistId, name: artist }]));
  } else {
    catalog.stored(id, { title, artist, msgId: 1 });
  }
  if (artistId) {
    db.prepare("INSERT OR IGNORE INTO artists(id,name) VALUES(?,?)").run(artistId, artist);
    db.prepare("INSERT OR IGNORE INTO song_artists(video_id,artist_id,position) VALUES(?,?,0)").run(id, artistId);
  }
  if (analysis) catalog.saveAnalysis(id, analysis, "test");
  for (const [tag, weight] of tags) {
    db.prepare("INSERT OR REPLACE INTO song_tags(tag,video_id,weight,src) VALUES(?,?,?,'test')").run(tag, id, weight);
  }
  if (status === "unavailable") catalog.failed(id, "s", "x", { unavailable: true });
  if (status === "failed") db.prepare("UPDATE songs SET status='failed' WHERE video_id=?").run(id);
}

export const related = (catalog, from, ids, kind = "related") => {
  const st = catalog.db.prepare("INSERT OR REPLACE INTO related(video_id,related_id,kind,rank) VALUES(?,?,?,?)");
  ids.forEach((id, i) => st.run(from, id, kind, i));
};

/** Plays of one listener, [gap] minutes apart from [start]. */
export const plays = (catalog, uid, ids, { gap = 4, start = NOW - 10 * DAY } = {}) =>
  catalog.recordPlays(ids.map((videoId, i) => ({ videoId, uid, at: start + i * gap * MIN, source: "disk" })));

export const syncFile = (usersDir, name, events) =>
  writeFileSync(join(usersDir, `${name}.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n");

const rng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/**
 * A small world for the offline evaluation: [clusters] styles (sound, tags,
 * language), 15 artists x 4 songs each; YouTube related lists that are mostly
 * the same style plus noise; [users] listeners with a home style, playing
 * songs by popularity (Zipf) over 60 days, discovering new ones as they go.
 * Deterministic for a [seed].
 */
export function syntheticWorld(catalog, usersDir, { seed = 7, users = 40, clusters = 3, perCluster = 60, ytNoise = 0.4, now = NOW } = {}) {
  const r = rng(seed);
  const styles = [
    { tag: "persian pop", level: 0.8, fa: true },
    { tag: "rock", level: 0.5, fa: false },
    { tag: "jazz", level: 0.2, fa: false },
    { tag: "rap", level: 0.95, fa: true },
  ].slice(0, clusters);
  const songs = [];
  const db = catalog.db;
  db.exec("BEGIN");
  const ins = db.prepare("INSERT INTO songs(video_id,status,title,artist,plays) VALUES(?,'stored',?,?,0)");
  const art = db.prepare("INSERT OR IGNORE INTO artists(id,name) VALUES(?,?)");
  const sa = db.prepare("INSERT OR IGNORE INTO song_artists(video_id,artist_id,position) VALUES(?,?,0)");
  const tag = db.prepare("INSERT OR REPLACE INTO song_tags(tag,video_id,weight,src) VALUES(?,?,?,'t')");
  const an = db.prepare(`INSERT INTO song_analysis(video_id,bpm,key,scale,energy,danceability,valence,arousal,happy,sad,relaxed,aggressive,party,acoustic,electronic,instrumental,analyzed_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`);
  styles.forEach((st, c) => {
    for (let i = 0; i < perCluster; i++) {
      const id = `c${c}s${i}`.padEnd(11, "_");
      const a = Math.floor(i / 4);
      const artistId = `UC${c}a${a}`;
      const artist = st.fa ? `خواننده ${c}${a}` : `Artist ${c}-${a}`;
      ins.run(id, st.fa ? `ترانه ${c} ${i}` : `Song ${c} ${i}`, artist);
      art.run(artistId, artist);
      sa.run(id, artistId);
      tag.run(st.tag, id, 0.6 + 0.4 * r());
      if (r() < 0.5) tag.run(`${st.tag} ${a}`, id, 0.8);
      if (r() < 0.8) {
        const L = Math.min(1, Math.max(0, st.level + (r() - 0.5) * 0.15));
        const f = () => Math.min(1, Math.max(0, L + (r() - 0.5) * 0.1));
        an.run(id, 80 + c * 20 + r() * 10, "A", "minor", f(), f(), f(), f(), f(), 1 - f(), 1 - f(), f() / 2, f(), 1 - f(), f(), 0.1);
      }
      songs.push({ id, c, i });
    }
  });
  // YouTube: 20 related per song, mostly its style (popular ones first), some noise.
  const rel = db.prepare("INSERT OR REPLACE INTO related(video_id,related_id,kind,rank) VALUES(?,?,'related',?)");
  for (const s of songs) {
    const same = songs.filter((x) => x.c === s.c && x.id !== s.id);
    const picked = new Set();
    for (let k = 0; picked.size < 20 && k < 200; k++) {
      const pool = r() < ytNoise ? songs : same;
      const x = pool[Math.floor(Math.pow(r(), 1.5) * pool.length)];
      if (x.id !== s.id) picked.add(x.id);
    }
    [...picked].forEach((id, rank) => rel.run(s.id, id, rank));
  }
  db.exec("COMMIT");
  // Listeners: a home style, sessions of 5 songs every other day for 60 days.
  const ev = [];
  for (let u = 0; u < users; u++) {
    const home = u % clusters;
    const mine = songs.filter((x) => x.c === home);
    // Each listener's taste: a random rotation of the style's popularity order.
    const shift = Math.floor(r() * 8);
    for (let day = 60; day >= 1; day -= 2) {
      const start = now - day * DAY + Math.floor(r() * 6) * 3600_000;
      const reach = Math.min(mine.length, 8 + Math.floor((60 - day) / 2)); // discovers more over time
      for (let j = 0; j < 5; j++) {
        const pool = r() < 0.1 ? songs : mine;
        const idx = pool === mine ? (Math.floor(Math.pow(r(), 2) * reach) + shift) % mine.length : Math.floor(r() * pool.length);
        ev.push({ videoId: pool[idx].id, uid: `user${u}`, at: start + j * 4 * MIN, source: "disk" });
      }
    }
  }
  catalog.recordPlays(ev);
  if (usersDir) writeFileSync(join(usersDir, "links.json"), "{}");
  return { songs, styles };
}
