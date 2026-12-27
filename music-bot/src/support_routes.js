// /support/* (the app; home only, mirrors forward it) and
// /admin/api/support* (dashboard, master token). See support.js.
//
// Listener (signed in, the app's token; needs the support_chat switch):
//   GET  /support/thread?after=&read=0   messages, unread
//   GET  /support/unread
//   POST /support/messages {text, image? (base64), log?, version?, platform?, key?}
//   GET  /support/image?id=              one of their own screenshots
// Admin:
//   GET  /admin/api/support              threads, waiting count
//   GET  /admin/api/support/thread?id=   one thread (marks it read)
//   GET  /admin/api/support/image?id= | log?id=
//   POST /admin/api/support/reply {id, text} | block {id, blocked}
import { cleanJpeg } from "./profile_photos.js";
import { MAX_IMAGE, MAX_LOG, SupportError } from "./support.js";

/** Without the camera's details (place, phone model); a file we can't read stays as it is. */
function withoutDetails(image) {
  try {
    return cleanJpeg(image, 10_000);
  } catch {
    return image;
  }
}

/** Screenshot and log as JSON. */
const BODY_LIMIT = Math.ceil((MAX_IMAGE * 4) / 3) + MAX_LOG * 2 + 20_000;

function fail(sendJson, res, e, log) {
  if (e instanceof SupportError) return sendJson(res, e.status, { error: e.code });
  if (e?.status === 400) return sendJson(res, e.message === "body_too_large" ? 413 : 400, { error: e.message });
  log?.error?.("[support]", e?.stack || e);
  return sendJson(res, 500, { error: "failed" });
}

/**
 * [uid]: the signed-in account (not a server key speaking for one).
 * [enabled](): support_chat is on for this caller. [name](): what to call
 * them in the admin's list.
 */
export async function handleSupport({ req, res, url, support, uid, enabled, name, readBody, sendJson, log = console }) {
  res.setHeader?.("Cache-Control", "no-store");
  if (!support) return sendJson(res, 404, { error: "not_here" });
  if (!uid) return sendJson(res, 403, { error: "no_identity" });
  if (!enabled()) return sendJson(res, 404, { error: "support_off" });
  const path = url.pathname.replace(/\/+$/, "");
  try {
    if (req.method === "GET" && path === "/support/thread") {
      return sendJson(res, 200, support.userView(uid, { after: url.searchParams.get("after"), read: url.searchParams.get("read") !== "0" }));
    }
    if (req.method === "GET" && path === "/support/unread") return sendJson(res, 200, { unread: support.unreadFor(uid) });
    if (req.method === "GET" && path === "/support/image") {
      const img = support.image(url.searchParams.get("id"), { uid });
      if (!img) return sendJson(res, 404, { error: "not_found" });
      res.writeHead(200, { "Content-Type": img.type, "Content-Length": img.data.length, "Cache-Control": "private, max-age=86400" });
      return res.end(img.data);
    }
    if (req.method === "POST" && path === "/support/messages") {
      const b = await readBody(req, BODY_LIMIT);
      const image = typeof b?.image === "string" && b.image ? withoutDetails(Buffer.from(b.image, "base64")) : null;
      const { message } = support.fromUser({
        uid,
        name: name(),
        text: b?.text,
        image,
        log: b?.log,
        version: b?.version,
        platform: b?.platform,
        key: b?.key,
      });
      return sendJson(res, 200, { message });
    }
    return sendJson(res, 404, { error: "not_found" });
  } catch (e) {
    return fail(sendJson, res, e, log);
  }
}

/** The caller checked the master token. */
export async function handleSupportAdmin({ req, res, url, support, botName = null, readBody, sendJson, log = console }) {
  res.setHeader?.("Cache-Control", "no-store");
  if (!support) return sendJson(res, 404, { error: "not_here" });
  const path = url.pathname.replace(/^\/admin\/api\/support/, "").replace(/\/+$/, "");
  const id = () => url.searchParams.get("id");
  try {
    if (req.method === "GET") {
      if (path === "") return sendJson(res, 200, { threads: support.list(), waiting: support.waiting(), bot: botName });
      if (path === "/thread") return sendJson(res, 200, support.open(id()));
      if (path === "/image") {
        const img = support.image(id());
        return img ? sendJson(res, 200, { type: img.type, data: img.data.toString("base64") }) : sendJson(res, 404, { error: "not_found" });
      }
      if (path === "/log") {
        const text = support.log(id());
        return text != null ? sendJson(res, 200, { log: text }) : sendJson(res, 404, { error: "not_found" });
      }
      return sendJson(res, 404, { error: "not_found" });
    }
    if (req.method !== "POST") return sendJson(res, 405, { error: "post_only" });
    const b = await readBody(req, 20_000);
    if (path === "/reply") return sendJson(res, 200, await support.reply(b.id, b.text));
    if (path === "/block") return sendJson(res, 200, { thread: support.setBlocked(b.id, b.blocked !== false) });
    return sendJson(res, 404, { error: "not_found" });
  } catch (e) {
    return fail(sendJson, res, e, log);
  }
}
