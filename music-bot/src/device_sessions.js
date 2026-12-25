// Where an account is signed in ("Your devices"). Tokens are stateless, so
// home notes each session as its requests arrive: which account, the session
// id, what the app said it is, and when. Home only, its own small database,
// never synced to mirrors. No tokens and no addresses are kept.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SESSION_LIFETIME_S } from "./sessions.js";

/** Last seen reaches the disk at most this often, per session. */
export const SEEN_WRITE_MS = 3600_000;
/** The one entry for every old never-expiring token (`u1.`) of an account. */
export const OLDER_ID = "older";

const PLATFORMS = new Set(["android", "ios", "windows", "linux", "macos", "web"]);
/** Sessions kept per account (the oldest go first) and shown. */
const KEEP = 100;
const SHOW = 50;

/**
 * What the app says about itself, from the query of /account/me,
 * /account/devices or /features: `device`, `platform`, `ver`, `build`
 * (releases 91 and 94 send only platform and build). Anything odd is left out.
 */
export function deviceDetails(params) {
  const get = (k) => String(params?.get(k) || "");
  const name = get("device").replace(/[\p{Cc}\p{Cf}<>]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  const platform = get("platform");
  const ver = /^[0-9A-Za-z.+-]{1,20}$/.test(get("ver")) ? get("ver") : "";
  const build = /^\d{1,7}$/.test(get("build")) ? get("build") : "";
  return {
    name: name || null,
    platform: PLATFORMS.has(platform) ? platform : null,
    app: ver ? (build ? `${ver} (${build})` : ver) : build ? `build ${build}` : null,
  };
}

export class DeviceSessions {
  constructor({ file, revocations, now = Date.now }) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS sessions (uid TEXT NOT NULL, sid TEXT NOT NULL, name TEXT, platform TEXT,
        app TEXT, iat INTEGER NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
        PRIMARY KEY (uid, sid));`);
    this.revocations = revocations;
    this.now = now;
    this.cache = new Map(); // "uid sid" -> row, with .saved = last_seen on disk
    this.writes = 0;
  }

  #row(uid, sid) {
    const key = `${uid} ${sid}`;
    let row = this.cache.get(key);
    if (row) return row;
    const r = this.db.prepare("SELECT * FROM sessions WHERE uid=? AND sid=?").get(uid, sid);
    if (!r) return null;
    row = { ...r, saved: r.last_seen };
    this.#remember(key, row);
    return row;
  }

  #remember(key, row) {
    if (this.cache.size >= 20_000) this.cache.clear();
    this.cache.set(key, row);
  }

  #save(row) {
    this.db.prepare(`INSERT INTO sessions(uid, sid, name, platform, app, iat, first_seen, last_seen)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(uid, sid) DO UPDATE SET name=excluded.name,
      platform=excluded.platform, app=excluded.app, iat=excluded.iat, last_seen=excluded.last_seen`)
      .run(row.uid, row.sid, row.name, row.platform, row.app, row.iat, row.first_seen, row.last_seen);
    row.saved = row.last_seen;
    this.writes++;
  }

  /** A request of [session] (from verifyAnyUserToken, not signed out). */
  seen(session, details = {}) {
    const { uid } = session;
    const sid = session.legacy ? OLDER_ID : session.sid;
    const iat = session.iat || 0;
    const now = this.now();
    let row = this.#row(uid, sid);
    let write = !row;
    if (!row) {
      this.#prune(uid);
      row = { uid, sid, name: null, platform: null, app: null, iat, first_seen: iat ? iat * 1000 : now, last_seen: now, saved: 0 };
      this.#remember(`${uid} ${sid}`, row);
    }
    for (const k of ["name", "platform", "app"]) {
      if (!details[k] || details[k] === row[k]) continue;
      if (row[k] == null) write = true; // the first time we learn it
      row[k] = details[k];
    }
    if (iat > row.iat) {
      row.iat = iat; // renewed or re-issued
      write = true;
    }
    row.last_seen = now;
    if (write || now - row.saved >= SEEN_WRITE_MS) this.#save(row);
  }

  #prune(uid) {
    this.db.prepare("DELETE FROM sessions WHERE uid=? AND last_seen<?").run(uid, this.now() - SESSION_LIFETIME_S * 1000);
    this.db.prepare(`DELETE FROM sessions WHERE uid=? AND sid NOT IN
      (SELECT sid FROM sessions WHERE uid=? ORDER BY last_seen DESC LIMIT ?)`).run(uid, uid, KEEP - 1);
  }

  /** The sessions of [uid] that still work: this one first, then newest. */
  list(uid, currentSid) {
    const out = [];
    for (const r of this.db.prepare("SELECT * FROM sessions WHERE uid=?").all(uid)) {
      const row = this.cache.get(`${uid} ${r.sid}`) || r;
      const legacy = row.sid === OLDER_ID;
      if (this.revocations.isRevoked({ uid, sid: row.sid, iat: row.iat, legacy })) continue;
      if (row.last_seen < this.now() - SESSION_LIFETIME_S * 1000) continue;
      const current = row.sid === currentSid;
      out.push({
        id: row.sid,
        name: row.name,
        platform: row.platform,
        app: row.app,
        firstSeen: new Date(row.first_seen).toISOString(),
        lastSeen: new Date(row.last_seen).toISOString(),
        current,
        canSignOut: !current && !legacy,
      });
    }
    out.sort((a, b) => b.current - a.current || b.lastSeen.localeCompare(a.lastSeen));
    return out.slice(0, SHOW);
  }

  /** The other sessions' ids of [uid] ([except]: the one asking). */
  ids(uid, except = null) {
    return this.db.prepare("SELECT sid FROM sessions WHERE uid=?").all(uid)
      .map((r) => r.sid)
      .filter((sid) => sid !== except && sid !== OLDER_ID);
  }

  has(uid, sid) {
    return Boolean(this.db.prepare("SELECT 1 FROM sessions WHERE uid=? AND sid=?").get(uid, sid));
  }

  remove(uid, sid) {
    this.cache.delete(`${uid} ${sid}`);
    this.db.prepare("DELETE FROM sessions WHERE uid=? AND sid=?").run(uid, sid);
  }

  /** Forgets every session of [uid] but [keep]. */
  removeAll(uid, keep = null) {
    for (const key of this.cache.keys()) if (key.startsWith(`${uid} `) && key !== `${uid} ${keep}`) this.cache.delete(key);
    this.db.prepare("DELETE FROM sessions WHERE uid=? AND sid<>?").run(uid, keep || "");
  }
}
