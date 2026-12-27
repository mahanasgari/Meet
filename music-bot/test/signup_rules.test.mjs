// Launch sign-up rules: an invite code makes the account at once; without one
// (mode "approval") every way in waits for the admin. Bot check and limits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { AccountSafety } from "../src/account_safety.js";
import { InviteStore, RateLimiter } from "../src/invites.js";
import { Revocations } from "../src/sessions.js";
import { SharedDocs, docsBackend } from "../src/shared_docs.js";
import { SignupPow, SignupStore, googleSignIn, passwordSignUp, pendingLogin, pollSignup } from "../src/signups.js";
import { signupText } from "../src/telegram_bot.js";
import { VerifyService } from "../src/verify_codes.js";
import { FeatureFlags, KNOWN_FLAGS } from "../src/feature_flags.js";

const PW = "correct-horse";

const solve = ({ challenge, bits }) => {
  for (let nonce = 0; ; nonce++) {
    const h = createHash("sha256").update(`${challenge}:${nonce}`).digest();
    if ([...Array(bits)].every((_, i) => !(h[i >> 3] & (0x80 >> (i & 7))))) return { challenge, nonce };
  }
};

function setup({ mode = "approval", queueOn = true, perIp = 10, dailyCap = 50, maxPending } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "signup-"));
  const docs = new SharedDocs(join(dir, "shared.db"));
  const accounts = new AccountStore({ dir, backend: docsBackend(docs, "accounts") });
  const invites = new InviteStore(dir);
  invites.setRegistrationMode(mode);
  const t = { accounts, invites, docs, told: [], capped: [], now: Date.parse("2026-12-25T10:00:00Z") };
  const clock = () => t.now;
  const signups = new SignupStore({ accounts, invites, backend: docsBackend(docs, "signup_requests"), onNew: (r) => t.told.push(r), onCap: (n) => t.capped.push(n), dailyCap, maxPending, now: clock });
  const safety = new AccountSafety({ sessionKey: "sk", legacyKey: "api", accounts, invites, signups, revocations: new Revocations({ docs, now: clock }), dataDir: dir, now: clock });
  const pow = new SignupPow({ bits: 6, now: clock });
  const limits = { codeLimiter: new RateLimiter(3, 60_000), ipDaily: new RateLimiter(perIp, 86_400_000) };
  t.register = (body, { ip = "1.1.1.1", isMirror = false, proof = true } = {}) =>
    passwordSignUp({ body: { password: PW, ...(proof ? { pow: solve(pow.issue()) } : {}), ...body }, ip, accounts, invites, signups, safety, pow, queueOn, ...limits, isMirror, makeToken: (uid) => `t-${uid}` });
  t.login = (username, password = PW) => pendingLogin({ body: { username, password }, accounts, signups, safety });
  t.poll = (request) => pollSignup({ request, signups, accounts, isBlocked: () => false, makeToken: (uid) => `t-${uid}` });
  Object.assign(t, { signups, safety, pow });
  return t;
}

test("no code, approval: waits; only hashes are kept; approving makes the login work", () => {
  const t = setup();
  const r = t.register({ username: "Sara.K" });
  assert.equal(r.status, 202);
  assert.equal(r.body.username, "sara.k");
  assert.ok(r.body.recoveryCode && r.body.request);
  assert.equal(t.accounts.uidOf("sara.k"), null);
  const stored = JSON.stringify(t.docs.all("signup_requests"));
  assert.ok(!stored.includes(PW) && !stored.includes(r.body.recoveryCode));
  assert.ok(!("credentials" in t.signups.list()[0]) && !("credentials" in t.told[0]));
  assert.match(signupText(t.told[0]), /@sara\.k\n/);
  assert.equal(t.poll(r.body.request).body.status, "pending");

  const done = t.signups.approve(t.told[0].id, "dashboard");
  const p = t.poll(r.body.request);
  assert.deepEqual([p.body.status, p.body.username, p.body.uid], ["approved", "sara.k", done.uid]);
  assert.equal(t.accounts.login({ username: "sara.k", password: PW }), done.uid);
  assert.ok(t.accounts.recover({ username: "sara.k", recoveryCode: r.body.recoveryCode, newPassword: "another-pass" }));
  assert.ok(t.invites.list().some((e) => e.uid === done.uid && e.source === "username"));
  assert.ok(!JSON.stringify(t.docs.all("signup_requests")).includes("recoveryHash"));
  assert.equal(t.login("sara.k"), null, "an account now: the normal login");
});

test("logging in while waiting shows the request again; wrong passwords are limited", () => {
  const t = setup();
  const first = t.register({ username: "nima" });
  const r = t.login("nima");
  assert.equal(r.status, 202);
  assert.equal(t.poll(r.body.request).body.status, "pending");
  assert.equal(t.poll(first.body.request).status, 404, "the older token stops");
  assert.equal(t.told.length, 1, "no second message");
  for (let i = 0; i < 5; i++) assert.equal(t.login("nima", "wrong-password").status, 401);
  assert.equal(t.login("nima").status, 429);
  assert.equal(t.login("somebody"), null);
});

test("a waiting name is held; a rejected one is free again", () => {
  const t = setup();
  t.register({ username: "held" });
  assert.deepEqual(t.register({ username: "held", password: "someone-else" }), { status: 409, body: { error: "taken" } });
  assert.throws(() => t.accounts.registerOpen({ username: "held", password: PW }), /taken/);
  const { uid } = t.accounts.registerOpen({ username: "other", password: PW });
  assert.equal(t.accounts.checkUsername(uid, "held").error, "taken");
  t.signups.reject(t.told[0].id);
  assert.equal(t.login("held"), null, "its hashes are gone: an unknown login");
  assert.equal(t.register({ username: "held" }).status, 202);
  assert.equal(t.told.length, 2);
});

test("with a code: the account at once, in every mode that lets people in", () => {
  for (const mode of ["approval", "invite_only", "open"]) {
    const t = setup({ mode });
    const { code, uid } = t.invites.create("Friend", { maxRedeems: 1 });
    assert.equal(t.register({ username: "admin", inviteCode: code }).body.error, "reserved");
    const r = t.register({ username: "friend1", inviteCode: code.toLowerCase() }, { proof: false });
    assert.deepEqual([r.status, r.body.uid, r.body.username], [200, uid, "friend1"], mode);
    assert.ok(r.body.recoveryCode);
    assert.equal(t.signups.list().length, 0);
    assert.deepEqual(t.register({ username: "friend2", inviteCode: code }), { status: 403, body: { error: "invite_used" } });
  }
});

test("bad, blocked or overused codes are refused, never queued", () => {
  const t = setup();
  assert.deepEqual(t.register({ username: "abc", inviteCode: "ZZZZ-ZZZZ" }), { status: 403, body: { error: "invalid_code" } });
  const { code } = t.invites.create("x");
  t.invites.setDisabled(code, true);
  assert.equal(t.register({ username: "abc", inviteCode: code }).body.error, "blocked");
  for (let i = 0; i < 2; i++) t.register({ username: "abc", inviteCode: code });
  assert.equal(t.register({ username: "abc", inviteCode: code }).status, 429);
  assert.equal(t.signups.list().length, 0);
});

test("other modes, the switch and mirrors", () => {
  assert.equal(setup({ mode: "invite_only" }).register({ username: "abc" }).body.error, "invite_required");
  assert.equal(setup({ queueOn: false }).register({ username: "abc" }).body.error, "invite_required");
  assert.equal(setup({ mode: "disabled" }).register({ username: "abc" }).body.error, "registration_disabled");
  assert.equal(setup().register({ username: "abc" }, { isMirror: true }).status, 503);
  assert.equal(setup({ mode: "open" }).register({ username: "abc" }, { proof: false }).status, 200);
  const flags = new FeatureFlags();
  flags.seed();
  assert.ok(KNOWN_FLAGS.signup_queue);
  assert.equal(flags.get("signup_queue").audience, "off");
});

test("bot check: needed to queue, works once, expires", () => {
  const t = setup();
  assert.deepEqual(t.register({ username: "bot" }, { proof: false }), { status: 403, body: { error: "bot_check" } });
  const proof = solve(t.pow.issue());
  assert.equal(t.pow.check(proof), true);
  assert.equal(t.pow.check(proof), false, "used");
  const late = solve(t.pow.issue());
  t.now += 11 * 60_000;
  assert.equal(t.pow.check(late), false, "expired");
  const forged = { challenge: `${t.now + 1000}.abc.def`, nonce: 0 };
  assert.equal(t.pow.check(forged), false);
  assert.equal(t.pow.check(), false);
});

test("per address a day; refusals don't count", () => {
  const t = setup({ perIp: 2 });
  assert.equal(t.register({ username: "x" }).status, 400);
  assert.equal(t.register({ username: "one" }).status, 202);
  assert.equal(t.register({ username: "two" }).status, 202);
  assert.equal(t.register({ username: "three" }).status, 429);
  assert.equal(t.register({ username: "three" }, { ip: "2.2.2.2" }).status, 202);
});

test("past the daily cap: still taken, one warning, no more messages", () => {
  const t = setup({ dailyCap: 2 });
  for (const username of ["aaa", "bbb", "ccc", "ddd"]) assert.equal(t.register({ username }).status, 202);
  assert.equal(t.told.length, 2);
  assert.deepEqual(t.capped, [3]);
  assert.equal(t.signups.list("pending").length, 4);
  t.now += 86_400_000;
  t.register({ username: "eee" });
  assert.equal(t.told.length, 3);
});

test("approve all: the ids given, in small batches that let others in", async () => {
  const t = setup();
  t.register({ username: "aaa" });
  t.signups.requestEmail("a@example.com");
  const shown = t.signups.list("pending").map((r) => r.id);
  t.signups.requestEmail("newer@example.com");
  assert.deepEqual(await t.signups.approveAll(shown, "dashboard"), { approved: 2, failed: 0, skipped: 0 });
  assert.deepEqual(t.signups.list("pending").map((r) => r.email), ["newer@example.com"]);
  assert.ok(t.accounts.uidOf("aaa"));

  for (let i = 0; i < 8; i++) t.signups.requestPhone(`0912000000${i}`);
  const ids = t.signups.list("pending").map((r) => r.id);
  let turns = 0;
  const tick = setInterval(() => turns++, 0);
  const running = t.signups.approveAll(ids);
  assert.ok(t.signups.list("pending").length >= 6, "not all in one go");
  // Decided by somebody else meanwhile.
  t.signups.reject(ids.at(-1));
  assert.deepEqual(await running, { approved: 8, failed: 0, skipped: 1 });
  clearInterval(tick);
  assert.ok(turns > 0);
});

test("an approval cut off half way ends in one account", () => {
  const t = setup();
  t.register({ username: "twice" });
  const { id } = t.signups.list()[0];
  // The account is made, then the server dies before the request is marked.
  const member = t.invites.member;
  t.invites.member = () => {
    throw new Error("crash");
  };
  assert.throws(() => t.signups.approve(id), /crash/);
  t.invites.member = member;
  const again = new SignupStore({ accounts: t.accounts, invites: t.invites, backend: docsBackend(t.docs, "signup_requests"), now: () => t.now });
  const uid = t.accounts.uidOf("twice");
  assert.equal(again.list()[0].uid, uid, "written down before the account was made");
  assert.deepEqual([again.approve(id).uid, again.approve(id).uid], [uid, uid]);
  assert.equal(t.accounts.uidOf("twice1"), null);
});

const DAY = 86_400_000;

test("requests are forgotten after 30 days, waiting or rejected", () => {
  const t = setup();
  const r = t.register({ username: "slow" });
  t.now += 29 * DAY;
  assert.equal(t.register({ username: "slow", password: "someone-else" }).body.error, "taken");
  assert.equal(t.poll(r.body.request).body.status, "pending");
  t.now += 2 * DAY;
  assert.equal(t.poll(r.body.request).status, 404);
  assert.equal(t.login("slow"), null);
  assert.equal(t.accounts.newAccountProblem("slow", PW), null, "the name is free");
  t.signups.prune();
  assert.deepEqual(Object.keys(t.docs.all("signup_requests")), []);

  const g = t.signups.request({ sub: "g1", email: "g@example.com" });
  t.signups.reject(g.request.id);
  t.now += 29 * DAY;
  assert.equal(t.signups.request({ sub: "g1" }).request.status, "rejected");
  t.now += 2 * DAY;
  assert.equal(t.signups.request({ sub: "g1" }).request.status, "pending", "may ask again");
});

test("no more than the cap may wait, whatever the method; answered ones make room", async () => {
  const t = setup({ maxPending: 2 });
  t.register({ username: "one" });
  t.register({ username: "two" });
  assert.deepEqual(t.register({ username: "three" }), { status: 429, body: { error: "queue_full" } });
  const google = () => googleSignIn({ verified: { sub: "g1", email: "g@example.com" }, accounts: t.accounts, invites: t.invites, signups: t.signups, isMirror: false, isBlocked: () => false, makeToken: (u) => u });
  assert.deepEqual(google(), { status: 429, body: { error: "queue_full" } });
  assert.equal(t.register({ username: "one" }).status, 202, "already waiting");
  const { code } = t.invites.create("x");
  assert.equal(t.register({ username: "three", inviteCode: code }).status, 200);
  t.signups.reject(t.signups.list("pending")[0].id);
  assert.equal(google().status, 202);
});

test("the poll token stops a week after the approval", () => {
  const t = setup();
  const r = t.register({ username: "week" });
  t.signups.approve(t.signups.list()[0].id);
  t.now += 6 * DAY;
  assert.equal(t.poll(r.body.request).body.status, "approved");
  t.now += 2 * DAY;
  assert.equal(t.poll(r.body.request).status, 404);
  t.signups.prune();
  assert.ok(!JSON.stringify(t.docs.all("signup_requests")).includes("tokenHash"));
});

test("a mirror's store refuses to make or decide requests", () => {
  const t = setup();
  const mirror = new SignupStore({ accounts: null, backend: docsBackend(t.docs, "signup_requests"), readOnly: true, now: () => t.now });
  assert.throws(() => mirror.requestPhone("09120000000"), /home_unreachable/);
  assert.throws(() => mirror.approve("x"), /home_unreachable/);
  t.register({ username: "old" });
  t.now += 40 * DAY;
  mirror.list();
  assert.equal(Object.keys(t.docs.all("signup_requests")).length, 1, "expiry is home's to write");
});

test("Google in approval mode: a code gets in now, a bad one doesn't queue", () => {
  const t = setup();
  const go = (inviteCode) => googleSignIn({ verified: { sub: "g1", email: "g@example.com" }, inviteCode, accounts: t.accounts, invites: t.invites, signups: t.signups, isMirror: false, isBlocked: () => false, makeToken: (u) => u });
  assert.deepEqual(go("ZZZZ-ZZZZ"), { status: 403, body: { error: "invite_required" } });
  assert.equal(t.signups.list().length, 0);
  const { code, uid } = t.invites.create("Friend", { maxRedeems: 1 });
  const r = go(code);
  assert.deepEqual([r.status, r.body.uid], [200, uid]);
});

test("email code: an invited device or a code gets in now, others wait", async () => {
  for (const mode of ["approval", "invite_only"]) {
    const t = setup({ mode });
    const sent = [];
    const verify = new VerifyService({ accounts: t.accounts, invites: t.invites, signups: t.signups, safety: t.safety, isBlocked: () => false, email: true, log: { log() {}, error() {} }, notify: { mail: async (m) => (sent.push(/\d{6}/.exec(m.subject)[0]), "sent") } });
    const signIn = async (email, extra = {}, uid = null) => {
      await verify.route("mail/start", { body: { email }, ip: email });
      return verify.route("mail/verify", { body: { email, code: sent.at(-1), ...extra }, uid, ip: email });
    };
    const held = t.invites.create("Held", { maxRedeems: 1 });
    t.invites.redeem(held.code);
    const a = await signIn("held@example.com", {}, held.uid);
    assert.deepEqual([a.status, a.body.uid], [200, held.uid], mode);
    const fresh = t.invites.create("Fresh", { maxRedeems: 1 });
    const b = await signIn("code@example.com", { inviteCode: fresh.code });
    assert.deepEqual([b.status, b.body.uid], [200, fresh.uid], mode);
    const c = await signIn("nobody@example.com");
    assert.equal(c.status, mode === "approval" ? 202 : 403);
  }
});
