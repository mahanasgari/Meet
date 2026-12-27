// Fixes from the pre-launch review of payments (2026-12): prices, family
// edge cases, refunds after a plan change, amount reservations, alerts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { Payments, signBody } from "../src/payments.js";
import { parsePrices, quote } from "../src/pay_prices.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const T0 = Date.parse("2027-02-01T08:00:00Z");
const KEY = "k".repeat(32);
const NO_LAUNCH = { launch: { off: true }, newUser: { percent: 0 } };

function setup({ prices = NO_LAUNCH, shopKey = "s".repeat(32), warn = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "payrev-"));
  const accounts = new AccountStore({ dir });
  const clock = { t: T0 };
  const notes = { claim: [], paid: [], review: [] };
  const p = parsePrices(prices);
  const pay = new Payments({
    file: join(dir, "pay", "payments.db"),
    accounts,
    prices: () => p,
    card: { number: "1111222233337890", holder: "Test Holder" },
    approveKey: KEY,
    shopKey,
    now: () => clock.t,
    log: { warn: (m) => warn?.push(m), error() {}, log() {} },
    notify: { claim: (o) => notes.claim.push(o), paid: (o) => notes.paid.push(o), review: (t) => notes.review.push(t) },
  });
  let n = 0;
  const user = (name) => {
    const uid = (++n).toString(16).padStart(12, "a");
    accounts.signup({ username: name.padEnd(3, "_"), password: "password1", uid });
    return uid;
  };
  return { pay, accounts, clock, notes, user };
}

const lower = (h) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
function webhook(pay, body) {
  const raw = Buffer.from(JSON.stringify(body));
  return pay.approveWebhook(raw, lower(signBody(KEY, raw, pay.now())));
}

test("prices: the 12-month floor sits under the launch price (849k, Family 1.698M); a floor above a set launch price drops to it, with one warning", () => {
  const p = parsePrices({});
  assert.equal(p.plans.plus.periods[12].floor, 849_000);
  assert.equal(p.plans.family.periods[12].floor, 1_698_000);
  for (const id of ["plus", "family"]) for (const m of [1, 3, 12]) {
    const x = p.plans[id].periods[m];
    assert.ok(x.floor <= x.launch && x.launch <= x.list, `${id} ${m}`);
  }
  const warned = [];
  const log = { warn: (m) => warned.push(m) };
  const cfg = { plans: { plus: { periods: { 1: { list: 300_000, launch: 140_000, floor: 200_000 } } } } };
  const q = parsePrices(cfg, log);
  assert.equal(q.plans.plus.periods[1].floor, 140_000);
  assert.equal(quote(q, "plus", 1, { now: T0, wentLive: T0 - DAY }).price, 140_000);
  parsePrices(cfg, log); // the 5-minute reload: no second warning
  assert.equal(warned.length, 1);
  assert.match(warned[0], /plus 1-month floor 200000 is above its launch price 140000/);
  // launch: null keeps the floor as set.
  assert.equal(parsePrices({ plans: { plus: { periods: { 1: { launch: null, floor: 200_000 } } } } }).plans.plus.periods[1].floor, 200_000);
});

test("family: a member whose family ended can buy, and the payment applies (own frozen time back first); a live family still blocks", () => {
  const { pay, accounts, user, clock } = setup();
  const o = user("owner");
  const m = user("member");
  accounts.extendPlan(o, { plan: "family", days: 30, orderId: "f1" }, T0);
  accounts.extendPlan(m, { plan: "plus", days: 10, orderId: "p1" }, T0);
  accounts.joinFamily(o, m, T0);
  assert.throws(() => pay.createOrder(m, { plan: "plus", months: 1 }), (e) => e.code === "in_family");
  // The owner's Family ends (past grace) and the owner moves to Plus.
  clock.t = T0 + 40 * DAY;
  accounts.extendPlan(o, { plan: "plus", days: 30, orderId: "p2" }, clock.t);
  assert.equal(accounts.access(m, clock.t).plan.id, "plus"); // their own 10 days
  const { order } = pay.createOrder(m, { plan: "plus", months: 1 });
  pay.claim(m, order.id, { last4: "1234" });
  assert.equal(pay.approve(order.id).appliedAt !== null, true);
  const plan = accounts.access(m, clock.t).plan;
  assert.equal(plan.id, "plus");
  // 10 frozen days + 30 bought.
  assert.equal(plan.until, new Date(clock.t + 40 * DAY).toISOString());
  assert.equal(accounts.family(o, clock.t), null);
  // A gift code works the same way for such a member.
  const m2 = user("member2");
  accounts.extendPlan(o, { plan: "family", days: 30, orderId: "f3" }, clock.t); // Plus time converts to Family
  accounts.joinFamily(o, m2, clock.t);
  clock.t += 90 * DAY;
  const code = pay.createGiftCodes({ plan: "plus", days: 30 }).codes[0];
  assert.equal(pay.redeem(m2, code).kind, "gift");
  assert.equal(accounts.access(m2, clock.t).plan.id, "plus");
});

test("family: an owner whose Family is in its grace days can't join another family", () => {
  const { accounts, user } = setup();
  const a = user("ownera");
  const b = user("ownerb");
  accounts.extendPlan(a, { plan: "family", days: 60, orderId: "a1" }, T0);
  accounts.extendPlan(b, { plan: "family", days: 30, orderId: "b1" }, T0);
  assert.throws(() => accounts.checkJoin(a, b, T0 + 31 * DAY), /owns_family/); // b is in grace
  assert.doesNotThrow(() => accounts.checkJoin(a, b, T0 + 40 * DAY)); // b's grace is over
});

test("refunds: time comes off in the plan's own worth after a move to Family; a member's frozen time shrinks", () => {
  const { pay, accounts, user, clock } = setup();
  const u = user("buyer");
  const { order } = pay.createOrder(u, { plan: "plus", months: 1 }); // 30 days of Plus
  pay.claim(u, order.id, { last4: "1111" });
  pay.approve(order.id);
  // Then Family for 30 days: the 30 Plus days become 15 Family days (ratio 2).
  accounts.extendPlan(u, { plan: "family", days: 30, orderId: "fam" }, clock.t);
  assert.equal(accounts.access(u, clock.t).plan.until, new Date(clock.t + 45 * DAY).toISOString());
  pay.refund(order.id, "admin", "test");
  // The Plus order's 30 days are worth 15 Family days: 30 left, not 15.
  assert.equal(accounts.access(u, clock.t).plan.until, new Date(clock.t + 30 * DAY).toISOString());

  const owner = user("owner");
  const m = user("member");
  const o2 = pay.createOrder(m, { plan: "plus", months: 1 }).order;
  pay.claim(m, o2.id, { last4: "2222" });
  pay.approve(o2.id);
  accounts.extendPlan(owner, { plan: "family", days: 60, orderId: "f" }, clock.t);
  accounts.joinFamily(owner, m, clock.t);
  pay.refund(o2.id, "admin", "member");
  accounts.leaveFamily(owner, m, clock.t);
  assert.equal(accounts.access(m, clock.t).plan.id, "free"); // the refunded days didn't come back
});

test("amounts: an order nobody claimed gives its amount back after 6 h; claimed and paid ones hold it 48 h", () => {
  const { pay, user, clock } = setup();
  const fill = (status, ageMs, claimed) => {
    pay.db.exec("DELETE FROM orders");
    const ins = pay.db.prepare(
      "INSERT INTO orders (id, uid, kind, plan, months, days, list_price, price, amount, extra, status, created_at, expires_at, updated_at, claimed_at) VALUES (?, 'x', 'card', 'plus', 1, 30, 250000, 250000, ?, ?, ?, ?, ?, ?, ?)",
    );
    const at = clock.t - ageMs;
    for (let x = 1; x <= 999; x++) ins.run(`o_${x.toString(16).padStart(16, "0")}`, 250_000 + x, x, status, at, at + 30 * 60_000, at, claimed ? at + 60_000 : null);
  };
  let i = 0;
  const tryOrder = () => pay.createOrder(user(`b${i++}`), { plan: "plus", months: 1 });
  fill("expired", 5 * HOUR, false);
  assert.throws(tryOrder, (e) => e.code === "busy");
  fill("expired", 7 * HOUR, false);
  assert.ok(tryOrder().order.amount > 250_000);
  fill("cancelled", 7 * HOUR, false);
  assert.ok(tryOrder().order.amount > 250_000);
  fill("expired", 7 * HOUR, true); // claimed once: kept 48 h
  assert.throws(tryOrder, (e) => e.code === "busy");
  fill("paid", 30 * HOUR, false);
  assert.throws(tryOrder, (e) => e.code === "busy");
  fill("paid", 49 * HOUR, false);
  assert.ok(tryOrder().order.amount > 250_000);
});

test("amounts: an old unclaimed order with the same amount doesn't hold up the new one's transfer", () => {
  const { pay, user, clock, accounts } = setup();
  const a = user("old");
  const old = pay.createOrder(a, { plan: "plus", months: 1 }).order;
  clock.t += 7 * HOUR; // expired, never claimed: its amount is free again
  const b = user("new");
  let fresh;
  for (let i = 0; ; i++) {
    fresh = pay.createOrder(b, { plan: "plus", months: [1, 3, 12][i % 3] }).order;
    if (fresh.months === 1) {
      // Force the clash this test is about.
      pay.db.prepare("UPDATE orders SET amount = ? WHERE id = ?").run(old.amount, fresh.id);
      break;
    }
  }
  const r = webhook(pay, { id: "t1", amount: old.amount });
  assert.equal(r.result, "matched");
  assert.equal(r.order.id, fresh.id);
  assert.equal(accounts.access(b, clock.t).plan.id, "plus");
});

test("orders: at most 20 a day per account", () => {
  const { pay, user, clock } = setup();
  const u = user("busy");
  const pick = [["plus", 1], ["plus", 3], ["plus", 12], ["family", 1], ["family", 3], ["family", 12]];
  for (let i = 0; i < 20; i++) {
    const [plan, months] = pick[i % pick.length];
    pay.createOrder(u, { plan, months });
    clock.t += 10 * 60_000; // 6 an hour: under the hourly limit
  }
  // (the live one is Plus 3 months: asking for it again isn't a new order)
  assert.throws(() => pay.createOrder(u, { plan: "family", months: 1 }), (e) => e.code === "slow_down");
  clock.t += DAY;
  assert.ok(pay.createOrder(u, { plan: "family", months: 1 }).order);
});

test("a paid order that can't be applied tells the admin once per reason, not every minute", () => {
  const { pay, accounts, user, notes } = setup();
  const u = user("stuck");
  const { order } = pay.createOrder(u, { plan: "plus", months: 1 });
  const real = accounts.extendPlan.bind(accounts);
  accounts.extendPlan = () => {
    throw new Error("disk_full");
  };
  pay.approve(order.id);
  for (let i = 0; i < 5; i++) pay.tick();
  assert.equal(notes.review.filter((t) => t.includes(order.id)).length, 1);
  assert.equal(pay.events(order.id).filter((e) => e.event === "apply_failed").length, 1);
  accounts.extendPlan = real;
  pay.tick();
  assert.equal(pay.events(order.id).at(-1).event, "applied");
  assert.equal(accounts.access(u).plan.id, "plus");
});

test("a transfer reported after the admin approved by hand is linked to that order: no alarm, nothing added twice", () => {
  const { pay, accounts, user, notes, clock } = setup();
  const u = user("quick");
  const { order } = pay.createOrder(u, { plan: "plus", months: 1 });
  pay.claim(u, order.id, { last4: "5555" });
  pay.approve(order.id, "telegram:Owner");
  const until = accounts.access(u, clock.t).plan.until;
  clock.t += 5 * 60_000;
  const r = webhook(pay, { id: "late-1", amount: order.amount, last4: "5555" });
  assert.equal(r.result, "matched");
  assert.equal(r.order.id, order.id);
  assert.equal(notes.review.length, 0);
  assert.equal(accounts.access(u, clock.t).plan.until, until);
  assert.equal(pay.deposits()[0].orderId, order.id);
  assert.equal(pay.events(order.id).filter((e) => e.event === "applied").length, 1);
});

test("family seats: invites past 7 days free their seat before a new link is made", () => {
  const { pay, accounts, user, clock } = setup();
  const o = user("owner");
  accounts.extendPlan(o, { plan: "family", days: 60, orderId: "f" }, clock.t);
  for (let i = 0; i < 4; i++) {
    user(`friend${i}`);
    pay.invite(o, `friend${i}`);
  }
  assert.throws(() => pay.familyLink(o), (e) => e.code === "family_full");
  clock.t += 8 * DAY;
  assert.match(pay.familyLink(o).code, /^MPF-/);
});

test("the shop API stays off when its key is the approve key", () => {
  const warned = [];
  const { pay } = setup({ shopKey: KEY, warn: warned });
  assert.equal(pay.summary().shop, false);
  const raw = Buffer.from(JSON.stringify({ ref: "s1", plan: "plus", months: 1 }));
  assert.throws(() => pay.shop("/pay/shop/codes", raw, lower(signBody(KEY, raw, pay.now()))), (e) => e.code === "not_configured");
  assert.match(warned.join("\n"), /PAY_SHOP_KEY is the same as PAY_APPROVE_KEY/);
});
