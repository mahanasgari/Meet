// What the operator does with reports, through the real server: each kind of
// thing kept or removed, and only the operator's key.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { VARS } from "../src/legal_pages.js";
import { startServer } from "./real_server.mjs";

const NAMES = ["ali_m", "bahar_m", "cyrus_m", "dara_m"];
const song = (n) => ({ id: `yt_${String(n).padStart(11, "0")}`, title: `Song ${n}`, artist: "Ebi", d: 200 });
const TALK = "/account/friends/talk";
let s, n = 0;
const who = {};
const get = (name, path) => s.call("GET", path, undefined, who[name]);
const post = (name, path, body) => s.post(path, body, who[name]);
const ok = async (name, path, body) => {
  const r = body === undefined ? await get(name, path) : await post(name, path, body);
  assert.equal(r.status, 200, `${name} ${path} ${JSON.stringify(body)}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const cid = () => String(++n).padStart(16, "0");
const list = async () => (await s.admin("GET", "/admin/api/reports")).body;
const card = async (kind) => {
  const found = (await list()).items.filter((c) => c.kind === kind);
  assert.equal(found.length, 1, `one card of ${kind}: ${JSON.stringify(found)}`);
  return found[0];
};
const act = (id, action, more = {}) => s.admin("POST", "/admin/api/reports/act", { id, action, ...more });
const done = async (id, action, more) => {
  const r = await act(id, action, more);
  assert.equal(r.status, 200, `${action}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const support = async (name) => (await ok(name, "/support/thread?read=0")).messages.map((m) => m.text);
const talk = async (name, user) => (await ok(name, `${TALK}?user=${user}&limit=100`)).talk;
const say = async (from, to, text) => (await ok(from, TALK, { action: "send", user: to, cid: cid(), text })).item;
before(async () => {
  s = await startServer({ env: { LEGAL_PAGES: "1", ...Object.fromEntries(VARS.map((k) => [`LEGAL_${k}`, "x"])) } });
  await s.setMode("open");
  for (const [i, name] of NAMES.entries()) {
    const r = await s.register({ username: name, inviteCode: (await s.invite(name)).code }, { ip: `5.7.${i + 1}.1` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    who[name] = { token: r.body.token, uid: r.body.uid, ip: `5.7.${i + 1}.1` };
  }
  for (const key of ["friends", "direct_messages", "song_reactions", "support_chat"]) {
    assert.equal((await s.admin("POST", "/admin/api/features", { key, audience: "everyone" })).status, 200, key);
  }
  for (const [i, a] of NAMES.entries()) {
    for (const b of NAMES.slice(i + 1)) {
      await ok(a, "/account/friends", { action: "request", user: b });
      await ok(b, "/account/friends", { action: "accept", user: a });
    }
  }
  for (const name of NAMES) await ok(name, TALK);
});
after(() => s?.stop());

test("only the operator's key", async () => {
  for (const [method, path, body] of [["GET", "/admin/api/reports"], ["POST", "/admin/api/reports/act", { id: 1, action: "keep" }]]) {
    for (const asker of [{}, { token: "wrong" }, who.ali_m]) assert.equal((await s.call(method, path, body, asker)).status, 401, path);
  }
  assert.equal((await s.admin("POST", "/admin/api/reports")).status, 405);
  assert.equal((await s.admin("GET", "/admin/api/reports/act")).status, 405);
  assert.equal((await s.admin("POST", "/admin/api/reports/other", {})).status, 404);
  assert.deepEqual(await list(), { items: [] });
  for (const id of [99, "1", null, undefined, -1]) assert.deepEqual([(await act(id, "keep")).status, (await act(id, "keep")).body.error], [404, "not_found"], String(id));
});

test("a private message: the card has that message and nothing else of the talk", async () => {
  await say("ali_m", "bahar_m", "a private thing from before");
  const bad = await say("ali_m", "bahar_m", "an insult");
  await ok("bahar_m", "/account/friends/react", { user: "ali_m", id: bad.id, r: "😮" });
  await ok("bahar_m", TALK, { action: "report", user: "ali_m", id: bad.id });
  const c = await card("message");
  assert.deepEqual(c.show, { text: "an insult" });
  assert.ok(!JSON.stringify(await list()).includes("private thing"));
  const { cursor } = await talk("ali_m", "bahar_m");
  await done(c.id, "remove");
  for (const [me, other] of [["ali_m", "bahar_m"], ["bahar_m", "ali_m"]]) {
    const last = (await talk(me, other)).items.at(-1);
    assert.deepEqual([last.id, last.deleted, last.text, last.reactions], [bad.id, true, undefined, undefined]);
  }
  assert.ok((await ok("ali_m", `${TALK}?user=bahar_m&since=${cursor}`)).talk.items.some((i) => i.id === bad.id && i.deleted));
  assert.ok((await support("ali_m")).includes("A message of yours was removed after a report."));
});

test("a report is about its own message, also when the two part and numbers begin again", async () => {
  const bad = await say("cyrus_m", "dara_m", "an old insult");
  await ok("dara_m", TALK, { action: "report", user: "cyrus_m", id: bad.id });
  await ok("dara_m", "/account/friends", { action: "remove", user: "cyrus_m" });
  await ok("cyrus_m", "/account/friends", { action: "request", user: "dara_m" });
  await ok("dara_m", "/account/friends", { action: "accept", user: "cyrus_m" });
  let again;
  do again = await say("cyrus_m", "dara_m", "a kind word"); while (again.id !== bad.id && Number(again.id.slice(1)) < 9);
  assert.equal(again.id, bad.id);
  const c = await card("message");
  assert.deepEqual([c.there, c.show], [false, { text: "an old insult" }]);
  assert.equal((await done(c.id, "remove")).gone, true);
  assert.equal((await talk("dara_m", "cyrus_m")).items.at(-1).text, "a kind word");
});

test("words sent with a song: kept, and taken off for both; never in the operator's chat", async () => {
  const sent = async (n, note) => {
    await ok("ali_m", "/account/friends/songs", { action: "send", user: "cyrus_m", song: song(n), note, cid: cid() });
    return (await talk("cyrus_m", "ali_m")).items.at(-1).id;
  };
  await ok("cyrus_m", TALK, { action: "report", user: "ali_m", id: await sent(5, "rude note") });
  const c = await card("words");
  assert.deepEqual([c.of, c.show.words, c.people, c.reporters[0].by], ["ali_m", "rude note", 1, "@cyrus_m"]);
  await done(c.id, "remove");
  const [kept] = (await ok("cyrus_m", "/account/friends/songs")).songs;
  assert.deepEqual([kept.note || "", kept.track.title], ["", "Song 5"]);
  await ok("cyrus_m", TALK, { action: "report", user: "ali_m", id: await sent(6, "fine words") });
  const k = await card("words");
  await done(k.id, "keep");
  assert.equal((await done(k.id, "remove")).again, true); // decided already: it stays
  assert.equal((await ok("cyrus_m", "/account/friends/songs")).songs[0].note, "fine words");
});

test("a report from the web form can only be kept; a deleted account leaves no error", async () => {
  const form = { kind: "offensive", type: "song", target: "Some song", details: "<script>x</script>", name: "A visitor", contact: "v@example.org", confirm: true, item: { k: "words", id: 1 } };
  assert.equal((await s.call("POST", "/report", form, { ip: "5.6.6.6" })).status, 200);
  const w = await card("web");
  assert.deepEqual([w.actions, w.show.words, w.of, w.reporters[0].reason, w.reporters[0].contact], [["keep"], "<script>x</script>", undefined, "offensive", "v@example.org"]);
  assert.equal((await act(w.id, "remove")).status, 400);
  await done(w.id, "keep");

  const last = await say("cyrus_m", "ali_m", "a rude goodbye");
  await ok("ali_m", TALK, { action: "report", user: "cyrus_m", id: last.id });
  const c = await card("message");
  assert.equal((await s.admin("GET", "/admin/api/data")).body.reportsWaiting, 1);
  assert.equal((await s.admin("POST", "/admin/users/delete", { uid: who.cyrus_m.uid })).status, 200);
  const gone = await card("message");
  assert.deepEqual([gone.of, gone.there], [null, false]);
  for (const action of ["stop", "close_group", "who"]) assert.equal((await act(c.id, action)).body.error, "bad_action");
  assert.equal((await done(c.id, "remove")).gone, true);
  assert.deepEqual((await list()).items, []);
  assert.match(s.log(), /\[reports\] admin: remove message:/);
  assert.doesNotMatch(s.log(), /an insult|rude/i, "no words in the log");
});
