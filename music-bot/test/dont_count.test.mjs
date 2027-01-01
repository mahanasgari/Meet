// A song played with "Don't count this" on (X-MP-Context: dont_count) plays
// like any other, and no record of what was listened to mentions it.
import assert from "node:assert/strict";
import { readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { Archive, handleHomeRoute } from "../src/archive.js";
import { Catalog } from "../src/catalog.js";
import { DiskCache } from "../src/disk_cache.js";
import { corsAndPackedHeaders } from "../src/http_common.js";
import { MASTER, startServer } from "./real_server.mjs";
import { mkdtempSync } from "./temp_dirs.mjs";

const ID = "dQw4w9WgXcQ";
const MARK = { "X-MP-Context": "dont_count" };
const BYTES = Buffer.alloc(200_000, 7);
const closers = [];
after(async () => {
  for (const c of closers) await c();
});

/** A server's /audio: the web app's packed headers, then the archive. */
async function listen(handler) {
  const srv = createServer(handler);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  closers.push(() => {
    srv.closeAllConnections();
    return new Promise((r) => srv.close(r));
  });
  return `http://127.0.0.1:${srv.address().port}`;
}
const audio = (archive) =>
  listen((req, res) => {
    const url = new URL(req.url, "http://x");
    if (!corsAndPackedHeaders(req, res, url)) void archive.handleAudio(req, res, url.searchParams.get("url"), "");
  });
const SONG = `/audio?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${ID}`)}`;

function make(serverId, home = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dont-count-"));
  return new Archive({
    serverId, token: "t", dir, cache: new DiskCache(join(dir, "cache")), ytdlpBin: "/bin/false", ytdlpArgs: () => [],
    tg: { ready: false, connect: async () => {}, open: async () => Promise.reject(new Error("none")) }, log: { error() {}, log() {} },
    home: { claim: async () => ({ action: "wait", server: "other" }), lookup: async () => null, failed: async () => {}, peers: async () => [], plays: async () => {}, nextJobs: async () => [], ...home },
  });
}
const withSong = (archive) => {
  writeFileSync(archive.cache.path(ID), BYTES);
  assert.ok(archive.cache.has(ID));
  return archive;
};

test("the song plays the same and isn't in the play log, header or packed into the address", async () => {
  const archive = withSong(make("s1"));
  const url = await audio(archive);
  const get = async (path, headers) => {
    const r = await fetch(url + path, { headers });
    assert.deepEqual([r.status, Buffer.from(await r.arrayBuffer()).equals(BYTES)], [200, true]);
  };
  await get(SONG, MARK);
  await get(`${SONG}&_h=${Buffer.from(JSON.stringify(MARK)).toString("base64url")}`, {});
  assert.deepEqual(archive.events, []);
  assert.equal(archive.counters.disk, 2, "how busy the server is stays known");
  await get(SONG, { "X-MP-Context": "autoplay" });
  assert.deepEqual(archive.events.map((e) => [e.videoId, e.ctx]), [[ID, "autoplay"]]);
});

test("a server that hands the song over passes the mark on", async () => {
  const far = withSong(make("s2"));
  const url = await audio(far);
  const near = make("s1", { peers: async () => [{ id: "s2", url }] });
  near.peerList = async () => [{ id: "s2", url }];
  const nearUrl = await listen((req, res) => void near.proxyToPeer(req, res, `https://www.youtube.com/watch?v=${ID}`, ""));
  const r = await fetch(nearUrl, { headers: MARK });
  assert.equal((await r.arrayBuffer()).byteLength, BYTES.length);
  assert.deepEqual([near.events, far.events, far.counters.disk], [[], [], 1]);
});

test("a play an older server reports with the mark is left out", async () => {
  const catalog = new Catalog(join(mkdtempSync(join(tmpdir(), "dont-count-")), "c.db"));
  closers.push(() => catalog.db.close());
  catalog.claim(ID, "s2");
  const at = Date.now();
  await handleHomeRoute("/archive/plays", { events: [
    { videoId: ID, at, server: "s2", source: "disk", uid: "a".repeat(12), ctx: "dont_count" },
    { videoId: ID, at: at + 1, server: "s2", source: "disk", uid: "a".repeat(12), ctx: "search" },
  ] }, { catalog, peers: [] });
  assert.deepEqual(catalog.db.prepare("SELECT ctx FROM plays").all().map((r) => r.ctx), ["search"]);
  assert.equal(catalog.lookup(ID).plays, 1);
});

let home;
let mirror;
const relayed = [];
/** What comes after a song: eight others, named after it. */
const upNext = (id) => Array.from({ length: 8 }, (_, i) => `${id.slice(0, 4)}next00${i}`);
const NEXT = { q: Array.from({ length: 8 }, (_, i) => ({ playlistPanelVideoRenderer: { videoId: `{asked}next00${i}` } })) };
before(async () => {
  home = await startServer({ env: { TEST_YTM: JSON.stringify(NEXT) } });
  const relay = await listen((req, res) => {
    relayed.push([req.url, req.headers["x-mp-context"]]);
    res.setHeader("content-type", "application/json");
    res.end("{}");
  });
  mirror = await startServer({ env: { HOME_URL: "http://127.0.0.1:9", YTM_RELAY: relay } });
});
after(async () => {
  await home?.stop();
  await mirror?.stop();
});

/** How many songs wait to be archived, straight from the server's catalog. */
function queued() {
  const file = readdirSync(home.dir, { recursive: true }).map(String).find((f) => /catalog\.(db|sqlite)$/.test(f));
  const db = new DatabaseSync(join(home.dir, file), { readOnly: true });
  try {
    return db.prepare("SELECT video_id FROM jobs ORDER BY video_id").all().map((r) => r.video_id);
  } finally {
    db.close();
  }
}

test("songs asked about with the mark don't join the archive's list", async () => {
  const next = async (videoId, headers) => assert.equal((await home.call("POST", "/ytm/next", { context: { client: {} }, videoId }, { token: MASTER, headers })).status, 200);
  const interest = async (id, headers) => (await home.call("POST", "/interest", { ids: [id] }, { token: MASTER, headers })).body;
  /** The songs join the list a moment after the answer, in more than one step: until exactly [ids] are there. */
  const waitFor = async (ids) => {
    const want = [...ids].sort();
    for (const end = Date.now() + 30_000; Date.now() < end && queued().length < want.length;) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(queued(), want);
  };
  const other = "aqz-KE-bpKQ";
  await next(ID, MARK);
  assert.deepEqual(await interest(ID, MARK), { queued: 0 }); // answered when it is done
  // Asked later without the mark, and there: what the first question had to add would be there too.
  await next(other);
  await waitFor(upNext(other));
  await next(ID); // the same answer, kept: somebody else's question counts
  await waitFor([...upNext(other), ...upNext(ID)]);
  assert.deepEqual(await interest(ID), { queued: 1 });
});

test("a mirror passes the mark on with what it asks another server", async () => {
  await mirror.call("POST", "/ytm/next", { videoId: ID }, { token: MASTER, headers: MARK });
  assert.deepEqual(relayed, [["/ytm/next", "dont_count"]]);
});

test("friends don't see it, and the listening record leaves it out", async () => {
  await home.setMode("open");
  const who = [];
  for (const [i, name] of ["dora_dc", "emil_dc"].entries()) {
    const code = (await home.invite(name)).code;
    who.push({ token: (await home.register({ username: name, inviteCode: code }, { ip: `5.3.3.${i + 1}` })).body.token });
  }
  const [dora, emil] = who;
  for (const u of (await home.admin("GET", "/admin/invites")).body.invites) await home.admin("POST", "/admin/api/access", { uid: u.uid, group: "team" });
  await home.post("/account/friends", { action: "request", user: "emil_dc" }, dora);
  await home.post("/account/friends", { action: "accept", user: "dora_dc" }, emil);
  const state = { playing: true, positionMs: 1000, durationMs: 200_000, track: { id: `yt_${ID}`, title: "Song", artist: "Artist" } };
  const poll = (headers) => home.post("/connect/poll", { device: "d1", name: "Phone", platform: "android", wait: 0, state, friends: true }, { ...dora, headers });
  const now = async () => (await home.call("GET", "/account/friends/now", undefined, emil)).body.friends.length;
  await poll({});
  assert.equal(await now(), 1);
  assert.equal((await poll(MARK)).status, 200);
  assert.equal(await now(), 0);

  const ev = (t, ctx) => ({ t, id: `yt_${ID}`, ti: "Song", a: "Artist", s: 100, ts: Date.now(), ctx });
  const r = await home.post("/sync/events", { uid: "ab".repeat(10), events: [ev("play", "dont_count"), ev("complete", "dont_count"), ev("like", "dont_count"), ev("play", "search")] }, dora);
  assert.deepEqual([r.status, r.body.stored], [200, 2]); // a like is the listener's own word

  const id = (await home.post("/explore/publish", { name: "Night", tag: "sad", tracks: [{ id: `yt_${ID}`, t: "Song", a: "Artist", u: `https://music.youtube.com/watch?v=${ID}` }] }, dora)).body.id;
  const play = async (headers) => (await home.post(`/explore/p/${id}/play`, {}, { ...emil, headers })).body.counted;
  assert.deepEqual([await play(MARK), await play({})], [false, true]);
});
