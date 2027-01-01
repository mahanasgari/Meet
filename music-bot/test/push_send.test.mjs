// Waking phones and browsers (push_send.js), against stand-ins on 127.0.0.1.
import assert from "node:assert/strict";
import { createDecipheriv, createECDH, createPublicKey, generateKeyPairSync, hkdfSync, verify } from "node:crypto";
import http from "node:http";
import { test } from "node:test";
import { Jobs, PushSender, cleanFid, cleanSubscription, publicKey, readFcmKey, readVapidKey, seal } from "../src/push_send.js";

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const FCM_KEY_B64 = Buffer.from(JSON.stringify({
  type: "service_account", project_id: "test-project", client_email: "push@test-project.example",
  private_key: rsa.privateKey.export({ type: "pkcs8", format: "pem" }),
})).toString("base64");
const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
const PUSH_VAPID_KEY = Buffer.from(JSON.stringify(ec)).toString("base64url");
const quiet = { log() {}, error() {}, warn() {} };
const claims = (jwt) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url"));

/** A server that answers from [plan](request) and keeps all it was sent. */
async function standIn(t, plan) {
  const got = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const r = { path: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks) };
      got.push(r);
      const a = plan(r, got.length) || {};
      if (a.hang) return;
      res.writeHead(a.status || 200, { "content-type": "application/json", ...a.headers });
      res.end(typeof a.body === "string" ? a.body : JSON.stringify(a.body ?? {}));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => (server.closeAllConnections(), server.close()));
  return { got, url: `http://127.0.0.1:${server.address().port}`, of: (path) => got.filter((r) => r.path.startsWith(path)) };
}

/** A sender with its own clock; sent(what) waits for the end of one message. */
function make(at, more = {}) {
  const clock = { t: Date.parse("2026-12-27T12:00:00Z") };
  const now = () => clock.t;
  const jobs = new Jobs({ now, real: false, log: quiet });
  const told = [];
  const logged = [];
  const s = PushSender.fromEnv({ FCM_KEY_B64, PUSH_VAPID_KEY, FCM_SEND_URL: `${at}/send`, FCM_TOKEN_URL: `${at}/token` }, {
    now, jobs, allowHost: (u) => u.hostname === "127.0.0.1", tell: (x) => told.push(x), log: { error: (...a) => logged.push(a.join(" ")) }, ...more,
  });
  const results = [];
  let n = 0;
  const wake = (what = {}, to = {}) => {
    const name = to.name || `m${++n}`;
    s.send(name, { type: "fcm", address: "fid-0123456789", make: () => ({ w: "abcdefghijkl", s: 1, high: true, ttl: 86400, ...what }), done: (r) => results.push(r), ...to });
  };
  const settle = async (until) => {
    for (let i = 0; i < 400 && !until(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(until(), "didn't settle");
  };
  const pass = async (ms) => {
    clock.t += ms;
    jobs.run();
    await new Promise((r) => setTimeout(r, 40));
  };
  return { s, clock, jobs, told, logged, results, wake, settle, pass };
}
const google = (fcm) => (r, n) => (r.path === "/token" ? { body: { access_token: `token-${n}`, expires_in: 3600 } } : fcm?.(r, n));

/** What a browser does with a push: the text in it. */
function open(body, browser, auth) {
  const salt = body.subarray(0, 16);
  const pub = body.subarray(21, 21 + body[20]);
  const h = (ikm, s, info, n) => Buffer.from(hkdfSync("sha256", ikm, s, info, n));
  const ikm = h(browser.computeSecret(pub), auth, Buffer.concat([Buffer.from("WebPush: info\0"), browser.getPublicKey(), pub]), 32);
  const d = createDecipheriv("aes-128-gcm", h(ikm, salt, "Content-Encoding: aes128gcm\0", 16), h(ikm, salt, "Content-Encoding: nonce\0", 12));
  const sealed = body.subarray(21 + body[20]);
  d.setAuthTag(sealed.subarray(-16));
  const text = Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
  assert.equal(text.at(-1), 2);
  return text.subarray(0, -1).toString();
}
function browserAt(url) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = Buffer.alloc(16, 7);
  return { ecdh, auth, sub: { endpoint: url, keys: { p256dh: ecdh.getPublicKey("base64url"), auth: auth.toString("base64url") } } };
}

test("Google gets a signed request for a token, one for all, and exactly the message we mean", async (t) => {
  const g = await standIn(t, google());
  const m = make(g.url);
  for (let i = 0; i < 6; i++) m.wake();
  await m.settle(() => m.results.length === 6);
  assert.deepEqual([...new Set(m.results)], ["sent"]);
  const [ask, ...more] = g.of("/token");
  assert.equal(more.length, 0);
  const form = new URLSearchParams(ask.body.toString());
  assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
  const jwt = form.get("assertion");
  const [head, body, sig] = jwt.split(".");
  assert.ok(verify("sha256", Buffer.from(`${head}.${body}`), rsa.publicKey, Buffer.from(sig, "base64url")));
  assert.deepEqual(JSON.parse(Buffer.from(head, "base64url")), { alg: "RS256", typ: "JWT" });
  const c = claims(jwt);
  assert.deepEqual([c.iss, c.aud, c.scope, c.exp - c.iat], ["push@test-project.example", "https://oauth2.googleapis.com/token", "https://www.googleapis.com/auth/firebase.messaging", 3600]);
  const [send] = g.of("/send");
  assert.equal(send.headers.authorization, "Bearer token-1");
  assert.deepEqual(JSON.parse(send.body), {
    message: { fid: "fid-0123456789", data: { w: "abcdefghijkl", s: "1" }, android: { priority: "HIGH", ttl: "86400s", restricted_package_name: "com.miniplayer.mini_player" } },
  });
});

test("the token is used for 50 minutes, and renewed once after a 401", async (t) => {
  let no = 0;
  const g = await standIn(t, google(() => (no-- > 0 ? { status: 401 } : {})));
  const m = make(g.url);
  m.wake();
  await m.settle(() => m.results.length === 1);
  await m.pass(49 * 60_000);
  m.wake();
  await m.settle(() => m.results.length === 2);
  assert.equal(g.of("/token").length, 1);
  await m.pass(2 * 60_000);
  m.wake();
  await m.settle(() => m.results.length === 3);
  assert.equal(g.of("/token").length, 2);
  no = 1;
  m.wake();
  await m.settle(() => m.results.length === 4);
  assert.equal(g.of("/token").length, 3);
  assert.deepEqual([...new Set(m.results)], ["sent"]);
  no = 2; // the new one is refused too: it is the key
  m.wake();
  await m.settle(() => m.results.length === 5);
  assert.equal(m.results.at(-1), "refused");
  assert.equal(m.told.length, 1);
});

test("RFC 8291's own example comes out byte for byte", () => {
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url"));
  const got = seal("When I grow up, I want to be a watermelon", {
    p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg",
  }, { ecdh, salt: Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url") });
  assert.equal(got.toString("base64url"), "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
});

test("a browser gets a signed, sealed push it can open", async (t) => {
  const g = await standIn(t, () => ({ status: 201 }));
  const m = make(g.url);
  const b = browserAt(`${g.url}/push/abc`);
  const sub = cleanSubscription(b.sub, () => true);
  const send = (w) => m.wake({ w, ttl: 600, p256dh: sub.p256dh, auth: sub.auth, site: "https://music.cloudproducts.ir" }, { type: "web", address: sub.address });
  send("w1w1w1w1w1w1");
  await m.settle(() => m.results.length === 1);
  const [r] = g.got;
  assert.deepEqual([r.headers.ttl, r.headers.urgency, r.headers["content-encoding"], r.headers["content-type"]], ["600", "high", "aes128gcm", "application/octet-stream"]);
  const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(r.headers.authorization);
  assert.equal(k, publicKey(ec));
  assert.equal(k, m.s.vapidPublic);
  const at = jwt.lastIndexOf(".");
  const pub = createPublicKey({ key: { kty: "EC", crv: "P-256", x: ec.x, y: ec.y }, format: "jwk" });
  assert.ok(verify("sha256", Buffer.from(jwt.slice(0, at)), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(jwt.slice(at + 1), "base64url")));
  const c = claims(jwt);
  assert.deepEqual([c.aud, c.sub, c.exp - m.clock.t / 1000], [g.url, "https://miniplayer.ir", 12 * 3600]);
  assert.deepEqual(JSON.parse(open(r.body, b.ecdh, b.auth)), {
    web_push: 8030, notification: { title: "MiniPlayer", body: "Something new for you", navigate: "https://music.cloudproducts.ir/?n=home" }, w: "w1w1w1w1w1w1",
  });
});

test("dead addresses are given back; other people's trouble stays theirs", async (t) => {
  let next;
  const g = await standIn(t, google(() => next));
  const m = make(g.url);
  const b = browserAt(`${g.url}/push/x`).sub;
  const web = { type: "web", address: b.endpoint };
  const keys = { p256dh: b.keys.p256dh, auth: b.keys.auth };
  const one = async (answer, what, to) => {
    next = answer;
    const n = m.results.length;
    m.wake(what, to);
    await m.settle(() => m.results.length > n);
    return m.results.at(-1);
  };
  const error = (status, errorCode, field) => ({ status, body: { error: { details: [{ errorCode }, ...(field ? [{ fieldViolations: [{ field }] }] : [])] } } });
  assert.equal(await one(error(404, "UNREGISTERED")), "gone");
  assert.equal(await one(error(403, "SENDER_ID_MISMATCH")), "gone");
  assert.equal(await one(error(400, "INVALID_ARGUMENT", "message.fid")), "gone");
  assert.equal(await one(error(400, "INVALID_ARGUMENT", "message.android.ttl")), "refused");
  assert.equal(await one(error(400, "INVALID_ARGUMENT")), "refused");
  assert.equal(m.logged.length, 1, "said once");
  assert.equal(await one({}), "sent", "still going");
  // The first browser of all is refused: it may be our key, so nothing is dropped.
  assert.equal(await one({ status: 403 }, keys, web), "refused");
  assert.equal(await one({ status: 201 }, keys, web), "sent");
  assert.equal(await one({ status: 410 }, keys, web), "gone");
  assert.equal(await one({ status: 404 }, keys, web), "gone");
  for (let i = 0; i < 15; i++) assert.equal(await one({ status: 403 }, keys, web), "gone", "subscribed with another key");
  assert.equal(await one({ status: 201 }, keys, web), "sent", "nobody can stop it for the others");
  assert.equal(await one({ status: 302, headers: { location: `${g.url}/elsewhere` } }, keys, web), "refused");
  assert.equal(g.of("/elsewhere").length, 0);
  assert.equal(m.told.length, 0);
});

test("a refused key stops that way for an hour and is told once a day", async (t) => {
  let no = true;
  const g = await standIn(t, google(() => (no ? { status: 403, body: { error: { status: "PERMISSION_DENIED" } } } : {})));
  const m = make(g.url);
  m.wake();
  await m.settle(() => m.results.length === 1);
  const asked = g.got.length;
  for (let i = 0; i < 5; i++) m.wake();
  assert.deepEqual(m.results, Array(6).fill("refused"));
  assert.equal(g.got.length, asked);
  assert.equal(m.s.status().lanes.fcm.stopped, true);
  await m.pass(61 * 60_000);
  m.wake();
  await m.settle(() => m.results.length === 7);
  assert.equal(m.results.at(-1), "refused");
  assert.equal(m.told.length, 1);
  assert.match(m.told[0], /refuses our key \(403\)/);
  no = false;
  await m.pass(61 * 60_000);
  m.wake();
  await m.settle(() => m.results.length === 8);
  assert.equal(m.results.at(-1), "sent");
  // A project that isn't there must not cost every phone its address.
  const lost = make((await standIn(t, google(() => ({ status: 404, body: { error: { status: "NOT_FOUND" } } })))).url);
  lost.wake();
  await lost.settle(() => lost.results.length === 1);
  assert.equal(lost.results[0], "refused");
});

test("429 waits as long as it says; after a broken line one goes first", async (t) => {
  let answer = { status: 429, headers: { "retry-after": "90" } };
  const g = await standIn(t, google(() => answer));
  const m = make(g.url);
  m.wake();
  await m.settle(() => g.of("/send").length === 1);
  await m.pass(80_000);
  assert.equal(g.of("/send").length, 1);
  answer = {};
  await m.pass(11_000);
  await m.settle(() => m.results.length === 1);
  assert.equal(m.results[0], "sent");
  answer = { status: 503 };
  for (let i = 0; i < 8; i++) m.wake();
  await m.settle(() => g.of("/send").length >= 5);
  await m.pass(0);
  const tried = g.of("/send").length;
  await m.pass(30_000);
  assert.equal(g.of("/send").length, tried, "all of them wait");
  await m.pass(40_000);
  assert.equal(g.of("/send").length, tried + 1, "one looks if it is back");
  answer = {};
  await m.pass(10 * 60_000);
  await m.settle(() => m.results.length === 9);
  assert.deepEqual([...new Set(m.results)], ["sent"]);
});

test("a service that stays away: given up in the end, the operator hears of it once", async (t) => {
  const g = await standIn(t, google(() => ({ status: 500 })));
  const m = make(g.url);
  m.wake();
  m.wake({ ttl: 300 });
  for (let i = 0; i < 70 && m.results.length < 2; i++) await m.pass(60_000);
  assert.deepEqual(m.results, ["late", "late"]);
  assert.equal(m.told.length, 1);
  assert.ok(g.of("/send").length < 25);
  assert.equal(m.s.status().waiting, 0);
  // Nobody there at all.
  const dead = make("http://127.0.0.1:9");
  dead.wake({ ttl: 30 });
  await dead.settle(() => dead.results.length === 1);
  assert.equal(dead.results[0], "late");
});

test("asked again before every try: what isn't wanted any more isn't sent", async (t) => {
  let answer = { status: 503 };
  const g = await standIn(t, google(() => answer));
  const m = make(g.url);
  let wanted = true;
  m.wake({}, { make: () => (wanted ? { w: "w", s: 1, high: true, ttl: 600 } : null) });
  await m.settle(() => g.of("/send").length === 1);
  wanted = false;
  answer = {};
  await m.pass(70_000);
  await m.settle(() => m.results.length === 1);
  assert.equal(m.results[0], "late");
  assert.equal(g.of("/send").length, 1);
});

test("only the browser makers' addresses are taken", () => {
  const b = browserAt("https://fcm.googleapis.com/fcm/send/abc").sub;
  const at = (endpoint, keys = b.keys) => cleanSubscription({ endpoint, keys });
  for (const good of ["https://fcm.googleapis.com/fcm/send/abc", "https://web.push.apple.com/Q1", "https://api.push.apple.com/x", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://wns2-par02p.notify.windows.com/w/?token=x"]) {
    assert.equal(at(good)?.address, good);
  }
  for (const bad of [
    "http://fcm.googleapis.com/x", "https://127.0.0.1/x", "https://localhost/x", "https://metadata.google.internal/x", "https://fcm.googleapis.com:8443/x",
    "https://me@fcm.googleapis.com/x", "https://fcm.googleapis.com@evil.example/x", "https://fcm.googleapis.com.evil.example/x", "https://evilpush.apple.com/x",
    "https://push.apple.com.evil.example/", "https://notify.windows.com.evil.example/", "https://fcm.googleapis.com./x", "file:///etc/passwd", "", null, 5, `https://fcm.googleapis.com/${"a".repeat(1000)}`,
  ]) assert.equal(at(bad), null, String(bad));
  assert.equal(at(b.endpoint, { p256dh: b.keys.p256dh, auth: "AAAA" }), null);
  assert.equal(at(b.endpoint, { p256dh: Buffer.alloc(65, 4).toString("base64url"), auth: b.keys.auth }), null, "not a point on the curve");
  assert.equal(at(b.endpoint, null), null);
  assert.equal(cleanFid("cXy-0123456789_abcdefg"), "cXy-0123456789_abcdefg");
  for (const bad of ["short", "with space 123456", "a".repeat(301), null, {}]) assert.equal(cleanFid(bad), null);
});

test("without keys, or with broken ones, nothing is sent; other addresses than this computer aren't taken from the environment", () => {
  const off = PushSender.fromEnv({ FCM_KEY_B64: "bm90IGpzb24=", PUSH_VAPID_KEY: "x" }, { fetchImpl: () => assert.fail("asked") });
  assert.deepEqual([off.can("fcm"), off.can("web"), off.can("none"), off.vapidPublic], [false, false, false, null]);
  off.send("a", { type: "fcm", address: "x", make: () => assert.fail("made") });
  assert.equal(readFcmKey(""), null);
  assert.equal(readVapidKey(Buffer.from(JSON.stringify({ kty: "EC", crv: "P-256", x: ec.x, y: ec.y })).toString("base64url")), null, "the public half alone");
  const s = PushSender.fromEnv({ FCM_KEY_B64, FCM_SEND_URL: "https://example.com/send", FCM_TOKEN_URL: "http://127.0.0.1.example.com/" });
  assert.equal(s.sendUrl, "https://fcm.googleapis.com/v1/projects/test-project/messages:send");
  assert.equal(s.tokenUrl, "https://oauth2.googleapis.com/token");
});
