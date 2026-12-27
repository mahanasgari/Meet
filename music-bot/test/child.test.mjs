import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "./temp_dirs.mjs";
import { HeavyJobs } from "../src/heavy_jobs.js";
import { AHEAD, ASK, BACKGROUND, PLAY, Slots, downloaders, runDownloader, slotsFor, solvesFor, spawn } from "../src/child.js";
import { cacheBytes, memoryFreeMb, memoryLimitMb, memorySwapFreeMb, memoryUsedMb, systemKills, treeMb } from "../src/memory.js";

const tick = () => new Promise((r) => setImmediate(r));

test("the number of downloaders follows the server's memory", () => {
  assert.deepEqual([350, 500, 750, 1100, 32_000].map(slotsFor), [2, 2, 3, 4, 8]);
  // A downloader at its biggest (65 MB and a JS runtime of up to 300 MB).
  assert.deepEqual([350, 500, 750, 1100, 32_000].map(solvesFor), [1, 1, 1, 2, 6]);
});

test("a play goes before an answer on screen, that before work nobody waits for", async () => {
  const slots = new Slots({ size: 2 });
  const a = await slots.slot(PLAY).ready();
  const b = await slots.slot(PLAY).ready();
  const order = [];
  for (const [name, level] of [["bg", BACKGROUND], ["ask", ASK], ["play", PLAY]]) {
    void slots.slot(level).ready().then((s) => (order.push(name), setImmediate(() => s.release())));
  }
  a.release();
  await tick();
  await tick();
  b.release();
  for (let i = 0; i < 6; i++) await tick();
  assert.deepEqual(order, ["play", "ask", "bg"]);
  assert.equal(slots.running.size, 0);
});

test("work nobody waits for leaves one place free, and gives its own back when needed", async () => {
  const slots = new Slots({ size: 2 });
  let stopped = 0;
  const bg = slots.slot(BACKGROUND, { onYield: () => (stopped++, bg.release()) });
  await bg.ready();
  assert.equal(slots.hasRoom(BACKGROUND), false);
  assert.equal(slots.hasRoom(PLAY), true);
  await slots.slot(PLAY).ready();
  assert.equal(stopped, 0, "there was room");
  await slots.slot(ASK).ready();
  assert.equal(stopped, 1);
});

test("a song fetched ahead that a listener now waits for is not stopped", async () => {
  const slots = new Slots({ size: 2 });
  let stopped = 0;
  const ahead = slots.slot(AHEAD, { onYield: () => stopped++ });
  await ahead.ready();
  ahead.raise(PLAY);
  await slots.slot(PLAY).ready();
  await assert.rejects(slots.slot(PLAY).ready({ waitMs: 20 }), { status: 503 });
  assert.equal(stopped, 0);
  assert.equal(slots.waiting.size, 0);
  void slots.slot(PLAY).ready().catch(() => undefined);
  ahead.lower(AHEAD); // its listener left
  assert.equal(stopped, 1);
});

test("more places for listeners while there is memory, none for the rest", async () => {
  let free = 1200;
  const slots = new Slots({ size: 1, extra: 4, freeMb: () => free });
  await slots.slot(PLAY).ready();
  assert.equal(slots.hasRoom(PLAY), true);
  assert.equal(slots.hasRoom(BACKGROUND), false);
  await slots.slot(PLAY).ready();
  await slots.slot(ASK).ready();
  assert.equal(slots.hasRoom(PLAY), false, "three have just started: their memory isn't taken yet");
  free = 4000;
  assert.equal(slots.hasRoom(PLAY), true);
});

test("only as many begin at once as their biggest moment fits; the next begins when one's song is coming", async () => {
  const slots = new Slots({ size: 4, freeMb: () => 500 });
  const a = await slots.slot(PLAY).ready();
  let began = false;
  const b = slots.slot(PLAY).ready().then((s) => ((began = true), s));
  // A list or a search starts no JS runtime: it doesn't wait for that.
  const list = await slots.slot(ASK, { solves: false }).ready();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(began, false);
  list.settled();
  a.settled();
  assert.equal((await b).level, PLAY);
  assert.equal(slots.running.size, 3);
  for (const s of [a, await b, list]) s.release();
  assert.equal(slots.running.size, 0);
});

test("a start counts the memory really in use, however much the server itself takes", async () => {
  // 500 MB: a server that has grown has no room for a downloader at its biggest.
  const full = new Slots({ size: 2, freeMb: () => 270 });
  assert.equal(full.canStart(), false);
  await assert.rejects(full.slot(PLAY).ready({ waitMs: 20 }), { status: 503 });
  // A search still goes, and what may go to the disk counts for one start at a time.
  assert.equal(full.hasRoom(ASK, false), true);
  const swap = new Slots({ size: 4, freeMb: () => 270, swapMb: () => 500 });
  assert.equal(swap.canStart(), true);
  await swap.slot(PLAY).ready();
  assert.equal(swap.hasRoom(PLAY), false);
});

test("a start that goes on for long keeps its room until its JS runtime has come and gone", { skip: process.platform !== "linux" }, async () => {
  const slots = new Slots({ size: 4, freeMb: () => 600, solveMs: 30 });
  const slow = await slots.slot(PLAY).ready();
  slow.uses(process); // a program that is there and has shown no peak
  slow.takenMb = () => 70;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(slots.hasRoom(PLAY), false);
  slow.most = 350;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(slots.hasRoom(PLAY), true);
  slow.release();
  // One whose program isn't known counts as begun after a while.
  await slots.slot(PLAY).ready();
  assert.equal(slots.hasRoom(PLAY), false);
  await slots.slot(PLAY).ready({ waitMs: 2000 });
});

test("memory that comes back without a word lets the next one start", async () => {
  let free = 100;
  const slots = new Slots({ size: 2, freeMb: () => free });
  const w = slots.slot(PLAY).ready({ waitMs: 5000 });
  setTimeout(() => (free = 500), 20);
  await w;
});

test("small ones don't keep a waiting song out for ever", async () => {
  const slots = new Slots({ size: 8, freeMb: () => 200 });
  const search = await slots.slot(ASK, { solves: false }).ready();
  search.settled();
  search.takenMb = () => 200;
  void slots.slot(PLAY).ready().catch(() => undefined);
  const second = await slots.slot(ASK, { solves: false }).ready();
  second.release();
  for (const s of slots.waiting) s.since -= 6000;
  await assert.rejects(slots.slot(ASK, { solves: false }).ready({ waitMs: 20 }), { status: 503 });
  // One that has waited as long goes on.
  const old = slots.slot(ASK, { solves: false });
  const ready = old.ready();
  old.since -= 6000;
  slots.next();
  await ready;
});

test("background work that is just beginning makes room for a listener, one whose song is coming goes on", async () => {
  const slots = new Slots({ size: 4, starts: 1, freeMb: () => 500 });
  const stopped = [];
  const one = await slots.slot(BACKGROUND, { onYield: () => stopped.push("one") }).ready();
  one.settled();
  const two = slots.slot(BACKGROUND, { onYield: () => (stopped.push("two"), two.release()) });
  await two.ready();
  await slots.slot(PLAY).ready();
  assert.deepEqual(stopped, ["two"]);
});

test("a flat list doesn't count as one that starts a JS runtime", async () => {
  const slots = new Slots({ size: 3, freeMb: () => 500 });
  await slots.slot(PLAY).ready();
  const flat = await runDownloader("true", ["--flat-playlist"], { slots, waitMs: 200 });
  assert.equal(flat.code, 0);
  const full = await runDownloader("true", ["-J"], { slots, waitMs: 50 });
  assert.equal(full.error.status, 503);
});

test("a listener who leaves gives up the place in the queue", async () => {
  const slots = new Slots({ size: 1 });
  const a = await slots.slot(PLAY).ready();
  const ac = new AbortController();
  const w = slots.slot(PLAY).ready({ signal: ac.signal });
  ac.abort();
  await assert.rejects(w, { status: 503 });
  a.release();
  assert.equal(slots.running.size, 0);
});

test("a program started here is ended before the server when memory runs out", { skip: process.platform !== "linux" }, async () => {
  const c = spawn("sleep", ["5"]);
  try {
    assert.equal(readFileSync(`/proc/${c.pid}/oom_score_adj`, "utf8").trim(), "900");
  } finally {
    c.kill();
  }
  const missing = spawn("/nonexistent/program", []);
  await new Promise((r) => missing.on("error", r));
});

test("memory: the container's limit, and what is really in use", () => {
  const files = {
    "/sys/fs/cgroup/memory.max": "524288000\n",
    "/sys/fs/cgroup/memory.current": "419430400\n",
    "/sys/fs/cgroup/memory.stat": "anon 1\nfile 2\ninactive_file 104857600\nactive_file 52428800\n",
  };
  const read = (f) => {
    const key = `/sys/fs/cgroup/${f.split("/").pop()}`; // whatever group the test runs in
    if (!(key in files)) throw new Error("ENOENT");
    return files[key];
  };
  assert.equal(memoryLimitMb(read), 500);
  assert.equal(memoryUsedMb(read), 250);
  assert.equal(memoryFreeMb(read), 250);
  files["/sys/fs/cgroup/memory.max"] = "max\n";
  assert.equal(memoryLimitMb(read), null);
  assert.equal(memoryFreeMb(read), Infinity);
  assert.equal(cacheBytes(0.1, 40, 500), 40 * 1048576);
  assert.equal(cacheBytes(0.05, 40, 500), 25 * 1048576);
});

test("what the kernel can drop isn't in use; what may go to the disk is known; ended programs are counted", () => {
  const files = {
    "memory.max": "524288000",
    "memory.current": "419430400",
    "memory.stat": "anon 200\ninactive_file 104857600\nactive_file 0\nslab_reclaimable 104857600\n",
    "memory.swap.max": "524288000",
    "memory.swap.current": "104857600",
    "memory.events": "low 0\noom 4\noom_kill 3\n",
    meminfo: "SwapTotal: 2097152 kB\nSwapFree: 307200 kB\n",
  };
  const read = (f) => files[f.split("/").pop()] ?? assert.fail(f);
  assert.equal(memoryFreeMb(read), 300);
  assert.equal(memorySwapFreeMb(read), 200, "the machine has 300 MB left, 100 stay");
  assert.equal(systemKills(read), 3);
  assert.equal(systemKills(() => assert.fail()), 0);
});

test("a program's memory is counted with all it started", { skip: process.platform !== "linux" }, async () => {
  const c = spawn("sh", ["-c", `"${process.execPath}" -e "const b=Buffer.alloc(60e6,1);console.log(b.length);setTimeout(()=>{},9e3)"; true`]);
  await new Promise((r) => c.stdout.once("data", r));
  const mb = treeMb(c.pid);
  assert.ok(mb > 60 && mb < 200, `${mb} MB`);
  spawn("pkill", ["-9", "-P", String(c.pid)]);
  await new Promise((r) => c.once("close", r));
  assert.equal(treeMb(c.pid), 0);
});

test("a downloader that is stopped takes along what it started", { skip: process.platform !== "linux" }, async () => {
  const slots = new Slots({ size: 2 });
  const dir = mkdtempSync(join(tmpdir(), "tree-"));
  const file = join(dir, "pid");
  const r = await runDownloader("sh", ["-c", `sleep 30 & echo $! > ${file}; wait`], { slots, timeoutMs: 300 });
  assert.equal(r.error.status, 504);
  const pid = Number(readFileSync(file, "utf8"));
  await new Promise((d) => setTimeout(d, 50));
  // Gone, or ended and only not collected yet.
  const state = (() => { try { return /^State:\s+(\w)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1]; } catch { return "gone"; } })();
  assert.ok(["gone", "Z", "X"].includes(state), state);
});

test("a big job's memory is kept for it while it grows", async () => {
  const slots = new Slots({ size: 4, freeMb: () => 600 });
  const job = { pid: -1, mb: 300 };
  slots.beside.add(job);
  assert.deepEqual([slots.spareMb(), slots.canStart(), slots.hasRoom(PLAY)], [300, false, false]);
  slots.beside.delete(job);
  assert.equal(slots.hasRoom(PLAY), true);
  const jobs = new HeavyJobs({ freeMb: () => 1000 });
  const running = jobs.run("x", "const { parentPort } = require('worker_threads'); setTimeout(() => parentPort.postMessage(1), 200);", { eval: true, heapMb: 32, needMb: 77 });
  for (let i = 0; i < 100 && !downloaders.beside.size; i++) await new Promise((d) => setTimeout(d, 5));
  assert.equal([...downloaders.beside][0].mb, 77);
  await running;
  assert.equal(downloaders.beside.size, 0);
});

test("a program that can't be started gives its place back and is told as an error", async () => {
  const slots = new Slots({ size: 1 });
  for (const bin of ["/bin/false/none", "/nonexistent"]) {
    const r = await runDownloader(bin, [], { slots });
    assert.equal(r.code, -1);
    assert.ok(r.error);
    assert.equal(slots.running.size, 0);
  }
});

test("no memory for new songs is written down with the numbers, once in ten minutes", () => {
  let now = 0;
  let free = 1000;
  const said = [];
  const slots = new Slots({ size: 2, freeMb: () => free, swapMb: () => 30, clock: () => now, log: (l) => said.push(l) });
  assert.equal(slots.canStart(), true);
  free = 200;
  for (now = 0; now < 599_000; now += 100_000) assert.equal(slots.canStart(), false);
  assert.equal(said.length, 1);
  assert.match(said[0], /200 MB free/);
  assert.match(said[0], /30 MB swap/);
  assert.match(said[0], /380 MB/);
  now = 600_000;
  slots.canStart();
  assert.equal(said.length, 2);
  slots.canStart(false);
  assert.equal(said.length, 2);
});
