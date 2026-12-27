import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { AccountStore } from "../src/accounts.js";
import { PLAN_LIMITS, limitsFor, planLimits } from "../src/app_channels.js";
import { FeatureFlags } from "../src/feature_flags.js";
import { SEAT_HOLD_MS, leaveSeat, refusal, restoreSeats, sit } from "../src/jam_seats.js";
import { handleUploads } from "../src/upload_routes.js";
import { Uploads } from "../src/uploads.js";

const FREE = { keepOffline: 100, uploadsSongs: 200, jamListeners: 2, skipsPerHour: 15, allTimeStats: 0 };
const PLUS = { uploadsSongs: 1000, jamListeners: 10 };

test("limits: nothing while the switch is off, the plan's numbers when on", () => {
  const accounts = new AccountStore({ dir: mkdtempSync(join(tmpdir(), "lim-")) });
  const flags = new FeatureFlags();
  flags.seed();
  const uid = "aaaaaaaaaaa1";
  const nameless = "aaaaaaaaaaa2";
  accounts.signup({ username: "sara", password: "password1", uid });
  const of = (u, o = {}) => limitsFor(u, { accounts, flags, ...o });
  assert.deepEqual(of(uid), {});
  assert.deepEqual(of(uid, { plan: "plus" }), {});
  assert.deepEqual(of(nameless), {});
  flags.save({ key: "free_limits", audience: "everyone" });
  assert.deepEqual(of(uid), FREE);
  assert.deepEqual(of(uid, { plan: "plus" }), PLUS);
  assert.deepEqual(of(nameless), FREE, "no username = Free");
  assert.deepEqual(of(null), {}, "a server's own call");
  for (const plan of ["plus", "family", "gift"]) {
    accounts.setAccess(uid, { plan });
    assert.deepEqual(of(uid), PLUS, plan);
  }
  accounts.setAccess(uid, { plan: "free" });
  assert.deepEqual(of(uid), FREE, "the plan ended");
  // Only the new app: old ones, uploads and rooms aren't limited.
  flags.save({ key: "free_limits", minBuild: 95 });
  assert.deepEqual(of(uid), {});
  assert.deepEqual(of(uid, { build: "95", platform: "android" }), FREE);
  flags.save({ key: "free_limits", minBuild: null, killed: true });
  assert.deepEqual(of(uid), {});
  // A copy: nobody can change the table by accident.
  planLimits({}).keepOffline = 1;
  assert.equal(PLAN_LIMITS.free.keepOffline, 100);
});

const limitOf = (n) => () => n;
const room = () => ({ host: "host" });

test("room: guests are counted, not the host; the third is refused", () => {
  const r = room();
  const j = (u, now = 1e9) => sit(r, u, { limitOf: limitOf(2), now }).ok;
  assert.ok(j("host"));
  assert.ok(j("a"));
  assert.ok(j("a"), "again, or on another device: one guest");
  assert.ok(j("b"));
  assert.deepEqual(sit(r, "c", { limitOf: limitOf(2), now: 1e9 }), { ok: false, limit: 2 });
  assert.equal(r.refusedAt, 1e9);
  j("c", 1e9 + 30_000);
  assert.equal(r.refusedAt, 1e9, "told once a minute");
  assert.ok(j("a", 1e9 + 30_000) && j("b", 1e9 + 30_000) && j("host", 1e9 + 30_000));
  leaveSeat(r, "a");
  assert.ok(j("c", 1e9 + 30_001), "a seat left is free at once");
  assert.equal(j("a", 1e9 + 30_002), false);
  assert.ok(j("a", 1e9 + 30_001 + SEAT_HOLD_MS), "one that went quiet is free after a minute");
});

test("room: 20 joins at once take 2 seats", async () => {
  const r = room();
  const all = await Promise.all(Array.from({ length: 20 }, async (_, i) => sit(r, `g${i}`, { limitOf: limitOf(2) }).ok));
  assert.equal(all.filter(Boolean).length, 2);
});

test("room: a lower plan or the switch turned on sends nobody out", () => {
  const r = room();
  for (let i = 0; i < 10; i++) assert.ok(sit(r, `g${i}`, { limitOf: limitOf(10), now: 1000 }).ok);
  for (let i = 0; i < 10; i++) assert.ok(sit(r, `g${i}`, { limitOf: limitOf(2), now: 30_000 }).ok);
  assert.equal(sit(r, "new", { limitOf: limitOf(2), now: 30_000 }).ok, false);
  // Lost the network for longer than the seat is held: still welcome.
  for (let i = 1; i < 10; i++) sit(r, `g${i}`, { limitOf: limitOf(2), now: 80_000 });
  assert.ok(sit(r, "g0", { limitOf: limitOf(2), now: 95_000 }).ok);
  const off = room();
  for (let i = 0; i < 30; i++) assert.ok(sit(off, `g${i}`, { limitOf: () => undefined, now: 1000 }).ok, "switch off");
  assert.equal(off.refusedAt, undefined);
  assert.ok(sit(off, "g5", { limitOf: limitOf(2), now: 100_000 }).ok);
});

test("room: one without a known host has no limit; seats outlive a restart", () => {
  const old = {};
  for (let i = 0; i < 5; i++) assert.ok(sit(old, `g${i}`, { limitOf: limitOf(2) }).ok);
  const r = room();
  sit(r, "a", { limitOf: limitOf(2), now: 1000 });
  sit(r, "b", { limitOf: limitOf(2), now: 1000 });
  const back = JSON.parse(JSON.stringify(r));
  restoreSeats(back, 2000, 500_000);
  assert.equal(sit(back, "c", { limitOf: limitOf(2), now: 500_001 }).ok, false);
  assert.ok(sit(back, "a", { limitOf: limitOf(2), now: 500_001 }).ok);
});

test("room: refusals releases 91 and 94 can show", () => {
  const join = refusal({ limit: 2, knowsSeats: false, polling: false });
  assert.deepEqual(join, { status: 403, text: "This room is full: its host can have 2 guests at a time." });
  // Only a 404 makes them stop asking every 1.5 s.
  assert.equal(refusal({ limit: 2, knowsSeats: false, polling: true }).status, 404);
  assert.equal(refusal({ limit: 2, knowsSeats: true, polling: true }).json.error, "room_full");
});

const work = mkdtempSync(join(tmpdir(), "limup-"));
const tone = (hz) => {
  const f = join(work, `${hz}.mp3`);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=${hz}:duration=11`, f]);
  return f;
};

test("uploads: side by side can't pass the limit; what's there stays", async () => {
  const files = [300, 400, 500, 600, 700].map(tone);
  let id = 1;
  let down = false;
  const store = {
    uploadAudio: async () => {
      await new Promise((r) => setTimeout(r, 50));
      if (down) throw new Error("down");
      return { msgId: id++, size: 10, mime: "audio/mpeg" };
    },
  };
  const u = new Uploads({ dir: mkdtempSync(join(tmpdir(), "limdb-")), store, log: { error() {} } });
  const answers = [];
  const call = (method, planSongs, stream = Readable.from([])) =>
    new Promise((resolve) =>
      handleUploads({
        req: Object.assign(stream, { method, headers: {} }), res: {}, url: new URL("http://x/uploads?name=a.mp3"), uploads: u, archive: null,
        uid: "u1", planSongs, readBody: async () => ({}), sendJson: (_r, code, body) => (answers.push(code), resolve({ code, body })),
      }));
  const all = await Promise.all(files.map((f) => call("POST", 2, createReadStream(f))));
  assert.equal(all.filter((a) => a.code === 201).length, 2);
  const no = all.filter((a) => a.code !== 201);
  assert.ok(no.every((a) => a.code === 403 && a.body.error === "quota_songs"));
  assert.equal(no[0].body.message, "You've reached 2 uploaded songs. Delete some to add more.");
  assert.equal(id, 3, "refused ones were not stored");
  // The plan ended below what's there: all still listed and playable.
  const list = (await call("GET", 1)).body;
  assert.equal(list.songs.length, 2);
  assert.equal(list.limits.songs, 1);
  assert.ok(list.songs.every((s) => u.canPlay(s.id, "u1")));
  assert.equal((await call("POST", 1, createReadStream(files[4]))).code, 403);
  // A failed save gives its place back.
  const free = files.filter((_, i) => all[i].code !== 201);
  down = true;
  assert.equal((await call("POST", 3, createReadStream(free[0]))).code, 502);
  down = false;
  assert.equal((await call("POST", 3, createReadStream(free[0]))).code, 201);
  // Switch off: the server's own maximum, as before.
  assert.equal((await call("GET", undefined)).body.limits.songs, 1000);
  assert.equal((await call("POST", undefined, createReadStream(free[1]))).code, 201);
  u.close();
});
