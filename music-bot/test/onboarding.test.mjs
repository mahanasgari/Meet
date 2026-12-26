import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ArtistFaces, boardArtists, boardItems, relatedWithin } from "../src/onboarding.js";
import { parseArtistPage } from "../src/artist_crawl.js";

function db() {
  const d = new DatabaseSync(":memory:");
  d.exec(`CREATE TABLE artists (id TEXT, name TEXT, subscribers INT);
          CREATE TABLE persian_artists (artist_id TEXT, why TEXT, found_at INT);
          CREATE TABLE lastfm_artists (artist_id TEXT, listeners INT);
          CREATE TABLE artist_related (artist_id TEXT, related_id TEXT, rank INT, seen_at INT);`);
  const a = (id, name, subs, why = null, lf = 0) => {
    d.prepare("INSERT INTO artists VALUES (?,?,?)").run(id, name, subs);
    if (why) d.prepare("INSERT INTO persian_artists VALUES (?,?,0)").run(id, why);
    if (lf) d.prepare("INSERT INTO lastfm_artists VALUES (?,?)").run(id, lf);
  };
  a("ebi", "Ebi", 500, "seed");
  a("ebi2", "Ebi", 400, "seed"); // a second channel: one per name
  a("goog", "Googoosh", 900, "seed");
  a("chan", "Persian Media Group", 9000, "titles");
  a("ts", "Taylor Swift", 100, null, 5_000_000);
  a("kids", "CoComelon", 9_999_999, null, 9_000_000);
  a("ed", "Ed Sheeran", 100, null, 4_000_000);
  d.prepare("INSERT INTO artist_related VALUES ('ebi','goog',1,0),('ebi','chan',2,0),('ts','ed',1,0)").run();
  return d;
}

test("Persian board: hand-picked artists, biggest first, one per name", () => {
  assert.deepEqual(boardArtists(db(), "fa").map((a) => a.id), ["goog", "ebi"]);
});

test("world board: most Last.fm listeners, no kids' channels, no Persian artists", () => {
  assert.deepEqual(boardArtists(db(), "world").map((a) => a.name), ["Taylor Swift", "Ed Sheeran"]);
});

test("related artists only from the same board", () => {
  const d = db();
  assert.deepEqual(relatedWithin(d, boardArtists(d, "fa")), { ebi: ["goog"] });
});

test("photos are read once, kept, and listed first", async () => {
  const d = db();
  const asked = [];
  const faces = new ArtistFaces({
    file: null,
    gapMs: 0,
    transport: async (_p, body) => {
      asked.push(body.browseId);
      return { header: { musicImmersiveHeaderRenderer: { title: { runs: [{ text: "X" }] }, thumbnail: { musicThumbnailRenderer: { thumbnail: { thumbnails: [{ url: "small" }, { url: `big-${body.browseId}` }] } } } } } };
    },
  });
  let { items, missing } = boardItems(d, faces, "fa");
  assert.deepEqual(missing.sort(), ["ebi", "goog"]);
  assert.equal(await faces.fill(["ebi"]), true);
  await faces.fill(["ebi"]);
  assert.deepEqual(asked, ["ebi"]);
  ({ items } = boardItems(d, faces, "fa"));
  assert.deepEqual(items[0], { id: "ebi", name: "Ebi", thumb: "big-ebi", related: ["goog"] });
});

test("artist page photo is parsed", () => {
  const p = parseArtistPage({ header: { musicVisualHeaderRenderer: { title: { runs: [{ text: "A" }] }, foregroundThumbnail: { musicThumbnailRenderer: { thumbnail: { thumbnails: [{ url: "u1" }] } } } } } });
  assert.equal(p.thumb, "u1");
});

test("photos for a row: read together, once, slow ones next time", async () => {
  const id = (n) => `UC${String(n).padStart(22, "0")}`;
  const asked = [];
  let slow;
  const faces = new ArtistFaces({
    file: null,
    log: {},
    transport: async (_p, { browseId }) => {
      asked.push(browseId);
      if (browseId === id(2)) await new Promise((r) => (slow = r));
      if (browseId === id(3)) throw new Error("down");
      return { header: { musicImmersiveHeaderRenderer: { thumbnail: { musicThumbnailRenderer: { thumbnail: { thumbnails: [{ url: `p-${browseId}` }] } } } } } };
    },
  });
  const ids = [id(1), id(2), id(3), id(1), "../x", ""];
  assert.deepEqual(await faces.want(ids, { waitMs: 50 }), { [id(1)]: `p-${id(1)}` });
  slow();
  const again = await faces.want(ids, { waitMs: 50 });
  assert.equal(again[id(2)], `p-${id(2)}`);
  assert.deepEqual(asked, [id(1), id(2), id(3), id(3)]);
});
