// A launch code sent again because its answer got lost: the app's own device
// number gives the same place back, and never opens an account.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { InviteStore } from "../src/invites.js";
import { LaunchCodes } from "../src/launch_codes.js";
import { SharedDocs, docsBackend } from "../src/shared_docs.js";
import { googleIdToken, startServer } from "./real_server.mjs";
import { mkdtempSync } from "./temp_dirs.mjs";

const PHONE = "0123456789abcdef0123456789abcdef";
const TABLET = "fedcba9876543210fedcba9876543210";
let s;
let n = 0;
const newIp = () => `7.9.0.${++n}`;
before(async () => {
  s = await startServer({ env: { REDEEM_FAILS_PER_10MIN: "3", LAUNCH_PLACES_PER_IP_DAY: "4" } });
  await s.setMode("approval");
});
after(() => s?.stop());

const make = async (max = 50) => (await s.admin("POST", "/admin/launch-codes", { label: "Launch", max })).body.code;
const change = (code, patch) => s.admin("POST", "/admin/launch-codes/update", { code, patch });
const used = async (code) => (await s.admin("GET", "/admin/launch-codes")).body.codes.find((c) => c.code === code).used;
const redeem = (code, device, opts = {}) => s.post("/invite/redeem", { code, ...(device ? { device } : {}) }, { ip: newIp(), ...opts });
const register = (code, username, device, o = {}) => s.register({ username, inviteCode: code, ...(device ? { device } : {}), ...o }, { ip: newIp() });
const uidOf = (r) => r.body.token.split(".")[1];
const says = (r, status, error) => {
  assert.deepEqual([r.status, r.body.error], [status, error]);
  assert.deepEqual(Object.keys(r.body), ["error"], "nothing about anybody");
};

test("the code alone, three times in one tap: one place, also on another line and when the code is full or paused", async () => {
  const code = await make(2);
  const tap = await Promise.all([redeem(code, PHONE), redeem(code.toLowerCase(), PHONE), redeem(code, PHONE)]);
  assert.deepEqual(tap.map((r) => r.status), [200, 200, 200]);
  assert.equal(new Set(tap.map(uidOf)).size, 1);
  assert.deepEqual([tap[1].body.name, tap[1].body.accountBy], [null, tap[0].body.accountBy]);
  assert.equal(await used(code), 1);
  assert.equal((await redeem(code, TABLET)).status, 200);
  says(await redeem(code, "a".repeat(32)), 403, "code_full");
  assert.equal(uidOf(await redeem(code, PHONE)), uidOf(tap[0]));
  await change(code, { paused: true });
  assert.equal(uidOf(await redeem(code, PHONE)), uidOf(tap[0]));
  says(await redeem(code), 403, "code_paused");
  assert.equal(await used(code), 2);
});

test("two people on one address, two devices, another code, no number or a bad one: a place each", async () => {
  const [code, other] = [await make(), await make()];
  const ip = "7.9.1.1";
  const uids = [];
  for (const [c, device] of [[code, PHONE], [code, TABLET], [other, PHONE]]) uids.push(uidOf(await redeem(c, device, { ip })));
  for (const device of [undefined, undefined, "short", "short", "x".repeat(65), "x".repeat(65), "with spaces in it 123", { a: 1 }, 1234567890123456]) uids.push(uidOf(await redeem(code, device)));
  assert.equal(new Set(uids).size, uids.length);
  assert.deepEqual([await used(code), await used(other)], [uids.length - 1, 1]);
});

test("the limits: a repeat costs nothing, new device numbers count as before", async () => {
  const code = await make();
  const ip = "7.9.1.2";
  for (let i = 0; i < 6; i++) assert.equal((await redeem(code, PHONE, { ip })).status, 200);
  for (let i = 0; i < 3; i++) assert.equal((await redeem(code, `${i}`.repeat(32), { ip })).status, 200);
  says(await redeem(code, TABLET, { ip }), 429, "too_many_today");
  assert.equal((await redeem(code, PHONE, { ip })).status, 200);
  // Wrong codes are counted with a number too.
  const guess = "7.9.1.3";
  for (let i = 0; i < 3; i++) assert.equal((await redeem("ZZZZ-ZZZ2", PHONE, { ip: guess })).status, 404);
  assert.equal((await redeem(code, PHONE, { ip: guess })).status, 429);
});

test("name and password sent again: the first answer; anything else hears that the code has an account", async () => {
  const code = await make(1);
  const one = await register(code, "lost_one", PHONE);
  assert.equal(one.status, 200);
  const two = await register(code, "Lost_One", PHONE); // the code is full by now
  assert.deepEqual([two.status, two.body.uid, two.body.username, two.body.recoveryCode], [200, one.body.uid, "lost_one", one.body.recoveryCode]);
  assert.equal((await s.call("GET", "/account/me", undefined, { token: two.body.token })).body.username, "lost_one");
  says(await register(code, "lost_one", PHONE, { password: "wrong-password" }), 403, "invite_used");
  says(await register(code, "lost_two", PHONE), 403, "invite_used");
  says(await redeem(code, PHONE), 409, "has_account");
  says(await s.post("/account/google", { idToken: googleIdToken("g-lost"), inviteCode: code, device: PHONE }, { ip: newIp() }), 403, "invite_used");
  says(await register(code, "lost_one", TABLET), 403, "code_full");
  await change(code, { max: 5 });
  says(await register(code, "lost_one", TABLET), 409, "taken");
  says(await register(code, "lost_one"), 409, "taken");
  assert.equal(await used(code), 1);

  // A new password since then: the old one no longer gets in.
  assert.equal((await s.post("/account/password", { currentPassword: "correct-horse", newPassword: "other-horse" }, one.body)).status, 200);
  says(await register(code, "lost_one", PHONE), 403, "invite_used");
});

test("a place taken with the code alone becomes the account, by name or by Google", async () => {
  const code = await make(2);
  const place = uidOf(await redeem(code, PHONE));
  const other = uidOf(await redeem(code, TABLET));
  const r = await register(code, "from_place", PHONE); // the token never arrived
  assert.deepEqual([r.status, r.body.uid], [200, place]);
  const g = await s.post("/account/google", { idToken: googleIdToken("g-place"), inviteCode: code, device: TABLET }, { ip: newIp() });
  assert.deepEqual([g.status, g.body.uid], [200, other]);
  assert.equal(await used(code), 2);
});

test("by email too", async () => {
  const code = await make(1);
  const place = uidOf(await redeem(code, PHONE));
  const [email, ip] = ["lost.mail@example.com", newIp()];
  await s.post("/account/mail/start", { email }, { ip });
  const r = await s.post("/account/mail/verify", { email, code: s.codes.get(email), inviteCode: code, device: PHONE }, { ip });
  assert.deepEqual([r.status, r.body.uid], [200, place]);
});

test("a blocked place stays blocked for its device", async () => {
  const code = await make();
  const uid = uidOf(await redeem(code, PHONE));
  assert.equal((await s.admin("POST", "/admin/invites/block", { id: uid, blocked: true })).status, 200);
  says(await redeem(code, PHONE), 403, "blocked");
  says(await register(code, "blocked_one", PHONE), 403, "blocked");
});

test("after the short time everything is as without a number", () => {
  const dir = mkdtempSync(join(tmpdir(), "launch-"));
  const docs = new SharedDocs(join(dir, "shared.db"));
  const accounts = new AccountStore({ dir, backend: docsBackend(docs, "accounts") });
  const invites = new InviteStore(dir, { backend: docsBackend(docs, "invites") });
  let now = Date.now();
  const codes = new LaunchCodes({ invites, accounts, backend: docsBackend(docs, "launch_codes"), now: () => now });
  const { code } = codes.create({ label: "L", max: 2 });
  const uid = codes.claim(code, PHONE);
  now += 29 * 60_000;
  assert.equal(codes.claim(code, PHONE), uid);
  accounts.signup({ username: "someone", password: "password1", uid });
  assert.deepEqual([codes.refusal(code, PHONE), codes.claim(code, PHONE)], ["invite_used", null]);
  now += 31 * 60_000;
  assert.equal(codes.refusal(code, PHONE), null);
  assert.notEqual(codes.claim(code, PHONE), uid);
  assert.equal(codes.refusal(code, TABLET), "code_full");
  assert.equal(codes.refusal("ZZZZ-ZZZZ", PHONE), "invalid_code");
  // Deleted: the number leads nowhere.
  const second = codes.create({ label: "M", max: 1 }).code;
  const gone = codes.claim(second, PHONE);
  invites.remove(gone);
  assert.notEqual(codes.claim(second, PHONE), gone);
});
