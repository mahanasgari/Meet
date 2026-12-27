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
  scoreImportMatch,
  cleanImportTitle,
  splitArtists,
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
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    if (a.includes("--flat-playlist")) {
      // The quick count: song numbers only.
      setImmediate(() => {
        child.stdout.emit("data", JSON.stringify({ title: "Chill Guitar", entries: [{ id: "1", title: "1" }, { id: "2", title: "2" }, { id: "3", title: "3" }, { id: "4", title: "4" }] }));
        child.emit("close", 0);
      });
      return child;
    }
    args = a;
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
  assert.ok(args.includes("--playlist-items=1-4"));
  assert.equal(out.name, "Chill Guitar");
  assert.deepEqual(out.tracks.map((t) => [t.title, t.artist, t.durationS]), [["Hina's favorite toy", "Aisake", 100], ["Delam", "Moein", 200]]);
});

test("import matching: several artists, spellings, version tags, covers", () => {
  assert.deepEqual(splitArtists("Puzzle Band, Hamid Hiraad & Sami x Y feat. Z"), ["Puzzle Band", "Hamid Hiraad", "Sami", "Y", "Z"]);
  assert.equal(cleanImportTitle("Gol Pari - Original Mix"), "Gol Pari");
  assert.equal(cleanImportTitle("Dafi Joon (feat. Edvin)"), "Dafi Joon");
  const want = (title, artist, durationS = 200) => ({ title, artist, durationS });
  // One of several Spotify artists is enough.
  assert.ok(scoreImportMatch(want("Delaram", "Puzzle Band, Hamid Hiraad"), { title: "Delaram", artist: "Puzzle Band", durationS: 201 }) >= 0.75);
  // Persian spelling differences still match.
  assert.ok(scoreImportMatch(want("Rotab (Bandari)", "Hassan Shamaizadeh"), { title: "Rotab", artist: "Hassan Shamaeezadeh", durationS: 200 }) >= 0.75);
  assert.ok(scoreImportMatch(want("Havaie Shodi", "Mohsen Yeganeh"), { title: "Havai Shodi", artist: "Mohsen Yeganeh", durationS: 200 }) >= 0.75);
  // A cover the import didn't ask for loses to the original.
  const cover = scoreImportMatch(want("Ki Behtar Az To", "Aref"), { title: "Ki Behtar Az To (Persian Rock Reimagined)", artist: "Robot 29", durationS: 230 });
  assert.ok(cover < 0.45, `cover ${cover}`);
  // A different song by someone else stays low.
  assert.ok(scoreImportMatch(want("Baz Baroon", "Meysam Ebrahimi"), { title: "Baroon", artist: "Jasem Khodarahmi", durationS: 260 }) < 0.45);
  // A live version asked for is fine.
  assert.ok(scoreImportMatch(want("Delaram (Live)", "Puzzle Band"), { title: "Delaram (Live)", artist: "Puzzle Band", durationS: 200 }) >= 0.75);
});

test("a match by another artist is left for the listener (unmatched)", async () => {
  const searchYtm = async () => [
    { id: "aaaaaaaaaaa", title: "Ki Behtar Az Tow", channel: "Shahab", duration: 210 },
    { id: "bbbbbbbbbbb", title: "Delaram", channel: "Hamid Hiraad & Puzzle Band", duration: 200 },
  ];
  const { matches } = await matchTracks({
    tracks: [
      { title: "Ki Behtar Az To", artist: "Aref", durationS: 210 },
      { title: "Delaram", artist: "Puzzle Band, Hamid Hiraad", durationS: 200 },
    ],
    catalog: null,
    searchYtm,
  });
  assert.equal(matches[0].status, "unmatched");
  assert.equal(matches[0].videoId, null); // nothing added by itself
  assert.equal(matches[0].alternatives[0].videoId, "aaaaaaaaaaa"); // still offered
  assert.equal(matches[0].alternatives[0].artistOk, undefined);
  assert.equal(matches[1].status, "matched");
  assert.equal(matches[1].videoId, "bbbbbbbbbbb");
});

test("SoundCloud full read of a long set: in parts at once, in order", async () => {
  const calls = [];
  const spawnFn = (_bin, a) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const flat = a.includes("--flat-playlist");
    const items = (a.find((x) => x.startsWith("--playlist-items=")) || "").split("=")[1];
    calls.push(flat ? "flat" : items);
    setImmediate(() => {
      let entries;
      if (flat) entries = Array.from({ length: 450 }, (_, i) => ({ id: String(i + 1), title: String(i + 1) }));
      else {
        const [from, to] = items.split("-").map(Number);
        entries = Array.from({ length: to - from + 1 }, (_, i) => ({ id: `s${from + i}`, title: `Song ${from + i}`, uploader: "A" }));
      }
      child.stdout.emit("data", JSON.stringify({ title: "Long", entries }));
      child.emit("close", 0);
    });
    return child;
  };
  const out = await flatPlaylistViaYtdlp("https://soundcloud.com/x/sets/long", { spawnFn, full: true });
  assert.deepEqual(calls, ["flat", "1-113", "114-226", "227-339", "340-450"]);
  assert.equal(out.tracks.length, 450);
  assert.equal(out.tracks[0].title, "Song 1");
  assert.equal(out.tracks[449].title, "Song 450");
});

test("a list longer than we take: the first songs, and how many there are", () => {
  const csv = (n) => `Title,Artist\n${Array.from({ length: n }, (_, i) => `Song ${i},Ebi`).join("\n")}`;
  const long = parseCsv(csv(1200));
  assert.deepEqual([long.tracks.length, long.total], [500, 1200]);
  assert.deepEqual([parseCsv(csv(500)).total, parseCsv(csv(3)).total], [undefined, undefined]);
});
