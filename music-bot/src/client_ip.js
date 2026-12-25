// Which address a request came from: the key of every per-address limit.
// For counting only, never for deciding who someone is.
//
// The socket only shows the nginx in front, so the address arrives in
// headers. A forwarded address counts when the sender proves it is one of our
// own proxies, in X-Edge-Proof:
//
//   cf      Cloudflare (a rule adds the proof)       -> CF-Connecting-IP
//   proxy   the Iran door / store (nginx include)    -> first X-Forwarded-For hop
//   (a server key with "user", see server_keys.js)   -> first X-Forwarded-For hop
//           = another music server passing on a listener's request
//
// Each kind is believed about its own header only. Without a proof the address
// is what the nginx on this machine saw (X-Real-IP, which it always sets;
// port 4100 is published on 127.0.0.1 only). On Germany that is 127.b.c.d for
// a direct caller a.b.c.d (deploy/germany/mp-direct-bind.conf), and 127.0.0.1
// = not known, like Docker's and private addresses.
//
//   CLIENT_IP_PROOFS   "cf=<sha256 hex>,proxy=<sha256 hex>": hashes of the
//                      accepted proofs, never the proofs. A kind may appear
//                      twice while a secret is being changed.
//   CLIENT_IP_ENFORCE  "1": as above. Otherwise (or with no usable hash, which
//                      is logged) proofs are only counted for /admin/stats.
//
// Not known, or forwarding headers without a proof (a proxy that lost its
// secret, or anyone): one of UNKNOWN_LANES shared buckets, picked at random.
// So all of them together get UNKNOWN_LANES times one address's allowance:
// a lost secret doesn't stop logins, and adding headers buys no fresh bucket.
// Callers with a known address never share those buckets.
import { createHash, timingSafeEqual } from "node:crypto";
import { isIP, isIPv4, isIPv6 } from "node:net";

export const PROOF_HEADER = "x-edge-proof";
export const UNKNOWN_LANES = 20;
/** One IPv6 /48 together gets this many times one address's allowance. */
export const WIDE_TIMES = 15;
const WARN_EVERY_MS = 60 * 60_000;

const sha256 = (s) => createHash("sha256").update(s).digest();
const v6 = (s) => new URL(`http://[${s}]/`).hostname.slice(1, -1); // the short form

/** The eight groups of an IPv6 address, as numbers. */
function groups(s) {
  const [head, tail] = v6(s).split("::").map((x) => (x ? x.split(":") : []));
  const g = tail ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail] : head;
  return g.map((x) => parseInt(x, 16));
}
const net = (g, n) => v6(`${g.slice(0, n).map((x) => x.toString(16)).join(":")}::`);

/**
 * One form per caller: IPv4 as it is (also when written inside IPv6), IPv6 as
 * the first address of its /64 (one home or phone has a whole /64). null for
 * anything that isn't an address.
 */
export function addressKey(v) {
  const s = String(v ?? "").trim();
  if (s.length > 45 || !isIP(s) || s.includes("%")) return null;
  if (isIPv4(s)) return s;
  const g = groups(s);
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join(".");
  }
  if (g.slice(0, 7).every((x) => x === 0)) return g[7] === 1 ? "::1" : null;
  return net(g, 4);
}

/**
 * The /48 around an IPv6 key ("…::/48"), null for any other key. Some
 * networks hand one customer a whole /48 = 65536 /64s, others put many
 * customers in one, so it has its own, wider limit (RateLimiter in invites.js).
 */
export function wideKey(key) {
  return typeof key === "string" && key.endsWith("::") && isIPv6(key) ? `${net(groups(key), 3)}/48` : null;
}

/** Is [key] one of the shared buckets for callers whose address isn't known? */
export const isUnknown = (key) => typeof key === "string" && key.startsWith("unknown:");

/** [key] when a person could read it as the caller's address, else null (records, not limits). */
export const readableAddress = (key) => (isIP(key || "") ? outside(key) : null);

// Not one caller: Docker's bridge, private networks, link-local.
const INSIDE = /^(?:0\.|10\.|127\.0\.0\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1$|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/;
// Where a limit protects an account or money: counted apart in status().
const SIGN_IN = /^(?:\/extractor)?\/(?:account\/|invite\/redeem|pay\/)/;
const newCounts = () => ({ cf: 0, proxy: 0, server: 0, direct: 0, directRouter: 0, direct127001: 0, unproven: 0, wouldBeUnknown: { cf: 0, proxy: 0, server: 0, direct127001: 0, unproven: 0 } });

const outside = (v) => {
  const k = addressKey(v);
  return k && k !== "::1" && !k.startsWith("127.") ? k : null;
};
const hops = (h) => String(h["x-forwarded-for"] || "").split(",");

/** The accepted proofs from CLIENT_IP_PROOFS; bad entries are skipped with a warning. */
export function parseProofs(text, log = console) {
  const out = [];
  for (const part of String(text || "").split(",").map((p) => p.trim()).filter(Boolean)) {
    const m = /^(cf|proxy)=([a-f0-9]{64})$/i.exec(part);
    if (m) out.push({ kind: m[1].toLowerCase(), hash: Buffer.from(m[2], "hex") });
    else log.warn?.("[client-ip] a CLIENT_IP_PROOFS entry was skipped (needs cf=<sha256 hex> or proxy=<sha256 hex>)");
  }
  return out;
}

export class ClientIp {
  /** [serverAuth] server_keys.js ServerAuth, for requests other music servers pass on. */
  constructor({ env = {}, serverAuth = null, log = console, now = Date.now } = {}) {
    this.proofs = parseProofs(env.CLIENT_IP_PROOFS, log);
    this.enforce = env.CLIENT_IP_ENFORCE === "1" && this.proofs.length > 0;
    this.serverAuth = serverAuth;
    this.log = log;
    this.now = now;
    this.seen = new WeakMap();
    this.all = newCounts();
    this.signIn = newCounts();
    this.warnedAt = -Infinity;
    this.sinceWarn = 0;
    if (env.CLIENT_IP_ENFORCE === "1" && !this.enforce) {
      log.warn?.("[client-ip] CLIENT_IP_ENFORCE=1 but CLIENT_IP_PROOFS has no usable entry: proofs are not required");
    }
  }

  /**
   * For /admin/stats, since the start: requests by how their address was
   * found, and how many of each have none under enforcement (wouldBeUnknown;
   * counted the same before and after it is turned on). direct: an address;
   * directRouter: 127.b.c.d from Germany's router; direct127001: 127.0.0.1,
   * Docker or a private network. signIn: only POSTs to account, invite and
   * pay routes.
   */
  status() {
    return { enforced: this.enforce, proofs: this.proofs.map((p) => p.kind), all: this.all, signIn: this.signIn };
  }

  /**
   * The bucket key for [req]. Worked out once per request; the proof is taken
   * off the request then, so nothing later can log it or pass it on.
   */
  of(req) {
    if (!req) return "local";
    let key = this.seen.get(req);
    if (!key) this.seen.set(req, (key = this.#find(req)));
    return key;
  }

  #kindOf(proof) {
    if (typeof proof !== "string" || !proof || proof.length > 512) return null;
    const h = sha256(proof);
    let kind = null;
    for (const p of this.proofs) if (timingSafeEqual(h, p.hash)) kind = p.kind;
    return kind || (this.serverAuth?.has(proof, "user") ? "server" : null);
  }

  /** What the rules at the top say: { path (as in status()), key (null: not known) }. */
  #judge(req, h, kind) {
    if (kind) return { path: kind, key: outside(kind === "cf" ? h["cf-connecting-ip"] : hops(h)[0]) };
    if (h["cf-connecting-ip"] || h["x-forwarded-for"]) return { path: "unproven", key: null };
    const real = h["x-real-ip"];
    const near = addressKey(real || req.socket?.remoteAddress);
    if (!near || INSIDE.test(near) || (!real && near.startsWith("127."))) return { path: "direct127001", key: null };
    return { path: near.startsWith("127.") ? "directRouter" : "direct", key: near };
  }

  #find(req) {
    const h = req.headers || {};
    const kind = this.#kindOf(h[PROOF_HEADER]);
    delete h[PROOF_HEADER];
    const { path, key } = this.#judge(req, h, kind);
    for (const c of req.method === "POST" && SIGN_IN.test(req.url || "") ? [this.all, this.signIn] : [this.all]) {
      c[path]++;
      if (!key) c.wouldBeUnknown[path]++;
    }
    if (path === "unproven") this.#unproven();
    if (this.enforce || (kind && key)) return key || `unknown:${Math.floor(Math.random() * UNKNOWN_LANES)}`;
    return this.#older(req, h);
  }

  /** Counted, and said once an hour at most: a proxy may have lost its secret. */
  #unproven() {
    if (!this.proofs.length) return;
    this.sinceWarn++;
    if (this.now() - this.warnedAt < WARN_EVERY_MS) return;
    this.log.warn?.(`[client-ip] ${this.sinceWarn} request(s) with a forwarded address but no accepted proof (${this.enforce ? "counted together" : "accepted for now"}); if this keeps growing, check the proxies' secret`);
    this.warnedAt = this.now();
    this.sinceWarn = 0;
  }

  #older(req, h) {
    for (const v of [h["cf-connecting-ip"], ...hops(h), h["x-real-ip"], req.socket?.remoteAddress]) {
      const ip = outside(v);
      if (ip) return ip;
    }
    return "local";
  }
}

let current = new ClientIp();

/** Set up once at start (index.js). */
export function configureClientIp(options) {
  current = new ClientIp(options);
  return current;
}

/** The caller's address key, for rate limits and visitor counts only (see above). */
export const clientIp = (req) => current.of(req);
export const clientIpStatus = () => current.status();
