// Reports of every kind, and what one account may send: each has its own
// count, so a full one does not stop another, and the next day it goes on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Friends } from "../src/friends.js";

const DAY = 86_400_000;
const NAMES = Array.from({ length: 26 }, (_, i) => `friend${String.fromCharCode(97 + i)}`);
const accounts = { usernameOf: (uid) => uid, uidOf: (n) => n, canonical: (n) => n, profile: () => ({}), access: () => ({ group: "everyone", plan: { id: "free" } }), getData: () => ({ data: null }) };
const song = (i) => ({ id: `yt_${String(i).padStart(11, "0")}`, title: `S${i}`, artist: "A", d: 100 });
test("reports: every kind has its own daily count and reaches the operator's list", () => {
  const clock = { t: 1_800_000_000_000 };
  const album = new Map(NAMES.map((n) => [n, { main: `${n}-1`, mainAt: 1, items: [{ id: `${n}-1`, visibility: "public" }] }]));
  const f = new Friends({ file: ":memory:", accounts, photos: (uid) => album.get(uid) ?? null, now: () => clock.t });
  const add = f.db.prepare("INSERT INTO friends VALUES (?, ?, 1)");
  for (const n of NAMES) add.run(n, "me"), add.run("me", n);
  // One thing of each kind from every friend.
  const words = NAMES.map((n, i) => {
    f.songs.send(n, "me", song(i), "words");
    return f.songs.list("me")[0].id;
  });
  const written = [];
  const kinds = {
    photo: [20, (i) => f.report("me", { user: NAMES[i], id: `${NAMES[i]}-1`, reason: "other" }), () => f.reported().length],
    words: [20, (i) => (f.songs.report("me", words[i], (r) => written.push(r) > 0), true), () => written.length],
  };
  for (const [kind, [most, report, listed]] of Object.entries(kinds)) {
    for (let i = 0; i < most; i++) assert.ok(report(i), `${kind} ${i}`);
    assert.throws(() => report(most), /too_many/, kind);
    assert.equal(listed(), most, kind);
  }
  clock.t += DAY + 1;
  for (const [kind, [most, report]] of Object.entries(kinds)) assert.ok(report(most), `${kind}, the next day`);
});
