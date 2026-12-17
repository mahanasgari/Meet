// Read-only, fast per-table fingerprint of a catalog, to compare two copies
// (Germany vs the Iran store). MAX(rowid) is one b-tree step per table; only
// small tables (max rowid <= smallLimit) also get an exact COUNT(*), which
// is cheap there. Never a full scan of a big table.
import { syncPositions, syncTables } from "./catalog_sync.js";

export function catalogRowIds(db, { smallLimit = 200_000 } = {}) {
  const tables = {};
  for (const t of syncTables(db)) {
    const q = `"${t.replace(/"/g, '""')}"`;
    try {
      const m = db.prepare(`SELECT MAX(rowid) m FROM ${q}`).get().m;
      const e = { maxRowid: m == null ? 0 : Number(m) };
      if (e.maxRowid <= smallLimit) e.count = Number(db.prepare(`SELECT COUNT(*) n FROM ${q}`).get().n);
      tables[t] = e;
    } catch (err) {
      tables[t] = { error: String(err.message).slice(0, 80) };
    }
  }
  return { at: Date.now(), positions: syncPositions(db), tables };
}
