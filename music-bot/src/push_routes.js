// /push/* (the app; home only, mirrors forward it) and /admin/api/push
// (dashboard, numbers only). What each request means: docs/push.md.
//
//   GET  /push/config?build=&platform=   is it on, and the key browsers subscribe with
//   POST /push/device                    this device, its key and address (signed in, or waiting for approval)
//   POST /push/address | off | pending | act   with the device's own key
import { PushError } from "./push.js";

const BODY_LIMIT = 4096;
/** Read this far to be able to answer; more is cut off. */
const READ_LIMIT = 256 * 1024;

/** The JSON object of a request; anything else, or too much: bad_body. */
function readSmall(req) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size <= BODY_LIMIT) chunks.push(c);
      else chunks = [];
      if (size > READ_LIMIT) {
        reject(new PushError("bad_body"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        const v = size <= BODY_LIMIT ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
        if (v && typeof v === "object" && !Array.isArray(v)) return resolve(v);
      } catch {
        // below
      }
      reject(new PushError("bad_body"));
    });
    req.on("error", () => reject(new PushError("bad_body")));
  });
}

/**
 * [caller](): { uid, username, group } of the app asking (uid null without a
 * token), null when a bad token was answered. [flagOn](who, { build, platform }):
 * the switch. [authUser](): { uid, sid, iat } of a signed-in listener, null
 * when that was answered. [waitingId](token): the sign-up request behind a
 * poll token, or null. [siteOf](req): our own page it comes from, or null.
 * [answered](uid, room, device): "Not now" to a room.
 */
export async function handlePush({ req, res, url, push, sendJson, caller, flagOn, authUser, waitingId, siteOf = () => null, answered, ip = null, log = console }) {
  res.setHeader?.("Cache-Control", "no-store");
  if (!push) return sendJson(res, 404, { error: "not_here" });
  const path = url.pathname.replace(/\/+$/, "");
  try {
    if (path === "/push/config") {
      if (req.method !== "GET") return sendJson(res, 405, { error: "method" });
      const who = caller();
      if (!who) return;
      const on = flagOn(who, { build: url.searchParams.get("build"), platform: url.searchParams.get("platform") });
      return sendJson(res, 200, { on, vapid: on ? push.sender.vapidPublic : null });
    }
    if (!["/push/device", "/push/address", "/push/off", "/push/pending", "/push/act"].includes(path)) return sendJson(res, 404, { error: "not_found" });
    if (req.method !== "POST") return sendJson(res, 405, { error: "method" });
    if (path === "/push/device") {
      const signedIn = Boolean(req.headers.authorization || req.headers["x-music-token"]);
      const session = signedIn ? authUser() : null;
      if (signedIn && !session) return;
      const body = await readSmall(req);
      const app = { build: body.build, platform: body.platform };
      if (session) {
        if (!session.username) throw new PushError("no_account", 403);
        if (!flagOn(session, app)) throw new PushError("push_off", 403);
        return sendJson(res, 200, push.register(session.uid, body, { sid: session.sid, iat: session.iat, site: siteOf(req), ip }));
      }
      if (typeof body.request !== "string") return sendJson(res, 401, { error: "unauthorized" });
      if (!push.limits.unknown.hit(`request ${ip}`)) throw new PushError("slow_down", 429);
      const id = waitingId(body.request);
      if (!id) throw new PushError("unknown_request", 404);
      if (!flagOn({ uid: null, username: null, group: "everyone" }, app)) throw new PushError("push_off", 403);
      return sendJson(res, 200, push.register(`s:${id}`, body, { site: siteOf(req), ip }));
    }
    const body = await readSmall(req);
    if (path === "/push/off") return sendJson(res, 200, push.off(body));
    if (path === "/push/address") return sendJson(res, 200, push.readdress(body, { ip, site: siteOf(req) }));
    if (path === "/push/act") return sendJson(res, 200, push.act(body, answered, { ip }));
    return sendJson(res, 200, push.pending(body, { ip }));
  } catch (e) {
    if (res.headersSent || res.destroyed) return;
    if (e instanceof PushError) return sendJson(res, e.status, { error: e.code });
    log.error?.("[push]", e?.message);
    return sendJson(res, 500, { error: "failed" });
  }
}
