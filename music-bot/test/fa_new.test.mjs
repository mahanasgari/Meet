import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { buildPersianNew, persianNewItems, rankPersianNew, releaseDate } from "../src/fa_new.js";

const DAY = 864e5;
const NOW = Date.UTC(2026, 11, 11);

test("release date: 'Released on' first, else the upload day", () => {
  assert.equal(releaseDate({ description: "x\nReleased on: 2026-12-01\n", uploadDate: "20200101" }), Date.UTC(2026, 11, 1));
  assert.equal(releaseDate({ uploadDate: "20261130" }), Date.UTC(2026, 10, 30));
  assert.equal(releaseDate({}), null);
});

const c = (over) => ({ id: "a", title: "Song", artist: "Singer", rel: NOW - 5 * DAY, views: 1000, plays: 0, subs: 50_000, persian: true, ...over });

test("only recent Persian songs, no remixes, religious or Afghan songs", () => {
  const out = rankPersianNew(
    [
      c({ id: "new", title: "Baroon", artist: "A" }),
      c({ id: "old", title: "Ghadimi", artist: "B", rel: NOW - 400 * DAY }),
      c({ id: "en", title: "Hello", artist: "C", persian: false }),
      c({ id: "fa-letters", title: "گل سنگم", artist: "D", persian: false }),
      c({ id: "remix", title: "Baroon (Remix)", artist: "E" }),
      c({ id: "madahi", title: "Shab", artist: "F", about: "مداحی شب" }),
      c({ id: "afghan", title: "Janam - New Afghan Song", artist: "G" }),
      c({ id: "credits", title: "Dorost", artist: "H", about: "Mix & Master: X" }),
    ],
    { now: NOW },
  );
  assert.deepEqual(out.map((s) => s.id).sort(), ["credits", "fa-letters", "new"]);
});

test("views, following and plays rank; two per artist; one per title", () => {
  const out = rankPersianNew(
    [
      c({ id: "small", artist: "Small", title: "One", views: 100, subs: 1000 }),
      c({ id: "big1", artist: "Big", title: "Two", views: 900_000 }),
      c({ id: "big2", artist: "Big", title: "Three", views: 500_000 }),
      c({ id: "big3", artist: "Big", title: "Four", views: 400_000 }),
      c({ id: "dup", artist: "Other", title: "Big - Two (Official Video)", views: 800_000 }),
      c({ id: "played", artist: "Ours", title: "Five", views: 5000, plays: 30 }),
    ],
    { now: NOW },
  );
  const ids = out.map((s) => s.id);
  assert.equal(ids[0], "big1");
  assert.ok(!ids.includes("big3"), "two per artist");
  assert.ok(ids.indexOf("played") < ids.indexOf("small"));
  assert.equal(out.find((s) => s.id === "big1").title, "Two");
});

test("older songs fade: a month costs about a tenfold of views", () => {
  const out = rankPersianNew(
    [c({ id: "month", artist: "A", title: "X", views: 20_000, rel: NOW - 40 * DAY }), c({ id: "week", artist: "B", title: "Y", views: 5000, rel: NOW - 7 * DAY })],
    { now: NOW },
  );
  assert.deepEqual(out.map((s) => s.id), ["week", "month"]);
});

test("built from the catalog tables; items carry the release day", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE songs (video_id TEXT, status TEXT, title TEXT, artist TEXT, year INT, plays INT, meta_json TEXT);
           CREATE TABLE song_artists (video_id TEXT, artist_id TEXT, position INT);
           CREATE TABLE persian_artists (artist_id TEXT, why TEXT, found_at INT);
           CREATE TABLE artists (id TEXT, name TEXT, subscribers INT);`);
  const add = (id, title, artist, rel, { year = 2026, status = "stored", fa = true } = {}) => {
    db.prepare("INSERT INTO songs VALUES (?,?,?,?,?,0,?)").run(id, status, title, artist, year, JSON.stringify({ description: `Released on: ${rel}`, views: 1000 }));
    db.prepare("INSERT INTO song_artists VALUES (?,?,0)").run(id, `ch_${artist}`);
    if (fa) db.prepare("INSERT INTO persian_artists VALUES (?, 'seed', 0)").run(`ch_${artist}`);
    db.prepare("INSERT INTO artists VALUES (?,?,?)").run(`ch_${artist}`, artist, 100_000);
  };
  add("aaaaaaaaaaa", "Baroon", "Sogand", "2026-12-04");
  add("bbbbbbbbbbb", "Old", "Hayedeh", "1975-01-01", { year: 2026 });
  add("ccccccccccc", "Hello", "Adele", "2026-12-01", { fa: false });
  add("ddddddddddd", "Not yet", "Shayea", "2026-12-05", { status: "queued" });
  const list = buildPersianNew(db, { now: NOW });
  assert.deepEqual(list.map((s) => s.id), ["aaaaaaaaaaa"]);
  const [item] = persianNewItems(list, 10);
  assert.deepEqual(item, { id: "yt_aaaaaaaaaaa", title: "Baroon", artist: "Sogand", dateKind: "release", at: Date.UTC(2026, 11, 4), archived: true });
});
