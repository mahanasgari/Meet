// Catalog reads answered in Iran from the store's full copy of home's catalog
// (read only), with the same JSON home gives. Whatever isn't answered here
// (handle() -> false) goes to home: other routes, writes, and reads this copy
// can't answer exactly (/discover/new home's 30-minute lists; /song/related
// and /recommend without the listener files the recommender reads).
import { extractBearerOrHeader, corsAndPackedHeaders } from "./http_common.js";
import { verifyAnyUserToken } from "./sessions.js";
import { ServerAuth, serverCaller } from "./server_keys.js";
import { smartSearch } from "./smart_search.js";
import { Recommender } from "./recommend.js";
import { RecommenderV2, chooseRecommender } from "./recommend_v2.js";
import { weightsFromEnv, ytWeightFromEnv } from "./rec_signals.js";
import { songRelated } from "./song_related.js";
import {
  discoverParams,
  lyricsSongBody,
  moodSongsAnswer,
  recommendAnswer,
  recommendSimilarAnswer,
  songInfoAnswer,
  songMetaWithIsrc,
  trendingAnswer,
  wantedArchivedIds,
  archivedAnswer,
} from "./catalog_reads.js";

const ANSWERED_BY = "iran-catalog";
const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const SONGS_COUNT_TTL_MS = 10 * 60_000;
/** Given by a route that leaves the request to home. */
const NOT_HERE = Symbol("not_here");

/** The path without the "/extractor" prefix nginx may pass on. */
export const routePath = (pathname) => pathname.replace(/^\/extractor(?=\/|$)/, "") || "/";

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("body_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

function send(res, status, body, headers = null) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    ...(headers ?? { "Content-Length": Buffer.byteLength(payload) }),
    "X-MP-Answered-By": ANSWERED_BY,
  });
  res.end(payload);
}

/**
 * The search index isn't synced to copies (catalog_sync.js): search here only
 * while it holds the newest track, else home answers.
 */
function searchIndexCurrent(catalog) {
  if (!catalog.ftsMode) return false;
  // A copy still filling its index (the store's one-time pass, or a fresh
  // slim copy) would give partial results: home answers until it's done.
  const pass = catalog.db.prepare("SELECT value FROM meta WHERE key='store_fts_recheck'").get()?.value;
  if (pass != null && pass !== "done") return false;
  const last = catalog.db.prepare("SELECT rowid r FROM tracks WHERE title IS NOT NULL AND title != '' ORDER BY rowid DESC LIMIT 1").get();
  return !last || Boolean(catalog.db.prepare("SELECT 1 FROM search_fts WHERE rowid=?").get(last.r));
}

const songId = (url) => String(url.searchParams.get("id") || "").replace(/^yt_/, "");

/**
 * [token] MUSIC_API_TOKEN (accepted as a server key unless [serverAuth] says
 * otherwise, and the u1 key unless [legacyKey]); [serverAuth] server_keys.js;
 * [verifyKey] home's public key for u3 tokens; [legacyOff] refuses u1.
 */
export function createIranCatalog({
  catalog,
  token = "",
  serverAuth = null,
  sessionKey = "",
  verifyKey = null,
  legacyKey = token,
  legacyOff = false,
  usersDir = null,
  blocked = () => false,
  revoked = () => false,
  log = console,
  now = Date.now,
  recommenderVersion = process.env.RECOMMENDER,
}) {
  const servers = serverAuth || new ServerAuth({ masterToken: token });
  if (!servers.configured) throw new Error("MUSIC_API_TOKEN or SERVER_KEYS missing");

  /** index.js requireApiToken without the rate limit and usage count (home's). */
  function authorize(req, res) {
    const got = extractBearerOrHeader(req);
    const server = serverCaller(servers, got, req.headers["x-mp-user"]);
    if (server) {
      if (server.mpUser) req.mpUser = server.mpUser;
      return true;
    }
    const session = verifyAnyUserToken({ sessionKey, legacyKey, verifyKey, legacyOff, token: got, now: now() });
    const uid = session?.uid;
    if (uid) {
      if (blocked(uid)) {
        send(res, 403, { error: "blocked" });
        return false;
      }
      if (revoked(session)) {
        send(res, 401, { error: "unauthorized", signedOut: true });
        return false;
      }
      req.mpUser = uid;
      return true;
    }
    send(res, 401, { error: "unauthorized" });
    return false;
  }

  const routes = {
    "POST /archived": async (req, res) => {
      const body = await readJson(req, 20_000).catch(() => ({}));
      const ids = (Array.isArray(body.ids) ? body.ids : []).map((id) => String(id).replace(/^yt_/, ""));
      const want = wantedArchivedIds(ids);
      const stored = new Set(catalog.archivedIds(want));
      send(res, 200, archivedAnswer(catalog, want.filter((id) => stored.has(id)), want));
    },
    "GET /song/meta": (req, res, url) => {
      const id = songId(url);
      const meta = YT_ID.test(id) ? catalog.blocked.mark(songMetaWithIsrc(catalog.lookup(id), catalog, id), id) : null;
      send(res, meta ? 200 : 404, meta || { error: "not_found" });
    },
    "GET /lyrics/song": (req, res, url) => {
      const id = songId(url);
      if (!YT_ID.test(id)) return send(res, 400, { error: "invalid_params" });
      if (catalog.blocked.has(id)) return send(res, 451, { error: "unavailable" });
      const mine = req.mpUser ? catalog.timing.mine(id, req.mpUser) : null;
      const found = lyricsSongBody(mine, mine ? null : catalog.lyricsGet(id));
      if (!found) return send(res, 404, { error: "no_lyrics" });
      send(res, 200, found, { "Cache-Control": "no-store" });
    },
    "GET /song/info": (req, res, url) => {
      const id = songId(url);
      if (!YT_ID.test(id)) return send(res, 400, { error: "invalid_id" });
      // Home counts the owner's secret as its heaviest listener (the
      // recommender knows who): only matters once the song has votes.
      if (!req.mpUser && Object.keys(catalog.moodVotes(id).counts).length) return NOT_HERE;
      send(res, 200, catalog.blocked.mark(songInfoAnswer(catalog, id, () => req.mpUser || null), id));
    },
    "GET /artists/search": (req, res, url) => {
      send(res, 200, catalog.artistsByAlias(String(url.searchParams.get("q") || "").slice(0, 100)));
    },
    "GET /search/smart": (req, res, url) => {
      if (!searchIndexCurrent(catalog)) return NOT_HERE;
      send(res, 200, catalog.blocked.hide(smartSearch(catalog, url.searchParams.get("q") || "", Number(url.searchParams.get("limit")) || 30)));
    },
    "GET /mood/songs": (req, res, url) => {
      const [status, body] = moodSongsAnswer(catalog, url);
      send(res, status, catalog.blocked.hide(body));
    },
    "GET /discover/trending": (req, res, url) => {
      send(res, 200, catalog.blocked.hide(trendingAnswer(catalog, discoverParams(url))));
    },
  };

  // Suggestions, as home makes them: only with a copy of home's listener files
  // (skips, likes, links.json). A failed /recommend here is left to home.
  // RECOMMENDER=v2 as at home: v2 on top of v1. The read-only copy may lack
  // v2's rec_neighbors table (local, never synced): v2 then finds neighbours
  // at request time ("light" mode), same answers' shape.
  if (usersDir) {
    const base = new Recommender({ catalog, usersDir, background: true });
    const recommender = chooseRecommender(base, recommenderVersion === "v2"
      ? new RecommenderV2({ catalog, base, weights: weightsFromEnv(), ytWeight: ytWeightFromEnv(), log }) : null, recommenderVersion);
    const isMaster = (req) => extractBearerOrHeader(req) === token;
    const ownerUid = () => recommender.users()[0]?.uid || null; // index.js ownerUid
    Object.assign(routes, {
      "GET /song/related": (req, res, url) => {
        const uid = req.mpUser || (isMaster(req) ? ownerUid() : null);
        send(res, 200, catalog.blocked.hide(songRelated(catalog, recommender, url.searchParams.get("id"), uid)));
      },
      "GET /recommend": async (req, res, url) => {
        send(res, 200, catalog.blocked.hide(await recommendAnswer(recommender, url, { mpUser: req.mpUser, isMaster: isMaster(req), ownerUid })));
      },
      "GET /recommend/similar": (req, res, url) => {
        send(res, 200, catalog.blocked.hide(recommendSimilarAnswer(recommender, url)));
      },
    });
  }
  const paths = new Set(Object.keys(routes).map((k) => k.split(" ")[1]));

  let songs = null; // { at, n }
  function songCount() {
    if (!songs || now() - songs.at > SONGS_COUNT_TTL_MS) {
      // MAX(rowid), not COUNT(*): a count of 12M rows took 79 s on the store's disk and blocks every request (sync SQLite).
      songs = { at: now(), n: catalog.db.prepare("SELECT MAX(rowid) n FROM songs").get().n ?? 0 };
    }
    return songs.n;
  }

  /** True when answered; false = home's to answer. res.mpError: why a read failed here. */
  async function handle(req, res, url) {
    const path = routePath(url.pathname);
    try {
      if (req.method === "GET" && path === "/health") {
        send(res, 200, { ok: true, songs: songCount() });
        return true;
      }
      if (!paths.has(path)) return false;
      if (corsAndPackedHeaders(req, asAnswer(res), url)) return true;
      const route = routes[`${req.method} ${path}`];
      if (!route) return false;
      if (!authorize(req, res)) return true;
      return (await route(req, res, url)) !== NOT_HERE;
    } catch (e) {
      res.mpError = String(e?.message || e).slice(0, 200);
      log.error?.(`[iran-catalog] ${req.method} ${path}: ${res.mpError}`);
      return res.headersSent;
    }
  }

  return { handle, paths };
}

/** [res] with X-MP-Answered-By added to the preflight answer. */
function asAnswer(res) {
  return {
    setHeader: (k, v) => res.setHeader(k, v),
    writeHead: (status, headers) => res.writeHead(status, { ...headers, "X-MP-Answered-By": ANSWERED_BY }),
    end: (body) => res.end(body),
  };
}
