// Sign-up rules. A valid invite code makes the account at once; without one,
// in registration mode "approval", every way in (Google, email code, SMS code,
// username + password) leaves a request the admin approves or rejects
// (dashboard or Telegram); the app polls with a secret token until then.
// Requests are made and decided on the home server only; they sync like the
// other shared records.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { normalizeCode } from "./invites.js";

// No 0/O/1/I/L, as elsewhere.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const newId = () => Array.from(randomBytes(10), (b) => ALPHABET[b % ALPHABET.length]).join("");
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** A record without what only the server needs. */
const publicRecord = ({ tokenHash, credentials, ...r }) => r;

const cleanName = (u) => String(u || "").trim().toLowerCase().replace(/^@/, "");
const userKey = (name) => `user:${cleanName(name)}`;

/** New requests a day before the owner is warned (and single messages stop). */
export const DAILY_SIGNUP_CAP = 50;
/** Requests waiting at once, in all; more are refused ("queue_full"). */
export const MAX_PENDING = 2000;
const DAY_MS = 86_400_000;
/** An unanswered request, and a rejected one, is forgotten after this. */
export const REQUEST_KEEP_MS = 30 * DAY_MS;
/** The poll token gives logins this long after the approval. */
export const TOKEN_KEEP_MS = 7 * DAY_MS;
/** "Approve all" lets other requests in after this many. */
const APPROVE_BATCH = 3;

export class SignupStore {
  /**
   * [accounts] the AccountStore approved users are created in; [backend]
   * (shared_docs) keeps the requests, keyed by Google sub or "phone:09…"; [onNew](request)
   * runs once per new request. Past [dailyCap] new requests in a UTC day
   * they are still taken, but [onNew] stays quiet and [onCap](count) warns
   * once. [readOnly]: a mirror, which never makes or changes a request.
   * [onApproved](request) runs once when a request got its account.
   */
  constructor({ accounts, invites = null, backend = null, onNew = null, onCap = null, dailyCap = DAILY_SIGNUP_CAP, maxPending = MAX_PENDING, readOnly = false, onApproved = null, now = Date.now }) {
    this.accounts = accounts;
    this.maxPending = maxPending;
    this.readOnly = readOnly;
    this.onCap = onCap;
    this.onApproved = onApproved;
    this.dailyCap = dailyCap;
    this.capAlertedOn = null;
    // A waiting sign-up's username is nobody else's meanwhile.
    if (accounts) {
      accounts.heldName = (name) => this.holdsName(name);
      // Whoever still has the poll token must not get in after a new password.
      accounts.onPasswordChange = (uid) => this.dropTokens(uid);
    }
    this.invites = invites; // approved users get a Users-list entry (block/remove)
    this.backend = backend;
    this.onNew = onNew;
    this.now = now;
    const load = () => Object.assign(Object.create(null), backend?.load());
    this.data = load();
    backend?.onChange(() => (this.data = load()));
  }

  #age(at) {
    const t = Date.parse(at || "");
    return Number.isFinite(t) ? this.now() - t : Infinity;
  }

  /** Too old to count: 30 days without an answer, or since a refusal. */
  #expired(r) {
    if (r.status === "pending") return this.#age(r.createdAt) > REQUEST_KEEP_MS;
    return r.status === "rejected" && this.#age(r.decidedAt || r.createdAt) > REQUEST_KEEP_MS;
  }

  #waiting(key) {
    const r = this.data[key];
    return r?.status === "pending" && !this.#expired(r) ? r : null;
  }

  /** Removes expired requests, old poll tokens and hashes nobody needs. */
  prune() {
    if (this.readOnly) return;
    let changed = false;
    for (const [key, r] of Object.entries(this.data)) {
      if (this.#expired(r)) {
        delete this.data[key];
        changed = true;
        continue;
      }
      if (r.credentials && r.status !== "pending") {
        delete r.credentials;
        changed = true;
      }
      if (r.tokenHash && r.status === "approved" && this.#age(r.decidedAt) > TOKEN_KEEP_MS) {
        delete r.tokenHash;
        changed = true;
      }
    }
    if (changed) this.#save();
  }

  /** No room for one more waiting request? */
  full() {
    return Object.values(this.data).filter((r) => r.status === "pending" && !this.#expired(r)).length >= this.maxPending;
  }

  #save() {
    this.backend?.save(this.data);
  }

  #byId(id) {
    return Object.values(this.data).find((r) => r.id === id) || null;
  }

  /**
   * A sign-in by a Google user who has no account: makes their request, or
   * reuses it. Returns the new poll token (the previous one stops working),
   * or { error: "queue_full" }.
   */
  request({ sub, email, name, picture, ownsEmail }) {
    return this.#request(sub, { email: email || null, name: name || null, picture: picture || null, ownsEmail: ownsEmail === true });
  }

  /** The same for a verified phone number that has no account. */
  requestPhone(phone) {
    return this.#request(`phone:${phone}`, { phone });
  }

  /** The same for a verified email (sign-in by email code). */
  requestEmail(email) {
    return this.#request(`email:${email}`, { email, byEmail: true });
  }

  holdsName(name) {
    return Boolean(this.#waiting(userKey(name)));
  }

  /**
   * A username + password sign-up without an invite code. { error } or
   * { token, request, recoveryCode }; only hashes are kept.
   */
  requestPassword({ username, password }) {
    const name = cleanName(username);
    const error = this.accounts.newAccountProblem(name, password);
    if (error) return { error };
    if (this.full()) return { error: "queue_full" };
    // A rejected name is free again: a new ask replaces the old record.
    delete this.data[userKey(name)];
    const { recoveryCode, credentials } = this.accounts.newCredentials(password);
    return { ...this.#request(userKey(name), { username: name, name, byPassword: true, credentials }), recoveryCode };
  }

  /** The request with this id, or null. */
  byRequest(id) {
    const r = this.#byId(id);
    return r && !this.#expired(r) ? publicRecord(r) : null;
  }

  /** Is a username sign-up under [username] waiting? */
  hasPasswordRequest(username) {
    return Boolean(this.#waiting(userKey(username))?.credentials);
  }

  passwordMatches(username, password) {
    return this.hasPasswordRequest(username) && this.accounts.checkCredentials(this.data[userKey(username)].credentials, password);
  }

  /** A new poll token for a username request (after [passwordMatches]). */
  resume(username) {
    return this.#request(userKey(username), {});
  }

  /** The same with a new recovery code: asking again for one's own name. */
  renew(username) {
    const { recoveryCode, stored } = this.accounts.newRecovery();
    const credentials = { ...this.data[userKey(username)].credentials, ...stored };
    return { ...this.#request(userKey(username), { credentials }), recoveryCode };
  }

  /** This username sign-up got its account another way (an invite code). */
  settlePassword(username) {
    this.settle(userKey(username));
  }

  /** The same for a request by its key (Google sub, "email:…", "phone:…"). */
  settle(key) {
    if (this.readOnly || !this.data[key] || this.data[key].status === "approved") return;
    delete this.data[key];
    this.#save();
  }

  /** Warns, or tells the admin about [record]. */
  #announce(record) {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const today = Object.values(this.data).filter((x) => String(x.createdAt).startsWith(day)).length;
    let run = () => this.onNew?.(this.#forAdmin(record));
    if (today > this.dailyCap) {
      if (this.capAlertedOn === day) return;
      this.capAlertedOn = day;
      run = () => this.onCap?.(today);
    }
    try {
      Promise.resolve(run()).catch((e) => console.error("[signups] notify:", e.message));
    } catch (e) {
      console.error("[signups] notify:", e.message);
    }
  }

  #request(sub, fields) {
    if (this.readOnly) throw new Error("home_unreachable");
    this.prune();
    let r = this.data[sub];
    // Approved once but the account no longer has this Google identity.
    const isNew = !r || r.status === "approved";
    if (isNew) {
      if (this.full()) return { error: "queue_full" };
      r = this.data[sub] = {
        id: newId(), sub, createdAt: new Date(this.now()).toISOString(),
        status: "pending", decidedAt: null, decidedBy: null, uid: null,
      };
    }
    const token = randomBytes(32).toString("base64url");
    Object.assign(r, fields, { tokenHash: sha256(token) });
    this.#save();
    if (isNew) this.#announce(r);
    return { token, request: publicRecord(r) };
  }

  /** The request this poll token belongs to, or null. */
  byToken(token) {
    if (typeof token !== "string" || !token) return null;
    const hash = sha256(token);
    const r = Object.values(this.data).find((x) => x.tokenHash === hash);
    if (!r || this.#expired(r)) return null;
    if (r.status === "approved" && this.#age(r.decidedAt) > TOKEN_KEEP_MS) return null;
    return publicRecord(r);
  }

  /** Poll tokens of [uid] stop working (an approved one gives a login). */
  dropTokens(uid) {
    let changed = false;
    for (const r of Object.values(this.data)) {
      if (r.uid === uid && r.tokenHash) {
        delete r.tokenHash;
        changed = true;
      }
    }
    if (changed) this.#save();
  }

  /** Removes the request records of a deleted account. */
  forget(uid, sub = null) {
    for (const [key, r] of Object.entries(this.data)) if (r.uid === uid || (sub && key === sub)) delete this.data[key];
    this.#save();
  }

  /** Newest first; [status] "pending", or anything else for all. */
  list(status = "all") {
    this.prune();
    return Object.values(this.data)
      .filter((r) => status !== "pending" || r.status === "pending")
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((r) => this.#forAdmin(r));
  }

  /** What the admin sees: also the accounts that have this address already. */
  #forAdmin(r) {
    const same = r.status === "pending" && r.email ? this.accounts?.namesWithEmail?.(r.email) || [] : [];
    return same.length ? { ...publicRecord(r), sameEmail: same.slice(0, 3) } : publicRecord(r);
  }

  /**
   * Creates the account and marks the request. Repeating changes nothing: the
   * uid is written down first, so an approval cut off half way ends up with
   * the same account.
   */
  approve(id, by = "admin") {
    if (this.readOnly) throw new Error("home_unreachable");
    this.prune();
    const r = this.#byId(id);
    if (!r) return null;
    if (r.status !== "approved") {
      if (r.byPassword && !r.credentials) throw new Error("request_closed"); // rejected: they ask again
      if (!r.uid) {
        // Asked twice (Google, and a code to the same address): one account.
        const same = r.byEmail || r.ownsEmail ? this.accounts.findForEmail(r.email) : null;
        r.uid = same && (r.byEmail || !same.googleSub) ? same.uid : randomBytes(6).toString("hex");
        this.#save();
      }
      const { uid } = r;
      const made = this.accounts.usernameOf(uid);
      const a = made
        ? { uid, username: made }
        : r.byPassword
        ? this.accounts.createFromCredentials({ username: r.username, uid, credentials: r.credentials })
        : r.phone
        ? this.accounts.loginOrRegisterPhone({ phone: r.phone, uid })
        : r.byEmail
          ? this.accounts.loginOrRegisterEmail({ email: r.email, uid })
          : this.accounts.loginOrRegisterGoogle({ googleSub: r.sub, googleEmail: r.email, googleName: r.name, googlePicture: r.picture, uid });
      const source = r.byPassword ? "username" : r.phone ? "phone" : r.byEmail ? "email" : "google";
      this.invites?.member({ uid: a.uid, name: r.name || (source !== "google" ? a.username : null), email: r.email, source });
      delete r.credentials; // the account has them now
      if (r.byPassword) r.username = a.username;
      Object.assign(r, { status: "approved", uid: a.uid, decidedAt: new Date(this.now()).toISOString(), decidedBy: by });
      this.#save();
      try {
        this.onApproved?.(publicRecord(r));
      } catch (e) {
        console.error("[signups] approved:", e.message);
      }
    }
    return publicRecord(r);
  }

  /**
   * Approves the requests [ids] (what the admin saw; newer ones wait), a few
   * at a time so the server keeps answering. { approved, failed, skipped }.
   */
  async approveAll(ids, by = "admin") {
    const out = { approved: 0, failed: 0, skipped: 0 };
    let done = 0;
    for (const id of new Set(ids)) {
      if (this.#byId(id)?.status !== "pending") {
        out.skipped++;
        continue;
      }
      if (done && done % APPROVE_BATCH === 0) await new Promise((resolve) => setImmediate(resolve));
      done++;
      try {
        // Decided or expired while we let others in: null, or left as it is.
        const open = this.#byId(id)?.status === "pending";
        if (open && this.approve(id, by)) out.approved++;
        else out.skipped++;
      } catch (e) {
        console.error("[signups] approve:", e.message);
        out.failed++;
      }
    }
    return out;
  }

  /** An approved request stays approved: the account already exists. */
  reject(id, by = "admin") {
    const r = this.#byId(id);
    if (!r) return null;
    if (r.status === "pending") {
      delete r.credentials;
      Object.assign(r, { status: "rejected", decidedAt: new Date(this.now()).toISOString(), decidedBy: by });
      this.#save();
    }
    return publicRecord(r);
  }
}

/**
 * This device's invite, redeemed but with no account yet: whoever holds it
 * was let in, so their account is made on its uid. Null otherwise.
 */
export function heldInvite(invites, accounts, uid) {
  if (!uid || accounts.usernameOf(uid)) return null;
  return invites.list?.().find((e) => e.uid === uid && !e.disabled && (e.redeemed || 0) > 0 && (e.maxRedeems !== 0 || e.launch)) || null;
}

/** The HTTP status for an [inviteRefusal]. */
export const refusalStatus = (why) => (why === "code_limit_today" || why === "too_many_attempts" ? 429 : 403);

/**
 * Why [code] can't make a new account, or null. Counts a try in [codeLimiter]
 * and nothing else, so it can be asked before anything is used up. An invite
 * whose uid already has an account is that person's (admin invites can be
 * redeemed again and again). Launch codes have their own rules and no limit
 * on tries. [guesses] (a limiter bound to the caller's address) counts codes
 * that don't exist. [device]: the app's own number for its device, so that a
 * launch code sent again gives the same place (launch_codes.js).
 */
export function inviteRefusal(invites, accounts, code, { holderUid = null, codeLimiter = null, guesses = null, device = null } = {}) {
  if (guesses?.full()) return "too_many_attempts";
  if (code && invites.launch?.get(code)) return invites.launch.refusal(code, device);
  const entry = code ? invites.peek(code) : null;
  if (!entry) {
    guesses?.miss();
    return "invalid_code";
  }
  if (codeLimiter && !codeLimiter.hit(normalizeCode(code))) return "code_limit_today";
  if (entry.disabled) return "blocked";
  if (accounts.usernameOf(entry.uid)) return "invite_used";
  if (holderUid === entry.uid) return null; // this device used it already
  return entry.maxRedeems != null && (entry.redeemed || 0) >= entry.maxRedeems ? "invalid_code" : null;
}

/**
 * Uses [code] (after [inviteRefusal] said null): the uid for the new account,
 * or null. A code another device redeemed already (admin invites never run
 * out) gives a new uid: theirs has their library. A launch code always does.
 */
export function takeInvite(invites, code, { holderUid = null, device = null } = {}) {
  if (invites.launch?.get(code)) return invites.launch.claim(code, device);
  const known = invites.peek(code);
  if (known?.uid === holderUid) return known.uid;
  const first = !(known?.redeemed > 0);
  const entry = invites.redeem(code);
  if (!entry || entry.disabled) return null;
  return first ? entry.uid : randomBytes(6).toString("hex");
}

/**
 * The bot check on username sign-up: find a number whose SHA-256 with our
 * challenge starts with [bits] zero bits (about a second on a phone). Each
 * challenge works once; a restart forgets the key, so old ones stop. [hard]:
 * [hardBits] instead, for an address that already made many requests today.
 */
export class SignupPow {
  constructor({ bits = 17, hardBits = 19, ttlMs = 10 * 60_000, now = Date.now } = {}) {
    Object.assign(this, { bits, hardBits: Math.max(bits, hardBits), ttlMs, now, key: randomBytes(32), used: new Map() });
  }

  #mac(body) {
    return createHmac("sha256", this.key).update(body).digest("base64url");
  }

  issue({ hard = false } = {}) {
    const bits = hard ? this.hardBits : this.bits;
    const body = `${this.now() + this.ttlMs}.${randomBytes(12).toString("base64url")}`;
    return { challenge: `${body}.${this.#mac(`${body}.${bits}`)}`, bits };
  }

  check(proof, { hard = false } = {}) {
    const { challenge, nonce } = proof || {};
    if (typeof challenge !== "string" || challenge.length > 200 || !/^\d{1,12}$/.test(String(nonce))) return false;
    const parts = challenge.split(".");
    if (parts.length !== 3) return false;
    const [expires, salt, mac] = parts;
    const got = Buffer.from(mac);
    const bits = [this.hardBits, this.bits].find((b) => {
      const want = Buffer.from(this.#mac(`${expires}.${salt}.${b}`));
      return want.length === got.length && timingSafeEqual(want, got);
    });
    if (bits === undefined || (hard && bits < this.hardBits)) return false;
    if (!(Number(expires) > this.now()) || this.used.has(salt)) return false;
    const hash = createHash("sha256").update(`${challenge}:${nonce}`).digest();
    for (let i = 0; i < bits; i++) if (hash[i >> 3] & (0x80 >> (i & 7))) return false;
    for (const [s, until] of this.used) if (until <= this.now()) this.used.delete(s);
    this.used.set(salt, Number(expires));
    return true;
  }
}

/**
 * POST /account/register: { status, body }. With an invite code (or the token
 * of a device that redeemed one, [holderUid]): the account now. Without: open
 * registration makes it, approval mode (with [queueOn]) leaves a request after
 * the bot check. [codeLimiter] counts tries per invite code, [ipDaily] the
 * accounts and requests without one per address (past [hardPowAfter] the bot
 * check is the harder one).
 */
export function passwordSignUp({ body, ip, holderUid = null, accounts, invites, signups, safety, pow, queueOn, codeLimiter, guesses = null, ipDaily, hardPowAfter = Infinity, isMirror, isBlocked = () => false, makeToken }) {
  const fail = (status, error) => ({ status, body: { error } });
  const problem = (error) => fail(error === "taken" ? 409 : error === "queue_full" ? 429 : 400, error);
  if (isMirror) return fail(503, "home_unreachable");
  const mode = invites.registrationMode();
  if (mode === "disabled") return fail(403, "registration_disabled");
  const { password } = body;
  const username = cleanName(body.username);
  const signedIn = (uid, recoveryCode) => ({
    status: 200,
    body: { token: makeToken(uid), username: accounts.usernameOf(uid), uid, recoveryCode },
  });
  // Is a waiting request for this name the caller's own? Behind the same
  // limit as signing in, so this can't be used to guess its password.
  const waiting = signups.hasPasswordRequest(username);
  const ownRequest = () => (waiting ? safety.attempt(username, () => (signups.passwordMatches(username, password) ? "own" : null)) : {});

  // Invited: in now, also when somebody only waits for the name.
  const code = String(body.inviteCode || "").trim();
  const held = heldInvite(invites, accounts, holderUid) && !isBlocked(holderUid);
  if (code || held) {
    const refused = held ? null : inviteRefusal(invites, accounts, code, { holderUid, codeLimiter, guesses, device: body.device });
    if (refused) return fail(refusalStatus(refused), refused);
    // The name and password first: a refusal must not use up the code.
    const bad = accounts.newAccountProblem(username, password, { overPending: true });
    if (bad) return problem(bad);
    const uid = held ? holderUid : takeInvite(invites, code, { holderUid, device: body.device });
    if (!uid) return fail(403, "invalid_code");
    const own = ownRequest().uid;
    const { recoveryCode } = accounts.signup({ username, password, uid, overPending: true });
    if (own) signups.settlePassword(username);
    invites.member({ uid, name: username, source: "username" }); // a new uid shows in the Users list
    return signedIn(uid, recoveryCode);
  }

  const queue = mode === "approval" && queueOn;
  if (mode !== "open" && !queue) return fail(403, "invite_required");
  const bad = accounts.newAccountProblem(username, password, { overPending: waiting });
  if (bad) return problem(bad);
  // Asking again for one's own waiting name makes nothing new.
  if (!waiting && ipDaily.full(ip)) return fail(429, "too_many_today");
  if (queue && !pow.check(body.pow, { hard: ipDaily.count(ip) >= hardPowAfter })) return fail(403, "bot_check");
  if (waiting) {
    const own = ownRequest();
    if (own.status) return { status: own.status, body: own.body };
    if (!own.uid) return problem("taken");
  }
  if (queue) {
    const r = waiting ? signups.renew(username) : signups.requestPassword({ username, password });
    if (r.error) return problem(r.error);
    if (!waiting) ipDaily.hit(ip);
    return { status: 202, body: { pending: true, request: r.token, username: r.request.username, recoveryCode: r.recoveryCode } };
  }
  try {
    const { uid, recoveryCode } = accounts.registerOpen({ username, password, overPending: waiting });
    if (waiting) signups.settlePassword(username);
    ipDaily.hit(ip);
    return signedIn(uid, recoveryCode);
  } catch (e) {
    return problem(String(e.message));
  }
}

/**
 * POST /account/login for someone still waiting: the right password shows
 * their request again. Null when this isn't such a sign-in. A mirror
 * ([isMirror], home is down) can't: the new poll token would be lost or
 * overwrite what home decided meanwhile.
 */
export function pendingLogin({ body, accounts, signups, safety, isMirror = false }) {
  const { username, password } = body;
  if (!signups || accounts.uidOf(username) || !signups.hasPasswordRequest(username)) return null;
  if (isMirror) return { status: 503, body: { error: "home_unreachable" } };
  const tried = safety.attempt(username, () => (signups.passwordMatches(username, password) ? "pending" : null));
  if (tried.status) return { status: tried.status, body: tried.body };
  if (!tried.uid) return { status: 401, body: { error: "wrong_login" } };
  const r = signups.resume(username);
  return { status: 202, body: { pending: true, request: r.token, username: r.request.username } };
}

/**
 * A verified Google identity signing in (POST /account/google and /desktop):
 * returns { status, body }. A mirror ([isMirror], answering because home is
 * down) only logs existing accounts in: home decides who gets a new one.
 */
export function googleSignIn({ verified, inviteCode, device = null, holderUid = null, codeLimiter = null, guesses = null, accounts, invites, signups, isMirror, isBlocked, makeToken }) {
  const fail = (status, error) => ({ status, body: { error } });
  // Someone who came in by a code to this same address has an account already:
  // Google opens that one and is linked to it, instead of making a second.
  const sameEmail = verified.ownsEmail ? accounts.findForEmail(verified.email) : null;
  const existing = accounts.findByGoogleSub(verified.sub) || (sameEmail && !sameEmail.googleSub ? sameEmail : null);
  if (existing && isBlocked(existing.uid)) return fail(403, "blocked");
  let uidForNew = null;
  // Someone who already came in with a friend's invite (this device holds
  // its token, no account yet) was let in: Google makes their account on
  // that uid (their invite shows as joined) instead of queueing them.
  const held = !existing && heldInvite(invites, accounts, holderUid);
  if (!existing && held && !isBlocked(holderUid)) {
    if (isMirror) return fail(503, "home_unreachable");
    if (invites.registrationMode() === "disabled") return fail(403, "registration_disabled");
    uidForNew = holderUid;
  } else if (!existing) {
    if (isMirror) return fail(503, "home_unreachable");
    const mode = invites.registrationMode();
    if (mode === "disabled") return fail(403, "registration_disabled");
    if (mode === "approval" && !inviteCode) {
      const { error, token, request } = signups.request(verified);
      if (error) return fail(429, error);
      return { status: 202, body: { pending: true, request: token, email: request.email, name: request.name } };
    }
    if (mode !== "open") {
      const refused = inviteRefusal(invites, accounts, inviteCode, { holderUid, codeLimiter, guesses, device });
      if (refused && refusalStatus(refused) === 429) return fail(429, refused);
      uidForNew = refused ? null : takeInvite(invites, inviteCode, { holderUid, device });
      // A missing or wrong code keeps the answer older apps know.
      if (!uidForNew) return fail(403, !refused || refused === "invalid_code" ? "invite_required" : refused);
    } else {
      uidForNew = randomBytes(6).toString("hex");
    }
  }
  try {
    const r = accounts.loginOrRegisterGoogle({
      googleSub: verified.sub,
      googleEmail: verified.email,
      googleName: verified.name,
      googlePicture: verified.picture,
      uid: existing?.uid || uidForNew,
    });
    if (!r) return fail(403, "invite_required");
    signups?.settle(verified.sub); // no longer waiting
    if (r.created) {
      invites.member({ uid: r.uid, name: verified.name || r.username, email: verified.email, source: "google" });
    }
    if (isBlocked(r.uid)) return fail(403, "blocked");
    return {
      status: 200,
      body: { token: makeToken(r.uid), username: r.username, uid: r.uid, created: r.created, recoveryCode: r.recoveryCode },
    };
  } catch (e) {
    return fail(400, String(e.message));
  }
}

/** POST /account/signup/poll (and /account/google/poll): { status, body } for a poll token. */
export function pollSignup({ request, signups, accounts, isBlocked, makeToken }) {
  const r = signups.byToken(request);
  if (!r) return { status: 404, body: { error: "unknown_request" } };
  if (r.status !== "approved") return { status: 200, body: { status: r.status } };
  if (isBlocked(r.uid)) return { status: 403, body: { error: "blocked" } };
  const username = accounts.usernameOf(r.uid);
  return {
    status: 200,
    body: { status: "approved", token: makeToken(r.uid), name: r.name || username, username, uid: r.uid },
  };
}
