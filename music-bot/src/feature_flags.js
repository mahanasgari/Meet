// Feature switches: code that ships hidden in a normal app update and is
// turned on later from the dashboard (or Telegram), per audience, with no
// new build. Kept in the synced store (shared_docs "features"), so every
// mirror answers the same as home, also while home is down. Only home
// changes them; every change is written to "feature_log" (append-only).
// See docs/feature-flags.md.
import { createHash, randomBytes } from "node:crypto";

/** Who a flag is on for. Each one includes the narrower ones: beta = team + beta. */
export const AUDIENCES = ["off", "team", "beta", "everyone"];
export const PLATFORMS = ["android", "windows", "linux", "web"];
export const KEY_RE = /^[a-z][a-z0-9_]{1,47}$/;
const USER_RE = /^[a-z0-9_.]{3,24}$/;
const MAX_ALLOW = 200;
const MAX_FLAGS = 200;

const COLL = "features";
const LOG = "feature_log";
const META = "feature_meta";

/** The switches for work in progress: made (off) once on home, see seed(). */
export const KNOWN_FLAGS = {
  payments: "Plans page, paying and receipts (branch plans-payments)",
  username_change: "Changing the account's username / ID in Settings (branch premium-settings)",
  premium_settings: "The new Settings pages (branch premium-settings)",
  invite_rewards: "Rewards for inviting friends: Plus days and a new invite per friend who really listens (numbers: GIFTS in plan_gifts.js)",
  welcome_plus: "Free Plus days for every account, once (numbers: GIFTS in plan_gifts.js). They start when the switch first reaches the account",
  recommender_v2_params: "Picks for you sends languages, moods and familiar/new to /recommend v2",
  support_chat: "Help & support chat in the app",
  ads: "Ad slots for Free users (Home, Now Playing, a card every N songs); no ad network, they show house cards",
  house_promos: "House cards (Promos tab) on Home and Now Playing for Free users",
  upsell: "A short Plus sheet when a Free user reaches a limit (at most one a day)",
  signup_queue: "Username sign-up without an invite code waits for approval (registration mode Approval). People signing up have no account: only audience Everyone at 100% reaches them",
  free_limits: "Plan limits: offline songs, uploads, Listen Together guests, skips an hour, all-time stats (numbers: PLAN_LIMITS in app_channels.js). Off = nothing is limited",
  push: "Real notifications: songs, friend requests, room invites, support and plan news reach a closed app (docs/push.md)",
  friends: "Friends, sending songs to them and the photo album, for accounts outside Beta and Team (those always have them)",
  friends_new_look: "New look of the Friends page and a friend's page (the app only)",
  direct_messages: "Written messages between two friends, in one thread with their songs",
  chat_extras: "More in the messages: change a sent message, search a talk",
  song_reactions: "Reactions on songs and messages between two friends (six fixed ones)",
  online_status: "Friends see who has the app open now, and 'Seen'; only between two who both said yes",
  hold_seek: "Holding Next or Back in the big player moves inside the song",
  search_history: "Past searches on the search page, kept on the device only",
  search_suggest: "Suggestions while typing in the search box (names from /search/names)",
};

// How wide each group is: an account in a narrower group than the flag's
// audience always gets it; one in the audience's own group is subject to
// the percentage.
const RANK = { team: 2, beta: 1, everyone: 0 };

/** "android-arm64" -> "android", "linux-deb" -> "linux", unknown -> "". */
export function normalizePlatform(p) {
  const s = String(p || "").toLowerCase();
  for (const name of PLATFORMS) if (s === name || s.startsWith(`${name}-`)) return name;
  return "";
}

/** 0 <= n < 100, the same for an account and a flag on every server. */
export function bucket(uid, key) {
  const h = createHash("sha256").update(`${uid}:${key}`).digest();
  return (h.readUInt32BE(0) / 2 ** 32) * 100;
}

/**
 * Is [flag] on for [ctx] = { uid, username, group, build, platform }?
 * Kill switch first, then the build and platform the code needs, then the
 * allowlist, then audience and percentage. No uid = anonymous: only an
 * "everyone" flag at 100%.
 */
export function flagOn(flag, ctx = {}) {
  if (!flag || flag.killed) return false;
  if (flag.minBuild && !(Number(ctx.build) >= flag.minBuild)) return false;
  if (flag.platforms?.length && !flag.platforms.includes(ctx.platform)) return false;
  if (ctx.uid && ctx.username && flag.allow?.includes(ctx.username)) return true;
  const need = RANK[flag.audience];
  if (need === undefined) return false; // "off" or unknown
  const mine = ctx.uid ? (RANK[ctx.group] ?? 0) : 0;
  if (mine < need) return false;
  if (mine > need) return true;
  const pct = flag.percent ?? 100;
  if (pct >= 100) return true;
  if (pct <= 0 || !ctx.uid) return false;
  return bucket(ctx.uid, flag.key) < pct;
}

/** A clean copy of [input] over [base], or throws Error(code). */
export function cleanFlag(input, base = null) {
  const src = { ...(base || {}), ...(input || {}) };
  const key = String(src.key || "");
  if (!KEY_RE.test(key)) throw new Error("bad_key");
  const audience = src.audience ?? "off";
  if (!AUDIENCES.includes(audience)) throw new Error("bad_audience");
  const percent = src.percent == null || src.percent === "" ? 100 : Number(src.percent);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) throw new Error("bad_percent");
  const minBuild = src.minBuild == null || src.minBuild === "" || Number(src.minBuild) === 0 ? null : Number(src.minBuild);
  if (minBuild !== null && (!Number.isInteger(minBuild) || minBuild < 0 || minBuild > 1e6)) throw new Error("bad_min_build");
  const platforms = src.platforms == null ? [] : src.platforms;
  if (!Array.isArray(platforms) || platforms.some((p) => !PLATFORMS.includes(p))) throw new Error("bad_platforms");
  const allowIn = src.allow == null ? [] : typeof src.allow === "string" ? src.allow.split(/[\s,]+/) : src.allow;
  if (!Array.isArray(allowIn)) throw new Error("bad_allow");
  const allow = [...new Set(allowIn.map((u) => String(u || "").trim().toLowerCase().replace(/^@/, "")).filter(Boolean))];
  if (allow.length > MAX_ALLOW || allow.some((u) => !USER_RE.test(u))) throw new Error("bad_allow");
  return {
    key,
    description: String(src.description ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 300),
    audience,
    percent: Math.round(percent * 10) / 10,
    minBuild,
    platforms: PLATFORMS.filter((p) => platforms.includes(p)),
    allow: allow.sort(),
    killed: Boolean(src.killed),
  };
}

const FIELDS = ["description", "audience", "percent", "minBuild", "platforms", "allow", "killed"];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** A map store for servers without the synced store (and tests). */
class MemoryDocs {
  constructor() {
    this.colls = new Map();
  }
  #c(coll) {
    if (!this.colls.has(coll)) this.colls.set(coll, new Map());
    return this.colls.get(coll);
  }
  all(coll) {
    return Object.fromEntries(this.#c(coll));
  }
  get(coll, id) {
    return this.#c(coll).get(id) ?? null;
  }
  put(coll, id, v) {
    this.#c(coll).set(id, structuredClone(v));
  }
  delete(coll, id) {
    this.#c(coll).delete(id);
  }
  onChange() {}
}

export class FeatureFlags {
  /** [docs]: a SharedDocs (synced) or null (kept in memory). */
  constructor({ docs = null, now = () => Date.now() } = {}) {
    this.docs = docs || new MemoryDocs();
    this.now = now;
    this.#reload();
    // Changes made at home arrive on a mirror through the sync.
    this.docs.onChange(COLL, () => this.#reload());
  }

  #reload() {
    const map = new Map();
    for (const [key, v] of Object.entries(this.docs.all(COLL))) {
      try {
        map.set(key, { ...cleanFlag({ ...v, key }), createdAt: v.createdAt || null, updatedAt: v.updatedAt || null, updatedBy: v.updatedBy || null });
      } catch {
        /* a broken record counts as off */
      }
    }
    this.flags = map;
  }

  list() {
    return [...this.flags.values()].sort((a, b) => a.key.localeCompare(b.key));
  }

  get(key) {
    return this.flags.get(key) ?? null;
  }

  /** { key: true } for every flag on for [ctx] (see flagOn); off ones are left out. */
  evaluate(ctx = {}) {
    const c = { ...ctx, platform: normalizePlatform(ctx.platform), build: Number(ctx.build) || 0 };
    const out = {};
    for (const f of this.flags.values()) if (flagOn(f, c)) out[f.key] = true;
    return out;
  }

  #seq = 0;

  #log(key, action, changes, by) {
    const at = this.now();
    // Sorts by time, then by order within the same millisecond; the random
    // part keeps ids from two servers apart.
    const id = `${String(at).padStart(14, "0")}-${String(++this.#seq % 1e6).padStart(6, "0")}-${randomBytes(3).toString("hex")}`;
    this.docs.put(LOG, id, { at, by: String(by || "admin").slice(0, 40), key, action, changes }, at);
  }

  /**
   * Is [key] on for the account [who] ({ uid, username, group }), whatever app
   * it uses? For what the server decides about someone who isn't asking now
   * (a friend's page, say): their build and platform aren't known then.
   */
  onForAccount(key, who = {}) {
    const f = this.flags.get(key);
    return Boolean(f) && flagOn({ ...f, minBuild: null, platforms: [] }, who);
  }

  /**
   * Makes or changes [input].key. [create]: refuse when it exists already.
   * Returns the flag; throws Error("bad_...", "exists", "too_many").
   */
  save(input, { by = "admin", create = false } = {}) {
    const key = String(input?.key || "");
    const cur = this.flags.get(key) || null;
    if (create && cur) throw new Error("exists");
    if (!cur && this.flags.size >= MAX_FLAGS) throw new Error("too_many");
    const next = cleanFlag(input, cur);
    const changes = {};
    for (const k of FIELDS) if (!cur || !same(cur[k], next[k])) changes[k] = cur ? [cur[k], next[k]] : next[k];
    if (cur && !Object.keys(changes).length) return cur;
    const at = this.now();
    const rec = { ...next, createdAt: cur?.createdAt || at, updatedAt: at, updatedBy: String(by || "admin").slice(0, 40) };
    this.docs.put(COLL, key, rec, at);
    this.flags.set(key, rec);
    this.#log(key, cur ? "update" : "create", changes, by);
    return rec;
  }

  remove(key, { by = "admin" } = {}) {
    const cur = this.flags.get(key);
    if (!cur) return false;
    this.docs.delete(COLL, key);
    this.flags.delete(key);
    this.#log(key, "delete", { was: cur }, by);
    return true;
  }

  /** Newest first; only [key]'s when given. */
  history({ key = null, limit = 100 } = {}) {
    return Object.entries(this.docs.all(LOG))
      .filter(([, e]) => !key || e.key === key)
      .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
      .slice(0, Math.max(1, Math.min(1000, limit)))
      .map(([id, e]) => ({ id, ...e }));
  }

  /**
   * Home, at start: makes each of [defs] ({ key: description }) once, off.
   * One the owner deleted later isn't made again.
   */
  seed(defs = KNOWN_FLAGS) {
    const done = new Set(this.docs.get(META, "seeded") || []);
    let n = 0;
    for (const [key, description] of Object.entries(defs)) {
      if (done.has(key)) continue;
      if (!this.flags.has(key)) {
        this.save({ key, description, audience: "off" }, { by: "seed" });
        n++;
      }
      done.add(key);
    }
    if (n || done.size !== (this.docs.get(META, "seeded") || []).length) this.docs.put(META, "seeded", [...done].sort());
    return n;
  }
}

/** A line per flag for Telegram and logs. */
export function describeFlag(f) {
  const who = f.killed ? "KILLED" : f.audience === "off" ? "off" : `${f.audience}${f.percent < 100 ? ` ${f.percent}%` : ""}`;
  const extra = [
    f.minBuild ? `build ≥ ${f.minBuild}` : "",
    f.platforms.length ? f.platforms.join("/") : "",
    f.allow.length ? `+${f.allow.length} named` : "",
  ].filter(Boolean);
  return `${f.key}: ${who}${extra.length ? ` (${extra.join(", ")})` : ""}`;
}

/**
 * Telegram "/feature KEY off|team|beta|everyone|kill|unkill|NN%". Returns
 * the reply text.
 */
export function telegramFeature(flags, arg, { isHome = true } = {}) {
  const [key, how] = String(arg || "").trim().split(/\s+/);
  if (!key || !how) return "Usage: /feature key off|team|beta|everyone|kill|unkill|25%";
  const f = flags.get(key);
  if (!f) return `No flag ${key}. /features lists them.`;
  if (!isHome) return "Flags are changed on the home server only.";
  let patch;
  if (AUDIENCES.includes(how)) patch = { audience: how };
  else if (how === "kill") patch = { killed: true };
  else if (how === "unkill") patch = { killed: false };
  else if (/^\d{1,3}(\.\d)?%?$/.test(how)) patch = { percent: Number(how.replace("%", "")) };
  else return "Usage: /feature key off|team|beta|everyone|kill|unkill|25%";
  try {
    return `✅ ${describeFlag(flags.save({ ...f, ...patch }, { by: "telegram" }))}`;
  } catch (e) {
    return `Failed: ${e.message}`;
  }
}

function etagOf(text) {
  return `W/"${createHash("sha1").update(text).digest("base64url").slice(0, 16)}"`;
}

/**
 * The feature routes. Returns true when [url] was one of them (answered).
 *  GET  /features                     the switches on for this caller (token optional)
 *  GET  /admin/api/features           flags + recent history
 *  POST /admin/api/features           create / edit { key, ...fields, create? }
 *  POST /admin/api/features/delete    { key }
 *  GET  /admin/api/features/history   ?key=&limit=
 *  POST /admin/api/features/preview   { username | uid, build, platform } -> what they'd get
 * [caller](req, res): { uid, username, group } (uid null = anonymous), or
 * null when it already answered (a bad token). [admin](req): { id } of the
 * admin key, or null. [lookup](username|uid): { uid, username, group } or null.
 */
export async function handleFeatureRoutes({ req, res, url, flags, sendJson, readBody, caller, admin, lookup = () => null, isHome }) {
  const path = url.pathname;
  if (path === "/features") {
    if (req.method !== "GET") return sendJson(res, 405, { error: "method" }), true;
    const who = await caller(req, res);
    if (!who) return true;
    const features = flags.evaluate({
      ...who,
      build: url.searchParams.get("build"),
      platform: url.searchParams.get("platform"),
    });
    const text = JSON.stringify({ features });
    const etag = etagOf(text);
    res.setHeader("Cache-Control", who.uid ? "private, max-age=60" : "public, max-age=300");
    res.setHeader("Vary", "Authorization, X-Music-Token");
    res.setHeader("ETag", etag);
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304);
      res.end();
      return true;
    }
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
    res.end(text);
    return true;
  }
  if (path !== "/admin/api/features" && !path.startsWith("/admin/api/features/")) return false;
  const who = admin(req);
  if (!who) return sendJson(res, 401, { error: "unauthorized" }), true;
  res.setHeader("Cache-Control", "no-store");
  const write = req.method === "POST" && path !== "/admin/api/features/preview";
  if (write && !isHome) return sendJson(res, 409, { error: "home_only" }), true;
  if (req.method === "GET" && path === "/admin/api/features") {
    sendJson(res, 200, { flags: flags.list(), history: flags.history({ limit: 100 }), home: Boolean(isHome), audiences: AUDIENCES, platforms: PLATFORMS });
    return true;
  }
  if (req.method === "GET" && path === "/admin/api/features/history") {
    sendJson(res, 200, { history: flags.history({ key: url.searchParams.get("key") || null, limit: Number(url.searchParams.get("limit")) || 100 }) });
    return true;
  }
  if (req.method !== "POST") return sendJson(res, 405, { error: "method" }), true;
  const body = await readBody(req, 16_000).catch(() => null);
  if (!body || typeof body !== "object") return sendJson(res, 400, { error: "bad_body" }), true;
  try {
    if (path === "/admin/api/features") {
      const f = flags.save(body, { by: who.id, create: body.create === true });
      console.log(`[features] ${who.id}: ${describeFlag(f)}`);
      sendJson(res, 200, f);
    } else if (path === "/admin/api/features/delete") {
      const ok = flags.remove(String(body.key || ""), { by: who.id });
      if (ok) console.log(`[features] ${who.id}: deleted ${body.key}`);
      sendJson(res, ok ? 200 : 404, ok ? { ok } : { error: "not_found" });
    } else if (path === "/admin/api/features/preview") {
      const u = body.username || body.uid ? lookup(String(body.username || body.uid)) : { uid: null, username: null, group: "everyone" };
      if (!u) return sendJson(res, 404, { error: "no_account" }), true;
      sendJson(res, 200, { who: u, features: flags.evaluate({ ...u, build: body.build, platform: body.platform }) });
    } else sendJson(res, 404, { error: "not_found" });
  } catch (e) {
    const code = String(e.message);
    if (!/^(bad_|exists$|too_many$)/.test(code)) throw e;
    sendJson(res, code === "exists" ? 409 : 400, { error: code });
  }
  return true;
}
