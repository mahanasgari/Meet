// The talk of two friends through the real server: messages, reactions and
// who is online. ali and bahar are friends, cyrus was one until ali removed
// him, dara is blocked by ali, eve is a stranger, fred a friend whose app
// knows none of it.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { VARS } from "../src/legal_pages.js";
import { startServer } from "./real_server.mjs";

const NAMES = ["ali", "bahar", "cyrus", "dara", "eve", "fred"];
const NEW = ["direct_messages", "song_reactions", "online_status"];
const song = (n, o = {}) => ({ id: `yt_${String(n).padStart(11, "0")}`, title: `Song ${n}`, artist: "Ebi", d: 200, ...o });
// Reports have a place only where the legal pages are on.
const LEGAL = { LEGAL_PAGES: "1", ...Object.fromEntries(VARS.map((k) => [`LEGAL_${k}`, "x"])) };

let s;
const who = {};
const get = (name, path) => s.call("GET", path, undefined, who[name]);
const post = (name, path, body) => s.post(path, body, who[name]);
const ok = async (name, path, body) => {
  const r = body === undefined ? await get(name, path) : await post(name, path, body);
  assert.equal(r.status, 200, `${name} ${path} ${JSON.stringify(body)}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const TALK = "/account/friends/talk";
const REACT = "/account/friends/react";
let n = 0;
const cid = () => String(++n).padStart(16, "0");
const say = async (from, to, text, o = {}) => (await ok(from, TALK, { action: "send", user: to, cid: cid(), text, ...o })).item;
const sing = (from, to, k, o = {}) => ok(from, "/account/friends/songs", { action: "send", user: to, song: song(k), note: "", cid: cid(), ...o });
const talk = async (name, user, more = "") => (await ok(name, `${TALK}?user=${user}${more}`)).talk;
const poll = (name, o = {}) => ok(name, "/connect/poll", { device: `phone-${name}`, name: "Phone", platform: "android", wait: 0, friends: true, ...o });
const befriend = async (a, b) => {
  await ok(a, "/account/friends", { action: "request", user: b });
  await ok(b, "/account/friends", { action: "accept", user: a });
};
const flags = async (audience, keys = NEW) => {
  for (const key of keys) assert.equal((await s.flag({ key, audience })).status, 200, key);
};
const share = (name, audience) => ok(name, "/account/friends/privacy", { audience });
const me = async (name) => (await ok(name, "/account/me")).friends;

before(async () => {
  s = await startServer({ env: LEGAL });
  await s.setMode("open");
  for (const [i, name] of NAMES.entries()) {
    const r = await s.register({ username: name, inviteCode: (await s.invite(name)).code }, { ip: `5.9.8.${i + 1}` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    who[name] = { token: r.body.token, uid: r.body.uid };
  }
  for (const u of (await s.admin("GET", "/admin/invites")).body.invites) await s.admin("POST", "/admin/api/access", { uid: u.uid, group: "team" });
  for (const x of ["bahar", "cyrus", "dara", "fred"]) await befriend("ali", x);
  await befriend("bahar", "cyrus");
});
after(() => s?.stop());

test("switched off, nothing of it is there: not a route, not a field", async () => {
  await sing("ali", "bahar", 1);
  for (const path of [TALK, `${TALK}?user=bahar`, REACT, "/account/friends/writing", "/account/friends/privacy", "/account/friends/preview?user=bahar", "/account/friends/nothing"]) {
    for (const asker of [who.ali, {}, { token: "wrong" }]) {
      for (const method of ["GET", "POST"]) {
        const r = await s.call(method, path, method === "POST" ? { action: "send", user: "bahar", cid: cid(), text: "x" } : undefined, asker);
        assert.deepEqual([r.status, r.body], [404, { error: "not_found" }], `${method} ${path}`);
      }
    }
  }
  assert.deepEqual(await me("bahar"), { waiting: 0, songs: 1 });
  assert.deepEqual(Object.keys(await poll("bahar")).sort(), ["commands", "devices", "key"]);
  assert.deepEqual(await poll("bahar", { here: true, open: "ali" }), await poll("bahar"));
  const { songs, ...rest } = await ok("bahar", "/account/friends/songs");
  assert.deepEqual([rest, Object.keys(songs[0]).sort()], [{ unseen: 1 }, Object.keys((await ok("bahar", "/account/friends/songs")).songs[0]).sort()]);
  assert.deepEqual(Object.keys(await ok("bahar", "/account/friends/songs?threads=1&with=ali&news=1")), ["songs", "unseen"]);
  await ok("bahar", "/account/friends/songs", { action: "seen", id: songs[0].id });
});

test("two people write, answer with a song, and read", async () => {
  await flags("team");
  for (const x of ["ali", "bahar", "cyrus", "dara"]) {
    const first = await ok(x, TALK);
    assert.equal(first.ask, true); // nobody was asked yet whether they show being online
  }
  const [first] = (await talk("ali", "bahar")).items;
  assert.deepEqual([first.id, first.mine, first.track.title], ["s1", true, "Song 1"]);
  const text = await say("ali", "bahar", "do you know it?", { reply_to: "s1" });
  assert.deepEqual(Object.keys(text).sort(), ["at", "cid", "id", "mine", "reply_to", "text"]);
  assert.deepEqual(await me("bahar"), { waiting: 0, songs: 0, texts: 1, reactions: 0 });
  await sing("bahar", "ali", 2, { note: "this one is better", reply_to: text.id });
  const page = await talk("ali", "bahar");
  assert.deepEqual(page.items.map((i) => [i.id, i.reply_to]), [["s1", undefined], ["t1", "s1"], ["s2", "t1"]]);
  assert.deepEqual([page.items[2].note, page.items[2].new], ["this one is better", true]);
  // An app that knows songs only gets the song as always, without the message it answers.
  const [old] = (await ok("ali", "/account/friends/songs")).songs;
  assert.deepEqual([old.track.title, "reply_to" in old, "reply_text" in old], ["Song 2", false, false]);
  assert.equal("reply_text" in (await ok("ali", "/account/friends/songs?with=bahar")).talk.songs[1], false);
  const list = await ok("bahar", TALK);
  assert.deepEqual([list.talks.map((t) => [t.user, t.last.id, t.unseen]), list.songs, list.texts, list.reactions], [[["ali", "s2", 1]], 0, 1, 0]);
  const read = await ok("bahar", TALK, { action: "read", user: "ali", id: "s2" });
  assert.deepEqual(read, { ok: true, songs: 0, texts: 0, reactions: 0 });
  assert.equal((await talk("ali", "bahar")).seen, undefined); // she shows it to nobody, and so does he
});

test("a former friend, a blocked one and a stranger get one and the same no", async () => {
  await say("cyrus", "ali", "old times");
  await say("dara", "ali", "listen to me");
  await ok("ali", "/account/friends", { action: "remove", user: "cyrus" });
  await ok("ali", "/account/friends", { action: "block", user: "dara" });
  const asks = (user) => [
    ["GET", `${TALK}?user=${user}`], ["GET", `${TALK}?user=${user}&since=0.0`],
    ["POST", TALK, { action: "send", user, cid: cid(), text: "x" }], ["POST", TALK, { action: "read", user, id: "t1" }],
    ["POST", TALK, { action: "delete", user, id: "t1", both: true }], ["POST", TALK, { action: "mute", user }],
    ["POST", TALK, { action: "report", user, id: "t1" }], ["POST", TALK, { action: "nonsense", user }],
    ["POST", REACT, { user, id: "t1", r: "🔥" }],
  ];
  for (const name of ["cyrus", "dara", "eve"]) {
    for (const user of ["ali", "nobody-at-all"]) {
      for (const [method, path, body] of asks(user)) {
        const r = await s.call(method, path, body, who[name]);
        assert.deepEqual([r.status, r.body], [404, { error: "not_found" }], `${name} ${JSON.stringify(body ?? path)}`);
      }
    }
    assert.ok(!JSON.stringify((await ok(name, TALK)).talks).includes('"ali"'), name);
  }
  for (const user of ["cyrus", "dara"]) assert.equal((await get("ali", `${TALK}?user=${user}`)).status, 404);
  assert.deepEqual((await ok("ali", TALK)).talks.map((t) => t.user), ["bahar"]);
  // Friends of the two are no part of it either: bahar is cyrus' friend.
  assert.ok(!JSON.stringify(await ok("cyrus", TALK)).includes("do you know it"));
});

test("answers to wrong and too much; an app that can't show messages gets none", async () => {
  const bad = async (body, status, error) => assert.deepEqual([await post("ali", TALK, { user: "bahar", cid: cid(), ...body })].map((r) => [r.status, r.body.error])[0], [status, error], JSON.stringify(body).slice(0, 80));
  await bad({ action: "send", text: "م".repeat(1001) }, 400, "too_long");
  await bad({ action: "send", text: " " }, 400, "bad_text");
  await bad({ action: "send" }, 400, "bad_text");
  await bad({ action: "send", text: "x", cid: null }, 400, "bad_cid");
  await bad({ action: "delete", id: "s2", both: true }, 400, "texts_only");
  await bad({ action: "delete", id: "t77" }, 404, "not_found");
  await bad({ action: "dance" }, 400, "bad_action");
  await bad({ action: "send", user: "fred", text: "x" }, 409, "not_for_them");
  assert.equal((await talk("ali", "fred")).can_write, false);
  await sing("ali", "fred", 3); // songs reach him as always
  assert.deepEqual((await ok("fred", "/account/friends/songs")).songs.map((x) => x.track.title), ["Song 3"]);
  for (const [path, error] of [["&before=x", "bad_cursor"], ["&since=x", "bad_cursor"]]) assert.deepEqual((await get("ali", `${TALK}?user=bahar${path}`)).body, { error });
  assert.equal((await s.call("DELETE", TALK, undefined, who.ali)).status, 405);
  assert.equal((await get("ali", REACT)).status, 405);
  // The longest there can be, written in the longest way.
  const long = "\u{1F3B5}".repeat(1000) + "";
  assert.equal((await say("ali", "bahar", long)).text, long);
  assert.equal((await talk("bahar", "ali")).items.at(-1).text, long);
  const r = await post("eve", TALK, { action: "send", user: "ali", cid: "bad", text: "" });
  assert.equal(r.status, 404); // never what is wrong with it: whether they are friends comes first
});

test("reactions: in the thread, on the card of songs, as a number, and looked at", async () => {
  await ok("bahar", REACT, { user: "ali", id: "s1", r: "🔥" });
  await ok("bahar", REACT, { user: "ali", id: "t1", r: "❤️" });
  assert.equal((await me("ali")).reactions, 2);
  const news = (await ok("ali", "/account/friends/songs")).reactions;
  assert.deepEqual(news.map((x) => [x.user, x.r, x.id, x.track?.title ?? x.text]), [["bahar", "❤️", "t1", "do you know it?"], ["bahar", "🔥", "s1", "Song 1"]]);
  assert.deepEqual((await ok("ali", "/account/friends/songs?threads=1")).reactions, news);
  assert.deepEqual((await ok("bahar", "/account/friends/songs")).songs[0].reactions, { mine: "🔥" });
  assert.deepEqual((await talk("ali", "bahar")).items[0].reactions, { theirs: "🔥" });
  await ok("ali", REACT, { action: "seen" });
  assert.deepEqual([(await me("ali")).reactions, (await ok("ali", "/account/friends/songs")).reactions], [0, []]);
  assert.deepEqual((await post("bahar", REACT, { user: "ali", id: "s1", r: "👍" })).body, { error: "bad_reaction" });
  await ok("bahar", REACT, { user: "ali", id: "s1", r: null });
  assert.equal("reactions" in (await talk("ali", "bahar")).items[0], false);
});

test("a waiting app hears at once: a message, a song, a reaction, read on another device; not the friend's own doings", async () => {
  const waiting = async (name, work) => {
    const { commands } = await poll(name);
    const since = commands.at(-1)?.seq ?? 0;
    const { key, talk: was } = await poll(name, { here: true, since });
    const at = Date.now();
    const answer = poll(name, { here: true, wait: 3000, known: key, since });
    await new Promise((r) => setTimeout(r, 100));
    await work();
    const r = await answer;
    return { took: Date.now() - at, changed: r.talk !== was };
  };
  const quick = async (name, what, work) => {
    const r = await waiting(name, work);
    assert.ok(r.changed && r.took < 1500, `${what}: ${JSON.stringify(r)}`);
  };
  const quiet = async (name, what, work) => {
    const r = await waiting(name, work);
    assert.ok(!r.changed && r.took >= 2900, `${what}: ${JSON.stringify(r)}`);
  };
  let id;
  await quick("bahar", "a message", async () => ({ id } = await say("ali", "bahar", "are you there?")));
  await quick("bahar", "a song", () => sing("ali", "bahar", 4));
  await quick("ali", "a reaction", () => ok("bahar", REACT, { user: "ali", id, r: "👏" }));
  await quick("bahar", "read elsewhere", () => ok("bahar", TALK, { action: "read", user: "ali", id }));
  await quick("bahar", "deleted for both", () => ok("ali", TALK, { action: "delete", user: "bahar", id, both: true }));
  await quiet("ali", "what bahar does for herself", async () => {
    await say("ali", "fred", "x").catch(() => {});
    await ok("bahar", TALK, { action: "delete", user: "ali", id });
    await ok("bahar", TALK, { action: "mute", user: "ali" });
    await ok("bahar", TALK, { action: "unmute", user: "ali" });
  });
});

test("online: both said yes, and every way of not being shown is the same answer", async () => {
  const online = async (name) => (await poll(name, { here: true })).online;
  const whole = async (name) => {
    const r = await poll(name, { here: true });
    const { cursor, ...t } = await talk(name, "bahar");
    return JSON.stringify([r.online, Object.keys(r).sort(), t, await me(name), (await ok(name, "/account/friends/person?user=bahar")).now ?? null]);
  };
  await poll("bahar", { here: true });
  assert.deepEqual([await online("ali"), await online("bahar")], [[], []]); // nobody was asked yet
  await share("ali", { online: "all", seen: "all" });
  assert.equal((await ok("ali", TALK)).ask, undefined);
  assert.deepEqual(await online("ali"), []); // she hasn't
  assert.deepEqual(await online("bahar"), []); // and so she isn't told of him
  await share("bahar", { online: "all", seen: "all" });
  assert.deepEqual([await online("bahar"), await online("ali")], [["ali"], ["bahar"]]);

  await poll("bahar", { here: false });
  const away = await whole("ali");
  assert.match(away, /^\[\[\],/);
  const ways = {
    "only you": [() => share("bahar", { online: "off" }), () => share("bahar", { online: "all" })],
    "close friends": [() => share("bahar", { online: "close" }), () => share("bahar", { online: "all" })],
    "a private hour": [
      () => ok("bahar", "/account/friends/privacy", { private: [{ id: "privatehour1", agoMs: 0, ms: 3_600_000 }] }),
      () => ok("bahar", "/account/friends/privacy", { endPrivate: true }),
    ],
    muted: [() => ok("bahar", TALK, { action: "mute", user: "ali" }), () => ok("bahar", TALK, { action: "unmute", user: "ali" })],
    "music in the background": [() => poll("bahar", { here: false }), () => {}, { here: false }],
    "an older app": [() => poll("bahar", { here: false }), () => {}, {}],
  };
  for (const [name, [hide, show, says = { here: true }]] of Object.entries(ways)) {
    await poll("bahar", { here: true });
    await hide();
    assert.equal(await whole("ali"), away, name);
    await poll("bahar", says);
    assert.equal(await whole("ali"), away, name);
    await show();
    await poll("bahar", { here: true });
    assert.deepEqual(await online("ali"), ["bahar"], name);
  }
  // A close friend of hers sees it.
  await ok("bahar", "/account/friends/privacy", { close: { ali: true }, audience: { online: "close" } });
  assert.deepEqual(await online("ali"), ["bahar"]);
  await ok("ali", TALK, { action: "mute", user: "bahar" }); // muted by himself
  assert.deepEqual([await online("ali"), await online("bahar")], [[], []]);
  await ok("ali", TALK, { action: "unmute", user: "bahar" });
  // Signed out: gone at once.
  const other = (await s.post("/account/login", { username: "bahar", password: "correct-horse" }, { ip: "5.9.8.2" })).body.token;
  await poll("bahar", { here: false });
  await s.post("/connect/poll", { device: "tablet", name: "Tablet", platform: "android", wait: 0, here: true }, { token: other });
  assert.deepEqual(await online("ali"), ["bahar"]);
  assert.equal((await s.post("/account/logout", {}, { token: other })).status, 200);
  assert.deepEqual(await online("ali"), []);
  assert.ok(!/online|here/.test(s.log().split("\n").filter((l) => /poll|bahar/.test(l)).join("\n")));
});

test("writing: the friend's waiting app hears it start and end, once each, and nobody else anything", async () => {
  const W = "/account/friends/writing";
  const wait = async (name, o) => {
    const { commands } = await poll(name);
    const since = commands.at(-1)?.seq ?? 0;
    const { key, writing } = await poll(name, { here: true, since, ...o });
    const at = Date.now();
    const next = (k, ms) => poll(name, { here: true, since, wait: ms, known: k, ...o }).then((r) => ({ ...r, took: Date.now() - at }));
    return { key, writing, next };
  };
  await poll("bahar", { here: true, open: "ali" });
  const ali = await wait("ali", { open: "bahar" });
  assert.equal(ali.writing, false);
  const elsewhere = await wait("bahar", { open: "cyrus", device: "tablet" }); // her own apps hear nothing of what she does
  await poll("bahar", { here: true, open: "ali" });
  const [hears, quiet] = [ali.next(ali.key, 3000), elsewhere.next(elsewhere.key, 1200)];
  assert.deepEqual(await ok("bahar", W, { user: "ali" }), { ok: true });
  const start = await hears;
  assert.ok(start.writing === true && start.took < 1000, JSON.stringify(start));
  assert.ok((await quiet).took >= 1100);
  assert.equal(start.talk, (await poll("ali", { here: true })).talk); // nothing to load for it
  // The next word is no news; the end comes by itself.
  await poll("bahar", { here: true, open: "ali" });
  const end = ali.next(start.key, 12_000);
  await ok("bahar", W, { user: "ali" });
  const over = await end;
  assert.ok(over.writing === false && over.took > 6000 && over.took < 9000, JSON.stringify(over));
  assert.equal(over.key, ali.key);
  // The message itself ends it: one answer with both.
  await poll("bahar", { here: true, open: "ali" });
  await ok("bahar", W, { user: "ali" });
  const now = await poll("ali", { here: true, open: "bahar" });
  assert.equal(now.writing, true);
  const arrives = ali.next(now.key, 3000);
  await say("bahar", "ali", "there you are");
  const last = await arrives;
  assert.ok(last.writing === false && last.talk !== now.talk);
  // The answer to the writer never says whether anybody is told.
  await share("ali", { online: "off" });
  assert.deepEqual(await ok("bahar", W, { user: "ali" }), { ok: true });
  assert.equal((await poll("ali", { here: true, open: "bahar" })).writing, false);
  await share("ali", { online: "all" });
  for (const [name, user] of [["cyrus", "ali"], ["dara", "ali"], ["eve", "ali"], ["ali", "nobody"], ["ali", undefined]]) {
    const r = await post(name, W, { user });
    assert.deepEqual([r.status, r.body], [404, { error: "not_found" }], `${name} ${user}`);
  }
  assert.equal((await get("ali", W)).status, 405);
  // Somebody else's thread says nothing but "no".
  for (const open of ["ali", "nobody", ""]) assert.equal((await poll("eve", { here: true, open })).writing, false);
  assert.equal("writing" in (await poll("ali", { here: true })), false);
  await flags("off", ["online_status"]);
  assert.equal((await post("bahar", W, { user: "ali" })).status, 404);
  assert.equal("writing" in (await poll("ali", { here: true, open: "bahar" })), false);
  await flags("team", ["online_status"]);
  assert.ok(!/writing/.test(s.log()));
});

test("seen: between two who both show it, and what was read in between isn't told later", async () => {
  const seen = async () => (await talk("ali", "bahar")).seen;
  await ok("bahar", TALK, { action: "read", user: "ali", id: (await talk("bahar", "ali")).items.at(-1).id });
  const one = await say("ali", "bahar", "one");
  const before = await seen();
  assert.notEqual(before, one.id);
  await ok("bahar", TALK, { action: "read", user: "ali", id: one.id });
  assert.equal(await seen(), one.id);
  await share("bahar", { seen: "off" });
  const two = await say("ali", "bahar", "two");
  const { cursor } = await talk("ali", "bahar");
  await ok("bahar", TALK, { action: "read", user: "ali", id: two.id });
  assert.deepEqual([await seen(), (await talk("ali", "bahar")).cursor], [one.id, cursor]);
  assert.equal("seen" in (await talk("bahar", "ali")), false); // nor is she told
  await share("bahar", { seen: "all" });
  assert.equal(await seen(), one.id);
  const three = await say("ali", "bahar", "three");
  await ok("bahar", TALK, { action: "read", user: "ali", id: three.id });
  assert.equal(await seen(), three.id);
  await ok("ali", TALK, { action: "delete", user: "bahar", id: three.id });
  assert.equal(await seen(), two.id);
});

test("a report reaches the operator with what stood before it, and nothing of it the notice or the log", async () => {
  const words = await say("ali", "bahar", "something rude");
  assert.equal((await post("ali", TALK, { action: "report", user: "bahar", id: words.id })).status, 404);
  await ok("bahar", TALK, { action: "report", user: "ali", id: words.id });
  await ok("bahar", TALK, { action: "report", user: "ali", id: words.id });
  await sing("ali", "bahar", 5, { note: "rude as well" });
  const rude = (await talk("bahar", "ali")).items.at(-1);
  await ok("bahar", TALK, { action: "report", user: "ali", id: rude.id }); // as from the list of songs
  assert.equal((await post("bahar", TALK, { action: "report", user: "ali", id: "s4" })).status, 404); // no words with it
  const { items } = (await s.admin("GET", "/admin/api/content-reports")).body;
  // The words with the song are one of their own, beside the message.
  assert.deepEqual([items.length, items[0].details], [2, "Reported:\nrude as well"]);
  assert.match(items[1].details, /^Reported:\n@ali: something rude\n\nBefore it:\n/);
  assert.match(items[1].details, /@ali: three/);
  assert.ok(!s.log().includes("something rude"));
});

test("one's own messages to take along, and signing the account off for good", async () => {
  const { messages } = await ok("ali", `${TALK}?export=1`);
  assert.deepEqual(messages.map((m) => m.user), ["bahar"]);
  assert.ok(messages[0].texts.some((t) => t.text === "something rude"));
  assert.ok(!JSON.stringify(await ok("bahar", `${TALK}?export=1`)).includes("something rude"));
  await ok("bahar", REACT, { user: "ali", id: "s4", r: "❤️" });
  const uid = who.bahar.uid;
  assert.equal((await s.admin("POST", "/admin/users/delete", { uid })).status, 200);
  const d = new DatabaseSync(join(s.dir, "friends/friends.db"), { readOnly: true });
  for (const { name } of d.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()) {
    assert.ok(!JSON.stringify(d.prepare(`SELECT * FROM "${name}"`).all()).includes(uid), name);
  }
  d.close();
  assert.deepEqual([(await ok("ali", TALK)).talks.map((t) => t.user), (await poll("ali", { here: true })).online], [["fred"], []]);
  assert.equal((await get("ali", `${TALK}?user=bahar`)).status, 404);
  // Being online was never written anywhere; what was deleted is not left in the file either.
  const files = (dir) => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
  for (const f of files(join(s.dir, "friends"))) assert.ok(!readFileSync(f).includes("something rude"), f);
});
