import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { Payments, signBody } from "../src/payments.js";
import { parsePrices } from "../src/pay_prices.js";
import { handlePay, handlePayAdmin } from "../src/pay_routes.js";
import { TelegramBot, paymentText } from "../src/telegram_bot.js";

const KEY = "k".repeat(32);
const ADMIN = "admin-token";

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(payload);
}

async function start({ ip = "1.2.3.4" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "payr-"));
  const accounts = new AccountStore({ dir });
  accounts.signup({ username: "ada", password: "password1", uid: "aaaaaaaaaaaa" });
  accounts.signup({ username: "bob", password: "password1", uid: "bbbbbbbbbbbb" });
  const prices = parsePrices({ launch: { start: "2020-01-01", end: "2099-01-01" }, newUser: { percent: 0 } });
  const payments = new Payments({ file: join(dir, "pay", "payments.db"), accounts, prices: () => prices, card: { number: "1111222233337890", holder: "Holder" }, approveKey: KEY });
  // Test tokens: "u:<uid>" is that listener; anything else is refused.
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const auth = String(req.headers.authorization || "").replace(/^Bearer /, "");
    if (url.pathname.startsWith("/admin/api/pay/")) {
      if (auth !== ADMIN) return sendJson(res, 401, { error: "unauthorized" });
      return handlePayAdmin({ req, res, url, payments, sendJson, log: { log() {}, error() {} } });
    }
    return handlePay({
      req,
      res,
      url,
      payments,
      ip,
      sendJson,
      log: { error() {} },
      // "s:<uid>": a server key that may say X-MP-User, speaking for <uid>.
      serverCaller: () => (auth.startsWith("s:") ? "peer" : null),
      authUser: () => {
        if (auth.startsWith("u:") || auth.startsWith("s:")) return auth.slice(2);
        if (auth === ADMIN) return null; // a server key without a listener
        sendJson(res, 401, { error: "unauthorized" });
        return false;
      },
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { token = "u:aaaaaaaaaaaa", body, headers = {} } = {}) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
    return { status: r.status, body: await r.json(), headers: r.headers };
  };
  return { server, call, payments, accounts };
}

test("routes: sign-in needed; prices; order → claim → approve webhook → plan on /pay/me", async (t) => {
  const { server, call, accounts } = await start();
  t.after(() => server.close());
  assert.equal((await call("GET", "/pay/prices", { token: "nope" })).status, 401);
  assert.equal((await call("GET", "/pay/prices", { token: ADMIN })).body.error, "sign_in");
  const prices = (await call("GET", "/pay/prices")).body;
  assert.equal(prices.on, true);
  const plus1 = prices.plans[0].options[0];
  assert.deepEqual([plus1.list, plus1.price, plus1.discount.kind], [250_000, 149_000, "launch"]);
  assert.ok(prices.launch.until);
  assert.equal((await call("POST", "/pay/orders", { body: "{bad" })).body.error, "invalid_json");
  assert.equal((await call("POST", "/pay/orders", { body: { plan: "plus", months: 7 } })).body.error, "bad_plan");
  const made = await call("POST", "/pay/orders", { body: { plan: "plus", months: 1 } });
  assert.equal(made.status, 201);
  const o = made.body.order;
  assert.equal(o.card.number, "1111-2222-3333-7890");
  assert.equal((await call("GET", `/pay/orders/${o.id}`, { token: "u:bbbbbbbbbbbb" })).status, 404); // someone else's
  const claimed = await call("POST", `/pay/orders/${o.id}/claim`, { body: { last4: "1234" } });
  assert.equal(claimed.body.order.status, "claimed");
  // The owner's approver, signed.
  const raw = JSON.stringify({ id: "bank-1", amount: o.amount, last4: "1234" });
  assert.equal((await call("POST", "/pay/approve", { token: "", body: raw })).status, 401);
  const ok = await call("POST", "/pay/approve", { token: "", body: raw, headers: signBody(KEY, Buffer.from(raw)) });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.result, "matched");
  assert.equal((await call("GET", `/pay/orders/${o.id}`)).body.order.status, "paid");
  const me = (await call("GET", "/pay/me")).body;
  assert.equal(me.plan.id, "plus");
  assert.equal(me.history.length, 1);
  assert.equal(accounts.access("aaaaaaaaaaaa").plan.id, "plus");
  assert.equal((await call("GET", "/pay/approve", { token: "" })).status, 405);
});

test("routes: quote with a coupon, redeem, family, admin pages", async (t) => {
  const { server, call } = await start();
  t.after(() => server.close());
  assert.equal((await call("POST", "/admin/api/pay/coupons", { token: "u:aaaaaaaaaaaa", body: {} })).status, 401);
  const cp = await call("POST", "/admin/api/pay/coupons", { token: ADMIN, body: { code: "HALF", percent: 50 } });
  assert.equal(cp.body.coupon.code, "HALF");
  const q = await call("POST", "/pay/quote", { body: { plan: "plus", months: 3, coupon: "half" } });
  assert.equal(q.body.price, 345_000);
  assert.equal(q.body.discount.kind, "code");
  assert.equal((await call("POST", "/pay/quote", { body: { plan: "plus", months: 3, coupon: "zzz" } })).body.error, "bad_coupon");
  const codes = await call("POST", "/admin/api/pay/codes", { token: ADMIN, body: { plan: "family", days: 30, count: 1 } });
  const code = codes.body.codes[0];
  const r = await call("POST", "/pay/redeem", { body: { code } });
  assert.equal(r.body.plan.id, "family");
  assert.equal((await call("POST", "/pay/redeem", { token: "u:bbbbbbbbbbbb", body: { code } })).status, 409);
  const inv = await call("POST", "/pay/family/invite", { body: { username: "bob" } });
  assert.equal(inv.body.invite.username, "bob");
  const bobView = (await call("GET", "/pay/family", { token: "u:bbbbbbbbbbbb" })).body;
  assert.equal(bobView.invites.length, 1);
  const joined = await call("POST", "/pay/family/accept", { token: "u:bbbbbbbbbbbb", body: { id: bobView.invites[0].id } });
  assert.equal(joined.body.family.role, "member");
  assert.equal((await call("POST", "/pay/family/leave", { token: "u:bbbbbbbbbbbb" })).body.family, null);
  // Admin views.
  const sum = (await call("GET", "/admin/api/pay/summary", { token: ADMIN })).body;
  assert.equal(sum.on, true);
  assert.equal(sum.card.last4, "7890");
  assert.equal(JSON.stringify(sum).includes("1111222233337890"), false); // the whole card never shown
  assert.ok(Array.isArray((await call("GET", "/admin/api/pay/codes", { token: ADMIN })).body.codes));
  assert.ok(Array.isArray((await call("GET", "/admin/api/pay/orders", { token: ADMIN })).body.orders));
  assert.equal((await call("POST", "/admin/api/pay/grant-testers", { token: ADMIN, body: { days: 90 } })).status, 200);
  assert.equal((await call("POST", "/admin/api/pay/grant-testers", { token: ADMIN, body: { days: 90 } })).body.error, "already_done");
});

test("routes: admin approve, reject, refund; double approve is a no-op", async (t) => {
  const { server, call, accounts } = await start();
  t.after(() => server.close());
  const o = (await call("POST", "/pay/orders", { body: { plan: "plus", months: 1 } })).body.order;
  const a1 = await call("POST", `/admin/api/pay/orders/${o.id}/approve`, { token: ADMIN });
  assert.equal(a1.body.order.status, "paid");
  const until = accounts.access("aaaaaaaaaaaa").plan.until;
  await call("POST", `/admin/api/pay/orders/${o.id}/approve`, { token: ADMIN });
  assert.equal(accounts.access("aaaaaaaaaaaa").plan.until, until);
  const ev = (await call("GET", `/admin/api/pay/events?order=${o.id}`, { token: ADMIN })).body.events;
  assert.equal(ev.filter((e) => e.event === "applied").length, 1);
  assert.equal((await call("POST", `/admin/api/pay/orders/${o.id}/reject`, { token: ADMIN })).status, 409);
  assert.equal((await call("POST", `/admin/api/pay/orders/${o.id}/refund`, { token: ADMIN, body: { note: "asked" } })).body.order.status, "refunded");
  assert.equal(accounts.access("aaaaaaaaaaaa").plan.id, "free");
});

test("telegram: payment message and Approve button (linked admin only)", async () => {
  const sent = [];
  const decided = [];
  const bot = new TelegramBot({ token: "x", dir: mkdtempSync(join(tmpdir(), "tg-")), dashboardUrl: "https://d/", commands: {}, chatIds: ["42"] });
  bot.call = async (method, body) => {
    sent.push({ method, body });
    return {};
  };
  const order = { id: "o_0123456789abcdef", plan: "plus", months: 3, amount: 379_123, username: "ada", claim: { last4: "1234", ref: "99" }, discount: { kind: "launch" } };
  bot.payments = {
    approve: (id, who) => (decided.push(["a", id, who]), { ...order, status: "paid" }),
    reject: (id, who) => (decided.push(["r", id, who]), { ...order, status: "rejected" }),
  };
  assert.match(paymentText(order), /379,123 T/);
  assert.match(paymentText(order), /…1234/);
  await bot.notifyPayment(order, "claim");
  assert.equal(sent[0].body.reply_markup.inline_keyboard[0][0].callback_data, `pay:a:${order.id}`);
  // Someone else's chat: ignored.
  await bot.handleCallback({ id: "1", data: `pay:a:${order.id}`, from: { id: 7 }, message: { chat: { id: 7, type: "private" }, message_id: 1 } });
  assert.equal(decided.length, 0);
  await bot.handleCallback({ id: "2", data: `pay:a:${order.id}`, from: { id: 42, first_name: "Owner" }, message: { chat: { id: 42, type: "private" }, message_id: 1 } });
  assert.deepEqual(decided[0], ["a", order.id, "telegram:Owner"]);
  assert.match(sent.at(-1).body.text, /Approved by Owner/);
});

test("routes: a server key never acts as a listener on /pay; answers are not cached", async () => {
  const { server, call } = await start();
  try {
    for (const [m, p, body] of [["GET", "/pay/me"], ["GET", "/pay/prices"], ["POST", "/pay/orders", { plan: "plus", months: 1 }], ["POST", "/pay/redeem", { code: "MP-AAAA-BBBB-CCCC" }], ["POST", "/pay/family/leave", {}]]) {
      const r = await call(m, p, { token: "s:aaaaaaaaaaaa", body });
      assert.equal(r.status, 403, p);
      assert.equal(r.body.error, "listener_only");
    }
    const me = await call("GET", "/pay/me");
    assert.equal(me.status, 200);
    assert.equal(me.headers.get("cache-control"), "no-store");
    const o = await call("POST", "/pay/orders", { body: { plan: "plus", months: 1 } });
    assert.equal(o.status, 201);
    assert.equal(o.headers.get("cache-control"), "no-store");
    // The webhook takes no bearer key at all: a server key without the signature is refused.
    const w = await call("POST", "/pay/approve", { token: "s:aaaaaaaaaaaa", body: { id: "x", amount: o.body.order.amount } });
    assert.equal(w.status, 401);
  } finally {
    server.close();
  }
});

test("orders keep a readable address or nothing", async (t) => {
  for (const [ip, kept] of [["1.2.3.4", "1.2.3.4"], ["127.51.100.7", null], ["unknown:7", null]]) {
    const { server, call, payments } = await start({ ip });
    t.after(() => server.close());
    const made = await call("POST", "/pay/orders", { body: { plan: "plus", months: 1 } });
    assert.equal(made.status, 201);
    assert.equal(payments.db.prepare("SELECT ip FROM orders WHERE id = ?").get(made.body.order.id).ip, kept);
  }
});
