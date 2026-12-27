// A request that is sent again because its answer got lost, one person with
// two spellings of an address, and deletions that stopped half way.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountSafety } from "../src/account_safety.js";
import { AccountStore } from "../src/accounts.js";
import { Repeats } from "../src/repeats.js";
import { SignupStore } from "../src/signups.js";
import { signupText } from "../src/telegram_bot.js";
import { startServer } from "./real_server.mjs";

let s;
before(async () => {
  s = await startServer();
});
after(() => s?.stop());

const uidOf = (token) => token.split(".")[1];

test("a one-time code sent again: the same place, not a dead code", async () => {
  await s.setMode("invite_only");
  const owner = { token: (await s.register({ username: "host_a", inviteCode: (await s.invite("Host")).code }, { ip: "5.4.2.1" })).body.token };
  const invite = async () => (await s.post("/account/invites", { name: "Friend" }, owner)).body.code;
  const redeem = (code, o = {}, device) => s.post("/invite/redeem", { code, ...(device ? { device } : {}) }, { ip: "5.4.2.2", ...o });
  // An app that sends no number for the device may be anybody: many phones
  // share one address and one app name.
  let code = await invite();
  assert.equal((await redeem(code)).status, 200);
  assert.equal((await redeem(code)).status, 404);
  assert.equal((await redeem(code, {}, "too short")).status, 404);
  // One that does.
  code = await invite();
  const dev = "0123456789abcdef01";
  const c = await redeem(code, {}, dev);
  const d = await redeem(code, { ip: "5.4.2.9" }, dev); // on another line meanwhile
  assert.equal(uidOf(c.body.token), uidOf(d.body.token));
  assert.equal((await redeem(code, {}, "ffffffffffffffff01")).status, 404);
  // Its account is made: the code no longer opens it.
  await s.post("/account/signup", { username: "guest_a", password: "password1" }, { token: d.body.token });
  assert.equal((await redeem(code, {}, dev)).status, 409);
});

test("sign-up, new password, new recovery code, an invite: a repeat gets the first answer", async () => {
  const place = (await s.post("/invite/redeem", { code: (await s.invite("P")).code }, { ip: "5.4.2.20" })).body.token;
  const me = { token: place };
  const up = { username: "rita_r", password: "password1" };
  const one = await s.post("/account/signup", up, me);
  const two = await s.post("/account/signup", up, me);
  assert.deepEqual([one.status, two.status], [200, 200]);
  assert.ok(one.body.recoveryCode);
  assert.equal(two.body.recoveryCode, one.body.recoveryCode);
  assert.equal((await s.post("/account/signup", { ...up, password: "password2" }, me)).status, 409);

  const change = { currentPassword: "password1", newPassword: "password2" };
  assert.equal((await s.post("/account/password", change, me)).status, 200);
  assert.equal((await s.post("/account/password", change, me)).status, 200);
  assert.equal((await s.post("/account/password", { ...change, newPassword: "password3" }, me)).status, 401);

  const rot = await s.post("/account/recovery/rotate", { password: "password2" }, me);
  assert.equal((await s.post("/account/recovery/rotate", { password: "password2" }, me)).body.recoveryCode, rot.body.recoveryCode);
  const rec = { username: "rita_r", recoveryCode: rot.body.recoveryCode, newPassword: "password4" };
  const [r1, r2] = [await s.post("/account/recover", rec, { ip: "5.4.2.21" }), await s.post("/account/recover", rec, { ip: "5.4.2.21" })];
  assert.deepEqual([r1.status, r2.status], [200, 200]);

  // Changed back meanwhile: a repeat isn't told "ok" for a password that doesn't hold.
  const zoe = (await s.register({ username: "zoe_z", password: "password4", inviteCode: (await s.invite("Zoe")).code }, { ip: "5.4.2.24" })).body.token;
  const p = (currentPassword, newPassword) => s.post("/account/password", { currentPassword, newPassword }, { token: zoe });
  assert.equal((await p("password4", "password5")).status, 200);
  assert.equal((await p("password5", "password4")).status, 200);
  assert.equal((await p("password4", "password5")).status, 200);
  const signIn = (password) => s.post("/account/login", { username: "zoe_z", password }, { ip: "5.4.2.23" });
  assert.deepEqual([(await signIn("password5")).status, (await signIn("password4")).status], [200, 401]);

  const her = { token: (await s.register({ username: "ines_i", inviteCode: (await s.invite("Ines")).code }, { ip: "5.4.2.22" })).body.token };
  const i1 = await s.post("/account/invites", { name: "Bob", id: "tap-00000001" }, her);
  const i2 = await s.post("/account/invites", { name: "Bob", id: "tap-00000001" }, her);
  const i3 = await s.post("/account/invites", { name: "Bob" }, her);
  const i4 = await s.post("/account/invites", { name: "Bob" }, her);
  assert.equal(i1.body.code, i2.body.code);
  assert.equal(new Set([i1, i3, i4].map((x) => x.body.code)).size, 3);
});

test("a recovery sent again counts only while its password is the account's", async () => {
  const me = { token: (await s.post("/invite/redeem", { code: (await s.invite("Q")).code }, { ip: "5.4.2.30" })).body.token };
  const { recoveryCode } = (await s.post("/account/signup", { username: "omid_o", password: "password1" }, me)).body;
  const body = { username: "omid_o", recoveryCode, newPassword: "password2" };
  const one = await s.post("/account/recover", body, { ip: "5.4.2.31" });
  const two = await s.post("/account/recover", body, { ip: "5.4.2.32" }); // on another line
  assert.deepEqual([one.status, two.status], [200, 200]);
  assert.equal(uidOf(one.body.token), uidOf(two.body.token));
  assert.equal((await s.post("/account/recovery/rotate", { password: "password2" }, one.body)).status, 200);
  assert.equal((await s.post("/account/password", { currentPassword: "password2", newPassword: "password3" }, one.body)).status, 200);
  assert.equal((await s.post("/account/recover", body, { ip: "5.4.2.31" })).status, 401);
});

test("answers are kept for a short while and in a small number", () => {
  let t = 0;
  const r = new Repeats({ keepMs: 1000, max: 2, now: () => t });
  const k = (i) => Repeats.key("a", "x", i);
  r.keep(k(1), "one");
  assert.equal(r.get(k(1)), "one");
  assert.equal(r.get(k(2)), null);
  t = 1000;
  assert.equal(r.get(k(1)), null);
  for (const i of [2, 3, 4]) r.keep(k(i), i);
  assert.deepEqual([r.get(k(2)), r.get(k(3)), r.get(k(4)), r.kept.size], [null, 3, 4, 2]);
});

const store = () => new AccountStore({ dir: mkdtempSync(join(tmpdir(), "acc-")) });

test("one Gmail mailbox is one account however it is written; other addresses are taken as they are", () => {
  const a = store();
  const x = a.loginOrRegisterEmail({ email: "sarakarimi@gmail.com", uid: "aaaaaaaaaaaa" });
  for (const m of ["sara.karimi@gmail.com", "SaraKarimi@googlemail.com", "sara.karimi+music@gmail.com"]) assert.equal(a.findForEmail(m)?.uid, x.uid, m);
  assert.equal(a.loginOrRegisterEmail({ email: "sara.karimi@gmail.com", uid: "bbbbbbbbbbbb" }).uid, x.uid);
  assert.equal(a.record(x.uid).email, "sarakarimi@gmail.com"); // stays as confirmed
  assert.equal(a.findForEmail("sara@gmail.com"), null);
  a.loginOrRegisterEmail({ email: "ali.r@yahoo.com", uid: "cccccccccccc" });
  assert.equal(a.findForEmail("alir@yahoo.com"), null);
  // People who have two already keep both.
  a.loginOrRegisterGoogle({ googleSub: "g1", googleEmail: "kim.lee@gmail.com", googleName: "K", uid: "dddddddddddd" });
  a.signup({ username: "kim_two", password: "password1", uid: "eeeeeeeeeeee" });
  a.setEmail("eeeeeeeeeeee", "kimlee@gmail.com");
  assert.equal(a.findForEmail("kim.lee@gmail.com").uid, "dddddddddddd");
  assert.equal(a.findForEmail("kimlee@gmail.com").uid, "eeeeeeeeeeee");
});

test("a request whose address has an account: the admin is told, the asker is not", () => {
  const a = store();
  a.loginOrRegisterEmail({ email: "nora@yahoo.com", uid: "aaaaaaaaaaaa" });
  const name = a.usernameOf("aaaaaaaaaaaa");
  const seen = [];
  const q = new SignupStore({ accounts: a, onNew: (r) => seen.push(r) });
  const { token, request } = q.request({ sub: "g9", email: "Nora@yahoo.com", name: "Nora", ownsEmail: false });
  assert.deepEqual([seen[0].sameEmail, q.list()[0].sameEmail], [[name], [name]]);
  assert.match(signupText(seen[0]), new RegExp(`already has the account @${name}`));
  assert.deepEqual([request.sameEmail, q.byToken(token).sameEmail], [undefined, undefined]);
});

test("a deletion that stops half way goes on by itself, and the listener is told it is done", async () => {
  const dir = mkdtempSync(join(tmpdir(), "del-"));
  const accounts = new AccountStore({ dir });
  accounts.signup({ username: "gone_soon", password: "password1", uid: "aaaaaaaaaaaa" });
  let broken = true;
  const cleared = [];
  const noop = { purge() {}, logoutAll() {}, revoke() {} };
  const make = () => new AccountSafety({
    accounts, invites: noop, revocations: noop, dataDir: dir, log: { log() {}, error() {} },
    steps: [["photos", () => { if (broken) throw new Error("disk"); }], ["friends", (uid) => cleared.push(uid)]],
  });
  let safety = make();
  const r = await safety.route("delete", { session: { uid: "aaaaaaaaaaaa", sid: "s", iat: 0 }, body: { password: "password1" } });
  assert.deepEqual([r.status, r.body], [200, { deleted: true, finishing: true }]);
  assert.equal(safety.isDeleting("aaaaaaaaaaaa"), true);
  safety = make(); // a restart
  assert.equal(await safety.finishDeletions(), 0);
  assert.equal(accounts.usernameOf("aaaaaaaaaaaa"), "gone_soon");
  broken = false;
  assert.equal(await safety.finishDeletions(), 1);
  assert.equal(accounts.usernameOf("aaaaaaaaaaaa"), null);
  assert.equal(safety.isDeleting("aaaaaaaaaaaa"), false);
  assert.equal(await safety.finishDeletions(), 0);
  assert.ok(existsSync(join(dir, "unfinished_deletions.json")));
});

test("a deletion cut off by a restart goes on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "del-"));
  const accounts = new AccountStore({ dir });
  accounts.signup({ username: "cut_off", password: "password1", uid: "aaaaaaaaaaaa" });
  const noop = { purge() {}, logoutAll() {}, revoke() {} };
  const make = (steps) => new AccountSafety({ accounts, invites: noop, revocations: noop, dataDir: dir, log: { log() {}, error() {} }, steps });
  let reached = false;
  void make([["photos", () => new Promise(() => (reached = true))]]).deleteUser("aaaaaaaaaaaa"); // never comes back
  while (!reached) await new Promise((r) => setTimeout(r, 5));
  const next = make([]);
  assert.equal(next.isDeleting("aaaaaaaaaaaa"), true);
  assert.equal(await next.finishDeletions(), 1);
  assert.equal(accounts.usernameOf("aaaaaaaaaaaa"), null);
});
