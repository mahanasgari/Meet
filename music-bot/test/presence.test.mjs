// Who is online, for whom (presence.js and the two-way choices of
// friend_privacy.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { Connect } from "../src/connect.js";
import { Friends } from "../src/friends.js";
import { HERE_MS, Presence, WRITES_MS } from "../src/presence.js";
import { mkdtempSync } from "./temp_dirs.mjs";

const U = { ali: "aaaaaaaaaaaa", bahar: "bbbbbbbbbbbb", cyrus: "cccccccccccc", dara: "dddddddddddd" };
const { ali, bahar, cyrus, dara } = U;
const front = { front: true };

/** Ali has bahar and cyrus as friends; dara is nobody's. All said yes. */
const make = ({ on = () => true, asked = Object.values(U) } = {}) => {
  const accounts = new AccountStore({ dir: mkdtempSync(join(tmpdir(), "presence-")) });
  for (const [n, uid] of Object.entries(U)) accounts.data.users[n] = { uid };
  const clock = { t: 1_800_000_000_000 };
  const now = () => clock.t;
  const f = new Friends({ file: ":memory:", accounts, now, on });
  for (const other of ["bahar", "cyrus"]) {
    f.act(ali, { action: "request", user: other });
    f.act(U[other], { action: "accept", user: "ali" });
  }
  for (const uid of asked) f.privacy.change(uid, { audience: { online: "all", seen: "all" } });
  const looked = [];
  return { f, clock, looked, p: new Presence({ friends: f, now, look: (uid) => looked.push(uid) }) };
};

test("online is gone 75 seconds after the last word, at once when the app leaves the screen, and at sign-out", () => {
  const { p, clock } = make();
  p.report(bahar, "phone", { ...front, sid: "s1" });
  p.report(cyrus, "pc", { ...front, sid: "s2" });
  assert.deepEqual([p.of(ali), p.of(bahar), p.of(dara)], [["bahar", "cyrus"], [], []]);
  clock.t += HERE_MS - 1;
  assert.deepEqual(p.of(ali), ["bahar", "cyrus"]);
  p.report(bahar, "phone", { ...front, sid: "s1" });
  clock.t += 1;
  assert.deepEqual(p.of(ali), ["bahar"]);
  // On two devices: online while one of them is on the screen.
  p.report(bahar, "tablet", { ...front, sid: "s3" });
  p.report(bahar, "phone", { front: false, sid: "s1" });
  assert.deepEqual(p.of(ali), ["bahar"]);
  p.signedOut(bahar, (sid) => sid === "s1");
  assert.deepEqual(p.of(ali), ["bahar"]);
  p.signedOut(bahar, (sid) => sid === "s3");
  assert.deepEqual(p.of(ali), []);
  for (const v of [undefined, null, 1, "true"]) {
    p.report(bahar, "phone", { front: v });
    assert.deepEqual(p.of(ali), []);
  }
  p.report(bahar, "phone", front);
  p.removeAll(bahar);
  p.report(cyrus, "pc", front);
  clock.t += HERE_MS;
  p.sweep();
  assert.equal(p.people.size, 0); // forgotten without anybody asking
});

test("nothing is kept of somebody who shows it to nobody", () => {
  const { f, p } = make({ asked: [ali] });
  p.report(bahar, "phone", front); // was never asked
  f.privacy.change(ali, { private: [{ id: "hour1234", agoMs: 0, ms: 3_600_000 }] });
  p.report(ali, "phone", front);
  assert.equal(p.people.size, 0);
  const { p: off } = make({ on: (key) => key !== "online_status" });
  off.report(bahar, "phone", front);
  assert.equal(off.people.size, 0);
  // Never more than thirty devices of one.
  f.privacy.change(ali, { endPrivate: true });
  for (let i = 0; i < 100; i++) p.report(ali, `d${i}`, front);
  assert.equal(p.people.get(ali).size, 30);
});

test("both ways, each kind of no from either side", () => {
  const both = ({ p }) => [p.of(ali).includes("bahar"), p.of(bahar).includes("ali")];
  const changes = {
    "only you": (f, a) => f.privacy.change(a, { audience: { online: "off" } }),
    "close friends, and not one": (f, a) => f.privacy.change(a, { audience: { online: "close" } }),
    "a private hour": (f, a) => f.privacy.change(a, { private: [{ id: "hour1234", agoMs: 0, ms: 3_600_000 }] }),
    muted: (f, a, b) => f.talks.mute(a, b, true),
    "not friends": (f, a) => f.act(a, { action: "remove", user: a === ali ? "bahar" : "ali" }),
    blocked: (f, a) => f.act(a, { action: "block", user: a === ali ? "bahar" : "ali" }),
  };
  for (const [name, change] of Object.entries(changes)) {
    for (const [a, b] of [[ali, bahar], [bahar, ali]]) {
      const x = make();
      for (const uid of [ali, bahar]) x.p.report(uid, "phone", front);
      assert.deepEqual(both(x), [true, true]);
      change(x.f, a, b);
      assert.deepEqual(both(x), [false, false], name); // at once, not at the next word of the app
      for (const uid of [ali, bahar]) x.p.report(uid, "phone", front);
      assert.deepEqual(both(x), [false, false], name);
    }
  }
  const x = make();
  for (const uid of [ali, bahar]) x.p.report(uid, "phone", front);
  x.f.privacy.change(bahar, { audience: { online: "close" }, close: { ali: true } });
  assert.deepEqual(both(x), [true, true]);
});

/** Ali and bahar have their thread open, and bahar types. */
const typing = (o) => {
  const x = make(o);
  x.p.report(ali, "phone", { ...front, sid: "s1", open: bahar });
  x.p.report(bahar, "phone", { ...front, sid: "s2", open: ali });
  x.p.writes(bahar, ali);
  return x;
};

test("writing: seen while both have the thread open, and gone six seconds after the last word", () => {
  const { p, clock, looked } = typing();
  assert.deepEqual([p.writing(ali, bahar), p.writing(bahar, ali), p.writing(cyrus, bahar), p.writing(ali, cyrus)], [true, false, false, false]);
  assert.deepEqual(looked, [ali]);
  clock.t += WRITES_MS - 1;
  assert.equal(p.writing(ali, bahar), true);
  p.writes(bahar, ali);
  clock.t += WRITES_MS - 1;
  assert.equal(p.writing(ali, bahar), true);
  clock.t += 1;
  assert.equal(p.writing(ali, bahar), false);
  p.writes(bahar, ali);
  p.wrote(bahar); // the message arrived
  assert.deepEqual([p.writing(ali, bahar), p.writers.size], [false, 0]);
  // Many words in one second are one.
  looked.length = 0;
  for (let i = 0; i < 50; i++) p.writes(bahar, ali);
  assert.deepEqual(looked, [ali]);
});

test("writing: only that thread wakes, and only an app that has it open", () => {
  const { p, clock, looked } = typing();
  p.wrote(bahar);
  looked.length = 0;
  for (const open of [undefined, null, cyrus]) {
    p.report(ali, "phone", { ...front, open });
    clock.t += 1000;
    p.writes(bahar, ali);
    assert.deepEqual([p.writing(ali, bahar), looked], [false, []]);
  }
  p.report(ali, "pc", { ...front, open: bahar }); // on another device
  clock.t += 1000;
  p.writes(bahar, ali);
  assert.deepEqual([p.writing(ali, bahar), looked], [true, [ali]]);
  // The writer has gone to another thread, or writes there.
  p.report(bahar, "phone", front);
  assert.equal(p.writing(ali, bahar), false);
  p.report(bahar, "phone", { ...front, open: ali });
  assert.equal(p.writing(ali, bahar), true);
  p.writes(bahar, cyrus);
  assert.equal(p.writing(ali, bahar), false);
});

test("writing: nothing of it for or from somebody who isn't shown online", () => {
  const ways = {
    "only you": (f, a) => f.privacy.change(a, { audience: { online: "off" } }),
    "close friends, and not one": (f, a) => f.privacy.change(a, { audience: { online: "close" } }),
    "a private hour": (f, a) => f.privacy.change(a, { private: [{ id: "hour1234", agoMs: 0, ms: 3_600_000 }] }),
    muted: (f, a, b) => f.talks.mute(a, b, true),
    "not friends": (f, a) => f.act(a, { action: "remove", user: a === ali ? "bahar" : "ali" }),
    blocked: (f, a) => f.act(a, { action: "block", user: a === ali ? "bahar" : "ali" }),
  };
  for (const [name, change] of Object.entries(ways)) {
    for (const [a, b] of [[ali, bahar], [bahar, ali]]) {
      const { f, p, clock } = typing();
      assert.equal(p.writing(ali, bahar), true);
      change(f, a, b);
      assert.equal(p.writing(ali, bahar), false, name);
      p.report(ali, "phone", { ...front, open: bahar });
      p.report(bahar, "phone", { ...front, open: ali });
      clock.t += 1000;
      p.writes(bahar, ali);
      assert.equal(p.writing(ali, bahar), false, name);
    }
  }
  for (const gone of [(p) => p.report(bahar, "phone", { front: false }), (p) => p.signedOut(bahar), (p) => p.removeAll(bahar)]) {
    const { p, looked } = typing();
    gone(p);
    assert.deepEqual([p.writing(ali, bahar), p.writers.size, looked], [false, 0, [ali, ali]]);
  }
  const { p } = typing({ on: (key, uid) => key !== "online_status" || uid !== ali });
  assert.equal(p.writing(ali, bahar), false);
});

test("the question is asked once; without the switch the two choices are not there", () => {
  const { f } = make({ asked: [] });
  assert.deepEqual([f.privacy.get(ali).audience.online, f.privacy.get(ali).ask, f.privacy.chosen(ali)], ["off", true, false]);
  const no = f.privacy.change(ali, { audience: { online: "off", seen: "off" } });
  assert.deepEqual([no.ask, no.chosen], [false, false]);
  assert.equal(f.privacy.change(ali, { audience: { seen: "close" } }).chosen, true);
  assert.equal(f.privacy.change(ali, { audience: { online: "everybody", other: "all" } }).audience.online, "off");
  const { f: off } = make({ on: () => false });
  assert.deepEqual(off.privacy.get(ali), { close: [], audience: { now: "all", artists: "off", playlists: "all" }, privateMs: 0, chosen: false });
});

test("no word of it goes to a disk or a log", () => {
  const code = readFileSync(new URL("../src/presence.js", import.meta.url), "utf8");
  assert.doesNotMatch(code, /console|writeFile|INSERT|node:fs|sql\(/);
});

test("a waiting poll also ends when its mark changes, and only then", async () => {
  const hub = new Connect();
  let word = "1.1";
  const mark = () => word;
  hub.hello("u", { id: "d1", name: "Phone" });
  const first = await hub.poll("u", "d1", { waitMs: 0, mark });
  const plain = await hub.poll("u", "d1", { waitMs: 0 });
  assert.equal(first.key, `${plain.key}|1.1`);
  const at = Date.now();
  const waiting = hub.poll("u", "d1", { waitMs: 5000, known: first.key, mark });
  setTimeout(() => hub.look("u"), 20); // looked, nothing new
  setTimeout(() => ((word = "1.2"), hub.look("u")), 150);
  assert.equal((await waiting).key, `${plain.key}|1.2`);
  assert.ok(Date.now() - at >= 140 && Date.now() - at < 2000);
  const old = hub.poll("u", "d1", { waitMs: 200, known: plain.key }); // an app that knows of no mark
  const from = Date.now();
  setTimeout(() => ((word = "1.3"), hub.look("u")), 20);
  assert.equal((await old).key, plain.key);
  assert.ok(Date.now() - from >= 180);
  hub.look("nobody");
});

test("an account holds sixty waiting requests at most: the oldest one is answered", async () => {
  const hub = new Connect();
  hub.hello("u", { id: "d1", name: "Phone" });
  const { key } = await hub.poll("u", "d1", { waitMs: 0 });
  const done = [];
  const all = Array.from({ length: 65 }, (_, i) => hub.poll("u", "d1", { waitMs: 400, known: key }).then(() => done.push(i)));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(done, [0, 1, 2, 3, 4]);
  await Promise.all(all);
  assert.equal(done.length, 65);
});
