import { strict as assert } from "node:assert";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { Catalog } from "../src/catalog.js";
import { buildNames, suggestNames, SuggestNames, sounds } from "../src/suggest_names.js";
import { loadNames } from "../src/suggest_names_worker.js";
import { mkdtempSync } from "./temp_dirs.mjs";
import { startServer, MASTER } from "./real_server.mjs";

const artist = (name, extra = {}) => ({ type: "artist", name, ...extra });
const song = (name, by, id) => ({ type: "song", name, artist: by, id });
const names = (list) => list.map((x) => x.name);
const vid = (n) => `vid${String(n).padStart(8, "0")}`;

const index = buildNames([
  artist("Ebi"),
  artist("Dariush"),
  artist("گوگوش"),
  artist("Moein", { aliases: ["معین"] }),
  song("Shab Mahtab", "Googoosh", vid(1)),
  song("Daryaye Del", "Ebi", vid(2)),
  artist("Damahi"),
]);

test("most listened first; a word of a title or its artist counts", () => {
  assert.deepEqual(names(suggestNames(index, "da")), ["Dariush", "Daryaye Del", "Damahi"]);
  assert.deepEqual(suggestNames(index, "mah"), [{ type: "song", name: "Shab Mahtab", artist: "Googoosh" }]);
  assert.deepEqual(names(suggestNames(index, "ebi")), ["Ebi", "Daryaye Del"]);
  assert.equal(suggestNames(index, "d", { limit: 2 }).length, 2);
  assert.deepEqual(suggestNames(index, ""), []);
  assert.deepEqual(suggestNames(index, "zzzz"), []);
  assert.deepEqual(suggestNames(null, "da"), []);
});

test("Persian and English letters find each other, and one mistake is forgiven", () => {
  assert.equal(sounds("dariush"), sounds("داریوش"));
  assert.deepEqual(names(suggestNames(index, "googoosh")), ["Shab Mahtab", "گوگوش"]);
  assert.deepEqual(names(suggestNames(index, "داریوش")), ["Dariush"]);
  assert.deepEqual(names(suggestNames(index, "معين")), ["معین"]); // the alias, Arabic yeh typed
  assert.deepEqual(names(suggestNames(index, "dariosh")), ["Dariush"]);
  assert.deepEqual(names(suggestNames(index, "dariuhs")), ["Dariush"]);
  assert.deepEqual(names(suggestNames(index, "darush")), ["Dariush"]);
});

test("the list has a hard size limit", () => {
  const many = Array.from({ length: 5000 }, (_, i) => artist(`Band number ${i}`));
  const small = buildNames(many, { maxBytes: 20_000 });
  assert.ok(small.n > 100 && small.n < 1000, `${small.n}`);
  assert.ok(small.bytes <= 20_000);
  assert.equal(buildNames(many, { maxNames: 7 }).n, 7);
});

/** A catalog; add(n, title, kind, plays, listeners): a stored song and its plays. */
const catalogWith = () => {
  const c = new Catalog(join(mkdtempSync(join(tmpdir(), "sn-")), "c.db"));
  const add = (n, title, kind, plays, listeners = 2) => {
    c.db.prepare("INSERT INTO songs(video_id,status,title,artist,source_kind) VALUES(?, 'stored', ?, 'Someone', ?)").run(vid(n), title, kind);
    c.recordPlays(Array.from({ length: plays }, (_, i) => ({ videoId: vid(n), uid: `user${i % listeners}` })));
  };
  return { c, add };
};

test("only public releases listeners played; blocked songs never, also later", () => {
  const { c, add } = catalogWith();
  add(1, "Public Song", "ytm_track", 5);
  add(2, "Private Holiday Video", "youtube", 50);
  add(3, "Private Clip", "ytm_video", 50);
  add(4, "Public Blocked", "ytm_track", 9);
  add(5, "Never Played", "ytm_track", 0);
  add(6, "Public Later", "ytm_track", 2);
  c.db.prepare("INSERT INTO artists(id,name,subscribers) VALUES('UCa','Public Band',10)").run();
  c.db.prepare("INSERT INTO song_artists(video_id,artist_id,position) VALUES(?,'UCa',0)").run(vid(1));
  c.db.prepare("INSERT INTO mb_aliases(alias_norm,artist_id,alias) VALUES('x','UCa','گروه مردم')").run();
  c.blocked.block({ id: vid(4), reason: "report" });

  const built = buildNames(loadNames(c.db));
  assert.deepEqual(names(suggestNames(built, "p")), ["Public Band", "Public Song", "Public Later"]);
  assert.deepEqual(suggestNames(built, "never"), []);
  assert.deepEqual(names(suggestNames(built, "گروه")), ["گروه مردم"]);

  const service = new SuggestNames();
  assert.deepEqual(service.answer("public", 8, c.blocked), { names: [] }); // still building
  service.use(built);
  assert.equal(service.answer("public", 8, c.blocked).names.length, 3);
  c.blocked.block({ id: vid(6), reason: "report" });
  assert.deepEqual(names(service.answer("public", 8, c.blocked).names), ["Public Band", "Public Song"]);
});

test("what only one person played is not named, unless the world knows it", () => {
  const { c, add } = catalogWith();
  add(1, "Quiet Secret", "ytm_track", 40, 1);
  add(2, "Quiet Shared", "ytm_track", 2, 2);
  add(3, "Quiet Hit", "ytm_track", 3, 1);
  add(4, "Quiet Hit at our wedding", "youtube", 3, 1); // matched by its name alone
  add(5, "Quiet Rarity", "ytm_track", 3, 1);
  c.recordPlays([{ videoId: vid(1) }, { videoId: vid(1), uid: null }]); // nobody's name on them: not a second person
  for (const [n, listeners] of [[3, 5000], [4, 5000], [5, 3], [6, null]]) {
    c.db.prepare("INSERT INTO lastfm_tracks(video_id,listeners) VALUES(?,?)").run(vid(n), listeners);
    c.db.prepare("INSERT OR REPLACE INTO tracks(video_id,title,artists_json) SELECT ?, title, '[]' FROM songs WHERE video_id=?").run(vid(n), vid(n));
  }
  for (const [n, id, name] of [[1, "UCs", "Quiet Nobody"], [2, "UCt", "Quiet Band"], [5, "UCf", "Quiet Star"]]) {
    c.db.prepare("INSERT INTO artists(id,name,subscribers) VALUES(?,?,?)").run(id, name, n === 5 ? 90_000 : 12);
    c.db.prepare("INSERT INTO song_artists(video_id,artist_id,position) VALUES(?,?,0)").run(vid(n), id);
  }
  const built = buildNames(loadNames(c.db));
  assert.deepEqual(names(suggestNames(built, "quiet")).sort(), ["Quiet Band", "Quiet Hit", "Quiet Shared", "Quiet Star"]);
});

test("GET /search/names: built beside the server, for signed-in callers only", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sn-srv-"));
  const c = new Catalog(join(dir, "catalog", "catalog.db"));
  c.db.prepare("INSERT INTO songs(video_id,status,title,artist,source_kind) VALUES(?, 'stored', 'Public Song', 'Someone', 'ytm_track')").run(vid(1));
  c.recordPlays([{ videoId: vid(1), uid: "a" }, { videoId: vid(1), uid: "b" }]);
  c.db.close();
  const srv = await startServer({ dir, env: { SUGGEST_NAMES_FIRST_DELAY_S: "1" } });
  t.after(() => srv.stop());
  assert.equal((await srv.call("GET", "/search/names?q=pu")).status, 401);
  let res;
  for (let i = 0; i < 200; i++) {
    res = await srv.call("GET", "/search/names?q=pu", undefined, { token: MASTER });
    if (res.body.names?.length) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.names, [{ type: "song", name: "Public Song", artist: "Someone" }]);
  // Through a mirror: the same, asked of home.
  const mirror = await startServer({ env: { HOME_URL: srv.url } });
  t.after(() => mirror.stop());
  res = await mirror.call("GET", "/search/names?q=pu", undefined, { token: MASTER });
  assert.equal(res.status, 200);
  assert.equal(res.body.names[0].name, "Public Song");
});
