import { strict as assert } from "node:assert";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AccountSafety, FailureLimiter, ownedSyncId } from "../src/account_safety.js";
import { AccountStore } from "../src/accounts.js";
import { Catalog } from "../src/catalog.js";
import { InviteStore, makeUserToken } from "../src/invites.js";
import { createIranCatalog } from "../src/iran_catalog.js";
import {
  Revocations,
  SESSION_LIFETIME_S,
  makeSessionToken,
  renewedToken,
  verifyAnyUserToken,
  verifySessionToken,
} from "../src/sessions.js";
import { SharedDocs, docsBackend } from "../src/shared_docs.js";
import { SignupStore } from "../src/signups.js";

const KEY = "session-key";
const API = "api-token";
const UID = "aaaaaaaaaaaa";
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 23);
const tmp = () => mkdtempSync(join(tmpdir(), "safety-"));
const check = (token, now = T0) => verifyAnyUserToken({ sessionKey: KEY, legacyKey: API, token, now });

test("u2: good, tampered, wrong key, expired; u1 still accepted", () => {
  const t = makeSessionToken({ key: KEY, uid: UID, now: T0 });
  assert.match(t, /^u2\.a{12}\.[a-f0-9]{12}\.\d+\.[A-Za-z0-9_-]{32}$/);
  const s = verifySessionToken({ key: KEY, token: t, now: T0 });
  assert.equal(s.uid, UID);
  assert.equal(s.exp, T0 / 1000 + SESSION_LIFETIME_S);
  assert.equal(verifySessionToken({ key: "other", token: t, now: T0 }), null);
  assert.equal(verifySessionToken({ key: "", token: t, now: T0 }), null);
  assert.equal(check(t.slice(0, -1) + (t.endsWith("A") ? "B" : "A")), null, "bad signature");
  assert.equal(check(t.replace(`.${T0 / 1000}.`, `.${T0 / 1000 + 60}.`)), null, "edited time");
  assert.equal(check(t.replace(UID, "bbbbbbbbbbbb")), null, "edited uid");
  assert.ok(check(t, T0 + 180 * DAY - 1000));
  assert.equal(check(t, T0 + 180 * DAY), null, "expired");
  assert.equal(check(t).legacy, false);
  assert.deepEqual(check(makeUserToken(API, UID)), { uid: UID, sid: null, iat: null, exp: null, legacy: true, kind: "u1" });
  // Without SESSION_KEY (not deployed yet): u1 works, u2 doesn't.
  assert.equal(verifyAnyUserToken({ sessionKey: "", legacyKey: API, token: t, now: T0 }), null);
  assert.equal(verifyAnyUserToken({ sessionKey: "", legacyKey: API, token: makeUserToken(API, UID) }).uid, UID);
});

test("renewal: only a u2 token with under 30 days left, same session", () => {
  const session = check(makeSessionToken({ key: KEY, uid: UID, now: T0 }));
  assert.equal(renewedToken({ sessionKey: KEY, session, now: T0 + 149 * DAY }), null);
  const fresh = renewedToken({ sessionKey: KEY, session, now: T0 + 151 * DAY });
  const s = check(fresh, T0 + 200 * DAY);
  assert.equal(s.sid, session.sid);
  assert.equal(s.uid, UID);
  assert.equal(renewedToken({ sessionKey: KEY, session: check(makeUserToken(API, UID)), now: T0 }), null);
});

function setup({ isMirror = false, sessionKey = KEY } = {}) {
  const dir = tmp();
  const clock = { t: T0 };
  const now = () => clock.t;
  const docs = new SharedDocs(join(dir, "shared.db"));
  const accounts = new AccountStore({ dir: join(dir, "accounts"), dataDocs: docs, backend: docsBackend(docs, "accounts") });
  const invites = new InviteStore(dir);
  const signups = new SignupStore({ accounts, invites, backend: docsBackend(docs, "signup_requests"), now });
  const revocations = new Revocations({ docs, now });
  const stepped = [];
  const safety = new AccountSafety({
    sessionKey, legacyKey: API, accounts, invites, signups, revocations, dataDir: dir, isMirror, now,
    steps: [["extra", (uid) => stepped.push(uid)]], log: { error() {}, log() {} },
  });
  /** What requireApiToken lets through. */
  const accepted = (token) => {
    const s = verifyAnyUserToken({ sessionKey, legacyKey: API, token, now: clock.t });
    if (!s || invites.disabledUids().includes(s.uid)) return null;
    return revocations.isRevoked(s, { strictLegacy: Boolean(sessionKey) }) ? null : s;
  };
  const call = (sub, token, body) => safety.route(sub, { session: accepted(token), token, body });
  return { dir, docs, accounts, invites, signups, revocations, safety, clock, accepted, call, stepped };
}

test("logins give u1 until SESSION_KEY is set, u2 after", () => {
  assert.match(setup({ sessionKey: "" }).safety.issue(UID), /^u1\./);
  assert.match(setup().safety.issue(UID), /^u2\./);
});

test("upgrade: a u1 token gets a u2 one and keeps working itself", async () => {
  const t = setup();
  const u1 = makeUserToken(API, UID);
  const r = await t.call("session/upgrade", u1);
  assert.equal(r.status, 200);
  assert.equal(t.accepted(r.body.token).uid, UID);
  assert.equal(t.accepted(r.body.token).legacy, false);
  assert.ok(t.accepted(u1));
  assert.equal((await t.call("session/upgrade", r.body.token)).body.token, r.body.token);
  const off = setup({ sessionKey: "" });
  assert.equal((await off.call("session/upgrade", u1)).status, 404);
});

test("logout ends that session only; u1 is a no-op; the list is kept and published", async () => {
  const t = setup();
  const one = t.safety.issue(UID);
  const two = t.safety.issue(UID);
  const u1 = makeUserToken(API, UID);
  const sid = t.accepted(one).sid;
  assert.equal((await t.call("logout", u1)).status, 200);
  assert.ok(t.accepted(u1));
  assert.equal((await t.call("logout", one)).status, 200);
  assert.equal(t.accepted(one), null);
  assert.ok(t.accepted(two));
  assert.ok(t.docs.get("revoked_sessions", sid));

  // A mirror or the Iran catalog, from home's /app/revoked.json.
  const other = new Revocations({ now: () => T0 });
  other.setRemote(t.revocations.payload());
  assert.equal(other.isRevoked(check(one)), true);
  assert.equal(other.isRevoked(check(two)), false);
  other.setRemote({ uids: [] }); // an older home: the list is kept
  assert.equal(other.isRevoked(check(one)), true);
  // After a restart, from the synced store.
  assert.equal(new Revocations({ docs: t.docs, now: () => T0 }).isRevoked(check(one)), true);

  // Past its end the entry is dropped.
  t.clock.t += 181 * DAY;
  t.revocations.revoke("ffffffffffff");
  assert.equal(t.docs.get("revoked_sessions", sid), null);
});

test("logout-all refuses everything issued before, u1 too; a new login works", async () => {
  const t = setup();
  const one = t.safety.issue(UID);
  const two = t.safety.issue(UID);
  const u1 = makeUserToken(API, UID);
  const someone = t.safety.issue("bbbbbbbbbbbb");
  t.clock.t += 5000;
  const { token: poll } = t.signups.request({ sub: "g-9", email: "a@b.c" });
  t.signups.approve(t.signups.list()[0].id);
  const pollUid = t.signups.byToken(poll).uid;
  const mine = t.safety.issue(pollUid);
  assert.equal((await t.call("logout-all", two)).status, 200);
  for (const x of [one, two, u1]) assert.equal(t.accepted(x), null);
  assert.ok(t.accepted(someone));
  assert.ok(t.accepted(mine));
  t.clock.t += 1000;
  assert.ok(t.accepted(t.safety.issue(UID)));
  await t.call("logout-all", mine);
  assert.equal(t.signups.byToken(poll), null, "the approved poll token gives no more logins");

  const other = new Revocations({ now: () => t.clock.t });
  other.setRemote(t.revocations.payload());
  assert.equal(other.isRevoked(check(one, t.clock.t)), true);
});

test("a mirror never signs out or deletes", async () => {
  const t = setup({ isMirror: true });
  const token = t.safety.issue(UID);
  for (const sub of ["logout", "logout-all", "delete"]) assert.equal((await t.call(sub, token)).status, 503);
  assert.ok(t.accepted(token));
});

test("delete: the password is required; data is gone and tokens are refused", async () => {
  const t = setup();
  const { uid } = t.accounts.registerOpen({ username: "sara", password: "password-1" });
  const token = t.safety.issue(uid);
  const u1 = makeUserToken(API, uid);
  t.accounts.putData(uid, { likes: [1] });
  t.invites.member({ uid, name: "Sara" });
  const unused = t.invites.createForUser(uid, "friend").code;
  mkdirSync(join(t.dir, "users"), { recursive: true });
  mkdirSync(join(t.dir, "feedback"), { recursive: true });
  writeFileSync(join(t.dir, "users", "1111.jsonl"), "{}\n");
  writeFileSync(join(t.dir, "users", "2222.jsonl"), "{}\n");
  writeFileSync(join(t.dir, "users", "links.json"), JSON.stringify({ 1111: uid, 2222: "bbbbbbbbbbbb" }));
  writeFileSync(join(t.dir, "feedback", `2026-${uid}.json`), "{}");

  assert.deepEqual(await t.call("delete", token, {}), { status: 400, body: { error: "password_required" } });
  assert.deepEqual(await t.call("delete", token, { password: "nope-nope" }), { status: 401, body: { error: "wrong_password" } });
  assert.ok(t.accounts.usernameOf(uid));
  assert.deepEqual(await t.call("delete", token, { password: "password-1" }), { status: 200, body: { deleted: true } });

  assert.equal(t.accounts.usernameOf(uid), null);
  assert.equal(t.accounts.login({ username: "sara", password: "password-1" }), null);
  assert.equal(t.docs.get("account_data", uid), null);
  assert.equal(existsSync(join(t.dir, "accounts", "data", `${uid}.json`)), false);
  assert.equal(existsSync(join(t.dir, "users", "1111.jsonl")), false);
  assert.equal(existsSync(join(t.dir, "users", "2222.jsonl")), true);
  assert.deepEqual(JSON.parse(readFileSync(join(t.dir, "users", "links.json"), "utf8")), { 2222: "bbbbbbbbbbbb" });
  assert.equal(existsSync(join(t.dir, "feedback", `2026-${uid}.json`)), false);
  assert.equal(t.invites.list().some((e) => e.uid === uid || e.code === unused), false);
  assert.ok(t.invites.disabledUids().includes(uid));
  assert.deepEqual(t.stepped, [uid]);
  assert.equal(t.accepted(token), null);
  assert.equal(t.accepted(u1), null);
});

test("delete: a failed step keeps the account record so it can be run again", async () => {
  const t = setup();
  const { uid } = t.accounts.registerOpen({ username: "sara", password: "password-1" });
  let broken = true;
  t.safety.steps = [["x", () => { if (broken) throw new Error("disk"); }]];
  assert.equal(await t.safety.deleteUser(uid), false);
  assert.ok(t.accounts.usernameOf(uid));
  assert.ok(t.invites.disabledUids().includes(uid), "blocked already, with no invite entry");
  broken = false;
  assert.equal(await t.safety.deleteUser(uid), true);
  assert.equal(t.accounts.usernameOf(uid), null);
});

test("delete, Google-only: a Google sign-in in the last 10 minutes", async () => {
  const t = setup();
  const uid = "cccccccccccc";
  t.accounts.loginOrRegisterGoogle({ googleSub: "g-1", googleEmail: "sara@example.com", uid });
  const reauth = { status: 403, body: { error: "reauth_needed" } };

  // A new token that wasn't a sign-in (upgraded from a stolen u1) is not enough.
  const upgraded = (await t.call("session/upgrade", makeUserToken(API, uid))).body.token;
  assert.deepEqual(await t.call("delete", upgraded), reauth);

  const token = t.safety.issue(uid);
  t.safety.noteGoogleLogin(token);
  t.clock.t += 11 * 60_000;
  assert.deepEqual(await t.call("delete", token), reauth);
  // Renewing doesn't count as signing in.
  const renewed = makeSessionToken({ key: KEY, uid, sid: t.accepted(token).sid, now: t.clock.t });
  assert.deepEqual(await t.call("delete", renewed), reauth);

  const again = t.safety.issue(uid);
  t.safety.noteGoogleLogin(again);
  t.clock.t += 9 * 60_000;
  assert.equal((await t.call("delete", again)).status, 200);
  assert.equal(t.accounts.findByGoogleSub("g-1"), null);
});

test("delete: a password account with Google linked still needs the password", async () => {
  const t = setup();
  const { uid } = t.accounts.registerOpen({ username: "sara", password: "password-1" });
  t.accounts.linkGoogle({ uid, googleSub: "g-1" });
  const token = t.safety.issue(uid);
  t.safety.noteGoogleLogin(token);
  assert.equal((await t.call("delete", token)).body.error, "password_required");
  assert.equal((await t.call("delete", t.safety.issue("dddddddddddd"))).body.error, "no_account");
});

test("password guesses: 5 failures in 15 minutes per username", () => {
  let now = T0;
  const t = setup();
  t.safety.limiter = new FailureLimiter({ now: () => now });
  t.accounts.registerOpen({ username: "sara", password: "password-1" });
  const login = (username, password) => t.safety.attempt(username, () => t.accounts.login({ username, password }));
  for (let i = 0; i < 5; i++) assert.equal(login(i % 2 ? "Sara " : "sara", "wrong-pass").uid, null);
  assert.deepEqual(login("sara", "password-1"), { status: 429, body: { error: "too_many_attempts", retryAfter: 900 } });
  assert.equal(login("other", "wrong-pass").uid, null, "per username");
  now += 15 * 60_000;
  assert.ok(login("sara", "password-1").uid);
  for (let i = 0; i < 4; i++) login("sara", "wrong-pass");
  assert.ok(login("sara", "password-1").uid, "a good login starts over");
  assert.equal(login("sara", "wrong-pass").uid, null);
  assert.equal(login("sara", "password-1").status, undefined);
});

test("sync files: a user only writes their own", () => {
  const links = { abc: UID };
  assert.equal(ownedSyncId(links, "abc", UID), "abc");
  assert.equal(ownedSyncId(links, "free", "bbbbbbbbbbbb"), "free");
  assert.equal(ownedSyncId(links, "abc", null), "abc", "the server secret");
  const other = ownedSyncId(links, "abc", "bbbbbbbbbbbb");
  assert.match(other, /^[a-f0-9]{32}$/);
  assert.equal(other, ownedSyncId(links, "abc", "bbbbbbbbbbbb"));
  assert.notEqual(other, ownedSyncId(links, "abc", "cccccccccccc"));
});

test("Iran catalog: u2 accepted, signed-out and expired sessions refused", async () => {
  const catalog = new Catalog(join(tmp(), "catalog.db"));
  const revocations = new Revocations();
  const iran = createIranCatalog({
    catalog, token: API, sessionKey: KEY,
    revoked: (s) => revocations.isRevoked(s),
  });
  const server = http.createServer((req, res) => iran.handle(req, res, new URL(req.url, "http://x")));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const status = async (token) =>
    (await fetch(`http://127.0.0.1:${server.address().port}/artists/search?q=x`, { headers: { authorization: `Bearer ${token}` } })).status;
  try {
    const token = makeSessionToken({ key: KEY, uid: UID });
    assert.equal(await status(token), 200);
    assert.equal(await status(makeUserToken(API, UID)), 200);
    assert.equal(await status(makeSessionToken({ key: KEY, uid: UID, now: Date.now() - 181 * DAY })), 401);
    assert.equal(await status(makeSessionToken({ key: createHmac("sha256", "k").digest("hex"), uid: UID })), 401);
    const sid = verifySessionToken({ key: KEY, token }).sid;
    revocations.setRemote({ sessions: [{ sid, exp: Date.now() / 1000 + 60 }], logoutBefore: {} });
    assert.equal(await status(token), 401);
  } finally {
    server.close();
  }
});
