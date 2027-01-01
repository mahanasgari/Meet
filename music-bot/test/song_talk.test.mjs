import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AccountStore } from "../src/accounts.js";
import { MAX_KEPT, TALK_IDLE_DAYS, TALK_SHOWN } from "../src/friend_songs.js";
import { Friends } from "../src/friends.js";
import { startServer } from "./real_server.mjs";

const DAY = 86_400_000;
const U = { ali: "aaaaaaaaaaaa", bahar: "bbbbbbbbbbbb", cyrus: "cccccccccccc" };
const song = (c = "a", o = {}) => ({ id: `yt_${c.repeat(11)}`, title: `Song ${c}`, artist: "Ebi", d: 200, ...o });
const nth = (i) => ({ ...song(), id: `yt_${String(i).padStart(11, "x")}` });

const make = ({ threads, file = ":memory:" } = {}) => {
  const accounts = new AccountStore({ dir: mkdtempSync(join(tmpdir(), "talk-")) });
  for (const [n, uid] of Object.entries(U)) accounts.data.users[n] = { uid };
  const clock = { t: 1_800_000_000_000 };
  const f = new Friends({ file, accounts, threads, now: () => clock.t });
  for (const other of ["bahar", "cyrus"]) {
    f.act(U.ali, { action: "request", user: other });
    f.act(U[other], { action: "accept", user: "ali" });
  }
  const later = (ms = 61_000) => (clock.t += ms);
  return { f, s: f.songs, clock, later };
};

test("both sides in one thread, an answer points at its song, no seen marks of the other", () => {
  const { s, later } = make();
  s.send(U.ali, U.bahar, song("a"), "hi");
  const first = s.thread(U.bahar, U.ali).songs[0];
  later();
  s.send(U.bahar, U.ali, song("b"), "", { replyTo: first.id });
  later();
  s.send(U.ali, U.cyrus, song("c"));
  const mine = s.thread(U.ali, U.bahar);
  assert.deepEqual(mine.songs.map((x) => [x.mine, x.track.id[3], x.reply_to]), [[true, "a", undefined], [false, "b", first.id]]);
  assert.equal("seen" in mine.songs[0], false);
  assert.equal(mine.songs[1].seen, false);
  // Someone else's song cannot be answered into this thread.
  later();
  s.send(U.bahar, U.ali, song("d"), "", { replyTo: s.thread(U.ali, U.cyrus).songs[0].id });
  assert.equal(s.thread(U.ali, U.bahar).songs.at(-1).reply_to, undefined);
  const list = s.threadList(U.ali);
  assert.deepEqual(list.map((t) => [t.user, t.unseen, t.songs.length]), [["bahar", 2, 3], ["cyrus", 0, 1]]);
  s.seeFrom(U.ali, U.bahar, 999);
  assert.equal(s.unseen(U.ali), 0);
});

test("remove for me hides one side only; hidden by both it is deleted", () => {
  const { s, f } = make();
  s.send(U.ali, U.bahar, song());
  const { id } = s.thread(U.ali, U.bahar).songs[0];
  s.hide(U.cyrus, id); // not theirs
  assert.equal(s.thread(U.ali, U.bahar).songs.length, 1);
  s.hide(U.ali, id);
  assert.equal(s.thread(U.ali, U.bahar).songs.length, 0);
  assert.equal(s.thread(U.bahar, U.ali).songs.length, 1);
  assert.equal(s.list(U.bahar).length, 1);
  s.remove(U.bahar, id); // "Remove from this list"
  assert.equal(s.list(U.bahar).length, 0);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM songs").get().n, 0);
});

test("the same send is taken once, also long after and after it was removed", () => {
  const { s, later } = make();
  const cid = "0123456789abcdef";
  assert.equal(s.send(U.ali, U.bahar, song(), "", { cid }), true);
  later(3 * DAY);
  assert.equal(s.send(U.ali, U.bahar, song(), "", { cid }), false);
  s.remove(U.bahar, s.list(U.bahar)[0].id);
  assert.equal(s.send(U.ali, U.bahar, song(), "", { cid }), false);
  assert.equal(s.list(U.bahar).length, 0);
  // Removed, then sent anew within a minute: it arrives.
  s.send(U.ali, U.bahar, song("b"));
  s.remove(U.bahar, s.list(U.bahar)[0].id);
  assert.equal(s.send(U.ali, U.bahar, song("b")), true);
  assert.equal(s.list(U.bahar).length, 1);
});

test("muted: no notice, no red number, still there; the sender cannot tell", () => {
  const { s, later } = make();
  s.mute(U.bahar, U.ali, true);
  assert.equal(s.send(U.ali, U.bahar, song()), true);
  assert.deepEqual(s.take(U.bahar), []);
  assert.equal(s.unseen(U.bahar), 0);
  assert.equal(s.list(U.bahar).length, 1);
  assert.equal(s.thread(U.bahar, U.ali).muted, true);
  assert.equal(s.thread(U.ali, U.bahar).muted, false);
  s.mute(U.bahar, U.ali, false);
  assert.deepEqual(s.take(U.bahar), []); // no late notices
  later();
  s.send(U.ali, U.bahar, song("b"));
  assert.equal(s.take(U.bahar).length, 1);
});

test("with threads off for them a mute does nothing", () => {
  const { s } = make({ threads: () => false });
  s.mute(U.bahar, U.ali, true);
  s.send(U.ali, U.bahar, song());
  assert.equal(s.unseen(U.bahar), 1);
  assert.equal(s.take(U.bahar).length, 1);
});

test("a thread ends after 90 days without a song; From friends keeps them", () => {
  const { s, later } = make();
  s.send(U.ali, U.bahar, song("a"));
  later((TALK_IDLE_DAYS - 1) * DAY);
  s.send(U.bahar, U.ali, song("b"));
  later((TALK_IDLE_DAYS - 1) * DAY);
  assert.equal(s.thread(U.ali, U.bahar).songs.length, 2);
  later(2 * DAY);
  assert.deepEqual(s.thread(U.ali, U.bahar), { songs: [], older: false, muted: false });
  assert.deepEqual(s.threadList(U.ali), []);
  assert.equal(s.list(U.bahar).length, 1);
  s.send(U.ali, U.bahar, song("c")); // a new one starts
  const t = s.thread(U.ali, U.bahar);
  assert.deepEqual([t.songs.length, t.older], [1, true]);
});

test("a thread shows its newest 100; the receiver's 200 stay the limit", () => {
  const { s, f, later } = make();
  for (let i = 0; i < MAX_KEPT + 10; i++) {
    later();
    s.send(U.ali, U.bahar, nth(i));
    if (i < 5) s.remove(U.bahar, s.list(U.bahar)[0].id);
  }
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM songs").get().n, MAX_KEPT);
  assert.equal(s.list(U.bahar).length, MAX_KEPT);
  const t = s.thread(U.ali, U.bahar);
  assert.deepEqual([t.songs.length, t.older], [TALK_SHOWN, true]);
});

test("unfriend, block and account deletion take everything", () => {
  const { s, f } = make();
  const rows = (table) => f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  s.send(U.ali, U.bahar, song(), "words", { cid: "a".repeat(16) });
  s.mute(U.bahar, U.ali, true);
  s.report(U.bahar, s.list(U.bahar)[0].id, () => true);
  f.act(U.bahar, { action: "block", user: "ali" });
  assert.deepEqual([rows("songs"), rows("mutes"), s.threadList(U.ali).length], [0, 0, 0]);
  s.send(U.ali, U.cyrus, song(), "w", { cid: "b".repeat(16) });
  s.mute(U.cyrus, U.ali, true);
  f.removeAll(U.ali);
  assert.deepEqual(["songs", "mutes", "sent_marks", "word_reports"].map(rows), [0, 0, 0, 0]);
});

test("reporting words: only ones sent to them, once, not without words", () => {
  const { s, later } = make();
  s.send(U.ali, U.bahar, song(), "rude");
  later();
  s.send(U.ali, U.bahar, song("b"));
  const [quiet, loud] = s.list(U.bahar);
  const written = [];
  const write = (r) => written.push(r) > 0;
  assert.throws(() => s.report(U.cyrus, loud.id, write), /not_found/);
  assert.throws(() => s.report(U.bahar, quiet.id, write), /not_found/);
  assert.throws(() => s.report(U.bahar, loud.id, () => false), /too_many/); // no room: it can be tried again
  s.report(U.bahar, loud.id, write);
  s.report(U.bahar, loud.id, write);
  assert.deepEqual(written, [{ about: U.ali, words: "rude" }]);
});

test("a database of the last version gets the new columns and keeps its songs", () => {
  const file = join(mkdtempSync(join(tmpdir(), "talk-old-")), "friends.db");
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE songs (id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, target TEXT NOT NULL,
    song TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL, d INTEGER NOT NULL, note TEXT NOT NULL,
    at INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0, told INTEGER NOT NULL DEFAULT 0);
    INSERT INTO songs (sender, target, song, title, artist, d, note, at) VALUES
    ('${U.ali}', '${U.bahar}', 'yt_aaaaaaaaaaa', 'Old', 'Ebi', 1, '', 1800000000000)`);
  old.close();
  const { s } = make({ file });
  assert.equal(s.list(U.bahar)[0].track.title, "Old");
  assert.equal(s.thread(U.ali, U.bahar).songs.length, 1);
});

test("words: 200 letters as the app counts them, never half of one", () => {
  const { s, later } = make();
  const said = (note) => (later(), s.send(U.ali, U.bahar, song(), note), s.list(U.bahar)[0].note);
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
  assert.equal(said(family.repeat(200)), family.repeat(200));
  assert.equal(said(family.repeat(201)), family.repeat(200));
  const half = "می\u200Cخوام "; // the half-space belongs to its letter
  assert.equal(said(`  ${half.repeat(28)}  `), half.repeat(28).trim());
  assert.equal([...new Intl.Segmenter().segment(said("\u{1F1EE}\u{1F1F7}".repeat(300)))].length, 200);
  assert.ok(said("a" + "\u064B".repeat(50_000)).length <= 3200); // one letter with a pile of marks
});

test("sent again within a minute: one song, wherever either side took it off", () => {
  const { s } = make();
  s.send(U.bahar, U.ali, song("q"));
  const theirs = s.list(U.ali)[0].id;
  s.send(U.ali, U.bahar, song());
  s.hide(U.ali, s.thread(U.ali, U.bahar).songs.at(-1).id);
  // The sender took it off their side and sends it again, as an answer now.
  assert.equal(s.send(U.ali, U.bahar, song(), "", { replyTo: theirs }), false);
  const mine = () => s.thread(U.ali, U.bahar).songs.filter((x) => x.mine);
  assert.deepEqual(mine().map((x) => x.reply_to), [theirs]);
  // The receiver took it off: it arrives anew, and the sender sees one song, as always.
  s.remove(U.bahar, s.list(U.bahar)[0].id);
  assert.equal(s.send(U.ali, U.bahar, song()), true);
  assert.equal(s.list(U.bahar).length, 1);
  assert.equal(mine().length, 1);
});

test("a send is written down whole or not at all", () => {
  const { s, f } = make();
  f.db.exec("CREATE TEMP TRIGGER broken BEFORE INSERT ON sent_marks BEGIN SELECT RAISE(ABORT, 'full'); END");
  assert.throws(() => s.send(U.ali, U.bahar, song(), "", { cid: "d".repeat(16) }));
  assert.equal(s.list(U.bahar).length, 0); // the app sends it again: it must not be there twice
  f.db.exec("DROP TRIGGER broken");
  assert.equal(s.send(U.ali, U.bahar, song(), "", { cid: "d".repeat(16) }), true);
});

test("a muted friend's songs say so to their receiver only", () => {
  const { s } = make();
  s.send(U.ali, U.bahar, song());
  assert.equal("quiet" in s.list(U.bahar)[0], false);
  s.mute(U.bahar, U.ali, true);
  assert.equal(s.list(U.bahar)[0].quiet, true);
  assert.equal(JSON.stringify([s.thread(U.ali, U.bahar), s.threadList(U.ali), s.list(U.ali)]).includes("quiet"), false);
  const off = make({ threads: () => false }).s;
  off.mute(U.bahar, U.ali, true);
  off.send(U.ali, U.bahar, song());
  assert.equal("quiet" in off.list(U.bahar)[0], false);
});

test("the list of threads: a busy friend hides no other thread; new ones far down count", () => {
  const { s, f, later } = make();
  s.send(U.cyrus, U.ali, song("c"));
  const add = f.db.prepare("INSERT INTO songs (sender, target, song, title, artist, d, note, at) VALUES (?, ?, 'yt_zzzzzzzzzzz', 'T', 'A', 1, '', ?)");
  for (let i = 0; i < 2100; i++) add.run(U.ali, U.bahar, later(1000));
  assert.deepEqual(s.threadList(U.ali).map((t) => [t.user, t.unseen, t.songs.length]), [["bahar", 0, 4], ["cyrus", 1, 1]]);
  // The newest few taken off: the ones before them show.
  for (const { id } of s.thread(U.ali, U.bahar).songs.slice(-10)) s.hide(U.ali, id);
  assert.equal(s.threadList(U.ali)[0].songs.length, 4);
  // One of theirs under many of mine is still new.
  s.send(U.cyrus, U.ali, song("d"));
  for (let i = 0; i < 20; i++) add.run(U.ali, U.cyrus, later(1000));
  assert.equal(s.threadList(U.ali)[0].unseen, 2);
  // Not looked at, but the thread they were in has ended: nothing new in this one.
  later((TALK_IDLE_DAYS + 1) * DAY);
  assert.deepEqual(s.threadList(U.ali), []);
  s.send(U.cyrus, U.ali, song("e"));
  assert.deepEqual(s.threadList(U.ali).map((t) => [t.user, t.unseen, t.songs.length]), [["cyrus", 1, 1]]);
});

let server;
const who = {};
before(async () => {
  server = await startServer();
  await server.setMode("open");
  for (const [i, name] of ["ali_t", "bahar_t"].entries()) {
    const code = (await server.invite(name)).code;
    const r = await server.register({ username: name, inviteCode: code }, { ip: `5.3.2.${i + 1}` });
    who[name] = { token: r.body.token };
  }
  for (const u of (await server.admin("GET", "/admin/invites")).body.invites) await server.admin("POST", "/admin/api/access", { uid: u.uid, group: "team" });
  await server.post("/account/friends", { action: "request", user: "bahar_t" }, who.ali_t);
  await server.post("/account/friends", { action: "accept", user: "ali_t" }, who.bahar_t);
});
after(() => server?.stop());

test("through the real server: nothing new while the switch is off, the thread when on", async () => {
  const [ali, bahar] = [who.ali_t, who.bahar_t];
  const songs = (u, body) => server.post("/account/friends/songs", body, u);
  const get = (q, u) => server.call("GET", `/account/friends/songs${q}`, undefined, u);
  assert.equal((await songs(ali, { action: "send", user: "bahar_t", song: song(), cid: "c".repeat(16) })).status, 200);
  assert.ok((await get("?with=ali_t", bahar)).body.songs); // the plain list
  assert.equal((await get("?with=ali_t", bahar)).body.talk, undefined);
  assert.deepEqual(Object.keys((await get("?threads=1&news=1", bahar)).body), ["songs", "unseen"]);

  await server.admin("POST", "/admin/api/features", { key: "direct_messages", audience: "team" });
  const talk = (await get("?with=ali_t", bahar)).body.talk;
  assert.equal(talk.songs.length, 1);
  assert.equal((await songs(bahar, { action: "send", user: "ali_t", song: song("b"), reply_to: talk.songs[0].id })).status, 200);
  const threads = (await get("?threads=1", ali)).body.threads;
  assert.deepEqual([threads[0].user, threads[0].unseen, threads[0].songs.length], ["bahar_t", 1, 2]);
  assert.equal((await get("?with=nobody", ali)).status, 404);
  assert.equal((await server.post("/account/friends/talk", { action: "mute", user: "bahar_t" }, ali)).status, 200);
  assert.equal((await get("?threads=1", ali)).body.threads[0].muted, true);
  assert.equal((await get("", ali)).body.unseen, 0);
  assert.equal((await songs(bahar, { action: "remove", id: talk.songs[0].id })).status, 200);
  assert.equal((await get("?with=bahar_t", ali)).body.talk.songs.length, 2);
});

test("through the real server: 200 joined emoji with a long Persian title fit", async () => {
  const [ali, bahar] = [who.ali_t, who.bahar_t];
  const note = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}".repeat(200);
  const r = await server.post("/account/friends/songs", { action: "send", user: "bahar_t", song: song("e", { title: "ش".repeat(200) }), note, cid: "e".repeat(16) }, ali);
  assert.equal(r.status, 200);
  const got = (await server.call("GET", "/account/friends/songs", undefined, bahar)).body.songs[0];
  assert.equal(got.note, note);
});
