import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { hostSeen, locate, mayControl, publicTrack, seen, stamp, vote } from "../src/jam_room.js";
import { startServer } from "./real_server.mjs";

const room = (...ids) => {
  const s = { host: "h", index: 0, queue: [] };
  for (const id of ids) s.queue.push(stamp(s, { id, d: 200 }, { uid: "u" + id, by: "Sara" }));
  return s;
};
const ids = (s) => s.queue.map((t) => t.id).join("");

test("votes: one per account, most wanted next, back in order when taken back", () => {
  const s = room("a", "b", "c", "d");
  assert.equal(vote(s, "x", { index: 3, id: "d", from: "tagtag1" }), true);
  vote(s, "x", { index: 1, id: "d", from: "tagtag2" }); // again, from another device
  assert.equal(ids(s), "adbc");
  assert.deepEqual(publicTrack(s.queue[1]), { id: "d", d: 200, by: "Sara", votes: ["tagtag2"] });
  vote(s, "x", { index: 3, id: "c" });
  vote(s, "y", { index: 3, id: "c" });
  assert.equal(ids(s), "acdb");
  vote(s, "x", { id: "c", index: 1, on: false });
  vote(s, "y", { id: "c", index: 1, on: false });
  vote(s, "x", { id: "d", index: 1, on: false });
  assert.equal(ids(s), "abcd");
  assert.equal(vote(s, "x", { index: 0, id: "a" }), false); // playing now
  assert.equal(vote(s, null, { index: 2, id: "c" }), false);
});

test("a tap on an older list finds its song; old apps go by the number", () => {
  const s = room("a", "b", "c");
  assert.deepEqual([locate(s, { index: 1, id: "c" }), locate(s, { index: 1 }), locate(s, { index: 1, id: "z" }), locate(s, { index: 9 })], [2, 1, -1, -1]);
});

test("the host's switch: others can't steer, songs still move on, nobody gets stuck", () => {
  const s = room("a", "b");
  s.hostOnly = true;
  const may = (who, action, body, o) => mayControl(s, who, action, body, { now: 1000, ...o });
  hostSeen(s, "h", 1000);
  assert.deepEqual([may("h", "skip"), may("g", "skip", { from: 0 }), may("g", "pause"), may("g", "enqueue"), may("g", "vote")], [true, false, false, true, true]);
  assert.equal(may("g", "skip", { from: 0 }, { positionMs: 195_000 }), true); // it ended
  assert.equal(may("ub", "remove", { index: 1, id: "b" }), true); // their own
  assert.equal(may("g", "remove", { index: 1, id: "b" }), false);
  assert.equal(may("g", "skip", {}, { now: 62_000 }), true); // the host is gone
});

let s;
before(async () => (s = await startServer()));
after(() => s?.stop());

test("through the real server: added by, a vote, the switch, languages", async () => {
  await s.setMode("open");
  const join = async (name, ip) => ({ token: (await s.register({ username: name, inviteCode: (await s.invite(name)).code }, { ip })).body.token });
  const [host, guest] = [await join("host_one", "5.3.3.1"), await join("guest_one", "5.3.3.2")];
  const id = (await s.post("/jam", {}, host)).body.roomId;
  const song = (c) => ({ id: `yt_${c.repeat(11)}`, url: `https://www.youtube.com/watch?v=${c.repeat(11)}`, title: c, artist: "Ebi", d: 200 });
  for (const c of "abc") await s.post(`/jam/${id}/enqueue`, { ...song(c), name: "Sara" }, host);
  const voted = (await s.post(`/jam/${id}/vote`, { index: 2, id: song("c").id, from: "tagtag1" }, guest)).body;
  assert.deepEqual(voted.queue.map((t) => t.title).join(""), "acb");
  assert.deepEqual([voted.queue[1].by, voted.queue[1].votes, voted.isHost], ["Sara", ["tagtag1"], undefined]);
  assert.ok(!/"(uid|voters|n)"/.test(JSON.stringify(voted)));
  assert.equal((await s.post(`/jam/${id}/control`, { hostOnly: true }, guest)).status, 403);
  const on = (await s.post(`/jam/${id}/control`, { hostOnly: true }, host)).body;
  assert.deepEqual([on.hostOnly, on.isHost], [true, true]);
  assert.equal((await s.post(`/jam/${id}/skip`, { from: 0 }, guest)).status, 403);
  assert.equal((await s.post(`/jam/${id}/skip`, { from: 0 }, host)).body.current.title, "c");
  await s.post(`/jam/${id}/leave`, {}, host);
  assert.equal((await s.post(`/jam/${id}/skip`, { from: 1 }, guest)).body.current.title, "b");
  const lang = await s.post("/songs/language", { songs: [{ id: song("a").id, a: "Nobody" }, { id: "up_1" }] }, guest);
  assert.deepEqual([lang.status, lang.body.languages], [200, { [song("a").id]: null }]);
  assert.equal((await s.post("/songs/language", { songs: 1 }, guest)).status, 400);
});

test("the last song removed while it plays ends the music; a late skip for a moved song does nothing", async () => {
  const host = { token: (await s.register({ username: "host_two", inviteCode: (await s.invite("H")).code }, { ip: "5.3.3.7" })).body.token };
  const id = (await s.post("/jam", {}, host)).body.roomId;
  const song = (c) => ({ id: `yt_${c.repeat(11)}`, url: `https://www.youtube.com/watch?v=${c.repeat(11)}`, title: c, artist: "Ebi", d: 200 });
  const go = async (what, body = {}) => (await s.post(`/jam/${id}/${what}`, body, host)).body;
  for (const c of "abc") await go("enqueue", song(c));
  await go("skip", { from: 0 });
  // b ends: two apps say so, and in between a (before it) is removed.
  await go("skip", { from: 1, id: song("b").id });
  await go("remove", { index: 0 });
  const late = await go("skip", { from: 1, id: song("b").id });
  assert.deepEqual([late.current.title, late.index], ["c", 1]);
  const over = await go("remove", { index: 1 });
  assert.deepEqual([over.status, over.index, over.current, over.positionMs], ["idle", -1, null, 0]);
  assert.equal((await go("enqueue", song("d"))).current.title, "d"); // and goes on from here
});

test("one person under many names doesn't fill the room", () => {
  const r = { queue: [] };
  for (let i = 0; i < 1000; i++) seen(r, "u", `n${i}`, 1000 + i);
  assert.ok(r.seen.size <= 201);
  assert.ok(r.seen.has("u\nn999"));
});
