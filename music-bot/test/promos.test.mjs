import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { FeatureFlags, KNOWN_FLAGS } from "../src/feature_flags.js";
import { Promos, cleanPromo, handlePromoRoutes, promoFor } from "../src/promos.js";
import { SharedDocs } from "../src/shared_docs.js";

async function call(ctx, path, { method = "GET", body, who = { uid: null, username: null, group: "everyone" }, admin = null, plan = "free", isHome = true } = {}) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  Object.assign(req, { method, headers: {} });
  const res = { status: 0, json: null, headers: {}, setHeader(k, v) { this.headers[k] = v; } };
  const done = await handlePromoRoutes({
    req,
    res,
    url: new URL(path, "http://x"),
    ...ctx,
    sendJson: (r, status, json) => Object.assign(r, { status, json }),
    readBody: async (r) => JSON.parse(Buffer.concat(await r.toArray()).toString()),
    caller: async () => who,
    admin: () => admin,
    planOf: () => plan,
    isHome,
  });
  assert.equal(done, true);
  return res;
}

const setup = () => ({ promos: new Promos(), flags: new FeatureFlags() });
const add = (ctx, body) => ctx.promos.save({ title: "Go Plus", link: "plus", ...body }, { create: true });

test("the three switches are seeded off", () => {
  for (const k of ["ads", "house_promos", "upsell"]) assert.ok(KNOWN_FLAGS[k], k);
  const flags = new FeatureFlags();
  flags.seed();
  assert.equal(flags.get("house_promos").audience, "off");
  assert.deepEqual(flags.evaluate({ uid: "aaaaaaaaaaaa", username: "x1x", group: "team" }), {});
});

test("cards are cleaned; bad links, pictures and audiences are refused", () => {
  const card = cleanPromo({ id: "a", title: " Hi\u0000 ", link: "https://example.com/x" });
  assert.equal(card.title, "Hi");
  assert.equal(card.enabled, true);
  for (const [bad, code] of [
    [{ link: "http://example.com" }, "bad_link"],
    [{ link: "javascript:alert(1)" }, "bad_link"],
    [{ image: "file:///etc/passwd" }, "bad_image"],
    [{ title: "" }, "bad_title"],
    [{ audience: { plans: ["plus"] } }, "bad_plans"],
    [{ audience: { platforms: ["ios6"] } }, "bad_platforms"],
  ]) assert.throws(() => cleanPromo({ id: "a", title: "t", ...bad }), new RegExp(code));
});

test("audience: group, platform, enabled; paid plans never", () => {
  const card = cleanPromo({ id: "a", title: "t", audience: { groups: ["beta"], platforms: ["android"] } });
  assert.equal(promoFor(card, { group: "beta", platform: "android" }), true);
  assert.equal(promoFor(card, { group: "everyone", platform: "android" }), false);
  assert.equal(promoFor(card, { group: "beta", platform: "windows" }), false);
  for (const plan of ["plus", "family", "gift"]) assert.equal(promoFor(card, { plan, group: "beta", platform: "android" }), false);
  assert.equal(promoFor({ ...card, enabled: false }, { group: "beta", platform: "android" }), false);
});

test("GET /promos: nothing until a switch is on; the song break only with ads", async () => {
  const ctx = setup();
  add(ctx, { order: 2 });
  add(ctx, { title: "Invite", link: "invite", order: 1 });
  ctx.promos.setEverySongs(10);
  assert.deepEqual((await call(ctx, "/promos?platform=android&build=92")).json, { promos: [], everySongs: 0 });
  ctx.flags.save({ key: "house_promos", audience: "everyone" });
  let r = await call(ctx, "/promos?platform=android-arm64&build=92");
  assert.deepEqual(r.json.promos.map((c) => c.title), ["Invite", "Go Plus"]);
  assert.deepEqual(Object.keys(r.json.promos[0]).sort(), ["audience", "button", "id", "image", "link", "text", "title"]);
  assert.equal(r.json.everySongs, 0);
  ctx.flags.save({ key: "ads", audience: "everyone" });
  assert.equal((await call(ctx, "/promos")).json.everySongs, 10);
  // Signed out saying it has a plan: nothing. Signed in: the account's plan decides.
  assert.deepEqual((await call(ctx, "/promos?plan=plus")).json.promos, []);
  const who = { uid: "aaaaaaaaaaaa", username: "sara", group: "everyone" };
  assert.deepEqual((await call(ctx, "/promos?plan=free", { who, plan: "plus" })).json, { promos: [], everySongs: 0 });
  r = await call(ctx, "/promos?plan=plus", { who });
  assert.equal(r.json.promos.length, 2);
  assert.match(r.headers["Cache-Control"], /private/);
});

test("admin: needs the key, create / disable / delete, mirrors are read only", async () => {
  const ctx = setup();
  const admin = { id: "owner" };
  assert.equal((await call(ctx, "/admin/api/promos")).status, 401);
  assert.equal((await call(ctx, "/admin/api/promos", { method: "POST", body: { create: true, title: "x" } })).status, 401);
  const made = await call(ctx, "/admin/api/promos", { method: "POST", admin, body: { create: true, title: "News" } });
  assert.equal(made.status, 200);
  const id = made.json.id;
  const off = await call(ctx, "/admin/api/promos", { method: "POST", admin, body: { id, enabled: false } });
  assert.equal(off.json.enabled, false);
  assert.equal(off.json.title, "News");
  assert.equal((await call(ctx, "/admin/api/promos", { method: "POST", admin, body: { id: "nope", title: "t" } })).status, 404);
  assert.equal((await call(ctx, "/admin/api/promos/settings", { method: "POST", admin, body: { everySongs: -1 } })).status, 400);
  assert.equal((await call(ctx, "/admin/api/promos/delete", { method: "POST", admin, isHome: false, body: { id } })).status, 409);
  assert.equal((await call(ctx, "/admin/api/promos/delete", { method: "POST", admin, body: { id } })).status, 200);
  assert.equal((await call(ctx, "/admin/api/promos", { admin })).json.promos.length, 0);
});

test("cards and the song break stay in the synced store", () => {
  const docs = new SharedDocs(join(mkdtempSync(join(tmpdir(), "promos-")), "s.db"));
  const a = new Promos({ docs });
  a.save({ title: "Kept" }, { create: true });
  a.setEverySongs(7);
  const b = new Promos({ docs });
  assert.deepEqual(b.list().map((c) => c.title), ["Kept"]);
  assert.equal(b.everySongs, 7);
});

test("the dashboard has the Promos tab and its script parses", () => {
  const html = readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8");
  assert.match(html, /\["promos", "Promos"\]/);
  assert.match(html, /promos: pagePromos/);
  const script = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
  assert.doesNotThrow(() => new Function(script));
});
