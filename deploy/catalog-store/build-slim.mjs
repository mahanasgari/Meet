// Builds the slim catalog copy for bl-iran (search, moods, trending, song
// suggestions read only these tables) from the store's full copy, in one
// consistent read: same table and index definitions, same rows and rowids
// (the mood model samples song_analysis by rowid), the full copy's sync
// positions (so the forwarded changes carry on exactly where it stands).
// search_fts is created empty: the receiver's one-time pass fills it there.
//
// Usage on bl-store (nice/ionice'd):
//   node build-slim.mjs /srv/mp-catalog/catalog-full.db /srv/mp-catalog/slim-build.db
// Env: PLAYS_DAYS (keep only plays this recent; default all).
//      SLIM_TRIM=1: only songs Iran can play fast (archived, or ever played),
//      plus one hop of their related/similar songs; per-song tables follow.
//      Artist tables stay whole. (Full copy: 8.7 GB, too big for bl-iran.)
import { DatabaseSync } from "node:sqlite";
import { existsSync, rmSync, statSync } from "node:fs";

export const SLIM_TABLES = [
  // search
  "tracks", "songs", "artists", "song_artists", "mb_aliases", "song_tags", "lastfm_tracks",
  // moods
  "song_analysis", "lyrics", "mood_votes",
  // trending + suggestions
  "plays", "related", "lastfm_similar", "lb_similar", "artist_related", "lastfm_artist_similar",
  "lb_artist_similar", "lastfm_artists", "mb_artists", "mb_recordings", "song_info",
  // song pages answered by the Iran catalog too
  "lyric_timing",
  // songs taken down: hidden there too
  "blocked_songs",
];

/** CREATE statement [sql] for schema [schema] ("CREATE TABLE x" -> "CREATE TABLE slim.x"). */
export function inSchema(sql, schema) {
  return sql.replace(/^(CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|VIRTUAL\s+TABLE)\s+(?:IF\s+NOT\s+EXISTS\s+)?)("?)([A-Za-z_][A-Za-z0-9_]*)\2/i, (_, head, q, name) => `${head}${schema}.${q}${name}${q}`);
}

const SIMILAR = ["related:related_id", "lastfm_similar:similar_id", "lb_similar:similar_id"];

export function buildSlim(fullFile, outFile, { tables = SLIM_TABLES, playsSince = null, trim = false, log = console } = {}) {
  if (existsSync(outFile)) rmSync(outFile);
  for (const ext of ["-wal", "-shm", "-journal"]) rmSync(outFile + ext, { force: true });
  const db = new DatabaseSync(fullFile);
  db.exec("PRAGMA busy_timeout=60000");
  db.prepare("ATTACH DATABASE ? AS slim").run(outFile);
  db.exec("PRAGMA slim.journal_mode=OFF; PRAGMA slim.synchronous=OFF; PRAGMA slim.page_size=4096;");
  // tracks is keyed by video_id (random order): with the default cache its
  // key index went to disk on every insert once it grew (65 -> 26 MB/min on
  // bl-store, 2026-12-22). SLIM_CACHE_MB (default 500) keeps it in RAM.
  db.exec(`PRAGMA slim.cache_size=-${(Number(process.env.SLIM_CACHE_MB) || 500) * 1024}`);
  const master = db.prepare("SELECT type, name, tbl_name, sql FROM main.sqlite_master WHERE sql IS NOT NULL").all();
  const have = new Set(master.filter((m) => m.type === "table").map((m) => m.name));
  const keep = tables.filter((t) => have.has(t));
  const t0 = Date.now();
  // One read transaction on the full copy: rows and positions agree. The
  // store's writer carries on meanwhile (WAL).
  db.exec("BEGIN");
  try {
    if (trim) {
      db.exec("CREATE TEMP TABLE keep_ids(video_id TEXT PRIMARY KEY) WITHOUT ROWID");
      db.exec("INSERT OR IGNORE INTO keep_ids SELECT video_id FROM main.songs WHERE status = 'stored' OR plays > 0");
      if (have.has("plays")) db.exec("INSERT OR IGNORE INTO keep_ids SELECT DISTINCT video_id FROM main.plays");
      const base = db.prepare("SELECT COUNT(*) n FROM keep_ids").get().n;
      db.exec("CREATE TEMP TABLE hop_ids(video_id TEXT PRIMARY KEY) WITHOUT ROWID");
      for (const x of SIMILAR) {
        const [t, col] = x.split(":");
        if (have.has(t)) db.exec(`INSERT OR IGNORE INTO hop_ids SELECT s.${col} FROM keep_ids k JOIN main."${t}" s ON s.video_id = k.video_id`);
      }
      db.exec("INSERT OR IGNORE INTO keep_ids SELECT video_id FROM hop_ids");
      log.log?.(`[slim] trim: ${base} playable songs + similar = ${db.prepare("SELECT COUNT(*) n FROM keep_ids").get().n}`);
    }
    for (const t of keep) {
      const m = master.find((x) => x.type === "table" && x.name === t);
      db.exec(inSchema(m.sql, "slim"));
      const cols = db.prepare(`SELECT name FROM main.pragma_table_info(?)`).all(t).map((c) => `"${c.name}"`).join(",");
      const rowid = /WITHOUT\s+ROWID/i.test(m.sql) ? "" : "rowid,";
      const colNames = db.prepare(`SELECT name FROM main.pragma_table_info(?)`).all(t).map((c) => c.name);
      const where = t === "plays"
        ? (playsSince != null ? ` WHERE at >= ${Number(playsSince)}` : "")
        : trim && colNames.includes("video_id")
          ? " WHERE +video_id IN (SELECT video_id FROM temp.keep_ids)"
          : "";
      // "+video_id": read the table in order and test each row against the
      // in-memory list. A lookup per kept id was random reads on the slow
      // disk: nothing written after 1.5 h (2026-12-23).
      const n = db.prepare(`INSERT INTO slim."${t}"(${rowid}${cols}) SELECT ${rowid}${cols} FROM main."${t}"${where}`).run().changes;
      log.log?.(`[slim] ${t}: ${n} rows (${Math.round((Date.now() - t0) / 1000)} s)`);
    }
    // meta: schema version, sync positions; the search index is rebuilt there.
    const meta = master.find((x) => x.type === "table" && x.name === "meta");
    db.exec(inSchema(meta.sql, "slim"));
    db.exec(`INSERT INTO slim.meta SELECT * FROM main.meta WHERE key NOT LIKE 'store_fts_%' AND key != 'search_fts_cursor'`);
    db.exec(`INSERT INTO slim.meta(key,value) VALUES('store_fts_since','0'),('store_fts_recheck','0'),('slim_built_at','${Date.now()}')`);
    if (trim) db.exec("INSERT INTO slim.meta(key,value) VALUES('slim_trim','1')");
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  const fts = master.find((x) => x.name === "search_fts");
  if (fts) db.exec(inSchema(fts.sql, "slim"));
  for (const ix of master.filter((x) => x.type === "index" && keep.includes(x.tbl_name))) {
    db.exec(inSchema(ix.sql, "slim"));
    log.log?.(`[slim] index ${ix.name} (${Math.round((Date.now() - t0) / 1000)} s)`);
  }
  db.exec("PRAGMA slim.journal_mode=WAL");
  db.exec("DETACH DATABASE slim");
  db.close();
  return { tables: keep, bytes: statSync(outFile).size, secs: Math.round((Date.now() - t0) / 1000) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [full, out] = process.argv.slice(2);
  if (!full || !out) {
    console.error("usage: node build-slim.mjs <full.db> <out.db>");
    process.exit(2);
  }
  const days = Number(process.env.PLAYS_DAYS);
  const r = buildSlim(full, out, { playsSince: days > 0 ? Date.now() - days * 864e5 : null, trim: process.env.SLIM_TRIM === "1" });
  console.log(`[slim] done: ${r.tables.length} tables, ${(r.bytes / 1e9).toFixed(2)} GB, ${r.secs} s`);
}
