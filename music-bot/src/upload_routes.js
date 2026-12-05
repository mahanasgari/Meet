// /uploads/*: a signed-in listener's own songs (see uploads.js).
//   GET  /uploads                    the listener's songs + usage
//   POST /uploads?name=&title=&artist=&album=   body: the audio file
//   POST /uploads/edit?id=           JSON {title, artist, album}
//   POST /uploads/delete?id=
//   GET  /uploads/audio?id=          the song (owner only), Range ok
//   GET  /uploads/art?id=            its cover
import { DiskCache, serveFile } from "./disk_cache.js";
import { Uploads } from "./uploads.js";

const ERRORS = {
  too_large: "That file is too big (60 MB at most).",
  quota_songs: "You've reached 1,000 uploaded songs.",
  quota_bytes: "You've used your 5 GB of uploads.",
  not_audio: "That file isn't a song MiniPlayer can play.",
  too_short: "That file is too short to be a song.",
  too_long: "That file is longer than 2 hours.",
  empty: "The file was empty.",
  store_failed: "Couldn't save it right now. Try again in a minute.",
};

/**
 * Handles one /uploads request ([uid]: the signed-in listener, from their
 * token; null for a master-token call without one). Always answers [res].
 */
export async function handleUploads({ req, res, url, uploads, archive, uid, readBody, sendJson }) {
  if (!uploads) return sendJson(res, 404, { error: "no_uploads" });
  if (!uid) return sendJson(res, 401, { error: "sign_in", message: "Sign in to upload songs." });
  const path = url.pathname;
  const id = String(url.searchParams.get("id") || "");

  if (req.method === "GET" && path === "/uploads") return sendJson(res, 200, uploads.list(uid));

  if (req.method === "POST" && path === "/uploads") {
    const length = Number(req.headers["content-length"]) || null;
    try {
      const out = await uploads.add(uid, req, {
        length,
        filename: url.searchParams.get("name") || "",
        title: url.searchParams.get("title") ?? undefined,
        artist: url.searchParams.get("artist") ?? undefined,
        album: url.searchParams.get("album") ?? undefined,
      });
      return sendJson(res, out.existed ? 200 : 201, out);
    } catch (e) {
      const code = e.code || "failed";
      if (!e.code) console.error("[uploads] add:", e.message);
      return sendJson(res, e.status || 500, { error: code, message: ERRORS[code] || "Upload failed." });
    }
  }

  if (!Uploads.isId(id)) return sendJson(res, 400, { error: "invalid_id" });

  if (req.method === "POST" && path === "/uploads/edit") {
    const body = await readBody(req, 4_000).catch(() => ({}));
    const song = uploads.edit(uid, id, body || {});
    return song ? sendJson(res, 200, { song }) : sendJson(res, 404, { error: "not_found" });
  }
  if (req.method === "POST" && path === "/uploads/delete") {
    return (await uploads.remove(uid, id)) ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: "not_found" });
  }
  if ((req.method === "GET" || req.method === "HEAD") && path === "/uploads/audio") {
    if (!uploads.canPlay(id, uid)) return sendJson(res, 404, { error: "not_found" });
    const r = uploads.get(id);
    const cached = archive?.cache?.has(id) ? archive.cache.path(id) : null;
    if (cached) {
      archive.cache.touch?.(id);
      return serveFile(req, res, cached, { mime: r.mime || DiskCache.mimeOf(cached) });
    }
    if (!archive || !(await archive.serveFromTelegram(req, res, id, { msgId: r.tg_msg_id }))) {
      return sendJson(res, 502, { error: "unavailable" });
    }
    return;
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
