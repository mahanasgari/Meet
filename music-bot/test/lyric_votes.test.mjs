import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HomeLink, handleHomeRoute } from "../src/archive.js";
import { Catalog } from "../src/catalog.js";
import { ChangeFeed, syncTables } from "../src/catalog_sync.js";
import { FINDS_PER_DAY, KEEP_WHO_DAYS, VOTES, VOTES_PER_DAY, sameWords } from "../src/lyric_votes.js";

const V = "EUYll5kjLHA";
const DAY = 864e5;
const T0 = Date.UTC(2026, 11, 27);
const uid = (n) => n.toString(16).padStart(12, "a");
const [ann, ben, cat, dan] = [1, 2, 3, 4].map(uid);
const WORDS = ["bang bang", "", "line two", "line three"];
const lyrics = (source, words = WORDS, { shift = 0, sync = "line" } = {}) => ({
  source, sync, lines: words.map((x, i) => (sync === "none" ? { t: 0, x } : { t: i * 4000 + shift, x })),
});
const GOOD = lyrics("LRCLIB");
const OTHER = lyrics("KuGou", ["quite", "other", "words", "here"]);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "lv-"));
  const c = new Catalog(join(dir, "c.db"));
  const src = () => c.lyricsGet(V)?.lyrics?.source ?? null;
  return { c, dir, src, pick: (u, body, now = T0) => c.lyricsPut(V, body, { picked: true, uid: u }, now), done: () => { c.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("one account can't replace shared lyrics, however often its app sends them", () => {
  const { c, src, pick, done } = setup();
  assert.equal(c.lyricsPut(V, GOOD, { uid: ben }, T0), true);
  for (let i = 0; i < 50; i++) assert.equal(pick(ann, OTHER, T0 + i * DAY), false);
  assert.equal(src(), "LRCLIB");
  // Without saying who (a server of an earlier version): no vote at all.
  for (let i = 0; i < VOTES; i++) assert.equal(c.lyricsPut(V, OTHER, { picked: true }, T0 + i), false);
  assert.equal(c.lyricVotes.open()[0].picks[0].uids.length, 1);
  done();
});

test(`${VOTES} accounts choosing the same lyrics change them for everyone; the dashboard can undo it`, () => {
  const { c, src, pick, done } = setup();
  c.lyricsPut(V, GOOD, { uid: dan }, T0);
  assert.equal(pick(ann, OTHER), false);
  // The same words with other times are not the same choice.
  assert.equal(pick(dan, lyrics("KuGou", ["quite", "other", "words", "here"], { shift: 700 })), false);
  assert.equal(pick(ben, OTHER), false);
  assert.equal(src(), "LRCLIB");
  assert.equal(pick(cat, OTHER, T0 + 5), true);
  assert.equal(src(), "KuGou");
  assert.equal(c.lyricsGet(V).lyrics.lines[1].t, 4000);
  assert.equal(c.lyricsGet(V).picked, true);
  const [change] = c.lyricVotes.changes();
  assert.deepEqual([change.how, change.voters, change.before.source, change.now.source], ["picked", 3, "LRCLIB", "KuGou"]);
  assert.equal(c.lyricVotes.undo(change.id, T0 + 10), true);
  assert.equal(c.lyricVotes.undo(change.id, T0 + 11), false);
  assert.deepEqual(c.lyricsGet(V).lyrics, GOOD);
  assert.equal(c.lyricsGet(V).timingAt, T0 + 10); // devices take it over the saved copy
  // Decided: more choices don't turn it round again.
  for (const u of [ann, ben, cat, dan]) assert.equal(pick(u, OTHER, T0 + 20), false);
  assert.equal(src(), "LRCLIB");
  done();
});

test("choices older than the time votes are kept don't count", () => {
  const { c, src, pick, done } = setup();
  c.lyricsPut(V, GOOD, { uid: dan }, T0);
  pick(ann, OTHER);
  pick(ben, OTHER);
  assert.equal(pick(cat, OTHER, T0 + (KEEP_WHO_DAYS + 1) * DAY), false);
  assert.equal(src(), "LRCLIB");
  c.lyricVotes.prune(T0 + (KEEP_WHO_DAYS + 1) * DAY);
  assert.equal(c.db.prepare("SELECT COUNT(*) n FROM lyric_votes").get().n, 1);
  assert.equal(c.db.prepare("SELECT COUNT(*) n FROM lyric_history WHERE uid IS NOT NULL").get().n, 0);
  done();
});

test("an accepted timing fix wins over choices and over \"Wrong lyrics\"", () => {
  const { c, src, pick, done } = setup();
  c.lyricsPut(V, GOOD, { uid: dan }, T0);
  const fix = c.timing.submit({ videoId: V, uid: ann, kind: "shift", shiftMs: 900, lyrics: lyrics("LRCLIB", WORDS, { shift: 900 }) }, T0);
  c.timing.approve(fix.id, T0 + 1);
  for (const u of [ann, ben, cat, dan]) {
    assert.equal(pick(u, GOOD, T0 + 2), false); // their old saved copy
    assert.equal(pick(u, OTHER, T0 + 3), false);
    assert.equal(c.lyricsReject(V, GOOD, u, T0 + 4), false);
  }
  assert.equal(c.lyricsGet(V).lyrics.lines[0].t, 900);
  assert.equal(src(), "LRCLIB");
  const [open] = c.lyricVotes.open(); // the dashboard sees them
  assert.deepEqual([open.locked, open.wrong.length, open.picks[0].uids.length], [true, 4, 4]);
  assert.equal(c.lyricVotes.remove(V, null, T0 + 5), true);
  assert.equal(src(), null);
  assert.equal(c.lyricsPut(V, GOOD, { uid: ann }, T0 + 6), false); // banned
  assert.equal(c.lyricsPut(V, OTHER, { uid: ann }, T0 + 6), true);
  assert.equal(c.lyricsGet(V).timingAt, undefined); // a new find, not a decision
  done();
});

test("a timing fix that waits (or was turned down) doesn't reach everyone as a choice or a find", () => {
  const { c, src, pick, done } = setup();
  const mine = lyrics("LRCLIB", WORDS, { shift: 5000 });
  const fix = c.timing.submit({ videoId: V, uid: ann, kind: "lines", lyrics: mine }, T0);
  assert.equal(c.lyricsPut(V, mine, { uid: ann }, T0), false);
  assert.equal(pick(ann, mine), false);
  c.timing.reject(fix.id, T0 + 1);
  assert.equal(pick(ann, mine, T0 + 2), false);
  assert.equal(src(), null);
  // Nor by putting times on the plain copy.
  assert.equal(c.lyricsPut(V, lyrics("LRCLIB", WORDS, { sync: "none" }), { uid: ben }, T0), true);
  assert.equal(c.lyricsPut(V, mine, { uid: ann }, T0 + 3), false);
  assert.equal(c.lyricsGet(V).lyrics.sync, "none");
  done();
});

test(`"Wrong lyrics": one vote each, gone for everyone after ${VOTES}, and it can be undone`, () => {
  const { c, src, pick, done } = setup();
  c.lyricsPut(V, GOOD, { uid: dan }, T0);
  for (let i = 0; i < 5; i++) assert.equal(c.lyricsReject(V, GOOD, ann, T0 + i), false);
  assert.equal(c.lyricsReject(V, null, null, T0), false);
  assert.equal(c.lyricsReject(V, null, ben, T0), false); // no lyrics sent: the shared copy
  assert.equal(src(), "LRCLIB");
  pick(ben, GOOD, T0 + 6); // ben changed his mind
  assert.equal(c.lyricsReject(V, GOOD, cat, T0 + 7), false);
  assert.equal(c.lyricsReject(V, GOOD, dan, T0 + 8), true);
  assert.equal(src(), null);
  assert.equal(c.lyricsPut(V, GOOD, { uid: ann }, T0 + 9), false);
  assert.equal(c.lyricsPut(V, OTHER, { uid: ann }, T0 + 9), true);
  const change = c.lyricVotes.changes()[0];
  assert.deepEqual([change.how, change.before.source], ["wrong", "LRCLIB"]);
  c.lyricVotes.undo(change.id, T0 + 10);
  assert.equal(src(), "LRCLIB");
  assert.equal(c.lyricsReject(V, GOOD, uid(9), T0 + 11), false); // the slate is clean, and it is decided
  done();
});

test("a day's limit per account, for votes and for finds", () => {
  const { c, done } = setup();
  const id = (i) => `v${String(i).padStart(10, "0")}`;
  for (let i = 0; i < VOTES_PER_DAY + 5; i++) c.lyricsPut(id(i), GOOD, { uid: ben }, T0);
  for (let i = 0; i < VOTES_PER_DAY + 5; i++) c.lyricsReject(id(i), GOOD, ann, T0 + i);
  assert.equal(c.db.prepare("SELECT COUNT(*) n FROM lyric_votes WHERE uid=?").get(ann).n, VOTES_PER_DAY);
  c.lyricsReject(id(VOTES_PER_DAY + 1), GOOD, ann, T0 + 2 * DAY);
  assert.equal(c.db.prepare("SELECT COUNT(*) n FROM lyric_votes WHERE uid=?").get(ann).n, VOTES_PER_DAY + 1);
  let stored = 0;
  for (let i = 0; i < FINDS_PER_DAY + 5; i++) if (c.lyricsPut(`w${String(i).padStart(10, "0")}`, GOOD, { uid: cat }, T0)) stored++;
  assert.equal(stored, FINDS_PER_DAY);
  done();
});

test("plain lyrics give way to timed ones with the same words; other words need votes", () => {
  const { c, src, done } = setup();
  const plain = lyrics("YouTube Music", WORDS, { sync: "none" });
  c.lyricsPut(V, plain, { uid: ann }, T0);
  assert.equal(c.lyricsPut(V, OTHER, { uid: ben }, T0), false);
  assert.equal(c.lyricsPut(V, lyrics("Unison", ["bang bang", "line two line three"], { sync: "none" }), { uid: ben }, T0), false);
  assert.equal(c.lyricsPut(V, lyrics("LRCLIB", ["Bang, bang!", "line two", "line three"]), { uid: ben }, T0 + 1), true);
  assert.equal(src(), "LRCLIB");
  assert.deepEqual(c.lyricVotes.changes()[0].before, plain);
  // Timed ones stay: another find doesn't replace them.
  assert.equal(c.lyricsPut(V, lyrics("KuGou"), { uid: cat }, T0 + 2), false);
  // The same timed lyrics found by enough people replace other plain words.
  const W = "v0000000001";
  c.lyricsPut(W, plain, { uid: ann }, T0);
  assert.deepEqual([ann, ben, cat].map((u) => c.lyricsPut(W, OTHER, { uid: u }, T0)), [false, false, true]);
  assert.equal(sameWords(plain, OTHER), false);
  done();
});

test("the dashboard: use what someone chose, or keep the copy", () => {
  const { c, src, pick, done } = setup();
  c.lyricsPut(V, GOOD, { uid: dan }, T0);
  pick(ann, OTHER);
  const [o] = c.lyricVotes.open();
  assert.deepEqual([o.shared.source, o.picks[0].lyrics.source, o.locked], ["LRCLIB", "KuGou", false]);
  assert.equal(c.lyricVotes.use(V, "nope", T0 + 1), false);
  assert.equal(c.lyricVotes.use(V, o.picks[0].exact, T0 + 1), true);
  assert.equal(src(), "KuGou");
  assert.deepEqual(c.lyricVotes.open(), []);
  c.lyricsReject(V, OTHER, ben, T0 + 2);
  assert.equal(c.lyricVotes.open()[0].wrong.length, 1);
  assert.equal(c.lyricVotes.keep(V, T0 + 3), true);
  assert.deepEqual(c.lyricVotes.open(), []);
  done();
});

test("a deleted account leaves no trace; votes stay on this server", () => {
  const { c, dir, pick, done } = setup();
  c.lyricsPut(V, GOOD, { uid: ann }, T0);
  pick(ann, OTHER);
  c.lyricVotes.forget(ann);
  for (const t of ["lyric_votes", "lyric_history"]) assert.equal(c.db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE uid=?`).get(ann).n, 0);
  assert.equal(c.lyricsGet(V).lyrics.source, "LRCLIB");
  assert.ok(!syncTables(c.db).some((t) => /votes|history/.test(t) && t.startsWith("lyric")));
  const feed = new ChangeFeed({ db: c.db, outFile: join(dir, "out.db"), origin: "home" });
  pick(ben, OTHER);
  assert.equal(feed.flush(), 0);
  feed.close();
  done();
});

test("a mirror passes on who asks; with home down nothing changes", async () => {
  const { c, src, done } = setup();
  const link = new HomeLink({ homeUrl: "http://home.test", token: "t" });
  link.post = (path, body) => handleHomeRoute(path, JSON.parse(JSON.stringify(body)), { catalog: c });
  assert.equal(await link.lyricsPut(V, GOOD, { uid: dan }), true);
  assert.equal(await link.lyricsPut(V, OTHER, { picked: true, uid: ann }), false);
  assert.equal(await link.lyricsPut(V, OTHER, { picked: true, uid: ann }), false);
  assert.equal(await link.lyricsPut(V, OTHER, { picked: true, uid: "x' OR 1" }), false);
  assert.equal(await link.lyricsPut(V, OTHER, { picked: true, uid: ben }), false);
  assert.equal(await link.lyricsPut(V, OTHER, { picked: true, uid: cat }), true);
  assert.equal(src(), "KuGou");
  for (const [u, gone] of [[ann, false], [ben, false], [cat, true]]) assert.equal(await link.lyricsReject(V, OTHER, u), gone);
  assert.equal(src(), null);
  const copy = setup();
  copy.c.lyricsPut(V, GOOD, { uid: dan }, T0);
  const down = new HomeLink({ homeUrl: "http://127.0.0.1:9", token: "t", replica: copy.c });
  await assert.rejects(down.lyricsReject(V, GOOD, ann));
  await assert.rejects(down.lyricsPut(V, OTHER, { picked: true, uid: ann }));
  assert.equal(copy.src(), "LRCLIB");
  copy.done();
  done();
});
