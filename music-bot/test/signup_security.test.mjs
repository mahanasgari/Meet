// The sign-up rules through the real server (src/index.js in its own
// process): what the routes pass on, and the limits as they are wired.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, rmSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SharedDocs } from "../src/shared_docs.js";
import { signupLimits } from "../src/signup_limits.js";
import { googleIdToken, solve, startServer } from "./real_server.mjs";

const PW = "correct-horse";
const errorOf = (r) => [r.status, r.body?.error];

describe("home", () => {
  let s;
  let n = 0;
  /** A fresh address, so the limits of one test don't reach another. */
  const newIp = () => `5.2.${n >> 8}.${++n & 255}`;
  before(async () => {
    s = await startServer();
    await s.setMode("approval");
    await s.flag({ audience: "everyone" });
  });
  after(() => s.stop());

  /** A device that redeemed an invite and has no account yet. */
  const invitedDevice = async () => {
    const invite = await s.invite();
    const r = await s.post("/invite/redeem", { code: invite.code }, { ip: newIp() });
    assert.equal(r.status, 200);
    return { ...invite, token: r.body.token };
  };
  const byCode = async (kind, to, extra = {}, opts = {}) => {
    const field = kind === "mail" ? "email" : "phone";
    assert.equal((await s.post(`/account/${kind}/start`, { [field]: to }, opts)).status, 200);
    return s.post(`/account/${kind}/verify`, { [field]: to, code: s.codes.get(to), ...extra }, opts);
  };

  test("1: an invited device gets in at once with every method", async () => {
    const ways = {
      google: (token) => s.post("/account/google", { idToken: googleIdToken("g-held") }, { token, ip: newIp() }),
      desktop: (token) => s.post("/account/google/desktop", { code: googleIdToken("g-desk"), codeVerifier: "v", redirectUri: "http://127.0.0.1:5/" }, { token, ip: newIp() }),
      mail: (token) => byCode("mail", "held@example.com", {}, { token, ip: newIp() }),
      sms: (token) => byCode("sms", "09121112233", {}, { token, ip: newIp() }),
      username: (token) => s.register({ username: "heldname" }, { token, ip: newIp() }),
    };
    for (const [way, go] of Object.entries(ways)) {
      const { uid, token } = await invitedDevice();
      const r = await go(token);
      assert.deepEqual([r.status, r.body.uid], [200, uid], way);
    }
    assert.equal((await s.waiting()).length, 0);
  });

  test("1: a typed code works with every method", async () => {
    const google = await s.invite();
    const g = await s.post("/account/google", { idToken: googleIdToken("g-code"), inviteCode: google.code }, { ip: newIp() });
    assert.deepEqual([g.status, g.body.uid], [200, google.uid]);
    const mail = await s.invite();
    const m = await byCode("mail", "typed@example.com", { inviteCode: mail.code }, { ip: newIp() });
    assert.deepEqual([m.status, m.body.uid], [200, mail.uid]);
  });

  test("1: an old or bad token never blocks signing in", async () => {
    const { uid, token } = await invitedDevice();
    await s.admin("POST", "/admin/invites/block", { id: uid });
    for (const [i, bad] of ["u1.nonsense", "u2.aaaaaaaaaaaa.bbbbbbbbbbbb.1.xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", token].entries()) {
      const opts = { token: bad, ip: newIp() };
      assert.equal((await s.post("/account/google", { idToken: googleIdToken(`g-bad${i}`) }, opts)).status, 202);
      assert.equal((await byCode("mail", `bad${i}@example.com`, {}, opts)).status, 202);
    }
    // Linking still needs a good one.
    assert.equal((await s.post("/account/email/start", { email: "a@example.com" }, { token: "u1.nonsense", ip: newIp() })).status, 401);
  });

  test("5: asking again for one's own waiting name returns the same request", async () => {
    const ip = newIp();
    const first = await s.register({ username: "again" }, { ip });
    const before = (await s.waiting()).filter((r) => r.username === "again");
    const second = await s.register({ username: "@Again" }, { ip });
    assert.equal(second.status, 202);
    assert.notEqual(second.body.recoveryCode, first.body.recoveryCode);
    const after = (await s.waiting()).filter((r) => r.username === "again");
    assert.deepEqual(after.map((r) => r.id), before.map((r) => r.id));
    // Somebody else's password: taken, and only a few guesses.
    for (let i = 0; i < 5; i++) assert.deepEqual(errorOf(await s.register({ username: "again", password: `guess-number-${i}` }, { ip })), [409, "taken"]);
    assert.deepEqual(errorOf(await s.register({ username: "again" }, { ip })), [429, "too_many_attempts"]);
    assert.deepEqual(errorOf(await s.post("/account/login", { username: "@again", password: PW }, { ip })), [429, "too_many_attempts"], "one bucket with signing in, with or without the @");
    // The newest recovery code is the one that works after the approval.
    await s.admin("POST", "/admin/signups/approve", { id: after[0].id });
    assert.equal((await s.post("/account/recover", { username: "again", recoveryCode: second.body.recoveryCode, newPassword: "another-pass" }, { ip })).status, 429, "still limited");
    const poll = await s.post("/account/signup/poll", { request: second.body.request }, { ip });
    assert.equal(poll.body.status, "approved");
  });

  test("5, 6: with a code the account is made now; the request goes, or another's keeps waiting", async () => {
    await s.register({ username: "later" }, { ip: newIp() });
    const mine = await s.invite();
    const r = await s.register({ username: "later", inviteCode: mine.code }, { ip: newIp() });
    assert.deepEqual([r.status, r.body.uid, r.body.username], [200, mine.uid, "later"]);
    assert.ok(!(await s.waiting()).some((x) => x.username === "later"));

    const other = await s.register({ username: "wanted" }, { ip: newIp() });
    const taker = await s.invite();
    const t = await s.register({ username: "wanted", password: "someone-else", inviteCode: taker.code }, { ip: newIp() });
    assert.deepEqual([t.status, t.body.username], [200, "wanted"]);
    const left = (await s.waiting()).find((x) => x.username === "wanted");
    await s.admin("POST", "/admin/signups/approve", { id: left.id });
    const p = await s.post("/account/signup/poll", { request: other.body.request }, { ip: newIp() });
    assert.deepEqual([p.body.status, p.body.username], ["approved", "wanted1"]);
  });

  test("a code settles a waiting Google or email request too", async () => {
    const idToken = googleIdToken("g-wait");
    assert.equal((await s.post("/account/google", { idToken }, { ip: newIp() })).status, 202);
    const { code } = await s.invite();
    assert.equal((await s.post("/account/google", { idToken, inviteCode: code }, { ip: newIp() })).status, 200);
    assert.ok(!(await s.waiting()).some((x) => x.sub === "g-wait"));
  });

  test("7: approve all takes the ids shown and nothing newer", async () => {
    await s.register({ username: "seen1" }, { ip: newIp() });
    await s.register({ username: "seen2" }, { ip: newIp() });
    const ids = (await s.waiting()).filter((r) => /^seen/.test(r.username)).map((r) => r.id);
    await s.register({ username: "unseen" }, { ip: newIp() });
    assert.deepEqual(errorOf(await s.admin("POST", "/admin/signups/approve-all", {})), [400, "need_ids"]);
    const r = await s.admin("POST", "/admin/signups/approve-all", { ids: [...ids, "NOSUCHID22"] });
    assert.deepEqual(r.body, { approved: 2, failed: 0, skipped: 1 });
    const left = (await s.waiting()).map((x) => x.username);
    assert.ok(left.includes("unseen") && !left.includes("seen1"));
  });

  test("8: a wrong invite code doesn't use up the code that was sent", async () => {
    for (const [kind, to] of [["mail", "typo@example.com"], ["sms", "09123334455"]]) {
      const ip = newIp();
      const { code, uid } = await s.invite();
      assert.deepEqual(errorOf(await byCode(kind, to, { inviteCode: "ZZZZ-ZZZZ" }, { ip })), [403, "invalid_code"]);
      const body = { [kind === "mail" ? "email" : "phone"]: to, code: s.codes.get(to), inviteCode: code };
      const ok = await s.post(`/account/${kind}/verify`, body, { ip });
      assert.deepEqual([ok.status, ok.body.uid], [200, uid]);
      assert.deepEqual(errorOf(await s.post(`/account/${kind}/verify`, body, { ip })), [400, "code_expired"], "used up now");
    }
  });

  test("8: tries with one invite code are counted over every method", async () => {
    const { code, uid } = await s.invite();
    const max = signupLimits({}).triesPerCode;
    await s.admin("POST", "/admin/invites/block", { id: uid });
    const ip = newIp();
    for (let i = 0; i < max; i++) {
      const r = i % 2 ? await s.post("/account/google", { idToken: googleIdToken("g-tries"), inviteCode: code }, { ip }) : await s.register({ username: "tries", inviteCode: code }, { ip });
      assert.deepEqual(errorOf(r), [403, "blocked"]);
    }
    assert.deepEqual(errorOf(await s.register({ username: "tries", inviteCode: code }, { ip })), [429, "code_limit_today"]);
    assert.deepEqual(errorOf(await s.post("/account/google", { idToken: googleIdToken("g-tries"), inviteCode: code }, { ip })), [429, "code_limit_today"]);
    assert.deepEqual(errorOf(await byCode("mail", "tries@example.com", { inviteCode: code }, { ip })), [429, "code_limit_today"]);
  });

  test("9: an unlimited code another device redeemed gives a new uid, not theirs", async () => {
    const a = await invitedDevice();
    const b = await s.register({ username: "second", inviteCode: a.code }, { ip: newIp() });
    assert.equal(b.status, 200);
    assert.notEqual(b.body.uid, a.uid);
    const g = await s.post("/account/google", { idToken: googleIdToken("g-third"), inviteCode: a.code }, { ip: newIp() });
    const m = await byCode("mail", "fourth@example.com", { inviteCode: a.code }, { ip: newIp() });
    assert.equal(new Set([a.uid, b.body.uid, g.body.uid, m.body.uid]).size, 4);
    // Everyone let in can be found and blocked.
    const listed = (await s.admin("GET", "/admin/invites")).body.invites.map((e) => e.uid);
    for (const r of [b, g, m]) assert.ok(listed.includes(r.body.uid));
    // The first device keeps its own.
    const mine = await s.register({ username: "firstone", inviteCode: a.code }, { token: a.token, ip: newIp() });
    assert.deepEqual([mine.status, mine.body.uid], [200, a.uid]);
  });

  test("low: bad challenges, reserved and special names, @ while waiting", async () => {
    const ip = newIp();
    const { body: puzzle } = await s.call("GET", "/account/signup/challenge", undefined, { ip });
    const ask = (username, pow) => s.post("/account/register", { username, password: PW, pow }, { ip });
    const pow = solve(puzzle);
    assert.equal((await ask("replay1", pow)).status, 202);
    const longer = solve({ challenge: `${puzzle.challenge}.x`, bits: puzzle.bits });
    assert.deepEqual(errorOf(await ask("replay2", longer)), [403, "bot_check"], "a fourth part doesn't make it new");
    assert.deepEqual(errorOf(await ask("replay2", null)), [403, "bot_check"]);
    const { code } = await s.invite();
    for (const inviteCode of [undefined, code]) {
      assert.deepEqual(errorOf(await s.register({ username: "__proto__", inviteCode }, { ip })), [400, "bad_username"]);
      assert.deepEqual(errorOf(await s.register({ username: "a.d.m.i.n", inviteCode }, { ip })), [400, "reserved"]);
    }
    const held = await invitedDevice();
    assert.deepEqual(errorOf(await s.post("/account/signup", { username: "s_upport", password: PW }, { token: held.token, ip })), [400, "reserved"]);
    const g = await s.post("/account/google", { idToken: googleIdToken("g-res", "m.u.s.i.c@example.com"), inviteCode: code }, { ip });
    assert.equal(g.body.username, "m.u.s.i.c1");
    assert.equal((await s.post("/account/login", { username: "@replay1", password: PW }, { ip })).status, 202);
  });

  test("low: a new password ends the poll token", async () => {
    const ip = newIp();
    const r = await s.register({ username: "poller" }, { ip });
    const { id } = (await s.waiting()).find((x) => x.username === "poller");
    await s.admin("POST", "/admin/signups/approve", { id });
    const p = await s.post("/account/signup/poll", { request: r.body.request }, { ip });
    assert.equal(p.body.status, "approved");
    assert.equal((await s.post("/account/password", { currentPassword: PW, newPassword: "another-pass" }, { token: p.body.token, ip })).status, 200);
    assert.deepEqual(errorOf(await s.post("/account/signup/poll", { request: r.body.request }, { ip })), [404, "unknown_request"]);
  });

  test("low: the switch's audience and minimum build count", async () => {
    const status = async (q = "") => (await s.call("GET", `/invite/status${q}`)).body.signupQueue;
    try {
      await s.flag({ audience: "beta" });
      assert.equal(await status(), false);
      assert.deepEqual(errorOf(await s.register({ username: "tester9" }, { ip: newIp() })), [403, "invite_required"]);
      await s.flag({ audience: "everyone", minBuild: 95, platforms: ["android"] });
      assert.deepEqual([await status(), await status("?build=94&platform=android"), await status("?build=95&platform=windows"), await status("?build=95&platform=android")], [false, false, false, true]);
      assert.equal((await s.register({ username: "oldbuild", build: 94, platform: "android" }, { ip: newIp() })).status, 403);
      assert.equal((await s.register({ username: "newbuild", build: 95, platform: "android" }, { ip: newIp() })).status, 202);
    } finally {
      await s.flag({ audience: "everyone", minBuild: null, platforms: [] });
    }
  });

  test("6: rejecting deletes the hashes from the store", async () => {
    await s.register({ username: "refused" }, { ip: newIp() });
    const { id } = (await s.waiting()).find((x) => x.username === "refused");
    const stored = () => {
      const docs = new SharedDocs(join(s.dir, "shared", "shared.db"));
      const r = docs.get("signup_requests", "user:refused");
      docs.db.close();
      return r;
    };
    assert.ok(stored().credentials.hash);
    await s.admin("POST", "/admin/signups/reject", { id });
    assert.equal(stored().status, "rejected");
    assert.equal(stored().credentials, undefined);
    assert.deepEqual(errorOf(await s.admin("POST", "/admin/signups/approve", { id })), [400, "request_closed"]);
  });
});

describe("limits", () => {
  let s;
  before(async () => {
    s = await startServer({
      env: {
        LOGIN_FAILS_PER_10MIN: "3", GOOGLE_PER_10MIN: "4", SIGNUP_TRIES_PER_10MIN: "12", SIGNUP_PER_IP_DAY: "3", SIGNUP_POW_HARD_AFTER: "2", REDEEM_FAILS_PER_10MIN: "3",
        CODE_SENDS_PER_HOUR: "2", CODE_ROUTES_PER_10MIN: "6", SIGNUP_CHALLENGES_PER_10MIN: "9", SIGNUP_POLLS_PER_TOKEN_10MIN: "2", SIGNUP_POLLS_PER_IP_10MIN: "5",
      },
    });
    await s.setMode("approval");
    await s.flag({ audience: "everyone" });
  });
  after(() => s.stop());

  test("2: the numbers", () => {
    assert.deepEqual(signupLimits({ SIGNUP_PER_IP_DAY: "7", GOOGLE_PER_10MIN: "junk" }), {
      loginFails: 100, google: 100, register: 60, requestsPerDay: 7, hardPowAfter: 20, powBits: 17, powHardBits: 19, challenges: 200,
      triesPerCode: 20, redeemFails: 60, codeRoutes: 200, codeSends: 60, pollPerToken: 40, pollPerIp: 3000, maxPending: 2000, launchPlaces: 200,
    });
  });

  test("2: only wrong logins and recoveries count, apart from Google and sign-up", async () => {
    const { code } = await s.invite();
    await s.register({ username: "member", inviteCode: code }, { ip: "6.0.0.1" });
    const ip = "6.0.0.2";
    const login = (username, password = PW) => s.post("/account/login", { username, password }, { ip });
    for (let i = 0; i < 6; i++) assert.equal((await login("member")).status, 200);
    assert.equal((await login("nobody1")).status, 401);
    assert.equal((await login("nobody2")).status, 401);
    assert.equal((await s.post("/account/recover", { username: "nobody3", recoveryCode: "x", newPassword: PW }, { ip })).status, 401);
    assert.deepEqual(errorOf(await login("member")), [429, "too_many_attempts"]);
    assert.equal((await s.post("/account/login", { username: "member", password: PW }, { ip: "6.0.0.3" })).status, 200);
    for (let i = 0; i < 4; i++) assert.equal((await s.post("/account/google", { idToken: "x" }, { ip })).status, 401);
    assert.equal((await s.post("/account/google", { idToken: "x" }, { ip })).status, 429);
    assert.equal((await s.register({ username: "stillok" }, { ip })).status, 202);
  });

  test("2: a day's requests without a code: harder check, then a limit of its own; a code always works", async () => {
    const ip = "6.0.1.1";
    const puzzle = async () => (await s.call("GET", "/account/signup/challenge", undefined, { ip })).body;
    const easy = await puzzle();
    assert.equal(easy.bits, 4);
    assert.equal((await s.register({ username: "day1" }, { ip })).status, 202);
    assert.equal((await s.register({ username: "day2" }, { ip })).status, 202);
    assert.equal((await puzzle()).bits, 8);
    const saved = await s.post("/account/register", { username: "day3", password: PW, pow: solve(easy) }, { ip });
    assert.deepEqual(errorOf(saved), [403, "bot_check"], "an easy one kept from before doesn't count");
    assert.equal((await s.register({ username: "day3" }, { ip })).status, 202);
    assert.deepEqual(errorOf(await s.register({ username: "day4" }, { ip })), [429, "too_many_today"]);
    assert.equal((await s.register({ username: "day3" }, { ip })).status, 202, "one's own waiting request");
    const { code } = await s.invite();
    assert.equal((await s.register({ username: "day4", inviteCode: code }, { ip })).status, 200);
    assert.equal((await s.post("/account/register", {}, { ip })).status, 400);
  });

  test("2: redeeming, codes, puzzles and polling", async () => {
    const ip = "6.0.2.1";
    const redeem = (code) => s.post("/invite/redeem", { code }, { ip });
    const { code } = await s.invite();
    for (let i = 0; i < 5; i++) assert.equal((await redeem(code)).status, 200);
    for (let i = 0; i < 3; i++) assert.equal((await redeem("ZZZZ-ZZZZ")).status, 404);
    assert.equal((await redeem(code)).status, 429);

    const start = (email) => s.post("/account/mail/start", { email }, { ip });
    assert.equal((await start("a1@example.com")).status, 200);
    assert.deepEqual(errorOf(await start("a1@example.com")), [429, "too_soon"], "per target as before");
    assert.equal((await start("a2@example.com")).status, 200);
    const third = await start("a3@example.com");
    assert.ok(third.status === 429 && third.body.retryAfter > 0);

    for (let i = 0; i < 9; i++) await s.call("GET", "/account/signup/challenge", undefined, { ip });
    assert.equal((await s.call("GET", "/account/signup/challenge", undefined, { ip })).status, 429);

    const one = (await s.register({ username: "polls1" }, { ip: "6.0.2.2" })).body.request;
    const two = (await s.register({ username: "polls2" }, { ip: "6.0.2.2" })).body.request;
    const poll = async (request, path = "signup") => (await s.post(`/account/${path}/poll`, { request }, { ip })).status;
    assert.deepEqual([await poll(one), await poll(one, "google"), await poll(one), await poll(two), await poll(two)], [200, 200, 429, 200, 200]);
    assert.equal(await poll("other"), 429, "the address's own, much wider one");
  });

  test("a signed-in account's own actions are limited per account, not per address", async () => {
    const ip = "6.0.3.1";
    const tokens = [];
    for (const username of ["own1", "own2"]) {
      const { code } = await s.invite();
      tokens.push((await s.register({ username, inviteCode: code }, { ip })).body.token);
    }
    const link = (token) => s.post("/account/link/google", { idToken: "x" }, { token, ip });
    for (let i = 0; i < 10; i++) assert.equal((await link(tokens[0])).status, 401);
    assert.equal((await link(tokens[0])).status, 429);
    assert.equal((await link(tokens[1])).status, 401);
  });
});

test("4: a mirror with home down changes no request and says so", async () => {
  const home = await startServer();
  await home.setMode("approval");
  await home.flag({ audience: "everyone" });
  const r = await home.register({ username: "mirrored" });
  assert.equal(r.status, 202);
  const { code } = await home.invite();
  await home.register({ username: "settled", inviteCode: code });
  await home.stop();
  const dir = mkdtempSync(join(tmpdir(), "mirror-"));
  cpSync(home.dir, dir, { recursive: true });
  const stored = () => {
    const docs = new SharedDocs(join(dir, "shared", "shared.db"));
    const all = JSON.stringify(docs.all("signup_requests"));
    docs.db.close();
    return all;
  };
  const before = stored();
  const mirror = await startServer({ dir, env: { HOME_URL: "http://127.0.0.1:9" } });
  try {
    const login = (username, password) => mirror.post("/account/login", { username, password });
    assert.deepEqual(errorOf(await login("mirrored", PW)), [503, "home_unreachable"]);
    assert.deepEqual(errorOf(await login("mirrored", "wrong-password")), [503, "home_unreachable"]);
    assert.equal((await login("settled", PW)).status, 200, "accounts still sign in");
    assert.equal(stored(), before);
  } finally {
    await mirror.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
