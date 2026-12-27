// Who is in a Listen Together room: blocked people, guests the host removed,
// what two guests who blocked each other see, and signing out.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { guestsOf, isOut, leaveSeat, putOut, refusal, sit } from "../src/jam_seats.js";
import { forget, seen, talk } from "../src/jam_room.js";
import { FriendsNow } from "../src/friends_now.js";
import { startServer } from "./real_server.mjs";

const noLimit = { limitOf: () => null };

test("a guest the host removed: out, seat free, not back; ids stay with the person", () => {
  const r = { host: "h" };
  sit(r, "a", { ...noLimit, now: 1_001_000 });
  sit(r, "b", { ...noLimit, now: 1_001_000 });
  seen(r, "a", "Sara", 1_001_000);
  seen(r, "b", "Guest", 1_001_000);
  const list = guestsOf(r, { nameOf: (uid) => (uid === "b" ? "Bahar" : "never used"), now: 1_002_000 });
  assert.deepEqual(list.map((g) => g.name), ["Sara", "Bahar"]);
  assert.ok(!JSON.stringify(list).includes('"a"'));
  // Away and back: the same id, so a tap on an older list means the same person.
  leaveSeat(r, "a");
  assert.equal(guestsOf(r, { now: 1_003_000 }).length, 1);
  sit(r, "a", { ...noLimit, now: 1_004_000 });
  assert.equal(guestsOf(r, { now: 1_004_000 }).find((g) => g.name === "Sara").id, list[0].id);
  assert.equal(putOut(r, "g999"), false);
  assert.equal(putOut(r, list[0].id), true);
  assert.deepEqual([isOut(r, "a"), isOut(r, "b"), isOut(r, "h")], [true, false, false]);
  assert.deepEqual(guestsOf(r, { now: 1_004_000 }).map((g) => g.name), ["Guest"]);
  assert.deepEqual(talk(r, "b", { now: 1_004_000 }).listeners, ["Guest"]);
});

test("a seat taken before names were kept can be listed and removed too", () => {
  const r = { host: "h", seats: { a: { at: 1000, limit: 2 } } };
  const [g] = guestsOf(r, { now: 1000 });
  assert.equal(g.name, "Guest");
  assert.equal(putOut(r, g.id), true);
  assert.equal(isOut(r, "a"), true);
});

test("told in the words each app understands", () => {
  const now = refusal({ closed: true, knowsSeats: true, polling: true });
  // 2.0.1 leaves a room at once on room_full and shows the message as it is.
  assert.deepEqual([now.status, now.json.error], [403, "room_full"]);
  assert.match(now.json.message, /You left the room/);
  assert.match(refusal({ closed: true, knowsSeats: true, polling: false }).json.message, /can’t join this room/);
  assert.equal(refusal({ closed: true, knowsSeats: false, polling: true }).status, 404);
  assert.match(refusal({ closed: true, knowsSeats: false, polling: false }).text, /can’t join this room/);
});

test("two guests who blocked each other don't see each other's words; others see all", () => {
  const r = { host: "h" };
  for (const u of ["a", "b"]) sit(r, u, { ...noLimit, now: 1000 });
  for (const [u, n] of [["h", "Host"], ["a", "Ann"], ["b", "Bob"]]) seen(r, u, n, 1000);
  r.messages = [{ id: "1", text: "from a", uid: "a" }, { id: "2", text: "from b", uid: "b" }, { id: "3", text: "older" }];
  r.reactions = [{ id: "4", emoji: "x", ts: 1000, uid: "b" }];
  const apart = (x, y) => [x, y].sort().join("") === "ab";
  const view = (u) => talk(r, u, { apart, now: 2000 });
  assert.deepEqual(view("a").messages.map((m) => m.id), ["1", "3"]);
  assert.deepEqual([view("a").reactions, view("a").listeners], [[], ["Host", "Ann"]]);
  assert.deepEqual(view("b").messages.map((m) => m.id), ["2", "3"]);
  assert.deepEqual(view("h").messages.map((m) => m.id), ["1", "2", "3"]);
  assert.ok(!JSON.stringify(view("h")).includes("uid"));
});

test("signing out ends 'listening now' for that session only", () => {
  const f = new FriendsNow();
  const state = { track: { id: "yt_aaaaaaaaaaa", title: "S" }, playing: true, positionMs: 0, durationMs: 200_000 };
  const is = (id) => (sid) => sid === id;
  const say = (device, sid) => f.report("ali", device, { state, share: true, sid });
  say("phone", "s1");
  say("pc", "s2");
  f.signedOut("ali", is("s1"));
  assert.ok(f.of("ali"));
  f.signedOut("ali", is("s2"));
  assert.equal(f.of("ali"), null);
  say("phone", "s1");
  say("pc", "s2");
  f.signedOut("ali", (sid) => sid !== "s2"); // "sign out the other devices"
  assert.ok(f.of("ali"));
  f.signedOut("ali");
  assert.equal(f.of("ali"), null);
});

let s;
const who = {};
const names = ["host_p", "ann_p", "bob_p", "cat_p"];
before(async () => {
  s = await startServer();
  await s.setMode("open");
  for (const [i, name] of names.entries()) {
    const r = await s.register({ username: name, inviteCode: (await s.invite(name)).code }, { ip: `5.4.4.${i + 1}` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    who[name] = { token: r.body.token };
  }
  for (const u of (await s.admin("GET", "/admin/invites")).body.invites) await s.admin("POST", "/admin/api/access", { uid: u.uid, group: "team" });
});
after(() => s?.stop());

const poll = (id, u, name = "Guest") => s.call("GET", `/jam/${id}?name=${name}&seats=1`, undefined, who[u]);
const join = (id, u) => s.call("GET", `/jam/${id}?seats=1`, undefined, who[u]);
const say = (id, u, text) => s.post(`/jam/${id}/chat?seats=1`, { name: u, text, from: "tagtag1" }, who[u]);
const act = (u, action, user) => s.post("/account/friends", { action, user }, who[u]);
const song = { id: "yt_aaaaaaaaaaa", url: "https://www.youtube.com/watch?v=aaaaaaaaaaa", title: "Secret song", artist: "Ebi", d: 200 };
const open = async () => {
  const id = (await s.post("/jam?seats=1", {}, who.host_p)).body.roomId;
  await s.post(`/jam/${id}/enqueue`, song, who.host_p);
  return id;
};

test("the host blocks a guest: out at once, nothing more of the room, not back in", async () => {
  const id = await open();
  assert.equal((await poll(id, "ann_p", "Ann")).status, 200);
  assert.equal((await act("host_p", "block", "ann_p")).status, 200);
  assert.deepEqual((await poll(id, "host_p", "Host")).body.guests, []);
  const r = await poll(id, "ann_p", "Ann");
  assert.deepEqual([r.status, r.body.error, r.body.current], [403, "room_full", undefined]);
  assert.match(r.body.message, /You left the room/);
  assert.equal((await say(id, "ann_p", "still here")).status, 403);
  assert.equal((await s.post(`/jam/${id}/skip?seats=1`, { from: 0 }, who.ann_p)).status, 403);
  assert.equal((await join(id, "ann_p")).status, 403);
  // The open page of the link no longer tells what plays.
  assert.ok(!(await (await fetch(`${s.url}/web/j/${id}`)).text()).includes("Secret song"));
  assert.equal((await poll(id, "host_p")).body.messages.length, 0);
  // Unblocked: welcome again.
  await act("host_p", "unblock", "ann_p");
  assert.equal((await join(id, "ann_p")).status, 200);
  // And the other way: whoever blocked the host is out of the host's room.
  await act("ann_p", "block", "host_p");
  assert.equal((await join(id, "ann_p")).status, 403);
  await act("ann_p", "unblock", "host_p");
});

test("the host removes a guest: only the host can, and it stays that way", async () => {
  const id = await open();
  await poll(id, "ann_p", "Ann");
  const forGuest = (await poll(id, "bob_p", "Bob")).body;
  assert.equal(forGuest.guests, undefined);
  const { guests } = (await poll(id, "host_p", "Host")).body;
  assert.deepEqual(guests.map((g) => g.name), ["Ann", "Bob"]);
  assert.equal((await s.post(`/jam/${id}/removeGuest`, { id: guests[0].id }, who.bob_p)).status, 403);
  assert.equal((await s.post(`/jam/${id}/removeGuest`, { id: "nobody" }, who.host_p)).status, 404);
  const after = (await s.post(`/jam/${id}/removeGuest`, { id: guests[0].id }, who.host_p)).body;
  assert.deepEqual(after.guests.map((g) => g.name), ["Bob"]);
  assert.deepEqual(after.listeners, ["Bob", "Host"]);
  for (const r of [await poll(id, "ann_p", "Ann"), await join(id, "ann_p"), await say(id, "ann_p", "hi")]) assert.equal(r.status, 403);
  // An app from before the seats: 404 makes it leave.
  assert.equal((await s.call("GET", `/jam/${id}?name=Ann`, undefined, who.ann_p)).status, 404);
  assert.equal((await poll(id, "bob_p", "Bob")).status, 200);
  // Another room of the same host is another room.
  assert.equal((await join(await open(), "ann_p")).status, 200);
});

test("guests who blocked each other both stay, without each other's messages", async () => {
  const id = await open();
  await act("ann_p", "block", "bob_p");
  await poll(id, "ann_p", "Ann");
  await poll(id, "bob_p", "Bob");
  await say(id, "ann_p", "ann says");
  await say(id, "host_p", "host says");
  const bob = (await say(id, "bob_p", "bob says")).body;
  assert.deepEqual(bob.messages.map((m) => m.text), ["host says", "bob says"]);
  const ann = (await poll(id, "ann_p", "Ann")).body;
  assert.deepEqual(ann.messages.map((m) => m.text), ["ann says", "host says"]);
  assert.ok(!ann.listeners.includes("Bob") && !ann.listeners.includes("bob_p"));
  assert.equal(ann.current.title, "Secret song");
  const host = (await poll(id, "host_p", "Host")).body;
  assert.deepEqual(host.messages.map((m) => m.text), ["ann says", "host says", "bob says"]);
  assert.ok(!/"uid"/.test(JSON.stringify([ann, bob, host])));
  await act("ann_p", "unblock", "bob_p");
});

test("a guest who is the host's friend and set no room name goes by their name", async () => {
  await act("host_p", "request", "bob_p");
  await act("bob_p", "accept", "host_p");
  const id = await open();
  await poll(id, "bob_p");
  await poll(id, "ann_p");
  assert.deepEqual((await poll(id, "host_p", "Host")).body.guests.map((g) => g.name), ["bob_p", "Guest"]);
});

test("signing out: friends stop seeing the song, and the seat is free", async () => {
  await act("cat_p", "request", "host_p");
  await act("host_p", "accept", "cat_p");
  const state = { track: { id: song.id, title: "Song", artist: "Ebi", art: null }, playing: true, positionMs: 1000, durationMs: 200_000, volume: 50 };
  await s.post("/connect/poll", { device: "d1", name: "Phone", platform: "android", wait: 0, state, friends: true }, who.cat_p);
  const now = async () => (await s.call("GET", "/account/friends/now", undefined, who.host_p)).body.friends.map((f) => f.username);
  assert.ok((await now()).includes("cat_p"));
  const id = await open();
  await poll(id, "cat_p", "Cat");
  assert.equal((await poll(id, "host_p", "Host")).body.guests.length, 1);
  assert.equal((await s.post("/account/logout", {}, who.cat_p)).status, 200);
  assert.ok(!(await now()).includes("cat_p"));
  const left = (await poll(id, "host_p", "Host")).body;
  assert.deepEqual([left.guests, left.listeners], [[], ["Host"]]);
});

test("people: one entry each, also when the names are the same; never an account", () => {
  const r = { host: "hosthosthost", queue: [] };
  for (const u of ["aaaaaaaaaaaa", "bbbbbbbbbbbb"]) sit(r, u, { ...noLimit, now: 1000 });
  seen(r, "hosthosthost", "Guest", 1000);
  seen(r, "aaaaaaaaaaaa", "Guest", 1000);
  seen(r, "aaaaaaaaaaaa", "Sara", 1500); // named now, or on a second device
  seen(r, "bbbbbbbbbbbb", "Guest", 1000);
  const { people, listeners } = talk(r, "bbbbbbbbbbbb", { now: 2000 });
  assert.deepEqual(listeners, ["Guest", "Sara"]); // what older apps read
  assert.deepEqual(people.map(({ id, ...p }) => p), [{ name: "Guest", host: true }, { name: "Sara" }, { name: "Guest", me: true }]);
  assert.equal(new Set(people.map((p) => p.id)).size, 3);
  assert.ok(!/aaaaaa|bbbbbb|hosthost/.test(JSON.stringify(people)));
  const ids = guestsOf(r, { now: 2000 }).map((g) => g.id);
  assert.deepEqual(people.slice(1).map((p) => p.id), ids); // the same as the host's list
  assert.deepEqual(talk(r, "aaaaaaaaaaaa", { apart: (x, y) => [x, y].includes("bbbbbbbbbbbb"), now: 2000 }).people.map((p) => p.name), ["Guest", "Sara"]);
});

test("songs say who added them by the room's own ids, and which are mine; never an account", async () => {
  const id = await open();
  await poll(id, "host_p", "Guest");
  for (const u of ["ann_p", "bob_p"]) await poll(id, u);
  const add = (u, n) => s.post(`/jam/${id}/enqueue?seats=1`, { ...song, id: `yt_aaaaaaaaaa${n}`, title: `Song ${n}`, name: "Guest" }, who[u]);
  await add("ann_p", 1);
  const answered = (await add("bob_p", 2)).body; // what an action answers, too
  for (const [u, mine] of [["host_p", 0], ["ann_p", 1], ["bob_p", 2]]) {
    const r = (await poll(id, u)).body;
    assert.deepEqual(r.queue.map((t) => t.mine), [0, 1, 2].map((i) => (i === mine ? true : undefined)), u);
    assert.equal(r.current.mine, mine === 0 ? true : undefined);
    const me = r.people.find((p) => p.me);
    assert.equal(r.queue[mine].byId, me.id);
    assert.equal(r.queue[0].byId, r.people.find((p) => p.host).id);
    assert.equal(new Set(r.queue.map((t) => t.byId)).size, 3);
    assert.ok(!/host_p|ann_p|bob_p|"uid"/.test(JSON.stringify(r.queue)));
  }
  assert.deepEqual(answered.queue.map((t) => t.mine), [undefined, undefined, true]);
  // Somebody who isn't shown to me isn't told by an id either.
  await act("ann_p", "block", "bob_p");
  const ann = (await poll(id, "ann_p")).body;
  assert.deepEqual(ann.queue.map((t) => Boolean(t.byId)), [true, true, false]);
  await act("ann_p", "unblock", "bob_p");
  // Left: the same id still, so the songs stay one person's.
  const before = (await poll(id, "host_p")).body.queue[1].byId;
  await s.post(`/jam/${id}/leave`, {}, who.ann_p);
  assert.equal((await poll(id, "host_p")).body.queue[1].byId, before);
});

test("a deleted account leaves nothing in the room; the music stays", () => {
  const r = {
    host: "h", index: 0, seats: { a: { at: 1, name: "Ann" } }, messages: [{ id: "1", uid: "a", text: "hi" }, { id: "2", uid: "h", text: "yo" }],
    queue: [{ id: "yt_1", uid: "a", by: "Ann", voters: { a: "tagtag1", h: "tagtag2" } }],
  };
  seen(r, "a", "Ann", 1000);
  forget(r, "a");
  assert.deepEqual(r.messages.map((m) => m.id), ["2"]);
  assert.deepEqual([r.queue, r.seats, r.seen.size], [[{ id: "yt_1", voters: { h: "tagtag2" } }], {}, 0]);
});
