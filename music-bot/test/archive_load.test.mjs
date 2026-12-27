// Plays under load: slow listeners, busy downloaders, songs nobody can get,
// and the first piece of a song asked for early.
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { createServer, get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { BACKGROUND, PLAY, Slots } from "../src/child.js";
import { Catalog } from "../src/catalog.js";
import { DiskCache } from "../src/disk_cache.js";
import { GrowingFile } from "../src/growing_file.js";
const { Archive, HomeLink } = await import(process.env.ARCHIVE_JS || "../src/archive.js");

const ID = "dQw4w9WgXcQ";
const OTHER = "zzzzzzzzzzz";
const quiet = { error() {}, log() {} };
const dirs = [];
const closers = [];
after(async () => {
  for (const c of closers) await c();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("waited too long");
    await sleep(5);
  }
}

function make({ script = "exit 1", home = {}, tg, slots = new Slots({ size: 4 }), ...rest } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "load-"));
  dirs.push(dir);
  const bin = join(dir, "yt-dlp");
  writeFileSync(bin, `#!/bin/sh\necho run >> ${dir}/runs\n${script}\n`);
  chmodSync(bin, 0o755);
  const calls = [];
  const archive = new Archive({
    serverId: "s1",
    token: "t",
    dir,
    cache: new DiskCache(join(dir, "cache")),
    tg: tg || { ready: true, connect: async () => {}, open: async () => Promise.reject(new Error("none")) },
    home: {
      claim: async () => ({ action: "download" }),
      lookup: async () => null,
      failed: async (...a) => void calls.push(a),
      peers: async () => [],
      plays: async () => undefined,
      nextJobs: async () => [],
      ...home,
    },
    ytdlpBin: bin,
    ytdlpArgs: () => [],
    log: quiet,
    slots,
    freeMemoryMb: () => 1000,
    ...rest,
  });
  archive.failedCalls = calls;
  archive.runs = () => (existsSync(join(dir, "runs")) ? readFileSync(join(dir, "runs"), "utf8").trim().split("\n").length : 0);
  archive.dir = dir;
  return archive;
}

async function serve(archive) {
  const srv = createServer((req, res) => {
    const id = new URL(req.url, "http://x").searchParams.get("id") || ID;
    void archive.handleAudio(req, res, `https://www.youtube.com/watch?v=${id}`, "").then((ok) => {
      if (!ok && !res.headersSent) {
        res.writeHead(599);
        res.end();
      }
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  closers.push(() => {
    srv.closeAllConnections();
    return new Promise((r) => srv.close(r));
  });
  return `http://127.0.0.1:${srv.address().port}/`;
}

/** Any HTTP server; [handler] answers. */
async function peer(handler) {
  const srv = createServer(handler);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  closers.push(() => {
    srv.closeAllConnections();
    return new Promise((r) => srv.close(r));
  });
  return `http://127.0.0.1:${srv.address().port}`;
}

const channel = (bytes, opened = []) => ({
  ready: true,
  connect: async () => {},
  open: async (msgId) => {
    opened.push(msgId);
    return {
      size: bytes.length,
      mime: "audio/mp4",
      read: async function* (o, l) {
        for (let p = o; p < o + l; p += 65536) yield bytes.subarray(p, Math.min(o + l, p + 65536));
      },
    };
  },
});

test("a listener who reads slowly doesn't keep the song in memory", async () => {
  const MB = 80;
  const archive = make({ script: `head -c ${MB * 1048576} /dev/zero` });
  const url = await serve(archive);
  const before = process.memoryUsage().arrayBuffers + process.memoryUsage().external;
  const res = await new Promise((r) => get(url, r)); // never read
  res.pause();
  await until(() => archive.cache.has(ID), 20_000);
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc"); // count what is held, not what is only waiting to be cleaned up
  let grown = Infinity;
  for (let i = 0; i < 20 && grown >= 20; i++) {
    gc();
    await sleep(50);
    grown = (process.memoryUsage().arrayBuffers + process.memoryUsage().external - before) / 1048576;
  }
  assert.ok(grown < 20, `grew ${Math.round(grown)} MB`);
  // Read on: it is all there.
  let got = 0;
  res.on("data", (c) => (got += c.length));
  res.resume();
  await new Promise((r) => res.on("end", r));
  assert.equal(got, MB * 1048576);
});

test("a download that breaks off midway breaks off the connection too", async () => {
  const archive = make({ script: "head -c 100000 /dev/zero; sleep 0.2; exit 1" });
  const r = await fetch(await serve(archive));
  assert.equal(r.status, 200);
  await assert.rejects(r.arrayBuffer());
  assert.equal(archive.cache.has(ID), false);
});

test("a second listener plays along with a download already running", async () => {
  const archive = make({ script: "head -c 100000 /dev/zero; sleep 0.6; head -c 100000 /dev/zero" });
  const url = await serve(archive);
  const a = fetch(url);
  await until(() => archive.works?.get(ID)?.file?.size > 0);
  const t0 = Date.now();
  const b = await fetch(url);
  assert.ok(Date.now() - t0 < 400, "starts before the download is done");
  assert.equal((await b.arrayBuffer()).byteLength, 200000);
  assert.equal((await (await a).arrayBuffer()).byteLength, 200000);
  assert.equal(archive.runs(), 1);
});

test("a play stops a background download for its place; the song goes back in the queue uncounted", async () => {
  const slots = new Slots({ size: 2 });
  const archive = make({ script: 'case "$*" in *zzzz*) sleep 20;; *) head -c 100000 /dev/zero;; esac', slots });
  const bg = archive.download(OTHER, `https://www.youtube.com/watch?v=${OTHER}`);
  await until(() => slots.running.size === 1);
  await slots.slot(PLAY).ready(); // another listener
  const r = await fetch(await serve(archive));
  assert.equal((await r.arrayBuffer()).byteLength, 100000);
  assert.equal(await bg, false);
  assert.deepEqual(archive.failedCalls.map((c) => [c[0], c[3]]), [[OTHER, { later: true }]]);
});

test("every downloader busy: a peer plays it; without one the app is told to try again", async () => {
  const slots = new Slots({ size: 1 });
  await slots.slot(PLAY).ready();
  const peerUrl = await peer((_q, res) => res.end("from-peer"));
  const peers = [{ id: "p", url: peerUrl }];
  const archive = make({ slots, slotWaitMs: 30, home: { peers: async () => peers } });
  assert.equal(await (await fetch(await serve(archive))).text(), "from-peer");
  await until(() => archive.inflight.size === 0);
  assert.equal(slots.waiting.size, 0, "no longer waits here");
  assert.equal(archive.runs(), 0);
});

test("a song no server can get is answered at once the next time", async () => {
  let asked = 0;
  const peerUrl = await peer((_q, res) => {
    asked++;
    res.writeHead(502).end('{"error":"Video unavailable"}');
  });
  const archive = make({ script: "echo 'ERROR: [youtube] x: Video unavailable' >&2; exit 1", home: { peers: async () => [{ id: "p", url: peerUrl }] } });
  const url = await serve(archive);
  for (let i = 0; i < 4; i++) {
    const r = await fetch(url);
    assert.equal(r.status, 502);
    assert.match((await r.json()).error, /unavailable/i);
  }
  assert.equal(archive.runs(), 1);
  assert.equal(asked, 1);
});

test("an archived copy of the same song plays when no server can get this one", async () => {
  const bytes = Buffer.alloc(100_000, 7);
  const peerUrl = await peer((_q, res) => res.writeHead(502).end('{"error":"Video unavailable"}'));
  const archive = make({
    script: "echo 'ERROR: Video unavailable' >&2; exit 1",
    tg: channel(bytes),
    home: { peers: async () => [{ id: "p", url: peerUrl }], standIn: (id) => (id === ID ? { videoId: OTHER, msgId: 5 } : null) },
  });
  const url = await serve(archive);
  for (let i = 0; i < 2; i++) {
    const r = await fetch(url);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-mp-stand-in"), OTHER);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes);
  }
});

test("a peer that never answers doesn't hold the play up for good", async () => {
  const silent = await peer(() => {});
  const good = await peer((_q, res) => res.end("ok-peer"));
  const archive = make({ script: "exit 1", peerAnswerMs: 100, home: { peers: async () => [{ id: "a", url: silent }, { id: "b", url: good }] } });
  assert.equal(await (await fetch(await serve(archive))).text(), "ok-peer");
});

test("refused (403) again and again: background downloads rest, plays go to a peer first", async () => {
  const good = await peer((_q, res) => res.end("ok-peer"));
  let jobs = 0;
  const archive = make({
    script: "echo 'ERROR: unable to download video data: HTTP Error 403: Forbidden' >&2; exit 1",
    home: { peers: async () => [{ id: "b", url: good }], nextJobs: async () => (jobs++, []) },
  });
  for (let i = 0; i < 3; i++) await archive.download(ID, "x");
  assert.equal(archive.resting(), true);
  await archive.jobTick();
  assert.equal(jobs, 0);
  const runs = archive.runs();
  assert.equal(await (await fetch(await serve(archive))).text(), "ok-peer");
  assert.equal(archive.runs(), runs, "not tried here");
  assert.equal(archive.resting(Date.now() + 11 * 60_000), false, "tried again later");
});

test("a mirror finds a stored song in its own copy of the catalog", async () => {
  const replica = new Catalog(":memory:");
  replica.stored(ID, { msgId: 42, size: 3, title: "x" });
  const home = new HomeLink({ replica, homeUrl: "http://127.0.0.1:9" });
  assert.equal(home.storedHere(ID).msgId, 42);
  assert.equal(home.storedHere(OTHER), null);
});

// ---------- the first piece, early ----------

const early = (url, headers = {}) => fetch(url, { headers: { "X-MP-Early": "1", Range: "bytes=0-262143", ...headers } });

test("early: the first piece from disk or the channel, never a download, not counted as a play", async () => {
  const bytes = Buffer.alloc(3 * 1048576, 9);
  const opened = [];
  const archive = make({ tg: channel(bytes, opened), home: { claim: async () => assert.fail("no claim"), storedHere: (id) => (id === ID ? { msgId: 8, size: bytes.length } : null) } });
  const url = await serve(archive);
  const r = await early(url);
  assert.equal(r.status, 206);
  assert.equal(r.headers.get("x-mp-early"), "1");
  assert.equal(r.headers.get("content-range"), `bytes 0-262143/${bytes.length}`);
  assert.equal((await r.arrayBuffer()).byteLength, 262144);
  // No range, or a larger one: still only a piece.
  const big = await early(url, { Range: "bytes=0-" });
  assert.equal((await big.arrayBuffer()).byteLength, 512 * 1024);
  const none = await early(`${url}?id=${OTHER}`);
  assert.equal(none.status, 404);
  assert.equal(archive.runs(), 0);
  assert.equal(archive.events.length, 0);
  writeFileSync(archive.cache.path(OTHER), Buffer.alloc(1000, 1));
  assert.equal((await (await early(`${url}?id=${OTHER}`)).arrayBuffer()).byteLength, 1000);
  assert.deepEqual(opened, [8, 8]);
});

test("early: turned away while a listener waits for a song to begin", async () => {
  const bytes = Buffer.alloc(100_000, 9);
  let letGo;
  const held = new Promise((r) => (letGo = r));
  const archive = make({ tg: channel(bytes), home: { claim: async () => (await held, { action: "stored", song: { msgId: 1 } }), storedHere: (id) => (id === OTHER ? { msgId: 8 } : null) } });
  const url = await serve(archive);
  const play = fetch(url);
  await until(() => archive.starting === 1);
  const r = await early(`${url}?id=${OTHER}`);
  assert.equal(r.status, 429);
  letGo();
  assert.equal((await (await play).arrayBuffer()).byteLength, bytes.length);
  assert.equal(archive.starting, 0);
  assert.equal((await early(`${url}?id=${OTHER}`)).status, 206);
});

test("a song played on from its early piece is still kept whole on disk", async () => {
  const bytes = Buffer.from(Array.from({ length: 700_000 }, (_, i) => i % 251));
  const archive = make({ tg: channel(bytes), home: { claim: async () => ({ action: "stored", song: { msgId: 1 } }) } });
  const url = await serve(archive);
  const r = await fetch(url, { headers: { Range: "bytes=262144-" } });
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes.subarray(262144));
  await until(() => archive.cache.has(ID));
  assert.deepEqual(readFileSync(archive.cache.path(ID)), bytes);
  assert.equal(statSync(archive.cache.path(ID)).size, bytes.length);
});

test("a full disk doesn't stop a song from the channel", async () => {
  const bytes = Buffer.alloc(300_000, 3);
  const archive = make({ tg: channel(bytes), home: { claim: async () => ({ action: "stored", song: { msgId: 1 } }) } });
  archive.cache.tmpPath = () => "/dev/full";
  archive.cache.discard = () => undefined;
  const r = await fetch(await serve(archive));
  assert.equal((await r.arrayBuffer()).byteLength, bytes.length);
});

test("background work waits while every place is taken", async () => {
  const slots = new Slots({ size: 2 });
  await slots.slot(BACKGROUND).ready();
  let asked = 0;
  const archive = make({ slots, home: { nextJobs: async () => (asked++, []) } });
  await archive.jobTick();
  assert.equal(asked, 0);
});

test("a disk that stands still at the end doesn't cut the song", async () => {
  const archive = make({ script: "head -c 400000 /dev/zero", exitGraceMs: 60 });
  const real = GrowingFile.prototype.from;
  GrowingFile.prototype.from = function (source) {
    // Near the end the disk takes nothing for a while.
    const write = this.out._write.bind(this.out);
    let taken = 0;
    let stall = 700;
    this.out._writev = null;
    this.out._write = (chunk, enc, cb) => {
      taken += chunk.length;
      const wait = taken > 300_000 ? stall : 0;
      if (wait) stall = 0;
      setTimeout(() => write(chunk, enc, cb), wait);
    };
    real.call(this, source);
  };
  try {
    assert.equal(await archive.download(ID, "x"), true);
  } finally {
    GrowingFile.prototype.from = real;
  }
  assert.equal(statSync(archive.cache.path(ID)).size, 400_000);
});

test("a download over its time is no song, whatever is there", async () => {
  // The program has ended, something it started goes on and on.
  const archive = make({ script: "head -c 60000 /dev/zero\n(while :; do head -c 100 /dev/zero; sleep 0.02; done) &\nexit 0", exitGraceMs: 60, longestMs: 400 });
  assert.equal(await archive.download(ID, "x"), false);
  assert.equal(archive.cache.has(ID), false);
});

test("a listener who left while home was asked takes no downloader", async () => {
  let asked = false;
  const archive = make({
    script: "head -c 100000 /dev/zero; sleep 5",
    home: { claim: async () => ((asked = true), await sleep(150), { action: "download" }) },
  });
  const url = await serve(archive);
  const ac = new AbortController();
  const gone = fetch(url, { signal: ac.signal }).catch(() => null);
  await until(() => asked);
  ac.abort();
  await gone;
  await until(() => archive.failedCalls.length);
  assert.deepEqual(archive.failedCalls[0][3], { later: true });
  assert.deepEqual([archive.runs(), archive.slots.running.size, archive.inflight.size], [0, 0, 0]);
});

test("everything busy: told so in time, a peer at work is not doubled by the next one", async () => {
  const slots = new Slots({ size: 1 });
  await slots.slot(PLAY).ready();
  const asked = [];
  const silent = (id) => peer(() => asked.push(id));
  const peers = [{ id: "a", url: await silent("a") }, { id: "b", url: await silent("b") }];
  const archive = make({ slots, slotWaitMs: 30, answerMs: 400, home: { peers: async () => peers } });
  const url = await serve(archive);
  // The second listener comes to the same song while it waits.
  const t = Date.now();
  const both = await Promise.all([fetch(url), fetch(url)]);
  assert.deepEqual(both.map((r) => r.status), [503, 503]);
  assert.ok(Date.now() - t < 1500, `took ${Date.now() - t} ms`);
  assert.deepEqual(asked, ["a", "a"]);
});

test("a download the system ended isn't held against the song, unless it goes on", async () => {
  const archive = make({ script: "head -c 1000 /dev/zero; kill -9 $$" });
  for (let i = 0; i < 3; i++) assert.equal(await archive.download(ID, "x"), false);
  assert.deepEqual(archive.failedCalls.map((c) => Boolean(c[3]?.later)), [true, true, false]);
});

test("a file somebody shares still comes when the song's listener leaves", async () => {
  const slots = new Slots({ size: 1 });
  const other = await slots.slot(PLAY).ready();
  const archive = make({ slots, script: "head -c 100000 /dev/zero" });
  const url = await serve(archive);
  const ac = new AbortController();
  const gone = fetch(url, { signal: ac.signal }).catch(() => null);
  await until(() => slots.waiting.size);
  const file = archive.localFile(ID);
  await sleep(20);
  ac.abort();
  await gone;
  await sleep(50);
  other.release();
  assert.equal(await file, archive.cache.path(ID));
});

test("a peer that only says 502 doesn't make a song gone for an hour", async () => {
  const peerUrl = await peer((_q, res) => res.writeHead(502).end('{"error":"extractor_failed"}'));
  const archive = make({ script: "echo 'ERROR: Video unavailable' >&2; exit 1", home: { peers: async () => [{ id: "p", url: peerUrl }] } });
  assert.equal((await fetch(await serve(archive))).status, 502);
  assert.equal(archive.nowhere.get(ID).lasting, false);
});

const FORMAT = "echo 'ERROR: [youtube] x: Requested format is not available' >&2; exit 1";
const GONE = "echo 'ERROR: [youtube] x: Video unavailable' >&2; exit 1";

test("a program the downloader needs was ended for memory: the song is neither gone nor counted, the listener is told to try again", async () => {
  let kills = 4;
  const archive = make({ script: FORMAT, systemKills: () => kills++ });
  const r = await fetch(await serve(archive));
  assert.deepEqual([r.status, (await r.json()).error, r.headers.get("retry-after")], [503, "server_busy", "10"]);
  assert.equal(archive.isDead(ID), false);
  assert.equal(archive.nowhere.size, 0);
  assert.deepEqual(archive.failedCalls.map((c) => c[3]), [{ later: true }]);
});

test("only a clear answer keeps a song from being asked for again", async () => {
  const unclear = make({ script: FORMAT, systemKills: () => 0 });
  assert.equal(await unclear.download(ID, "x"), false);
  assert.equal(unclear.isDead(ID), false);
  assert.equal(unclear.failedCalls[0][3].later, undefined, "the queue counts it, so it isn't tried for ever");
  let kills = 0;
  const clear = make({ script: GONE, systemKills: () => kills++ }); // something else was ended meanwhile
  assert.equal(await clear.download(ID, "x"), false);
  assert.equal(clear.isDead(ID), true);
});

test("songs an earlier version remembered are asked for again after a day, a few an hour", async () => {
  const old = (n) => `old${String(n).padStart(8, "0")}`;
  const DAY = 864e5;
  const first = make();
  writeFileSync(join(first.dir, "unavailable-ids.json"), JSON.stringify([
    ...[...Array(30)].map((_, i) => [old(i), Date.now() - 2 * DAY]),
    [ID, Date.now() - 2 * DAY, 1],
    [OTHER, Date.now() - 3600_000],
  ]));
  const archive = make({ script: "head -c 100000 /dev/zero", dir: first.dir });
  for (let i = 0; i < 30; i++) await archive.download(old(i), "x");
  assert.equal(archive.runs() + first.runs(), 10, "ten for work nobody waits for");
  assert.equal(archive.isDead(old(0)), false);
  assert.equal(archive.isDead(old(20)), true);
  const url = await serve(archive);
  assert.equal((await fetch(`${url}?id=${old(20)}`)).status, 200, "a listener's comes at once");
  assert.equal((await fetch(`${url}?id=${ID}`)).status, 502, "a clear answer stays");
  assert.equal((await fetch(`${url}?id=${OTHER}`)).status, 502, "its day isn't over");
});

const cooled = (more) => {
  const archive = make({ script: "head -c 100000 /dev/zero", ...more });
  archive.coolUntil = Date.now() + 60_000;
  return archive;
};

test("a refused server's listeners aren't left waiting for silent peers", async () => {
  const silent = [{ id: "a", url: await peer(() => {}) }, { id: "b", url: await peer(() => {}) }];
  const archive = cooled({ answerMs: 400, home: { peers: async () => silent } });
  const t = Date.now();
  const r = await fetch(await serve(archive));
  assert.equal(r.status, 503);
  assert.ok(Date.now() - t < 1500, `took ${Date.now() - t} ms`);
  assert.equal(archive.runs(), 0);
});

test("a refused server doesn't ask for the others, and only now and then for its own listeners", async () => {
  const no = [{ id: "a", url: await peer((_q, res) => res.writeHead(502).end("{}")) }];
  const archive = cooled({ script: "echo 'ERROR: Sign in to confirm you are not a bot' >&2; exit 1", home: { peers: async () => no } });
  const url = await serve(archive);
  const hop = await fetch(url, { headers: { "x-mp-hop": "1" } });
  assert.deepEqual([hop.status, hop.headers.get("retry-after")], [503, "60"]);
  assert.equal(archive.failedCalls.length, 0, "never claimed, nothing to give back");
  assert.equal(archive.runs(), 0);
  assert.equal((await fetch(url)).status, 502);
  assert.equal((await fetch(`${url}?id=${OTHER}`)).status, 503);
  assert.equal(archive.runs(), 1);
});

test("one song that comes ends the pause of a refused server", async () => {
  const no = [{ id: "a", url: await peer((_q, res) => res.writeHead(502).end("{}")) }];
  const archive = cooled({ home: { peers: async () => no } });
  const url = await serve(archive);
  for (const id of [ID, OTHER]) assert.equal((await fetch(`${url}?id=${id}`).then(async (r) => (await r.arrayBuffer(), r))).status, 200);
});

test("a song a peer plays gives its place in the line back at once", async () => {
  let end;
  const p = [{ id: "p", url: await peer((_q, res) => (res.write("song"), (end = () => res.end()))) }];
  const slots = new Slots({ size: 1 });
  await slots.slot(PLAY).ready();
  const archive = make({ slots, slotWaitMs: 20, home: { peers: async () => p } });
  const r = await fetch(await serve(archive));
  await until(() => slots.waiting.size === 0, 1000);
  end();
  assert.equal(await r.text(), "song");
  assert.equal(archive.runs(), 0);
});

test("its turn comes while a peer is asked: it plays from here, at once", async () => {
  let left = false;
  const p = [{ id: "p", url: await peer((q) => q.on("close", () => (left = true))) }];
  const slots = new Slots({ size: 1 });
  const other = await slots.slot(PLAY).ready();
  const archive = make({ slots, slotWaitMs: 20, answerMs: 1500, script: "head -c 100000 /dev/zero", home: { peers: async () => p } });
  const t = Date.now();
  const playing = fetch(await serve(archive));
  setTimeout(() => other.release(), 100);
  const r = await playing;
  assert.equal((await r.arrayBuffer()).byteLength, 100000);
  assert.ok(Date.now() - t < 1200, `took ${Date.now() - t} ms`);
  await until(() => left);
});

test("no memory for a start: a peer is asked at once; one that has none either says so at once", async () => {
  const p = [{ id: "p", url: await peer((_q, res) => res.end("from-peer")) }];
  const archive = make({ slots: new Slots({ size: 2, freeMb: () => 200 }), home: { peers: async () => p } });
  const url = await serve(archive);
  const t = Date.now();
  assert.equal(await (await fetch(url)).text(), "from-peer");
  const hop = await fetch(`${url}?id=${OTHER}`, { headers: { "x-mp-hop": "1" } });
  assert.deepEqual([hop.status, hop.headers.get("retry-after")], [503, "60"]);
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
});

test("a line that is long takes nobody from a peer; the peer's listener asks again", async () => {
  const slots = new Slots({ size: 1 });
  const at = [await slots.slot(PLAY).ready(), slots.slot(PLAY), slots.slot(PLAY)];
  void at[1].ready().catch(() => undefined);
  void at[2].ready().catch(() => undefined);
  const full = make({ slots, script: "head -c 100000 /dev/zero" });
  const p = [{ id: "p", url: (await serve(full)).replace(/\/$/, "") }];
  const asker = cooled({ home: { peers: async () => p } });
  // (The stand-in server takes ?id=, not the address of the song.)
  const playing = fetch(await serve(asker));
  await sleep(300);
  assert.equal(slots.waiting.size, 2, "not in line there");
  for (const s of at) s.release();
  at[1].release();
  at[2].release();
  const r = await playing;
  assert.equal((await r.arrayBuffer()).byteLength, 100000);
  assert.equal(asker.runs(), 0);
});

const REFUSED = "echo 'ERROR: Video unavailable. The uploader has not made this video available in your country' >&2; exit 1";

test("refused here after its turn came: the peer that was at work, or had no place, is asked again", async () => {
  for (const first of [() => {}, (res) => res.writeHead(503, { "retry-after": "5" }).end("{}")]) {
    let asked = 0;
    const p = [{ id: "p", url: await peer((_q, res) => (asked++ ? res.end("from-peer") : first(res))) }];
    const slots = new Slots({ size: 1 });
    const other = await slots.slot(PLAY).ready();
    const archive = make({ slots, slotWaitMs: 20, script: REFUSED, home: { peers: async () => p } });
    const playing = fetch(await serve(archive));
    await until(() => asked === 1);
    other.release();
    const r = await playing;
    assert.deepEqual([r.status, await r.text(), asked, archive.runs()], [200, "from-peer", 2, 1]);
  }
});

test("refused here only after the listener's time, peers were busy: told so, and the next one may play", async () => {
  let asked = 0;
  const p = [{ id: "p", url: await peer((_q, res) => (asked++ ? res.end("from-peer") : res.writeHead(503, { "retry-after": "5" }).end("{}"))) }];
  const slots = new Slots({ size: 1 });
  const other = await slots.slot(PLAY).ready();
  const archive = make({ slots, slotWaitMs: 20, answerMs: 400, script: `sleep 1; ${REFUSED}`, home: { peers: async () => p } });
  const url = await serve(archive);
  const playing = fetch(url);
  await until(() => asked === 1);
  other.release();
  assert.equal((await playing).status, 503);
  assert.equal(asked, 1, "no time left to ask anybody");
  assert.equal(await (await fetch(url)).text(), "from-peer");
});

test("a peer that said no is not asked again after a refusal here", async () => {
  let asked = 0;
  const p = [{ id: "p", url: await peer((_q, res) => (asked++, res.writeHead(502).end("{}"))) }];
  const slots = new Slots({ size: 1 });
  const other = await slots.slot(PLAY).ready();
  const archive = make({ slots, slotWaitMs: 20, script: REFUSED, home: { peers: async () => p } });
  const playing = fetch(await serve(archive));
  await until(() => asked === 1);
  await sleep(50);
  other.release();
  assert.equal((await playing).status, 502);
  assert.equal(asked, 1);
});

test("a peer that needs most of the time gets it; the next one doesn't fetch the song too", async () => {
  let second = 0;
  const p = [
    { id: "a", url: await peer((_q, res) => setTimeout(() => res.end("from-a"), 700)) },
    { id: "b", url: await peer((_q, res) => (second++, res.end("from-b"))) },
  ];
  const archive = cooled({ answerMs: 1000, home: { peers: async () => p } });
  assert.equal(await (await fetch(await serve(archive))).text(), "from-a");
  assert.equal(second, 0);
});

test("peers without any room are asked once, then this server tries itself", async () => {
  for (const headers of [{ "retry-after": "60" }, {}]) {
    let asked = 0;
    const p = [{ id: "p", url: await peer((_q, res) => (asked++, res.writeHead(503, headers).end("{}"))) }];
    const archive = cooled({ script: "head -c 100000 /dev/zero", home: { peers: async () => p } });
    const t = Date.now();
    const r = await fetch(await serve(archive));
    assert.deepEqual([r.status, (await r.arrayBuffer()).byteLength, asked], [200, 100000, 1]);
    assert.ok(Date.now() - t < 1200, `took ${Date.now() - t} ms`);
  }
});

test("no room only until a download here is over: a peer's listener asks again soon", async () => {
  let free = 1000;
  const slots = new Slots({ size: 2, freeMb: () => free });
  await slots.slot(PLAY).ready();
  free = 100;
  const url = await serve(make({ slots }));
  const hop = await fetch(url, { headers: { "x-mp-hop": "1" } });
  assert.deepEqual([hop.status, hop.headers.get("retry-after")], [503, "5"]);
});

test("a server that can't fetch the song now doesn't claim it from home, so a home of any version counts nothing", async () => {
  const bytes = Buffer.alloc(3000, 7);
  let claims = 0;
  const songs = { [OTHER]: { videoId: OTHER, status: "stored", msgId: 5 } };
  const archive = make({
    tg: channel(bytes), slots: new Slots({ size: 2, freeMb: () => 100 }),
    home: {
      claim: async (id) => (claims++, songs[id] ? { action: "stored", song: songs[id] } : { action: "download" }),
      lookup: async (id) => songs[id] || null,
    },
  });
  const url = await serve(archive);
  const headers = { "x-mp-hop": "1" };
  for (let i = 0; i < 8; i++) assert.equal((await fetch(url, { headers })).status, 503);
  assert.deepEqual([claims, archive.failedCalls.length], [0, 0]);
  const r = await fetch(`${url}?id=${OTHER}`, { headers });
  assert.deepEqual([r.status, (await r.arrayBuffer()).byteLength], [200, 3000], "an archived one plays all the same");
});

test("a downloader that can't be started: its place comes back, the song isn't blamed, a peer is asked", async () => {
  const p = [{ id: "p", url: await peer((_q, res) => res.end("from-peer")) }];
  const slots = new Slots({ size: 1 });
  const archive = make({ slots, home: { peers: async () => p } });
  archive.ytdlpBin = "/bin/false/none"; // spawn() throws
  const url = await serve(archive);
  assert.equal(await (await fetch(url)).text(), "from-peer");
  assert.equal(slots.running.size, 0);
  await until(() => archive.failedCalls.length);
  assert.deepEqual(archive.failedCalls.map((c) => c[3]), [{ later: true }]);
});
