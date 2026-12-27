import { strict as assert } from "node:assert";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Catalog } from "../src/catalog.js";
import { ChangeFeed, syncPosition } from "../src/catalog_sync.js";
import { createStorePush } from "../src/store_push.js";
import { smartSearch } from "../src/smart_search.js";
import { createStore } from "../../deploy/catalog-store/mp-catalog-store.mjs";
import { buildSlim, inSchema } from "../../deploy/catalog-store/build-slim.mjs";

const KEY = "k";
const quiet = { log() {}, error() {} };
const NOW = Date.UTC(2026, 11, 22, 12);
const listen = async (s) => {
  await new Promise((r) => s.server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${s.server.address().port}`;
};
const page = (c, n, title, artist) =>
  c.saveArtistPage(`UC${n}`, { name: artist, songs: [{ videoId: `vid${String(n).padStart(8, "0")}`, title, artists: [{ id: `UC${n}`, name: artist }] }] });

test("inSchema puts a CREATE in another schema", () => {
  assert.equal(inSchema("CREATE TABLE tracks (a)", "slim"), "CREATE TABLE slim.tracks (a)");
  assert.equal(inSchema("CREATE INDEX songs_artist ON songs(artist)", "slim"), "CREATE INDEX slim.songs_artist ON songs(artist)");
  assert.equal(inSchema("CREATE UNIQUE INDEX IF NOT EXISTS x ON t(a)", "slim"), "CREATE UNIQUE INDEX IF NOT EXISTS slim.x ON t(a)");
  assert.equal(inSchema("CREATE VIRTUAL TABLE search_fts USING fts5(a)", "slim"), "CREATE VIRTUAL TABLE slim.search_fts USING fts5(a)");
});

test("home -> full store -> forwarded -> slim copy: same search answers, skipped tables don't block", async () => {
  const d = mkdtempSync(join(tmpdir(), "slim-"));
  const home = new Catalog(join(d, "home.db"));
  const feed = new ChangeFeed({ db: home.db, outFile: join(d, "home-out.db"), origin: "home" });
  // The full store, seeded as a copy of home's (empty) catalog.
  new Catalog(join(d, "full.db")).db.close();
  let forward = null;
  const full = createStore({ dbFile: join(d, "full.db"), key: KEY, log: quiet, onApplied: (o, rows) => forward?.relay(o, rows) });
  const fullUrl = await listen(full);
  const toFull = createStorePush({ feed, url: fullUrl, key: KEY, intervalMs: 3_600_000, log: quiet, now: () => NOW });
  try {
    // Before the slim copy exists: songs, a play, an analysis, a video (a table the slim copy lacks).
    page(home, 1, "Shab-e Yalda", "Ali Zand");
    page(home, 2, "Baroon", "Sara Nik");
    home.recordPlays([{ videoId: "vid00000001", at: NOW, uid: "aaaaaaaaaaaa" }]);
    home.videoStored("vid00000001", { msgId: 5 }, NOW);
    feed.flush(NOW);
    await toFull.tick();
    assert.equal(toFull.status().lastError, null);

    // Forwarding starts, then the slim copy is built from the full one.
    const none = { origin: "store-forward", firstSeq: () => 0, lastSeq: () => 0, read: () => [] };
    full.close();
    const fullAgain = createStore({ dbFile: join(d, "full.db"), key: KEY, log: quiet, onApplied: (o, rows) => forward?.relay(o, rows) });
    const fullUrl2 = await listen(fullAgain);
    const r = buildSlim(join(d, "full.db"), join(d, "slim.db"), { log: quiet });
    assert.ok(r.tables.includes("tracks") && !r.tables.includes("videos"));
    const slim = createStore({ dbFile: join(d, "slim.db"), key: KEY, log: quiet, slim: true });
    while (slim.search.step(1000)) {}
    const slimUrl = await listen(slim);
    forward = createStorePush({ feed: none, url: slimUrl, key: KEY, relayFile: join(d, "fwd.db"), intervalMs: 3_600_000, log: quiet, now: () => NOW });
    const toFull2 = createStorePush({ feed, url: fullUrl2, key: KEY, intervalMs: 3_600_000, log: quiet, now: () => NOW });

    // After: a rename, a new song, another video row (skipped on the slim copy).
    page(home, 1, "Yalda Night", "Ali Zand");
    page(home, 3, "Baran-e Eshgh", "Sara Nik");
    home.videoStored("vid00000002", { msgId: 6 }, NOW);
    feed.flush(NOW + 1000);
    await toFull2.tick();
    assert.equal(toFull2.status().lastError, null);
    await forward.tick();
    assert.equal(forward.status().lastError, null);
    assert.deepEqual(forward.status().relayErrors, {});
    assert.equal(syncPosition(slim.db, "home"), feed.lastSeq());
    // Same answers as home for search (text, artist), on a read-only open of the slim copy.
    const ro = new Catalog(join(d, "slim.db"), { readOnly: true });
    for (const q of ["yalda", "baran", "sara nik", "shab"]) {
      assert.deepEqual(smartSearch(ro, q, 30), smartSearch(home, q, 30), q);
    }
    // Rowids kept; videos not there.
    const rid = (db) => db.prepare("SELECT rowid r FROM tracks WHERE video_id='vid00000002'").get().r;
    assert.equal(rid(ro.db), rid(home.db));
    assert.equal(ro.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='videos'").get().n, 0);
    assert.equal(ro.db.prepare("SELECT COUNT(*) n FROM plays").get().n, 1);
    ro.db.close();
    forward.stop();
    toFull2.stop();
    fullAgain.close();
    slim.close();
  } finally {
    toFull.stop();
  }
});
