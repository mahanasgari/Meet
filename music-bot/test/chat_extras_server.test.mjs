// The switch chat_extras through the real server: a sent message changed.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { VARS } from "../src/legal_pages.js";
import { startServer } from "./real_server.mjs";

const NAMES = ["ali_c", "bahar_c", "cyrus_c"];
const LEGAL = { LEGAL_PAGES: "1", ...Object.fromEntries(VARS.map((k) => [`LEGAL_${k}`, "x"])) };
const TALK = "/account/friends/talk";
let s, n = 0;
const who = {};
const post = (name, path, body) => s.post(path, body, who[name]);
const ok = async (name, path, body) => {
  const r = body === undefined ? await s.call("GET", path, undefined, who[name]) : await post(name, path, body);
  assert.equal(r.status, 200, `${name} ${path} ${JSON.stringify(body)}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const cid = () => String(++n).padStart(16, "0");
const talk = async (name, user) => (await ok(name, `${TALK}?user=${user}`)).talk;
const say = async (from, to, text) => (await ok(from, TALK, { action: "send", user: to, cid: cid(), text })).item;
const flag = async (key, audience = "everyone") => assert.equal((await s.flag({ key, audience })).status, 200, key);

before(async () => {
  s = await startServer({ env: LEGAL });
  await s.setMode("open");
  for (const [i, name] of NAMES.entries()) {
    const r = await s.register({ username: name, inviteCode: (await s.invite(name)).code }, { ip: `5.3.3.${i + 1}` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    who[name] = { token: r.body.token };
  }
  for (const key of ["friends", "direct_messages", "song_reactions"]) await flag(key);
  for (const other of ["bahar_c", "cyrus_c"]) {
    await ok("ali_c", "/account/friends", { action: "request", user: other });
    await ok(other, "/account/friends", { action: "accept", user: "ali_c" });
  }
  for (const name of NAMES) await ok(name, TALK);
});
after(() => s?.stop());

test("switched off: no change of a message, the room chat as before", async () => {
  const m = await say("ali_c", "bahar_c", "helo");
  const r = await post("ali_c", TALK, { action: "edit", user: "bahar_c", id: m.id, text: "hello" });
  assert.deepEqual([r.status, r.body.error], [400, "bad_action"]);
  assert.equal((await talk("bahar_c", "ali_c")).items[0].text, "helo");

});

test("a message is changed for both, only one's own and only for a while", async () => {
  await flag("chat_extras");
  const m = await say("ali_c", "bahar_c", "see you at fiv");
  const before = await talk("bahar_c", "ali_c");
  let r = await post("bahar_c", TALK, { action: "edit", user: "ali_c", id: m.id, text: "no" });
  assert.deepEqual([r.status, r.body.error], [403, "not_yours"]);
  r = await post("ali_c", TALK, { action: "edit", user: "bahar_c", id: m.id, text: "  " });
  assert.deepEqual([r.status, r.body.error], [400, "bad_text"]);
  await ok("ali_c", TALK, { action: "edit", user: "bahar_c", id: m.id, text: "see you at five" });
  const since = await talk("bahar_c", `ali_c&since=${before.cursor}`);
  assert.deepEqual(since.items.map((i) => [i.id, i.text, i.edited]), [[m.id, "see you at five", true]]);
  assert.equal((await talk("ali_c", "bahar_c")).items.at(-1).edited, true);
  // Older than a quarter of an hour.
  const db = new DatabaseSync(join(s.dir, "friends", "friends.db"));
  db.prepare("UPDATE texts SET at = at - 16 * 60000").run();
  db.close();
  r = await post("ali_c", TALK, { action: "edit", user: "bahar_c", id: m.id, text: "six" });
  assert.deepEqual([r.status, r.body.error], [409, "too_late"]);
  // Removed for both: nothing to change.
  await ok("ali_c", TALK, { action: "delete", user: "bahar_c", id: m.id, both: true });
  r = await post("ali_c", TALK, { action: "edit", user: "bahar_c", id: m.id, text: "back" });
  assert.deepEqual([r.status, r.body.error], [404, "not_found"]);
});

test("a reported message: the report keeps the old words, the new ones can be reported", async () => {
  const m = await say("ali_c", "bahar_c", "first words");
  await ok("bahar_c", TALK, { action: "report", user: "ali_c", id: m.id });
  await ok("ali_c", TALK, { action: "edit", user: "bahar_c", id: m.id, text: "second words" });
  const old = (await s.admin("GET", "/admin/api/reports")).body.items.find((c) => c.kind === "message");
  assert.equal(old.show.text, "first words");
  await ok("bahar_c", TALK, { action: "report", user: "ali_c", id: m.id });
  const cards = (await s.admin("GET", "/admin/api/reports")).body.items.filter((c) => c.kind === "message");
  assert.equal(cards.length, 1);
  assert.equal(cards[0].show.text, "second words");
});
