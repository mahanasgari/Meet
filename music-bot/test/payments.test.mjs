import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { activePlan } from "../src/app_channels.js";
import { Payments, PayError, checkSignature, normalizeCode, signBody } from "../src/payments.js";
import { DEFAULT_PRICES, launchWindow, loadPrices, parsePrices, quote } from "../src/pay_prices.js";
import { isHomeOnlyPath, forwardHeaders } from "../src/home_routes.js";

const DAY = 86_400_000;
const T0 = Date.parse("2027-02-01T08:00:00Z");
const KEY = "k".repeat(32);
const SHOP = "s".repeat(32);
const CARD = "1111222233337890";
const tmp = () => mkdtempSync(join(tmpdir(), "pay-"));

function setup({ prices = {}, card = CARD, wentLive = null } = {}) {
  const dir = tmp();
  const accounts = new AccountStore({ dir });
  const clock = { t: T0 };
  const notes = { claim: [], paid: [], review: [] };
  const p = parsePrices(prices);
  const pay = new Payments({
    file: join(dir, "pay", "payments.db"),
    accounts,
    prices: () => p,
    card: { number: card, holder: "Test Holder" },
    approveKey: KEY,
    shopKey: SHOP,
    now: () => clock.t,
    notify: { claim: (o) => notes.claim.push(o), paid: (o) => notes.paid.push(o), review: (t) => notes.review.push(t) },
  });
  if (wentLive !== null) pay.setMeta("went_live", String(wentLive));
  let n = 0;
  const user = (name) => {
    const uid = (++n).toString(16).padStart(12, "a");
    accounts.signup({ username: name.padEnd(3, "_"), password: "password1", uid });
    return uid;
  };
  return { pay, accounts, clock, notes, user, dir };
}

/** The owner's auto-approve method reporting a transfer. */
function webhook(pay, body, { key = KEY, now = null } = {}) {
  const raw = Buffer.from(JSON.stringify(body));
  return pay.approveWebhook(raw, lower(signBody(key, raw, now ?? pay.now())));
}
const lower = (h) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
// Launch windows far away, so plain list prices show unless a test wants one.
const NO_LAUNCH = { launch: { off: true }, newUser: { percent: 0 } };

// ------------------------------------------------------------------ prices

test("prices: defaults are Plus 250k/690k/2.09M and Family twice that; file entries override", () => {
  const p = parsePrices({});
  assert.deepEqual([1, 3, 12].map((m) => p.plans.plus.periods[m].list), [250_000, 690_000, 2_090_000]);
  assert.deepEqual([1, 3, 12].map((m) => p.plans.family.periods[m].list), [500_000, 1_380_000, 4_180_000]);
  assert.equal(p.plans.family.periods[1].floor, 238_000);
  assert.equal(p.plans.family.seats, 5);
  const q = parsePrices({ plans: { plus: { periods: { 1: { list: 300_000, floor: "x" } } } }, newUser: { percent: 150 } });
  assert.equal(q.plans.plus.periods[1].list, 300_000);
  assert.equal(q.plans.plus.periods[1].floor, DEFAULT_PRICES.plans.plus.periods[1].floor);
  assert.equal(q.newUser.percent, 0); // nonsense: off
  assert.equal(loadPrices(join(tmp(), "none.json")).plans.plus.periods[1].list, 250_000);
});

test("prices: launch window from the config or from when payments went live", () => {
  const p = parsePrices({ launch: { start: "2027-01-10" } });
  const w = launchWindow(p, null);
  assert.equal(new Date(w.end).toISOString().slice(0, 10), "2027-04-10");
  const q = parsePrices({});
  assert.equal(launchWindow(q, null), null); // not live yet
  assert.equal(new Date(launchWindow(q, T0).end).toISOString().slice(0, 10), "2027-05-01");
  assert.equal(launchWindow(parsePrices({ launch: { start: "2027-01-10", off: true } })), null);
});

test("quote: launch price inside the window, list price after it", () => {
  const p = parsePrices({ launch: { start: "2027-01-01", end: "2027-04-01" }, newUser: { percent: 0 } });
  const inside = quote(p, "plus", 1, { now: Date.parse("2027-02-01") });
  assert.equal(inside.price, 149_000);
  assert.equal(inside.list, 250_000);
  assert.equal(inside.discount.kind, "launch");
  assert.equal(inside.discount.until, "2027-04-01T00:00:00.000Z");
  assert.equal(quote(p, "family", 3, { now: Date.parse("2027-02-01") }).price, 758_000);
  const after = quote(p, "plus", 1, { now: Date.parse("2027-04-02") });
  assert.equal(after.price, 250_000);
  assert.equal(after.discount, null);
});

test("quote: one discount only, the best for the buyer, never below the floor", () => {
  const p = parsePrices({ launch: { start: "2027-01-01" } });
  const now = Date.parse("2027-02-01");
  // New user 40% off 250k = 150k; launch 149k: launch wins (not both).
  const a = quote(p, "plus", 1, { now, paidOrders: 0 });
  assert.equal(a.price, 149_000);
  assert.equal(a.discount.kind, "launch");
  // A 60% coupon (100k) beats both but stops at the floor (119k).
  const b = quote(p, "plus", 1, { now, paidOrders: 0, coupon: { code: "BIG", percent: 60 } });
  assert.equal(b.price, 119_000);
  assert.equal(b.discount.kind, "code");
  // The 12-month launch price (890k) is the owner's: it is what a buyer pays.
  assert.equal(quote(p, "plus", 12, { now }).price, 890_000);
  assert.equal(quote(p, "family", 12, { now }).price, 1_780_000);
  // A fixed coupon bigger than the price: still the floor.
  assert.equal(quote(p, "plus", 3, { now: Date.parse("2028-01-01"), coupon: { code: "X", amount_off: 10_000_000 } }).price, 329_000);
  // Nothing: list price.
  assert.equal(quote(p, "plus", 3, { now: Date.parse("2028-01-01") }).price, 690_000);
});

test("quote: new_user on the first two payments; loyalty keeps the last price within grace", () => {
  const p = parsePrices({ launch: { off: true } });
  const now = Date.parse("2027-06-01");
  assert.equal(quote(p, "plus", 1, { now, paidOrders: 1 }).price, 150_000);
  assert.equal(quote(p, "plus", 1, { now, paidOrders: 2 }).price, 250_000);
  const lock = { price: 149_000, until: now - 2 * DAY };
  assert.equal(quote(p, "plus", 1, { now, lock }).price, 149_000);
  assert.equal(quote(p, "plus", 1, { now, lock }).discount.kind, "loyalty");
  assert.equal(quote(p, "plus", 1, { now: now + 2 * DAY, lock }).price, 250_000); // 4 days past: lost
  assert.equal(quote(parsePrices({ launch: { off: true }, loyalty: { on: false } }), "plus", 1, { now, lock }).price, 250_000);
});

// ------------------------------------------------------------ accounts

test("accounts: extendPlan adds from the end, once per order, and never drops to a lower plan", () => {
  const { accounts, user } = setup();
  const u = user("ada");
  const a = accounts.extendPlan(u, { plan: "plus", days: 30, orderId: "o1" }, T0);
  assert.equal(a.access.plan.until, new Date(T0 + 30 * DAY).toISOString());
  assert.equal(accounts.extendPlan(u, { plan: "plus", days: 30, orderId: "o1" }, T0).already, true);
  accounts.extendPlan(u, { plan: "plus", days: 30, orderId: "o2" }, T0 + DAY);
  assert.equal(accounts.access(u, T0).plan.until, new Date(T0 + 60 * DAY).toISOString());
  // Plus → Family: 60 Plus days left are worth 30 Family days (ratio 2).
  const f = accounts.extendPlan(u, { plan: "family", days: 30, orderId: "o3", ratio: 2 }, T0);
  assert.equal(f.plan, "family");
  assert.equal(accounts.access(u, T0).plan.until, new Date(T0 + 60 * DAY).toISOString());
  // Plus bought by a Family owner turns into Family days (half).
  const g = accounts.extendPlan(u, { plan: "plus", days: 30, orderId: "o4", ratio: 2 }, T0);
  assert.equal(g.plan, "family");
  assert.equal(g.addedMs, 15 * DAY);
  // A gift on top of Plus keeps Plus.
  const v = user("bob");
  accounts.extendPlan(v, { plan: "plus", days: 10, orderId: "x" }, T0);
  assert.equal(accounts.extendPlan(v, { plan: "gift", days: 10, orderId: "y" }, T0).plan, "plus");
});

test("accounts: 3 days of grace, then free; a refund takes the order's days back", () => {
  const { accounts, user } = setup();
  const u = user("ada");
  accounts.extendPlan(u, { plan: "plus", days: 30, orderId: "o1" }, T0);
  const end = T0 + 30 * DAY;
  assert.deepEqual(accounts.access(u, end + DAY).plan, { id: "plus", until: new Date(end).toISOString(), grace: true });
  assert.equal(accounts.access(u, end + 3 * DAY + 1).plan.id, "free");
  // Renewing during grace continues from the old end... (left = 0 so from now)
  accounts.extendPlan(u, { plan: "plus", days: 30, orderId: "o2" }, end + DAY);
  assert.equal(accounts.access(u, end + DAY).plan.until, new Date(end + 31 * DAY).toISOString());
  accounts.removePlanDays(u, { orderId: "o2", ms: 10 * DAY }, end + DAY);
  assert.equal(accounts.access(u, end + DAY).plan.until, new Date(end + 21 * DAY).toISOString());
  accounts.removePlanDays(u, { orderId: "o1", ms: 30 * DAY }, end + DAY);
  assert.equal(accounts.access(u, end + DAY).plan.id, "free");
  assert.throws(() => accounts.removePlanDays(u, { orderId: "nope", ms: 1 }), /not_applied/);
  // activePlan without grace is unchanged (other callers).
  assert.equal(activePlan({ id: "plus", until: new Date(end).toISOString() }, end + DAY).id, "free");
});

test("accounts: family follows the owner; leaving gives a member's own time back", () => {
  const { accounts, user } = setup();
  const o = user("owner");
  const m = user("member");
  accounts.extendPlan(o, { plan: "family", days: 30, orderId: "f1" }, T0);
  accounts.extendPlan(m, { plan: "plus", days: 10, orderId: "p1" }, T0);
  accounts.joinFamily(o, m, T0);
  assert.equal(accounts.access(m, T0).plan.id, "family");
  assert.equal(accounts.access(m, T0).plan.until, accounts.access(o, T0).plan.until);
  assert.equal(accounts.access(m, T0).plan.family.owner, "owner");
  assert.equal(accounts.access(o, T0).plan.family.members, 1);
  assert.throws(() => accounts.extendPlan(m, { plan: "plus", days: 30, orderId: "z" }, T0), /in_family/);
  // Owner renews: the member's end moves too.
  accounts.extendPlan(o, { plan: "family", days: 30, orderId: "f2" }, T0);
  assert.equal(accounts.access(m, T0).plan.until, new Date(T0 + 60 * DAY).toISOString());
  accounts.leaveFamily(o, m, T0 + 5 * DAY);
  assert.equal(accounts.access(m, T0 + 5 * DAY).plan.id, "plus");
  assert.equal(accounts.access(m, T0 + 5 * DAY).plan.until, new Date(T0 + 15 * DAY).toISOString());
  // Seats: owner + 4.
  for (let i = 0; i < 4; i++) accounts.joinFamily(o, user(`m${i}`), T0);
  assert.throws(() => accounts.joinFamily(o, user("m5"), T0), /family_full/);
  // The admin taking the owner's Family away sends members back to their plans.
  accounts.setAccess(o, { plan: "plus", until: "2099-01-01" });
  assert.equal(accounts.access(accounts.uidOf("m0_"), T0).plan.id, "free");
  assert.equal(accounts.family(accounts.uidOf("m0_"), T0), null);
});

// ---------------------------------------------------------------- orders

test("orders: amount is unique among live orders; card details only while live; one live order per account", () => {
  const { pay, user } = setup({ prices: NO_LAUNCH });
  const amounts = new Set();
  for (let i = 0; i < 40; i++) {
    const { order } = pay.createOrder(user(`u${i}`), { plan: "plus", months: 1 });
    assert.ok(order.amount > 250_000 && order.amount < 251_000);
    assert.equal(order.price, 250_000);
    amounts.add(order.amount);
    assert.deepEqual(order.card, { number: "1111-2222-3333-7890", holder: "Test Holder" });
  }
  assert.equal(amounts.size, 40);
  const u = user("one");
  const first = pay.createOrder(u, { plan: "plus", months: 1 });
  assert.equal(pay.createOrder(u, { plan: "plus", months: 1 }).order.id, first.order.id); // same choice: same order
  const other = pay.createOrder(u, { plan: "family", months: 3 });
  assert.notEqual(other.order.id, first.order.id);
  assert.equal(pay.userOrder(u, first.order.id).status, "cancelled");
  assert.equal(pay.userOrder(user("two"), other.order.id), null); // not theirs
  assert.throws(() => pay.createOrder(u, { plan: "gold", months: 1 }), /bad_plan/);
  assert.throws(() => pay.createOrder(u, { plan: "plus", months: 2 }), /bad_plan/);
});

test("a plan with no end date can't be bought for or extended by a code", () => {
  const { pay, user, accounts } = setup({ prices: NO_LAUNCH });
  const u = user("forever");
  accounts.setAccess(u, { plan: "plus" });
  assert.throws(() => pay.createOrder(u, { plan: "plus", months: 1 }), (e) => e.code === "no_end_plan" && e.status === 409);
  const code = pay.createGiftCodes({ plan: "plus", days: 30 }).codes[0];
  assert.throws(() => pay.redeem(u, code), /no_end_plan/);
  assert.equal(pay.redeem(user("other"), code).kind, "gift"); // the code was given back
});

test("orders: payments are off without a card number", () => {
  const { pay, user } = setup({ card: "" });
  assert.equal(pay.on, false);
  assert.equal(pay.priceList(null).on, false);
  assert.throws(() => pay.createOrder(user("a"), { plan: "plus", months: 1 }), (e) => e.code === "payments_off" && e.status === 503);
});

test("orders: open orders expire after 30 minutes; a claim waits; a claimed order can't be replaced", () => {
  const { pay, user, clock, notes } = setup({ prices: NO_LAUNCH });
  const u = user("a");
  const { order } = pay.createOrder(u, { plan: "plus", months: 1 });
  assert.throws(() => pay.claim(u, order.id, {}), /need_last4_or_ref/);
  assert.throws(() => pay.claim(u, order.id, { last4: "12" }), /bad_last4/);
  const c = pay.claim(u, order.id, { last4: "4321", ref: "998877", paidAt: "2027-02-01T08:05:00Z" });
  assert.equal(c.status, "claimed");
  assert.deepEqual(c.claim, { last4: "4321", ref: "998877", paidAt: "2027-02-01T08:05:00.000Z" });
  assert.equal(notes.claim.length, 1);
  assert.equal(notes.claim[0].username, "a__");
  assert.throws(() => pay.createOrder(u, { plan: "family", months: 1 }), (e) => e.code === "pending_claim" && e.order.id === order.id);
  clock.t += 31 * 60_000;
  assert.equal(pay.userOrder(u, order.id).status, "claimed"); // claims don't expire at 30 minutes
  const v = user("b");
  const o2 = pay.createOrder(v, { plan: "plus", months: 1 }).order;
  clock.t += 31 * 60_000;
  assert.equal(pay.userOrder(v, o2.id).status, "expired");
  assert.equal(pay.userOrder(v, o2.id).card, undefined);
  clock.t += 73 * 3600_000;
  assert.equal(pay.userOrder(u, order.id).status, "expired");
});

test("approve webhook: signed, fresh, idempotent; matches by amount and applies once", () => {
  const { pay, user, accounts, notes } = setup({ prices: NO_LAUNCH });
  const u = user("a");
  const { order } = pay.createOrder(u, { plan: "plus", months: 3 });
  const raw = Buffer.from(JSON.stringify({ id: "t1", amount: order.amount }));
  assert.throws(() => pay.approveWebhook(raw, {}), (e) => e.code === "bad_signature" && e.status === 401);
  assert.throws(() => pay.approveWebhook(raw, lower(signBody("w".repeat(32), raw, T0))), /bad_signature/);
  assert.throws(() => pay.approveWebhook(raw, lower(signBody(KEY, raw, T0 - 10 * 60_000))), /stale/);
  const tampered = lower(signBody(KEY, raw, T0));
  assert.throws(() => pay.approveWebhook(Buffer.from(JSON.stringify({ id: "t1", amount: order.amount + 1 })), tampered), /bad_signature/);
  const r = webhook(pay, { id: "t1", amount: order.amount, last4: "1111" });
  assert.equal(r.result, "matched");
  assert.equal(r.order.status, "paid");
  assert.equal(accounts.access(u, T0).plan.id, "plus");
  assert.equal(accounts.access(u, T0).plan.until, new Date(T0 + 90 * DAY).toISOString());
  assert.equal(notes.paid.length, 1);
  // The same report again (a retry or a replay): same answer, nothing added.
  const again = webhook(pay, { id: "t1", amount: order.amount });
  assert.equal(again.duplicate, true);
  assert.equal(accounts.access(u, T0).plan.until, new Date(T0 + 90 * DAY).toISOString());
  // Another report of the same amount: no live order has it any more.
  assert.equal(webhook(pay, { id: "t2", amount: order.amount }).result, "unmatched");
  assert.equal(notes.review.length, 1);
  // Approving by hand once more does not add days either.
  assert.throws(() => pay.approve(order.id), /already_paid/);
  assert.equal(accounts.access(u, T0).plan.until, new Date(T0 + 90 * DAY).toISOString());
  assert.equal(pay.events(order.id).filter((e) => e.event === "applied").length, 1);
});

test("approve webhook: a payer card that doesn't match the claim goes to review; a transfer before any claim matches; stray ones are linked by hand", () => {
  const { pay, user } = setup({ prices: NO_LAUNCH });
  const u = user("a");
  const { order } = pay.createOrder(u, { plan: "plus", months: 1 });
  pay.claim(u, order.id, { last4: "1234" });
  assert.equal(webhook(pay, { id: "x1", amount: order.amount, last4: "9999" }).result, "review");
  assert.equal(pay.userOrder(u, order.id).status, "claimed");
  // Transfer first, claim after.
  const v = user("b");
  const o2 = pay.createOrder(v, { plan: "plus", months: 1 }).order;
  assert.equal(webhook(pay, { id: "x2", amount: o2.amount, last4: "5555" }).result, "matched");
  const w = user("c");
  const o3 = pay.createOrder(w, { plan: "plus", months: 1 }).order;
  pay.cancel(w, o3.id);
  const o4 = pay.createOrder(w, { plan: "family", months: 1 }).order;
  // A transfer no order has the amount of: unmatched, for the admin.
  assert.equal(webhook(pay, { id: "x4", amount: o4.amount + 100_000_000 }).result, "unmatched");
  // Admin links a stray transfer to an order.
  const linked = pay.linkDeposit("x4", o4.id);
  assert.equal(linked.status, "paid");
  assert.throws(() => pay.linkDeposit("x4", o4.id), /already_matched/);
  // A cancelled order that is paid anyway still counts (money arrived).
  assert.equal(webhook(pay, { id: "x5", amount: o3.amount }).result, "matched");
});

test("manual decisions: reject, approve after reject, refund removes days and is once", () => {
  const { pay, user, accounts, clock } = setup({ prices: NO_LAUNCH });
  const u = user("a");
  const { order } = pay.createOrder(u, { plan: "plus", months: 1 });
  pay.claim(u, order.id, { ref: "12345" });
  assert.equal(pay.reject(order.id, "admin", "no money").status, "rejected");
  assert.throws(() => pay.reject(order.id), /already_rejected/);
  // The auto method doesn't override a rejection: review.
  assert.equal(webhook(pay, { id: "r1", amount: order.amount }).result, "unmatched");
  assert.equal(pay.approve(order.id).status, "paid");
  assert.equal(accounts.access(u, T0).plan.id, "plus");
  clock.t += 3600_000;
  const r = pay.refund(order.id, "admin", "asked within 72h");
  assert.equal(r.status, "refunded");
  assert.equal(accounts.access(u, clock.t).plan.id, "free");
  assert.throws(() => pay.refund(order.id), /not_paid/);
  const ev = pay.events(order.id).map((e) => e.event);
  assert.deepEqual(ev, ["created", "claimed", "rejected", "paid", "applied", "refunded"]);
  // The audit log is append-only.
  assert.throws(() => pay.db.exec("UPDATE events SET event = 'x'"), /append_only/);
  assert.throws(() => pay.db.exec("DELETE FROM events"), /append_only/);
});

test("discounts on orders: new user twice, then list; price lock on renewal and lost after a lapse", () => {
  const { pay, user, clock } = setup({ prices: { launch: { off: true }, newUser: { percent: 40 } } });
  const u = user("a");
  const first = pay.createOrder(u, { plan: "plus", months: 1 }).order;
  assert.equal(first.price, 150_000);
  assert.equal(first.discount.kind, "new_user");
  pay.approve(first.id);
  // The first renewal has the discount too.
  clock.t += 29 * DAY;
  const q = pay.quote(u, { plan: "plus", months: 1 });
  assert.equal(q.price, 150_000);
  assert.equal(q.discount.kind, "new_user");
  const second = pay.createOrder(u, { plan: "plus", months: 1 }).order;
  pay.approve(second.id);
  // From the third on the normal price; the one of last time (250k) is locked inside the grace of the new end...
  clock.t += 31 * DAY + 2 * DAY; // end was T0+60d; now T0+62d
  assert.equal(pay.quote(u, { plan: "plus", months: 1 }).price, 250_000);
  const now = pay.prices;
  pay.pricesFn = () => parsePrices({ launch: { off: true }, plans: { plus: { periods: { 1: { list: 270_000 } } } } });
  assert.equal(pay.quote(u, { plan: "plus", months: 1 }).discount?.kind, "loyalty");
  pay.pricesFn = () => now;
  // ...gone once the plan has lapsed past grace, even if a gift code starts it again.
  clock.t += 2 * DAY;
  assert.equal(pay.quote(u, { plan: "plus", months: 1 }).price, 250_000);
  const code = pay.createGiftCodes({ plan: "plus", days: 30, count: 1 }).codes[0];
  pay.redeem(u, code);
  assert.equal(pay.quote(u, { plan: "plus", months: 1 }).price, 250_000);
  // Other periods have no lock and no new-user discount any more.
  assert.equal(pay.quote(u, { plan: "plus", months: 3 }).price, 690_000);
});

test("price lock follows the plan when a code extends it without a lapse", () => {
  const { pay, user, clock } = setup({ prices: { launch: { start: "2027-01-01", end: "2027-03-01" }, newUser: { percent: 0 } } });
  const u = user("a");
  const o = pay.createOrder(u, { plan: "plus", months: 1 }).order;
  assert.equal(o.discount.kind, "launch");
  pay.approve(o.id);
  pay.redeem(u, pay.createGiftCodes({ plan: "plus", days: 60, count: 1 }).codes[0]);
  clock.t += 85 * DAY; // launch over, plan ends T0+90d
  const q = pay.quote(u, { plan: "plus", months: 1 });
  assert.equal(q.price, 149_000);
  assert.equal(q.discount.kind, "loyalty");
});

test("coupons: percent or fixed, per user once, max uses, expiry, plan filter", () => {
  const { pay, user, clock } = setup({ prices: NO_LAUNCH });
  assert.throws(() => pay.createCoupon({ code: "A" , percent: 10 }), /bad_code/);
  assert.throws(() => pay.createCoupon({ code: "BOTH", percent: 10, off: 5 }), /percent_or_off/);
  pay.createCoupon({ code: "summer", percent: 30, maxUses: 2, expiresAt: "2027-03-01" });
  pay.createCoupon({ code: "YEAR", off: 100_000, plans: ["plus"], months: [12] });
  assert.throws(() => pay.createCoupon({ code: "SUMMER", percent: 5 }), /code_taken/);
  const a = user("a");
  const q = pay.quote(a, { plan: "plus", months: 1, coupon: "Summer" });
  assert.equal(q.price, 175_000);
  assert.deepEqual(q.discount, { kind: "code", code: "SUMMER", percent: 30, until: "2027-03-01T00:00:00.000Z" });
  assert.throws(() => pay.quote(a, { plan: "plus", months: 1, coupon: "YEAR" }), /coupon_not_for_plan/);
  assert.equal(pay.quote(a, { plan: "plus", months: 12, coupon: "YEAR" }).price, 1_990_000);
  assert.throws(() => pay.quote(a, { plan: "plus", months: 1, coupon: "NOPE" }), /bad_coupon/);
  const o = pay.createOrder(a, { plan: "plus", months: 1, coupon: "summer" }).order;
  pay.approve(o.id);
  assert.throws(() => pay.quote(a, { plan: "plus", months: 1, coupon: "SUMMER" }), /coupon_used/);
  const b = user("b");
  pay.createOrder(b, { plan: "plus", months: 1, coupon: "SUMMER" }); // holds the 2nd use
  assert.throws(() => pay.quote(user("c"), { plan: "plus", months: 1, coupon: "SUMMER" }), /coupon_used_up/);
  assert.equal(pay.listCoupons().find((c) => c.code === "SUMMER").used, 1);
  pay.setCouponDisabled("YEAR", true);
  assert.throws(() => pay.quote(a, { plan: "plus", months: 12, coupon: "YEAR" }), /bad_coupon/);
  clock.t = Date.parse("2027-03-02");
  assert.throws(() => pay.quote(user("d"), { plan: "plus", months: 1, coupon: "SUMMER" }), /coupon_expired/);
  // A refund gives the use back.
  pay.refund(o.id);
  assert.equal(pay.listCoupons().find((c) => c.code === "SUMMER").used, 0);
});

// ------------------------------------------------------------------ codes

test("gift codes: random, single use, rate-limited, and only shown once", () => {
  const { pay, user, accounts } = setup();
  const made = pay.createGiftCodes({ plan: "plus", days: 30, count: 3, note: "giveaway" });
  assert.equal(made.codes.length, 3);
  for (const c of made.codes) assert.match(c, /^MP-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  assert.equal(new Set(made.codes).size, 3);
  assert.ok(!JSON.stringify(pay.listCodes()).includes(made.codes[0])); // only a hint is kept
  const a = user("a");
  const r = pay.redeem(a, made.codes[0].toLowerCase().replace(/-/g, " "));
  assert.equal(r.kind, "gift");
  assert.equal(accounts.access(a, T0).plan.id, "plus");
  assert.throws(() => pay.redeem(user("b"), made.codes[0]), (e) => e.code === "code_used");
  assert.throws(() => pay.redeem(a, "MP-AAAA-AAAA-AAAA"), (e) => e.code === "bad_code");
  const c = user("c");
  for (let i = 0; i < 10; i++) assert.throws(() => pay.redeem(c, `MP-ZZZZ-ZZZZ-ZZ${i}Z`), /bad_code/);
  assert.throws(() => pay.redeem(c, made.codes[1]), (e) => e.code === "slow_down" && e.status === 429);
  assert.equal(normalizeCode("mpf abcd efgh"), "MPF-ABCD-EFGH");
  pay.disableBatch(made.batch);
  assert.throws(() => pay.redeem(user("d"), made.codes[2]), /bad_code/);
});

test("grant testers: Team and Beta get 90 days of Gift, once", () => {
  const { pay, user, accounts } = setup();
  const t = user("tina");
  const b = user("bobby");
  const e = user("evie1");
  accounts.setAccess(t, { group: "team" });
  accounts.setAccess(b, { group: "beta" });
  const out = pay.grantTesters({ days: 90 });
  assert.deepEqual(out.granted.sort(), ["bobby", "tina"]);
  assert.equal(accounts.access(t, T0).plan.id, "gift");
  assert.equal(accounts.access(t, T0).plan.until, new Date(T0 + 90 * DAY).toISOString());
  assert.equal(accounts.access(e, T0).plan.id, "free");
  assert.throws(() => pay.grantTesters({ days: 90 }), /already_done/);
});

// ----------------------------------------------------------------- family

test("family: invite by username, accept, link code, remove, leave; seats counted with pending ones", () => {
  const { pay, user, accounts } = setup({ prices: NO_LAUNCH });
  const o = user("owner");
  assert.throws(() => pay.invite(o, "x"), /no_such_user/);
  const m1 = user("m1");
  assert.throws(() => pay.invite(o, "m1_"), /no_family/);
  pay.approve(pay.createOrder(o, { plan: "family", months: 1 }).order.id);
  const inv = pay.invite(o, "@m1_");
  assert.throws(() => pay.invite(o, "m1_"), /already_invited/);
  assert.equal(pay.familyView(m1).invites[0].owner, "owner");
  pay.answerInvite(m1, inv.id, true);
  assert.equal(accounts.access(m1, T0).plan.id, "family");
  assert.equal(pay.familyView(m1).family.role, "member");
  assert.equal(pay.familyView(m1).family.members[0].uid, undefined); // members don't see uids
  // A member can't buy or redeem for themselves.
  assert.throws(() => pay.createOrder(m1, { plan: "plus", months: 1 }), /in_family/);
  const link = pay.familyLink(o);
  assert.match(link.code, /^MPF-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const m2 = user("m2");
  assert.equal(pay.redeem(m2, link.code).kind, "family");
  assert.throws(() => pay.redeem(user("m3"), link.code), /code_used/);
  pay.invite(o, "m3_");
  pay.familyLink(o); // seat 4 held by an unused link
  assert.throws(() => pay.invite(o, user("m4") && "m4_"), /family_full/);
  assert.equal(pay.familyView(o).family.free, 0);
  pay.removeMember(o, "m2_");
  assert.equal(accounts.access(m2, T0).plan.id, "free");
  pay.leave(m1);
  assert.equal(accounts.access(m1, T0).plan.id, "free");
  assert.throws(() => pay.leave(m1), /not_member/);
  const declined = pay.answerInvite(accounts.uidOf("m3_"), pay.familyView(o).family.pending[0].id, false);
  assert.equal(declined.family, null);
});

// ------------------------------------------------------------------- shop

test("shop site: signed calls make one code or one plan per sale ref", () => {
  const { pay, user, accounts } = setup({ prices: NO_LAUNCH });
  const call = (path, body, key = SHOP) => {
    const raw = Buffer.from(JSON.stringify(body));
    return pay.shop(path, raw, lower(signBody(key, raw, T0)));
  };
  assert.throws(() => call("/pay/shop/codes", { ref: "s1", plan: "plus", months: 1 }, KEY), /bad_signature/);
  const c = call("/pay/shop/codes", { ref: "s1", plan: "plus", months: 3 });
  assert.match(c.code, /^MP-/);
  assert.equal(c.days, 90);
  assert.throws(() => call("/pay/shop/codes", { ref: "s1", plan: "plus", months: 3 }), /ref_used/);
  const a = user("buyer");
  const g = call("/pay/shop/grant", { ref: "s2", plan: "family", months: 1, username: "buyer", price: 480_000 });
  assert.equal(g.order.status, "paid");
  assert.equal(g.order.kind, "shop");
  assert.equal(accounts.access(a, T0).plan.id, "family");
  assert.equal(call("/pay/shop/grant", { ref: "s2", plan: "family", months: 1, username: "buyer" }).duplicate, true);
  assert.equal(accounts.access(a, T0).plan.until, new Date(T0 + 30 * DAY).toISOString());
  assert.equal(call("/pay/shop/prices", {}).plans.length, 2);
  // A shop sale counts as the account's first order: no new-user discount after it.
  assert.equal(pay.listOrders({ q: "buyer" }).orders.length, 1);
});

test("signature helper and home routing", () => {
  const raw = Buffer.from("{}");
  assert.equal(checkSignature({ key: "", headers: {}, raw }), "not_configured");
  assert.equal(checkSignature({ key: KEY, headers: lower(signBody(KEY, raw, T0)), raw, now: T0 + 299_000 }), null);
  assert.equal(checkSignature({ key: KEY, headers: lower(signBody(KEY, raw, T0)), raw, now: T0 + 301_000 }), "stale");
  const h = lower(signBody(KEY, raw, T0));
  h["x-mp-pay-signature"] = `sha256=${h["x-mp-pay-signature"]}`;
  assert.equal(checkSignature({ key: KEY, headers: h, raw, now: T0 }), null);
  for (const p of ["/pay/me", "/pay/orders", "/pay/approve", "/pay/shop/codes", "/pay"]) assert.ok(isHomeOnlyPath(p), p);
  assert.ok(!isHomeOnlyPath("/payx"));
  const fw = forwardHeaders({ headers: { "x-mp-pay-time": "1", "x-mp-pay-signature": "a" } }, { isMaster: false });
  assert.equal(fw["x-mp-pay-signature"], "a");
  assert.ok(new PayError("x") instanceof Error);
});

test("summary and admin lists", () => {
  const { pay, user } = setup({ prices: NO_LAUNCH });
  const u = user("a");
  const o = pay.createOrder(u, { plan: "plus", months: 1 }).order;
  pay.claim(u, o.id, { last4: "1234" });
  let s = pay.summary();
  assert.equal(s.waiting, 1);
  assert.deepEqual(s.card, { last4: "7890", holder: "Test Holder" });
  pay.approve(o.id);
  s = pay.summary();
  assert.equal(s.today.n, 1);
  assert.equal(s.today.total, o.amount);
  assert.equal(pay.listOrders({ q: "a__" }).orders[0].username, "a__");
  assert.equal(pay.listOrders({ q: "1234" }).orders.length, 1);
  assert.equal(pay.listOrders({ status: "paid" }).counts.paid, 1);
  assert.equal(pay.me(u).history.length, 1);
  assert.equal(pay.me(u).order.status, "paid");
});

test("a claim finds a transfer reported earlier that matched nothing (sender clock off)", () => {
  const { pay, user } = setup({ prices: NO_LAUNCH });
  const u = user("late");
  const { order } = pay.createOrder(u, { plan: "plus", months: 1 });
  const at = new Date(T0 - 3600_000).toISOString(); // an hour "before" the order
  assert.equal(webhook(pay, { id: "c1", amount: order.amount, at, last4: "4444" }).result, "unmatched");
  assert.equal(pay.claim(u, order.id, { last4: "4444" }).status, "paid");
  assert.equal(pay.deposits()[0].result, "matched");
});
