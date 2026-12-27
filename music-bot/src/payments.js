// Paid plans bought by card-to-card transfer (home server only).
//
// A listener picks a plan; the server makes an order with a price that is
// unique among live orders (the price plus 1-999 toman), shows the owner's
// card, and the listener transfers that exact amount and says "I paid".
// The order turns paid when
//   - the owner's own method reports the transfer (POST /pay/approve, HMAC
//     signed, see docs/payments.md) and it matches by amount (and the payer's
//     card's last 4 digits when both are known), or
//   - the admin approves it on the dashboard or in Telegram, after looking at
//     the picture of the receipt the listener sent (pay_receipts.js).
// A paid order adds its days to the account exactly once (orders.applied_at
// + accounts.appliedOrders). Gift codes, coupons, Family seats and the shop
// site's codes live here too. Own SQLite file (pay/payments.db): never synced
// to mirrors. Every change is written to the append-only events table.
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GRACE_MS, activePlan } from "./app_channels.js";
import { PERIODS, PLAN_IDS, daysFor, familyRatio, launchWindow, quote as priceQuote } from "./pay_prices.js";
import { MAX_RECEIPT, REJECT_REASONS, ReceiptFiles, cleanRef, looksLikeCard, pictureInfo, refKey } from "./pay_receipts.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
export const ORDER_MINUTES = 30;
/** A claimed order waits this long for approval before it expires (admin can still approve). */
const CLAIM_WAIT_MS = 72 * HOUR;
/** Amounts stay reserved (and transfers match) this long after an order is made. */
const MATCH_MS = 48 * HOUR;
/**
 * An order nobody said they paid for (expired or cancelled without a claim)
 * gives its amount back after this long, so a few accounts making orders
 * can't use up all 999 amounts of a price for two days.
 */
const UNCLAIMED_HOLD_MS = 6 * HOUR;
/** "I paid" and the receipt are still taken this long after the 30 minutes ran out (the receipt also for a cancelled order). */
const LATE_CLAIM_MS = 2 * HOUR;
/** A rejected order takes a new receipt (and keeps its amount) this long. */
const RESEND_MS = 7 * DAY;
/** A receipt's picture is deleted this long after the decision; its row stays. */
const RECEIPT_KEEP_MS = 90 * DAY;
const INVITE_MS = 7 * DAY;
const SIG_SKEW_S = 300;
// No 0/O/1/I/L: codes are read out and typed by hand.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const LIVE = ["open", "claimed"];

const sha = (s) => createHash("sha256").update(String(s)).digest("hex");
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

function randomCode(groups) {
  let s = "";
  while (s.length < groups * 4) s += ALPHABET[randomInt(ALPHABET.length)];
  return s.match(/.{4}/g).join("-");
}

/** "mp xxxx-xxxx xxxx" → "MP-XXXX-XXXX-XXXX" (any spacing or case). */
export function normalizeCode(c) {
  const s = String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  // Gift: MP + 12, Family link: MPF + 8 (told apart by length: a gift code may start with F).
  const m = s.length === 14 && s.startsWith("MP") ? ["MP", s.slice(2)] : s.length === 11 && s.startsWith("MPF") ? ["MPF", s.slice(3)] : null;
  if (!m) return s;
  return `${m[0]}-${m[1].match(/.{4}/g).join("-")}`;
}

/** A coupon name: 3-24 letters, digits, - or _. */
const cleanCoupon = (c) => String(c || "").trim().toUpperCase();
const couponOk = (c) => /^[A-Z0-9_-]{3,24}$/.test(c);

/** Days after activation in which a barely used plan is refunded; the refund policy page shows the same number. */
export const REFUND_DAYS = 3;
export function refundDays(env = process.env, log = console) {
  const set = String(env.LEGAL_REFUND_DAYS || "").trim();
  if (!set || set === String(REFUND_DAYS)) return REFUND_DAYS;
  const days = /^[1-9][0-9]{0,2}$/.test(set) ? Number(set) : REFUND_DAYS;
  log.warn(`[payments] LEGAL_REFUND_DAYS=${set}: the refund window is ${days} days (usual: ${REFUND_DAYS}; docs/payments.md says 72 h)`);
  return days;
}

/** Simple sliding-window counter per key (in memory). */
export class Limiter {
  constructor(max, windowMs) {
    this.max = max;
    this.windowMs = windowMs;
    this.hits = new Map();
  }
  hit(key, now = Date.now()) {
    if (this.hits.size > 20_000) this.hits.clear();
    const list = (this.hits.get(key) || []).filter((t) => t > now - this.windowMs);
    if (list.length >= this.max) {
      this.hits.set(key, list);
      return false;
    }
    list.push(now);
    this.hits.set(key, list);
    return true;
  }
}

/** "1111222233334444" → "1111-2222-3333-4444". */
const groupCard = (n) => String(n || "").replace(/\D/g, "").replace(/(\d{4})(?=\d)/g, "$1-");

/**
 * Checks an HMAC-signed server call: X-MP-Pay-Time (unix seconds) and
 * X-MP-Pay-Signature = hex(HMAC-SHA256(key, time + "." + raw body)).
 * Returns null when good, else the error code.
 */
export function checkSignature({ key, headers, raw, now = Date.now() }) {
  if (!key || key.length < 16) return "not_configured";
  const ts = String(headers["x-mp-pay-time"] || "");
  const sig = String(headers["x-mp-pay-signature"] || "").replace(/^sha256=/i, "").toLowerCase();
  if (!/^\d{9,11}$/.test(ts) || !/^[a-f0-9]{64}$/.test(sig)) return "bad_signature";
  if (Math.abs(now / 1000 - Number(ts)) > SIG_SKEW_S) return "stale";
  const want = createHmac("sha256", key).update(`${ts}.`).update(raw).digest();
  const got = Buffer.from(sig, "hex");
  return got.length === want.length && timingSafeEqual(got, want) ? null : "bad_signature";
}

/** Signs [raw] for checkSignature (for the docs, tests and the shop site). */
export function signBody(key, raw, now = Date.now()) {
  const ts = String(Math.floor(now / 1000));
  return { "X-MP-Pay-Time": ts, "X-MP-Pay-Signature": createHmac("sha256", key).update(`${ts}.`).update(raw).digest("hex") };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  kind TEXT NOT NULL,              -- card | shop
  plan TEXT NOT NULL,              -- plus | family
  months INTEGER NOT NULL,
  days INTEGER NOT NULL,
  list_price INTEGER NOT NULL,     -- toman, before the discount
  price INTEGER NOT NULL,          -- toman, after the discount
  amount INTEGER NOT NULL,         -- toman to transfer: price + extra (unique among live orders)
  extra INTEGER NOT NULL DEFAULT 0,
  discount TEXT,                   -- JSON {kind, code?, percent?, off?, until?, payment?, payments?, then?} or null
  coupon TEXT,
  status TEXT NOT NULL,            -- open | claimed | paid | rejected | expired | cancelled | refunded
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  claim TEXT,                      -- JSON {last4, ref, paidAt}: what the payer said
  claimed_at INTEGER,
  paid_at INTEGER,
  paid_by TEXT,                    -- auto:<deposit id> | admin | telegram:<name> | shop:<ref>
  deposit_id TEXT,
  applied_at INTEGER,              -- when the days were added (null: not yet)
  applied_ms INTEGER,
  applied_plan TEXT,
  until_after TEXT,
  reason TEXT,                     -- why rejected / refunded
  shop_ref TEXT UNIQUE,
  ip TEXT
);
CREATE INDEX IF NOT EXISTS orders_uid ON orders(uid, created_at);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status, created_at);
CREATE INDEX IF NOT EXISTS orders_amount ON orders(amount, created_at);
CREATE TABLE IF NOT EXISTS receipts (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  sha TEXT NOT NULL,               -- sha256 of the picture: the same one used twice
  type TEXT NOT NULL,
  size INTEGER NOT NULL,
  file TEXT,                       -- in SHARES/pay-receipts; null once deleted
  ref TEXT,                        -- the tracking number typed with it
  ref_key TEXT,
  status TEXT NOT NULL,            -- waiting | approved | rejected | replaced
  uploaded_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS receipts_waiting ON receipts(order_id) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS receipts_order ON receipts(order_id, uploaded_at);
CREATE INDEX IF NOT EXISTS receipts_sha ON receipts(sha);
CREATE INDEX IF NOT EXISTS receipts_ref ON receipts(ref_key);
CREATE TABLE IF NOT EXISTS deposits (
  id TEXT PRIMARY KEY,             -- the sender's id for the transfer (idempotency)
  amount INTEGER NOT NULL,
  at INTEGER,
  last4 TEXT,
  ref TEXT,
  received_at INTEGER NOT NULL,
  order_id TEXT,
  result TEXT NOT NULL             -- matched | unmatched | review | duplicate
);
CREATE TABLE IF NOT EXISTS codes (
  hash TEXT PRIMARY KEY,           -- sha256 of the code; the code itself is shown once
  kind TEXT NOT NULL,              -- gift | family
  hint TEXT NOT NULL,              -- last 4 characters, to tell codes apart
  plan TEXT,
  days INTEGER,
  owner TEXT,                      -- family: whose family it joins
  batch TEXT,
  note TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  redeemed_by TEXT,
  redeemed_at INTEGER,
  disabled INTEGER NOT NULL DEFAULT 0,
  shop_ref TEXT UNIQUE
);
CREATE TABLE IF NOT EXISTS coupons (
  code TEXT PRIMARY KEY,
  percent INTEGER,
  amount_off INTEGER,
  max_uses INTEGER,
  plans TEXT,                      -- JSON ["plus"] or null = all
  months TEXT,                     -- JSON [12] or null = all
  expires_at INTEGER,
  note TEXT,
  created_at INTEGER NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS coupon_uses (
  code TEXT NOT NULL,
  uid TEXT NOT NULL,
  order_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (code, uid)
);
CREATE TABLE IF NOT EXISTS price_locks (
  uid TEXT NOT NULL,
  plan TEXT NOT NULL,
  months INTEGER NOT NULL,
  price INTEGER NOT NULL,
  until INTEGER NOT NULL,          -- the plan's end when it was set (moves with renewals)
  order_id TEXT NOT NULL,
  PRIMARY KEY (uid, plan, months)
);
CREATE TABLE IF NOT EXISTS family_invites (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  member TEXT NOT NULL,
  status TEXT NOT NULL,            -- pending | accepted | declined | cancelled | expired
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE TABLE IF NOT EXISTS cards (  -- the owner's cards listeners transfer to (dashboard > Payments > Cards)
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL UNIQUE,     -- 16 digits
  holder TEXT NOT NULL,
  label TEXT,
  active INTEGER NOT NULL DEFAULT 0, -- 1: the one new orders show (at most one)
  created_at INTEGER NOT NULL,
  removed_at INTEGER               -- kept while an open order may still show it
);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  order_id TEXT,
  uid TEXT,
  actor TEXT NOT NULL,
  event TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS events_order ON events(order_id, id);
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'append_only'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'append_only'); END;
`;

const cardDigits = (v) =>
  String(v || "")
    .replace(/[۰-۹]/g, (d) => d.charCodeAt(0) - 0x06f0)
    .replace(/[٠-٩]/g, (d) => d.charCodeAt(0) - 0x0660)
    .replace(/[\s\-\u200c-\u200f]/g, "");
/** The check digit every bank card has: catches a mistyped number. */
function luhnOk(n) {
  let sum = 0;
  for (let i = 0; i < n.length; i++) {
    let d = Number(n[n.length - 1 - i]);
    if (i % 2 && (d *= 2) > 9) d -= 9;
    sum += d;
  }
  return sum % 10 === 0;
}
const cleanLine = (v, max) => String(v || "").replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);

export class PayError extends Error {
  constructor(code, status = 400, extra = {}) {
    super(code);
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

export class Payments {
  /**
   * @param {object} o
   * @param {string} o.file            payments.db
   * @param {string} [o.receiptsDir]   where receipt pictures are kept (default: pay-receipts beside its folder)
   * @param {import("./accounts.js").AccountStore} o.accounts
   * @param {() => object} o.prices    the price table (pay_prices.js parsePrices)
   * @param {{number?: string, holder?: string}} [o.card]  PAY_CARD_NUMBER / PAY_CARD_HOLDER: only the first card, while none was ever added in the dashboard
   * @param {string} [o.approveKey]    PAY_APPROVE_KEY
   * @param {string} [o.shopKey]       PAY_SHOP_KEY
   * @param {object} [o.notify]        { claim(view), paid(view), review(text) } (Telegram)
   * @param {() => number} [o.now]
   */
  constructor({ file, receiptsDir = join(dirname(file), "..", "pay-receipts"), accounts, prices, card = {}, approveKey = "", shopKey = "", notify = {}, now = () => Date.now(), log = console, refundWindowDays = refundDays(process.env, log) }) {
    this.refundHours = refundWindowDays * 24;
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;");
    this.db.exec(SCHEMA);
    this.files = new ReceiptFiles(receiptsDir);
    this.accounts = accounts;
    this.pricesFn = typeof prices === "function" ? prices : () => prices;
    // Which card an order was made with: it keeps showing that one when the card in use changes.
    if (!this.db.prepare("PRAGMA table_info(orders)").all().some((c) => c.name === "card_id")) this.db.exec("ALTER TABLE orders ADD COLUMN card_id INTEGER");
    this.approveKey = approveKey || "";
    this.shopKey = shopKey || "";
    this.notify = notify;
    this.now = now;
    this.log = log;
    this.limits = {
      order: new Limiter(8, HOUR),
      orderDay: new Limiter(20, DAY),
      claim: new Limiter(10, HOUR),
      receipt: new Limiter(15, HOUR),
      receiptDay: new Limiter(40, DAY),
      redeemUser: new Limiter(10, HOUR),
      redeemIp: new Limiter(30, HOUR),
      quote: new Limiter(60, HOUR),
      invite: new Limiter(20, DAY),
    };
    const number = String(card.number || "").replace(/\D/g, "");
    if (number.length === 16 && !this.db.prepare("SELECT 1 FROM cards LIMIT 1").get()) {
      this.db.prepare("INSERT INTO cards (number, holder, active, created_at) VALUES (?, ?, 1, ?)").run(number, cleanLine(card.holder, 60), this.now());
    }
    this.card = null;
    this.#loadCard();
    // The two keys sign the same way; one key for both would let a signed
    // body for one route be sent to the other.
    if (this.shopKey && this.shopKey === this.approveKey) {
      log.warn?.("[pay] PAY_SHOP_KEY is the same as PAY_APPROVE_KEY: the shop API stays off until it has its own key");
      this.shopKey = "";
    }
  }

  get on() {
    return Boolean(this.card);
  }

  // ----------------------------------------------------------------- cards

  /** Reads the card in use. The launch (when pay_prices.json gives no start) starts when payments first go on. */
  #loadCard() {
    this.card = this.db.prepare("SELECT id, number, holder FROM cards WHERE active = 1 AND removed_at IS NULL").get() || null;
    if (this.card && !this.meta("went_live")) this.setMeta("went_live", String(this.now()));
  }

  /** The card an order shows: the one it was made with. */
  #cardOf(o) {
    return (o.card_id && this.db.prepare("SELECT id, number, holder FROM cards WHERE id = ?").get(o.card_id)) || this.card;
  }

  #cardRow(id) {
    const c = this.db.prepare("SELECT * FROM cards WHERE id = ? AND removed_at IS NULL").get(Number(id) || 0);
    if (!c) throw new PayError("not_found", 404);
    return c;
  }

  #useCard(id) {
    this.db.prepare("UPDATE cards SET active = 0 WHERE active = 1").run();
    this.db.prepare("UPDATE cards SET active = 1 WHERE id = ?").run(id);
  }

  /** The owner hears of every change, so a card nobody meant to set is noticed. */
  #cardChanged(text) {
    this.#loadCard();
    Promise.resolve(this.notify.review?.(text)).catch(() => {});
    return this.listCards();
  }

  /** For the dashboard: last 4 digits only. */
  listCards() {
    return this.db
      .prepare(
        `SELECT c.*, (SELECT COUNT(*) FROM orders o WHERE o.card_id = c.id AND o.status IN ('open','claimed')) live,
           (SELECT COUNT(*) FROM orders o WHERE o.card_id = c.id AND o.status = 'paid') paid
         FROM cards c WHERE removed_at IS NULL ORDER BY active DESC, id`,
      )
      .all()
      .map((c) => ({ id: c.id, last4: c.number.slice(-4), holder: c.holder, label: c.label || "", active: c.active === 1, liveOrders: c.live, paidOrders: c.paid, createdAt: iso(c.created_at) }));
  }

  /** Adds a card (a removed one comes back). The first one, or [use], is shown to listeners from now on. */
  addCard({ number, holder, label = "", use = false } = {}, actor = "admin") {
    const n = cardDigits(number);
    if (!/^\d{16}$/.test(n) || /^(\d)\1+$/.test(n) || !luhnOk(n)) throw new PayError("bad_card");
    const h = cleanLine(holder, 60);
    if (!h) throw new PayError("need_holder");
    const old = this.db.prepare("SELECT id, removed_at FROM cards WHERE number = ?").get(n);
    if (old && !old.removed_at) throw new PayError("card_exists", 409);
    const first = !this.card;
    this.#tx(() => {
      let id = old?.id;
      if (old) this.db.prepare("UPDATE cards SET holder = ?, label = ?, removed_at = NULL, active = 0 WHERE id = ?").run(h, cleanLine(label, 40) || null, id);
      else id = Number(this.db.prepare("INSERT INTO cards (number, holder, label, created_at) VALUES (?, ?, ?, ?)").run(n, h, cleanLine(label, 40) || null, this.now()).lastInsertRowid);
      if (first || use === true) this.#useCard(id);
      this.#event(actor, "card_added", { detail: { card: id, last4: n.slice(-4), inUse: first || use === true } });
    });
    return this.#cardChanged(`Payment card …${n.slice(-4)} added${first || use === true ? " and now shown to listeners" : ""}.`);
  }

  /** New orders show this card. Orders already made keep theirs. */
  useCard(id, actor = "admin") {
    const c = this.#cardRow(id);
    if (c.active) return this.listCards();
    this.#tx(() => {
      this.#useCard(c.id);
      this.#event(actor, "card_in_use", { detail: { card: c.id, last4: c.number.slice(-4) } });
    });
    return this.#cardChanged(`Listeners now pay to card …${c.number.slice(-4)}.`);
  }

  /** The name and the note; another number is another card. */
  editCard(id, { holder, label } = {}, actor = "admin") {
    const c = this.#cardRow(id);
    const h = holder === undefined ? c.holder : cleanLine(holder, 60);
    if (!h) throw new PayError("need_holder");
    this.db.prepare("UPDATE cards SET holder = ?, label = ? WHERE id = ?").run(h, label === undefined ? c.label : cleanLine(label, 40) || null, c.id);
    this.#event(actor, "card_edited", { detail: { card: c.id, last4: c.number.slice(-4) } });
    return this.#cardChanged(`The name or note of payment card …${c.number.slice(-4)} was changed.`);
  }

  /** The card in use can only go when it is the last one: then payments are off. */
  removeCard(id, actor = "admin") {
    const c = this.#cardRow(id);
    if (c.active && this.listCards().length > 1) throw new PayError("card_in_use", 409);
    this.#tx(() => {
      this.db.prepare("UPDATE cards SET removed_at = ?, active = 0 WHERE id = ?").run(this.now(), c.id);
      this.#event(actor, "card_removed", { detail: { card: c.id, last4: c.number.slice(-4) } });
    });
    return this.#cardChanged(`Payment card …${c.number.slice(-4)} removed${c.active ? ". No card is left: payments are off" : ""}.`);
  }

  get prices() {
    return this.pricesFn();
  }

  meta(k) {
    return this.db.prepare("SELECT v FROM meta WHERE k = ?").get(k)?.v ?? null;
  }

  setMeta(k, v) {
    this.db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, v);
  }

  get wentLive() {
    const v = Number(this.meta("went_live"));
    return Number.isFinite(v) && v > 0 ? v : null;
  }

  #event(actor, event, { orderId = null, uid = null, detail = null } = {}) {
    this.db
      .prepare("INSERT INTO events (at, order_id, uid, actor, event, detail) VALUES (?, ?, ?, ?, ?, ?)")
      .run(this.now(), orderId, uid, String(actor).slice(0, 80), event, detail == null ? null : JSON.stringify(detail).slice(0, 2000));
  }

  #tx(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  #row(id) {
    return this.db.prepare("SELECT * FROM orders WHERE id = ?").get(String(id || "")) || null;
  }

  // ---------------------------------------------------------------- prices

  /**
   * The account's payments so far, oldest first: card and shop orders of any
   * plan, each once however many months it bought; a refunded one stays counted.
   */
  #paidOrders(uid, except = "") {
    return this.db.prepare("SELECT id FROM orders WHERE uid = ? AND id != ? AND status IN ('paid','refunded') ORDER BY paid_at").all(uid, except).map((x) => x.id);
  }

  /** The price of last time, kept until the plan really ends (see keepLocks). */
  #lock(uid, plan, months) {
    const lock = this.db.prepare("SELECT price, until, order_id FROM price_locks WHERE uid = ? AND plan = ? AND months = ?").get(uid, plan, months);
    if (!lock) return null;
    // From the order: locks written before new-member prices stopped being kept hold the discounted price.
    const o = this.#row(lock.order_id);
    return { price: o ? this.#keptPrice(o) : lock.price, until: this.#lockEnd(uid, lock.until) };
  }

  /** What renewing [o] in time keeps: its price, without the new-member discount. */
  #keptPrice(o) {
    const d = o.discount ? JSON.parse(o.discount) : null;
    if (d?.kind === "new_user") return d.then ?? o.list_price;
    // Older orders without `then`: a renewal that had kept such a price.
    const old = d?.kind === "loyalty" && this.db.prepare("SELECT 1 FROM orders WHERE uid = ? AND plan = ? AND months = ? AND price = ? AND created_at < ? AND json_extract(discount, '$.kind') = 'new_user' AND json_extract(discount, '$.then') IS NULL").get(o.uid, o.plan, o.months, o.price, o.created_at);
    return old ? o.list_price : o.price;
  }

  /** [until], or the end of the account's own time when that went on without a break. */
  #lockEnd(uid, until) {
    const { end, since } = this.accounts.ownTime(uid, this.now());
    if (!end || end <= until) return until;
    return until + GRACE_MS >= this.now() || (since && since <= until + GRACE_MS) ? end : until;
  }

  /**
   * Kept prices follow the plan's end: days for a friend, a gift or time in a
   * family move it as much as a renewal does. Every minute (tick).
   */
  keepLocks() {
    const now = this.now();
    for (const l of this.db.prepare("SELECT uid, plan, months, until FROM price_locks WHERE until + ? >= ?").all(GRACE_MS, now)) {
      const until = this.#lockEnd(l.uid, l.until);
      // (Frozen time moves on by itself: an hour is near enough.)
      if (until - l.until >= HOUR) this.db.prepare("UPDATE price_locks SET until = ? WHERE uid = ? AND plan = ? AND months = ?").run(until, l.uid, l.plan, l.months);
    }
  }

  /** A coupon [code] for [uid] on plan/months, or throws why not. */
  #coupon(code, uid, plan, months) {
    const c = this.db.prepare("SELECT * FROM coupons WHERE code = ?").get(cleanCoupon(code));
    if (!c || c.disabled) throw new PayError("bad_coupon");
    const now = this.now();
    if (c.expires_at && c.expires_at <= now) throw new PayError("coupon_expired");
    if (c.plans && !JSON.parse(c.plans).includes(plan)) throw new PayError("coupon_not_for_plan");
    if (c.months && !JSON.parse(c.months).includes(months)) throw new PayError("coupon_not_for_plan");
    if (this.db.prepare("SELECT 1 FROM coupon_uses WHERE code = ? AND uid = ?").get(c.code, uid)) throw new PayError("coupon_used");
    if (c.max_uses) {
      const used = this.db.prepare("SELECT COUNT(*) n FROM coupon_uses WHERE code = ?").get(c.code).n;
      const held = this.db.prepare("SELECT COUNT(*) n FROM orders WHERE coupon = ? AND status IN ('open','claimed') AND uid != ?").get(c.code, uid).n;
      if (used + held >= c.max_uses) throw new PayError("coupon_used_up");
    }
    return c;
  }

  /** What [plan]/[months] costs [uid] now, with the best single discount. */
  quote(uid, { plan, months, coupon = null } = {}) {
    months = Number(months);
    if (!PLAN_IDS.includes(plan) || !PERIODS.includes(months)) throw new PayError("bad_plan");
    const c = coupon ? this.#coupon(coupon, uid, plan, months) : null;
    return priceQuote(this.prices, plan, months, {
      now: this.now(),
      wentLive: this.wentLive,
      paidOrders: uid ? this.#paidOrders(uid).length : null,
      coupon: c,
      lock: uid ? this.#lock(uid, plan, months) : null,
      graceMs: GRACE_MS,
    });
  }

  /** The price table as this account sees it (GET /pay/prices). */
  priceList(uid) {
    const P = this.prices;
    const win = launchWindow(P, this.wentLive);
    const now = this.now();
    return {
      on: this.on,
      currency: "IRT",
      orderMinutes: ORDER_MINUTES,
      refundHours: this.refundHours,
      launch: win && now >= win.start && now < win.end ? { until: iso(win.end) } : null,
      plans: PLAN_IDS.map((id) => {
        const monthly1 = P.plans[id].periods[1].list;
        return {
          id,
          seats: P.plans[id].seats,
          options: PERIODS.map((m) => {
            const q = this.quote(uid, { plan: id, months: m });
            return {
              months: m,
              days: q.days,
              list: q.list,
              price: q.price,
              discount: q.discount,
              monthly: Math.round(q.price / m),
              // Against paying the 1-month list price every month.
              save: m > 1 ? Math.max(0, Math.round((1 - q.price / (monthly1 * m)) * 100)) : 0,
            };
          }),
        };
      }),
    };
  }

  // ---------------------------------------------------------------- orders

  /** What the app may see of an order. */
  view(o) {
    if (!o) return null;
    const live = LIVE.includes(o.status);
    const receipt = this.#receipt(o.id);
    const card = live && o.kind === "card" ? this.#cardOf(o) : null;
    return {
      id: o.id,
      kind: o.kind,
      plan: o.plan,
      months: o.months,
      days: o.days,
      list: o.list_price,
      price: o.price,
      amount: o.amount,
      discount: o.discount ? JSON.parse(o.discount) : null,
      status: o.status,
      createdAt: iso(o.created_at),
      expiresAt: iso(o.expires_at),
      claimedAt: iso(o.claimed_at),
      paidAt: iso(o.paid_at),
      claim: o.claim ? JSON.parse(o.claim) : null,
      untilAfter: o.until_after || null,
      // Paid, but its days begin when they leave the family they are in.
      ...(o.status === "paid" && !o.applied_at && this.accounts.inActiveFamily(o.uid, this.now()) ? { waitsFor: "family" } : {}),
      reason: o.reason || null,
      receipt: receipt ? { uploadedAt: iso(receipt.uploaded_at), status: receipt.status } : null,
      canUpload: this.#canUpload(o),
      ...(card ? { card: { number: groupCard(card.number), holder: card.holder } } : {}),
    };
  }

  /** The admin's view: the user-facing one plus who, how and the audit trail flags. */
  adminView(o) {
    const v = this.view(o);
    delete v.card;
    // Which of the owner's cards the money should be on.
    if (o.kind === "card" && o.card_id) v.toCard = this.#cardOf(o)?.number.slice(-4) || null;
    const r = this.#receipt(o.id);
    if (r) {
      v.receipt = {
        id: r.id,
        status: r.status,
        uploadedAt: iso(r.uploaded_at),
        type: r.type,
        size: r.size,
        ref: r.ref,
        hasPicture: Boolean(r.file),
        uploads: this.db.prepare("SELECT COUNT(*) n FROM receipts WHERE order_id = ?").get(o.id).n,
      };
    }
    if (r || o.status === "claimed") {
      v.warnings = this.#warnings(o, r);
      v.earlier = this.#earlier(o);
    }
    v.canApprove = this.#canApprove(o);
    return { ...v, uid: o.uid, username: this.accounts.usernameOf(o.uid), paidBy: o.paid_by, depositId: o.deposit_id, appliedAt: iso(o.applied_at), coupon: o.coupon, ip: o.ip };
  }

  /** Plan checks before money changes hands, so a payment can always be applied. */
  #canBuy(uid, plan) {
    // Only a family still in force blocks: one that ended holds nothing
    // (extendPlan takes the account out of it when the payment is applied).
    if (this.accounts.inActiveFamily(uid, this.now())) throw new PayError("in_family", 409);
    const own = this.accounts.access(uid, this.now()).plan;
    // A plan with no end has nothing to add to: never take money for it.
    if (own.id !== "free" && !own.until) throw new PayError("no_end_plan", 409);
  }

  /**
   * Picks 1-999 so price + extra is not the amount of a live order or of one
   * made in the last 48 h (6 h for one nobody claimed or paid), or of a
   * rejected one that can still get a new receipt.
   */
  #uniqueExtra(price) {
    const now = this.now();
    const taken = new Set(
      this.db
        .prepare(
          `SELECT amount FROM orders WHERE kind = 'card' AND amount BETWEEN ? AND ? AND (
             status IN ('open','claimed')
             OR (status = 'rejected' AND updated_at > ?)
             OR (created_at > ? AND (claimed_at IS NOT NULL OR status NOT IN ('expired','cancelled')))
             OR created_at > ?)`,
        )
        .all(price + 1, price + 999, now - RESEND_MS, now - MATCH_MS, now - UNCLAIMED_HOLD_MS)
        .map((r) => r.amount - price),
    );
    if (taken.size >= 999) throw new PayError("busy", 503);
    for (let i = 0; i < 50; i++) {
      const x = randomInt(1, 1000);
      if (!taken.has(x)) return x;
    }
    for (let x = 1; x < 1000; x++) if (!taken.has(x)) return x;
    throw new PayError("busy", 503);
  }

  /** The account's live order (open or claimed), expiring old ones first. */
  liveOrder(uid) {
    this.expire();
    return this.db.prepare("SELECT * FROM orders WHERE uid = ? AND status IN ('open','claimed') ORDER BY created_at DESC LIMIT 1").get(uid) || null;
  }

  /**
   * A new order for [uid]. One live order per account: an open one for the
   * same choice is given back, another open one is cancelled; a claimed one
   * waits for its approval (409 pending_claim).
   */
  createOrder(uid, { plan, months, coupon = null } = {}, { ip = null } = {}) {
    if (!this.on) throw new PayError("payments_off", 503);
    if (!uid || !this.accounts.usernameOf(uid)) throw new PayError("sign_in", 401);
    months = Number(months);
    if (!PLAN_IDS.includes(plan) || !PERIODS.includes(months)) throw new PayError("bad_plan");
    this.#canBuy(uid, plan);
    const live = this.liveOrder(uid);
    const couponName = coupon ? cleanCoupon(coupon) : null;
    if (live?.status === "claimed") throw new PayError("pending_claim", 409, { order: this.view(live) });
    if (live && live.plan === plan && live.months === months && (live.coupon || null) === couponName) return { order: this.view(live), existing: true };
    if (!this.limits.order.hit(uid, this.now()) || !this.limits.orderDay.hit(uid, this.now())) throw new PayError("slow_down", 429);
    const q = this.quote(uid, { plan, months, coupon: couponName });
    const now = this.now();
    const id = `o_${randomBytes(8).toString("hex")}`;
    this.#tx(() => {
      if (live) {
        this.db.prepare("UPDATE orders SET status = 'cancelled', updated_at = ?, reason = 'replaced' WHERE id = ? AND status = 'open'").run(now, live.id);
        this.#event("user", "cancelled", { orderId: live.id, uid, detail: { why: "replaced" } });
      }
      const extra = this.#uniqueExtra(q.price);
      this.db
        .prepare(
          `INSERT INTO orders (id, uid, kind, plan, months, days, list_price, price, amount, extra, discount, coupon, status, created_at, expires_at, updated_at, ip, card_id)
           VALUES (?, ?, 'card', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`,
        )
        .run(id, uid, plan, months, q.days, q.list, q.price, q.price + extra, extra, q.discount ? JSON.stringify(q.discount) : null, q.discount?.kind === "code" ? couponName : null, now, now + ORDER_MINUTES * MIN, now, ip ? String(ip).slice(0, 64) : null, this.card.id);
      this.#event("user", "created", { orderId: id, uid, detail: { plan, months, list: q.list, price: q.price, amount: q.price + extra, discount: q.discount } });
    });
    return { order: this.view(this.#row(id)), existing: false };
  }

  /** The account's own order (null if not theirs). */
  userOrder(uid, id) {
    this.expire();
    const o = this.#row(id);
    return o && o.uid === uid ? this.view(o) : null;
  }

  /** "I paid": what the payer says about the transfer. */
  claim(uid, id, { last4 = "", ref = "", paidAt = "" } = {}) {
    if (!this.limits.claim.hit(uid, this.now())) throw new PayError("slow_down", 429);
    this.expire();
    const o = this.#row(id);
    if (!o || o.uid !== uid) throw new PayError("not_found", 404);
    const l4 = String(last4 || "").replace(/\D/g, "");
    if (l4 && l4.length !== 4) throw new PayError("bad_last4");
    const r = cleanRef(ref);
    if (looksLikeCard(r)) throw new PayError("card_number");
    const at = paidAt ? Date.parse(paidAt) : NaN;
    const claim = { last4: l4 || null, ref: r || null, paidAt: Number.isFinite(at) ? iso(at) : null };
    if (!claim.last4 && !claim.ref) throw new PayError("need_last4_or_ref");
    const now = this.now();
    // A claim may also come just after the 30 minutes ran out.
    const ch = this.db
      .prepare("UPDATE orders SET status = 'claimed', claim = ?, claimed_at = ?, updated_at = ? WHERE id = ? AND (status IN ('open','claimed') OR (status = 'expired' AND claimed_at IS NULL AND expires_at > ?))")
      .run(JSON.stringify(claim), now, now, o.id, now - LATE_CLAIM_MS);
    if (ch.changes !== 1) throw new PayError("not_open", 409, { order: this.view(this.#row(o.id)) });
    this.#event("user", "claimed", { orderId: o.id, uid, detail: claim });
    // The transfer may have been reported before the claim.
    this.#matchWaitingDeposit(this.#row(o.id));
    const after = this.#row(o.id);
    if (after.status === "claimed") Promise.resolve(this.notify.claim?.(this.adminView(after))).catch(() => {});
    return this.view(after);
  }

  // -------------------------------------------------------------- receipts

  /** The order's latest receipt (one that was replaced only counts as history). */
  #receipt(orderId) {
    return this.db.prepare("SELECT * FROM receipts WHERE order_id = ? AND status != 'replaced' ORDER BY uploaded_at DESC, rowid DESC LIMIT 1").get(orderId) || null;
  }

  /** May the payer send (or replace) a receipt for this order now? */
  #canUpload(o) {
    if (o.kind !== "card") return false;
    const now = this.now();
    if (LIVE.includes(o.status)) return true;
    if (o.status === "expired" || o.status === "cancelled") return o.claimed_at == null && o.expires_at > now - LATE_CLAIM_MS;
    return o.status === "rejected" && o.updated_at > now - RESEND_MS;
  }

  #uploadable(uid, id) {
    this.expire();
    const o = this.#row(id);
    if (!o || o.uid !== uid) throw new PayError("not_found", 404);
    if (!this.#canUpload(o)) throw new PayError("not_open", 409, { order: this.view(o) });
    if (!LIVE.includes(o.status)) {
      // One live order per account: this one would become live again.
      const other = this.liveOrder(uid);
      if (other) throw new PayError("other_order", 409, { order: this.view(other) });
    }
    return o;
  }

  /** Asked before the picture is read: whose order, is it open, not too many tries. */
  checkReceipt(uid, id) {
    this.#uploadable(uid, id);
    if (!this.limits.receipt.hit(uid, this.now()) || !this.limits.receiptDay.hit(uid, this.now())) throw new PayError("slow_down", 429);
  }

  /**
   * The payer's picture of the receipt ([data]: its bytes): the order now
   * waits for the admin, however long that takes. Sending again replaces the
   * picture; the very same one again (a retry whose answer got lost) changes
   * nothing.
   */
  uploadReceipt(uid, id, { data, ref = "" } = {}) {
    if (!data?.length) throw new PayError("bad_image");
    if (data.length > MAX_RECEIPT) throw new PayError("image_too_big", 413);
    const info = pictureInfo(data);
    if (!info) throw new PayError("bad_image");
    const r = cleanRef(ref);
    if (looksLikeCard(r)) throw new PayError("card_number");
    const o = this.#uploadable(uid, id); // again: it may have been decided while the picture came in
    const hash = sha256(data);
    const old = this.#receipt(o.id);
    const waiting = old?.status === "waiting" ? old : null;
    if (waiting && waiting.sha === hash && (!r || r === waiting.ref)) return this.view(o);

    const now = this.now();
    const rid = `r_${randomBytes(8).toString("hex")}`;
    const file = `${rid}.${info.ext}`;
    const said = o.claim ? JSON.parse(o.claim) : {};
    const claim = { last4: said.last4 || null, ref: r || said.ref || null, paidAt: said.paidAt || null };
    this.files.save(file, data);
    try {
      this.#tx(() => {
        const ch = this.db
          .prepare("UPDATE orders SET status = 'claimed', claim = ?, claimed_at = ?, reason = NULL, updated_at = ? WHERE id = ? AND status = ?")
          .run(JSON.stringify(claim), waiting ? o.claimed_at : now, now, o.id, o.status);
        if (ch.changes !== 1) throw new PayError("not_open", 409);
        if (waiting) this.db.prepare("UPDATE receipts SET status = 'replaced', decided_at = ?, file = NULL WHERE id = ?").run(now, waiting.id);
        this.db
          .prepare("INSERT INTO receipts (id, order_id, uid, sha, type, size, file, ref, ref_key, status, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?)")
          .run(rid, o.id, uid, hash, info.type, data.length, file, claim.ref, refKey(claim.ref), now);
        this.#event("user", "receipt", { orderId: o.id, uid, detail: { receipt: rid, type: info.type, size: data.length, ref: claim.ref, from: o.status, replaced: waiting?.id || null } });
      });
    } catch (e) {
      this.files.remove(file);
      throw e;
    }
    if (waiting?.file) this.#removeFile(waiting.file);
    // The transfer may have been reported already (the auto-approve webhook).
    this.#matchWaitingDeposit(this.#row(o.id));
    const after = this.#row(o.id);
    if (after.status === "claimed") Promise.resolve(this.notify.claim?.(this.adminView(after))).catch(() => {});
    return this.view(after);
  }

  #removeFile(name) {
    try {
      this.files.remove(name);
      return true;
    } catch (e) {
      this.log.error?.(`[pay] receipt picture not deleted: ${e.message}`);
      return false;
    }
  }

  /** { type, data } of a receipt's picture, for the admin only. */
  receiptPicture(id) {
    const r = this.db.prepare("SELECT type, file FROM receipts WHERE id = ?").get(String(id || ""));
    const data = r?.file ? this.files.read(r.file) : null;
    return data ? { type: r.type, data } : null;
  }

  /**
   * Orders that used up [o]'s discount since it was made (it had
   * expired or was cancelled, and came back with a receipt): its price stays
   * what the payer was shown, the admin decides.
   */
  #discountUsed(o) {
    const d = o.discount && !["paid", "refunded"].includes(o.status) ? JSON.parse(o.discount) : null;
    if (d?.kind === "new_user") {
      const paid = this.#paidOrders(o.uid, o.id);
      return paid.length >= this.prices.newUser.payments ? paid : [];
    }
    if (d?.kind !== "code" || !o.coupon) return [];
    const mine = this.db.prepare("SELECT order_id FROM coupon_uses WHERE code = ? AND uid = ? AND order_id != ?").all(o.coupon, o.uid, o.id);
    if (mine.length) return mine.map((x) => x.order_id);
    const max = this.db.prepare("SELECT max_uses FROM coupons WHERE code = ?").get(o.coupon)?.max_uses;
    const used = max ? this.db.prepare("SELECT order_id FROM coupon_uses WHERE code = ? AND order_id != ? ORDER BY at DESC").all(o.coupon, o.id) : [];
    return max && used.length >= max ? used.map((x) => x.order_id) : [];
  }

  /** Other orders of the payer that were paid after [o] was made: this may be the same money. */
  #paidSince(o) {
    if (["paid", "refunded"].includes(o.status)) return [];
    return this.db.prepare("SELECT id FROM orders WHERE uid = ? AND id != ? AND status = 'paid' AND paid_at > ? ORDER BY paid_at DESC LIMIT 5").all(o.uid, o.id, o.created_at).map((x) => x.id);
  }

  /** What the admin should look at twice: the same picture or tracking number seen before, a discount used up since, another order paid since. */
  #warnings(o, r) {
    const out = [];
    const orders = (ids) =>
      [...new Set(ids)].slice(0, 5).flatMap((id) => {
        const x = this.#row(id);
        return x ? [{ id, username: this.accounts.usernameOf(x.uid), status: x.status, same: id === o.id }] : [];
      });
    if (r) {
      const same = this.db.prepare("SELECT order_id FROM receipts WHERE sha = ? AND id != ? AND (order_id != ? OR status = 'rejected') ORDER BY uploaded_at").all(r.sha, r.id, o.id);
      if (same.length) out.push({ kind: "picture", orders: orders(same.map((x) => x.order_id)) });
    }
    const key = refKey(r?.ref || (o.claim ? JSON.parse(o.claim).ref : ""));
    if (key) {
      const ids = this.db.prepare("SELECT order_id FROM receipts WHERE ref_key = ? AND order_id != ? ORDER BY uploaded_at").all(key, o.id).map((x) => x.order_id);
      // Claims without a picture, and transfers the webhook linked.
      const like = `%${key}%`;
      for (const x of this.db.prepare("SELECT id, claim FROM orders WHERE claim LIKE ? AND id != ?").all(like, o.id)) if (refKey(JSON.parse(x.claim).ref) === key) ids.push(x.id);
      for (const x of this.db.prepare("SELECT order_id, ref FROM deposits WHERE ref LIKE ? AND order_id IS NOT NULL AND order_id != ?").all(like, o.id)) if (refKey(x.ref) === key) ids.push(x.order_id);
      if (ids.length) out.push({ kind: "ref", orders: orders(ids) });
    }
    const other = this.#discountUsed(o);
    if (other.length) out.push({ kind: "discount", orders: orders(other) });
    const since = this.#paidSince(o);
    if (since.length) out.push({ kind: "paid", orders: orders(since) });
    return out;
  }

  /** The account's other orders, in numbers and the latest few. */
  #earlier(o) {
    const n = Object.fromEntries(this.db.prepare("SELECT status, COUNT(*) n FROM orders WHERE uid = ? AND id != ? GROUP BY status").all(o.uid, o.id).map((x) => [x.status, x.n]));
    const last = this.db
      .prepare("SELECT id, plan, months, amount, status, created_at FROM orders WHERE uid = ? AND id != ? AND status IN ('paid','rejected','refunded') ORDER BY created_at DESC LIMIT 3")
      .all(o.uid, o.id)
      .map((x) => ({ id: x.id, plan: x.plan, months: x.months, amount: x.amount, status: x.status, createdAt: iso(x.created_at) }));
    return { paid: n.paid || 0, rejected: n.rejected || 0, refunded: n.refunded || 0, last };
  }

  /** Pictures go 90 days after the decision; files no row knows go too. */
  pruneReceipts() {
    const old = this.db.prepare("SELECT id, order_id, uid, file FROM receipts WHERE file IS NOT NULL AND decided_at IS NOT NULL AND decided_at <= ?").all(this.now() - RECEIPT_KEEP_MS);
    for (const r of old) {
      if (!this.#removeFile(r.file)) continue;
      this.db.prepare("UPDATE receipts SET file = NULL WHERE id = ?").run(r.id);
      this.#event("job", "receipt_deleted", { orderId: r.order_id, uid: r.uid, detail: { receipt: r.id } });
    }
    this.files.sweep(new Set(this.db.prepare("SELECT file FROM receipts WHERE file IS NOT NULL").all().map((r) => r.file)));
    return old.length;
  }

  /** The payer drops an open order. (A receipt is still taken for a while: they may have paid.) */
  cancel(uid, id) {
    const o = this.#row(id);
    if (!o || o.uid !== uid) throw new PayError("not_found", 404);
    const now = this.now();
    if (this.db.prepare("UPDATE orders SET status = 'cancelled', updated_at = ?, reason = 'user' WHERE id = ? AND status = 'open'").run(now, o.id).changes !== 1) {
      throw new PayError("not_open", 409, { order: this.view(o) });
    }
    this.#event("user", "cancelled", { orderId: o.id, uid });
    return this.view(this.#row(o.id));
  }

  /**
   * Open orders past 30 minutes and claims unanswered for 72 h expire (both
   * can still be approved). A claim with a receipt waits for its decision.
   */
  expire() {
    const now = this.now();
    const gone = this.db
      .prepare("SELECT id, uid, status FROM orders WHERE (status = 'open' AND expires_at <= ?) OR (status = 'claimed' AND claimed_at <= ? AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.order_id = orders.id AND r.status = 'waiting'))")
      .all(now, now - CLAIM_WAIT_MS);
    for (const o of gone) {
      if (this.db.prepare("UPDATE orders SET status = 'expired', updated_at = ? WHERE id = ? AND status = ?").run(now, o.id, o.status).changes) {
        this.#event("job", "expired", { orderId: o.id, uid: o.uid, detail: { from: o.status } });
      }
    }
    this.db.prepare("UPDATE family_invites SET status = 'expired', decided_at = ? WHERE status = 'pending' AND created_at <= ?").run(now, now - INVITE_MS);
    return gone.length;
  }

  // ------------------------------------------------------------ approving

  /**
   * Marks the order paid (only once: one row update is the lock) and adds its
   * days. [from]: the statuses it may come from.
   */
  #markPaid(id, actor, { depositId = null, from = ["open", "claimed", "expired", "cancelled"] } = {}) {
    const now = this.now();
    const marks = from.map(() => "?").join(",");
    const done = this.#tx(() => {
      const ch = this.db
        .prepare(`UPDATE orders SET status = 'paid', paid_at = ?, paid_by = ?, deposit_id = COALESCE(?, deposit_id), reason = NULL, updated_at = ? WHERE id = ? AND status IN (${marks})`)
        .run(now, actor, depositId, now, id, ...from);
      if (ch.changes !== 1) return false;
      this.db.prepare("UPDATE receipts SET status = 'approved', decided_at = ? WHERE order_id = ? AND status = 'waiting'").run(now, id);
      const o = this.#row(id);
      this.#event(actor, "paid", { orderId: id, uid: o.uid, detail: { amount: o.amount, depositId, receipt: this.#receipt(id)?.id || null } });
      return true;
    });
    if (!done) return false;
    this.#apply(id);
    Promise.resolve(this.notify.paid?.(this.adminView(this.#row(id)))).catch(() => {});
    return true;
  }

  /** Adds a paid order's days to the account (idempotent; retried by tick()). */
  #apply(id) {
    const o = this.#row(id);
    if (!o || o.status !== "paid" || o.applied_at) return;
    try {
      const out = this.accounts.extendPlan(o.uid, { plan: o.plan, days: o.days, orderId: o.id, source: o.kind === "shop" ? "shop" : "pay", ratio: familyRatio(this.prices) }, this.now());
      const until = out.access.plan.until;
      const now = this.now();
      this.#tx(() => {
        this.db.prepare("UPDATE orders SET applied_at = ?, applied_ms = ?, applied_plan = ?, until_after = ?, updated_at = ? WHERE id = ? AND applied_at IS NULL").run(now, out.addedMs, out.plan, until, now, o.id);
        this.#afterApply(o, until);
      });
      this.#event("job", out.already ? "applied_before" : "applied", { orderId: o.id, uid: o.uid, detail: { plan: out.plan, until } });
    } catch (e) {
      // tick() retries every minute: write it down and tell the admin only
      // when the reason is new, not 1,440 times a day.
      const error = String(e.message);
      const last = this.db.prepare("SELECT detail FROM events WHERE order_id = ? AND event = 'apply_failed' ORDER BY id DESC LIMIT 1").get(o.id);
      let lastError = null;
      try {
        lastError = last ? JSON.parse(last.detail || "{}").error : null;
      } catch {
        // a cut-off detail: treat as new
      }
      if (last && lastError === error) return;
      this.#event("job", "apply_failed", { orderId: o.id, uid: o.uid, detail: { error } });
      Promise.resolve(this.notify.review?.(`Paid order ${o.id} could not be applied (${error}). Dashboard → Payments`)).catch(() => {});
    }
  }

  /** Price lock and coupon use, after an order's days were added. */
  #afterApply(o, until) {
    const end = until ? Date.parse(until) : null;
    this.#moveLocks(o.uid, end);
    if (end && o.kind === "card") {
      this.db
        .prepare("INSERT INTO price_locks (uid, plan, months, price, until, order_id) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(uid, plan, months) DO UPDATE SET price = excluded.price, until = excluded.until, order_id = excluded.order_id")
        .run(o.uid, o.plan, o.months, this.#keptPrice(o), end, o.id);
    }
    if (o.coupon) this.db.prepare("INSERT OR IGNORE INTO coupon_uses (code, uid, order_id, at) VALUES (?, ?, ?, ?)").run(o.coupon, o.uid, o.id, this.now());
  }

  /** The plan went on without lapsing (a renewal or a code): its locks follow its end. */
  #moveLocks(uid, end) {
    if (!end) return;
    this.db.prepare("UPDATE price_locks SET until = ? WHERE uid = ? AND until + ? >= ? AND until < ?").run(end, uid, GRACE_MS, this.now(), end);
  }

  /** May the admin approve [o] by hand now? A cancelled one as long as its amount can still arrive. */
  #canApprove(o) {
    if (o.status === "cancelled") return o.kind === "card" && o.created_at > this.now() - MATCH_MS;
    return ["open", "claimed", "expired", "rejected"].includes(o.status);
  }

  /** Why a decision can't be made on [o] any more. */
  #decided(o) {
    const code = { paid: "already_paid", rejected: "already_rejected", cancelled: "cancelled", refunded: "refunded" }[o.status] || "not_open";
    return new PayError(code, 409, { order: this.adminView(o) });
  }

  /** The admin decided about picture [receipt]; the payer may have sent another since. */
  #sameReceipt(o, receipt) {
    if (receipt && this.#receipt(o.id)?.id !== String(receipt)) throw new PayError("receipt_changed", 409, { order: this.adminView(o) });
  }

  /**
   * Dashboard / Telegram: approve by hand. The order's one row update is the
   * lock, so a second click (or one in the other place) gets already_paid.
   * [receipt]: the picture the admin was looking at.
   */
  approve(id, actor = "admin", { receipt = null } = {}) {
    const o = this.#row(id);
    if (!o) throw new PayError("not_found", 404);
    if (o.status === "paid" && !o.applied_at) {
      this.#apply(id); // a failed apply can be retried this way
      return this.adminView(this.#row(id));
    }
    if (!this.#canApprove(o)) throw this.#decided(o);
    this.#sameReceipt(o, receipt);
    // Nobody to give the plan to: the money goes back by hand.
    if (!this.accounts.usernameOf(o.uid)) throw new PayError("no_account", 409);
    if (!this.#markPaid(id, actor, { from: ["open", "claimed", "expired", "rejected", "cancelled"] })) throw this.#decided(this.#row(id));
    return this.adminView(this.#row(id));
  }

  /** [reason]: a REJECT_REASONS code or the admin's own words; the payer sees it. */
  reject(id, actor = "admin", reason = "", { receipt = null } = {}) {
    const o = this.#row(id);
    if (!o) throw new PayError("not_found", 404);
    if (!["open", "claimed", "expired"].includes(o.status)) throw this.#decided(o);
    this.#sameReceipt(o, receipt);
    const why = String(reason ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    if (!why) throw new PayError("need_reason");
    const now = this.now();
    this.#tx(() => {
      const ch = this.db.prepare("UPDATE orders SET status = 'rejected', reason = ?, updated_at = ? WHERE id = ? AND status = ?").run(why, now, id, o.status);
      if (ch.changes !== 1) throw new PayError("not_open", 409);
      this.db.prepare("UPDATE receipts SET status = 'rejected', decided_at = ? WHERE order_id = ? AND status = 'waiting'").run(now, id);
      this.#event(actor, "rejected", { orderId: id, uid: o.uid, detail: { reason: why, receipt: this.#receipt(id)?.id || null } });
    });
    return this.adminView(this.#row(id));
  }

  /** Refund (the money goes back by hand): the order's days come off the account. */
  refund(id, actor = "admin", note = "") {
    const o = this.#row(id);
    if (!o) throw new PayError("not_found", 404);
    const now = this.now();
    if (this.db.prepare("UPDATE orders SET status = 'refunded', reason = ?, updated_at = ? WHERE id = ? AND status = 'paid'").run(String(note || "").slice(0, 200) || null, now, id).changes !== 1) {
      throw new PayError("not_paid", 409);
    }
    let access = null;
    if (o.applied_at) {
      try {
        access = this.accounts.removePlanDays(o.uid, { orderId: o.id, ms: o.applied_ms, plan: o.applied_plan, ratio: familyRatio(this.prices) }, now);
      } catch (e) {
        this.#event(actor, "refund_remove_failed", { orderId: id, uid: o.uid, detail: { error: e.message } });
      }
    }
    this.#unlock(o, now);
    this.db.prepare("DELETE FROM coupon_uses WHERE order_id = ?").run(id);
    this.#event(actor, "refunded", { orderId: id, uid: o.uid, detail: { note: note || null, hours: Math.round((now - (o.paid_at || now)) / HOUR), plan: access?.plan || null } });
    return this.adminView(this.#row(id));
  }

  /** A refunded order's kept price: back to the one of the order before it, if the plan went on from that. */
  #unlock(o, now) {
    const end = Math.max(now, this.accounts.ownTime(o.uid, now).end ?? now);
    this.db.prepare("UPDATE price_locks SET until = ? WHERE uid = ? AND until > ?").run(end, o.uid, end);
    if (this.db.prepare("DELETE FROM price_locks WHERE order_id = ?").run(o.id).changes !== 1) return;
    const before = this.db
      .prepare("SELECT * FROM orders WHERE uid = ? AND plan = ? AND months = ? AND kind = 'card' AND status = 'paid' AND applied_at IS NOT NULL ORDER BY applied_at DESC LIMIT 1")
      .get(o.uid, o.plan, o.months);
    const { since } = this.accounts.ownTime(o.uid, now);
    const until = before?.until_after ? Date.parse(before.until_after) : null;
    if (!until || !((o.applied_at && until + GRACE_MS >= o.applied_at) || (since && since <= until + GRACE_MS))) return;
    this.db.prepare("INSERT INTO price_locks (uid, plan, months, price, until, order_id) VALUES (?, ?, ?, ?, ?, ?)").run(o.uid, o.plan, o.months, this.#keptPrice(before), end, before.id);
  }

  /**
   * POST /pay/approve: the owner's method reports a transfer that arrived.
   * [raw]: the exact body bytes (signed). Body: { id, amount, at?, last4?, ref? }
   * (amount in toman). Idempotent by id: the same id answers what it answered before.
   */
  approveWebhook(raw, headers) {
    const bad = checkSignature({ key: this.approveKey, headers, raw, now: this.now() });
    if (bad) throw new PayError(bad, bad === "not_configured" ? 503 : 401);
    let b;
    try {
      b = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new PayError("invalid_json");
    }
    const depId = String(b?.id ?? "").trim().slice(0, 100);
    const amount = Number(b?.amount);
    if (!depId || !Number.isInteger(amount) || amount <= 0 || amount > 1e10) throw new PayError("bad_body");
    const seen = this.db.prepare("SELECT * FROM deposits WHERE id = ?").get(depId);
    if (seen) return { duplicate: true, result: seen.result, order: seen.order_id ? this.view(this.#row(seen.order_id)) : null };
    const last4 = String(b.last4 ?? "").replace(/\D/g, "");
    const at = b.at ? Date.parse(b.at) : NaN;
    const dep = { id: depId, amount, at: Number.isFinite(at) ? at : null, last4: last4.length === 4 ? last4 : null, ref: b.ref ? String(b.ref).replace(/[^\w-]/g, "").slice(0, 40) : null };
    const now = this.now();
    this.db.prepare("INSERT INTO deposits (id, amount, at, last4, ref, received_at, result) VALUES (?, ?, ?, ?, ?, ?, 'unmatched')").run(dep.id, dep.amount, dep.at, dep.last4, dep.ref, now);
    this.#event("approver", "deposit", { detail: { id: dep.id, amount, last4: dep.last4, ref: dep.ref } });
    const found = this.#match(dep);
    return { duplicate: false, result: found.result, order: found.order ? this.view(this.#row(found.order)) : null };
  }

  /** Finds the order a transfer pays for, and marks it paid. */
  #match(dep) {
    const now = this.now();
    const atMs = dep.at ?? now;
    let cands = this.db
      .prepare("SELECT * FROM orders WHERE kind = 'card' AND amount = ? AND status IN ('open','claimed','expired','cancelled') AND created_at > ? AND created_at <= ?")
      .all(dep.amount, atMs - MATCH_MS, atMs + 10 * MIN);
    const last4Of = (o) => (o.claim ? JSON.parse(o.claim).last4 : null);
    if (cands.length > 1) {
      // An amount comes back for new orders 6 h after an order nobody
      // claimed: such an old one doesn't compete with a newer order.
      const fresh = cands.filter((o) => o.claimed_at != null || LIVE.includes(o.status) || o.created_at > atMs - UNCLAIMED_HOLD_MS);
      if (fresh.length) cands = fresh;
    }
    if (dep.last4 && cands.length > 1) {
      const same = cands.filter((o) => last4Of(o) === dep.last4);
      if (same.length) cands = same;
    }
    let result = "unmatched";
    let order = null;
    if (!cands.length) {
      // Approved by hand before the transfer was reported: this is its
      // money. Linked (nothing applied again) instead of an alarm and a
      // stray transfer a later claim could pick up.
      const done = this.db
        .prepare("SELECT id FROM orders WHERE kind = 'card' AND amount = ? AND status = 'paid' AND deposit_id IS NULL AND created_at > ? AND created_at <= ? ORDER BY created_at DESC")
        .all(dep.amount, atMs - MATCH_MS, atMs + 10 * MIN);
      if (done.length === 1) {
        this.db.prepare("UPDATE orders SET deposit_id = ?, updated_at = ? WHERE id = ? AND deposit_id IS NULL").run(dep.id, now, done[0].id);
        this.db.prepare("UPDATE deposits SET result = 'matched', order_id = ? WHERE id = ?").run(done[0].id, dep.id);
        this.#event("job", "deposit_linked", { orderId: done[0].id, detail: { id: dep.id, why: "approved_before" } });
        return { result: "matched", order: done[0].id };
      }
    }
    if (cands.length === 1) {
      const o = cands[0];
      const l4 = last4Of(o);
      if (dep.last4 && l4 && l4 !== dep.last4) result = "review";
      else if (this.#markPaid(o.id, `auto:${dep.id}`, { depositId: dep.id })) {
        result = "matched";
        order = o.id;
      }
    } else if (cands.length > 1) result = "review";
    this.db.prepare("UPDATE deposits SET result = ?, order_id = ? WHERE id = ?").run(result, order, dep.id);
    if (result !== "matched") {
      this.#event("job", `deposit_${result}`, { detail: { id: dep.id, amount: dep.amount, candidates: cands.map((o) => o.id) } });
      Promise.resolve(this.notify.review?.(`A transfer of ${dep.amount.toLocaleString("en-US")} T (${dep.last4 ? `card …${dep.last4}` : "card unknown"}) ${result === "review" ? "needs a look" : "matches no order"}. Dashboard → Payments`)).catch(() => {});
    }
    return { result, order };
  }

  /** A claim that comes after its transfer was reported (unmatched or held for review). */
  #matchWaitingDeposit(o) {
    const dep = this.db
      .prepare("SELECT * FROM deposits WHERE result IN ('unmatched') AND amount = ? AND received_at > ? ORDER BY received_at DESC LIMIT 1")
      .get(o.amount, o.created_at - 10 * MIN);
    if (!dep) return;
    const l4 = o.claim ? JSON.parse(o.claim).last4 : null;
    if (dep.last4 && l4 && dep.last4 !== l4) return;
    if (this.#markPaid(o.id, `auto:${dep.id}`, { depositId: dep.id })) {
      this.db.prepare("UPDATE deposits SET result = 'matched', order_id = ? WHERE id = ?").run(o.id, dep.id);
    }
  }

  /** Dashboard: link a reported transfer to an order by hand. */
  linkDeposit(depositId, orderId, actor = "admin") {
    const dep = this.db.prepare("SELECT * FROM deposits WHERE id = ?").get(String(depositId || ""));
    if (!dep) throw new PayError("not_found", 404);
    if (dep.result === "matched") throw new PayError("already_matched", 409);
    if (!this.#markPaid(String(orderId || ""), actor, { depositId: dep.id, from: ["open", "claimed", "expired", "cancelled", "rejected"] })) throw new PayError("not_open", 409);
    this.db.prepare("UPDATE deposits SET result = 'matched', order_id = ? WHERE id = ?").run(orderId, dep.id);
    this.#event(actor, "deposit_linked", { orderId, detail: { id: dep.id } });
    return this.adminView(this.#row(orderId));
  }

  /** Background: expire, and retry paid orders whose days were not added yet. */
  tick() {
    this.expire();
    this.settleFamilies();
    this.keepLocks();
    if (this.now() - (this.lastPrune || 0) >= HOUR) {
      this.lastPrune = this.now();
      this.pruneReceipts();
    }
    for (const o of this.db.prepare("SELECT id FROM orders WHERE status = 'paid' AND applied_at IS NULL LIMIT 20").all()) this.#apply(o.id);
  }

  /**
   * Members whose family is over get their own time back (accounts.js), and
   * invites of accounts that are gone give their seat back.
   */
  settleFamilies() {
    for (const m of this.accounts.settleFamilies(this.now())) {
      this.#event("job", "family_ended", { uid: m.uid, detail: { owner: m.owner, plan: m.plan } });
    }
    for (const i of this.db.prepare("SELECT id, owner, member FROM family_invites WHERE status = 'pending'").all()) {
      if (!this.accounts.usernameOf(i.owner) || !this.accounts.usernameOf(i.member)) this.db.prepare("UPDATE family_invites SET status = 'cancelled', decided_at = ? WHERE id = ? AND status = 'pending'").run(this.now(), i.id);
    }
  }

  // ------------------------------------------------------------- codes

  /** Admin: [count] gift codes for [days] of [plan]. The codes are only in the answer. */
  createGiftCodes({ plan = "plus", days, count = 1, expiresAt = null, note = "" } = {}, actor = "admin", { shopRef = null } = {}) {
    if (!["plus", "family", "gift"].includes(plan)) throw new PayError("bad_plan");
    days = Number(days);
    count = Number(count);
    if (!Number.isInteger(days) || days < 1 || days > 3660) throw new PayError("bad_days");
    if (!Number.isInteger(count) || count < 1 || count > 500) throw new PayError("bad_count");
    const exp = expiresAt ? Date.parse(expiresAt) : this.now() + 365 * DAY;
    if (!Number.isFinite(exp) || exp <= this.now()) throw new PayError("bad_expiry");
    const batch = randomBytes(4).toString("hex");
    const codes = [];
    this.#tx(() => {
      for (let i = 0; i < count; i++) {
        const code = `MP-${randomCode(3)}`;
        this.db
          .prepare("INSERT INTO codes (hash, kind, hint, plan, days, batch, note, created_by, created_at, expires_at, shop_ref) VALUES (?, 'gift', ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(sha(code), code.slice(-4), plan, days, batch, String(note || "").slice(0, 100) || null, actor, this.now(), exp, shopRef);
        codes.push(code);
      }
      this.#event(actor, "codes_created", { detail: { batch, plan, days, count, expiresAt: iso(exp), note: note || null, shopRef } });
    });
    return { batch, plan, days, expiresAt: iso(exp), codes };
  }

  listCodes({ limit = 200 } = {}) {
    return this.db
      .prepare("SELECT kind, hint, plan, days, owner, batch, note, created_by, created_at, expires_at, redeemed_by, redeemed_at, disabled, shop_ref FROM codes ORDER BY created_at DESC LIMIT ?")
      .all(Math.min(1000, Number(limit) || 200))
      .map((c) => ({
        kind: c.kind,
        hint: c.hint,
        plan: c.plan,
        days: c.days,
        batch: c.batch,
        note: c.note,
        by: c.created_by,
        createdAt: iso(c.created_at),
        expiresAt: iso(c.expires_at),
        redeemedBy: c.redeemed_by ? this.accounts.usernameOf(c.redeemed_by) || c.redeemed_by : null,
        redeemedAt: iso(c.redeemed_at),
        disabled: Boolean(c.disabled),
        shopRef: c.shop_ref,
        owner: c.owner ? this.accounts.usernameOf(c.owner) : null,
      }));
  }

  disableBatch(batch, actor = "admin") {
    const n = this.db.prepare("UPDATE codes SET disabled = 1 WHERE batch = ? AND redeemed_at IS NULL").run(String(batch || "")).changes;
    this.#event(actor, "codes_disabled", { detail: { batch, n } });
    return n;
  }

  /** A listener types a code: a gift code adds its days, a Family link joins that family. */
  redeem(uid, code, { ip = "" } = {}) {
    const now = this.now();
    if (!uid || !this.accounts.usernameOf(uid)) throw new PayError("sign_in", 401);
    if (!this.limits.redeemUser.hit(uid, now) || !this.limits.redeemIp.hit(String(ip || "-"), now)) throw new PayError("slow_down", 429);
    const norm = normalizeCode(code);
    const c = this.db.prepare("SELECT * FROM codes WHERE hash = ?").get(sha(norm));
    if (!c || c.disabled) {
      this.#event("user", "redeem_bad", { uid });
      throw new PayError("bad_code", 404);
    }
    if (c.redeemed_at) throw new PayError("code_used", 409);
    if (c.expires_at && c.expires_at <= now) throw new PayError("code_expired", 410);
    if (c.kind === "family") {
      try {
        this.accounts.checkJoin(c.owner, uid, now);
      } catch (e) {
        throw new PayError(e.message, 409);
      }
      if (this.db.prepare("UPDATE codes SET redeemed_by = ?, redeemed_at = ? WHERE hash = ? AND redeemed_at IS NULL").run(uid, now, c.hash).changes !== 1) throw new PayError("code_used", 409);
      const fam = this.accounts.joinFamily(c.owner, uid, now);
      this.#event("user", "family_joined", { uid, detail: { owner: c.owner, by: "link" } });
      return { kind: "family", family: fam, plan: this.accounts.access(uid, now).plan };
    }
    if (this.accounts.inActiveFamily(uid, now)) throw new PayError("in_family", 409);
    // Taken first: two devices typing the same code can't both use it.
    if (this.db.prepare("UPDATE codes SET redeemed_by = ?, redeemed_at = ? WHERE hash = ? AND redeemed_at IS NULL").run(uid, now, c.hash).changes !== 1) throw new PayError("code_used", 409);
    let out;
    try {
      out = this.accounts.extendPlan(uid, { plan: c.plan, days: c.days, orderId: `code:${c.hash.slice(0, 16)}`, source: "code", ratio: familyRatio(this.prices) }, now);
    } catch (e) {
      this.db.prepare("UPDATE codes SET redeemed_by = NULL, redeemed_at = NULL WHERE hash = ?").run(c.hash);
      throw new PayError(e.message, 409);
    }
    this.#moveLocks(uid, out.access.plan.until ? Date.parse(out.access.plan.until) : null);
    this.#event("user", "code_redeemed", { uid, detail: { hint: c.hint, batch: c.batch, plan: c.plan, days: c.days } });
    return { kind: "gift", days: c.days, plan: out.access.plan };
  }

  // ------------------------------------------------------------ coupons

  createCoupon({ code, percent = null, off = null, maxUses = null, plans = null, months = null, expiresAt = null, note = "" } = {}, actor = "admin") {
    const name = cleanCoupon(code);
    if (!couponOk(name) || /^MPF?-/.test(name)) throw new PayError("bad_code");
    const pct = percent == null || percent === "" ? null : Number(percent);
    const amt = off == null || off === "" ? null : Number(off);
    if ((pct == null) === (amt == null)) throw new PayError("percent_or_off");
    if (pct != null && !(Number.isInteger(pct) && pct > 0 && pct < 100)) throw new PayError("bad_percent");
    if (amt != null && !(Number.isInteger(amt) && amt > 0)) throw new PayError("bad_off");
    const max = maxUses == null || maxUses === "" ? null : Number(maxUses);
    if (max != null && !(Number.isInteger(max) && max > 0)) throw new PayError("bad_max_uses");
    const pl = Array.isArray(plans) && plans.length ? plans.filter((p) => PLAN_IDS.includes(p)) : null;
    const mo = Array.isArray(months) && months.length ? months.map(Number).filter((m) => PERIODS.includes(m)) : null;
    const exp = expiresAt ? Date.parse(expiresAt) : null;
    if (expiresAt && !Number.isFinite(exp)) throw new PayError("bad_expiry");
    try {
      this.db
        .prepare("INSERT INTO coupons (code, percent, amount_off, max_uses, plans, months, expires_at, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(name, pct, amt, max, pl?.length ? JSON.stringify(pl) : null, mo?.length ? JSON.stringify(mo) : null, exp, String(note || "").slice(0, 100) || null, this.now());
    } catch {
      throw new PayError("code_taken", 409);
    }
    this.#event(actor, "coupon_created", { detail: { code: name, percent: pct, off: amt, maxUses: max, plans: pl, months: mo, expiresAt: iso(exp) } });
    return this.listCoupons().find((c) => c.code === name);
  }

  listCoupons() {
    return this.db
      .prepare("SELECT c.*, (SELECT COUNT(*) FROM coupon_uses u WHERE u.code = c.code) used FROM coupons c ORDER BY created_at DESC")
      .all()
      .map((c) => ({
        code: c.code,
        percent: c.percent,
        off: c.amount_off,
        maxUses: c.max_uses,
        used: c.used,
        plans: c.plans ? JSON.parse(c.plans) : null,
        months: c.months ? JSON.parse(c.months) : null,
        expiresAt: iso(c.expires_at),
        note: c.note,
        disabled: Boolean(c.disabled),
        createdAt: iso(c.created_at),
      }));
  }

  setCouponDisabled(code, disabled, actor = "admin") {
    const n = this.db.prepare("UPDATE coupons SET disabled = ? WHERE code = ?").run(disabled ? 1 : 0, cleanCoupon(code)).changes;
    if (!n) throw new PayError("not_found", 404);
    this.#event(actor, disabled ? "coupon_disabled" : "coupon_enabled", { detail: { code: cleanCoupon(code) } });
    return true;
  }

  // ------------------------------------------------------------- family

  #seatsTaken(owner) {
    const fam = this.accounts.family(owner, this.now());
    const pending = this.db.prepare("SELECT COUNT(*) n FROM family_invites WHERE owner = ? AND status = 'pending'").get(owner).n;
    const links = this.db.prepare("SELECT COUNT(*) n FROM codes WHERE kind = 'family' AND owner = ? AND redeemed_at IS NULL AND disabled = 0 AND expires_at > ?").get(owner, this.now()).n;
    return { fam, used: (fam?.members.length || 0) + pending + links };
  }

  #ownerCheck(owner) {
    this.expire(); // invites past 7 days free their seats
    const { fam, used } = this.#seatsTaken(owner);
    if (!fam || fam.role !== "owner" || !fam.active) throw new PayError("no_family", 409);
    if (used >= fam.seats - 1) throw new PayError("family_full", 409);
    if (!this.limits.invite.hit(owner, this.now())) throw new PayError("slow_down", 429);
    return fam;
  }

  /** The owner invites an account by username; it shows in their app to accept. */
  invite(owner, username) {
    this.expire();
    const member = this.accounts.uidOf(String(username || "").replace(/^@/, ""));
    if (!member) throw new PayError("no_such_user", 404);
    this.#ownerCheck(owner);
    try {
      this.accounts.checkJoin(owner, member, this.now());
    } catch (e) {
      throw new PayError(e.message, 409);
    }
    if (this.db.prepare("SELECT 1 FROM family_invites WHERE owner = ? AND member = ? AND status = 'pending'").get(owner, member)) throw new PayError("already_invited", 409);
    const id = `fi_${randomBytes(6).toString("hex")}`;
    this.db.prepare("INSERT INTO family_invites (id, owner, member, status, created_at) VALUES (?, ?, ?, 'pending', ?)").run(id, owner, member, this.now());
    this.#event("user", "family_invited", { uid: owner, detail: { member, id } });
    return { id, username: this.accounts.usernameOf(member), expiresAt: iso(this.now() + INVITE_MS) };
  }

  /** The owner makes a one-use link code (MPF-XXXX-XXXX) valid 7 days. */
  familyLink(owner) {
    this.#ownerCheck(owner);
    const code = `MPF-${randomCode(2)}`;
    const exp = this.now() + INVITE_MS;
    this.db.prepare("INSERT INTO codes (hash, kind, hint, owner, created_by, created_at, expires_at) VALUES (?, 'family', ?, ?, 'user', ?, ?)").run(sha(code), code.slice(-4), owner, this.now(), exp);
    this.#event("user", "family_link", { uid: owner, detail: { hint: code.slice(-4) } });
    return { code, expiresAt: iso(exp) };
  }

  /** The invited account answers. */
  answerInvite(uid, id, accept) {
    this.expire();
    const inv = this.db.prepare("SELECT * FROM family_invites WHERE id = ? AND member = ?").get(String(id || ""), uid);
    if (!inv || inv.status !== "pending") throw new PayError("not_found", 404);
    const now = this.now();
    if (accept) {
      try {
        this.accounts.checkJoin(inv.owner, uid, now);
      } catch (e) {
        throw new PayError(e.message, 409);
      }
    }
    if (this.db.prepare("UPDATE family_invites SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending'").run(accept ? "accepted" : "declined", now, inv.id).changes !== 1) throw new PayError("not_found", 404);
    if (accept) this.accounts.joinFamily(inv.owner, uid, now);
    this.#event("user", accept ? "family_joined" : "family_declined", { uid, detail: { owner: inv.owner, by: "invite" } });
    return this.familyView(uid);
  }

  /** The owner takes back an invite. */
  cancelInvite(owner, id) {
    if (this.db.prepare("UPDATE family_invites SET status = 'cancelled', decided_at = ? WHERE id = ? AND owner = ? AND status = 'pending'").run(this.now(), String(id || ""), owner).changes !== 1) throw new PayError("not_found", 404);
    return this.familyView(owner);
  }

  /** The owner removes a member (by uid or username). */
  removeMember(owner, who) {
    const member = /^[a-f0-9]{12}$/.test(String(who)) ? String(who) : this.accounts.uidOf(String(who || "").replace(/^@/, ""));
    const fam = this.accounts.family(owner, this.now());
    if (!fam || fam.role !== "owner" || !fam.members.some((m) => m.uid === member)) throw new PayError("not_member", 404);
    this.accounts.leaveFamily(owner, member, this.now());
    this.#event("user", "family_removed", { uid: owner, detail: { member } });
    return this.familyView(owner);
  }

  /** A member leaves (their own plan, if they had one, comes back). */
  leave(uid) {
    const fam = this.accounts.family(uid, this.now());
    if (!fam || fam.role !== "member") throw new PayError("not_member", 404);
    this.accounts.leaveFamily(fam.owner.uid, uid, this.now());
    this.#event("user", "family_left", { uid, detail: { owner: fam.owner.uid } });
    return this.familyView(uid);
  }

  /** The family as the app shows it, with pending invites (both sides). */
  familyView(uid) {
    const fam = this.accounts.family(uid, this.now());
    const incoming = this.db
      .prepare("SELECT id, owner, created_at FROM family_invites WHERE member = ? AND status = 'pending' ORDER BY created_at DESC")
      .all(uid)
      .map((i) => ({ id: i.id, owner: this.accounts.usernameOf(i.owner), createdAt: iso(i.created_at) }));
    // [ended]: their family is over (owner gone, or on another plan).
    if (!fam) return { family: null, invites: incoming, ...(this.accounts.familyEnded(uid, this.now()) ? { ended: true } : {}) };
    const out = {
      role: fam.role,
      owner: { username: fam.owner.username, name: fam.owner.name },
      members: fam.members.map((m) => ({ ...(fam.role === "owner" ? { uid: m.uid } : {}), username: m.username, name: m.name })),
      seats: fam.seats,
      active: fam.active,
      until: fam.until,
    };
    if (fam.role === "owner") {
      out.pending = this.db
        .prepare("SELECT id, member, created_at FROM family_invites WHERE owner = ? AND status = 'pending' ORDER BY created_at DESC")
        .all(uid)
        .map((i) => ({ id: i.id, username: this.accounts.usernameOf(i.member), createdAt: iso(i.created_at) }));
      out.free = Math.max(0, fam.seats - 1 - this.#seatsTaken(uid).used);
    }
    return { family: out, invites: incoming };
  }

  // ----------------------------------------------------------- one page

  /**
   * The order whose outcome the app still shows: any closed in the past hour;
   * for a week one with a receipt that was decided, so someone who comes back
   * days later sees it; and one that can still get a receipt.
   */
  #lastDecided(uid) {
    const now = this.now();
    const recent = this.db.prepare("SELECT * FROM orders WHERE uid = ? AND kind = 'card' AND updated_at > ? ORDER BY updated_at DESC LIMIT 10").all(uid, now - RESEND_MS);
    const shown = recent.filter((o) => o.updated_at > now - HOUR || this.#canUpload(o) || (["paid", "rejected"].includes(o.status) && this.#receipt(o.id)));
    // A dropped order doesn't hide the outcome of the one before it, unless
    // only the dropped one can still take a receipt (they may have paid it).
    const kept = shown.find((o) => o.status !== "cancelled");
    if (kept && this.#canUpload(kept)) return kept;
    const dropped = shown.find((o) => o.status === "cancelled" && this.#canUpload(o));
    // One made after it took its place.
    if (dropped && !(kept && kept.created_at >= dropped.created_at)) return dropped;
    return kept || shown[0] || null;
  }

  /** Everything the plan page needs in one call (GET /pay/me). */
  me(uid) {
    const live = this.liveOrder(uid);
    const last = live || this.#lastDecided(uid);
    const history = this.db
      .prepare("SELECT * FROM orders WHERE uid = ? AND status IN ('paid','refunded') ORDER BY created_at DESC LIMIT 30")
      .all(uid)
      .map((o) => this.view(o));
    return {
      now: iso(this.now()),
      on: this.on,
      plan: this.accounts.access(uid, this.now()).plan,
      order: last ? this.view(last) : null,
      history,
      ...this.familyView(uid),
    };
  }

  // --------------------------------------------------------------- admin

  /** Team and Beta accounts get [days] of Gift, once (again only with [force]). */
  grantTesters({ days = 90, force = false } = {}, actor = "admin") {
    days = Number(days);
    if (!Number.isInteger(days) || days < 1 || days > 366) throw new PayError("bad_days");
    const done = this.meta("testers_granted");
    if (done && !force) throw new PayError("already_done", 409, { at: done });
    const run = `grant:${this.now()}`;
    const out = { granted: [], skipped: [] };
    for (const uid of this.accounts.uidsInGroup(["team", "beta"])) {
      try {
        this.accounts.extendPlan(uid, { plan: "gift", days, orderId: run, source: "operator", ratio: familyRatio(this.prices) }, this.now());
        out.granted.push(this.accounts.usernameOf(uid));
      } catch (e) {
        out.skipped.push({ username: this.accounts.usernameOf(uid), why: e.message });
      }
    }
    this.setMeta("testers_granted", iso(this.now()));
    this.#event(actor, "testers_granted", { detail: { days, granted: out.granted.length, skipped: out.skipped } });
    return out;
  }

  listOrders({ status = "", q = "", limit = 200 } = {}) {
    this.expire();
    const where = [];
    const args = [];
    if (status) {
      where.push("status = ?");
      args.push(String(status));
    }
    const term = String(q || "").trim();
    if (term) {
      const uid = this.accounts.uidOf(term.replace(/^@/, ""));
      const num = Number(term.replace(/[,\s]/g, ""));
      where.push("(id = ? OR uid = ? OR uid = ? OR claim LIKE ? OR deposit_id = ? OR amount = ? OR coupon = ?)");
      args.push(term, term, uid || "-", `%${term.replace(/[%_]/g, "")}%`, term, Number.isFinite(num) ? num : -1, term.toUpperCase());
    }
    const rows = this.db.prepare(`SELECT * FROM orders ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY status = 'claimed' DESC, CASE WHEN status = 'claimed' THEN claimed_at END, created_at DESC LIMIT ?`).all(...args, Math.min(1000, Number(limit) || 200));
    const counts = Object.fromEntries(this.db.prepare("SELECT status, COUNT(*) n FROM orders GROUP BY status").all().map((r) => [r.status, r.n]));
    return { orders: rows.map((o) => this.adminView(o)), counts };
  }

  /** Orders waiting for the admin, the longest wait first. */
  waitingList() {
    this.expire();
    return this.db.prepare("SELECT * FROM orders WHERE status = 'claimed' ORDER BY claimed_at LIMIT 100").all().map((o) => this.adminView(o));
  }

  waiting() {
    return this.db.prepare("SELECT COUNT(*) n FROM orders WHERE status = 'claimed'").get().n;
  }

  deposits({ limit = 100 } = {}) {
    return this.db
      .prepare("SELECT * FROM deposits ORDER BY received_at DESC LIMIT ?")
      .all(Math.min(500, Number(limit) || 100))
      .map((d) => ({ id: d.id, amount: d.amount, at: iso(d.at), last4: d.last4, ref: d.ref, receivedAt: iso(d.received_at), orderId: d.order_id, result: d.result }));
  }

  events(orderId) {
    return this.db
      .prepare("SELECT * FROM events WHERE order_id = ? ORDER BY id")
      .all(String(orderId || ""))
      .map((e) => ({ at: iso(e.at), actor: e.actor, event: e.event, detail: e.detail ? JSON.parse(e.detail) : null }));
  }

  /** Totals for the dashboard: today (Tehran) and 30 days. */
  summary() {
    const now = this.now();
    const tehran = 3.5 * HOUR;
    const dayStart = Math.floor((now + tehran) / DAY) * DAY - tehran;
    const sum = (since) => this.db.prepare("SELECT COUNT(*) n, COALESCE(SUM(amount), 0) total FROM orders WHERE status = 'paid' AND paid_at >= ?").get(since);
    const byDiscount = this.db
      .prepare("SELECT COALESCE(json_extract(discount, '$.kind'), 'none') kind, COUNT(*) n, SUM(amount) total FROM orders WHERE status = 'paid' AND paid_at >= ? GROUP BY 1")
      .all(now - 30 * DAY);
    return {
      on: this.on,
      card: this.card ? { last4: this.card.number.slice(-4), holder: this.card.holder } : null,
      cards: this.listCards(),
      autoApprove: this.approveKey.length >= 16,
      shop: this.shopKey.length >= 16,
      today: sum(dayStart),
      days30: sum(now - 30 * DAY),
      waiting: this.waiting(),
      rejectReasons: REJECT_REASONS,
      unapplied: this.db.prepare("SELECT COUNT(*) n FROM orders WHERE status = 'paid' AND applied_at IS NULL").get().n,
      review: this.db.prepare("SELECT COUNT(*) n FROM deposits WHERE result IN ('review','unmatched')").get().n,
      byDiscount,
      testersGranted: this.meta("testers_granted"),
      launch: (() => {
        const w = launchWindow(this.prices, this.wentLive);
        return w ? { start: iso(w.start), end: iso(w.end) } : null;
      })(),
      prices: this.prices,
    };
  }

  // ---------------------------------------------------------------- shop

  /**
   * The shop site (server to server, PAY_SHOP_KEY): it took the money itself
   * and asks for a code (body { ref, plan, months }) or a plan for an account
   * ({ ref, plan, months, username }). Idempotent by [ref].
   */
  shop(path, raw, headers) {
    const bad = checkSignature({ key: this.shopKey, headers, raw, now: this.now() });
    if (bad) throw new PayError(bad, bad === "not_configured" ? 503 : 401);
    let b = {};
    try {
      b = raw.length ? JSON.parse(raw.toString("utf8")) : {};
    } catch {
      throw new PayError("invalid_json");
    }
    if (path === "/pay/shop/prices") return this.priceList(null);
    const ref = String(b.ref || "").trim().slice(0, 80);
    const months = Number(b.months);
    if (!ref || !PLAN_IDS.includes(b.plan) || !PERIODS.includes(months)) throw new PayError("bad_body");
    const days = daysFor(months);
    if (path === "/pay/shop/codes") {
      const had = this.db.prepare("SELECT hint, batch FROM codes WHERE shop_ref = ?").get(ref);
      if (had) throw new PayError("ref_used", 409, { hint: had.hint });
      let out;
      try {
        out = this.createGiftCodes({ plan: b.plan, days, count: 1, note: `shop ${ref}` }, "shop", { shopRef: ref });
      } catch (e) {
        if (/UNIQUE/i.test(String(e.message))) throw new PayError("ref_used", 409);
        throw e;
      }
      return { ref, code: out.codes[0], plan: b.plan, days, expiresAt: out.expiresAt };
    }
    if (path === "/pay/shop/grant") {
      const had = this.db.prepare("SELECT * FROM orders WHERE shop_ref = ?").get(ref);
      if (had) return { ref, duplicate: true, order: this.adminView(had) };
      const uid = this.accounts.uidOf(String(b.username || "").replace(/^@/, ""));
      if (!uid) throw new PayError("no_such_user", 404);
      this.#canBuy(uid, b.plan);
      const P = this.prices.plans[b.plan].periods[months];
      const price = Number.isInteger(b.price) && b.price > 0 ? b.price : P.list;
      const id = `o_${randomBytes(8).toString("hex")}`;
      const now = this.now();
      try {
        this.db
          .prepare(
            `INSERT INTO orders (id, uid, kind, plan, months, days, list_price, price, amount, extra, status, created_at, expires_at, updated_at, shop_ref)
             VALUES (?, ?, 'shop', ?, ?, ?, ?, ?, ?, 0, 'open', ?, ?, ?, ?)`,
          )
          .run(id, uid, b.plan, months, days, P.list, price, price, now, now, now, ref);
      } catch (e) {
        // The same sale sent twice at once: the first one made it.
        const first = /UNIQUE/i.test(String(e.message)) && this.db.prepare("SELECT * FROM orders WHERE shop_ref = ?").get(ref);
        if (first) return { ref, duplicate: true, order: this.adminView(first) };
        throw e;
      }
      this.#event("shop", "created", { orderId: id, uid, detail: { ref, plan: b.plan, months, price } });
      this.#markPaid(id, `shop:${ref}`, { from: ["open"] });
      return { ref, duplicate: false, order: this.adminView(this.#row(id)) };
    }
    throw new PayError("not_found", 404);
  }
}
