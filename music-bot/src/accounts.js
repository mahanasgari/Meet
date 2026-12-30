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
/** Links to shared playlists: so many, so long (as text) with the songs they had; then without those. */
const MAX_LINKS = 1_000;
const MAX_LINKS_TEXT = 500_000;

const withoutSongs = (links) => Object.fromEntries(Object.entries(links).map(([key, { songs: _, ...link }]) => [key, link]));

/** The links that can be links ("songs" may be left out of one: not known). */
function cleanLinks(links) {
  const good = Object.fromEntries(Object.entries(links)
    .filter(([key, v]) => key.length <= 200 && v && typeof v === "object" && typeof v.id === "string" && v.id.length <= 64)
    .slice(0, MAX_LINKS));
  if (JSON.stringify(good).length <= MAX_LINKS_TEXT) return good;
  return Object.fromEntries(Object.entries(good).map(([key, { id, at }]) => [key, { id, at }]));
}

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

const GMAIL_RE = /@(gmail|googlemail)\.com$/;
/** One spelling per Gmail mailbox: dots and "+…" in the name don't count there. */
const mailbox = (mail) => (GMAIL_RE.test(mail) ? `${mail.split("@")[0].split("+")[0].replace(/\./g, "")}@gmail.com` : mail);

export class AccountStore {
  /** [backend] (shared_docs): accounts kept in the synced store, shared by every server. */
  /** [dataDocs] (a SharedDocs): each account's library copy, synced too. */
  /**
   * [renameCooldownDays]: how often a username may change; [aliasDays]: how
   * long the old one still finds the account (sign-in, friends) and stays
   * closed to everyone else.
   */
  constructor({ dir, backend = null, dataDocs = null, importData = false, renameCooldownDays = 30, aliasDays = 30, lockedTo = 0, now = Date.now }) {
    this.dir = dir;
    /** Names of so many characters or fewer are only given by the operator (rename, given). */
    this.lockedTo = Math.max(0, Number(lockedTo) || 0);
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
    // The name found last time, if it is still theirs (asked for on most requests).
    const last = this.#names.get(uid);
    if (last && this.data.users[last]?.uid === uid) return last;
    const name = Object.keys(this.data.users).find((n) => this.data.users[n].uid === uid) || null;
    if (name) this.#names.set(uid, name);
    else this.#names.delete(uid);
    return name;
  }
  #names = new Map(); // uid -> username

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

  /** As usernameShapeProblem, and short names are locked ("reserved"). */
  #shapeProblem(name) {
    return usernameShapeProblem(name) || (cleanName(name).length <= this.lockedTo ? "reserved" : null);
  }

  /**
   * Whether [uid] may take [name] now: { ok: true } or { ok: false, error }
   * (bad_username, reserved, taken, same).
   */
  checkUsername(uid, name, { given = false } = {}) {
    const n = cleanName(name).replace(/^@/, "");
    const mine = this.usernameOf(uid);
    if (mine && n === mine) return { ok: false, error: "same" };
    const holder = this.#keyOf(n);
    // A short one they had until lately is still theirs.
    const shape = given || (mine && holder === mine) ? usernameShapeProblem(n) : this.#shapeProblem(n);
    if (shape) return { ok: false, error: shape };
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
   * [given]: by the operator, who may give a locked name, at any time.
   * Returns { username, previous, nextChangeAt, aliasUntil }.
   */
  rename(uid, name, { given = false } = {}) {
    const old = this.usernameOf(uid);
    if (!old) throw new Error("no_account");
    const u = this.data.users[old];
    const n = cleanName(name).replace(/^@/, "");
    const check = this.checkUsername(uid, n, { given });
    if (!check.ok) throw new Error(check.error);
    const now = this.now();
    const last = Date.parse(u.renamedAt || "");
    if (!given && Number.isFinite(last) && now - last < this.renameCooldownMs) {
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
    // Their seat in a family is free again; a family of theirs is over, and
    // its members get their own time back.
    this.#settle(this.now());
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
   * [plan] with [until] (ISO day or null = no end). Missing ones stay, and so
   * does a plan that is already the one in force (the dashboard sends the plan
   * along when only the group changes). Time frozen by a family is never
   * dropped: it starts when the plan set here ends (at once for "free").
   */
  setAccess(uid, { group, plan, until } = {}, now = this.now()) {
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
    if (plan !== undefined) {
      const cur = this.access(uid, now).plan;
      const day = /^\d{4}-\d\d-\d\d$/.test(String(until || ""));
      if (plan === cur.id && (plan === "free" ? true : end === null ? !cur.until : day ? String(cur.until || "").slice(0, 10) === until : cur.until === end)) plan = undefined;
    }
    if (group !== undefined) {
      if (group === "everyone") delete u.group;
      else u.group = group;
    }
    if (plan !== undefined) {
      // Out of a family it was in, and members back to their own plans.
      if (u.plan?.owner) {
        const owner = this.#user(u.plan.owner);
        if (owner?.family?.members) owner.family.members = owner.family.members.filter((m) => m !== uid);
      }
      if (plan !== "family" && u.family) {
        for (const m of u.family.members || []) this.#restoreMember(m, now, { ended: uid });
        delete u.family;
      }
      if (plan === "free") delete u.plan;
      else u.plan = { id: plan, until: end, since: new Date(now).toISOString(), source: "operator" };
      if (plan === "family") u.family ||= { members: [] };
      delete u.familyEndedAt;
      this.#thaw(u, now);
    }
    this.#save();
    return this.access(uid, now);
  }

  /**
   * { group, plan: { id, until } } of an account; the plan is the one in
   * force (3 days of grace after its end: grace: true). A Family member's plan
   * follows the owner's (plan.family: { role, owner }). Their own time counts
   * from the moment no family is in force for them, also in the minute before
   * settleFamilies() writes it down (and on a mirror, which never does).
   */
  access(uid, now = Date.now()) {
    const u = this.data.users[this.usernameOf(uid)];
    const group = GROUPS.includes(u?.group) ? u.group : "everyone";
    if (u?.plan?.owner) {
      const p = this.#familyPlan(u, now);
      if (p) return { group, plan: { ...p, family: { role: "member", owner: this.usernameOf(u.plan.owner) } } };
    }
    const due = this.#dueTime(u, now);
    if (due) return { group, plan: { id: due.id, until: due.ms == null ? null : new Date(now + due.ms).toISOString() } };
    if (u?.plan?.owner) return { group, plan: { id: "free", until: null } };
    const p = activePlan(u?.plan, now, { graceMs: GRACE_MS });
    if (p.id === "family") p.family = { role: "owner", members: (u.family?.members || []).length };
    return { group, plan: p };
  }

  #user(uid) {
    return this.data.users[this.usernameOf(uid)] || null;
  }

  /** The Family plan a member record is in, or null when none is in force for it. */
  #familyPlan(u, now, owner = this.#user(u.plan.owner)) {
    if (owner?.plan?.id !== "family" || owner.plan.owner || !(owner.family?.members || []).includes(u.uid)) return null;
    const p = activePlan(owner.plan, now, { graceMs: GRACE_MS });
    return p.id === "family" ? p : null;
  }

  /**
   * The frozen time (savedPlan) of [u] that should be running: they have some,
   * and neither a family nor a plan of their own is in force.
   */
  #dueTime(u, now) {
    const s = u?.savedPlan;
    if (!s || s.id === "free" || !PLANS.includes(s.id)) return null;
    if (u.plan?.owner) return this.#familyPlan(u, now) ? null : s;
    // An owner's members keep the 3 days of grace; a plan of one's own needs none.
    return activePlan(u.plan, now, { graceMs: u.plan?.id === "family" ? GRACE_MS : 0 }).id === "free" ? s : null;
  }

  /** Someone in no family whose plan ended: their frozen time starts now. */
  #thaw(u, now) {
    if (u.plan?.owner || !this.#dueTime(u, now)) return false;
    this.#startSaved(u, now);
    return true;
  }

  /** The frozen time becomes the plan, counted from [now] (moved, never copied). */
  #startSaved(u, now) {
    const s = u.savedPlan;
    delete u.savedPlan;
    if (s && s.id !== "free" && PLANS.includes(s.id)) u.plan = { id: s.id, until: s.ms == null ? null : new Date(now + s.ms).toISOString(), since: new Date(now).toISOString(), source: s.source || "restored" };
    else delete u.plan;
  }

  /**
   * The end of [uid]'s own time (ms), whether it runs or waits while a family
   * is in force, and since when it has run without a break: { end, since }.
   * end null: none, or no end; since null: not known.
   */
  ownTime(uid, now = this.now()) {
    const u = this.#user(uid);
    const p = u?.plan?.owner ? null : activePlan(u?.plan, now, { graceMs: GRACE_MS });
    const run = p?.until ? Date.parse(p.until) : null;
    const wait = u?.savedPlan?.ms ? Math.max(run ?? 0, now) + u.savedPlan.ms : null;
    return { end: wait ?? run, since: run ? Date.parse(u.plan.since) || null : null };
  }

  /** Time of their own that waits while a family (or a plan set by hand) runs: { id, days } (days null: no end), or null. */
  frozenTime(uid) {
    const s = this.#user(uid)?.savedPlan;
    return s ? { id: s.id, days: s.ms == null ? null : Math.round(s.ms / DAY) } : null;
  }

  /** Did [uid]'s family end without them leaving it? Said for [days] after. */
  familyEnded(uid, now = Date.now(), days = 14) {
    const u = this.#user(uid);
    if (u?.plan?.owner && this.#familyPlan(u, now)) return false;
    // Still a member of an owner who has another plan now: since that began.
    return Date.parse((u?.plan?.owner ? this.#user(u.plan.owner)?.plan?.since : u?.familyEndedAt) || "") > now - days * DAY;
  }

  /**
   * Every member gets their own time back once their family is no longer in
   * force (owner deleted, on another plan, or past the 3 days of grace), and
   * seats of accounts that are gone are free again. Home runs this every
   * minute. The time moves out of savedPlan in the same write that starts it,
   * so running it again finds nothing to do.
   *
   * A member with no time of their own keeps the seat while the owner's
   * account exists: an owner who renews late has them back without inviting
   * again. One whose own time started has left the family: freezing it again
   * needs their yes (a new invite).
   *
   * Returns the members taken out: [{ uid, owner, plan: { id, until } | null }].
   */
  settleFamilies(now = this.now()) {
    const { changed, out } = this.#settle(now);
    if (changed) this.#save();
    return out;
  }

  #settle(now) {
    const users = Object.values(this.data.users);
    const byUid = new Map(users.map((u) => [u.uid, u]));
    const out = [];
    let changed = false;
    for (const u of users) {
      const list = u.family?.members;
      if (!Array.isArray(list) || !list.length) continue;
      const keep = list.filter((m) => byUid.get(m)?.plan?.owner === u.uid);
      if (keep.length === list.length) continue;
      u.family.members = keep;
      changed = true;
    }
    for (const u of users) {
      if (!u.plan?.owner) {
        if (u.savedPlan && this.#thaw(u, now)) changed = true;
        continue;
      }
      const owner = byUid.get(u.plan.owner) || null;
      if (this.#familyPlan(u, now, owner)) continue;
      const seat = Boolean(owner && !owner.plan?.owner && (owner.family?.members || []).includes(u.uid));
      if (seat && !u.savedPlan) continue;
      const from = u.plan.owner;
      if (seat) owner.family.members = owner.family.members.filter((m) => m !== u.uid);
      this.#startSaved(u, now);
      u.familyEndedAt = new Date(now).toISOString();
      changed = true;
      out.push({ uid: u.uid, owner: from, plan: u.plan ? { id: u.plan.id, until: u.plan.until } : null });
    }
    return { changed, out };
  }

  /** Was [orderId] already added to the account? */
  hasApplied(uid, orderId) {
    return Boolean(this.#user(uid)?.appliedOrders?.includes(orderId));
  }

  /** [days] of [plan] added to an account on plan [cur]: the plan it is then ([final]) and the time that comes. */
  #onTop(cur, { plan, days, ratio = 2 }) {
    const tier = (id) => (id === "family" ? Math.max(1, Number(ratio) || 2) : id === "free" ? 0 : 1);
    let final = plan;
    if (cur !== "free" && (tier(cur) > tier(plan) || (tier(cur) === tier(plan) && plan === "gift"))) final = cur;
    return { tier, final, addedMs: Math.round((days * DAY * tier(plan)) / tier(final)) };
  }

  /** How many days a gift of [days] is for [uid] now (a Family owner's are worth more). Changes nothing. */
  giftDays(uid, days, now = Date.now()) {
    const { plan } = this.access(uid, now);
    // Somebody else's Family: the gift comes on their own plan, later.
    const cur = plan.family?.role === "member" ? "free" : plan.id;
    return this.#onTop(cur, { plan: "gift", days }).addedMs / DAY;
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
    this.#thaw(u, now);
    // A plan in grace still counts: renewing then keeps its days running on.
    const cur = activePlan(u.plan, now, { graceMs: GRACE_MS });
    if (cur.id !== "free" && !cur.until) throw new Error("no_end_plan");
    const { tier, final, addedMs } = this.#onTop(cur.id, { plan, days, ratio });
    let until = null;
    if (cur.id === "free" || cur.until) {
      const left = cur.id === "free" ? 0 : Math.max(0, Date.parse(cur.until) - now);
      until = new Date(now + Math.round((left * tier(cur.id)) / tier(final)) + addedMs).toISOString();
    }
    const since = cur.id === final && u.plan?.since ? u.plan.since : new Date(now).toISOString();
    // What a Family began on, and the orders it rests on: refunded, all of
    // them, the time goes back to the plan before it (removePlanDays).
    let was = final === "family" ? (cur.id === "family" ? u.plan.was : { id: cur.id === "free" ? "plus" : cur.id, source: u.plan?.source || source, orders: [] }) : null;
    if (was && plan === "family" && orderId) was = { ...was, orders: [...was.orders, orderId] };
    if (was?.id === "gift" && plan === "plus") was = { ...was, id: "plus", source };
    u.plan = { id: final, until, since, source, ...(was ? { was } : {}) };
    if (final === "family") u.family ||= { members: [] };
    delete u.familyEndedAt;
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
    const fromSaved = (part = 1) => {
      const s = u.savedPlan;
      if (!s || s.ms == null) return;
      s.ms -= Math.round(worth(s.id) * part);
      if (s.ms <= 0) delete u.savedPlan;
    };
    if (u.plan?.owner) fromSaved();
    else if (u.plan && u.plan.until) {
      const off = worth(u.plan.id);
      const end = Date.parse(u.plan.until) - off;
      if (end <= now) {
        // More than this plan had left: the rest was bought before a family froze it.
        if (off > 0) fromSaved(Math.min(1, (now - end) / off));
        // Members go back to their own plans: the family is gone.
        for (const m of u.family?.members || []) this.#restoreMember(m, now, { ended: uid });
        delete u.plan;
        delete u.family;
        this.#thaw(u, now);
      } else {
        u.plan.until = new Date(end).toISOString();
        const was = u.plan.id === "family" ? u.plan.was : null;
        if (was?.orders.includes(orderId)) {
          was.orders = was.orders.filter((x) => x !== orderId);
          if (!was.orders.length) {
            // No Family is paid for any more: the rest is the plan it was made of.
            for (const m of u.family?.members || []) this.#restoreMember(m, now, { ended: uid });
            delete u.family;
            u.plan = { id: was.id, until: new Date(now + Math.round((end - now) * tier("family"))).toISOString(), since: u.plan.since, source: was.source };
          }
        }
      }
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
    this.#thaw(m, now);
    const own = activePlan(m.plan, now);
    if (own.id !== "free") {
      // Added to time that already waits (behind a plan set by hand).
      const ms = own.until ? Math.max(0, Date.parse(own.until) - now) : null;
      const s = m.savedPlan;
      m.savedPlan = s
        ? { id: own.id === "plus" ? own.id : s.id, ms: s.ms == null || ms == null ? null : s.ms + ms, source: m.plan.source || s.source || null }
        : { id: own.id, ms, source: m.plan.source || null };
    }
    delete m.familyEndedAt;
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

  /** [ended]: the owner whose family is over (the member is told); other families' members are left alone. */
  #restoreMember(memberUid, now, { ended = null } = {}) {
    const m = this.#user(memberUid);
    if (!m?.plan?.owner || (ended && m.plan.owner !== ended)) return;
    this.#startSaved(m, now);
    if (ended) m.familyEndedAt = new Date(now).toISOString();
  }

  /**
   * The owner removes a member, or a member leaves ([memberUid] = themselves).
   * A seat whose account is gone is freed the same way.
   */
  leaveFamily(ownerUid, memberUid, now = Date.now()) {
    const owner = this.#user(ownerUid);
    const mine = this.#user(memberUid)?.plan?.owner === ownerUid;
    const seat = Boolean(owner?.family?.members?.includes(memberUid));
    if (!owner || (!mine && !seat)) throw new Error("not_member");
    if (seat) owner.family.members = owner.family.members.filter((x) => x !== memberUid);
    if (mine) this.#restoreMember(memberUid, now);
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
    const shape = this.#shapeProblem(name);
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

  /** Is [password], and the recovery code when one is given, what [uid]'s account has now? */
  holds(uid, { password, recoveryCode = null }) {
    const u = this.data.users[this.usernameOf(uid)];
    return this.checkPassword({ uid, password }) && (!recoveryCode || matches(normalizeRecovery(recoveryCode), u.recoverySalt, u.recoveryHash));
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
    // Too short for a name of one's own choice: some digits make it longer.
    while (base.length <= this.lockedTo) base += randomInt(10);
    let name = base.slice(0, 20);
    let n = 0;
    const usable = () => this.#nameFree(name) && !this.#shapeProblem(name);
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
    // An account that confirmed another address since is not this one's.
    const google = (same) => Object.entries(this.data.users).find(([, u]) => !u.email && u.googleSub && u.googleEmail && same(String(u.googleEmail).trim().toLowerCase()));
    const box = mailbox(mail);
    const found =
      google((m) => m === mail) ||
      // The same Gmail mailbox written another way (dots, "+…", googlemail).
      (GMAIL_RE.test(mail) ? Object.entries(this.data.users).find(([, u]) => u.email && mailbox(u.email) === box) || google((m) => mailbox(m) === box) : null);
    return found ? { username: found[0], ...found[1] } : null;
  }

  /** The names of accounts that use [email] in any way, for the admin: may be the same person. */
  namesWithEmail(email) {
    const box = mailbox(String(email || "").trim().toLowerCase());
    if (!box) return [];
    return Object.entries(this.data.users).filter(([, u]) => [u.email, u.googleEmail].some((m) => m && mailbox(String(m).trim().toLowerCase()) === box)).map(([name]) => name);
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
      if (field === "email") this.data.users[existing.username].email ||= value;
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

  /**
   * Saves [uid]'s synced data and returns its time. [basedOn]: the time of
   * the copy it was merged from; throws "changed" when a newer one is stored
   * (the app reads and merges again). Older apps don't send it.
   *
   * `changes` (what was added and removed when) and `savedLists` (which shared
   * playlist a saved one follows) stay when an app that doesn't know them
   * leaves them out, so the newer apps still have them. When there is no room
   * for both, the links go first: `changes` is long and grows again.
   */
  putData(uid, data, now = Date.now(), { basedOn = null } = {}) {
    const old = this.getData(uid);
    if (Number.isFinite(basedOn) && old.updatedAt !== basedOn) throw new Error("changed");
    // Each save has its own time, also two in the same millisecond.
    if (basedOn !== null) now = Math.max(now, old.updatedAt + 1);
    const plain = (v) => v && typeof v === "object" && !Array.isArray(v);
    if (plain(data) && plain(data.savedLists)) data = { ...data, savedLists: cleanLinks(data.savedLists) };
    let text = JSON.stringify({ data, updatedAt: now });
    const keep = (key, value) => {
      const kept = { ...data, [key]: value };
      const more = JSON.stringify({ data: kept, updatedAt: now });
      if (more.length > MAX_DATA) return false;
      data = kept;
      text = more;
      return true;
    };
    for (const key of ["savedLists", "changes"]) {
      const value = old.data?.[key];
      if (!plain(data) || key in data || !plain(value)) continue;
      if (!keep(key, value) && key === "savedLists") keep(key, withoutSongs(value));
    }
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
