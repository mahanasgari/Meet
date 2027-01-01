// friends.db holds the tables of many features (friends.js and its parts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { FriendPrivacy } from "../src/friend_privacy.js";
import { FriendSongs } from "../src/friend_songs.js";
import { Friends } from "../src/friends.js";
import { Talks } from "../src/talks.js";
import { mkdtempSync } from "./temp_dirs.mjs";

const PARTS = [FriendSongs, FriendPrivacy, Talks];
const FILES = ["friends", "friend_songs", "friend_privacy", "talks"];
const accounts = { usernameOf: (uid) => uid, uidOf: (name) => name, profile: () => ({}) };
const folder = () => mkdtempSync(join(tmpdir(), "friends-db-"));
const schema = (db) => Object.fromEntries(db.prepare("SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all().map((r) => [r.name, r.sql]));

/** friends.db as the version before these features made it, with a song in it. */
const EARLIER = `
  CREATE TABLE friends (uid TEXT NOT NULL, friend TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, friend)) WITHOUT ROWID;
  CREATE TABLE requests (sender TEXT NOT NULL, target TEXT NOT NULL, state TEXT NOT NULL, shown INTEGER NOT NULL DEFAULT 1,
    at INTEGER NOT NULL, PRIMARY KEY (sender, target)) WITHOUT ROWID;
  CREATE INDEX requests_target ON requests(target, state);
  CREATE TABLE blocks (uid TEXT NOT NULL, blocked TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, blocked)) WITHOUT ROWID;
  CREATE TABLE links (uid TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE);
  CREATE TABLE faces (uid TEXT PRIMARY KEY, mini TEXT, at INTEGER NOT NULL);
  CREATE TABLE photo_reports (owner TEXT NOT NULL, photo TEXT NOT NULL, reporter TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY (owner, photo, reporter)) WITHOUT ROWID;
  CREATE TABLE songs (id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, target TEXT NOT NULL,
    song TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL, d INTEGER NOT NULL, note TEXT NOT NULL,
    at INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0, told INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX songs_target ON songs(target, id);
  CREATE INDEX songs_untold ON songs(target) WHERE told = 0;
  CREATE TABLE shows (uid TEXT PRIMARY KEY, artists INTEGER NOT NULL DEFAULT 0);
  INSERT INTO friends VALUES ('ada', 'sara', 1), ('sara', 'ada', 1);
  INSERT INTO shows VALUES ('ada', 1);`;
const ADD = "INSERT INTO songs (sender, target, song, title, artist, d, note, at) VALUES ('ada', 'sara', ?, 'Old', 'A', 1, '', ?)";
const YT = (c) => `yt_${c.repeat(11)}`;

test("every table, index and trigger has its own name", () => {
  const names = FILES.flatMap((f) => [...readFileSync(new URL(`../src/${f}.js`, import.meta.url), "utf8")
    .matchAll(/CREATE (?:UNIQUE )?(?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)? (\w+)/g)].map((m) => m[1]));
  assert.ok(names.length > 20);
  assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i), []);
});

test("after the songs, the parts make their tables in any order, and again without a change", () => {
  const dir = folder();
  const make = () => new Friends({ file: join(dir, "a.db"), accounts });
  const usual = make();
  const db = new DatabaseSync(":memory:");
  for (const [name, sql] of Object.entries(schema(usual.db))) {
    if (["friends", "requests", "requests_target", "blocks", "links", "faces", "photo_reports"].includes(name)) db.exec(sql);
  }
  const friends = { db, accounts, sql: (t) => db.prepare(t) };
  for (const Part of [FriendSongs, ...PARTS.slice(1).toReversed()]) new Part({ friends });
  assert.deepEqual(schema(db), schema(usual.db));
  const before = schema(usual.db);
  usual.db.close();
  assert.deepEqual(schema(make().db), before);
});

test("a database from before opens with what it holds, and the version before can go on with it", () => {
  const file = join(folder(), "friends.db");
  let db = new DatabaseSync(file);
  db.exec(EARLIER);
  db.prepare(ADD).run(YT("a"), Date.now() - 1000);
  const old = schema(db);
  db.close();

  const now = new Friends({ file, accounts });
  assert.deepEqual(now.songs.list("sara").map((s) => s.track.id), [YT("a")]);
  assert.equal(now.privacy.choice("ada", "artists"), "all"); // the choice it had
  now.songs.send("ada", "sara", { id: YT("b"), title: "New", artist: "A", d: 1 }, "hi");
  // One taken off the list is gone while its sender has no threads.
  const apart = new Friends({ file, accounts, threads: () => false });
  apart.songs.send("ada", "sara", { id: YT("d"), title: "Off", artist: "A", d: 1 }, "");
  apart.songs.remove("sara", apart.songs.list("sara")[0].id);
  apart.db.close();
  now.db.close();

  // The version before: its tables as they were (songs only got more columns,
  // each with a value of its own), so its statements still run.
  db = new DatabaseSync(file);
  const { songs, ...rest } = schema(db);
  for (const [name, sql] of Object.entries(old)) if (name !== "songs") assert.equal(rest[name].replace(/\s+/g, " ").replace(/ IF NOT EXISTS/, "").replace(/ -- [^\n]*/, ""), sql.replace(/\s+/g, " "), name);
  db.prepare(ADD).run(YT("c"), Date.now());
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM songs WHERE target = 'sara'").get().n, 3);
  for (const c of db.prepare("PRAGMA table_info(songs)").all().slice(11)) assert.ok(!c.notnull || c.dflt_value !== null, c.name);
  db.close();
  assert.equal(new Friends({ file, accounts }).songs.list("sara").length, 3);
});
