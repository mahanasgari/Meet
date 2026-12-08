import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mergeActivity } from "../src/user_activity.js";

const T = Date.UTC(2026, 11, 1, 18, 0, 0);
const min = 60_000;

test("sync listen joins the server play it belongs to (heard, skip) instead of adding one", () => {
  const r = mergeActivity({
    serverPlays: [{ at: T, id: "aaaaaaaaaaa", t: "Song A", a: "X", d: 200, srv: "home", src: "disk" }],
    syncEvents: [{ t: "skip", id: "aaaaaaaaaaa", ti: "Song A", a: "X", s: 40, ts: T + 41_000 }],
  }, T + 60 * min);
  assert.equal(r.plays.length, 1);
  assert.equal(r.plays[0].h, 40);
  assert.equal(r.plays[0].skip, 1);
  assert.equal(r.plays[0].est, undefined);
  assert.equal(r.totals.skips, 1);
});

test("history play offline (no server play) is added; removed history plays are not", () => {
  const r = mergeActivity({
    history: [
      { id: "bbbbbbbbbbb", t: "B", a: "Y", at: T, s: 180, d: 180, f: 1 },
      { id: "ccccccccccc", t: "C", a: "Z", at: T + 5 * min, s: 10, d: 200 },
      { id: "ccccccccccc", at: T + 5 * min, del: 1 },
    ],
  }, T + 60 * min);
  assert.deepEqual(r.plays.map((p) => p.id), ["bbbbbbbbbbb"]);
  assert.equal(r.plays[0].from, "history");
  assert.equal(r.totals.finished, 1);
});

test("unknown heard time: gap to the next play, capped by length; sessions split after 20 min", () => {
  const r = mergeActivity({
    serverPlays: [
      { at: T, id: "aaaaaaaaaaa", d: 300 },
      { at: T + 2 * min, id: "bbbbbbbbbbb", d: 200 },
      { at: T + 90 * min, id: "ccccccccccc", d: 100 },
    ],
  }, T + 200 * min);
  assert.deepEqual(r.plays.map((p) => p.h), [120, 200, 100]);
  assert.ok(r.plays.every((p) => p.est === 1));
  assert.equal(r.sessions.length, 2);
  assert.equal(r.sessions[0].n, 2);
  assert.equal(r.totals.seconds, 420);
});

test("likes come out separately; far-away sync listens don't steal a server play", () => {
  const r = mergeActivity({
    serverPlays: [{ at: T, id: "aaaaaaaaaaa", d: 200 }],
    syncEvents: [
      { t: "like", id: "aaaaaaaaaaa", ti: "A", ts: T + min },
      { t: "complete", id: "aaaaaaaaaaa", s: 200, ts: T + 3 * 60 * min },
    ],
  }, T + 300 * min);
  assert.equal(r.likes.length, 1);
  assert.equal(r.likes[0].v, 1);
  assert.equal(r.plays.length, 2);
  assert.equal(r.plays[1].f, 1);
});

test("a song fetched in pieces (many requests in a few seconds) is one play", () => {
  const r = mergeActivity({
    serverPlays: [
      { at: T, id: "aaaaaaaaaaa", d: 200, srv: "home" },
      ...Array.from({ length: 16 }, (_, i) => ({ at: T + 2000 + i * 10, id: "aaaaaaaaaaa", d: 200, srv: i === 15 ? "united-states" : "home" })),
      { at: T + 10 * min, id: "aaaaaaaaaaa", d: 200, srv: "home" },
    ],
  }, T + 60 * min);
  assert.equal(r.plays.length, 2);
  assert.equal(r.plays[0].requests, 17);
  assert.equal(r.plays[0].srv, "home, united-states");
});
