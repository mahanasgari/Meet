// "Your devices": what home remembers about each session, who may see and end
// which, and that a signed-out device is refused on home, on mirrors and by
// the Iran catalog server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "./temp_dirs.mjs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceSessions, OLDER_ID, SEEN_WRITE_MS, deviceDetails } from "../src/device_sessions.js";
import { Revocations, makeSessionToken3, sessionKeyPair, verifyAnyUserToken } from "../src/sessions.js";
import { AccountSafety } from "../src/account_safety.js";
import { AccountStore } from "../src/accounts.js";
import { InviteStore, makeUserToken } from "../src/invites.js";
import { SignupStore } from "../src/signups.js";
import { SharedDocs, docsBackend } from "../src/shared_docs.js";
import { Catalog } from "../src/catalog.js";
import { createIranCatalog } from "../src/iran_catalog.js";

const KEY = "session-key";
const API = "api-token";
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 25);
const quiet = { error() {}, warn() {}, log() {} };
const tmp = () => mkdtempSync(join(tmpdir(), "devices-"));
const pem = (k) => k.export({ type: k.type === "private" ? "pkcs8" : "spki", format: "pem" });
const keyPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return sessionKeyPair({ signing: pem(privateKey), verify: pem(publicKey) });
};
const query = (o) => deviceDetails(new URLSearchParams(o));

/** A home server's account parts; [u3]: with home's signing key. */
function home({ u3 = true } = {}) {
  const dir = tmp();
  const clock = { t: T0 };
  const now = () => clock.t;
  const docs = new SharedDocs(join(dir, "shared.db"));
  const accounts = new AccountStore({ dir: join(dir, "accounts"), dataDocs: docs, backend: docsBackend(docs, "accounts") });
  const invites = new InviteStore(dir);
  const signups = new SignupStore({ accounts, invites, backend: docsBackend(docs, "signup_requests"), now });
  const revocations = new Revocations({ docs, now });
  const devices = new DeviceSessions({ file: join(dir, "sessions.db"), revocations, now });
  const keys = u3 ? keyPair() : { signingKey: null, verifyKey: null };
  const safety = new AccountSafety({
    sessionKey: KEY, legacyKey: API, ...keys, accounts, invites, signups, revocations, devices, dataDir: dir, now, log: quiet,
  });
  const check = (token) => {
    const s = verifyAnyUserToken({ sessionKey: KEY, legacyKey: API, verifyKey: keys.verifyKey, token, now: clock.t });
    return s && !revocations.isRevoked(s) ? s : null;
  };
  /** One request, as requireApiToken does it: checked, then noted. */
  const use = (token, details = {}) => {
    const s = check(token);
    if (s) devices.seen(s, details);
    return s;
  };
  const call = (sub, token, body) => safety.route(sub, { session: use(token), token, body });
  const list = async (token) => (await call("devices", token)).body.devices;
  const account = (name) => {
    const { uid } = accounts.registerOpen({ username: name, password: "password-123" });
    return { uid, login: () => ((clock.t += 1000), safety.issue(uid)) };
  };
  return { dir, clock, docs, accounts, invites, signups, revocations, devices, keys, safety, check, use, call, list, account };
}

test("details: cleaned; releases 91 and 94 give platform and build only", () => {
  assert.deepEqual(query({ device: "Samsung SM-S918B", platform: "android", ver: "1.0.0", build: "95" }), {
    name: "Samsung SM-S918B", platform: "android", app: "1.0.0 (95)",
  });
  assert.deepEqual(query({ build: "94", platform: "android" }), { name: null, platform: "android", app: "build 94" });
  assert.deepEqual(query({ device: " a\u0000\n<b>\u202e ", platform: "toaster", ver: "1; drop", build: "x" }), {
    name: "a b", platform: null, app: null,
  });
  assert.equal(query({ device: "x".repeat(200) }).name.length, 60);
  assert.deepEqual(query({}), { name: null, platform: null, app: null });
});

for (const u3 of [true, false]) {
  test(`list: own sessions only, this one first, no secrets (${u3 ? "u3" : "u2"})`, async () => {
    const t = home({ u3 });
    const ada = t.account("ada");
    const bob = t.account("bob");
    const phone = ada.login();
    const pc = ada.login();
    const other = bob.login();
    t.use(phone, query({ device: "Pixel 8", platform: "android", ver: "1.0.0", build: "95" }));
    t.clock.t += HOUR;
    t.use(pc); // says nothing: an older session
    t.use(other, query({ device: "Bob's", platform: "linux" }));
    const rows = await t.list(phone);
    assert.deepEqual(rows.map((r) => r.id), [t.check(phone).sid, t.check(pc).sid]);
    assert.deepEqual(rows.map((r) => r.current), [true, false]);
    assert.deepEqual(rows.map((r) => r.canSignOut), [false, true]);
    assert.deepEqual([rows[0].name, rows[0].platform, rows[0].app], ["Pixel 8", "android", "1.0.0 (95)"]);
    assert.deepEqual([rows[1].name, rows[1].platform, rows[1].app], [null, null, null]);
    assert.deepEqual(Object.keys(rows[0]).sort(), ["app", "canSignOut", "current", "firstSeen", "id", "lastSeen", "name", "platform"]);
    const text = JSON.stringify(rows);
    for (const token of [phone, pc]) assert.ok(!text.includes(token) && !text.includes(token.split(".").at(-1)));
    assert.equal((await t.list(other)).length, 1);
  });
}

test("last seen is written at most once an hour per session", () => {
  const t = home();
  const token = t.account("ada").login();
  t.use(token);
  assert.equal(t.devices.writes, 1);
  t.use(token, query({ platform: "android" })); // details learnt: saved
  assert.equal(t.devices.writes, 2);
  for (let i = 0; i < 180; i++) {
    t.clock.t += 20_000;
    t.use(token, query({ platform: "android" }));
  }
  assert.equal(t.devices.writes, 3, "one more for an hour of polling");
  // A restart reads the disk and doesn't write again within the hour.
  const again = new DeviceSessions({ file: join(t.dir, "sessions.db"), revocations: t.revocations, now: () => t.clock.t });
  t.clock.t += SEEN_WRITE_MS - 60_000;
  again.seen(t.check(token));
  assert.equal(again.writes, 0);
});

test("sign out one: refused from then on, replay too; the others stay", async () => {
  const t = home();
  const ada = t.account("ada");
  const phone = ada.login();
  const pc = ada.login();
  t.use(phone);
  const id = t.use(pc).sid;
  assert.deepEqual(await t.call("devices/signout", phone, { id }), { status: 200, body: { ok: true } });
  assert.equal(t.check(pc), null);
  assert.equal(t.use(pc), null);
  assert.equal((await t.call("devices", pc)).status, 400, "no session: nothing to see");
  assert.equal((await t.call("devices/signout-others", pc)).status, 400);
  assert.ok(t.check(phone));
  assert.deepEqual((await t.list(phone)).map((r) => r.current), [true]);
  assert.equal((await t.call("devices/signout", phone, { id })).status, 404);
  // After a restart of home too.
  const later = new Revocations({ docs: t.docs, now: () => t.clock.t });
  assert.equal(later.isRevoked({ uid: ada.uid, sid: id, iat: T0 / 1000 + 9999 }), true);
});

test("sign out one: not another account's, not this one, no guesses", async () => {
  const t = home();
  const ada = t.account("ada").login();
  const bob = t.account("bob").login();
  const bobSid = t.use(bob).sid;
  assert.equal((await t.call("devices/signout", ada, { id: bobSid })).status, 404);
  assert.ok(t.check(bob), "bob stays signed in");
  assert.equal((await t.call("devices/signout", ada, { id: t.check(ada).sid })).status, 400);
  for (const id of [undefined, "", "uid:x", "ffffffffffff", ["a"]]) {
    assert.equal((await t.call("devices/signout", ada, { id })).status, 404);
  }
  assert.deepEqual(t.revocations.payload(), { sessions: [], logoutBefore: {} });
  await t.call("devices/signout-others", ada);
  assert.ok(t.check(bob));
  assert.equal((await t.list(bob)).length, 1);
});

for (const u3 of [true, false]) {
  test(`sign out all others: unseen and u1 sessions too; this one gets a new token (${u3 ? "u3" : "u2"})`, async () => {
    const t = home({ u3 });
    const ada = t.account("ada");
    const mine = ada.login();
    const seen = ada.login();
    const unseen = ada.login();
    const u1 = makeUserToken(API, ada.uid);
    t.use(mine, query({ device: "Pixel 8" }));
    t.use(seen);
    t.clock.t += 2000;
    const sameSecond = t.safety.issue(ada.uid);
    t.use(sameSecond);
    const sid = t.check(mine).sid;
    const r = await t.call("devices/signout-others", mine);
    assert.equal(r.status, 200);
    for (const token of [mine, seen, unseen, sameSecond, u1]) assert.equal(t.check(token), null);
    assert.equal(t.check(r.body.token).sid, sid, "same session, so the same entry");
    const rows = await t.list(r.body.token);
    assert.deepEqual(rows.map((x) => [x.id, x.name, x.current]), [[sid, "Pixel 8", true]]);
    assert.ok(t.check(ada.login()), "signing in again works");
  });
}

test("old u1 tokens: one 'older' entry, gone once upgraded", async () => {
  const t = home();
  const ada = t.account("ada");
  const u1 = makeUserToken(API, ada.uid);
  const pc = ada.login();
  t.use(u1);
  const rows = await t.list(pc);
  assert.deepEqual(rows.map((r) => [r.id === OLDER_ID, r.canSignOut]), [[false, false], [true, false]]);
  assert.equal((await t.call("devices/signout", pc, { id: OLDER_ID })).status, 404);
  assert.deepEqual((await t.list(u1)).map((r) => r.current), [true, false]);
  await t.call("session/upgrade", u1);
  assert.equal((await t.list(pc)).length, 1);
  // Its own "sign out all others" gives it a session token.
  const r = await t.call("devices/signout-others", u1);
  assert.equal(t.check(u1), null);
  assert.equal((await t.list(r.body.token)).length, 1);
});

test("an identity without an account (a shared invite) has no device list", async () => {
  const t = home();
  const token = t.safety.issue("cccccccccccc");
  for (const sub of ["devices", "devices/signout", "devices/signout-others"]) {
    assert.equal((await t.call(sub, token, { id: "ffffffffffff" })).status, 403);
  }
  assert.ok(t.check(token));
});

test("log out, sign out everywhere and deleting the account drop the entries", async () => {
  const t = home();
  const ada = t.account("ada");
  const a = ada.login();
  const b = ada.login();
  t.use(a);
  t.use(b);
  await t.call("logout", a);
  assert.equal((await t.list(b)).length, 1);
  await t.call("logout-all", b);
  assert.equal(t.devices.ids(ada.uid).length, 0);
  const c = ada.login();
  t.use(c);
  await t.safety.deleteUser(ada.uid);
  assert.equal(t.devices.ids(ada.uid).length, 0);
});

test("entries are dropped after 180 days unused and capped per account", () => {
  const t = home();
  const ada = t.account("ada");
  for (let i = 0; i < 130; i++) t.use(ada.login());
  assert.equal(t.devices.ids(ada.uid).length, 100);
  assert.equal(t.devices.list(ada.uid, null).length, 50);
  t.clock.t += 181 * DAY;
  t.use(ada.login());
  assert.equal(t.devices.ids(ada.uid).length, 1);
});

test("a mirror refuses a signed-out device from the synced store or home's list", async () => {
  const t = home();
  const ada = t.account("ada");
  const phone = ada.login();
  const pc = ada.login();
  t.use(phone);
  const { sid } = t.use(pc);
  // One mirror polls home's /app/revoked.json, one syncs the shared records.
  const polled = new Revocations({ now: () => t.clock.t });
  const syncedDocs = new SharedDocs(join(tmp(), "shared.db"));
  const synced = new Revocations({ docs: syncedDocs, now: () => t.clock.t });
  const session = verifyAnyUserToken({ verifyKey: t.keys.verifyKey, token: pc, now: t.clock.t });
  assert.equal(polled.isRevoked(session), false);
  await t.call("devices/signout", phone, { id: sid });
  polled.setRemote(t.revocations.payload());
  assert.equal(polled.isRevoked(session), true);
  syncedDocs.put("revoked_sessions", sid, t.docs.get("revoked_sessions", sid));
  syncedDocs.changed();
  assert.equal(synced.isRevoked(session), true);
  // Never takes the session that signed it out.
  assert.equal(polled.isRevoked(t.check(phone)), false);
  // The other way of signing out, the same lists.
  const tablet = ada.login();
  t.clock.t += 1000;
  await t.call("devices/signout-others", phone);
  polled.setRemote(t.revocations.payload());
  assert.equal(polled.isRevoked(verifyAnyUserToken({ verifyKey: t.keys.verifyKey, token: tablet, now: t.clock.t })), true);
});

test("the Iran catalog server refuses it too, and says it was signed out", async () => {
  const file = join(tmp(), "c.db");
  new Catalog(file).close();
  const keys = keyPair();
  const revocations = new Revocations();
  const iran = createIranCatalog({
    catalog: new Catalog(file, { readOnly: true }), token: API, verifyKey: keys.verifyKey,
    revoked: (s) => revocations.isRevoked(s), log: quiet,
  });
  const server = http.createServer(async (req, res) => {
    await iran.handle(req, res, new URL(req.url, "http://x"));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const token = makeSessionToken3({ signingKey: keys.signingKey, uid: "aaaaaaaaaaaa", sid: "bbbbbbbbbbbb" });
  const ask = () => fetch(`http://127.0.0.1:${server.address().port}/song/meta?id=aaaaaaaaaaa`, { headers: { authorization: `Bearer ${token}` } });
  try {
    assert.equal((await ask()).status, 404);
    revocations.setRemote({ sessions: [{ sid: "bbbbbbbbbbbb", exp: Date.now() / 1000 + 60 }] });
    const r = await ask();
    assert.equal(r.status, 401);
    assert.deepEqual(await r.json(), { error: "unauthorized", signedOut: true });
  } finally {
    server.close();
  }
});
