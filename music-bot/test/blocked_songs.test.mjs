import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BlockList, NO_BLOCKS, contentIds, handleBlockedAdmin, handleBlockedSync, playableUrl, pullBlocked, songId, telegramBlock, telegramUnblock, youtubeId } from "../src/blocked_songs.js";
import { Archive, videoIdFromUrl } from "../src/archive.js";
import { Catalog } from "../src/catalog.js";
import { archivedAnswer } from "../src/catalog_reads.js";
import { ChangeFeed, decodeRows, encodeRows, isLocal, syncPosition, syncTables } from "../src/catalog_sync.js";
import { createIranCatalog } from "../src/iran_catalog.js";
import { smartSearch } from "../src/smart_search.js";
import { _clearRelatedCache, songRelated } from "../src/song_related.js";
import { _clearMoodCache } from "../src/mood_songs.js";
import { createStore } from "../../deploy/catalog-store/mp-catalog-store.mjs";

const A = "song0000001";
const B = "song0000002";
const C = "song0000003";
const TOKEN = "secret-token";
const quiet = { log() {}, warn() {}, error() {} };
const dir = () => mkdtempSync(join(tmpdir(), "block-"));

function seeded(file = join(dir(), "catalog.db")) {
  const c = new Catalog(file);
  c.stored(A, { msgId: 1, title: "Blue Sky", artist: "Googoosh" });
  c.stored(B, { msgId: 2, title: "Blue Night", artist: "Googoosh" });
  c.stored(C, { msgId: 3, title: "Blue Rain", artist: "Googoosh" });
  const who = [{ id: "UCgoogoosh", name: "Googoosh" }];
  c.saveGraph(A, { upNext: [{ videoId: A, title: "Blue Sky", artists: who }, { videoId: B, title: "Blue Night", artists: who }, { videoId: C, title: "Blue Rain", artists: who }] });
  return c;
}
const ids = (list) => list.map((x) => x.videoId).sort();

test("the list: block, list, unblock; bad input refused", () => {
  const c = seeded();
  assert.equal(c.blocked.size, 0);
  c.blocked.block({ id: `yt_${B}`, reason: "takedown", reportId: 7 }, 1000);
  assert.ok(c.blocked.has(B) && c.blocked.has(`yt_${B}`) && !c.blocked.has(A));
  assert.deepEqual(c.blocked.list(), [{ id: B, reason: "takedown", reportId: "7", blockedAt: 1000, title: "Blue Night", artist: "Googoosh" }]);
  assert.throws(() => c.blocked.block({ id: "short", reason: "x" }), /bad_id/);
  assert.throws(() => c.blocked.block({ id: A, reason: " " }), /bad_reason/);
  assert.equal(c.blocked.unblock(B), true);
  assert.equal(c.blocked.unblock(B), false);
  assert.equal(c.blocked.has(B), false);
  assert.equal(NO_BLOCKS.has(B), false);
  c.close();
});

test("memory only: the table is read again after the ttl, not on every question", () => {
  const c = seeded();
  let now = 0;
  const copy = new BlockList(c.db, { now: () => now, ttlMs: 10_000 });
  assert.equal(copy.has(A), false);
  c.db.prepare("INSERT INTO blocked_songs VALUES(?, 'x', NULL, 1)").run(A);
  assert.equal(copy.has(A), false);
  now = 10_000;
  assert.equal(copy.has(A), true);
  c.close();
});

test("a blocked song leaves search, related, cards, prefill and the download queue", () => {
  const c = seeded();
  _clearRelatedCache();
  _clearMoodCache();
  const similar = { similarTo: () => [{ videoId: B, score: 1 }, { videoId: C, score: 0.9 }] };
  assert.deepEqual(ids(smartSearch(c, "blue").songs), [A, B, C]);
  assert.ok(songRelated(c, similar, A).similar.some((x) => x.videoId === B));
  c.blocked.block({ id: B, reason: "takedown" });
  assert.deepEqual(ids(smartSearch(c, "blue").songs), [A, C]);
  // Also out of an answer cached before the block.
  const related = c.blocked.hide(songRelated(c, similar, A));
  assert.ok(!JSON.stringify(related).includes(B));
  assert.ok(JSON.stringify(related).includes(C));
  assert.ok(!c.songCards([A, B]).has(B));
  for (const phase of ["all", "recent", "persian", "played"]) assert.ok(!c.prefillList(phase).ids.some((x) => x.id === B), phase);
  assert.ok(!c.prefillNew().ids.some((x) => x.id === B));
  assert.deepEqual(c.claim(B, "home"), { action: "blocked" });
  assert.equal(c.videoClaim(B, "home").action, "none");
  assert.equal(c.enqueue([B], "interest"), 0);
  c.close();
});

test("lists of songs are cleaned; playlists keep the entry flagged", () => {
  const c = seeded();
  c.blocked.block({ id: B, reason: "takedown" });
  const charts = [{ id: `yt_${A}` }, { id: `yt_${B}` }, { id: B }];
  assert.deepEqual(c.blocked.hide(charts), [{ id: `yt_${A}` }]);
  assert.equal(charts.length, 3);
  assert.deepEqual(c.blocked.hide({ art: [A, B], famousArtists: [{ id: "UCx", topSong: { videoId: B } }] }), { art: [A], famousArtists: [{ id: "UCx", topSong: null }] });
  const tracks = [
    { id: `yt_${A}`, u: `https://www.youtube.com/watch?v=${A}` },
    { id: "local-1", u: `https://music.youtube.com/watch?v=${B}` },
    { id: B, t: "x" },
  ];
  assert.deepEqual(c.blocked.flag(tracks).map((t) => Boolean(t.blocked)), [false, true, true]);
  assert.deepEqual(c.blocked.mark({ title: "x" }, B), { title: "x", blocked: true });
  assert.deepEqual(c.blocked.mark({ title: "x" }, A), { title: "x" });
  assert.equal(c.blocked.mark(null, B), null);
  assert.deepEqual(archivedAnswer(c, [A, B], [A, B]), { ids: [A], blocked: [B] });
  assert.deepEqual(archivedAnswer(c, [A], [A]), { ids: [A] });
  c.close();
});

test("relayed YouTube Music answers (search, artist pages, up next) lose the song", () => {
  const c = seeded();
  const item = (id) => ({ musicResponsiveListItemRenderer: { playlistItemData: { videoId: id } } });
  const text = JSON.stringify({ pages: [{ contents: [
    { musicShelfRenderer: { contents: [item(A), item(B)] } },
    { musicCardShelfRenderer: { title: { watchEndpoint: { videoId: A } }, contents: [item(B), item(C)] } },
    { playlistPanelVideoRenderer: { videoId: B } },
  ] }] });
  assert.equal(c.blocked.hideYtm(text), text);
  c.blocked.block({ id: B, reason: "takedown" });
  const out = JSON.parse(c.blocked.hideYtm(text));
  assert.ok(!JSON.stringify(out).includes(B));
  assert.equal(out.pages[0].contents.length, 2);
  assert.deepEqual(out.pages[0].contents[0].musicShelfRenderer.contents, [item(A)]);
  assert.deepEqual(out.pages[0].contents[1].musicCardShelfRenderer.contents, [item(C)]);
  c.close();
});

test("audio, cover and lyrics requests name their song (answered 451)", () => {
  const url = (p) => new URL(p, "http://x");
  const watch = encodeURIComponent(`https://www.youtube.com/watch?v=${B}`);
  for (const p of [`/audio?url=${watch}`, `/thumb?id=${B}`, `/img?url=${encodeURIComponent(`https://i.ytimg.com/vi/${B}/hq.jpg`)}`,
    `/lyrics/song?id=yt_${B}`, `/lyrics/ytmusic?id=${B}`, `/lyrics/ytcaptions?id=${B}`, `/clip?id=${B}`, `/video?id=${A}&v=${B}`,
    `/chords?id=${B}`, `/prefill/audio?id=${B}`, `/analysis/audio?id=${B}`]) {
    assert.ok(contentIds("GET", url(p)).includes(B), p);
  }
  assert.deepEqual(contentIds("GET", url(`/song/meta?id=${B}`)), []);
  assert.deepEqual(contentIds("POST", url(`/thumb?id=${B}`)), []);
});

/** The gate and the admin routes, wired as index.js does. */
async function serve(c, isAdmin = (req) => req.headers.authorization === `Bearer ${TOKEN}`) {
  const sendJson = (res, status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const readBody = async (req) => {
    let s = "";
    for await (const d of req) s += d;
    return JSON.parse(s);
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (c.blocked.any(contentIds(req.method, url))) return sendJson(res, 451, { error: "unavailable" });
    if (await handleBlockedAdmin({ req, res, url, blocks: c.blocked, isAdmin, sendJson, readBody, log: quiet })) return;
    sendJson(res, 200, { served: true });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, token = TOKEN) => {
    const r = await fetch(base + path, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      ...(body === undefined ? {} : { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    return [r.status, await r.json()];
  };
  return { server, call };
}

test("admin routes need the admin key; blocking turns the stream into 451", async () => {
  const c = seeded();
  const { server, call } = await serve(c);
  for (const [path, body] of [["/admin/api/songs/block", { id: B, reason: "x" }], ["/admin/api/songs/unblock", { id: B }], ["/admin/api/songs/blocked"]]) {
    for (const token of [null, "wrong"]) assert.deepEqual(await call(path, body, token), [401, { error: "unauthorized" }], path);
  }
  const stream = `/audio?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${B}`)}`;
  assert.equal(c.blocked.size, 0);
  assert.equal((await call(stream))[0], 200);
  assert.equal((await call("/admin/api/songs/block", { id: B, reason: "takedown", reportId: "r1" }))[0], 200);
  assert.deepEqual(await call(stream), [451, { error: "unavailable" }]);
  assert.equal((await call(`/thumb?id=${A}`))[0], 200);
  assert.equal((await call("/admin/api/songs/blocked"))[1].items[0].reportId, "r1");
  assert.deepEqual(await call("/admin/api/songs/block", { id: "nope", reason: "x" }), [400, { error: "bad_id" }]);
  assert.deepEqual(await call("/admin/api/songs/block", "not json"), [400, { error: "bad_body" }]);
  assert.equal((await call("/admin/api/songs/block"))[0], 405);
  assert.equal((await call("/admin/api/songs/unblock", { id: B }))[0], 200);
  assert.equal((await call("/admin/api/songs/unblock", { id: B }))[0], 404);
  assert.equal((await call(stream))[0], 200);
  server.close();
  c.close();
});

test("index.js puts the admin routes behind the admin key and gates content before anything", () => {
  const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(src, /handleBlockedAdmin\(\{ req, res, url, blocks: homeCatalog\?\.blocked, isAdmin: isMasterToken/);
  assert.ok(src.indexOf("blocks.any(contentIds(req.method, url))") < src.indexOf("await proxyToHome("));
});

test("Telegram /block and /unblock", () => {
  const c = seeded();
  assert.match(telegramBlock(c.blocked, `${B} copyright claim`), /^Blocked/);
  assert.equal(c.blocked.list()[0].reason, "copyright claim");
  assert.match(telegramBlock(c.blocked, B), /^Usage/);
  assert.match(telegramBlock(null, `${B} x`), /home/);
  assert.match(telegramUnblock(c.blocked, B), /^Unblocked/);
  assert.match(telegramUnblock(c.blocked, B), /wasn't/);
  assert.match(telegramUnblock(c.blocked, ""), /^Usage/);
  c.close();
});

test("the list syncs to mirrors and to the Iran store", () => {
  const d = dir();
  const node = (origin) => {
    const c = seeded(join(d, `${origin}.db`));
    return { c, feed: new ChangeFeed({ db: c.db, outFile: join(d, `${origin}-out.db`), origin }) };
  };
  const home = node("home");
  const mirror = node("germany");
  assert.equal(isLocal("blocked_songs"), false);
  assert.ok(syncTables(home.c.db).includes("blocked_songs"));
  const ship = () => mirror.feed.apply("home", decodeRows(encodeRows(home.feed.read(syncPosition(mirror.c.db, "home")))));
  assert.equal(mirror.c.blocked.has(B), false);
  home.c.blocked.block({ id: B, reason: "takedown" });
  home.feed.flush();
  ship();
  mirror.c.blocked.reload(); // else within the ttl
  assert.equal(mirror.c.blocked.has(B), true);

  // A store copy made before the table existed gets it, and takes the rows.
  const old = seeded(join(d, "store.db"));
  old.db.exec("DROP TABLE blocked_songs");
  old.close();
  const store = createStore({ dbFile: join(d, "store.db"), key: "k", log: quiet });
  store.applyBatch("home", home.feed.read(0), true);
  const reader = new Catalog(join(d, "store.db"), { readOnly: true });
  assert.equal(reader.blocked.has(B), true);
  reader.db.close();
  store.close();

  home.c.blocked.unblock(B);
  home.feed.flush();
  ship();
  mirror.c.blocked.reload();
  assert.equal(mirror.c.blocked.has(B), false);
  for (const n of [home, mirror]) {
    n.feed.close();
    n.c.close();
  }
});

test("the Iran catalog hides it, flags metadata and answers 451 for lyrics", async () => {
  const c = seeded();
  c.lyricsPut(B, { source: "lrclib", sync: "line", lines: [{ t: 0, x: "hello" }, { t: 1000, x: "world" }] }, { picked: true });
  c.blocked.block({ id: B, reason: "takedown" });
  const iran = createIranCatalog({ catalog: c, token: TOKEN, log: quiet });
  const server = http.createServer(async (req, res) => {
    if (!(await iran.handle(req, res, new URL(req.url, "http://x")))) res.writeHead(404).end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const call = async (path, opts = {}) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { authorization: `Bearer ${TOKEN}`, "x-mp-user": "aaaaaaaaaaaa" }, ...opts });
    return [r.status, await r.json()];
  };
  assert.deepEqual(await call(`/lyrics/song?id=${B}`), [451, { error: "unavailable" }]);
  assert.equal((await call(`/song/meta?id=${B}`))[1].blocked, true);
assert.equal((await call(`/song/info?id=${B}`))[1].blocked, true);
  assert.deepEqual(ids((await call("/search/smart?q=blue"))[1].songs), [A, C]);
  assert.deepEqual((await call("/archived", { method: "POST", body: JSON.stringify({ ids: [A, B] }) }))[1], { ids: [A], blocked: [B] });
  server.close();
  c.close();
});

test("the Iran install lists carry the new module", () => {
  for (const f of ["install.sh", "install-iran.sh"]) {
    assert.match(readFileSync(new URL(`../../deploy/iran-catalog/${f}`, import.meta.url), "utf8"), / blocked_songs\.js /, f);
  }
});

// ---------- Mirrors: home's list, pulled and kept on disk ----------

const sendJson = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

/** Home's GET /sync/blocked, as index.js wires it. */
async function homeSync(c) {
  const server = http.createServer((req, res) => {
    const isPeer = (r) => r.headers.authorization === `Bearer ${TOKEN}`;
    if (!handleBlockedSync({ req, res, url: new URL(req.url, "http://x"), blocks: c?.blocked, isPeer, sendJson })) res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, homeUrl: `http://127.0.0.1:${server.address().port}` };
}

test("a mirror without a catalog blocks from home's list, and remembers it", async () => {
  const home = seeded();
  const { server, homeUrl } = await homeSync(home);
  const file = join(dir(), "catalog", "blocked-home.json");
  const mirror = new BlockList(null).follow(file);
  const pull = (token = TOKEN) => pullBlocked(mirror, { homeUrl, token, log: quiet });
  home.blocked.block({ id: B, reason: "takedown" });
  assert.equal(mirror.has(B), false);
  assert.equal(await pull("wrong"), false);
  assert.equal(await pull(), true);
  assert.equal(mirror.has(B), true);
  server.close();
  server.closeAllConnections();
  assert.equal(await pull(), false); // home down: kept
  assert.equal(mirror.has(B), true);
  assert.equal(new BlockList(null).follow(file).has(B), true); // and across a restart
  mirror.setPulled([]);
  assert.equal(mirror.has(B), false);
  assert.equal(new BlockList(null).follow(file).has(B), false);
  home.close();
});

test("a copy that missed the row blocks it anyway; an unblock clears the pulled list and the copy", () => {
  const copy = seeded();
  const file = join(dir(), "blocked-home.json");
  copy.blocked.follow(file);
  // Missed: not in the local table, only on home's list (the catalog's own
  // lists must leave it out too).
  copy.blocked.setPulled([B]);
  assert.equal(copy.blocked.has(B), true);
  assert.deepEqual(copy.claim(B, "us"), { action: "blocked" });
  assert.ok(!copy.songCards([B]).has(B));
  // Synced as well, then unblocked at home before the delete arrives.
  copy.db.prepare("INSERT INTO blocked_songs VALUES(?, 'x', NULL, 1)").run(B);
  copy.blocked.setPulled([]);
  assert.equal(copy.blocked.has(B), false);
  assert.equal(new BlockList(copy.db).follow(file).has(B), false);
  // Blocked again: back on.
  copy.blocked.setPulled([B]);
  assert.equal(copy.blocked.has(B), true);
  // A row the list never had (synced seconds before the next pull) counts.
  copy.db.prepare("INSERT INTO blocked_songs VALUES(?, 'x', NULL, 1)").run(C);
  copy.blocked.reload();
  assert.equal(copy.blocked.has(C), true);
  copy.close();
});

test("home's claim says blocked and /audio answers 451 instead of going to YouTube", async () => {
  const res = { writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
  const archive = new Archive({
    serverId: "s1", token: "t", dir: dir(), ytdlpBin: "nonexistent", ytdlpArgs: () => [], log: quiet,
    cache: { has: () => false, path: () => "", touch() {} },
    tg: { ready: true },
    home: { claim: async () => ({ action: "blocked" }), plays: async () => {} },
  });
  assert.equal(await archive.handleAudio({ headers: {} }, res, `https://www.youtube.com/watch?v=${B}`, ""), true);
  assert.equal(res.status, 451);
  assert.deepEqual(JSON.parse(res.body), { error: "unavailable" });
});

// ---------- One reading of a URL ----------

test("the gate and playback read a URL the same way", () => {
  const V = "dQw4w9WgXcQ";
  const same = [
    `https://www.youtube.com/watch?v=%64Qw4w9WgXcQ`,
    `https://www.youtube.com/watch?%76=${V}`,
    `https://www.youtube.com/watch?x=youtu.be/AAAAAAAAAAA&v=${V}`,
    `https://www.youtube.com/v/${V}`,
    `https://www.youtube.com/e/${V}`,
    `https://youtu.be//${V}`,
    `https://music.youtube.com/watch?v=${V}&list=RDAMVM${V}`,
    `https://m.youtube.com/shorts/${V}?feature=share`,
  ];
  for (const u of same) {
    assert.equal(youtubeId(u), V, u);
    assert.equal(videoIdFromUrl(u), V, u);
    assert.equal(playableUrl(u), `https://www.youtube.com/watch?v=${V}`, u);
    assert.deepEqual(contentIds("GET", new URL(`/audio?url=${encodeURIComponent(u)}`, "http://x")), [V], u);
  }
  for (const u of [
    `https://www.youtube.com/watch?v=${V}&v=AAAAAAAAAAA`, `https://www.youtube.com/watch?x=youtu.be/${V}`,
    `https://www.youtube.com/watch?v=${V}x`, "https://www.youtube.com/playlist?list=PL1234567890",
    "https://www.youtube.com/embed/videoseries?list=PL1", `https://www.youtube.com/attribution_link?u=/watch%3Fv%3D${V}`,
  ]) assert.equal(playableUrl(u), null, u);
  for (const u of ["https://soundcloud.com/a/b?si=1", "https://vimeo.com/123456789"]) assert.equal(playableUrl(u), u);
  assert.equal(youtubeId(`https://i.ytimg.com/vi_webp/${V}/hq.webp`), V);
  assert.equal(youtubeId(`https://example.com/watch?v=${V}`), null);
});

// ---------- Downloads ----------

test("blocking cancels the song's jobs; a blocked id is never handed out or boosted", () => {
  const c = seeded();
  const D = "song0000004";
  const E = "song0000005";
  c.enqueue([D, E], "interest");
  c.blocked.block({ id: D, reason: "takedown" });
  assert.equal(c.db.prepare("SELECT COUNT(*) n FROM jobs WHERE video_id=?").get(D).n, 0);
  // A job that came back (an older server's write): still not handed out.
  c.db.prepare("INSERT INTO jobs(video_id,state,reason,created_at,updated_at) VALUES(?, 'queued', 'play', 1, 1)").run(D);
  assert.deepEqual(c.nextJobs("us", 5), [E]);
  assert.equal(c.retry(D), false);
  c.db.prepare("DELETE FROM jobs").run();
  c.db.prepare("INSERT INTO artists(id,name) VALUES('UCx','x')").run();
  for (const id of [D, E]) c.db.prepare("INSERT OR IGNORE INTO song_artists(video_id,artist_id,position) VALUES(?, 'UCx', 0)").run(id);
  assert.equal(c.boostPersian(["UCx"]).added, 1);
  assert.equal(c.db.prepare("SELECT COUNT(*) n FROM jobs WHERE video_id=?").get(D).n, 0);
  c.close();
});

// ---------- /block ----------

test("/block takes a link, names the song, says when the id is unknown, and always replies", () => {
  const c = seeded();
  assert.equal(songId(`youtu.be/${B}`), B);
  assert.equal(songId(`https://music.youtube.com/watch?v=${B}&si=1`), B);
  const reply = telegramBlock(c.blocked, `https://youtu.be/${B} claim`);
  assert.match(reply, new RegExp(`^Blocked Blue Night by Googoosh \\(${B}\\)`));
  assert.match(telegramBlock(c.blocked, "zzzzzzzzzzz claim"), /UNKNOWN to the catalog/);
  assert.match(telegramUnblock(c.blocked, `https://www.youtube.com/watch?v=${B}`), /^Unblocked/);
  assert.match(telegramBlock(c.blocked, "https://soundcloud.com/a/b claim"), /^Usage/);
  const busy = new BlockList({ prepare: () => ({ run: () => { throw new Error("database is locked"); }, all: () => [] }) });
  assert.match(telegramBlock(busy, `${B} claim`), /busy/);
  assert.match(telegramUnblock(busy, B), /busy/);
  c.close();
});

// ---------- Lists ----------

test("resolve-link, import and Listen Together entries are flagged", () => {
  const c = seeded();
  c.blocked.block({ id: B, reason: "takedown" });
  const out = c.blocked.flagMatches({ matches: [{ videoId: B, alternatives: [{ videoId: A }] }, { videoId: A, alternatives: [{ videoId: B }] }] });
  assert.deepEqual(out.matches.map((m) => Boolean(m.blocked)), [true, false]);
  assert.equal(out.matches[1].alternatives[0].blocked, true);
  const link = c.blocked.flagMatches({ kind: "song", song: { videoId: B }, match: { videoId: B }, alternatives: [] });
  assert.ok(link.song.blocked && link.match.blocked);
  assert.equal(c.blocked.flag([{ id: "jam_1", url: `https://youtu.be//${B}` }])[0].blocked, true);
  c.close();
});

test("hide copies nothing that holds no blocked song", () => {
  const c = seeded();
  c.blocked.block({ id: B, reason: "takedown" });
  const clean = { rows: [{ videoId: A }], other: [C] };
  assert.equal(c.blocked.hide(clean), clean);
  const mixed = { keep: [{ videoId: A }], drop: [{ videoId: B }, { videoId: C }] };
  const out = c.blocked.hide(mixed);
  assert.equal(out.keep, mixed.keep);
  assert.deepEqual(out.drop, [{ videoId: C }]);
  const tracks = [{ videoId: A }];
  assert.equal(c.blocked.flag(tracks), tracks);
  c.close();
});

test("YouTube Music answers: renderers as plain objects and videoIds arrays", () => {
  const c = seeded();
  c.blocked.block({ id: B, reason: "takedown" });
  const out = JSON.parse(c.blocked.hideYtm(JSON.stringify({
    header: { musicCardShelfRenderer: { onTap: { watchEndpoint: { videoId: B } } } },
    content: { playlistPanelVideoRenderer: { videoId: B }, other: 1 },
    queue: { videoIds: [A, B, C] },
  })));
  assert.deepEqual(out, { header: {}, content: { other: 1 }, queue: { videoIds: [A, C] } });
  assert.equal(c.blocked.hideYtm(`{"videoIds":["${A}"]}`), `{"videoIds":["${A}"]}`);
  c.close();
});

test("index.js wires the pull, the peer route, playback and Listen Together; the dashboard script parses", () => {
  const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(src, /blocks\.follow\(joinPath\(SHARES, "catalog", "blocked-home\.json"\)\)/);
  assert.match(src, /setInterval\(pull, 60_000\)/);
  assert.match(src, /handleBlockedSync\(\{ req, res, url, blocks: catalog\?\.blocked, isPeer: \(r\) => serverHas\(r, "sync"\)/);
  assert.match(src, /const mediaUrl = playableUrl\(body\.url\);[\s\S]{0,400}handleEnqueue\(session, mediaUrl\)/);
  assert.match(src, /const pageUrl = playableUrl\([^\n]*\n[\s\S]{0,200}fetchVideoMeta/);
  assert.match(src, /const pageUrl = playableUrl\([^\n]*\n[\s\S]{0,200}archive\.handleAudio/);
  assert.match(src, /queue: blocks\.flag\(session\.queue\.map\(\(t\) => shown\(t\)\)\)/);
  assert.equal(src.match(/blocks\.flagMatches\(/g).length, 2);
  const html = readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8");
  new Function(html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>")));
  assert.match(html, /hidden: pageHidden/);
});
