import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PublicPlaylists } from "../src/public_playlists.js";
import { PlatformPlaylists, matchKey } from "../src/platform_playlists.js";

const clean = (t) => (t && t.id && t.u ? { id: t.id, t: t.t || "?", a: t.a || "", u: t.u, art: t.art, d: t.d } : null);
const store = () => new PublicPlaylists({ file: join(mkdtempSync(join(tmpdir(), "pp-")), "p.db"), cleanTrack: clean });
const yt = (n) => Array.from({ length: n }, (_, i) => ({ id: `yt_${String(i).padStart(11, "v")}`, t: `Song ${i}`, a: "A", u: `https://www.youtube.com/watch?v=${String(i).padStart(11, "v")}` }));

test("store: platform playlists keep their id on refresh, need enough songs, filter and rank after listeners", () => {
  const s = store();
  const listener = s.publish({ owner: "u1", ownerName: "mahan", name: "Mine", tag: "chill", tracks: yt(3) }, 1000);
  assert.equal(s.upsertPlatform({ source: "youtube", ref: "yt:A", ownerName: "YouTube Music", name: "Few", tag: "chill", tracks: yt(5) }, { min: 8 }), null);
  const a = s.upsertPlatform({ source: "youtube", ref: "yt:A", ownerName: "YouTube Music", name: "Chill Hits", tag: "chill", tracks: yt(60) }, {}, 2000);
  const again = s.upsertPlatform({ source: "youtube", ref: "yt:A", ownerName: "YouTube Music", name: "Chill Hits 2", tag: "nonsense", tracks: yt(30) }, {}, 3000);
  assert.equal(a, again);
  const got = s.get(a);
  assert.equal(got.name, "Chill Hits 2");
  assert.equal(got.tag, "other"); // unknown tags fall back
  assert.equal(got.count, 30);
  assert.equal(got.source, "youtube");
  assert.equal(got.owner, "YouTube Music");
  // Popular: nobody played anything yet, so the listener's playlist leads.
  assert.deepEqual(s.list({}, 4000).map((p) => p.id), [listener, a]);
  assert.deepEqual(s.list({ from: "listeners" }).map((p) => p.id), [listener]);
  assert.deepEqual(s.list({ from: "platforms" }).map((p) => p.id), [a]);
  assert.equal(s.list({}).find((p) => p.id === listener).source, undefined);
  assert.deepEqual(s.platformCounts(), { youtube: 1 });
});

test("store: platform playlists no longer listed for 3 weeks go; listeners' stay", () => {
  const s = store(), DAY = 864e5;
  const mine = s.publish({ owner: "u1", ownerName: "m", name: "Mine", tag: "sad", tracks: yt(3) }, 0);
  s.upsertPlatform({ source: "deezer", ref: "dz:1", ownerName: "Deezer", name: "Old", tag: "sad", tracks: yt(10) }, {}, 0);
  s.upsertPlatform({ source: "deezer", ref: "dz:2", ownerName: "Deezer", name: "Kept", tag: "sad", tracks: yt(10) }, {}, 0);
  s.platformSeen("dz:2", 20 * DAY);
  assert.equal(s.prunePlatform(21, 22 * DAY), 1);
  assert.deepEqual(s.list({}).map((p) => p.name).sort(), ["Kept", "Mine"]);
  assert.ok(s.get(mine));
});

test("store: song matches are remembered, misses too, until they expire", () => {
  const s = store();
  assert.equal(s.matchGet("a|b", 1000, 0), undefined);
  s.matchSet("a|b", { videoId: "xxxxxxxxxxx", title: "B", artist: "A", d: 200 }, 0);
  s.matchSet("c|d", null, 0);
  assert.deepEqual(s.matchGet("a|b", 1000, 500), { videoId: "xxxxxxxxxxx", title: "B", artist: "A", d: 200 });
  assert.equal(s.matchGet("c|d", 1000, 500), null);
  assert.equal(s.matchGet("a|b", 1000, 2000), undefined);
});

const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
const quiet = { log() {}, warn() {} };

test("job: Deezer songs matched once (remembered), YouTube playlists read directly, weekly refresh", async () => {
  const s = store();
  let searches = 0, listed = 0, t = 1_000_000;
  const deezerTracks = Array.from({ length: 10 }, (_, i) => ({ title: `Song ${i}`, artist: { name: "Artist" }, duration: 200 }));
  const fetchImpl = async (url) => {
    if (url.includes("music.youtube.com/youtubei")) return json({}); // nothing discovered there
    if (url.includes("api.deezer.com/playlist/77")) return json({ title: "Deezer Hits", tracks: { data: deezerTracks } });
    return json({ data: [] });
  };
  const searchYtm = async (q) => {
    searches++;
    const n = /Song (\d+)/.exec(q)?.[1];
    return n === "9" ? [] : [{ id: `${n}`.padStart(11, "z"), title: `Song ${n}`, channel: "Artist", duration: 200 }];
  };
  const listEntries = async () => {
    listed++;
    return { title: "YT Mix", results: Array.from({ length: 12 }, (_, i) => ({ id: `${i}`.padStart(11, "y"), title: `T${i}`, channel: "Band - Topic", duration: 180 })) };
  };
  const job = new PlatformPlaylists({ store: s, catalog: null, searchYtm, listEntries, fetchImpl, sleep: async () => {}, now: () => t, log: quiet });
  job.discover = async () => [
    { source: "deezer", kind: "deezer", ref: "dz:77", id: "77", name: "", tags: ["mood:party"], description: "Charts · from Deezer" },
    { source: "youtube", kind: "yt", ref: "yt:RDX", id: "RDX", name: "Chill Mix", tags: ["mood:chill"], description: "Chill · from YouTube Music" },
  ];
  const r1 = await job.run();
  assert.equal(r1.filled, 2);
  const [dzList] = s.list({ from: "platforms", tag: "party" });
  assert.equal(dzList.name, "Deezer Hits");
  assert.equal(dzList.count, 9); // the song with no match is left out
  const ytList = s.get(s.list({ from: "platforms", tag: "chill" })[0].id);
  assert.equal(ytList.tracks[0].a, "Band");
  assert.equal(ytList.tracks[0].u, "https://www.youtube.com/watch?v=yyyyyyyyyy0");
  const firstSearches = searches;
  assert.ok(firstSearches >= 10);
  // A day later nothing is refreshed; after a week it is, without searching again.
  t += 864e5;
  assert.equal((await job.run()).skipped, 2);
  t += 7 * 864e5;
  assert.equal((await job.run()).filled, 2);
  assert.equal(searches, firstSearches);
  assert.equal(listed, 2);
  assert.equal(matchKey(" Artist", "Song 1 "), "artist|song 1");
});
