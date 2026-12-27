import { strict as assert } from "node:assert";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Catalog } from "../src/catalog.js";
import { ChangeFeed, syncPosition } from "../src/catalog_sync.js";
import { catalogRowIds } from "../src/catalog_counts.js";
import { createStorePush, retryMs } from "../src/store_push.js";
import { changesetHeader, createStore } from "../../deploy/catalog-store/mp-catalog-store.mjs";

const NOW = Date.UTC(2026, 11, 17, 12);
const KEY = "test-key";
const quiet = { log() {}, error() {} };
const dir = () => mkdtempSync(join(tmpdir(), "spush-"));

async function setup(changeHome = null) {
  const d = dir();
  const c = new Catalog(join(d, "home.db"));
  // Germany's schema moved on after the store was seeded (before the feed
  // starts, as a deploy's migration would be).
  changeHome?.(c.db);
  const feed = new ChangeFeed({ db: c.db, outFile: join(d, "home-out.db"), origin: "home" });
  // The store's copy starts as its own Catalog (same schema), as a seed would give.
  new Catalog(join(d, "full.db")).db.close();
  const store = createStore({ dbFile: join(d, "full.db"), key: KEY, log: quiet });
  await new Promise((r) => store.server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${store.server.address().port}`;
  return { d, c, feed, store, url };
}
const song = (c, feed, id, at = NOW) => {
  c.stored(id, { msgId: 1, title: `t ${id}`, artist: "a" }, at);
  feed.flush(at);
};
const push = (feed, url, extra = {}) => createStorePush({ feed, url, key: KEY, intervalMs: 3_600_000, log: quiet, now: () => NOW + 5000, ...extra });

test("changes reach the store, replays are harmless, a restart resumes", async () => {
  const { c, feed, store, url, d } = await setup();
  try {
    for (let i = 0; i < 5; i++) song(c, feed, `song000000${i}`);
    const p = push(feed, url);
    await p.tick();
    assert.equal(p.status().lastError, null);
    assert.equal(p.status().position, feed.lastSeq());
    assert.equal(syncPosition(store.db, "home"), feed.lastSeq());
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM songs").get().n, 5);
    assert.equal(p.status().pendingRows, 0);
    assert.equal(p.status().lagSeconds, 0);
    // New changes: a fresh pusher (restart) starts from the store's answer.
    song(c, feed, "song0000009");
    const p2 = push(feed, url);
    await p2.tick();
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM songs").get().n, 6);
    // Replay of rows the store has: position unchanged, no error.
    const rows = feed.read(0, { maxBytes: 1e9 });
    assert.equal(store.applyBatch("home", rows).applied, 0);
    assert.equal(syncPosition(store.db, "home"), feed.lastSeq());
    // Same fingerprint on both sides.
    assert.deepEqual(catalogRowIds(c.db).tables.songs, catalogRowIds(store.db).tables.songs);
    p.stop();
    p2.stop();
  } finally {
    store.close();
  }
});

test("batches are split by size and all arrive in order", async () => {
  const { c, feed, store, url } = await setup();
  try {
    for (let i = 0; i < 30; i++) song(c, feed, `song00000${String(i).padStart(2, "0")}`);
    const p = push(feed, url, { maxBatchBytes: 1 }); // forces one row per batch
    await p.tick();
    assert.equal(p.status().sent.batches, feed.lastSeq());
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM songs").get().n, 30);
    p.stop();
  } finally {
    store.close();
  }
});

test("a gap is refused by the store and reported, nothing applied", async () => {
  const { c, feed, store, url } = await setup();
  try {
    song(c, feed, "song0000001");
    song(c, feed, "song0000002");
    const rows = feed.read(0, { maxBytes: 1e9 });
    assert.throws(() => store.applyBatch("home", rows.slice(1)), /gap/);
    assert.equal(syncPosition(store.db, "home"), 0);
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM songs").get().n, 0);
    // The key is required.
    const r = await fetch(`${url}/position?origin=home`);
    assert.equal(r.status, 401);
  } finally {
    store.close();
  }
});

test("a failed batch rolls back as a whole (position and rows together)", async () => {
  const { c, feed, store } = await setup();
  try {
    song(c, feed, "song0000001");
    song(c, feed, "song0000002");
    const rows = feed.read(0, { maxBytes: 1e9 });
    rows[1] = { ...rows[1], data: new Uint8Array([1, 2, 3]) }; // corrupt changeset
    assert.throws(() => store.applyBatch("home", rows));
    assert.equal(syncPosition(store.db, "home"), 0);
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM songs").get().n, 0);
    assert.equal(store.applyBatch("home", feed.read(0, { maxBytes: 1e9 })).applied, rows.length);
  } finally {
    store.close();
  }
});

test("link errors: status shows the error, retry waits, then it resumes", async () => {
  const { c, feed, store, url } = await setup();
  try {
    song(c, feed, "song0000001");
    let t = NOW;
    let down = true;
    const flaky = (u, o) => (down ? Promise.reject(new Error("fetch failed")) : fetch(u, o));
    const p = createStorePush({ feed, url, key: KEY, fetchImpl: flaky, intervalMs: 3_600_000, log: quiet, now: () => t });
    await p.tick();
    assert.match(p.status().lastError, /fetch failed/);
    assert.equal(p.status().fails, 1);
    await p.tick();
    assert.equal(p.status().fails, 2);
    down = false;
    await p.tick(); // inside the retry wait: nothing happens
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM songs").get().n, 0);
    t += retryMs(2) + 1;
    await p.tick();
    assert.equal(p.status().lastError, null);
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM songs").get().n, 1);
    p.stop();
  } finally {
    store.close();
  }
});

test("rows applied from another server are relayed under their own origin", async () => {
  const { c, feed, store, url, d } = await setup();
  try {
    // A second server writes; Germany applies its rows (not in Germany's outbox) and relays them.
    const w = new Catalog(join(d, "w.db"));
    const wf = new ChangeFeed({ db: w.db, outFile: join(d, "w-out.db"), origin: "turkey" });
    song(w, wf, "song0000007");
    const rows = wf.read(0, { maxBytes: 1e9 });
    feed.apply("turkey", rows);
    const p = push(feed, url, { relayFile: join(d, "relay.db") });
    p.relay("turkey", rows);
    await p.tick();
    assert.equal(p.status().lastError, null);
    assert.equal(syncPosition(store.db, "turkey"), rows.at(-1).seq);
    assert.ok(store.db.prepare("SELECT 1 FROM songs WHERE video_id='song0000007'").get() || store.db.prepare("SELECT COUNT(*) n FROM songs").get().n === 1);
    p.stop();
  } finally {
    store.close();
  }
});

test("store too far behind the outbox is reported, not skipped", async () => {
  const { c, feed, store, url } = await setup();
  try {
    song(c, feed, "song0000001", NOW - 10 * 864e5);
    song(c, feed, "song0000002", NOW);
    feed.keepMs = 864e5;
    feed.prune(NOW);
    const p = push(feed, url);
    await p.tick();
    assert.match(p.status().lastError, /too_far_behind/);
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM songs").get().n, 0);
    p.stop();
  } finally {
    store.close();
  }
});

test("changeset header: column count and table of a real changeset", async () => {
  const { c, feed, store } = await setup();
  try {
    song(c, feed, "song0000001");
    const row = feed.read(0, { maxBytes: 1e9 }).find((r) => r.tbl === "songs");
    const cols = c.db.prepare("SELECT COUNT(*) n FROM pragma_table_info('songs')").get().n;
    assert.deepEqual(changesetHeader(row.data), { columns: cols, table: "songs" });
    assert.equal(changesetHeader(new Uint8Array(0)), null);
  } finally {
    store.close();
  }
});

test("a change with a different column count is refused, not silently dropped", async () => {
  const { c, feed, store, url } = await setup((db) => db.exec("ALTER TABLE songs ADD COLUMN tg_chan_test TEXT"));
  try {
    song(c, feed, "song0000001");
    const p = push(feed, url);
    await p.tick();
    assert.match(p.status().lastError, /apply HTTP 409 .*schema: songs has \d+ columns here, the change \d+/);
    assert.equal(syncPosition(store.db, "home"), 0); // position did not move on
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM songs").get().n, 0);
    p.stop();
  } finally {
    store.close();
  }
});

test("a change for a table the store lacks is refused", async () => {
  const { c, feed, store } = await setup((db) => db.exec("CREATE TABLE new_things (id TEXT PRIMARY KEY, v TEXT)"));
  try {
    c.db.prepare("INSERT INTO new_things VALUES ('a', 'b')").run();
    feed.flush(NOW);
    const rows = feed.read(0, { maxBytes: 1e9 });
    assert.ok(rows.some((r) => r.tbl === "new_things"));
    assert.throws(() => store.applyBatch("home", rows), /schema: table new_things missing here/);
    assert.equal(syncPosition(store.db, "home"), 0);
  } finally {
    store.close();
  }
});

test("progress is recorded when the store's position moves, even if the round then fails", async () => {
  const { c, feed, store, url } = await setup();
  try {
    song(c, feed, "song0000001");
    let calls = 0;
    // First POST goes through, then the link dies.
    const flaky = (u, o) => (o?.method === "POST" && calls++ > 0 ? Promise.reject(new Error("fetch failed")) : fetch(u, o));
    const p = push(feed, url, { fetchImpl: flaky, maxBatchBytes: 64 });
    for (let i = 2; i < 6; i++) song(c, feed, `song000000${i}`);
    await p.tick();
    assert.match(p.status().lastError, /fetch failed/);
    assert.equal(p.status().lastOkAt, null);
    assert.equal(p.status().lastProgressAt, NOW + 5000);
    p.stop();
  } finally {
    store.close();
  }
});

test("longFetch: no 5-minute header limit of its own; the caller's signal still cuts it", async () => {
  const { longFetch } = await import("../src/store_push.js");
  const { createServer } = await import("node:http");
  let hold = 300;
  const srv = createServer((req, res) => {
    const parts = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => setTimeout(() => res.end(JSON.stringify({ got: Buffer.concat(parts).length, method: req.method })), hold));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}/apply`;
  try {
    const r = await longFetch(url, { method: "POST", body: new Uint8Array([1, 2, 3]), signal: AbortSignal.timeout(5000) });
    assert.equal(r.ok, true);
    assert.deepEqual(await r.json(), { got: 3, method: "POST" });
    hold = 2000;
    await assert.rejects(longFetch(url, { signal: AbortSignal.timeout(200) }), /abort|timeout/i);
  } finally {
    srv.close();
  }
});

test("a peer on an older table layout neither blocks the relay nor other peers", async () => {
  const { feed, store, url, d } = await setup();
  try {
    // Turkey still on old code: its songs table has one column less.
    const old = new Catalog(join(d, "old.db"));
    old.db.exec("ALTER TABLE songs DROP COLUMN tg_chan");
    const of = new ChangeFeed({ db: old.db, outFile: join(d, "old-out.db"), origin: "turkey" });
    old.db.prepare("INSERT INTO songs(video_id, status, title, artist, stored_at) VALUES('song0000001','stored','t','a',?)").run(NOW);
    of.flush(NOW);
    // The US is up to date.
    const us = new Catalog(join(d, "us.db"));
    const uf = new ChangeFeed({ db: us.db, outFile: join(d, "us-out.db"), origin: "united-states" });
    song(us, uf, "song0000002");
    const p = push(feed, url, { relayFile: join(d, "relay.db") });
    p.relay("turkey", of.read(0, { maxBytes: 1e9 }));
    p.relay("united-states", uf.read(0, { maxBytes: 1e9 }));
    await p.tick();
    const s = p.status();
    assert.equal(s.lastError, null);
    assert.deepEqual(s.relayErrors, {});
    // Both positions moved; Turkey's old-layout song is applied (missing column = its default), as at home.
    assert.equal(syncPosition(store.db, "turkey"), of.lastSeq());
    assert.equal(syncPosition(store.db, "united-states"), uf.lastSeq());
    assert.ok(store.db.prepare("SELECT 1 FROM songs WHERE video_id='song0000002'").get());
    assert.equal(store.db.prepare("SELECT tg_chan FROM songs WHERE video_id='song0000001'").get().tg_chan, null);
    p.stop();
  } finally {
    store.close();
  }
});

test("one stuck relayed origin is reported apart; the others still go through", async () => {
  const { feed, store, url, d } = await setup();
  try {
    const t = new Catalog(join(d, "t.db"));
    const tf = new ChangeFeed({ db: t.db, outFile: join(d, "t-out.db"), origin: "turkey" });
    song(t, tf, "song0000001");
    song(t, tf, "song0000003");
    const us = new Catalog(join(d, "us.db"));
    const uf = new ChangeFeed({ db: us.db, outFile: join(d, "us-out.db"), origin: "united-states" });
    song(us, uf, "song0000002");
    const p = push(feed, url, { relayFile: join(d, "relay.db") });
    // Turkey's first row never reached Germany: a gap at the store.
    p.relay("turkey", tf.read(0, { maxBytes: 1e9 }).slice(1));
    p.relay("united-states", uf.read(0, { maxBytes: 1e9 }));
    await p.tick();
    const s = p.status();
    assert.equal(s.lastError, null); // Germany's own round is fine
    assert.match(s.relayErrors.turkey.error, /gap for turkey/);
    assert.equal(syncPosition(store.db, "united-states"), uf.lastSeq());
    assert.equal(syncPosition(store.db, "turkey"), 0);
    p.stop();
  } finally {
    store.close();
  }
});

test("the store keeps its own search index like home's, also for renamed and removed tracks", async () => {
  const { c, feed, store, url } = await setup();
  try {
    const art = (title, artist) => ({ videoId: "trk00000001", title, artists: [{ id: "UCa", name: artist }] });
    c.saveArtistPage("UCa", { name: "Ali", songs: [art("Shab-e Yalda", "Ali Zand")] });
    c.saveArtistPage("UCb", { name: "B", songs: [{ videoId: "trk00000002", title: "Other", artists: [{ id: "UCb", name: "B" }] }] });
    feed.flush(NOW);
    const p = push(feed, url);
    await p.tick();
    assert.equal(p.status().lastError, null);
    const row = (db, id) => db.prepare("SELECT title, artists FROM search_fts WHERE video_id=?").get(id);
    assert.deepEqual({ ...row(store.db, "trk00000001") }, { ...row(c.db, "trk00000001") });
    assert.ok(row(store.db, "trk00000001").title);
    // A rename at home reaches the store's index.
    c.saveArtistPage("UCa", { name: "Ali", songs: [art("Yalda Night", "Ali Zand")] });
    feed.flush(NOW + 1000);
    await p.tick();
    assert.deepEqual({ ...row(store.db, "trk00000001") }, { ...row(c.db, "trk00000001") });
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM search_fts WHERE video_id='trk00000001'").get().n, 1);
    // The one-time pass leaves a current index as it is.
    while (store.search.step()) {}
    assert.deepEqual({ ...row(store.db, "trk00000001") }, { ...row(c.db, "trk00000001") });
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM search_fts").get().n, 2);
    p.stop();
  } finally {
    store.close();
  }
});
