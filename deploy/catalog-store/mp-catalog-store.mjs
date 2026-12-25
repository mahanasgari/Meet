// Receiver of the Iran storage server (bl-store): keeps a full copy of
// Germany's catalog in /srv/mp-catalog/catalog-full.db, fed by changes
// pushed from Germany (music-bot/src/store_push.js).
//
//   GET  /position?origin=home   -> {origin, position}   last outbox seq applied
//   POST /apply?origin=home      gzip body = catalog_sync wire frames (encodeRows);
//                                applied in ONE transaction together with the
//                                position (all or nothing); rows at or before the
//                                position are skipped, so a replay is harmless.
//                                A first row that isn't position+1 = 409 (a gap:
//                                changes would be lost) unless ?allow_gap=1.
//                                A change for a table missing here, or with a
//                                different column count = 409 "schema: ..."
//                                (SQLite skips such a changeset without a word
//                                and the position would move on: 2026-12-19 the
//                                new songs.tg_chan dropped every song change
//                                for 2 days). Add the column here or reseed.
//   GET  /rowids                 -> MAX(rowid) per table (compare with Germany)
//   GET  /health                 -> {ok, positions, dbBytes}
//
// Listens on 127.0.0.1 only; nginx lets Germany's IP in. Every request needs
// the header X-Store-Key = STORE_PUSH_KEY (env, from the systemd EnvironmentFile).
//
// Runs with Node >= 24 (node:sqlite with sessions) next to catalog_sync.js and
// catalog_counts.js (copied beside this file by INSTALL.md, or found in the repo).
import { createServer } from "node:http";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

async function load(name) {
  try {
    return await import(`./${name}`);
  } catch {
    return await import(new URL(`../../music-bot/src/${name}`, import.meta.url).href);
  }
}
const { ChangeFeed, decodeRows, syncPosition, syncPositions, syncTables } = await load("catalog_sync.js");
const { catalogRowIds } = await load("catalog_counts.js");
const { normSearch } = await load("search_text.js");

/**
 * The search index (search_fts) is local to each copy and never synced: the
 * store keeps its own, as Catalog#ftsPut does at home (same normalising).
 * TEMP triggers live only in this connection (the file's schema stays home's)
 * and also fire for rows a changeset applies. A first start with them goes
 * once over tracks changed since [sinceMs] (the seed) or never indexed, in
 * slices: [step]() does one, false when done.
 */
export function keepSearchIndex(db, { sinceMs, now = Date.now, log = console } = {}) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='search_fts'").get()) return { step: () => false };
  const artistsText = (j) => {
    try {
      const a = JSON.parse(j);
      return Array.isArray(a) ? a.map((x) => x?.name).filter(Boolean).join(" ") : "";
    } catch {
      return "";
    }
  };
  db.function("mp_norm", { deterministic: true }, (t) => normSearch(String(t ?? "")));
  db.function("mp_artists", { deterministic: true }, (j) => normSearch(artistsText(j)));
  const put = `DELETE FROM search_fts WHERE rowid=NEW.rowid;
    INSERT INTO search_fts(rowid,video_id,title,artists) SELECT NEW.rowid, NEW.video_id, mp_norm(NEW.title), mp_artists(NEW.artists_json)
      WHERE COALESCE(NEW.title,'') != '';`;
  db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS mp_fts_ins AFTER INSERT ON main.tracks BEGIN ${put} END;
    CREATE TEMP TRIGGER IF NOT EXISTS mp_fts_upd AFTER UPDATE OF title, artists_json ON main.tracks
      WHEN OLD.title IS NOT NEW.title OR OLD.artists_json IS NOT NEW.artists_json BEGIN ${put} END;
    CREATE TEMP TRIGGER IF NOT EXISTS mp_fts_del AFTER DELETE ON main.tracks BEGIN DELETE FROM search_fts WHERE rowid=OLD.rowid; END;`);
  const getMeta = (k) => db.prepare("SELECT value FROM meta WHERE key=?").get(k)?.value;
  const setMeta = (k, v) => db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)").run(k, String(v));
  if (getMeta("store_fts_since") == null) {
    setMeta("store_fts_since", sinceMs ?? now() - 4 * 864e5);
    setMeta("store_fts_recheck", 0);
  }
  const since = Number(getMeta("store_fts_since"));
  const homeCursor = Number(getMeta("search_fts_cursor")) || 0; // home's own fill had got this far at the seed
  const slice = db.prepare("SELECT rowid r, video_id, title, artists_json, last_seen FROM tracks WHERE rowid > ? ORDER BY rowid LIMIT ?");
  const del = db.prepare("DELETE FROM search_fts WHERE rowid=?");
  const has = db.prepare("SELECT 1 FROM search_fts WHERE rowid=?");
  const ins = db.prepare("INSERT INTO search_fts(rowid,video_id,title,artists) VALUES(?,?,?,?)");
  let done = getMeta("store_fts_recheck") === "done";
  let total = 0;
  function step(limit = 2000) {
    if (done) return false;
    const cur = Number(getMeta("store_fts_recheck")) || 0;
    const rows = slice.all(cur, limit);
    if (!rows.length) {
      setMeta("store_fts_recheck", "done");
      done = true;
      log.log?.(`[catalog-store] search index caught up (${total} tracks indexed)`);
      return false;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const r of rows) {
        // last_seen moves with every upsert: changed since the seed, or never indexed at home.
        // Unchanged since the seed and already indexed (home indexes a new
        // track when it's written; its cursor only covers older ones): as is.
        if ((r.last_seen ?? 0) < since && (r.r <= homeCursor || has.get(r.r))) continue;
        del.run(r.r);
        if (r.title) ins.run(r.r, r.video_id, normSearch(r.title), normSearch(artistsText(r.artists_json)));
        total++;
      }
      setMeta("store_fts_recheck", rows.at(-1).r);
      db.exec("COMMIT");
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw e;
    }
    return true;
  }
  return { step };
}

const MAX_BODY = 32 * 1024 * 1024; // compressed
const MAX_RAW = 128 * 1024 * 1024; // after gunzip

/**
 * The table header at the start of a SQLite session changeset/patchset:
 * 'T' (or 'P'), varint column count, one PK flag byte per column, table
 * name + NUL. Returns { columns, table } or null (empty / unknown format).
 */
export function changesetHeader(data) {
  const b = data;
  if (!b || b.length < 3 || (b[0] !== 0x54 && b[0] !== 0x50)) return null;
  let columns = 0;
  let i = 1;
  for (;;) {
    if (i >= b.length || i > 9) return null;
    const v = b[i++];
    columns = columns * 128 + (v & 0x7f);
    if (!(v & 0x80)) break;
  }
  const start = i + columns;
  const end = b.indexOf(0, start);
  if (end < 0) return null;
  return { columns, table: Buffer.from(b.subarray(start, end)).toString("utf8") };
}

const FILE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;

/** { name: { size, mtimeMs } } of the plain files in [dir]. */
export function listFiles(dir) {
  const out = {};
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    if (!FILE_NAME.test(n) || n.endsWith(".tmp")) continue;
    try {
      const st = statSync(join(dir, n));
      if (st.isFile()) out[n] = { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
    } catch {}
  }
  return out;
}

/**
 * Writes [files] ([{ name, mtimeMs, data: base64 }]) into [dir] with their
 * own modification times (the recommender reads only files touched in 90
 * days), then removes files not in [keep] (gone at home). { written, removed }.
 */
export function putFiles(dir, { files = [], keep = null } = {}) {
  mkdirSync(dir, { recursive: true });
  let written = 0;
  let removed = 0;
  for (const f of files) {
    if (!FILE_NAME.test(f?.name || "") || typeof f.data !== "string") continue;
    const path = join(dir, f.name);
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, Buffer.from(f.data, "base64"));
    const t = new Date(Number(f.mtimeMs) || Date.now());
    utimesSync(tmp, t, t);
    renameSync(tmp, path);
    written++;
  }
  if (Array.isArray(keep)) {
    const want = new Set(keep);
    for (const n of Object.keys(listFiles(dir))) {
      if (!want.has(n)) {
        rmSync(join(dir, n), { force: true });
        removed++;
      }
    }
  }
  return { written, removed };
}

/** Opens the catalog copy and returns the HTTP handler pieces. */
export function createStore({ dbFile, key, outFile = dbFile.replace(/\.db$/, "") + "-out.db", cacheKiB = 32000, log = console, ftsSinceMs, slim = false, onApplied = null, health = null } = {}) {
  if (!key) throw new Error("STORE_PUSH_KEY missing");
  const db = new DatabaseSync(dbFile);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-${cacheKiB}; PRAGMA mmap_size=0; PRAGMA journal_size_limit=134217728;`);
  // Home's migration v32: without the table the first blocked song would stop
  // the push ("table blocked_songs missing here").
  db.exec("CREATE TABLE IF NOT EXISTS blocked_songs (id TEXT PRIMARY KEY, reason TEXT, report_id TEXT, blocked_at INTEGER NOT NULL);");
  // origin "store": never pushes anything (changes applied from others aren't recorded), the outbox stays empty.
  const feed = new ChangeFeed({ db, outFile, origin: "store", keepMs: 864e5 });
  const search = keepSearchIndex(db, { sinceMs: ftsSinceMs, log });
  const keyBuf = Buffer.from(key);
  const authed = (req) => {
    const got = Buffer.from(String(req.headers["x-store-key"] || ""));
    return got.length === keyBuf.length && timingSafeEqual(got, keyBuf);
  };
  const okOrigin = (o) => /^[a-z0-9-]{1,40}$/.test(o || "") && o !== "store";

  // Column counts here, per synced table (the schema only changes with a
  // reseed or a manual ALTER + restart).
  const columns = new Map(syncTables(db).map((t) => [t, db.prepare("SELECT COUNT(*) n FROM pragma_table_info(?)").get(t).n]));

  /** Refuses the whole batch when a change wouldn't fit this copy's schema. */
  // SQLite applies a change with FEWER columns than the table (the missing
  // ones get their defaults: a peer still on old code, Turkey 2026-12-22) but
  // silently skips one with MORE (the store's table is behind: every song
  // change for 2 days was lost, 2026-12-19). Only the second is refused.
  function checkSchema(rows, pos) {
    for (const r of rows) {
      const fail = (why) => {
        const e = new Error(`schema: ${why} (seq ${r.seq})`);
        e.status = 409;
        e.position = pos;
        return e;
      };
      if (!columns.has(r.tbl)) {
        // A slim copy (bl-iran: only what search and suggestions read)
        // keeps some tables only: their changes are skipped, the position
        // still moves on (ChangeFeed.apply skips tables it doesn't have).
        if (slim) continue;
        throw fail(`table ${r.tbl} missing here`);
      }
      const h = changesetHeader(r.data);
      if (!h) continue; // empty changeset: nothing to apply
      if (h.table !== r.tbl) throw fail(`change for ${h.table} filed under ${r.tbl}`);
      if (h.columns > columns.get(r.tbl)) throw fail(`${r.tbl} has ${columns.get(r.tbl)} columns here, the change ${h.columns}`);
    }
  }

  /** Applies [rows] of [origin] atomically with the position. Returns { position, applied }. */
  function applyBatch(origin, rows, allowGap = false) {
    const pos = syncPosition(db, origin);
    const todo = rows.filter((r) => r.seq > pos);
    if (!todo.length) return { position: pos, applied: 0 };
    todo.sort((a, b) => a.seq - b.seq);
    if (!allowGap && todo[0].seq !== pos + 1) {
      const e = new Error(`gap: position ${pos}, batch starts at ${todo[0].seq}`);
      e.status = 409;
      e.position = pos;
      throw e;
    }
    checkSchema(todo, pos);
    db.exec("BEGIN IMMEDIATE");
    try {
      const np = feed.apply(origin, todo); // rows + position, same transaction
      db.exec("COMMIT");
      try {
        onApplied?.(origin, todo);
      } catch (e) {
        log.error?.(`[catalog-store] onApplied: ${e.message}`);
      }
      return { position: np, applied: todo.length };
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw e;
    }
  }

  const usersDir = join(dirname(dbFile), "users");

  function handle(req, res, bodyBuf) {
    const url = new URL(req.url, "http://x");
    const send = (code, obj) => {
      const b = JSON.stringify(obj);
      res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(b), "cache-control": "no-store" });
      res.end(b);
    };
    if (!authed(req)) return send(401, { error: "unauthorized" });
    const origin = url.searchParams.get("origin");
    try {
      if (req.method === "GET" && url.pathname === "/position") {
        if (!okOrigin(origin)) return send(400, { error: "bad origin" });
        return send(200, { origin, position: syncPosition(db, origin) });
      }
      if (req.method === "GET" && url.pathname === "/health") {
        let dbBytes = 0;
        try {
          dbBytes = statSync(dbFile).size;
        } catch {}
        return send(200, { ok: true, positions: syncPositions(db), dbBytes, ...(health ? health() : {}) });
      }
      if (req.method === "GET" && url.pathname === "/rowids") return send(200, catalogRowIds(db));
      // Home's listener files (users/*.jsonl, links.json: skips, likes,
      // linked devices) for the recommender in Iran; see users_push.js.
      if (url.pathname === "/files") {
        if (url.searchParams.get("dir") !== "users") return send(400, { error: "bad dir" });
        if (req.method === "GET") return send(200, { files: listFiles(usersDir) });
        if (req.method === "POST") {
          let body;
          try {
            const raw = req.headers["content-encoding"] === "gzip" ? gunzipSync(bodyBuf, { maxOutputLength: MAX_RAW }) : bodyBuf;
            body = JSON.parse(raw.toString("utf8"));
          } catch (e) {
            return send(400, { error: `bad body: ${e.message}` });
          }
          return send(200, putFiles(usersDir, body));
        }
      }
      if (req.method === "POST" && url.pathname === "/apply") {
        if (!okOrigin(origin)) return send(400, { error: "bad origin" });
        let rows;
        try {
          const raw = req.headers["content-encoding"] === "gzip" ? gunzipSync(bodyBuf, { maxOutputLength: MAX_RAW }) : bodyBuf;
          rows = decodeRows(raw);
        } catch (e) {
          return send(400, { error: `bad body: ${e.message}` });
        }
        const r = applyBatch(origin, rows, url.searchParams.get("allow_gap") === "1");
        if (r.applied) log.log?.(`[catalog-store] ${origin}: ${r.applied} changesets -> position ${r.position}`);
        return send(200, r);
      }
      return send(404, { error: "not found" });
    } catch (e) {
      if (e.status === 409) return send(409, { error: e.message, position: e.position });
      log.error?.(`[catalog-store] ${req.method} ${url.pathname}: ${e.message}`);
      return send(500, { error: String(e.message).slice(0, 120) });
    }
  }

  const server = createServer((req, res) => {
    const chunks = [];
    let size = 0;
    let dead = false;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        dead = true;
        res.writeHead(413).end();
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!dead) handle(req, res, Buffer.concat(chunks));
    });
    req.on("error", () => {});
  });
  server.requestTimeout = 5 * 60_000; // receiving the body; applying it may take longer
  return { server, db, feed, applyBatch, search, close: () => (feed.close(), db.close(), server.close()) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dbFile = process.env.CATALOG_DB || "/srv/mp-catalog/catalog-full.db";
  const port = Number(process.env.PORT) || 8095;
  // Passing what this copy applies on to another copy (the slim one on
  // bl-iran, same data centre): FORWARD_URL + FORWARD_KEY. Every origin's
  // rows go under their own origin (positions there = the origins' seqs),
  // spooled in forward-relay.db until it has them; the listener files too.
  let forward = null;
  let filesFwd = null;
  if (process.env.FORWARD_URL && process.env.FORWARD_KEY) {
    const { createStorePush } = await load("store_push.js");
    const { createUsersPush } = await load("users_push.js");
    const none = { origin: "store-forward", firstSeq: () => 0, lastSeq: () => 0, read: () => [] };
    forward = createStorePush({
      feed: none,
      url: process.env.FORWARD_URL,
      key: process.env.FORWARD_KEY,
      relayFile: dbFile.replace(/[^/]+$/, "forward-relay.db"),
      intervalMs: 15_000,
      timeoutMs: 300_000,
    });
    filesFwd = createUsersPush({ dir: dbFile.replace(/[^/]+$/, "users"), url: process.env.FORWARD_URL, key: process.env.FORWARD_KEY, intervalMs: 5 * 60_000 });
  }
  const s = createStore({
    dbFile,
    key: process.env.STORE_PUSH_KEY,
    slim: process.env.STORE_SLIM === "1",
    onApplied: forward ? (origin, rows) => forward.relay(origin, rows) : null,
    health: forward ? () => ({ forward: forward.status(), forwardFiles: filesFwd.status() }) : null,
  });
  s.server.listen(port, "127.0.0.1", () => console.log(`[catalog-store] ${dbFile} on 127.0.0.1:${port}`));
  // The one-time search index pass (~12M tracks): small slices, and only
  // while the disk is calm. Songs stream from this disk: at full speed the
  // pass held io pressure at ~50% (2026-12-22). node runs one thing at a
  // time, so a slice never lands inside an apply.
  const ioBusy = () => {
    try {
      return Number(/some avg10=([\d.]+)/.exec(readFileSync("/proc/pressure/io", "utf8"))?.[1]) > 20;
    } catch {
      return false;
    }
  };
  const fts = setInterval(() => {
    if (ioBusy()) return;
    try {
      if (!s.search.step(500)) clearInterval(fts);
    } catch (e) {
      console.error(`[catalog-store] search index pass: ${e.message}`);
    }
  }, 3000);
  const bye = () => {
    forward?.stop();
    filesFwd?.stop();
    s.close();
    process.exit(0);
  };
  process.on("SIGTERM", bye);
  process.on("SIGINT", bye);
}
