// Written messages, reactions and one thread of both with the songs
// (talks.js): two friends, a third one and a stranger.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AccountStore } from "../src/accounts.js";
import { Friends } from "../src/friends.js";
import { LOG_KEPT, MAX_LETTERS, MAX_TEXTS, MAX_UNITS, REACTIONS, TEXT_DAYS, cleanText } from "../src/talks.js";
import { mkdtempSync } from "./temp_dirs.mjs";

const DAY = 86_400_000;
const U = { ali: "aaaaaaaaaaaa", bahar: "bbbbbbbbbbbb", cyrus: "cccccccccccc", dara: "dddddddddddd" };
const { ali, bahar, cyrus, dara } = U;
const song = (c = "a", o = {}) => ({ id: `yt_${c.repeat(11)}`, title: `Song ${c}`, artist: "Ebi", d: 200, ...o });
const KEYS = ["direct_messages", "song_reactions", "online_status"];

/** Ali is friends with bahar and cyrus, dara with nobody. All of them have the new app. */
const make = ({ file = ":memory:", on = () => true, app = Object.values(U) } = {}) => {
  const accounts = new AccountStore({ dir: mkdtempSync(join(tmpdir(), "talks-")) });
  for (const [n, uid] of Object.entries(U)) accounts.data.users[n] = { uid };
  const clock = { t: 1_800_000_000_000 };
  const f = new Friends({ file, accounts, on: (key, uid) => KEYS.includes(key) && on(key, uid), now: () => clock.t });
  for (const other of ["bahar", "cyrus"]) {
    f.act(ali, { action: "request", user: other });
    f.act(U[other], { action: "accept", user: "ali" });
  }
  for (const uid of app) f.talks.opened(uid);
  const later = (ms = 1000) => (clock.t += ms);
  let n = 0;
  /** One writes to the other, a second after the last thing. */
  const say = (from, to, text, o = {}) => (later(), f.talks.send(from, to, { cid: String(++n).padStart(16, "0"), text, ...o }).item);
  const sing = (from, to, c, o) => (later(61_000), f.songs.send(from, to, song(c), "", o), `s${f.db.prepare("SELECT MAX(id) AS id FROM songs").get().id}`);
  return { f, t: f.talks, clock, later, say, sing };
};
const ids = (list) => list.map((i) => i.id);
const rows = (f, table) => f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
/** Every answer [uid] gets about [other], as text. */
const told = (f, uid, other) => JSON.stringify([f.talks.page(uid, other), f.talks.list(uid), f.talks.counts(uid), f.talks.news(uid), f.talks.mark(uid), f.songs.unseen(uid), f.songs.list(uid)]);

test("the word for the list of songs changes with a reaction, and never tells that a friend looked", () => {
  const { f, t, sing, later, say } = make();
  const one = sing(ali, bahar, "a");
  const words = () => [ali, bahar].map((uid) => f.marks(uid).songs);
  /** Whose word [work] changes: ali's, bahar's. */
  const changed = (work) => {
    const before = words();
    later();
    work();
    return words().map((w, i) => w !== before[i]);
  };
  assert.deepEqual(changed(() => t.react(bahar, ali, one, "🔥")), [true, true]);
  assert.deepEqual(changed(() => t.react(bahar, ali, one, "❤️")), [true, true]);
  // Ali looked: his own card is empty now, bahar gets no sign of it.
  assert.deepEqual(changed(() => t.seeNews(ali)), [true, false]);
  assert.deepEqual(changed(() => t.react(bahar, ali, one, null)), [true, true]);
  assert.deepEqual(changed(() => say(ali, bahar, "hello")), [false, false]);
});

test("songs and messages stand in one order; an answer names what it answers", () => {
  const { t, say, sing } = make();
  const first = sing(ali, bahar, "a");
  const text = say(bahar, ali, "what a voice", { replyTo: first });
  const back = sing(bahar, ali, "b", { replyTo: text.id });
  say(ali, bahar, "again!", { replyTo: back });
  const mine = t.page(ali, bahar), theirs = t.page(bahar, ali);
  assert.deepEqual(mine.items.map((i) => [i.id, i.mine, i.text ?? i.track.title, i.reply_to]), [
    [first, true, "Song a", undefined], ["t1", false, "what a voice", first], [back, false, "Song b", "t1"], ["t2", true, "again!", back],
  ]);
  assert.deepEqual(ids(theirs.items), ids(mine.items));
  assert.deepEqual(theirs.items.map((i) => i.mine), [false, true, true, false]);
  assert.deepEqual([mine.older, mine.unseen, theirs.unseen], [null, 2, 2]);
  // New ones say so; the app's own mark comes back to its writer only.
  assert.deepEqual(mine.items.map((i) => [Boolean(i.new), "cid" in i]), [[false, false], [true, false], [true, false], [false, true]]);
  // Of another talk: written without the answer.
  const elsewhere = say(cyrus, ali, "hi");
  assert.equal(elsewhere.id, "t1");
  assert.equal(say(cyrus, ali, "psst", { replyTo: first }).reply_to, undefined);
  assert.equal(say(cyrus, ali, "psst", { replyTo: "t99" }).reply_to, undefined);
});

test("the same send is one message, also long after, and after it was deleted", () => {
  const { t, later } = make();
  const once = { cid: "a".repeat(16), text: "hello" };
  const { item, again } = t.send(ali, bahar, once);
  assert.equal(again, false);
  later(3 * DAY);
  assert.deepEqual(t.send(ali, bahar, once), { item, again: true });
  assert.equal(t.page(bahar, ali).items.length, 1);
  t.remove(ali, bahar, "t1", true);
  assert.deepEqual(t.send(ali, bahar, once), { item: { id: "t1", mine: true, at: item.at, cid: once.cid, deleted: true }, again: true });
  t.remove(ali, bahar, "t1");
  assert.deepEqual(t.send(ali, bahar, once), { item: null, again: true });
  for (const cid of [undefined, "", "xyz", "A".repeat(16), 7]) assert.throws(() => t.send(ali, bahar, { cid, text: "x" }), /bad_cid/);
});

test("words: whole or refused, Persian and joined emoji as a person counts them", () => {
  assert.equal(cleanText("  سلام، می\u200Cخوام\r\nهمین  "), "سلام، می\u200Cخوام\nهمین");
  assert.equal(cleanText("a\u0000\u202eb\ud800"), "ab\ufffd");
  assert.equal(cleanText("❤️"), "❤️");
  for (const v of [null, 5, "", "  \n ", "\u200b\u200c", "\u202e", "\u3164", "\u2800 \u2800"]) assert.throws(() => cleanText(v), /bad_text/);
  assert.equal(cleanText("م".repeat(MAX_LETTERS)).length, MAX_LETTERS);
  assert.throws(() => cleanText("م".repeat(MAX_LETTERS + 1)), /too_long/);
  const flag = "\u{1F1EE}\u{1F1F7}"; // one letter, four units
  assert.equal(cleanText(flag.repeat(MAX_UNITS / 4)).length, MAX_UNITS);
  assert.throws(() => cleanText("\u{1F468}\u200D\u{1F469}\u200D\u{1F467}".repeat(600)), /too_long/);
  assert.equal(cleanText("a" + "\u0301".repeat(3000)).length, 9);
  assert.throws(() => cleanText("a".repeat(5_000_000)), /too_long/);
});

test("changes since an answer: new, edited, gone, and nothing twice", () => {
  const { f, t, say, sing } = make();
  say(ali, bahar, "one");
  const start = t.page(bahar, ali);
  assert.deepEqual(t.since(bahar, ali, start.cursor), { items: [], removed: [], quotes: [], cursor: start.cursor, unseen: 1, read: 0, muted: false, can_write: true });
  const s = sing(ali, bahar, "a");
  say(ali, bahar, "two", { replyTo: "t1" });
  t.react(ali, bahar, s, "🔥");
  const next = t.since(bahar, ali, start.cursor);
  assert.deepEqual(ids(next.items), [s, "t2"]);
  assert.deepEqual(next.items[0].reactions, { theirs: "🔥" });
  assert.deepEqual(ids(next.quotes), ["t1"]); // what t2 answers, for an app that has lost it
  // Deleted for both, removed on bahar's other device, a song ali takes back from her side only.
  t.remove(ali, bahar, "t1", true);
  t.remove(bahar, ali, "t2");
  t.remove(ali, bahar, s);
  const last = t.since(bahar, ali, next.cursor);
  assert.deepEqual([last.items, last.removed], [[{ id: "t1", mine: false, at: start.items[0].at, deleted: true }], ["t2"]]);
  const alis = t.since(ali, bahar, t.since(ali, bahar, start.cursor).cursor);
  assert.deepEqual([alis.items, alis.removed], [[], []]);
  // Songs changed by the older parts of the app are in it as well.
  f.songs.remove(bahar, Number(s.slice(1)));
  assert.deepEqual(t.since(bahar, ali, last.cursor).removed, [s]);
  for (const bad of ["", "x", "1.2.3", "a.-1", "A.1"]) assert.throws(() => t.since(bahar, ali, bad), /bad_cursor/);
});

test("many changes come in parts; too far behind, or another friendship: start anew", () => {
  const { f, t, clock } = make();
  const { cursor } = t.page(bahar, ali);
  const write = (n, from = 0) => {
    for (let i = 0; i < n; i++) {
      clock.t += 3000;
      t.send(ali, bahar, { cid: `c${String(from + i).padStart(15, "0")}`, text: `m${from + i}` });
    }
  };
  const seen = [];
  let r = { cursor, more: true }; // from before anything was said
  write(230);
  for (let i = 0; r.more; i++, assert.ok(i < 5)) {
    r = t.since(bahar, ali, r.cursor);
    seen.push(...ids(r.items));
  }
  assert.deepEqual([seen.length, new Set(seen).size, seen.at(-1)], [230, 230, "t230"]);
  assert.equal(r.cursor, t.page(bahar, ali).cursor);

  f.act(ali, { action: "remove", user: "bahar" });
  f.act(ali, { action: "request", user: "bahar" });
  clock.t += 1000;
  f.act(bahar, { action: "accept", user: "ali" });
  assert.deepEqual([t.since(bahar, ali, r.cursor).reset, t.since(bahar, ali, r.cursor).items, t.since(bahar, ali, cursor).reset], [true, [], true]);
  clock.t += DAY;
  write(1, 999);
  assert.deepEqual([t.since(bahar, ali, r.cursor).reset, ids(t.since(bahar, ali, r.cursor).items)], [true, ["t1"]]);
});

test("older ones by page: every thing once, also with songs in the same moment", () => {
  const { f, t, clock, say, sing } = make();
  const all = [];
  for (let i = 0; i < 25; i++) all.push(sing(i % 2 ? ali : bahar, i % 2 ? bahar : ali, String.fromCharCode(97 + i)), say(ali, bahar, `m${i}`).id);
  // Three songs and a message at one time.
  for (const c of ["z", "y", "x"]) f.db.prepare("INSERT INTO songs (sender, target, song, title, artist, d, note, at) VALUES (?, ?, ?, 'T', 'A', 1, '', ?)").run(bahar, ali, song(c).id, clock.t), all.push(`s${f.db.prepare("SELECT MAX(id) AS id FROM songs").get().id}`);
  all.push(t.send(ali, bahar, { cid: "e".repeat(16), text: "after" }).item.id);
  for (const limit of [1, 2, 7, 50, 100]) {
    const got = [];
    let before = null;
    do {
      const p = t.page(ali, bahar, { before, limit });
      assert.ok(p.items.length <= limit);
      got.unshift(...ids(p.items));
      before = p.older;
    } while (before);
    assert.deepEqual(got.filter((id) => id[0] === "t"), all.filter((id) => id[0] === "t"), `${limit}`);
    assert.deepEqual(got.toSorted(), all.toSorted(), `${limit}`);
  }
  assert.equal(t.page(ali, bahar).items.length, 50);
  assert.equal(t.page(ali, bahar, { limit: 1000 }).items.length, all.length);
  for (const bad of ["x", "5", "1.x1", "-1.t1"]) assert.throws(() => t.page(ali, bahar, { before: bad }), /bad_cursor/);
});

test("delete for me hides one side; for both leaves an empty place at once", () => {
  const { f, t, say } = make();
  say(ali, bahar, "secret words");
  say(bahar, ali, "ok", { replyTo: "t1" });
  t.react(bahar, ali, "t1", "😮");
  const before = told(f, bahar, ali);
  t.remove(ali, bahar, "t1");
  assert.deepEqual(ids(t.page(ali, bahar).items), ["t2"]);
  assert.deepEqual(t.page(ali, bahar).quotes, []);
  assert.equal(told(f, bahar, ali), before); // she is told nothing, not even that something changed
  assert.deepEqual(t.news(ali), []);
  assert.throws(() => t.remove(ali, bahar, "t1", true), /not_found/);

  say(ali, bahar, "another secret");
  assert.throws(() => t.remove(bahar, ali, "t3", true), /not_yours/);
  assert.throws(() => t.remove(cyrus, ali, "t3"), /not_found/);
  t.react(bahar, ali, "t3", "❤️");
  t.remove(ali, bahar, "t3", true);
  assert.deepEqual(t.page(bahar, ali).items.at(-1), { id: "t3", mine: false, at: t.page(ali, bahar).items.at(-1).at, deleted: true });
  assert.equal(t.unseen(bahar), 1);
  assert.ok(!JSON.stringify(f.db.prepare("SELECT * FROM texts").all()).includes("another"));
  assert.throws(() => t.react(bahar, ali, "t3", "❤️"), /not_found/);
  // Off both sides, one after the other: not kept any more.
  t.remove(bahar, ali, "t1");
  assert.deepEqual([rows(f, "texts"), rows(f, "reactions")], [2, 0]);
  assert.throws(() => t.remove(ali, bahar, "s1", true), /not_found/);
});

test("a song can be removed for oneself only", () => {
  const { t, sing } = make();
  const id = sing(ali, bahar, "a");
  assert.throws(() => t.remove(ali, bahar, id, true), /texts_only/);
  t.remove(bahar, ali, id);
  assert.deepEqual([t.page(bahar, ali).items, ids(t.page(ali, bahar).items)], [[], [id]]);
  t.remove(ali, bahar, id);
  assert.deepEqual(t.page(ali, bahar).items, []);
});

test("reading: up to a message, on every device; the numbers go down together", () => {
  const { f, t, say, sing } = make();
  say(ali, bahar, "one");
  const s = sing(ali, bahar, "a");
  say(ali, bahar, "two");
  say(cyrus, ali, "for ali");
  const other = t.page(bahar, ali).cursor;
  assert.deepEqual([t.unseen(bahar), f.songs.unseen(bahar), t.list(bahar)[0].unseen], [2, 1, 3]);
  t.read(bahar, ali, s);
  assert.deepEqual([t.unseen(bahar), f.songs.unseen(bahar), t.list(bahar)[0].unseen], [1, 0, 1]);
  const second = t.since(bahar, ali, other); // her other device
  assert.notEqual(second.cursor, other);
  assert.deepEqual([second.items.map((i) => [i.id, i.new]), second.unseen, second.read], [[[s, undefined]], 1, t.page(bahar, ali).items[1].at]);
  assert.deepEqual(t.page(bahar, ali).items.map((i) => Boolean(i.new)), [false, false, true]);
  t.read(bahar, ali, "t2");
  assert.deepEqual([t.unseen(bahar), t.unseen(ali)], [0, 1]);
  const mark = t.mark(bahar);
  t.read(bahar, ali, "t2");
  t.read(bahar, ali, "t99");
  assert.equal(t.mark(bahar), mark);
  assert.throws(() => t.read(bahar, ali, "nonsense"), /not_found/);
  // "Seen" of a song in the older list clears it here too.
  const next = sing(ali, bahar, "b");
  const [before, { cursor }] = [t.mark(bahar), t.page(bahar, ali)];
  f.songs.see(bahar, Number(next.slice(1)));
  assert.notEqual(t.mark(bahar), before);
  assert.deepEqual(t.since(bahar, ali, cursor).items.map((i) => [i.id, i.new]), [[next, undefined]]);
  assert.equal(t.list(bahar)[0].unseen, 0);
});

test("the list of talks: last thing, newest first, only talks with something in them", () => {
  const { f, t, say, sing, clock } = make();
  sing(ali, bahar, "a");
  say(cyrus, ali, "hey");
  assert.deepEqual(t.list(ali).map((x) => [x.user, x.last.text ?? x.last.track.title, x.unseen]), [["cyrus", "hey", 1], ["bahar", "Song a", 0]]);
  assert.equal(t.list(ali)[0].cursor, t.page(ali, cyrus).cursor);
  say(bahar, ali, "nice");
  assert.deepEqual(t.list(ali).map((x) => x.user), ["bahar", "cyrus"]);
  t.remove(ali, cyrus, "t1");
  assert.deepEqual(t.list(ali).map((x) => x.user), ["bahar"]);
  assert.deepEqual(t.list(dara), []);
  // Quiet for 90 days: messages are gone and the songs' thread has ended, as today.
  clock.t += 91 * DAY;
  assert.deepEqual([t.list(ali), t.unseen(ali), t.page(ali, bahar).items], [[], 0, []]);
  f.songs.send(ali, bahar, song("c"));
  assert.deepEqual([t.list(ali).length, t.page(ali, bahar).ended], [1, true]);
});

test("muted: nothing in the numbers or the news; only the one who muted can tell", () => {
  const { f, t, say } = make();
  say(bahar, ali, "one");
  const before = told(f, bahar, ali);
  t.mute(ali, bahar, true);
  say(ali, bahar, "x");
  t.react(bahar, ali, "t2", "🎉");
  say(bahar, ali, "two");
  assert.deepEqual([t.unseen(ali), t.counts(ali).reactions, t.news(ali), t.list(ali)[0].unseen, t.list(ali)[0].muted, t.page(ali, bahar).muted], [0, 0, [], 0, true, true]);
  assert.equal(t.page(bahar, ali).muted, false);
  assert.ok(!before.includes('"muted":true'));
  t.mute(ali, bahar, false);
  assert.deepEqual([t.unseen(ali), t.news(ali)], [2, []]); // no late news of a reaction
});

test("reactions: one each, replaced, taken away without a word, on songs and messages of both", () => {
  const { f, t, say, sing } = make();
  const s = sing(ali, bahar, "a");
  say(ali, bahar, "listen to the end");
  t.react(bahar, ali, s, "🔥");
  t.react(ali, bahar, s, "😂"); // on one's own: no news
  t.react(bahar, ali, "t1", "❤️");
  assert.deepEqual(t.page(ali, bahar).items.map((i) => i.reactions), [{ mine: "😂", theirs: "🔥" }, { theirs: "❤️" }]);
  assert.deepEqual(f.songs.list(bahar)[0].reactions, { mine: "🔥", theirs: "😂" });
  assert.deepEqual(f.songs.thread(ali, bahar).songs[0].reactions, { mine: "😂", theirs: "🔥" });
  assert.deepEqual(t.news(ali), [
    { user: "bahar", name: null, r: "❤️", id: "t1", text: "listen to the end" },
    { user: "bahar", name: null, r: "🔥", id: s, track: song("a") },
  ]);
  assert.deepEqual([t.counts(ali).reactions, t.counts(bahar).reactions], [2, 0]);
  t.react(bahar, ali, s, null); // before it was looked at: it never was
  assert.equal(t.counts(ali).reactions, 1);
  t.seeNews(ali);
  assert.deepEqual([t.news(ali), t.counts(ali).reactions], [[], 0]);
  // Another one, away and back again: the sender heard of it once.
  for (const r of ["😮", null, "❤️", null, "👏"]) t.react(bahar, ali, "t1", r);
  assert.deepEqual([t.news(ali), t.page(ali, bahar).items[1].reactions], [[], { theirs: "👏" }]);
  t.react(bahar, ali, "t1", null);
  assert.equal("reactions" in t.page(ali, bahar).items[1], false);
  for (const r of ["👍", "", "❤", 5, {}]) assert.throws(() => t.react(bahar, ali, "t1", r), /bad_reaction/);
  assert.equal(REACTIONS.length, 6);
  for (const [who, other, id] of [[cyrus, ali, s], [cyrus, ali, "t1"], [bahar, ali, "s99"], [bahar, ali, "1"], [bahar, ali, null]]) {
    assert.throws(() => t.react(who, other, id, "🔥"), /not_found/);
  }
});

test("a reaction goes with its song or message, and says nothing about one its sender removed", () => {
  const { f, t, say, sing } = make();
  const s = sing(ali, bahar, "a");
  say(ali, bahar, "bye");
  for (const id of [s, "t1"]) t.react(bahar, ali, id, "🔥");
  t.remove(ali, bahar, "t1");
  t.remove(ali, bahar, s);
  assert.deepEqual([t.news(ali), t.counts(ali).reactions], [[], 0]);
  const mark = t.mark(ali);
  t.react(bahar, ali, s, "❤️"); // she still has it; he hears nothing
  t.react(bahar, ali, "t1", "❤️");
  assert.deepEqual([t.counts(ali).reactions, t.mark(ali)], [0, mark]);
  t.remove(bahar, ali, s);
  assert.equal(rows(f, "songs"), 0);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM reactions WHERE kind = 's'").get().n, 0);
});

test("limits: 30 a minute, 500 a day, 60 reactions a minute; one that was taken is never refused", () => {
  const { t, clock, say } = make();
  for (let i = 0; i < 30; i++) t.send(ali, bahar, { cid: `a${String(i).padStart(15, "0")}`, text: "x" });
  const refused = { cid: "b".repeat(16), text: "x" };
  assert.throws(() => t.send(ali, bahar, refused), (e) => e.message === "too_many" && e.wait === 60);
  assert.equal(t.send(ali, bahar, { cid: `a${"0".repeat(15)}`, text: "x" }).again, true);
  clock.t += 61_000;
  assert.equal(t.send(ali, bahar, refused).again, false);
  for (let i = 31; i < 500; i++) {
    clock.t += 2100;
    t.send(ali, i % 2 ? bahar : cyrus, { cid: `a${String(i).padStart(15, "0")}`, text: "x" });
  }
  clock.t += 61_000;
  assert.throws(() => t.send(ali, bahar, { cid: "d".repeat(16), text: "x" }), (e) => e.message === "too_many" && e.wait === 3600);
  say(bahar, ali, "you talk a lot");
  clock.t += DAY;
  assert.equal(t.send(ali, bahar, { cid: "d".repeat(16), text: "x" }).again, false);
  for (let i = 0; i < 60; i++) t.react(ali, cyrus, "t2", REACTIONS[i % 6]);
  assert.throws(() => t.react(ali, cyrus, "t2", "🔥"), /too_many/);
  clock.t += 61_000;
  t.react(ali, cyrus, "t2", "🔥");
});

test("500 for two people, 90 days: older ones go from here, not from the devices", async () => {
  const { f, t, clock } = make();
  const { cursor } = (t.send(ali, bahar, { cid: "f".repeat(16), text: "first" }), t.page(bahar, ali));
  t.react(bahar, ali, "t1", "🔥");
  for (let i = 0; i < MAX_TEXTS + 20; i++) {
    clock.t += 200_000;
    const [a, b] = i % 2 ? [ali, bahar] : [bahar, ali];
    t.send(a, b, { cid: `a${String(i).padStart(15, "0")}`, text: `m${i}` });
  }
  assert.deepEqual([rows(f, "texts"), rows(f, "reactions")], [MAX_TEXTS, 0]);
  let r = { cursor, more: true };
  const removed = [];
  while (r.more) removed.push(...(r = t.since(bahar, ali, r.cursor)).removed);
  assert.deepEqual(removed, []); // the first is only gone from the server
  t.remove(ali, bahar, "t301", true);
  const old = t.page(bahar, ali).cursor;
  t.remove(ali, bahar, "t401", true);
  clock.t += (TEXT_DAYS + 1) * DAY;
  assert.deepEqual([t.page(ali, bahar).items, t.unseen(bahar)], [[], 0]); // not shown, though still there
  // Deleted for both before that: a device that comes late still hears it.
  assert.deepEqual([t.since(bahar, ali, old).removed, t.since(bahar, ali, old).items], [["t401"], []]);
  await t.tidy({ some: 50, pause: 0 });
  assert.equal(rows(f, "texts"), 0);
  assert.deepEqual(t.since(bahar, ali, old).removed, ["t401"]);
  // Numbers are not used again: the devices still have the old ones.
  assert.equal(t.send(ali, bahar, { cid: "9".repeat(16), text: "hello again" }).item.id, `t${MAX_TEXTS + 22}`);
});

test("the daily cleaning lets others go first and cuts long logs; an ending by an older version is one too", async () => {
  const { f, t, clock, say, sing } = make();
  say(ali, bahar, "x");
  const { cursor } = t.page(bahar, ali);
  for (let i = 0; i < LOG_KEPT + 300; i++) {
    if (i % 60 === 0) clock.t += 61_000;
    t.react(ali, bahar, "t1", REACTIONS[i % 6]);
  }
  assert.equal(t.since(bahar, ali, cursor).items.length, 1);
  await t.tidy({ pause: 0 });
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM talk_log WHERE uid = ?").get(bahar).n, LOG_KEPT);
  assert.equal(t.since(bahar, ali, cursor).reset, true);
  assert.equal(t.since(bahar, ali, t.page(bahar, ali).cursor).reset, undefined);
  const old = f.db.prepare("SELECT COUNT(*) AS n FROM talk_log").get().n;
  let free = 0;
  const other = setInterval(() => free++, 1);
  for (let i = 0; i < 300; i++) t.react(ali, bahar, "t1", REACTIONS[i % 6], (clock.t += 2000));
  await t.tidy({ pause: 2 });
  clearInterval(other);
  assert.ok(free > 2 && f.db.prepare("SELECT COUNT(*) AS n FROM talk_log").get().n < old + 300);
  // Unfriended by a version that knows no messages.
  say(ali, cyrus, "left behind");
  sing(ali, cyrus, "a");
  f.db.exec(`DELETE FROM friends WHERE friend = '${cyrus}' OR uid = '${cyrus}'; DELETE FROM songs WHERE target = '${cyrus}'`);
  for (const table of ["texts", "talks", "talk_log"]) assert.ok(!JSON.stringify(f.db.prepare(`SELECT * FROM ${table}`).all()).includes(cyrus), table);
  assert.equal(rows(f, "texts"), 1);
});

test("the end of a friendship, a block and a deleted account take everything of the two at once", () => {
  for (const end of [(f) => f.act(bahar, { action: "remove", user: "ali" }), (f) => f.act(ali, { action: "block", user: "bahar" }), (f) => f.removeAll(bahar)]) {
    const { f, t, say, sing } = make();
    const s = sing(ali, bahar, "a");
    say(bahar, ali, "words");
    say(ali, cyrus, "other words");
    for (const [a, b, id] of [[ali, bahar, "t1"], [bahar, ali, s]]) t.react(a, b, id, "🔥");
    t.mute(bahar, ali, true);
    const { cursor } = t.page(ali, bahar);
    end(f);
    for (const table of ["texts", "talks", "talk_log", "reactions", "songs", "mutes"]) assert.ok(!JSON.stringify(f.db.prepare(`SELECT * FROM ${table}`).all()).includes(bahar), table);
    assert.deepEqual([t.list(ali).map((x) => x.user), t.counts(ali), t.news(ali)], [["cyrus"], { texts: 0, reactions: 0 }, []]);
    assert.equal(t.page(cyrus, ali).items.length, 1);
    assert.equal(t.since(ali, bahar, cursor).reset, true);
  }
});

test("a report: the message and up to ten before it, as the reporter sees them, once", () => {
  const { t, say, sing } = make();
  for (let i = 0; i < 12; i++) say(i % 2 ? ali : bahar, i % 2 ? bahar : ali, `m${i}`);
  sing(ali, bahar, "a");
  t.remove(bahar, ali, "t12"); // she took it off: not shown to anybody through her
  t.remove(bahar, ali, "t11", true);
  say(ali, bahar, "rude");
  say(ali, bahar, "after it");
  const got = [];
  const write = (r) => void got.push(r);
  assert.throws(() => t.report(ali, bahar, "t13", write), /not_found/); // his own
  assert.throws(() => t.report(cyrus, ali, "t13", write), /not_found/);
  assert.throws(() => t.report(bahar, ali, "t12", write), /not_found/);
  assert.throws(() => t.report(bahar, ali, "t13", () => false), /too_many/); // it could not be kept
  assert.equal(t.report(bahar, ali, "t13", write), true);
  assert.equal(t.report(bahar, ali, "t13", write), false);
  assert.equal(got.length, 1);
  const [{ from, by, said }] = got;
  assert.deepEqual([from, by, said.length], ["ali", "bahar", 11]);
  assert.deepEqual(said.at(-1), { user: "ali", at: said.at(-1).at, text: "rude" });
  assert.deepEqual(said.at(-2), { user: "ali", at: said.at(-2).at, song: song("a"), text: "" });
  assert.deepEqual([said.at(-3).user, said.at(-3).deleted, "text" in said.at(-3)], ["bahar", true, false]);
  assert.ok(!JSON.stringify(said).includes("m11"));
});

test("one's own data: everything one wrote, nothing the others did", async () => {
  const { t, say } = make();
  say(ali, bahar, "to bahar");
  say(bahar, ali, "her words");
  say(ali, cyrus, "to cyrus");
  t.remove(ali, cyrus, "t1"); // still at cyrus', so still his
  const mine = await t.mine(ali);
  assert.deepEqual(mine.map((x) => [x.user, x.texts.map((y) => y.text)]).sort(), [["bahar", ["to bahar"]], ["cyrus", ["to cyrus"]]]);
  t.remove(ali, bahar, "t1", true);
  assert.deepEqual((await t.mine(ali)).map((x) => x.user), ["cyrus"]);
  for (let i = 0; i < 3; i++) await t.mine(ali);
  await assert.rejects(t.mine(ali), /too_many/);
});

test("only to somebody whose app shows messages; a switch that goes off keeps what was said", () => {
  const off = new Set();
  const { f, t, say } = make({ app: [ali, bahar], on: (key, uid) => !off.has(`${key} ${uid}`) });
  assert.deepEqual([t.page(ali, cyrus).can_write, t.page(ali, bahar).can_write], [false, true]);
  assert.throws(() => say(ali, cyrus, "hi"), /not_for_them/);
  t.opened(cyrus); // the new app asked for the talks
  say(ali, cyrus, "hi");
  off.add(`direct_messages ${bahar}`);
  assert.throws(() => say(ali, bahar, "hi"), /not_for_them/);
  off.clear();
  say(ali, bahar, "hi");
  off.add(`direct_messages ${bahar}`).add(`song_reactions ${bahar}`);
  assert.deepEqual([t.counts(bahar), t.marks(bahar)], [{}, null]);
  off.clear();
  assert.deepEqual([t.page(bahar, ali).items.length, rows(f, "texts")], [1, 2]);
});

test("a message is written down whole or not at all", () => {
  const { f, t, say } = make();
  f.db.exec("CREATE TEMP TRIGGER broken BEFORE INSERT ON sent_marks BEGIN SELECT RAISE(ABORT, 'full'); END");
  const mark = t.mark(bahar);
  assert.throws(() => say(ali, bahar, "x"));
  assert.deepEqual([rows(f, "texts"), t.mark(bahar), rows(f, "talk_log")], [0, mark, 0]);
  f.db.exec("DROP TRIGGER broken");
  assert.equal(say(ali, bahar, "x").id, "t1");
});

test("a clock that goes back does not mix up the order", () => {
  const { t, clock } = make();
  const send = (cid, text) => t.send(ali, bahar, { cid: cid.repeat(16), text });
  send("a", "one");
  clock.t -= 5 * 60_000;
  send("b", "two");
  send("c", "three");
  assert.deepEqual(t.page(ali, bahar).items.map((i) => i.text), ["one", "two", "three"]);
  t.read(bahar, ali, "t2");
  assert.equal(t.unseen(bahar), 1);
});

test("a database of the version before opens with its songs, and that version can go on with it", () => {
  const file = join(mkdtempSync(join(tmpdir(), "talks-old-")), "friends.db");
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE songs (id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, target TEXT NOT NULL,
    song TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL, d INTEGER NOT NULL, note TEXT NOT NULL,
    at INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0, told INTEGER NOT NULL DEFAULT 0);
    INSERT INTO songs (sender, target, song, title, artist, d, note, at) VALUES
    ('${ali}', '${bahar}', 'yt_aaaaaaaaaaa', 'Old', 'Ebi', 1, '', 1799999000000)`);
  old.close();
  const { f, t, say } = make({ file });
  const page = t.page(bahar, ali);
  assert.deepEqual([page.items.map((i) => i.track.title), page.unseen, t.list(bahar)[0].last.track.title], [["Old"], 1, "Old"]);
  assert.deepEqual(t.since(bahar, ali, page.cursor).items, []);
  t.react(bahar, ali, "s1", "🔥");
  say(bahar, ali, "I remember this", { replyTo: "s1" });
  assert.deepEqual(t.page(ali, bahar).items.map((i) => i.id), ["s1", "t1"]);
  const { cursor } = t.page(ali, bahar);
  f.db.close();
  const before = new DatabaseSync(file); // the older version's own statement
  before.prepare("INSERT INTO songs (sender, target, song, title, artist, d, note, at) VALUES (?, ?, 'yt_bbbbbbbbbbb', 'New', 'A', 1, '', ?)").run(bahar, ali, 1_800_000_100_000);
  before.close();
  const accounts = f.accounts;
  const again = new Friends({ file, accounts, on: () => true, now: () => 1_800_000_200_000 });
  assert.deepEqual(again.talks.since(ali, bahar, cursor).items.map((i) => i.track.title), ["New"]);
});

test("200 friends, 500 messages with one of them: every answer stays quick", (c) => {
  const { f, t, clock } = make();
  const many = Array.from({ length: 198 }, (_, i) => (i + 1).toString(16).padStart(12, "0"));
  f.together(() => many.forEach((uid, i) => {
    f.accounts.data.users[`friend${i}`] = { uid };
    f.db.prepare("INSERT INTO friends VALUES (?, ?, 1), (?, ?, 1)").run(ali, uid, uid, ali);
    t.opened(uid);
  }));
  for (const [i, uid] of many.entries()) {
    clock.t += 100_000;
    f.songs.send(ali, uid, song("a"));
    t.send(uid, ali, { cid: String(i).padStart(16, "0"), text: "hello" });
  }
  for (let i = 0; i < MAX_TEXTS; i++) {
    clock.t += 200_000;
    const [a, b] = i % 2 ? [ali, bahar] : [bahar, ali];
    t.send(a, b, { cid: `a${String(i).padStart(15, "0")}`, text: "Some words of an ordinary length, like people write." });
    t.react(b, a, `t${i + 1}`, "🔥");
  }
  const { cursor } = t.page(ali, bahar);
  const took = {};
  for (const [name, most, work] of [
    ["list", 40, () => assert.equal(t.list(ali).length, 199)],
    ["thread", 20, () => assert.equal(t.page(ali, bahar).items.length, 50)],
    ["nothing new", 5, () => assert.equal(t.since(ali, bahar, cursor).items.length, 0)],
    ["numbers", 10, () => assert.deepEqual(t.counts(ali), { texts: 448, reactions: 250 })],
    ["mark", 5, () => t.mark(ali)],
  ]) {
    const times = Array.from({ length: 15 }, () => {
      const at = performance.now();
      work();
      return performance.now() - at;
    }).sort((a, b) => a - b);
    took[name] = `${times[7].toFixed(2)} ms`;
    assert.ok(times[7] < most, `${name}: ${took[name]}`); // far above what it takes, for a busy machine
  }
  c.diagnostic(JSON.stringify(took));
});

test("what is deleted is not left in the file", () => {
  const file = join(mkdtempSync(join(tmpdir(), "talks-file-")), "friends.db");
  const { f, t, say, later } = make({ file });
  for (let i = 0; i < 60; i++, later(2000)) say(ali, i % 2 ? bahar : cyrus, `${i % 2 ? "bahars" : "cyruss"} secret ${"x".repeat(900)}`);
  say(ali, bahar, "one more secret");
  const inFile = (words) => [file, `${file}-wal`].some((x) => readFileSync(x).includes(words));
  assert.ok(inFile("one more secret") && inFile("bahars secret"));
  t.remove(ali, bahar, "t31", true);
  assert.ok(!inFile("one more secret"));
  f.act(bahar, { action: "remove", user: "ali" });
  assert.ok(!inFile("bahars secret") && inFile("cyruss secret"));
});
