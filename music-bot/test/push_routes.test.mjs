// /push/* through the real server, with a stand-in for Google on 127.0.0.1:
// who may register, whose news a key reads, and what ends it.
import assert from "node:assert/strict";
import { createECDH, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import { after, before, test } from "node:test";
import { startServer } from "./real_server.mjs";

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const FCM_KEY_B64 = Buffer.from(JSON.stringify({ project_id: "test-project", client_email: "push@example.com", private_key: rsa.privateKey.export({ type: "pkcs8", format: "pem" }) })).toString("base64");
const jwk = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
const PUSH_VAPID_KEY = Buffer.from(JSON.stringify(jwk)).toString("base64url");
const keyOf = () => randomBytes(32).toString("base64url");
const CARD = "1111222233337890";

const wakes = []; // what "Google" was sent: { fid, data, android }
const google = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.url === "/send") wakes.push(JSON.parse(body).message);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url === "/token" ? { access_token: "TOKEN-OF-GOOGLE", expires_in: 3600 } : { name: "x" }));
  });
});
let s;
let mirror;
let ip = 0;
const who = {};
const every = []; // keys and addresses that must not be in the log
const until = async (ok, ms = 12_000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    assert.ok(Date.now() < end, "didn't happen");
    await new Promise((r) => setTimeout(r, 50));
  }
};
const flag = (o) => s.admin("POST", "/admin/api/features", { key: "push", ...o });
const code = (r) => [r.status, r.body?.error];

/** A phone: what the app sends for it. */
function phone(more = {}) {
  const d = { device: `phone-${randomBytes(4).toString("hex")}`, key: keyOf(), type: "fcm", fid: `fid_${randomBytes(12).toString("hex")}`, platform: "android", build: 113, lang: "en", allowed: true, off: [], iran: true, ...more };
  every.push(d.key, d.fid);
  return d;
}
const register = (d, token, at = s, headers) => at.post("/push/device", d, { token, ip: `5.7.0.${(ip = (ip + 1) % 250)}`, headers });
const pending = (d, more = {}, at = s) => at.post("/push/pending", { key: d.key, have: {}, front: false, ...more }, { ip: "5.8.0.1" });
const tags = async (d) => (await pending(d)).body.notices?.map((n) => n.tag);
const wakesOf = (d) => wakes.filter((m) => m.fid === d.fid);
const befriend = async (a, b) => {
  await s.post("/account/friends", { action: "request", user: b }, who[a]);
  await s.post("/account/friends", { action: "accept", user: a }, who[b]);
};
const song = (n) => ({ id: `yt_${String(n).padStart(11, "a")}`, title: `Song ${n}`, artist: "Artist" });
const send = (from, to, n) => s.post("/account/friends/songs", { action: "send", user: to, song: song(n) }, who[from]);
/** Another sign-in of the same person. */
const signIn = async (name) => {
  const r = await s.post("/account/login", { username: name, password: "correct-horse" }, { ip: `5.9.0.${(ip = (ip + 1) % 250)}` });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.token;
};

before(async () => {
  await new Promise((r) => google.listen(0, "127.0.0.1", r));
  const at = `http://127.0.0.1:${google.address().port}`;
  s = await startServer({ env: { FCM_KEY_B64, PUSH_VAPID_KEY, FCM_SEND_URL: `${at}/send`, FCM_TOKEN_URL: `${at}/token`, PAYMENTS: "1", PAY_CARD_NUMBER: CARD, PAY_CARD_HOLDER: "Card Holder" } });
  await s.setMode("open");
  for (const [i, name] of ["ali_p", "sara_p", "dana_p", "gone_p"].entries()) {
    const r = await s.register({ username: name, inviteCode: (await s.invite(name)).code }, { ip: `5.6.0.${i + 1}` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    who[name] = { token: r.body.token, uid: r.body.uid };
  }
  await s.admin("POST", "/admin/api/features", { key: "friends", audience: "everyone" });
  await s.admin("POST", "/admin/api/features", { key: "support_chat", audience: "everyone" });
  mirror = await startServer({ env: { HOME_URL: s.url } });
});
after(async () => {
  await mirror?.stop();
  await s?.stop();
  google.close();
});

test("off until the switch is on, and for older apps after that", async () => {
  const config = (q = "", token) => s.call("GET", `/push/config${q}`, undefined, { token });
  assert.deepEqual((await config()).body, { on: false, vapid: null });
  assert.deepEqual(code(await register(phone(), who.sara_p.token)), [403, "push_off"]);
  await flag({ audience: "everyone", minBuild: 113 });
  const { body } = await config("?build=113&platform=android");
  assert.equal(body.on, true);
  assert.equal(Buffer.from(body.vapid, "base64url").length, 65);
  assert.equal((await config("?build=112&platform=android", who.sara_p.token)).body.on, false);
  assert.deepEqual(code(await register(phone({ build: 112 }), who.sara_p.token)), [403, "push_off"]);
  assert.equal((await config("", "u1.nonsense")).status, 401);
  assert.deepEqual(code(await s.call("GET", "/push/pending")), [405, "method"]);
  assert.deepEqual(code(await s.post("/push/else", {})), [404, "not_found"]);
});

test("a phone registers, is said hello to, and hears of a song from a friend", async () => {
  await befriend("ali_p", "sara_p");
  const d = phone();
  const r = await register(d, who.sara_p.token);
  assert.deepEqual([r.status, r.body], [200, { ok: true, every: 180 }]);
  await until(() => wakesOf(d).length === 1);
  assert.deepEqual([wakesOf(d)[0].data.s, wakesOf(d)[0].android.priority], ["0", "NORMAL"]);
  await pending(d, { front: true, woke: wakesOf(d)[0].data.w, high: false });
  // Its poll (a running app) and the wake-up both say "ask".
  const poll = { device: d.device, name: "Phone", platform: "android", front: false };
  await s.post("/connect/poll", { ...poll, wait: 0 }, who.sara_p);
  const waiting = s.post("/connect/poll", { ...poll, wait: 5000, since: 0 }, who.sara_p);
  assert.equal((await send("ali_p", "sara_p", 1)).status, 200);
  const first = (await waiting).body.commands;
  const rest = (await s.post("/connect/poll", { ...poll, wait: 0, since: 0 }, who.sara_p)).body.commands;
  assert.ok([...first, ...rest].some((c) => c.cmd === "notices"));
  await until(() => wakesOf(d).some((m) => m.android.priority === "HIGH"));
  const a = (await pending(d, { woke: wakesOf(d).at(-1).data.w, high: true })).body;
  assert.deepEqual([a.every, a.notices.map((n) => [n.tag, n.kind, n.title, n.body, n.open, n.ring])], [180, [["songs", "songs", "ali_p sent you a song", "Song 1 · Artist", "n/songs", true]]]);
  await s.post("/account/friends/songs", { action: "seen", id: a.notices[0].v }, who.sara_p);
  await until(() => wakesOf(d).at(-1).data.s === "0" && wakesOf(d).length === 3); // take it away
  assert.deepEqual(await tags(d), []);
  assert.deepEqual((await s.post("/push/off", { key: d.key })).body, { ok: true });
  assert.deepEqual(code(await pending(d)), [404, "unknown_key"]);
});

test("a room, 'Not now', a friend request, support and a payment", async () => {
  const d = phone();
  await register(d, who.sara_p.token);
  const room = (await s.post("/jam", {}, who.ali_p)).body.roomId;
  const ask = () => s.post("/account/friends/invite", { user: "sara_p", room }, who.ali_p);
  assert.equal((await ask()).status, 200);
  const [n] = (await pending(d)).body.notices;
  assert.deepEqual([n.tag, n.open, n.join, n.until - n.v], [`room:${room}`, `j/${room}`, true, 600_000]);
  assert.deepEqual(code(await s.post("/push/act", { key: d.key, tag: n.tag, action: "yes" })), [400, "bad_body"]);
  assert.deepEqual((await s.post("/push/act", { key: d.key, tag: n.tag, action: "no" })).body, { ok: true });
  assert.deepEqual(await tags(d), []);
  assert.deepEqual((await s.post("/push/act", { key: d.key, tag: n.tag, action: "no" })).body, { ok: true });

  await s.post("/account/friends", { action: "request", user: "sara_p" }, who.dana_p);
  assert.deepEqual(await tags(d), ["friends"]);
  await s.post("/account/friends", { action: "block", user: "dana_p" }, who.sara_p);
  assert.deepEqual(await tags(d), []);

  await s.post("/support/messages", { text: "help" }, who.sara_p);
  const [thread] = (await s.admin("GET", "/admin/api/support")).body.threads;
  await s.admin("POST", "/admin/api/support/reply", { id: thread.id, text: "THE ANSWER" });
  const answer = await pending(d);
  assert.deepEqual(answer.body.notices.map((x) => x.tag), ["support"]);
  assert.ok(!JSON.stringify(answer.body).includes("THE ANSWER"));
  await s.call("GET", "/support/thread", undefined, who.sara_p);
  assert.deepEqual(await tags(d), []);

  const made = (await s.post("/pay/orders", { plan: "plus", months: 1 }, who.sara_p)).body;
  const { id } = made.order || made;
  await s.post(`/pay/orders/${id}/claim`, { last4: "4321" }, who.sara_p);
  assert.equal((await s.admin("POST", `/admin/api/pay/orders/${id}/reject`, { reason: "unreadable" })).status, 200);
  assert.match((await pending(d)).body.notices[0].title, /wasn’t approved/);
  assert.equal((await s.admin("POST", `/admin/api/pay/orders/${id}/approve`, {})).status, 200);
  const paid = (await pending(d)).body.notices[0];
  assert.match(paid.title, /^Payment approved: Plus until /);
  await pending(d, { front: true, have: { plan: paid.v } });
  assert.deepEqual(await tags(d), []);
  await s.post("/push/off", { key: d.key });
});

test("one phone, two accounts; the same address again", async () => {
  const d = phone();
  await register(d, who.sara_p.token);
  await send("ali_p", "sara_p", 2);
  assert.deepEqual(await tags(d), ["songs"]);
  // Dana signs in on it. Sara's key is dead from now on, also if the app forgot to say goodbye.
  const hers = phone({ device: d.device, fid: d.fid });
  assert.equal((await register(hers, who.dana_p.token)).status, 200);
  assert.deepEqual(code(await pending(d)), [404, "unknown_key"]);
  assert.deepEqual(await tags(hers), []);
  await new Promise((r) => setTimeout(r, 300));
  const n = wakesOf(d).filter((m) => m.data.s === "1").length;
  await send("ali_p", "sara_p", 3);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(wakesOf(d).filter((m) => m.data.s === "1").length, n);
  // A new address while the app was closed; an unknown key can't do that.
  const fid = `fid_${randomBytes(12).toString("hex")}`;
  assert.deepEqual((await s.post("/push/address", { key: hers.key, type: "fcm", fid })).body, { ok: true });
  assert.deepEqual(code(await s.post("/push/address", { key: d.key, type: "fcm", fid })), [404, "unknown_key"]);
  await s.post("/push/off", { key: hers.key });
});

test("signed out here, on another device, on all others, everywhere: that device's key ends", async () => {
  const [t1, t2, t3] = [await signIn("sara_p"), await signIn("sara_p"), await signIn("sara_p")];
  const [d1, d2, d3] = [phone(), phone(), phone()];
  for (const [d, t] of [[d1, t1], [d2, t2], [d3, t3]]) assert.equal((await register(d, t)).status, 200);
  const alive = async () => (await Promise.all([d1, d2, d3].map((d) => pending(d)))).map((r) => r.status);
  assert.deepEqual(await alive(), [200, 200, 200]);
  await s.post("/account/logout", undefined, { token: t1 });
  assert.deepEqual(await alive(), [404, 200, 200]);
  assert.equal((await register(d1, t1)).status, 401, "a signed-out app can't come back with it");
  const list = (await s.call("GET", "/account/devices", undefined, { token: t2 })).body.devices;
  const other = t3.split(".")[2];
  assert.ok(list.some((x) => x.id === other));
  assert.equal((await s.post("/account/devices/signout", { id: other }, { token: t2 })).status, 200);
  assert.deepEqual(await alive(), [404, 200, 404]);
  const t4 = await signIn("sara_p");
  assert.equal((await register(d3, t4)).status, 200);
  const r = await s.post("/account/devices/signout-others", {}, { token: t2 });
  assert.equal(r.status, 200);
  assert.deepEqual(await alive(), [404, 200, 404], "the one that stays keeps its notifications");
  await s.post("/account/logout-all", undefined, { token: r.body.token });
  assert.deepEqual(await alive(), [404, 404, 404]);
  who.sara_p.token = await signIn("sara_p");
});

test("a deleted account: its phone hears nothing, and it leaves other people's lists", async () => {
  const d = phone();
  const sara = phone();
  await register(d, who.gone_p.token);
  await register(sara, who.sara_p.token);
  await befriend("sara_p", "gone_p");
  assert.ok((await tags(sara)).includes("accepted"));
  const r = await s.post("/account/delete", { password: "correct-horse" }, who.gone_p);
  assert.deepEqual([r.status, r.body], [200, { deleted: true }]);
  assert.deepEqual(code(await pending(d)), [404, "unknown_key"]);
  assert.ok(!(await tags(sara)).includes("accepted"));
  await s.post("/push/off", { key: sara.key });
});

test("waiting for approval: told when it comes, then the account's own registration takes over", async () => {
  await s.setMode("approval");
  await s.flag({ audience: "everyone" });
  const asked = await s.register({ username: "newbie_p" }, { ip: "5.6.1.1" });
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  const d = phone({ request: asked.body.request });
  assert.deepEqual(code(await register({ ...d, request: "nonsense" })), [404, "unknown_request"]);
  assert.deepEqual(code(await register({ ...d, request: undefined })), [401, "unauthorized"]);
  assert.deepEqual([(await register(d)).status, await tags(d)], [200, []]);
  const [r] = await s.waiting();
  assert.equal((await s.admin("POST", "/admin/signups/approve", { id: r.id })).status, 200);
  assert.deepEqual((await pending(d)).body.notices.map((n) => [n.tag, n.title, n.open]), [["account", "You’re in", "n/home"]]);
  const token = await signIn("newbie_p");
  await s.call("GET", "/account/me", undefined, { token });
  assert.deepEqual(await tags(d), []);
  const mine = phone({ device: d.device, fid: d.fid });
  assert.equal((await register(mine, token)).status, 200);
  assert.deepEqual(code(await pending(d)), [404, "unknown_key"]);
  await s.setMode("open");
});

test("only browser makers' addresses; the page it came from; too much, nonsense and strangers", async () => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const keys = { p256dh: ecdh.getPublicKey("base64url"), auth: randomBytes(16).toString("base64url") };
  const web = (endpoint) => ({ ...phone({ type: "web", platform: "web" }), fid: undefined, sub: { endpoint, keys } });
  for (const bad of ["http://fcm.googleapis.com/x", "https://127.0.0.1/x", "https://metadata.google.internal/", "https://fcm.googleapis.com:444/x", "https://a@fcm.googleapis.com/x", "https://web.push.apple.com.example.com/x"]) {
    assert.deepEqual(code(await register(web(bad), who.dana_p.token)), [400, "bad_address"], bad);
  }
  const good = web("https://web.push.apple.com/Q-a-secret-address");
  every.push("Q-a-secret-address");
  assert.equal((await register(good, who.dana_p.token, mirror, { origin: "https://music.cloudproducts.ir" })).status, 200);
  assert.equal((await register(web("https://web.push.apple.com/Q-2"), who.dana_p.token, s, { origin: "https://evil.example" })).status, 200);
  const long = await register(phone({ device: "x".repeat(5000) }), who.dana_p.token);
  assert.deepEqual(code(long), [400, "bad_body"]);
  const raw = (body, path = "/push/pending") => fetch(s.url + path, { method: "POST", body }).then(async (r) => [r.status, (await r.json()).error]);
  for (const body of ["", "[]", "{", "null", "5"]) assert.deepEqual(await raw(body), [400, "bad_body"]);
  assert.deepEqual(await raw('{"key":5}'), [404, "unknown_key"]);
  assert.deepEqual(code(await register(phone(), undefined)), [401, "unauthorized"]);
  // The operator's key may say whose request it passes on, but owns no phone.
  assert.deepEqual(code(await s.post("/push/device", phone(), { token: "test-master-token-0123456789", headers: { "x-mp-user": who.sara_p.uid } })), [403, "no_account"]);
});

test("a mirror passes it on, and never answers by itself", async () => {
  const d = phone();
  assert.equal((await register(d, who.sara_p.token, mirror)).status, 200);
  const r = await pending(d, {}, mirror);
  assert.deepEqual([r.status, r.body.every], [200, 180]);
  assert.equal((await mirror.call("GET", "/push/config?build=113&platform=web")).body.on, true);
  await mirror.post("/push/off", { key: d.key });
  assert.equal((await pending(d)).status, 404);
  const alone = await startServer({ env: { HOME_URL: "http://127.0.0.1:9" } });
  try {
    assert.equal((await pending(d, {}, alone)).status, 502);
  } finally {
    await alone.stop();
  }
});

test("messages: a closed phone is woken without a word of them, also through a mirror; the mirror itself knows nothing", async () => {
  const TALK = "/account/friends/talk";
  const write = (from, to, text, at = s) => at.post(TALK, { action: "send", user: to, text, cid: randomBytes(10).toString("hex") }, who[from]);
  await befriend("ali_p", "dana_p");
  const d = phone({ build: 120 });
  assert.equal((await register(d, who.dana_p.token)).status, 200);
  await until(() => wakesOf(d).length);
  await pending(d, { woke: wakesOf(d).at(-1).data.w, front: true });
  assert.equal((await write("ali_p", "dana_p", "too early")).status, 404);
  assert.equal((await mirror.call("GET", TALK, undefined, who.ali_p)).status, 404);
  await s.admin("POST", "/admin/api/features", { key: "direct_messages", audience: "everyone", minBuild: 120 });
  for (const name of ["ali_p", "dana_p"]) assert.equal((await s.call("GET", TALK, undefined, who[name])).status, 200);
  const n = wakesOf(d).length;
  assert.equal((await write("ali_p", "dana_p", "A PRIVATE WORD", mirror)).status, 200);
  await until(() => wakesOf(d).length > n);
  const { body } = await pending(d, { woke: wakesOf(d).at(-1).data.w });
  assert.ok(body.notices.some((x) => x.tag === "messages" && x.open === "n/friends"), JSON.stringify(body));
  assert.ok(!JSON.stringify([body, wakes]).includes("PRIVATE"));
  const { talk } = (await mirror.call("GET", `${TALK}?user=ali_p`, undefined, who.dana_p)).body;
  assert.equal(talk.items.at(-1).text, "A PRIVATE WORD");
  assert.equal((await mirror.post(TALK, { action: "read", user: "ali_p", id: talk.items.at(-1).id }, who.dana_p)).status, 200);
  assert.ok(!(await tags(d)).includes("messages"));
  for (const x of [s, mirror]) assert.ok(!x.log().includes("PRIVATE"));
  const { readdirSync } = await import("node:fs");
  assert.ok(!readdirSync(mirror.dir).includes("friends"), "a mirror keeps none of it");
  await s.admin("POST", "/admin/api/features", { key: "direct_messages", audience: "off" });
  await s.post("/account/friends", { action: "remove", user: "ali_p" }, who.dana_p);
});

test("the numbers for the dashboard: the operator's key only, nobody's name in them", async () => {
  assert.equal((await s.call("GET", "/admin/api/push", undefined, who.sara_p)).status, 401);
  const { status, body } = await s.admin("GET", "/admin/api/push");
  assert.equal(status, 200);
  assert.ok(body.devices.length && body.wakes.some((w) => w.what === "sent" && w.type === "fcm" && w.iran === 1));
  assert.deepEqual([body.sender.fcm, body.sender.web], [true, true]);
  const text = JSON.stringify(body);
  for (const x of [...Object.keys(who), ...Object.values(who).map((w) => w.uid), ...every]) assert.ok(!text.includes(x), x);
});

test("the dashboard's box shows them", async () => {
  const html = readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8");
  const source = /function pushBody\(\) \{[\s\S]*?\n\}/.exec(html)[0];
  const draw = new Function("state", "arr", "fmt", "esc", "empty", `${source}\nreturn pushBody();`);
  const box = (push) => draw({ push }, (x) => x || [], (n) => String(n || 0), (x) => String(x ?? "").replace(/</g, "&lt;"), (x) => `[${x}]`);
  assert.equal(box(null), "[Loading…]");
  const text = box((await s.admin("GET", "/admin/api/push")).body);
  assert.match(text, /Google key: set, browser key: set/);
  assert.match(text, /Android \(Google\), first hello<\/td><td>Yes/);
  assert.ok(!/undefined|NaN/.test(text), text);
  assert.match(box({ devices: [], accounts: 0, every15: 0, wakes: [], sender: {} }), /No wake-ups yet/);
});

test("switched off: nothing works, nothing leaves, the row is kept for the day it is on again", async () => {
  const d = phone();
  await register(d, who.sara_p.token);
  await until(() => wakesOf(d).length === 1);
  await flag({ audience: "off" });
  assert.deepEqual(code(await pending(d)), [403, "push_off"]);
  await send("ali_p", "sara_p", 9);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(wakesOf(d).length, 1);
  assert.equal((await s.call("GET", "/push/config?build=113&platform=android", undefined, who.sara_p)).body.on, false);
  await flag({ audience: "everyone" });
  assert.equal((await pending(d)).status, 200);
});

test("nothing secret in the log", () => {
  const log = s.log();
  assert.equal(log.match(/\[push\]/g).length, 1, log.split("\n").filter((l) => l.includes("[push]")).join("\n"));
  assert.match(log, /\[push\] fcm on, web on/);
  for (const x of [...every, "TOKEN-OF-GOOGLE", jwk.d, FCM_KEY_B64.slice(0, 40), PUSH_VAPID_KEY.slice(0, 60)]) assert.ok(!log.includes(x), x);
});

test("no keys, or PUSH=0: quiet, and every request has its answer", async () => {
  const none = await startServer();
  const off = await startServer({ env: { PUSH: "0", FCM_KEY_B64, PUSH_VAPID_KEY } });
  try {
    for (const x of [none, off]) {
      await x.setMode("open");
      await x.admin("POST", "/admin/api/features", { key: "push", audience: "everyone" });
      const { token } = (await x.register({ username: "somebody", inviteCode: (await x.invite("a")).code })).body;
      const r = await register(phone(), token, x);
      const c = (await x.call("GET", "/push/config")).body;
      if (x === none) assert.deepEqual([r.body, c], [{ ok: true, every: 15 }, { on: true, vapid: null }]);
      else assert.deepEqual([code(r), c], [[403, "push_off"], { on: false, vapid: null }]);
      assert.deepEqual((await x.post("/push/off", { key: keyOf() })).body, { ok: true });
      assert.deepEqual(x.log().split("\n").filter((l) => l.includes("[push]")), ["[push] fcm off, web off"]);
    }
  } finally {
    await none.stop();
    await off.stop();
  }
});
