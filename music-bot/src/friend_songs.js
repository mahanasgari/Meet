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
/** A thread of two friends: how many it shows, and how long it lasts unused. */
export const TALK_SHOWN = 100;
export const TALK_IDLE_DAYS = 90;
/** Rows read of each thread for the list of threads. */
const GLANCE = 8;
const CID = /^[a-f0-9]{16,40}$/;
const CID_KEPT_DAYS = 60;
const REPORTS_A_DAY = 20;
const SAME_SONG_MS = 60_000;
const DAY = 86_400_000;
/**
 * Words of a person without what can't be seen and changes the writing around
 * them: control characters and those that turn its direction. Lines stay; with
 * [line] it is one line. Half-spaces and joined emoji stay as they are.
 */
export const plain = (v, { line = false } = {}) =>
  String(v).replace(/[\u202a-\u202e\u2066-\u2069]/g, "").replace(/\r\n?|[\u0085\u2028\u2029]/g, "\n").replace(line ? /[\u0000-\u001f\u007f-\u009f]+/g : /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]+/g, " ");
const str = (v, n) => (typeof v === "string" ? v.trim().slice(0, n) : "");
const tidy = (v, n) => (typeof v === "string" ? plain(v.slice(0, 4 * n), { line: true }).trim().slice(0, n).toWellFormed() : "");
const letters = new Intl.Segmenter();
/**
 * At most [n] letters as a person counts them (the app counts the same way):
 * marks, half-spaces and joined emoji belong to their letter. At most 16
 * units a letter on average.
 */
export const cut = (v, n) => {
  let out = "";
  if (typeof v !== "string") return out;
  let i = 0;
  for (const { segment } of letters.segment(plain(v.slice(0, n * 64)).trim().slice(0, n * 16 + 1))) {
    if (i++ === n || out.length + segment.length > n * 16) break;
    out += segment;
  }
  return out;
};

/** A song everyone can open (never an upload or a file), or null; [text] cleans its names. */
export function cleanSong(s, text = str) {
  if (!s || typeof s !== "object" || !SONG.test(s.id || "")) return null;
  const title = text(s.title, 200);
  if (!title) return null;
  const d = Number(s.d);
  return { id: s.id, title, artist: text(s.artist, 160), d: Number.isFinite(d) ? Math.min(86_400, Math.max(0, Math.round(d))) : 0 };
}

export class FriendSongs {
  /**
   * [friends]: the Friends store (its database and who is whose friend).
   * [threads](uid): threads are open to that account (their mutes hold).
   */
  constructor({ friends, now = Date.now, perHour = 60, threads = () => true }) {
    Object.assign(this, { friends, now, db: friends.db, threads });
    this.sending = new RateLimiter(perHour, 3_600_000);
    this.reporting = new RateLimiter(REPORTS_A_DAY, DAY);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS songs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, target TEXT NOT NULL,
        song TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL, d INTEGER NOT NULL, note TEXT NOT NULL,
        at INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0, told INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS songs_target ON songs(target, id);
      CREATE INDEX IF NOT EXISTS songs_untold ON songs(target) WHERE told = 0;
      -- What an account shows its friends beyond the defaults.
      CREATE TABLE IF NOT EXISTS shows (uid TEXT PRIMARY KEY, artists INTEGER NOT NULL DEFAULT 0);
      -- [uid] hears of new songs from [other] quietly; only [uid] knows.
      CREATE TABLE IF NOT EXISTS mutes (uid TEXT NOT NULL, other TEXT NOT NULL, PRIMARY KEY (uid, other)) WITHOUT ROWID;
      -- The app's own mark of each send: one sent again is taken once.
      CREATE TABLE IF NOT EXISTS sent_marks (uid TEXT NOT NULL, cid TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, cid)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS word_reports (
        uid TEXT NOT NULL, song INTEGER NOT NULL, about TEXT NOT NULL, words TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (uid, song)) WITHOUT ROWID;`);
    // Columns added to the songs table of an earlier version.
    const has = new Set(this.db.prepare("PRAGMA table_info(songs)").all().map((c) => c.name));
    for (const [name, type] of [["reply_to", "INTEGER"], ["hidden_sender", "INTEGER NOT NULL DEFAULT 0"], ["hidden_target", "INTEGER NOT NULL DEFAULT 0"], ["reply_text", "INTEGER"]]) {
      if (!has.has(name)) this.db.exec(`ALTER TABLE songs ADD COLUMN ${name} ${type}`);
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS songs_pair ON songs(sender, target, id)");
    const p = (sql) => this.db.prepare(sql);
    // The friendship is checked on every read, not only when it was sent.
    const from = "FROM songs s JOIN friends f ON f.uid = s.target AND f.friend = s.sender WHERE s.target = ? AND s.hidden_target = 0";
    const loud = "AND NOT EXISTS (SELECT 1 FROM mutes m WHERE m.uid = s.target AND m.other = s.sender)";
    const between = "((sender = ? AND target = ?) OR (sender = ? AND target = ?))";
    this.q = {
      last: p("SELECT id, note, reply_to FROM songs WHERE sender = ? AND target = ? AND song = ? AND at > ? AND hidden_target = 0 ORDER BY id DESC LIMIT 1"),
      note: p("UPDATE songs SET note = ? WHERE id = ?"),
      again: p("UPDATE songs SET hidden_sender = 0, reply_to = COALESCE(reply_to, ?) WHERE id = ?"),
      // One the receiver took off: the new one stands in its place.
      replaced: p("DELETE FROM songs WHERE sender = ? AND target = ? AND song = ? AND at > ? AND hidden_target = 1"),
      count: p("SELECT COUNT(*) AS n FROM songs WHERE target = ?"),
      add: p("INSERT INTO songs (sender, target, song, title, artist, d, note, at, reply_to) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"),
      // Ones their receiver took off the list go first.
      trimHidden: p("DELETE FROM songs WHERE id = (SELECT MIN(id) FROM songs WHERE target = ? AND hidden_target = 1)"),
      trim: p(`DELETE FROM songs WHERE id = (SELECT MIN(id) FROM songs WHERE target = ? AND sender =
        (SELECT sender FROM songs WHERE target = ? GROUP BY sender ORDER BY COUNT(*) DESC, MIN(id) LIMIT 1))`),
      list: p(`SELECT s.* ${from} ORDER BY s.id DESC LIMIT ${MAX_KEPT}`),
      unseen: p(`SELECT COUNT(*) AS n ${from} AND s.seen = 0`),
      unseenLoud: p(`SELECT COUNT(*) AS n ${from} AND s.seen = 0 ${loud}`),
      unseenList: p(`SELECT s.* ${from} AND s.seen = 0 ORDER BY s.id DESC LIMIT ${MAX_KEPT}`),
      unseenListLoud: p(`SELECT s.* ${from} AND s.seen = 0 ${loud} ORDER BY s.id DESC LIMIT ${MAX_KEPT}`),
      untold: p(`SELECT s.* ${from} AND s.told = 0 ORDER BY s.id`),
      untoldLoud: p(`SELECT s.* ${from} AND s.told = 0 ${loud} ORDER BY s.id`),
      told: p("UPDATE songs SET told = 1 WHERE target = ? AND told = 0"),
      see: p("UPDATE songs SET seen = 1, told = 1 WHERE target = ? AND id <= ? AND seen = 0"),
      seeUntil: p("UPDATE songs SET seen = 1, told = 1 WHERE target = ? AND sender = ? AND at <= ? AND seen = 0"),
      seeFrom: p("UPDATE songs SET seen = 1, told = 1 WHERE target = ? AND sender = ? AND id <= ? AND seen = 0"),
      // What an app that has the list needs to know that it is still the list.
      listed: p(`SELECT COUNT(*) AS n, MAX(s.id) AS last, SUM(s.seen) AS seen, SUM(LENGTH(s.note)) AS words ${from}`),
      remove: p("UPDATE songs SET hidden_target = 1, seen = 1, told = 1 WHERE target = ? AND id = ?"),
      unsend: p("UPDATE songs SET hidden_sender = 1 WHERE sender = ? AND id = ?"),
      takenOff: p("SELECT sender, hidden_sender FROM songs WHERE id = ? AND hidden_target = 1"),
      gone: p("DELETE FROM songs WHERE id = ?"),
      shows: p("SELECT artists FROM shows WHERE uid = ?"),
      show: p("INSERT INTO shows (uid, artists) VALUES (?, ?) ON CONFLICT(uid) DO UPDATE SET artists = excluded.artists"),
      thread: p(`SELECT * FROM songs WHERE ${between} ORDER BY at DESC, id DESC`),
      between: p(`SELECT * FROM songs WHERE id = ? AND ${between}`),
      freshWith: p("SELECT COUNT(*) AS n, MIN(at) AS first FROM songs WHERE target = ? AND sender = ? AND seen = 0 AND hidden_target = 0"),
      answersText: p("UPDATE songs SET reply_text = ? WHERE id = ?"),
      isBetween: p(`SELECT id FROM songs WHERE id = ? AND ${between}`),
      newest: p(`SELECT * FROM (SELECT * FROM songs WHERE sender = ? AND target = ? ORDER BY id DESC LIMIT ${GLANCE})
        UNION ALL SELECT * FROM (SELECT * FROM songs WHERE sender = ? AND target = ? ORDER BY id DESC LIMIT ${GLANCE})`),
      unseenFrom: p("SELECT sender, COUNT(*) AS n, MIN(at) AS first FROM songs WHERE target = ? AND seen = 0 AND hidden_target = 0 GROUP BY sender"),
      mutedBy: p("SELECT other FROM mutes WHERE uid = ?"),
      muted: p("SELECT 1 FROM mutes WHERE uid = ? AND other = ?"),
      mute: p("INSERT OR IGNORE INTO mutes VALUES (?, ?)"),
      unmute: p("DELETE FROM mutes WHERE uid = ? AND other = ?"),
      marked: p("SELECT 1 FROM sent_marks WHERE uid = ? AND cid = ?"),
      mark: p("INSERT OR IGNORE INTO sent_marks VALUES (?, ?, ?)"),
      forgetMarks: p("DELETE FROM sent_marks WHERE uid = ? AND at < ?"),
      words: p("SELECT sender, note FROM songs WHERE id = ? AND target = ? AND note != ''"),
      reported: p("SELECT 1 FROM word_reports WHERE uid = ? AND song = ?"),
      report: p("INSERT OR IGNORE INTO word_reports VALUES (?, ?, ?, ?, ?)"),
    };
  }

  /**
   * [uid] sends [song] to their friend [to] (uids). Throws bad_song,
   * too_many. False for the same song again within a minute (a double tap or
   * a request sent twice), or a send ([cid]) that was taken already.
   * [replyTo]: the song of theirs two it answers, or in a talk with messages
   * the id of what it answers ("s12", "t3", see talks.js). All of it is
   * written down or nothing.
   */
  send(uid, to, song, note, more = {}) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = this.#send(uid, to, song, note, more);
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  #send(uid, to, song, note, { replyTo = null, cid = null }) {
    const threads = this.threads(uid);
    const s = cleanSong(song, threads ? tidy : str);
    if (!s) throw new Error("bad_song");
    const now = this.now();
    const mark = typeof cid === "string" && CID.test(cid) ? cid : null;
    if (mark && this.wasSent(uid, mark)) return false;
    const taken = () => mark && this.noteSent(uid, mark);
    // A song that is not (or no longer) theirs two: sent without the answer.
    const talk = typeof replyTo === "string" && this.friends.on("direct_messages", uid);
    const number = talk && /^s\d{1,15}$/.test(replyTo) ? Number(replyTo.slice(1)) : replyTo;
    const answers = Number.isSafeInteger(number) && this.q.isBetween.get(number, uid, to, to, uid) ? number : null;
    const answersText = talk ? this.friends.talks.answered(uid, to, replyTo) : null;
    const words = (threads ? cut : str)(note, MAX_NOTE);
    const before = this.q.last.get(uid, to, s.id, now - SAME_SONG_MS);
    if (before) {
      if (words && words !== before.note) this.q.note.run(words, before.id); // the same song, now with words
      this.q.again.run(answers, before.id);
      taken();
      return false;
    }
    if (!this.sending.hit(uid, now)) throw new Error("too_many");
    this.q.replaced.run(uid, to, s.id, now - SAME_SONG_MS);
    const { lastInsertRowid } = this.q.add.run(uid, to, s.id, s.title, s.artist, s.d, words, now, answers);
    if (answersText) this.q.answersText.run(answersText, lastInsertRowid);
    taken();
    // Full: the oldest song of whoever sent the most goes, so one friend
    // can't push the others' songs out.
    for (let n = this.q.count.get(to).n; n > MAX_KEPT; n--) if (!this.q.trimHidden.run(to).changes) this.q.trim.run(to, to);
    return true;
  }

  /** [uid]'s send with the app's mark [cid] was taken already. */
  wasSent(uid, cid) {
    return Boolean(this.q.marked.get(uid, cid));
  }

  noteSent(uid, cid) {
    this.q.forgetMarks.run(uid, this.now() - CID_KEPT_DAYS * DAY);
    this.q.mark.run(uid, cid, this.now());
  }

  /** The song of row [r] as the apps get it. */
  trackOf(r) {
    return { id: r.song, title: r.title, artist: r.artist, d: r.d };
  }

  #shown(r, marks = null) {
    const username = this.friends.accounts.usernameOf(r.sender);
    return username && {
      id: r.id, user: username, name: this.friends.accounts.profile(username).displayName || null,
      track: this.trackOf(r),
      note: r.note, at: r.at, seen: Boolean(r.seen),
      ...(marks?.(r.sender, "s", r.id) ?? {}),
    };
  }

  list(uid) {
    const muted = this.mutes(uid);
    const marks = this.friends.talks.marks(uid);
    return this.q.list.all(uid).map((r) => {
      const s = this.#shown(r, marks);
      return s && muted.has(r.sender) ? { ...s, quiet: true } : s;
    }).filter(Boolean);
  }

  /** Whom [uid] hears of quietly. */
  mutes(uid) {
    return new Set(this.threads(uid) ? this.q.mutedBy.all(uid).map((r) => r.other) : []);
  }

  unseen(uid) {
    return (this.threads(uid) ? this.q.unseenLoud : this.q.unseen).get(uid).n;
  }

  /** The songs [uid] hasn't looked at, newest first, without those of muted friends. */
  unseenList(uid) {
    return (this.threads(uid) ? this.q.unseenListLoud : this.q.unseenList).all(uid).map((r) => this.#shown(r)).filter(Boolean);
  }

  /** Songs no app of [uid] was told about yet; each is handed out once. */
  take(uid) {
    const rows = (this.threads(uid) ? this.q.untoldLoud : this.q.untold).all(uid);
    // Muted ones count as told too: unmuting brings no late notices.
    if (rows.length || this.threads(uid)) this.q.told.run(uid);
    return rows.map((r) => this.#shown(r)).filter(Boolean);
  }

  /** Everything up to song [id] was looked at. */
  see(uid, id) {
    this.q.see.run(uid, Number.isSafeInteger(id) ? id : 0);
  }

  /** The same, for what [other] sent only. */
  seeFrom(uid, other, id) {
    this.q.seeFrom.run(uid, other, Number.isSafeInteger(id) ? id : 0);
  }

  /** All [other] sent [uid] up to the time [at] was seen. How many were new. */
  seeUntil(uid, other, at) {
    return this.q.seeUntil.run(uid, other, at).changes;
  }

  /**
   * Off [uid]'s list and thread; the other side sees no change. Deleted when
   * the sender removed it too, or has no threads where it would still stand.
   */
  remove(uid, id) {
    const n = Number.isSafeInteger(id) ? id : 0;
    this.q.remove.run(uid, n);
    const off = this.q.takenOff.get(n);
    if (off && (off.hidden_sender || !this.threads(off.sender))) this.q.gone.run(n);
  }

  /** "Remove for me", for a song they got or one they sent. */
  hide(uid, id) {
    const n = Number.isSafeInteger(id) ? id : 0;
    this.q.unsend.run(uid, n);
    this.remove(uid, n);
  }

  mute(uid, other, on) {
    (on ? this.q.mute : this.q.unmute).run(uid, other);
  }

  muted(uid, other) {
    return Boolean(this.q.muted.get(uid, other));
  }

  /**
   * The thread's songs out of [rows] (newest first): { kept, older }. A
   * pause of TALK_IDLE_DAYS ends it: what was before is gone from it.
   */
  #live(rows) {
    const idle = TALK_IDLE_DAYS * DAY;
    let last = this.now(), n = 0;
    while (n < rows.length && last - rows[n].at <= idle) last = rows[n++].at;
    return { kept: rows.slice(0, n), older: n > 0 && n < rows.length };
  }

  /** Row [r] as [uid] gets it in a thread; [marks]: the reactions, see talks.js. */
  inThread(uid, r, marks = null) {
    const mine = r.sender === uid;
    return {
      id: r.id, mine, track: this.trackOf(r), note: r.note, at: r.at,
      ...(r.reply_to ? { reply_to: r.reply_to } : {}),
      // What the other side looked at is never told.
      ...(mine ? {} : { seen: Boolean(r.seen) }),
      ...(marks?.(mine ? r.target : r.sender, "s", r.id) ?? {}),
    };
  }

  /** Song [id] that went between the two, or null. */
  row(uid, other, id) {
    return this.q.between.get(id, uid, other, other, uid) ?? null;
  }

  /** What stands in the thread for [uid], the newest first: { rows, older }. */
  between(uid, other) {
    const { kept, older } = this.#live(this.q.thread.all(uid, other, other, uid));
    return { rows: kept.filter(this.#visible(uid)), older };
  }

  /** New ones in the thread with [other]; those from before a long pause are not in it. */
  fresh(uid, other, r = this.q.freshWith.get(uid, other)) {
    if (!r.n || r.first >= this.now() - TALK_IDLE_DAYS * DAY) return r.n;
    return this.between(uid, other).rows.filter((x) => x.sender === other && !x.seen).length;
  }

  /** The same for every friend at once: Map(uid of the friend, how many). */
  freshFrom(uid) {
    return new Map(this.q.unseenFrom.all(uid).map((r) => [r.sender, this.fresh(uid, r.sender, r)]));
  }

  #visible = (uid) => (r) => !(r.sender === uid ? r.hidden_sender : r.hidden_target);

  /** What [uid] and their friend [other] sent each other, the oldest first. */
  thread(uid, other) {
    const { rows: mine, older } = this.between(uid, other);
    const marks = this.friends.talks.marks(uid);
    return {
      songs: mine.slice(0, TALK_SHOWN).reverse().map((r) => this.inThread(uid, r, marks)),
      older: older || mine.length > TALK_SHOWN,
      muted: this.muted(uid, other),
    };
  }

  /**
   * [uid]'s threads, the newest first: their last songs and what is new.
   * Reads a few rows of each; a whole thread only when they don't tell.
   */
  threadList(uid) {
    const news = new Map(this.q.unseenFrom.all(uid).map((r) => [r.sender, r]));
    const recent = this.now() - TALK_IDLE_DAYS * DAY; // since then nothing can have ended
    const mutes = this.mutes(uid);
    const marks = this.friends.talks.marks(uid);
    const out = [];
    for (const other of this.friends.ids(uid)) {
      const pair = [uid, other, other, uid];
      let rows = this.q.newest.all(...pair).sort((a, b) => b.at - a.at || b.id - a.id).slice(0, GLANCE);
      const user = rows.length && this.friends.accounts.usernameOf(other);
      if (!user) continue;
      const shown = () => this.#live(rows).kept.filter(this.#visible(uid));
      let songs = shown();
      let fresh = news.get(other)?.n || 0;
      const old = fresh > 0 && news.get(other).first < recent;
      if (old || (songs.length < 4 && rows.length === GLANCE)) {
        rows = this.q.thread.all(...pair);
        songs = shown();
        if (old) fresh = songs.filter((r) => r.sender === other && !r.seen).length;
      }
      if (!songs.length) continue;
      const muted = mutes.has(other);
      out.push({
        at: rows[0].at,
        user,
        songs: songs.slice(0, 4).reverse().map((r) => this.inThread(uid, r, marks)),
        unseen: muted ? 0 : fresh,
        muted,
      });
    }
    return out.sort((a, b) => b.at - a.at).map(({ at, ...t }) => t);
  }

  /**
   * [uid] reports the words under song [id] that was sent to them.
   * [write]({ about, words }) keeps the report, once; false: it is full.
   * Throws not_found, too_many.
   */
  report(uid, id, write) {
    const n = Number.isSafeInteger(id) ? id : 0;
    const r = this.q.words.get(n, uid);
    if (!r) throw new Error("not_found");
    if (this.q.reported.get(uid, n)) return;
    if (!this.reporting.hit(uid, this.now())) throw new Error("too_many");
    if (write({ about: r.sender, words: r.note }) === false) throw new Error("too_many");
    this.q.report.run(uid, n, r.sender, "", this.now());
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
 * device are left out, as everywhere friends look. [idOf] (name, song) gives
 * the artist's id for their picture; the song it is found by is not told.
 */
export function topArtists(months, now, { days = 30, limit = 5, idOf = null } = {}) {
  const from = now - days * DAY;
  const by = new Map();
  for (const plays of Object.values(months || {})) {
    for (const e of plays) {
      if (e.del || e.imp || !e.a || e.at < from || !SONG.test(e.id) || !(e.f || e.s >= 30)) continue;
      const key = e.a.toLowerCase();
      const a = by.get(key) || { name: e.a, plays: 0, last: 0, song: e.id };
      a.plays++;
      a.last = Math.max(a.last, e.at);
      by.set(key, a);
    }
  }
  return [...by.values()].sort((a, b) => b.plays - a.plays || b.last - a.last).slice(0, limit).map(({ name, plays, song }) => {
    const id = idOf?.(name, song.slice(3)); // the catalogue's ids have no "yt_"
    return id ? { name, plays, id } : { name, plays };
  });
}

/** The months ("YYYY-MM") the last [days] days touch. */
export const monthsOf = (now, days = 30) => [...new Set([now - days * DAY, now].map((t) => new Date(t).toISOString().slice(0, 7)))];
