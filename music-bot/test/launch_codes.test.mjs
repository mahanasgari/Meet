// Launch codes (one code, many people) through the real server.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { cpSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { InviteStore } from "../src/invites.js";
import { LaunchCodes } from "../src/launch_codes.js";
import { SharedDocs, docsBackend } from "../src/shared_docs.js";
import { googleIdToken, startServer } from "./real_server.mjs";

const errorOf = (r) => [r.status, r.body?.error];

describe("home", () => {
  let s;
  let n = 0;
  const newIp = () => `7.1.0.${++n}`;
  before(async () => {
    s = await startServer({ env: { REDEEM_FAILS_PER_10MIN: "3", LAUNCH_PLACES_PER_IP_DAY: "30", SIGNUP_TRIES_PER_CODE_DAY: "2" } });
    await s.setMode("approval");
  });
  after(() => s.stop());

  const make = async (fields = {}) => {
    const r = await s.admin("POST", "/admin/launch-codes", { label: "Launch", max: 50, ...fields });
    assert.equal(r.status, 200);
    return r.body.code;
  };
  const change = (code, patch) => s.admin("POST", "/admin/launch-codes/update", { code, patch });
  const seen = async (code) => (await s.admin("GET", "/admin/launch-codes")).body.codes.find((c) => c.code === code);
  const redeem = (code, opts = { ip: newIp() }) => s.post("/invite/redeem", { code }, opts);
  const uidOf = (r) => r.body.token.split(".")[1];
  /** Every way in with a code: (code, a new name) → the answer. */
  const ways = {
    username: (code, who) => s.register({ username: who, inviteCode: code }, { ip: newIp() }),
    google: (code, who) => s.post("/account/google", { idToken: googleIdToken(`g-${who}`), inviteCode: code }, { ip: newIp() }),
    email: async (code, who) => {
      const [email, ip] = [`${who}@example.com`, newIp()];
      await s.post("/account/mail/start", { email }, { ip });
      return s.post("/account/mail/verify", { email, code: s.codes.get(email), inviteCode: code }, { ip });
    },
  };

  test("the page of its link: open, paused, ended and full; nobody's name, no place taken", async () => {
    const code = await make({ label: "Secret club", max: 2 });
    const page = async (c = code) => {
      const r = await fetch(`${s.url}/i/${c.replace("-", "")}`, { headers: { "x-forwarded-for": newIp() } });
      return [r.status, await r.text()];
    };
    const closed = async (title) => {
      const [status, html] = await page();
      assert.equal(status, 404);
      assert.ok(html.includes(`<h1>${title}</h1>`), title);
      assert.doesNotMatch(html, /Secret club|pageperson|id="open"/);
    };
    assert.equal((await ways.username(code, "pageperson")).status, 200);
    for (let i = 0; i < 3; i++) {
      const [status, html] = await page();
      assert.equal(status, 200);
      assert.match(html, /<h1>You're invited to MiniPlayer<\/h1>/);
      assert.ok(html.includes(code) && html.includes(`miniplayer://i/${code.replace("-", "")}`));
      assert.doesNotMatch(html, /works once|Secret club|pageperson|\b1 of 2\b/);
    }
    assert.equal((await seen(code)).used, 1);
    await change(code, { paused: true });
    await closed("This invite code is paused");
    await change(code, { paused: false, endsAt: new Date(Date.now() - 1000).toISOString() });
    await closed("This invite code has ended");
    await change(code, { endsAt: null });
    assert.equal((await ways.username(code, "pageperson2")).status, 200);
    await closed("This invite code is full");
    assert.match((await page("ZZZZ-ZZZZ"))[1], /This invite no longer works/);
  });

  test("a label and a maximum are needed; only the owner", async () => {
    const create = (body) => s.admin("POST", "/admin/launch-codes", body);
    assert.deepEqual(errorOf(await create({ label: "x" })), [400, "bad_max"]);
    assert.deepEqual(errorOf(await create({ label: "x", max: null })), [400, "bad_max"]);
    assert.deepEqual(errorOf(await create({ label: "", max: 5 })), [400, "bad_label"]);
    assert.deepEqual(errorOf(await create({ label: "x", max: 5, endsAt: "soon" })), [400, "bad_end"]);
    assert.equal((await s.post("/admin/launch-codes", { label: "x", max: 5 }, { token: "nope" })).status, 401);
  });

  test("everyone gets their own uid on every path, past 20 tries, and the owner sees who", async () => {
    const code = await make();
    const uids = [];
    for (const [way, go] of Object.entries(ways)) {
      for (const i of [1, 2]) {
        const r = await go(code, `${way}${i}`);
        assert.equal(r.status, 200, way);
        uids.push(r.body.uid);
      }
    }
    // As releases 91 and 94 join: the code only, then an account on the token.
    for (let i = 0; i < 20; i++) {
      const r = await redeem(code.toLowerCase(), { ip: "7.2.0.1" });
      assert.deepEqual([r.status, r.body.name], [200, null]);
      uids.push(uidOf(r));
      if (i) continue;
      const made = await s.post("/account/signup", { username: "olderapp", password: "correct-horse" }, { token: r.body.token, ip: newIp() });
      assert.equal(made.status, 200);
      assert.equal(made.body.token.split(".")[1], uidOf(r));
    }
    assert.equal(new Set(uids).size, 26);
    const c = await seen(code);
    assert.deepEqual([c.used, c.joined], [26, 7]);
    assert.ok(c.people.some((p) => p.username === "olderapp"));
    const users = (await s.admin("GET", "/admin/invites")).body.invites;
    assert.equal(users.find((e) => e.launch === code && e.uid === uids[0]).name, "username1");
  });

  test("the same device again, with its token, keeps its one place", async () => {
    const code = await make({ max: 1 });
    const first = await redeem(code);
    const token = first.body.token;
    assert.equal(uidOf(await redeem(code, { token, ip: newIp() })), uidOf(first));
    assert.deepEqual(errorOf(await redeem(code)), [403, "code_full"]);
    const g = await s.post("/account/google", { idToken: googleIdToken("g-same"), inviteCode: code }, { token, ip: newIp() });
    assert.deepEqual([g.status, g.body.uid], [200, uidOf(first)]);
    assert.equal((await seen(code)).used, 1);
    assert.deepEqual(errorOf(await redeem(code, { token, ip: newIp() })), [409, "has_account"]);
  });

  test("the maximum holds when everybody comes at once", async () => {
    const code = await make({ max: 5 });
    const all = await Promise.all(Array.from({ length: 24 }, (_, i) => (i % 4 === 3 ? ways.username(code, `rush${i}`) : i % 4 === 2 ? ways.google(code, `rush${i}`) : redeem(code))));
    const inside = all.filter((r) => r.status === 200);
    assert.equal(inside.length, 5);
    assert.equal(new Set(inside.map((r) => r.body.uid || uidOf(r))).size, 5);
    for (const r of all) if (r.status !== 200) assert.deepEqual(errorOf(r), [403, "code_full"]);
    assert.equal((await change(code, { max: 6 })).body.max, 6);
    assert.equal((await redeem(code)).status, 200);
  });

  test("full, ended and paused say so on every path", async () => {
    const code = await make();
    const says = async (error) => {
      assert.deepEqual(errorOf(await redeem(code)), [403, error]);
      for (const [way, go] of Object.entries(ways)) assert.deepEqual(errorOf(await go(code, `${way}${error}`.replace("_", "").slice(0, 20))), [403, error], way);
    };
    await change(code, { paused: true });
    await says("code_paused");
    await change(code, { paused: false, endsAt: new Date(Date.now() - 1000).toISOString() });
    await says("code_ended");
    await change(code, { endsAt: null, max: 1 });
    assert.equal((await redeem(code)).status, 200);
    await says("code_full");
  });

  test("wrong codes are capped per address over every path; places by redeeming too", async () => {
    const ip = "7.3.0.1";
    await s.post("/invite/redeem", { code: "ZZZZ-ZZZ2" }, { ip });
    await s.register({ username: "guesser", inviteCode: "ZZZZ-ZZZ3" }, { ip });
    await s.post("/account/google", { idToken: googleIdToken("g-guess"), inviteCode: "ZZZZ-ZZZ4" }, { ip });
    const code = await make({ max: 40 });
    assert.equal((await redeem(code, { ip })).status, 429);
    assert.deepEqual(errorOf(await s.register({ username: "guesser", inviteCode: code }, { ip })), [429, "too_many_attempts"]);
    for (let i = 0; i < 30; i++) assert.equal((await redeem(code, { ip: "7.3.0.2" })).status, 200);
    assert.deepEqual(errorOf(await redeem(code, { ip: "7.3.0.2" })), [429, "too_many_today"]);
    assert.equal((await s.register({ username: "realone", inviteCode: code }, { ip: "7.3.0.2" })).status, 200, "an account isn't held up");
  });

  test("personal codes are as before: redeeming again gives the same person", async () => {
    const { code, uid } = await s.invite("Ali");
    for (let i = 0; i < 2; i++) {
      const r = await redeem(code);
      assert.deepEqual([r.status, uidOf(r), r.body.name, r.body.accountBy], [200, uid, "Ali", undefined]);
    }
  });
});

test("a mirror never gives places out", async () => {
  const home = await startServer();
  const { code } = (await home.admin("POST", "/admin/launch-codes", { label: "x", max: 5 })).body;
  const personal = await home.invite("Ali");
  await home.stop();
  const dir = mkdtempSync(join(tmpdir(), "mirror-"));
  cpSync(home.dir, dir, { recursive: true });
  const mirror = await startServer({ dir, env: { HOME_URL: "http://127.0.0.1:9" } });
  try {
    assert.deepEqual(errorOf(await mirror.post("/invite/redeem", { code })), [503, "home_unreachable"]);
    assert.equal((await mirror.post("/invite/redeem", { code: personal.code })).status, 200, "personal codes as before");
  } finally {
    await mirror.stop();
  }
});

test("a place without an account goes back after 30 days and its token stops", () => {
  const dir = mkdtempSync(join(tmpdir(), "launch-"));
  const docs = new SharedDocs(join(dir, "shared.db"));
  const accounts = new AccountStore({ dir, backend: docsBackend(docs, "accounts") });
  const invites = new InviteStore(dir, { backend: docsBackend(docs, "invites") });
  let now = Date.now();
  const codes = new LaunchCodes({ invites, accounts, backend: docsBackend(docs, "launch_codes"), now: () => now });
  const { code } = codes.create({ label: "L", max: 2 });
  const [stays, goes] = [codes.claim(code), codes.claim(code)];
  accounts.signup({ username: "stays", password: "password1", uid: stays });
  now += 29 * 86_400_000;
  assert.equal(codes.claim(code), null);
  now += 2 * 86_400_000;
  const next = codes.claim(code);
  assert.ok(next && next !== goes);
  assert.deepEqual([invites.disabledUids().includes(goes), invites.disabledUids().includes(stays)], [true, false]);
  assert.equal(codes.refusal(code), "code_full");
});
