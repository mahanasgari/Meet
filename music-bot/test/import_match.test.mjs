import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  detectSource,
  parseCsv,
  parseSpotifyPlaylistId,
  parseApplePlaylist,
  matchTracks,
  parseSpotifyLink,
  fetchSpotifyEmbed,
  expandSpotifyLink,
  splitSoundcloudTitle,
  flatPlaylistViaYtdlp,
} from "../src/import_match.js";
import { EventEmitter } from "node:events";

test("detectSource", () => {
  assert.equal(detectSource("https://open.spotify.com/playlist/abc123"), "spotify");
  assert.equal(detectSource("https://music.youtube.com/playlist?list=PLx"), "youtube");
  assert.equal(detectSource("https://soundcloud.com/user/sets/foo"), "soundcloud");
  assert.equal(detectSource("https://music.apple.com/us/playlist/pl.abc"), "apple");
  assert.equal(detectSource("https://example.com/x"), null);
});

test("parseSpotifyPlaylistId", () => {
  assert.equal(parseSpotifyPlaylistId("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"), "37i9dQZF1DXcBWIGoYBM5M");
  assert.equal(parseSpotifyPlaylistId("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M"), "37i9dQZF1DXcBWIGoYBM5M");
});

test("parseApplePlaylist", () => {
  assert.deepEqual(
    parseApplePlaylist("https://music.apple.com/us/playlist/today/pl.abc-123"),
    { storefront: "us", id: "pl.abc-123" },
  );
});

test("parseCsv title and artist", () => {
  const { tracks } = parseCsv("Title,Artist,ISRC\nHello,Adele,GBAAA123\n");
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].title, "Hello");
  assert.equal(tracks[0].artist, "Adele");
  assert.equal(tracks[0].isrc, "GBAAA123");
});

test("matchTracks uses videoId and catalog", async () => {
  const catalog = {
    videoIdBySpotifyId: (id) => (id === "sp1" ? "aaaaaaaaaaa" : null),
    videoIdByIsrc: () => null,
    findSongByName: () => null,
  };
  const { matches } = await matchTracks({
    tracks: [
      { title: "A", artist: "B", videoId: "bbbbbbbbbbb" },
      { title: "C", artist: "D", externalId: "sp1" },
    ],
    catalog,
    searchYtm: async () => [],
  });
  assert.equal(matches[0].status, "matched");
  assert.equal(matches[0].videoId, "bbbbbbbbbbb");
  assert.equal(matches[1].videoId, "aaaaaaaaaaa");
  assert.equal(matches[1].status, "matched");
});

test("matchTracks scores YTM search", async () => {
  const { matches } = await matchTracks({
    tracks: [{ title: "Hello", artist: "Adele", durationS: 295 }],
    catalog: null,
    searchYtm: async () => [
      { id: "ccccccccccc", title: "Hello", channel: "Adele", duration: 295 },
      { id: "ddddddddddd", title: "Hello (live)", channel: "Someone", duration: 400 },
    ],
  });
  assert.equal(matches[0].videoId, "ccccccccccc");
  assert.equal(matches[0].status, "matched");
});

test("parseSpotifyLink: playlists and albums, with or without intl/embed", () => {
  assert.deepEqual(parseSpotifyLink("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=x"), { kind: "playlist", id: "37i9dQZF1DXcBWIGoYBM5M" });
  assert.deepEqual(parseSpotifyLink("https://open.spotify.com/intl-de/album/4aawyAB9vmqN3uQ7FjRGTy"), { kind: "album", id: "4aawyAB9vmqN3uQ7FjRGTy" });
  assert.deepEqual(parseSpotifyLink("spotify:album:abc"), { kind: "album", id: "abc" });
  assert.equal(parseSpotifyLink("https://open.spotify.com/track/abc"), null);
  assert.equal(detectSource("https://spotify.link/AbCd"), "spotify");
});

test("fetchSpotifyEmbed reads the embed page's song list", async () => {
  const data = { props: { pageProps: { state: { data: { entity: { name: "Today’s Top Hits", trackList: [
    { title: "DtMF", subtitle: "Bad Bunny", duration: 237117, uri: "spotify:track:1" },
    { title: "Housewife", subtitle: "Tate\u00a0McRae", duration: 208810, uri: "spotify:track:2" },
    { title: "", subtitle: "x" },
  ] } } } } } };
  let asked = "";
  const fetchImpl = async (u) => { asked = u; return { ok: true, status: 200, text: async () => `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script></html>` }; };
  const out = await fetchSpotifyEmbed({ kind: "playlist", id: "37i" }, { fetchImpl });
  assert.equal(asked, "https://open.spotify.com/embed/playlist/37i");
  assert.equal(out.name, "Today’s Top Hits");
  assert.deepEqual(out.tracks.map((t) => [t.title, t.artist, t.durationS, t.externalId]), [["DtMF", "Bad Bunny", 237, "1"], ["Housewife", "Tate McRae", 209, "2"]]);
  await assert.rejects(fetchSpotifyEmbed({ kind: "playlist", id: "x" }, { fetchImpl: async () => ({ ok: false, status: 404 }) }), { message: "spotify_not_found" });
  await assert.rejects(fetchSpotifyEmbed({ kind: "playlist", id: "x" }, { fetchImpl: async () => ({ ok: true, status: 200, text: async () => "<html></html>" }) }), { message: "spotify_unreadable" });
});

test("expandSpotifyLink follows the phone app's short link", async () => {
  const fetchImpl = async () => ({ headers: new Map([["location", "https://open.spotify.com/playlist/AAA?si=1"]]) });
  assert.equal(await expandSpotifyLink("https://spotify.link/xyz", { fetchImpl }), "https://open.spotify.com/playlist/AAA?si=1");
  assert.equal(await expandSpotifyLink("https://open.spotify.com/playlist/B", { fetchImpl }), "https://open.spotify.com/playlist/B");
});

test("splitSoundcloudTitle: Artist - Title uploads", () => {
  assert.deepEqual(splitSoundcloudTitle("Shadmehr Aghili - Tasmim", "Persian Label"), { title: "Tasmim", artist: "Shadmehr Aghili" });
  assert.deepEqual(splitSoundcloudTitle("Stratego", "G O S O N"), { title: "Stratego", artist: "G O S O N" });
});

test("SoundCloud full read: details per song, failed songs skipped, bare numbers dropped", async () => {
  let args = null;
  const spawnFn = (_bin, a) => {
    args = a;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      child.stdout.emit("data", JSON.stringify({ title: "Chill Guitar", entries: [
        { id: "1", title: "Hina's favorite toy", uploader: "aisake", artist: "Aisake", duration: 99.8 },
        null,
        { id: "3", title: "Moein - Delam", uploader: "Persian Hits", duration: 200 },
        { id: "2320898009", title: "2320898009" },
      ] }));
      child.stderr.emit("data", "ERROR: [soundcloud] 2: This video is DRM protected");
      child.emit("close", 1);
    });
    return child;
  };
  const out = await flatPlaylistViaYtdlp("https://soundcloud.com/x/sets/y", { spawnFn, full: true });
  assert.ok(args.includes("--ignore-no-formats-error"));
  assert.ok(!args.includes("--flat-playlist"));
  assert.equal(out.name, "Chill Guitar");
  assert.deepEqual(out.tracks.map((t) => [t.title, t.artist, t.durationS]), [["Hina's favorite toy", "Aisake", 100], ["Delam", "Moein", 200]]);
});
