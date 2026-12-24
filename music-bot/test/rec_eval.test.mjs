import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluate, formatResults, loadEvents, splitAt } from "../src/rec_eval.mjs";
import { setup, syntheticWorld, syncFile, vid, NOW, DAY } from "./rec_fixture.mjs";

test("split: held-out songs are new to the listener and after the cutoff; next-song pairs stay in a session", () => {
  const { catalog, usersDir, cleanup } = setup();
  const [a, b, c, d] = ["a", "b", "c", "d"].map(vid);
  catalog.recordPlays([
    { videoId: a, uid: "x", at: NOW - 20 * DAY, source: "disk" },
    { videoId: b, uid: "x", at: NOW - 19 * DAY, source: "disk" },
    { videoId: c, uid: "x", at: NOW - 18 * DAY, source: "disk" },
    { videoId: a, uid: "x", at: NOW - 5 * DAY, source: "disk" }, // known: not held out
    { videoId: d, uid: "x", at: NOW - 5 * DAY + 60_000, source: "disk" },
    { videoId: d, uid: "y", at: NOW - 5 * DAY, source: "peer" }, // a copy: ignored
  ]);
  syncFile(usersDir, "devx", [{ t: "like", id: `yt_${b}`, ts: NOW - 4 * DAY }, { t: "skip", id: c, ts: NOW - 3 * DAY }]);
  const ev = loadEvents(catalog, usersDir);
  assert.deepEqual([...ev.keys()].sort(), ["devx", "x"]);
  const users = splitAt(ev, NOW - 14 * DAY, { holdout: 5, minHistory: 3 });
  assert.equal(users.length, 1);
  assert.deepEqual(users[0].test, [d]);
  assert.deepEqual(users[0].pairs, [[a, d]]);
  cleanup();
});

test("evaluation on a synthetic world: every metric for every variant; v2 beats YouTube alone", async () => {
  const { catalog, usersDir, cleanup } = setup();
  syntheticWorld(catalog, usersDir);
  const r = await evaluate({ catalog, usersDir, now: NOW, holdoutDays: 14, ks: [10, 20], maxPairs: 400 });
  assert.ok(r.users >= 30, `users ${r.users}`);
  assert.deepEqual(Object.keys(r.variants), ["v1", "v2", "youtube", "ours"]);
  for (const v of Object.values(r.variants)) {
    for (const k of ["10", "20"]) {
      for (const m of ["hitRate", "recall", "ndcg", "coverage", "diversity"]) assert.ok(v.k[k][m] >= 0 && v.k[k][m] <= 1, m);
      assert.ok(v.nextSong[k] >= 0 && v.nextSong[k] <= 1);
    }
  }
  const { v2, youtube } = r.variants;
  assert.ok(v2.k[20].recall >= youtube.k[20].recall, `v2 ${v2.k[20].recall} vs youtube ${youtube.k[20].recall}`);
  assert.ok(v2.k[20].hitRate >= youtube.k[20].hitRate);
  const table = formatResults(r);
  assert.match(table, /^cutoff /);
  assert.equal(table.split("\n").length, 2 + 4);
  if (process.env.REC_EVAL_PRINT) console.log(table);
  cleanup();
});
