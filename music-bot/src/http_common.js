// Request helpers shared by the main server (index.js) and the Iran catalog
// server (iran_catalog.js), so both read logins and answer browsers the same.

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
  res.setHeader("Access-Control-Expose-Headers", "X-MP-Source, X-MP-New-Token, Content-Range, Content-Length, Accept-Ranges");
  if (req.method !== "OPTIONS") return false;
  res.writeHead(204, {
    "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": req.headers["access-control-request-headers"] || "*",
    "Access-Control-Max-Age": "86400",
  });
  res.end();
  return true;
}

const IP_LITERAL = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7})$/i;
const LOOPBACK = (s) => s === "::1" || s.startsWith("127.");
const ipOrNull = (v) => {
  const s = String(v || "").trim().replace(/^::ffff:(?=\d)/i, "");
  return s && s.length <= 45 && IP_LITERAL.test(s) && !LOOPBACK(s) ? s : null;
};

/**
 * The listener's own address, for rate limits only (never for trust).
 * Germany's nginx sits behind a port-443 router, so the socket and nginx's
 * X-Real-IP are always 127.0.0.1: the real address comes from Cloudflare's
 * CF-Connecting-IP, else the first X-Forwarded-For hop (the Iran door and the
 * mirrors put the user's address there), else X-Real-IP, else the socket.
 * Headers can be faked by a direct caller; that only spreads their own tries
 * over more buckets (per-username failure limits still hold).
 */
export function clientIp(req) {
  const h = req?.headers || {};
  const cf = ipOrNull(h["cf-connecting-ip"]);
  if (cf) return cf;
  for (const part of String(h["x-forwarded-for"] || "").split(",")) {
    const ip = ipOrNull(part);
    if (ip) return ip;
  }
  return ipOrNull(h["x-real-ip"]) || ipOrNull(req?.socket?.remoteAddress) || "local";
}
