import { test } from "node:test";
import assert from "node:assert/strict";
import { googleIdToken, startServer } from "./real_server.mjs";

const V = "EUYll5kjLHA";
const lyrics = (source, words) => ({ source, sync: "line", lines: words.map((x, i) => ({ t: i * 4000, x })) });
const GOOD = lyrics("LRCLIB", ["one", "two", "three"]);
const OTHER = lyrics("KuGou", ["quite", "other", "words"]);

test("shared lyrics over the routes: through a mirror, votes, the dashboard, a deleted account", async (t) => {
  const home = await startServer();
  t.after(() => home.stop());
  await home.admin("POST", "/admin/invites/settings", { mode: "open" });
  const people = [];
  for (const n of ["ann", "ben", "cat", "dan"]) people.push((await home.post("/account/google", { idToken: googleIdToken(n) }, { ip: `5.1.2.${people.length + 1}` })).body);
  const put = (s, who, body) => s.call("PUT", "/lyrics/song", { id: V, ...body }, { token: who.token });
  const shared = async () => (await home.call("GET", `/lyrics/song?id=${V}`, null, { token: people[3].token })).body.source ?? null;

  assert.equal((await put(home, people[3], { lyrics: GOOD })).body.stored, true);
  // A mirror hands it over with the listener's account id; the same person twice is one vote.
  const mirrorPost = (uid, body) => home.admin("POST", "/archive/lyrics-put", { id: V, ...body, uid });
  assert.equal((await put(home, people[0], { lyrics: OTHER, picked: true })).body.stored, false);
  assert.equal((await mirrorPost(people[0].uid, { lyrics: OTHER, picked: true })).body.stored, false);
  assert.equal((await mirrorPost(undefined, { lyrics: OTHER, picked: true })).body.stored, false);
  assert.equal((await mirrorPost(people[1].uid, { lyrics: OTHER, picked: true })).body.stored, false);
  assert.equal(await shared(), "LRCLIB");

  const list = async () => (await home.admin("GET", "/admin/api/lyric-changes")).body;
  assert.equal((await home.call("GET", "/admin/api/lyric-changes", null, { token: people[0].token })).status, 401);
  assert.equal((await list()).open[0].picks[0].who.length, 2);
  assert.ok(!JSON.stringify(await list()).includes(people[0].uid));

  assert.equal((await put(home, people[2], { lyrics: OTHER, picked: true })).body.stored, true);
  assert.equal(await shared(), "KuGou");
  const [change] = (await list()).changes;
  assert.equal((await home.admin("POST", "/admin/api/lyric-changes/decide", { action: "undo", id: change.id })).body.ok, true);
  assert.equal(await shared(), "LRCLIB");

  const no = await home.post("/lyrics/song/reject", { id: V, lyrics: GOOD }, { token: people[0].token });
  assert.deepEqual([no.status, no.body], [200, { ok: true, removed: false }]);
  assert.equal(await shared(), "LRCLIB");
  assert.equal((await list()).open[0].wrong.length, 1);
  assert.equal((await home.admin("POST", "/admin/users/delete", { uid: people[0].uid })).status, 200);
  assert.deepEqual((await list()).open, []);
});
