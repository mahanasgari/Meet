import { strict as assert } from "node:assert";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Catalog } from "../src/catalog.js";
import { PersianDeepCrawler, findContinuation } from "../src/persian_deep.js";
import { PERSIAN_WEIGHT } from "../src/persian.js";

const NOW = Date.UTC(2026, 11, 11, 12);
const open = () => new Catalog(join(mkdtempSync(join(tmpdir(), "pd-")), "catalog.db"));
const vid = (n) => `song${String(n).padStart(7, "0")}`;
const row = (id, title) => ({
  musicResponsiveListItemRenderer: {
    playlistItemData: { videoId: id },
    flexColumns: [{ musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: title }] } } }],
    fixedColumns: [{ musicResponsiveListItemFixedColumnRenderer: { text: { runs: [{ text: "3:20" }] } } }],
  },
});

// A fake YouTube Music: artist page (2 top songs, "See all", 1 album),
// a song list in two pages, the album's tracks.
function fakeYtm(calls) {
  return async (path, body) => {
    calls.push(body.browseId || `cont:${body.continuation}`);
    if (body.browseId === "UCpersianA000000000000aa") {
      return {
        header: { musicImmersiveHeaderRenderer: { title: { runs: [{ text: "Ebi" }] } } },
        contents: { singleColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { content: { sectionListRenderer: { contents: [
          { musicShelfRenderer: { title: { runs: [{ text: "Songs", navigationEndpoint: { browseEndpoint: { browseId: "VLOLAKsongs" } } }] }, contents: [row(vid(1), "A"), row(vid(2), "B")] } },
          { musicCarouselShelfRenderer: { contents: [{ musicTwoRowItemRenderer: { title: { runs: [{ text: "Album One" }] }, subtitle: { runs: [{ text: "Album • 1999" }] }, navigationEndpoint: { browseEndpoint: { browseId: "MPREb_album1" } } } }] } },
        ] } } } }] } },
      };
    }
    if (body.browseId === "VLOLAKsongs") return { contents: [row(vid(1), "A"), row(vid(3), "C")], continuations: [{ nextContinuationData: { continuation: "page2" } }] };
    if (body.continuation === "page2") return { contents: [row(vid(4), "D"), row(vid(5), "E")] };
    if (body.browseId === "MPREb_album1") return { contents: [row(vid(6), "F"), row(vid(3), "C")] };
    throw new Error(`unexpected ${JSON.stringify(body)}`);
  };
}

test("findContinuation finds both token kinds", () => {
  assert.equal(findContinuation({ a: [{ nextContinuationData: { continuation: "x" } }] }), "x");
  assert.equal(findContinuation({ b: { continuationCommand: { token: "y" } } }), "y");
  assert.equal(findContinuation({ c: 1 }), null);
});

test("a Persian artist read in full: every song page and album, queued with the Persian boost", async () => {
  const c = open();
  c.setPersianArtists([["UCpersianA000000000000aa", "seed"]], NOW);
  const calls = [];
  const deep = new PersianDeepCrawler({ catalog: c, transport: fakeYtm(calls), now: () => NOW, gapMs: 0, sleep: async () => {} });
  assert.equal(await deep.step(), true);
  assert.deepEqual(calls, ["UCpersianA000000000000aa", "VLOLAKsongs", "cont:page2", "MPREb_album1"]);
  const linked = c.db.prepare("SELECT video_id FROM song_artists WHERE artist_id=? ORDER BY video_id").all("UCpersianA000000000000aa").map((r) => r.video_id);
  assert.deepEqual(linked, [1, 2, 3, 4, 5, 6].map(vid));
  const jobs = c.db.prepare("SELECT video_id, weight FROM jobs WHERE reason='crawl'").all();
  assert.equal(jobs.length, 6);
  assert.ok(jobs.every((j) => j.weight >= PERSIAN_WEIGHT));
  assert.deepEqual(c.persianDeepStats(), { artists: 1, read: 1, songs: 6 });
  // Done: not due again until a month later.
  assert.equal(await deep.step(), false);
});

test("persianDeepNext: never read first (most subscribed first), failures again after a day", () => {
  const c = open();
  c.saveArtistPage("UCbig00000000000000000aa", { name: "Big", subscribers: 1_000_000 }, NOW);
  c.saveArtistPage("UCsmall000000000000000aa", { name: "Small", subscribers: 10 }, NOW);
  c.setPersianArtists([["UCbig00000000000000000aa", "seed"], ["UCsmall000000000000000aa", "seed"]], NOW);
  assert.equal(c.persianDeepNext(NOW), "UCbig00000000000000000aa");
  c.markPersianDeep("UCbig00000000000000000aa", { songs: 10 }, NOW);
  assert.equal(c.persianDeepNext(NOW - 1), "UCsmall000000000000000aa");
  c.markPersianDeep("UCsmall000000000000000aa", { ok: false, error: "x" }, NOW);
  assert.equal(c.persianDeepNext(NOW - 1, NOW - 1), null);
  assert.equal(c.persianDeepNext(NOW - 1, NOW + 1), "UCsmall000000000000000aa");
});
