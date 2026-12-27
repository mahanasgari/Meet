// Plan prices and discounts (toman). Every number lives in pay_prices.json
// (SHARES/pay/pay_prices.json or PAY_PRICES_FILE); the defaults below are
// used for whatever the file leaves out. The app only shows what the server
// sends.
//
// Exactly one discount applies to an order: the best one for the buyer.
// Never below the period's floor price, never above its list price.
//   launch    everyone, between launch.start and launch.end
//   new_user  percent off list on the account's first payments (newUser.payments:
//             2, so the first one and the first renewal); never kept after them
//   code      a coupon the admin made (percent or toman off; checked by the caller)
//   loyalty   renewing within grace keeps the price of last time (price lock),
//             without its new_user discount
// The 12-month period is cheaper by its list price alone.
import { readFileSync } from "node:fs";

export const PERIODS = [1, 3, 12];
export const PLAN_IDS = ["plus", "family"];
const DAY = 86_400_000;

/** Days a period buys. */
export const daysFor = (months) => (months === 12 ? 365 : months * 30);

const plus = {
  1: { list: 250_000, floor: 119_000, launch: 149_000 },
  3: { list: 690_000, floor: 329_000, launch: 379_000 },
  // The owner's launch price wins: the floor sits under it (849k, not 990k).
  12: { list: 2_090_000, floor: 849_000, launch: 890_000 },
};
const times = (t, k) => Object.fromEntries(Object.entries(t).map(([m, p]) => [m, Object.fromEntries(Object.entries(p).map(([n, v]) => [n, v * k]))]));

export const DEFAULT_PRICES = {
  currency: "IRT",
  plans: {
    plus: { seats: 1, periods: plus },
    family: { seats: 5, periods: times(plus, 2) },
  },
  // start null: the launch starts the day payments first go on (kept in payments.db).
  launch: { start: null, end: null, months: 3 },
  // payments: how many of an account's payments get it (1-12).
  newUser: { percent: 40, payments: 2 },
  loyalty: { on: true },
  round: 1000,
};

const warned = new Set();
const posInt = (v) => (Number.isInteger(v) && v > 0 ? v : null);
const dateMs = (v) => {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

/** Adds [months] calendar months to a time (UTC). */
export function addMonths(ms, months) {
  const d = new Date(ms);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.getTime();
}

/**
 * The price table from [config] (an object, e.g. the parsed file) over the
 * defaults. Bad entries fall back to the default; launch: null in a period
 * means no launch price there.
 */
export function parsePrices(config = {}, log = null) {
  const c = config && typeof config === "object" ? config : {};
  const plans = {};
  for (const id of PLAN_IDS) {
    const def = DEFAULT_PRICES.plans[id];
    const got = c.plans?.[id] || {};
    const periods = {};
    for (const m of PERIODS) {
      const d = def.periods[m];
      const g = got.periods?.[m] || got.periods?.[String(m)] || {};
      const list = posInt(g.list) ?? d.list;
      const lg = g.launch === null ? null : (posInt(g.launch) ?? d.launch ?? null);
      const launch = lg == null ? null : Math.min(list, lg);
      let floor = Math.min(list, posInt(g.floor) ?? d.floor);
      // The launch price the owner set wins over a floor above it.
      if (launch != null && floor > launch) {
        const msg = `[pay] ${id} ${m}-month floor ${floor} is above its launch price ${launch}; using ${launch} as the floor`;
        if (log && !warned.has(msg)) {
          warned.add(msg); // once per process, not at every 5-minute reload
          log.warn?.(msg);
        }
        floor = launch;
      }
      periods[m] = { list, floor, launch };
    }
    plans[id] = { seats: posInt(got.seats) ?? def.seats, periods };
  }
  const launch = {
    start: c.launch?.start ?? DEFAULT_PRICES.launch.start,
    end: c.launch?.end ?? DEFAULT_PRICES.launch.end,
    months: posInt(c.launch?.months) ?? DEFAULT_PRICES.launch.months,
    off: c.launch?.off === true,
  };
  const payments = posInt(c.newUser?.payments);
  const pct = Number(c.newUser?.percent ?? DEFAULT_PRICES.newUser.percent);
  return {
    currency: "IRT",
    plans,
    launch,
    newUser: { percent: Number.isFinite(pct) && pct > 0 && pct < 100 ? pct : 0, payments: payments && payments <= 12 ? payments : DEFAULT_PRICES.newUser.payments },
    loyalty: { on: c.loyalty?.on !== false },
    round: posInt(c.round) ?? DEFAULT_PRICES.round,
  };
}

/** Reads the file (missing or broken: the defaults, with a warning). */
export function loadPrices(file, log = console) {
  if (!file) return parsePrices({}, log);
  try {
    return parsePrices(JSON.parse(readFileSync(file, "utf8")), log);
  } catch (e) {
    if (e.code !== "ENOENT") log.warn?.(`[pay] ${file} unreadable (${e.message}); using default prices`);
    return parsePrices({}, log);
  }
}

/** The launch window { start, end } in ms or null; [wentLive]: when payments first went on. */
export function launchWindow(prices, wentLive = null) {
  const L = prices.launch;
  if (L.off) return null;
  const start = dateMs(L.start) ?? wentLive;
  if (!start) return null;
  const end = dateMs(L.end) ?? addMonths(start, L.months);
  return end > start ? { start, end } : null;
}

/** How many Plus days one Family day is worth (from the 1-month list prices). */
export const familyRatio = (prices) => prices.plans.family.periods[1].list / prices.plans.plus.periods[1].list;

const roundTo = (v, step) => Math.round(v / step) * step;

/**
 * The price [plan]/[months] costs one buyer, with the single best discount.
 * [ctx]: { now, wentLive, paidOrders (how many the account has paid; null:
 * nobody in particular), coupon (a checked coupon row or null), lock
 * ({ price, until } or null), graceMs }.
 * Returns { plan, months, days, list, floor, price, discount } where discount
 * is null or { kind, until?, code?, percent?, off? }; new_user also has
 * payment (which one this is), payments (how many get it) and then: the price
 * without it, kept for who goes on renewing in time.
 */
export function quote(prices, plan, months, ctx = {}) {
  const p = prices.plans[plan]?.periods[months];
  if (!p) throw new Error("bad_plan");
  const now = ctx.now ?? Date.now();
  const within = (price) => Math.min(p.list, Math.max(p.floor, price));
  const offers = [];
  const win = launchWindow(prices, ctx.wentLive ?? null);
  if (win && p.launch && now >= win.start && now < win.end) {
    offers.push({ price: p.launch, d: { kind: "launch", until: new Date(win.end).toISOString() } });
  }
  const lock = prices.loyalty.on && ctx.lock && now <= ctx.lock.until + (ctx.graceMs ?? 3 * DAY) ? ctx.lock : null;
  const { percent, payments } = prices.newUser;
  if (percent > 0 && ctx.paidOrders != null && ctx.paidOrders < payments) {
    const then = prices.loyalty.on ? Math.min(p.list, ...[...offers, ...(lock ? [lock] : [])].map((o) => within(o.price))) : p.list;
    const price = roundTo(p.list * (1 - percent / 100), prices.round);
    if (within(price) < then) offers.push({ price, d: { kind: "new_user", percent, payment: ctx.paidOrders + 1, payments, then } });
  }
  const c = ctx.coupon;
  if (c) {
    const price = c.percent ? roundTo(p.list * (1 - c.percent / 100), prices.round) : p.list - (c.amount_off || 0);
    offers.push({
      price,
      d: { kind: "code", code: c.code, ...(c.percent ? { percent: c.percent } : { off: c.amount_off }), ...(c.expires_at ? { until: new Date(c.expires_at).toISOString() } : {}) },
    });
  }
  if (lock) offers.push({ price: lock.price, d: { kind: "loyalty" } });
  let best = null;
  for (const o of offers) {
    const price = within(o.price);
    if (price < p.list && (!best || price < best.price)) best = { price, discount: o.d };
  }
  return {
    plan,
    months,
    days: daysFor(months),
    list: p.list,
    floor: p.floor,
    price: best ? best.price : p.list,
    discount: best ? best.discount : null,
  };
}
