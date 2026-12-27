// Thinning home's catalog (Germany's disk is 38 GB): home keeps the songs
// people use, the store (bl-store) keeps all of them, and home reads the rest
// from there (store_reads.js). Run beside the bot, on its own connection, so
// the deletes are NOT recorded for the store: the store's copy stays whole.
//
//   node src/catalog_prune.js /shares/catalog/catalog.db            # dry run: counts
//   node src/catalog_prune.js /shares/catalog/catalog.db --delete   # prune
//
// Kept: archived / failed / unavailable or ever played songs, the plays
// table's, queued jobs that aren't the background crawl, Persian crawl jobs,
// songs with lyrics, votes, timing, analysis or a video, and anything first
// seen in the last KEEP_NEW_DAYS (default 1: it may not be on the store yet). Artist and
// album tables stay whole. Freed pages are reused, so the file stops growing;
// it only gets smaller with a VACUUM INTO (see deploy/oneoff/shrink-catalog.sh).
import { DatabaseSync } from "node:sqlite";
import { statfsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { PERSIAN_WEIGHT } from "./persian.js";

/** Songs' own rows stay whatever happens: listeners made them. */
const KEEP_WHOLE = new Set(["plays", "mood_votes", "video_votes", "lyric_timing", "lyrics", "lyric_votes", "lyric_history", "videos", "meta", "backups"]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Tables with a video_id column (other than the kept-whole ones), songs last. */
export function songTables(db) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'search_fts%'").all().map((r) => r.name);
  const out = names.filter((t) => !KEEP_WHOLE.has(t) && db.prepare(`SELECT 1 FROM pragma_table_info(?) WHERE name='video_id'`).get(t));
  // jobs references songs: before it. songs and tracks last (tracks gives the search row).
  return [...out.filter((t) => t !== "songs" && t !== "tracks"), ...["tracks", "songs"].filter((t) => out.includes(t))];
}

/** Builds temp.keep on [db]; returns how many and why. */
export function buildKeep(db, { now = Date.now(), keepNewDays = 1 } = {}) {
  const has = (t) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t));
  db.exec("DROP TABLE IF EXISTS temp.keep; CREATE TEMP TABLE keep(video_id TEXT PRIMARY KEY) WITHOUT ROWID");
  const why = {};
  const add = (name, sql, ...args) => {
    const n = db.prepare(`INSERT OR IGNORE INTO temp.keep ${sql}`).run(...args).changes;
    why[name] = Number(n);
  };
  add("used", "SELECT video_id FROM songs WHERE status IN ('stored','failed','unavailable') OR plays > 0");
  if (has("plays")) add("plays", "SELECT DISTINCT video_id FROM plays");
  if (has("jobs")) {
    add("queued", "SELECT video_id FROM jobs WHERE state IN ('queued','running') AND reason != 'crawl'");
    add("persian", "SELECT video_id FROM jobs WHERE reason = 'crawl' AND weight >= ?", PERSIAN_WEIGHT);
  }
  // (video_map is not a reason: a match is cheap to make again when played.)
  for (const t of ["lyrics", "mood_votes", "video_votes", "lyric_timing", "song_analysis", "videos"]) {
    if (has(t)) add(t, `SELECT DISTINCT video_id FROM "${t}"`);
  }
  const since = now - keepNewDays * 86_400_000;
  add("new", "SELECT video_id FROM tracks WHERE first_seen >= ?", since);
  add("newSongs", "SELECT video_id FROM songs WHERE created_at >= ?", since);
  const kept = Number(db.prepare("SELECT COUNT(*) n FROM temp.keep").get().n);
  return { kept, why };
}

/** Cold song ids among [rowid > after] of [table], up to [limit]: { ids, last }. */
function coldBatch(db, table, after, limit) {
  const rows = db.prepare(`SELECT rowid r, video_id v FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ?`).all(after, limit);
  if (!rows.length) return { ids: [], last: null };
  const ids = [];
  const kept = db.prepare("SELECT 1 FROM temp.keep WHERE video_id = ?");
  for (const r of rows) if (!kept.get(r.v)) ids.push(r.v);
  return { ids, last: rows.at(-1).r };
}

/** What a prune would remove (no changes). */
export function plan(db, opts = {}) {
  const { kept, why } = buildKeep(db, opts);
  const count = (sql) => Number(db.prepare(sql).get().n);
  const songs = count("SELECT COUNT(*) n FROM songs");
  const coldSongs = count("SELECT COUNT(*) n FROM songs WHERE video_id NOT IN (SELECT video_id FROM temp.keep)");
  const coldTracks = count("SELECT COUNT(*) n FROM tracks WHERE video_id NOT IN (SELECT video_id FROM temp.keep)");
  const tracks = count("SELECT COUNT(*) n FROM tracks");
  const pragma = (name) => Number(Object.values(db.prepare(`PRAGMA ${name}`).get())[0]);
  const pageSize = pragma("page_size");
  const pages = pragma("page_count");
  const free = pragma("freelist_count");
  return { kept, why, songs, coldSongs, tracks, coldTracks, fileBytes: pages * pageSize, freeBytes: free * pageSize };
}

/**
 * Removes cold songs from every song table and the search index, in small
 * transactions, pausing between them so the bot keeps working. [check] gets
 * a sample of ids before anything is deleted; it must say they're all on the
 * store. Stops when the disk has less than [minFreeBytes] left.
 */
export async function prune(db, { check, batch = 100, pauseMs = 300, minFreeBytes = 1_200_000_000, freeBytes = null, log = console, now = Date.now(), keepNewDays = 1, maxBatches = Infinity, stop = () => false, healthy = async () => true, walBytes = () => 0, maxWalBytes = 200_000_000, sleepMs = sleep } = {}) {
  const dir = dirname(db.prepare("PRAGMA database_list").all().find((d) => d.name === "main").file);
  const diskFree = freeBytes || (() => {
    const s = statfsSync(dir);
    return s.bavail * s.bsize;
  });
  const { kept } = buildKeep(db, { now, keepNewDays });
  log.log?.(`[prune] keeping ${kept} songs`);
  const tables = songTables(db);
  const hasFts = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='search_fts'").get());
  // A sample of what goes must be on the store, or nothing goes.
  // (Random rowids, not ORDER BY random(): that sorted 11M rows and took
  // the memory the bot needed, 2026-12-24.)
  const top = Number(db.prepare("SELECT MAX(rowid) n FROM songs").get().n) || 0;
  const pick = db.prepare("SELECT video_id v FROM songs WHERE rowid >= ? AND video_id NOT IN (SELECT video_id FROM temp.keep) LIMIT 1");
  const sample = [];
  for (let i = 0; i < 400 && sample.length < 40 && top; i++) {
    const r = pick.get(1 + Math.floor(Math.random() * top));
    if (r && !sample.includes(r.v)) sample.push(r.v);
  }
  if (sample.length && !(await check(sample))) throw new Error("store_missing_songs");
  const del = Object.fromEntries(tables.map((t) => [t, db.prepare(`DELETE FROM "${t}" WHERE video_id = ?`)]));
  const trackRow = db.prepare("SELECT rowid r FROM tracks WHERE video_id = ?");
  const ftsDel = hasFts ? db.prepare("DELETE FROM search_fts WHERE rowid = ?") : null;
  const done = { songs: 0, batches: 0, stopped: null, waits: 0 };
  // Every 20 steps: a PASSIVE checkpoint (never waits, never blocks the bot:
  // TRUNCATE held the write lock while it waited for readers and the bot's
  // writes failed, 2026-12-24) and make sure the bot is well, the WAL small
  // and the disk free; when not, wait (up to 10 minutes), then stop.
  const settle = async () => {
    for (let tries = 0; ; tries++) {
      db.exec("PRAGMA wal_checkpoint(PASSIVE)");
      const bot = await healthy();
      const wal = walBytes();
      if (bot && wal <= maxWalBytes && diskFree() >= minFreeBytes) return true;
      if (tries >= 10) return false;
      done.waits++;
      log.log?.(`[prune] waiting: bot ${bot ? "ok" : "not ok"}, wal ${wal} B`);
      await sleepMs(60_000);
    }
  };
  // Short write transactions: the bot waits at most 2 s for one.
  let size = batch;
  for (const table of ["tracks", "songs"]) {
    let after = 0;
    for (;;) {
      if (stop()) return { ...done, stopped: "asked" };
      if (done.batches >= maxBatches) return { ...done, stopped: "max_batches" };
      if (diskFree() < minFreeBytes) return { ...done, stopped: "low_disk" };
      const { ids, last } = coldBatch(db, table, after, size);
      if (last == null) break;
      after = last;
      if (ids.length) {
        const t0 = Date.now();
        // A busy catalog (the bot restarting, a long write of its own): wait
        // and try again, up to 10 minutes, rather than give up.
        for (let tries = 0; ; tries++) {
          try {
            db.exec("BEGIN IMMEDIATE");
          } catch (e) {
            if ((e?.errcode & 0xff) !== 5 || tries >= 60) throw e;
            done.waits++;
            await sleepMs(10_000);
            continue;
          }
          break;
        }
        try {
          for (const id of ids) {
            const r = ftsDel && trackRow.get(id);
            if (r) ftsDel.run(r.r);
            for (const t of tables) del[t].run(id);
          }
          db.exec("COMMIT");
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
        done.songs += ids.length;
        const took = Date.now() - t0;
        if (took > 500) size = Math.max(Math.min(10, batch), Math.floor(size / 2));
        else if (took < 150 && size < batch) size = Math.min(batch, size * 2);
      }
      done.batches++;
      if (done.batches % 20 === 0 && !(await settle())) return { ...done, stopped: "bot_unwell" };
      if (done.batches % 500 === 0) log.log?.(`[prune] ${table} rowid ${after}: ${done.songs} removed`);
      await sleepMs(pauseMs);
    }
  }
  return done;
}

async function main() {
  const [file, mode] = process.argv.slice(2);
  if (!file) {
    console.error("usage: node src/catalog_prune.js <catalog.db> [--delete]");
    process.exit(2);
  }
  const db = new DatabaseSync(file);
  // A short wait: the bot's writes come first.
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA temp_store = FILE; PRAGMA cache_size = -50000");
  const keepNewDays = Number(process.env.KEEP_NEW_DAYS) || 1;
  if (mode !== "--delete") {
    console.log(JSON.stringify(plan(db, { keepNewDays }), null, 1));
    return;
  }
  const { StoreReads } = await import("./store_reads.js");
  const store = new StoreReads({ url: process.env.STORE_READ_URL, token: process.env.SERVER_KEY || process.env.MUSIC_API_TOKEN, timeoutMs: 15_000 });
  const check = async (ids) => {
    for (const id of ids) {
      const r = await store.song("/song/meta", id);
      if (r?.status !== 200) {
        console.error(`[prune] not on the store: ${id} (${r?.status ?? "no answer"})`);
        return false;
      }
    }
    return true;
  };
  let stopping = false;
  process.on("SIGTERM", () => (stopping = true));
  process.on("SIGINT", () => (stopping = true));
  const r = await prune(db, {
    check,
    keepNewDays,
    batch: Number(process.env.PRUNE_BATCH) || 100,
    pauseMs: Number(process.env.PRUNE_PAUSE_MS) || 300,
    // The bot's health (run with --network host) and the WAL's size.
    healthy: async () => {
      try {
        const r = await fetch(process.env.BOT_HEALTH_URL || "http://127.0.0.1:4100/health", { signal: AbortSignal.timeout(5000) });
        return r.ok;
      } catch {
        return false;
      }
    },
    walBytes: () => {
      try {
        return statSync(`${file}-wal`).size;
      } catch {
        return 0;
      }
    },
    maxBatches: Number(process.env.PRUNE_MAX_BATCHES) || Infinity,
    stop: () => stopping,
  });
  console.log(JSON.stringify(r));
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => {
  console.error(e);
  process.exit(1);
});
