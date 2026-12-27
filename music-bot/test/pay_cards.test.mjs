import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { AccountStore } from "../src/accounts.js";
import { Payments } from "../src/payments.js";
import { handlePayAdmin } from "../src/pay_routes.js";
import { parsePrices } from "../src/pay_prices.js";

// Made up, with a right check digit.
const A = "1111222233334444";
const B = "5555666677778884";
const good = (n) => {
  for (let d = 0; d < 10; d++) {
    const x = n.slice(0, 15) + d;
    let sum = 0;
    [...x].reverse().forEach((c, i) => (sum += i % 2 ? (c * 2 > 9 ? c * 2 - 9 : c * 2) : +c));
    if (sum % 10 === 0) return x;
  }
};
const [CA, CB] = [good(A), good(B)];

function setup(card = {}) {
  const dir = mkdtempSync(join(tmpdir(), "paycards-"));
  const accounts = new AccountStore({ dir });
  const prices = parsePrices({ launch: { off: true }, newUser: { percent: 0 } });
  const notes = [];
  const open = (c = card) => new Payments({ file: join(dir, "pay", "payments.db"), accounts, prices: () => prices, card: c, notify: { review: (t) => notes.push(t) } });
  let n = 0;
  const user = (name) => {
    const uid = (++n).toString(16).padStart(12, "a");
    accounts.signup({ username: name, password: "password1", uid });
    return uid;
  };
  return { pay: open(), open, user, notes };
}
const shown = (o) => o.card.number.replace(/-/g, "");
const code = (c) => (e) => e.code === c;

test("cards: the first one turns payments on; a wrong number, no name or a repeat is refused", () => {
  const { pay, notes } = setup();
  assert.equal(pay.on, false);
  assert.throws(() => pay.addCard({ number: "1234", holder: "X" }), code("bad_card"));
  assert.throws(() => pay.addCard({ number: CA.slice(0, 15) + ((+CA[15] + 1) % 10), holder: "X" }), code("bad_card"));
  assert.throws(() => pay.addCard({ number: "0".repeat(16), holder: "X" }), code("bad_card"));
  assert.throws(() => pay.addCard({ number: CA, holder: " " }), code("need_holder"));
  const persian = CA.replace(/\d/g, (d) => String.fromCharCode(0x06f0 + +d)).replace(/(.{4})(?=.)/g, "$1 ");
  const [c] = pay.addCard({ number: persian, holder: " Sara\n A " });
  assert.deepEqual([c.last4, c.holder, c.active, pay.on], [CA.slice(-4), "Sara A", true, true]);
  assert.ok(pay.wentLive);
  assert.throws(() => pay.addCard({ number: CA, holder: "Again" }), code("card_exists"));
  assert.ok(!JSON.stringify([notes, pay.summary()]).includes(CA));
  assert.ok(notes[0].includes(CA.slice(-4)));
});

test("cards: switching changes new orders only; open ones keep theirs, also when it is removed", () => {
  const { pay, user, open } = setup();
  const [u1, u2] = [user("one"), user("two")];
  pay.addCard({ number: CA, holder: "Ali" });
  const first = pay.createOrder(u1, { plan: "plus", months: 1 }).order;
  const cards = pay.addCard({ number: CB, holder: "Bita", use: true });
  assert.deepEqual(cards.map((c) => [c.last4, c.active, c.liveOrders]), [[CB.slice(-4), true, 0], [CA.slice(-4), false, 1]]);
  const second = pay.createOrder(u2, { plan: "plus", months: 1 }).order;
  assert.equal(shown(second), CB);
  assert.equal(shown(pay.userOrder(u1, first.id)), CA);
  assert.equal(shown(pay.createOrder(u1, { plan: "plus", months: 1 }).order), CA); // the same order again
  pay.removeCard(cards[1].id);
  assert.equal(pay.userOrder(u1, first.id).card.holder, "Ali");
  pay.claim(u1, first.id, { ref: "123456" });
  const seen = pay.waitingList()[0];
  assert.equal(seen.toCard, CA.slice(-4));
  assert.equal(seen.card, undefined);
  assert.equal(shown(open().userOrder(u2, second.id)), CB); // after a restart
});

test("cards: the one in use can't be removed while others exist; removing the last turns payments off", () => {
  const { pay, user } = setup();
  const a = pay.addCard({ number: CA, holder: "Ali" })[0].id;
  const b = pay.addCard({ number: CB, holder: "Bita" }).find((c) => !c.active).id;
  assert.throws(() => pay.removeCard(a), code("card_in_use"));
  assert.equal(pay.useCard(b)[0].id, b);
  pay.removeCard(a);
  assert.throws(() => pay.useCard(a), code("not_found"));
  assert.deepEqual(pay.removeCard(b), []);
  assert.equal(pay.on, false);
  assert.throws(() => pay.createOrder(user("one"), { plan: "plus", months: 1 }), code("payments_off"));
  const back = pay.addCard({ number: CA, holder: "Ali B" });
  assert.deepEqual([back.length, back[0].id, back[0].holder, pay.on], [1, a, "Ali B", true]);
});

test("cards: the server setting is only the first card and never comes back over the dashboard's", () => {
  const { pay, open } = setup({ number: CA, holder: "Env" });
  assert.equal(pay.listCards()[0].holder, "Env");
  pay.addCard({ number: CB, holder: "Bita", use: true });
  const again = open();
  assert.deepEqual([again.card.number, again.listCards().length], [CB, 2]);
});

test("cards: orders from before this version get the column and show the card in use", () => {
  const { pay, user, open } = setup({ number: CA, holder: "Env" });
  const u = user("one");
  const o = pay.createOrder(u, { plan: "plus", months: 1 }).order;
  pay.db.exec("ALTER TABLE orders DROP COLUMN card_id");
  assert.equal(shown(open().userOrder(u, o.id)), CA);
});

test("cards: the dashboard's calls answer last 4 digits only", async () => {
  const { pay } = setup();
  const call = async (path, body) => {
    const out = {};
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: "POST", headers: {} });
    await handlePayAdmin({ req, res: {}, url: new URL(`http://x/admin/api/pay${path}`), payments: pay, sendJson: (_r, status, b) => Object.assign(out, { status, body: b }), log: {} });
    return out;
  };
  const added = await call("/cards", { number: CA, holder: "Ali", label: "main", use: true });
  assert.equal(added.status, 200);
  assert.ok(!JSON.stringify(added.body).includes(CA));
  const { id } = added.body.cards[0];
  assert.equal((await call(`/cards/${id}/edit`, { holder: "Ali R", label: "" })).body.cards[0].holder, "Ali R");
  assert.equal((await call("/cards", { number: "12", holder: "x" })).body.error, "bad_card");
  assert.equal((await call("/cards/99/use", {})).status, 404);
  assert.deepEqual((await call(`/cards/${id}/remove`, {})).body.cards, []);
});
