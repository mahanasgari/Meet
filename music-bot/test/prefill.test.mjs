import { strict as assert } from "node:assert";
import { statSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Catalog } from "../src/catalog.js";
import { ChangeFeed } from "../src/catalog_sync.js";
import { handlePrefill, prefillKeyOk } from "../src/prefill_routes.js";

const NOW = Date.UTC(2026, 11, 5, 12);
const open = () => new Catalog(join(mkdtempSync(join(tmpdir(), "pf-")), "catalog.db"));
const id = (n) => `song${String(n).padStart(7, "0")}`;

function seed() {
  const c = open();
  const songs = (artist, from, to) =>
    Array.from({ length: to - from }, (_, i) => ({ videoId: id(from + i), title: `S${from + i}`, durationS: 200, artists: [{ name: artist, id: artist }] }));
  c.saveArtistPage("UCpersianA", { name: "Ebi", songs: songs("UCpersianA", 0, 3) }, NOW);
  c.saveArtistPage("UCpersianB", { name: "Moein", songs: songs("UCpersianB", 3, 5) }, NOW);
  c.saveArtistPage("UCother", { name: "Other", songs: songs("UCother", 5, 10) }, NOW);
  for (let i = 0; i < 10; i++) c.stored(id(i), { msgId: 100 + i, size: 1000 + i, durationS: 200 }, NOW + i * 1000);
  const play = (v, n, at = Date.now()) => { for (let i = 0; i < n; i++) c.db.prepare("INSERT INTO plays(video_id,at) VALUES(?,?)").run(v, at - i); };
  play(id(7), 9);
  play(id(2), 4);
  play(id(5), 50, Date.now() - 40 * 86400_000); // too old: not in the last 30 days
  c.setPersianArtists([["UCpersianA", "seed"], ["UCpersianB", "seed"]], NOW);
  return c;
}

test("prefillList: most played first, then Persian artists, then everything by archive time", () => {
  const c = seed();
  const played = c.prefillList("played", "", 500);
  assert.deepEqual(played.ids.map((r) => r.id), [id(7), id(2)]);
  assert.equal(played.ids[0].size, 1007);
  assert.deepEqual(c.prefillList("played", "1", 1).ids.map((r) => r.id), [id(2)]);
  assert.equal(played.next, null);

  const p1 = c.prefillList("persian", "", 2); // whole artists: A's 3 songs
  assert.deepEqual(p1.ids.map((r) => r.id).sort(), [id(0), id(1), id(2)]);
  assert.equal(p1.next, "UCpersianA");
  const p2 = c.prefillList("persian", p1.next, 2);
  assert.deepEqual(p2.ids.map((r) => r.id).sort(), [id(3), id(4)]);
  const p3 = c.prefillList("persian", p2.next, 2);
  assert.deepEqual(p3, { ids: [], next: null });

  const seen = [];
  let after = "";
  for (let guard = 0; guard < 10; guard++) {
    const page = c.prefillList("all", after, 4);
    seen.push(...page.ids.map((r) => r.id));
    if (!page.next) break;
    after = page.next;
  }
  assert.deepEqual(seen, Array.from({ length: 10 }, (_, i) => id(i)));
  // A song archived later still comes up after the saved cursor.
  c.saveArtistPage("UCnew", { name: "New", songs: [{ videoId: "latesong001", title: "L", durationS: 200, artists: [{ name: "New", id: "UCnew" }] }] }, NOW);
  c.stored("latesong001", { msgId: 999, size: 5, durationS: 200 }, NOW + 60_000);
  assert.deepEqual(c.prefillList("all", after, 4).ids.map((r) => r.id).at(-1), "latesong001");
  const recent = c.prefillList("recent", "", 3);
  assert.deepEqual(recent.ids.map((r) => r.id), ["latesong001", id(9), id(8)]);
  assert.deepEqual(c.prefillList("recent", recent.next, 3).ids.map((r) => r.id), [id(7), id(6), id(5)]);
  assert.throws(() => c.prefillList("nope"), /invalid_phase/);
  c.close();
});

test("prefill key: exact match only", () => {
  assert.equal(prefillKeyOk("k3y-abc", "k3y-abc"), true);
  assert.equal(prefillKeyOk("k3y-abc", "k3y-abd"), false);
  assert.equal(prefillKeyOk("k3y-abc", "k3y"), false);
  assert.equal(prefillKeyOk("", ""), false);
  assert.equal(prefillKeyOk("k3y", undefined), false);
});

test("/prefill/: needs the key, lists songs, serves only stored audio", async () => {
  const c = seed();
  const answers = [];
  const sendJson = (_res, code, body) => answers.push([code, body]);
  const served = [];
  const archive = { serveForAnalysis: async (_req, _res, vid) => (vid === id(1) ? (served.push(vid), true) : false) };
  const call = (path, headers = {}) =>
    handlePrefill({ req: { method: "GET", headers }, res: {}, url: new URL(`http://x${path}`), catalog: c, archive, key: "secret-key", isMaster: false, sendJson });

  await call("/prefill/list?phase=played");
  assert.equal(answers.pop()[0], 401);
  await call("/prefill/list?phase=played", { "x-mp-prefill": "wrong" });
  assert.equal(answers.pop()[0], 401);
  await call("/prefill/list?phase=played", { "x-mp-prefill": "secret-key" });
  const [code, body] = answers.pop();
  assert.equal(code, 200);
  assert.deepEqual(body.ids.map((r) => r.id), [id(7), id(2)]);
  await call("/prefill/list?phase=bad", { "x-mp-prefill": "secret-key" });
  assert.equal(answers.pop()[0], 400);
  await call(`/prefill/audio?id=${id(1)}`, { "x-mp-prefill": "secret-key" });
  assert.deepEqual(served, [id(1)]);
  assert.equal(answers.length, 0);
  await call(`/prefill/audio?id=${id(3)}`, { "x-mp-prefill": "secret-key" });
  assert.deepEqual(answers.pop(), [404, { error: "not_stored" }]);
  await call("/prefill/audio?id=../etc", { "x-mp-prefill": "secret-key" });
  assert.equal(answers.pop()[0], 400);
  c.close();
});

test("ChangeFeed: old changes pruned and the file shrinks", () => {
  const d = mkdtempSync(join(tmpdir(), "pf-feed-"));
  const db = new DatabaseSync(join(d, "cat.db"));
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);");
  const outFile = join(d, "out.db");
  const feed = new ChangeFeed({ db, outFile, origin: "home", keepMs: 1000 });
  const big = "x".repeat(4000);
  for (let i = 0; i < 400; i++) {
    db.prepare("INSERT INTO t(v) VALUES(?)").run(big + i);
    feed.flush(NOW - 10_000);
  }
  feed.out.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const before = statSync(outFile).size;
  assert.ok(feed.prune(NOW) > 0);
  feed.out.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  assert.ok(statSync(outFile).size < before / 4, `${statSync(outFile).size} vs ${before}`);
  assert.equal(feed.out.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 2);
});

test("baleMap: Bale copies in the order made, from a cursor, for one channel", () => {
  const c = seed();
  c.markBackupIn("song", id(1), "bale:42", 7, NOW, { fileId: "F1", size: 111 });
  c.markBackupIn("song", id(2), "tg:99", 8, NOW); // another channel
  c.markBackupIn("song", id(3), "bale:42", 9, NOW, { fileId: "F3", size: 333 });
  const all = c.baleMap("bale:42", 0, 10);
  assert.deepEqual(all.items, [[id(1), "F1", 111], [id(3), "F3", 333]]);
  const rest = c.baleMap("bale:42", c.baleMap("bale:42", 0, 1).next, 10);
  assert.deepEqual(rest.items, [[id(3), "F3", 333]]);
  assert.equal(c.baleMap("bale:42", all.next, 10).items.length, 0);
});

test("prefillNew: songs archived since a timestamp, in pages, cursor never goes back", () => {
  const c = seed();
  const first = c.prefillNew(String(NOW + 4500), 3); // ids 5..9 archived after
  assert.deepEqual(first.ids.map((r) => r.id), [id(5), id(6), id(7)]);
  assert.equal(first.more, true);
  const second = c.prefillNew(first.next, 3);
  assert.deepEqual(second.ids.map((r) => r.id), [id(8), id(9)]);
  assert.equal(second.more, false);
  const idle = c.prefillNew(second.next, 3);
  assert.deepEqual(idle.ids, []);
  assert.equal(idle.next, second.next);
  c.stored("newer00001a", { msgId: 7, size: 1, durationS: 200 }, NOW + 99_000);
  assert.deepEqual(c.prefillNew(idle.next, 3).ids.map((r) => r.id), ["newer00001a"]);
  c.close();
});
