import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../src/catalog.js";
import { Calibration, feltMood } from "../src/mood_model.js";

const id = (c) => c.repeat(11);
const [A, B] = ["A", "B"].map(id);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "gm-"));
  const c = new Catalog(join(dir, "c.db"));
  return { c, done: () => { c.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("genre when Deezer has none: Discogs, MusicBrainz, Last.fm song, Last.fm artists, then the audio", () => {
  const { c, done } = setup();
  const run = (sql, ...a) => c.db.prepare(sql).run(...a);
  run("INSERT INTO song_artists(video_id, artist_id, position) VALUES(?,?,0),(?,?,1)", A, "UCpoori", A, "UCleito");
  run("INSERT INTO song_analysis(video_id, genres_json, analyzed_at) VALUES(?,?,1)", A, JSON.stringify([{ name: "Hip Hop---Trap", p: 0.4 }]));
  assert.deepEqual(c.genreGuess(A), { genre: "Hip Hop / Trap", source: "audio" });
  // Artists' Last.fm tags: "Persian" / "iran" are not genres, "Persian rap" is.
  run("INSERT INTO lastfm_artists(artist_id, tags_json) VALUES(?,?)", "UCpoori", JSON.stringify(["iran", "Persian", "Persian rap", "hip hop"]));
  assert.deepEqual(c.genreGuess(A), { genre: "Persian rap", source: "lastfm-artist" });
  assert.deepEqual(c.artistGenreTags(A), ["Persian rap", "Hip hop"]);
  assert.deepEqual(c.mbInfo(A).artist.genres, ["Persian rap", "Hip hop"]); // MusicBrainz had none
  run("INSERT INTO lastfm_tracks(video_id, listeners, tags_json) VALUES(?,?,?)", A, 5, JSON.stringify(["seen live", "trap"]));
  assert.deepEqual(c.genreGuess(A), { genre: "Trap", source: "lastfm" });
  run("INSERT INTO mb_artists(artist_id, mbid, genres_json) VALUES(?,?,?)", "UCleito", "m", JSON.stringify(["hip hop"]));
  assert.deepEqual(c.genreGuess(A), { genre: "Hip hop", source: "musicbrainz" });
  run("INSERT INTO discogs_releases(video_id, release_id, genres_json, styles_json) VALUES(?,?,?,?)", A, 1, '["Hip Hop"]', '["Persian Rap"]');
  assert.deepEqual(c.genreGuess(A), { genre: "Persian Rap", source: "discogs" });
  assert.equal(c.genreGuess(B), null);
  // "rap" first, then "Persian rap": the narrower one (Poori's Last.fm tags).
  c.db.prepare("INSERT INTO song_artists(video_id, artist_id, position) VALUES(?,?,0)").run(B, "UCp2");
  c.db.prepare("INSERT INTO lastfm_artists(artist_id, tags_json) VALUES(?,?)").run("UCp2", JSON.stringify(["rap", "hip hop", "iran", "Persian", "Persian rap"]));
  assert.deepEqual(c.genreGuess(B), { genre: "Persian rap", source: "lastfm-artist" });
  done();
});

test("mood: an energetic minor-key party song is not sad, and dance counts; calm sad songs stay sad", () => {
  // A catalog of middling songs, so percentiles mean something.
  const rows = Array.from({ length: 200 }, (_, i) => {
    const x = (i % 20) / 20;
    return { sad: x, happy: 1 - x, relaxed: x, aggressive: 1 - x, party: (i % 7) / 7, danceability: (i % 11) / 11,
      energy: (i % 13) / 13, valence: (i % 17) / 17, arousal: (i % 19) / 19 };
  });
  const cal = new Calibration(rows);
  // BANG BANG's numbers: minor, low valence, very danceable, party, energetic.
  const bang = { sad: 0.08, happy: 0.57, relaxed: 0.22, aggressive: 0.34, party: 0.98, danceability: 0.998, energy: 0.75,
    valence: 0.25, arousal: 0.85, scale: "minor" };
  const f = feltMood(bang, { cal });
  assert.ok(f.sad < 0.35, `sad ${f.sad}`);
  assert.ok(f.dance > 0.6, `dance ${f.dance}`);
  assert.ok(["energetic", "dance"].includes(f.label), f.label);
  const ballad = { sad: 0.9, happy: 0.1, relaxed: 0.8, aggressive: 0.02, party: 0.05, danceability: 0.2, energy: 0.1,
    valence: 0.1, arousal: 0.1, scale: "minor" };
  assert.equal(feltMood(ballad, { cal }).label, "sad");
});

test("mood re-tag pass (v2) walks analyzed songs again, then stops", () => {
  const { c, done } = setup();
  const good = { bpm: 98, key: "E", scale: "minor", keyStrength: 0.8, loudness: -8, energy: 0.75, danceability: 0.99,
    happy: 0.57, sad: 0.08, relaxed: 0.22, aggressive: 0.34, party: 0.98, acoustic: 0.01, electronic: 0.38,
    instrumental: 0.01, valence: 0.4, arousal: 0.67, genres: [{ name: "Hip Hop---Trap", p: 0.4 }], model: "m" };
  c.saveAnalysis(A, good, "s");
  c.saveAnalysis(B, good, "s");
  c.db.prepare("DELETE FROM song_tags WHERE src='mood'").run();
  assert.deepEqual(c.retagMoods(500), { done: false, n: 2 });
  assert.equal(c.retagMoods(500).done, true);
  const moods = c.db.prepare("SELECT DISTINCT video_id FROM song_tags WHERE src='mood'").all();
  assert.equal(moods.length, 2);
  done();
});
