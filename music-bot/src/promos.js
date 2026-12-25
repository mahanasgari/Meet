// House cards: our own "Go Plus", invite and news cards the app shows in its
// ad slots. No ad network and no third-party code. Kept in the synced store
// (shared_docs "promos") like the feature switches, so mirrors answer the
// same as home; only home changes them. Served only while the switch
// `house_promos` or `ads` is on for the caller, and never to a paid plan.
import { randomBytes } from "node:crypto";
import { PLATFORMS, normalizePlatform } from "./feature_flags.js";

const COLL = "promos";
const META = "promo_meta";
const MAX_CARDS = 100;
const ID_RE = /^[a-z0-9_-]{1,40}$/;
export const GROUPS = ["everyone", "beta", "team"];
/** Cards are for accounts without a plan (signed out too); paid ones get none. */
export const CARD_PLANS = ["free"];
/** Places a card's button can lead inside the app; anything else is an https link. */
export const APP_LINKS = ["plus", "invite"];

const text = (v, max) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);

function httpsUrl(v) {
  const s = String(v ?? "").trim();
  if (!s || s.length > 500) return null;
  try {
    const u = new URL(s);
    return u.protocol === "https:" && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}

function subset(v, all, code) {
  const list = v == null ? [] : v;
  if (!Array.isArray(list) || list.some((x) => !all.includes(x))) throw new Error(code);
  return all.filter((x) => list.includes(x));
}

/** A clean copy of [input] over [base], or throws Error("bad_..."). */
export function cleanPromo(input, base = null) {
  const src = { ...(base || {}), ...(input || {}) };
  const id = String(src.id || "");
  if (!ID_RE.test(id)) throw new Error("bad_id");
  const title = text(src.title, 80);
  if (!title) throw new Error("bad_title");
  const image = String(src.image ?? "").trim();
  if (image && !httpsUrl(image)) throw new Error("bad_image");
  const link = String(src.link ?? "").trim();
  if (link && !APP_LINKS.includes(link) && !httpsUrl(link)) throw new Error("bad_link");
  const order = src.order == null || src.order === "" ? 0 : Number(src.order);
  if (!Number.isInteger(order) || Math.abs(order) > 1000) throw new Error("bad_order");
  const a = src.audience || {};
  return {
    id,
    title,
    text: text(src.text, 240),
    image: image ? httpsUrl(image) : "",
    button: text(src.button, 30),
    link: !link || APP_LINKS.includes(link) ? link : httpsUrl(link),
    audience: {
      plans: subset(a.plans, CARD_PLANS, "bad_plans"),
      groups: subset(a.groups, GROUPS, "bad_groups"),
      platforms: subset(a.platforms, PLATFORMS, "bad_platforms"),
    },
    order,
    enabled: src.enabled !== false,
  };
}

/** Is [card] for [ctx] = { plan, group, platform }? Empty list = anyone. */
export function promoFor(card, { plan = "free", group = "everyone", platform = "" } = {}) {
  if (!card.enabled || plan !== "free") return false;
  const { plans, groups, platforms } = card.audience;
  if (plans.length && !plans.includes(plan)) return false;
  if (groups.length && !groups.includes(group)) return false;
  if (platforms.length && !platforms.includes(platform)) return false;
  return true;
}

export class Promos {
  /** [docs]: a SharedDocs (synced) or null (kept in memory). */
  constructor({ docs = null, now = () => Date.now() } = {}) {
    this.memory = new Map();
    this.docs = docs;
    this.now = now;
    this.#reload();
    this.docs?.onChange(COLL, () => this.#reload());
    this.docs?.onChange(META, () => this.#reload());
  }

  #reload() {
    const map = new Map();
    const all = this.docs ? this.docs.all(COLL) : Object.fromEntries(this.memory);
    for (const [id, v] of Object.entries(all)) {
      try {
        map.set(id, { ...cleanPromo({ ...v, id }), createdAt: v.createdAt || 0, updatedAt: v.updatedAt || 0 });
      } catch {
        /* a broken record isn't shown */
      }
    }
    this.cards = map;
    const s = this.docs?.get(META, "settings");
    if (this.docs) this.everySongs = Number.isInteger(s?.everySongs) ? s.everySongs : 0;
    else this.everySongs ??= 0;
  }

  list() {
    return [...this.cards.values()].sort((a, b) => a.order - b.order || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  /** What the app gets: the cards for [ctx], without the dashboard's fields. */
  forCaller(ctx = {}) {
    const c = { ...ctx, platform: normalizePlatform(ctx.platform) };
    return this.list()
      .filter((card) => promoFor(card, c))
      .map(({ id, title, text: body, image, button, link, audience }) => ({ id, title, text: body, image, button, link, audience }));
  }

  /** Makes or changes a card; a missing id makes a new one. */
  save(input, { create = false } = {}) {
    const id = String(input?.id || "") || (create ? `c${randomBytes(5).toString("hex")}` : "");
    const cur = this.cards.get(id) || null;
    if (create && cur) throw new Error("exists");
    if (!cur && !create) throw new Error("not_found");
    if (!cur && this.cards.size >= MAX_CARDS) throw new Error("too_many");
    const at = this.now();
    const rec = { ...cleanPromo({ ...input, id }, cur), createdAt: cur?.createdAt || at, updatedAt: at };
    if (this.docs) this.docs.put(COLL, id, rec, at);
    else this.memory.set(id, rec);
    this.cards.set(id, rec);
    return rec;
  }

  remove(id) {
    if (!this.cards.has(id)) return false;
    if (this.docs) this.docs.delete(COLL, id);
    else this.memory.delete(id);
    this.cards.delete(id);
    return true;
  }

  /** A card every this many songs (0 = never). */
  setEverySongs(n) {
    const v = Number(n);
    if (!Number.isInteger(v) || v < 0 || v > 200) throw new Error("bad_every");
    this.everySongs = v;
    this.docs?.put(META, "settings", { everySongs: v }, this.now());
    return v;
  }
}

/**
 * The house card routes. Returns true when [url] was one of them.
 *  GET  /promos?platform=&build=&plan=  -> { promos, everySongs } (token optional)
 *  GET  /admin/api/promos               all cards + settings
 *  POST /admin/api/promos               create ({ create: true }) / edit a card
 *  POST /admin/api/promos/delete        { id }
 *  POST /admin/api/promos/settings      { everySongs }
 * [caller](req, res): { uid, username, group }, or null when it already
 * answered. [planOf](uid): the account's plan in force. A signed-in caller's
 * plan always comes from the account, never from ?plan=.
 */
export async function handlePromoRoutes({ req, res, url, promos, flags, sendJson, readBody, caller, admin, planOf = () => "free", isHome }) {
  const path = url.pathname;
  if (path === "/promos") {
    if (req.method !== "GET") return sendJson(res, 405, { error: "method" }), true;
    const who = await caller(req, res);
    if (!who) return true;
    const platform = url.searchParams.get("platform");
    const on = flags.evaluate({ ...who, platform, build: url.searchParams.get("build") });
    const plan = who.uid ? planOf(who.uid) : url.searchParams.get("plan") || "free";
    const shown = Boolean(on.ads || on.house_promos) && plan === "free";
    res.setHeader("Cache-Control", who.uid ? "private, max-age=60" : "public, max-age=300");
    res.setHeader("Vary", "Authorization, X-Music-Token");
    sendJson(res, 200, {
      promos: shown ? promos.forCaller({ plan, group: who.group, platform }) : [],
      everySongs: shown && on.ads ? promos.everySongs : 0,
    });
    return true;
  }
  if (path !== "/admin/api/promos" && !path.startsWith("/admin/api/promos/")) return false;
  const who = admin(req);
  if (!who) return sendJson(res, 401, { error: "unauthorized" }), true;
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "GET" && path === "/admin/api/promos") {
    sendJson(res, 200, { promos: promos.list(), everySongs: promos.everySongs, home: Boolean(isHome), groups: GROUPS, platforms: PLATFORMS });
    return true;
  }
  if (req.method !== "POST") return sendJson(res, 405, { error: "method" }), true;
  if (!isHome) return sendJson(res, 409, { error: "home_only" }), true;
  const body = await readBody(req, 16_000).catch(() => null);
  if (!body || typeof body !== "object") return sendJson(res, 400, { error: "bad_body" }), true;
  try {
    if (path === "/admin/api/promos") {
      const card = promos.save(body, { create: body.create === true });
      console.log(`[promos] ${who.id}: saved ${card.id}${card.enabled ? "" : " (off)"}`);
      sendJson(res, 200, card);
    } else if (path === "/admin/api/promos/delete") {
      const ok = promos.remove(String(body.id || ""));
      if (ok) console.log(`[promos] ${who.id}: deleted ${body.id}`);
      sendJson(res, ok ? 200 : 404, ok ? { ok } : { error: "not_found" });
    } else if (path === "/admin/api/promos/settings") {
      sendJson(res, 200, { everySongs: promos.setEverySongs(body.everySongs) });
    } else sendJson(res, 404, { error: "not_found" });
  } catch (e) {
    const code = String(e.message);
    if (!/^(bad_|exists$|not_found$|too_many$)/.test(code)) throw e;
    sendJson(res, code === "exists" ? 409 : code === "not_found" ? 404 : 400, { error: code });
  }
  return true;
}
