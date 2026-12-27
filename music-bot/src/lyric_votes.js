// Who may change a song's shared lyrics (home catalog).
//
//   - An empty place is filled by the first good find.
//   - Plain lyrics nobody chose give way to timed ones with the same words.
//   - Everything else needs VOTES different accounts: a listener's own choice
//     of a source ("pick") and "Wrong lyrics" count for them (their app keeps
//     it) and as one vote each. The shared copy changes when enough agree.
//   - Lyrics with an accepted timing fix, or decided on the dashboard
//     (lyrics.timing_at is set for both), change only on the dashboard or by
//     another accepted fix.
//   - The version before each change is kept, so the dashboard can undo it.
//
// Both tables live only in this server's catalog (LOCAL_TABLES in
// catalog_sync.js). They hold the account id and nothing else about a person,
// for KEEP_WHO_DAYS.
import { createHash } from "node:crypto";
import { cleanLyrics, lyricsSig } from "./catalog.js";

export const VOTES = 3;
/** New picks and "Wrong lyrics" of one account in 24 hours (more are ignored). */
export const VOTES_PER_DAY = 30;
/** Automatic finds of one account taken in 24 hours. */
export const FINDS_PER_DAY = 300;
export const KEEP_WHO_DAYS = 90;
/** Versions kept per song. */
const KEEP_VERSIONS = 5;
const VOTE_BODY_MAX = 100_000;
const SAME_WORDS = 0.7;
const DAY = 864e5;

const parse = (s, d = null) => {
  try {
    return s == null ? d : JSON.parse(s);
  } catch {
    return d;
  }
};

/** Identity of lyrics with their timings: two people sent the very same ones. */
export function exactSig(text) {
  const { source, sync, lines } = JSON.parse(text);
  return createHash("sha1").update(JSON.stringify([source, sync, lines])).digest("hex").slice(0, 20);
}

const isTimed = (body) => body?.sync === "line" || body?.sync === "word";

function wordCounts(body) {
  const m = new Map();
  for (const l of body.lines) {
    for (const w of String(l.x ?? l.text ?? "").normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) || []) m.set(w, (m.get(w) || 0) + 1);
  }
  return m;
}

/** Are these the same words, however they are split into lines (small differences aside)? */
export function sameWords(a, b) {
  const x = wordCounts(a);
  const y = wordCounts(b);
  const size = (m) => [...m.values()].reduce((n, c) => n + c, 0);
  const most = Math.max(size(x), size(y));
  if (!most) return false;
  let both = 0;
  for (const [w, n] of x) both += Math.min(n, y.get(w) || 0);
  return both / most >= SAME_WORDS;
}

export class LyricVotes {
  constructor(catalog) {
    this.db = catalog.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS lyric_votes (video_id TEXT NOT NULL, uid TEXT NOT NULL, kind TEXT NOT NULL,
        sig TEXT NOT NULL, exact TEXT, body TEXT, at INTEGER NOT NULL, PRIMARY KEY (video_id, uid, kind));
      CREATE INDEX IF NOT EXISTS lyric_votes_user ON lyric_votes(uid, at);
      CREATE INDEX IF NOT EXISTS lyric_votes_at ON lyric_votes(at);
      CREATE TABLE IF NOT EXISTS lyric_history (id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT NOT NULL, at INTEGER NOT NULL, how TEXT NOT NULL,
        uid TEXT, voters INTEGER, body TEXT, sig TEXT, picked INTEGER, timing_at INTEGER, timing_req INTEGER, undone INTEGER);
      CREATE INDEX IF NOT EXISTS lyric_history_song ON lyric_history(video_id, at);
      CREATE INDEX IF NOT EXISTS lyric_history_user ON lyric_history(uid, at);
      CREATE INDEX IF NOT EXISTS lyric_history_at ON lyric_history(at);`);
  }

  #row(videoId) {
    return this.db.prepare("SELECT body, sig, picked, rejected_json, timing_at, timing_req FROM lyrics WHERE video_id=?").get(videoId) || null;
  }

  #tx(fn) {
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /** Writes the shared copy. [timingAt]: set for the dashboard's decisions, so every device takes them. */
  #write(videoId, text, { picked, timingAt = null, timingReq = null }, now) {
    this.db.prepare(`INSERT INTO lyrics(video_id, body, sig, picked, updated_at, timing_at, timing_req) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(video_id) DO UPDATE SET body=excluded.body, sig=excluded.sig, picked=excluded.picked,
        updated_at=excluded.updated_at, timing_at=excluded.timing_at, timing_req=excluded.timing_req`)
      .run(videoId, text, lyricsSig(text), picked ? 1 : 0, now, timingAt, timingReq);
  }

  /** Notes a change and the version before it ([cur]; none: only who filled an empty place). */
  #note(videoId, how, cur, { uid = null, voters = null } = {}, now) {
    this.db.prepare(`INSERT INTO lyric_history(video_id, at, how, uid, voters, body, sig, picked, timing_at, timing_req)
      VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(videoId, now, how, uid, voters, cur?.body ?? null, cur?.sig ?? null, cur?.picked ?? null, cur?.timing_at ?? null, cur?.timing_req ?? null);
    if (cur?.body) {
      this.db.prepare(`DELETE FROM lyric_history WHERE video_id=? AND body IS NOT NULL AND id NOT IN
        (SELECT id FROM lyric_history WHERE video_id=? AND body IS NOT NULL ORDER BY id DESC LIMIT ?)`).run(videoId, videoId, KEEP_VERSIONS);
    }
  }

  /** Keeps [uid]'s vote (one per song and kind). False when it is over the day's number. */
  #vote(videoId, uid, kind, { sig, exact = null, text = null }, now) {
    const old = this.db.prepare("SELECT sig, exact FROM lyric_votes WHERE video_id=? AND uid=? AND kind=?").get(videoId, uid, kind);
    if (old && old.sig === sig && old.exact === exact) return true; // sent again (older apps do at each start)
    if (kind === "found" ? !this.#findsLeft(uid, now) : !this.#votesLeft(uid, now)) return false;
    this.db.prepare(`INSERT INTO lyric_votes(video_id, uid, kind, sig, exact, body, at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(video_id, uid, kind) DO UPDATE SET sig=excluded.sig, exact=excluded.exact, body=excluded.body, at=excluded.at`)
      .run(videoId, uid, kind, sig, exact, text && text.length <= VOTE_BODY_MAX ? text : null, now);
    return true;
  }

  #votesLeft(uid, now) {
    return this.db.prepare("SELECT COUNT(*) n FROM lyric_votes WHERE uid=? AND at>? AND kind!='found'").get(uid, now - DAY).n < VOTES_PER_DAY;
  }

  #findsLeft(uid, now) {
    const n = this.db.prepare("SELECT COUNT(*) n FROM lyric_votes WHERE uid=? AND at>? AND kind='found'").get(uid, now - DAY).n
      + this.db.prepare("SELECT COUNT(*) n FROM lyric_history WHERE uid=? AND at>?").get(uid, now - DAY).n;
    return n < FINDS_PER_DAY;
  }

  /** Is this the sender's own timing fix that waits on the dashboard (or was turned down)? */
  #ownFix(videoId, uid, sig) {
    return Boolean(uid && this.db.prepare("SELECT 1 FROM lyric_timing WHERE video_id=? AND uid=? AND sig=? AND status IN ('pending','rejected') LIMIT 1").get(videoId, uid, sig));
  }

  /**
   * [uid]'s app sends lyrics for a song: an automatic find, or ([picked]) the
   * source they chose. True when they are the shared copy now. Without [uid]
   * (a server of an earlier version passed it on) only an empty place is filled.
   */
  put(videoId, body, { picked = false, uid = null } = {}, now = Date.now()) {
    const text = cleanLyrics(body);
    if (!text) return false;
    const sig = lyricsSig(text);
    return this.#tx(() => {
      const cur = this.#row(videoId);
      if (parse(cur?.rejected_json, []).includes(sig) || this.#ownFix(videoId, uid, sig)) return false;
      if (!cur?.body) {
        if (uid && !this.#findsLeft(uid, now)) return false;
        this.#write(videoId, text, { picked: false }, now);
        this.#note(videoId, "found", null, { uid }, now);
        if (uid && picked) this.#vote(videoId, uid, "pick", { sig, exact: exactSig(text) }, now);
        return true;
      }
      if (!uid) return false;
      const sent = JSON.parse(text);
      const shared = parse(cur.body);
      const upgrade = !picked && !cur.picked && isTimed(sent) && shared && !isTimed(shared);
      if (!picked && !upgrade) return false;
      if (upgrade && !cur.timing_at && sameWords(sent, shared)) {
        if (!this.#findsLeft(uid, now)) return false;
        this.#write(videoId, text, { picked: false }, now);
        this.#note(videoId, "timed", cur, { uid }, now);
        return true;
      }
      const exact = exactSig(text);
      if (!this.#vote(videoId, uid, picked ? "pick" : "found", { sig, exact, text }, now)) return false;
      if (picked) this.db.prepare("DELETE FROM lyric_votes WHERE video_id=? AND uid=? AND kind='wrong' AND sig=?").run(videoId, uid, sig);
      if (cur.timing_at || exact === exactSig(cur.body)) return false;
      const voters = this.#agreeing(videoId, exact, now);
      if (voters < VOTES) return false;
      this.#write(videoId, text, { picked: true }, now);
      this.#note(videoId, "picked", cur, { voters }, now);
      return true;
    });
  }

  #agreeing(videoId, exact, now) {
    return this.db.prepare("SELECT COUNT(DISTINCT uid) n FROM lyric_votes WHERE video_id=? AND exact=? AND kind IN ('pick','found') AND at>?")
      .get(videoId, exact, now - KEEP_WHO_DAYS * DAY).n;
  }

  /**
   * "Wrong lyrics" from [uid] about [lyrics] (none given: the shared copy).
   * True when enough listeners said so and nobody gets them any more.
   */
  wrong(videoId, lyrics, uid, now = Date.now()) {
    if (!uid) return false;
    const text = lyrics ? cleanLyrics(lyrics) : null;
    return this.#tx(() => {
      const cur = this.#row(videoId);
      const sig = text ? lyricsSig(text) : cur?.sig;
      if (!sig || parse(cur?.rejected_json, []).includes(sig)) return false;
      if (!this.#vote(videoId, uid, "wrong", { sig }, now)) return false;
      this.db.prepare("DELETE FROM lyric_votes WHERE video_id=? AND uid=? AND kind!='wrong' AND sig=?").run(videoId, uid, sig);
      if (cur?.timing_at && cur.sig === sig) return false; // the dashboard decides
      const voters = this.db.prepare("SELECT COUNT(DISTINCT uid) n FROM lyric_votes WHERE video_id=? AND sig=? AND kind='wrong' AND at>?").get(videoId, sig, now - KEEP_WHO_DAYS * DAY).n;
      if (voters < VOTES) return false;
      this.#ban(videoId, sig, cur, { how: "wrong", voters }, now);
      return true;
    });
  }

  /** Never [sig] again for the song; the shared copy goes when it is that. */
  #ban(videoId, sig, cur, { how, voters = null }, now) {
    const rejected = JSON.stringify([...new Set([...parse(cur?.rejected_json, []), sig])].slice(-20));
    if (!cur) this.db.prepare("INSERT INTO lyrics(video_id, rejected_json, updated_at) VALUES(?,?,?)").run(videoId, rejected, now);
    else if (cur.sig === sig) {
      if (cur.body) this.#note(videoId, how, cur, { voters }, now);
      this.db.prepare("UPDATE lyrics SET body=NULL, sig=NULL, picked=0, timing_at=NULL, timing_req=NULL, rejected_json=?, updated_at=? WHERE video_id=?").run(rejected, now, videoId);
    } else this.db.prepare("UPDATE lyrics SET rejected_json=? WHERE video_id=?").run(rejected, videoId);
  }

  // --- The dashboard -------------------------------------------------------

  /** Removes the shared copy for everyone (or bans [lyrics] of the song). */
  remove(videoId, lyrics = null, now = Date.now()) {
    const text = lyrics ? cleanLyrics(lyrics) : null;
    return this.#tx(() => {
      const cur = this.#row(videoId);
      const sig = text ? lyricsSig(text) : cur?.sig;
      if (!sig) return false;
      this.#ban(videoId, sig, cur, { how: "removed" }, now);
      this.db.prepare("DELETE FROM lyric_votes WHERE video_id=? AND sig=?").run(videoId, sig);
      return true;
    });
  }

  /** The shared copy is right: the votes about the song go, and only the dashboard changes it from now on. */
  keep(videoId, now = Date.now()) {
    return this.#tx(() => {
      if (!this.#row(videoId)?.body) return false;
      this.db.prepare("UPDATE lyrics SET timing_at=COALESCE(timing_at, ?) WHERE video_id=?").run(now, videoId);
      this.db.prepare("DELETE FROM lyric_votes WHERE video_id=?").run(videoId);
      return true;
    });
  }

  /** Gives everyone the lyrics some listeners chose ([exact]: which ones). */
  use(videoId, exact, now = Date.now()) {
    return this.#tx(() => {
      const v = this.db.prepare("SELECT sig, body FROM lyric_votes WHERE video_id=? AND exact=? AND body IS NOT NULL LIMIT 1").get(videoId, exact);
      if (!v) return false;
      const cur = this.#row(videoId);
      this.#decide(videoId, v.body, v.sig, cur, "chosen", now);
      return true;
    });
  }

  /** Puts back the version before change [id]. */
  undo(id, now = Date.now()) {
    return this.#tx(() => {
      const h = this.db.prepare("SELECT * FROM lyric_history WHERE id=? AND body IS NOT NULL AND undone IS NULL").get(id);
      if (!h) return false;
      this.#decide(h.video_id, h.body, h.sig, this.#row(h.video_id), "undone", now, h.timing_req);
      this.db.prepare("UPDATE lyric_history SET undone=? WHERE id=?").run(now, id);
      return true;
    });
  }

  #decide(videoId, text, sig, cur, how, now, timingReq = null) {
    if (cur?.body) this.#note(videoId, how, cur, {}, now);
    this.#write(videoId, text, { picked: true, timingAt: now, timingReq }, now);
    const rejected = parse(cur?.rejected_json, []).filter((s) => s !== sig);
    this.db.prepare("UPDATE lyrics SET rejected_json=? WHERE video_id=?").run(rejected.length ? JSON.stringify(rejected) : null, videoId);
    this.db.prepare("DELETE FROM lyric_votes WHERE video_id=?").run(videoId);
  }

  /** What changed lately (newest first), each with the version before it. */
  changes({ limit = 100 } = {}) {
    return this.db.prepare(`SELECT h.*, t.title FROM lyric_history h LEFT JOIN tracks t ON t.video_id=h.video_id
      WHERE h.body IS NOT NULL ORDER BY h.at DESC, h.id DESC LIMIT ?`).all(limit).map((h) => ({
      id: h.id, videoId: h.video_id, title: h.title, at: h.at, how: h.how, uid: h.uid, voters: h.voters, undone: h.undone,
      before: parse(h.body), now: parse(this.#row(h.video_id)?.body),
    }));
  }

  /** Songs with votes that did not change the shared copy (yet). */
  open({ limit = 100 } = {}) {
    const songs = this.db.prepare("SELECT video_id, MAX(at) at FROM lyric_votes GROUP BY video_id ORDER BY at DESC LIMIT ?").all(limit);
    return songs.flatMap(({ video_id: videoId, at }) => {
      const cur = this.#row(videoId);
      const shared = parse(cur?.body);
      const now = cur?.body ? exactSig(cur.body) : null;
      const rows = this.db.prepare("SELECT * FROM lyric_votes WHERE video_id=? ORDER BY at").all(videoId);
      const wrong = rows.filter((r) => r.kind === "wrong" && r.sig === cur?.sig);
      const picks = new Map();
      for (const r of rows) {
        if (r.kind === "wrong" || r.exact === now) continue;
        const p = picks.get(r.exact) || { exact: r.exact, uids: new Set(), lyrics: null };
        p.uids.add(r.uid);
        p.lyrics ||= parse(r.body);
        picks.set(r.exact, p);
      }
      if (!wrong.length && !picks.size) return [];
      return [{
        videoId, at, title: this.db.prepare("SELECT title FROM tracks WHERE video_id=?").get(videoId)?.title || null, shared,
        locked: Boolean(cur?.timing_at), wrong: wrong.map((r) => r.uid),
        picks: [...picks.values()].map((p) => ({ exact: p.exact, uids: [...p.uids], lyrics: p.lyrics })),
      }];
    });
  }

  // --- How long ------------------------------------------------------------

  /** Votes and who made a change go after KEEP_WHO_DAYS; the kept versions stay. */
  prune(now = Date.now()) {
    const old = now - KEEP_WHO_DAYS * DAY;
    this.db.prepare("DELETE FROM lyric_votes WHERE at<=?").run(old);
    this.db.prepare("DELETE FROM lyric_history WHERE at<=? AND body IS NULL").run(old);
    this.db.prepare("UPDATE lyric_history SET uid=NULL WHERE at<=? AND uid IS NOT NULL").run(old);
  }

  /** A deleted account: nothing here names it any more. */
  forget(uid) {
    this.db.prepare("DELETE FROM lyric_votes WHERE uid=?").run(uid);
    this.db.prepare("UPDATE lyric_history SET uid=NULL WHERE uid=?").run(uid);
  }
}
