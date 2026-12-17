import { strict as assert } from "node:assert";
import { test } from "node:test";
import { UpstreamCache, stableJson } from "../src/upstream_cache.js";

const clock = () => {
  const c = { t: 1000, now: () => c.t };
  return c;
};
const ok = (value, bytes = 10) => async () => ({ value, bytes });

test("miss then hit, TTL expiry reloads", async () => {
  const c = clock();
  const k = new UpstreamCache({ now: c.now });
  let n = 0;
  const load = async () => ({ value: ++n, bytes: 1 });
  assert.deepEqual(await k.get("a", load, { ttlMs: 100 }), { value: 1, state: "MISS" });
  assert.equal((await k.get("a", load, { ttlMs: 100 })).state, "HIT");
  c.t += 250; // past 2x ttl
  assert.deepEqual(await k.get("a", load, { ttlMs: 100 }), { value: 2, state: "MISS" });
});

test("concurrent identical calls share one load", async () => {
  const k = new UpstreamCache();
  let n = 0;
  const load = async () => {
    n++;
    await new Promise((r) => setTimeout(r, 20));
    return { value: "x", bytes: 1 };
  };
  const rs = await Promise.all([1, 2, 3].map(() => k.get("a", load, { ttlMs: 1000 })));
  assert.equal(n, 1);
  assert.deepEqual(rs.map((r) => r.state).sort(), ["COALESCED", "COALESCED", "MISS"]);
});

test("stale entry is served while refreshing in the background", async () => {
  const c = clock();
  const k = new UpstreamCache({ now: c.now });
  let n = 0;
  const load = async () => ({ value: ++n, bytes: 1 });
  await k.get("a", load, { ttlMs: 100 });
  c.t += 150;
  const r = await k.get("a", load, { ttlMs: 100 });
  assert.deepEqual(r, { value: 1, state: "STALE" });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await k.get("a", load, { ttlMs: 100 }), { value: 2, state: "HIT" });
});

test("failed background refresh keeps stale and backs off", async () => {
  const c = clock();
  const k = new UpstreamCache({ now: c.now });
  await k.get("a", ok("old"), { ttlMs: 100 });
  c.t += 150;
  let calls = 0;
  const bad = async () => {
    calls++;
    throw new Error("down");
  };
  assert.equal((await k.get("a", bad, { ttlMs: 100 })).value, "old");
  await new Promise((r) => setImmediate(r));
  assert.equal((await k.get("a", bad, { ttlMs: 100 })).state, "STALE");
  assert.equal(calls, 1);
});

test("failures are negatively cached for 30 s", async () => {
  const c = clock();
  const k = new UpstreamCache({ now: c.now });
  let calls = 0;
  const bad = async () => {
    calls++;
    throw new Error("boom");
  };
  await assert.rejects(k.get("a", bad, { ttlMs: 100 }), /boom/);
  await assert.rejects(k.get("a", bad, { ttlMs: 100 }), /boom/);
  assert.equal(calls, 1);
  c.t += 31_000;
  await assert.rejects(k.get("a", bad, { ttlMs: 100 }), /boom/);
  assert.equal(calls, 2);
});

test("cache:false answers are not stored", async () => {
  const k = new UpstreamCache();
  let n = 0;
  const load = async () => ({ value: ++n, bytes: 1, cache: false });
  await k.get("a", load, { ttlMs: 1000 });
  assert.equal((await k.get("a", load, { ttlMs: 1000 })).value, 2);
});

test("byte cap evicts least recently used; oversize entries skipped", async () => {
  const k = new UpstreamCache({ maxBytes: 100 });
  await k.get("a", ok("a", 40), { ttlMs: 1e6 });
  await k.get("b", ok("b", 40), { ttlMs: 1e6 });
  await k.get("a", ok("a2", 40), { ttlMs: 1e6 }); // touch a
  await k.get("c", ok("c", 40), { ttlMs: 1e6 }); // evicts b
  assert.ok(k.bytes <= 100);
  assert.equal((await k.get("a", ok("zz", 40), { ttlMs: 1e6 })).state, "HIT");
  assert.equal((await k.get("b", ok("b3", 40), { ttlMs: 1e6 })).state, "MISS");
  await k.get("big", ok("x", 500), { ttlMs: 1e6 });
  assert.equal((await k.get("big", ok("x", 500), { ttlMs: 1e6 })).state, "MISS");
  await k.get("img", ok("x", 90), { ttlMs: 1e6, maxEntryBytes: 50 });
  assert.equal((await k.get("img", ok("x", 90), { ttlMs: 1e6, maxEntryBytes: 50 })).state, "MISS");
});

test("entry cap", async () => {
  const k = new UpstreamCache({ maxEntries: 2 });
  for (const key of ["a", "b", "c"]) await k.get(key, ok(key), { ttlMs: 1e6 });
  assert.equal(k.entries.size, 2);
  assert.ok(!k.entries.has("a"));
});

test("summary counts per route and resets", async () => {
  const k = new UpstreamCache();
  await k.get("a", ok(1), { ttlMs: 1000, route: "search" });
  await k.get("a", ok(1), { ttlMs: 1000, route: "search" });
  assert.match(k.summary(), /search hit=1 stale=0 miss=1/);
  assert.equal(k.summary(), null);
});

test("stableJson ignores key order and volatile fields", () => {
  const a = { context: { client: { hl: "en", visitorData: "x", clientVersion: "1" }, clickTracking: { a: 1 } }, browseId: "B" };
  const b = { browseId: "B", context: { clickTracking: { a: 2 }, client: { clientVersion: "1", visitorData: "y", hl: "en" } } };
  assert.equal(stableJson(a), stableJson(b));
  assert.notEqual(stableJson(a), stableJson({ ...a, browseId: "C" }));
});
