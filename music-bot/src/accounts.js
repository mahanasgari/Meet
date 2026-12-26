// Username + password accounts (home server only). An account ties a
// username to a uid, so a new device can log in and get that uid's token;
// the app's synced data is stored per uid.
import { randomBytes, randomInt, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GRACE_MS, GROUPS, PLANS, activePlan } from "./app_channels.js";

// No 0/O/1/I/L: recovery codes get written down and typed by hand.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const MAX_DATA = 2_000_000;

const hashSecret = (secret, salt) => scryptSync(secret, salt, 64).toString("hex");

function matches(secret, saltHex, hashHex) {
  const want = Buffer.from(hashHex || "", "hex");
  const got = scryptSync(secret, Buffer.from(saltHex || "", "hex"), 64);
  return want.length === got.length && timingSafeEqual(want, got);
}

const newRecoveryCode = () => {
  let s = "";
  for (const b of randomBytes(16)) s += ALPHABET[b % ALPHABET.length];
  return s.match(/.{4}/g).join("-");
};

const normalizeRecovery = (c) => {
  const s = String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return s.length === 16 ? s.match(/.{4}/g).join("-") : s;
};

const cleanName = (u) => String(u || "").trim().toLowerCase();
const DAY = 86_400_000;
const KEEP_ORDERS = 200;
/** Family seats: the owner and 4 others. */
export const FAMILY_SEATS = 5;

const DAY_MS = 86_400_000;

/** What a username may look like (signing up and changing it). */
export const USERNAME_RE = /^[a-z0-9_.]{3,24}$/;

/**
 * Names nobody gets: they would read as the app or its staff, or as a
 * part of a link. Checked on sign-up and on a change (old accounts keep theirs).
 */
export const RESERVED_USERNAMES = new Set([
  "admin", "administrator", "root", "system", "support", "help", "helpdesk", "staff", "team", "official",
  "moderator", "mod", "security", "abuse", "info", "contact", "feedback", "billing", "payments", "pay",
  "miniplayer", "mini_player", "mini.player", "mini", "bitchord", "music", "player", "app", "api", "www",
  "account", "accounts", "settings", "profile", "me", "you", "user", "users", "username", "login", "logout",
  "signup", "signin", "register", "invite", "invites", "friends", "friend", "share", "download", "downloads",
  "explore", "search", "home", "null", "undefined", "anonymous", "everyone", "nobody", "test", "tester",
]);

/** Why [name] can't be a new username ("bad_username", "reserved"), or null. */
export function usernameShapeProblem(name) {
  const n = cleanName(name);
  if (!USERNAME_RE.test(n) || n === "__proto__") return "bad_username";
  if (RESERVED_USERNAMES.has(n) || RESERVED_USERNAMES.has(n.replace(/[._]/g, ""))) return "reserved";
  return null;
}

export class AccountStore {
  /** [backend] (shared_docs): accounts kept in the synced store, shared by every server. */
  /** [dataDocs] (a SharedDocs): each account's library copy, synced too. */
  /**
   * [renameCooldownDays]: how often a username may change; [aliasDays]: how
   * long the old one still finds the account (sign-in, friends) and stays
   * closed to everyone else.
   */
  constructor({ dir, backend = null, dataDocs = null, importData = false, renameCooldownDays = 30, aliasDays = 30, now = Date.now }) {
    this.dir = dir;
    this.renameCooldownMs = Math.max(0, Number(renameCooldownDays) || 0) * DAY_MS;
    this.aliasMs = Math.max(0, Number(aliasDays) || 0) * DAY_MS;
    this.now = now;
    this.file = join(dir, "accounts.json");
    this.data = { users: {} };
    try {
      this.data = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      // first run
    }
    this.data.users = Object.assign(Object.create(null), this.data.users);
    this.backend = backend;
    if (backend) {
      this.data.users = backend.load();
      backend.onChange(() => (this.data.users = backend.load()));
    }
    this.dataDocs = dataDocs;
    // Home moves its existing library files in once.
    if (dataDocs && importData && dataDocs.count("account_data") === 0) {
      for (const u of Object.values(this.data.users)) {
        const f = this.#fileData(u.uid);
        if (f.data != null) dataDocs.put("account_data", u.uid, f, f.updatedAt || Date.now());
      }
    }
  }

  #fileData(uid) {
    try {
      const r = JSON.parse(readFileSync(join(this.dir, "data", `${uid}.json`), "utf8"));
      return { data: r.data ?? null, updatedAt: r.updatedAt || 0 };
    } catch {
      return { data: null, updatedAt: 0 };
    }
  }

  #save() {
    this.backend?.save(this.data.users);
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    renameSync(tmp, this.file);
  }

  /** Every account's uid. */
  uids() {
    return new Set(Object.values(this.data.users).map((u) => u.uid));
  }

  usernameOf(uid) {
    return Object.keys(this.data.users).find((n) => this.data.users[n].uid === uid) || null;
  }

  /** An account's old usernames that still lead to it ({ name, until }). */
  #liveAliases(u, now = this.now()) {
    return (Array.isArray(u?.aliases) ? u.aliases : []).filter((a) => a && typeof a.name === "string" && Date.parse(a.until) > now);
  }

  /**
   * The account key for [username]: the username itself, or the account
   * that had it until lately (its alias window). Null: nobody.
   */
  #keyOf(username) {
    const n = cleanName(username).replace(/^@/, "");
    if (!n) return null;
    if (Object.hasOwn(this.data.users, n)) return n;
    const now = this.now();
    for (const [k, u] of Object.entries(this.data.users)) {
      if (this.#liveAliases(u, now).some((a) => a.name === n)) return k;
    }
    return null;
  }

  #entry(username) {
    const k = this.#keyOf(username);
    return k ? this.data.users[k] : undefined;
  }

  /** The uid behind a username or a recent old one, or null. */
  uidOf(username) {
    return this.#entry(username)?.uid || null;
  }

  /** No account has [name], nor had it within the alias window, nor waits to. */
  #nameFree(name) {
    return !this.#keyOf(name) && !this.heldName?.(name);
  }

  /**
   * Whether [uid] may take [name] now: { ok: true } or { ok: false, error }
   * (bad_username, reserved, taken, same).
   */
  checkUsername(uid, name) {
    const n = cleanName(name).replace(/^@/, "");
    const mine = this.usernameOf(uid);
    if (mine && n === mine) return { ok: false, error: "same" };
    const shape = usernameShapeProblem(n);
    if (shape) return { ok: false, error: shape };
    const holder = this.#keyOf(n);
    // Their own old name (still held for them) may be taken back.
    if (holder && holder !== mine) return { ok: false, error: "taken" };
    // Asked for by a sign-up still waiting for the admin.
    if (!holder && this.heldName?.(n)) return { ok: false, error: "taken" };
    return { ok: true };
  }

  /** When [uid] may change the username next, and which old names still lead to it. */
  usernameInfo(uid) {
    const u = this.data.users[this.usernameOf(uid)];
    if (!u) return null;
    const now = this.now();
    const last = Date.parse(u.renamedAt || "");
    const next = Number.isFinite(last) ? last + this.renameCooldownMs : 0;
    return {
      renamedAt: u.renamedAt || null,
      nextChangeAt: next > now ? new Date(next).toISOString() : null,
      cooldownDays: Math.round(this.renameCooldownMs / DAY_MS),
      aliasDays: Math.round(this.aliasMs / DAY_MS),
      aliases: this.#liveAliases(u, now).map((a) => ({ name: a.name, until: a.until })),
    };
  }

  /**
   * Changes [uid]'s username to [name]. The account (uid, friends, photos,
   * library) stays; the old name keeps leading to it for the alias window
   * and nobody else can take it then. At most once per cooldown.
   * Returns { username, previous, nextChangeAt, aliasUntil }.
   */
  rename(uid, name) {
    const old = this.usernameOf(uid);
    if (!old) throw new Error("no_account");
    const u = this.data.users[old];
    const n = cleanName(name).replace(/^@/, "");
    const check = this.checkUsername(uid, n);
    if (!check.ok) throw new Error(check.error);
    const now = this.now();
    const last = Date.parse(u.renamedAt || "");
    if (Number.isFinite(last) && now - last < this.renameCooldownMs) {
      const e = new Error("too_soon");
      e.nextChangeAt = new Date(last + this.renameCooldownMs).toISOString();
      throw e;
    }
    const at = new Date(now).toISOString();
    const aliasUntil = new Date(now + this.aliasMs).toISOString();
    u.aliases = [
      ...this.#liveAliases(u, now).filter((a) => a.name !== n && a.name !== old),
      ...(this.aliasMs > 0 ? [{ name: old, until: aliasUntil }] : []),
    ].slice(-5);
    if (!u.aliases.length) delete u.aliases;
    u.renamedAt = at;
    u.usernameHistory = [...(Array.isArray(u.usernameHistory) ? u.usernameHistory : []), { from: old, to: n, at }].slice(-20);
    delete this.data.users[old];
    this.data.users[n] = u;
    this.#save();
    return {
      username: n,
      previous: old,
      nextChangeAt: new Date(now + this.renameCooldownMs).toISOString(),
      aliasUntil: this.aliasMs > 0 ? aliasUntil : null,
    };
  }

  /** What decides how a deletion is confirmed (no hashes). */
  record(uid) {
    const u = this.data.users[this.usernameOf(uid)];
    return u ? { googleSub: u.googleSub || null, noPassword: u.noPassword, ...(u.phone ? { phone: u.phone } : {}), ...(u.email ? { email: u.email } : {}) } : null;
  }

  checkPassword({ uid, password }) {
    const u = this.data.users[this.usernameOf(uid)];
    return Boolean(u) && matches(String(password ?? "").slice(0, 200), u.salt, u.hash);
  }

  /** Deletes the account (with its Google link) and its library copy. */
  remove(uid) {
    if (!/^[a-f0-9]{12}$/.test(uid)) throw new Error("bad_uid");
    this.dataDocs?.delete("account_data", uid);
    rmSync(join(this.dir, "data", `${uid}.json`), { force: true });
    for (const [name, u] of Object.entries(this.data.users)) if (u.uid === uid) delete this.data.users[name];
    this.#save();
  }

  /**
   * What Google tells us at each sign-in: its verified address becomes the
   * account's email when it has none (and no other account uses it), its name
   * the display name when none was chosen, its photo the picture.
   */
  #fromGoogle(u, { googleEmail, googleName, googlePicture }) {
    if (!u) return;
    if (googleEmail) u.googleEmail = googleEmail;
    const mail = String(googleEmail || "").trim().toLowerCase();
    if (!u.email && mail.includes("@") && !this.#findBy("email", mail)) u.email = mail;
    const nm = String(googleName || "").trim().slice(0, 40);
    if (nm && !u.displayName) u.displayName = nm;
    if (typeof googlePicture === "string" && /^https:\/\/[a-z0-9.-]*googleusercontent\.com\//.test(googlePicture)) u.picture = googlePicture.slice(0, 500);
  }

  /** The name shown in the app (1-40 characters; empty = the username). */
  setDisplayName(uid, displayName) {
    const name = this.usernameOf(uid);
    if (!name) throw new Error("no_account");
    const v = String(displayName ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 40);
    this.data.users[name].displayName = v || null;
    this.#save();
    return { displayName: v || null };
  }

  /**
   * The operator's choices for an account: [group] (which builds it gets) and
   * [plan] with [until] (ISO day or null = no end). Missing ones stay.
   */
  setAccess(uid, { group, plan, until } = {}) {
    const name = this.usernameOf(uid);
    if (!name) throw new Error("no_account");
    const u = this.data.users[name];
    if (group !== undefined && !GROUPS.includes(group)) throw new Error("bad_group");
    if (plan !== undefined && !PLANS.includes(plan)) throw new Error("bad_plan");
    let end = null;
    if (until) {
      const t = Date.parse(until);
      if (!Number.isFinite(t)) throw new Error("bad_until");
      end = new Date(t).toISOString();
    }
    if (group !== undefined) {
      if (group === "everyone") delete u.group;
      else u.group = group;
    }
    if (plan !== undefined) {
      // Out of a family it was in, and members back to their own plans.
      if (u.plan?.owner) {
        const owner = this.#user(u.plan.owner);
        if (owner?.family) owner.family.members = owner.family.members.filter((m) => m !== uid);
        delete u.savedPlan;
      }
      if (plan !== "family" && u.family) {
        for (const m of u.family.members || []) this.#restoreMember(m, Date.now());
        delete u.family;
      }
      if (plan === "free") delete u.plan;
      else u.plan = { id: plan, until: end, since: new Date().toISOString(), source: "operator" };
      if (plan === "family") u.family ||= { members: [] };
    }
    this.#save();
    return this.access(uid);
  }

  /**
   * { group, plan: { id, until } } of an account; the plan is the one in
   * force (3 days of grace after its end: grace: true). A Family member's plan
   * follows the owner's (plan.family: { role, owner }).
   */
  access(uid, now = Date.now()) {
    const u = this.data.users[this.usernameOf(uid)];
    const group = GROUPS.includes(u?.group) ? u.group : "everyone";
    if (u?.plan?.owner) {
      const owner = this.#user(u.plan.owner);
      const ok = owner?.plan?.id === "family" && !owner.plan.owner && (owner.family?.members || []).includes(uid);
      const p = ok ? activePlan(owner.plan, now, { graceMs: GRACE_MS }) : { id: "free", until: null };
      return { group, plan: p.id === "family" ? { ...p, family: { role: "member", owner: this.usernameOf(u.plan.owner) } } : p };
    }
    const p = activePlan(u?.plan, now, { graceMs: GRACE_MS });
    if (p.id === "family") p.family = { role: "owner", members: (u.family?.members || []).length };
    return { group, plan: p };
  }

  #user(uid) {
    return this.data.users[this.usernameOf(uid)] || null;
  }

  /** Was [orderId] already added to the account? */
  hasApplied(uid, orderId) {
    return Boolean(this.#user(uid)?.appliedOrders?.includes(orderId));
  }

  /**
   * Add [days] of [plan] (plus | family | gift) to an account, from
   * max(now, its end). [orderId] makes it idempotent: the same id never adds
   * twice. Plans of different worth are converted by [ratio] (Family days are
   * worth [ratio] Plus days; Gift = Plus): an account never drops to a lower
   * plan, the time it has moves to the higher one. Returns
   * { access, addedMs, plan, already }.
   */
  extendPlan(uid, { plan, days, orderId = null, source = "pay", ratio = 2 }, now = Date.now()) {
    const name = this.usernameOf(uid);
    if (!name) throw new Error("no_account");
    if (!["plus", "family", "gift"].includes(plan)) throw new Error("bad_plan");
    if (!Number.isFinite(days) || days <= 0 || days > 3660) throw new Error("bad_days");
    const u = this.data.users[name];
    if (orderId && u.appliedOrders?.includes(orderId)) return { access: this.access(uid, now), addedMs: 0, plan: u.plan?.id, already: true };
    if (u.plan?.owner) {
      // In a family that is still on: leave it first. A family that ended
      // (or that no longer lists this account) holds nothing: the account
      // gets its own time back and goes on from there.
      if (this.inActiveFamily(uid, now)) throw new Error("in_family");
      this.#detachMember(uid, now);
    }
    const tier = (id) => (id === "family" ? Math.max(1, Number(ratio) || 2) : id === "free" ? 0 : 1);
    // A plan in grace still counts: renewing then keeps its days running on.
    const cur = activePlan(u.plan, now, { graceMs: GRACE_MS });
    let final = plan;
    if (cur.id !== "free" && (tier(cur.id) > tier(plan) || (tier(cur.id) === tier(plan) && plan === "gift"))) final = cur.id;
    if (cur.id !== "free" && !cur.until) throw new Error("no_end_plan");
    const addedMs = Math.round((days * DAY * tier(plan)) / tier(final));
    let until = null;
    if (cur.id === "free" || cur.until) {
      const left = cur.id === "free" ? 0 : Math.max(0, Date.parse(cur.until) - now);
      until = new Date(now + Math.round((left * tier(cur.id)) / tier(final)) + addedMs).toISOString();
    }
    const since = cur.id === final && u.plan?.since ? u.plan.since : new Date(now).toISOString();
    u.plan = { id: final, until, since, source };
    if (final === "family") u.family ||= { members: [] };
    if (orderId) u.appliedOrders = [...(u.appliedOrders || []), orderId].slice(-KEEP_ORDERS);
    this.#save();
    return { access: this.access(uid, now), addedMs, plan: final, already: false };
  }

  /**
   * Take back what an order added (a refund): its end moves back [ms] (time
   * of [plan], the plan it was added as; converted by [ratio] if the account
   * has moved to a plan of other worth since). For a Family member, the
   * frozen time of their own plan shrinks instead.
   */
  removePlanDays(uid, { orderId, ms, plan = null, ratio = 2 }, now = Date.now()) {
    const name = this.usernameOf(uid);
    if (!name) throw new Error("no_account");
    const u = this.data.users[name];
    if (!orderId || !u.appliedOrders?.includes(orderId)) throw new Error("not_applied");
    if (u.revokedOrders?.includes(orderId)) return this.access(uid, now);
    u.revokedOrders = [...(u.revokedOrders || []), orderId].slice(-KEEP_ORDERS);
    const tier = (id) => (id === "family" ? Math.max(1, Number(ratio) || 2) : id === "free" ? 0 : 1);
    const worth = (to) => {
      const raw = Math.max(0, Number(ms) || 0);
      return plan && tier(to) > 0 ? Math.round((raw * tier(plan)) / tier(to)) : raw;
    };
    if (u.plan?.owner) {
      const s = u.savedPlan;
      if (s && s.ms != null) {
        s.ms -= worth(s.id);
        if (s.ms <= 0) delete u.savedPlan;
      }
    } else if (u.plan && u.plan.until) {
      const end = Date.parse(u.plan.until) - worth(u.plan.id);
      if (end <= now) {
        // Members go back to their own plans: the family is gone.
        for (const m of u.family?.members || []) this.#restoreMember(m, now);
        delete u.plan;
        delete u.family;
      } else u.plan.until = new Date(end).toISOString();
    }
    this.#save();
    return this.access(uid, now);
  }

  // --- Family: the owner (who paid) and up to 4 members. A member's record
  // only says whose family it is in; the end date is always the owner's.

  /** { role: owner|member, owner, members: [{uid, username, name}] } or null. */
  family(uid, now = Date.now()) {
    const u = this.#user(uid);
    if (!u) return null;
    const ownerUid = u.plan?.owner || (u.plan?.id === "family" ? uid : null);
    if (!ownerUid) return null;
    const owner = this.#user(ownerUid);
    if (!owner || owner.plan?.id !== "family") return null;
    const members = (owner.family?.members || []).map((m) => ({ uid: m, username: this.usernameOf(m), name: this.#user(m)?.displayName || null }));
    if (ownerUid !== uid && !members.some((m) => m.uid === uid)) return null;
    const p = activePlan(owner.plan, now, { graceMs: GRACE_MS });
    return {
      role: ownerUid === uid ? "owner" : "member",
      owner: { uid: ownerUid, username: this.usernameOf(ownerUid), name: owner.displayName || null },
      members,
      seats: FAMILY_SEATS,
      active: p.id === "family",
      until: owner.plan.until || null,
    };
  }

  /** Can [memberUid] join a family? Throws the reason. */
  checkJoin(ownerUid, memberUid, now = Date.now()) {
    const owner = this.#user(ownerUid);
    const m = this.#user(memberUid);
    if (!owner || !m) throw new Error("no_account");
    if (ownerUid === memberUid) throw new Error("self");
    if (owner.plan?.owner || activePlan(owner.plan, now, { graceMs: GRACE_MS }).id !== "family") throw new Error("no_family");
    if ((owner.family?.members || []).includes(memberUid)) throw new Error("already_member");
    if (m.plan?.owner && this.inActiveFamily(memberUid, now)) throw new Error("in_family");
    // A Family plan in its grace days still has its own members.
    if (!m.plan?.owner && m.plan?.id === "family" && activePlan(m.plan, now, { graceMs: GRACE_MS }).id === "family") throw new Error("owns_family");
    if ((owner.family?.members || []).length >= FAMILY_SEATS - 1) throw new Error("family_full");
  }

  /**
   * [memberUid] joins [ownerUid]'s family. Time they have on their own plan is
   * frozen and given back when they leave.
   */
  joinFamily(ownerUid, memberUid, now = Date.now()) {
    this.checkJoin(ownerUid, memberUid, now);
    const owner = this.#user(ownerUid);
    const m = this.#user(memberUid);
    // Still listed in a family that ended: out of it first (own time back).
    if (m.plan?.owner) this.#detachMember(memberUid, now);
    const own = activePlan(m.plan, now);
    if (own.id !== "free") m.savedPlan = { id: own.id, ms: own.until ? Math.max(0, Date.parse(own.until) - now) : null, source: m.plan.source || null };
    m.plan = { id: "family", owner: ownerUid, since: new Date(now).toISOString() };
    owner.family ||= { members: [] };
    owner.family.members.push(memberUid);
    this.#save();
    return this.family(memberUid, now);
  }

  /** Is [uid] a member of a family whose plan is in force (grace included)? */
  inActiveFamily(uid, now = Date.now()) {
    const fam = this.family(uid, now);
    return Boolean(fam && fam.role === "member" && fam.active);
  }

  /** Out of whatever family the record names (it may have ended), own plan back. */
  #detachMember(memberUid, now) {
    const m = this.#user(memberUid);
    if (!m?.plan?.owner) return;
    const owner = this.#user(m.plan.owner);
    if (owner?.family?.members) owner.family.members = owner.family.members.filter((x) => x !== memberUid);
    this.#restoreMember(memberUid, now);
  }

  #restoreMember(memberUid, now) {
    const m = this.#user(memberUid);
    if (!m) return;
    const s = m.savedPlan;
    if (s && PLANS.includes(s.id)) m.plan = { id: s.id, until: s.ms == null ? null : new Date(now + s.ms).toISOString(), since: new Date(now).toISOString(), source: s.source || "restored" };
    else delete m.plan;
    delete m.savedPlan;
  }

  /** The owner removes a member, or a member leaves ([memberUid] = themselves). */
  leaveFamily(ownerUid, memberUid, now = Date.now()) {
    const owner = this.#user(ownerUid);
    const m = this.#user(memberUid);
    if (!owner || !m || m.plan?.owner !== ownerUid) throw new Error("not_member");
    owner.family.members = (owner.family?.members || []).filter((x) => x !== memberUid);
    this.#restoreMember(memberUid, now);
    this.#save();
    return this.access(memberUid, now);
  }

  /** Every account's uid with [group] (team / beta). */
  uidsInGroup(groups) {
    return Object.values(this.data.users).filter((u) => groups.includes(u.group)).map((u) => u.uid);
  }

  /** Public profile fields (no hashes). */
  profile(username) {
    const u = this.#entry(username);
    if (!u) return null;
    return {
      uid: u.uid,
      googleSub: u.googleSub || null,
      googleEmail: u.googleEmail || null,
      phone: u.phone || null,
      email: u.email || null,
      displayName: u.displayName || null,
      picture: u.picture || null,
      hasPassword: u.noPassword !== true,
      createdAt: u.createdAt || null,
      lastLoginAt: u.lastLoginAt || null,
    };
  }

  /**
   * Why a new account can't have these (bad_username, bad_password, reserved,
   * taken), or null. [overPending]: a name only a waiting sign-up asked for
   * counts as free.
   */
  newAccountProblem(username, password, { overPending = false } = {}) {
    const name = cleanName(username);
    const shape = usernameShapeProblem(name);
    if (shape === "bad_username") return shape;
    const pw = String(password ?? "");
    if (pw.length < 8 || pw.length > 200) return "bad_password";
    if (shape) return shape;
    return (overPending ? this.#keyOf(name) : !this.#nameFree(name)) ? "taken" : null;
  }

  /** A new recovery code and what gets stored of it. */
  newRecovery() {
    const recoveryCode = newRecoveryCode();
    const recoverySalt = randomBytes(16).toString("hex");
    return { recoveryCode, stored: { recoverySalt, recoveryHash: hashSecret(recoveryCode, Buffer.from(recoverySalt, "hex")) } };
  }

  /** A changed password ends what else could still sign in (set by SignupStore). */
  #passwordChanged(uid) {
    this.onPasswordChange?.(uid);
  }

  /**
   * The hashes an account keeps, made before the account is (a sign-up that
   * waits for the admin never stores the password). The recovery code is
   * returned once, apart from what gets stored.
   */
  newCredentials(password) {
    const salt = randomBytes(16).toString("hex");
    const { recoveryCode, stored } = this.newRecovery();
    return { recoveryCode, credentials: { salt, hash: hashSecret(String(password), Buffer.from(salt, "hex")), ...stored } };
  }

  checkCredentials(credentials, password) {
    return matches(String(password ?? "").slice(0, 200), credentials?.salt, credentials?.hash || "00");
  }

  /**
   * An approved username sign-up. Its name was held for it; should it be
   * taken anyway (somebody with an invite code took it), it gets a number.
   * Returns { uid, username }.
   */
  createFromCredentials({ username, uid, credentials }) {
    const base = cleanName(username);
    let name = base;
    for (let n = 1; this.#keyOf(name) && n < 100; n++) {
      const next = `${base.slice(0, 22)}${n}`;
      if (this.#nameFree(next)) name = next;
    }
    if (this.#keyOf(name)) throw new Error("taken");
    const { salt, hash, recoverySalt, recoveryHash } = credentials;
    this.data.users[name] = { uid, salt, hash, recoverySalt, recoveryHash, noPassword: false, createdAt: new Date().toISOString(), lastLoginAt: null };
    this.#save();
    return { uid, username: name };
  }

  /** [system]: a name the server picked (user1234), not typed by someone. */
  signup({ username, password, uid, system = false, overPending = false }) {
    const name = cleanName(username);
    const pw = String(password ?? "");
    if (this.usernameOf(uid)) throw new Error("has_account");
    // A name someone just left is still theirs for a while ("taken").
    const problem = this.newAccountProblem(name, pw, { overPending });
    if (problem && !(system && problem === "reserved")) throw new Error(problem);
    const recoveryCode = newRecoveryCode();
    const salt = randomBytes(16).toString("hex");
    const recoverySalt = randomBytes(16).toString("hex");
    this.data.users[name] = {
      uid,
      salt,
      hash: hashSecret(pw, Buffer.from(salt, "hex")),
      recoverySalt,
      recoveryHash: hashSecret(recoveryCode, Buffer.from(recoverySalt, "hex")),
      noPassword: false,
      createdAt: new Date().toISOString(),
      lastLoginAt: null,
    };
    this.#save();
    return { recoveryCode };
  }

  login({ username, password }) {
    const u = this.#entry(username);
    // Same work for unknown names so timing doesn't reveal them.
    const ok = matches(String(password ?? "").slice(0, 200), u?.salt, u?.hash || "00");
    if (!u || !ok) return null;
    u.lastLoginAt = new Date().toISOString();
    this.#save();
    return u.uid;
  }

  recover({ username, recoveryCode, newPassword }) {
    const u = this.#entry(username);
    const pw = String(newPassword ?? "");
    if (pw.length < 8 || pw.length > 200) return null;
    const ok = matches(normalizeRecovery(recoveryCode), u?.recoverySalt, u?.recoveryHash || "00");
    if (!u || !ok) return null;
    const salt = randomBytes(16).toString("hex");
    u.salt = salt;
    u.hash = hashSecret(pw, Buffer.from(salt, "hex"));
    u.noPassword = false;
    this.#save();
    this.#passwordChanged(u.uid);
    return u.uid;
  }

  /** Open registration: brand-new uid + username/password (no invite). */
  registerOpen({ username, password, overPending = false }) {
    const uid = randomBytes(6).toString("hex");
    const { recoveryCode } = this.signup({ username, password, uid, overPending });
    return { uid, recoveryCode };
  }

  /** Logged-in password change (must know the current password). */
  changePassword({ uid, currentPassword, newPassword }) {
    const name = this.usernameOf(uid);
    if (!name) throw new Error("no_account");
    const u = this.data.users[name];
    const ok = matches(String(currentPassword ?? "").slice(0, 200), u.salt, u.hash);
    if (!ok) throw new Error("wrong_password");
    const pw = String(newPassword ?? "");
    if (pw.length < 8 || pw.length > 200) throw new Error("bad_password");
    const salt = randomBytes(16).toString("hex");
    u.salt = salt;
    u.hash = hashSecret(pw, Buffer.from(salt, "hex"));
    u.noPassword = false;
    this.#save();
    this.#passwordChanged(u.uid);
    return true;
  }

  /**
   * Admin: set a user's password without the current one (a friend locked
   * out with no recovery code). Master token only (POST /account/admin/password).
   */
  adminSetPassword({ username, newPassword }) {
    const u = this.#entry(username);
    if (!u) throw new Error("no_account");
    const pw = String(newPassword ?? "");
    if (pw.length < 8 || pw.length > 200) throw new Error("bad_password");
    const salt = randomBytes(16).toString("hex");
    u.salt = salt;
    u.hash = hashSecret(pw, Buffer.from(salt, "hex"));
    u.noPassword = false;
    this.#save();
    this.#passwordChanged(u.uid);
    return true;
  }

  /** Issue a new recovery code; old one stops working. Shown once. */
  rotateRecovery({ uid, password }) {
    const name = this.usernameOf(uid);
    if (!name) throw new Error("no_account");
    const u = this.data.users[name];
    const ok = matches(String(password ?? "").slice(0, 200), u.salt, u.hash);
    if (!ok) throw new Error("wrong_password");
    const recoveryCode = newRecoveryCode();
    const recoverySalt = randomBytes(16).toString("hex");
    u.recoverySalt = recoverySalt;
    u.recoveryHash = hashSecret(recoveryCode, Buffer.from(recoverySalt, "hex"));
    this.#save();
    return { recoveryCode };
  }

  findByGoogleSub(sub) {
    if (!sub) return null;
    for (const [username, u] of Object.entries(this.data.users)) {
      if (u.googleSub === sub) return { username, ...u };
    }
    return null;
  }

  /** Attach Google identity to an existing account uid. */
  linkGoogle({ uid, googleSub, googleEmail, googleName, googlePicture }) {
    const name = this.usernameOf(uid);
    if (!name) throw new Error("no_account");
    const other = this.findByGoogleSub(googleSub);
    if (other && other.uid !== uid) throw new Error("google_taken");
    const u = this.data.users[name];
    u.googleSub = googleSub;
    this.#fromGoogle(u, { googleEmail, googleName, googlePicture });
    this.#save();
    return { username: name, uid };
  }

  /**
   * Login with a verified Google subject. If unknown and [uid] is provided
   * (fresh invite), create a passwordless-linked account shell — caller should
   * have already minted the invite uid. Username is derived from email local-part.
   */
  loginOrRegisterGoogle({ googleSub, googleEmail, googleName, googlePicture, uid = null }) {
    const existing = this.findByGoogleSub(googleSub);
    if (existing) {
      existing.lastLoginAt = new Date().toISOString();
      this.#fromGoogle(this.data.users[existing.username], { googleEmail, googleName, googlePicture });
      this.#save();
      return { uid: existing.uid, username: this.usernameOf(existing.uid), created: false };
    }
    if (!uid) return null; // need invite/open registration first
    if (this.usernameOf(uid)) {
      // Invite device already has username/password — just link.
      this.linkGoogle({ uid, googleSub, googleEmail, googleName, googlePicture });
      return { uid, username: this.usernameOf(uid), created: false };
    }
    // Create a Google-backed account: random unusable password hash + email username.
    let base = cleanName((googleEmail || "").split("@")[0]).replace(/[^a-z0-9_.]/g, "") || "user";
    if (base.length < 3) base = `g_${base}`;
    let name = base.slice(0, 20);
    let n = 0;
    const usable = () => this.#nameFree(name) && !usernameShapeProblem(name);
    while (!usable() && n < 50) {
      n++;
      name = `${base.slice(0, 18)}${n}`;
    }
    if (!usable()) throw new Error("taken");
    const salt = randomBytes(16).toString("hex");
    const recoveryCode = newRecoveryCode();
    const recoverySalt = randomBytes(16).toString("hex");
    // Password login disabled until they set one via recover/change — store random hash.
    const randomPw = randomBytes(24).toString("hex");
    this.data.users[name] = {
      uid,
      salt,
      hash: hashSecret(randomPw, Buffer.from(salt, "hex")),
      recoverySalt,
      recoveryHash: hashSecret(recoveryCode, Buffer.from(recoverySalt, "hex")),
      googleSub,
      googleEmail: googleEmail || null,
      noPassword: true, // until one is set (recover / admin)
      createdAt: new Date().toISOString(),
      lastLoginAt: new Date().toISOString(),
    };
    this.#fromGoogle(this.data.users[name], { googleEmail, googleName, googlePicture });
    this.#save();
    return { uid, username: name, created: true, recoveryCode };
  }

  // --- Verified phone / email (normalized by verify_codes.js; one account each).

  #findBy(field, value) {
    if (!value) return null;
    for (const [username, u] of Object.entries(this.data.users)) if (u[field] === value) return { username, ...u };
    return null;
  }

  findByPhone(phone) {
    return this.#findBy("phone", phone);
  }

  findByEmail(email) {
    return this.#findBy("email", email);
  }

  /**
   * The account a verified email signs in to: the one it was confirmed for,
   * else the one whose Google sign-in has that address.
   */
  findForEmail(email) {
    const mail = String(email || "").trim().toLowerCase();
    if (!mail) return null;
    const own = this.#findBy("email", mail);
    if (own) return own;
    for (const [username, u] of Object.entries(this.data.users)) {
      // An account that confirmed another address since is not this one's.
      if (!u.email && u.googleSub && String(u.googleEmail || "").trim().toLowerCase() === mail) return { username, ...u };
    }
    return null;
  }

  #link(uid, field, value) {
    const name = this.usernameOf(uid);
    if (!name) throw new Error("no_account");
    const other = this.#findBy(field, value);
    if (other && other.uid !== uid) throw new Error(`${field}_taken`);
    this.data.users[name][field] = value;
    this.#save();
  }

  setPhone(uid, phone) {
    this.#link(uid, "phone", phone);
  }

  setEmail(uid, email) {
    this.#link(uid, "email", email);
  }

  /**
   * Sign-in by a verified phone: its account, else a new one with [uid], no
   * usable password, and a "user1234" name.
   */
  loginOrRegisterPhone({ phone, uid = null }) {
    return this.#loginOrRegisterBy("phone", phone, uid);
  }

  /** The same for a verified email (sign-in by a code sent to it). */
  loginOrRegisterEmail({ email, uid = null }) {
    return this.#loginOrRegisterBy("email", email, uid);
  }

  #loginOrRegisterBy(field, value, uid) {
    const existing = field === "email" ? this.findForEmail(value) : this.#findBy(field, value);
    if (existing) {
      if (field === "email") this.data.users[existing.username].email = value;
      this.data.users[existing.username].lastLoginAt = new Date().toISOString();
      this.#save();
      return { uid: existing.uid, username: existing.username, created: false };
    }
    if (!uid) return null;
    if (this.usernameOf(uid)) throw new Error("has_account");
    let name;
    for (let n = 0; !name || !this.#nameFree(name); n++) name = `user${randomInt(1000, n < 20 ? 10_000 : 100_000_000)}`;
    const { recoveryCode } = this.signup({ username: name, password: randomBytes(24).toString("hex"), uid, system: true });
    Object.assign(this.data.users[name], { [field]: value, noPassword: true, lastLoginAt: new Date().toISOString() });
    this.#save();
    return { uid, username: name, created: true, recoveryCode };
  }

  /** Password reset after a code proved the account's phone or email. */
  resetPassword({ uid, newPassword }) {
    const name = this.usernameOf(uid);
    if (!name) throw new Error("no_account");
    this.adminSetPassword({ username: name, newPassword });
  }

  getData(uid) {
    if (this.dataDocs) {
      const r = this.dataDocs.get("account_data", uid);
      if (r) return { data: r.data ?? null, updatedAt: r.updatedAt || 0 };
    }
    return this.#fileData(uid);
  }

  putData(uid, data, now = Date.now()) {
    const text = JSON.stringify({ data, updatedAt: now });
    if (text.length > MAX_DATA) throw new Error("too_big");
    this.dataDocs?.put("account_data", uid, { data, updatedAt: now }, now);
    const d = join(this.dir, "data");
    mkdirSync(d, { recursive: true });
    const file = join(d, `${uid}.json`);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, file);
    return now;
  }
}
