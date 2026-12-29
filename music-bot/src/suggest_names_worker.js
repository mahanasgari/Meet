// Reads the most listened artists and titles from the catalog and builds the
// list of suggest_names.js, on a read-only connection beside the server (run
// by heavy_jobs.js). Tables are read once from end to end, in pieces; names
// are looked up only for what gets into the list.
//
// What may be named: official releases (source_kind 'ytm_track') that at least
// [OWN_LISTENERS] of our listeners played, songs and artists Last.fm knows
// well, and those songs' artists. Never uploads (their own table, not read),
// searches, blocked songs, or what only one person played.
import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { buildNames, MAX_NAMES, MAX_BYTES } from "./suggest_names.js";

const PIECE = 2000;
/** Our own listeners count far above the world's. */
const OWN_PLAY = 100_000;
export const OWN_LISTENERS = 2;
/** Last.fm listeners that make a song or artist known without us. */
export const WORLD_LISTENERS = 100;
/** Channel followers that make an artist known (many Persian ones aren't on Last.fm). */
const FOLLOWERS = 10_000;

/** The [keep] highest scored of what is put in. */
function best(keep) {
  let list = [];
  let floor = -1;
  const trim = () => {
    list.sort((a, b) => b.score - a.score);
    list.length = Math.min(list.length, keep);
    floor = list.length === keep ? list[keep - 1].score : -1;
  };
  return {
    put(item) {
      if (item.score <= floor) return;
      list.push(item);
      if (list.length >= keep * 1.5) trim();
    },
    all() {
      trim();
      return list;
    },
  };
}

const marks = (n) => Array(n).fill("?").join(",");

/**
 * The rows of [table] that are [wanted] (SQL), in the order they lie on the
 * disk, a piece at a time.
 */
function* walk(db, table, columns, wanted = "1") {
  const last = db.prepare(`SELECT MAX(rowid) m FROM ${table}`).get().m ?? 0;
  const q = db.prepare(`SELECT ${columns} FROM ${table} WHERE rowid > ? AND rowid <= ? AND ${wanted}`);
  for (let after = 0; after < last; after += PIECE) yield* q.all(after, after + PIECE);
}

const artistNames = (json) => {
  try {
    return JSON.parse(json || "[]").map((a) => a?.name).filter(Boolean).slice(0, 2).join(", ");
  } catch {
    return "";
  }
};

/** [db] → the items for buildNames, most listened first. */
export function loadNames(db, { maxNames = MAX_NAMES } = {}) {
  const blocked = new Set();
  try {
    for (const r of db.prepare("SELECT id FROM blocked_songs").iterate()) blocked.add(r.id);
  } catch {
    // an older copy without the table: nothing is blocked
  }
  const inPieces = (ids, run) => {
    for (let i = 0; i < ids.length; i += 500) run(ids.slice(i, i + 500));
  };

  // Who played what: song -> { plays, by: the first listener, more: another one too }.
  const heard = new Map();
  for (const r of walk(db, "plays", "video_id, uid", "uid IS NOT NULL")) {
    if (blocked.has(r.video_id)) continue;
    const h = heard.get(r.video_id);
    if (!h) heard.set(r.video_id, { plays: 1, by: r.uid, more: false });
    else {
      h.plays++;
      if (h.by !== r.uid) h.more = true;
    }
  }
  const own = best(maxNames);
  const single = new Set();
  for (const [id, h] of heard) {
    if (h.more) own.put({ id, score: h.plays });
    else single.add(id);
  }
  heard.clear();

  const chosen = best(maxNames); // { type, id, score } and the name of a played song
  const played = new Set();
  const artistPlays = new Map();
  const ownPlays = new Map(own.all().map((s) => [s.id, s.score]));
  inPieces([...ownPlays.keys()], (part) => {
    const official = [];
    for (const r of db.prepare(`SELECT video_id, title, artist, artists_json FROM songs
        WHERE video_id IN (${marks(part.length)}) AND source_kind = 'ytm_track'`).all(...part)) {
      if (!r.title) continue;
      official.push(r.video_id);
      played.add(r.video_id);
      chosen.put({ type: "song", id: r.video_id, name: r.title, artist: artistNames(r.artists_json) || r.artist || "", score: ownPlays.get(r.video_id) * OWN_PLAY });
    }
    if (!official.length) return;
    for (const r of db.prepare(`SELECT video_id, artist_id FROM song_artists WHERE video_id IN (${marks(official.length)})`).all(...official)) {
      artistPlays.set(r.artist_id, (artistPlays.get(r.artist_id) ?? 0) + ownPlays.get(r.video_id));
    }
  });
  ownPlays.clear();

  // What the world listens to.
  const known = `listeners >= ${WORLD_LISTENERS}`;
  for (const r of walk(db, "lastfm_tracks", "video_id, listeners", known)) {
    if (!played.has(r.video_id) && !blocked.has(r.video_id)) chosen.put({ type: "song", id: r.video_id, name: null, score: r.listeners });
  }
  const fame = new Map(); // artist -> the most followers anywhere
  for (const r of walk(db, "lastfm_artists", "artist_id, listeners", known)) fame.set(r.artist_id, r.listeners);
  for (const r of walk(db, "artists", "id, subscribers", `subscribers >= ${FOLLOWERS}`)) fame.set(r.id, Math.max(fame.get(r.id) ?? 0, r.subscribers));
  for (const [id, plays] of artistPlays) fame.set(id, plays * OWN_PLAY + (fame.get(id) ?? 1)); // before their own songs
  for (const [id, score] of fame) chosen.put({ type: "artist", id, name: null, score });
  fame.clear();

  // The names of those that got in.
  const items = chosen.all();
  const byId = (type) => new Map(items.filter((x) => x.type === type && !x.name).map((x) => [x.id, x]));
  const songs = byId("song");
  // A video of one listener's own choosing, matched by its name alone, is not named.
  inPieces([...songs.keys()].filter((id) => single.has(id)), (part) => {
    const official = new Set(db.prepare(`SELECT video_id FROM songs WHERE video_id IN (${marks(part.length)}) AND source_kind = 'ytm_track'`).all(...part).map((r) => r.video_id));
    for (const id of part) if (!official.has(id)) songs.delete(id);
  });
  for (const r of walk(db, "tracks", "video_id, title, artists_json")) {
    const s = songs.get(r.video_id);
    if (s) Object.assign(s, { name: r.title, artist: artistNames(r.artists_json) });
  }
  const artists = byId("artist");
  for (const r of walk(db, "artists", "id, name")) {
    const a = artists.get(r.id);
    if (a) a.name = r.name;
  }
  // Artists' other spellings (Persian above all), from MusicBrainz.
  for (const r of walk(db, "mb_aliases", "artist_id, alias")) {
    const a = artists.get(r.artist_id);
    if (a && r.alias && /[؀-ۿ]/.test(r.alias) && (a.aliases ??= []).length < 2) a.aliases.push(r.alias);
  }
  return items.filter((x) => x.name);
}

if (parentPort && workerData?.file) {
  let db;
  try {
    const t = Date.now();
    db = new DatabaseSync(workerData.file, { readOnly: true });
    const maxNames = workerData.maxNames || MAX_NAMES;
    const index = buildNames(loadNames(db, { maxNames }), { maxNames, maxBytes: workerData.maxBytes || MAX_BYTES });
    parentPort.postMessage({ ok: true, index, ms: Date.now() - t });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: e.message });
  } finally {
    db?.close();
  }
}
