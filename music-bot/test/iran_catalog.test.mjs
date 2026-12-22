import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Catalog } from "../src/catalog.js";
import {
  lyricsSongBody,
  moodSongsAnswer,
  songInfoAnswer,
  songMetaWithIsrc,
  trendingAnswer,
} from "../src/catalog_reads.js";
import { createIranCatalog } from "../src/iran_catalog.js";
import { makeUserToken } from "../src/invites.js";
import { smartSearch } from "../src/smart_search.js";

const TOKEN = "secret-token";
const UID = "aaaaaaaaaaaa";
const BLOCKED = "bbbbbbbbbbbb";
const A = "song0000001";
const B = "song0000002";
const user = { authorization: `Bearer ${makeUserToken(TOKEN, UID)}` };
const master = { authorization: `Bearer ${TOKEN}` };
const lyrics = { source: "lrclib", sync: "line", lines: [{ t: 0, x: "hello" }, { t: 1000, x: "world" }] };

let home, copy, server, base, file;
const json = (v) => JSON.parse(JSON.stringify(v));

before(async () => {
  file = join(mkdtempSync(join(tmpdir(), "irancat-")), "catalog.db");
  home = new Catalog(file);
  home.stored(A, { msgId: 1, title: "Blue Sky", artist: "Googoosh" });
  home.stored(B, { msgId: 2, title: "Red Night", artist: "Ebi" });
  home.saveGraph(A, { upNext: [{ videoId: A, title: "Blue Sky", artists: [{ id: "UCgoogoosh", name: "Googoosh" }] }] });
  home.db.prepare("INSERT OR IGNORE INTO artists(id,name,subscribers) VALUES('UCgoogoosh','Googoosh',5000)").run();
  home.db.prepare("INSERT INTO mb_aliases(alias_norm,artist_id,alias) VALUES('googoosh','UCgoogoosh','Googoosh')").run();
  home.lyricsPut(A, lyrics, { picked: true });
  home.saveSongInfo(A, { deezer: { id: 5, isrc: "XX0000000001", genre: "Pop", bpm: 100 } });
  home.saveAnalysis(B, { bpm: 90, energy: 0.2, sad: 0.9, happy: 0.1, relaxed: 0.8, aggressive: 0.1, party: 0.1, danceability: 0.2, valence: 0.2, arousal: 0.2, scale: "minor" }, "home");
  home.timing.submit({ videoId: A, uid: UID, kind: "lines", lyrics: { source: "lrclib", sync: "line", lines: [{ t: 500, x: "hello" }, { t: 1500, x: "world" }] } });
  home.recordPlays([{ videoId: A, uid: UID }, { videoId: A, uid: UID }]);

  copy = new Catalog(file, { readOnly: true });
  copy.db.exec("PRAGMA busy_timeout=5000");
  const iran = createIranCatalog({ catalog: copy, token: TOKEN, blocked: (uid) => uid === BLOCKED, log: { error() {} } });
  server = http.createServer(async (req, res) => {
    if (await iran.handle(req, res, new URL(req.url, "http://x"))) return;
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_here" }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  copy.close();
  home.close();
});

async function call(path, { headers = user, ...opts } = {}) {
  const r = await fetch(base + path, { headers, ...opts });
  const text = await r.text();
  return { status: r.status, headers: r.headers, body: text ? JSON.parse(text) : null };
}
async function answers(path, expected, opts) {
  const r = await call(path, opts);
  assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.body)}`);
  assert.equal(r.headers.get("x-mp-answered-by"), "iran-catalog");
  assert.equal(r.headers.get("content-type"), "application/json");
  assert.deepEqual(r.body, json(expected));
  return r;
}

test("each route answers what the shared functions give for home's catalog", async () => {
  await answers("/archived", { ids: [B, A] }, { method: "POST", body: JSON.stringify({ ids: [`yt_${B}`, A, "nope", "zzzzzzzzzzz"] }) });
  await answers(`/song/meta?id=yt_${A}`, songMetaWithIsrc(home.lookup(A), home, A));
  assert.equal((await call(`/song/meta?id=${A}`)).body.isrc, "XX0000000001");
  const mine = home.timing.mine(A, UID);
  const own = await answers(`/lyrics/song?id=${A}`, lyricsSongBody(mine, null));
  assert.equal(own.body.mine, true);
  assert.equal(own.headers.get("cache-control"), "no-store");
  await answers(`/lyrics/song?id=${A}`, lyricsSongBody(null, home.lyricsGet(A)), { headers: master });
  assert.deepEqual((await call(`/lyrics/song?id=${B}`)).body, { error: "no_lyrics" });
  await answers(`/song/info?id=${A}`, songInfoAnswer(home, A, () => UID));
  const info = await answers(`/song/info?id=${B}`, songInfoAnswer(home, B, () => UID));
  assert.ok(info.body.analysis.felt);
  const found = await answers("/artists/search?q=goog", home.artistsByAlias("goog"));
  assert.equal(found.body.length, 1);
  const search = await answers("/search/smart?q=blue&limit=5", smartSearch(home, "blue", 5));
  assert.equal(search.body.songs[0].videoId, A);
  const moodUrl = new URL("http://x/mood/songs?mood=sad&seed=3&limit=10");
  await answers(`/mood/songs${moodUrl.search}`, moodSongsAnswer(home, moodUrl)[1]);
  assert.equal((await call("/mood/songs?mood=nope")).status, 400);
  const trending = await answers("/discover/trending?limit=10", trendingAnswer(home, { limit: 10, lang: null }));
  assert.equal(trending.body.items.length, 1);
});

test("the /extractor prefix and packed _h headers work", async () => {
  await answers(`/extractor/song/meta?id=${A}`, songMetaWithIsrc(home.lookup(A), home, A));
  const _h = Buffer.from(JSON.stringify(user)).toString("base64url");
  await answers(`/extractor/song/info?id=${A}&_h=${_h}`, songInfoAnswer(home, A, () => UID), { headers: {} });
});

test("browsers get home's CORS headers", async () => {
  const pre = await fetch(`${base}/lyrics/song`, { method: "OPTIONS", headers: { origin: "https://app.example" } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "*");
  assert.equal(pre.headers.get("x-mp-answered-by"), "iran-catalog");
  const r = await call(`/song/meta?id=${A}`, { headers: { ...user, origin: "https://app.example" } });
  assert.equal(r.headers.get("access-control-allow-origin"), "*");
});

test("logins are refused as home refuses them", async () => {
  const path = `/song/meta?id=${A}`;
  for (const headers of [{}, { authorization: `Bearer u1.${UID}.${"x".repeat(32)}` }, { "x-music-token": "wrong" }]) {
    const r = await call(path, { headers });
    assert.equal(r.status, 401);
    assert.deepEqual(r.body, { error: "unauthorized" });
  }
  const r = await call(path, { headers: { authorization: `Bearer ${makeUserToken(TOKEN, BLOCKED)}` } });
  assert.equal(r.status, 403);
  assert.deepEqual(r.body, { error: "blocked" });
  assert.equal((await call(path, { headers: { "x-music-token": TOKEN } })).status, 200);
  assert.throws(() => createIranCatalog({ catalog: copy, token: "" }));
});

test("writes, other routes and answers only home has are left to home", async () => {
  for (const [method, path] of [
    ["PUT", "/lyrics/song"],
    ["POST", "/lyrics/song/reject"],
    ["GET", `/song/related?id=${A}`],
    ["GET", "/recommend"],
    ["GET", "/discover/new"],
  ]) {
    const r = await call(path, { method });
    assert.equal(r.status, 404, path);
    assert.deepEqual(r.body, { error: "not_here" });
    assert.equal(r.headers.get("x-mp-answered-by"), null);
  }
});

test("the owner's song info with votes is home's", async () => {
  home.voteMood(B, UID, "happy");
  assert.equal((await call(`/song/info?id=${B}`, { headers: master })).status, 404);
  assert.equal((await call(`/song/info?id=${B}`, { headers: { ...master, "x-mp-user": UID } })).body.analysis.felt.label, "Happy");
});

test("health", async () => {
  const r = await call("/extractor/health", { headers: {} });
  assert.deepEqual(r.body, { ok: true, songs: 2 });
});

test("reads go on while another connection holds a write transaction", async () => {
  const writer = new DatabaseSync(file);
  writer.exec("BEGIN IMMEDIATE");
  try {
    writer.prepare("INSERT INTO songs(video_id, status, title) VALUES('song0000009','stored','new')").run();
    const t0 = Date.now();
    await answers("/archived", { ids: [A] }, { method: "POST", body: JSON.stringify({ ids: [A, "song0000009"] }) });
    await answers(`/song/meta?id=${B}`, songMetaWithIsrc(home.lookup(B), home, B));
    assert.ok(Date.now() - t0 < 3000);
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
});

test("search goes to home once the copy's index misses new tracks", async () => {
  assert.equal((await call("/search/smart?q=blue")).status, 200);
  // A synced track: the row arrives, the (unsynced) search index doesn't.
  home.db.prepare("INSERT INTO tracks(video_id,title,first_seen,last_seen) VALUES('song0000003','Green',1,1)").run();
  assert.equal((await call("/search/smart?q=blue")).status, 404);
});
