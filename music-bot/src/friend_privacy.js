// Who sees what (home only, in friends.db): a private list of close friends,
// an audience for each thing an account shows ("all", "close", "off"), and
// "private for an hour".
//
// Everything is filtered here, when it is read: an app never gets what its
// account may not see. The list of close friends is only ever read by its
// owner, and nothing tells anyone that they are or aren't on it.
import { RateLimiter } from "./invites.js";
import { topArtists } from "./friend_songs.js";

const DAY = 86_400_000;
export const PRIVATE_MS = 3_600_000;
const MAX_TIMES = 1000;
/** As long as anything made of the history looks back. */
const TIMES_KEPT_MS = 190 * DAY;
const AUDIENCES = ["all", "close", "off"];
/** What each thing is until its owner chooses (artists: their old switch). */
const USUAL = { now: "all", artists: "off", playlists: "all" };
/**
 * Being online, and that a message was read: off until they are asked and say
 * yes, and always both ways, see mutual(). With the switch "online_status".
 */
const BOTH_WAYS = ["online", "seen"];
const TIME_ID = /^[a-z0-9]{6,24}$/;

export class FriendPrivacy {
  /** [friends]: the Friends store (its database, accounts and friendships). */
  constructor({ friends, now = Date.now, changes = 100 }) {
    Object.assign(this, { friends, now, db: friends.db });
    this.changing = new RateLimiter(changes, 3_600_000);
    // Past that, a change that shows less is still taken.
    this.closing = new RateLimiter(1000, 3_600_000);
    this.reading = new RateLimiter(20, 60_000);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS close (uid TEXT NOT NULL, friend TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, friend)) WITHOUT ROWID;
      -- since: when it was last turned on, wide: when it was last opened to
      -- all friends.
      CREATE TABLE IF NOT EXISTS audiences (
        uid TEXT NOT NULL, what TEXT NOT NULL, who TEXT NOT NULL, since INTEGER NOT NULL, wide INTEGER NOT NULL,
        PRIMARY KEY (uid, what)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS private_times (
        uid TEXT NOT NULL, id TEXT NOT NULL, start INTEGER NOT NULL, stop INTEGER NOT NULL, PRIMARY KEY (uid, id)) WITHOUT ROWID;`);
  }

  #sql(text) {
    return this.friends.sql(text);
  }

  // --- Choices.

  #row(uid, what) {
    return this.#sql("SELECT who, since, wide FROM audiences WHERE uid = ? AND what = ?").get(uid, what);
  }

  /** Who sees [what] of [uid]: "all", "close" or "off". */
  choice(uid, what) {
    const row = this.#row(uid, what);
    if (what !== "artists") return row?.who ?? USUAL[what] ?? "off";
    // Apps from before the choice turn top artists on and off.
    if (!this.friends.songs.shows(uid).artists) return "off";
    return row && row.who !== "off" ? row.who : "all";
  }

  #closeAt(uid, friend) {
    return this.#sql("SELECT at FROM close WHERE uid = ? AND friend = ?").get(uid, friend)?.at ?? null;
  }

  isClose(uid, friend) {
    return this.#closeAt(uid, friend) !== null;
  }

  /** A choice is stored that an app without this page couldn't show. */
  chosen(uid) {
    return this.choice(uid, "now") !== "all" || this.choice(uid, "playlists") !== "all" || this.choice(uid, "artists") === "close" ||
      (this.friends.on("online_status", uid) && BOTH_WAYS.some((w) => this.choice(uid, w) !== "off"));
  }

  /** How long [uid] stays private (ms; 0: not private). */
  privateLeft(uid) {
    const t = this.now();
    const r = this.#sql("SELECT MAX(stop) AS stop FROM private_times WHERE uid = ? AND start <= ? AND stop > ?").get(uid, t, t);
    return r?.stop ? r.stop - t : 0;
  }

  /** May [viewer] see [what] of [owner] now? */
  sees(owner, viewer, what) {
    if (!this.friends.are(owner, viewer) || this.privateLeft(owner)) return false;
    const who = this.choice(owner, what);
    return who === "all" || (who === "close" && this.isClose(owner, viewer));
  }

  /**
   * Does [uid] show [other] at this moment that they are "online", or have
   * "seen" something? Not to somebody they muted.
   */
  shows(uid, other, what) {
    return this.friends.on("online_status", uid) && this.friends.enabled(uid) && this.sees(uid, other, what) && !this.friends.songs.mutes(uid).has(other);
  }

  /** Those of [ids] with whom [uid] shares [what] now, both ways: who doesn't show it isn't shown it. */
  mutual(uid, ids, what) {
    const who = this.choice(uid, what);
    if (who === "off" || !this.friends.on("online_status", uid) || !this.friends.enabled(uid) || this.privateLeft(uid)) return [];
    const mutes = this.friends.songs.mutes(uid);
    return ids.filter((id) => !mutes.has(id) && (who === "all" || this.isClose(uid, id)) && this.shows(id, uid, what));
  }

  /** The question about [BOTH_WAYS] waits for an answer (any choice is one). */
  toAsk(uid) {
    return this.friends.on("online_status", uid) && !BOTH_WAYS.some((w) => this.#row(uid, w));
  }

  /** When the last private time ended (0: never). */
  #lastPrivate(uid) {
    return this.#sql("SELECT MAX(stop) AS stop FROM private_times WHERE uid = ? AND start <= ?").get(uid, this.now())?.stop ?? 0;
  }

  /** [uid]'s private times in order, none touching another. */
  #times(uid) {
    const times = [];
    for (const p of this.#sql("SELECT start, stop FROM private_times WHERE uid = ? ORDER BY start").all(uid)) {
      const last = times.at(-1);
      if (last && p.start <= last.stop) last.stop = Math.max(last.stop, p.stop);
      else times.push({ ...p });
    }
    return times;
  }

  /** (from, to) => was any of it private? */
  #privateIn(uid) {
    const times = this.#times(uid);
    return (from, to = from) => {
      let [lo, hi] = [0, times.length]; // the first one that ends after [from]
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid].stop > from) hi = mid;
        else lo = mid + 1;
      }
      return lo < times.length && times[lo].start <= to;
    };
  }

  /**
   * The plays of [months] that friends may be told of: not heard in a private
   * time, nor marked by the app that played them (e.p; its clock may be wrong).
   */
  openPlays(uid, months) {
    const hidden = this.#privateIn(uid);
    const open = (e) => !e.p && !hidden(e.at, e.at + (e.s || 0) * 1000);
    return Object.fromEntries(Object.entries(months || {}).map(([m, plays]) => [m, plays.filter(open)]));
  }

  // --- What the owner reads and changes.

  #names(uid, table) {
    return this.#sql(`SELECT c.friend AS id FROM ${table} c JOIN friends f ON f.uid = c.uid AND f.friend = c.friend WHERE c.uid = ?`)
      .all(uid)
      .map((r) => this.friends.accounts.usernameOf(r.id))
      .filter(Boolean);
  }

  get(uid) {
    const on = this.friends.on("online_status", uid);
    return {
      close: this.#names(uid, "close"),
      audience: Object.fromEntries([...Object.keys(USUAL), ...(on ? BOTH_WAYS : [])].map((w) => [w, this.choice(uid, w)])),
      privateMs: this.privateLeft(uid),
      chosen: this.chosen(uid),
      ...(on ? { ask: this.toAsk(uid) } : {}),
    };
  }

  /**
   * One or more changes, each on its own, so two devices never overwrite each
   * other: { close: { user: bool }, audience: { what:
   * who }, private: [{ id, agoMs, ms }], endPrivate: true, endAgoMs }. Times
   * are told as "so long ago", so a wrong clock on a device changes nothing.
   * Throws too_many; what shows less was done all the same.
   */
  change(uid, body) {
    const b = body && typeof body === "object" ? body : {};
    const full = !this.changing.hit(uid, this.now());
    if (full && !this.closing.hit(uid, this.now())) throw new Error("too_many");
    this.friends.together(() => this.#change(uid, b, full));
    if (full) throw new Error("too_many");
    return this.get(uid);
  }

  #change(uid, b, lessOnly) {
    const t = this.now();
    const pairs = (o) => (o && typeof o === "object" && !Array.isArray(o) ? Object.entries(o).slice(0, 500) : []);
    for (const [user, on] of pairs(b.close)) {
      const other = this.friends.friendUid(uid, user);
      if (!other) continue; // not a friend (any more)
      if (on === false) this.#sql("DELETE FROM close WHERE uid = ? AND friend = ?").run(uid, other);
      else if (on === true && !lessOnly) this.#sql("INSERT OR IGNORE INTO close VALUES (?, ?, ?)").run(uid, other, t);
    }
    for (const [what, who] of pairs(b.audience)) {
      if (!AUDIENCES.includes(who)) continue;
      if (!Object.hasOwn(USUAL, what) && !(BOTH_WAYS.includes(what) && this.friends.on("online_status", uid))) continue;
      if (lessOnly && AUDIENCES.indexOf(who) <= AUDIENCES.indexOf(this.choice(uid, what))) continue;
      this.#choose(uid, what, who);
    }
    // Ended on a device that told it late: what began after that goes on.
    if (b.endPrivate === true) {
      const ended = t - Math.max(0, Number(b.endAgoMs) || 0);
      this.#sql("UPDATE private_times SET stop = ? WHERE uid = ? AND stop > ? AND start <= ?").run(t, uid, t, ended);
    }
    for (const p of Array.isArray(b.private) ? b.private.slice(0, 50) : []) {
      // Below 0: that device's clock was put back meanwhile.
      const ago = Math.max(0, Number(p?.agoMs));
      const ms = Number(p?.ms);
      if (!TIME_ID.test(p?.id || "") || !(ago <= TIMES_KEPT_MS) || !(ms >= 0)) continue;
      const start = Math.round(t - ago);
      this.#sql(`INSERT INTO private_times VALUES (?, ?, ?, ?)
        ON CONFLICT(uid, id) DO UPDATE SET stop = MIN(stop, excluded.stop)`).run(uid, p.id, start, start + Math.min(Math.round(ms), PRIVATE_MS));
    }
    this.#sql("DELETE FROM private_times WHERE uid = ? AND stop < ?").run(uid, t - TIMES_KEPT_MS);
    // Too many: the two oldest become one, and the time between is private too.
    const times = this.#sql("SELECT id, start, stop FROM private_times WHERE uid = ? ORDER BY start, id").all(uid);
    for (let n = times.length - MAX_TIMES; n > 0; n--) {
      const [a, next] = [times.shift(), times[0]];
      Object.assign(next, { start: a.start, stop: Math.max(a.stop, next.stop) });
      this.#sql("DELETE FROM private_times WHERE uid = ? AND id = ?").run(uid, a.id);
      this.#sql("UPDATE private_times SET start = ?, stop = ? WHERE uid = ? AND id = ?").run(next.start, next.stop, uid, next.id);
    }
  }

  #choose(uid, what, who) {
    const before = this.choice(uid, what);
    const row = this.#row(uid, what);
    const t = this.now();
    const since = before === "off" ? t : row?.since ?? 0;
    const wide = who === "all" && before !== "all" ? t : row?.wide ?? 0;
    this.#sql("INSERT OR REPLACE INTO audiences VALUES (?, ?, ?, ?, ?)").run(uid, what, who, since, wide);
    if (what === "artists") this.friends.songs.show(uid, { artists: who !== "off" });
  }

  // --- A friend's page.

  /** What [owner] plays now as [viewer] may see it: never a song that began in a private time. */
  playing(owner, viewer, sources) {
    const now = this.sees(owner, viewer, "now") ? sources.now?.(owner, this.#lastPrivate(owner)) : null;
    return now ? { ...now, track: sources.blocked?.(now.track) ? { ...now.track, blocked: true } : now.track } : null;
  }

  /**
   * [owner]'s page as [viewer] gets it. [artists] null: not shown.
   * [sources]: { playlists(uid), months(uid, days), now(uid, since),
   * blocked(song), artistId(name, song) }.
   */
  page(owner, viewer, sources) {
    return {
      now: this.playing(owner, viewer, sources),
      artists: sources.months && this.sees(owner, viewer, "artists") ? topArtists(this.openPlays(owner, sources.months(owner, 30)), this.now(), { idOf: sources.artistId }) : null,
      playlists: this.sees(owner, viewer, "playlists") ? (sources.playlists?.(owner) || []).filter((p) => !p.hidden).slice(0, 20) : [],
    };
  }

  // --- Endings.

  /** [a] and [b] stopped being friends. */
  part(a, b) {
    this.#sql("DELETE FROM close WHERE (uid = ? AND friend = ?) OR (uid = ? AND friend = ?)").run(a, b, b, a);
  }

  removeAll(uid) {
    this.#sql("DELETE FROM close WHERE uid = ? OR friend = ?").run(uid, uid);
    for (const t of ["audiences", "private_times"]) this.#sql(`DELETE FROM ${t} WHERE uid = ?`).run(uid);
  }
}
