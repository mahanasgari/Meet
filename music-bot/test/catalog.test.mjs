import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Catalog } from "../src/catalog.js";

const MIN = 6e4;
const HOUR = 36e5;
const DAY = 864e5;
// Fixed instant: 2026-10-10T11:30:00Z.
const NOW = Date.UTC(2026, 9, 10, 11, 30);
const tmp = () => join(mkdtempSync(join(tmpdir(), "cat-")), "sub", "catalog.db");
const open = () => new Catalog(tmp());

test("claim: download, wait on other server, same server re-claims", () => {
  const c = open();
  assert.equal(c.lookup("a"), null);
  assert.deepEqual(c.claim("a", "s1", NOW), { action: "download" });
  assert.equal(c.lookup("a").status, "pending");
  assert.deepEqual(c.claim("a", "s2", NOW + MIN), { action: "wait", server: "s1" });
  assert.deepEqual(c.claim("a", "s1", NOW + MIN), { action: "download" });
  c.close();
});

test("claim: expired lease can be taken over", () => {
  const c = open();
  c.claim("a", "s1", NOW);
  assert.equal(c.claim("a", "s2", NOW + 16 * MIN).action, "download");
  assert.deepEqual(c.claim("a", "s1", NOW + 17 * MIN), { action: "wait", server: "s2" });
  c.close();
});

test("claim: stored and unavailable short-circuit", () => {
  const c = open();
  c.stored("a", { msgId: 5, title: "T" }, NOW);
  const r = c.claim("a", "s1", NOW);
  assert.equal(r.action, "stored");
  assert.equal(r.song.msgId, 5);
  c.failed("b", "s1", "gone", { unavailable: true }, NOW);
  assert.deepEqual(c.claim("b", "s2", NOW), { action: "unavailable", standIn: null });
  c.close();
});

test("stored upserts, keeps old metadata, parses JSON, finishes job", () => {
  const c = open();
  c.claim("a", "s1", NOW);
  c.stored("a", {
    msgId: 9, size: 1000, mime: "audio/ogg", codec: "opus", bitrateKbps: 128, durationS: 200.5,
    title: "Song", artist: "Art", artists: ["Art", "Guest"], album: "Alb", year: 2020,
    tags: ["x"], categories: ["Music"], server: "s1", meta: { k: 1 },
  }, NOW + 1);
  const s = c.stored("a", { msgId: 10, title: null, server: "s2" }, NOW + 2);
  assert.equal(s.status, "stored");
  assert.equal(s.msgId, 10);
  assert.equal(s.title, "Song");
  assert.deepEqual(s.artists, ["Art", "Guest"]);
  assert.deepEqual(s.tags, ["x"]);
  assert.deepEqual(s.meta, { k: 1 });
  assert.equal(s.sourceServer, "s2");
  assert.equal(s.createdAt, NOW);
  assert.equal(s.storedAt, NOW + 2);
  assert.equal(c.stats(1, NOW + 3).queue.running, 0);
  assert.equal(c.stored("new", { msgId: 1 }, NOW).status, "stored");
  c.close();
});

test("failed: backoff, 6 attempts, blocked exclusion unique", () => {
  const c = open();
  c.claim("a", "s1", NOW);
  c.failed("a", "s1", "boom", {}, NOW);
  let f = c.stats(1, NOW).failedJobs[0];
  assert.equal(f.state, "queued");
  assert.equal(f.attempts, 1);
  assert.equal(f.nextAt, NOW + 2 * MIN);
  assert.equal(f.error, "boom");
  assert.deepEqual(c.nextJobs("s1", 2, NOW + MIN), []);
  assert.deepEqual(c.nextJobs("s1", 2, NOW + 2 * MIN), ["a"]);
  const waits = [10 * MIN, HOUR, 6 * HOUR, 24 * HOUR];
  for (const w of waits) {
    c.failed("a", "s1", "boom", {}, NOW);
    assert.equal(c.stats(1, NOW).failedJobs[0].nextAt, NOW + w);
  }
  c.failed("a", "s1", "last", {}, NOW);
  f = c.stats(1, NOW).failedJobs[0];
  assert.equal(f.state, "failed");
  assert.equal(c.lookup("a").status, "failed");
  assert.equal(c.stats(1, NOW).queue.failed, 1);
  c.close();
});

test("failed blocked adds the server once; unavailable is final", () => {
  const c = open();
  c.claim("a", "s1", NOW);
  c.failed("a", "s1", "bot", { blocked: true }, NOW);
  c.failed("a", "s1", "bot", { blocked: true }, NOW + 1);
  assert.deepEqual(c.stats(1, NOW).failedJobs[0].excluded, ["s1"]);
  c.failed("a", "s2", "gone", { unavailable: true }, NOW);
  assert.equal(c.lookup("a").status, "unavailable");
  assert.equal(c.stats(1, NOW).failedJobs[0].state, "failed");
  assert.deepEqual(c.nextJobs("s3", 5, NOW + 30 * DAY), []);
  c.close();
});

test("nextJobs: ordering, limit, exclusion and 24h expiry", () => {
  const c = open();
  c.enqueue(["p1"], "prefetch", NOW);
  c.enqueue(["p2"], "prefetch", NOW + 1);
  c.claim("r1", "s9", NOW + 2);
  c.failed("r1", "s9", "x", {}, NOW + 2); // play job, queued with backoff
  c.enqueue(["p3"], "prefetch", NOW + 3);
  const t = NOW + HOUR;
  assert.deepEqual(c.nextJobs("s1", 2, t), ["r1", "p1"]);
  assert.deepEqual(c.nextJobs("s1", 5, t), ["p2", "p3"]);
  assert.deepEqual(c.nextJobs("s1", 5, t), []);
  c.close();

  const d = open();
  d.claim("a", "s1", NOW);
  d.failed("a", "s1", "bot", { blocked: true }, NOW);
  assert.deepEqual(d.nextJobs("s1", 2, NOW + 3 * HOUR), []);
  assert.deepEqual(d.nextJobs("s1", 2, NOW + 25 * HOUR), ["a"]);
  d.close();
  const e = open();
  e.claim("a", "s1", NOW);
  e.failed("a", "s1", "bot", { blocked: true }, NOW);
  assert.deepEqual(e.nextJobs("s2", 2, NOW + 3 * HOUR), ["a"]);
  e.close();
});

test("nextJobs re-queues expired leases", () => {
  const c = open();
  c.enqueue(["a"], "prefetch", NOW);
  assert.deepEqual(c.nextJobs("s1", 1, NOW), ["a"]);
  assert.deepEqual(c.nextJobs("s2", 1, NOW + 10 * MIN), []);
  assert.deepEqual(c.nextJobs("s2", 1, NOW + 16 * MIN), ["a"]);
  c.close();
});

test("enqueue skips existing songs and duplicates", () => {
  const c = open();
  c.stored("s", { msgId: 1 }, NOW);
  c.claim("c", "s1", NOW);
  assert.equal(c.enqueue(["s", "c", "n", "n", "m"], "prefetch", NOW), 2);
  assert.equal(c.enqueue(["n"], "prefetch", NOW), 0);
  assert.equal(c.stats(1, NOW).queue.queued, 2);
  c.close();
});

test("retry resets failed jobs but not stored or unknown", () => {
  const c = open();
  c.claim("a", "s1", NOW);
  for (let i = 0; i < 6; i++) c.failed("a", "s1", "x", { blocked: true }, NOW);
  assert.equal(c.lookup("a").status, "failed");
  assert.equal(c.retry("a", NOW + DAY), true);
  assert.equal(c.lookup("a").status, "pending");
  assert.deepEqual(c.nextJobs("s1", 1, NOW + DAY), ["a"]);
  c.stored("a", {}, NOW);
  assert.equal(c.retry("a", NOW), false);
  assert.equal(c.lookup("a").status, "stored");
  assert.equal(c.retry("zzz", NOW), false);
  c.close();
});

test("recordPlays counts plays and last_played_at; setRelated replaces", () => {
  const c = open();
  c.stored("a", {}, NOW);
  c.recordPlays([
    { videoId: "a", at: NOW, server: "s1", source: "disk", uid: "u" },
    { videoId: "a", at: NOW + 5, server: "s2", source: "peer", uid: null },
    { videoId: "unknown", at: NOW, server: "s1", source: "youtube" },
  ]);
  const s = c.lookup("a");
  assert.equal(s.plays, 2);
  assert.equal(s.lastPlayedAt, NOW + 5);
  c.setRelated("a", [{ id: "x", kind: "related", rank: 0 }, { id: "y", kind: "next", rank: 0 }]);
  c.setRelated("a", [{ id: "z", kind: "related", rank: 0 }]);
  const rows = c.db.prepare("SELECT related_id, kind FROM related WHERE video_id='a' ORDER BY kind").all();
  assert.deepEqual(rows.map((r) => `${r.kind}:${r.related_id}`), ["next:y", "related:z"]);
  c.close();
});

test("stats shape, zero-filled days, top, byServer", () => {
  const c = open();
  c.stored("a", { size: 100, durationS: 10, title: "A", artist: "X", server: "s1" }, NOW);
  c.stored("b", { size: 50, durationS: 5, title: "B", server: "s2" }, NOW - DAY);
  c.stored("old", { size: 1, server: "s1" }, NOW - 30 * DAY);
  c.claim("p", "s1", NOW);
  c.recordPlays([
    { videoId: "a", at: NOW, server: "s1", source: "disk" },
    { videoId: "a", at: NOW, server: "s1", source: "telegram" },
    { videoId: "b", at: NOW - 2 * DAY, server: "s2", source: "youtube" },
    { videoId: "b", at: NOW - 2 * DAY, server: "s2", source: "peer" },
    { videoId: "a", at: NOW - 20 * DAY, server: "s1", source: "disk" },
  ]);
  const s = c.stats(7, NOW);
  assert.deepEqual(s.totals, { stored: 3, pending: 1, failed: 0, unavailable: 0, bytes: 151, durationS: 15 });
  assert.equal(s.byDay.length, 7);
  assert.equal(s.byDay[0].day, "2026-10-04");
  assert.equal(s.byDay[6].day, "2026-10-10");
  assert.deepEqual(s.byDay[0].plays, { disk: 0, telegram: 0, youtube: 0, peer: 0 });
  assert.equal(s.byDay[6].stored, 1);
  assert.equal(s.byDay[5].stored, 1);
  assert.deepEqual(s.byDay[4].plays, { disk: 0, telegram: 0, youtube: 1, peer: 1 });
  assert.deepEqual(s.sources, { disk: 1, telegram: 1, youtube: 1, peer: 1 });
  assert.deepEqual(s.byServer, [
    { server: "s1", stored: 1, plays: 2 },
    { server: "s2", stored: 1, plays: 2 },
  ].sort((x, y) => x.server.localeCompare(y.server)));
  assert.deepEqual(s.queue, { queued: 0, running: 1, failed: 0 });
  assert.equal(s.recent[0].videoId, "a");
  assert.equal(s.recent.length, 3);
  assert.equal(s.recent[0].plays, 3);
  assert.deepEqual(s.top[0], { videoId: "a", title: "A", artist: "X", plays: 2, sourceKind: null });
  assert.deepEqual(s.failedJobs, []);
  c.close();
});

test("reopen persists data and migration is idempotent", () => {
  const file = tmp();
  const c = new Catalog(file);
  c.stored("a", { title: "T", msgId: 3 }, NOW);
  c.enqueue(["q"], "prefetch", NOW);
  c.close();
  const d = new Catalog(file);
  assert.equal(d.lookup("a").title, "T");
  assert.equal(d.stats(1, NOW).queue.queued, 1);
  assert.equal(d.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, "31");
  d.close();
});

test("v1 database upgrades in place to v2 and keeps old rows", () => {
  const file = tmp();
  mkdirSync(dirname(file), { recursive: true });
  const raw = new DatabaseSync(file);
  raw.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO meta(key,value) VALUES('schema_version','1');
    CREATE TABLE songs (
      video_id TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('pending','stored','failed','unavailable')),
      title TEXT, artist TEXT, artists_json TEXT, album TEXT, year INTEGER,
      duration_s REAL, isrc TEXT, yt_channel_id TEXT, yt_channel TEXT,
      thumb_url TEXT, tags_json TEXT, categories_json TEXT,
      tg_msg_id INTEGER, tg_size INTEGER, mime TEXT, codec TEXT, bitrate_kbps REAL,
      source_server TEXT, created_at INTEGER, stored_at INTEGER,
      plays INTEGER NOT NULL DEFAULT 0, last_played_at INTEGER,
      error TEXT, meta_json TEXT
    );
    CREATE INDEX songs_status ON songs(status);
    CREATE INDEX songs_stored_at ON songs(stored_at);
    CREATE TABLE jobs (
      video_id TEXT PRIMARY KEY REFERENCES songs(video_id),
      state TEXT NOT NULL CHECK (state IN ('queued','running','done','failed')),
      server TEXT, lease_until INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL DEFAULT 0, excluded_json TEXT NOT NULL DEFAULT '[]',
      reason TEXT, error TEXT, created_at INTEGER, updated_at INTEGER
    );
    CREATE INDEX jobs_state_next ON jobs(state, next_at);
    CREATE TABLE related (
      video_id TEXT NOT NULL, related_id TEXT NOT NULL, kind TEXT NOT NULL,
      rank INTEGER, PRIMARY KEY (video_id, related_id, kind)
    );
    CREATE TABLE plays (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      video_id TEXT NOT NULL, at INTEGER NOT NULL, server TEXT, source TEXT, uid TEXT
    );
    CREATE INDEX plays_at ON plays(at);
    CREATE INDEX plays_video ON plays(video_id);
    INSERT INTO songs(video_id,status,title,codec,bitrate_kbps,tg_size,created_at,stored_at)
      VALUES('old','stored','Old Song','opus',128,77,${NOW},${NOW});
  `);
  raw.close();

  const c = new Catalog(file);
  const cols = c.db.prepare("PRAGMA table_info(songs)").all().map((r) => r.name);
  for (const n of ["source_kind", "quality_label", "sample_rate", "channels", "format_id", "container"]) {
    assert.ok(cols.includes(n), `missing column ${n}`);
  }
  assert.ok(c.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='songs_source_kind'").get());
  const s = c.lookup("old");
  assert.equal(s.title, "Old Song");
  assert.equal(s.codec, "opus");
  assert.equal(s.bitrateKbps, 128);
  assert.equal(s.size, 77);
  assert.equal(s.sourceKind, null);
  assert.equal(s.quality.label, null);
  assert.deepEqual(c.missingMeta(), ["old"]);
  assert.equal(c.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, "31");
  c.close();
});

test("stored round-trips sourceKind and quality; COALESCE keeps old quality", () => {
  const c = open();
  const s = c.stored("q", {
    sourceKind: "ytm_track", codec: "ignored", bitrateKbps: 1,
    quality: {
      codec: "mp4a.40.2", codecRaw: "mp4a.40.2", bitrateKbps: 131.4, sampleRate: 44100,
      channels: 2, formatId: "140", container: "m4a", label: "AAC 128 kbps",
    },
  }, NOW);
  assert.equal(s.sourceKind, "ytm_track");
  assert.equal(s.codec, "mp4a.40.2");
  assert.equal(s.bitrateKbps, 131.4);
  assert.deepEqual(s.quality, {
    label: "AAC 128 kbps", codec: "mp4a.40.2", bitrateKbps: 131.4, sampleRate: 44100,
    channels: 2, formatId: "140", container: "m4a",
  });

  c.stored("q", { title: "Later" }, NOW + 1);
  let u = c.lookup("q");
  assert.equal(u.title, "Later");
  assert.equal(u.sourceKind, "ytm_track");
  assert.equal(u.quality.label, "AAC 128 kbps");
  assert.equal(u.quality.formatId, "140");
  assert.equal(u.codec, "mp4a.40.2");

  c.stored("q", { quality: { label: "AAC 160 kbps" } }, NOW + 2);
  u = c.lookup("q");
  assert.equal(u.quality.label, "AAC 160 kbps");
  assert.equal(u.quality.sampleRate, 44100);
  assert.equal(u.quality.container, "m4a");
  assert.equal(u.codec, "mp4a.40.2");
  assert.equal(u.sourceKind, "ytm_track");
  c.close();
});

test("missingMeta: stored songs without source kind, oldest first", () => {
  const c = open();
  c.stored("m1", { title: "1" }, NOW);
  c.stored("m2", { sourceKind: "youtube" }, NOW + 2);
  c.stored("m3", {}, NOW + 1);
  c.enqueue(["u"], "prefetch", NOW);
  assert.deepEqual(c.missingMeta(), ["m1", "m3"]);
  assert.deepEqual(c.missingMeta(1), ["m1"]);
  c.stored("m1", { sourceKind: "ytm_track" }, NOW + 3);
  assert.deepEqual(c.missingMeta(), ["m3"]);
  c.close();
});

test("stats: byKind, byQuality, kindPlays, recent and top kinds", () => {
  const c = open();
  c.stored("a", {
    sourceKind: "ytm_track", title: "A", artist: "X",
    quality: { codecRaw: "mp4a.40.2", bitrateKbps: 130, label: "AAC 128 kbps" },
  }, NOW);
  c.stored("b", { sourceKind: "youtube", title: "B", codec: "opus", bitrateKbps: 125.7 }, NOW - DAY);
  c.stored("c", { codec: "mp4a.40.5", bitrateKbps: 61 }, NOW - DAY);
  c.stored("d", { sourceKind: "ytm_track", codec: "mp4a.40.2" }, NOW - 2 * DAY);
  c.stored("e", { sourceKind: "ytm_video", codec: "mp4a.40.2", bitrateKbps: 130 }, NOW - 30 * DAY);
  c.claim("p", "s1", NOW);
  c.recordPlays([
    { videoId: "a", at: NOW, source: "disk" },
    { videoId: "a", at: NOW, source: "telegram" },
    { videoId: "b", at: NOW - 2 * DAY, source: "youtube" },
    { videoId: "c", at: NOW - DAY, source: "peer" },
    { videoId: "zz", at: NOW, source: "youtube" },
    { videoId: "e", at: NOW - 20 * DAY, source: "disk" },
  ]);

  const s = c.stats(7, NOW);
  assert.deepEqual(s.byKind, { ytm_track: 2, ytm_video: 1, youtube: 1, unknown: 1 });
  assert.deepEqual(s.byQuality, [
    { label: "AAC 128 kbps", count: 2 },
    { label: "AAC", count: 1 },
    { label: "HE-AAC 64 kbps", count: 1 },
    { label: "Opus 128 kbps", count: 1 },
  ]);
  assert.deepEqual(s.kindPlays, { ytm_track: 2, ytm_video: 0, youtube: 1, unknown: 2 });

  const byId = Object.fromEntries(s.recent.map((r) => [r.videoId, r]));
  assert.equal(byId.a.sourceKind, "ytm_track");
  assert.equal(byId.a.quality, "AAC 128 kbps");
  assert.equal(byId.c.sourceKind, null);
  assert.equal(byId.c.quality, null);
  assert.deepEqual(s.top[0], { videoId: "a", title: "A", artist: "X", plays: 2, sourceKind: "ytm_track" });
  c.close();
});

test("v2 database upgrades to v3 in place and keeps data", () => {
  const file = tmp();
  mkdirSync(dirname(file), { recursive: true });
  const c1 = new Catalog(file);
  c1.stored("a", { title: "Keep" }, NOW);
  c1.setRelated("a", [{ id: "b", kind: "next", rank: 0 }]);
  c1.close();
  const db = new DatabaseSync(file);
  for (const t of ["tracks", "artists", "song_artists", "artist_related", "albums", "crawl"]) db.exec(`DROP TABLE ${t}`);
  db.exec("DROP TABLE backups; DROP TABLE video_map; DROP TABLE videos; ALTER TABLE plays DROP COLUMN ctx; ALTER TABLE songs DROP COLUMN backup_msg_id; ALTER TABLE songs DROP COLUMN backup_at;");
  db.exec("DROP INDEX jobs_crawl; ALTER TABLE jobs DROP COLUMN weight;");
  db.exec("DROP TABLE spotify_tracks; DROP TABLE spotify_artists; DROP TABLE spotify_track_artists; DROP TABLE song_info;"); // v11-12
  db.exec("DROP TABLE lastfm_tracks; DROP TABLE lastfm_similar; DROP TABLE lastfm_similar_names; DROP TABLE lastfm_artists; DROP TABLE lastfm_artist_similar;"); // v14
  db.exec("DROP TABLE mb_recordings; DROP TABLE mb_artists; DROP TABLE mb_aliases; DROP TABLE lb_similar; DROP TABLE lb_artist_similar;"); // v15
  db.exec("DROP TABLE song_analysis;"); // v16
  db.exec("DROP TABLE discogs_releases; DROP TABLE discogs_artists; DROP TABLE song_links_ext; DROP TABLE song_tags;"); // v17
  db.exec("DROP TABLE mood_votes;"); // v22
  db.exec("DROP TABLE lyric_timing; ALTER TABLE lyrics DROP COLUMN timing_at; ALTER TABLE lyrics DROP COLUMN timing_req;"); // v28
  db.exec("ALTER TABLE songs DROP COLUMN tg_chan;"); // v30
  db.exec("UPDATE meta SET value='2' WHERE key='schema_version'");
  db.close();
  const c2 = new Catalog(file);
  assert.equal(c2.lookup("a").title, "Keep");
  assert.equal(c2.graphStats().edges.next, 1);
  assert.equal(c2.graphStats().tracks, 0);
  c2.close();
});

test("needsCrawl: never crawled, stale or failed a day ago, in archive order", () => {
  const c = open();
  for (const id of ["a", "b", "c", "d", "e"]) c.stored(id, {}, NOW);
  c.enqueue(["p"], "prefetch", NOW); // pending, never listed
  c.markCrawl("a", true, null, NOW - 40 * DAY); // stale ok
  c.markCrawl("b", true, null, NOW - 10 * DAY); // fresh
  c.markCrawl("c", false, "err", NOW - 2 * DAY); // stale failure
  c.markCrawl("d", false, "err", NOW - HOUR); // recent failure
  assert.deepEqual(c.needsCrawl(10, NOW), ["a", "c", "e"]);
  assert.deepEqual(c.needsCrawl(1, NOW), ["a"]);
  c.markCrawl("a", true, null, NOW);
  c.markCrawl("c", true, null, NOW);
  assert.deepEqual(c.needsCrawl(5, NOW), ["e"]);
  c.markCrawl("e", true, null, NOW);
  assert.deepEqual(c.needsCrawl(5, NOW), []);
  // Newly stored songs are found past the end.
  c.stored("f", {}, NOW + 1);
  assert.deepEqual(c.needsCrawl(5, NOW), ["f"]);
  assert.equal(c.graphStats().pending, 1);
  c.close();
});

test("tracks upsert keeps old values and updates last_seen", () => {
  const c = open();
  c.stored("s", { title: "S" }, NOW);
  const song = (o) => ({ videoId: "t", title: null, artists: [], album: null, ...o });
  c.saveGraph("s", { upNext: [song({ title: "T", album: { name: "Alb", id: "MPREb_1" }, year: 2000, durationS: 100 })] }, NOW);
  c.saveGraph("s", { upNext: [song({})] }, NOW + DAY);
  const r = c.db.prepare("SELECT * FROM tracks WHERE video_id='t'").get();
  assert.equal(r.title, "T");
  assert.equal(r.album_id, "MPREb_1");
  assert.equal(r.year, 2000);
  assert.equal(r.first_seen, NOW);
  assert.equal(r.last_seen, NOW + DAY);
  assert.equal(c.neighbors("s").next[0].title, "T");
  c.close();
});

test("migration v4: upgrades a v3 DB in place, data survives", async () => {
  const file = tmp();
  const c0 = new Catalog(file);
  c0.stored("a", { title: "T", msgId: 5, size: 10 }, NOW);
  c0.recordPlays([{ videoId: "a", at: NOW, source: "disk" }]);
  c0.close();
  // Roll the schema back to v3 by dropping the v4 additions.
  const db = new DatabaseSync(file);
  db.exec("DROP TABLE backups; DROP TABLE video_map; DROP TABLE videos; ALTER TABLE plays DROP COLUMN ctx; ALTER TABLE songs DROP COLUMN backup_msg_id; ALTER TABLE songs DROP COLUMN backup_at;");
  // ...and the later v9 artist-page columns, which a v3 DB never had.
  db.exec("DROP INDEX artists_page; DROP INDEX artists_page_todo; DROP INDEX artists_page_old; ALTER TABLE artists DROP COLUMN page_at; ALTER TABLE artists DROP COLUMN page_ok; ALTER TABLE artists DROP COLUMN page_songs;");
  db.exec("DROP INDEX jobs_crawl; ALTER TABLE jobs DROP COLUMN weight;");
  db.exec("DROP TABLE spotify_tracks; DROP TABLE spotify_artists; DROP TABLE spotify_track_artists; DROP TABLE song_info;"); // v11-12
  db.exec("DROP TABLE lastfm_tracks; DROP TABLE lastfm_similar; DROP TABLE lastfm_similar_names; DROP TABLE lastfm_artists; DROP TABLE lastfm_artist_similar;"); // v14
  db.exec("DROP TABLE mb_recordings; DROP TABLE mb_artists; DROP TABLE mb_aliases; DROP TABLE lb_similar; DROP TABLE lb_artist_similar;"); // v15
  db.exec("DROP TABLE song_analysis;"); // v16
  db.exec("DROP TABLE discogs_releases; DROP TABLE discogs_artists; DROP TABLE song_links_ext; DROP TABLE song_tags;"); // v17
  db.exec("DROP TABLE mood_votes;"); // v22
  db.exec("DROP TABLE lyric_timing; ALTER TABLE lyrics DROP COLUMN timing_at; ALTER TABLE lyrics DROP COLUMN timing_req;"); // v28
  db.exec("ALTER TABLE songs DROP COLUMN tg_chan;"); // v30
  db.prepare("UPDATE meta SET value='3' WHERE key='schema_version'").run();
  db.close();
  const c = new Catalog(file);
  assert.equal(c.lookup("a").title, "T");
  assert.equal(c.lookup("a").plays, 1);
  assert.equal(c.videoStats().stored, 0);
  c.recordPlays([{ videoId: "a", at: NOW, ctx: "picks" }]);
  assert.deepEqual(c.needsBackup(), [{ videoId: "a", msgId: 5 }]);
  c.close();
});

test("videoClaim: download, wait, stored, none, failed retry after 1h", () => {
  const c = open();
  assert.deepEqual(c.videoClaim("v", "s1", NOW), { action: "download" });
  assert.deepEqual(c.videoClaim("v", "s2", NOW + MIN), { action: "wait", server: "s1" });
  assert.equal(c.videoClaim("v", "s2", NOW + 11 * MIN).action, "download");
  c.videoStored("v", { msgId: 9, size: 100, width: 1280, height: 720, vcodec: "h264", acodec: "aac", durationS: 200, formatId: "137+140", server: "s2" }, NOW + 12 * MIN);
  const r = c.videoClaim("v", "s1", NOW + 13 * MIN);
  assert.equal(r.action, "stored");
  assert.equal(r.video.msgId, 9);
  assert.equal(r.video.height, 720);
  assert.equal(c.videoLookup("nope"), null);

  c.videoFailed("n", "s1", "Requested format is not available", { none: true }, NOW);
  assert.deepEqual(c.videoClaim("n", "s1", NOW + 99 * HOUR), { action: "none" });

  assert.equal(c.videoClaim("f", "s1", NOW).action, "download");
  c.videoFailed("f", "s1", "boom", {}, NOW);
  assert.equal(c.videoClaim("f", "s2", NOW + 30 * MIN).action, "none");
  assert.deepEqual(c.videoClaim("f", "s2", NOW + HOUR + MIN), { action: "download" });
  c.close();
});

test("video plays, backup and stats", () => {
  const c = open();
  c.videoStored("a", { msgId: 1, size: 100 }, NOW);
  c.videoStored("b", { msgId: 2, size: 50 }, NOW + 1);
  c.videoFailed("f", "s", "x", {}, NOW);
  c.videoFailed("n", "s", "x", { none: true }, NOW);
  c.videoPlay("a"); c.videoPlay("a");
  assert.deepEqual(c.videoNeedsBackup(), [{ videoId: "a", msgId: 1 }, { videoId: "b", msgId: 2 }]);
  c.videoMarkBackup("a", 77, NOW);
  assert.deepEqual(c.videoNeedsBackup(), [{ videoId: "b", msgId: 2 }]);
  assert.deepEqual(c.videoStats(), { stored: 2, failed: 1, none: 1, bytes: 150, plays: 2, backedUp: 1 });
  assert.equal(c.videoLookup("a").backupMsgId, 77);
  c.close();
});

test("needsBackup / markBackup / stats backup + ctxPlays", () => {
  const c = open();
  c.stored("a", { msgId: 1 }, NOW);
  c.stored("b", { msgId: 2 }, NOW + 1);
  c.claim("p", "s", NOW);
  assert.deepEqual(c.needsBackup(1), [{ videoId: "a", msgId: 1 }]);
  c.markBackup("a", 50, NOW);
  assert.deepEqual(c.needsBackup(), [{ videoId: "b", msgId: 2 }]);
  c.recordPlays([
    { videoId: "a", at: NOW, ctx: "picks" }, { videoId: "a", at: NOW, ctx: "picks" },
    { videoId: "a", at: NOW, ctx: "Bad Ctx!" }, { videoId: "b", at: NOW, ctx: "autoplay" },
    { videoId: "b", at: NOW },
  ]);
  const s = c.stats(7, NOW);
  assert.deepEqual(s.backup, { done: 1, pending: 1 });
  assert.deepEqual(s.ctxPlays, [{ ctx: "picks", plays: 2 }, { ctx: "autoplay", plays: 1 }]);
  c.close();
});

test("videoMapReject moves the current src into rejected and clears it", () => {
  const c = open();
  c.videoMapSet("v1", "src1", "Title A", NOW);
  assert.deepEqual(c.videoMapReject("v1", NOW + MIN), ["src1"]);
  const r = c.videoMapGet("v1");
  assert.equal(r.srcId, null);
  assert.equal(r.title, null);
  assert.equal(r.checkedAt, 0);
  assert.deepEqual(r.rejected, ["src1"]);
  c.close();
});

test("videoMapReject accumulates rejections and de-duplicates", () => {
  const c = open();
  c.videoMapSet("v1", "src1", null, NOW);
  c.videoMapReject("v1", NOW);
  c.videoMapSet("v1", "src2", null, NOW);
  assert.deepEqual(c.videoMapReject("v1", NOW), ["src1", "src2"]);
  c.videoMapSet("v1", "src1", null, NOW); // matcher picks the same one again
  assert.deepEqual(c.videoMapReject("v1", NOW), ["src1", "src2"]);
  assert.deepEqual(c.videoMapGet("v1").rejected, ["src1", "src2"]);
  c.close();
});

test("videoMapReject with no existing row records nothing but an empty list", () => {
  const c = open();
  assert.deepEqual(c.videoMapReject("nope", NOW), []);
  assert.deepEqual(c.videoMapGet("nope").rejected, []);
  c.close();
});

test("videoMapResetMatches clears src ids but keeps rejected lists", () => {
  const c = open();
  c.videoMapSet("kept", "src1", "T", NOW);
  c.videoMapReject("kept", NOW); // rejected ["src1"], src null
  c.videoMapSet("kept", "src2", "T2", NOW);
  c.videoMapSet("plain", "src3", "T3", NOW); // no rejections: row is dropped
  c.videoMapResetMatches();
  const kept = c.videoMapGet("kept");
  assert.equal(kept.srcId, null);
  assert.equal(kept.title, null);
  assert.equal(kept.checkedAt, 0);
  assert.deepEqual(kept.rejected, ["src1"]);
  assert.equal(c.videoMapGet("plain"), null);
  c.close();
});

test("nextJobs: play, then up next (newest first), then interest, then prefetch", () => {
  const c = open();
  c.enqueue(["pf1"], "prefetch", NOW);
  c.enqueue(["in1"], "interest", NOW + 1);
  c.enqueue(["nx1"], "next", NOW + 2);
  c.enqueue(["nx2"], "next", NOW + 3);
  c.enqueue(["pl1"], "play", NOW + 4);
  assert.deepEqual(c.nextJobs("s1", 5, NOW + MIN), ["pl1", "nx2", "nx1", "in1", "pf1"]);
});

test("nextJobs urgentOnly skips interest and prefetch", () => {
  const c = open();
  c.enqueue(["pf1"], "prefetch", NOW);
  c.enqueue(["in1"], "interest", NOW);
  c.enqueue(["nx1"], "next", NOW);
  assert.deepEqual(c.nextJobs("s1", 5, NOW + MIN, { urgentOnly: true }), ["nx1"]);
});

test("enqueue moves a waiting song up, never down", () => {
  const c = open();
  assert.equal(c.enqueue(["a", "b"], "prefetch", NOW), 2);
  assert.equal(c.enqueue(["a"], "next", NOW + 1), 1); // up
  assert.equal(c.enqueue(["a"], "prefetch", NOW + 2), 0); // not down
  assert.deepEqual(c.nextJobs("s1", 1, NOW + MIN, { urgentOnly: true }), ["a"]);
});

test("shared lyrics: first find kept, a pick replaces it, wrong ones never come back", () => {
  const c = open();
  const auto = { source: "LRCLIB", sync: "line", score: 0.9, lines: [{ t: 1000, text: "hello" }] };
  const other = { source: "KuGou", sync: "line", lines: [{ t: 900, text: "something else" }] };
  assert.equal(c.lyricsGet("vid00000001"), null);
  assert.equal(c.lyricsPut("vid00000001", auto, {}, NOW), true);
  assert.deepEqual(c.lyricsGet("vid00000001").lyrics, auto);
  // Another automatic find doesn't replace it; a listener's pick does.
  assert.equal(c.lyricsPut("vid00000001", other, {}, NOW), false);
  assert.equal(c.lyricsPut("vid00000001", other, { picked: true }, NOW), true);
  assert.equal(c.lyricsGet("vid00000001").picked, true);
  // Reported wrong: gone, and the same lyrics are refused even as a pick.
  c.lyricsReject("vid00000001", NOW);
  assert.equal(c.lyricsGet("vid00000001").lyrics, null);
  assert.equal(c.lyricsPut("vid00000001", { ...other, lines: [{ t: 5, text: "something else" }] }, { picked: true }), false);
  assert.equal(c.lyricsPut("vid00000001", auto, {}, NOW), true);
  assert.deepEqual(c.lyricsStats(), { songs: 1, picked: 0 });
  // Rejecting lyrics that aren't the shared copy keeps the shared copy.
  c.lyricsReject("vid00000001", other, NOW);
  assert.deepEqual(c.lyricsGet("vid00000001").lyrics, auto);
  // A rejection before anyone shared is remembered.
  c.lyricsReject("vid00000003", auto, NOW);
  assert.equal(c.lyricsPut("vid00000003", auto, {}, NOW), false);
});

test("shared lyrics: junk is refused", () => {
  const c = open();
  for (const bad of [null, [], { source: "x", sync: "line", lines: [] }, { source: "<b>", sync: "line", lines: [{}] },
    { source: "A", sync: "fast", lines: [{}] }, { source: "A", sync: "none", lines: ["text"] },
    { source: "A", sync: "none", lines: [{ text: "x".repeat(500_000) }] }]) {
    assert.equal(c.lyricsPut("vid00000002", bad), false);
  }
  assert.equal(c.lyricsGet("vid00000002"), null);
});

test("archivedIds: only stored songs, junk and repeats ignored", () => {
  const c = open();
  c.stored("vid00000001", { msgId: 5 }, NOW);
  c.claim("vid00000002", "s1", NOW); // still downloading
  assert.deepEqual(c.archivedIds(["vid00000001", "vid00000002", "vid00000003", "vid00000001", "bad"]), ["vid00000001"]);
  assert.deepEqual(c.archivedIds([]), []);
  c.close();
});

test("crawl jobs wait behind everything else, most popular first, never urgent", () => {
  const c = open();
  c.enqueue(["crawllow000", "crawlhigh00"], "crawl", NOW, new Map([["crawllow000", 100], ["crawlhigh00", 600]]));
  c.enqueue(["prefetch000"], "prefetch", NOW);
  assert.deepEqual(c.nextJobs("s1", 1, NOW, { urgentOnly: true }), [], "crawl is never urgent");
  assert.deepEqual(c.nextJobs("s1", 3, NOW), ["prefetch000", "crawlhigh00", "crawllow000"]);
  // Asked for again with a real reason, a crawl song moves up.
  c.enqueue(["crawlagain0"], "crawl", NOW, new Map([["crawlagain0", 900]]));
  assert.equal(c.enqueue(["crawlagain0"], "interest", NOW + 1), 1);
  assert.equal(c.db.prepare("SELECT reason FROM jobs WHERE video_id='crawlagain0'").get().reason, "interest");
});

test("topPlayedArtists counts plays per artist across chunks, ignoring old plays", async () => {
  const c = open();
  const play = c.db.prepare("INSERT INTO plays(video_id,at,server,source,uid,ctx) VALUES(?,?,?,?,?,?)");
  const link = c.db.prepare("INSERT INTO song_artists(video_id,artist_id,position) VALUES(?,?,0)");
  for (const [id, artist] of [["s1", "A"], ["s2", "A"], ["s3", "B"], ["s4", "C"]]) link.run(id, artist);
  link.run("s3", "A"); // a duet counts for both artists
  for (const id of ["s1", "s1", "s2", "s3", "s3", "s3", "s4"]) play.run(id, NOW, "home", "disk", null, "");
  for (let i = 0; i < 5; i++) play.run("s4", NOW - 30 * DAY, "home", "disk", null, ""); // too old
  const top = await c.topPlayedArtists(NOW - 14 * DAY, { chunk: 2, pauseMs: 0 });
  assert.deepEqual(top.map((r) => [r.id, r.n]), [["A", 6], ["B", 3]]);
});

test("artists a server's country refuses stop going to that server after two refusals", () => {
  const c = open();
  c.enqueue(["p1", "p2", "p3", "q1"], "prefetch", NOW);
  const link = c.db.prepare("INSERT INTO song_artists(video_id,artist_id,position) VALUES(?,?,0)");
  for (const id of ["p1", "p2", "p3", "q1"]) link.run(id, id[0] === "p" ? "persian" : "other");
  c.failed("p1", "germany", "Video unavailable", { blocked: true, refused: true }, NOW);
  c.failed("p2", "germany", "Video unavailable", { blocked: true, refused: true }, NOW);
  const picked = c.nextJobs("germany", 5, NOW + 1);
  assert.deepEqual(picked, ["q1"]);
  assert.deepEqual(c.nextJobs("home", 5, NOW + 2).sort(), ["p3"]);
});

test("a refused artist is forgotten after a day even with no new refusals", () => {
  const c = open();
  c.enqueue(["p1", "p2", "p3"], "prefetch", NOW);
  const link = c.db.prepare("INSERT INTO song_artists(video_id,artist_id,position) VALUES(?,?,0)");
  for (const id of ["p1", "p2", "p3"]) link.run(id, "persian");
  c.failed("p1", "germany", "Video unavailable", { blocked: true, refused: true }, NOW);
  c.failed("p2", "germany", "Video unavailable", { blocked: true, refused: true }, NOW);
  assert.deepEqual(c.nextJobs("germany", 5, NOW + 1), []);
  assert.deepEqual(c.nextJobs("germany", 5, NOW + 25 * 3600_000).sort(), ["p1", "p2", "p3"]);
});

test("storedSince lists stored songs after a time, oldest first", () => {
  const c = open();
  for (const [id, at] of [["a1", NOW], ["a2", NOW + 2], ["a3", NOW + 1]]) {
    c.claim(id, "s1", at);
    c.stored(id, { msgId: at - NOW + 10, size: 5 }, at);
  }
  assert.deepEqual(c.storedSince(NOW).map((s) => s.id), ["a3", "a2"]);
  assert.deepEqual(c.storedSince(0)[0], { id: "a1", msgId: 10, size: 5, at: NOW });
});

test("backup check starts after songs already copied, and still sees new ones", () => {
  const c = open();
  for (const [id, at] of [["b1", NOW], ["b2", NOW + 1]]) {
    c.claim(id, "s1", at);
    c.stored(id, { msgId: 5, size: 1 }, at);
  }
  assert.deepEqual(c.needsBackupIn("ch", 5, NOW + 10).map((x) => x.videoId), ["b1", "b2"]);
  c.markBackupIn("song", "b1", "ch", 1);
  c.markBackupIn("song", "b2", "ch", 2);
  assert.deepEqual(c.needsBackupIn("ch", 5, NOW + 20), []);
  c.claim("b3", "s1", NOW + 30);
  c.stored("b3", { msgId: 6, size: 1 }, NOW + 30);
  assert.deepEqual(c.needsBackupIn("ch", 5, NOW + 40).map((x) => x.videoId), ["b3"]);
});

test("needsBaleBackup skips oversized songs and stores file_id", () => {
  const c = open();
  c.claim("s", "s1", NOW);
  c.stored("s", { msgId: 1, size: 1000 }, NOW);
  c.claim("big", "s1", NOW + 1);
  c.stored("big", { msgId: 2, size: 30 * 1024 * 1024 }, NOW + 1);
  const ch = "bale:1";
  assert.deepEqual(c.needsBaleBackup(ch, 5, 20 * 1024 * 1024, NOW + 10).map((x) => x.videoId), ["s"]);
  c.markBackupIn("song", "s", ch, 9, NOW + 11, { fileId: "fid-s", size: 1000 });
  assert.equal(c.baleCopy("s", ch).fileId, "fid-s");
  assert.deepEqual(c.needsBaleBackup(ch, 5, 20 * 1024 * 1024, NOW + 20), []);
});

test("analysis lease stops rescanning when nothing is new, until a song is stored", () => {
  const c = open();
  c.claim("n1", "s1", NOW);
  c.stored("n1", { msgId: 5, size: 1 }, NOW);
  assert.deepEqual(c.leaseAnalysis("an", 1, NOW).map((x) => x.videoId), ["n1"]);
  assert.deepEqual(c.leaseAnalysis("an", 1, NOW + 1), []);
  c.claim("n2", "s1", NOW + 2);
  c.stored("n2", { msgId: 6, size: 1 }, NOW + 2);
  assert.deepEqual(c.leaseAnalysis("an", 1, NOW + 3).map((x) => x.videoId), ["n2"]);
});

test("baleStats: copied vs songs that fit Bale's cap, bytes, last 24 h", () => {
  const c = new Catalog(tmp());
  const NOW2 = Date.UTC(2026, 10, 29, 12);
  c.stored("aaaaaaaaaa1", { title: "a", msgId: 1, size: 5_000_000 }, NOW2);
  c.stored("aaaaaaaaaa2", { title: "b", msgId: 2, size: 8_000_000 }, NOW2);
  c.stored("aaaaaaaaaa3", { title: "c", msgId: 3, size: 30_000_000 }, NOW2);
  c.markBackupIn("song", "aaaaaaaaaa1", "777", 11, NOW2 - 3600_000, { fileId: "file-1", size: 5_000_000 });
  c.markBackupIn("song", "aaaaaaaaaa2", "999", 12, NOW2 - 3600_000, { fileId: "file-2", size: 8_000_000 });
  const b = c.baleStats("777", 20 * 1024 * 1024, NOW2);
  assert.equal(b.copied, 1);
  assert.equal(b.bytes, 5_000_000);
  assert.equal(b.last24h, 1);
  assert.equal(b.eligible, 2);
  assert.equal(b.tooBig, 1);
  c.close();
});

test("baleBacklog: whole archive oldest first, cursor passes over a failing song", () => {
  const c = new Catalog(tmp());
  const T = Date.UTC(2026, 0, 1);
  c.stored("bbbbbbbbbb1", { title: "1", msgId: 1, size: 1_000_000 }, T);
  c.stored("bbbbbbbbbb2", { title: "2", msgId: 2, size: 1_000_000 }, T + 1000);
  c.stored("bbbbbbbbbb3", { title: "3", msgId: 3, size: 50_000_000 }, T + 2000); // too big
  c.stored("bbbbbbbbbb4", { title: "4", msgId: 4, size: 1_000_000 }, T + 3000);
  c.markBackupIn("song", "bbbbbbbbbb2", "bale:1", 9, T + 5000, { fileId: "f", size: 1 });
  const first = c.baleBacklog("bale:1", 1, 20 * 1024 * 1024, null);
  assert.deepEqual(first.map((x) => x.videoId), ["bbbbbbbbbb1"], "a year-old song is in the walk too");
  // bbbbbbbbbb1 failed (not copied): the walk goes on after it.
  const rest = c.baleBacklog("bale:1", 10, 20 * 1024 * 1024, first[0].cursor);
  assert.deepEqual(rest.map((x) => x.videoId), ["bbbbbbbbbb4"], "copied and too-big songs are skipped");
  c.close();
});

test("baleBacklog: a finished walk is not repeated from the start (late songs still found)", () => {
  const c = new Catalog(tmp());
  const old = Date.now() - 5 * DAY;
  c.stored("cccccccccc1", { title: "1", msgId: 1, size: 1_000_000 }, old);
  c.markBackupIn("song", "cccccccccc1", "bale:2", 9, old, { fileId: "f", size: 1 });
  assert.deepEqual(c.baleBacklog("bale:2", 5, 20 << 20, null), []);
  // The old song would show up if the walk restarted at the beginning: un-copy it.
  c.db.exec("DELETE FROM backups");
  assert.deepEqual(c.baleBacklog("bale:2", 5, 20 << 20, null), [], "second walk starts after the first empty one");
  const now = Date.now();
  c.stored("cccccccccc2", { title: "2", msgId: 2, size: 1_000_000 }, now);
  assert.deepEqual(c.baleBacklog("bale:2", 5, 20 << 20, null).map((x) => x.videoId), ["cccccccccc2"]);
  c.close();
});

test("nextJobs: reading the queue tier by tier (jobs_queued_prio) gives the same order", () => {
  const plain = open();
  const fast = open();
  assert.equal(fast.ensureJobPrioIndex(), true);
  for (const c of [plain, fast]) {
    c.enqueue(["p1"], "prefetch", NOW);
    c.enqueue(["i1", "i2"], "interest", NOW + 1);
    c.enqueue(["i3"], "interest", NOW + 5);
    c.enqueue(["n1"], "next", NOW + 2);
    c.claim("r1", "s9", NOW + 3);
    c.failed("r1", "s9", "x", {}, NOW + 3);
    c.claim("pl", "s9", NOW + 4);
    c.failed("pl", "s9", "x", {}, NOW + 4);
    c.enqueue(["p2"], "prefetch", NOW + 6);
  }
  const t = NOW + HOUR;
  for (const lim of [2, 3, 10]) {
    assert.deepEqual(fast.nextJobs("s1", lim, t), plain.nextJobs("s1", lim, t));
  }
  // urgent only: no interest or prefetch
  for (const c of [plain, fast]) c.enqueue(["u1"], "next", NOW + 7);
  assert.deepEqual(fast.nextJobs("s1", 5, t + 1, { urgentOnly: true }), plain.nextJobs("s1", 5, t + 1, { urgentOnly: true }));
  plain.close();
  fast.close();
});

test("slow-query rewrites: archivedIds, missingMeta, track count, nextVideoMatches walk, played tiers", () => {
  const c = new Catalog(tmp());
  const T = Date.now() - HOUR;
  c.stored("dddddddddd1", { title: "A", msgId: 1, size: 1, sourceKind: "ytm_track" }, T);
  c.stored("dddddddddd2", { title: "B", msgId: 2, size: 1 }, T + 1);
  c.claim("dddddddddd3", "s1", T); // pending, not stored
  assert.deepEqual(c.archivedIds(["dddddddddd1", "dddddddddd2", "dddddddddd3", "zzzzzzzzzzz"]).sort(), ["dddddddddd1", "dddddddddd2"]);
  assert.ok(c.missingMeta(10).includes("dddddddddd2"));
  assert.ok(!c.missingMeta(10).includes("dddddddddd1"));
  assert.ok(c.artistPageStats().songs >= 0);
  // walk finds the unmatched ytm_track song without the played index
  assert.deepEqual(c.nextVideoMatches(5), c.db.prepare("SELECT video_id FROM songs WHERE source_kind='ytm_track'").all().map((r) => r.video_id));
  // played tiers appear once the background index exists
  assert.deepEqual(c.nextLastfmTracks(5).map((x) => x.videoId).includes("dddddddddd1"), true, "cursor still reaches it");
  assert.equal(c.ensureIndex("songs_played"), true);
  c.db.prepare("UPDATE songs SET plays=3 WHERE video_id='dddddddddd1'").run();
  assert.equal(c.nextLastfmTracks(1)[0].videoId, "dddddddddd1");
  assert.equal(c.nextVideoMatches(1)[0], "dddddddddd1");
  assert.equal(c.nextSpotifyTracks(1)[0].videoId, "dddddddddd1");
  assert.equal(c.ensureIndex("artists_failed"), true);
  c.close();
});

test("baleBacklogAsync: same walk on a worker thread's own connection", async () => {
  const { Worker } = await import("node:worker_threads");
  const file = tmp();
  const c = new Catalog(file);
  const T = Date.UTC(2026, 0, 1);
  c.stored("dddddddddd1", { title: "1", msgId: 1, size: 1_000_000 }, T);
  c.stored("dddddddddd2", { title: "2", msgId: 2, size: 1_000_000 }, T + 1000);
  c.markBackupIn("song", "dddddddddd1", "bale:9", 9, T + 5000, { fileId: "f", size: 1 });
  let used = 0;
  const runQuery = (f, sql, args) => new Promise((resolve, reject) => {
    used++;
    const w = new Worker(new URL("../src/heavy_query_worker.js", import.meta.url), { workerData: { file: f, sql, args } });
    w.once("message", (m) => (m.ok ? resolve(m.rows) : reject(new Error(m.error))));
    w.once("error", reject);
  });
  const rows = await c.baleBacklogAsync("bale:9", 5, 20 << 20, null, runQuery);
  assert.equal(used, 1);
  assert.deepEqual(rows.map((x) => x.videoId), ["dddddddddd2"]);
  assert.deepEqual(rows, c.baleBacklog("bale:9", 5, 20 << 20, null), "same rows and cursors as the in-thread walk");
  c.close();
});
