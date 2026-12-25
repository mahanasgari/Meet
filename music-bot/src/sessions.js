// Session tokens and their revocation. Shared by the main server (index.js,
// on home and mirrors) and the Iran catalog server (iran_catalog.js): tokens
// are stateless (signed with SESSION_KEY), so any server checks them without
// a database; signed-out sessions come with the blocked list from home.
//
// u2.<uid>.<sid>.<issued at, unix s>.<signature>, good for 180 days.
// u3.<uid>.<sid>.<issued at>.<Ed25519 signature>: the same, but signed with
//   home's private key (SESSION_SIGNING_KEY) and checked with its public key
//   (SESSION_VERIFY_KEY): a mirror or the Iran servers can check listener
//   tokens without being able to make them. Home gives u3 once it has the
//   signing key, and swaps a u2 for a u3 at the next renewal.
// u1.<uid>.<signature> (invites.js) never expires and is still accepted
//   (signed with LEGACY_USER_KEY, which is MUSIC_API_TOKEN unless set).
import { createHmac, createPrivateKey, createPublicKey, randomBytes, sign as edSign, timingSafeEqual, verify as edVerify } from "node:crypto";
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

/**
 * Home's Ed25519 keys from PEM text (or a KeyObject): { signingKey, verifyKey },
 * each null when not given. A broken key throws at start, not at a login.
 */
export function sessionKeyPair({ signing = "", verify = "" } = {}) {
  const asKey = (v, make) => (!v ? null : typeof v === "object" ? v : make(String(v).replace(/\\n/g, "\n")));
  const signingKey = asKey(signing, createPrivateKey);
  let verifyKey = asKey(verify, createPublicKey);
  if (signingKey && !verifyKey) verifyKey = createPublicKey(signingKey);
  for (const k of [signingKey, verifyKey]) {
    if (k && k.asymmetricKeyType !== "ed25519") throw new Error("session keys must be Ed25519");
  }
  return { signingKey, verifyKey };
}

export function makeSessionToken3({ signingKey, uid, sid = randomBytes(6).toString("hex"), now = Date.now() }) {
  const body = `u3.${uid}.${sid}.${seconds(now)}`;
  return `${body}.${edSign(null, Buffer.from(body), signingKey).toString("base64url")}`;
}

/** { uid, sid, iat, exp } of a good u3 token, else null. */
export function verifySessionToken3({ verifyKey, token, now = Date.now() }) {
  const m = /^u3\.([a-f0-9]{12})\.([a-f0-9]{12})\.(\d{1,12})\.([A-Za-z0-9_-]{86})$/.exec(String(token || ""));
  if (!m || !verifyKey) return null;
  const [, uid, sid, at, sig] = m;
  let ok = false;
  try {
    ok = edVerify(null, Buffer.from(`u3.${uid}.${sid}.${at}`), verifyKey, Buffer.from(sig, "base64url"));
  } catch {
    ok = false;
  }
  if (!ok) return null;
  const iat = Number(at);
  const exp = iat + SESSION_LIFETIME_S;
  return seconds(now) < exp ? { uid, sid, iat, exp } : null;
}

/**
 * Any kind of user token: { uid, sid, iat, exp, legacy, kind }, else null.
 * [verifyKey] checks u3; [sessionKey] u2; [legacyKey] u1 ([legacyOff]: u1 refused).
 */
export function verifyAnyUserToken({ sessionKey, legacyKey, verifyKey = null, legacyOff = false, token, now = Date.now() }) {
  const t = String(token || "");
  if (t.startsWith("u3.")) {
    const s3 = verifySessionToken3({ verifyKey, token: t, now });
    return s3 ? { ...s3, legacy: false, kind: "u3" } : null;
  }
  const s = verifySessionToken({ key: sessionKey, token: t, now });
  if (s) return { ...s, legacy: false, kind: "u2" };
  if (legacyOff) return null;
  const uid = verifyUserToken(legacyKey, t);
  return uid ? { uid, sid: null, iat: null, exp: null, legacy: true, kind: "u1" } : null;
}

/** The token a login answers with: u3 with home's signing key, else u2 once SESSION_KEY is set, u1 until then. */
export function issueUserToken({ sessionKey, legacyKey, signingKey = null, uid, now = Date.now() }) {
  if (signingKey) return makeSessionToken3({ signingKey, uid, now });
  return sessionKey ? makeSessionToken({ key: sessionKey, uid, now }) : makeUserToken(legacyKey, uid);
}

/**
 * A fresh token (same session) when [session] is close to its end, else null.
 * With [signingKey], a u2 session is moved to u3 at once (same sid, so a
 * sign-out still ends it), and u3 ones renew as u3.
 */
export function renewedToken({ sessionKey, signingKey = null, session, now = Date.now() }) {
  if (!session || session.legacy) return null;
  if (signingKey) {
    if (session.kind === "u2") return makeSessionToken3({ signingKey, uid: session.uid, sid: session.sid, now });
    if (session.exp - seconds(now) >= SESSION_RENEW_S) return null;
    return makeSessionToken3({ signingKey, uid: session.uid, sid: session.sid, now });
  }
  if (!sessionKey || session.kind === "u3") return null;
  if (session.exp - seconds(now) >= SESSION_RENEW_S) return null;
  return makeSessionToken({ key: sessionKey, uid: session.uid, sid: session.sid, now });
}

/** A new token for the same session, issued now; null without a signing key. */
export function reissuedToken({ sessionKey, signingKey = null, uid, sid, now = Date.now() }) {
  if (signingKey) return makeSessionToken3({ signingKey, uid, sid, now });
  return sessionKey ? makeSessionToken({ key: sessionKey, uid, sid, now }) : null;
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
