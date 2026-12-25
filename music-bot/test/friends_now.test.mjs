import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { FriendsNow, renderRoomPage } from "../src/friends_now.js";
import { startServer } from "./real_server.mjs";

const state = (o = {}) => ({ track: { id: "yt_aaaaaaaaaaa", title: "Song", artist: "Ebi", art: null }, playing: true, positionMs: 10_000, durationMs: 200_000, volume: 50, ...o });

test("a song shows only with the app's yes, while it plays, and never a private one", () => {
  const clock = { t: 1_000_000 };
  const f = new FriendsNow({ now: () => clock.t, hosts: (r, u) => r === "roomroom" && u === "ali" });
  const say = (o) => f.report("ali", "phone", { state: state(), share: true, ...o });
  say({ share: undefined });
  assert.equal(f.of("ali"), null);
  say({ share: "yes" });
  assert.equal(f.of("ali"), null);
  say({ state: state({ track: { id: "up_123", title: "My demo", artist: "" } }) });
  assert.equal(f.of("ali"), null);
  say();
  clock.t += 5000;
  assert.equal(f.of("ali").positionMs, 15_000);
  assert.equal(f.of("ali").room, null);
  say({ room: "roomroom" });
  assert.equal(f.of("ali").room, "roomroom");
  say({ room: "someoneelse" }); // a guest there: not theirs to give away
  assert.equal(f.of("ali").room, null);
  say({ state: state({ playing: false }) });
  assert.equal(f.of("ali"), null);
  say();
  say({ share: false });
  assert.equal(f.of("ali"), null);
  say();
  clock.t += 190_000 + 61_000; // the app was closed: gone after the song's end
  assert.equal(f.of("ali"), null);
});

test("invites: handed out once, a double tap is one, old ones drop, too many stop", () => {
  const clock = { t: 1_000_000 };
  const f = new FriendsNow({ now: () => clock.t });
  assert.equal(f.invite("ali", "bahar", { room: "r1" }), true);
  assert.equal(f.invite("ali", "bahar", { room: "r1" }), false);
  assert.deepEqual(f.take("bahar"), [{ room: "r1" }]);
  assert.deepEqual(f.take("bahar"), []);
  clock.t += 31_000;
  f.invite("ali", "bahar", { room: "r2" });
  clock.t += 11 * 60_000;
  assert.deepEqual(f.take("bahar"), []);
  assert.throws(() => {
    for (let i = 0; i < 40; i++) f.invite("ali", `u${i}`, {});
  }, /too_many/);
});

test("the room page escapes what it shows", () => {
  const html = renderRoomPage({ song: { title: "<script>x", artist: "" } }, { code: "abcd1234" });
  assert.ok(!html.includes("<script>x") && html.includes("miniplayer://j/abcd1234"));
  assert.ok(renderRoomPage(null, { code: "abcd1234" }).includes("has ended"));
});

let s;
const who = {};
before(async () => {
  s = await startServer();
  await s.setMode("open");
  for (const [i, name] of ["ali_now", "bahar_now", "cyrus_now"].entries()) {
    const code = (await s.invite(name)).code;
    const r = await s.register({ username: name, inviteCode: code }, { ip: `5.2.2.${i + 1}` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    who[name] = { token: r.body.token };
  }
});
after(() => s?.stop());

test("through the real server: friends see it, others don't; an invite reaches an open app; room links", async (t) => {
  const [ali, bahar, cyrus] = [who.ali_now, who.bahar_now, who.cyrus_now];
  const get = (path, u) => s.call("GET", path, undefined, u);
  if ((await get("/account/friends", ali)).status === 403) {
    const users = (await s.admin("GET", "/admin/invites")).body.invites;
    for (const u of users) await s.admin("POST", "/admin/api/access", { uid: u.uid, group: "team" });
  }
  const opened = await get("/account/friends", ali);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  await s.post("/account/friends", { action: "request", user: "bahar_now" }, ali);
  await s.post("/account/friends", { action: "accept", user: "ali_now" }, bahar);

  const poll = (u, o = {}) => s.post("/connect/poll", { device: "d1", name: "Phone", platform: "android", wait: 0, state: state(), ...o }, u);
  await poll(ali); // an older app: no word about friends
  assert.deepEqual((await get("/account/friends/now", bahar)).body.friends, []);
  const room = (await s.post("/jam", {}, ali)).body.roomId;
  await poll(ali, { friends: true, room });
  const [seen] = (await get("/account/friends/now", bahar)).body.friends;
  assert.deepEqual([seen.username, seen.track.title, seen.room], ["ali_now", "Song", room]);
  assert.deepEqual((await get("/account/friends/now", cyrus)).body.friends, []);

  // Only friends, and only into a room one is in.
  assert.equal((await s.post("/account/friends/invite", { user: "cyrus_now", room }, ali)).status, 404);
  assert.equal((await s.post("/account/friends/invite", { user: "ali_now", room }, bahar)).status, 404);
  await poll(bahar);
  assert.equal((await s.post("/account/friends/invite", { user: "bahar_now", room }, ali)).status, 200);
  const got = (await poll(bahar)).body.commands;
  assert.deepEqual([got.length, got[0].cmd, got[0].args.room, got[0].args.user], [1, "invite", room, "ali_now"]);
  // An app that waits on its poll hears it at once.
  const { seq } = (await poll(cyrus)).body.commands[0] || { seq: 0 };
  await s.post("/account/friends", { action: "request", user: "cyrus_now" }, ali);
  await s.post("/account/friends", { action: "accept", user: "ali_now" }, cyrus);
  const t0 = Date.now();
  const waiting = poll(cyrus, { wait: 10_000, since: seq });
  await new Promise((r) => setTimeout(r, 300));
  await s.post("/account/friends/invite", { user: "cyrus_now", room }, ali);
  assert.equal((await waiting).body.commands[0]?.cmd, "invite");
  assert.ok(Date.now() - t0 < 5000);
  // An app can't fake one to another device.
  assert.equal((await s.post("/connect/send", { device: "x", target: "d1", cmd: "invite", args: {} }, bahar)).status, 404);

  const page = await fetch(`${s.url}/web/j/${room}`);
  assert.deepEqual([page.status, (await page.text()).includes(room)], [200, true]);
  assert.equal((await fetch(`${s.url}/j/zzzzzzzz`)).status, 404);
  await poll(ali, { friends: false, room });
  assert.deepEqual((await get("/account/friends/now", bahar)).body.friends, []);
});
