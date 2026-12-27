import { test } from "node:test";
import assert from "node:assert/strict";
import { HeavyJobs } from "../src/heavy_jobs.js";
import { SizedMap } from "../src/memory.js";

const script = (body) => `const { parentPort, workerData } = process.getBuiltinModule("node:worker_threads"); ${body}`;
const opts = (workerData, more = {}) => ({ eval: true, workerData, heapMb: 32, needMb: 1, ...more });

test("heavy jobs run one at a time, in order; a failed one doesn't stop the next", async () => {
  const jobs = new HeavyJobs({ freeMb: () => 1000 });
  const spans = script("const t = Date.now(); setTimeout(() => parentPort.postMessage([t, Date.now()]), 60);");
  const all = await Promise.allSettled([
    jobs.run("a", spans, opts()),
    jobs.run("b", script("throw new Error('broke');"), opts()),
    jobs.run("c", script(""), opts()),
    jobs.run("d", spans, opts()),
  ]);
  assert.deepEqual(all.map((r) => r.status), ["fulfilled", "rejected", "rejected", "fulfilled"]);
  assert.match(all[1].reason.message, /broke/);
  assert.match(all[2].reason.message, /without an answer/);
  assert.ok(all[3].value[0] >= all[0].value[1], "no overlap");
});

test("a heavy job waits for memory, and is left out when none comes", async () => {
  let free = 10;
  const jobs = new HeavyJobs({ freeMb: () => free, lookAgainMs: 10, giveUpMs: 80 });
  const ok = script("parentPort.postMessage('done');");
  await assert.rejects(jobs.run("big", ok, opts(null, { needMb: 100 })), /left out/);
  const later = jobs.run("big", ok, opts(null, { needMb: 100 }));
  setTimeout(() => (free = 200), 30);
  assert.equal(await later, "done");
});

test("a job that grows past its heap ends alone", async () => {
  const jobs = new HeavyJobs({ freeMb: () => 1000 });
  await assert.rejects(jobs.run("greedy", script("const a = []; for (;;) a.push(new Array(1000).fill({}));"), opts()), /memory/i);
});

test("a job that never ends is ended, and the next one gets its turn", async () => {
  const jobs = new HeavyJobs({ freeMb: () => 1000, longestMs: 600 });
  const stuck = jobs.run("stuck", script("setInterval(() => {}, 1000);"), opts());
  const next = jobs.run("next", script("parentPort.postMessage('done');"), opts());
  await assert.rejects(stuck, /took too long/);
  assert.equal(await next, "done");
});

test("SizedMap keeps to its bytes, oldest out first", () => {
  const m = new SizedMap({ maxBytes: 100, maxEntries: 10 });
  for (let i = 0; i < 8; i++) m.set(i, `v${i}`, 20);
  assert.equal(m.bytes, 100);
  assert.equal(m.get(2), undefined);
  assert.equal(m.get(7), "v7");
  m.set(7, "new", 10);
  assert.equal(m.bytes, 90);
  m.set("huge", "x", 60);
  assert.equal(m.get("huge"), undefined);
});
