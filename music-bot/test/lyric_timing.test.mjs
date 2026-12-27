import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../src/catalog.js";
import { agree, medianBody, AUTO_USERS } from "../src/lyric_timing.js";

const V = "EUYll5kjLHA";
const lyrics = (shift = 0, jitter = []) => ({
  source: "LRCLIB", sync: "line",
  lines: ["bang bang", "", "line two", "line three"].map((x, i) => ({ t: i * 4000 + shift + (jitter[i] || 0), x })),
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "lt-"));
  const c = new Catalog(join(dir, "c.db"));
  return { c, done: () => { c.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("a fix is the sender's at once, everyone's after the dashboard accepts it; reject keeps it theirs", () => {
  const { c, done } = setup();
  c.lyricsPut(V, lyrics(0));
  const t = c.timing;
  const r = t.submit({ videoId: V, uid: "u1", who: "mahan", title: "BANG BANG", artist: "Poori", kind: "shift", shiftMs: 1200, lyrics: lyrics(1200) }, 1000);
  assert.equal(r.status, "pending");
  assert.equal(t.mine(V, "u1").lyrics.lines[0].t, 1200);
  assert.equal(t.mine(V, "u2"), null);
  assert.equal(c.lyricsGet(V).lyrics.lines[0].t, 0); // others: unchanged
  // A second send from the same listener replaces the first.
  const r2 = t.submit({ videoId: V, uid: "u1", kind: "shift", shiftMs: 1100, lyrics: lyrics(1100) }, 2000);
  assert.equal(r2.id, r.id);
  const [item] = t.list();
  assert.equal(item.shiftMs, 1100);
  assert.equal(item.title, null); // replaced fields
  assert.equal(item.sameWords, true);
  t.approve(r.id, 3000);
  const shared = c.lyricsGet(V);
  assert.equal(shared.lyrics.lines[0].t, 1100);
  assert.equal(shared.timingAt, 3000);
  assert.equal(t.mine(V, "u1"), null); // the shared copy is newer
  assert.throws(() => t.submit({ videoId: V, uid: "u3", kind: "shift", lyrics: lyrics(1100) }, 4000), /no_change/);
  // Rejected: the sender keeps their copy, others don't get it.
  const r3 = t.submit({ videoId: V, uid: "u4", kind: "lines", lyrics: lyrics(1100, [0, 0, 900]) }, 5000);
  assert.equal(t.reject(r3.id, 6000), true);
  assert.equal(t.mine(V, "u4").status, "rejected");
  assert.equal(c.lyricsGet(V).lyrics.lines[2].t, 9100);
  // Undo the accepted one: back to the lyrics from before.
  assert.equal(t.undo(r.id, 7000), true);
  assert.equal(c.lyricsGet(V).lyrics.lines[0].t, 0);
  assert.deepEqual(t.counts(), { rejected: 2 });
  done();
});

test(`${AUTO_USERS} listeners sending the same fix accept it on their own, at the middle of each line`, () => {
  const { c, done } = setup();
  c.lyricsPut(V, lyrics(0));
  const t = c.timing;
  assert.equal(t.submit({ videoId: V, uid: "a", kind: "lines", lyrics: lyrics(800, [0, 0, 100]) }, 1).status, "pending");
  // Far off: does not count with the others.
  assert.equal(t.submit({ videoId: V, uid: "x", kind: "lines", lyrics: lyrics(3000) }, 2).status, "pending");
  assert.equal(t.submit({ videoId: V, uid: "b", kind: "lines", lyrics: lyrics(900) }, 3).status, "pending");
  assert.equal(t.submit({ videoId: V, uid: "c", kind: "lines", lyrics: lyrics(1000, [0, 0, -100]) }, 4).status, "approved");
  const shared = c.lyricsGet(V).lyrics;
  assert.equal(shared.lines[0].t, 900);
  assert.equal(shared.lines[2].t, 8900); // 8900, 8900, 8900 → middle
  assert.equal(t.list({ status: "approved" }).length, 3);
  assert.equal(t.list({ status: "approved" })[0].by, "auto");
  assert.equal(t.list().length, 1); // "x" still waits
  done();
});

test("refused: untimed lyrics, nonsense, too many a day", () => {
  const { c, done } = setup();
  const t = c.timing;
  assert.throws(() => t.submit({ videoId: V, uid: "u", kind: "lines", lyrics: { ...lyrics(), sync: "none" } }), /not_timed/);
  assert.throws(() => t.submit({ videoId: V, uid: "u", kind: "lines", lyrics: { nope: 1 } }), /bad_lyrics/);
  for (let i = 0; i < 30; i++) t.submit({ videoId: `v${String(i).padStart(10, "0")}`, uid: "spam", kind: "shift", lyrics: lyrics(i * 10) }, 100 + i);
  assert.throws(() => t.submit({ videoId: V, uid: "spam", kind: "shift", lyrics: lyrics(5) }, 200), /too_many/);
  done();
});

test("agree / medianBody", () => {
  assert.equal(agree(lyrics(0), lyrics(140), 150), true);
  assert.equal(agree(lyrics(0), lyrics(160), 150), false);
  const word = { ...lyrics(0), sync: "word" };
  word.lines[0].w = [{ s: 0, e: 500, t: "bang" }];
  const m = medianBody([word, lyrics(300), lyrics(600)]);
  assert.equal(m.lines[0].t, 300);
  assert.deepEqual(m.lines[0].w, [{ s: 300, e: 800, t: "bang" }]);
});
