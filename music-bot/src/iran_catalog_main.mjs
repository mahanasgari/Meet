// The Iran catalog server (iran_catalog.js), run on the store server next to
// deploy/catalog-store, which keeps the catalog copy up to date.
//
// Env: CATALOG_DB (the copy), MUSIC_API_TOKEN (required), SESSION_KEY (home's,
// for u2 tokens), PORT (8096), HOST
// (127.0.0.1), HOME_URL (base of home's /app/revoked.json, e.g.
// https://miniplayer.ir/extractor) and HOME_HOST_HEADER (optional), USERS_DIR
// (a copy of home's shares/users with its file times, kept fresh by another
// process; unset: /song/related and /recommend are left to home).
// Restart it after the copy is re-seeded (it holds the old file open).
import http from "node:http";
import https from "node:https";
import { Catalog } from "./catalog.js";
import { createIranCatalog, routePath } from "./iran_catalog.js";
import { Revocations } from "./sessions.js";

const { CATALOG_DB, MUSIC_API_TOKEN, HOME_HOST_HEADER, USERS_DIR } = process.env;
const SESSION_KEY = process.env.SESSION_KEY || "";
const PORT = Number(process.env.PORT) || 8096;
const HOST = process.env.HOST || "127.0.0.1";
const HOME_URL = (process.env.HOME_URL || "").replace(/\/+$/, "");
if (!MUSIC_API_TOKEN || !CATALOG_DB) {
  console.error("[iran-catalog] MUSIC_API_TOKEN and CATALOG_DB are required");
  process.exit(1);
}

// --- Blocked listeners and signed-out sessions: home's list, the last one kept when home can't be asked.
let blockedUids = new Set();
const revocations = new Revocations();
function getJson(address) {
  const u = new URL(address);
  const options = { signal: AbortSignal.timeout(10_000) };
  if (HOME_HOST_HEADER) Object.assign(options, { headers: { Host: HOME_HOST_HEADER }, servername: HOME_HOST_HEADER });
  return new Promise((resolve, reject) => {
    (u.protocol === "https:" ? https : http)
      .get(u, options, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => {
          try {
            if (res.statusCode !== 200) throw new Error(`HTTP ${res.statusCode}`);
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (e) {
            reject(e);
          }
        });
      })
      .on("error", reject);
  });
}
async function refreshBlocked() {
  if (!HOME_URL) return;
  try {
    const list = await getJson(`${HOME_URL}/app/revoked.json`);
    if (Array.isArray(list.uids)) blockedUids = new Set(list.uids);
    revocations.setRemote(list);
  } catch (e) {
    console.error("[iran-catalog] revoked list:", e.message);
  }
}
await refreshBlocked();
setInterval(refreshBlocked, 5 * 60_000).unref();

const catalog = new Catalog(CATALOG_DB, { readOnly: true });
catalog.db.exec("PRAGMA busy_timeout=5000");
const iran = createIranCatalog({
  catalog,
  token: MUSIC_API_TOKEN,
  usersDir: USERS_DIR || null,
  blocked: (uid) => blockedUids.has(uid),
  sessionKey: SESSION_KEY,
  revoked: (session) => revocations.isRevoked(session, { strictLegacy: Boolean(SESSION_KEY) }),
});

// --- One log line a minute: per route answered / 404 (answered or left to home) / errors, median ms.
let stats = new Map();
function record(route, status, failed, ms) {
  let s = stats.get(route);
  if (!s) stats.set(route, (s = { answered: 0, notFound: 0, errors: 0, ms: [] }));
  if (failed || status >= 500) s.errors++;
  else if (status === 404) s.notFound++;
  else s.answered++;
  s.ms.push(ms);
}
setInterval(() => {
  if (!stats.size) return;
  const parts = [...stats].map(([route, s]) => {
    const ms = s.ms.sort((a, b) => a - b)[s.ms.length >> 1];
    return `${route} ${s.answered}/${s.notFound}/${s.errors} ${ms.toFixed(1)}ms`;
  });
  stats = new Map();
  console.log(`[iran-catalog] answered/404/errors median: ${parts.join(", ")}`);
}, 60_000).unref();

const server = http.createServer(async (req, res) => {
  const t0 = performance.now();
  let route = "other";
  try {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const path = routePath(url.pathname);
    if (iran.paths.has(path) || path === "/health") route = path;
    res.once("close", () => record(route, res.statusCode, Boolean(res.mpError), performance.now() - t0));
    if (await iran.handle(req, res, url)) return;
    const body = JSON.stringify({ error: "not_here" });
    res.writeHead(404, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
    res.end(body);
  } catch (e) {
    console.error("[iran-catalog]", e.message);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});
server.listen(PORT, HOST, () => console.log(`[iran-catalog] ${HOST}:${PORT} reading ${CATALOG_DB}`));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => process.exit(0));
