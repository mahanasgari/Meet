import { test } from "node:test";
import assert from "node:assert/strict";
import { AudioIndex, MemoryNeighborStore, NeighborFinder, RecBuilder, SqlNeighborStore, NEIGHBOR_VERSION, songFeatures } from "../src/rec_neighbors.js";
import { syncTables, isLocal } from "../src/catalog_sync.js";
import { songTables } from "../src/catalog_prune.js";
import { addSong, related, setup, sound, vid, NOW, DAY } from "./rec_fixture.mjs";

/** Seed + a sound-alike, a tag-alike, an artist mate, a Last.fm pick, an unrelated song, a Persian sound-alike. */
function world(catalog) {
  const S = vid("seed");
  addSong(catalog, S, { title: "Seed Song", artist: "Alpha", artistId: "UCa", analysis: sound(0.8), tags: [["synthwave", 1], ["electronic", 0.6]] });
  addSong(catalog, vid("alike"), { title: "Alike", artist: "Beta", artistId: "UCb", analysis: sound(0.79), tags: [["synthwave", 0.8]] });
  addSong(catalog, vid("tagonly"), { title: "Tag Only", artist: "Gamma", artistId: "UCg", tags: [["synthwave", 0.9]] });
  addSong(catalog, vid("mate"), { title: "Mate", artist: "Alpha", artistId: "UCa" });
  addSong(catalog, vid("lfm"), { title: "Last fm pick", artist: "Delta", artistId: "UCd" });
  addSong(catalog, vid("far"), { title: "Far Away", artist: "Omega", artistId: "UCo", analysis: sound(0.1, { bpm: 60, key: "F#", scale: "major" }), tags: [["folk", 1]] });
  addSong(catalog, vid("fa"), { title: "آهنگ", artist: "خواننده", artistId: "UCf", analysis: sound(0.8) });
  catalog.db.prepare("INSERT INTO lastfm_similar(video_id,similar_id,match) VALUES(?,?,?)").run(S, vid("lfm"), 0.9);
  // A Last.fm pick this copy has no row for (home is thinned): never returned.
  catalog.db.prepare("INSERT INTO lastfm_similar(video_id,similar_id,match) VALUES(?,?,?)").run(S, vid("gone"), 1);
  return S;
}

test("songFeatures: batched facts; songs without a title here are left out; crawled tracks count", () => {
  const { catalog, cleanup } = setup();
  const S = world(catalog);
  addSong(catalog, vid("trk"), { title: "Crawled", artist: "Track Artist", artistId: "UCt", only: "track" });
  const f = songFeatures(catalog.db, [S, vid("trk"), vid("gone"), "bad"]);
  assert.deepEqual([...f.keys()].sort(), [S, vid("trk")].sort());
  assert.equal(f.get(S).title, "Seed Song");
  assert.equal(f.get(S).artist, "Alpha");
  assert.deepEqual(f.get(S).artistIds, ["UCa"]);
  assert.ok(f.get(S).profile, "analysis read");
  assert.ok(f.get(S).tags.some((t) => t.tag === "synthwave"));
  assert.equal(f.get(vid("trk")).artist, "Track Artist");
  assert.equal(f.get(vid("trk")).profile, null);
  cleanup();
});

test("audio index: loads in slices, knn finds the sound-alike first and keeps other languages further", async () => {
  const { catalog, cleanup } = setup();
  const S = world(catalog);
  const ix = await new AudioIndex().load(catalog.db, { chunk: 2, pauseMs: 0 });
  assert.equal(ix.size, 4, "seed, alike, far, fa (analysed and titled)");
  assert.ok(ix.bytes() > 0);
  const seed = ix.profileAt(ix.pos.get(S));
  const res = ix.knn(seed, { k: 3, lang: "en", exclude: new Set([S]) });
  assert.deepEqual(res.map((r) => r.id), [vid("alike"), vid("fa"), vid("far")]);
  assert.ok(res[0].sim > 0.95);
  // Same numbers, Persian title: the language penalty puts it after the English one.
  assert.ok(res[1].sim >= res[0].sim, "fa is an exact sound match, ranked second only for its language");
  assert.deepEqual(ix.knn(null), []);
  cleanup();
});

test("finder: own-signal neighbours with explainable parts; light mode needs no index", async () => {
  const { catalog, cleanup } = setup();
  const S = world(catalog);
  const ix = await new AudioIndex().load(catalog.db, { pauseMs: 0 });
  const finder = new NeighborFinder({ db: catalog.db, audioIndex: ix, now: () => NOW });
  const full = finder.find(S);
  const by = Object.fromEntries(full.map((x) => [x.id, x.parts]));
  assert.ok(!by[S], "never itself");
  assert.ok(!by[vid("gone")], "no row here: left out");
  assert.ok(by[vid("alike")].audio > 0.8 && by[vid("alike")].tag > 0.5);
  assert.ok(by[vid("tagonly")].tag > 0.5 && !by[vid("tagonly")].audio);
  assert.equal(by[vid("mate")].artist, 1);
  assert.equal(by[vid("lfm")].ext, 0.9);
  assert.ok(by[vid("fa")], "found by sound");
  assert.equal(by[vid("fa")].lang, 0.55, "another language");
  assert.equal(full[0].id, vid("alike"), "sound + tags beat any one signal");
  assert.ok(!by[vid("far")] || full.findIndex((x) => x.id === vid("far")) > full.findIndex((x) => x.id === vid("alike")));
  // Light (request time): no sound search, still tags/artists/Last.fm.
  catalog.db.prepare("DELETE FROM song_tags WHERE video_id=?").run(vid("fa")); // its mood tags would find it
  const light = new NeighborFinder({ db: catalog.db }).find(S, { light: true });
  const lb = Object.fromEntries(light.map((x) => [x.id, x.parts]));
  assert.ok(lb[vid("alike")] && lb[vid("tagonly")] && lb[vid("mate")] && lb[vid("lfm")]);
  assert.ok(!lb[vid("fa")], "only the sound search finds it");
  assert.deepEqual(finder.find("bad id"), []);
  assert.deepEqual(finder.find(vid("nothing")), [], "an unknown song has no neighbours");
  cleanup();
});

test("rec_neighbors is local: never synced, but pruned with its song like other song tables", () => {
  const { catalog, cleanup } = setup();
  assert.ok(isLocal("rec_neighbors"));
  assert.ok(!syncTables(catalog.db).includes("rec_neighbors"));
  assert.ok(songTables(catalog.db).includes("rec_neighbors"));
  // A rowid table (catalog_prune walks tables by rowid).
  assert.doesNotThrow(() => catalog.db.prepare("SELECT rowid FROM rec_neighbors LIMIT 1").all());
  cleanup();
});

test("store: put/get/meta/dropOlder/size; a copy without the table answers nothing", () => {
  const { catalog, cleanup } = setup();
  const store = new SqlNeighborStore(catalog.db);
  assert.ok(store.available);
  store.put([{ seed: vid("a"), list: [{ id: vid("b"), parts: { audio: 0.5, lang: 1 } }] }], NOW - 40 * DAY);
  store.put([{ seed: vid("c"), list: [] }], NOW);
  assert.deepEqual(store.get(vid("a")).list, [{ id: vid("b"), parts: { audio: 0.5, lang: 1 } }]);
  assert.equal(store.meta(vid("a")).ver, NEIGHBOR_VERSION);
  assert.equal(store.get(vid("zz")), null);
  assert.equal(store.size().rows, 2);
  assert.equal(store.dropOlder(NOW - 30 * DAY), 1);
  assert.equal(store.get(vid("a")), null);
  catalog.db.exec("DROP TABLE rec_neighbors");
  const none = new SqlNeighborStore(catalog.db);
  assert.equal(none.available, false);
  assert.equal(none.get(vid("c")), null);
  assert.deepEqual(none.size(), { rows: 0, bytes: 0 });
  assert.doesNotThrow(() => none.put([{ seed: vid("c"), list: [] }], NOW));
  cleanup();
});

test("memory store computes on demand and caches", () => {
  let calls = 0;
  const store = new MemoryNeighborStore({ find: (s) => { calls++; return [{ id: s, parts: {} }]; } });
  store.get("x");
  store.get("x");
  assert.equal(calls, 1);
  assert.equal(store.get("x").list.length, 1);
});

test("builder: timed steps, resumable cursor, skips fresh rows, drops rows nobody needs, passive checkpoints", async () => {
  const { catalog, cleanup } = setup();
  const S = world(catalog);
  let now = NOW;
  const seeds = [S, vid("alike"), vid("tagonly"), vid("mate"), "bad"];
  const sleeps = [];
  const mk = (extra = {}) => new RecBuilder({
    catalog, seeds: () => seeds, now: () => now, log: { error() {} }, budgetMs: 0, pauseMs: 7,
    sleep: async (ms) => { sleeps.push(ms); }, indexPauseMs: 0, checkpointEvery: 2, ...extra,
  });
  const store = new SqlNeighborStore(catalog.db);
  // An old row of a song nobody plays any more.
  store.put([{ seed: vid("old"), list: [] }], NOW - 60 * DAY);
  const b = mk();
  assert.ok(b.available);
  const r1 = await b.runPass();
  assert.deepEqual(r1, { seeds: 4, built: 4, dropped: 1 });
  assert.ok(store.get(S).list.length > 0);
  assert.equal(store.get(vid("old")), null);
  assert.ok(sleeps.includes(7), "paused between steps");
  assert.equal(JSON.parse(catalog.db.prepare("SELECT value FROM meta WHERE key='rec_build'").get().value).pos, 0, "pass done: cursor reset");
  const st = b.stats();
  assert.equal(st.pass, 1);
  assert.equal(st.table.rows, 4);
  assert.ok(st.audioIndex.songs >= 3);
  // Fresh rows aren't rebuilt.
  const r2 = await mk().runPass();
  assert.equal(r2.built, 0);
  // A week later they are.
  now = NOW + 8 * DAY;
  assert.equal((await mk().runPass()).built, 4);
  // A pass cut short goes on from where it stopped.
  now = NOW + 20 * DAY;
  catalog.db.prepare("UPDATE meta SET value=? WHERE key='rec_build'").run(JSON.stringify({ startedAt: now - 1000, pos: 3 }));
  const r4 = await mk().runPass();
  assert.equal(r4.built, 1, "only the seed after the cursor");
  cleanup();
});

test("builder does nothing without the table (read-only copy) and start() is idempotent", async () => {
  const { catalog, cleanup } = setup();
  catalog.db.exec("DROP TABLE rec_neighbors");
  const b = new RecBuilder({ catalog, seeds: () => [vid("x")], log: { error() {} } });
  assert.equal(b.available, false);
  assert.equal(b.start(), false);
  assert.equal(await b.runPass(), null);
  cleanup();
  const s2 = setup();
  const b2 = new RecBuilder({ catalog: s2.catalog, seeds: () => [], startDelayMs: 60_000, log: { error() {} } });
  assert.equal(b2.start(), true);
  assert.equal(b2.start(), false);
  b2.stop();
  s2.cleanup();
});
