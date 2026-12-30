// Notifications for closed apps (home only): which devices each account has,
// what is waiting for it, and who is woken. See docs/push.md.
//
// Nothing here keeps a text: a wake-up only says "ask", and the answer
// (pending) is worked out from the stores at that moment, for the account
// the device's key belongs to now. So a late, lost or repeated wake-up does
// no harm, and what was answered elsewhere is simply not in the list.
//
// Accounts are uids; "s:<request id>" is somebody still waiting for approval.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { OLDER_ID } from "./device_sessions.js";
import { normalizePlatform } from "./feature_flags.js";
import { RateLimiter } from "./invites.js";
import { text } from "./notice_text.js";
import { Jobs, cleanFid, cleanSubscription } from "./push_send.js";

/** What a person can switch off per device. */
export const KINDS = ["songs", "friends", "rooms", "support", "plan"];
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MAX_DEVICES = 20;
const FORGET_DEVICE_MS = 60 * DAY;
const FORGET_NOTE_MS = 30 * DAY;
const FORGET_NUMBERS_DAYS = 60;
/** An app on screen tells in the app first; only then the others are woken. */
const ROOM_WAIT_MS = 10_000;
const NEWS_WAIT_MS = 45_000;
const HAND_OVER_MS = 30_000;
const HAND_OVERS = 2;
const PACE_MS = 10_000;
const PER_HOUR = 60;
/** Taken away on the other devices a moment later: several changes are one. */
const GONE_WAIT_MS = 5_000;
const MISSED_MS = 10 * MINUTE;
const FLUSH_MS = 30_000;
/** The same person rings once in this time; asking to be friends (again) once a day. */
const SAME_PERSON_MS = { songs: MINUTE, messages: MINUTE, friends: DAY, family: DAY };
/** A talk is read line by line: other devices hear of it once in this time. */
const READ_MS = MINUTE;
const TTL_S = 86_400;
const COMPUTERS = new Set(["windows", "linux"]);
const ENDS_SOON_MS = 3 * DAY;
const ENDS_EVERY_MS = 4 * HOUR;

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const KEY = /^[A-Za-z0-9_-]{43}$/;
const TAG = /^(songs|messages|friends|accepted|support|plan|family|account|room:[a-z0-9]{8,40})$/;
const isRoom = (tag) => tag.startsWith("room:");

export class PushError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export class Push {
  /**
   * [sources]: what the other stores know (push_sources.js). [on](uid): the
   * switch reaches this account and it isn't blocked. [stillIn](row): the
   * sign-in a device came with still works. [connect]: the apps running now.
   * [sender]: push_send.js.
   */
  constructor({ file, sources, connect, sender, on = () => true, stillIn = () => true, now = Date.now, jobs = new Jobs({ now }), allowHost = null, log = console }) {
    Object.assign(this, { sources, connect, sender, on, stillIn, now, jobs, allowHost, log });
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    // One file at rest (no WAL): the nightly backup copies the folder as it is.
    this.db.exec(`
      PRAGMA journal_mode=TRUNCATE; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS devices (
        uid TEXT NOT NULL, device TEXT NOT NULL,
        sid TEXT, iat INTEGER,                         -- the sign-in it came with
        key TEXT NOT NULL UNIQUE,                      -- sha256 of the device's own key
        type TEXT NOT NULL, address TEXT UNIQUE,       -- fcm: installation id, web: endpoint, none: NULL
        p256dh TEXT, auth TEXT, site TEXT,
        platform TEXT, build INTEGER, lang TEXT NOT NULL DEFAULT 'en', allowed INTEGER NOT NULL DEFAULT 1,
        off TEXT NOT NULL DEFAULT '[]', shown TEXT NOT NULL DEFAULT '{}', iran INTEGER,
        at INTEGER NOT NULL, used INTEGER NOT NULL,    -- registered / last on screen
        missed INTEGER NOT NULL DEFAULT 0, proven INTEGER, PRIMARY KEY (uid, device)) WITHOUT ROWID;
      -- News with no other home: a request accepted, a payment decided, a plan ending.
      CREATE TABLE IF NOT EXISTS notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, kind TEXT NOT NULL, code TEXT NOT NULL,
        ref TEXT NOT NULL, at INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0, UNIQUE (uid, kind, code, ref));
      -- How wake-ups did, as sums per day: nobody can be found in it.
      CREATE TABLE IF NOT EXISTS numbers (
        day TEXT NOT NULL, type TEXT NOT NULL, iran INTEGER NOT NULL, hello INTEGER NOT NULL, what TEXT NOT NULL,
        n INTEGER NOT NULL, PRIMARY KEY (day, type, iran, hello, what)) WITHOUT ROWID;`);
    this.statements = new Map();
    /** key -> { shown, used, missed, proven } not written yet (see #flushSoon) */
    this.soft = new Map();
    this.sums = new Map();
    /** "uid\ntag" -> who makes the sound for its version v */
    this.rings = new Map();
    /** key -> Map<wake-up, { at, ... }> not answered yet */
    this.open = new Map();
    this.pace = new Map();
    /** key -> what the next wake-up is for; and the one being sent */
    this.todo = new Map();
    this.going = new Map();
    this.people = new Map();
    this.lastEnds = -Infinity;
    this.limits = {
      register: new RateLimiter(30, HOUR),
      registerIp: new RateLimiter(60, HOUR),
      waiting: new RateLimiter(5, HOUR),
      ask: new RateLimiter(120, HOUR),
      unknown: new RateLimiter(60, HOUR),
    };
  }

  #sql(q) {
    let s = this.statements.get(q);
    if (!s) this.statements.set(q, (s = this.db.prepare(q)));
    return s;
  }

  // ------------------------------------------------------------- devices

  #row(r) {
    if (!r) return null;
    const soft = this.soft.get(r.key);
    return { ...r, allowed: Boolean(r.allowed), off: JSON.parse(r.off), shown: JSON.parse(r.shown), ...soft };
  }

  #rows(uid) {
    return this.#sql("SELECT * FROM devices WHERE uid = ?").all(uid).map((r) => this.#row(r));
  }

  #byKey(hash) {
    return this.#row(this.#sql("SELECT * FROM devices WHERE key = ?").get(hash));
  }

  /** Small things that change often are written together, a little later. */
  #soft(row, patch) {
    this.soft.set(row.key, { shown: row.shown, used: row.used, missed: row.missed, proven: row.proven, ...patch });
    Object.assign(row, patch);
    this.#flushSoon();
  }

  #flushSoon() {
    if (!this.jobs.has("flush")) this.jobs.at(this.now() + FLUSH_MS, "flush", () => this.flush());
  }

  flush() {
    this.jobs.delete("flush");
    if (!this.soft.size && !this.sums.size) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const put = this.#sql("UPDATE devices SET shown = ?, used = ?, missed = ?, proven = ? WHERE key = ?");
      for (const [key, s] of this.soft) put.run(JSON.stringify(s.shown), s.used, s.missed, s.proven, key);
      const add = this.#sql(`INSERT INTO numbers VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (day, type, iran, hello, what) DO UPDATE SET n = n + excluded.n`);
      for (const [id, n] of this.sums) {
        const [day, type, iran, hello, what] = id.split("|");
        add.run(day, type, Number(iran), Number(hello), what, n);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      this.#flushSoon();
      throw e;
    }
    this.soft.clear();
    this.sums.clear();
  }

  #drop(hash) {
    this.#sql("DELETE FROM devices WHERE key = ?").run(hash);
    for (const m of [this.soft, this.open, this.pace, this.todo, this.going]) m.delete(hash);
  }

  /** [type] with its address, checked: { type, address, p256dh, auth }. */
  #address(body) {
    const none = { address: null, p256dh: null, auth: null };
    if (body.type === "none") return { type: "none", ...none };
    if (body.type === "fcm") {
      const address = cleanFid(body.fid);
      if (address) return { type: "fcm", ...none, address };
    } else if (body.type === "web") {
      const sub = cleanSubscription(body.sub, this.allowHost);
      if (sub) return { type: "web", ...sub };
    } else throw new PushError("bad_body");
    throw new PushError("bad_address");
  }

  /**
   * POST /push/device for [uid], signed in with [sid] since [iat] (seconds);
   * [site]: the web page it came from. Throws PushError.
   */
  register(uid, body, { sid = null, iat = null, site = null, ip = null } = {}) {
    const now = this.now();
    const b = body && typeof body === "object" ? body : {};
    const device = typeof b.device === "string" ? b.device.trim().slice(0, 64) : "";
    if (!device || typeof b.key !== "string" || !KEY.test(b.key)) throw new PushError("bad_body");
    const at = this.#address(b);
    const limit = uid.startsWith("s:") ? this.limits.waiting : this.limits.register;
    if (!limit.hit(uid, now)) throw new PushError("slow_down", 429);
    const key = sha256(b.key);
    const known = this.#byKey(key);
    // Whole mobile networks share an address: only new devices and addresses count there.
    if (ip && !(known?.uid === uid && known.address === at.address) && !this.limits.registerIp.hit(ip, now)) throw new PushError("slow_down", 429);
    // This address or key was another account's (or an older entry's): theirs ends here.
    for (const r of this.#sql("SELECT key FROM devices WHERE (address = ? OR key = ?) AND NOT (uid = ? AND device = ?)").all(at.address, key, uid, device)) this.#drop(r.key);
    const old = this.#row(this.#sql("SELECT * FROM devices WHERE uid = ? AND device = ?").get(uid, device));
    if (old && old.key !== key) this.#drop(old.key); // a new key: it knows nothing of before
    const mine = old?.key === key ? old : null;
    const next = {
      ...at,
      sid,
      iat,
      site: at.type === "web" ? site : null,
      platform: normalizePlatform(b.platform) || null,
      build: Number.isInteger(b.build) && b.build >= 0 && b.build < 1e7 ? b.build : null,
      lang: String(b.lang || "").toLowerCase().startsWith("fa") ? "fa" : "en",
      allowed: b.allowed !== false,
      off: KINDS.filter((k) => Array.isArray(b.off) && b.off.includes(k)),
      iran: typeof b.iran === "boolean" ? Number(b.iran) : null,
    };
    const fresh = at.address !== null && mine?.address !== at.address;
    const same = mine && now - mine.at < DAY && Object.keys(next).every((k) => (k === "off" ? String(next.off) === String(mine.off) : next[k] === mine[k]));
    if (!same) {
      const full = { shown: {}, missed: 0, proven: null, ...mine, ...next, at: now, used: now, ...(fresh ? { missed: 0, proven: null } : {}) };
      this.#sql(`INSERT OR REPLACE INTO devices
        (uid, device, sid, iat, key, type, address, p256dh, auth, site, platform, build, lang, allowed, off, shown, iran, at, used, missed, proven)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        uid, device, full.sid, full.iat, key, full.type, full.address, full.p256dh, full.auth, full.site, full.platform, full.build,
        full.lang, full.allowed ? 1 : 0, JSON.stringify(full.off), JSON.stringify(full.shown), full.iran, full.at, full.used, full.missed, full.proven);
      this.soft.delete(key);
      if (!mine) {
        const extra = this.#rows(uid).sort((x, y) => y.used - x.used).filter((r) => r.key !== key).slice(MAX_DEVICES - 1);
        for (const r of extra) this.#drop(r.key);
      }
    }
    const row = this.#byKey(key);
    if (fresh) this.#hello(row);
    return { ok: true, every: this.#every(row) };
  }

  /** The device behind a key it sent. Throws PushError. */
  #known(plain, ip) {
    const hash = typeof plain === "string" && KEY.test(plain) ? sha256(plain) : null;
    const now = this.now();
    let row = hash && this.#byKey(hash);
    if (row && !this.stillIn(row)) {
      this.#drop(row.key); // signed out, or the account is gone
      row = null;
    }
    if (!row) {
      if (ip && !this.limits.unknown.hit(ip, now)) throw new PushError("slow_down", 429);
      if (plain === undefined) throw new PushError("bad_body");
      throw new PushError("unknown_key", 404);
    }
    if (!this.limits.ask.hit(row.key, now)) throw new PushError("slow_down", 429);
    if (!this.on(row.uid)) throw new PushError("push_off", 403);
    return row;
  }

  /** POST /push/address: a new address while the app is closed. */
  readdress(body, { ip = null, site = null } = {}) {
    const row = this.#known(body?.key, ip);
    const now = this.now();
    if (!this.limits.register.hit(row.uid, now) || (ip && !this.limits.registerIp.hit(ip, now))) throw new PushError("slow_down", 429);
    const at = this.#address(body);
    if (at.type === "none") throw new PushError("bad_body");
    if (row.address === at.address && row.p256dh === at.p256dh && row.auth === at.auth) return { ok: true };
    for (const r of this.#sql("SELECT key FROM devices WHERE address = ? AND key <> ?").all(at.address, row.key)) this.#drop(r.key);
    this.#sql("UPDATE devices SET type = ?, address = ?, p256dh = ?, auth = ?, site = ? WHERE key = ?")
      .run(at.type, at.address, at.p256dh, at.auth, at.type === "web" ? site || row.site : null, row.key);
    this.#soft(row, { missed: 0, proven: null });
    this.#hello(this.#byKey(row.key));
    return { ok: true };
  }

  /** POST /push/off. Never says whether the key was known. */
  off(body) {
    if (typeof body?.key === "string" && KEY.test(body.key)) this.#drop(sha256(body.key));
    return { ok: true };
  }

  /**
   * Sign-ins of [uid] ended: [gone](sid), null for an old token without one.
   * [renewed]: those that stay got a new token just now.
   */
  signedOut(uid, gone = () => true, { renewed = false } = {}) {
    for (const r of this.#rows(uid)) if (gone(r.sid === OLDER_ID ? null : r.sid)) this.#drop(r.key);
    if (renewed) this.#sql("UPDATE devices SET iat = ? WHERE uid = ?").run(Math.floor(this.now() / 1000), uid);
  }

  /** The account is deleted. */
  removeAll(uid) {
    this.signedOut(uid);
    this.#sql("DELETE FROM notes WHERE uid = ? OR ref = ?").run(uid, uid);
    for (const id of this.rings.keys()) if (id.startsWith(`${uid}\n`)) this.rings.delete(id);
    for (const id of this.people.keys()) if (id.includes(uid)) this.people.delete(id);
  }

  /** Can the server wake it? */
  #reach(row) {
    return Boolean(row.address) && this.sender.can(row.type);
  }

  /** Minutes between the phone's own checks. */
  #every(row) {
    return row.platform === "android" && (!this.#reach(row) || row.missed >= 2) ? 15 : 180;
  }

  // ------------------------------------------------------ what is waiting

  /** Everything waiting for [uid] now, without words: [{ tag, v, kind, open, about, data }]. */
  #waiting(uid) {
    const s = this.sources;
    if (uid.startsWith("s:")) {
      const at = s.approved(uid.slice(2));
      return at ? [{ tag: "account", v: at, kind: "account", open: "n/home", about: "account", data: {} }] : [];
    }
    const out = [];
    for (const r of s.rooms(uid)) out.push({ tag: `room:${r.room}`, v: r.at, kind: "rooms", open: `j/${r.room}`, about: "room", data: r, until: r.until });
    const asked = s.requests(uid);
    if (asked.length) out.push({ tag: "friends", v: Math.max(...asked.map((r) => r.at)), kind: "friends", open: "n/requests", about: "friends", data: { names: asked.map((r) => r.name) } });
    const notes = this.#sql("SELECT * FROM notes WHERE uid = ? AND seen = 0 ORDER BY id DESC LIMIT 50").all(uid);
    const accepted = notes.filter((n) => n.kind === "friends").map((n) => ({ id: n.id, name: s.friend(uid, n.ref) })).filter((n) => n.name);
    if (accepted.length) out.push({ tag: "accepted", v: accepted[0].id, kind: "friends", open: "n/friends", about: "accepted", data: { names: accepted.map((n) => n.name) } });
    const songs = s.songs(uid);
    if (songs) out.push({ tag: "songs", v: songs.v, kind: "songs", open: "n/songs", about: "songs", data: songs });
    // With the switch of the songs: what friends send, in one talk.
    const messages = s.messages(uid);
    if (messages) out.push({ tag: "messages", v: messages.v, kind: "songs", open: "n/friends", about: "messages", data: messages });
    const answer = s.support(uid);
    if (answer) out.push({ tag: "support", v: answer, kind: "support", open: "n/support", about: "support", data: {} });
    for (const n of notes) {
      const data = n.kind === "plan" && s.plan(uid, n.code, n.ref);
      if (!data) continue;
      out.push({ tag: "plan", v: n.id, kind: "plan", open: "n/plan", about: "plan", data: { code: n.code, ...data } });
      break;
    }
    const family = s.family(uid);
    if (family) out.push({ tag: "family", v: family.at, kind: "plan", open: "n/plan", about: "family", data: family });
    return out;
  }

  /** Does this device want [n], and does its app know what it is about? */
  #wants(row, n) {
    return !row.off.includes(n.kind) && (n.tag !== "messages" || this.sources.messagesIn(row.uid, row));
  }

  /** The highest version per tag a device says it has shown. */
  #have(have) {
    const out = {};
    if (!have || typeof have !== "object") return out;
    for (const [tag, v] of Object.entries(have).slice(0, 40)) if (TAG.test(tag) && Number.isSafeInteger(v) && v > 0) out[tag] = v;
    return out;
  }

  /** POST /push/pending: all that waits for the account of this key. Throws PushError. */
  pending(body, { ip = null } = {}) {
    const row = this.#known(body?.key, ip);
    const now = this.now();
    const have = this.#have(body.have);
    const front = body.front === true;
    if (typeof body.woke === "string") this.#answered(row, body.woke, body.high);
    let list = this.#waiting(row.uid).filter((n) => this.#wants(row, n));
    if (front) {
      let seen = 0;
      for (const n of list) {
        const kind = { accepted: "friends", plan: "plan" }[n.tag];
        if (!kind || !(have[n.tag] >= n.v)) continue;
        seen += this.#sql("UPDATE notes SET seen = 1 WHERE uid = ? AND kind = ? AND id <= ? AND seen = 0").run(row.uid, kind, n.v).changes;
      }
      if (seen) {
        list = this.#waiting(row.uid).filter((n) => this.#wants(row, n));
        this.changed(row.uid);
      }
    }
    const shown = {};
    const notices = list.map((n) => {
      const told = have[n.tag] || 0;
      const ring = front ? this.#toldOnScreen(row, n, told) : this.#rings(row, n, told);
      if (!front) shown[n.tag] = n.v;
      else if (told) shown[n.tag] = Math.min(told, n.v);
      return {
        tag: n.tag, v: n.v, kind: n.kind, ...text(n.about, n.data, row.lang, now), open: n.open,
        ...(n.until ? { until: n.until, join: true } : {}), ring,
      };
    });
    const used = front && now - row.used > 5 * MINUTE ? now : row.used;
    if (used !== row.used || JSON.stringify(shown) !== JSON.stringify(row.shown)) this.#soft(row, { shown, used });
    return { every: this.#every(row), notices };
  }

  /** The app on screen told it itself: no sound anywhere (a room still asks on the others). */
  #toldOnScreen(row, n, told) {
    const st = this.rings.get(`${row.uid}\n${n.tag}`);
    if (st && told >= n.v && !isRoom(n.tag)) Object.assign(st, { key: "front", done: true, v: n.v });
    return false;
  }

  /** Is it this device's turn to make the sound for [n]? One device per version. */
  #rings(row, n, told) {
    if (!row.allowed) return false;
    const id = `${row.uid}\n${n.tag}`;
    const st = this.rings.get(id);
    const news = n.v > told;
    if (!st || st.v < n.v) {
      // Nobody was chosen (it came before a restart, say): the first to ask, unless another has it.
      if (!news || this.#rows(row.uid).some((r) => r.key !== row.key && r.shown[n.tag] >= n.v)) return false;
      this.rings.set(id, { v: n.v, key: row.key, quiet: false, done: true, tried: [row.key], at: this.now() });
      return true;
    }
    if (st.v > n.v || st.quiet) return false;
    if (st.key === null && !st.done) st.key = row.key; // whoever comes first
    if (st.key !== row.key || (st.done && !news)) return false;
    st.done = true;
    return true;
  }

  /** POST /push/act: [no](uid, room, device) for "Not now". */
  act(body, no, { ip = null } = {}) {
    const room = body?.action === "no" && /^room:([a-z0-9]{8,40})$/.exec(String(body.tag || ""))?.[1];
    if (!room) throw new PushError("bad_body");
    const row = this.#known(body.key, ip);
    no(row.uid, room, row.device);
    return { ok: true };
  }

  // -------------------------------------------------------------- waking

  /** Something new for [uid]. Never throws, never waited for. [from]: the person it is from. */
  happened(uid, tag, { from = null } = {}) {
    this.#safely(() => {
      const rows = this.#rows(uid);
      if (!rows.length || !this.on(uid)) return;
      const n = this.#waiting(uid).find((x) => x.tag === tag);
      if (!n) return;
      const now = this.now();
      const id = `${uid}\n${tag}`;
      const talk = tag === "messages";
      // The first one after they read the others is news at once.
      if (talk && n.data.people.find((p) => p.uid === from)?.n === 1) this.people.delete(`${id}\n${from}`);
      const before = this.rings.get(id);
      const again = Boolean(from && SAME_PERSON_MS[tag] && !this.#firstFrom(`${id}\n${from}`, SAME_PERSON_MS[tag]));
      if (again && talk) {
        // They write on: nothing now, but what is still unread and was told
        // nowhere when the time is over is told then.
        const then = this.people.get(`${id}\n${from}`) + SAME_PERSON_MS[tag];
        if (!this.jobs.has(`more\n${id}\n${from}`)) this.jobs.at(then, `more\n${id}\n${from}`, () => this.#more(uid, from));
        return;
      }
      // A sound somebody still has to make isn't lost to the next, quiet one.
      const owed = Boolean(before && !before.quiet && !before.done);
      const keep = again && owed && tag !== "songs";
      if (keep) before.v = n.v;
      else this.rings.set(id, { v: n.v, key: undefined, quiet: again && !owed, done: false, tried: [], at: now });
      const front = this.#onScreen(uid, rows);
      if (!talk || !front.size) this.#tell(uid); // an open app hears of messages by itself
      if (again && tag !== "songs") return; // asked, took it back, asked again: no new wake-up
      if (!front.size) this.#decide(uid, tag);
      else if (!this.jobs.has(`later\n${id}`)) this.jobs.at(now + (isRoom(tag) ? ROOM_WAIT_MS : NEWS_WAIT_MS), `later\n${id}`, () => this.#decide(uid, tag));
    });
  }

  /** The time of [from]'s first message is over: did somebody hear of those after it? */
  #more(uid, from) {
    const tag = "messages", cur = this.#waiting(uid).find((x) => x.tag === tag);
    if (!cur || !cur.data.people.some((p) => p.uid === from)) return;
    const st = this.rings.get(`${uid}\n${tag}`);
    if (st?.key === "front" && st.v >= cur.v) return;
    if (this.#rows(uid).some((r) => r.allowed && r.shown[tag] >= cur.v)) return;
    this.happened(uid, tag, { from });
  }

  /** News that lives nowhere else: kept as a note, then as [happened]. [once]: never told again. */
  news(uid, kind, code, ref, { once = false } = {}) {
    this.#safely(() => {
      if (!this.on(uid) || !this.#sql("SELECT 1 FROM devices WHERE uid = ? LIMIT 1").get(uid)) return;
      const r = this.#sql(`INSERT OR ${once ? "IGNORE" : "REPLACE"} INTO notes (uid, kind, code, ref, at) VALUES (?, ?, ?, ?, ?)`).run(uid, kind, code, String(ref), this.now());
      if (r.changes) this.happened(uid, kind === "friends" ? "accepted" : kind);
    });
  }

  /** Something of [uid] was answered, read or taken back: it goes away everywhere. */
  changed(uid) {
    this.#safely(() => {
      const rows = this.#rows(uid);
      if (!rows.length || !this.on(uid)) return;
      this.#tell(uid);
      if (!rows.some((r) => r.type === "fcm")) return;
      this.jobs.at(this.now() + GONE_WAIT_MS, `gone\n${uid}`, () => {
        const there = new Set(this.#waiting(uid).map((n) => n.tag));
        for (const r of this.#rows(uid)) if (r.type === "fcm" && Object.keys(r.shown).some((t) => !there.has(t))) this.#wake(r, { gone: true });
      });
    });
  }

  /** They read, muted or lost some of what friends sent; as [changed], but not at every line. */
  read(uid) {
    this.#safely(() => {
      const shown = () => this.#rows(uid).some((r) => r.shown.messages || r.shown.songs);
      if (this.jobs.has(`read\n${uid}`) || !shown()) return;
      const id = `${uid}\nread`;
      const due = Math.max(this.now(), (this.people.get(id) ?? -Infinity) + READ_MS);
      const go = () => {
        if (!shown()) return;
        this.people.set(id, this.now());
        this.changed(uid);
      };
      if (due <= this.now()) go();
      else this.jobs.at(due, `read\n${uid}`, go);
    });
  }

  #safely(work) {
    try {
      work();
    } catch (e) {
      this.log.error?.("[push]", e.message);
    }
  }

  /** Running apps ask at once (only the newest such word waits for each). */
  #tell(uid) {
    if (uid.startsWith("s:")) return;
    this.connect.drop(uid, "notices", () => true);
    this.connect.push(uid, "notices", {});
  }

  /** The registered devices of [uid] whose app is on screen now. */
  #onScreen(uid, rows) {
    const ids = new Set(uid.startsWith("s:") ? [] : this.connect.onScreen(uid));
    return new Set(rows.filter((r) => ids.has(r.device)).map((r) => r.key));
  }

  /** The first time in [ms] that this person ...? */
  #firstFrom(id, ms) {
    const now = this.now();
    const last = this.people.get(id);
    if (last !== undefined && now - last < ms) return false;
    if (this.people.size > 20_000) this.people.clear();
    this.people.set(id, now);
    return true;
  }

  /**
   * Those who may ring for [n], the one last on screen first; one with the
   * app open now comes last. A computer nobody looks at rings only when no
   * phone can: it may stay on for days with nobody there.
   */
  #candidates(uid, n) {
    const rows = this.#rows(uid);
    const front = this.#onScreen(uid, rows);
    const running = new Set(uid.startsWith("s:") ? [] : this.connect.devices(uid).map((d) => d.id));
    const turn = (r) => (COMPUTERS.has(r.platform) ? 2 : 0) + (front.has(r.key) ? 1 : 0);
    return rows
      .filter((r) => r.allowed && this.#wants(r, n) && ((this.#reach(r) && (isRoom(n.tag) || !this.#stuck(r.key))) || running.has(r.device)))
      .sort((a, b) => turn(a) - turn(b) || b.used - a.used);
  }

  #current(uid, tag) {
    const st = this.rings.get(`${uid}\n${tag}`);
    const n = st && this.on(uid) && this.#waiting(uid).find((x) => x.tag === tag);
    if (!n) this.rings.delete(`${uid}\n${tag}`);
    return n ? { st, n } : null;
  }

  /** Wakes the devices that don't have it yet and chooses who rings. */
  #decide(uid, tag) {
    const now = this.#current(uid, tag);
    if (!now || now.st.key === "front") return;
    const { st, n } = now;
    st.v = n.v;
    const all = this.#candidates(uid, n);
    for (const r of all) if (this.#reach(r) && !(r.shown[tag] >= n.v)) this.#wake(r, { tag });
    if (st.quiet) return;
    this.#choose(uid, tag, st, n, all);
  }

  /** The next device rings; the one after it takes over when it doesn't ask in time. */
  #choose(uid, tag, st, n, all) {
    const next = st.tried.length <= HAND_OVERS ? all.find((r) => !st.tried.includes(r.key)) : null;
    st.key = next ? next.key : null; // null: whoever asks first
    if (!next) return;
    if (st.tried.length || next.shown[tag] >= n.v) {
      if (this.#reach(next)) this.#wake(next, { tag, force: true });
      else this.#tell(uid);
    } else if (!this.#reach(next)) this.#tell(uid); // one without a wake-up asks when it is told
    st.tried.push(next.key);
    this.jobs.at(this.now() + HAND_OVER_MS, `hand\n${uid}\n${tag}`, () => {
      const cur = this.#current(uid, tag);
      if (!cur || cur.st !== st || st.done || st.key !== next.key) return;
      this.#choose(uid, tag, st, cur.n, this.#candidates(uid, cur.n));
    });
  }

  #hello(row) {
    if (row.type === "fcm" && row.allowed && this.#reach(row)) this.#wake(row, { hello: true });
  }

  /** One wake-up for [row], soon: what comes in the meantime goes with it. */
  #wake(row, why) {
    const now = this.now();
    const job = this.todo.get(row.key) || { tags: new Map(), gone: false, hello: false };
    if (why.tag) job.tags.set(why.tag, Boolean(why.force || job.tags.get(why.tag)));
    if (why.gone) job.gone = true;
    if (why.hello) job.hello = true;
    this.todo.set(row.key, job);
    const due = Math.max(now, (this.pace.get(row.key)?.last ?? -Infinity) + PACE_MS);
    if (due <= now) this.#send(row.key);
    else if (!this.jobs.has(`wake\n${row.key}`)) this.jobs.at(due, `wake\n${row.key}`, () => this.#send(row.key));
  }

  #send(key) {
    if (this.going.has(key)) return; // its end comes back here
    const job = this.todo.get(key);
    const row = job && this.#byKey(key);
    this.todo.delete(key);
    if (!row || !this.#reach(row)) return;
    const now = this.now();
    const p = this.pace.get(key) || { since: now, n: 0 };
    if (now - p.since >= HOUR) Object.assign(p, { since: now, n: 0 });
    if (p.n >= PER_HOUR && ![...job.tags.keys()].some(isRoom)) return;
    p.n++;
    p.last = now;
    this.pace.set(key, p);
    const w = randomBytes(9).toString("base64url");
    this.going.set(key, job);
    let what = null;
    this.sender.send(key, {
      type: row.type,
      address: row.address,
      make: () => (what = this.#make(key, row.address, job, w)),
      done: (result) => {
        if (this.going.get(key) === job) this.going.delete(key);
        if (result === "sent") {
          if (what.high || job.hello) this.#count(row, !what.high, "sent");
        } else {
          this.open.get(key)?.delete(w);
          if (result === "gone") {
            this.#sql("UPDATE devices SET type = 'none', address = NULL, p256dh = NULL, auth = NULL WHERE key = ? AND address = ?").run(key, row.address);
          }
        }
        if (this.todo.has(key)) this.#wake({ key }, {});
      },
    });
  }

  /** What to send to [key] now, or null: worked out again before every try. */
  #make(key, address, job, w) {
    const row = this.#byKey(key);
    if (!row || row.address !== address || !this.stillIn(row) || !this.on(row.uid)) return null;
    const now = this.now();
    const list = this.#waiting(row.uid).filter((n) => this.#wants(row, n));
    const news = row.allowed ? list.filter((n) => job.tags.has(n.tag) && (job.tags.get(n.tag) || !(row.shown[n.tag] >= n.v))) : [];
    const high = news.length > 0;
    if (!high) {
      const gone = job.gone && Object.keys(row.shown).some((t) => !list.some((n) => n.tag === t));
      // A browser has to show something at every push: never for this.
      if (row.type !== "fcm" || !(gone || job.hello)) return null;
    }
    if (high || job.hello) {
      if (!this.open.has(key)) this.open.set(key, new Map());
      this.open.get(key).set(w, { at: now, high, hello: job.hello && !high, type: row.type, iran: row.iran });
      if (!this.jobs.has("sweep")) this.jobs.at(now + MINUTE, "sweep", () => this.#sweep());
    }
    const ttl = !high ? 3600 : news.every((n) => n.until) ? Math.max(1, Math.ceil((Math.max(...news.map((n) => n.until)) - now) / 1000)) : TTL_S;
    return { w, s: high ? 1 : 0, high, ttl, p256dh: row.p256dh, auth: row.auth, site: row.site };
  }

  // --------------------------------------------------- is the line working

  /** Two wake-ups of the last hour without an answer: more of them won't help. */
  #stuck(key) {
    return (this.open.get(key)?.size ?? 0) >= 2;
  }

  #answered(row, w, high) {
    const o = this.open.get(row.key)?.get(w);
    if (!o) return;
    const now = this.now();
    this.open.get(row.key).delete(w);
    if (!this.open.get(row.key).size) this.open.delete(row.key);
    const took = now - o.at;
    this.#count(o, o.hello, took <= 10_000 ? "s10" : took <= MINUTE ? "m1" : took <= MISSED_MS ? "m10" : "late");
    if (o.high && high === false) this.#count(o, o.hello, "lowered");
    if (row.missed || !(now - row.proven < DAY)) this.#soft(row, { missed: 0, proven: now });
  }

  /** While wake-ups are open, once a minute. */
  #sweep() {
    const now = this.now();
    for (const [key, all] of this.open) {
      for (const [w, o] of all) {
        if (!o.missed && now - o.at >= MISSED_MS) {
          o.missed = true;
          const row = this.#byKey(key);
          if (row && !(row.proven > o.at)) this.#soft(row, { missed: row.missed + 1 });
        }
        if (now - o.at >= HOUR) {
          this.#count(o, o.hello, "never");
          all.delete(w);
        }
      }
      if (!all.size) this.open.delete(key);
    }
    if (this.open.size) this.jobs.at(now + MINUTE, "sweep", () => this.#sweep());
  }

  #count({ type, iran }, hello, what) {
    const id = [new Date(this.now()).toISOString().slice(0, 10), type, iran ?? -1, hello ? 1 : 0, what].join("|");
    this.sums.set(id, (this.sums.get(id) || 0) + 1);
    this.#flushSoon();
  }

  // --------------------------------------------------------- now and then

  /** Hourly: forgets what is old, and tells whose plan ends soon (by day in Tehran). */
  tick() {
    const now = this.now();
    this.flush();
    this.#sql("DELETE FROM notes WHERE at < ?").run(now - FORGET_NOTE_MS);
    this.#sql("DELETE FROM numbers WHERE day < ?").run(new Date(now - FORGET_NUMBERS_DAYS * DAY).toISOString().slice(0, 10));
    for (const r of this.#sql("SELECT key FROM devices WHERE at < ?").all(now - FORGET_DEVICE_MS)) this.#drop(r.key);
    for (const r of this.#sql("SELECT * FROM devices WHERE uid >= 's:' AND uid < 's;'").all()) if (!this.stillIn(r)) this.#drop(r.key);
    for (const [k, p] of this.pace) if (now - p.last > HOUR) this.pace.delete(k);
    for (const [k, at] of this.people) if (now - at > DAY) this.people.delete(k);
    for (const [k, st] of this.rings) if (now - st.at > DAY) this.rings.delete(k);
    const hour = new Date(now + 3.5 * HOUR).getUTCHours();
    if (hour < 9 || hour >= 21 || now - this.lastEnds < ENDS_EVERY_MS) return;
    this.lastEnds = now;
    for (const { uid, until } of this.sources.ending(now, now + ENDS_SOON_MS)) this.news(uid, "plan", "ends", until, { once: true });
  }

  /** For the dashboard: sums only, no names, accounts or addresses. */
  stats({ days = 14 } = {}) {
    this.flush();
    const from = new Date(this.now() - (days - 1) * DAY).toISOString().slice(0, 10);
    return {
      devices: this.#sql(`SELECT type, COALESCE(platform, '') AS platform, COUNT(*) AS n, SUM(allowed) AS allowed,
        SUM(proven IS NOT NULL) AS proven FROM devices GROUP BY type, platform ORDER BY n DESC`).all(),
      accounts: this.#sql("SELECT COUNT(DISTINCT uid) AS n FROM devices").get().n,
      every15: this.#sql("SELECT type, missed, COUNT(*) AS n FROM devices WHERE platform = 'android' GROUP BY type, missed").all()
        .filter((r) => !this.sender.can(r.type) || r.missed >= 2)
        .reduce((n, r) => n + r.n, 0),
      days,
      wakes: this.#sql("SELECT type, iran, hello, what, SUM(n) AS n FROM numbers WHERE day >= ? GROUP BY type, iran, hello, what").all(from),
      sender: this.sender.status(),
    };
  }
}
