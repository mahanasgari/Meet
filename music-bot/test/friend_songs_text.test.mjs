// Words of one person that others read: no characters that can't be seen and
// change the writing around them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cut, plain } from "../src/friend_songs.js";
import { Friends } from "../src/friends.js";

const TURNS = ["\u202A", "\u202B", "\u202C", "\u202D", "\u202E", "\u2066", "\u2067", "\u2068", "\u2069"];

test("turns of direction and control characters go, words and lines stay", () => {
  for (const c of TURNS) assert.equal(cut(`a${c}b`, 10), "ab", c.codePointAt(0).toString(16));
  assert.equal(cut("one\r\ntwo\u2028three\u0000\u001b[31m", 40), "one\ntwo\nthree [31m");
  assert.equal(plain("one\n\ntwo\tx", { line: true }), "one two x");
  // Persian half-spaces, joined emoji and marks stay whole.
  for (const w of ["می\u200Cخواهم", "👩\u200D👩\u200D👧", "e\u0301", "سلام\u200F!"]) assert.equal(cut(w, 20), w);
  assert.equal(cut("\u202E".repeat(50_000) + "abc", 3).length <= 3, true);
});

test("with messages a song's title and singer too; without them as they always were", () => {
  const f = (threads) => {
    const accounts = { usernameOf: (u) => u, uidOf: (n) => n, profile: () => ({}) };
    const f = new Friends({ file: ":memory:", accounts, threads: () => threads });
    for (const [a, b] of [["ada", "sara"], ["sara", "ada"]]) f.db.prepare("INSERT INTO friends VALUES (?, ?, 1)").run(a, b);
    f.songs.send("ada", "sara", { id: "yt_aaaaaaaaaaa", title: "Boat\u202E\nsong", artist: "Eb\u2067i\u0000", d: 100 }, "a\u202Eb");
    const [s] = f.songs.list("sara");
    return [s.track.title, s.track.artist, s.note];
  };
  assert.deepEqual(f(true), ["Boat song", "Ebi", "ab"]);
  assert.deepEqual(f(false), ["Boat\u202E\nsong", "Eb\u2067i\u0000", "a\u202Eb"]);
});
