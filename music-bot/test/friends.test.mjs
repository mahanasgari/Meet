import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { Friends, renderFriendPage } from "../src/friends.js";

const U = { ali: "aaaaaaaaaaaa", bahar: "bbbbbbbbbbbb", cyrus: "cccccccccccc", dana: "dddddddddddd" };
const make = (o = {}) => {
  const accounts = new AccountStore({ dir: mkdtempSync(join(tmpdir(), "fr-")) });
  for (const [n, uid] of Object.entries(U)) accounts.data.users[n] = { uid };
  const clock = { t: 1_000_000 };
  const f = new Friends({ file: ":memory:", accounts, now: () => (clock.t += 10), ...o });
  const act = (who, action, user, more) => f.act(U[who], { action, user, ...more });
  const names = (who, part) => f.list(U[who])[part].map((p) => p.username);
  return { f, accounts, clock, act, names };
};

test("a request needs the other side's yes; then both have each other", () => {
  const { f, act, names } = make();
  act("ali", "request", "@Bahar ");
  assert.deepEqual([names("ali", "sent"), names("bahar", "requests"), names("ali", "friends")], [["bahar"], ["ali"], []]);
  assert.equal(f.waiting(U.bahar), 1);
  assert.throws(() => act("ali", "accept", "bahar"), /no_request/); // can't approve one's own
  assert.throws(() => act("cyrus", "accept", "ali"), /no_request/);
  act("bahar", "accept", "ali");
  assert.deepEqual([names("ali", "friends"), names("bahar", "friends"), names("ali", "sent"), f.waiting(U.bahar)], [["bahar"], ["ali"], [], 0]);
  act("ali", "remove", "bahar");
  assert.deepEqual([names("ali", "friends"), names("bahar", "friends")], [[], []]);
});

test("asking each other makes friends", () => {
  const { act, names } = make();
  act("ali", "request", "bahar");
  act("bahar", "request", "ali");
  assert.deepEqual([names("ali", "friends"), names("ali", "sent"), names("bahar", "requests")], [["bahar"], [], []]);
});

test("a decline is quiet, and can't be asked again for 30 days, not even by taking it back", () => {
  const { f, act, names, clock } = make();
  act("ali", "request", "bahar");
  act("bahar", "decline", "ali");
  assert.deepEqual([names("ali", "sent"), f.waiting(U.bahar), f.find(U.ali, { user: "bahar" }).relation], [["bahar"], 0, "requested"]);
  act("ali", "cancel", "bahar");
  assert.deepEqual(names("ali", "sent"), []);
  act("ali", "request", "bahar");
  assert.deepEqual([names("ali", "sent"), f.waiting(U.bahar)], [["bahar"], 0]);
  clock.t += 31 * 86_400_000;
  act("ali", "request", "bahar");
  assert.equal(f.waiting(U.bahar), 1);
});

test("a block ends the friendship and looks like nothing to the blocked one", () => {
  const { f, act, names } = make();
  act("ali", "request", "bahar");
  act("bahar", "accept", "ali");
  act("bahar", "block", "ali");
  assert.deepEqual([names("ali", "friends"), names("bahar", "friends"), names("bahar", "blocked"), names("ali", "blocked")], [[], [], ["ali"], []]);
  assert.equal(f.find(U.ali, { user: "bahar" }).relation, "none");
  act("ali", "request", "bahar");
  assert.deepEqual([names("ali", "sent"), names("bahar", "requests"), f.waiting(U.bahar)], [["bahar"], [], 0]);
  assert.throws(() => act("bahar", "accept", "ali"), /no_request/);
  assert.throws(() => act("bahar", "request", "ali"), /you_blocked/);
  act("bahar", "unblock", "ali");
  assert.equal(f.waiting(U.bahar), 0); // not delivered late
  act("ali", "request", "bahar");
  assert.equal(f.waiting(U.bahar), 1);
});

const album = { main: "p2", mainAt: 50, items: [{ id: "p1", visibility: "public" }, { id: "p2", visibility: "private" }] };

test("friends see every photo, others the public ones; the newest of photo and Mini is the picture", () => {
  const { f, act, accounts } = make({ photos: (uid) => (uid === U.bahar ? album : null) });
  accounts.putData(U.bahar, { avatar: { mini: "m1.x", at: 40 } });
  act("ali", "request", "bahar");
  const sent = f.list(U.ali).sent[0];
  // Bahar's own picture is private, so the public one stands in.
  assert.deepEqual([sent.mini, sent.photo, sent.photos], ["m1.x", "p1", ["p1"]]);
  assert.deepEqual([f.photoOwner(U.ali, "bahar", "p1"), f.photoOwner(U.ali, "bahar", "p2")], [U.bahar, null]);
  act("bahar", "accept", "ali");
  const now = f.list(U.ali).friends[0];
  assert.deepEqual([now.photo, now.photos, now.public], ["p2", ["p2", "p1"], ["p1"]]);
  assert.equal(f.photoOwner(U.ali, "bahar", "p2"), U.bahar);
  f.saveFace(U.bahar, { avatar: { mini: "m1.y", at: 60 } });
  assert.deepEqual([f.list(U.ali).friends[0].photo, f.list(U.ali).friends[0].mini], [null, "m1.y"]);
  assert.ok(!JSON.stringify(f.list(U.ali)).includes(U.bahar)); // no uids go out
  act("bahar", "block", "ali"); // not even the public ones, either way
  assert.deepEqual([f.find(U.ali, { user: "bahar" }).photos, f.photoOwner(U.ali, "bahar", "p1"), f.photoOwner(U.bahar, "ali", "p1")], [[], null, null]);
});

test("reports: public photos one can see; told once; removed or kept", () => {
  const items = [...album.items];
  const { f } = make({ photos: (uid) => (uid === U.bahar ? { ...album, items } : null) });
  const say = (who, id, reason = "nudity") => f.report(U[who], { user: "bahar", id, reason });
  assert.equal(say("ali", "p1"), true);
  assert.equal(say("ali", "p1", "other"), false);
  assert.equal(say("cyrus", "p1"), false);
  assert.throws(() => say("ali", "p2"), /not_found/); // private
  assert.throws(() => say("bahar", "p1"), /not_found/); // one's own
  assert.throws(() => say("ali", "p1", "spam"), /bad_reason/);
  assert.deepEqual(f.reported().map((r) => [r.username, r.id, r.reports]), [["bahar", "p1", 2]]);
  f.settle(U.bahar, "p1");
  assert.deepEqual([f.reported(), f.isReported(U.bahar, "p1")], [[], false]);
  say("ali", "p1");
  items.shift(); // its owner deleted it
  assert.deepEqual(f.reported(), []);
});

test("lookups: exact names or a link, testers only, limited", () => {
  const { f, act } = make({ enabled: (uid) => uid !== U.dana, lookups: 12 });
  for (const user of ["bah", "nobody", "dana", "constructor", "", undefined]) assert.throws(() => f.find(U.ali, { user }), /not_found/);
  const code = f.list(U.bahar).code;
  assert.equal(f.find(U.ali, { code: code.toLowerCase() }).username, "bahar");
  assert.equal(f.find(U.ali, { user: "ali" }).relation, "self");
  assert.throws(() => act("ali", "request", "ali"), /yourself/);
  assert.equal(f.owner(code).username, "bahar");
  const next = act("bahar", "reset_link").code;
  assert.notEqual(next, code);
  assert.throws(() => f.find(U.ali, { code }), /not_found/);
  act("ali", "request", null, { code: next });
  assert.equal(f.waiting(U.bahar), 1);
  f.find(U.ali, { user: "bahar" });
  assert.throws(() => f.find(U.ali, { user: "bahar" }), /too_many/);
  for (const action of ["list", "constructor", undefined]) assert.throws(() => act("ali", action, "bahar"), /bad_action/);
});

test("a deleted account leaves nothing", () => {
  const { f, act, names } = make();
  act("ali", "request", "bahar");
  act("bahar", "accept", "ali");
  act("cyrus", "request", "ali");
  act("dana", "block", "ali");
  const code = f.link(U.ali);
  f.removeAll(U.ali);
  assert.deepEqual([names("bahar", "friends"), names("cyrus", "sent"), names("dana", "blocked"), f.owner(code)], [[], [], [], null]);
});

test("the link page shows names as text", () => {
  const html = renderFriendPage({ username: "ali", name: "<img src=x>" }, { base: "https://x", code: "ABCDEFGH" });
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("miniplayer://f/ABCDEFGH"));
  assert.match(renderFriendPage(null, { base: "https://x", code: "ABCDEFGH" }), /no longer works/);
});
