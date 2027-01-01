import { test } from "node:test";
import assert from "node:assert/strict";
import { Connect } from "../src/connect.js";

test("an account's devices see each other; other accounts don't", () => {
  let now = 1000;
  const c = new Connect({ now: () => now });
  c.hello("u1", { id: "phone", name: "Phone", platform: "android" });
  c.hello("u1", { id: "pc", name: "PC", platform: "linux", state: { playing: true, track: { id: "yt_x", title: "Separ" } } });
  c.hello("u2", { id: "other", name: "Not mine" });
  assert.deepEqual(c.devices("u1", "phone").map((d) => d.name), ["PC"]);
  assert.equal(c.devices("u1", "phone")[0].state.track.title, "Separ");
  now += 50_000;
  c.hello("u1", { id: "phone", name: "Phone" });
  assert.deepEqual(c.devices("u1", "phone"), [], "a device that stopped polling is gone");
});

test("a command reaches only its device, and stays until the next poll says it arrived", async () => {
  const c = new Connect();
  c.hello("u1", { id: "phone" });
  c.hello("u1", { id: "pc" });
  assert.equal(c.send("u1", "phone", "pc", "pause"), true);
  assert.equal(c.send("u1", "phone", "tv", "pause"), false, "not online");
  assert.equal(c.send("u1", "phone", "pc", "format-disk"), false, "unknown command");
  const r = await c.poll("u1", "pc", { waitMs: 0 });
  assert.deepEqual(r.commands.map((x) => x.cmd), ["pause"]);
  const again = await c.poll("u1", "pc", { waitMs: 0 });
  assert.equal(again.commands.length, 1, "not confirmed yet: sent again");
  const after = await c.poll("u1", "pc", { since: r.commands[0].seq, waitMs: 0 });
  assert.equal(after.commands.length, 0);
  assert.equal((await c.poll("u1", "phone", { waitMs: 0 })).commands.length, 0);
});

test("a waiting poll answers as soon as a command comes", async () => {
  const c = new Connect();
  c.hello("u1", { id: "phone" });
  c.hello("u1", { id: "pc" });
  const t = Date.now();
  const waiting = c.poll("u1", "pc", { waitMs: 5000 });
  setTimeout(() => c.send("u1", "phone", "pc", "transfer", { index: 2 }), 50);
  const r = await waiting;
  assert.equal(r.commands[0].cmd, "transfer");
  assert.equal(r.commands[0].args.index, 2);
  assert.ok(Date.now() - t < 1000);
});

test("a waiting poll also answers when another device's playing changes", async () => {
  const c = new Connect();
  c.hello("u1", { id: "phone" });
  c.hello("u1", { id: "pc", state: { playing: false } });
  const first = await c.poll("u1", "phone", { waitMs: 0 });
  const waiting = c.poll("u1", "phone", { waitMs: 5000, known: first.key });
  setTimeout(() => c.hello("u1", { id: "pc", state: { playing: true } }), 30);
  const r = await waiting;
  assert.equal(r.devices[0].state.playing, true);
});

test("two devices polling while music plays don't wake each other (no tight loop)", async () => {
  let t = 1_000_000;
  const c = new Connect({ now: () => t });
  const st = (pos, playing = true) => ({ track: { id: "aaaaaaaaaaa", title: "S" }, playing, positionMs: pos, durationMs: 200_000, volume: 80 });
  c.hello("u", { id: "A", name: "Phone", platform: "android", state: st(10_000) });
  c.hello("u", { id: "B", name: "PC", platform: "linux", state: null });
  const keyB = (await c.poll("u", "B", { waitMs: 0 })).key;
  // A keeps polling as the song plays on: B's view must not change.
  t += 5_000;
  c.hello("u", { id: "A", state: st(15_000) });
  const r = await c.poll("u", "B", { waitMs: 50, known: keyB });
  assert.equal(r.key, keyB, "playback moving on is not a change");
  // A seek, a pause or another song is.
  t += 1_000;
  c.hello("u", { id: "A", state: st(90_000) });
  assert.notEqual((await c.poll("u", "B", { waitMs: 0 })).key, keyB);
  const k2 = (await c.poll("u", "B", { waitMs: 0 })).key;
  t += 1_000;
  c.hello("u", { id: "A", state: st(91_000, false) });
  assert.notEqual((await c.poll("u", "B", { waitMs: 0 })).key, k2);
});

test("what waits for a device and how many devices there are have a limit", () => {
  let now = 1000;
  const c = new Connect({ now: () => now++ });
  c.hello("u", { id: "tv", name: "TV" });
  for (let i = 0; i < 20; i++) c.send("u", "phone", "tv", "transfer", { i, text: "x".repeat(400_000) });
  const left = c.take("u", "tv");
  assert.deepEqual(left.map((x) => x.args.i), [18, 19]);
  c.send("u", "phone", "tv", "transfer", { text: "x".repeat(1_100_000) });
  assert.equal(c.take("u", "tv").at(-1).args.text.length, 1_100_000, "one long queue still goes");
  for (let i = 0; i < 100; i++) c.hello("u", { id: `d${i}`, name: "D" });
  assert.equal(c.devices("u").length, 30);
  assert.ok(c.devices("u").some((d) => d.id === "d99"));
});

test("the others hear that an app is off screen, when it says so", () => {
  let now = 1000;
  const c = new Connect({ now: () => now });
  c.hello("u", { id: "phone" });
  const pc = () => c.devices("u", "phone")[0];
  c.hello("u", { id: "pc", platform: "windows" }); // an app that doesn't say
  assert.equal("away" in pc(), false);
  c.hello("u", { id: "pc", front: true });
  assert.equal("away" in pc(), false);
  c.hello("u", { id: "pc", front: false });
  assert.equal(pc().away, true);
});
