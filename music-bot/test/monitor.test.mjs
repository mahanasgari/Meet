import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Monitor, cycleVerdict, nextAlerts, parseServices, probeAlerts, resourceAlerts, slug, storePushAlerts } from "../src/monitor.js";

const tmp = () => mkdtempSync(join(tmpdir(), "mon-"));
const DAY = 864e5;
// Fixed instant: 2026-10-10T12:00:00Z. History files are named by UTC day.
const NOW = Date.UTC(2026, 9, 10, 12, 0);
const newMonitor = (dir) => new Monitor({ dir, token: "t", targets: () => [], localStats: () => ({}) });

test("slug makes url-safe ids", () => {
  assert.equal(slug("United States"), "united-states");
  assert.equal(slug("Germany"), "germany");
  assert.equal(slug("  --Meet!! "), "meet");
  assert.equal(slug(""), "server");
});

test("parseServices keeps only valid http(s) services", () => {
  assert.deepEqual(parseServices("Meet=https://a/api/health, bad, X=ftp://x"), [
    { id: "meet", label: "Meet", url: "https://a/api/health", role: "service" },
  ]);
  assert.deepEqual(parseServices(""), []);
  assert.deepEqual(parseServices(undefined), []);
});

test("nextAlerts: up to down raises a down alert with the error", () => {
  const out = nextAlerts({ down: false }, { down: true, error: "HTTP 502", checkedAt: "2026-10-10T10:00:00.000Z" }, "Germany");
  assert.deepEqual(out, [{ level: "down", text: "Germany is down (HTTP 502)" }]);
  const noAnswer = nextAlerts({ down: false }, { down: true, error: null }, "Germany");
  assert.equal(noAnswer[0].text, "Germany is down (no answer)");
});

test("nextAlerts: down to up says how long it was down", () => {
  const out = nextAlerts(
    { down: true, downSince: "2026-10-10T10:00:00.000Z" },
    { down: false, checkedAt: "2026-10-10T10:05:00.000Z" },
    "Germany",
  );
  assert.deepEqual(out, [{ level: "up", text: "Germany is back after 5 min" }]);
});

test("nextAlerts: YouTube blocked and recovered", () => {
  const blocked = nextAlerts({ down: false, ytBlocked: false }, { down: false, ytBlocked: true, ytDetail: "403" }, "DE");
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].level, "warn");
  assert.ok(blocked[0].text.includes("YouTube is failing"));
  assert.ok(blocked[0].text.includes("403"));

  const back = nextAlerts({ down: false, ytBlocked: true }, { down: false, ytBlocked: false }, "DE");
  assert.deepEqual(back, [{ level: "up", text: "YouTube works again on DE" }]);
});

test("nextAlerts: first YouTube result (undefined to true) raises nothing", () => {
  assert.deepEqual(nextAlerts({ down: false }, { down: false, ytBlocked: true }, "DE"), []);
});

test("history buckets 15 minutes: up = min, ms = average of non-null", () => {
  const dir = tmp();
  const m = newMonitor(dir);
  const t0 = Date.UTC(2026, 9, 10, 12, 0); // a 15-minute bucket start
  const lines = [
    [t0, "de", 1, 100],
    [t0 + 60_000, "de", 0, null],
    [t0 + 120_000, "de", 1, 300],
    [t0 + 20 * 60_000, "de", 1, 200], // bucket 12:15
  ];
  writeFileSync(join(dir, "2026-10-10.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

  const h = m.history(7, NOW);
  assert.deepEqual(h.de, [
    [t0, 0, 200],
    [t0 + 15 * 60_000, 1, 200],
  ]);
});

test("uptime is the fraction of passed checks", () => {
  const dir = tmp();
  const m = newMonitor(dir);
  const t0 = Date.UTC(2026, 9, 10, 12, 0);
  const lines = [
    [t0, "de", 1, 100],
    [t0 + 60_000, "de", 0, null],
    [t0 + 120_000, "de", 1, 300],
    [t0 + 20 * 60_000, "de", 1, 200],
  ];
  writeFileSync(join(dir, "2026-10-10.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  assert.equal(m.uptime(24, NOW).de, 0.75);
  assert.equal(m.uptime(24, NOW).missing, undefined);
  assert.deepEqual(newMonitor(tmp()).uptime(24, NOW), {});
});

test("alert keeps newest first, writes alerts.json, and reloads", async () => {
  const dir = tmp();
  const m = newMonitor(dir);
  assert.equal(await m.alert("down", "de", "first"), false, "notify defaults to false");
  await m.alert("up", "de", "second");
  assert.equal(m.alerts[0].text, "second");
  assert.equal(m.alerts[1].text, "first");
  assert.equal(m.alerts[0].level, "up");
  assert.equal(m.alerts[0].server, "de");

  const saved = JSON.parse(readFileSync(join(dir, "alerts.json"), "utf8"));
  assert.deepEqual(saved.map((a) => a.text), ["second", "first"]);

  const reloaded = newMonitor(dir);
  assert.deepEqual(reloaded.alerts.map((a) => a.text), ["second", "first"]);
});

const MB = 1024 ** 2;
const GB = 1024 ** 3;
const memSrv = (free, total = 8 * GB) => ({ mem: { free, total }, disk: null });
const diskSrv = (free, total = 100 * GB) => ({ mem: null, disk: { free, total } });

test("resourceAlerts: memory goes low below max(150 MB, 7%) and warns once", () => {
  // 8 GB total: low threshold = max(150 MB, 560 MB) = 560 MB
  let r = resourceAlerts({ memLow: false }, memSrv(600 * MB), "Germany");
  assert.equal(r.state.memLow, false);
  assert.deepEqual(r.alerts, []);

  r = resourceAlerts({ memLow: false }, memSrv(500 * MB), "Germany");
  assert.equal(r.state.memLow, true);
  assert.deepEqual(r.alerts, [{ level: "warn", text: "Memory low on Germany: 500 MB free of 8.0 GB" }]);

  // still low: no repeat alert
  r = resourceAlerts(r.state, memSrv(400 * MB), "Germany");
  assert.equal(r.state.memLow, true);
  assert.deepEqual(r.alerts, []);
});

test("resourceAlerts: memory hysteresis, recover only above max(250 MB, 12%)", () => {
  // 8 GB total: recover threshold = max(250 MB, 960 MB) = 960 MB
  let r = resourceAlerts({ memLow: true }, memSrv(800 * MB), "DE");
  assert.equal(r.state.memLow, true, "between thresholds stays low");
  assert.deepEqual(r.alerts, []);

  r = resourceAlerts(r.state, memSrv(900 * MB), "DE");
  assert.equal(r.state.memLow, true, "still below recover threshold");
  assert.deepEqual(r.alerts, []);

  r = resourceAlerts(r.state, memSrv(1000 * MB), "DE");
  assert.equal(r.state.memLow, false);
  assert.deepEqual(r.alerts, [{ level: "up", text: "Memory OK again on DE (1000 MB free)" }]);
});

test("resourceAlerts: memory between thresholds from OK does not trip", () => {
  const r = resourceAlerts({ memLow: false }, memSrv(700 * MB), "DE");
  assert.equal(r.state.memLow, false);
  assert.deepEqual(r.alerts, []);
});

test("resourceAlerts: disk low below max(3 GB, 15%), recovers above max(4.5 GB, 20%)", () => {
  // 100 GB total: low = 15 GB; recover = 20 GB
  let r = resourceAlerts({ diskLow: false }, diskSrv(16 * GB), "Worker");
  assert.equal(r.state.diskLow, false);
  assert.deepEqual(r.alerts, []);

  r = resourceAlerts({ diskLow: false }, diskSrv(14 * GB), "Worker");
  assert.equal(r.state.diskLow, true);
  assert.deepEqual(r.alerts, [{ level: "warn", text: "Disk almost full on Worker: 14.0 GB left" }]);

  r = resourceAlerts(r.state, diskSrv(18 * GB), "Worker");
  assert.equal(r.state.diskLow, true, "between thresholds stays low");
  assert.deepEqual(r.alerts, []);

  r = resourceAlerts(r.state, diskSrv(20.5 * GB), "Worker");
  assert.equal(r.state.diskLow, false);
  assert.deepEqual(r.alerts, [{ level: "up", text: "Disk space OK again on Worker (20.5 GB free)" }]);
});

test("resourceAlerts: small disks use the 3 GB / 4.5 GB floors", () => {
  // 10 GB total: 15% = 1.5 GB, so the 3 GB floor applies
  const r = resourceAlerts({ diskLow: false }, diskSrv(1 * GB, 10 * GB), "S");
  assert.equal(r.state.diskLow, true);
  assert.equal(r.alerts.length, 1);
});

test("resourceAlerts: first observation warns only when already low", () => {
  const low = resourceAlerts(undefined, { mem: { free: 100 * MB, total: 8 * GB }, disk: { free: 1 * GB, total: 100 * GB } }, "X");
  assert.deepEqual(low.state, { memLow: true, diskLow: true });
  assert.deepEqual(low.alerts.map((a) => a.level), ["warn", "warn"]);

  const healthy = resourceAlerts(undefined, { mem: { free: 4 * GB, total: 8 * GB }, disk: { free: 50 * GB, total: 100 * GB } }, "X");
  assert.deepEqual(healthy.state, { memLow: false, diskLow: false });
  assert.deepEqual(healthy.alerts, [], "a healthy first reading never says OK again");
});

test("resourceAlerts: missing mem/disk keeps previous state silently", () => {
  let r = resourceAlerts({ memLow: true, diskLow: true }, { mem: null, disk: null }, "X");
  assert.deepEqual(r, { state: { memLow: true, diskLow: true }, alerts: [] });

  r = resourceAlerts({ memLow: true, diskLow: false }, undefined, "X");
  assert.deepEqual(r, { state: { memLow: true, diskLow: false }, alerts: [] });

  r = resourceAlerts(undefined, {}, "X");
  assert.deepEqual(r, { state: { memLow: false, diskLow: false }, alerts: [] });

  // half-present data (no total) is treated as missing
  r = resourceAlerts({ memLow: false }, { mem: { free: 1 } }, "X");
  assert.deepEqual(r, { state: { memLow: false, diskLow: false }, alerts: [] });
});

const pr = (ok, detail = "x") => ({ ok, detail });
const res = (o) => ({ search: pr(true), artist: pr(true), next: pr(true), audio: pr(true), ...o });

test("probeAlerts: warns on 2nd consecutive failure once, then recovers", () => {
  let r = probeAlerts({}, res({ artist: pr(false, "empty artist page") }), "Germany");
  assert.deepEqual(r.alerts, []);
  assert.equal(r.fails.artist, 1);
  r = probeAlerts(r.fails, res({ artist: pr(false, "empty artist page") }), "Germany");
  assert.deepEqual(r.alerts, [{ level: "warn", text: "Artist pages broken on Germany: empty artist page" }]);
  r = probeAlerts(r.fails, res({ artist: pr(false, "empty artist page") }), "Germany");
  assert.deepEqual(r.alerts, []);
  r = probeAlerts(r.fails, res(), "Germany");
  assert.deepEqual(r.alerts, [{ level: "up", text: "Artist pages works again on Germany" }]);
  assert.equal(r.fails.artist, 0);
});

test("probeAlerts: a single blip is silent", () => {
  let r = probeAlerts({}, res({ next: pr(false) }), "X");
  r = probeAlerts(r.fails, res(), "X");
  assert.deepEqual(r.alerts, []);
});

test("Monitor runs probes at most every probeEveryMs and stores results", async () => {
  const server = createServer((_q, s) => s.end("ok"));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  let clock = 1000;
  let calls = 0;
  const m = new Monitor({
    dir: tmp(),
    token: "t",
    targets: () => [],
    localStats: () => ({}),
    probeEveryMs: 600_000,
    now: () => clock,
    runProbesImpl: async () => {
      calls++;
      return { at: "x", ...res() };
    },
  });
  const t = { id: "w", label: "W", url, role: "worker" };
  await m.checkOne(t);
  await m.lastProbeRun;
  await m.checkOne(t);
  assert.equal(calls, 1);
  clock += 600_001;
  await m.checkOne(t);
  await m.lastProbeRun;
  assert.equal(calls, 2);
  const st = m.state.get("w");
  assert.equal(st.probeHistory.length, 2);
  assert.ok(st.probes.search.ok);
  await m.checkOne({ id: "s", label: "S", url, role: "service" });
  assert.equal(calls, 2);
  server.close();
});

test("a server taken off the list leaves the panel and the bot (history and alerts stay on disk)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mon-"));
  let list = [{ id: "home", label: "Home", url: "http://127.0.0.1:1", role: "home" }, { id: "iran", label: "Iran", url: "http://127.0.0.1:1", role: "worker" }];
  const m = new Monitor({ dir, token: "t", targets: () => list, localStats: () => ({}), probes: false });
  const now = Date.now();
  writeFileSync(join(dir, `${new Date(now).toISOString().slice(0, 10)}.jsonl`), `${JSON.stringify([now - 1000, "home", 1, 50])}\n${JSON.stringify([now - 1000, "iran", 0, null])}\n`);
  m.alerts = [{ at: "x", level: "down", server: "iran", text: "Iran is down" }, { at: "x", level: "info", server: null, text: "general" }, { at: "x", level: "up", server: "home", text: "Home back" }];
  m.state.set("iran", { id: "iran" });
  assert.deepEqual(Object.keys(m.history(1)).sort(), ["home", "iran"]);
  list = list.filter((t) => t.id !== "iran");
  await m.checkAll();
  assert.equal(m.state.has("iran"), false);
  assert.deepEqual(Object.keys(m.history(1)), ["home"]);
  assert.deepEqual(Object.keys(m.uptime(24)), ["home"]);
  assert.deepEqual(m.recentAlerts(10).map((a) => a.text), ["general", "Home back"]);
  assert.equal(m.alerts.length, 3, "nothing deleted");
});

test("an Iran edge reports its own status file, not Germany's /admin/stats", async () => {
  const asked = [];
  const srv = createServer((req, res) => {
    asked.push(req.url);
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url === "/x/edge-stats") res.end(JSON.stringify({ edge: true, role: "door", server: { mem: { total: 4e9, free: 3e9 }, disk: { total: 2e10, free: 1e10 } }, traffic: { requests1h: 5 } }));
    else res.end(JSON.stringify({ ok: true, metrics: { requests: 999 } }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}/x`;
  const m = new Monitor({ dir: tmp(), token: "t", targets: () => [{ id: "iran", label: "Iran", url, role: "worker" }], localStats: () => ({}), probes: false });
  await m.checkAll();
  srv.close();
  const st = m.state.get("iran");
  assert.equal(st.raw.edge, true);
  assert.equal(st.raw.traffic.requests1h, 5);
  assert.ok(!asked.includes("/x/admin/stats"), "never Germany's stats through the edge");
});

test("cycleVerdict: late cycle or frozen loop counts nothing; all home targets failing spares the others", () => {
  const r = (id, ok, role = "worker") => ({ id, role, ok });
  assert.equal(cycleVerdict({ lateMs: 25_000, results: [r("us", false)] }).skipAll, true);
  assert.equal(cycleVerdict({ lagMs: 9_000, results: [r("us", false)] }).skipAll, true);
  const stalled = cycleVerdict({ results: [r("home", false, "home"), r("germany", false), r("germany-cloudflare", false), r("us", false)] });
  assert.deepEqual([stalled.skipAll, stalled.skipOthers], [false, true]);
  // a real outage: home answers, only the US is down
  const real = cycleVerdict({ results: [r("home", true, "home"), r("germany", true), r("us", false)] });
  assert.deepEqual([real.skipAll, real.skipOthers], [false, false]);
  // only one home target failing alone is a real problem too
  assert.equal(cycleVerdict({ results: [r("home", true, "home"), r("germany-cloudflare", false), r("us", false)] }).skipOthers, false);
});

async function runCycles(urls, n, dir = tmp()) {
  const targets = [
    { id: "home", label: "Home", url: urls.home, role: "home" },
    { id: "germany", label: "Germany", url: urls.germany, role: "worker" },
    { id: "us", label: "US", url: urls.us, role: "worker" },
  ];
  const sent = [];
  const m = new Monitor({ dir, token: "t", targets: () => targets, localStats: () => ({}), probes: false, notify: async (t) => sent.push(t) });
  const origErr = console.error;
  console.error = () => {};
  try {
    for (let i = 0; i < n; i++) await m.checkAll();
  } finally {
    console.error = origErr;
  }
  return { m, sent };
}

test("monitor: everything failing together (home stalled) never raises a down alert", async () => {
  const bad = "http://127.0.0.1:1/x";
  const { m, sent } = await runCycles({ home: bad, germany: bad, us: bad }, 4);
  assert.deepEqual(sent.filter((t) => /us is down/i.test(t)), [], "US not blamed");
  assert.equal(m.state.get("us").fails, 0);
  assert.equal(m.state.get("us").down, false);
});

test("monitor: a target failing while home is healthy goes down after 3 checks, not 2", async () => {
  const srv = createServer((req, res) => {
    res.writeHead(200);
    res.end("{}");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const ok = `http://127.0.0.1:${srv.address().port}/x`;
  const bad = "http://127.0.0.1:1/x";
  const dir = tmp();
  let { m, sent } = await runCycles({ home: ok, germany: ok, us: bad }, 2, dir);
  assert.equal(m.state.get("us").down, false, "two failures are not enough");
  assert.deepEqual(sent, []);
  ({ m, sent } = await runCycles({ home: ok, germany: ok, us: bad }, 3));
  srv.close();
  assert.equal(m.state.get("us").down, true);
  assert.ok(sent.some((t) => /US is down/.test(t)), "real outage still alerts");
});

test("storePushAlerts: a refused change warns after 2 rounds, once, then all clear", () => {
  const T = Date.UTC(2026, 11, 21, 22);
  const refused = { enabled: true, fails: 2, lastError: 'apply HTTP 409 {"error":"schema: songs has 31 columns here, the change 32 (seq 9)"}', lastOkAt: T - 60e3, lagSeconds: 30 };
  let r = storePushAlerts(false, { ...refused, fails: 1 }, "Germany", T);
  assert.deepEqual(r, { bad: false, alerts: [] });
  r = storePushAlerts(false, refused, "Germany", T);
  assert.equal(r.bad, true);
  assert.equal(r.alerts.length, 1);
  assert.match(r.alerts[0].text, /Iran storage catalog copy is not keeping up with Germany: the store refuses the changes .*schema: songs/);
  r = storePushAlerts(true, { ...refused, fails: 7 }, "Germany", T);
  assert.deepEqual(r.alerts, []); // no repeat
  r = storePushAlerts(true, { enabled: true, fails: 0, lastError: null, lastOkAt: T, lagSeconds: 0 }, "Germany", T);
  assert.equal(r.bad, false);
  assert.equal(r.alerts[0].level, "up");
});

test("storePushAlerts: link trouble waits 2 h, being far behind warns, disabled is silent", () => {
  const T = Date.UTC(2026, 11, 21, 22);
  const flaky = { enabled: true, fails: 6, lastError: "fetch failed", lastOkAt: T - 30 * 60e3, lagSeconds: 900 };
  assert.equal(storePushAlerts(false, flaky, "Germany", T).bad, false);
  const r = storePushAlerts(false, { ...flaky, lastOkAt: T - 3 * 3600e3 }, "Germany", T);
  assert.match(r.alerts[0].text, /no progress for 3 h \(fetch failed\)/);
  // Errors every round but the store's position still moves: fine.
  assert.equal(storePushAlerts(false, { ...flaky, lastOkAt: null, lastProgressAt: T - 10 * 60e3 }, "Germany", T).bad, false);
  const behind = storePushAlerts(false, { enabled: true, fails: 0, lastOkAt: T, lagSeconds: 13 * 3600 }, "Germany", T);
  assert.match(behind.alerts[0].text, /13 h behind/);
  assert.deepEqual(storePushAlerts(true, { enabled: false }, "Germany", T), { bad: false, alerts: [] });
  assert.deepEqual(storePushAlerts(false, undefined, "Germany", T), { bad: false, alerts: [] });
});
