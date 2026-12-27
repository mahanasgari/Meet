import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { forwardHeaders, isHomeOnlyPath, isReceiptUpload, proxyToHome } from "../src/home_routes.js";
import { parsePrices } from "../src/pay_prices.js";
import { MAX_RECEIPT, cleanRef, looksLikeCard, pictureInfo, refKey } from "../src/pay_receipts.js";
import { handlePay, handlePayAdmin } from "../src/pay_routes.js";
import { Payments, signBody } from "../src/payments.js";
import { TelegramBot, paymentText } from "../src/telegram_bot.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2027-02-01T08:00:00Z");
const KEY = "k".repeat(32);

/** A JPEG as far as its headers go; [seed] makes different pictures. */
function jpeg(seed = 1, { w = 800, h = 1600, size = 400 } = {}) {
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 1, 0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0]);
  return Buffer.concat([head, Buffer.alloc(size, seed)]);
}
function png(w = 800, h = 600) {
  const b = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12);
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}
function webp(w = 800, h = 600) {
  const b = Buffer.alloc(64);
  b.write("RIFF", 0);
  b.write("WEBPVP8X", 8);
  b.writeUIntLE(w - 1, 24, 3);
  b.writeUIntLE(h - 1, 27, 3);
  return b;
}

function setup({ approveKey = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rcpt-"));
  const accounts = new AccountStore({ dir });
  const clock = { t: T0 };
  const claims = [];
  const prices = parsePrices({ launch: { off: true }, newUser: { percent: 0 } });
  const pay = new Payments({
    file: join(dir, "pay", "payments.db"),
    accounts,
    prices,
    card: { number: "1111222233337890", holder: "Holder" },
    approveKey,
    now: () => clock.t,
    notify: { claim: (o) => claims.push(o) },
    log: { error() {}, warn() {} },
  });
  const user = (name, uid) => {
    accounts.signup({ username: name, password: "password1", uid });
    return uid;
  };
  const ada = user("ada", "aaaaaaaaaaaa");
  const bob = user("bob", "bbbbbbbbbbbb");
  const buy = (uid) => pay.createOrder(uid, { plan: "plus", months: 1 }).order;
  const files = () => readdirSync(join(dir, "pay-receipts"));
  return { pay, accounts, clock, claims, ada, bob, buy, files, dir };
}
const code = (c) => (e) => e.code === c;

test("pictures are told by their bytes; sizes, tracking numbers and card numbers", () => {
  assert.deepEqual(pictureInfo(jpeg()), { type: "image/jpeg", ext: "jpg", width: 800, height: 1600 });
  assert.equal(pictureInfo(png()).type, "image/png");
  assert.equal(pictureInfo(webp()).type, "image/webp");
  for (const bad of [Buffer.from("%PDF-1.7 ".repeat(20)), Buffer.from("<svg xmlns='x'><script/></svg>".repeat(4)), Buffer.from("GIF89a".repeat(20)), Buffer.from([0xff, 0xd8, 0xff]), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(200, 65)]), jpeg().subarray(0, 12), png(20_000, 20_000), png(1, 1), Buffer.alloc(0)]) {
    assert.equal(pictureInfo(bad), null);
  }
  assert.equal(cleanRef(" ۱۲۳-٤٥٦ <b>"), "123-456b");
  assert.equal(refKey("00-1234 56"), "123456");
  assert.equal(refKey("12"), null);
  assert.equal(looksLikeCard("4111 1111 1111 1111"), true);
  assert.equal(looksLikeCard("4111111111111112"), false);
  assert.equal(looksLikeCard("123456789012"), false);
});

test("a receipt makes the order wait: no expiry, amount kept, one file, private on disk", () => {
  const { pay, clock, claims, ada, buy, files, dir } = setup();
  const o = buy(ada);
  assert.equal(o.canUpload, true);
  const v = pay.uploadReceipt(ada, o.id, { data: jpeg(1), ref: "۱۲۳۴۵۶" });
  assert.equal(v.status, "claimed");
  assert.equal(v.claim.ref, "123456");
  assert.equal(v.receipt.status, "waiting");
  assert.equal(JSON.stringify(v).includes("r_"), false); // the picture's id is not for the listener
  assert.equal(claims.length, 1);
  assert.equal(files().length, 1);
  assert.equal(statSync(join(dir, "pay-receipts")).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, "pay-receipts", files()[0])).mode & 0o777, 0o600);
  // The same picture again (its answer got lost): nothing new.
  pay.uploadReceipt(ada, o.id, { data: jpeg(1), ref: "123456" });
  assert.equal(claims.length, 1);
  // Another one replaces it.
  const first = files()[0];
  pay.uploadReceipt(ada, o.id, { data: png() });
  assert.equal(files().length, 1);
  assert.notEqual(files()[0], first);
  assert.equal(claims.at(-1).receipt.uploads, 2);
  assert.equal(claims.at(-1).receipt.ref, "123456"); // what was typed before stays
  clock.t += 30 * DAY;
  pay.tick();
  assert.equal(pay.userOrder(ada, o.id).status, "claimed");
  assert.throws(() => pay.createOrder(ada, { plan: "plus", months: 3 }), code("pending_claim"));
  // Its amount is still taken: fill every other amount, the next buyer gets "busy".
  const ins = pay.db.prepare("INSERT INTO orders (id, uid, kind, plan, months, days, list_price, price, amount, extra, status, created_at, expires_at, updated_at) VALUES (?, 'x', 'card', 'plus', 1, 30, 1, 1, ?, 1, 'open', ?, ?, ?)");
  for (let x = 1; x < 1000; x++) if (o.price + x !== o.amount) ins.run(`o_${x}`, o.price + x, clock.t, clock.t + HOUR, clock.t);
  assert.throws(() => pay.createOrder("bbbbbbbbbbbb", { plan: "plus", months: 1 }), code("busy"));
});

test("a claim without a picture still expires after 72 h", () => {
  const { pay, clock, ada, buy } = setup();
  const o = buy(ada);
  pay.claim(ada, o.id, { last4: "1234" });
  clock.t += 73 * HOUR;
  assert.equal(pay.userOrder(ada, o.id).status, "expired");
  assert.equal(pay.userOrder(ada, o.id).canUpload, false);
});

test("wrong, oversized and foreign uploads change nothing", () => {
  const { pay, ada, bob, buy, files, claims } = setup();
  const o = buy(ada);
  assert.throws(() => pay.uploadReceipt(ada, o.id, { data: Buffer.from("not a picture".repeat(9)) }), code("bad_image"));
  assert.throws(() => pay.uploadReceipt(ada, o.id, { data: Buffer.alloc(0) }), code("bad_image"));
  assert.throws(() => pay.uploadReceipt(ada, o.id, { data: jpeg(1, { size: MAX_RECEIPT }) }), code("image_too_big"));
  assert.throws(() => pay.uploadReceipt(ada, o.id, { data: jpeg(), ref: "4111-1111-1111-1111" }), code("card_number"));
  assert.throws(() => pay.claim(ada, o.id, { ref: "4111111111111111" }), code("card_number"));
  assert.throws(() => pay.uploadReceipt(bob, o.id, { data: jpeg() }), code("not_found"));
  assert.throws(() => pay.checkReceipt(bob, o.id), code("not_found"));
  assert.equal(files().length, 0);
  assert.equal(claims.length, 0);
  assert.equal(pay.userOrder(ada, o.id).status, "open");
  for (let i = 0; i < 15; i++) pay.checkReceipt(ada, o.id);
  assert.throws(() => pay.checkReceipt(ada, o.id), code("slow_down"));
});

test("late: up to 2 h after the 30 minutes; the same for a cancelled one; never for a paid one", () => {
  const { pay, clock, ada, bob, buy } = setup();
  const o = buy(ada);
  clock.t += 90 * 60_000;
  assert.equal(pay.me(ada).order.canUpload, true);
  assert.equal(pay.uploadReceipt(ada, o.id, { data: jpeg() }).status, "claimed");
  const b = buy(bob);
  clock.t += 3 * HOUR;
  assert.throws(() => pay.uploadReceipt(bob, b.id, { data: jpeg(2) }), code("not_open"));
  const c = buy(bob);
  pay.cancel(bob, c.id);
  assert.equal(pay.me(bob).order.canUpload, true);
  assert.equal(pay.me(bob).order.card, undefined); // nothing to pay to any more
  assert.equal(pay.uploadReceipt(bob, c.id, { data: jpeg(2) }).status, "claimed");
  pay.approve(c.id);
  assert.throws(() => pay.approve(c.id, "telegram:Owner"), code("already_paid"));
  const d = buy(bob);
  pay.cancel(bob, d.id);
  clock.t += 3 * HOUR;
  assert.equal(pay.me(bob).order.id === d.id && pay.me(bob).order.canUpload, false);
  assert.throws(() => pay.uploadReceipt(bob, d.id, { data: jpeg(4) }), code("not_open"));
  pay.approve(o.id);
  assert.throws(() => pay.uploadReceipt(ada, o.id, { data: jpeg(3) }), code("not_open"));
});

test("a cancelled order the money arrived for: approved by hand for 2 days, once, days added once", () => {
  const { pay, accounts, clock, ada, bob, buy } = setup();
  const o = buy(ada);
  pay.cancel(ada, o.id);
  assert.equal(pay.listOrders().orders[0].canApprove, true);
  assert.equal(pay.approve(o.id).status, "paid");
  assert.throws(() => pay.approve(o.id), code("already_paid"));
  assert.equal(accounts.access(ada, clock.t).plan.until, new Date(T0 + 30 * DAY).toISOString());
  const p = buy(bob);
  pay.cancel(bob, p.id);
  clock.t += 2 * DAY + HOUR;
  assert.equal(pay.listOrders({ status: "cancelled" }).orders[0].canApprove, false);
  assert.throws(() => pay.approve(p.id), code("cancelled"));
});

test("a cancelled order that comes back keeps its price; a one-time code used since is flagged, and counted once per person", () => {
  const { pay, ada, bob, claims } = setup();
  pay.createCoupon({ code: "ONCE", percent: 50, maxUses: 1 });
  const a = pay.createOrder(ada, { plan: "plus", months: 1, coupon: "ONCE" }).order;
  pay.cancel(ada, a.id);
  // The code is free again while the order is dropped.
  const b = pay.createOrder(bob, { plan: "plus", months: 1, coupon: "ONCE" }).order;
  pay.approve(b.id);
  const back = pay.uploadReceipt(ada, a.id, { data: jpeg(1) });
  assert.deepEqual([back.status, back.price, back.amount], ["claimed", a.price, a.amount]);
  assert.deepEqual(claims.at(-1).warnings.map((w) => [w.kind, w.orders[0].id]), [["discount", b.id]]);
  assert.match(paymentText(claims.at(-1)), /discount was already used up/);
  pay.approve(a.id);
  assert.throws(() => pay.quote(ada, { plan: "plus", months: 1, coupon: "ONCE" }), code("coupon_used"));
  assert.equal(pay.listCoupons()[0].used, 2);
});

test("with another order open, a cancelled one can't take a receipt beside it", () => {
  const { pay, ada, buy } = setup();
  const a = buy(ada);
  const b = pay.createOrder(ada, { plan: "plus", months: 3 }).order; // replaces it
  assert.equal(pay.userOrder(ada, a.id).status, "cancelled");
  assert.throws(() => pay.uploadReceipt(ada, a.id, { data: jpeg() }), code("other_order"));
  pay.cancel(ada, b.id);
  assert.equal(pay.uploadReceipt(ada, a.id, { data: jpeg() }).status, "claimed");
});

test("approve applies once, from two places; refused when paid or refunded", () => {
  const { pay, accounts, clock, ada, buy } = setup();
  const o = buy(ada);
  pay.uploadReceipt(ada, o.id, { data: jpeg() });
  const rid = pay.waitingList()[0].receipt.id;
  assert.equal(pay.approve(o.id, "admin", { receipt: rid }).status, "paid");
  const until = accounts.access(ada, T0).plan.until;
  assert.equal(until, new Date(T0 + 30 * DAY).toISOString());
  assert.throws(() => pay.approve(o.id, "telegram:Owner", { receipt: rid }), code("already_paid"));
  assert.throws(() => pay.reject(o.id, "admin", "unclear"), code("already_paid"));
  assert.equal(accounts.access(ada, T0).plan.until, until);
  assert.equal(pay.events(o.id).filter((e) => e.event === "applied").length, 1);
  assert.equal(pay.waiting(), 0);
  pay.refund(o.id);
  assert.throws(() => pay.approve(o.id), code("refunded"));
  assert.equal(accounts.access(ada, T0).plan.id, "free");
  clock.t += 3 * DAY;
});

test("a decision about a picture that was replaced meanwhile is refused", () => {
  const { pay, ada, buy } = setup();
  const o = buy(ada);
  pay.uploadReceipt(ada, o.id, { data: jpeg(1) });
  const seen = pay.waitingList()[0].receipt.id;
  pay.uploadReceipt(ada, o.id, { data: jpeg(2) });
  assert.throws(() => pay.approve(o.id, "admin", { receipt: seen }), code("receipt_changed"));
  assert.throws(() => pay.reject(o.id, "admin", "unclear", { receipt: seen }), code("receipt_changed"));
  assert.equal(pay.receiptPicture(seen), null); // the replaced file is gone
  assert.equal(pay.userOrder(ada, o.id).status, "claimed");
});

test("reject needs a reason, the listener sees it for days and can send again", () => {
  const { pay, clock, ada, bob, buy } = setup();
  const o = buy(ada);
  pay.uploadReceipt(ada, o.id, { data: jpeg(1), ref: "777123" });
  assert.throws(() => pay.reject(o.id, "admin", "  "), code("need_reason"));
  pay.reject(o.id, "admin", "unclear");
  assert.throws(() => pay.reject(o.id, "admin", "unclear"), code("already_rejected"));
  clock.t += 3 * DAY;
  let mine = pay.me(ada).order;
  assert.deepEqual([mine.id, mine.status, mine.reason, mine.canUpload, mine.receipt.status], [o.id, "rejected", "unclear", true, "rejected"]);
  // With another order open, the old one can't come back to life beside it.
  const other = pay.createOrder(ada, { plan: "plus", months: 3 }).order;
  assert.throws(() => pay.uploadReceipt(ada, o.id, { data: jpeg(2) }), code("other_order"));
  pay.cancel(ada, other.id);
  assert.equal(pay.me(ada).order.id, o.id); // the dropped order doesn't hide it
  mine = pay.uploadReceipt(ada, o.id, { data: jpeg(1) });
  assert.deepEqual([mine.status, mine.reason, mine.claim.ref], ["claimed", null, "777123"]);
  const w = pay.waitingList()[0].warnings;
  assert.deepEqual(w.map((x) => [x.kind, x.orders[0].same]), [["picture", true]]);
  pay.reject(o.id, "admin", "not_received");
  clock.t += 8 * DAY;
  assert.equal(pay.userOrder(ada, o.id).canUpload, false);
  assert.throws(() => pay.uploadReceipt(ada, o.id, { data: jpeg(3) }), code("not_open"));
  assert.equal(pay.approve(o.id).status, "paid"); // the owner can still change their mind
  assert.ok(bob);
});

test("the same picture or tracking number on someone else's order is flagged", () => {
  const { pay, ada, bob, buy, claims } = setup();
  const a = buy(ada);
  pay.uploadReceipt(ada, a.id, { data: jpeg(5), ref: "0012-3456" });
  assert.deepEqual(claims[0].warnings, []);
  pay.approve(a.id);
  const b = buy(bob);
  pay.uploadReceipt(bob, b.id, { data: jpeg(5), ref: "123456" });
  const w = claims[1].warnings;
  assert.deepEqual(w.map((x) => [x.kind, x.orders[0].username, x.orders[0].status]), [["picture", "ada", "paid"], ["ref", "ada", "paid"]]);
  assert.match(paymentText(claims[1]), /Same picture used before.*@ada, paid/);
  assert.match(paymentText(claims[1]), /Same tracking number/);
  // Also against a claim without a picture.
  pay.approve(b.id);
  const c = buy(ada);
  pay.claim(ada, c.id, { ref: "998877" });
  const d = pay.createOrder(bob, { plan: "plus", months: 3 }).order;
  pay.uploadReceipt(bob, d.id, { data: jpeg(6), ref: "998877" });
  assert.deepEqual(claims.at(-1).warnings.map((x) => [x.kind, x.orders[0].id]), [["ref", c.id]]);
  assert.equal(claims.at(-1).earlier.paid, 1);
});

test("pictures go 90 days after the decision, never while waiting; stray files go", () => {
  const { pay, clock, ada, bob, buy, files, dir } = setup();
  const a = buy(ada);
  pay.uploadReceipt(ada, a.id, { data: jpeg(1) });
  const b = buy(bob);
  pay.uploadReceipt(bob, b.id, { data: jpeg(2) });
  pay.approve(a.id);
  clock.t += 89 * DAY;
  pay.tick();
  assert.equal(files().length, 2);
  clock.t += 2 * DAY;
  const stray = join(dir, "pay-receipts", `r_${"0".repeat(16)}.jpg`);
  writeFileSync(stray, "x");
  utimesSync(stray, 1, 1);
  pay.tick();
  assert.equal(existsSync(stray), false);
  assert.equal(files().length, 1); // bob's still waits
  const row = pay.listOrders({ status: "paid" }).orders[0];
  assert.deepEqual([row.receipt.hasPicture, row.receipt.status], [false, "approved"]);
  // The hash stays: the old picture is still recognised.
  pay.reject(b.id, "admin", "x");
  pay.uploadReceipt(bob, b.id, { data: jpeg(1) });
  assert.equal(pay.waitingList()[0].warnings[0].kind, "picture");
});

test("a deleted account's waiting receipt can't be approved, only rejected", () => {
  const { pay, accounts, ada, buy } = setup();
  const o = buy(ada);
  pay.uploadReceipt(ada, o.id, { data: jpeg() });
  const real = accounts.usernameOf.bind(accounts);
  accounts.usernameOf = (uid) => (uid === ada ? null : real(uid));
  assert.throws(() => pay.approve(o.id), code("no_account"));
  assert.equal(pay.reject(o.id, "admin", "not_received").status, "rejected");
});

test("the webhook stays off without its key; with it, a transfer approves an order that has a receipt", () => {
  const off = setup();
  const raw = Buffer.from(JSON.stringify({ id: "t1", amount: 1 }));
  assert.throws(() => off.pay.approveWebhook(raw, {}), code("not_configured"));
  assert.equal(off.pay.on, true);
  const { pay, ada, buy } = setup({ approveKey: KEY });
  const o = buy(ada);
  pay.uploadReceipt(ada, o.id, { data: jpeg() });
  const body = Buffer.from(JSON.stringify({ id: "t2", amount: o.amount }));
  const h = Object.fromEntries(Object.entries(signBody(KEY, body, T0)).map(([k, v]) => [k.toLowerCase(), v]));
  assert.equal(pay.approveWebhook(body, h).result, "matched");
  assert.equal(pay.listOrders({}).orders[0].receipt.status, "approved");
  assert.throws(() => pay.approve(o.id), code("already_paid"));
});

// ---------------------------------------------------------------- routes

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}
async function serve(t, s) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const auth = String(req.headers.authorization || "").replace(/^Bearer /, "");
    const log = { log() {}, error() {} };
    if (url.pathname.startsWith("/admin/api/pay/")) return handlePayAdmin({ req, res, url, payments: s.pay, sendJson, log });
    return handlePay({ req, res, url, payments: s.pay, ip: "1.2.3.4", sendJson, log, serverCaller: () => (auth === "srv" ? "srv" : null), authUser: () => (auth && auth !== "srv" ? auth : null) });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}
const post = async (url, body, headers = {}) => {
  const r = await fetch(url, { method: "POST", body, headers });
  return { status: r.status, body: await r.json() };
};

test("routes: upload, limits and owner only; the admin reads the picture; two approvals at once apply once", async (t) => {
  const s = setup();
  const base = await serve(t, s);
  const o = s.buy(s.ada);
  const at = `${base}/pay/orders/${o.id}/receipt`;
  const mine = { authorization: `Bearer ${s.ada}` };
  assert.equal((await post(at, jpeg())).status, 401);
  assert.equal((await post(at, jpeg(), { authorization: "Bearer srv" })).status, 403);
  assert.equal((await post(at, jpeg(), { authorization: `Bearer ${s.bob}` })).status, 404);
  assert.deepEqual(await post(at, "hello", { ...mine, "content-type": "image/jpeg" }), { status: 400, body: { error: "bad_image" } });
  assert.deepEqual(await post(at, jpeg(1, { size: MAX_RECEIPT }), mine), { status: 413, body: { error: "image_too_big" } });
  // No Content-Length: counted as it comes.
  const big = new ReadableStream({
    start(c) {
      for (let i = 0; i < 4; i++) c.enqueue(new Uint8Array(1_000_000));
      c.close();
    },
  });
  const r = await fetch(at, { method: "POST", body: big, duplex: "half", headers: mine });
  assert.equal(r.status, 413);
  await r.text();
  const ok = await post(at, jpeg(), { ...mine, "X-MP-Pay-Ref": "55512" });
  assert.deepEqual([ok.status, ok.body.order.status, ok.body.order.claim.ref], [200, "claimed", "55512"]);

  const wait = (await (await fetch(`${base}/admin/api/pay/waiting`)).json()).orders;
  assert.deepEqual([wait.length, wait[0].username, wait[0].amount], [1, "ada", o.amount]);
  const pic = await (await fetch(`${base}/admin/api/pay/receipt?id=${wait[0].receipt.id}`)).json();
  assert.deepEqual(Buffer.from(pic.data, "base64"), jpeg());
  assert.equal((await fetch(`${base}/admin/api/pay/receipt?id=../payments.db`)).status, 404);
  // The picture can't be read by the listeners' routes.
  assert.equal((await fetch(at, { headers: mine })).status, 404);
  assert.equal((await post(`${base}/admin/api/pay/orders/${o.id}/reject`, "{}")).body.error, "need_reason");
  const body = JSON.stringify({ receipt: wait[0].receipt.id });
  const both = await Promise.all([1, 2, 3].map(() => post(`${base}/admin/api/pay/orders/${o.id}/approve`, body)));
  assert.deepEqual(both.map((x) => x.status).sort(), [200, 409, 409]);
  assert.equal(s.accounts.access(s.ada, T0).plan.until, new Date(T0 + 30 * DAY).toISOString());
});

test("an upload that is decided while it comes in is refused", async (t) => {
  const s = setup();
  const base = await serve(t, s);
  const o = s.buy(s.ada);
  let push;
  const slow = new ReadableStream({ start: (c) => (push = c) });
  const data = jpeg();
  push.enqueue(data.subarray(0, 100));
  const sent = fetch(`${base}/pay/orders/${o.id}/receipt`, { method: "POST", body: slow, duplex: "half", headers: { authorization: `Bearer ${s.ada}` } });
  await new Promise((r) => setTimeout(r, 100));
  s.pay.approve(o.id);
  push.enqueue(data.subarray(100));
  push.close();
  const r = await sent;
  const j = await r.json();
  assert.deepEqual([r.status, j.error, j.order.status], [409, "not_open", "paid"]);
  assert.equal(s.files().length, 0);
});

test("mirrors pass the upload on, bytes and tracking number unchanged", async (t) => {
  const s = setup();
  const home = await serve(t, s);
  const o = s.buy(s.ada);
  const path = `/pay/orders/${o.id}/receipt`;
  assert.equal(isHomeOnlyPath(path) && isReceiptUpload(path), true);
  assert.equal(isReceiptUpload("/pay/orders"), false);
  assert.equal(forwardHeaders({ headers: { "x-mp-pay-ref": "9" } }, {})["x-mp-pay-ref"], "9");
  const mirror = http.createServer((req, res) => proxyToHome({ homeUrl: home, req, res, url: new URL(req.url, "http://x"), isMaster: false, ip: "1.1.1.1", bodyLimit: 8_000_000 }));
  await new Promise((r) => mirror.listen(0, "127.0.0.1", r));
  t.after(() => mirror.close());
  const base = `http://127.0.0.1:${mirror.address().port}`;
  const h = { authorization: `Bearer ${s.ada}`, "X-MP-Pay-Ref": "31337" };
  assert.equal((await post(base + path, jpeg(1, { size: MAX_RECEIPT }), h)).status, 413);
  assert.equal((await post(base + path, jpeg(9), h)).status, 200);
  const w = s.pay.waitingList()[0];
  assert.equal(w.receipt.ref, "31337");
  assert.deepEqual(s.pay.receiptPicture(w.receipt.id).data, jpeg(9));
});

// -------------------------------------------------------------- telegram

function bot(pay) {
  const calls = [];
  const b = new TelegramBot({ token: "x", dir: mkdtempSync(join(tmpdir(), "tg-")), dashboardUrl: "https://d/", commands: {}, chatIds: ["42"], payments: pay });
  b.call = async (method, body) => (calls.push({ method, ...body }), {});
  b.sendPicture = async (chat_id, pic, caption, extra) => (calls.push({ method: "sendPhoto", chat_id, pic, caption, ...extra }), {});
  const press = (data, from = 42) => b.handleCallback({ id: "1", data, from: { id: from, first_name: "Owner" }, message: { chat: { id: from, type: "private" }, message_id: 7, photo: [{}] } });
  return { b, calls, press };
}

test("telegram: the picture with buttons; approve once in both places; linked admin only", async () => {
  const s = setup();
  const { b, calls, press } = bot(s.pay);
  const o = s.buy(s.ada);
  s.pay.uploadReceipt(s.ada, o.id, { data: jpeg() });
  const view = s.pay.waitingList()[0];
  await b.notifyPayment(view);
  assert.equal(calls[0].method, "sendPhoto");
  assert.deepEqual(calls[0].pic.data, jpeg());
  assert.ok(calls[0].caption.length < 1024);
  const approve = calls[0].reply_markup.inline_keyboard[0][0].callback_data;
  assert.equal(approve, `pay:a:${o.id}:${view.receipt.id}`);
  assert.ok(approve.length <= 64);
  await press(approve, 7); // a stranger
  assert.equal(s.pay.userOrder(s.ada, o.id).status, "claimed");
  await press(approve);
  assert.match(calls.at(-1).caption, /Approved by Owner/);
  assert.equal(calls.at(-1).method, "editMessageCaption");
  await press(approve);
  assert.equal(calls.at(-2).text, "Already approved");
  assert.throws(() => s.pay.approve(o.id), code("already_paid"));
  assert.equal(s.accounts.access(s.ada, T0).plan.until, new Date(T0 + 30 * DAY).toISOString());
});

test("telegram: reject asks why, by button or in words; a replaced picture can't be decided", async () => {
  const s = setup();
  const { b, calls, press } = bot(s.pay);
  const o = s.buy(s.ada);
  s.pay.uploadReceipt(s.ada, o.id, { data: jpeg(1) });
  const first = `${o.id}:${s.pay.waitingList()[0].receipt.id}`;
  await press(`pay:r:${first}`);
  assert.equal(s.pay.userOrder(s.ada, o.id).status, "claimed"); // not yet
  const reasons = calls.at(-1).reply_markup.inline_keyboard;
  assert.ok(reasons.flat().every((x) => x.callback_data.length <= 64));
  s.pay.uploadReceipt(s.ada, o.id, { data: jpeg(2) });
  await press(reasons[0][0].callback_data);
  assert.match(calls.at(-2).text, /newer picture/);
  const second = `${o.id}:${s.pay.waitingList()[0].receipt.id}`;
  await press(`pay:2:${second}`);
  assert.equal(s.pay.userOrder(s.ada, o.id).reason, "unclear");
  assert.match(calls.at(-1).caption, /Rejected by Owner: The picture can't be read/);

  s.pay.uploadReceipt(s.ada, o.id, { data: jpeg(3) });
  const third = `${o.id}:${s.pay.waitingList()[0].receipt.id}`;
  await press(`pay:w:${third}`);
  const asked = calls.at(-1);
  assert.equal(asked.reply_markup.force_reply, true);
  const reply = (text, q = asked.text.replace(/<[^>]+>/g, "")) => b.handle({ chat: { id: 42, type: "private" }, from: { first_name: "Owner" }, text, reply_to_message: { from: { is_bot: true }, text: q } });
  await reply("The amount was 100 toman short");
  assert.equal(s.pay.userOrder(s.ada, o.id).reason, "The amount was 100 toman short");
  await reply("again");
  assert.match(calls.at(-1).text, /Already rejected/);
});

test("a paid order made after a cancelled one is what the payer sees; a receipt for the old one is flagged", () => {
  const { pay, ada, clock } = setup();
  const a = pay.createOrder(ada, { plan: "plus", months: 1 });
  const first = (a.order || a).id;
  clock.t += 60_000;
  pay.cancel(ada, first);
  assert.equal(pay.me(ada).order.id, first); // may have been paid: still takes a receipt
  const b = pay.createOrder(ada, { plan: "plus", months: 3 });
  const second = (b.order || b).id;
  clock.t += 5 * 60_000;
  pay.approve(second);
  assert.equal(pay.me(ada).order.id, second);
  assert.equal(pay.me(ada).order.status, "paid");
  pay.uploadReceipt(ada, first, { data: jpeg(9) });
  const seen = pay.listOrders({}).orders.find((o) => o.id === first);
  assert.deepEqual(seen.warnings.find((w) => w.kind === "paid").orders.map((o) => o.id), [second]);
  assert.match(paymentText(seen), /paid another order since/);
});
