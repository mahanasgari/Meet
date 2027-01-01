// Public playlists (Explore): listeners publish a playlist, everyone can
// browse, play and save it. Home server only, in its own small database
// (not the big catalog), so Explore stays quick even when home's disk is slow.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { cleanTags, FROM_LEGACY, legacyTag, tagsFromText, langFromTracks, ALL_TAGS } from "./explore_taxonomy.js";

export const EXPLORE_TAGS = [
  "happy", "sad", "chill", "romantic", "party", "workout", "focus", "sleep",
  "persian-pop", "persian-classic", "rap", "rock", "electronic", "jazz", "classical", "other",
];
export const MAX_TRACKS = 500;
export const MAX_PER_OWNER = 20;
const DAY = 864e5;
const WEEK = 7 * DAY;
// No 0/O/1/I/L: codes get read out and typed.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const str = (v, n) => (typeof v === "string" ? v.trim().slice(0, n) : "");
const newId = () => {
  let s = "";
  for (const b of randomBytes(8)) s += ALPHABET[b % ALPHABET.length];
  return s;
};
/** "genre:rock,lang:fr" or an array → known tags. */
export function parseTags(v) {
  const list = Array.isArray(v) ? v : String(v || "").split(",");
  return [...new Set(list.map((t) => String(t).trim().toLowerCase()).filter((t) => ALL_TAGS.has(t)))].slice(0, 5);
}
const COVERED = /^yt_[A-Za-z0-9_-]{11}$/;
export const isPublicId = (id) => /^[A-Z2-9]{8}$/.test(String(id || ""));

export class PublicPlaylists {
  /** [cleanTrack]: validates one track ({id,t,a,u,art,d}), null to drop it. */
  constructor({ file, cleanTrack }) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.cleanTrack = cleanTrack;
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS playlists (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, owner_name TEXT NOT NULL,
        name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', tag TEXT NOT NULL,
        tracks_json TEXT NOT NULL, count INTEGER NOT NULL, cover_json TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        hidden INTEGER NOT NULL DEFAULT 0, plays INTEGER NOT NULL DEFAULT 0, saves INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS playlists_owner ON playlists(owner);
      CREATE INDEX IF NOT EXISTS playlists_new ON playlists(hidden, created_at);
      CREATE TABLE IF NOT EXISTS events (
        playlist TEXT NOT NULL, uid TEXT NOT NULL, kind TEXT NOT NULL, day INTEGER NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (playlist, uid, kind, day));
      CREATE INDEX IF NOT EXISTS events_at ON events(at);
      -- The first songs of a playlist, for the covers friends are shown, so its
      -- whole list isn't read for them. Made from the list, so it has no key
      -- that would put it among the synced tables. at: the playlist's
      -- updated_at they were made from; after another change they are made again.
      CREATE TABLE IF NOT EXISTS lately_covers (playlist TEXT NOT NULL, at INTEGER NOT NULL, songs TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS lately_covers_playlist ON lately_covers(playlist);
      CREATE TABLE IF NOT EXISTS reports (
        playlist TEXT NOT NULL, uid TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (playlist, uid));
      -- Songs of other platforms' playlists matched to YouTube videos
      -- (title|artist key; video_id NULL = looked, not found).
      CREATE TABLE IF NOT EXISTS platform_matches (
        key TEXT PRIMARY KEY, video_id TEXT, title TEXT, artist TEXT, d INTEGER, at INTEGER NOT NULL);
    `);
    // Platform playlists (YouTube Music, Deezer, Spotify): [source] names the
    // platform, [source_ref] its playlist, [seen_at] the last time its list
    // still had it. Listeners' playlists have source NULL.
    const cols = new Set(this.db.prepare("PRAGMA table_info(playlists)").all().map((c) => c.name));
    if (!cols.has("source")) {
      this.db.exec(`ALTER TABLE playlists ADD COLUMN source TEXT;
        ALTER TABLE playlists ADD COLUMN source_ref TEXT;
        ALTER TABLE playlists ADD COLUMN seen_at INTEGER;`);
    }
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS playlists_ref ON playlists(source_ref) WHERE source_ref IS NOT NULL;");
    // Grouped tags (explore_taxonomy.js): [tags_json] on the row, and one
    // playlist_tags row per tag for filtering and Browse counts.
    if (!cols.has("tags_json")) this.db.exec("ALTER TABLE playlists ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';");
    this.db.exec(`CREATE TABLE IF NOT EXISTS playlist_tags (playlist TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (playlist, tag));
      CREATE INDEX IF NOT EXISTS playlist_tags_tag ON playlist_tags(tag);`);
    // Playlists from before the groups: their old tag and their name.
    for (const r of this.db.prepare("SELECT id, name, description, tag FROM playlists WHERE tags_json='[]'").all()) {
      this.#setTags(r.id, cleanTags([...(FROM_LEGACY[r.tag] || []), ...tagsFromText(r.name, r.description)]), { keepLegacy: true });
    }
  }

  /** Stores [tags] on a playlist (and the old single tag, unless [keepLegacy]). */
  #setTags(id, tags, { keepLegacy = false } = {}) {
    this.db.prepare("UPDATE playlists SET tags_json=? WHERE id=?").run(JSON.stringify(tags), id);
    if (!keepLegacy) this.db.prepare("UPDATE playlists SET tag=? WHERE id=?").run(legacyTag(tags), id);
    this.db.prepare("DELETE FROM playlist_tags WHERE playlist=?").run(id);
    const ins = this.db.prepare("INSERT OR IGNORE INTO playlist_tags(playlist, tag) VALUES(?,?)");
    for (const t of tags) ins.run(id, t);
  }

  #row(r, { tracks = false } = {}) {
    if (!r) return null;
    const out = {
      id: r.id, name: r.name, description: r.description, tag: r.tag, owner: r.owner_name,
      count: r.count, cover: JSON.parse(r.cover_json), plays: r.plays, saves: r.saves,
      createdAt: r.created_at, updatedAt: r.updated_at,
    };
    if (r.hidden) out.hidden = true;
    if (r.source) out.source = r.source;
    out.tags = r.tags_json ? JSON.parse(r.tags_json) : [];
    if (r.score != null) out.score = r.score;
    if (tracks) out.tracks = JSON.parse(r.tracks_json);
    return out;
  }

  /**
   * Publish (or update, when [id] is one of [owner]'s) a playlist.
   * Throws Error(code): no_tracks, bad_name, bad_tag, too_many, not_found, not_owner.
   */
  publish({ owner, ownerName, id, name, description, tag, tags, tracks }, now = Date.now()) {
    const title = str(name, 80);
    if (!title) throw new Error("bad_name");
    // Newer apps send grouped [tags]; older ones one [tag].
    let chosen = cleanTags(tags);
    if (!chosen.length && EXPLORE_TAGS.includes(tag)) chosen = cleanTags(FROM_LEGACY[tag]);
    if (!chosen.length && tag !== "other") throw new Error("bad_tag");
    const t = legacyTag(chosen);
    const seen = new Set();
    const list = [];
    for (const raw of Array.isArray(tracks) ? tracks : []) {
      const c = this.cleanTrack(raw);
      if (!c || seen.has(c.id)) continue;
      seen.add(c.id);
      list.push(c);
      if (list.length >= MAX_TRACKS) break;
    }
    if (!list.length) throw new Error("no_tracks");
    const cover = list.map((x) => x.art).filter(Boolean).slice(0, 4);
    const desc = str(description, 300);
    if (id) {
      const cur = this.db.prepare("SELECT owner FROM playlists WHERE id=?").get(id);
      if (!cur) throw new Error("not_found");
      if (cur.owner !== owner) throw new Error("not_owner");
      this.db.prepare(`UPDATE playlists SET owner_name=?, name=?, description=?, tag=?, tracks_json=?, count=?,
        cover_json=?, updated_at=? WHERE id=?`)
        .run(ownerName, title, desc, t, JSON.stringify(list), list.length, JSON.stringify(cover), now, id);
      this.#setTags(id, chosen, { keepLegacy: true });
      this.#keepCovers(id, list, now);
      return id;
    }
    const mine = this.db.prepare("SELECT COUNT(*) n FROM playlists WHERE owner=?").get(owner).n;
    if (mine >= MAX_PER_OWNER) throw new Error("too_many");
    let pid = newId();
    while (this.db.prepare("SELECT 1 FROM playlists WHERE id=?").get(pid)) pid = newId();
    this.db.prepare(`INSERT INTO playlists(id, owner, owner_name, name, description, tag, tracks_json, count,
      cover_json, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(pid, owner, ownerName, title, desc, t, JSON.stringify(list), list.length, JSON.stringify(cover), now, now);
    this.#setTags(pid, chosen, { keepLegacy: true });
    this.#keepCovers(pid, list, now);
    return pid;
  }

  /** Keeps the first four songs of [list] that have a cover beside playlist [id], changed [at]. */
  #keepCovers(id, list, at) {
    const songs = list
      .filter((t) => COVERED.test(t.id))
      .slice(0, 4)
      .map((t) => ({ id: t.id, title: t.t, artist: t.a }));
    this.db.prepare("INSERT OR REPLACE INTO lately_covers(playlist, at, songs) VALUES(?, ?, ?)").run(id, at, JSON.stringify(songs));
    return songs;
  }

  /** The kept songs; a playlist from before they were kept, or changed since, is read once. */
  #covers(id, kept) {
    if (kept != null) return JSON.parse(kept);
    const r = this.db.prepare("SELECT tracks_json, updated_at FROM playlists WHERE id=?").get(id);
    return r ? this.#keepCovers(id, JSON.parse(r.tracks_json), r.updated_at) : [];
  }

  /** Owner (or [admin]) removes it for good. */
  remove(id, owner, { admin = false } = {}) {
    const cur = this.db.prepare("SELECT owner FROM playlists WHERE id=?").get(id);
    if (!cur) return false;
    if (!admin && cur.owner !== owner) throw new Error("not_owner");
    this.db.prepare("DELETE FROM playlists WHERE id=?").run(id);
    this.db.prepare("DELETE FROM events WHERE playlist=?").run(id);
    this.db.prepare("DELETE FROM reports WHERE playlist=?").run(id);
    this.db.prepare("DELETE FROM playlist_tags WHERE playlist=?").run(id);
    this.db.prepare("DELETE FROM lately_covers WHERE playlist=?").run(id);
    return true;
  }

  /** The owner changed their username: their playlists show the new one. */
  renameOwner(owner, ownerName) {
    return this.db.prepare("UPDATE playlists SET owner_name=? WHERE owner=?").run(String(ownerName), String(owner)).changes;
  }

  /** A deleted account: its playlists, saves and reports. */
  removeOwner(uid) {
    for (const r of this.db.prepare("SELECT id FROM playlists WHERE owner=?").all(uid)) this.remove(r.id, uid);
    this.db.prepare("DELETE FROM events WHERE uid=?").run(uid);
    this.db.prepare("DELETE FROM reports WHERE uid=?").run(uid);
  }

  /** A public playlist with its songs; hidden ones only for their owner or admin. */
  get(id, { viewer = null, admin = false } = {}) {
    const r = this.db.prepare("SELECT * FROM playlists WHERE id=?").get(id);
    if (!r || (r.hidden && !admin && r.owner !== viewer)) return null;
    const out = this.#row(r, { tracks: true });
    out.mine = Boolean(viewer && r.owner === viewer);
    return out;
  }

  /**
   * Browse: sort "popular" (plays + 3 × saves in the last 7 days, then all
   * time) or "new"; optional [tag] and text [q] (name, description, owner).
   */
  list({ sort = "popular", tag = null, tags = null, q = "", limit = 30, offset = 0, from = null } = {}, now = Date.now()) {
    limit = Math.max(1, Math.min(Number(limit) || 30, 60));
    offset = Math.max(0, Math.min(Number(offset) || 0, 2000));
    const where = ["p.hidden=0"];
    const args = [];
    // "listeners": published by people; "platforms": YouTube Music, Deezer, Spotify.
    if (from === "listeners") where.push("p.source IS NULL");
    else if (from === "platforms") where.push("p.source IS NOT NULL");
    if (tag && EXPLORE_TAGS.includes(tag)) {
      where.push("p.tag=?");
      args.push(tag);
    }
    // Every one of [tags] (e.g. genre:rock and lang:fr = French rock).
    for (const t of parseTags(tags)) {
      where.push("EXISTS (SELECT 1 FROM playlist_tags x WHERE x.playlist=p.id AND x.tag=?)");
      args.push(t);
    }
    const text = str(q, 60).toLowerCase();
    if (text) {
      where.push("(lower(p.name) LIKE ? OR lower(p.description) LIKE ? OR lower(p.owner_name) LIKE ?)");
      const like = `%${text.replace(/[%_]/g, "")}%`;
      args.push(like, like, like);
    }
    const sql = sort === "new"
      ? `SELECT p.* FROM playlists p WHERE ${where.join(" AND ")} ORDER BY p.created_at DESC LIMIT ? OFFSET ?`
      : `SELECT p.*, COALESCE(w.score, 0) score FROM playlists p
          LEFT JOIN (SELECT playlist, SUM(CASE kind WHEN 'save' THEN 3 ELSE 1 END) score
                     FROM events WHERE at > ? GROUP BY playlist) w ON w.playlist = p.id
          WHERE ${where.join(" AND ")}
          ORDER BY score DESC, (p.plays + 3 * p.saves) DESC, (p.source IS NULL) DESC, MIN(p.count, 50) DESC, p.created_at DESC LIMIT ? OFFSET ?`;
    const params = sort === "new" ? [...args, limit, offset] : [now - WEEK, ...args, limit, offset];
    return this.db.prepare(sql).all(...params).map((r) => this.#row(r));
  }

  /**
   * How many visible playlists have each tag, among those matching [tags]
   * and [from] (Browse tiles and the "narrow down" chips).
   */
  tagCounts({ tags = null, from = null, q = "" } = {}) {
    const where = ["p.hidden=0"];
    const args = [];
    if (from === "listeners") where.push("p.source IS NULL");
    else if (from === "platforms") where.push("p.source IS NOT NULL");
    const picked = parseTags(tags);
    for (const t of picked) {
      where.push("EXISTS (SELECT 1 FROM playlist_tags x WHERE x.playlist=p.id AND x.tag=?)");
      args.push(t);
    }
    const text = str(q, 60).toLowerCase();
    if (text) {
      where.push("(lower(p.name) LIKE ? OR lower(p.description) LIKE ? OR lower(p.owner_name) LIKE ?)");
      const like = `%${text.replace(/[%_]/g, "")}%`;
      args.push(like, like, like);
    }
    const rows = this.db.prepare(`SELECT t.tag, COUNT(*) n FROM playlist_tags t JOIN playlists p ON p.id=t.playlist
      WHERE ${where.join(" AND ")} GROUP BY t.tag`).all(...args);
    return Object.fromEntries(rows.filter((r) => !picked.includes(r.tag)).map((r) => [r.tag, r.n]));
  }

  /**
   * A platform playlist, added or refreshed (same Explore id every time).
   * [tracks] are cleaned like a listener's; fewer than [min] good ones and
   * nothing is stored. Returns the id, or null.
   */
  upsertPlatform({ source, ref, ownerName, name, description = "", tag, tags, tracks }, { min = 8 } = {}, now = Date.now()) {
    const title = str(name, 80);
    const grouped = cleanTags(tags?.length ? tags : FROM_LEGACY[tag] || []);
    const t = tags?.length ? legacyTag(grouped) : EXPLORE_TAGS.includes(tag) ? tag : "other";
    const seen = new Set();
    const list = [];
    for (const raw of Array.isArray(tracks) ? tracks : []) {
      const c = this.cleanTrack(raw);
      if (!c || seen.has(c.id)) continue;
      seen.add(c.id);
      list.push(c);
      if (list.length >= MAX_TRACKS) break;
    }
    if (!title || !source || !ref || list.length < min) return null;
    const cover = list.map((x) => x.art).filter(Boolean).slice(0, 4);
    const desc = str(description, 300);
    const cur = this.db.prepare("SELECT id FROM playlists WHERE source_ref=?").get(ref);
    if (cur) {
      this.db.prepare(`UPDATE playlists SET owner_name=?, name=?, description=?, tag=?, tracks_json=?, count=?,
        cover_json=?, updated_at=?, seen_at=? WHERE id=?`)
        .run(ownerName, title, desc, t, JSON.stringify(list), list.length, JSON.stringify(cover), now, now, cur.id);
      this.#setTags(cur.id, grouped, { keepLegacy: true });
      return cur.id;
    }
    let pid = newId();
    while (this.db.prepare("SELECT 1 FROM playlists WHERE id=?").get(pid)) pid = newId();
    this.db.prepare(`INSERT INTO playlists(id, owner, owner_name, name, description, tag, tracks_json, count,
      cover_json, created_at, updated_at, source, source_ref, seen_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(pid, `platform:${source}`, ownerName, title, desc, t, JSON.stringify(list), list.length, JSON.stringify(cover),
        now, now, source, ref, now);
    this.#setTags(pid, grouped, { keepLegacy: true });
    return pid;
  }

  /**
   * Re-tags a stored platform playlist without reading its platform again:
   * [extra] (its category) + its name + its songs' language. True if changed.
   */
  retagPlatform(ref, extra = []) {
    const r = this.db.prepare("SELECT id, name, description, tags_json, tracks_json FROM playlists WHERE source_ref=?").get(ref);
    if (!r) return false;
    const tags = cleanTags([...extra, ...tagsFromText(r.name, r.description), langFromTracks(JSON.parse(r.tracks_json))].filter(Boolean));
    if (JSON.stringify(tags) === r.tags_json) return false;
    this.db.prepare("UPDATE playlists SET tag=? WHERE id=?").run(legacyTag(tags), r.id);
    this.#setTags(r.id, tags, { keepLegacy: true });
    return true;
  }

  /** When a platform playlist was last refreshed (null: not stored). */
  platformUpdatedAt(ref) {
    return this.db.prepare("SELECT updated_at FROM playlists WHERE source_ref=?").get(ref)?.updated_at ?? null;
  }

  /** Still in its platform's list: kept another round. */
  platformSeen(ref, now = Date.now()) {
    this.db.prepare("UPDATE playlists SET seen_at=? WHERE source_ref=?").run(now, ref);
  }

  /** Platform playlists their platform stopped listing [days] ago go. */
  prunePlatform(days = 21, now = Date.now()) {
    const ids = this.db.prepare("SELECT id FROM playlists WHERE source IS NOT NULL AND seen_at < ?").all(now - days * DAY).map((r) => r.id);
    for (const id of ids) this.remove(id, null, { admin: true });
    return ids.length;
  }

  platformCounts() {
    return Object.fromEntries(this.db.prepare("SELECT source, COUNT(*) n FROM playlists WHERE source IS NOT NULL GROUP BY source").all().map((r) => [r.source, r.n]));
  }

  /** A remembered match for a platform song (undefined: never looked). */
  matchGet(key, maxAgeMs, now = Date.now()) {
    const r = this.db.prepare("SELECT * FROM platform_matches WHERE key=?").get(key);
    if (!r || now - r.at > maxAgeMs) return undefined;
    return r.video_id ? { videoId: r.video_id, title: r.title, artist: r.artist, d: r.d } : null;
  }

  matchSet(key, m, now = Date.now()) {
    this.db.prepare("INSERT OR REPLACE INTO platform_matches(key, video_id, title, artist, d, at) VALUES(?,?,?,?,?,?)")
      .run(key, m?.videoId || null, m?.title || null, m?.artist || null, Number.isFinite(m?.d) ? m.d : null, now);
  }

  /** [owner]'s page for a friend: the visible playlists without their lists. */
  shown(owner) {
    return this.db.prepare(`SELECT p.id, p.name, p.description, p.tag, p.owner_name, p.count, p.cover_json, p.plays, p.saves,
        p.created_at, p.updated_at, p.source, p.tags_json, c.songs AS kept FROM playlists p
        LEFT JOIN lately_covers c ON c.playlist = p.id AND c.at = p.updated_at WHERE p.owner=? AND p.hidden=0 ORDER BY p.updated_at DESC LIMIT 20`)
      .all(owner)
      .map((r) => ({ ...this.#row(r), songs: this.#covers(r.id, r.kept) }));
  }

  /** [owner]'s playlists, hidden ones too. */
  mine(owner) {
    return this.db.prepare("SELECT * FROM playlists WHERE owner=? ORDER BY updated_at DESC").all(owner).map((r) => this.#row(r));
  }

  /** Counts a play or save once per listener per day. True when it counted. */
  note(id, uid, kind, now = Date.now()) {
    if (!["play", "save"].includes(kind) || !uid) return false;
    const r = this.db.prepare("SELECT owner, hidden FROM playlists WHERE id=?").get(id);
    if (!r || r.hidden || r.owner === uid) return false; // own plays don't count
    const day = Math.floor(now / DAY);
    const ins = this.db.prepare("INSERT OR IGNORE INTO events(playlist, uid, kind, day, at) VALUES(?,?,?,?,?)")
      .run(id, uid, kind, day, now);
    if (!Number(ins.changes)) return false;
    this.db.prepare(`UPDATE playlists SET ${kind === "save" ? "saves=saves+1" : "plays=plays+1"} WHERE id=?`).run(id);
    // Events older than the popular window aren't needed any more.
    if (Math.random() < 0.01) this.db.prepare("DELETE FROM events WHERE at < ?").run(now - 2 * WEEK);
    return true;
  }

  report(id, uid, reason, now = Date.now()) {
    if (!this.db.prepare("SELECT 1 FROM playlists WHERE id=?").get(id)) return false;
    this.db.prepare("INSERT OR REPLACE INTO reports(playlist, uid, reason, at) VALUES(?,?,?,?)")
      .run(id, uid || "?", str(reason, 300) || "no reason", now);
    return true;
  }

  setHidden(id, hidden) {
    return Number(this.db.prepare("UPDATE playlists SET hidden=? WHERE id=?").run(hidden ? 1 : 0, id).changes) > 0;
  }

  /** For the admin dashboard: everything, reported first. */
  adminList(limit = 200) {
    return this.db.prepare(`SELECT p.*, COUNT(r.uid) reports, GROUP_CONCAT(r.reason, ' | ') reasons
        FROM playlists p LEFT JOIN reports r ON r.playlist = p.id
        GROUP BY p.id ORDER BY reports DESC, p.created_at DESC LIMIT ?`)
      .all(limit)
      .map((r) => ({ ...this.#row(r), hidden: Boolean(r.hidden), reports: r.reports, reasons: r.reasons || "" }));
  }
}
