import { strict as assert } from "node:assert";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { ChangeFeed, decodeRows, encodeRows, syncPosition } from "../src/catalog_sync.js";
import {
  FeatureFlags,
  KNOWN_FLAGS,
  bucket,
  cleanFlag,
  flagOn,
  handleFeatureRoutes,
  normalizePlatform,
  telegramFeature,
} from "../src/feature_flags.js";
import { SharedDocs } from "../src/shared_docs.js";

const team = { uid: "aaaaaaaaaaaa", username: "owner", group: "team" };
const beta = { uid: "bbbbbbbbbbbb", username: "tester", group: "beta" };
const user = { uid: "cccccccccccc", username: "sara", group: "everyone" };
const anon = { uid: null, username: null, group: "everyone" };
const flag = (o) => ({ ...cleanFlag({ key: "x_feature", ...o }) });

test("audiences include the narrower groups; off is off for all", () => {
  const on = (audience, who) => flagOn(flag({ audience }), who);
  assert.deepEqual([team, beta, user, anon].map((w) => on("off", w)), [false, false, false, false]);
  assert.deepEqual([team, beta, user, anon].map((w) => on("team", w)), [true, false, false, false]);
  assert.deepEqual([team, beta, user, anon].map((w) => on("beta", w)), [true, true, false, false]);
  assert.deepEqual([team, beta, user, anon].map((w) => on("everyone", w)), [true, true, true, true]);
});

test("percentage: stable per account and key, about the share asked, narrower groups always in", () => {
  assert.equal(bucket("cccccccccccc", "k"), bucket("cccccccccccc", "k"));
  assert.notEqual(bucket("cccccccccccc", "k"), bucket("cccccccccccc", "other"));
  const f = flag({ audience: "everyone", percent: 10 });
  let n = 0;
  const uids = Array.from({ length: 4000 }, (_, i) => i.toString(16).padStart(12, "0"));
  for (const uid of uids) if (flagOn(f, { uid, group: "everyone" })) n++;
  assert.ok(n > 300 && n < 500, `about 10%: ${n}`);
  // The same accounts every time (and on every server: no state).
  const again = uids.filter((uid) => flagOn(f, { uid, group: "everyone" })).length;
  assert.equal(again, n);
  // Raising the share keeps those who had it.
  const f30 = flag({ audience: "everyone", percent: 30 });
  for (const uid of uids) if (flagOn(f, { uid, group: "everyone" })) assert.ok(flagOn(f30, { uid, group: "everyone" }));
  assert.ok(flagOn(f, team) && flagOn(f, beta), "team and beta always in");
  assert.equal(flagOn(f, anon), false, "anonymous: no percentage");
  assert.equal(flagOn(flag({ audience: "everyone", percent: 0 }), user), false);
  // Percentage of the team itself when the audience is team.
  const t0 = flag({ audience: "team", percent: 0 });
  assert.equal(flagOn(t0, team), false);
});

test("min build, platform, allowlist and kill switch", () => {
  const f = flag({ audience: "everyone", minBuild: 92 });
  assert.equal(flagOn(f, { ...user, build: 91 }), false);
  assert.equal(flagOn(f, { ...user, build: 92 }), true);
  assert.equal(flagOn(f, { ...user }), false, "unknown build: off");
  const p = flag({ audience: "everyone", platforms: ["android", "web"] });
  assert.equal(flagOn(p, { ...user, platform: "android" }), true);
  assert.equal(flagOn(p, { ...user, platform: "windows" }), false);
  assert.equal(flagOn(p, user), false, "unknown device: off");
  const a = flag({ audience: "off", allow: "Sara, @ali" });
  assert.deepEqual(a.allow, ["ali", "sara"]);
  assert.equal(flagOn(a, user), true);
  assert.equal(flagOn(a, beta), false);
  assert.equal(flagOn(a, { ...anon, username: "sara" }), false, "a name needs an account");
  // The allowlist still needs the code (build) on the device.
  assert.equal(flagOn({ ...a, minBuild: 100 }, { ...user, build: 99 }), false);
  for (const f2 of [flag({ audience: "everyone", killed: true }), { ...a, killed: true }]) {
    assert.equal(flagOn(f2, team), false);
    assert.equal(flagOn(f2, user), false);
  }
  assert.equal(normalizePlatform("android-arm64"), "android");
  assert.equal(normalizePlatform("linux-deb"), "linux");
  assert.equal(normalizePlatform("ios"), "");
});

test("bad input is refused", () => {
  for (const bad of [{ key: "Bad" }, { key: "a" }, { key: "ok_key", audience: "all" }, { key: "ok_key", percent: 101 }, { key: "ok_key", platforms: ["ios"] },
    { key: "ok_key", minBuild: -1 }, { key: "ok_key", allow: ["no spaces"] }])
    assert.throws(() => cleanFlag(bad), /bad_/);
});

test("evaluate: only the keys that are on; unknown keys simply absent; anonymous gets plain everyone flags", () => {
  const ff = new FeatureFlags();
  ff.save({ key: "plain", audience: "everyone" });
  ff.save({ key: "tenth", audience: "everyone", percent: 10 });
  ff.save({ key: "named", audience: "off", allow: ["sara"] });
  ff.save({ key: "testers", audience: "beta" });
  ff.save({ key: "new_app", audience: "everyone", minBuild: 95, platforms: ["android"] });
  assert.deepEqual(ff.evaluate(anon), { plain: true });
  assert.deepEqual(ff.evaluate({ ...team, build: 95, platform: "android-arm64" }), { new_app: true, plain: true, tenth: true, testers: true });
  const u = ff.evaluate(user);
  assert.equal(u.named, true);
  assert.equal(u.testers, undefined);
  assert.equal(u.new_app, undefined);
});

test("history is append-only and says who changed what; seeding makes the known flags once, off", () => {
  let t = 1_000;
  const ff = new FeatureFlags({ now: () => ++t });
  assert.equal(ff.seed(), Object.keys(KNOWN_FLAGS).length);
  for (const k of ["payments", "username_change", "premium_settings", "invite_rewards", "recommender_v2_params"]) assert.equal(ff.get(k).audience, "off");
  ff.save({ key: "payments", audience: "team" }, { by: "master" });
  ff.save({ ...ff.get("payments"), audience: "team" }, { by: "master" }); // no change, no entry
  ff.remove("invite_rewards", { by: "telegram" });
  assert.equal(ff.seed(), 0, "a deleted known flag isn't made again");
  assert.equal(ff.get("invite_rewards"), null);
  const h = ff.history();
  assert.equal(h[0].action, "delete");
  assert.equal(h[0].by, "telegram");
  assert.deepEqual(h[1].changes, { audience: ["off", "team"] });
  assert.equal(h[1].by, "master");
  assert.equal(ff.history({ key: "payments" }).length, 2);
  assert.throws(() => ff.save({ key: "payments" }, { create: true }), /exists/);
});

const server = (d, origin) => {
  const docs = new SharedDocs(join(d, origin, "shared.db"));
  docs.db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");
  const feed = new ChangeFeed({ db: docs.db, outFile: join(d, origin, "out.db"), origin, keepMs: Infinity });
  return { docs, feed };
};
const ship = (a, b) => {
  a.feed.flush();
  b.feed.apply(a.feed.origin, decodeRows(encodeRows(a.feed.read(syncPosition(b.docs.db, a.feed.origin)))));
  b.docs.changed();
};

test("flags made at home reach a mirror, which answers the same (home down)", () => {
  const d = mkdtempSync(join(tmpdir(), "ff-"));
  const home = server(d, "home");
  const de = server(d, "germany");
  const hf = new FeatureFlags({ docs: home.docs });
  hf.seed();
  hf.save({ key: "payments", audience: "everyone", percent: 25 }, { by: "master" });
  const mf = new FeatureFlags({ docs: de.docs });
  assert.deepEqual(mf.evaluate(team), {});
  ship(home, de);
  assert.equal(mf.list().length, hf.list().length);
  for (let i = 0; i < 200; i++) {
    const who = { uid: i.toString(16).padStart(12, "0"), group: "everyone" };
    assert.deepEqual(mf.evaluate(who), hf.evaluate(who));
  }
  hf.save({ ...hf.get("payments"), killed: true }, { by: "master" });
  ship(home, de);
  assert.deepEqual(mf.evaluate(team), {}, "the kill reached the mirror");
  assert.equal(mf.history({ key: "payments" })[0].changes.killed[1], true, "history synced too");
  // A store opened later (restart) reads them back.
  assert.equal(new FeatureFlags({ docs: de.docs }).get("payments").killed, true);
});

// --- routes ---
const fakeRes = () => {
  const r = { headers: {}, setHeader(k, v) { r.headers[k.toLowerCase()] = v; }, writeHead(s, h) { r.status = s; Object.assign(r.headers, h || {}); },
    end(b) { r.body = b ? String(b) : ""; } };
  r.json = () => JSON.parse(r.body);
  return r;
};
const sendJson = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};
const readBody = async (req) => {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
};
const ADMIN = "Bearer admin-key";
async function call(ff, method, path, { auth = "", body, home = true, etag } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  req.method = method;
  req.headers = { authorization: auth, ...(etag ? { "if-none-match": etag } : {}) };
  const res = fakeRes();
  const users = { "Bearer team": team, "Bearer sara": user };
  const handled = await handleFeatureRoutes({
    req, res, url: new URL(`http://x${path}`), flags: ff, sendJson, readBody, isHome: home,
    caller: (q, s) => {
      const a = q.headers.authorization;
      if (!a) return anon;
      if (users[a]) return users[a];
      sendJson(s, 401, { error: "unauthorized" });
      return null;
    },
    admin: (q) => (q.headers.authorization === ADMIN ? { id: "ops-key" } : null),
    lookup: (n) => [team, beta, user].find((u) => u.username === n || u.uid === n) || null,
  });
  return { handled, res };
}

test("/features: anonymous and personal answers, cache headers, ETag, bad token", async () => {
  const ff = new FeatureFlags();
  ff.save({ key: "plain", audience: "everyone" });
  ff.save({ key: "testers", audience: "team" });
  const a = await call(ff, "GET", "/features?build=91&platform=android");
  assert.deepEqual(a.res.json(), { features: { plain: true } });
  assert.match(a.res.headers["cache-control"], /public/);
  const again = await call(ff, "GET", "/features?build=91&platform=android", { etag: a.res.headers.etag });
  assert.equal(again.res.status, 304);
  const t = await call(ff, "GET", "/features", { auth: "Bearer team" });
  assert.deepEqual(t.res.json(), { features: { plain: true, testers: true } });
  assert.match(t.res.headers["cache-control"], /private/);
  const bad = await call(ff, "GET", "/features", { auth: "Bearer nope" });
  assert.equal(bad.res.status, 401);
  assert.equal((await call(ff, "GET", "/song/info")).handled, false);
});

test("admin routes need the admin key, change only on home, and record who", async () => {
  const ff = new FeatureFlags();
  for (const auth of ["", "Bearer sara", "Bearer team"]) {
    assert.equal((await call(ff, "GET", "/admin/api/features", { auth })).res.status, 401);
    assert.equal((await call(ff, "POST", "/admin/api/features", { auth, body: { key: "evil", audience: "everyone" } })).res.status, 401);
  }
  assert.equal(ff.get("evil"), null);
  const made = await call(ff, "POST", "/admin/api/features", { auth: ADMIN, body: { key: "lyrics_v2", create: true, audience: "beta", percent: 50, description: "New lyrics" } });
  assert.equal(made.res.status, 200);
  assert.equal(made.res.json().updatedBy, "ops-key");
  assert.equal((await call(ff, "POST", "/admin/api/features", { auth: ADMIN, body: { key: "lyrics_v2", create: true } })).res.status, 409);
  assert.equal((await call(ff, "POST", "/admin/api/features", { auth: ADMIN, body: { key: "Bad Key" } })).res.json().error, "bad_key");
  const list = (await call(ff, "GET", "/admin/api/features", { auth: ADMIN })).res.json();
  assert.equal(list.flags[0].key, "lyrics_v2");
  assert.equal(list.history[0].by, "ops-key");
  assert.equal(list.home, true);
  const prev = (await call(ff, "POST", "/admin/api/features/preview", { auth: ADMIN, body: { username: "tester" } })).res.json();
  assert.equal(prev.who.group, "beta");
  assert.equal((await call(ff, "POST", "/admin/api/features/preview", { auth: ADMIN, body: { username: "ghost" } })).res.status, 404);
  // A mirror shows them but refuses changes (home owns them); preview still works there.
  const m = await call(ff, "POST", "/admin/api/features", { auth: ADMIN, home: false, body: { key: "lyrics_v2", audience: "everyone" } });
  assert.equal(m.res.status, 409);
  assert.equal((await call(ff, "POST", "/admin/api/features/preview", { auth: ADMIN, home: false, body: {} })).res.status, 200);
  assert.equal(ff.get("lyrics_v2").audience, "beta");
  const del = await call(ff, "POST", "/admin/api/features/delete", { auth: ADMIN, body: { key: "lyrics_v2" } });
  assert.equal(del.res.status, 200);
  assert.equal((await call(ff, "GET", "/admin/api/features/history?key=lyrics_v2", { auth: ADMIN })).res.json().history[0].action, "delete");
});

test("telegram /feature changes one on home only", () => {
  const ff = new FeatureFlags();
  ff.save({ key: "payments", audience: "off" });
  assert.match(telegramFeature(ff, "payments team"), /payments: team/);
  assert.match(telegramFeature(ff, "payments 25%"), /team 25%/);
  assert.match(telegramFeature(ff, "payments kill"), /KILLED/);
  assert.match(telegramFeature(ff, "nope team"), /No flag/);
  assert.match(telegramFeature(ff, "payments everyone", { isHome: false }), /home server only/);
  assert.match(telegramFeature(ff, "payments"), /Usage/);
  assert.equal(ff.history({ key: "payments" })[0].by, "telegram");
});

test("onForAccount: the server's own checks don't need the app's build", () => {
  const ff = new FeatureFlags();
  assert.equal(ff.onForAccount("friends", user), false); // not made yet
  ff.save({ key: "friends", audience: "everyone", minBuild: 108, platforms: ["android"] });
  assert.equal(ff.evaluate(user).friends, undefined);
  assert.equal(ff.onForAccount("friends", user), true);
  ff.save({ key: "friends", audience: "beta" });
  assert.deepEqual([user, beta, team].map((w) => ff.onForAccount("friends", w)), [false, true, true]);
  ff.save({ key: "friends", audience: "everyone", killed: true });
  assert.equal(ff.onForAccount("friends", user), false);
});
