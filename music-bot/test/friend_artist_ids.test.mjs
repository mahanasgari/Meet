// The artist's id beside each name on a friend's page, for their picture.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Catalog } from "../src/catalog.js";
import { topArtists } from "../src/friend_songs.js";

const dir = mkdtempSync(join(tmpdir(), "artist-ids-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const uc = (n) => `UC${String(n).padStart(22, "0")}`;
const vid = (n) => `v${String(n).padStart(10, "0")}`;

const c = new Catalog(join(dir, "c.db"));
const artist = c.db.prepare("INSERT INTO artists (id, name, subscribers) VALUES (?, ?, ?)");
const credit = c.db.prepare("INSERT INTO song_artists (video_id, artist_id, position) VALUES (?, ?, ?)");
artist.run(uc(1), "Sara", 10);
artist.run(uc(2), "Sara", 9_000_000); // a famous namesake
artist.run(uc(3), "Violet Rooms", 5);
artist.run(uc(4), "گوگوش", 5);
artist.run(uc(5), "Ali", 5);
credit.run(vid(1), uc(1), 0);
credit.run(vid(2), uc(3), 0);
credit.run(vid(2), uc(1), 1);
credit.run(vid(3), uc(5), 0);

test("the song's own artist, never a namesake", () => {
  assert.equal(c.artistIdOfSong("Sara", vid(1)), uc(1));
  assert.equal(c.artistIdOfSong(" sara ", vid(1)), uc(1));
  assert.equal(c.artistIdOfSong("Sara", vid(9)), null, "two are called so and the song is not known");
  assert.equal(c.artistIdOfSong("گوگوش", vid(9)), uc(4), "only one is called so");
  assert.equal(c.artistIdOfSong("Violet Rooms, Sara", vid(2)), uc(3));
  assert.equal(c.artistIdOfSong("Violet Rooms & Sara", vid(2)), uc(3));
  assert.equal(c.artistIdOfSong("Ali Reza", vid(3)), null, "a longer name is someone else");
  for (const name of ["", null, undefined, "Nobody"]) assert.equal(c.artistIdOfSong(name, vid(1)), null);
});

test("the page tells the id, not the song it was found by", () => {
  const now = Date.UTC(2026, 11, 10);
  const plays = { "2026-12": [1, 1, 2, 9].map((n) => ({ id: `yt_${vid(n)}`, a: n === 1 ? "Sara" : n === 2 ? "Violet Rooms" : "Nobody", at: now - 1000, s: 100 })) };
  const got = topArtists(plays, now, { idOf: (name, song) => c.artistIdOfSong(name, song) });
  assert.deepEqual(got, [{ name: "Sara", plays: 2, id: uc(1) }, { name: "Violet Rooms", plays: 1, id: uc(3) }, { name: "Nobody", plays: 1 }]);
  assert.doesNotMatch(JSON.stringify(got), /v0000/);
});
