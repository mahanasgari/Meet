import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountSafety } from "../src/account_safety.js";
import { AccountStore } from "../src/accounts.js";
import { InviteStore } from "../src/invites.js";
import { Revocations, verifyAnyUserToken } from "../src/sessions.js";
import { SharedDocs, docsBackend } from "../src/shared_docs.js";
import { SignupStore, pollSignup } from "../src/signups.js";
import { signupText } from "../src/telegram_bot.js";
import { CodeStore, NotifyClient, VerifyService, normalizeEmail, normalizePhone } from "../src/verify_codes.js";
import { createNotifyServer, dotStuff, sendMail, sendSms } from "../../deploy/iran-notify/mp-notify.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "verify-"));
const PHONE = "09121234567";
const PW = "password1";
const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
const quiet = { log() {}, error() {} };

test("phone and email normalization", () => {
  for (const p of [PHONE, "9121234567", "+989121234567", "00989121234567", " 0912 123-4567 ", "۰۹۱۲۱۲۳۴۵۶۷", "٠٩١٢١٢٣٤٥٦٧", "+۹۸۹۱۲۱۲۳۴۵۶۷"])
    assert.equal(normalizePhone(p), PHONE, p);
  for (const p of ["", "0912123456", "091212345678", "02112345678", "+19121234567", "989121234567", "0912123456a", null, 9121234567, `${PHONE};x`])
    assert.equal(normalizePhone(p), null, String(p));
  assert.equal(normalizeEmail(" Sara.K+x@Example.COM "), "sara.k+x@example.com");
  for (const e of ["", "a@b", "a b@x.com", "a@x.com,b@x.com", "a@x.com\r\nBcc: c@d.com", "a..b@x.com", "<a@x.com>", 5])
    assert.equal(normalizeEmail(e), null, String(e));
});

test("codes: hashed, expire, five tries, used once", () => {
  let now = 1_000_000;
  const s = new CodeStore({ now: () => now });
  const { code } = s.issue("k");
  assert.match(code, /^\d{6}$/);
  assert.ok(!JSON.stringify([...s.codes.values()]).includes(code));
  assert.equal(s.check("k", code), "ok");
  assert.equal(s.check("k", code), "expired");
  const b = s.issue("k").code;
  const wrong = b === "000000" ? "000001" : "000000";
  for (let i = 0; i < 4; i++) assert.equal(s.check("k", wrong), "wrong");
  assert.equal(s.check("k", wrong), "locked");
  assert.equal(s.check("k", b), "expired");
  const c = s.issue("k").code;
  now += 10 * 60_000;
  assert.equal(s.check("k", c), "expired");
});

test("send limits: cooldown, per target a day, per address an hour, daily SMS cap", () => {
  let now = 0;
  const s = new CodeStore({ now: () => now, smsDailyCap: 3 });
  const go = (o) => s.reserve(o).refused?.body;
  assert.equal(go({ target: "a" }), undefined);
  assert.deepEqual(go({ target: "a" }), { error: "too_soon", retryAfter: 60 });
  for (let i = 1; i < 5; i++) {
    now += 60_000;
    assert.equal(go({ target: "a" }), undefined);
  }
  now += 60_000;
  assert.equal(go({ target: "a" }).error, "too_many_codes");
  now += 86_400_000;
  assert.equal(go({ target: "a" }), undefined);

  for (let i = 0; i < 60; i++) assert.equal(go({ target: `ip${i}`, ip: "1.1.1.1" }), undefined);
  assert.equal(go({ target: "ip60", ip: "1.1.1.1" }).error, "too_many_attempts");
  assert.equal(go({ target: "ip60", ip: "2.2.2.2" }), undefined);
  now += 3600_000;
  assert.equal(go({ target: "ip61", ip: "1.1.1.1" }), undefined);

  const first = s.reserve({ target: "s1", sms: true });
  s.reserve({ target: "s2", sms: true });
  s.reserve({ target: "s3", sms: true });
  assert.deepEqual(s.reserve({ target: "s4", sms: true }).refused, { status: 503, body: { error: "sms_limit" } });
  assert.equal(go({ target: "mail" }), undefined);
  first.release(); // nothing was sent: neither the cap nor the cooldown counts it
  assert.equal(go({ target: "s1", sms: true }), undefined);
});

function setup({ mode = "approval", sms = true, email = true, result = "sent", credit = 1e9 } = {}) {
  const dir = tmp();
  const docs = new SharedDocs(join(dir, "shared.db"));
  const accounts = new AccountStore({ dir, backend: docsBackend(docs, "accounts") });
  const invites = new InviteStore(dir);
  invites.setRegistrationMode(mode);
  const created = [];
  const signups = new SignupStore({ accounts, invites, backend: docsBackend(docs, "signup_requests"), onNew: (r) => created.push(r) });
  const t = { dir, accounts, invites, signups, created, now: Date.parse("2026-12-23T10:00:00Z"), blocked: new Set(), sent: [], alerts: [], result, credit, creditCalls: 0 };
  const clock = () => t.now;
  const safety = new AccountSafety({ sessionKey: "sk", legacyKey: "api", accounts, invites, signups, revocations: new Revocations({ docs, now: clock }), dataDir: dir, now: clock });
  const notify = {
    sms: async (to, code) => (t.sent.push({ to, code }), t.result),
    mail: async (m) => (t.sent.push({ to: m.to, code: /\d{6}/.exec(m.subject)?.[0], mail: m }), t.result),
    credit: async () => (t.creditCalls++, t.credit),
  };
  const isBlocked = (uid) => t.blocked.has(uid);
  const verify = new VerifyService({ accounts, invites, signups, safety, isBlocked, notify, sms, email, alert: async (x) => (t.alerts.push(x), true), log: quiet, now: clock });
  let ip = 0;
  t.call = async (sub, body, uid = null, session = null) => {
    const r = await verify.route(sub, { body, uid, session, ip: `ip${ip++}` });
    await verify.idle();
    return r;
  };
  t.code = () => t.sent.at(-1).code;
  t.other = () => (t.code() === "000000" ? "000001" : "000000");
  t.wait = (ms = 61_000) => (t.now += ms);
  t.poll = (request) => pollSignup({ request, signups, accounts, isBlocked, makeToken: (uid) => safety.issue(uid) });
  t.session = (token) => verifyAnyUserToken({ sessionKey: "sk", legacyKey: "api", token, now: t.now });
  Object.assign(t, { safety, verify });
  return t;
}

const signIn = async (t, phone = PHONE) => {
  await t.call("sms/start", { phone });
  return t.call("sms/verify", { phone, code: t.code() });
};

test("sms sign-in, approval: request, poll, approve, then a normal login", async () => {
  const t = setup();
  assert.deepEqual(await t.call("sms/start", { phone: "+989121234567" }), { status: 200, body: { sent: true } });
  assert.equal(t.sent[0].to, PHONE);
  assert.deepEqual(await t.call("sms/verify", { phone: PHONE, code: t.other() }), { status: 400, body: { error: "wrong_code" } });
  const r = await t.call("sms/verify", { phone: PHONE, code: t.code() });
  assert.equal(r.status, 202);
  assert.deepEqual(Object.keys(r.body), ["pending", "request", "phone"]);
  assert.equal(r.body.phone, PHONE);
  assert.equal(t.created.length, 1);
  assert.match(signupText(t.created[0]), /📱 09121234567\n/);
  assert.deepEqual(t.poll(r.body.request), { status: 200, body: { status: "pending" } });
  assert.equal(t.accounts.findByPhone(PHONE), null);

  const done = t.signups.approve(t.created[0].id, "dashboard");
  const p = t.poll(r.body.request);
  assert.equal(p.body.status, "approved");
  assert.match(p.body.username, /^user\d{4,}$/);
  assert.equal(p.body.name, p.body.username);
  assert.equal(p.body.uid, done.uid);
  assert.equal(t.session(p.body.token).uid, done.uid);
  assert.equal(t.invites.list().find((e) => e.uid === done.uid).source, "phone");

  t.wait();
  const again = await signIn(t);
  assert.equal(again.status, 200);
  assert.deepEqual(Object.keys(again.body), ["token", "name", "username", "uid", "created"]);
  assert.equal(again.body.uid, done.uid);
  assert.equal(again.body.created, false);
  t.blocked.add(done.uid);
  t.wait();
  assert.deepEqual((await signIn(t)).body, { error: "blocked" });
});

test("sms sign-in: open creates, invite_only and disabled refuse, known users still get in", async () => {
  const open = setup({ mode: "open" });
  const r = await signIn(open);
  assert.equal(r.status, 200);
  assert.equal(r.body.created, true);
  assert.ok(r.body.recoveryCode);
  assert.equal(open.accounts.findByPhone(PHONE).noPassword, true);
  assert.deepEqual(await signIn(setup({ mode: "invite_only" })), { status: 403, body: { error: "invite_required" } });
  assert.deepEqual(await signIn(setup({ mode: "disabled" })), { status: 403, body: { error: "registration_disabled" } });
  open.invites.setRegistrationMode("disabled");
  open.wait();
  assert.equal((await signIn(open)).status, 200);

  // A phone-only account deletes itself after signing in by SMS.
  open.wait();
  const fresh = (await signIn(open)).body;
  const session = open.session(fresh.token);
  assert.deepEqual(await open.safety.route("delete", { session: { ...session, sid: "000000000000" }, body: {} }), { status: 403, body: { error: "reauth_needed" } });
  assert.equal((await open.safety.route("delete", { session, body: {} })).status, 200);
  assert.equal(open.accounts.findByPhone(PHONE), null);
});

test("linking a phone and an email", async () => {
  const t = setup();
  const a = t.accounts.registerOpen({ username: "sara", password: PW });
  const b = t.accounts.registerOpen({ username: "omid", password: PW });
  assert.deepEqual(await t.call("phone/start", { password: PW, phone: "123" }, a.uid), { status: 400, body: { error: "bad_phone" } });
  assert.deepEqual(await t.call("phone/start", { password: PW, phone: PHONE }, "cccccccccccc"), { status: 403, body: { error: "no_account" } });
  assert.equal(t.sent.length, 0);
  assert.equal((await t.call("phone/start", { password: PW, phone: PHONE }, a.uid)).status, 200);
  // The code is for this account only.
  assert.deepEqual((await t.call("phone/verify", { password: PW, phone: PHONE, code: t.code() }, b.uid)).body, { error: "code_expired" });
  assert.deepEqual(await t.call("phone/verify", { password: PW, phone: PHONE, code: t.code() }, a.uid), { status: 200, body: { ok: true, phone: PHONE } });
  t.wait();
  await t.call("phone/start", { password: PW, phone: PHONE }, b.uid);
  assert.deepEqual(await t.call("phone/verify", { password: PW, phone: PHONE, code: t.code() }, b.uid), { status: 409, body: { error: "phone_taken" } });

  assert.equal((await t.call("email/start", { password: PW, email: "Sara@Example.com" }, a.uid)).status, 200);
  const { mail } = t.sent.at(-1);
  assert.equal(mail.to, "sara@example.com");
  assert.equal(mail.subject, `MiniPlayer code: ${t.code()}`);
  assert.ok(mail.text.includes(t.code()) && /[آ-ی]/.test(mail.text));
  for (let i = 0; i < 4; i++) assert.equal((await t.call("email/verify", { password: PW, email: mail.to, code: t.other() }, a.uid)).body.error, "wrong_code");
  assert.deepEqual(await t.call("email/verify", { password: PW, email: mail.to, code: t.other() }, a.uid), { status: 429, body: { error: "too_many_tries" } });
  t.wait();
  await t.call("email/start", { password: PW, email: mail.to }, a.uid);
  assert.deepEqual(await t.call("email/verify", { password: PW, email: mail.to, code: t.code() }, a.uid), { status: 200, body: { ok: true, email: "sara@example.com" } });
  assert.equal(t.accounts.profile("sara").email, "sara@example.com");
  assert.equal(t.accounts.findByEmail("sara@example.com").uid, a.uid);
  t.wait();
  await t.call("email/start", { password: PW, email: mail.to }, b.uid);
  assert.deepEqual((await t.call("email/verify", { password: PW, email: mail.to, code: t.code() }, b.uid)).body, { error: "email_taken" });
  // Kept across a restart, next to accounts without them.
  const again = new AccountStore({ dir: t.dir });
  assert.equal(again.findByPhone(PHONE).uid, a.uid);
  assert.equal(again.profile("omid").phone, null);
});

test("linking needs the password: missing, wrong (counted), before any send", async () => {
  const t = setup();
  const a = t.accounts.registerOpen({ username: "sara", password: PW });
  const session = t.session(t.safety.issue(a.uid));
  const routes = [["phone/start", { phone: PHONE }], ["phone/verify", { phone: PHONE, code: "123456" }], ["email/start", { email: "a@x.com" }], ["email/verify", { email: "a@x.com", code: "123456" }]];
  for (const [sub, body] of routes)
    assert.deepEqual(await t.call(sub, body, a.uid, session), { status: 400, body: { error: "password_required" } }, sub);
  for (const [sub, body] of routes)
    assert.deepEqual(await t.call(sub, { ...body, password: "nope-nope" }, a.uid, session), { status: 401, body: { error: "wrong_password" } }, sub);
  assert.equal(t.sent.length, 0);
  // A wrong password leaves the code usable.
  await t.call("phone/start", { phone: PHONE, password: PW }, a.uid, session);
  // Five wrong passwords: the same limit as for logins.
  for (let i = 0; i < 5; i++)
    assert.equal((await t.call("phone/verify", { phone: PHONE, code: t.code(), password: "nope-nope" }, a.uid, session)).status, 401);
  const locked = await t.call("phone/verify", { phone: PHONE, code: t.code(), password: PW }, a.uid, session);
  assert.equal(locked.status, 429);
  assert.equal(t.safety.attempt("sara", () => a.uid).status, 429);
  t.wait(15 * 60_000);
  await t.call("phone/start", { phone: PHONE, password: PW }, a.uid, session);
  assert.equal((await t.call("phone/verify", { phone: PHONE, code: t.code(), password: PW }, a.uid, session)).status, 200);
});

test("without a password: only right after a real sign-in", async () => {
  const t = setup({ mode: "open" });
  const google = t.accounts.loginOrRegisterGoogle({ googleSub: "g1", googleEmail: "g@x.com", uid: "bbbbbbbbbbbb" });
  const phone = (await signIn(t)).body;
  for (const [uid, fresh] of [
    [phone.uid, phone.token],
    [google.uid, (() => { const k = t.safety.issue(google.uid); t.safety.noteGoogleLogin(k); return k; })()],
  ]) {
    const stale = t.session(t.safety.issue(uid)); // a token nobody just signed in for
    for (const session of [stale, null])
      assert.deepEqual(await t.call("email/start", { email: "n@x.com" }, uid, session), { status: 403, body: { error: "reauth_needed" } });
    assert.equal((await t.call("email/start", { email: `${uid}@x.com` }, uid, t.session(fresh))).status, 200);
  }
  t.wait(11 * 60_000);
  assert.equal((await t.call("phone/start", { phone: "09350000000" }, phone.uid, t.session(phone.token))).body.error, "reauth_needed");
});

test("a change is told to the earlier email; failures are ignored", async () => {
  const t = setup();
  const a = t.accounts.registerOpen({ username: "sara", password: PW });
  const link = async (channel, value) => {
    t.wait();
    const body = { [channel]: value, password: PW };
    await t.call(`${channel}/start`, body, a.uid);
    const from = t.sent.length;
    const r = await t.call(`${channel}/verify`, { ...body, code: t.code() }, a.uid);
    assert.equal(r.status, 200);
    return t.sent.slice(from).map((x) => [x.to, x.mail?.subject]);
  };
  assert.deepEqual(await link("phone", PHONE), [], "no email yet");
  assert.deepEqual(await link("email", "old@x.com"), [], "the first one");
  assert.deepEqual(await link("email", "old@x.com"), [], "the same again");
  assert.deepEqual(await link("email", "new@x.com"), [["old@x.com", "MiniPlayer: your email was changed"]]);
  assert.deepEqual(await link("phone", "09350000000"), [["new@x.com", "MiniPlayer: your phone was changed"]]);
  const mail = t.verify.notify.mail;
  t.verify.notify.mail = async (m) => {
    if (m.subject.includes("changed")) throw new Error("relay down");
    return mail(m);
  };
  assert.deepEqual(await link("email", "third@x.com"), []);
  assert.equal(t.accounts.profile("sara").email, "third@x.com");
});

test("reset by email, then by phone: new password, other sessions signed out", async () => {
  const t = setup();
  const a = t.accounts.registerOpen({ username: "sara", password: "password1" });
  t.accounts.setPhone(a.uid, PHONE);
  t.accounts.setEmail(a.uid, "sara@example.com");
  const old = t.safety.issue(a.uid);
  t.wait();

  assert.deepEqual(await t.call("reset/start", { login: "@Sara" }), { status: 200, body: { sent: true } });
  assert.equal(t.sent.at(-1).to, "sara@example.com", "email first");
  assert.deepEqual((await t.call("reset/finish", { login: "sara", code: t.code(), newPassword: "short" })).body, { error: "bad_password" });
  const r = await t.call("reset/finish", { login: "sara@example.com", code: t.code(), newPassword: "password2" });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body), ["token", "username", "uid"]);
  assert.equal(t.accounts.login({ username: "sara", password: "password2" }), a.uid);
  assert.ok(t.safety.revocations.isRevoked(t.session(old)));
  assert.ok(!t.safety.revocations.isRevoked(t.session(r.body.token)));

  const p = setup({ email: false });
  const b = p.accounts.registerOpen({ username: "omid", password: "password1" });
  p.accounts.setPhone(b.uid, PHONE);
  p.accounts.setEmail(b.uid, "omid@example.com");
  await p.call("reset/start", { login: "+989121234567" });
  assert.equal(p.sent.at(-1).to, PHONE);
  assert.equal((await p.call("reset/finish", { login: PHONE, code: p.code(), newPassword: "password2" })).status, 200);
});

test("reset: unknown logins answer the same, wrong codes count against the username", async () => {
  const t = setup();
  const a = t.accounts.registerOpen({ username: "sara", password: "password1" });
  t.accounts.setPhone(a.uid, PHONE);
  t.accounts.registerOpen({ username: "nocontact", password: "password1" });
  for (const login of ["ghost", "09350000000", "x@y.com", "nocontact"]) {
    assert.deepEqual(await t.call("reset/start", { login }), { status: 200, body: { sent: true } });
    assert.equal((await t.call("reset/start", { login })).body.error, "too_soon");
  }
  assert.equal(t.sent.length, 0);
  await t.call("reset/start", { login: "sara" });
  assert.equal(t.sent.length, 1);
  for (const login of ["sara", "ghost"]) {
    for (let i = 0; i < 5; i++)
      assert.deepEqual(await t.call("reset/finish", { login, code: t.other(), newPassword: "password2" }), { status: 400, body: { error: "wrong_code" } });
    const r = await t.call("reset/finish", { login, code: t.code(), newPassword: "password2" });
    assert.equal(r.status, 429);
    assert.equal(r.body.error, "too_many_attempts");
  }
  // The same limit as password guesses.
  assert.equal(t.safety.attempt("sara", () => a.uid).status, 429);
});

test("switched off: 503 and no send; a failed send keeps no code, an unknown one does", async () => {
  const off = setup({ sms: false, email: false });
  assert.deepEqual(off.verify.features(), { sms: false, email: false });
  for (const sub of ["phone/start", "phone/verify", "sms/start", "sms/verify", "reset/start", "reset/finish"])
    assert.deepEqual(await off.call(sub, { phone: PHONE, login: "a" }), { status: 503, body: { error: "sms_off" } }, sub);
  for (const sub of ["email/start", "email/verify"]) assert.deepEqual((await off.call(sub, {})).body, { error: "email_off" });
  assert.equal(off.sent.length, 0);
  assert.equal(VerifyService.fromEnv({}, { SMS_ENABLED: "1", EMAIL_ENABLED: "1" }).sms, false, "needs NOTIFY_URL");
  assert.deepEqual(VerifyService.fromEnv({}, { NOTIFY_URL: "http://x", SMS_ENABLED: "1" }).features(), { sms: true, email: false });

  const t = setup({ mode: "open", result: "failed" });
  assert.deepEqual(await t.call("sms/start", { phone: PHONE }), { status: 502, body: { error: "send_failed" } });
  assert.equal((await t.call("sms/verify", { phone: PHONE, code: t.code() })).body.error, "code_expired");
  t.result = "unknown"; // and no cooldown left over from the failure
  assert.equal((await t.call("sms/start", { phone: PHONE })).status, 200);
  assert.equal((await t.call("sms/verify", { phone: PHONE, code: t.code() })).status, 200);
  assert.equal(t.sent.length, 2, "never sent again by itself");
});

test("low credit: asked at most hourly, the admin told once a day", async () => {
  const t = setup({ credit: 100 });
  await t.call("sms/start", { phone: "09120000001" });
  await t.call("sms/start", { phone: "09120000002" });
  assert.equal(t.creditCalls, 1);
  assert.equal(t.alerts.length, 1);
  assert.match(t.alerts[0], /100 rial/);
  t.wait(3600_000);
  await t.call("sms/start", { phone: "09120000003" });
  assert.equal(t.creditCalls, 2);
  assert.equal(t.alerts.length, 1);
  t.wait(86_400_000);
  await t.call("sms/start", { phone: "09120000004" });
  assert.equal(t.alerts.length, 2);
});

test("the new account routes are never answered by a mirror itself", () => {
  const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const local = new RegExp(/const LOCAL_WHEN_HOME_DOWN =\s*\/(.*)\/;/.exec(src)[1]);
  for (const sub of ["phone/start", "email/verify", "sms/start", "sms/verify", "reset/start", "reset/finish", "signup/poll"])
    assert.ok(!local.test(`/account/${sub}`), sub);
});

// --- The relay (deploy/iran-notify)

const answer = (text, status = 200) => async () => new Response(text, { status });

test("amootSMS: the request; an empty body is unknown", async () => {
  let got;
  const fetchImpl = async (url, init) => ((got = { url, init }), new Response('{"Status":"Success","Data":[]}'));
  const args = { mobile: PHONE, code: "123456", token: "tok", pattern: "8048" };
  assert.deepEqual(await sendSms({ ...args, fetchImpl }), { ok: true, status: "Success" });
  assert.equal(got.url, "https://portal.amootsms.com/rest/SendQuickOTP");
  assert.equal(got.init.headers.Authorization, "tok");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(got.init.body)), { Mobile: PHONE, CodeLength: "6", OptionalCode: "123456", PatternCodeID: "8048" });
  assert.deepEqual(await sendSms({ ...args, fetchImpl: answer("") }), { ok: false, status: "unknown" });
  assert.deepEqual(await sendSms({ ...args, fetchImpl: answer('{"Status":"InvalidToken"}') }), { ok: false, status: "InvalidToken" });
  assert.deepEqual(await sendSms({ ...args, fetchImpl: answer("<html>", 500) }), { ok: false, status: "error" });
  const refused = async () => { throw Object.assign(new Error("x"), { cause: { code: "ECONNREFUSED" } }); };
  assert.equal((await sendSms({ ...args, fetchImpl: refused })).status, "error");
  const timeout = async () => { throw new Error("timeout"); };
  assert.equal((await sendSms({ ...args, fetchImpl: timeout })).status, "unknown");
});

function fakeSmtp({ rcpt = "250 ok" } = {}) {
  const seen = { commands: [], data: "" };
  const server = net.createServer((s) => {
    let buffer = "";
    let inData = false;
    s.setEncoding("utf8");
    s.write("220 fake ESMTP\r\n");
    s.on("error", () => {});
    s.on("data", (c) => {
      buffer += c;
      let end;
      while ((end = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            s.write("250 queued\r\n");
          } else seen.data += `${line}\r\n`;
          continue;
        }
        seen.commands.push(line);
        if (line.startsWith("EHLO")) s.write("250-fake\r\n250 8BITMIME\r\n");
        else if (line.startsWith("RCPT")) s.write(`${rcpt}\r\n`);
        else if (line === "DATA") (inData = true), s.write("354 go\r\n");
        else if (line === "QUIT") s.end("221 bye\r\n");
        else s.write("250 ok\r\n");
      }
    });
  });
  return { server, seen };
}

test("SMTP client: the conversation and the message", async (t) => {
  const { server, seen } = fakeSmtp();
  const port = await listen(server);
  t.after(() => server.close());
  await sendMail({ port, to: "a@example.com", subject: "کد تأیید مینی‌پلیر، یک عنوان بلند برای آزمایش", text: "سلام\n.dot", html: "<p>۱</p>" });
  assert.deepEqual(seen.commands.slice(0, 4), ["EHLO mail.miniplayer.ir", "MAIL FROM:<no-reply@miniplayer.ir>", "RCPT TO:<a@example.com>", "DATA"]);
  assert.match(seen.data, /^From: MiniPlayer <no-reply@miniplayer\.ir>\r\nTo: a@example\.com\r\nSubject: =\?UTF-8\?B\?/);
  assert.match(seen.data, /\r\nMessage-ID: <[a-f0-9]+@miniplayer\.ir>\r\n/);
  assert.match(seen.data, /\r\nDate: \w{3}, \d\d \w{3} \d{4} [\d:]{8} \+0000\r\n/);
  assert.match(seen.data, /Content-Type: multipart\/alternative/);
  const subject = [...seen.data.split("\r\nDate:")[0].matchAll(/=\?UTF-8\?B\?([^?]*)\?=/g)].map((m) => Buffer.from(m[1], "base64").toString()).join("");
  assert.equal(subject, "کد تأیید مینی‌پلیر، یک عنوان بلند برای آزمایش");
  assert.ok(seen.data.includes(Buffer.from("سلام\n.dot").toString("base64")));
  assert.equal(dotStuff(".a\r\nb\r\n.c\r\n"), "..a\r\nb\r\n..c\r\n");
  await assert.rejects(sendMail({ port, to: "a@example.com>\r\nRCPT TO:<b@x.com", subject: "s", text: "t" }), /bad_to/);
});

test("home's client through a fake relay; key checked; refusals reported", async (t) => {
  const smtp = fakeSmtp({ rcpt: "550 no" });
  const smtpPort = await listen(smtp.server);
  let amoot = '{"Status":"Success"}';
  const fetchImpl = async (url) => new Response(url.endsWith("/AccountStatus") ? '{"Status":"Success","RemaindCredit":5000}' : amoot);
  const env = { NOTIFY_KEY: "k", AMOOTSMS_TOKEN: "tok", AMOOTSMS_OTP_PATTERN: "8048" };
  const relay = createNotifyServer({ env, fetchImpl, smtp: { port: smtpPort }, log: quiet });
  const port = await listen(relay);
  t.after(() => (relay.close(), smtp.server.close()));
  const url = `http://127.0.0.1:${port}/_notify`;
  const client = new NotifyClient({ url, key: "k", log: quiet });
  assert.equal(await client.sms(PHONE, "123456"), "sent");
  amoot = "";
  assert.equal(await client.sms(PHONE, "123456"), "unknown");
  amoot = '{"Status":"LowCredit"}';
  assert.equal(await client.sms(PHONE, "123456"), "failed");
  assert.equal(await client.sms("123", "123456"), "failed");
  assert.equal(await client.credit(), 5000);
  assert.equal(await client.mail({ to: "a@example.com", subject: "s", text: "t" }), "failed");
  assert.equal(await new NotifyClient({ url, key: "wrong", log: quiet }).sms(PHONE, "123456"), "failed");
  assert.equal((await fetch(`${url}/sms/credit`)).status, 401);
  assert.equal(await new NotifyClient({ url: "http://127.0.0.1:1/_notify", log: quiet }).sms(PHONE, "123456"), "failed");
});

test("the relay's self-signed certificate is trusted through NOTIFY_CA, by name", async (t) => {
  const dir = tmp();
  const key = join(dir, "k.pem");
  const crt = join(dir, "c.pem");
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=mp-iran-api", "-keyout", key, "-out", crt], { stdio: "ignore" });
  } catch {
    return t.skip("no openssl");
  }
  const server = https.createServer({ key: readFileSync(key), cert: readFileSync(crt) }, (req, res) => res.end('{"ok":true}'));
  const port = await listen(server);
  t.after(() => server.close());
  const env = { NOTIFY_URL: `https://127.0.0.1:${port}/_notify`, NOTIFY_KEY: "k" };
  assert.equal(await NotifyClient.fromEnv({ ...env, NOTIFY_CA: crt }, quiet).sms(PHONE, "123456"), "sent");
  assert.equal(await NotifyClient.fromEnv(env, quiet).sms(PHONE, "123456"), "failed");
});

test("email sign-in: approval request, approve, then a code logs in; Google-made accounts too", async () => {
  const t = setup();
  const mail = "Nima@Example.com";
  assert.deepEqual(await t.call("mail/start", { email: mail }), { status: 200, body: { sent: true } });
  assert.equal(t.sent[0].to, "nima@example.com");
  assert.equal((await t.call("mail/verify", { email: mail, code: t.other() })).body.error, "wrong_code");
  const r = await t.call("mail/verify", { email: mail, code: t.code() });
  assert.equal(r.status, 202);
  assert.equal(r.body.email, "nima@example.com");
  assert.match(signupText(t.created[0]), /✉️ nima@example.com/);
  const done = t.signups.approve(t.created[0].id, "dashboard");
  const p = t.poll(r.body.request);
  assert.equal(p.body.status, "approved");
  assert.equal(t.accounts.findByEmail("nima@example.com").uid, done.uid);
  assert.equal(t.accounts.findByEmail("nima@example.com").noPassword, true);
  assert.equal(t.invites.list().find((e) => e.uid === done.uid).source, "email");

  t.wait();
  await t.call("mail/start", { email: mail });
  const again = await t.call("mail/verify", { email: mail, code: t.code() });
  assert.equal(again.status, 200);
  assert.equal(again.body.uid, done.uid);
  assert.equal(again.body.created, false);
  // Fresh sign-in is the proof for deleting a password-less email account.
  assert.equal(t.safety.confirm(t.session(again.body.token)), null);

  // An account whose email came from Google signs in by email code too.
  const g = t.accounts.loginOrRegisterGoogle({ googleSub: "g1", googleEmail: "Lea@Gmail.com", uid: "aaaaaaaaaaaa" });
  t.wait();
  await t.call("mail/start", { email: "lea@gmail.com" });
  assert.equal((await t.call("mail/verify", { email: "lea@gmail.com", code: t.code() })).body.uid, g.uid);

  const off = setup({ email: false });
  assert.deepEqual(await off.call("mail/start", { email: mail }), { status: 503, body: { error: "email_off" } });
});
