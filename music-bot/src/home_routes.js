// Mirrors have no catalog or accounts: requests only the home server can
// answer are forwarded there, so phones that can't reach home's domain
// still work through any mirror.
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { PROOF_HEADER } from "./client_ip.js";

const HOME_ONLY = [
  /^\/invite\/redeem$/,
  /^\/app\/(latest|servers|next)\.json$/,
  /^\/app\/files\//,
  /^\/releases$/,
  /^\/chords$/,
  /^\/song\/info$/,
  /^\/song\/related$/,
  /^\/songs\/language$/,
  /^\/artists\/(search|faces)$/,
  /^\/search\/(smart|names)$/,
  /^\/song\/links$/,
  /^\/mood\/(songs|vote)$/,
  /^\/share\/song$/,
  /^\/s\/[A-Za-z2-9]{8}(\/(audio|cover|info))?$/, // song links only
  /^\/recommend(\/|$)/,
  // Includes /account/google/poll and /desktop (never answered by a mirror
  // itself: they aren't in index.js's LOCAL_WHEN_HOME_DOWN).
  /^\/account\//,
  /^\/reports$/,
  // Kept on home so every server sees the same ones: shared playlist codes,
  // feedback, the weekly chart (built from home's listeners), cloud sync.
  /^\/share$/,
  /^\/share\/[A-Za-z0-9]{6}$/,
  /^\/feedback$/,
  /^\/push\//, // notifications (only home has push.db)
  /^\/support\//, // the support chat (only home has support.db)
  /^\/charts\/weekly$/,
  /^\/discover\/(new|trending)$/,
  /^\/invite\/status$/,
  /^\/import\/(fetch|match)$/,
  /^\/sync\/(events|user)$/,
  /^\/explore(\/|$)/, // public playlists
  /^\/video\/(candidates|choose)$/, // the Videos list and listeners' choices
  /^\/connect\/(poll|send)$/, // an account's devices meet on home
  /^\/uploads(\/|$)/, // listeners' own songs
  /^\/jam(\/|$)/, // Listen Together rooms: one place, or friends on different servers never meet
  // Paid plans: only home has payments.db. Never answered by a mirror itself
  // (not in index.js's LOCAL_WHEN_HOME_DOWN).
  /^\/pay(\/|$)/,
  // Legal pages and the content report form: the settings and the log are on home.
  /^(\/web)?\/(privacy|terms|refunds|report)$/,
];

/** A receipt picture (3 MB) from a slow phone: [proxyToHome] waits longer for it. */
export const isReceiptUpload = (pathname) => /^\/pay\/orders\/[^/]+\/receipt\/?$/.test(String(pathname || ""));

export const isHomeOnlyPath = (pathname) => HOME_ONLY.some((re) => re.test(String(pathname || "")));

// origin: which of our pages a browser's notifications belong to (/push/device).
const COPY_REQ = ["origin", "authorization", "content-type", "content-encoding", "range", "x-mp-context", "x-mp-pay-time", "x-mp-pay-signature", "x-mp-pay-ref"];
const COPY_RES = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "cache-control",
  "content-disposition",
  "content-security-policy",
  "x-mp-new-token",
  "location",
];

/**
 * Headers to send home; X-MP-User only counts when the master token was used.
 * [ip] the listener's address, with this server's own key as [proof] of it
 * (client_ip.js). The proof goes even without an address, so home doesn't
 * count this server itself as the listener.
 */
export function forwardHeaders(req, { isMaster, ip, proof = "" }) {
  const h = {};
  for (const k of COPY_REQ) if (req.headers[k]) h[k] = String(req.headers[k]);
  if (isMaster && req.headers["x-mp-user"]) h["x-mp-user"] = String(req.headers["x-mp-user"]);
  if (isIP(ip || "")) h["x-forwarded-for"] = ip;
  if (proof) h[PROOF_HEADER] = proof;
  return h;
}

const STREAM_OVER = 8_000_000;

/**
 * Proxy [req] to homeUrl + path + query. Always answers [res]; resolves true.
 * 502 {error:"home_unreachable"} when home doesn't answer or the body is too big.
 */
export async function proxyToHome({ fetchImpl = fetch, homeUrl, req, res, url, isMaster, ip, proof, bodyLimit = 3_000_000, timeoutMs = 30_000, fallback = false }) {
  // [fallback]: this server can answer itself. When home doesn't answer (or
  // answers 5xx), nothing is sent: resolves false, with the request body kept
  // in req.mpBody for the local handler.
  let body = null;
  const fail = () => {
    if (fallback && !res.headersSent) {
      req.mpBody = body || Buffer.alloc(0);
      return false;
    }
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "home_unreachable" }));
  };
  try {
    const init = {
      method: req.method,
      redirect: "manual", // the key and the login never follow a redirect elsewhere
      headers: forwardHeaders(req, { isMaster, ip, proof }),
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (req.method !== "GET" && req.method !== "HEAD") {
      let size = 0;
      if (url.pathname === "/account/data" && Number(req.headers["content-length"]) > bodyLimit) {
        // A library no server takes: read to its end (an app still sending
        // sees no answer) and told so, as home does.
        for await (const c of req) if ((size += c.length) > 50_000_000) break;
        if (res.destroyed) return true;
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "too_big" }));
        return true;
      }
      if (!fallback && bodyLimit > STREAM_OVER) {
        // A song somebody uploads (tens of MB): passed on as it comes.
        init.duplex = "half";
        const length = Number(req.headers["content-length"]);
        if (length > bodyLimit) {
          fail();
          return true;
        }
        if (length) init.headers["content-length"] = String(length);
        init.body = (async function* () {
          for await (const c of req) {
            size += c.length;
            if (size > bodyLimit) throw new Error("too big");
            yield c;
          }
        })();
      }
      const chunks = [];
      for await (const c of init.body ? [] : req) {
        size += c.length;
        if (size > bodyLimit) {
          fallback = false; // too big for either
          fail();
          return true;
        }
        chunks.push(c);
      }
      if (!init.body) body = init.body = Buffer.concat(chunks);
    }
    const r = await fetchImpl(homeUrl + url.pathname + url.search, init);
    if (fallback && r.status >= 500) {
      r.body?.cancel().catch(() => {});
      return fail();
    }
    const out = {};
    for (const k of COPY_RES) {
      const v = r.headers.get(k);
      if (v) out[k] = v;
    }
    res.writeHead(r.status, out);
    if (!r.body || req.method === "HEAD") {
      res.end();
      return true;
    }
    // Stream so big files start at once; a mid-stream failure cuts the socket.
    Readable.fromWeb(r.body).on("error", () => res.destroy()).pipe(res);
  } catch {
    if (fail() === false) return false;
  }
  return true;
}
