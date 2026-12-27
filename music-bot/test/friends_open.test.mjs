// The switch "friends" through the real server, with ordinary accounts
// (group Everyone): closed, open, and closed again; and that switches for
// newer builds only still hold on calls that don't say the build.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./real_server.mjs";

const seg = (m, body) => {
  const h = Buffer.from([0xff, m, 0, 0]);
  h.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([h, body]);
};
const jpeg = Buffer.concat([
  Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from("JFIF\0aaaaaaaaa")), seg(0xdb, Buffer.alloc(65)),
  seg(0xc0, Buffer.from([8, 2, 0, 2, 0, 1, 1, 0x11, 0])), seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.alloc(60, 7), Buffer.from([0xff, 0xd9]),
]);
let s;
const who = {};
const flag = (key, o) => s.admin("POST", "/admin/api/features", { key, ...o });
const get = (path, u) => s.call("GET", path, undefined, u);
const me = async (u, build = 108) => (await get(`/account/me${build ? `?build=${build}&platform=android` : ""}`, u)).body;
before(async () => {
  s = await startServer();
  await s.setMode("open");
  for (const [i, name] of ["ali_o", "bahar_o", "cyrus_o", "dana_o"].entries()) {
    const r = await s.register({ username: name, inviteCode: (await s.invite(name)).code }, { ip: `5.3.4.${i + 1}` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    who[name] = { token: r.body.token };
  }
});
after(() => s?.stop());

test("closed until the switch is on, and older apps aren't shown it", async () => {
  const ali = who.ali_o;
  assert.equal((await get("/account/friends", ali)).status, 403);
  assert.equal((await me(ali)).friends, undefined);
  assert.equal((await flag("friends", { audience: "everyone", minBuild: 108 })).status, 200);
  assert.equal((await get("/account/friends", ali)).status, 200);
  assert.deepEqual([(await me(ali, 91)).friends, (await me(ali, null)).photos], [undefined, undefined]);
  const now = await me(ali);
  assert.deepEqual([now.friends.waiting, now.photos.items], [0, []]);
});

test("two ordinary people: find, ask, accept, photos, a song, block", async () => {
  const { ali_o: ali, bahar_o: bahar, cyrus_o: cyrus } = who;
  const act = (u, body) => s.post("/account/friends", body, u);
  const photo = (u, user, id) => fetch(`${s.url}/account/photo?user=${user}&id=${id}`, { headers: { authorization: `Bearer ${u.token}`, "x-forwarded-for": "5.3.4.9" } });
  const add = async () => (await s.post("/account/photos", { image: jpeg.toString("base64") }, bahar)).body.items.at(-1).id;
  const [open, hidden] = [await add(), await add()]; // photos start private
  assert.equal((await s.post("/account/photos", { id: open, visibility: "public" }, bahar)).status, 200);
  const found = (await get("/account/friends/find?user=@Bahar_O", ali)).body;
  assert.deepEqual([found.username, found.relation, found.photos], ["bahar_o", "none", [open]]);
  assert.equal((await get("/account/friends/find?user=bahar", ali)).status, 404); // exact names only
  assert.deepEqual([(await photo(ali, "bahar_o", open)).status, (await photo(ali, "bahar_o", hidden)).status], [200, 404]);
  await act(ali, { action: "request", user: "bahar_o" });
  assert.equal((await me(bahar)).friends.waiting, 1);
  assert.equal((await get("/account/friends/person?user=bahar_o", ali)).status, 404); // not yet
  await act(bahar, { action: "accept", user: "ali_o" });
  assert.deepEqual((await get("/account/friends", ali)).body.friends.map((f) => f.username), ["bahar_o"]);
  assert.equal((await photo(ali, "bahar_o", hidden)).status, 200);
  assert.equal((await photo(cyrus, "bahar_o", hidden)).status, 404);
  assert.equal((await get("/account/friends/person?user=bahar_o", ali)).status, 200);
  const song = { id: `yt_${"a".repeat(11)}`, title: "Song", artist: "Ebi", d: 200 };
  assert.equal((await s.post("/account/friends/songs", { action: "send", user: "bahar_o", song, note: "hi" }, ali)).status, 200);
  assert.equal((await s.post("/account/friends/songs", { action: "send", user: "bahar_o", song }, cyrus)).status, 404);
  assert.equal((await me(bahar)).friends.songs, 1);
  assert.equal((await s.post("/account/photo/report", { user: "bahar_o", id: open, reason: "other" }, cyrus)).status, 200);
  assert.equal((await s.admin("GET", "/admin/api/photos")).body.items.length, 1);
  await act(bahar, { action: "block", user: "ali_o" });
  assert.deepEqual((await get("/account/friends", ali)).body.friends, []);
  assert.deepEqual([(await photo(ali, "bahar_o", hidden)).status, (await photo(ali, "bahar_o", open)).status], [404, 404]);
  // Nor do they meet in a room of either (jam_people.test.mjs).
  const id = (await s.post("/jam", {}, ali)).body.roomId;
  assert.equal((await get(`/jam/${id}?seats=1`, bahar)).status, 403);
  await act(bahar, { action: "unblock", user: "ali_o" });
});

test("plan limits for newer builds hold in rooms, uploads and the invites page", async () => {
  const { ali_o: ali, bahar_o: bahar, cyrus_o: cyrus, dana_o: dana } = who;
  await flag("free_limits", { audience: "everyone", minBuild: 108 });
  await flag("invite_rewards", { audience: "everyone", minBuild: 108 });
  const seats = async (host) => {
    const id = (await s.post("/jam", {}, host)).body.roomId;
    const got = [];
    for (const g of [ali, bahar, cyrus, dana].filter((u) => u !== host)) got.push((await get(`/jam/${id}?seats=1`, g)).status);
    return got;
  };
  await me(cyrus, 91);
  assert.deepEqual(await seats(cyrus), [200, 200, 200]); // an older app: not limited
  assert.equal((await get("/account/invites", cyrus)).body.reward.on, false);
  await me(ali, 108);
  const got = await seats(ali);
  assert.deepEqual(got.slice(0, 2), [200, 200]);
  assert.notEqual(got[2], 200); // Free: two guests
  assert.equal((await get("/account/invites", ali)).body.reward.on, true);
});

test("switched off, it is closed at once", async () => {
  await flag("friends", { killed: true });
  assert.equal((await get("/account/friends", who.ali_o)).status, 403);
  assert.equal((await me(who.ali_o)).friends, undefined);
});
