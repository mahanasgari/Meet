import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanTags, legacyTag, tagsFromText, langFromTracks, taxonomyJson, ALL_TAGS } from "../src/explore_taxonomy.js";
import { PublicPlaylists, parseTags } from "../src/public_playlists.js";

test("names → grouped tags: French rock is two tags, sub-genres bring their genre", () => {
  assert.deepEqual(tagsFromText("French Rock Classics").sort(), ["genre:rock", "lang:fr"]);
  assert.deepEqual(tagsFromText("Indie Rock Anthems").sort(), ["genre:indie", "genre:rock", "sub:indie-rock"]);
  const remix = tagsFromText("ریمیکس آهنگ شاد ایرانی");
  for (const t of ["style:remix", "mood:happy", "lang:fa"]) assert.ok(remix.includes(t), t);
  assert.ok(tagsFromText("Best of 80's Pop").includes("era:80s"));
  assert.ok(tagsFromText("R&B Hits").includes("genre:rnb"));
  assert.ok(tagsFromText("Powerful Women of Pop").includes("genre:pop"));
  assert.ok(!tagsFromText("Powerful Women of Pop").includes("mood:energize")); // whole words only
  assert.deepEqual(tagsFromText("Weihnachten Hits"), []);
});

test("cleanTags drops unknown, dedupes, adds parents; legacy tag for old apps", () => {
  assert.deepEqual(cleanTags(["sub:house", "nope", "sub:house", "genre:electronic"]), ["sub:house", "genre:electronic"]);
  assert.equal(legacyTag(["lang:fa", "genre:pop"]), "persian-pop");
  assert.equal(legacyTag(["lang:fa", "genre:traditional"]), "persian-classic");
  assert.equal(legacyTag(["genre:rock", "mood:sad"]), "sad");
  assert.equal(legacyTag(["genre:metal"]), "rock");
  assert.equal(legacyTag(["lang:fr"]), "other");
  assert.ok(taxonomyJson().find((g) => g.id === "sub").items.every((i) => ALL_TAGS.has(i.parent)));
  assert.deepEqual(parseTags("genre:rock, lang:fr,bad"), ["genre:rock", "lang:fr"]);
});

test("language from the songs' script; Persian vs Arabic by Persian-only letters", () => {
  const fa = Array.from({ length: 10 }, (_, i) => ({ t: i % 2 ? "گل گلدون" : "Song", a: "خواننده" }));
  assert.equal(langFromTracks(fa), "lang:fa");
  assert.equal(langFromTracks(Array.from({ length: 10 }, () => ({ t: "حبيبي", a: "عمرو دياب" }))), "lang:ar");
  assert.equal(langFromTracks(Array.from({ length: 10 }, () => ({ t: "사랑", a: "IU" }))), "lang:ko");
  assert.equal(langFromTracks(Array.from({ length: 10 }, () => ({ t: "Hello", a: "Adele" }))), null);
});

const clean = (t) => (t && t.id && t.u ? { id: t.id, t: t.t || "?", a: t.a || "", u: t.u, art: t.art } : null);
const yt = (n) => Array.from({ length: n }, (_, i) => ({ id: `yt_${String(i).padStart(11, "v")}`, t: `Song ${i}`, a: "A", u: `https://www.youtube.com/watch?v=${String(i).padStart(11, "v")}` }));

test("store: filter by several tags, counts for Browse and narrowing, publish with tags or the old tag", () => {
  const file = join(mkdtempSync(join(tmpdir(), "tx-")), "p.db");
  const s = new PublicPlaylists({ file, cleanTrack: clean });
  const frRock = s.upsertPlatform({ source: "youtube", ref: "yt:1", ownerName: "YouTube Music", name: "Rock français", tags: ["genre:rock", "lang:fr"], tracks: yt(10) });
  const enRock = s.upsertPlatform({ source: "youtube", ref: "yt:2", ownerName: "YouTube Music", name: "Rock", tags: ["genre:rock", "lang:en"], tracks: yt(10) });
  const mine = s.publish({ owner: "u", ownerName: "m", name: "Mine", tags: ["sub:indie-rock", "mood:sad"], tracks: yt(2) });
  const old = s.publish({ owner: "u", ownerName: "m", name: "Old app", tag: "persian-pop", tracks: yt(2) });
  assert.deepEqual(s.list({ tags: "genre:rock,lang:fr" }).map((p) => p.id), [frRock]);
  assert.deepEqual(s.list({ tags: ["genre:rock"] }).map((p) => p.id).sort(), [frRock, enRock, mine].sort());
  assert.deepEqual(s.get(mine).tags, ["sub:indie-rock", "genre:rock", "mood:sad"]);
  assert.equal(s.get(mine).tag, "sad");
  assert.deepEqual(s.get(old).tags, ["lang:fa", "genre:pop"]);
  assert.equal(s.list({ tag: "persian-pop" })[0].id, old); // old apps' filter still works
  assert.deepEqual(s.tagCounts({ tags: "genre:rock" }), { "lang:fr": 1, "lang:en": 1, "sub:indie-rock": 1, "mood:sad": 1 });
  assert.equal(s.tagCounts({})["genre:rock"], 3);
  assert.equal(s.tagCounts({ from: "listeners" })["genre:rock"], 1);
  assert.throws(() => s.publish({ owner: "u", ownerName: "m", name: "X", tags: ["bad"], tracks: yt(1) }), /bad_tag/);
  // Re-tag from the name and songs, without the platform.
  assert.equal(s.retagPlatform("yt:2", ["genre:rock", "era:80s"]), true);
  assert.ok(s.get(enRock).tags.includes("era:80s"));
  s.setHidden(frRock, true);
  assert.equal(s.tagCounts({})["lang:fr"], undefined);
  s.remove(enRock, null, { admin: true });
  assert.equal(s.tagCounts({})["era:80s"], undefined);
  // Re-opening keeps tags; playlists from before get theirs from the old tag + name.
  s.db.exec("UPDATE playlists SET tags_json='[]' WHERE id='" + old + "'");
  const again = new PublicPlaylists({ file, cleanTrack: clean });
  assert.deepEqual(again.get(old).tags, ["lang:fa", "genre:pop"]);
});
