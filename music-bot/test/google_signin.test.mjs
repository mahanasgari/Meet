import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { GoogleVerifier, exchangeDesktopCode, googleClientIds } from "../src/google_auth.js";
import { InviteStore, makeUserToken, verifyUserToken } from "../src/invites.js";
import { SharedDocs, docsBackend } from "../src/shared_docs.js";
import { SignupStore, googleSignIn, pollSignup } from "../src/signups.js";
import { TelegramBot } from "../src/telegram_bot.js";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const tmp = () => mkdtempSync(join(tmpdir(), "gsi-"));

function keyPair(kid) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" } };
}
const A = keyPair("a");
const B = keyPair("b");

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function idToken(claims = {}, key = A) {
  const s = NOW / 1000;
  const body = `${b64({ alg: "RS256", kid: key.kid })}.${b64({
    iss: "https://accounts.google.com", aud: "web-id", sub: "g-1", email: "sara.k@example.com",
    email_verified: true, name: "Sara K", picture: "https://example.com/p.png", iat: s, exp: s + 3600, ...claims,
  })}`;
  return `${body}.${sign("RSA-SHA256", Buffer.from(body), key.privateKey).toString("base64url")}`;
}

/** Serves each key set in turn (the last one again after that). */
function jwks(...sets) {
  const f = async () => {
    const set = sets[Math.min(f.calls++, sets.length - 1)];
    if (!set) throw new Error("offline");
    return new Response(JSON.stringify({ keys: set.map((k) => k.jwk) }), { headers: { "cache-control": "public, max-age=20000" } });
  };
  f.calls = 0;
  return f;
}
const verifier = (fetchImpl = jwks([A]), now = () => NOW) => new GoogleVerifier({ clientIds: ["web-id", "android-id"], fetchImpl, now });

test("a good ID token; keys are cached", async () => {
  const f = jwks([A]);
  const v = verifier(f);
  assert.deepEqual(await v.verify(idToken()), { sub: "g-1", email: "sara.k@example.com", name: "Sara K", picture: "https://example.com/p.png", ownsEmail: false });
  assert.ok(await v.verify(idToken({ aud: "android-id", iss: "accounts.google.com" })));
  assert.equal(f.calls, 1);
  const k = await v.keys();
  assert.equal(k.keys[0].kid, "a");
  assert.equal(k.expiresAt, NOW + 20_000_000);
});

test("refused: wrong aud, iss, expired, future, unverified email, bad signature, other alg", async () => {
  const v = verifier();
  const s = NOW / 1000;
  for (const c of [{ aud: "other" }, { iss: "https://evil.example" }, { exp: s - 301 }, { iat: s + 301 }, { exp: undefined }, { email_verified: false }, { sub: "" }])
    assert.equal(await v.verify(idToken(c)), null, JSON.stringify(c));
  assert.ok(await v.verify(idToken({ exp: s - 200 })), "inside the clock skew");
  assert.equal(await v.verify(idToken({}, { ...B, kid: "a" })), null);
  const [, p, sig] = idToken().split(".");
  assert.equal(await v.verify(`${b64({ alg: "none", kid: "a" })}.${p}.${sig}`), null);
  assert.equal(await v.verify("junk"), null);
  assert.equal(await v.verify(""), null);
});

test("an unknown kid refetches once, at most once a minute", async () => {
  let now = NOW;
  const f = jwks([A], [A, B]);
  const v = verifier(f, () => now);
  await v.verify(idToken());
  assert.ok(await v.verify(idToken({}, B)));
  assert.equal(f.calls, 2);
  const C = { ...B, kid: "c" };
  assert.equal(await v.verify(idToken({}, C)), null);
  assert.equal(f.calls, 2);
  now += 61_000;
  assert.equal(await v.verify(idToken({}, C)), null);
  assert.equal(f.calls, 3);
});

test("the last good keys stay when a refresh fails", async () => {
  let now = NOW;
  const f = jwks([A], null);
  const v = verifier(f, () => now);
  await v.verify(idToken());
  now += 21_000_000;
  const s = now / 1000;
  assert.ok(await v.verify(idToken({ iat: s, exp: s + 3600 })));
  assert.ok(await v.verify(idToken({ iat: s, exp: s + 3600 })));
  assert.equal(f.calls, 2, "not asked again at once");
});

test("client ids come from all three settings", () => {
  assert.deepEqual(googleClientIds({ GOOGLE_CLIENT_IDS: "a, b", GOOGLE_CLIENT_ID: "a", GOOGLE_DESKTOP_CLIENT_ID: "d" }), ["a", "b", "d"]);
  assert.deepEqual(googleClientIds({}), []);
});

function setup(mode = "approval") {
  const dir = tmp();
  const docs = new SharedDocs(join(dir, "shared.db"));
  const accounts = new AccountStore({ dir, backend: docsBackend(docs, "accounts") });
  const invites = new InviteStore(dir);
  invites.setRegistrationMode(mode);
  const created = [];
  const open = () => new SignupStore({ accounts, invites, backend: docsBackend(docs, "signup_requests"), onNew: (r) => created.push(r), now: () => NOW });
  const signups = open();
  const common = { accounts, invites, signups, isBlocked: () => false, makeToken: (uid) => makeUserToken("secret", uid) };
  const signIn = async (extra = {}) => googleSignIn({ ...common, verified: await verifier().verify(idToken()), ...extra });
  const poll = (request) => pollSignup({ ...common, request });
  return { docs, accounts, invites, signups, open, created, signIn, poll };
}

test("approval: request, pending, approve, a token, then a normal sign-in", async () => {
  const t = setup();
  const first = await t.signIn();
  assert.equal(first.status, 202);
  assert.equal(first.body.pending, true);
  assert.equal(first.body.email, "sara.k@example.com");
  assert.equal(first.body.name, "Sara K");
  assert.match(first.body.request, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(t.accounts.findByGoogleSub("g-1"), null);
  assert.equal(t.created.length, 1);
  assert.equal(t.created[0].id.length, 10);
  assert.deepEqual(t.poll(first.body.request), { status: 200, body: { status: "pending" } });
  assert.ok(!JSON.stringify(t.docs.all("signup_requests")).includes(first.body.request), "only its hash is kept");
  assert.ok(!("tokenHash" in t.signups.list()[0]));

  // Survives a restart.
  const again = t.open();
  const done = again.approve(t.created[0].id, "dashboard");
  assert.equal(done.status, "approved");
  assert.deepEqual(again.approve(done.id, "other"), done);
  assert.equal(again.reject(done.id).status, "approved");

  t.docs.changed(); // the first store reloads
  const p = t.poll(first.body.request);
  assert.equal(p.status, 200);
  assert.equal(p.body.status, "approved");
  assert.equal(p.body.uid, done.uid);
  assert.equal(p.body.username, "sara.k");
  assert.equal(p.body.name, "Sara K");
  assert.equal(verifyUserToken("secret", p.body.token), done.uid);

  const next = await t.signIn();
  assert.equal(next.status, 200);
  assert.equal(next.body.uid, done.uid);
  assert.equal(next.body.created, false);
});

test("approval: a repeat replaces the token; reject", async () => {
  const t = setup();
  const one = (await t.signIn()).body.request;
  const two = (await t.signIn()).body.request;
  assert.equal(t.created.length, 1);
  assert.equal(t.signups.list("pending").length, 1);
  assert.equal(t.poll(one).status, 404);
  assert.equal(t.poll(two).body.status, "pending");
  assert.equal(t.signups.reject(t.created[0].id).status, "rejected");
  assert.deepEqual(t.poll(two).body, { status: "rejected" });
  assert.equal(t.signups.list("pending").length, 0);
  assert.equal(t.signups.list("all").length, 1);
  assert.equal(t.poll((await t.signIn()).body.request).body.status, "rejected");
  assert.equal(t.created.length, 1);
  assert.equal(t.poll("nope").status, 404);
  assert.equal(t.poll(undefined).status, 404);
  assert.equal(t.signups.approve("missing"), null);
});

test("other modes are unchanged; a mirror never takes a new user", async () => {
  for (const mode of ["approval", "open", "invite_only"]) {
    const t = setup(mode);
    const r = await t.signIn({ isMirror: true });
    assert.equal(r.status, 503);
    assert.equal(t.created.length, 0);
    assert.equal(t.accounts.findByGoogleSub("g-1"), null);
  }
  assert.equal((await setup("open").signIn()).status, 200);
  assert.equal((await setup("disabled").signIn()).body.error, "registration_disabled");
  const t = setup("invite_only");
  assert.equal((await t.signIn()).body.error, "invite_required");
  const { code, uid } = t.invites.create("Sara");
  assert.equal((await t.signIn({ inviteCode: code })).body.uid, uid);
  // An existing account signs in on a mirror, and in approval mode.
  t.invites.setRegistrationMode("approval");
  assert.equal((await t.signIn({ isMirror: true })).status, 200);
  assert.equal((await t.signIn()).status, 200);
});

const env = { GOOGLE_DESKTOP_CLIENT_ID: "desk-id", GOOGLE_DESKTOP_CLIENT_SECRET: "test-secret" };
const good = { code: "c0de", codeVerifier: "v".repeat(43), redirectUri: "http://127.0.0.1:5123/cb" };

test("desktop: the code is exchanged for an ID token that signs in", async () => {
  let sent;
  const fetchImpl = async (url, init) => {
    sent = { url, form: Object.fromEntries(new URLSearchParams(init.body)) };
    return new Response(JSON.stringify({ id_token: idToken({ aud: "desk-id" }) }));
  };
  const r = await exchangeDesktopCode(good, { env, fetchImpl });
  assert.equal(sent.url, "https://oauth2.googleapis.com/token");
  assert.deepEqual(sent.form, {
    client_id: "desk-id", client_secret: "test-secret", grant_type: "authorization_code",
    code: "c0de", code_verifier: good.codeVerifier, redirect_uri: good.redirectUri,
  });
  const v = new GoogleVerifier({ clientIds: googleClientIds(env), fetchImpl: jwks([A]), now: () => NOW });
  assert.equal((await v.verify(r.idToken)).sub, "g-1");
});

test("desktop: off without its settings; bad input and refusals", async () => {
  const never = async () => assert.fail("no call expected");
  assert.deepEqual(await exchangeDesktopCode(good, { env: {}, fetchImpl: never }), { status: 503, error: "desktop_google_off" });
  for (const redirectUri of ["https://127.0.0.1:1/x", "http://evil.example:80/", "http://127.0.0.1/", "http://localhost:80@evil.example/", undefined])
    assert.equal((await exchangeDesktopCode({ ...good, redirectUri }, { env, fetchImpl: never })).error, "bad_redirect_uri", redirectUri);
  assert.equal((await exchangeDesktopCode({ ...good, code: "" }, { env, fetchImpl: never })).status, 400);
  const refused = async () => new Response('{"error":"invalid_grant"}', { status: 400 });
  assert.deepEqual(await exchangeDesktopCode(good, { env, fetchImpl: refused }), { status: 401, error: "bad_google_code" });
  const down = async () => { throw new Error("offline"); };
  assert.equal((await exchangeDesktopCode(good, { env, fetchImpl: down })).status, 502);
});

function makeBot(signups) {
  const bot = new TelegramBot({ token: "t", dir: tmp(), dashboardUrl: "https://example.test/", commands: {}, chatIds: ["7"], signups });
  const sent = [];
  bot.call = async (method, body) => (sent.push({ method, body }), {});
  return { bot, sent };
}
const press = (data, chat = 7, from = chat, type = "private") => ({
  id: "cb1", data, from: { id: from, first_name: "Mahan" }, message: { message_id: 5, chat: { id: chat, type } },
});

test("telegram: a new request is sent with buttons; Approve decides and edits it", async () => {
  const t = setup();
  const { bot, sent } = makeBot(t.signups);
  await t.signIn();
  const id = t.created[0].id;
  await bot.notifySignup(t.created[0]);
  assert.match(sent[0].body.text, /Sara K\nsara\.k@example\.com\n12-22 15:30/);
  assert.deepEqual(sent[0].body.reply_markup.inline_keyboard[0].map((b) => b.callback_data), [`su:a:${id}`, `su:r:${id}`]);

  sent.length = 0;
  await bot.handle({ text: "/signups", chat: { id: 7, type: "private" } });
  assert.equal(sent.length, 1);
  assert.ok(sent[0].body.reply_markup.inline_keyboard);

  sent.length = 0;
  await bot.handleCallback(press(`su:a:${id}`));
  assert.equal(t.signups.list()[0].status, "approved");
  assert.ok(t.accounts.findByGoogleSub("g-1"));
  assert.deepEqual(sent.map((s) => s.method), ["answerCallbackQuery", "editMessageText"]);
  assert.match(sent[1].body.text, /Approved by Mahan/);
  assert.equal(sent[1].body.message_id, 5);
});

test("telegram: Reject; presses from anyone else are ignored", async () => {
  const t = setup();
  const { bot, sent } = makeBot(t.signups);
  await t.signIn();
  const id = t.created[0].id;
  for (const cq of [press(`su:a:${id}`, 8), press(`su:a:${id}`, 7, 8), press(`su:a:${id}`, 7, 7, "group")]) await bot.handleCallback(cq);
  assert.equal(sent.length, 0);
  assert.equal(t.signups.list()[0].status, "pending");
  await bot.handleCallback(press(`su:r:${id}`));
  assert.equal(t.signups.list()[0].status, "rejected");
  assert.match(sent.at(-1).body.text, /Rejected/);
});

test("an approved Google user is in the Users list, can't be redeemed, and can be blocked", async () => {
  const t = setup();
  await t.signIn();
  const r = t.signups.approve(t.created[0].id, "dashboard");
  const entry = t.invites.list().find((e) => e.uid === r.uid);
  assert.ok(entry, "listed");
  assert.equal(entry.source, "google");
  assert.equal(t.invites.redeem(entry.code), null); // nobody can use its code
  assert.ok(!t.invites.disabledUids().includes(r.uid));
  t.invites.setDisabled(r.uid, true);
  assert.ok(t.invites.disabledUids().includes(r.uid));
  // Approving again adds no second entry.
  t.signups.approve(r.id, "again");
  assert.equal(t.invites.list().filter((e) => e.uid === r.uid).length, 1);
});

test("someone already in with a friend's invite signs up with Google on that uid, even in approval mode", async () => {
  const t = setup("approval");
  const inviter = "999999999999";
  const inv = t.invites.createForUser(inviter, "Friend");
  t.invites.redeem(inv.code); // the friend's device now holds a token for inv.uid
  const r = await t.signIn({ holderUid: inv.uid });
  assert.equal(r.status, 200);
  assert.equal(r.body.uid, inv.uid);
  assert.equal(r.body.created, true);
  assert.equal(t.created.length, 0, "no approval request");
  // An unknown uid (no invite) still waits for the admin.
  const t2 = setup("approval");
  assert.equal((await t2.signIn({ holderUid: "123456789abc" })).status, 202);
  // A blocked invite does not let them in.
  const t3 = setup("approval");
  const inv3 = t3.invites.createForUser(inviter, "Friend");
  t3.invites.redeem(inv3.code);
  t3.invites.setDisabled(inv3.code, true);
  assert.equal((await t3.signIn({ holderUid: inv3.uid })).status, 202);
});

const gmail = (claims = {}) => verifier().verify(idToken({ email: "Sara.K@gmail.com", ...claims }));

test("Google opens the account made by a code to the same address, in every mode", async () => {
  for (const mode of ["approval", "invite_only", "open", "disabled"]) {
    const t = setup(mode);
    const uid = "aaaaaaaaaaaa";
    const { username } = t.accounts.loginOrRegisterEmail({ email: "sara.k@gmail.com", uid });
    const r = await t.signIn({ verified: await gmail() });
    assert.equal(r.status, 200, mode);
    assert.deepEqual([r.body.uid, r.body.username, r.body.created], [uid, username, false]);
    assert.equal(t.accounts.findByGoogleSub("g-1").uid, uid, "linked");
    assert.equal(t.created.length, 0);
    assert.equal((await t.signIn({ verified: await gmail() })).body.uid, uid, "and again");
  }
});

test("a code to the address of a Google account opens that account", async () => {
  const t = setup("open");
  const g = await t.signIn({ verified: await gmail() });
  const r = t.accounts.loginOrRegisterEmail({ email: "sara.k@gmail.com", uid: "bbbbbbbbbbbb" });
  assert.deepEqual([r.uid, r.created], [g.body.uid, false]);
});

test("no joining by email: an address Google doesn't run, another Google account, a blocked account", async () => {
  const other = setup("open");
  other.accounts.loginOrRegisterEmail({ email: "sara.k@example.com", uid: "aaaaaaaaaaaa" });
  assert.notEqual((await other.signIn()).body.uid, "aaaaaaaaaaaa");
  const work = setup("open"); // a Workspace address is run by Google
  work.accounts.loginOrRegisterEmail({ email: "sara.k@example.com", uid: "aaaaaaaaaaaa" });
  assert.equal((await work.signIn({ verified: await verifier().verify(idToken({ hd: "example.com" })) })).body.uid, "aaaaaaaaaaaa");
  const two = setup("open");
  const first = await two.signIn({ verified: await gmail() });
  assert.notEqual((await two.signIn({ verified: await gmail({ sub: "g-2" }) })).body.uid, first.body.uid);
  assert.equal(two.accounts.findByGoogleSub("g-1").uid, first.body.uid, "its Google link stays");
  const blocked = setup("open");
  blocked.accounts.loginOrRegisterEmail({ email: "sara.k@gmail.com", uid: "aaaaaaaaaaaa" });
  assert.equal((await blocked.signIn({ verified: await gmail(), isBlocked: () => true })).status, 403);
  assert.equal(blocked.accounts.findByGoogleSub("g-1"), null, "not linked");
});

test("approval: asked by Google and by a code to the same address, both approved: one account", async () => {
  for (const googleFirst of [true, false]) {
    const t = setup();
    await t.signIn({ verified: await gmail() });
    t.signups.requestEmail("sara.k@gmail.com");
    const ids = t.created.map((r) => r.id);
    if (!googleFirst) ids.reverse();
    const [a, b] = ids.map((id) => t.signups.approve(id, "admin"));
    assert.equal(a.uid, b.uid);
    assert.equal((await t.signIn({ verified: await gmail() })).body.uid, a.uid);
  }
});
