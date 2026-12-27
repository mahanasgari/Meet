import { test } from "node:test";
import assert from "node:assert/strict";
import { Releases, parseAgo, songTitle, norm } from "../src/releases.js";

const NOW = Date.UTC(2026, 9, 30, 18);
const YAS = "UCRyLZKf3KdF8AZ6TTxSiB3Q";

const video = (videoId, title, owner, ago, length = "4:10", verified = false) => ({
  videoRenderer: {
    videoId, title: { runs: [{ text: title }] }, ownerText: { runs: [{ text: owner }] },
    publishedTimeText: ago ? { simpleText: ago } : undefined, lengthText: { simpleText: length },
    ownerBadges: verified ? [{ metadataBadgeRenderer: { style: "BADGE_STYLE_TYPE_VERIFIED_ARTIST" } }] : [],
  },
});
const song = (videoId, title, artists) => ({
  musicResponsiveListItemRenderer: {
    playlistItemData: { videoId },
    flexColumns: [
      { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: title }] } } },
      { musicResponsiveListItemFlexColumnRenderer: { text: { runs: artists.flatMap(([name, id], i) => [
        ...(i ? [{ text: " & " }] : []), { text: name, navigationEndpoint: { browseEndpoint: { browseId: id } } }]) } } },
    ],
  },
});

test("parseAgo and songTitle", () => {
  assert.equal(parseAgo("46 minutes ago", NOW), NOW - 46 * 6e4);
  assert.equal(parseAgo("3 weeks ago", NOW), NOW - 21 * 864e5);
  assert.equal(parseAgo("Streamed 10 minutes ago", NOW), null);
  assert.equal(songTitle("REZA PISHRO x TECH N9NE x YAS - SEPAR (Shield) سپر | Official Visualizer"), "SEPAR (Shield) سپر");
  assert.equal(songTitle("Reza Pishro X Saaren - Mirrors (Official Music Video) رضا پیشرو و سارن - آینه ها"), "Mirrors");
  assert.equal(norm("Yas"), norm("YAS"));
});

test("finds a new collaboration, drops fan uploads and noise, confirms on YouTube Music", async () => {
  const ytmCalls = [];
  const rel = new Releases({
    now: () => NOW,
    clock: () => NOW,
    ytSearch: async () => ({ contents: [
      video("N7f16dVVLm8", "REZA PISHRO x TECH N9NE x YAS - SEPAR (Shield) سپر | Official Visualizer", "Strange Music Inc and 4 more", "46 minutes ago", "7:14"),
      video("6CdjCaupoEc", "آهنگ جدید یاس و پیشرو و تک ناین Persian Rap", "Abdolsalam", null, "40:23"), // a stream
      video("cjpQsS2VFrs", "لایو یاس و پیشرو و تکناین با ندا سرمست", "ZAR2RAP", "1 month ago", "8:06"), // live clip
      video("vR_3BzXixKA", "ریمیکس جدید یاس • تتلو", "Mix Faes", "4 weeks ago", "3:25"), // remix
      video("B8S0y0B81hw", "شادمهر عقیلی - گل یاس", "Persian Media Club", "3 weeks ago", "5:13"), // not by Yas: no YTM match
      video("old00000000", "YAS - Old Song", "Yas", "5 months ago"), // too old
    ] }),
    ytmSongs: async (q) => {
      ytmCalls.push(q);
      if (q === "یاس") return { contents: [song("9gnUhGhmNpE", "Sarkoob", [["یاس", YAS]]), song("t-BbfCBTV2A", "Empty Crown", [["YAS", YAS]])] };
      if (q.includes("SEPAR")) return { contents: [song("r6qM8uSNjjU", "SEPAR (Shield)", [["Reza Pishro", "UCqQ"], ["Tech N9ne", "UCtn"], ["Yas", YAS]])] };
      return { contents: [song("zzzzzzzzzzz", "Gole Yas", [["Shadmehr Aghili", "UCsh"]])] };
    },
  });
  const items = await rel.forArtists([{ id: YAS, name: "یاس" }]);
  assert.deepEqual(items, [{ videoId: "r6qM8uSNjjU", title: "SEPAR (Shield)", artist: "Reza Pishro, Tech N9ne, Yas", publishedAt: NOW - 46 * 6e4 }]);
  // Cached: asking again makes no new requests.
  const n = ytmCalls.length;
  await rel.forArtists([{ id: YAS, name: "یاس" }]);
  assert.equal(ytmCalls.length, n);
});

test("the artist's own verified upload counts even before YouTube Music has it", async () => {
  const rel = new Releases({
    now: () => NOW,
    clock: () => NOW,
    ytSearch: async () => ({ contents: [video("abcdefghijk", "Reza Pishro - Payan (Official Video)", "Reza Pishro", "2 days ago", "3:30", true)] }),
    ytmSongs: async () => ({ contents: [] }),
  });
  assert.deepEqual(await rel.forArtists([{ name: "Reza Pishro" }]), [
    { videoId: "abcdefghijk", title: "Payan", artist: "Reza Pishro", publishedAt: NOW - 2 * 864e5 },
  ]);
});

test("songs from several artists merge newest first without duplicates", async () => {
  const rel = new Releases({
    now: () => NOW,
    clock: () => NOW,
    ytSearch: async (q) => ({ contents: q === "A1"
      ? [video("aaaaaaaaaaa", "A1 - First (Official)", "A1", "3 days ago", "3:00", true), video("ccccccccccc", "A1 x A2 - Collab", "A1", "1 day ago", "3:00", true)]
      : [video("ccccccccccc", "A1 x A2 - Collab", "A1", "1 day ago", "3:00", true), video("bbbbbbbbbbb", "A2 - Second", "A2", "2 days ago", "3:00", true)] }),
    ytmSongs: async () => ({ contents: [] }),
  });
  const items = await rel.forArtists([{ name: "A1" }, { name: "A2" }]);
  assert.deepEqual(items.map((x) => x.videoId), ["ccccccccccc", "bbbbbbbbbbb", "aaaaaaaaaaa"]);
});

test("a song titled with the artist's name, or by a namesake, is not theirs", async () => {
  const rel = new Releases({
    now: () => NOW,
    clock: () => NOW,
    ytSearch: async () => ({ contents: [
      video("lLcR1N1GV8w", "Mohammad Motamedi - Sogand (Official Video)", "Mohammad Motamedi", "7 days ago", "4:00", true),
      video("bxRGIe8Bdy8", "Yas&Zyzz - Kül [Official Music Video]", "Yas Resmi", "3 weeks ago", "2:30"),
    ] }),
    ytmSongs: async (q) => ({ contents: q === "یاس" ? [song("9gnUhGhmNpE", "Sarkoob", [["Yas", YAS]])] : [song("kul00000000", "Kül", [["Yas", "UCturkishyas"], ["Zyzz", "UCzyzz"]])] }),
  });
  assert.deepEqual(await rel.forArtists([{ name: "Sogand" }]), []);
  assert.deepEqual(await rel.forArtists([{ id: YAS, name: "یاس" }]), []);
});

test("a video not on YouTube Music needs a verified channel", async () => {
  const rel = new Releases({
    now: () => NOW,
    clock: () => NOW,
    ytSearch: async () => ({ contents: [
      video("aaaaaaaaaaa", "Reza Pishro X Saaren - Mirrors (Official Music Video)", "Mori Hemo and MKA Media Production", "8 hours ago", "4:38", true),
      video("bbbbbbbbbbb", "Reza Pishro - Fake (Official Video)", "Some Fan", "2 days ago", "3:00", false),
    ] }),
    ytmSongs: async () => ({ contents: [] }),
  });
  assert.deepEqual((await rel.forArtists([{ name: "Reza Pishro" }])).map((x) => x.videoId), ["aaaaaaaaaaa"]);
});

test("a list older than 6 hours is shown at once while it refreshes; the cache survives a restart", async () => {
  const { rmSync } = await import("node:fs");
  const { mkdtempSync } = await import("./temp_dirs.mjs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "rel-"));
  let now = NOW;
  let title = "Old Hit";
  let searches = 0;
  const make = () => new Releases({
    now: () => now,
    clock: () => now,
    file: join(dir, "c.json"),
    ytSearch: async () => (searches++, { contents: [video("aaaaaaaaaaa", `A1 - ${title}`, "A1", "1 day ago", "3:00", true)] }),
    ytmSongs: async () => ({ contents: [] }),
  });
  const rel = make();
  assert.equal((await rel.forArtists([{ name: "A1" }]))[0].title, "Old Hit");
  now += 7 * 3600e3;
  title = "New Hit";
  assert.equal((await rel.forArtists([{ name: "A1" }]))[0].title, "Old Hit", "stale list served at once");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await rel.forArtists([{ name: "A1" }]))[0].title, "New Hit", "refreshed in the background");
  await new Promise((r) => setTimeout(r, 2200));
  const again = make();
  const before = searches;
  assert.equal((await again.forArtists([{ name: "A1" }]))[0].title, "New Hit");
  assert.equal(searches, before, "served from the saved cache");
  rmSync(dir, { recursive: true, force: true });
});

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
/** Artists "A1", "A2", ... with one song each; [slow] ms per question. */
function many({ slow = 1, now = () => NOW, ...more } = {}) {
  const seen = { asked: [], now: 0, most: 0 };
  const q = async (name) => {
    seen.asked.push(name);
    seen.most = Math.max(seen.most, ++seen.now);
    await tick(slow);
    seen.now--;
  };
  const rel = new Releases({
    now,
    clock: more.clock ?? now,
    ytSearch: async (name) => (await q(name), { contents: [video(`v${name}`.padEnd(11, "_"), `${name} - Song ${name}`, name, "1 day ago", "3:00", true)] }),
    ytmSongs: async (name) => (await q(name), { contents: [] }),
    ...more,
  });
  return { rel, seen, names: (from, n) => [...Array(n)].map((_, i) => ({ name: `Artist${from + i}x` })) };
}

test("many people asking at once: few questions side by side", async () => {
  const { rel, seen, names } = many();
  await Promise.all([0, 12, 24, 36, 48].map((from) => rel.look(names(from, 12), { who: `p${from}` })));
  assert.ok(seen.most <= 8, `${seen.most} at once`);
  const before = seen.asked.length;
  await Promise.all([0, 12, 24, 36, 48].map((from) => rel.look(names(from, 12), { who: "somebody else" })));
  assert.equal(seen.asked.length, before, "the next ones are answered from the cache");
});

test("what isn't there in time is said and comes with the next check", async () => {
  const { rel, names } = many({ slow: 30 });
  const first = await rel.look(names(0, 12), { who: "a", waitMs: 40 });
  assert.ok(first.waiting > 0);
  assert.equal(first.items.length + first.waiting, 12);
  await tick(600);
  const next = await rel.look(names(0, 12), { who: "a", waitMs: 40 });
  assert.deepEqual([next.items.length, next.waiting], [12, 0]);
});

test("one person can have 60 new artists looked up an hour; known ones are free", async () => {
  let now = NOW;
  const { rel, names } = many({ now: () => now });
  for (let i = 0; i < 5; i++) assert.equal((await rel.look(names(i * 12, 12), { who: "a" })).waiting, 0);
  assert.equal((await rel.look(names(60, 12), { who: "a" })).waiting, 12);
  assert.equal((await rel.look(names(0, 12), { who: "a" })).items.length, 12);
  assert.equal((await rel.look(names(60, 12), { who: "b" })).waiting, 0);
  now += 3600_000;
  assert.equal((await rel.look(names(100, 12), { who: "a" })).waiting, 0);
});

test("old lists are refreshed one artist after the other, after those somebody waits for", async () => {
  let now = NOW;
  const { rel, seen, names } = many({ now: () => now, slow: 4 });
  await rel.look(names(0, 12), { who: "a" });
  now += 7 * 3600_000;
  seen.asked.length = 0;
  seen.most = 0;
  assert.equal((await rel.look(names(0, 12), { who: "a" })).items.length, 12);
  await tick(2);
  assert.ok(seen.most <= 3, `${seen.most} at once`);
  assert.equal((await rel.look(names(50, 1), { who: "a" })).items.length, 1);
  assert.ok(seen.asked.indexOf("Artist50x") < seen.asked.indexOf("Artist9x") || !seen.asked.includes("Artist9x"));
  await tick(250);
  for (const { name } of names(0, 12)) assert.ok(seen.asked.includes(name));
});

test("refused again and again: no more questions for a while, known songs still show", async () => {
  let now = NOW;
  let refuse = false;
  let asked = 0;
  const { rel, names } = many({
    now: () => now,
    clock: () => now,
    ytSearch: async (name) => {
      asked++;
      if (refuse) throw new Error("youtube 403");
      return { contents: [video(`v${name}`.padEnd(11, "_"), `${name} - Song ${name}`, name, "1 day ago", "3:00", true)] };
    },
    log: { error() {} },
  });
  await rel.look(names(0, 2), { who: "a" });
  refuse = true;
  await rel.look(names(10, 12), { who: "a" });
  const n = asked;
  now += 7 * 3600_000;
  rel.rests.search.until = now + 1000;
  const again = await rel.look([...names(0, 2), ...names(10, 3)], { who: "a" });
  assert.deepEqual([again.items.length, again.waiting], [2, 3]);
  await tick(20);
  assert.equal(asked, n);
  refuse = false;
  now += 2000;
  assert.equal((await rel.look(names(10, 3), { who: "a" })).items.length, 3);
});

test("a clock set back starts no new hour and keeps no rest going", async () => {
  let now = NOW, clock = 5;
  const { rel, seen, names } = many({ now: () => now, clock: () => clock });
  for (let i = 0; i < 5; i++) await rel.look(names(i * 12, 12), { who: "a" });
  const asked = seen.asked.length;
  now += 48 * 3600_000;
  now -= 48 * 3600_000 + 60_000;
  assert.equal((await rel.look(names(100, 5), { who: "a" })).waiting, 5);
  assert.equal(seen.asked.length, asked, "still the same hour");
  clock += 3600_000;
  assert.equal((await rel.look(names(100, 5), { who: "a" })).waiting, 0);
  const plain = new Releases({ ytSearch: async () => ({}), ytmSongs: async () => ({}) });
  assert.ok(Math.abs(plain.rests.search.now() - performance.now()) < 1000);
});
