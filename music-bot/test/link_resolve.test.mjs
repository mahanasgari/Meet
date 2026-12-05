import { strict as assert } from "node:assert";
import { test } from "node:test";
import { classifyLink, firstUrl, resolveLink } from "../src/link_resolve.js";

test("firstUrl: the link inside shared text", () => {
  assert.equal(firstUrl("Listen to DtMF by Bad Bunny on Spotify: https://open.spotify.com/track/3sK8?si=x."), "https://open.spotify.com/track/3sK8?si=x");
  assert.equal(firstUrl("no link"), null);
});

test("classifyLink: songs, playlists and short links per app", () => {
  assert.deepEqual(classifyLink("https://youtu.be/dQw4w9WgXcQ?t=3"), { platform: "youtube", kind: "song", id: "dQw4w9WgXcQ" });
  assert.deepEqual(classifyLink("https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RD"), { platform: "youtube", kind: "song", id: "dQw4w9WgXcQ" });
  assert.deepEqual(classifyLink("https://www.youtube.com/shorts/dQw4w9WgXcQ"), { platform: "youtube", kind: "song", id: "dQw4w9WgXcQ" });
  assert.equal(classifyLink("https://www.youtube.com/playlist?list=PL1").kind, "playlist");
  assert.deepEqual(classifyLink("https://open.spotify.com/intl-de/track/3sK8wGT43QFpWrvNQsrQya"), { platform: "spotify", kind: "song", id: "3sK8wGT43QFpWrvNQsrQya" });
  assert.equal(classifyLink("https://open.spotify.com/album/abc").kind, "playlist");
  assert.equal(classifyLink("https://spotify.link/xyz").kind, "short");
  assert.deepEqual(classifyLink("https://music.apple.com/us/album/x/1440841450?i=1440841766"), { platform: "apple", kind: "song", id: "1440841766" });
  assert.deepEqual(classifyLink("https://music.apple.com/us/song/in-da-club/1440841766"), { platform: "apple", kind: "song", id: "1440841766" });
  assert.equal(classifyLink("https://www.shazam.com/song/123/in-da-club").platform, "shazam");
  assert.deepEqual(classifyLink("https://www.deezer.com/en/track/3135556"), { platform: "deezer", kind: "song", id: "3135556" });
  assert.equal(classifyLink("https://soundcloud.com/aisake/hinas-favorite-toy").kind, "song");
  assert.equal(classifyLink("https://soundcloud.com/x/sets/y").kind, "playlist");
  assert.deepEqual(classifyLink("https://tidal.com/browse/track/1234"), { platform: "tidal", kind: "song", page: true });
  assert.equal(classifyLink("https://music.amazon.com/tracks/B07"), null);
  assert.equal(classifyLink("https://example.com/song"), null);
});

const page = (body) => ({ ok: true, status: 200, text: async () => body, headers: new Map() });
const searchYtm = async () => [
  { id: "ccccccccccc", title: "DtMF (Live)", channel: "Bad Bunny", duration: 240 },
  { id: "aaaaaaaaaaa", title: "DtMF", channel: "Bad Bunny", duration: 237 },
];

test("a Spotify song link: read from the embed page, matched to the studio video", async () => {
  const data = { props: { pageProps: { state: { data: { entity: { type: "track", name: "DtMF", artists: [{ name: "Bad Bunny" }], duration: 237117 } } } } } };
  const fetchImpl = async (u) => {
    assert.equal(u, "https://open.spotify.com/embed/track/3sK8");
    return page(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script>`);
  };
  const out = await resolveLink("Listen on Spotify: https://open.spotify.com/track/3sK8?si=1", { fetchImpl, searchYtm });
  assert.equal(out.kind, "song");
  assert.equal(out.source, "spotify");
  assert.deepEqual([out.song.title, out.song.artist, out.song.durationS], ["DtMF", "Bad Bunny", 237]);
  assert.equal(out.match.videoId, "aaaaaaaaaaa");
  assert.equal(out.match.status, "matched");
  assert.equal(out.alternatives[0].videoId, "ccccccccccc");
});

test("Apple, Deezer and Shazam links read their song details", async () => {
  const apple = await resolveLink("https://music.apple.com/us/song/x/1440841766", {
    fetchImpl: async () => page(JSON.stringify({ results: [{ wrapperType: "track", trackName: "DtMF", artistName: "Bad Bunny", trackTimeMillis: 237000 }] })),
    searchYtm,
  });
  assert.equal(apple.song.title, "DtMF");
  assert.equal(apple.match.videoId, "aaaaaaaaaaa");
  const deezer = await resolveLink("https://www.deezer.com/track/1", {
    fetchImpl: async () => page(JSON.stringify({ title: "DtMF", artist: { name: "Bad Bunny" }, duration: 237, isrc: "QM1" })),
    searchYtm,
  });
  assert.equal(deezer.song.isrc, "QM1");
  const shazam = await resolveLink("https://www.shazam.com/song/9/dtmf", {
    fetchImpl: async () => page('<meta property="og:title" content="DtMF - Bad Bunny: Song Lyrics, Music Videos &amp; Concerts">'),
    searchYtm,
  });
  assert.deepEqual([shazam.song.title, shazam.song.artist], ["DtMF", "Bad Bunny"]);
});

test("YouTube links play their own video; playlist links go to the importer", async () => {
  const yt = await resolveLink("https://youtu.be/dQw4w9WgXcQ", {
    fetchImpl: async () => page(JSON.stringify({ title: "Never Gonna Give You Up", author_name: "Rick Astley - Topic" })),
  });
  assert.equal(yt.match.videoId, "dQw4w9WgXcQ");
  assert.equal(yt.song.artist, "Rick Astley");
  const pl = await resolveLink("https://open.spotify.com/playlist/0KOH", {});
  assert.deepEqual(pl, { kind: "playlist", source: "spotify", url: "https://open.spotify.com/playlist/0KOH" });
});

test("Tidal: the song page's title", async () => {
  const out = await resolveLink("https://tidal.com/browse/track/77646168", {
    fetchImpl: async () => page("<title>DtMF by Bad Bunny on TIDAL</title>"),
    searchYtm,
  });
  assert.deepEqual([out.song.title, out.song.artist], ["DtMF", "Bad Bunny"]);
  assert.equal(out.match.videoId, "aaaaaaaaaaa");
});

test("bad links are refused clearly", async () => {
  await assert.rejects(resolveLink("hello", {}), { message: "no_link" });
  await assert.rejects(resolveLink("https://example.com/x", {}), { message: "unsupported_url" });
  await assert.rejects(resolveLink("https://www.deezer.com/track/1", { fetchImpl: async () => page(JSON.stringify({ error: {} })) }), { message: "not_found" });
});
