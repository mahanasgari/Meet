import { strict as assert } from "node:assert";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Catalog } from "../src/catalog.js";
import { PERSIAN_WEIGHT, findPersianArtists, isPersianText } from "../src/persian.js";
import { CHART_IDS } from "../src/persian_chart.js";

const NOW = Date.UTC(2026, 10, 30, 12);
const open = () => new Catalog(join(mkdtempSync(join(tmpdir(), "fa-")), "catalog.db"));
const song = (videoId, title, durationS = 200) => ({ videoId, title, durationS, artists: [] });

test("isPersianText: Persian letters, not Arabic or Urdu", () => {
  assert.equal(isPersianText("محسن چاوشی"), true);
  assert.equal(isPersianText("گوگوش"), true);
  assert.equal(isPersianText("عمرو دياب"), false); // Arabic
  assert.equal(isPersianText("عاطف اسلم ہے"), false); // Urdu letter
  assert.equal(isPersianText("Googoosh"), false);
});

test("findPersianArtists: seeds, then only mostly-Persian similar artists", () => {
  const c = open();
  // Seeds: a Persian-script name, a known name; a global star they both list.
  c.saveArtistPage("UCfa1", { name: "محسن چاوشی", related: [{ id: "UCfa2", name: "Googoosh" }, { id: "UCfa3", name: "Ebi Band" }, { id: "UCstar", name: "Star" }] }, NOW);
  c.saveArtistPage("UCfa2", { name: "Googoosh", subscribers: 1e6, related: [{ id: "UCfa1" }, { id: "UCfa3" }, { id: "UCstar" }] }, NOW);
  // Not a seed, but mostly similar to Persian artists.
  c.saveArtistPage("UCfa3", { name: "Ebi Band", related: [{ id: "UCfa1" }, { id: "UCfa2" }, { id: "UCstar" }] }, NOW);
  // The global star: listed by Persian artists, but similar to others.
  c.saveArtistPage("UCstar", { name: "Star", related: [{ id: "UCx1" }, { id: "UCx2" }, { id: "UCx3" }, { id: "UCfa1" }] }, NOW);
  // Same name as a seed with fewer subscribers: not picked.
  c.saveArtistPage("UCother", { name: "Googoosh", subscribers: 10 }, NOW);
  // MusicBrainz says Iran, but its similar artists aren't Persian: left out.
  c.saveArtistPage("UCmb", { name: "US Rapper", related: [{ id: "UCx1" }, { id: "UCx2" }, { id: "UCx3" }] }, NOW);
  c.saveArtistPage("UCmb2", { name: "Iranian Band" }, NOW);
  c.db.exec(`INSERT INTO mb_artists(artist_id,country) VALUES('UCmb','IR'),('UCmb2','IR')`);
  const found = findPersianArtists(c.db);
  assert.equal(found.has("UCmb"), false);
  assert.equal(found.get("UCmb2"), "mb");
  assert.equal(found.get("UCfa1"), "name");
  assert.equal(found.get("UCfa2"), "seed");
  assert.equal(found.get("UCfa3"), "related");
  assert.equal(found.has("UCstar"), false);
  assert.equal(found.has("UCother"), false);
  c.close();
});

test("boostPersian + nextJobs: Persian after listeners' songs, before prefetch and the crawl", () => {
  const c = open();
  c.saveArtistPage("UCfa", { name: "Persian", subscribers: 1000, songs: [song("fa1", "a"), song("fa2", "b"), song("falong", "mix", 3600)] }, NOW);
  c.saveArtistPage("UCbig", { name: "Big", subscribers: 1e9, songs: [song("big1", "x")] }, NOW);
  c.enqueue(["big1"], "crawl", NOW, new Map([["big1", 900]]));
  c.enqueue(["fa1"], "prefetch", NOW);
  c.enqueue(["pre1"], "prefetch", NOW);
  c.enqueue(["int1"], "interest", NOW);
  c.setPersianArtists([["UCfa", "seed"]], NOW);
  assert.equal(c.isPersianArtist("UCfa"), true);
  // fa1 moved up, fa2 queued, the hour-long mix left out.
  assert.deepEqual(c.boostPersian(["UCfa"], NOW), { boosted: 1, added: 1 });
  assert.equal(c.boostPersian(["UCfa"], NOW).boosted, 0); // already up
  const order = [];
  for (let i = 0; i < 6; i++) order.push(...c.nextJobs("s1", 1, NOW + 1000));
  assert.equal(order[0], "int1");
  assert.deepEqual(new Set(order.slice(1, 3)), new Set(["fa1", "fa2"]));
  assert.deepEqual(order.slice(3), ["pre1", "big1"]);
  // Urgent claims (budget nearly used) don't take Persian crawl songs.
  c.enqueue(["fa9"], "crawl", NOW, new Map([["fa9", PERSIAN_WEIGHT + 5]]));
  assert.deepEqual(c.nextJobs("s1", 1, NOW + 2000, { urgentOnly: true }), []);
  c.close();
});

test("nextArtistPages: Persian artists' pages first", () => {
  const c = open();
  c.saveArtistPage("UCseen", { name: "Seen", related: [{ id: "UCa", name: "A" }, { id: "UCb", name: "B" }, { id: "UCfa", name: "FA" }] }, NOW - 10);
  c.setPersianArtists([["UCfa", "related"]], NOW);
  const next = c.nextArtistPages(2, NOW);
  assert.equal(next[0], "UCfa");
  assert.equal(next.length, 2);
  assert.equal(new Set(next).size, 2);
  c.close();
});

test("the chart's artists: always on the list, their songs before the other Persian ones", () => {
  const c = open();
  const [chart] = CHART_IDS;
  assert.ok([...CHART_IDS].every((id) => /^UC[\w-]{22}$/.test(id)));
  assert.equal(findPersianArtists(c.db).get(chart), "chart");
  c.saveArtistPage("UCfa1", { name: "Big", subscribers: 5e6, songs: [song("bigbigbig01", "a")] }, NOW);
  c.saveArtistPage(chart, { name: "Small", subscribers: 5, songs: [song("chartsong01", "b")] }, NOW);
  c.boostPersian(["UCfa1"], NOW);
  // Waiting as an ordinary Persian song: moved up.
  c.enqueue(["chartsong01"], "crawl", NOW, new Map([["chartsong01", PERSIAN_WEIGHT + 5]]));
  assert.equal(c.boostPersian([chart], NOW).boosted, 1);
  c.enqueue(["listener001"], "interest", NOW);
  assert.deepEqual(c.nextJobs("s", 3, NOW + 1), ["listener001", "chartsong01", "bigbigbig01"]);
  c.close();
});
