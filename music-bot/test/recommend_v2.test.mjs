import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../src/catalog.js";
import { Recommender } from "../src/recommend.js";
import { RecommenderV2, chooseRecommender, normPrefs } from "../src/recommend_v2.js";
import { MemoryNeighborStore, NeighborFinder, SqlNeighborStore } from "../src/rec_neighbors.js";
import { recommendAnswer, recommendSimilarAnswer } from "../src/catalog_reads.js";
import { _clearRelatedCache, emptyRelated, songRelated } from "../src/song_related.js";
import { createIranCatalog } from "../src/iran_catalog.js";
import { makeUserToken } from "../src/invites.js";
import { addSong, related, plays, setup, sound, syncFile, vid, NOW, DAY, MIN } from "./rec_fixture.mjs";

const S = vid("seed");
const yt = (i) => vid("yt" + i);
const ours = (i) => vid("our" + i);

/** A seed with six YouTube-related songs and four of "ours" (sound + tags + co-listened). */
function world(catalog, { coListen = true } = {}) {
  addSong(catalog, S, { title: "Seed", artist: "Ali", artistId: "UCali", analysis: sound(0.8), tags: [["persian pop", 1]] });
  for (let i = 0; i < 6; i++) addSong(catalog, yt(i), { title: `Yt ${i}`, artist: `Y${i}`, artistId: `UCy${i}` });
  for (let i = 0; i < 4; i++) addSong(catalog, ours(i), { title: `Ours ${i}`, artist: `O${i}`, artistId: `UCo${i}`, analysis: sound(0.78 - i * 0.02), tags: [["persian pop", 0.9]] });
  related(catalog, S, [0, 1, 2, 3, 4, 5].map(yt));
  if (coListen) {
    // Five listeners play the seed then ours0..3: strong co-listening.
    for (const u of ["u1", "u2", "u3", "u4", "u5"]) plays(catalog, u, [S, ours(0), ours(1), ours(2), ours(3)], { start: NOW - 12 * DAY });
  }
}

const SHAPE = ["videoId", "title", "artist", "score", "reasons", "archived", "source"];

test("similarTo: v1's shape plus source; seed, unplayable and rowless songs left out; scores 0..1", () => {
  const { catalog, base, v2, cleanup } = setup();
  world(catalog);
  addSong(catalog, vid("gone"), { title: "Gone", artist: "Z", artistId: "UCz", status: "unavailable" });
  addSong(catalog, vid("fail"), { title: "Fail", artist: "Z2", artistId: "UCz2", status: "failed" });
  addSong(catalog, vid("untitled"), { title: "Unknown", artist: "Z3", artistId: "UCz3" });
  related(catalog, S, [vid("gone"), vid("fail"), vid("untitled"), vid("norow"), S], "next");
  base.build({ force: true });
  const res = v2.similarTo(S, { limit: 20 });
  assert.ok(res.length >= 10);
  for (const r of res) {
    assert.deepEqual(Object.keys(r), SHAPE);
    assert.ok(r.score >= 0 && r.score <= 1);
    assert.ok(["ours", "youtube", "both"].includes(r.source));
    assert.ok(r.reasons.length >= 1 && r.reasons.length <= 3);
    assert.equal(typeof r.title, "string");
  }
  assert.equal(res[0].score, 1);
  const ids = res.map((r) => r.videoId);
  for (const bad of [S, vid("gone"), vid("fail"), vid("untitled"), vid("norow")]) assert.ok(!ids.includes(bad), bad);
  // Both sources are in the list, and strong co-listening is near the top.
  assert.ok(res.some((r) => r.source === "youtube"));
  assert.ok(res.slice(0, 3).some((r) => r.videoId === ours(0)));
  assert.match(res.find((r) => r.videoId === ours(0)).reasons[0], /Friends who play Seed also play this|Sounds like Seed|Same style as Seed/);
  assert.match(res.find((r) => r.videoId === yt(0)).reasons[0], /Related to Seed on YouTube Music/);
  cleanup();
});

test("cold seed (no co-listening, no analysis, no tags): YouTube's list, in YouTube's order", () => {
  const { catalog, base, v2, cleanup } = setup();
  addSong(catalog, S, { title: "Seed", artist: "Ali" });
  for (let i = 0; i < 6; i++) addSong(catalog, yt(i), { title: `Yt ${i}`, artist: `Y${i}` });
  related(catalog, S, [0, 1, 2, 3, 4, 5].map(yt));
  base.build({ force: true });
  const res = v2.similarTo(S, { limit: 10 });
  assert.deepEqual(res.map((r) => r.videoId), [0, 1, 2, 3, 4, 5].map(yt));
  assert.ok(res.every((r) => r.source === "youtube"));
  const ex = v2.explainSimilar(S);
  assert.equal(ex.confidence, 0);
  assert.equal(ex.ytWeight, 1, "nothing of ours: YouTube's share is all");
  cleanup();
});

test("YouTube share: strong own signals lower it to the base; the base is configurable; youtube/ours modes", () => {
  const strong = setup();
  world(strong.catalog);
  strong.base.build({ force: true });
  const ex = strong.v2.explainSimilar(S);
  assert.ok(ex.confidence > 0.8, `confidence ${ex.confidence}`);
  assert.ok(ex.ytWeight < 0.5);
  assert.equal(ex.items[0].videoId, ours(0), "ours leads when it is sure");

  // REC_YT_WEIGHT=1: YouTube's order whatever we know.
  const ytOnly = new RecommenderV2({ catalog: strong.catalog, base: strong.base, now: () => NOW, ytWeight: 1 });
  assert.deepEqual(ytOnly.similarTo(S, { limit: 6 }).map((r) => r.videoId), [0, 1, 2, 3, 4, 5].map(yt));
  const yMode = new RecommenderV2({ catalog: strong.catalog, base: strong.base, now: () => NOW, mode: "youtube" });
  const ym = yMode.similarTo(S, { limit: 20 });
  assert.ok(ym.every((r) => r.videoId.startsWith("yt") && r.source === "youtube"));
  const oMode = new RecommenderV2({ catalog: strong.catalog, base: strong.base, now: () => NOW, mode: "ours" });
  assert.ok(oMode.similarTo(S, { limit: 20 }).every((r) => !r.videoId.startsWith("yt") && r.source === "ours"));
  strong.cleanup();
});

test("both lists agree: 'both' and a bonus over either alone", () => {
  const { catalog, base, v2, cleanup } = setup();
  world(catalog);
  related(catalog, S, [ours(3)], "next"); // YouTube also lists ours3
  base.build({ force: true });
  const ex = v2.explainSimilar(S, { limit: 20 });
  const o3 = ex.items.find((r) => r.videoId === ours(3));
  assert.equal(o3.source, "both");
  assert.ok(o3.why.yt > 0 && o3.why.ours > 0);
  cleanup();
});

test("precomputed rows are used when present (contentFrom table); missing table falls back to live", () => {
  const { catalog, base, cleanup } = setup();
  world(catalog, { coListen: false });
  addSong(catalog, vid("pre"), { title: "Precomputed Pick", artist: "P", artistId: "UCp" });
  const store = new SqlNeighborStore(catalog.db);
  store.put([{ seed: S, list: [{ id: vid("pre"), parts: { audio: 0.9, tag: 0.9, lang: 1 } }] }], NOW);
  base.build({ force: true });
  const v2 = new RecommenderV2({ catalog, base, now: () => NOW, store });
  const ex = v2.explainSimilar(S);
  assert.equal(ex.contentFrom, "table");
  assert.ok(ex.items.some((r) => r.videoId === vid("pre")));
  // No table (an old read-only copy): live neighbours, same shape.
  catalog.db.exec("DROP TABLE rec_neighbors");
  const v2b = new RecommenderV2({ catalog, base, now: () => NOW });
  const ex2 = v2b.explainSimilar(S);
  assert.equal(ex2.contentFrom, "live");
  assert.ok(ex2.items.some((r) => r.videoId === ours(0)), "found by tags at request time");
  assert.ok(!ex2.items.some((r) => r.videoId === vid("pre")));
  cleanup();
});

test("anything that throws falls back to v1's answer", () => {
  const { catalog, base, cleanup } = setup();
  world(catalog);
  base.build({ force: true });
  const broken = { available: true, get() { throw new Error("boom"); } };
  const errors = [];
  const v2 = new RecommenderV2({ catalog, base, now: () => NOW, store: broken, log: { error: (m) => errors.push(m) } });
  assert.deepEqual(v2.similarTo(S, { limit: 5 }), base.similarTo(S, { limit: 5 }));
  assert.deepEqual(v2.forUser("u1", { limit: 5 }), base.forUser("u1", { limit: 5 }));
  assert.equal(errors.length, 2);
  cleanup();
});

/** One listener "me" with history, plus candidates of every kind. */
function userWorld(catalog, usersDir) {
  world(catalog);
  addSong(catalog, vid("fa1"), { title: "آهنگ تازه", artist: "خواننده", artistId: "UCfa", analysis: sound(0.79), tags: [["persian pop", 0.9]] });
  addSong(catalog, vid("en1"), { title: "English Song", artist: "Singer", artistId: "UCen", analysis: sound(0.79), tags: [["persian pop", 0.5]] });
  addSong(catalog, vid("mine2"), { title: "Ali Other", artist: "Ali", artistId: "UCali" });
  addSong(catalog, vid("mine3"), { title: "Ali Third", artist: "Ali", artistId: "UCali" });
  addSong(catalog, vid("mine4"), { title: "Ali Fourth", artist: "Ali", artistId: "UCali" });
  related(catalog, S, [vid("fa1"), vid("en1"), vid("mine2"), vid("mine3"), vid("mine4")], "next");
  // me: played the seed a lot recently, ours(1) yesterday (known), liked ours(2).
  plays(catalog, "me", [S, S, S], { start: NOW - 2 * DAY, gap: 40 });
  plays(catalog, "me", [ours(1)], { start: NOW - DAY });
  syncFile(usersDir, "me", [
    { t: "like", id: ours(2), ts: NOW - DAY },
    { t: "dislike", id: yt(0), ts: NOW - DAY },
    { t: "skip", id: yt(1), ts: NOW - DAY + MIN },
  ]);
}

test("forUser: v1's shape; known, liked, disliked and skipped songs left out; two per artist; reasons", () => {
  const { catalog, usersDir, base, v2, cleanup } = setup();
  userWorld(catalog, usersDir);
  base.build({ force: true });
  const res = v2.forUser("me", { limit: 30 });
  assert.equal(res.uid, "me");
  assert.ok(res.seeds.length >= 1 && res.seeds[0].videoId === S);
  const ids = res.items.map((i) => i.videoId);
  for (const known of [S, ours(1), ours(2), yt(0), yt(1)]) assert.ok(!ids.includes(known), known);
  for (const it of res.items) {
    assert.deepEqual(Object.keys(it), SHAPE);
    assert.ok(it.reasons.length >= 1 && it.reasons.length <= 2);
  }
  assert.equal(res.items[0].score, 1);
  assert.match(res.items[0].reasons[0], /^Because you played Seed$/);
  assert.ok(res.items.filter((i) => i.artist === "Ali").length <= 2, "two per artist");
  assert.ok(ids.includes(ours(0)));
  cleanup();
});

test("forUser: the app's choices: langs (strict), disliked tracks and artists, moods, discovery", () => {
  const { catalog, usersDir, base, v2, cleanup } = setup();
  userWorld(catalog, usersDir);
  base.build({ force: true });
  const ids = (o) => v2.forUser("me", { limit: 30, ...o }).items.map((i) => i.videoId);
  const all = ids({});
  assert.ok(all.includes(vid("fa1")) && all.includes(vid("en1")));
  assert.ok(!ids({ langs: "fa" }).includes(vid("en1")), "English dropped when only Persian is chosen");
  assert.ok(ids({ langs: "fa" }).includes(vid("fa1")));
  assert.ok(!ids({ dislikedTracks: `yt_${ours(0)}` }).includes(ours(0)));
  assert.ok(!ids({ dislikedArtists: "o3" }).includes(ours(3)));
  // Familiar (0) ranks the listener's own artist higher than adventurous (1) does.
  const rank = (o, id) => { const l = ids(o); return l.includes(id) ? l.indexOf(id) : 99; };
  assert.ok(rank({ discovery: 0 }, vid("mine2")) < rank({ discovery: 1 }, vid("mine2")));
  // A mood asked for lifts the songs that fit it (and sinks the ones that don't).
  addSong(catalog, vid("calm"), { title: "Calm One", artist: "Calm", artistId: "UCcalm", analysis: sound(0.05, { relaxed: 1, acoustic: 1, energy: 0, arousal: 0 }) });
  addSong(catalog, vid("loud"), { title: "Loud One", artist: "Loud", artistId: "UCloud", analysis: sound(0.95) });
  related(catalog, S, [vid("calm"), vid("loud")], "next");
  const fresh = new RecommenderV2({ catalog, base, now: () => NOW }); // neighbour lists are cached per seed
  const at = (o, id) => fresh.forUser("me", { limit: 30, ...o }).items.map((i) => i.videoId).indexOf(id);
  assert.ok(at({ moods: "sleep" }, vid("calm")) >= 0);
  assert.ok(at({ moods: "sleep" }, vid("calm")) < at({}, vid("calm")), "sleep lifts the calm song");
  assert.ok(at({ moods: "sleep" }, vid("calm")) < at({ moods: "sleep" }, vid("loud")));
  assert.ok(at({ moods: "party" }, vid("loud")) < at({ moods: "party" }, vid("calm")));
  cleanup();
});

test("forUser cold start: seed artists, else friends' popular songs", () => {
  const { catalog, base, v2, cleanup } = setup();
  world(catalog, { coListen: false });
  plays(catalog, "f1", [yt(5)], { start: NOW - DAY });
  plays(catalog, "f2", [yt(5)], { start: NOW - DAY });
  base.build({ force: true });
  const cold = v2.forUser("newbie", { seedArtists: ["Ali"] });
  assert.ok(cold.seeds.some((s) => s.videoId === S));
  assert.ok(cold.items.length > 0);
  assert.ok(!cold.items.some((i) => i.videoId === S), "the seed itself isn't suggested");
  assert.match(cold.items[0].reasons[0], /^Because you like Ali$/);
  const pop = v2.forUser("newbie2", {});
  assert.deepEqual(pop.seeds, []);
  assert.equal(pop.items[0].videoId, yt(5));
  assert.deepEqual(pop.items[0].reasons, ["Popular with friends"]);
  assert.deepEqual(v2.forUser("", {}).items.map((i) => i.videoId), pop.items.map((i) => i.videoId));
  cleanup();
});

test("explainUser: every factor per pick and v1's list beside it", () => {
  const { catalog, usersDir, base, v2, cleanup } = setup();
  userWorld(catalog, usersDir);
  base.build({ force: true });
  const ex = v2.explainUser("me", { limit: 5, langs: "fa,xx", discovery: "0.9" });
  assert.equal(ex.version, "v2");
  assert.deepEqual(ex.debug.prefs.langs, ["fa"]);
  assert.equal(ex.debug.prefs.discovery, 0.9);
  assert.ok(ex.items.every((i) => i.why && typeof i.why.agg === "number" && "taste" in i.why && "familiar" in i.why));
  assert.ok(Array.isArray(ex.v1));
  assert.ok(ex.debug.neighbours[S]);
  cleanup();
});

test("normPrefs: lists from strings or arrays, unknown values dropped, discovery clamped", () => {
  const p = normPrefs({ langs: "FA, en,xx", moods: ["chill", "nope", "sad"], discovery: "3", dislikedTracks: `yt_${S},bad`, dislikedArtists: "Ebi" });
  assert.deepEqual([...p.langs], ["fa", "en"]);
  assert.deepEqual(p.moods, ["chill", "sad"]);
  assert.equal(p.discovery, 1);
  assert.deepEqual([...p.dislikedTracks], [S]);
  assert.deepEqual([...p.dislikedArtists], ["ebi"]);
  assert.equal(normPrefs({}).discovery, 0.4);
  assert.equal(normPrefs({ discovery: "" }).discovery, 0.4);
});

test("routes: /recommend and /recommend/similar answers keep v1's item shape (source extra); song/related keys unchanged", async () => {
  const { catalog, usersDir, base, v2, cleanup } = setup();
  userWorld(catalog, usersDir);
  base.build({ force: true });
  const url = (q) => new URL(`http://x${q}`);
  const opts = { mpUser: "me", isMaster: false, ownerUid: () => null };
  const v1Items = (await recommendAnswer(base, url("/recommend?limit=10"), opts)).items;
  const v2Items = (await recommendAnswer(v2, url("/recommend?limit=10&langs=fa,en&moods=chill&discovery=0.3"), opts)).items;
  assert.ok(v1Items.length && v2Items.length);
  const keys = ["id", "title", "artist", "reason", "archived"];
  for (const it of v1Items) assert.deepEqual(Object.keys(it), keys);
  for (const it of v2Items) {
    assert.deepEqual(Object.keys(it), [...keys, "source"]);
    assert.match(it.id, /^yt_[A-Za-z0-9_-]{11}$/);
    assert.equal(typeof it.title, "string");
    assert.equal(typeof it.reason, "string");
    assert.equal(typeof it.archived, "boolean");
  }
  const sim = recommendSimilarAnswer(v2, url(`/recommend/similar?id=yt_${S}&limit=5`)).items;
  assert.equal(sim.length, 5);
  assert.deepEqual(recommendSimilarAnswer(v2, url("/recommend/similar?id=nope")), { items: [] });
  _clearRelatedCache();
  const rel = songRelated(catalog, v2, S, "me");
  assert.deepEqual(Object.keys(rel), Object.keys(emptyRelated()));
  assert.ok(rel.similar.length > 0);
  assert.deepEqual(Object.keys(rel.similar[0]), ["videoId", "title", "artists", "album", "durationS", "archived"]);
  _clearRelatedCache();
  assert.equal(chooseRecommender(base, v2, "v2"), v2);
  assert.equal(chooseRecommender(base, v2, "v1"), base);
  assert.equal(chooseRecommender(base, v2, undefined), base);
  assert.equal(chooseRecommender(base, null, "v2"), base);
  cleanup();
});

test("works with no listener files at all (Iran copy without USERS_DIR) and on a read-only catalog", () => {
  const dir = mkdtempSync(join(tmpdir(), "recv2-ro-"));
  const file = join(dir, "c.db");
  const home = new Catalog(file);
  world(home);
  home.close();
  const ro = new Catalog(file, { readOnly: true });
  const base = new Recommender({ catalog: ro, usersDir: join(dir, "no-such-dir"), now: () => NOW });
  const v2 = new RecommenderV2({ catalog: ro, base, now: () => NOW });
  const sim = v2.similarTo(S, { limit: 8 });
  assert.equal(sim.length, 8);
  assert.ok(v2.forUser("u1", { limit: 5 }).items.length > 0);
  assert.ok(v2.forUser("someone-new", { limit: 5 }).items.length >= 0);
  ro.close();
});

test("Iran catalog with RECOMMENDER=v2 answers exactly what home's v2 gives", async () => {
  const TOKEN = "secret-token";
  const UID = "aaaaaaaaaaaa";
  const dir = mkdtempSync(join(tmpdir(), "recv2-iran-"));
  const file = join(dir, "c.db");
  const usersDir = join(dir, "users");
  const home = new Catalog(file);
  world(home);
  plays(home, UID, [S], { start: Date.now() - DAY });
  home.db.exec("DROP TABLE rec_neighbors"); // as on a store copy seeded before v31
  const copy = new Catalog(file, { readOnly: true });
  const iran = createIranCatalog({ catalog: copy, token: TOKEN, usersDir, recommenderVersion: "v2", log: { error() {} } });
  const srv = http.createServer(async (req, res) => {
    if (!(await iran.handle(req, res, new URL(req.url, "http://x")))) res.writeHead(404).end("{}");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const at = `http://127.0.0.1:${srv.address().port}`;
  const headers = { authorization: `Bearer ${makeUserToken(TOKEN, UID)}` };
  try {
    const base = new Recommender({ catalog: home, usersDir });
    const v2 = new RecommenderV2({ catalog: home, base });
    const get = async (p) => (await fetch(at + p, { headers })).json();
    const sim = await get(`/recommend/similar?id=${S}&limit=6`);
    assert.deepEqual(sim, recommendSimilarAnswer(v2, new URL(`http://x/recommend/similar?id=${S}&limit=6`)));
    assert.ok(sim.items.length === 6 && sim.items.every((i) => i.source));
    const rec = await get("/recommend?limit=5");
    assert.deepEqual(rec, JSON.parse(JSON.stringify(await recommendAnswer(v2, new URL("http://x/recommend?limit=5"), { mpUser: UID, isMaster: false, ownerUid: () => null }))));
    _clearRelatedCache();
    const rel = await get(`/song/related?id=${S}`);
    assert.deepEqual(Object.keys(rel), Object.keys(emptyRelated()));
    _clearRelatedCache();
  } finally {
    srv.close();
    copy.close();
    home.close();
  }
});

test("seedsToBuild: songs our listeners play, most listened first", () => {
  const { catalog, base, v2, cleanup } = setup();
  world(catalog);
  plays(catalog, "u9", [S, S, S], { start: NOW - DAY });
  base.build({ force: true });
  const seeds = v2.seedsToBuild();
  assert.equal(seeds[0], S);
  assert.ok(seeds.includes(ours(3)));
  assert.ok(!seeds.includes(yt(0)), "never played");
  cleanup();
});

test("speed: similarTo and forUser stay fast on a few thousand songs", () => {
  const { catalog, base, usersDir, cleanup } = setup();
  const db = catalog.db;
  db.exec("BEGIN");
  const ins = db.prepare("INSERT INTO songs(video_id,status,title,artist,plays) VALUES(?,'stored',?,?,0)");
  const tr = db.prepare("INSERT INTO related(video_id,related_id,kind,rank) VALUES(?,?,'related',?)");
  const tag = db.prepare("INSERT INTO song_tags(tag,video_id,weight,src) VALUES(?,?,?,'t')");
  const sa = db.prepare("INSERT INTO song_artists(video_id,artist_id,position) VALUES(?,?,0)");
  const id = (i) => ("s" + i).padEnd(11, "_");
  for (let i = 0; i < 4000; i++) {
    ins.run(id(i), `Song ${i}`, `Artist ${i % 300}`);
    sa.run(id(i), `UC${i % 300}`);
    tag.run(`style${i % 40}`, id(i), 0.8);
    for (let k = 1; k <= 30; k++) tr.run(id(i), id((i * 7 + k * 13) % 4000), k);
  }
  db.exec("COMMIT");
  const ev = [];
  for (let u = 0; u < 30; u++) for (let j = 0; j < 40; j++) ev.push({ videoId: id((u * 37 + j * 11) % 4000), uid: `u${u}`, at: NOW - 5 * DAY + j * 3 * MIN, source: "disk" });
  catalog.recordPlays(ev);
  base.build({ force: true });
  const v2 = new RecommenderV2({ catalog, base, now: () => NOW });
  let t = performance.now();
  for (let i = 0; i < 20; i++) v2.similarTo(id(i * 50), { limit: 20 });
  const perSimilar = (performance.now() - t) / 20;
  t = performance.now();
  for (let u = 0; u < 10; u++) v2.forUser(`u${u}`, { limit: 30 });
  const perUser = (performance.now() - t) / 10;
  assert.ok(perSimilar < 100, `similarTo ${perSimilar.toFixed(1)} ms`);
  assert.ok(perUser < 300, `forUser ${perUser.toFixed(1)} ms`);
  cleanup();
});
