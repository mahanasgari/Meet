// Beta sign-up by approval (registration mode "approval"): a new Google or
// phone user leaves a request the admin approves or rejects (dashboard or Telegram);
// the app polls with a secret token until then. Requests are made and decided
// on the home server only; they sync like the other shared records.
import { createHash, randomBytes } from "node:crypto";

// No 0/O/1/I/L, as elsewhere.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const newId = () => Array.from(randomBytes(10), (b) => ALPHABET[b % ALPHABET.length]).join("");
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** A record without what only the server needs. */
const publicRecord = ({ tokenHash, ...r }) => r;

export class SignupStore {
  /**
   * [accounts] the AccountStore approved users are created in; [backend]
   * (shared_docs) keeps the requests, keyed by Google sub or "phone:09…"; [onNew](request)
   * runs once per new request.
   */
  constructor({ accounts, invites = null, backend = null, onNew = null, now = Date.now }) {
    this.accounts = accounts;
    this.invites = invites; // approved users get a Users-list entry (block/remove)
    this.backend = backend;
    this.onNew = onNew;
    this.now = now;
    this.data = backend ? backend.load() : {};
    backend?.onChange(() => (this.data = backend.load()));
  }

  #save() {
    this.backend?.save(this.data);
  }

  #byId(id) {
    return Object.values(this.data).find((r) => r.id === id) || null;
  }

  /**
   * A sign-in by a Google user who has no account: makes their request, or
   * reuses it. Returns the new poll token; the previous one stops working.
   */
  request({ sub, email, name, picture }) {
    return this.#request(sub, { email: email || null, name: name || null, picture: picture || null });
  }

  /** The same for a verified phone number that has no account. */
  requestPhone(phone) {
    return this.#request(`phone:${phone}`, { phone });
  }

  /** The same for a verified email (sign-in by email code). */
  requestEmail(email) {
    return this.#request(`email:${email}`, { email, byEmail: true });
  }

  #request(sub, fields) {
    let r = this.data[sub];
    // Approved once but the account no longer has this Google identity.
    const isNew = !r || r.status === "approved";
    if (isNew) {
      r = this.data[sub] = {
        id: newId(), sub, createdAt: new Date(this.now()).toISOString(),
        status: "pending", decidedAt: null, decidedBy: null, uid: null,
      };
    }
    const token = randomBytes(32).toString("base64url");
    Object.assign(r, fields, { tokenHash: sha256(token) });
    this.#save();
    if (isNew) {
      try {
        Promise.resolve(this.onNew?.(publicRecord(r))).catch((e) => console.error("[signups] notify:", e.message));
      } catch (e) {
        console.error("[signups] notify:", e.message);
      }
    }
    return { token, request: publicRecord(r) };
  }

  /** The request this poll token belongs to, or null. */
  byToken(token) {
    if (typeof token !== "string" || !token) return null;
    const hash = sha256(token);
    const r = Object.values(this.data).find((x) => x.tokenHash === hash);
    return r ? publicRecord(r) : null;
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
    return Object.values(this.data)
      .filter((r) => status !== "pending" || r.status === "pending")
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map(publicRecord);
  }

  /** Creates the account and marks the request. Repeating changes nothing. */
  approve(id, by = "admin") {
    const r = this.#byId(id);
    if (!r) return null;
    if (r.status !== "approved") {
      const uid = randomBytes(6).toString("hex");
      const a = r.phone
        ? this.accounts.loginOrRegisterPhone({ phone: r.phone, uid })
        : r.byEmail
          ? this.accounts.loginOrRegisterEmail({ email: r.email, uid })
          : this.accounts.loginOrRegisterGoogle({ googleSub: r.sub, googleEmail: r.email, googleName: r.name, googlePicture: r.picture, uid });
      const source = r.phone ? "phone" : r.byEmail ? "email" : "google";
      this.invites?.member({ uid: a.uid, name: r.name || (source !== "google" ? a.username : null), email: r.email, source });
      Object.assign(r, { status: "approved", uid: a.uid, decidedAt: new Date(this.now()).toISOString(), decidedBy: by });
      this.#save();
    }
    return publicRecord(r);
  }

  /** An approved request stays approved: the account already exists. */
  reject(id, by = "admin") {
    const r = this.#byId(id);
    if (!r) return null;
    if (r.status === "pending") {
      Object.assign(r, { status: "rejected", decidedAt: new Date(this.now()).toISOString(), decidedBy: by });
      this.#save();
    }
    return publicRecord(r);
  }
}

/**
 * A verified Google identity signing in (POST /account/google and /desktop):
 * returns { status, body }. A mirror ([isMirror], answering because home is
 * down) only logs existing accounts in: home decides who gets a new one.
 */
export function googleSignIn({ verified, inviteCode, holderUid = null, accounts, invites, signups, isMirror, isBlocked, makeToken }) {
  const fail = (status, error) => ({ status, body: { error } });
  const existing = accounts.findByGoogleSub(verified.sub);
  let uidForNew = null;
  // Someone who already came in with a friend's invite (this device holds
  // its token, no account yet) was let in: Google makes their account on
  // that uid (their invite shows as joined) instead of queueing them.
  const held = !existing && holderUid && !accounts.usernameOf(holderUid)
    ? invites.list?.().find((e) => e.uid === holderUid && !e.disabled && (e.redeemed || 0) > 0 && e.maxRedeems !== 0)
    : null;
  if (!existing && held && !isBlocked(holderUid)) {
    if (isMirror) return fail(503, "home_unreachable");
    if (invites.registrationMode() === "disabled") return fail(403, "registration_disabled");
    uidForNew = holderUid;
  } else if (!existing) {
    if (isMirror) return fail(503, "home_unreachable");
    const mode = invites.registrationMode();
    if (mode === "disabled") return fail(403, "registration_disabled");
    if (mode === "approval") {
      const { token, request } = signups.request(verified);
      return { status: 202, body: { pending: true, request: token, email: request.email, name: request.name } };
    }
    if (mode === "invite_only") {
      // An invite whose uid already has an account is that person's: using
      // it here would attach the caller's Google account to theirs (admin
      // invites can be redeemed again and again). Checked before redeeming.
      const known = inviteCode ? invites.peek?.(inviteCode) : null;
      if (known && accounts.usernameOf(known.uid)) return fail(403, "invite_used");
      const entry = inviteCode ? invites.redeem(inviteCode) : null;
      if (!entry) return fail(403, "invite_required");
      if (entry.disabled) return fail(403, "blocked");
      uidForNew = entry.uid;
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
