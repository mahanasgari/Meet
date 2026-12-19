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
//   GET  /rowids                 -> MAX(rowid) per table (compare with Germany)
//   GET  /health                 -> {ok, positions, dbBytes}
//
// Listens on 127.0.0.1 only; nginx lets Germany's IP in. Every request needs
// the header X-Store-Key = STORE_PUSH_KEY (env, from the systemd EnvironmentFile).
//
// Runs with Node >= 24 (node:sqlite with sessions) next to catalog_sync.js and
// catalog_counts.js (copied beside this file by INSTALL.md, or found in the repo).
import { createServer } from "node:http";
import { statSync } from "node:fs";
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
const { ChangeFeed, decodeRows, syncPosition, syncPositions } = await load("catalog_sync.js");
const { catalogRowIds } = await load("catalog_counts.js");

const MAX_BODY = 32 * 1024 * 1024; // compressed
const MAX_RAW = 128 * 1024 * 1024; // after gunzip

/** Opens the catalog copy and returns the HTTP handler pieces. */
export function createStore({ dbFile, key, outFile = dbFile.replace(/\.db$/, "") + "-out.db", cacheKiB = 32000, log = console }) {
  if (!key) throw new Error("STORE_PUSH_KEY missing");
  const db = new DatabaseSync(dbFile);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-${cacheKiB}; PRAGMA mmap_size=0; PRAGMA journal_size_limit=134217728;`);
  // origin "store": never pushes anything (changes applied from others aren't recorded), the outbox stays empty.
  const feed = new ChangeFeed({ db, outFile, origin: "store", keepMs: 864e5 });
  const keyBuf = Buffer.from(key);
  const authed = (req) => {
    const got = Buffer.from(String(req.headers["x-store-key"] || ""));
    return got.length === keyBuf.length && timingSafeEqual(got, keyBuf);
  };
  const okOrigin = (o) => /^[a-z0-9-]{1,40}$/.test(o || "") && o !== "store";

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
    db.exec("BEGIN IMMEDIATE");
    try {
      const np = feed.apply(origin, todo); // rows + position, same transaction
      db.exec("COMMIT");
      return { position: np, applied: todo.length };
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw e;
    }
  }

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
        return send(200, { ok: true, positions: syncPositions(db), dbBytes });
      }
      if (req.method === "GET" && url.pathname === "/rowids") return send(200, catalogRowIds(db));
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
  return { server, db, feed, applyBatch, close: () => (feed.close(), db.close(), server.close()) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dbFile = process.env.CATALOG_DB || "/srv/mp-catalog/catalog-full.db";
  const port = Number(process.env.PORT) || 8095;
  const s = createStore({ dbFile, key: process.env.STORE_PUSH_KEY });
  s.server.listen(port, "127.0.0.1", () => console.log(`[catalog-store] ${dbFile} on 127.0.0.1:${port}`));
  const bye = () => {
    s.close();
    process.exit(0);
  };
  process.on("SIGTERM", bye);
  process.on("SIGINT", bye);
}
