// Request helpers shared by the main server (index.js) and the Iran catalog
// server (iran_catalog.js), so both read logins and answer browsers the same.

export { clientIp } from "./client_ip.js";

/** What the app marks a play with while its "Don't count this" is on. */
export const DONT_COUNT = "dont_count";

/** The song plays as always, but no record of what was listened to may mention it. */
export const notCounted = (req) => req?.headers?.["x-mp-context"] === DONT_COUNT;

export function extractBearerOrHeader(req) {
  const auth = req.headers.authorization || "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const header = req.headers["x-music-token"];
  return typeof header === "string" ? header.trim() : "";
}

/**
 * Browsers (the web app) may call every server from another origin. An
 * <audio> tag can't send headers, so the web app packs them into `_h`
 * (base64url JSON) and they're unpacked here. True when the request was a
 * preflight and is answered.
 */
export function corsAndPackedHeaders(req, res, url) {
  const packed = url.searchParams.get("_h");
  if (packed) {
    try {
      const h = JSON.parse(Buffer.from(packed, "base64url").toString("utf8"));
      for (const [k, v] of Object.entries(h)) {
        const key = k.toLowerCase();
        if (typeof v === "string" && !(key in req.headers) && /^(authorization|x-music-token|x-mp-[a-z-]+)$/.test(key)) {
          req.headers[key] = v;
        }
      }
    } catch {
      // ignore a broken _h
    }
  }
  if (!req.headers.origin) return false;
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Expose-Headers", "X-MP-Source, X-MP-Early, X-MP-New-Token, X-MP-Answered-By, Content-Range, Content-Length, Accept-Ranges");
  if (req.method !== "OPTIONS") return false;
  res.writeHead(204, {
    "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": req.headers["access-control-request-headers"] || "*",
    "Access-Control-Max-Age": "86400",
  });
  res.end();
  return true;
}
