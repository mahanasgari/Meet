// One source of news for the red number and the open friends pages: what to
// count, and one word for each list that changes only with that list.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./real_server.mjs";

const song = (c = "a") => ({ id: `yt_${c.repeat(11)}`, title: `Song ${c}`, artist: "Ebi", d: 200 });

let s;
const who = {};
const get = async (name, path) => (await s.call("GET", path, undefined, who[name])).body;
const ok = async (name, path, body) => {
  const r = await s.post(path, body, who[name]);
  assert.equal(r.status, 200, `${name} ${path}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const news = async (name) => (await get(name, "/account/friends/now?news=1")).news;
const act = (name, action, user) => ok(name, "/account/friends", { action, user });
/** What [name]'s open app is told while [work] runs. */
async function told(name, work) {
  const poll = (wait, since) => ok(name, "/connect/poll", { device: `phone-${name}`, name: "Phone", platform: "android", wait, since, state: null });
  const { commands } = await poll(0, who[name].seq || 0);
  who[name].seq = commands.at(-1)?.seq ?? who[name].seq ?? 0;
  const waiting = poll(700, who[name].seq);
  await new Promise((r) => setTimeout(r, 150));
  await work();
  const got = (await waiting).commands;
  who[name].seq = got.at(-1)?.seq ?? who[name].seq;
  return got.map((c) => c.cmd);
}

before(async () => {
  s = await startServer();
  await s.setMode("open");
  for (const [i, name] of ["ada_n", "sara_n", "nima_n"].entries()) {
    const r = await s.register({ username: name, inviteCode: (await s.invite(name)).code }, { ip: `5.7.7.${i + 1}` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    who[name] = { token: r.body.token, uid: r.body.uid };
  }
  for (const key of ["friends", "friends_new_look"]) await s.admin("POST", "/admin/api/features", { key, audience: "everyone" });
});
after(() => s?.stop());

test("each change gives its own list another word, and no other one", async () => {
  let had = await news("sara_n");
  assert.deepEqual([had.waiting, had.songs, Object.keys(had.marks)], [0, 0, ["people", "songs"]]);
  assert.deepEqual(await news("sara_n"), had, "the same as long as nothing changes");
  const changed = async () => {
    const now = await news("sara_n");
    const keys = Object.keys(now.marks).filter((k) => now.marks[k] !== had.marks[k]);
    had = now;
    return keys;
  };
  await act("ada_n", "request", "sara_n");
  assert.deepEqual([await changed(), had.waiting], [["people"], 1]);
  await act("sara_n", "accept", "ada_n");
  assert.deepEqual([await changed(), had.waiting], [["people"], 0]);
  await ok("ada_n", "/account/friends/songs", { action: "send", user: "sara_n", song: song() });
  assert.deepEqual([await changed(), had.songs], [["songs"], 1]);
  const [one] = (await get("sara_n", "/account/friends/songs")).songs;
  await ok("sara_n", "/account/friends/songs", { action: "seen", id: one.id });
  assert.deepEqual([await changed(), had.songs], [["songs"], 0]);
  // The word comes with the list too: the one that has it, has this list.
  assert.equal((await get("sara_n", "/account/friends?news=1")).mark, had.marks.people);
  assert.equal((await get("sara_n", "/account/friends/songs?news=1")).mark, had.marks.songs);
  // An app that does not ask for them hears nothing of them.
  assert.deepEqual(Object.keys(await get("sara_n", "/account/friends/now")), ["friends"]);
  for (const path of ["/account/friends", "/account/friends/songs"]) assert.ok(!("mark" in await get("sara_n", path)), path);
});


test("the words tell nothing the lists don't: a decline, a block", async () => {
  await act("nima_n", "request", "sara_n");
  const had = (await news("nima_n")).marks;
  await act("sara_n", "decline", "nima_n");
  await act("sara_n", "block", "nima_n");
  assert.deepEqual((await news("nima_n")).marks, had);
  await act("sara_n", "unblock", "nima_n");
});

test("an open app is asked to look when a friend changed its lists, with the new look on", async () => {
  const look = (audience) => s.admin("POST", "/admin/api/features", { key: "friends_new_look", audience });
  await look("off");
  assert.deepEqual(await told("sara_n", () => act("nima_n", "request", "sara_n")), [], "without the switch as before");
  assert.deepEqual(Object.keys(await get("sara_n", "/account/friends/now?news=1")), ["friends"]);
  assert.ok(!("mark" in await get("sara_n", "/account/friends?news=1")));
  await look("everyone");
  assert.deepEqual(await told("nima_n", () => act("sara_n", "accept", "nima_n")), ["friends"]);
  assert.deepEqual(await told("sara_n", () => act("nima_n", "request", "sara_n")), [], "nothing of theirs changed");
  assert.deepEqual(await told("sara_n", () => act("ada_n", "block", "sara_n")), ["friends"]);
  // The one who is blocked can't ask, and nobody hears of it.
  assert.deepEqual(await told("ada_n", () => act("sara_n", "request", "ada_n")), []);
});
