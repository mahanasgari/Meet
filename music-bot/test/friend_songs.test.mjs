import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { MAX_KEPT, monthsOf, topArtists } from "../src/friend_songs.js";
import { Friends } from "../src/friends.js";
import { startServer } from "./real_server.mjs";

const U = { ali: "aaaaaaaaaaaa", bahar: "bbbbbbbbbbbb" };
const song = (c = "a", o = {}) => ({ id: `yt_${c.repeat(11)}`, title: `Song ${c}`, artist: "Ebi", d: 200, ...o });
const make = () => {
  const accounts = new AccountStore({ dir: mkdtempSync(join(tmpdir(), "fs-")) });
  for (const [n, uid] of Object.entries(U)) accounts.data.users[n] = { uid };
  const clock = { t: 1_000_000_000 };
  const f = new Friends({ file: ":memory:", accounts, now: () => clock.t });
  f.act(U.ali, { action: "request", user: "bahar" });
  f.act(U.bahar, { action: "accept", user: "ali" });
  return { f, s: f.songs, clock };
};

test("a sent song: told once, unseen until looked at, twice in a minute is one", () => {
  const { s, clock } = make();
  assert.equal(s.send(U.ali, U.bahar, song(), "  listen to this  "), true);
  assert.equal(s.send(U.ali, U.bahar, song(), "again"), false);
  assert.equal(s.unseen(U.bahar), 1);
  assert.equal(s.list(U.bahar)[0].note, "again"); // words added to it are kept
  s.send(U.ali, U.bahar, song(), "listen to this");
  const [got] = s.take(U.bahar);
  assert.deepEqual([got.user, got.track.title, got.note, got.seen], ["ali", "Song a", "listen to this", false]);
  assert.deepEqual(s.take(U.bahar), []);
  clock.t += 61_000;
  s.send(U.ali, U.bahar, song("b"));
  s.see(U.bahar, got.id); // the one that came meanwhile stays new
  assert.deepEqual(s.list(U.bahar).map((x) => [x.track.id, x.seen]), [["yt_bbbbbbbbbbb", false], ["yt_aaaaaaaaaaa", true]]);
  s.remove(U.ali, got.id); // not hers to remove
  assert.equal(s.list(U.bahar).length, 2);
  s.remove(U.bahar, got.id);
  assert.equal(s.list(U.bahar).length, 1);
});

test("only songs everyone can open, with limits", () => {
  const { s, clock } = make();
  for (const bad of [null, {}, song("a", { id: "up_123" }), song("a", { title: " " }), { ...song(), id: "yt_short" }]) {
    assert.throws(() => s.send(U.ali, U.bahar, bad), /bad_song/);
  }
  s.send(U.ali, U.bahar, song("a", { d: "x", title: "t".repeat(500) }), "n".repeat(900));
  const [x] = s.list(U.bahar);
  assert.deepEqual([x.track.title.length, x.track.d, x.note.length], [200, 0, 200]);
  for (let i = 0; i < MAX_KEPT + 20; i++) {
    clock.t += 61_000;
    s.send(U.ali, U.bahar, song());
  }
  assert.equal(s.list(U.bahar).length, MAX_KEPT);
  assert.throws(() => {
    for (let i = 0; i < 70; i++) s.send(U.ali, U.bahar, { ...song(), id: `yt_${String(i).padStart(11, "x")}` });
  }, /too_many/);
});

test("the songs go with the friendship, a block and the account", () => {
  for (const end of [(f) => f.act(U.bahar, { action: "remove", user: "ali" }), (f) => f.act(U.ali, { action: "block", user: "bahar" }), (f) => f.removeAll(U.ali)]) {
    const { f, s } = make();
    s.send(U.ali, U.bahar, song());
    end(f);
    assert.deepEqual([s.list(U.bahar), s.unseen(U.bahar), s.take(U.bahar)], [[], 0, []]);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM songs").get().n, 0);
  }
});

test("top artists: 30 days, real plays, never uploads", () => {
  const now = Date.UTC(2026, 11, 10);
  const at = now - 86_400_000;
  const p = (a, o = {}) => ({ id: song().id, a, at, s: 100, ...o });
  assert.deepEqual(monthsOf(now), ["2026-11", "2026-12"]);
  assert.deepEqual(
    topArtists({ "2026-12": [p("Ebi"), p("ebi"), p("Yas"), p("Skipped", { s: 5 }), p("Mine", { id: "up_1" }), p("Old", { at: now - 40 * 86_400_000 }), p("Gone", { del: 1 })] }, now),
    [{ name: "Ebi", plays: 2 }, { name: "Yas", plays: 1 }],
  );
});

let s;
const who = {};
before(async () => {
  s = await startServer();
  await s.setMode("open");
  for (const [i, name] of ["ali_s", "bahar_s", "cyrus_s"].entries()) {
    const code = (await s.invite(name)).code;
    const r = await s.register({ username: name, inviteCode: code }, { ip: `5.3.2.${i + 1}` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    who[name] = { token: r.body.token };
  }
  for (const u of (await s.admin("GET", "/admin/invites")).body.invites) await s.admin("POST", "/admin/api/access", { uid: u.uid, group: "team" });
});
after(() => s?.stop());

test("through the real server: send, hear of it, see, a friend's page", async () => {
  const [ali, bahar, cyrus] = [who.ali_s, who.bahar_s, who.cyrus_s];
  const get = (path, u) => s.call("GET", path, undefined, u);
  const songs = (u, body) => s.post("/account/friends/songs", body, u);
  assert.equal((await songs(ali, { action: "send", user: "bahar_s", song: song() })).status, 404); // not friends yet
  await s.post("/account/friends", { action: "request", user: "bahar_s" }, ali);
  await s.post("/account/friends", { action: "accept", user: "ali_s" }, bahar);
  assert.equal((await songs(ali, { action: "send", user: "bahar_s", song: { id: "up_1", title: "x" } })).status, 400);
  assert.equal((await songs(ali, { action: "dance" })).status, 400);

  const poll = (u, o = {}) => s.post("/connect/poll", { device: "d1", name: "Phone", platform: "android", wait: 0, ...o }, u);
  // An app that waits on its poll hears of it at once.
  const first = (await poll(bahar)).body;
  const waiting = poll(bahar, { wait: 10_000, known: first.key });
  await new Promise((r) => setTimeout(r, 300));
  const t0 = Date.now();
  assert.equal((await songs(ali, { action: "send", user: "bahar_s", song: song(), note: "hi" })).status, 200);
  const [cmd] = (await waiting).body.commands;
  assert.deepEqual([cmd.cmd, cmd.args.user, cmd.args.track.title, cmd.args.note], ["song", "ali_s", "Song a", "hi"]);
  assert.ok(Date.now() - t0 < 5000);

  assert.equal((await get("/account/me", bahar)).body.friends.songs, 1);
  const list = (await get("/account/friends/songs", bahar)).body;
  assert.deepEqual([list.unseen, list.songs.length], [1, 1]);
  assert.equal((await songs(bahar, { action: "seen", id: list.songs[0].id })).body.unseen, 0);

  // Top artists only after a yes; strangers get nothing.
  const page = async (u, user) => get(`/account/friends/person?user=${user}`, u);
  assert.equal((await page(cyrus, "ali_s")).status, 404);
  assert.equal((await page(bahar, "ali_s")).body.artists, null);
  assert.equal((await s.post("/account/friends/show", { artists: "yes" }, ali)).status, 400);
  assert.deepEqual((await s.post("/account/friends/show", { artists: true }, ali)).body, { artists: true });
  const open = (await page(bahar, "ali_s")).body;
  assert.deepEqual([open.username, open.now, open.artists, open.playlists], ["ali_s", null, [], []]);
  assert.deepEqual((await get("/account/friends", ali)).body.shows, { artists: true });
  await s.post("/account/friends/show", { artists: false }, ali);
  assert.equal((await page(bahar, "ali_s")).body.artists, null);
});

test("full: whoever sent the most makes room, one friend can't push the others out", () => {
  const { f, s, clock } = make();
  const cyrus = "cccccccccccc";
  f.accounts.data.users.cyrus = { uid: cyrus };
  f.act(cyrus, { action: "request", user: "bahar" });
  f.act(U.bahar, { action: "accept", user: "cyrus" });
  s.send(cyrus, U.bahar, song("z"), "for you");
  for (let i = 0; i < MAX_KEPT + 10; i++) {
    clock.t += 61_000;
    s.send(U.ali, U.bahar, song("a", { id: `yt_${String(i).padStart(11, "0")}` }));
  }
  const list = s.list(U.bahar);
  assert.equal(list.length, MAX_KEPT);
  assert.equal(list.at(-1).note, "for you");
  assert.equal(list[0].track.id, `yt_${String(MAX_KEPT + 9).padStart(11, "0")}`);
});
