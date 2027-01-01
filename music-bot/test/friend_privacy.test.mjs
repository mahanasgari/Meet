import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { Friends } from "../src/friends.js";
import { startServer } from "./real_server.mjs";

const U = { ali: "aaaaaaaaaaaa", bahar: "bbbbbbbbbbbb", cyrus: "cccccccccccc", dara: "dddddddddddd" };
const DAY = 86_400_000;
const HOUR = 3_600_000;
const id = (c) => `yt_${c.repeat(11)}`;
const song = (c = "a") => ({ id: id(c), title: `Song ${c}`, artist: "Ebi", d: 200 });

/** ali is friends with bahar (close) and cyrus; dara is nobody to them. */
const make = () => {
  const accounts = new AccountStore({ dir: mkdtempSync(join(tmpdir(), "fp-")) });
  for (const [n, uid] of Object.entries(U)) accounts.data.users[n] = { uid };
  const clock = { t: Date.UTC(2026, 5, 15) };
  const f = new Friends({ file: ":memory:", accounts, now: () => clock.t });
  for (const n of ["bahar", "cyrus"]) {
    f.act(U.ali, { action: "request", user: n });
    f.act(U[n], { action: "accept", user: "ali" });
  }
  const p = f.privacy;
  p.change(U.ali, { close: { bahar: true, dara: true, nobody_at_all: true } });
  return { f, p, clock };
};
const WHAT = ["now", "artists", "playlists"];

test("each choice: close friend, friend, stranger", () => {
  const { p } = make();
  assert.deepEqual(p.get(U.ali).close, ["bahar"]); // only friends can be on it
  const who = (what) => ["bahar", "cyrus", "dara"].filter((n) => p.sees(U.ali, U[n], what));
  for (const what of WHAT) {
    for (const [choice, seen] of [["all", ["bahar", "cyrus"]], ["close", ["bahar"]], ["off", []]]) {
      p.change(U.ali, { audience: { [what]: choice } });
      assert.deepEqual(who(what), seen, `${what} ${choice}`);
      assert.equal(p.get(U.ali).audience[what], choice);
    }
  }
});

test("what is shown until a choice is made, and the old top artists switch", () => {
  const { f, p } = make();
  assert.deepEqual(p.get(U.ali).audience, { now: "all", artists: "off", playlists: "all" });
  f.songs.show(U.ali, { artists: true }); // an older app
  assert.equal(p.choice(U.ali, "artists"), "all");
  p.change(U.ali, { audience: { artists: "close" } });
  assert.equal(f.songs.shows(U.ali).artists, true);
  f.songs.show(U.ali, { artists: false });
  assert.equal(p.choice(U.ali, "artists"), "off");
  f.songs.show(U.ali, { artists: true });
  assert.equal(p.choice(U.ali, "artists"), "close");
  p.change(U.ali, { audience: { artists: "off" } });
  assert.equal(f.songs.shows(U.ali).artists, false);
  p.change(U.ali, { audience: { nonsense: "all", now: "everyone" } });
  assert.equal(p.choice(U.ali, "now"), "all");
});

test("private: everything stops at once, ends by itself, and its plays never show", () => {
  const { p, clock } = make();
  p.change(U.ali, { audience: { artists: "all" } });
  const t = clock.t;
  p.change(U.ali, { private: [{ id: "device1one", agoMs: 0, ms: 10 * HOUR }] });
  assert.equal(p.privateLeft(U.ali), HOUR); // an hour at most
  for (const what of WHAT) assert.equal(p.sees(U.ali, U.bahar, what), false, what);
  clock.t += HOUR;
  assert.equal(p.privateLeft(U.ali), 0);
  assert.equal(p.sees(U.ali, U.bahar, "now"), true);
  const plays = { "2026-06": [{ at: t + 1000, s: 100 }, { at: t - 50_000, s: 100 }, { at: t - HOUR, s: 100 }, { at: clock.t + 1, s: 100 }] };
  assert.deepEqual(p.openPlays(U.ali, plays)["2026-06"].map((e) => e.at), [t - HOUR, clock.t + 1]);
  // Ended early, from any device; and a private hour that happened offline.
  p.change(U.ali, { private: [{ id: "device1two", agoMs: 0, ms: HOUR }] });
  clock.t += 60_000;
  p.change(U.ali, { endPrivate: true });
  assert.equal(p.privateLeft(U.ali), 0);
  p.change(U.ali, { private: [{ id: "offline123", agoMs: 3 * HOUR, ms: HOUR }] });
  assert.equal(p.privateLeft(U.ali), 0);
  assert.equal(p.openPlays(U.ali, { m: [{ at: clock.t - 2.5 * HOUR, s: 60 }] }).m.length, 0);
});

test("removing, blocking and deleting take them off the list both ways", () => {
  for (const end of [
    (f) => f.act(U.ali, { action: "remove", user: "bahar" }),
    (f) => f.act(U.bahar, { action: "block", user: "ali" }),
    (f) => f.removeAll(U.bahar),
  ]) {
    const { f, p } = make();
    p.change(U.bahar, { close: { ali: true }, audience: { now: "close" } });
    end(f);
    assert.deepEqual(p.get(U.ali).close, []);
    assert.equal(p.sees(U.bahar, U.ali, "now"), false);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM close").get().n, 0);
  }
  const { f, p } = make();
  p.change(U.ali, { audience: { now: "close" }, private: [{ id: "device1one", agoMs: 0, ms: 1 }] });
  f.removeAll(U.ali);
  for (const t of ["close", "audiences", "private_times"]) {
    assert.equal(f.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, 0, t);
  }
});

test("too many changes stop", () => {
  const { p } = make();
  assert.throws(() => {
    for (let i = 0; i < 120; i++) p.change(U.ali, {});
  }, /too_many/);
});

let s;
const who = {};
before(async () => {
  s = await startServer();
  await s.setMode("open");
  for (const [i, name] of ["ada_who", "sara_who", "nima_who", "omid_who"].entries()) {
    const code = (await s.invite(name)).code;
    const r = await s.register({ username: name, inviteCode: code }, { ip: `5.3.3.${i + 1}` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    who[name.split("_")[0]] = { token: r.body.token };
  }
  const users = (await s.admin("GET", "/admin/invites")).body.invites;
  for (const u of users) await s.admin("POST", "/admin/api/access", { uid: u.uid, group: "team" });
  for (const n of ["sara", "nima"]) {
    await s.post("/account/friends", { action: "request", user: `${n}_who` }, who.ada);
    await s.post("/account/friends", { action: "accept", user: "ada_who" }, who[n]);
  }
});
after(() => s?.stop());

test("through the real server: every address, close friend, friend, stranger, blocked", async () => {
  const { ada, sara, nima, omid } = who;
  const get = async (path, u) => (await s.call("GET", path, undefined, u)).body;
  const state = { track: { id: id("a"), title: "Song", artist: "Ebi", art: null }, playing: true, positionMs: 1000, durationMs: 200_000 };
  const poll = () => s.post("/connect/poll", { device: "d1", name: "Phone", platform: "android", wait: 0, state, friends: true }, ada);
  // Nobody's page until the switch is on: not there at all, whoever asks.
  for (const path of ["/account/friends/privacy", "/account/friends/preview?user=sara_who"]) {
    for (const asker of [ada, {}, { token: "wrong" }]) assert.deepEqual([(await s.call("GET", path, undefined, asker)).status, (await s.call("GET", path, undefined, asker)).body], [404, { error: "not_found" }]);
  }
  assert.equal((await s.post("/account/friends/privacy", { audience: { now: "off" } }, ada)).status, 404);
  for (const key of ["online_status", "friends_new_look"]) await s.flag({ key, audience: "team" });
  const at = Date.now() - 60_000;
  await s.post("/account/history", { plays: [{ id: id("a"), t: "Song", a: "Ebi", at, s: 100, d: 200 }] }, ada);
  const set = await s.post("/account/friends/privacy", { close: { sara_who: true }, audience: { now: "close", artists: "close", playlists: "close" } }, ada);
  assert.deepEqual([set.status, set.body.close, set.body.audience.now], [200, ["sara_who"], "close"]);
  const published = await s.post("/explore/publish", { name: "Night drive", tag: "other", tracks: [{ id: id("a"), t: "Song", a: "Ebi", u: `https://www.youtube.com/watch?v=${"a".repeat(11)}`, d: 200 }] }, ada);
  assert.equal(published.status, 200, JSON.stringify(published.body));
  await poll();

  const now = async (u) => (await get("/account/friends/now", u)).friends.length;
  const page = async (u) => get("/account/friends/person?user=ada_who", u);
  assert.deepEqual([await now(sara), await now(nima), await now(omid)], [1, 0, 0]);
  assert.deepEqual([(await page(sara)).now?.track.title, (await page(sara)).artists?.[0].name], ["Song", "Ebi"]);
  assert.deepEqual([(await page(nima)).now, (await page(nima)).artists], [null, null]);
  assert.equal((await page(omid)).error, "not_found");
  // Its covers come where the playlist does, and nowhere else.
  const cover = ["a".repeat(11)];
  const covers = async (u) => (await page(u)).playlists.map((p) => p.covers);
  assert.deepEqual(await covers(sara), [cover]);
  assert.deepEqual(await covers(nima), []);
  const seen = await get("/account/friends/preview?user=sara_who", ada);
  assert.deepEqual([seen.playlists[0].covers, seen.playlists[0].songs, seen.items], [cover, undefined, undefined]);
  // Only the owner reads the list, and nothing a friend gets speaks of it.
  assert.deepEqual((await get("/account/friends/privacy", sara)).close, []);
  for (const u of [sara, nima]) {
    for (const path of ["/account/friends", "/account/friends/person?user=ada_who", "/account/friends/now", "/account/me"]) {
      assert.ok(!/"close|"muted/.test(JSON.stringify(await get(path, u))), path);
    }
  }
  const preview = async (u) => {
    const p = await get(`/account/friends/preview?user=${u}`, ada);
    return [p.now?.track.title ?? null, p.artists?.length ?? null, p.playlists.length];
  };
  assert.deepEqual([await preview("sara_who"), await preview("nima_who")], [["Song", 1, 1], [null, null, 0]]);
  assert.equal((await get("/account/friends/preview?user=omid_who", ada)).error, "not_found");

  // Private: nothing for anyone, at once.
  await s.post("/account/friends/privacy", { private: [{ id: "phone1234", agoMs: 0, ms: 3_600_000 }] }, ada);
  assert.deepEqual([await now(sara), (await page(sara)).now, (await page(sara)).artists, (await page(sara)).playlists], [0, null, null, []]);
  await s.post("/account/friends/privacy", { endPrivate: true }, ada);
  assert.equal(await now(sara), 0); // the song from before it ended isn't shown
  state.positionMs = 0;
  await poll();
  assert.equal(await now(sara), 1);

  await s.post("/account/friends", { action: "block", user: "ada_who" }, sara);
  assert.deepEqual([await now(sara), (await page(sara)).error], [0, "not_found"]);
  assert.deepEqual((await get("/account/friends/privacy", ada)).close, []);
  // Without the new look the page is as it always was, but the choices hold;
  // and their page stays open to who made one, also when the switch goes off.
  for (const key of ["online_status", "friends_new_look"]) await s.flag({ key, audience: "off" });
  await s.post("/account/friends/privacy", { close: { nima_who: true } }, ada);
  const old = (await page(nima)).playlists[0];
  assert.deepEqual([old.name, "covers" in old], ["Night drive", false]);
  assert.equal((await get("/account/friends/privacy", ada)).audience.now, "close");
  assert.equal((await s.call("GET", "/account/friends/privacy", undefined, nima)).status, 404);
  assert.equal((await s.call("GET", "/account/friends/privacy", undefined, {})).status, 404);
});
