// Offline evaluation of the recommenders: v1 (recommend.js), v2 (recommend_v2.js,
// blend), YouTube-only and ours-only (v2 modes), on a catalog copy and its
// listener files. Nothing is written: the catalog is opened read-only.
//
//   node src/rec_eval.mjs --catalog /srv/mp-catalog/catalog-full.db --users /srv/mp-catalog/users
//        [--holdout-days 14] [--holdout 10] [--k 10,20,50] [--max-users 300]
//        [--variants v1,v2,youtube,ours] [--no-audio] [--pairs 2000] [--json out.json]
//
// Method (time split, no peeking): every recommender is built as it was at the
// cutoff (now - holdout-days): plays and sync events after it are invisible to
// it. Each listener's held-out set = the first [holdout] songs they played,
// finished or liked after the cutoff that they had NOT played before it (new
// discoveries: suggestions leave known songs out on purpose). Listeners with
// fewer than [min-history] plays before the cutoff, or nothing held out, are
// skipped.
//
// Metrics per variant and k (means over listeners):
//   hitRate@k   share of listeners with at least one held-out song in their top k
//   recall@k    held-out songs found in the top k / held-out songs
//   ndcg@k      rank-aware recall (binary relevance)
//   coverage    distinct songs suggested over all listeners / (listeners x k)
//   diversity   distinct first artists / list length, averaged
//   ms          time per forUser call
// and "next song" for similarTo: consecutive plays a -> b after the cutoff
// (same session, b new to the listener): hit@k = b in similarTo(a, k).
import { Catalog } from "./catalog.js";
import { Recommender } from "./recommend.js";
import { RecommenderV2 } from "./recommend_v2.js";
import { AudioIndex, MemoryNeighborStore, NeighborFinder } from "./rec_neighbors.js";
import { artistKey, weightsFromEnv, ytWeightFromEnv } from "./rec_signals.js";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DAY = 864e5;
const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const SESSION_GAP = 30 * 60_000;
const POSITIVE = new Set(["play", "complete", "like", "fav"]);

/** Every listener's events in time order: Map who -> [{ id, at, t }] (plays table + sync files, links.json applied). */
export function loadEvents(catalog, usersDir, { from = 0 } = {}) {
  const ev = new Map();
  const push = (who, x) => (ev.get(who) ?? ev.set(who, []).get(who)).push(x);
  for (const r of catalog.db.prepare(`SELECT video_id, at, uid FROM plays WHERE uid IS NOT NULL
      AND (source IS NULL OR source != 'peer') AND at >= ?`).all(from)) push(r.uid, { id: r.video_id, at: r.at, t: "play" });
  let links = {};
  try { links = JSON.parse(readFileSync(join(usersDir, "links.json"), "utf8")) || {}; } catch { /* none */ }
  let files = [];
  try { files = readdirSync(usersDir).filter((f) => f.endsWith(".jsonl")); } catch { /* no dir */ }
  for (const f of files) {
    const sync = f.slice(0, -6);
    const who = typeof links[sync] === "string" ? links[sync] : sync;
    let text = "";
    try { text = readFileSync(join(usersDir, f), "utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      if (!line) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      const id = typeof e?.id === "string" ? e.id.replace(/^yt_/, "") : "";
      const at = Number(e?.ts);
      if (!YT_ID.test(id) || !(at >= from) || typeof e.t !== "string") continue;
      push(who, { id, at, t: e.t });
    }
  }
  for (const list of ev.values()) list.sort((a, b) => a.at - b.at);
  return ev;
}

/** Held-out songs and next-song pairs per listener for a cutoff. */
export function splitAt(events, cutoff, { holdout = 10, minHistory = 3 } = {}) {
  const users = [];
  for (const [who, list] of events) {
    const before = list.filter((e) => e.at <= cutoff && POSITIVE.has(e.t));
    if (before.length < minHistory) continue;
    const known = new Set(before.map((e) => e.id));
    const test = [];
    const pairs = [];
    let prev = null;
    for (const e of list) {
      if (e.at <= cutoff || !POSITIVE.has(e.t)) continue;
      if (prev && e.at - prev.at <= SESSION_GAP && prev.id !== e.id && !known.has(e.id) && e.t !== "like") pairs.push([prev.id, e.id]);
      if (e.t !== "like") prev = e;
      if (!known.has(e.id) && !test.includes(e.id) && test.length < holdout) test.push(e.id);
    }
    if (test.length) users.push({ who, test, pairs });
  }
  return users;
}

const ndcg = (list, rel) => {
  let dcg = 0, idcg = 0;
  list.forEach((id, i) => { if (rel.has(id)) dcg += 1 / Math.log2(i + 2); });
  for (let i = 0; i < Math.min(rel.size, list.length); i++) idcg += 1 / Math.log2(i + 2);
  return idcg ? dcg / idcg : 0;
};

/**
 * Runs the comparison. [catalog] open (read-only is fine); returns
 * { cutoff, users, pairs, variants: { name: { k: {...}, nextSong: {...}, ms } } }.
 */
export async function evaluate({ catalog, usersDir, now = Date.now(), holdoutDays = 14, holdout = 10, ks = [10, 20], maxUsers = 300,
  variants = ["v1", "v2", "youtube", "ours"], audio = true, maxPairs = 2000, minHistory = 3, log = () => {} }) {
  const cutoff = now - holdoutDays * DAY;
  const events = loadEvents(catalog, usersDir, { from: cutoff - 120 * DAY });
  const users = splitAt(events, cutoff, { holdout, minHistory }).slice(0, maxUsers);
  const pairs = users.flatMap((u) => u.pairs).slice(0, maxPairs);
  log(`[eval] cutoff ${new Date(cutoff).toISOString()}: ${users.length} listeners, ${users.reduce((a, u) => a + u.test.length, 0)} held-out songs, ${pairs.length} next-song pairs`);
  const base = new Recommender({ catalog, usersDir, now: () => cutoff });
  base.build({ force: true });
  let store = null;
  if (variants.some((v) => v !== "v1")) {
    const finder = new NeighborFinder({ db: catalog.db, now: () => cutoff, weights: weightsFromEnv() });
    if (audio) {
      finder.audioIndex = await new AudioIndex().load(catalog.db, { pauseMs: 0 });
      log(`[eval] audio index: ${finder.audioIndex.size} songs`);
    }
    store = new MemoryNeighborStore(finder);
  }
  const make = (name) => {
    if (name === "v1") return base;
    const mode = name === "youtube" ? "youtube" : name === "ours" ? "ours" : "blend";
    return new RecommenderV2({ catalog, base, store, now: () => cutoff, mode, weights: weightsFromEnv(), ytWeight: ytWeightFromEnv(), liveBudget: 0, log: { error: () => {} } });
  };
  const kMax = Math.max(...ks);
  const out = { cutoff, holdoutDays, users: users.length, heldOut: users.reduce((a, u) => a + u.test.length, 0), pairs: pairs.length, variants: {} };
  for (const name of variants) {
    const rec = make(name);
    const acc = Object.fromEntries(ks.map((k) => [k, { hit: 0, recall: 0, ndcg: 0, distinct: new Set(), diversity: 0 }]));
    const t0 = performance.now();
    for (const u of users) {
      const list = rec.forUser(u.who, { limit: kMax }).items.map((i) => ({ id: i.videoId, a: artistKey(i.artist) }));
      const rel = new Set(u.test);
      for (const k of ks) {
        const top = list.slice(0, k);
        const ids = top.map((x) => x.id);
        const hits = ids.filter((id) => rel.has(id)).length;
        const a = acc[k];
        if (hits) a.hit++;
        a.recall += hits / rel.size;
        a.ndcg += ndcg(ids, rel);
        for (const id of ids) a.distinct.add(id);
        a.diversity += top.length ? new Set(top.map((x) => x.a || x.id)).size / top.length : 0;
      }
    }
    const ms = users.length ? (performance.now() - t0) / users.length : 0;
    const res = { ms: round(ms), k: {} };
    for (const k of ks) {
      const a = acc[k], n = users.length || 1;
      res.k[k] = { hitRate: round(a.hit / n), recall: round(a.recall / n), ndcg: round(a.ndcg / n), coverage: round(a.distinct.size / (n * k)), diversity: round(a.diversity / n) };
    }
    // Next song: is b among the songs like a?
    const nh = Object.fromEntries(ks.map((k) => [k, 0]));
    const t1 = performance.now();
    for (const [a, b] of pairs) {
      const ids = rec.similarTo(a, { limit: kMax }).map((x) => x.videoId);
      for (const k of ks) if (ids.slice(0, k).includes(b)) nh[k]++;
    }
    res.nextSong = Object.fromEntries(ks.map((k) => [k, round(pairs.length ? nh[k] / pairs.length : 0)]));
    res.similarMs = round(pairs.length ? (performance.now() - t1) / pairs.length : 0);
    out.variants[name] = res;
    log(`[eval] ${name}: done`);
  }
  return out;
}

const round = (x) => Math.round(x * 1000) / 1000;

/** The results as a plain table. */
export function formatResults(r) {
  const lines = [`cutoff ${new Date(r.cutoff).toISOString().slice(0, 10)} (${r.holdoutDays} days held out): ${r.users} listeners, ${r.heldOut} held-out songs, ${r.pairs} next-song pairs`];
  const ks = Object.keys(Object.values(r.variants)[0]?.k ?? {});
  lines.push(["variant", ...ks.flatMap((k) => [`hit@${k}`, `recall@${k}`, `ndcg@${k}`, `cov@${k}`, `div@${k}`, `next@${k}`]), "ms/user", "ms/similar"].join("\t"));
  for (const [name, v] of Object.entries(r.variants)) {
    lines.push([name, ...ks.flatMap((k) => [v.k[k].hitRate, v.k[k].recall, v.k[k].ndcg, v.k[k].coverage, v.k[k].diversity, v.nextSong[k]]), v.ms, v.similarMs].join("\t"));
  }
  return lines.join("\n");
}

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const k = a.slice(2);
    if (k === "no-audio") o.audio = false;
    else o[k] = argv[++i];
  }
  return o;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const o = args(process.argv.slice(2));
  if (!o.catalog || !o.users) {
    console.error("usage: node src/rec_eval.mjs --catalog <catalog.db> --users <users dir> [--holdout-days 14] [--holdout 10] [--k 10,20] [--max-users 300] [--variants v1,v2,youtube,ours] [--no-audio] [--pairs 2000] [--json out.json]");
    process.exit(2);
  }
  const catalog = new Catalog(o.catalog, { readOnly: true });
  catalog.db.exec("PRAGMA busy_timeout=5000");
  const r = await evaluate({
    catalog, usersDir: o.users,
    holdoutDays: Number(o["holdout-days"]) || 14, holdout: Number(o.holdout) || 10,
    ks: String(o.k || "10,20").split(",").map(Number).filter((n) => n > 0),
    maxUsers: Number(o["max-users"]) || 300, maxPairs: Number(o.pairs) || 2000,
    variants: String(o.variants || "v1,v2,youtube,ours").split(","), audio: o.audio !== false,
    now: o.now ? Date.parse(o.now) : Date.now(), log: (m) => console.error(m),
  });
  console.log(formatResults(r));
  if (o.json) writeFileSync(o.json, JSON.stringify(r, null, 2));
  catalog.close();
}
