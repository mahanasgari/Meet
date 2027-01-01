// Friends (home only): both sides must agree. People are named by username
// here and in the app, never by uid; everything is stored by uid, so a
// changed username changes nothing here (the old one finds them for a while). What the other side is not told:
//  - declined: the sender keeps seeing "requested" (and can ask again after
//    30 days);
//  - blocked: the blocked person's request looks sent and never arrives;
//  - removed: they just no longer see each other.
import { DatabaseSync } from "node:sqlite";
import { createHash, randomInt } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { FriendPrivacy } from "./friend_privacy.js";
import { FriendSongs } from "./friend_songs.js";
import { RateLimiter } from "./invites.js";
import { Talks } from "./talks.js";

export const MAX_FRIENDS = 500;
const MAX_SENT = 100;
const MAX_BLOCKS = 1000;
const ASK_AGAIN_MS = 30 * 86_400_000;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
export const REPORT_REASONS = ["nudity", "violence", "impersonation", "other"];
export const FRIEND_CODE = /^[A-Za-z2-9]{8}$/;

export class Friends {
  /**
   * [accounts]: the AccountStore. [enabled](uid): the feature is open to that
   * account. [photos](uid): its album ({ main, mainAt, items }) or null.
   * [threads](uid): songs and messages are one thread for them, [on](key, uid):
   * that switch is on for the account (reactions, online).
   * [onNews]({ uid, kind, from }): for [uid] there is a "request" or an
   * "accepted" one, or something of theirs "changed" (went away).
   */
  constructor({ file, accounts, enabled = () => true, photos = () => null, threads = () => true, on = () => false, now = Date.now, lookups = 60, onNews = null }) {
    Object.assign(this, { accounts, enabled, photos, on, now, onNews });
    this.lookups = new RateLimiter(lookups, 3_600_000);
    this.reporting = new RateLimiter(20, 86_400_000);
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    // A commit waits for no disk sync (home's disk is slow, and everybody would
    // wait with it), nor for the nightly backup that reads the file. A power
    // cut can lose the last commits, never the file. What is deleted is
    // overwritten, see also erase().
    this.db.exec(`
      PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS friends (
        uid TEXT NOT NULL, friend TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, friend)) WITHOUT ROWID;
      -- shown: the sender still sees it (0 = taken back after a quiet decline).
      CREATE TABLE IF NOT EXISTS requests (
        sender TEXT NOT NULL, target TEXT NOT NULL, state TEXT NOT NULL, shown INTEGER NOT NULL DEFAULT 1,
        at INTEGER NOT NULL, PRIMARY KEY (sender, target)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS requests_target ON requests(target, state);
      CREATE TABLE IF NOT EXISTS blocks (
        uid TEXT NOT NULL, blocked TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, blocked)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS links (uid TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE);
      -- Each account's Mini, copied out of its synced data (up to 2 MB of JSON).
      CREATE TABLE IF NOT EXISTS faces (uid TEXT PRIMARY KEY, mini TEXT, at INTEGER NOT NULL);
      -- Public photos someone reported, until the operator decides.
      CREATE TABLE IF NOT EXISTS photo_reports (
        owner TEXT NOT NULL, photo TEXT NOT NULL, reporter TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (owner, photo, reporter)) WITHOUT ROWID;`);
    this.statements = new Map();
    this.songs = new FriendSongs({ friends: this, now, threads });
    this.privacy = new FriendPrivacy({ friends: this, now });
    this.talks = new Talks({ friends: this, now });
    this.erase(); // what a stopped server left in the -wal file
  }

  /**
   * After words were deleted: the -wal file, which still has the writes from
   * before, is worked into the database and emptied. Waits for nobody who
   * reads (then it is tried again). [later]: within a minute, once for many.
   */
  erase({ later = false } = {}) {
    const again = (ms) => (this.erasing ??= setTimeout(() => this.erase(), ms).unref());
    if (later) return void again(60_000);
    clearTimeout(this.erasing);
    this.erasing = null;
    if (!this.db.isOpen) return;
    this.db.exec("PRAGMA busy_timeout=0");
    try {
      if (this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy) again(2000);
    } finally {
      this.db.exec("PRAGMA busy_timeout=5000");
    }
  }

  /** A prepared statement on friends.db. */
  sql(text) {
    return this.#sql(text);
  }


  #sql(text) {
    let s = this.statements.get(text);
    if (!s) this.statements.set(text, (s = this.db.prepare(text)));
    return s;
  }
  #get = (text, ...a) => this.#sql(text).get(...a);
  #all = (text, ...a) => this.#sql(text).all(...a);
  #run = (text, ...a) => this.#sql(text).run(...a);

  /** [work] as one transaction. */
  together(work) {
    return this.#together(work);
  }

  #together(work) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = work();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  // --- Faces.

  /** The account's synced data was saved: keep its Mini. */
  saveFace(uid, data) {
    const a = data?.avatar;
    const mini = typeof a?.mini === "string" ? a.mini.slice(0, 120) : null;
    const at = Number.isFinite(a?.at) ? Math.trunc(a.at) : 0;
    const old = this.#get("SELECT mini, at FROM faces WHERE uid = ?", uid);
    if (old && old.mini === mini && old.at === at) return;
    this.#run("INSERT OR REPLACE INTO faces VALUES (?, ?, ?)", uid, mini, at);
  }

  #face(uid) {
    const f = this.#get("SELECT mini, at FROM faces WHERE uid = ?", uid);
    if (f) return f;
    this.saveFace(uid, this.accounts.getData(uid).data);
    return this.#get("SELECT mini, at FROM faces WHERE uid = ?", uid);
  }

  /**
   * What [uid]'s row shows to [viewer]: all photos for a friend, the public
   * ones for others, none across a block. Null: account gone.
   */
  #person(uid, { viewer = null, friend = false, at = null } = {}) {
    const username = this.accounts.usernameOf(uid);
    if (!username) return null;
    const face = this.#face(uid);
    const blocked = !friend && viewer && (this.#blocks(viewer, uid) || this.#blocks(uid, viewer));
    const album = viewer && !blocked ? this.photos(uid) : null;
    const open = (album?.items || []).filter((p) => p.visibility === "public").map((p) => p.id);
    const ids = friend ? (album?.items || []).map((p) => p.id) : open;
    // Their picture is private: others see the newest public photo instead.
    const main = ids.includes(album?.main) ? album.main : album?.main && ids.length ? ids.at(-1) : null;
    return {
      username,
      name: this.accounts.profile(username).displayName,
      mini: face.mini,
      // The picture is the photo or the Mini, whichever was chosen last.
      photo: main && album.mainAt > face.at ? main : null,
      photos: main ? [main, ...ids.filter((x) => x !== main)] : ids,
      public: open,
      plus: !blocked && this.accounts.access(uid).plan.id !== "free", // the ring around their picture
      at,
    };
  }

  // --- Reading.

  are(a, b) {
    return Boolean(this.#get("SELECT 1 FROM friends WHERE uid = ? AND friend = ?", a, b));
  }

  /** The uids of [uid]'s friends. */
  ids(uid) {
    return this.#all("SELECT friend AS id FROM friends WHERE uid = ?", uid).map((r) => r.id);
  }

  /** The uid behind [user] when they are [uid]'s friend, or null. */
  friendUid(uid, user) {
    const other = this.#uidOf(user);
    return other && this.are(uid, other) ? other : null;
  }

  /** What [viewer] is shown of [uid] (a friend's photos only to friends); null: account gone. */
  card(uid, viewer) {
    return this.#person(uid, { viewer, friend: uid !== viewer && this.are(uid, viewer) });
  }

  /** The uid behind the username [user], or null. */
  uidOf(user) {
    return this.#uidOf(user);
  }

  #blocks(a, b) {
    return Boolean(this.#get("SELECT 1 FROM blocks WHERE uid = ? AND blocked = ?", a, b));
  }

  /** One of them blocked the other. */
  apart(a, b) {
    return this.#blocks(a, b) || this.#blocks(b, a);
  }

  /** Requests waiting for [uid]'s answer (blocked senders left out). */
  #waiting(uid) {
    return this.#all(
      `SELECT sender AS id, at FROM requests r WHERE target = ? AND state = 'pending'
        AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.uid = r.target AND b.blocked = r.sender) ORDER BY at DESC`, uid);
  }

  waiting(uid) {
    return this.#waiting(uid).length;
  }

  /** The same requests, newest first: [{ id (their uid), at }]. */
  requestsFor(uid) {
    return this.#waiting(uid);
  }

  link(uid) {
    return this.#get("SELECT code FROM links WHERE uid = ?", uid)?.code || this.#newLink(uid);
  }

  #newLink(uid) {
    for (;;) {
      const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
      if (this.#get("SELECT 1 FROM links WHERE code = ?", code)) continue;
      this.#run("INSERT OR REPLACE INTO links VALUES (?, ?)", uid, code);
      return code;
    }
  }

  /** Whose friend link [code] is: { username, name }, or null. */
  owner(code) {
    const uid = this.#byCode(code);
    const p = uid && this.enabled(uid) ? this.#person(uid) : null;
    return p && { username: p.username, name: p.name };
  }

  /** The uid somebody is asked by: their username or friend link. */
  whom({ user, code } = {}) {
    return (code ? this.#byCode(String(code)) : this.#uidOf(user)) || null;
  }

  #byCode(code) {
    if (!FRIEND_CODE.test(code || "")) return null;
    return this.#get("SELECT uid FROM links WHERE code = ?", code.toUpperCase())?.uid || null;
  }

  list(uid) {
    const people = (rows, o) => rows.map((r) => this.#person(r.id, { ...o, viewer: uid, at: r.at })).filter(Boolean);
    return {
      max: MAX_FRIENDS,
      code: this.link(uid),
      // chosen: the account chose who sees what (friend_privacy.js) in a way
      // that needs its page to be seen and changed.
      shows: { ...this.songs.shows(uid), ...(this.privacy.chosen(uid) ? { chosen: true } : {}) },
      friends: people(this.#all("SELECT friend AS id, at FROM friends WHERE uid = ?", uid), { friend: true }),
      requests: people(this.#waiting(uid)),
      sent: people(this.#all("SELECT target AS id, at FROM requests WHERE sender = ? AND shown = 1 ORDER BY at DESC", uid)),
      blocked: people(this.#all("SELECT blocked AS id, at FROM blocks WHERE uid = ? ORDER BY at DESC", uid)),
    };
  }

  #relation(uid, other) {
    if (uid === other) return "self";
    if (this.are(uid, other)) return "friend";
    if (this.#blocks(uid, other)) return "blocked";
    if (this.#waiting(uid).some((r) => r.id === other)) return "asked_you";
    if (this.#get("SELECT 1 FROM requests WHERE sender = ? AND target = ? AND shown = 1", uid, other)) return "requested";
    return "none";
  }

  /** The person with exactly this [user] name or friend link [code]. */
  find(uid, { user, code }) {
    const other = this.#lookUp(uid, { user, code });
    const relation = this.#relation(uid, other);
    return { ...this.#person(other, { viewer: uid, friend: relation === "friend" }), relation };
  }

  #lookUp(uid, { user, code }) {
    if (!this.lookups.hit(uid, this.now())) throw new Error("too_many");
    const other = code ? this.#byCode(code) : this.#uidOf(user);
    if (!other || !this.accounts.usernameOf(other) || !this.enabled(other)) throw new Error("not_found");
    return other;
  }

  #uidOf(user) {
    const name = String(user || "").trim().replace(/^@/, "").toLowerCase();
    // Own names only: "constructor" is no account. A name changed lately
    // still finds its person (old links and lists keep working).
    if (!/^[a-z0-9_.]{1,40}$/.test(name)) return null;
    if (this.accounts.uidOf) return this.accounts.uidOf(name);
    return Object.hasOwn(this.accounts.data.users, name) ? this.accounts.data.users[name].uid : null;
  }

  /** The uid of [user] when [uid] may see their photo [id], or null. */
  photoOwner(uid, user, id) {
    const other = this.#uidOf(user);
    if (!other) return null;
    return this.#person(other, { viewer: uid, friend: this.are(uid, other) })?.photos.includes(id) ? other : null;
  }

  // --- Reported photos.

  /** True when it is the photo's first report (the operator is told once). */
  report(uid, { user, id, reason } = {}) {
    const owner = this.photoOwner(uid, user, String(id || ""));
    // Private photos are between friends: nobody else gets to look at them.
    if (!owner || owner === uid || !this.photos(owner).items.some((p) => p.id === id && p.visibility === "public")) throw new Error("not_found");
    if (!REPORT_REASONS.includes(reason)) throw new Error("bad_reason");
    if (!this.reporting.hit(uid, this.now())) throw new Error("too_many");
    const first = !this.#get("SELECT 1 FROM photo_reports WHERE owner = ? AND photo = ?", owner, id);
    this.#run("INSERT OR REPLACE INTO photo_reports VALUES (?, ?, ?, ?, ?)", owner, id, uid, reason, this.now());
    return first;
  }

  /** For the dashboard, most reported first; deleted photos drop out. */
  reported(limit = 30) {
    const rows = this.#all(`SELECT owner, photo, COUNT(*) AS n, GROUP_CONCAT(DISTINCT reason) AS reasons, MAX(at) AS at
      FROM photo_reports GROUP BY owner, photo ORDER BY n DESC, at DESC`);
    const out = [];
    for (const r of rows) {
      const username = this.accounts.usernameOf(r.owner);
      const p = username && this.photos(r.owner)?.items.find((x) => x.id === r.photo);
      if (!p) this.settle(r.owner, r.photo);
      else if (out.length < limit) out.push({ uid: r.owner, username, id: r.photo, visibility: p.visibility, reports: r.n, reasons: r.reasons.split(","), at: r.at });
    }
    return out;
  }

  isReported(owner, photo) {
    return Boolean(this.#get("SELECT 1 FROM photo_reports WHERE owner = ? AND photo = ?", owner, photo));
  }

  /** Decided: the photo was removed, or it is fine. */
  settle(owner, photo) {
    this.#run("DELETE FROM photo_reports WHERE owner = ? AND photo = ?", owner, photo);
  }

  /**
   * One word for each list of [uid]'s friends pages. The word is another one
   * when that list is: an app that knows the word of the list it has only
   * reads what changed. Made of what [uid]'s own answers show, so it tells
   * nothing more (not that somebody blocked, declined or opened quietly).
   */
  marks(uid) {
    const ids = (text, ...a) => this.#all(text, ...a).map((r) => r.id);
    const lists = {
      people: [
        ids("SELECT friend AS id FROM friends WHERE uid = ?", uid),
        this.#waiting(uid).map((r) => r.id),
        ids("SELECT target AS id FROM requests WHERE sender = ? AND shown = 1 ORDER BY target", uid),
        ids("SELECT blocked AS id FROM blocks WHERE uid = ?", uid),
      ],
      songs: [this.songs.q.listed.get(uid), this.songs.unseen(uid), this.talks.reactionMark(uid)],
    };
    return Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, createHash("sha256").update(JSON.stringify(v)).digest("base64url").slice(0, 12)]));
  }

  // --- Changing. Each returns the new list.

  act(uid, { action, user, code } = {}) {
    if (action === "reset_link") {
      this.#newLink(uid);
      return this.list(uid);
    }
    const work = { request: 1, accept: 1, decline: 1, cancel: 1, remove: 1, block: 1, unblock: 1 };
    if (!Object.hasOwn(work, action || "")) throw new Error("bad_action");
    const other = action === "request" ? this.#lookUp(uid, { user, code }) : this.#uidOf(user);
    if (!other) throw new Error("not_found");
    if (other === uid) throw new Error("yourself");
    const was = this.onNews && this.#between(uid, other);
    this.#together(() => this[`_${action}`](uid, other));
    if (action === "remove" || action === "block") this.erase();
    if (was) this.#tellNews(uid, other, was, this.#between(uid, other));
    return this.list(uid);
  }

  /** What each of the two sees of the other now (a blocked request is seen by nobody). */
  #between(uid, other) {
    const asks = (a, b) => Boolean(this.#get("SELECT 1 FROM requests WHERE sender = ? AND target = ? AND state = 'pending'", a, b)) && !this.#blocks(b, a);
    return { friends: this.are(uid, other), asked: asks(uid, other), asking: asks(other, uid) };
  }

  /** [uid] did something: only what [other] can see of it is news to them (never a decline or a block). */
  #tellNews(uid, other, was, is) {
    const tell = (to, kind, from) => {
      try {
        this.onNews({ uid: to, kind, from });
      } catch (e) {
        console.error("[friends] news:", e.message);
      }
    };
    if (was.friends !== is.friends || was.asking !== is.asking) tell(uid, "changed", other);
    if ((was.friends && !is.friends) || (was.asked && !is.asked)) tell(other, "changed", uid);
    if (!was.friends && is.friends) tell(other, "accepted", uid);
    if (!was.asked && is.asked) tell(other, "request", uid);
  }

  #befriend(a, b) {
    for (const x of [a, b]) {
      if (this.#get("SELECT COUNT(*) AS n FROM friends WHERE uid = ?", x).n >= MAX_FRIENDS) {
        throw new Error(x === a ? "list_full" : "their_list_full");
      }
    }
    for (const [x, y] of [[a, b], [b, a]]) {
      this.#run("INSERT OR IGNORE INTO friends VALUES (?, ?, ?)", x, y, this.now());
      this.#run("DELETE FROM requests WHERE sender = ? AND target = ?", x, y);
    }
  }

  _request(uid, other) {
    if (this.are(uid, other)) return;
    if (this.#blocks(uid, other)) throw new Error("you_blocked");
    // They asked first (even if it was declined then): both want it now.
    const theirs = this.#get("SELECT 1 FROM requests WHERE sender = ? AND target = ? AND shown = 1", other, uid);
    if (theirs && !this.#blocks(other, uid)) {
      this.#befriend(uid, other);
      return;
    }
    const mine = this.#get("SELECT state, shown, at FROM requests WHERE sender = ? AND target = ?", uid, other);
    if (mine?.state === "pending") return;
    if (!mine?.shown && this.#get("SELECT COUNT(*) AS n FROM requests WHERE sender = ? AND shown = 1", uid).n >= MAX_SENT) {
      throw new Error("too_many_sent");
    }
    if (mine && this.now() - mine.at < ASK_AGAIN_MS) {
      this.#run("UPDATE requests SET shown = 1 WHERE sender = ? AND target = ?", uid, other);
      return;
    }
    this.#run("INSERT OR REPLACE INTO requests VALUES (?, ?, 'pending', 1, ?)", uid, other, this.now());
  }

  _accept(uid, other) {
    if (this.are(uid, other)) return;
    if (!this.#waiting(uid).some((r) => r.id === other)) throw new Error("no_request");
    this.#befriend(uid, other);
  }

  _decline(uid, other) {
    this.#run("UPDATE requests SET state = 'declined', at = ? WHERE sender = ? AND target = ? AND state = 'pending'", this.now(), other, uid);
  }

  _cancel(uid, other) {
    this.#run("DELETE FROM requests WHERE sender = ? AND target = ? AND state = 'pending'", uid, other);
    this.#run("UPDATE requests SET shown = 0 WHERE sender = ? AND target = ?", uid, other);
  }

  _remove(uid, other) {
    for (const [a, b] of [[uid, other], [other, uid]]) {
      this.#run("DELETE FROM friends WHERE uid = ? AND friend = ?", a, b);
      this.#run("DELETE FROM songs WHERE sender = ? AND target = ?", a, b);
      this.#run("DELETE FROM mutes WHERE uid = ? AND other = ?", a, b);
    }
    this.privacy.part(uid, other);
  }

  _block(uid, other) {
    if (this.#get("SELECT COUNT(*) AS n FROM blocks WHERE uid = ?", uid).n >= MAX_BLOCKS) throw new Error("list_full");
    this._remove(uid, other);
    this.#run("DELETE FROM requests WHERE sender = ? AND target = ?", uid, other);
    this.#run("INSERT OR IGNORE INTO blocks VALUES (?, ?, ?)", uid, other, this.now());
  }

  /** What they asked while blocked is dropped, not delivered late. */
  _unblock(uid, other) {
    this.#run("DELETE FROM blocks WHERE uid = ? AND blocked = ?", uid, other);
    this.#run("DELETE FROM requests WHERE sender = ? AND target = ?", other, uid);
  }

  /** The account was deleted. */
  removeAll(uid) {
    this.#together(() => {
      this.#run("DELETE FROM friends WHERE uid = ? OR friend = ?", uid, uid);
      this.#run("DELETE FROM requests WHERE sender = ? OR target = ?", uid, uid);
      this.#run("DELETE FROM blocks WHERE uid = ? OR blocked = ?", uid, uid);
      this.#run("DELETE FROM photo_reports WHERE owner = ? OR reporter = ?", uid, uid);
      this.#run("DELETE FROM links WHERE uid = ?", uid);
      this.#run("DELETE FROM faces WHERE uid = ?", uid);
      this.#run("DELETE FROM songs WHERE sender = ? OR target = ?", uid, uid);
      this.#run("DELETE FROM shows WHERE uid = ?", uid);
      this.#run("DELETE FROM mutes WHERE uid = ? OR other = ?", uid, uid);
      this.#run("DELETE FROM sent_marks WHERE uid = ?", uid);
      this.#run("DELETE FROM word_reports WHERE uid = ? OR about = ?", uid, uid);
      this.privacy.removeAll(uid);
      this.talks.removeAll(uid);
    });
    this.erase();
  }
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The page a friend link opens without the app; [who] null: a dead link. */
export function renderFriendPage(who, { base, code }) {
  const name = esc(who?.name || who?.username);
  const title = who ? `Add ${name} on MiniPlayer` : "This friend link no longer works";
  const c = esc(code);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${title}</title>
<meta property="og:title" content="${title}">
<meta property="og:description" content="${who ? `@${esc(who.username)} · Open the link in the app to send a friend request` : "Ask for a new one."}">
<meta property="og:url" content="${esc(base)}/f/${c}">
<meta name="robots" content="noindex"><meta name="theme-color" content="#0b0b0d">
<link rel="icon" href="/favicon.png">
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0b0d; color: #f4f4f6;
    font: 16px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Vazirmatn, Tahoma, sans-serif; text-align: center; }
  main { padding: 24px; max-width: 360px; }
  .face { width: 112px; height: 112px; margin: 0 auto 18px; border-radius: 50%; background: #ff2d55; color: #fff;
    display: grid; place-items: center; font-size: 46px; font-weight: 600; }
  h1 { margin: 0 0 4px; font-size: 24px; line-height: 1.25; unicode-bidi: plaintext; overflow-wrap: anywhere; }
  p { margin: 0; color: #a0a0a8; }
  a.open { display: inline-block; margin: 26px 0 18px; padding: 13px 28px; border-radius: 999px; background: #ff2d55;
    color: #fff; text-decoration: none; font-weight: 600; }
</style></head>
<body><main>
${who ? `<div class="face" aria-hidden="true">${esc([...(who.name || who.username)][0].toUpperCase())}</div>
<h1>${name}</h1><p>@${esc(who.username)}</p>
<a class="open" id="open" href="miniplayer://f/${c}">Add as a friend</a>
<p id="note">Opens the MiniPlayer app.</p>
<script>
  var open = document.getElementById('open'), ua = navigator.userAgent;
  if (/Android/i.test(ua)) open.href = 'intent://f/${c}#Intent;scheme=miniplayer;package=com.miniplayer.mini_player;end';
  // No app there: the web app reads the code from its address.
  else if (/iPhone|iPad|iPod/.test(ua)) {
    open.href = '/?f=${c}';
    document.getElementById('note').textContent = 'Opens MiniPlayer in the browser.';
  }
</script>` : `<h1>${title}</h1><p>Ask your friend for a new one.</p>`}
</main></body></html>`;
}
