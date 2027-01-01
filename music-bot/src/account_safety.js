// Signing out, deleting an account, the password-guess limit and who owns a
// listening-sync file. Kept apart from index.js so it can be tested.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OLDER_ID } from "./device_sessions.js";
import { issueUserToken, reissuedToken, verifyAnyUserToken } from "./sessions.js";

/** How long after a Google sign-in a Google-only account may be deleted. */
export const REAUTH_MS = 10 * 60_000;

const UNFINISHED = "unfinished_deletions.json";

/** At most [limit] wrong passwords / recovery codes per username in [windowMs]. */
export class FailureLimiter {
  constructor({ limit = 5, windowMs = 15 * 60_000, now = Date.now } = {}) {
    Object.assign(this, { limit, windowMs, now, fails: new Map() });
  }

  #key(name) {
    return String(name || "").trim().toLowerCase().replace(/^@/, "").slice(0, 64);
  }

  #recent(key) {
    const t = this.now() - this.windowMs;
    const list = (this.fails.get(key) || []).filter((at) => at > t);
    if (list.length) this.fails.set(key, list);
    else this.fails.delete(key);
    return list;
  }

  /** Seconds until [name] may try again; 0 = now. */
  retryAfter(name) {
    const list = this.#recent(this.#key(name));
    if (list.length < this.limit) return 0;
    return Math.max(1, Math.ceil((list[list.length - this.limit] + this.windowMs - this.now()) / 1000));
  }

  fail(name) {
    const key = this.#key(name);
    this.fails.set(key, [...this.#recent(key), this.now()]);
    if (this.fails.size > 10_000) for (const k of [...this.fails.keys()]) this.#recent(k);
  }

  clear(name) {
    this.fails.delete(this.#key(name));
  }
}

// --- Listening-sync files (users/<sync id>.jsonl; links.json: sync id -> uid).
// The sync id is chosen by the app, so it proves nothing about who asks.

/**
 * The file [user] may write when asking for sync id [id]: [id] itself while
 * it's free or theirs; otherwise (another account's: a guess, or one phone
 * that switched accounts) one of their own, derived from both.
 */
export function ownedSyncId(links, id, user) {
  if (!user || !links[id] || links[id] === user) return id;
  return createHash("sha256").update(`${user}:${id}`).digest("hex").slice(0, 32);
}

const readJson = (file, fallback) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
};

/** Removes every sync file linked to [uid], and the links. */
export function deleteSyncFiles(usersDir, uid) {
  const file = join(usersDir, "links.json");
  const links = readJson(file, {});
  let changed = false;
  for (const [syncId, owner] of Object.entries(links)) {
    if (owner !== uid || !/^[A-Za-z0-9_-]{1,64}$/.test(syncId)) continue;
    rmSync(join(usersDir, `${syncId}.jsonl`), { force: true });
    delete links[syncId];
    changed = true;
  }
  if (changed) writeFileSync(file, JSON.stringify(links));
}

/** Feedback the user sent (<time>-<uid>.json). */
export function deleteFeedback(dir, uid) {
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) if (n.endsWith(`-${uid}.json`)) rmSync(join(dir, n), { force: true });
}

export class AccountSafety {
  /**
   * [steps] extra per-user data to remove on deletion: [name, async (uid)].
   * [isMirror]: only home signs out or deletes. [signedOut](uid): they are
   * out on every device now.
   */
  constructor({ sessionKey, legacyKey, signingKey = null, verifyKey = null, legacyOff = false, accounts, invites, signups = null, revocations, devices = null, dataDir, steps = [], isMirror = false, log = console, now = Date.now, signedOut = () => {} }) {
    Object.assign(this, { sessionKey, legacyKey, signingKey, verifyKey, legacyOff, accounts, invites, signups, revocations, devices, dataDir, steps, isMirror, log, now, signedOut });
    this.limiter = new FailureLimiter({ now });
    this.googleLogins = new Map(); // sid -> when (ms): proof of a recent Google sign-in
  }

  issue(uid) {
    return issueUserToken({ sessionKey: this.sessionKey, legacyKey: this.legacyKey, signingKey: this.signingKey, uid, now: this.now() });
  }

  /**
   * A token that just came from a Google or SMS sign-in. Only these count as "signed
   * in again": upgraded and renewed tokens are new without anyone proving
   * anything. Kept in memory: after a restart, sign in with Google once more.
   */
  noteGoogleLogin(token) {
    const s = verifyAnyUserToken({ sessionKey: this.sessionKey, legacyKey: this.legacyKey, verifyKey: this.verifyKey, legacyOff: this.legacyOff, token, now: this.now() });
    if (!s?.sid) return;
    for (const [sid, at] of this.googleLogins) if (this.now() - at > REAUTH_MS) this.googleLogins.delete(sid);
    this.googleLogins.set(s.sid, this.now());
  }

  /** Signs [uid] out on every device (tokens issued from now on still work). */
  signOutEverywhere(uid) {
    this.#signOutEverywhere(uid);
  }

  #freshGoogle(session) {
    const at = session?.sid ? this.googleLogins.get(session.sid) : undefined;
    return at != null && this.now() - at <= REAUTH_MS && this.now() - session.iat * 1000 <= REAUTH_MS + 1000;
  }

  /** A password login or a recovery, behind the per-username limit: { status, body } or { uid }. */
  attempt(username, check) {
    const retryAfter = this.limiter.retryAfter(username);
    if (retryAfter) return { status: 429, body: { error: "too_many_attempts", retryAfter } };
    const uid = check();
    if (uid) this.limiter.clear(username);
    else this.limiter.fail(username);
    return { uid };
  }

  /**
   * POST /account/session/upgrade | logout | logout-all | delete |
   * devices/signout | devices/signout-others and GET /account/devices, for a
   * checked user token.
   */
  async route(sub, { session, token, body = {} }) {
    const reply = (status, b) => ({ status, body: b });
    if (!session) return reply(400, { error: "no_user" });
    if (sub === "session/upgrade") {
      if (!session.legacy) return reply(200, { token });
      if (!this.sessionKey && !this.signingKey) return reply(404, { error: "not_enabled" });
      this.devices?.remove(session.uid, OLDER_ID);
      return reply(200, { token: this.issue(session.uid) });
    }
    if (this.isMirror) return reply(503, { error: "home_unreachable" });
    if (sub === "logout") {
      if (session.sid) {
        this.revocations.revoke(session.sid);
        this.devices?.remove(session.uid, session.sid);
      }
      return reply(200, { ok: true });
    }
    if (sub === "devices" || sub.startsWith("devices/")) return this.#devices(sub, session, body);
    if (sub === "logout-all") {
      this.#signOutEverywhere(session.uid);
      if (session.sid) this.revocations.revoke(session.sid); // issued this very second
      return reply(200, { ok: true });
    }
    if (sub === "delete") {
      const refusal = this.confirm(session, body);
      if (refusal) return refusal;
      if (session.sid) this.revocations.revoke(session.sid);
      // A step that failed is tried again by the server itself (finishDeletions):
      // for the listener the account is gone either way.
      return reply(200, (await this.deleteUser(session.uid)) ? { deleted: true } : { deleted: true, finishing: true });
    }
    return reply(404, { error: "not_found" });
  }

  /** "Your devices": only the account's own session, only its own entries. */
  #devices(sub, session, body) {
    const reply = (status, b) => ({ status, body: b });
    if (!this.devices) return reply(404, { error: "not_enabled" });
    const { uid, sid } = session;
    // An invite code without an account may be shared by several people.
    if (!this.accounts.usernameOf(uid)) return reply(403, { error: "no_account" });
    if (sub === "devices") return reply(200, { devices: this.devices.list(uid, session.legacy ? OLDER_ID : sid) });
    if (sub === "devices/signout") {
      const id = typeof body.id === "string" ? body.id : "";
      if (id === sid) return reply(400, { error: "current_session" });
      if (!/^[a-f0-9]{12}$/.test(id) || !this.devices.has(uid, id)) return reply(404, { error: "not_found" });
      this.revocations.revoke(id);
      this.signups?.dropTokens(uid);
      this.devices.remove(uid, id);
      return reply(200, { ok: true });
    }
    if (sub === "devices/signout-others") {
      // Everything issued before now ends, sessions never seen here and old
      // u1 tokens too; this one gets a new token for the same session.
      const keys = { sessionKey: this.sessionKey, signingKey: this.signingKey, uid, now: this.now() };
      const token = session.legacy ? (this.sessionKey || this.signingKey ? this.issue(uid) : null) : reissuedToken({ ...keys, sid });
      if (!token) return reply(404, { error: "not_enabled" });
      this.revocations.logoutAll(uid);
      this.signups?.dropTokens(uid);
      // Also those issued within this very second.
      for (const other of this.devices.ids(uid, sid)) this.revocations.revoke(other);
      this.devices.removeAll(uid, sid);
      const fresh = verifyAnyUserToken({ sessionKey: this.sessionKey, legacyKey: this.legacyKey, verifyKey: this.verifyKey, token, now: this.now() });
      if (fresh) this.devices.seen(fresh);
      return reply(200, { ok: true, token });
    }
    return reply(404, { error: "not_found" });
  }

  /**
   * Re-confirmation before deleting the account or changing its phone or
   * email (a stolen session alone must not be enough): the password, or for
   * accounts without one a sign-in just now. null = go ahead; otherwise the
   * refusal.
   */
  confirm(session, body = {}) {
    const reply = (status, b) => ({ status, body: b });
    const name = this.accounts.usernameOf(session.uid);
    if (!name) return reply(403, { error: "no_account" });
    const { googleSub, noPassword, phone, email } = this.accounts.record(session.uid);
    const password = typeof body.password === "string" ? body.password : "";
    // Google accounts made before the noPassword mark: we can't tell whether
    // the owner knows a password, so either proof does.
    const googleProof = googleSub && noPassword !== false;
    // Phone and email accounts without a password prove it by signing in
    // with a code again.
    const phoneProof = (phone || email) && noPassword === true;
    if ((googleProof || phoneProof) && this.#freshGoogle(session)) return null;
    if ((googleSub || phone || email) && noPassword === true) return reply(403, { error: "reauth_needed" });
    if (!password) {
      return googleProof ? reply(403, { error: "reauth_needed" }) : reply(400, { error: "password_required" });
    }
    const r = this.attempt(name, () => (this.accounts.checkPassword({ uid: session.uid, password }) ? session.uid : null));
    if (r.status) return r;
    return r.uid ? null : reply(401, { error: "wrong_password" });
  }

  #signOutEverywhere(uid) {
    this.revocations.logoutAll(uid);
    this.signups?.dropTokens(uid); // an approved poll token gives logins too
    this.devices?.removeAll(uid);
    this.signedOut(uid);
  }

  /** Everything of [uid], and the uid stays blocked. False when a step failed (safe to run again). */
  async deleteUser(uid) {
    let ok = true;
    const run = async (name, fn) => {
      try {
        await fn(uid);
      } catch (e) {
        ok = false;
        this.log.error?.(`[accounts] delete ${uid.slice(0, 6)}: ${name}: ${e.message}`);
      }
    };
    const googleSub = this.accounts.record(uid)?.googleSub || null;
    // Written down first: a restart in the middle doesn't leave it half done.
    this.#noteUnfinished(uid, true);
    // Shut the door first, then clear out; the account record goes last so a
    // failed step can still be traced to a name.
    await run("block", () => this.invites.purge(uid));
    await run("sessions", () => this.#signOutEverywhere(uid));
    await run("signup", () => this.signups?.forget(uid, googleSub));
    await run("sync files", () => deleteSyncFiles(join(this.dataDir, "users"), uid));
    await run("feedback", () => deleteFeedback(join(this.dataDir, "feedback"), uid));
    for (const [name, fn] of this.steps) await run(name, fn);
    if (ok) await run("account", () => this.accounts.remove(uid));
    this.#noteUnfinished(uid, !ok);
    if (ok) this.log.log?.(`[accounts] deleted ${uid.slice(0, 6)}`);
    return ok;
  }

  // --- Deletions that a failed step left half done: { uid: since }.

  #unfinished() {
    try {
      return JSON.parse(readFileSync(join(this.dataDir, UNFINISHED), "utf8"));
    } catch {
      return {};
    }
  }

  #noteUnfinished(uid, open) {
    const all = this.#unfinished();
    if (open === Boolean(all[uid])) return;
    if (open) all[uid] = new Date(this.now()).toISOString();
    else delete all[uid];
    try {
      const file = join(this.dataDir, UNFINISHED);
      writeFileSync(`${file}.tmp`, JSON.stringify(all));
      renameSync(`${file}.tmp`, file);
    } catch (e) {
      this.log.error?.(`[accounts] unfinished deletions: ${e.message}`);
    }
  }

  /** Is [uid]'s account being deleted, with a step still to do? */
  isDeleting(uid) {
    return Boolean(this.#unfinished()[uid]);
  }

  /** Home, now and then: goes on with the deletions a failed step left. How many are done now. */
  async finishDeletions() {
    let done = 0;
    if (this.isMirror) return done;
    for (const uid of Object.keys(this.#unfinished())) if (await this.deleteUser(uid)) done++;
    return done;
  }
}
