import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TgPool, parseTargets, poolFromEnv } from "../src/tg_pool.js";
import { Archive } from "../src/archive.js";
import { Catalog } from "../src/catalog.js";

const quiet = { log() {}, warn() {}, error() {} };

/** A fake TgStore: records what it was asked, can fail or be rate-limited. */
function fakeStore(name, o = {}) {
  const s = {
    name, ready: o.ready ?? true, floodUntil: 0, calls: [], size: 1,
    fail: o.fail || null,
    async connect() { if (o.connectFail) throw new Error("telegram connect failed: x"); s.ready = true; },
    async uploadAudio(path, meta) {
      s.calls.push(["upload", path]);
      if (s.fail) throw new Error(s.fail);
      return { msgId: (s.calls.length) * 10, size: 5, mime: "audio/mp4" };
    },
    async uploadVideo() { s.calls.push(["video"]); return { msgId: 1, size: 1, mime: "video/mp4" }; },
    async open(msgId) { s.calls.push(["open", msgId]); return { size: 1, mime: "audio/mp4", read: async function* () {} }; },
    async editCaption(msgId, c) { s.calls.push(["edit", msgId]); },
    async delete(msgId) { s.calls.push(["delete", msgId]); },
    async forwardTo(msgId, to) { s.calls.push(["forward", msgId, to]); return 99; },
    async close() {},
  };
  return s;
}
const mkPool = (stores, weights = [], now) =>
  new TgPool({ targets: stores.map((s, i) => ({ id: String(-100 - i), store: s, weight: weights[i] })), log: quiet, now });

test("parseTargets reads channel:ENV[:weight], tokens only from env, skips bad entries", () => {
  const warns = [];
  const t = parseTargets("-1002:TOK_B, -1003:TOK_C:3, x:TOK_B, -1004:lower, -1005:MISSING, -1006:TOK_B:0", { TOK_B: "b", TOK_C: "c" }, (m) => warns.push(m));
  assert.deepEqual(t.map((x) => [x.channel, x.tokenVar, x.token, x.weight]), [["-1002", "TOK_B", "b", 1], ["-1003", "TOK_C", "c", 3]]);
  assert.equal(warns.length, 4);
  assert.ok(!warns.join("|").includes("\"b\""), "warnings never carry token values");
  assert.deepEqual(parseTargets("", {}), []);
  assert.deepEqual(parseTargets(undefined, {}), []);
});

test("poolFromEnv: no extra targets means no pool (today's single store)", () => {
  const primary = { channelId: -1001 };
  assert.equal(poolFromEnv({ env: {}, primary, sessionDir: "/x", log: quiet }), null);
  assert.equal(poolFromEnv({ env: { TG_STORE_TARGETS: "-1001:TOK", TOK: "t" }, primary, sessionDir: "/x", log: quiet }), null, "primary listed again is ignored");
});

test("poolFromEnv builds a store per extra target with its own token and session file", () => {
  const made = [];
  class Fake { constructor(o) { made.push(o); this.channelId = o.channelId; } }
  const primary = { channelId: -1001, apiId: 5, apiHash: "h" };
  const pool = poolFromEnv({ env: { TG_STORE_TARGETS: "-1002:TOK2:2", TOK2: "t2", TG_STORE_PRIMARY_WEIGHT: "3" }, primary, sessionDir: "/s", minUploadIntervalMs: 8000, log: quiet, Store: Fake });
  assert.equal(pool.size, 2);
  assert.deepEqual(pool.targets.map((t) => [t.id, t.weight]), [["-1001", 3], ["-1002", 2]]);
  assert.equal(made[0].botToken, "t2");
  assert.equal(made[0].sessionFile, "/s/tg.1.session");
  assert.equal(made[0].minUploadIntervalMs, 8000);
});

test("uploads alternate by weight and report the target that holds the song", async () => {
  const a = fakeStore("a"), b = fakeStore("b");
  const pool = mkPool([a, b], [1, 2]);
  const chans = [];
  for (let i = 0; i < 9; i++) chans.push((await pool.uploadAudio("/p", {})).chan);
  const n = (c) => chans.filter((x) => x === c).length;
  assert.equal(n("-100"), 3);
  assert.equal(n("-101"), 6);
  assert.equal(a.calls.length, 3);
  assert.equal(b.calls.length, 6);
});

test("a target in FLOOD_WAIT gets no new songs until it ends", async () => {
  let t = 1000;
  const a = fakeStore("a"), b = fakeStore("b");
  const pool = mkPool([a, b], [], () => t);
  a.floodUntil = 5000;
  for (let i = 0; i < 4; i++) assert.equal((await pool.uploadAudio("/p", {})).chan, "-101");
  t = 5001;
  const seen = new Set();
  for (let i = 0; i < 4; i++) seen.add((await pool.uploadAudio("/p", {})).chan);
  assert.deepEqual([...seen].sort(), ["-100", "-101"]);
  // Both limited: the one that frees up first is tried first.
  t = 6000; a.floodUntil = 9000; b.floodUntil = 7000;
  assert.equal((await pool.uploadAudio("/p", {})).chan, "-101");
});

test("recent failures shrink a target's share; a connect failure hands the song to the next target", async () => {
  const a = fakeStore("a", { connectFail: true }), b = fakeStore("b");
  a.uploadAudio = async () => { throw new Error("telegram connect failed: down"); };
  const pool = mkPool([a, b]);
  for (let i = 0; i < 6; i++) assert.equal((await pool.uploadAudio("/p", {})).chan, "-101", "song still stored");
  const st = pool.stats();
  assert.ok(st[0].failures >= 1 && st[0].factor < 0.5, JSON.stringify(st));
  assert.equal(st[1].factor, 1);
  // Over many uploads the failing target gets the minority.
  b.calls.length = 0;
  for (let i = 0; i < 20; i++) await pool.uploadAudio("/p", {});
  assert.ok(b.calls.length >= 18, "healthy target takes nearly all; the failing one is only probed now and then");
});

test("a file-level upload error is not retried on every target", async () => {
  const a = fakeStore("a", { fail: "upload failed: FILE_PARTS_INVALID" }), b = fakeStore("b");
  const pool = mkPool([a, b]);
  await assert.rejects(pool.uploadAudio("/p", {}), /FILE_PARTS_INVALID/);
  assert.equal(b.calls.length, 0);
});

test("reads, caption edits, deletes and backup forwards go to the song's own target; no channel means the primary", async () => {
  const a = fakeStore("a"), b = fakeStore("b");
  const pool = mkPool([a, b]);
  await pool.open(7, "-101");
  await pool.open(8, null);
  await pool.open(9);
  await pool.editCaption(3, "c", "-101");
  await pool.delete(4, "-101");
  assert.equal(await pool.forwardTo(5, "-555", "-101"), 99);
  await pool.forwardTo(6, "-555");
  assert.deepEqual(b.calls, [["open", 7], ["edit", 3], ["delete", 4], ["forward", 5, "-555"]]);
  assert.deepEqual(a.calls, [["open", 8], ["open", 9], ["forward", 6, "-555"]]);
  assert.throws(() => pool.targetFor("-999"), /unknown telegram target/);
});

test("listener uploads and videos stay on the primary", async () => {
  const a = fakeStore("a"), b = fakeStore("b");
  const pool = mkPool([a, b]);
  for (let i = 0; i < 4; i++) {
    const r = await pool.uploadAudio("/p", {}, { primaryOnly: true });
    assert.equal(r.chan, "-100");
  }
  await pool.uploadVideo("/v", {});
  assert.equal(b.calls.length, 0);
});

// ---- catalog + archive ----

test("catalog records the target per song; old rows read as the primary; re-store replaces it", () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-"));
  const c = new Catalog(join(dir, "c.db"));
  c.stored("old", { title: "T", msgId: 5, size: 10 });
  c.stored("new", { title: "T", msgId: 6, size: 10, chan: "-101" });
  assert.equal(c.lookup("old").chan, null);
  assert.equal(c.lookup("new").chan, "-101");
  const since = c.storedSince(0);
  assert.deepEqual(since.map((s) => [s.id, s.chan ?? null]).sort(), [["new", "-101"], ["old", null]]);
  assert.deepEqual(c.needsBackup(5).map((x) => [x.videoId, x.chan ?? null]).sort(), [["new", "-101"], ["old", null]]);
  assert.deepEqual(c.needsBackupIn("-555", 5).map((x) => [x.videoId, x.chan ?? null]).sort(), [["new", "-101"], ["old", null]]);
  c.stored("new", { msgId: 8, size: 10 }); // re-stored on the primary
  assert.equal(c.lookup("new").chan, null);
  c.stored("new", { title: "again" }); // metadata only: keeps the message and channel
  assert.equal(c.lookup("new").msgId, 8);
  c.close();
});

function archiveWith(tg, home) {
  const dir = mkdtempSync(join(tmpdir(), "arch-"));
  return new Archive({
    serverId: "s1", token: "t", dir, tg, home, ytdlpBin: "nonexistent", ytdlpArgs: () => [], log: quiet,
    cache: { has: () => true, path: () => join(dir, "f.m4a"), stats: () => ({}) },
  });
}

test("archive stores the target with the song, keeps it in the stored index and reads it back from there", async () => {
  const a = fakeStore("a"), b = fakeStore("b");
  const pool = mkPool([a, b]);
  const stored = [];
  const home = { stored: async (id, info) => stored.push([id, info.chan]), failed: async () => {} };
  const arch = archiveWith(pool, home);
  writeFileSync(join(arch.dir, "f.m4a"), "x");
  arch.thumbnail = async () => null;
  await arch.upload({ id: "aaaaaaaaaaa", info: { title: "T" } });
  await arch.upload({ id: "bbbbbbbbbbb", info: { title: "T" } });
  assert.deepEqual(stored.map((s) => s[1]).sort(), ["-100", "-101"]);
  const entry = arch.stored.get("bbbbbbbbbbb");
  assert.ok(entry.chan);
  arch.syncing = false;
  arch.storedAt = 1;
  arch.saveStored?.();
  // a reader opens through the pool with the song's own target
  await arch.tg.open(entry.msgId, entry.chan);
  const holder = entry.chan === "-100" ? a : b;
  assert.ok(holder.calls.some((c) => c[0] === "open"));
});

test("a single store (no pool) keeps today's records: no channel field", async () => {
  const a = fakeStore("a");
  const stored = [];
  const arch = archiveWith(a, { stored: async (id, info) => stored.push(info), failed: async () => {} });
  writeFileSync(join(arch.dir, "f.m4a"), "x");
  arch.thumbnail = async () => null;
  await arch.upload({ id: "aaaaaaaaaaa", info: {} });
  assert.equal("chan" in stored[0], false);
  assert.deepEqual(arch.stored.get("aaaaaaaaaaa"), { msgId: 10, size: 5 });
});

test("with N targets, N queued songs upload side by side in one tick", async () => {
  const a = fakeStore("a"), b = fakeStore("b");
  const pool = mkPool([a, b]);
  let running = 0, peak = 0;
  for (const s of [a, b]) {
    s.uploadAudio = async () => { running++; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 30)); running--; return { msgId: 1, size: 1, mime: "audio/mp4" }; };
  }
  const arch = archiveWith(pool, { stored: async () => {}, failed: async () => {} });
  writeFileSync(join(arch.dir, "f.m4a"), "x");
  arch.thumbnail = async () => null;
  for (const id of ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc"]) arch.queueUpload(id, {});
  await arch.uploadTick();
  assert.equal(arch.uploadingIds.size, 2, "third waits for a free target");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(peak, 2);
  assert.equal(arch.uploadingIds.size, 0);
});
