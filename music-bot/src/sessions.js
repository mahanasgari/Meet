// Session tokens and their revocation. Shared by the main server (index.js,
// on home and mirrors) and the Iran catalog server (iran_catalog.js): tokens
// are stateless (signed with SESSION_KEY), so any server checks them without
// a database; signed-out sessions come with the blocked list from home.
//
// u2.<uid>.<sid>.<issued at, unix s>.<signature>, good for 180 days.
// u1.<uid>.<signature> (invites.js) never expires and is still accepted.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { makeUserToken, verifyUserToken } from "./invites.js";

export const SESSION_LIFETIME_S = 180 * 86_400;
/** A token with less than this left is answered with a fresh one. */
export const SESSION_RENEW_S = 30 * 86_400;
export const REVOKED_COLL = "revoked_sessions";

const sign = (key, body) => createHmac("sha256", key).update(body).digest("base64url").slice(0, 32);
const seconds = (now) => Math.floor(now / 1000);

export function makeSessionToken({ key, uid, sid = randomBytes(6).toString("hex"), now = Date.now() }) {
  const body = `u2.${uid}.${sid}.${seconds(now)}`;
  return `${body}.${sign(key, body)}`;
}

/** { uid, sid, iat, exp } (times in unix seconds) of a good token, else null. */
export function verifySessionToken({ key, token, now = Date.now() }) {
  const m = /^u2\.([a-f0-9]{12})\.([a-f0-9]{12})\.(\d{1,12})\.([A-Za-z0-9_-]{32})$/.exec(String(token || ""));
  if (!m || !key) return null;
  const [, uid, sid, at, got] = m;
  const want = Buffer.from(sign(key, `u2.${uid}.${sid}.${at}`));
  if (!timingSafeEqual(want, Buffer.from(got))) return null;
  const iat = Number(at);
  const exp = iat + SESSION_LIFETIME_S;
  return seconds(now) < exp ? { uid, sid, iat, exp } : null;
}

/** Either kind of user token: { uid, sid, iat, exp, legacy }, else null. */
export function verifyAnyUserToken({ sessionKey, legacyKey, token, now = Date.now() }) {
  const s = verifySessionToken({ key: sessionKey, token, now });
  if (s) return { ...s, legacy: false };
  const uid = verifyUserToken(legacyKey, token);
  return uid ? { uid, sid: null, iat: null, exp: null, legacy: true } : null;
}

/** The token a login answers with: u2 once SESSION_KEY is set, u1 until then. */
export function issueUserToken({ sessionKey, legacyKey, uid, now = Date.now() }) {
  return sessionKey ? makeSessionToken({ key: sessionKey, uid, now }) : makeUserToken(legacyKey, uid);
}

/** A fresh token (same session) when [session] is close to its end, else null. */
export function renewedToken({ sessionKey, session, now = Date.now() }) {
  if (!sessionKey || !session || session.legacy) return null;
  if (session.exp - seconds(now) >= SESSION_RENEW_S) return null;
  return makeSessionToken({ key: sessionKey, uid: session.uid, sid: session.sid, now });
}

/**
 * Signed-out sessions: single ones (sid -> exp) and "everything issued before"
 * per uid. Home writes them (in the synced store, [docs]); other servers get
 * them synced and/or from home's /app/revoked.json ([setRemote]).
 */
export class Revocations {
  constructor({ docs = null, now = Date.now } = {}) {
    this.docs = docs;
    this.now = now;
    this.local = docs ? docs.all(REVOKED_COLL) : {};
    this.remote = { sids: new Map(), before: new Map() };
    docs?.onChange(REVOKED_COLL, () => (this.local = docs.all(REVOKED_COLL)));
  }

  #put(id, value) {
    this.local[id] = value;
    this.docs?.put(REVOKED_COLL, id, value, this.now());
  }

  #prune() {
    const t = seconds(this.now());
    for (const [id, v] of Object.entries(this.local)) {
      if (v.exp != null && v.exp <= t) {
        delete this.local[id];
        this.docs?.delete(REVOKED_COLL, id);
      }
    }
  }

  revoke(sid) {
    this.#prune();
    // Long enough for any copy of this session, renewed ones included.
    this.#put(sid, { exp: seconds(this.now()) + SESSION_LIFETIME_S });
  }

  /** Every session of [uid] issued before now (and its u1 token) is over. Kept for good: u1 never expires. */
  logoutAll(uid) {
    this.#prune();
    this.#put(`uid:${uid}`, { before: seconds(this.now()) });
  }

  /** The part of /app/revoked.json that other servers need. */
  payload() {
    const t = seconds(this.now());
    const sessions = [];
    const logoutBefore = {};
    for (const [id, v] of Object.entries(this.local)) {
      if (id.startsWith("uid:")) logoutBefore[id.slice(4)] = v.before;
      else if (v.exp > t) sessions.push({ sid: id, exp: v.exp });
    }
    return { sessions, logoutBefore };
  }

  /** Home's payload, as fetched. An older home sends neither field: nothing changes. */
  setRemote({ sessions, logoutBefore } = {}) {
    if (Array.isArray(sessions)) this.remote.sids = new Map(sessions.map((s) => [s.sid, s.exp]));
    if (logoutBefore && typeof logoutBefore === "object") this.remote.before = new Map(Object.entries(logoutBefore));
  }

  /**
   * [session] from verifyAnyUserToken. [strictLegacy] (SESSION_KEY is set, so
   * logins give u2): a u1 token of a signed-out-everywhere uid is refused too.
   */
  isRevoked(session, { strictLegacy = true } = {}) {
    const before = Math.max(this.local[`uid:${session.uid}`]?.before || 0, this.remote.before.get(session.uid) || 0);
    if (session.legacy) return strictLegacy && before > 0;
    if (session.iat < before) return true;
    const exp = this.local[session.sid]?.exp || this.remote.sids.get(session.sid) || 0;
    return exp > seconds(this.now());
  }
}
