// /uploads/*: a signed-in listener's own songs (see uploads.js).
//   GET  /uploads                    the listener's songs + usage
//   POST /uploads?name=&title=&artist=&album=   body: the audio file
//   POST /uploads/edit?id=           JSON {title, artist, album}
//   POST /uploads/delete?id=
//   GET  /uploads/audio?id=          the song (owner only), Range ok
//   GET  /uploads/art?id=            its cover
//   POST /uploads/publish?id=        ask for it to be public (JSON {note})
//   POST /uploads/private?id=        cancel the request / unpublish
//   GET  /uploads/public/search?q=   published songs (anyone)
// Published songs play and show their cover for anyone.
import { DiskCache, serveFile } from "./disk_cache.js";
import { Uploads } from "./uploads.js";

const ERRORS = {
  too_large: "That file is too big (60 MB at most).",
  quota_bytes: "You've used your 5 GB of uploads.",
  not_audio: "That file isn't a song MiniPlayer can play.",
  too_short: "That file is too short to be a song.",
  too_long: "That file is longer than 2 hours.",
  empty: "The file was empty.",
  store_failed: "Couldn't save it right now. Try again in a minute.",
};

/** Shown as it is by every app version, under the refused file. */
const quotaMessage = (max, planned) =>
  `You've reached ${max.toLocaleString("en-US")} uploaded songs.${planned ? " Delete some to add more." : ""}`;

/**
 * Handles one /uploads request ([uid]: the signed-in listener, from their
 * token; null for a master-token call without one). [planSongs]: how many songs their plan
 * holds, or null for the server's own maximum. Always answers [res].
 */
export async function handleUploads({ req, res, url, uploads, archive, uid, planSongs = null, readBody, sendJson }) {
  if (!uploads) return sendJson(res, 404, { error: "no_uploads" });
  const maxSongs = planSongs ?? uploads.limits.maxSongs;
  const path = url.pathname;
  const id = String(url.searchParams.get("id") || "");

  // Anyone (with the app's token): published songs.
  if (req.method === "GET" && path === "/uploads/public/search") {
    return sendJson(res, 200, { songs: uploads.searchPublic(String(url.searchParams.get("q") || "").slice(0, 100), Number(url.searchParams.get("limit")) || 10) });
  }
  const isMedia = path === "/uploads/audio" || path === "/uploads/art";
  if (!uid && !(isMedia && Uploads.isId(id) && uploads.publicSong(id))) {
    return sendJson(res, 401, { error: "sign_in", message: "Sign in to upload songs." });
  }

  if (req.method === "GET" && path === "/uploads") return sendJson(res, 200, uploads.list(uid, { maxSongs }));

  if (req.method === "POST" && path === "/uploads") {
    const length = Number(req.headers["content-length"]) || null;
    try {
      const out = await uploads.add(uid, req, {
        length,
        maxSongs,
        filename: url.searchParams.get("name") || "",
        title: url.searchParams.get("title") ?? undefined,
        artist: url.searchParams.get("artist") ?? undefined,
        album: url.searchParams.get("album") ?? undefined,
      });
      return sendJson(res, out.existed ? 200 : 201, out);
    } catch (e) {
      const code = e.code || "failed";
      if (!e.code) console.error("[uploads] add:", e.message);
      return sendJson(res, e.status || 500, { error: code, message: (code === "quota_songs" ? quotaMessage(maxSongs, planSongs != null) : ERRORS[code]) || "Upload failed." });
    }
  }

  if (!Uploads.isId(id)) return sendJson(res, 400, { error: "invalid_id" });

  if (req.method === "POST" && path === "/uploads/edit") {
    const body = await readBody(req, 4_000).catch(() => ({}));
    const song = uploads.edit(uid, id, body || {});
    if (song?.locked) return sendJson(res, 409, { error: "locked", message: "Make it private first to change its details." });
    return song ? sendJson(res, 200, { song }) : sendJson(res, 404, { error: "not_found" });
  }
  if (req.method === "POST" && path === "/uploads/publish") {
    const body = await readBody(req, 4_000).catch(() => ({}));
    const out = uploads.requestPublish(uid, id, { note: body?.note });
    if (out.error === "too_many_pending") return sendJson(res, 429, { error: out.error, message: "You already have 20 songs waiting for review." });
    return out.song ? sendJson(res, 200, out) : sendJson(res, 404, { error: "not_found" });
  }
  if (req.method === "POST" && path === "/uploads/private") {
    const song = uploads.makePrivate(uid, id);
    return song ? sendJson(res, 200, { song }) : sendJson(res, 404, { error: "not_found" });
  }
  if (req.method === "POST" && path === "/uploads/delete") {
    return (await uploads.remove(uid, id)) ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: "not_found" });
  }
  if ((req.method === "GET" || req.method === "HEAD") && path === "/uploads/audio") {
    if (!uploads.canPlay(id, uid)) return sendJson(res, 404, { error: "not_found" });
    const r = uploads.get(id);
    return serveUpload(req, res, archive, id, r, sendJson);
  }
  if (req.method === "GET" && path === "/uploads/art") {
    if (!uploads.canPlay(id, uid)) return sendJson(res, 404, { error: "not_found" });
    const bytes = uploads.art(id);
    if (!bytes) return sendJson(res, 404, { error: "no_art" });
    res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": bytes.length, "Cache-Control": "private, max-age=604800" });
    return res.end(bytes);
  }
  return sendJson(res, 404, { error: "not_found" });
}

async function serveUpload(req, res, archive, id, r, sendJson) {
  const cached = archive?.cache?.has(id) ? archive.cache.path(id) : null;
  if (cached) {
    archive.cache.touch?.(id);
    return serveFile(req, res, cached, { mime: r.mime || DiskCache.mimeOf(cached) });
  }
  if (!archive || !(await archive.serveFromTelegram(req, res, id, { msgId: r.tg_msg_id }))) {
    return sendJson(res, 502, { error: "unavailable" });
  }
}

/**
 * Admin review (master token, checked by the caller):
 *   GET  /admin/api/uploads              waiting songs + recent decisions,
 *                                        each with catalog songs that look the same
 *   POST /admin/api/uploads/review       {id, action: approve|reject|exists, title, artist, album, note, matchedId}
 *   GET  /admin/api/uploads/audio?id=    listen before deciding
 *   GET  /admin/api/uploads/art?id=
 * [findMatches(artist, title)]: [{videoId, title, artists, archived}] from the catalog.
 */
export async function handleUploadsAdmin({ req, res, url, uploads, archive, readBody, sendJson, findMatches }) {
  if (!uploads) return sendJson(res, 404, { error: "no_uploads" });
  const path = url.pathname;
  if (req.method === "GET" && path === "/admin/api/uploads") {
    const q = uploads.reviewQueue();
    const withMatches = (s) => {
      let matches = [];
      try {
        matches = findMatches?.(s.artist, s.title) ?? [];
      } catch {}
      return { ...s, matches };
    };
    return sendJson(res, 200, { pending: q.pending.map(withMatches), recent: q.recent });
  }
  if (req.method === "POST" && path === "/admin/api/uploads/review") {
    const body = (await readBody(req, 8_000).catch(() => null)) || {};
    const id = String(body.id || "");
    if (!Uploads.isId(id)) return sendJson(res, 400, { error: "invalid_id" });
    const song = uploads.review(id, body);
    return song ? sendJson(res, 200, { song }) : sendJson(res, 400, { error: "bad_review" });
  }
  const id = String(url.searchParams.get("id") || "");
  if (!Uploads.isId(id) || !uploads.get(id)) return sendJson(res, 404, { error: "not_found" });
  if ((req.method === "GET" || req.method === "HEAD") && path === "/admin/api/uploads/audio") {
    return serveUpload(req, res, archive, id, uploads.get(id), sendJson);
  }
  if (req.method === "GET" && path === "/admin/api/uploads/art") {
    const bytes = uploads.art(id);
    if (!bytes) return sendJson(res, 404, { error: "no_art" });
    res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": bytes.length, "Cache-Control": "private, max-age=3600" });
    return res.end(bytes);
  }
  return sendJson(res, 404, { error: "not_found" });
}
