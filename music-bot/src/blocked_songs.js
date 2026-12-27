// Songs taken down by the owner (takedown requests). The list is the catalog's
// blocked_songs table, changed on home only and synced to every copy
// (catalog_sync.js). Each server holds the ids in memory, so asking costs no
// query: a change made here is seen at once, one applied by the sync (or by
// another process: the Iran copy) within [ttlMs].
//
// A blocked song is left out of everything that suggests songs (hide, hideYtm),
// stays in people's playlists flagged `blocked: true` (flag), and its audio,
// cover and lyrics answer 451 (contentIds).
//
// A mirror also asks home for the whole list every minute (pullBlocked) and
// keeps it on disk: it has no copy of the catalog, or its copy may have missed
// rows. It gates on both (follow).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const TTL_MS = 10_000;
const BLOCK_ID = /^(?:[A-Za-z0-9_-]{11}|up_[a-f0-9]{12})$/;

/** "yt_<id>" or "<id>" -> "<id>" (an 11-character id may itself start with "yt_"). */
export const plainId = (v) => {
  const s = String(v ?? "");
  return s.length > 11 && s.startsWith("yt_") ? s.slice(3) : s;
};

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
// /embed/videoseries and /embed/live_stream are 11 characters but not videos.
const NOT_VIDEOS = new Set(["videoseries", "live_stream"]);
const PAGE_HOST = /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/;
const COVER_HOST = /(^|\.)ytimg\.com$/;
const ID_PATHS = new Set(["shorts", "embed", "live", "v", "e", "vi", "vi_webp"]);

function parseUrl(value) {
  try {
    const u = new URL(value);
    return { u, host: u.hostname.replace(/\.+$/, "") };
  } catch {
    return null;
  }
}

/**
 * The video a YouTube page or cover address names, or null when none clearly
 * does. The one reading of a URL: what is checked against the list is what
 * gets played (playableUrl).
 */
export function youtubeId(value) {
  const p = parseUrl(value);
  if (!p || (!PAGE_HOST.test(p.host) && !COVER_HOST.test(p.host))) return null;
  let parts;
  try {
    parts = p.u.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return null;
  }
  let id = null;
  if (/(^|\.)youtu\.be$/.test(p.host)) id = parts[0];
  else if (parts.length === 1 && parts[0] === "watch") {
    const all = new Set(p.u.searchParams.getAll("v"));
    if (all.size === 1) [id] = all;
  } else if (ID_PATHS.has(parts[0])) id = parts[1];
  return VIDEO_ID.test(id || "") && !NOT_VIDEOS.has(id) ? id : null;
}

/**
 * The address to hand to yt-dlp or ffmpeg: a YouTube page is rebuilt from its
 * id (null when it has no clear one), any other address is left as it is.
 */
export function playableUrl(value) {
  const p = parseUrl(value);
  if (!p || !PAGE_HOST.test(p.host)) return value;
  const id = youtubeId(value);
  return id ? `https://www.youtube.com/watch?v=${id}` : null;
}

/** An id, "yt_<id>" or a pasted YouTube link -> the id (or what was given). */
export function songId(value) {
  const s = String(value ?? "").trim();
  const link = /^(https?:\/\/)/i.test(s) ? s : /^(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(s) ? `https://${s}` : null;
  return (link && youtubeId(link)) || plainId(s);
}

/** What the app's InnerTube answers show as one song. */
const YTM_ITEMS = [
  "musicResponsiveListItemRenderer", "musicTwoRowItemRenderer", "musicMultiRowListItemRenderer",
  "musicCardShelfRenderer", "playlistPanelVideoRenderer", "playlistPanelVideoWrapperRenderer",
  "playlistVideoRenderer", "videoRenderer", "compactVideoRenderer",
];

export class BlockList {
  #db;
  #now;
  #ttlMs;
  #ids = new Set();
  #at = -Infinity;
  #version = 0;
  #read = null;
  #file = null;
  #pulled = new Set();
  // Ids home's list had and no longer has: unblocked, whatever the copy says.
  #released = new Set();

  /** [db]: the catalog's DatabaseSync, or null (nothing is ever blocked). */
  constructor(db, { now = Date.now, ttlMs = TTL_MS } = {}) {
    this.#db = db;
    this.#now = now;
    this.#ttlMs = ttlMs;
  }

  #set() {
    if (this.#now() - this.#at >= this.#ttlMs) this.reload();
    return this.#ids;
  }

  /** A mirror: also gate on home's list, remembered in [file]. */
  follow(file) {
    this.#file = file;
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      this.#pulled = new Set(saved.ids);
      this.#released = new Set(saved.released);
    } catch (e) {
      if (e.code !== "ENOENT") console.warn(`[blocked] ${file}: ${e.message}`);
    }
    this.reload();
    return this;
  }

  /** Home's whole list, as just pulled. Returns true when it changed anything. */
  setPulled(ids) {
    const next = new Set(ids.filter((id) => typeof id === "string" && BLOCK_ID.test(id)));
    const released = new Set([...this.#released, ...this.#pulled].filter((id) => !next.has(id)));
    const same = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
    if (same(next, this.#pulled) && same(released, this.#released)) return false;
    this.#pulled = next;
    this.#released = released;
    this.reload();
    if (this.#file) {
      try {
        mkdirSync(dirname(this.#file), { recursive: true });
        writeFileSync(`${this.#file}.tmp`, JSON.stringify({ ids: [...next], released: [...released] }));
        renameSync(`${this.#file}.tmp`, this.#file);
      } catch (e) {
        console.warn(`[blocked] ${this.#file}: ${e.message}`);
      }
    }
    return true;
  }

  /** Every blocked id (GET /sync/blocked). */
  ids() {
    this.reload();
    return [...this.#ids];
  }

  reload() {
    this.#at = this.#now();
    let local = [];
    try {
      if (this.#db) {
        this.#read ??= this.#db.prepare("SELECT id FROM blocked_songs");
        local = this.#read.all().map((r) => r.id);
      }
    } catch (e) {
      // A read-only copy made before the table existed has nothing blocked;
      // a busy database keeps the last list.
      if (!/no such table/i.test(e.message)) {
        console.warn(`[blocked] ${e.message}`);
        local = this.#ids;
      }
    }
    const before = this.#ids;
    this.#ids = new Set(this.#pulled);
    for (const id of local) if (!this.#released.has(id)) this.#ids.add(id);
    if (before.size !== this.#ids.size || [...this.#ids].some((id) => !before.has(id))) this.#version++;
  }

  get size() {
    return this.#set().size;
  }

  /** Changes whenever the list does. */
  get version() {
    this.#set();
    return this.#version;
  }

  has(id) {
    const ids = this.#set();
    return ids.size > 0 && typeof id === "string" && ids.has(plainId(id));
  }

  any(list) {
    return list.some((id) => this.has(id));
  }

  /** Home only. Throws Error("bad_id" | "bad_reason"). */
  block({ id, reason, reportId = null } = {}, now = this.#now()) {
    const song = songId(id);
    const why = String(reason ?? "").trim().slice(0, 500);
    if (!BLOCK_ID.test(song)) throw new Error("bad_id");
    if (!why) throw new Error("bad_reason");
    const report = reportId == null || reportId === "" ? null : String(reportId).slice(0, 100);
    this.#db.prepare(`INSERT INTO blocked_songs(id, reason, report_id, blocked_at) VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET reason=excluded.reason, report_id=excluded.report_id, blocked_at=excluded.blocked_at`)
      .run(song, why, report, now);
    this.reload();
    this.#ids.add(song);
    this.#cancelJobs(song);
    return { id: song, reason: why, reportId: report, blockedAt: now };
  }

  #cancelJobs(id) {
    try {
      this.#db.prepare("DELETE FROM jobs WHERE video_id=?").run(id);
    } catch (e) {
      // nextJobs skips blocked ids anyway.
      if (!/no such table/i.test(e.message)) console.warn(`[blocked] jobs of ${id}: ${e.message}`);
    }
  }

  /** What the catalog knows of [id]: {known, title, artist}. */
  describe(id) {
    const song = songId(id);
    try {
      const r = this.#db.prepare(`SELECT COALESCE(s.title, t.title) title, s.artist artist,
          s.video_id IS NOT NULL OR t.video_id IS NOT NULL known
        FROM (SELECT ? id) q LEFT JOIN songs s ON s.video_id=q.id LEFT JOIN tracks t ON t.video_id=q.id`).get(song);
      return { known: Boolean(r.known), title: r.title, artist: r.artist };
    } catch (e) {
      console.warn(`[blocked] ${e.message}`);
      return { known: null, title: null, artist: null };
    }
  }

  /** True when the song was blocked. */
  unblock(id) {
    const n = this.#db.prepare("DELETE FROM blocked_songs WHERE id=?").run(songId(id)).changes;
    this.reload();
    return Number(n) > 0;
  }

  /** Newest first, with the title and artist when the catalog knows them. */
  list() {
    return this.#db.prepare(`SELECT b.id, b.reason, b.report_id reportId, b.blocked_at blockedAt,
        COALESCE(s.title, t.title) title, s.artist artist
      FROM blocked_songs b LEFT JOIN songs s ON s.video_id=b.id LEFT JOIN tracks t ON t.video_id=b.id
      ORDER BY b.blocked_at DESC, b.id`).all().map((r) => ({ ...r }));
  }

  #isSong(v) {
    if (typeof v === "string") return this.has(v);
    return Boolean(v) && typeof v === "object" && (this.has(v.videoId) || this.has(v.id));
  }

  /**
   * [value] (our own JSON: lists of songs, ids, artists' topSong) without the
   * blocked songs. The input (often cached) is never changed; what holds no
   * blocked song is returned as it is, not copied.
   */
  hide(value) {
    if (!this.size) return value;
    const walk = (v) => {
      if (Array.isArray(v)) {
        let changed = false;
        const out = [];
        for (const x of v) {
          if (this.#isSong(x)) {
            changed = true;
            continue;
          }
          const y = walk(x);
          changed ||= y !== x;
          out.push(y);
        }
        return changed ? out : v;
      }
      if (!v || typeof v !== "object") return v;
      let changed = false;
      const out = Object.entries(v).map(([k, x]) => {
        const y = k === "topSong" && this.#isSong(x) ? null : walk(x);
        changed ||= y !== x;
        return [k, y];
      });
      return changed ? Object.fromEntries(out) : v;
    };
    return walk(value);
  }

  /** Whether a playlist entry ({id|videoId, u|url}) is a blocked song. */
  isTrack(t) {
    if (!this.size || !t || typeof t !== "object") return false;
    return this.has(t.videoId) || this.has(t.id) || this.has(youtubeId(String(t.u ?? t.url ?? "")));
  }

  /** Playlist entries as they are, the blocked ones with `blocked: true`. */
  flag(tracks) {
    if (!this.size || !Array.isArray(tracks) || !tracks.some((t) => this.isTrack(t))) return tracks;
    return tracks.map((t) => (this.isTrack(t) ? { ...t, blocked: true } : t));
  }

  /** A /resolve-link or /import/match answer, its blocked songs flagged. */
  flagMatches(body) {
    if (!this.size || !body) return body;
    const one = (x) => (x && this.isTrack(x) ? { ...x, blocked: true } : x);
    const row = (m) => (m ? { ...one(m), ...(m.alternatives ? { alternatives: this.flag(m.alternatives) } : {}) } : m);
    return {
      ...body,
      ...(body.matches ? { matches: body.matches.map(row) } : {}),
      ...(body.match ? { match: one(body.match) } : {}),
      ...(body.song ? { song: one(body.song) } : {}),
      ...(body.alternatives ? { alternatives: this.flag(body.alternatives) } : {}),
    };
  }

  /** A song's metadata answer, with `blocked: true` when it is blocked. */
  mark(body, id) {
    return body && this.has(id) ? { ...body, blocked: true } : body;
  }

  /** A relayed YouTube Music answer (JSON text) without the blocked songs' items. */
  hideYtm(text) {
    const ids = this.#set();
    if (!ids.size) return text;
    // One pass over the answer, however long the list is.
    let found = false;
    for (const m of text.matchAll(/"([A-Za-z0-9_-]{11})"/g)) {
      if (ids.has(m[1])) {
        found = true;
        break;
      }
    }
    if (!found) return text;
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return text;
    }
    // A card's `contents` are other songs: they are looked at one by one.
    const mentions = (v) => {
      if (!v || typeof v !== "object") return false;
      return Object.entries(v).some(([k, x]) => (k === "videoId" ? ids.has(x) : k !== "contents" && mentions(x)));
    };
    const isItem = (k, x) => YTM_ITEMS.includes(k) && mentions(x);
    const walk = (v) => {
      if (Array.isArray(v)) return v.filter((x) => !(x && typeof x === "object" && Object.entries(x).some(([k, y]) => isItem(k, y)))).map(walk);
      if (!v || typeof v !== "object") return v;
      return Object.fromEntries(Object.entries(v)
        .filter(([k, x]) => !isItem(k, x))
        .map(([k, x]) => [k, k === "videoIds" && Array.isArray(x) ? x.filter((id) => !ids.has(id)) : walk(x)]));
    };
    return JSON.stringify(walk(json));
  }
}

/** For a server without a catalog: nothing is blocked. */
export const NO_BLOCKS = new BlockList(null);

const CONTENT_ROUTES = new Set([
  "/audio", "/clip", "/thumb", "/img", "/chords", "/song/links",
  "/lyrics/song", "/lyrics/ytmusic", "/lyrics/ytcaptions",
  "/video", "/video/prepare", "/video/info", "/video/candidates",
  "/uploads/audio", "/uploads/art", "/analysis/audio", "/prefill/audio",
]);

/**
 * The song ids a GET/HEAD for audio, video, cover or lyrics asks for ([] for
 * any other request): a blocked one is answered 451.
 */
export function contentIds(method, url) {
  if ((method !== "GET" && method !== "HEAD") || !CONTENT_ROUTES.has(url.pathname)) return [];
  const q = url.searchParams;
  return [q.get("id"), q.get("v"), youtubeId(q.get("url") || "")].filter(Boolean).map(plainId);
}

/**
 * A mirror's minute-by-minute question to home. A failure keeps the last list.
 * Returns true when home answered.
 */
export async function pullBlocked(blocks, { homeUrl, token, fetchImpl = fetch, log = console }) {
  try {
    const r = await fetchImpl(`${homeUrl}/sync/blocked`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const { ids } = await r.json();
    if (!Array.isArray(ids)) throw new Error("bad answer");
    if (blocks.setPulled(ids)) log.log(`[blocked] home lists ${ids.length} song(s)`);
    return true;
  } catch (e) {
    log.warn(`[blocked] list from home: ${e.message}`);
    return false;
  }
}

/** GET /sync/blocked (home). Returns true when [url] was it (answered). */
export function handleBlockedSync({ req, res, url, blocks, isPeer, sendJson }) {
  if (url.pathname !== "/sync/blocked") return false;
  if (req.method !== "GET") sendJson(res, 405, { error: "method" });
  else if (!isPeer(req)) sendJson(res, 401, { error: "unauthorized" });
  else if (!blocks) sendJson(res, 404, { error: "not_here" });
  else sendJson(res, 200, { ids: blocks.ids() });
  return true;
}

/**
 * Dashboard / owner: POST /admin/api/songs/block {id, reason, reportId?},
 * POST /admin/api/songs/unblock {id}, GET /admin/api/songs/blocked.
 * Returns true when [url] was one of them (answered). [blocks]: home's, else null.
 */
export async function handleBlockedAdmin({ req, res, url, blocks, isAdmin, sendJson, readBody, log = console }) {
  const path = url.pathname;
  if (!/^\/admin\/api\/songs\/(block|unblock|blocked)$/.test(path)) return false;
  if (!isAdmin(req)) return sendJson(res, 401, { error: "unauthorized" }), true;
  if (!blocks) return sendJson(res, 404, { error: "not_here" }), true;
  if (req.method === "GET" && path.endsWith("/blocked")) return sendJson(res, 200, { items: blocks.list() }), true;
  if (req.method !== "POST" || path.endsWith("/blocked")) return sendJson(res, 405, { error: "method" }), true;
  const body = await readBody(req, 4_000).catch(() => null);
  if (!body || typeof body !== "object") return sendJson(res, 400, { error: "bad_body" }), true;
  try {
    if (path.endsWith("/unblock")) {
      const ok = blocks.unblock(body.id);
      if (ok) log.log(`[blocked] unblocked ${songId(body.id)}`);
      sendJson(res, ok ? 200 : 404, ok ? { ok } : { error: "not_blocked" });
    } else {
      const out = blocks.block(body);
      log.log(`[blocked] blocked ${out.id}`);
      sendJson(res, 200, { ...out, ...blocks.describe(out.id) });
    }
  } catch (e) {
    if (!/^bad_/.test(e.message)) throw e;
    sendJson(res, 400, { error: e.message });
  }
  return true;
}

const BUSY = "That didn't work (the database is busy). Send it again in a moment.";

/** Telegram "/block <id or YouTube link> <reason>": the reply. [blocks]: home's, else null. */
export function telegramBlock(blocks, arg) {
  if (!blocks) return "Songs are blocked on the home server only.";
  const [id, ...reason] = String(arg || "").trim().split(/\s+/);
  try {
    const out = blocks.block({ id, reason: reason.join(" ") });
    const s = blocks.describe(out.id);
    // The reply is Telegram HTML.
    const esc = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const what = s.title ? `${esc(s.title)}${s.artist ? ` by ${esc(s.artist)}` : ""} (${out.id})`
      : s.known === false ? `${out.id}. Note: this id is UNKNOWN to the catalog, check it is the right one` : out.id;
    return `Blocked ${what}.\n/unblock ${out.id} brings it back.`;
  } catch (e) {
    if (/^bad_/.test(e.message)) return "Usage: /block songId-or-YouTube-link reason";
    console.warn(`[blocked] ${e.message}`);
    return BUSY;
  }
}

/** Telegram "/unblock <id or link>": the reply. */
export function telegramUnblock(blocks, arg) {
  if (!blocks) return "Songs are blocked on the home server only.";
  const id = songId(arg);
  if (!BLOCK_ID.test(id)) return "Usage: /unblock songId-or-YouTube-link";
  try {
    return blocks.unblock(id) ? `Unblocked ${id}.` : `${id} wasn't blocked.`;
  } catch (e) {
    console.warn(`[blocked] ${e.message}`);
    return BUSY;
  }
}
