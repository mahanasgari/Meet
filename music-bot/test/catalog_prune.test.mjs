import { strict as assert } from "node:assert";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Catalog } from "../src/catalog.js";
import { ChangeFeed } from "../src/catalog_sync.js";
import { plan, prune, songTables } from "../src/catalog_prune.js";
import { StoreReads } from "../src/store_reads.js";

const NOW = Date.UTC(2026, 11, 24, 12);
const OLD = NOW - 30 * 86_400_000;
const id = (n) => `song${String(n).padStart(7, "0")}`;

/** A home catalog: 2 played/stored songs, 1 queued prefetch, 1 Persian crawl, 30 cold crawled, 2 new. */
function home() {
  const d = mkdtempSync(join(tmpdir(), "prune-"));
  const file = join(d, "catalog.db");
  const c = new Catalog(file);
  const feed = new ChangeFeed({ db: c.db, outFile: join(d, "out.db"), origin: "home" });
  const songs = [];
  for (let i = 0; i < 36; i++) songs.push({ videoId: id(i), title: `Song ${i}`, artists: [{ id: "UCartist000000000000000", name: "Artist" }] });
  c.saveArtistPage("UCartist000000000000000", { name: "Artist", songs: songs.slice(0, 34) }, OLD);
  c.saveArtistPage("UCartist000000000000000", { name: "Artist", songs: songs.slice(34) }, NOW);
  c.enqueue(songs.map((s) => s.videoId), "crawl", OLD);
  c.stored(id(0), { msgId: 1, title: "Song 0" }, OLD);
  c.db.prepare("UPDATE songs SET plays = 3 WHERE video_id = ?").run(id(1));
  c.db.prepare("UPDATE jobs SET reason = 'prefetch' WHERE video_id = ?").run(id(2));
  c.db.prepare("UPDATE jobs SET weight = 200000 WHERE video_id = ?").run(id(3));
  c.db.prepare("UPDATE songs SET created_at = ? WHERE video_id IN (?, ?)").run(OLD, id(4), id(5));
  c.db.prepare("UPDATE songs SET created_at = ? WHERE video_id NOT IN (?, ?)").run(OLD, id(34), id(35));
  // Home fills the search index as songs come in.
  assert.equal(c.db.prepare("SELECT COUNT(*) n FROM search_fts").get().n, 36);
  feed.flush(NOW);
  return { c, feed, file };
}

test("the plan keeps used, queued, Persian and new songs; nothing changes", () => {
  const { c, file } = home();
  const db = new DatabaseSync(file);
  const p = plan(db, { now: NOW });
  assert.equal(p.songs, 36);
  assert.equal(p.kept, 6); // 0 stored, 1 played, 2 prefetch, 3 Persian, 34-35 new
  assert.equal(p.coldSongs, 30);
  assert.equal(c.db.prepare("SELECT COUNT(*) n FROM songs").get().n, 36);
  assert.deepEqual(songTables(db).slice(-2), ["tracks", "songs"]);
});

test("prune removes cold songs everywhere, keeps the rest, and the store is not told", async () => {
  const { c, feed, file } = home();
  const before = feed.lastSeq();
  const db = new DatabaseSync(file);
  db.exec("PRAGMA foreign_keys = ON");
  const asked = [];
  const r = await prune(db, { now: NOW, pauseMs: 0, batch: 7, freeBytes: () => 5e9, check: async (ids) => (asked.push(...ids), true) });
  assert.equal(r.songs, 30);
  assert.ok(asked.length > 0);
  const n = (sql) => c.db.prepare(sql).get().n;
  assert.equal(n("SELECT COUNT(*) n FROM songs"), 6);
  assert.equal(n("SELECT COUNT(*) n FROM tracks"), 6);
  assert.equal(n("SELECT COUNT(*) n FROM jobs"), 6);
  assert.equal(n("SELECT COUNT(*) n FROM song_artists"), 6);
  assert.equal(n("SELECT COUNT(*) n FROM search_fts"), 6);
  for (const k of [0, 1, 2, 3, 34, 35]) assert.ok(c.has(id(k)), id(k));
  assert.ok(!c.has(id(10)));
  assert.equal(c.lookup(id(0)).status, "stored");
  // The artist stays whole.
  assert.equal(n("SELECT COUNT(*) n FROM artists"), 1);
  // Deletes made beside the bot are not in its change feed: the store keeps them all.
  feed.flush(NOW + 1000);
  assert.equal(feed.lastSeq(), before);
});

test("nothing goes when the store lacks a sample, or the disk is low", async () => {
  const { c, file } = home();
  const db = new DatabaseSync(file);
  await assert.rejects(prune(db, { now: NOW, pauseMs: 0, freeBytes: () => 5e9, check: async () => false }), /store_missing_songs/);
  assert.equal(c.db.prepare("SELECT COUNT(*) n FROM songs").get().n, 36);
  const r = await prune(db, { now: NOW, pauseMs: 0, freeBytes: () => 1e8, check: async () => true });
  assert.equal(r.stopped, "low_disk");
  assert.equal(c.db.prepare("SELECT COUNT(*) n FROM songs").get().n, 36);
  // A bot that stays unwell stops it after a while (no real waiting here).
  const sick = await prune(db, { now: NOW, pauseMs: 0, batch: 1, freeBytes: () => 5e9, check: async () => true, healthy: async () => false, sleepMs: async () => {} });
  assert.equal(sick.stopped, "bot_unwell");
  assert.equal(sick.batches, 20);
  assert.equal(c.db.prepare("SELECT COUNT(*) n FROM songs").get().n, 20); // rows 0-19 scanned: 4 kept, 16 gone
});

test("store reads: found, missing, slow, and cached", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, auth: init.headers.Authorization, user: init.headers["X-MP-User"] });
    if (url.includes("slowslowslo")) await new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("timeout"))));
    const found = url.includes("song0000010");
    return new Response(JSON.stringify(found ? { title: "Song 10" } : { error: "not_found" }), { status: found ? 200 : 404 });
  };
  const s = new StoreReads({ url: "https://store.invalid/_catalog_read/", token: "k", fetchImpl, timeoutMs: 50, log: {} });
  assert.deepEqual(await s.song("/song/meta", "song0000010", { user: "abcdef123456" }), { status: 200, body: { title: "Song 10" } });
  assert.equal(calls[0].url, "https://store.invalid/_catalog_read/song/meta?id=song0000010");
  assert.equal(calls[0].auth, "Bearer k");
  assert.equal(calls[0].user, "abcdef123456");
  assert.equal((await s.song("/song/meta", "song0000011")).status, 404);
  assert.equal(await s.song("/song/meta", "slowslowslo"), null);
  assert.equal(await s.song("/song/meta", "bad id"), null);
  await s.song("/song/meta", "song0000010", { user: "abcdef123456" });
  assert.equal(calls.length, 3);
  assert.equal(s.stats.cached, 1);
});
