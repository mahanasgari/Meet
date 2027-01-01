// Songs friends send each other, and what a friend's page shows (home only,
// in friends.db). Only between friends: when they stop being friends (or one
// blocks the other) the songs they sent each other go too.
//
// Top artists come from the play history, so they are shown only once the
// person turned that on. Public playlists are public anyway.
import { RateLimiter } from "./invites.js";

const SONG = /^yt_[A-Za-z0-9_-]{11}$/;
export const MAX_KEPT = 200;
export const MAX_NOTE = 200;
const SAME_SONG_MS = 60_000;
const DAY = 86_400_000;
const str = (v, n) => (typeof v === "string" ? v.trim().slice(0, n) : "");

/** A song everyone can open (never an upload or a file), or null. */
export function cleanSong(s) {
  if (!s || typeof s !== "object" || !SONG.test(s.id || "")) return null;
  const title = str(s.title, 200);
  if (!title) return null;
  const d = Number(s.d);
  return { id: s.id, title, artist: str(s.artist, 160), d: Number.isFinite(d) ? Math.min(86_400, Math.max(0, Math.round(d))) : 0 };
}

export class FriendSongs {
  /** [friends]: the Friends store (its database and who is whose friend). */
  constructor({ friends, now = Date.now, perHour = 60 }) {
    Object.assign(this, { friends, now, db: friends.db });
    this.sending = new RateLimiter(perHour, 3_600_000);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS songs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, target TEXT NOT NULL,
        song TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL, d INTEGER NOT NULL, note TEXT NOT NULL,
        at INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0, told INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS songs_target ON songs(target, id);
      CREATE INDEX IF NOT EXISTS songs_untold ON songs(target) WHERE told = 0;
      -- What an account shows its friends beyond the defaults.
      CREATE TABLE IF NOT EXISTS shows (uid TEXT PRIMARY KEY, artists INTEGER NOT NULL DEFAULT 0);`);
    const p = (sql) => this.db.prepare(sql);
    // The friendship is checked on every read, not only when it was sent.
    const from = "FROM songs s JOIN friends f ON f.uid = s.target AND f.friend = s.sender WHERE s.target = ?";
    this.q = {
      last: p("SELECT id, note FROM songs WHERE sender = ? AND target = ? AND song = ? AND at > ? ORDER BY id DESC LIMIT 1"),
      note: p("UPDATE songs SET note = ? WHERE id = ?"),
      count: p("SELECT COUNT(*) AS n FROM songs WHERE target = ?"),
      add: p("INSERT INTO songs (sender, target, song, title, artist, d, note, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"),
      trim: p(`DELETE FROM songs WHERE id = (SELECT MIN(id) FROM songs WHERE target = ? AND sender =
        (SELECT sender FROM songs WHERE target = ? GROUP BY sender ORDER BY COUNT(*) DESC, MIN(id) LIMIT 1))`),
      list: p(`SELECT s.* ${from} ORDER BY s.id DESC LIMIT ${MAX_KEPT}`),
      unseen: p(`SELECT COUNT(*) AS n ${from} AND s.seen = 0`),
      unseenList: p(`SELECT s.* ${from} AND s.seen = 0 ORDER BY s.id DESC LIMIT ${MAX_KEPT}`),
      untold: p(`SELECT s.* ${from} AND s.told = 0 ORDER BY s.id`),
      told: p("UPDATE songs SET told = 1 WHERE target = ? AND told = 0"),
      see: p("UPDATE songs SET seen = 1, told = 1 WHERE target = ? AND id <= ? AND seen = 0"),
      remove: p("DELETE FROM songs WHERE target = ? AND id = ?"),
      shows: p("SELECT artists FROM shows WHERE uid = ?"),
      show: p("INSERT INTO shows (uid, artists) VALUES (?, ?) ON CONFLICT(uid) DO UPDATE SET artists = excluded.artists"),
    };
  }

  /**
   * [uid] sends [song] to their friend [to] (uids). Throws bad_song,
   * too_many. False for the same song again within a minute (a double tap or
   * a request sent twice).
   */
  send(uid, to, song, note) {
    const s = cleanSong(song);
    if (!s) throw new Error("bad_song");
    const now = this.now();
    const before = this.q.last.get(uid, to, s.id, now - SAME_SONG_MS);
    if (before) {
      const said = str(note, MAX_NOTE);
      if (said && said !== before.note) this.q.note.run(said, before.id); // the same song, now with words
      return false;
    }
    if (!this.sending.hit(uid, now)) throw new Error("too_many");
    this.q.add.run(uid, to, s.id, s.title, s.artist, s.d, str(note, MAX_NOTE), now);
    // Full: the oldest song of whoever sent the most goes, so one friend
    // can't push the others' songs out.
    for (let n = this.q.count.get(to).n; n > MAX_KEPT; n--) this.q.trim.run(to, to);
    return true;
  }

  #shown(r) {
    const username = this.friends.accounts.usernameOf(r.sender);
    return username && {
      id: r.id, user: username, name: this.friends.accounts.profile(username).displayName || null,
      track: { id: r.song, title: r.title, artist: r.artist, d: r.d },
      note: r.note, at: r.at, seen: Boolean(r.seen),
    };
  }

  list(uid) {
    return this.q.list.all(uid).map((r) => this.#shown(r)).filter(Boolean);
  }

  unseen(uid) {
    return this.q.unseen.get(uid).n;
  }

  /** The songs [uid] hasn't looked at, newest first. */
  unseenList(uid) {
    return this.q.unseenList.all(uid).map((r) => this.#shown(r)).filter(Boolean);
  }

  /** Songs no app of [uid] was told about yet; each is handed out once. */
  take(uid) {
    const rows = this.q.untold.all(uid);
    if (rows.length) this.q.told.run(uid);
    return rows.map((r) => this.#shown(r)).filter(Boolean);
  }

  /** Everything up to song [id] was looked at. */
  see(uid, id) {
    this.q.see.run(uid, Number.isSafeInteger(id) ? id : 0);
  }

  remove(uid, id) {
    this.q.remove.run(uid, Number.isSafeInteger(id) ? id : 0);
  }

  /** What [uid] lets friends see: { artists }. */
  shows(uid) {
    return { artists: Boolean(this.q.shows.get(uid)?.artists) };
  }

  show(uid, { artists }) {
    this.q.show.run(uid, artists === true ? 1 : 0);
    return this.shows(uid);
  }
}

/**
 * The most played artists of the last 30 days in [months] (PlayHistory
 * docs' { "YYYY-MM": plays }): [{ name, plays }]. Uploads and files on a
 * device are left out, as everywhere friends look.
 */
export function topArtists(months, now, { days = 30, limit = 5 } = {}) {
  const from = now - days * DAY;
  const by = new Map();
  for (const plays of Object.values(months || {})) {
    for (const e of plays) {
      if (e.del || e.imp || !e.a || e.at < from || !SONG.test(e.id) || !(e.f || e.s >= 30)) continue;
      const key = e.a.toLowerCase();
      const a = by.get(key) || { name: e.a, plays: 0, last: 0 };
      a.plays++;
      a.last = Math.max(a.last, e.at);
      by.set(key, a);
    }
  }
  return [...by.values()].sort((a, b) => b.plays - a.plays || b.last - a.last).slice(0, limit).map(({ name, plays }) => ({ name, plays }));
}

/** The months ("YYYY-MM") the last [days] days touch. */
export const monthsOf = (now, days = 30) => [...new Set([now - days * DAY, now].map((t) => new Date(t).toISOString().slice(0, 7)))];
