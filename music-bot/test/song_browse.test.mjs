import { strict as assert } from "node:assert";
import { test } from "node:test";
import { buildBrowse, browseGroups, tileSongs, spreadArtists, guessLang } from "../src/song_browse.js";

const song = (id, o = {}) => ({
  id,
  title: o.title ?? `Song ${id}`,
  artist: o.artist ?? `Artist ${id}`,
  year: o.year ?? 2018,
  plays: o.plays ?? 0,
  listeners: 0,
  createdAt: o.createdAt ?? 0,
  stored: true,
  fa: !!o.fa,
  tags: new Map(Object.entries(o.tags ?? {}).map(([k, v]) => [k, typeof v === "number" ? { w: v, src: "lastfm" } : v])),
  a: o.a ?? null,
  seeds: o.seeds ? new Set(o.seeds) : null,
});

// n songs with ids `${prefix}${i}` (distinct artists and titles), same options.
const many = (prefix, n, o = {}) => Array.from({ length: n }, (_, i) => song(`${prefix}${i}`, o));

test("Persian rap: fa songs with hip hop go to persian:fa-rap, not fa-pop; non-Persian ones go to genre:rap only", () => {
  const fa = many("fr", 35, { fa: true, tags: { "hip hop": 1 } });
  const en = many("en", 35, { tags: { "hip hop": 1 } });
  const b = buildBrowse([...fa, ...en]);
  assert.equal(b.tiles["persian:fa-rap"].count, 35);
  assert.equal(b.tiles["persian:fa-pop"]?.count ?? 0, 0);
  const faRapIds = new Set(b.tiles["persian:fa-rap"].top);
  for (const s of en) assert.ok(!faRapIds.has(s.id), `${s.id} must not be in persian:fa-rap`);
  const rapIds = new Set(b.tiles["genre:rap"].top);
  for (const s of en) assert.ok(rapIds.has(s.id), `${s.id} should be in genre:rap`);
});

test("Sonati needs Persian: non-Persian traditional songs are not fa-trad; Persian songs seeded sonati are", () => {
  const en = many("tr", 35, { tags: { traditional: 1 } });
  assert.equal(buildBrowse(en).tiles["persian:fa-trad"], undefined);
  const fa = many("st", 35, { fa: true, seeds: ["sonati"] });
  assert.equal(buildBrowse(fa).tiles["persian:fa-trad"].count, 35);
});

test("audio-model genre guesses are ignored when a song has real tags", () => {
  const withReal = many("rp", 35, { tags: { pop: 1, house: { w: 0.9, src: "analysis" } } });
  const b1 = buildBrowse(withReal);
  assert.equal(b1.tiles["genre:pop"].count, 35);
  assert.equal(b1.tiles["genre:house"], undefined);

  const onlyGuess = many("go", 35, { tags: { house: { w: 0.9, src: "analysis" } } });
  assert.equal(buildBrowse(onlyGuess).tiles["genre:house"].count, 35);

  const weak = many("gw", 35, { tags: { house: { w: 0.3, src: "analysis" } } });
  assert.equal(buildBrowse(weak).tiles["genre:house"], undefined);
});

test("Discogs release tags count little when Last.fm tags the song", () => {
  const withLastfm = many("dl", 35, { tags: { pop: 1, amapiano: { w: 1, src: "discogs" } } });
  assert.equal(buildBrowse(withLastfm).tiles["genre:afro"], undefined);

  const onlyDiscogs = many("dd", 35, { tags: { amapiano: { w: 1, src: "discogs" } } });
  assert.equal(buildBrowse(onlyDiscogs).tiles["genre:afro"].count, 35);
});

test("no audio analysis never passes the low-energy mood rules", () => {
  const songs = many("cm", 40, { tags: { relaxed: { w: 0.9, src: "mood" } }, a: null });
  const b = buildBrowse(songs);
  assert.equal(b.tiles["mood:chill"].count, 40);
  assert.equal(b.tiles["mood:peaceful"], undefined);
  assert.equal(b.tiles["activity:sleep"], undefined);
});

test("duplicate uploads (same artist and title, video suffix) count once", () => {
  const songs = many("up", 35, { tags: { pop: 1 } });
  const copies = Array.from({ length: 5 }, (_, i) =>
    song(`copy${i}`, {
      artist: songs[3].artist,
      title: `${songs[3].title} (Official Music Video)`,
      tags: { pop: 1 },
    }),
  );
  const b = buildBrowse([...songs, ...copies]);
  assert.equal(b.tiles["genre:pop"].count, 35);
});

test("spreadArtists moves an artist's extra songs down so another artist rises to the top", () => {
  const list = [0, 1, 2, 3, 4, 5].map((i) => ({ s: { artist: "A" }, rank: 10 - i }));
  list.push({ s: { artist: "B" }, rank: 8.5 });
  spreadArtists(list);
  const first4 = list.slice(0, 4).map((m) => m.s.artist);
  assert.ok(first4.includes("B"), `B should be in the first 4, got ${first4.join(",")}`);
});

test("guessLang: script, then title words, then song tags", () => {
  assert.equal(
    guessLang({ title: "Despacito", artist: "Luis Fonsi", tags: new Map([["reggaeton", { w: 1, src: "lastfm" }]]) }),
    "es",
  );
  assert.equal(guessLang({ title: "사랑", artist: "Someone", tags: new Map() }), "ko");
  assert.equal(
    guessLang({ title: "Love Me Tender", artist: "Elvis", tags: new Map([["latin", { w: 1, src: "lastfm" }]]) }),
    "en",
  );
  assert.equal(guessLang({ title: "Привет", artist: "Someone", tags: new Map() }), "ru");
});

test("browseGroups orders Persian first for Persian listeners, and every tile has the expected shape", () => {
  const fa = many("gf", 35, { fa: true, tags: { "hip hop": 1 } });
  const happy = many("gh", 35, { tags: { happy: { w: 0.9, src: "mood" } } });
  const built = buildBrowse([...fa, ...happy]);

  const persianFirst = browseGroups(built, { persian: true });
  assert.equal(persianFirst[0].id, "persian");
  const persianLast = browseGroups(built, { persian: false });
  assert.equal(persianLast[0].id, "mood");

  for (const group of persianFirst) {
    for (const t of group.tiles) {
      assert.ok(t.id);
      assert.ok(t.name);
      assert.match(t.color, /^#/);
      assert.equal(typeof t.count, "number");
      assert.ok(Array.isArray(t.art));
    }
  }
});

test("tileSongs pages a tile's songs and returns null for an unknown tile", () => {
  const built = buildBrowse(many("ts", 35, { fa: true, tags: { "hip hop": 1 } }));
  const page = tileSongs(built, "persian:fa-rap", { offset: 10, limit: 5 });
  assert.equal(page.ids.length, 5);
  assert.equal(page.total, 35);
  assert.equal(tileSongs(built, "nope:nope"), null);
});

test("tiles with the same top songs show different pictures; a tile with nothing of its own keeps its first", () => {
  const tile = (top) => ({ count: top.length, top, new: [], subs: {} });
  const built = { builtAt: 0, tiles: { "persian:fa-rap": tile(["a", "b", "c", "d"]), "persian:fa-rock": tile(["a", "b", "c", "d"]), "persian:fa-sad": tile(["a", "b", "c", "d"]), "persian:fa-dance": tile(["a"]) } };
  const before = JSON.stringify(built);
  const tiles = browseGroups(built, { persian: true }).flatMap((g) => g.tiles);
  assert.equal(tiles.length, 4);
  const first = tiles.filter((t) => t.id !== "persian:fa-dance").map((t) => t.art[0]);
  assert.equal(new Set(first).size, 3);
  assert.deepEqual(tiles.find((t) => t.id === "persian:fa-dance").art, ["a"]);
  for (const t of tiles) assert.equal(new Set(t.art).size, t.art.length);
  assert.equal(JSON.stringify(built), before);
});
