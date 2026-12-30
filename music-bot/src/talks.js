// The talk of two friends (home only, in friends.db beside the songs they
// send each other): written messages, reactions, and one order of messages
// and songs for the apps to read and keep up with.
//
// Only the two of them ever read it, and the friendship is checked by every
// route. When it ends (or one blocks the other, or an account is deleted)
// everything here goes in that same step: the database does it itself, with
// the rows of the friendship (talk_ended).
//
// Each side has its own count of changes ([rev]) and its own log of what
// changed. So nothing one person does for themselves (reading, removing for
// me, muting) changes anything the other one's app gets.
//
// No backup has the messages: a new table with people's words belongs in
// LEFT_OUT of deploy/home-backup/mp-home-backup.sh.
import { RateLimiter } from "./invites.js";
import { TALK_IDLE_DAYS, cut } from "./friend_songs.js";

/** The same six as in Listen Together. */
export const REACTIONS = ["❤️", "🔥", "😂", "👏", "🎉", "😮"];
export const MAX_LETTERS = 1000;
/** UTF-16 units: a letter can be long (joined emoji, marks). */
export const MAX_UNITS = 4000;
export const TEXT_DAYS = 90;
export const MAX_TEXTS = 500;
export const PAGE = 50;
/** So long after sending, its writer may change a message (switch chat_extras). */
export const EDIT_MS = 15 * 60_000;
export const MAX_PAGE = 100;
const CHANGES = 100;
/** So many changes of a side are kept; an app further behind starts anew. */
export const LOG_KEPT = 2000;
export const REPORTED_BEFORE = 10;
const NEWS_SHOWN = 20;
const DAY = 86_400_000;
const CID = /^[a-f0-9]{16,40}$/;
/** PRAGMA user_version of a friends.db that comes out of the nightly backup. */
export const FROM_BACKUP = 1;
const ID = /^([st])([1-9]\d{0,14})$/;

const letters = new Intl.Segmenter();
/** On one letter. */
const MAX_MARKS = 8;

/**
 * A message as it is kept: whole or not at all. Only what cannot be seen and
 * upsets a page goes (control and direction characters, piles of marks).
 * Throws bad_text, too_long.
 */
export function cleanText(v) {
  if (typeof v !== "string") throw new Error("bad_text");
  if (v.length > 4 * MAX_UNITS) throw new Error("too_long");
  const text = v
    .toWellFormed()
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/(\p{M}{8})\p{M}+/gu, "$1")
    .trim();
  if (!/[^\s\p{Cf}\p{Mn}\p{Default_Ignorable_Code_Point}\u2800]/u.test(text)) throw new Error("bad_text");
  if (text.length > MAX_UNITS) throw new Error("too_long");
  let n = 0, out = "";
  for (const { segment } of letters.segment(text)) {
    if (++n > MAX_LETTERS) throw new Error("too_long");
    let marks = 0; // also those with joiners between them
    out += segment.length > MAX_MARKS ? segment.replace(/\p{M}/gu, (m) => (++marks > MAX_MARKS ? "" : m)) : segment;
  }
  return out;
}

/**
 * One side's change of song [id] in a trigger, [when] they can see it and
 * while they are friends: counted, and written in its log.
 */
const songChanged = (uid, other, id, when = "1") => {
  const so = `${when} AND EXISTS (SELECT 1 FROM friends WHERE uid = ${uid} AND friend = ${other})`;
  return `
  INSERT INTO talks (uid, other, rev) SELECT ${uid}, ${other}, 1 WHERE ${so}
    ON CONFLICT (uid, other) DO UPDATE SET rev = rev + 1;
  INSERT INTO talk_log SELECT uid, other, rev, 's', ${id} FROM talks WHERE uid = ${uid} AND other = ${other} AND ${so};`;
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class Talks {
  /** [friends]: the Friends store (its database, songs and switches). */
  constructor({ friends, now = Date.now, perMinute = 30, perDay = 500, reactionsPerMinute = 60 }) {
    Object.assign(this, { friends, now, db: friends.db });
    this.minute = new RateLimiter(perMinute, 60_000);
    this.day = new RateLimiter(perDay, DAY);
    this.reacting = new RateLimiter(reactionsPerMinute, 60_000);
    this.reporting = new RateLimiter(20, DAY);
    this.exporting = new RateLimiter(5, 3_600_000);
    this.known = new Set(); // whose app shows messages, as in talk_users
    this.db.exec(`
      -- n counts within the two of them. gone: deleted for both, without words.
      CREATE TABLE IF NOT EXISTS texts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, target TEXT NOT NULL, n INTEGER NOT NULL,
        at INTEGER NOT NULL, reply TEXT, cid TEXT NOT NULL,
        seen INTEGER NOT NULL DEFAULT 0, hidden_sender INTEGER NOT NULL DEFAULT 0, hidden_target INTEGER NOT NULL DEFAULT 0,
        gone INTEGER NOT NULL DEFAULT 0, reported INTEGER NOT NULL DEFAULT 0, edited INTEGER NOT NULL DEFAULT 0);
      CREATE UNIQUE INDEX IF NOT EXISTS texts_pair ON texts(sender, target, n);
      CREATE INDEX IF NOT EXISTS texts_new ON texts(target, sender, at) WHERE seen = 0;
      CREATE INDEX IF NOT EXISTS texts_age ON texts(at);
      -- What texts.id says. Rows are only added at the end and emptied in
      -- their place, never deleted: SQLite overwrites what is emptied, but
      -- after a DELETE it may move the rows beside it and leave a copy of
      -- them behind. Empty rows go all at once, see #pack.
      CREATE TABLE IF NOT EXISTS text_words (id INTEGER PRIMARY KEY, words TEXT NOT NULL);
      -- [uid]'s side of a talk. rev: its changes so far, floor: from where the
      -- log goes on; back: what rev began with after a backup was put back;
      -- last: the newest message's n; read: how far they read; told: how far
      -- of that the other one may know.
      CREATE TABLE IF NOT EXISTS talks (
        uid TEXT NOT NULL, other TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 0,
        floor INTEGER NOT NULL DEFAULT 0, back INTEGER NOT NULL DEFAULT 0, last INTEGER NOT NULL DEFAULT 0,
        read INTEGER NOT NULL DEFAULT 0, told INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (uid, other)) WITHOUT ROWID;
      -- What changed. s: a song, t: a message, x: one deleted for both, h: one removed by [uid].
      CREATE TABLE IF NOT EXISTS talk_log (
        uid TEXT NOT NULL, other TEXT NOT NULL, rev INTEGER NOT NULL, kind TEXT NOT NULL, item INTEGER NOT NULL,
        PRIMARY KEY (uid, other, rev)) WITHOUT ROWID;
      -- [uid]'s reaction in the talk with [other]. seen = 0: news for [other].
      CREATE TABLE IF NOT EXISTS reactions (
        uid TEXT NOT NULL, other TEXT NOT NULL, kind TEXT NOT NULL, item INTEGER NOT NULL, r TEXT NOT NULL,
        seen INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, other, kind, item)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS reactions_new ON reactions(other, at) WHERE seen = 0;
      -- Accounts with an app that shows messages.
      CREATE TABLE IF NOT EXISTS talk_users (uid TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;

      -- Made anew at each start, so that another version brings its own.
      DROP TRIGGER IF EXISTS talk_ended;
      DROP TRIGGER IF EXISTS talk_song_edit;
      DROP TRIGGER IF EXISTS talk_song_gone;
      DROP TRIGGER IF EXISTS talk_song_new;
      DROP TRIGGER IF EXISTS talk_song_seen;
      DROP TRIGGER IF EXISTS talk_song_sender;
      DROP TRIGGER IF EXISTS talk_song_target;
      DROP TRIGGER IF EXISTS talk_text_gone;
      CREATE TRIGGER talk_ended AFTER DELETE ON friends BEGIN
        DELETE FROM texts WHERE sender = OLD.uid AND target = OLD.friend;
        DELETE FROM reactions WHERE uid = OLD.uid AND other = OLD.friend;
        DELETE FROM talk_log WHERE uid = OLD.uid AND other = OLD.friend;
        DELETE FROM talks WHERE uid = OLD.uid AND other = OLD.friend;
      END;
      CREATE TRIGGER talk_text_gone AFTER DELETE ON texts BEGIN
        UPDATE text_words SET words = '' WHERE id = OLD.id;
        DELETE FROM reactions WHERE uid = OLD.sender AND other = OLD.target AND kind = 't' AND item = OLD.n;
        DELETE FROM reactions WHERE uid = OLD.target AND other = OLD.sender AND kind = 't' AND item = OLD.n;
      END;
      -- The songs change in many places (friend_songs.js): each change is
      -- noted here, for the side that can see it.
      CREATE TRIGGER talk_song_new AFTER INSERT ON songs BEGIN
        ${songChanged("NEW.sender", "NEW.target", "NEW.id")}
        ${songChanged("NEW.target", "NEW.sender", "NEW.id")}
      END;
      CREATE TRIGGER talk_song_edit AFTER UPDATE OF note, reply_to, reply_text ON songs
      WHEN OLD.note != NEW.note OR OLD.reply_to IS NOT NEW.reply_to OR OLD.reply_text IS NOT NEW.reply_text BEGIN
        ${songChanged("NEW.sender", "NEW.target", "NEW.id", "NEW.hidden_sender = 0")}
        ${songChanged("NEW.target", "NEW.sender", "NEW.id", "NEW.hidden_target = 0")}
      END;
      CREATE TRIGGER talk_song_sender AFTER UPDATE OF hidden_sender ON songs WHEN OLD.hidden_sender != NEW.hidden_sender BEGIN
        ${songChanged("NEW.sender", "NEW.target", "NEW.id")}
        UPDATE reactions SET seen = 1 WHERE uid = NEW.target AND other = NEW.sender AND kind = 's' AND item = NEW.id;
      END;
      CREATE TRIGGER talk_song_target AFTER UPDATE OF hidden_target ON songs WHEN OLD.hidden_target != NEW.hidden_target BEGIN
        ${songChanged("NEW.target", "NEW.sender", "NEW.id")}
      END;
      CREATE TRIGGER talk_song_seen AFTER UPDATE OF seen ON songs WHEN OLD.seen = 0 AND NEW.seen = 1 AND NEW.hidden_target = 0 BEGIN
        ${songChanged("NEW.target", "NEW.sender", "NEW.id")}
      END;
      CREATE TRIGGER talk_song_gone AFTER DELETE ON songs BEGIN
        DELETE FROM reactions WHERE uid = OLD.sender AND other = OLD.target AND kind = 's' AND item = OLD.id;
        DELETE FROM reactions WHERE uid = OLD.target AND other = OLD.sender AND kind = 's' AND item = OLD.id;
        ${songChanged("OLD.sender", "OLD.target", "OLD.id", "OLD.hidden_sender = 0")}
        ${songChanged("OLD.target", "OLD.sender", "OLD.id", "OLD.hidden_target = 0")}
      END;`);
    // Its writer changed the words (edit).
    if (!this.db.prepare("PRAGMA table_info(texts)").all().some((c) => c.name === "edited")) this.db.exec("ALTER TABLE texts ADD COLUMN edited INTEGER NOT NULL DEFAULT 0");
    if (this.db.prepare("PRAGMA user_version").get().user_version === FROM_BACKUP) this.#putBack();
  }

  /**
   * This file is a copy from the nightly backup (deploy/home-backup), which
   * leaves the messages out. The apps still have theirs, also what was said
   * after the copy was made: so the counts go on from far above everything
   * they can know, and since() tells them to keep what they have. By the
   * clock, so that a copy put back twice doesn't give the same numbers twice.
   */
  #putBack() {
    const t = this.now();
    this.friends.together(() => {
      this.db.prepare(`INSERT INTO talks (uid, other, rev, floor, back, last) SELECT uid, friend, ?1, ?1, ?1, ?1 FROM friends WHERE true
        ON CONFLICT (uid, other) DO UPDATE SET rev = ?1, floor = ?1, back = ?1, last = ?1`).run(t);
      // The songs' own numbers: in seconds, they stay below 2^31.
      const { n } = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM sqlite_sequence WHERE name = 'songs'").get();
      this.db.exec("DELETE FROM sqlite_sequence WHERE name = 'songs'");
      this.db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('songs', ?)").run(Math.max(n, Math.floor(t / 1000)));
      this.db.exec("PRAGMA user_version = 0");
    });
  }

  #get = (text, ...a) => this.friends.sql(text).get(...a);
  #all = (text, ...a) => this.friends.sql(text).all(...a);
  #run = (text, ...a) => this.friends.sql(text).run(...a);

  // --- One side of a talk.

  #side(uid, other) {
    return this.#get("SELECT * FROM talks WHERE uid = ? AND other = ?", uid, other);
  }

  /** Something of [uid]'s talk with [other] changed; [kind] and [n]: which thing in it. */
  #changed(uid, other, kind = null, n = 0) {
    const { rev } = this.#get(
      `INSERT INTO talks (uid, other, rev) VALUES (?, ?, 1)
        ON CONFLICT (uid, other) DO UPDATE SET rev = rev + 1 RETURNING rev`, uid, other);
    if (kind) this.#run("INSERT INTO talk_log VALUES (?, ?, ?, ?, ?)", uid, other, rev, kind, n);
  }

  /** Names a state of a side: of which friendship ([at]: when it began), and after which change. */
  #cursor(at, rev) {
    return `${at.toString(36)}.${rev}`;
  }

  #began(uid, other) {
    return this.#get("SELECT at FROM friends WHERE uid = ? AND friend = ?", uid, other)?.at ?? 0;
  }

  /**
   * Changes whenever any talk of [uid] has something new for them (also what
   * they did on another device). Says nothing of what it is.
   */
  mark(uid) {
    const r = this.#get("SELECT COUNT(*) AS n, COALESCE(SUM(rev), 0) AS revs FROM talks WHERE uid = ?", uid);
    return `${r.n}.${r.revs}`;
  }

  /** [uid]'s app shows messages: their friends can write from now on. */
  opened(uid) {
    if (this.known.has(uid)) return;
    if (!this.#get("SELECT 1 FROM talk_users WHERE uid = ?", uid)) this.#run("INSERT OR IGNORE INTO talk_users VALUES (?, ?)", uid, this.now());
    this.known.add(uid);
  }

  /** Can [uid] read what is written to them? */
  reads(uid) {
    if (!this.friends.enabled(uid) || !this.friends.on("direct_messages", uid)) return false;
    return this.known.has(uid) || Boolean(this.#get("SELECT 1 FROM talk_users WHERE uid = ?", uid));
  }

  // --- One thing in it: a message ("t12") or a song ("s345").

  #id(id) {
    const m = ID.exec(typeof id === "string" ? id : "");
    if (!m) throw new Error("not_found");
    return [m[1], Number(m[2])];
  }

  /** No longer shown from here on, whether it was cleaned away yet or not. */
  #oldest() {
    return this.now() - TEXT_DAYS * DAY;
  }

  #text(uid, other, n) {
    const r = this.#get("SELECT * FROM texts WHERE n = ? AND ((sender = ? AND target = ?) OR (sender = ? AND target = ?))", n, uid, other, other, uid);
    return r && r.at >= this.#oldest() ? r : null;
  }

  #words(id) {
    return this.#get("SELECT words FROM text_words WHERE id = ?", id).words;
  }

  #hidden = (uid, r) => Boolean(r.sender === uid ? r.hidden_sender : r.hidden_target);

  /** The row behind [kind] [n] if [uid] can see it, or null. */
  #row(uid, other, kind, n) {
    const r = kind === "t" ? this.#text(uid, other, n) : this.friends.songs.row(uid, other, n);
    return r && !this.#hidden(uid, r) ? r : null;
  }

  /** (other, kind, n) => { reactions } as [uid] sees them, or {}; null: not open to them. */
  marks(uid) {
    if (!this.friends.on("song_reactions", uid)) return null;
    const both = this.friends.sql(`SELECT (SELECT r FROM reactions WHERE uid = ?1 AND other = ?2 AND kind = ?3 AND item = ?4) AS mine,
      (SELECT r FROM reactions WHERE uid = ?2 AND other = ?1 AND kind = ?3 AND item = ?4) AS theirs`);
    return (other, kind, n) => {
      const { mine, theirs } = both.get(uid, other, kind, n);
      return mine || theirs ? { reactions: { ...(mine ? { mine } : {}), ...(theirs ? { theirs } : {}) } } : {};
    };
  }

  /** A row as [uid]'s app gets it; [marks]: see marks(). */
  #item(uid, other, kind, r, marks) {
    const mine = r.sender === uid;
    if (kind === "s") {
      const { id, reply_to, seen, ...song } = this.friends.songs.inThread(uid, r, marks);
      const reply = r.reply_text ? `t${r.reply_text}` : reply_to ? `s${reply_to}` : null;
      return { id: `s${id}`, ...song, ...(reply ? { reply_to: reply } : {}), ...(seen === false ? { new: true } : {}) };
    }
    const base = { id: `t${r.n}`, mine, at: r.at, ...(mine ? { cid: r.cid } : {}) };
    if (r.gone) return { ...base, deleted: true };
    return {
      ...base, text: this.#words(r.id),
      ...(r.reply ? { reply_to: r.reply } : {}),
      ...(r.edited ? { edited: true } : {}),
      ...(mine || r.seen ? {} : { new: true }),
      ...(marks?.(other, "t", r.n) ?? {}),
    };
  }

  /** What [items] answer and what is not among them, for the few words above an answer. */
  #quotes(uid, other, items, marks) {
    const have = new Set(items.map((i) => i.id));
    const out = [];
    for (const { reply_to: id } of items) {
      if (!id || have.has(id)) continue;
      have.add(id);
      const [kind, n] = this.#id(id);
      const r = this.#row(uid, other, kind, n);
      if (r) out.push(this.#item(uid, other, kind, r, marks));
    }
    return out;
  }

  /** The newest thing [sender] sent [target], up to [until], that the sender still has: { id, at } or null. */
  #newestOf(sender, target, until) {
    const t = this.#get(
      "SELECT n, at FROM texts WHERE sender = ? AND target = ? AND at <= ? AND at >= ? AND hidden_sender = 0 AND gone = 0 ORDER BY n DESC LIMIT 1",
      sender, target, until, this.#oldest());
    const s = this.#get("SELECT id, at FROM songs WHERE sender = ? AND target = ? AND at <= ? AND hidden_sender = 0 ORDER BY id DESC LIMIT 1", sender, target, until);
    if (t && (!s || t.at >= s.at)) return { id: `t${t.n}`, at: t.at };
    return s ? { id: `s${s.id}`, at: s.at } : null;
  }

  /** What stands beside the things of a talk in every answer about it. */
  #state(uid, other) {
    const side = this.#side(uid, other);
    const muted = this.friends.songs.muted(uid, other);
    const told = this.friends.privacy.shows(uid, other, "seen") ? { seen: this.#newestOf(uid, other, this.#side(other, uid)?.told ?? 0)?.id ?? null } : {};
    return {
      cursor: this.#cursor(this.#began(uid, other), side?.rev ?? 0),
      unseen: muted ? 0 : this.#unseenWith(uid, other) + this.friends.songs.fresh(uid, other),
      read: side?.read ?? 0,
      muted,
      can_write: this.reads(other),
      ...told,
    };
  }

  // --- Reading.

  /**
   * [uid]'s talk with their friend [other]: the newest [limit] things, the
   * oldest first, or those before [before] (an answer's "older"). Throws
   * bad_cursor.
   */
  page(uid, other, { before = null, limit = PAGE } = {}) {
    let place = [Infinity, "t", Infinity];
    if (before !== null) {
      const m = /^(\d{1,15})\.([st])(\d{1,15})$/.exec(before);
      if (!m) throw new Error("bad_cursor");
      place = [Number(m[1]), m[2], Number(m[3])];
    }
    const [at, kind, n] = place;
    const most = Number.isInteger(limit) ? Math.min(MAX_PAGE, Math.max(1, limit)) : PAGE;
    const until = Math.min(at, Number.MAX_SAFE_INTEGER);
    // A message's time is its own within the two of them, see send().
    const half = (from, to, hidden) => `SELECT * FROM (SELECT * FROM texts WHERE sender = ${from} AND target = ${to} AND ${hidden} = 0 AND at < ?3 AND at >= ?4 ORDER BY n DESC LIMIT ?5)`;
    const texts = this.#all(`${half("?1", "?2", "hidden_sender")} UNION ALL ${half("?2", "?1", "hidden_target")}`, uid, other, until, this.#oldest(), most + 1);
    const { rows, older } = this.friends.songs.between(uid, other);
    const all = [
      ...texts.map((r) => ["t", r, r.n]),
      ...rows.filter((r) => r.at < at || (r.at === at && (kind === "t" || r.id < n))).map((r) => ["s", r, r.id]),
    ].sort((a, b) => b[1].at - a[1].at || (a[0] === b[0] ? b[2] - a[2] : a[0] < b[0] ? 1 : -1));
    const marks = this.marks(uid);
    const shown = all.slice(0, most);
    const items = shown.map(([k, r]) => this.#item(uid, other, k, r, marks)).reverse();
    const last = shown.at(-1);
    return {
      items,
      quotes: this.#quotes(uid, other, items, marks),
      older: all.length > most ? `${last[1].at}.${last[0]}${last[2]}` : null,
      // Songs of a talk that ended for a while are kept, but not shown here.
      ...(all.length <= most && older ? { ended: true } : {}),
      ...this.#state(uid, other),
    };
  }

  /**
   * What changed for [uid] since the answer with [cursor]: things that are
   * new or different, and the ids of those that are gone for them. [more]:
   * ask again with the new cursor. [reset]: too long ago (or another
   * friendship): what the app has is thrown away, and this is the newest page.
   * [restored]: the newest page too, but the app keeps what it has: the server
   * lost some of it (the app knows more than there is here, or see #putBack).
   */
  since(uid, other, cursor) {
    const m = /^([0-9a-z]{1,9})\.(\d{1,15})$/.exec(cursor || "");
    if (!m) throw new Error("bad_cursor");
    const { rev = 0, floor = 0, back = 0 } = this.#side(uid, other) ?? {};
    const from = Number(m[2]);
    const same = m[1] === this.#cursor(this.#began(uid, other), "").slice(0, -1);
    if (same && (from > rev || (from < back && floor === back))) return { restored: true, ...this.page(uid, other) };
    if (!same || from < floor) return { reset: true, ...this.page(uid, other) };
    const log = this.#all("SELECT rev, kind, item FROM talk_log WHERE uid = ? AND other = ? AND rev > ? ORDER BY rev LIMIT ?", uid, other, from, CHANGES + 1);
    const more = log.length > CHANGES;
    if (more) log.pop();
    const marks = this.marks(uid);
    const items = [], removed = [];
    // The last word on each thing.
    for (const { kind, item } of new Map(log.map((l) => [`${l.kind === "s" ? "s" : "t"}${l.item}`, l])).values()) {
      const k = kind === "s" ? "s" : "t";
      const r = this.#row(uid, other, k, item);
      if (r) items.push(this.#item(uid, other, k, r, marks));
      // A message past its days stays on the devices. One they removed has its
      // own line in the log ("h"), perhaps in the next answer.
      else if (kind !== "t") removed.push(`${k}${item}`);
    }
    items.sort((a, b) => a.at - b.at);
    const state = this.#state(uid, other);
    return {
      items, removed, quotes: this.#quotes(uid, other, items, marks),
      ...state,
      ...(more ? { more: true, cursor: `${m[1]}.${log.at(-1).rev}` } : {}),
    };
  }

  /** [uid]'s talks, the newest first: the last thing in each and what is new. */
  list(uid) {
    const { songs } = this.friends;
    const recent = this.now() - TALK_IDLE_DAYS * DAY;
    const cursors = new Map(
      this.#all("SELECT f.friend, f.at, COALESCE(t.rev, 0) AS rev FROM friends f LEFT JOIN talks t ON t.uid = f.uid AND t.other = f.friend WHERE f.uid = ?", uid)
        .map((r) => [r.friend, this.#cursor(r.at, r.rev)]));
    const texts = new Map(this.#all("SELECT sender, COUNT(*) AS n FROM texts WHERE target = ? AND seen = 0 AND at >= ? GROUP BY sender", uid, this.#oldest()).map((r) => [r.sender, r.n]));
    const fresh = songs.freshFrom(uid);
    const mutes = songs.mutes(uid);
    const marks = this.marks(uid);
    /** The newest thing of each side with each friend that [uid] can see. */
    const newest = (table, n, from) => {
      const half = (a, b, hidden) => `(SELECT id FROM ${table} WHERE sender = ${a} AND target = ${b} AND ${hidden} = 0 AND at >= ?2 ORDER BY ${n} DESC LIMIT 1)`;
      return this.#all(
        `WITH l AS MATERIALIZED (SELECT ${half("?1", "friend", "hidden_sender")} AS mine, ${half("friend", "?1", "hidden_target")} AS theirs FROM friends WHERE uid = ?1)
          SELECT x.* FROM l JOIN ${table} x ON x.id = l.mine UNION ALL SELECT x.* FROM l JOIN ${table} x ON x.id = l.theirs`, uid, from);
    };
    const last = new Map();
    for (const [kind, n, list] of [["s", "id", newest("songs", "id", recent)], ["t", "n", newest("texts", "n", this.#oldest())]]) {
      for (const r of list) {
        const other = r.sender === uid ? r.target : r.sender;
        const had = last.get(other);
        if (!had || r.at > had[1].at || (r.at === had[1].at && (kind !== had[0] || r[n] > had[1][n]))) last.set(other, [kind, r]);
      }
    }
    const out = [];
    for (const [other, [kind, r]] of last) {
      const user = this.friends.accounts.usernameOf(other);
      if (!user) continue;
      const muted = mutes.has(other);
      out.push({
        user,
        last: this.#item(uid, other, kind, r, marks),
        unseen: muted ? 0 : (texts.get(other) ?? 0) + (fresh.get(other) ?? 0),
        muted,
        cursor: cursors.get(other),
      });
    }
    return out.sort((a, b) => b.last.at - a.last.at);
  }

  #unseenWith(uid, other) {
    return this.#get("SELECT COUNT(*) AS n FROM texts WHERE target = ? AND sender = ? AND seen = 0 AND at >= ?", uid, other, this.#oldest()).n;
  }

  /** Messages [uid] has not read, from friends they did not mute. */
  unseen(uid) {
    return this.#get(
      `SELECT COALESCE(SUM(n), 0) AS n FROM (SELECT sender, COUNT(*) AS n FROM texts WHERE target = ?1 AND seen = 0 AND at >= ?2 GROUP BY sender) t
        WHERE EXISTS (SELECT 1 FROM friends f WHERE f.uid = ?1 AND f.friend = t.sender)
        AND NOT EXISTS (SELECT 1 FROM mutes m WHERE m.uid = ?1 AND m.other = t.sender)`, uid, this.#oldest()).n;
  }

  /**
   * The same by friend, for a notification: [{ from, n, last }], the newest
   * first; last: the id of the newest row, which only ever grows. Without words.
   */
  unseenFrom(uid) {
    return this.#all(
      `SELECT sender AS "from", COUNT(*) AS n, MAX(id) AS last FROM texts t WHERE target = ?1 AND seen = 0 AND at >= ?2
        AND EXISTS (SELECT 1 FROM friends f WHERE f.uid = ?1 AND f.friend = t.sender)
        AND NOT EXISTS (SELECT 1 FROM mutes m WHERE m.uid = ?1 AND m.other = t.sender) GROUP BY sender ORDER BY last DESC`, uid, this.#oldest());
  }

  /** The red numbers beside the songs' one, for what is open to [uid]. */
  counts(uid) {
    return {
      ...(this.friends.on("direct_messages", uid) ? { texts: this.unseen(uid) } : {}),
      ...(this.friends.on("song_reactions", uid) ? { reactions: this.#news(uid, -1).length } : {}),
    };
  }

  // --- Writing.

  /**
   * [uid] writes [text] to their friend [to]. [cid]: the app's own mark, one
   * sent again is taken once. [replyTo]: what it answers. Returns { item,
   * again }; again: it was here already (item null: and is gone by now).
   * Throws bad_cid, bad_text, too_long, not_for_them (they have no app that
   * shows it), too_many ([wait]: seconds until it is worth trying again).
   */
  send(uid, to, { cid, text, replyTo = null } = {}) {
    if (typeof cid !== "string" || !CID.test(cid)) throw new Error("bad_cid");
    const words = cleanText(text);
    return this.friends.together(() => {
      const { songs } = this.friends;
      if (songs.wasSent(uid, cid)) {
        const r = this.#get("SELECT * FROM texts WHERE sender = ? AND target = ? AND cid = ?", uid, to, cid);
        return { item: r && !r.hidden_sender && r.at >= this.#oldest() ? this.#item(uid, to, "t", r, this.marks(uid)) : null, again: true };
      }
      if (!this.reads(to)) throw new Error("not_for_them");
      const now = this.now();
      this.#limits(uid, now);
      this.#changed(uid, to);
      this.#changed(to, uid);
      const { last } = this.#get("UPDATE talks SET last = last + 1 WHERE uid = ? AND other = ? RETURNING last", uid, to);
      this.#run("UPDATE talks SET last = ? WHERE uid = ? AND other = ?", last, to, uid);
      // Later than everything before it, whatever the clock says.
      const newest = (table, n, from, by) => this.#get(`SELECT at FROM ${table} WHERE sender = ? AND target = ? ORDER BY ${n} DESC LIMIT 1`, from, by)?.at ?? 0;
      const before = Math.max(newest("texts", "n", uid, to), newest("texts", "n", to, uid), newest("songs", "id", uid, to), newest("songs", "id", to, uid));
      const { lastInsertRowid: id } = this.#run("INSERT INTO texts (sender, target, n, at, reply, cid) VALUES (?, ?, ?, ?, ?, ?)", uid, to, last, Math.max(now, before + 1), this.#answers(uid, to, replyTo), cid);
      this.#run("INSERT INTO text_words VALUES (?, ?)", id, words);
      this.#note(uid, to, "t", last);
      this.#note(to, uid, "t", last);
      songs.noteSent(uid, cid);
      this.#trim(uid, to);
      return { item: this.#item(uid, to, "t", this.#text(uid, to, last), null), again: false };
    });
  }

  /** Counts one more thing [uid] writes. */
  #limits(uid, now) {
    if (this.day.full(uid, now)) throw Object.assign(new Error("too_many"), { wait: 3600 });
    if (!this.minute.hit(uid, now)) throw Object.assign(new Error("too_many"), { wait: 60 });
    this.day.hit(uid, now);
  }

  /** Writes [kind] [n] in the log under the change counted last. */
  #note(uid, other, kind, n) {
    this.#run("INSERT INTO talk_log SELECT uid, other, rev, ?, ? FROM talks WHERE uid = ? AND other = ?", kind, n, uid, other);
  }

  /** [id] if it stands in the talk for [uid], else null: sent without the answer then. */
  #answers(uid, other, id) {
    try {
      const r = this.#row(uid, other, ...this.#id(id));
      return r && !r.gone ? id : null;
    } catch {
      return null;
    }
  }

  /** The same for a song sent as an answer: the message's number, or null. */
  answered(uid, other, id) {
    return typeof id === "string" && id.startsWith("t") && this.#answers(uid, other, id) ? Number(id.slice(1)) : null;
  }

  /** The oldest make room; the devices keep theirs. */
  #trim(a, b) {
    const n = this.#get("SELECT (SELECT COUNT(*) FROM texts WHERE sender = ?1 AND target = ?2) + (SELECT COUNT(*) FROM texts WHERE sender = ?2 AND target = ?1) AS n", a, b).n;
    if (n <= MAX_TEXTS) return;
    this.#run(
      `DELETE FROM texts WHERE id IN (SELECT id FROM texts WHERE (sender = ?1 AND target = ?2) OR (sender = ?2 AND target = ?1) ORDER BY n LIMIT ?3)`,
      a, b, n - MAX_TEXTS);
    this.friends.erase({ later: true });
  }

  /**
   * [uid] has seen everything [other] sent up to [id]. True when the other
   * one may know it ("Seen"): both show that to each other at this moment.
   * What was read while one of them did not is not told, now or later, until
   * something is read again.
   */
  read(uid, other, id) {
    const [kind, n] = this.#id(id);
    const r = this.#row(uid, other, kind, n);
    if (!r) return false;
    return this.friends.together(() => {
      const { songs, privacy } = this.friends;
      let some = this.#run("UPDATE texts SET seen = 1 WHERE target = ? AND sender = ? AND seen = 0 AND at <= ?", uid, other, r.at).changes;
      some += songs.seeUntil(uid, other, r.at);
      some += this.#run("UPDATE reactions SET seen = 1 WHERE uid = ? AND other = ? AND seen = 0", other, uid).changes;
      if (some) {
        this.#changed(uid, other);
        this.#run("UPDATE talks SET read = MAX(read, ?) WHERE uid = ? AND other = ?", r.at, uid, other);
      }
      const theirs = privacy.mutual(uid, [other], "seen").length ? this.#newestOf(other, uid, r.at) : null;
      if (!theirs || theirs.at <= (this.#side(uid, other)?.told ?? 0)) return false;
      if (!this.#side(uid, other)) this.#changed(uid, other);
      this.#run("UPDATE talks SET told = ? WHERE uid = ? AND other = ?", theirs.at, uid, other);
      this.#changed(other, uid);
      return true;
    });
  }

  /**
   * Off [uid]'s own talk, or with [both] a message of theirs off both: its
   * words are gone at once, "deleted" stays in its place. Throws not_found,
   * not_yours, texts_only.
   */
  remove(uid, other, id, both = false) {
    const [kind, n] = this.#id(id);
    const r = this.#row(uid, other, kind, n);
    if (!r) throw new Error("not_found");
    if (kind === "s") {
      if (both) throw new Error("texts_only");
      this.friends.songs.hide(uid, n);
      return;
    }
    if (both && r.sender !== uid) throw new Error("not_yours");
    this.friends.together(() => {
      if (both) {
        if (r.gone) return;
        this.#run("UPDATE texts SET reply = NULL, gone = 1, seen = 1 WHERE id = ?", r.id);
        this.#run("UPDATE text_words SET words = '' WHERE id = ?", r.id);
        this.#run("DELETE FROM reactions WHERE kind = 't' AND item = ?1 AND ((uid = ?2 AND other = ?3) OR (uid = ?3 AND other = ?2))", n, uid, other);
        this.#changed(uid, other, "x", n);
        if (!r.hidden_target) this.#changed(other, uid, "x", n);
        return;
      }
      const mine = r.sender === uid;
      if (mine ? r.hidden_target : r.hidden_sender) this.#run("DELETE FROM texts WHERE id = ?", r.id);
      else {
        this.#run(mine ? "UPDATE texts SET hidden_sender = 1 WHERE id = ?" : "UPDATE texts SET hidden_target = 1, seen = 1 WHERE id = ?", r.id);
        this.#run("UPDATE reactions SET seen = 1 WHERE uid = ? AND other = ? AND kind = 't' AND item = ?", other, uid, n);
      }
      this.#changed(uid, other, "h", n);
    });
    if (both || !this.#get("SELECT 1 FROM texts WHERE id = ?", r.id)) this.friends.erase();
  }

  /**
   * [uid] changes the words of a message they wrote, for both, within
   * [EDIT_MS]. The old words are gone like those of a removed one; what a
   * report kept stays in the report, and the new words can be reported again.
   * False when they are the same. Throws not_found, not_yours, texts_only,
   * too_late, bad_text, too_long, too_many.
   */
  edit(uid, other, id, text) {
    const [kind, n] = this.#id(id);
    const words = cleanText(text);
    const done = this.friends.together(() => {
      const r = this.#row(uid, other, kind, n);
      if (!r || r.gone) throw new Error("not_found");
      if (kind === "s") throw new Error("texts_only");
      if (r.sender !== uid) throw new Error("not_yours");
      if (words === this.#words(r.id)) return false;
      const now = this.now();
      if (now - r.at > EDIT_MS) throw new Error("too_late");
      this.#limits(uid, now);
      this.#run("UPDATE text_words SET words = ? WHERE id = ?", words, r.id);
      this.#run("UPDATE texts SET edited = 1, reported = 0 WHERE id = ?", r.id);
      this.#changed(uid, other, "t", n);
      if (!r.hidden_target) this.#changed(other, uid, "t", n);
      return true;
    });
    if (done) this.friends.erase();
    return done;
  }

  /** New things of [other] come quietly, or not; only [uid] knows. */
  mute(uid, other, on) {
    this.friends.together(() => {
      this.friends.songs.mute(uid, other, on);
      // As with songs: no late news once they are heard again.
      if (!on) this.#run("UPDATE reactions SET seen = 1 WHERE uid = ? AND other = ? AND seen = 0", other, uid);
      this.#changed(uid, other);
    });
  }

  /**
   * [uid] reports a message [other] wrote: [write] gets { from, by, said }
   * with it and up to ten things before it, as the reporter sees them, and
   * says false when it can't take it. False when it was reported already.
   * Throws not_found, too_many.
   */
  report(uid, other, id, write) {
    const [kind, n] = this.#id(id);
    const r = kind === "t" && this.#row(uid, other, kind, n);
    if (!r || r.sender !== other || r.gone) throw new Error("not_found");
    if (r.reported) return false;
    if (this.reporting.full(uid, this.now())) throw new Error("too_many");
    const names = [uid, other].map((u) => this.friends.accounts.usernameOf(u) || "");
    const { items } = this.page(uid, other, { before: `${r.at}.t${n}`, limit: REPORTED_BEFORE });
    const said = [...items, this.#item(uid, other, "t", r, null)].map((i) => ({
      user: names[i.mine ? 0 : 1], at: i.at,
      ...(i.deleted ? { deleted: true } : i.track ? { song: i.track, text: i.note } : { text: i.text }),
    }));
    const { at, user, ...show } = said.at(-1);
    // at: the numbers begin again with another friendship.
    const item = { k: "message", uid: other, to: uid, n, at, show };
    if (write({ from: names[1], by: names[0], said, item }) === false) throw new Error("too_many");
    this.reporting.hit(uid, this.now());
    this.#run("UPDATE texts SET reported = 1 WHERE id = ?", r.id);
    return true;
  }

  /** The operator takes [sender]'s message [n] to [target] off both; false: not there. */
  takeDown(sender, target, n) {
    const r = this.#get("SELECT * FROM texts WHERE sender = ? AND target = ? AND n = ? AND gone = 0", sender, target, n);
    if (!r) return false;
    this.friends.together(() => {
      this.#run("UPDATE texts SET reply = NULL, gone = 1, seen = 1 WHERE id = ?", r.id);
      this.#run("UPDATE text_words SET words = '' WHERE id = ?", r.id);
      this.#run("DELETE FROM reactions WHERE kind = 't' AND item = ?1 AND ((uid = ?2 AND other = ?3) OR (uid = ?3 AND other = ?2))", n, sender, target);
      if (!r.hidden_sender) this.#changed(sender, target, "x", n);
      if (!r.hidden_target) this.#changed(target, sender, "x", n);
    });
    this.friends.erase();
    return true;
  }

  /** The operator takes the words away that [sender] sent with song [id]; who got it, or null. */
  takeWords(sender, id) {
    const r = this.#get("SELECT target FROM songs WHERE id = ? AND sender = ? AND note != ''", id, sender);
    if (!r) return null;
    this.#run("UPDATE songs SET note = '' WHERE id = ?", id); // the log has it by itself (talk_song_edit)
    this.friends.erase();
    return r.target;
  }

  // --- Reactions.

  /**
   * [uid] puts [r] on a thing in the talk with [other], another one in its
   * place, or (null) takes it away. Throws bad_reaction, not_found, too_many.
   */
  react(uid, other, id, r) {
    if (r !== null && !REACTIONS.includes(r)) throw new Error("bad_reaction");
    const [kind, n] = this.#id(id);
    const row = this.#row(uid, other, kind, n);
    if (!row || row.gone) throw new Error("not_found");
    if (!this.reacting.hit(uid, this.now())) throw new Error("too_many");
    const old = this.#get("SELECT r, seen FROM reactions WHERE uid = ? AND other = ? AND kind = ? AND item = ?", uid, other, kind, n);
    if ((old?.r || null) === r) return;
    this.friends.together(() => {
      // Its sender hears of it once. One taken away before that was never
      // there; later its empty place stays, so that putting it back is no news.
      if (r === null && !old.seen) this.#run("DELETE FROM reactions WHERE uid = ? AND other = ? AND kind = ? AND item = ?", uid, other, kind, n);
      else {
        const quiet = old ? old.seen : row.sender === other && !this.#hidden(other, row) ? 0 : 1;
        this.#run("INSERT OR REPLACE INTO reactions VALUES (?, ?, ?, ?, ?, ?, ?)", uid, other, kind, n, r ?? "", quiet, this.now());
      }
      this.#changed(uid, other, kind, n);
      if (!this.#hidden(other, row)) this.#changed(other, uid, kind, n);
    });
  }

  /** Reactions [uid] has not looked at, on what they sent; the newest first. */
  #news(uid, limit) {
    return this.#all(
      `SELECT x.uid, x.kind, x.item, x.r FROM reactions x JOIN friends f ON f.uid = x.other AND f.friend = x.uid
        WHERE x.other = ?1 AND x.seen = 0 AND NOT EXISTS (SELECT 1 FROM mutes m WHERE m.uid = ?1 AND m.other = x.uid)
        AND (x.kind = 's' OR EXISTS (SELECT 1 FROM texts t WHERE t.sender = ?1 AND t.target = x.uid AND t.n = x.item AND t.at >= ?3))
        ORDER BY x.at DESC LIMIT ?2`, uid, limit, this.#oldest());
  }

  /** The same for "For you": who, which one, and on what. */
  news(uid) {
    const { accounts, songs } = this.friends;
    return this.#news(uid, NEWS_SHOWN).map((x) => {
      const user = accounts.usernameOf(x.uid);
      const r = user && this.#row(uid, x.uid, x.kind, x.item);
      return r && {
        user, name: accounts.profile(user).displayName || null, r: x.r, id: `${x.kind}${x.item}`,
        ...(x.kind === "s" ? { track: songs.trackOf(r) } : { text: cut(this.#words(r.id), 200) }),
      };
    }).filter(Boolean);
  }

  /**
   * What tells the reactions [uid] is shown from other ones (see
   * Friends.marks). Not whether a friend looked at one of [uid]'s own.
   */
  reactionMark(uid) {
    if (!this.friends.on("song_reactions", uid)) return null;
    const all = this.#get(`SELECT COUNT(*) AS n, SUM(at) AS at FROM (
      SELECT at FROM reactions WHERE uid = ?1
      UNION ALL SELECT r.at FROM friends f JOIN reactions r ON r.uid = f.friend AND r.other = ?1 WHERE f.uid = ?1)`, uid);
    return [all, this.#news(uid, NEWS_SHOWN)];
  }

  /** They were looked at. */
  seeNews(uid) {
    this.#run("UPDATE reactions SET seen = 1 WHERE other = ? AND seen = 0", uid);
  }

  // --- One's own data, and endings.

  /**
   * Everything [uid] wrote that is still here, friend by friend: [{ user,
   * texts: [{ at, text }] }]. Throws too_many.
   */
  async mine(uid) {
    if (!this.exporting.hit(uid, this.now())) throw new Error("too_many");
    const out = [];
    for (const other of this.friends.ids(uid)) {
      const rows = this.#all("SELECT t.at, w.words FROM texts t JOIN text_words w ON w.id = t.id WHERE t.sender = ? AND t.target = ? AND t.gone = 0 AND t.at >= ? ORDER BY t.n", uid, other, this.#oldest());
      const user = rows.length && this.friends.accounts.usernameOf(other);
      if (user) out.push({ user, texts: rows.map((r) => ({ at: r.at, text: r.words })) });
      await new Promise((resolve) => setImmediate(resolve));
    }
    return out;
  }

  /** The account was deleted (its talks went with its friendships). */
  removeAll(uid) {
    this.#run("DELETE FROM talk_users WHERE uid = ?", uid);
    this.known.delete(uid);
  }

  /** The empty rows of text_words go: what has words is written anew, all in one step. */
  #pack() {
    this.friends.together(() => {
      const rows = this.#all("SELECT id, words FROM text_words WHERE words != '' ORDER BY id");
      this.#run("DELETE FROM text_words"); // all of it: whole pages, overwritten
      for (const { id, words } of rows) this.#run("INSERT INTO text_words VALUES (?, ?)", id, words);
    });
  }

  /**
   * Once a day: messages past their days and old lines of the logs. A few
   * rows at a time with a pause between, so that nothing else has to wait.
   * Never throws.
   */
  async tidy({ some = 50, pause = 500, empty = 1000 } = {}) {
    try {
      const all = async (work) => {
        while (work() >= some) await wait(pause);
      };
      await all(() => this.#run("DELETE FROM texts WHERE id IN (SELECT id FROM texts WHERE at < ? ORDER BY at LIMIT ?)", this.#oldest(), some).changes);
      for (const t of this.#all("SELECT uid, other, rev - ?1 AS floor FROM talks WHERE rev - floor > ?1 + 200", LOG_KEPT)) {
        this.#run("UPDATE talks SET floor = ? WHERE uid = ? AND other = ?", t.floor, t.uid, t.other);
        await all(() => this.#run(
          "DELETE FROM talk_log WHERE uid = ?1 AND other = ?2 AND rev IN (SELECT rev FROM talk_log WHERE uid = ?1 AND other = ?2 AND rev <= ?3 ORDER BY rev LIMIT ?4)",
          t.uid, t.other, t.floor, some).changes);
      }
      // Rarely: when more than half of the rows are empty, and at least [empty].
      let rows = 0, none = 0;
      for (let last = 0; last !== null; await wait(pause)) {
        const r = this.#get("SELECT COUNT(*) AS n, COALESCE(SUM(words = ''), 0) AS none, MAX(id) AS last FROM (SELECT id, words FROM text_words WHERE id > ? ORDER BY id LIMIT 1000)", last);
        [rows, none, last] = [rows + r.n, none + r.none, r.last];
      }
      if (none >= empty && none * 2 > rows) this.#pack();
      this.friends.erase();
    } catch (e) {
      console.error("[friends] tidy", e.message);
    }
  }
}
