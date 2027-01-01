import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { FriendsNow } from "../src/friends_now.js";
import { Friends } from "../src/friends.js";
import { startServer } from "./real_server.mjs";

const U = { ali: "aaaaaaaaaaaa", bahar: "bbbbbbbbbbbb", cyrus: "cccccccccccc", dara: "dddddddddddd" };
const DAY = 86_400_000;
const HOUR = 3_600_000;
const id = (c) => `yt_${c.repeat(11)}`;
const song = (c = "a") => ({ id: id(c), title: `Song ${c}`, artist: "Ebi", d: 200 });

/** ali is friends with bahar (close) and cyrus. */
const make = (t = Date.UTC(2026, 5, 15)) => {
  const accounts = new AccountStore({ dir: mkdtempSync(join(tmpdir(), "fpe-")) });
  for (const [n, uid] of Object.entries(U)) accounts.data.users[n] = { uid };
  const clock = { t };
  const f = new Friends({ file: ":memory:", accounts, now: () => clock.t });
  for (const n of ["bahar", "cyrus"]) {
    f.act(U.ali, { action: "request", user: n });
    f.act(U[n], { action: "accept", user: "ali" });
  }
  f.privacy.change(U.ali, { close: { bahar: true } });
  return { f, p: f.privacy, clock };
};

test("a private time told late ends or begins nothing it shouldn't", () => {
  const { p, clock } = make();
  // The phone was private and ended it offline; since then the PC went private.
  p.change(U.ali, { private: [{ id: "computer1", agoMs: 0, ms: HOUR }] });
  clock.t += 60_000;
  p.change(U.ali, { endPrivate: true, endAgoMs: 2 * HOUR, private: [{ id: "phone12345", agoMs: 3 * HOUR, ms: HOUR }] });
  assert.equal(p.privateLeft(U.ali), HOUR - 60_000);
  p.change(U.ali, { endPrivate: true });
  assert.equal(p.privateLeft(U.ali), 0);
  // A clock put back between the tap and the sending.
  p.change(U.ali, { private: [{ id: "phone12346", agoMs: -5000, ms: HOUR }] });
  assert.equal(p.privateLeft(U.ali), HOUR);
});

test("many private times: none of them is opened again", () => {
  const { p, clock } = make();
  const t = clock.t;
  p.change(U.ali, { private: [{ id: "thefirst1", agoMs: 20 * DAY, ms: HOUR }] });
  for (let k = 0; k < 21; k++) {
    p.change(U.ali, { private: Array.from({ length: 50 }, (_, i) => ({ id: `t${k}x${i}aaaa`, agoMs: 10 * DAY - (k * 50 + i) * 60_000, ms: 1000 })) });
  }
  assert.ok(p.friends.db.prepare("SELECT COUNT(*) AS n FROM private_times").get().n <= 1000);
  assert.equal(p.openPlays(U.ali, { m: [{ at: t - 20 * DAY + 1000, s: 100 }] }).m.length, 0);
  // And they are kept as long as history is looked at (half a year).
  clock.t += 150 * DAY;
  p.change(U.ali, {});
  assert.equal(p.openPlays(U.ali, { m: [{ at: t - 20 * DAY + 1000, s: 100 }] }).m.length, 0);
});

test("a play its app marked stays out, whatever its clock said", () => {
  const { p, clock } = make();
  assert.deepEqual(p.openPlays(U.ali, { m: [{ id: id("a"), at: clock.t, s: 100, p: 1 }, { id: id("b"), at: clock.t, s: 100 }] }).m.map((e) => e.id), [id("b")]);
});

test("too many changes: showing less still works", () => {
  const { p } = make();
  for (let i = 0; i < 100; i++) {
    try {
      p.change(U.ali, {});
    } catch {}
  }
  assert.throws(() => p.change(U.ali, { audience: { now: "off", artists: "all" }, close: { bahar: false, cyrus: true }, private: [{ id: "phone12345", agoMs: 0, ms: HOUR }] }), /too_many/);
  assert.equal(p.choice(U.ali, "now"), "off");
  assert.equal(p.choice(U.ali, "artists"), "off");
  assert.deepEqual(p.get(U.ali).close, []);
  assert.equal(p.privateLeft(U.ali), HOUR);
});

test("a song that began in a private time isn't shown when it ends", () => {
  const { p, clock } = make();
  const now = new FriendsNow({ now: () => clock.t });
  const sources = { now: (uid, since) => now.of(uid, since) };
  const play = (positionMs) =>
    now.report(U.ali, "phone", { share: true, state: { playing: true, positionMs, durationMs: 200_000, track: { id: id("a"), title: "Song", artist: "Ebi" } } });
  const seen = () => Boolean(p.playing(U.ali, U.bahar, sources));
  play(0);
  assert.equal(seen(), true);
  p.change(U.ali, { private: [{ id: "phone12345", agoMs: 0, ms: HOUR }] });
  assert.equal(seen(), false);
  clock.t += HOUR - 60_000;
  play(0); // and then the phone lost its line
  clock.t += 70_000;
  assert.equal(p.privateLeft(U.ali), 0);
  assert.equal(seen(), false);
  play(130_000);
  assert.equal(seen(), false);
  play(0);
  assert.equal(seen(), true);
});

test("a song begun in its middle after a private time is shown, one begun in it never", () => {
  const { p, clock } = make();
  const now = new FriendsNow({ now: () => clock.t });
  const sources = { now: (uid, since) => now.of(uid, since) };
  const play = (c, positionMs, begunAgoMs) =>
    now.report(U.ali, "phone", { share: true, begunAgoMs, state: { playing: true, positionMs, durationMs: 200_000, track: { id: id(c), title: `Song ${c}`, artist: "Ebi" } } });
  const seen = () => p.playing(U.ali, U.bahar, sources)?.track.title ?? null;
  p.change(U.ali, { private: [{ id: "phone12345", agoMs: 0, ms: HOUR }] });
  clock.t += 60_000;
  play("a", 0, 0);
  clock.t += 20_000;
  p.change(U.ali, { endPrivate: true });
  clock.t += 1000;
  play("a", 21_000, 21_000);
  assert.equal(seen(), null);
  // Paused, and played on much later: it still began in the private time.
  clock.t += 600_000;
  play("a", 21_000, 621_000);
  assert.equal(seen(), null);
  // The moment of another song, from 0:42.
  play("b", 42_000, 300);
  assert.equal(seen(), "Song b");
  // An older app says only where the song is.
  p.change(U.ali, { private: [{ id: "phone12346", agoMs: 0, ms: HOUR }] });
  clock.t += 5000;
  p.change(U.ali, { endPrivate: true });
  clock.t += 1000;
  for (const nothing of [undefined, null, -1, "300", NaN]) {
    play("c", 42_000, nothing);
    assert.equal(seen(), null);
  }
});

test("a choice that needs the page is told to the owner's app, and only to it", () => {
  const { f, p } = make();
  assert.equal(f.list(U.ali).shows.chosen, undefined);
  assert.equal(p.get(U.ali).chosen, false);
  for (const [audience, chosen] of [[{ now: "close" }, true], [{ now: "all" }, false], [{ artists: "all" }, false], [{ artists: "close" }, true], [{ artists: "off" }, false], [{ playlists: "off" }, true]]) {
    p.change(U.ali, { audience });
    assert.equal(p.get(U.ali).chosen, chosen, JSON.stringify(audience));
    assert.equal(f.list(U.ali).shows.chosen, chosen || undefined);
  }
  assert.ok(!JSON.stringify(f.list(U.bahar)).includes("chosen"));
});

test("the preview is what the friend gets: every choice, private or not", () => {
  const { p, clock } = make();
  const start = clock.t;
  const play = (c, at) => ({ id: id(c), t: `Song ${c}`, a: `Artist ${c}`, at, s: 100, d: 200 });
  const sources = {
    playlists: () => [{ id: "P1", name: "One", count: 1, createdAt: start + 5 * DAY }],
    months: () => ({ m: [1, 2, 3].map((n) => play("a", start + n * DAY)) }),
    now: () => ({ track: song("n"), positionMs: 0, durationMs: 1000, room: null }),
  };
  p.changing.limit = p.closing.limit = 1e9;
  const what = ["now", "artists", "playlists"];
  p.change(U.ali, { audience: Object.fromEntries(what.map((w) => [w, "all"])) });
  clock.t += 4 * DAY;
  clock.t += 2 * DAY;
  let tried = 0;
  for (const hidden of [false, true]) {
    if (hidden) p.change(U.ali, { private: [{ id: "phone12345", agoMs: 0, ms: HOUR }] });
    for (let n = 0; n < 3 ** what.length; n++) {
      const audience = Object.fromEntries(what.map((w, i) => [w, ["all", "close", "off"][Math.floor(n / 3 ** i) % 3]]));
      p.change(U.ali, { audience });
      for (const viewer of ["bahar", "cyrus", "dara"]) {
        const page = p.page(U.ali, U[viewer], sources); // friends/person and friends/now
        const may = (w) => !hidden && viewer !== "dara" && (audience[w] === "all" || (audience[w] === "close" && viewer === "bahar"));
        assert.deepEqual([page.now !== null, page.artists !== null, page.playlists.length === 1], [may("now"), may("artists"), may("playlists")], JSON.stringify([hidden, audience, viewer]));
        tried++;
      }
    }
  }
  assert.equal(tried, 2 * 27 * 3);
});

let s;
const who = {};
before(async () => {
  s = await startServer();
  await s.setMode("open");
  for (const [i, name] of ["ada_edge", "sara_edge", "nima_edge"].entries()) {
    const code = (await s.invite(name)).code;
    const r = await s.register({ username: name, inviteCode: code }, { ip: `5.3.4.${i + 1}` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    who[name.split("_")[0]] = { token: r.body.token };
  }
  for (const u of (await s.admin("GET", "/admin/invites")).body.invites) await s.admin("POST", "/admin/api/access", { uid: u.uid, group: "team" });
  for (const n of ["sara", "nima"]) {
    await s.post("/account/friends", { action: "request", user: `${n}_edge` }, who.ada);
    await s.post("/account/friends", { action: "accept", user: "ada_edge" }, who[n]);
  }
});
after(() => s?.stop());

test("through the real server: what is taken away is gone at once", async () => {
  const { ada, sara, nima } = who;
  const get = async (path, u) => (await s.call("GET", path, undefined, u)).body;
  const set = (body) => s.post("/account/friends/privacy", body, ada);
  await s.flag({ key: "online_status", audience: "team" });
  await set({ close: { sara_edge: true } });
  const list = (name) => s.post("/explore/publish", { name, tag: "other", tracks: [{ id: id("a"), t: "Song", a: "Ebi", u: `https://www.youtube.com/watch?v=${"a".repeat(11)}`, d: 200 }] }, ada);
  const made = (await list("Night drive")).body.id;
  await list("Second");
  await s.post(`/explore/p/${made}/delete`, {}, ada);

  // The playlists on a friend's page follow the same choice, and the preview says so.
  const page = async (u) => (await get("/account/friends/person?user=ada_edge", u)).playlists.map((p) => p.name);
  const preview = async (u) => (await get(`/account/friends/preview?user=${u}`, ada)).playlists.map((p) => p.name);
  for (const [playlists, to] of [["all", [["Second"], ["Second"]]], ["close", [["Second"], []]], ["off", [[], []]]]) {
    await set({ audience: { playlists } });
    assert.deepEqual([await page(sara), await page(nima)], to, playlists);
    assert.deepEqual([await preview("sara_edge"), await preview("nima_edge")], to, playlists);
  }
});
