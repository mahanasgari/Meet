// The new member discount: the account's first two payments (newUser.payments),
// then the normal price. What it paid without that discount is still kept.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { Payments, signBody } from "../src/payments.js";
import { parsePrices, quote } from "../src/pay_prices.js";
import { paymentText } from "../src/telegram_bot.js";

const DAY = 86_400_000;
const T0 = Date.parse("2027-02-01T08:00:00Z");
const SHOP = "shop-key-for-tests-0123456789";
const NO_LAUNCH = { launch: { off: true } };
const LAUNCH = { launch: { start: "2027-01-15", end: "2027-03-20" } };

function setup(config = NO_LAUNCH) {
  const dir = mkdtempSync(join(tmpdir(), "newm-"));
  const clock = { t: T0 };
  const accounts = new AccountStore({ dir, now: () => clock.t });
  let prices = parsePrices(config);
  const pay = new Payments({ file: join(dir, "pay", "payments.db"), accounts, prices: () => prices, card: { number: "1111222233337890", holder: "Holder" }, shopKey: SHOP, now: () => clock.t, log: { warn() {}, error() {} } });
  let n = 0;
  const user = (name) => {
    const uid = (++n).toString(16).padStart(12, "a");
    accounts.signup({ username: name, password: "password1", uid });
    return uid;
  };
  const order = (uid, plan = "plus", months = 1, coupon = null) => pay.createOrder(uid, { plan, months, coupon }).order;
  const buy = (uid, plan, months, coupon) => {
    const o = order(uid, plan, months, coupon);
    pay.approve(o.id);
    return o;
  };
  const q = (uid, plan = "plus", months = 1) => pay.quote(uid, { plan, months });
  const pass = (days) => { for (let i = 0; i < days; i++) { clock.t += DAY; pay.tick(); } };
  return { accounts, pay, clock, user, order, buy, q, pass, setPrices: (p) => (prices = parsePrices(p)) };
}

/** A JPEG as far as its headers go; [seed] makes different pictures. */
const jpeg = (seed) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 1, 0xff, 0xc0, 0, 11, 8, 6, 64, 3, 32, 1, 1, 0x11, 0]), Buffer.alloc(400, seed)]);

/** Three payments in time, a month apart: what each cost. */
function three(s, uid, plan, months) {
  const out = [];
  for (let i = 0; i < 3; i++) {
    const o = s.buy(uid, plan, months);
    out.push([o.price, o.discount?.kind ?? null]);
    s.pass(29);
  }
  return out;
}

test("the number of payments is a setting; nonsense is the default", () => {
  assert.equal(parsePrices({}).newUser.payments, 2);
  assert.equal(parsePrices({ newUser: { payments: 1 } }).newUser.payments, 1);
  assert.equal(parsePrices({ newUser: { payments: 3 } }).newUser.payments, 3);
  for (const bad of [0, -1, 1.5, "3", "x", null, true, [], {}, NaN, 250_000]) assert.equal(parsePrices({ newUser: { payments: bad } }).newUser.payments, 2, String(bad));
  assert.equal(parsePrices({ newUser: { payments: 0 } }).newUser.percent, 40);
});

test("40% off payments 1 and 2, the normal price from the third, renewing in time or not", () => {
  const s = setup();
  assert.deepEqual(three(s, s.user("ann")), [[150_000, "new_user"], [150_000, "new_user"], [250_000, null]]);
  const ben = s.user("ben");
  s.buy(ben);
  s.pass(90);
  assert.equal(s.buy(ben).price, 150_000);
  s.pass(90);
  assert.equal(s.q(ben).price, 250_000);
});

test("the price says which payment it is and what comes after", () => {
  const s = setup();
  const ann = s.user("ann");
  assert.deepEqual(s.q(ann).discount, { kind: "new_user", percent: 40, payment: 1, payments: 2, then: 250_000 });
  const o = s.buy(ann);
  assert.deepEqual(o.discount, { kind: "new_user", percent: 40, payment: 1, payments: 2, then: 250_000 });
  assert.deepEqual(s.q(ann, "plus", 12).discount, { kind: "new_user", percent: 40, payment: 2, payments: 2, then: 2_090_000 });
  const listed = s.pay.priceList(ann).plans[1].options[0];
  assert.deepEqual([listed.price, listed.discount.then], [300_000, 500_000]);
});

test("the launch price wins and is kept, as before", () => {
  const s = setup(LAUNCH);
  assert.deepEqual(three(s, s.user("ann")), [[149_000, "launch"], [149_000, "launch"], [149_000, "loyalty"]]);
  // Joined at the launch price, lapsed: the second payment has the discount, the third not.
  const t = setup(LAUNCH);
  const ben = t.user("ben");
  assert.equal(t.buy(ben).price, 149_000);
  t.pass(60);
  assert.equal(t.buy(ben).price, 150_000);
  t.pass(29);
  assert.equal(t.q(ben).price, 250_000);
});

test("a bigger new member discount doesn't cost anyone the launch price they'd have kept", () => {
  const s = setup({ ...LAUNCH, newUser: { percent: 50 } });
  const ann = s.user("ann");
  // With kept prices off, only the list price is promised.
  s.setPrices({ ...LAUNCH, newUser: { percent: 50 }, loyalty: { on: false } });
  assert.equal(s.q(ann).discount.then, 250_000);
  s.setPrices({ ...LAUNCH, newUser: { percent: 50 } });
  assert.equal(s.q(ann).discount.then, 149_000);
  assert.deepEqual(three(s, ann), [[125_000, "new_user"], [125_000, "new_user"], [149_000, "loyalty"]]);
});

test("a rise of the list price: the normal price at the last payment is kept", () => {
  const s = setup();
  const ann = s.user("ann");
  s.buy(ann);
  s.pass(29);
  s.buy(ann);
  s.setPrices({ ...NO_LAUNCH, plans: { plus: { periods: { 1: { list: 300_000 } } } } });
  s.pass(29);
  assert.equal(s.q(ann).price, 250_000);
  s.pass(10);
  assert.equal(s.q(ann).price, 300_000);
});

test("payments count over Plus and Family; several months are one payment", () => {
  const s = setup();
  const ann = s.user("ann");
  assert.equal(s.buy(ann, "plus", 12).price, 1_254_000);
  assert.equal(s.buy(ann, "family", 1).price, 300_000);
  assert.equal(s.q(ann, "family", 1).price, 500_000);
  assert.equal(s.q(ann, "plus", 12).price, 2_090_000);
  assert.equal(s.q(ann, "plus", 3).price, 690_000);
});

test("only paid orders count: not waiting, expired, cancelled or rejected ones", () => {
  const s = setup();
  const ann = s.user("ann");
  s.pay.cancel(ann, s.order(ann).id);
  s.order(ann);
  s.pass(1); // expired
  const o = s.order(ann);
  s.pay.claim(ann, o.id, { last4: "1234" });
  assert.equal(s.q(ann).discount.payment, 1);
  s.pay.reject(o.id, "admin", "no money");
  assert.equal(s.q(ann).discount.payment, 1);
  s.buy(ann);
  assert.equal(s.q(ann).discount.payment, 2);
});

test("a refunded payment stays counted, and brings no old price back", () => {
  const s = setup();
  const ann = s.user("ann");
  s.pay.refund(s.buy(ann).id);
  assert.equal(s.q(ann).discount.payment, 2);
  const second = s.buy(ann);
  assert.equal(second.price, 150_000);
  s.pay.refund(second.id);
  assert.equal(s.q(ann).price, 250_000);
  // The first still runs, the renewal is refunded: no discounted price from it.
  const ben = s.user("ben");
  s.buy(ben);
  s.pass(20);
  s.pay.refund(s.buy(ben).id);
  assert.equal(s.q(ben).price, 250_000);
});

test("shop sales count, gift codes don't", () => {
  const s = setup();
  const ann = s.user("ann");
  s.pay.redeem(ann, s.pay.createGiftCodes({ plan: "plus", days: 30, count: 1 }).codes[0]);
  assert.equal(s.q(ann).discount.payment, 1);
  const raw = Buffer.from(JSON.stringify({ ref: "s1", plan: "plus", months: 1, username: "ann" }));
  const headers = Object.fromEntries(Object.entries(signBody(SHOP, raw, T0)).map(([k, v]) => [k.toLowerCase(), v]));
  s.pay.shop("/pay/shop/grant", raw, headers);
  assert.equal(s.q(ann).discount.payment, 2);
  s.buy(ann);
  assert.equal(s.q(ann).price, 250_000);
});

test("a closed order that comes back keeps its price; the admin is told once both were used", () => {
  const s = setup();
  const ann = s.user("ann");
  const a = s.order(ann);
  s.buy(ann, "plus", 3); // cancels a
  // One used: a is the second payment, as it should be.
  assert.ok(!s.pay.adminView(s.pay.db.prepare("SELECT * FROM orders WHERE id = ?").get(a.id)).warnings);
  s.pay.uploadReceipt(ann, a.id, { data: jpeg(1) });
  assert.ok(!s.pay.waitingList()[0].warnings.some((w) => w.kind === "discount"));
  s.pay.approve(a.id);
  assert.equal(s.q(ann).price, 250_000);

  const ben = s.user("ben");
  const b = s.order(ben);
  s.buy(ben, "plus", 3);
  s.buy(ben, "plus", 3);
  s.pay.uploadReceipt(ben, b.id, { data: jpeg(2) });
  const w = s.pay.waitingList()[0];
  assert.equal(w.price, 150_000);
  assert.equal(w.warnings.find((x) => x.kind === "discount").orders.length, 2);
  assert.match(paymentText(w), /discount was already used up/);
  s.pay.approve(b.id);
  assert.equal(s.q(ben).price, 250_000);
});

test("orders paid before two payments counted: they count, and their price isn't kept on", () => {
  const s = setup();
  const old = (uid, times) => {
    for (let i = 0; i < times; i++) {
      const o = s.buy(uid);
      // As it was written then: the first with the discount, the next with the price kept.
      s.pay.db.prepare("UPDATE orders SET price = 150000, discount = ? WHERE id = ?").run(JSON.stringify(i ? { kind: "loyalty" } : { kind: "new_user", percent: 40 }), o.id);
      s.pay.db.prepare("UPDATE price_locks SET price = 150000 WHERE uid = ?").run(uid);
      s.pass(29);
    }
  };
  const [ann, ben, cy] = [s.user("ann"), s.user("ben"), s.user("cyd")];
  old(ann, 1);
  assert.deepEqual([s.q(ann).price, s.q(ann).discount.kind, s.q(ann).discount.then], [150_000, "new_user", 250_000]);
  old(ben, 2);
  assert.equal(s.q(ben).price, 250_000);
  // A kept launch price from then stays.
  const o = s.buy(cy);
  s.pay.db.prepare("UPDATE orders SET price = 149000, discount = ? WHERE id = ?").run(JSON.stringify({ kind: "launch" }), o.id);
  s.pay.db.prepare("UPDATE price_locks SET price = 149000 WHERE uid = ?").run(cy);
  s.pass(29);
  const second = s.buy(cy);
  assert.deepEqual([second.price, second.discount.kind], [149_000, "loyalty"]);
  s.pass(29);
  assert.equal(s.q(cy).price, 149_000);
});

test("a new account after a deleted one starts at one; the old one's payments stay its own", () => {
  const s = setup();
  const ann = s.user("ann");
  s.buy(ann);
  s.buy(ann);
  s.accounts.remove(ann);
  assert.equal(s.q(s.user("ann")).discount.payment, 1);
});

test("one payment, or none: the setting decides", () => {
  const s = setup({ ...NO_LAUNCH, newUser: { payments: 1 } });
  assert.deepEqual(three(s, s.user("ann")), [[150_000, "new_user"], [250_000, null], [250_000, null]]);
  s.setPrices({ ...NO_LAUNCH, newUser: { percent: 0 } });
  assert.equal(s.q(s.user("ben")).price, 250_000);
});

test("quote: no discount is shown when the normal price is as low", () => {
  const p = parsePrices(NO_LAUNCH);
  const lock = { price: 150_000, until: T0 };
  assert.equal(quote(p, "plus", 1, { now: T0, paidOrders: 1, lock }).discount.kind, "loyalty");
  assert.equal(quote(p, "plus", 1, { now: T0 }).discount, null); // nobody in particular
});
