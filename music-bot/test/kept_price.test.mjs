// The price somebody pays stays theirs while their plan goes on; refunds put
// things back as they were; time is never lost or given twice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { Payments } from "../src/payments.js";
import { parsePrices } from "../src/pay_prices.js";

const DAY = 86_400_000;
const T0 = Date.parse("2027-02-01T08:00:00Z");

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kept-"));
  const clock = { t: T0 };
  const accounts = new AccountStore({ dir, now: () => clock.t });
  // Everybody here first buys at the launch price, which ends the next day.
  let prices = parsePrices({ launch: { start: "2027-01-01", end: "2027-02-02" }, newUser: { percent: 0 } });
  const file = join(dir, "pay", "payments.db");
  const pay = new Payments({ file, accounts, prices: () => prices, card: { number: "1111222233337890", holder: "Holder" }, now: () => clock.t, log: { warn() {}, error() {} } });
  let n = 0;
  const user = (name) => {
    const uid = (++n).toString(16).padStart(12, "a");
    accounts.signup({ username: name, password: "password1", uid });
    return uid;
  };
  const buy = (uid, plan = "plus", months = 1) => {
    const { order } = pay.createOrder(uid, { plan, months });
    pay.approve(order.id);
    return order;
  };
  const price = (uid, plan = "plus", months = 1) => pay.quote(uid, { plan, months }).price;
  const left = (uid) => { const u = accounts.access(uid, clock.t).plan.until; return u ? Math.round((Date.parse(u) - clock.t) / DAY) : null; };
  /** Days go by; the server's minute job runs. */
  const pass = (days) => { for (let i = 0; i < days; i++) { clock.t += DAY; pay.tick(); } };
  return { accounts, pay, clock, user, buy, price, left, pass, setPrices: (p) => (prices = parsePrices(p)) };
}

test("days for a friend move the end of the plan, and the kept price with it", () => {
  const { accounts, user, buy, price, pass, clock, left } = setup();
  const ann = user("ann");
  const { price: paid } = buy(ann);
  pass(10);
  accounts.extendPlan(ann, { plan: "gift", days: 14, orderId: "friend:x", source: "gift" }, clock.t);
  pass(30); // day 40 of 44
  assert.equal(left(ann), 4);
  assert.equal(price(ann), paid);
  pass(8); // past the 3 days of grace
  assert.ok(price(ann) > paid);
});

test("the same without the minute job in between (days given before this was kept)", () => {
  const { accounts, user, buy, price, clock } = setup();
  const ann = user("ann");
  const { price: paid } = buy(ann);
  clock.t += 10 * DAY;
  accounts.extendPlan(ann, { plan: "gift", days: 14, orderId: "friend:x", source: "gift" }, clock.t);
  clock.t += 30 * DAY;
  assert.equal(price(ann), paid);
});

test("a plan that ended and began again later doesn't bring the old price back", () => {
  const { accounts, user, buy, price, clock, pass } = setup();
  const ann = user("ann");
  const { price: paid } = buy(ann);
  pass(40);
  accounts.extendPlan(ann, { plan: "gift", days: 14, orderId: "friend:x", source: "gift" }, clock.t);
  assert.ok(price(ann) > paid);
});

test("time in a family: the frozen days keep the price, and leaving goes on with it", () => {
  const { accounts, pay, user, buy, price, pass, left, clock } = setup();
  const [ann, owner] = [user("ann"), user("owner")];
  const { price: paid } = buy(ann);
  accounts.extendPlan(owner, { plan: "family", days: 365, orderId: "f1" }, clock.t);
  accounts.joinFamily(owner, ann, clock.t);
  pass(60);
  pay.leave(ann);
  assert.equal(left(ann), 30);
  assert.equal(price(ann), paid);
  pass(32);
  assert.equal(price(ann), paid, "in its 3 days");
  pass(5);
  assert.ok(price(ann) > paid);
});

test("refunding a renewal leaves the price of the order before it", () => {
  const { pay, user, buy, price, pass, left } = setup();
  const ann = user("ann");
  const first = buy(ann);
  pass(20);
  const second = buy(ann);
  assert.equal(second.price, first.price);
  pay.refund(second.id);
  assert.equal(left(ann), 10);
  assert.equal(price(ann), first.price);
  pass(14);
  assert.ok(price(ann) > first.price, "and no longer than the plan that is left");
});

test("refunding the only order keeps no price; nor does one that had lapsed", () => {
  const { pay, user, buy, price, pass, accounts, clock } = setup();
  const ann = user("ann");
  const only = buy(ann);
  const ben = user("ben");
  const old = buy(ben);
  pass(1);
  assert.equal(price(ann), only.price);
  pay.refund(only.id);
  assert.ok(price(ann) > only.price);
  pass(60);
  const again = buy(ben);
  assert.ok(again.price > old.price);
  pay.refund(again.id);
  assert.ok(price(ben) > old.price);
  assert.equal(accounts.access(ben, clock.t).plan.id, "free");
});

test("a refunded Family gives the old plan back, with all its days", () => {
  const { pay, accounts, user, buy, left, clock } = setup();
  const [ann, ben] = [user("ann"), user("ben")];
  accounts.extendPlan(ann, { plan: "plus", days: 44, orderId: "w" }, clock.t);
  const fam = buy(ann, "family");
  assert.equal(accounts.access(ann, clock.t).plan.id, "family");
  accounts.joinFamily(ann, ben, clock.t);
  pay.refund(fam.id);
  assert.equal(accounts.access(ann, clock.t).plan.id, "plus");
  assert.equal(left(ann), 44);
  assert.equal(accounts.access(ben, clock.t).plan.id, "free");
  assert.equal(accounts.family(ann, clock.t), null);
});

test("a Family with another paid order behind it stays; when that is refunded too, the old plan is back", () => {
  const { pay, accounts, user, buy, left, clock } = setup();
  const ann = user("ann");
  accounts.extendPlan(ann, { plan: "gift", days: 40, orderId: "w" }, clock.t);
  const a = buy(ann, "family");
  const b = buy(ann, "family");
  accounts.extendPlan(ann, { plan: "gift", days: 10, orderId: "friend:y" }, clock.t);
  pay.refund(a.id);
  assert.equal(accounts.access(ann, clock.t).plan.id, "family");
  pay.refund(b.id);
  assert.equal(accounts.access(ann, clock.t).plan.id, "gift");
  assert.equal(left(ann), 50);
});

test("approved while in a family: the order says so, and its days come after leaving, once", () => {
  const { pay, accounts, user, clock, left, pass } = setup();
  const [ann, owner] = [user("ann"), user("owner")];
  const { order } = pay.createOrder(ann, { plan: "plus", months: 1 });
  accounts.extendPlan(owner, { plan: "family", days: 365, orderId: "f1" }, clock.t);
  accounts.joinFamily(owner, ann, clock.t);
  pay.approve(order.id);
  assert.equal(pay.me(ann).order.waitsFor, "family");
  pass(3);
  pay.leave(ann);
  pay.tick();
  pay.tick();
  assert.equal(left(ann), order.days);
  assert.equal(pay.me(ann).history[0].waitsFor, undefined);
});

test("Plus bought while a Family ran: refunding the Family leaves Plus, not gift days", () => {
  const { pay, accounts, user, buy, clock } = setup();
  const ann = user("ann");
  accounts.extendPlan(ann, { plan: "gift", days: 40, orderId: "w" }, clock.t);
  const fam = buy(ann, "family");
  buy(ann, "plus");
  pay.refund(fam.id);
  assert.equal(accounts.access(ann, clock.t).plan.id, "plus");
});
