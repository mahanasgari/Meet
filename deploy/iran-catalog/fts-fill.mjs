// One-time fast fill of a fresh slim copy's search index (same rows and text
// as mp-catalog-store's slow background pass), then marks the pass done.
import { DatabaseSync } from "node:sqlite";
import { normSearch } from "./search_text.js";
const db = new DatabaseSync(process.argv[2]);
db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-200000");
const artistsText = (j) => {
  try { const a = JSON.parse(j); return Array.isArray(a) ? a.map((x) => x?.name).filter(Boolean).join(" ") : ""; } catch { return ""; }
};
const meta = (k) => db.prepare("SELECT value FROM meta WHERE key=?").get(k)?.value;
const set = db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)");
if (meta("store_fts_since") !== "0") { console.log("not a fresh slim copy; stopping"); process.exit(1); }
const slice = db.prepare("SELECT rowid r, video_id, title, artists_json FROM tracks WHERE rowid > ? ORDER BY rowid LIMIT 20000");
const del = db.prepare("DELETE FROM search_fts WHERE rowid=?");
const ins = db.prepare("INSERT INTO search_fts(rowid,video_id,title,artists) VALUES(?,?,?,?)");
let cur = Number(meta("store_fts_recheck")) || 0, n = 0, t0 = Date.now();
for (;;) {
  const rows = slice.all(cur);
  if (!rows.length) break;
  db.exec("BEGIN");
  for (const r of rows) {
    del.run(r.r);
    if (r.title) ins.run(r.r, r.video_id, normSearch(r.title), normSearch(artistsText(r.artists_json)));
    n++;
  }
  cur = rows.at(-1).r;
  set.run("store_fts_recheck", String(cur));
  db.exec("COMMIT");
  if (n % 200000 < 20000) console.log(`${n} rows, rowid ${cur}, ${Math.round((Date.now() - t0) / 1000)} s`);
}
set.run("store_fts_recheck", "done");
db.exec("INSERT INTO search_fts(search_fts) VALUES('optimize')");
db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
console.log(`done: ${n} rows in ${Math.round((Date.now() - t0) / 1000)} s`);
