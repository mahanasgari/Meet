// Checks for addresses the server itself fetches on someone's behalf.
import { isIP } from "node:net";

const PRIVATE_V4 = [
  [0x00000000, 8], // 0.0.0.0/8
  [0x0a000000, 8], // 10/8
  [0x64400000, 10], // 100.64/10 (carrier NAT)
  [0x7f000000, 8], // 127/8
  [0xa9fe0000, 16], // 169.254/16 (link local, cloud metadata)
  [0xac100000, 12], // 172.16/12 (Docker networks)
  [0xc0000000, 24], // 192.0.0/24
  [0xc0a80000, 16], // 192.168/16
  [0xc6120000, 15], // 198.18/15
  [0xe0000000, 3], // multicast and reserved
];

function v4ToInt(ip) {
  return ip.split(".").reduce((n, p) => (n << 8) + Number(p), 0) >>> 0;
}

/** True for loopback, private, link-local and other non-public IP literals. */
export function isPrivateIp(ip) {
  const v = isIP(ip);
  if (v === 4) {
    const n = v4ToInt(ip);
    return PRIVATE_V4.some(([base, bits]) => (n & (~0 << (32 - bits))) >>> 0 === base);
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === "::" || s === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (mapped) return isPrivateIp(mapped[1]);
    // The same written in hex, as URL parsing gives it (::ffff:7f00:1).
    const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
    if (hexMapped) {
      const n = (parseInt(hexMapped[1], 16) << 16) | parseInt(hexMapped[2], 16);
      return isPrivateIp([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join("."));
    }
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(s);
  }
  return false;
}

/**
 * An http(s) URL whose host is a public name or a public IP literal (no
 * localhost, no private ranges, no credentials). Names that resolve to
 * private addresses aren't caught here: callers fetch from a server whose
 * own network is the concern, and this stops the plain cases.
 */
export function isPublicHttpUrl(value) {
  let u;
  try {
    u = new URL(String(value));
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (isIP(host)) return !isPrivateIp(host);
  // A bare name (no dot) is a Docker service or a LAN host.
  return host.includes(".");
}

const IMG_HOSTS = /(^|\.)(googleusercontent\.com|ggpht\.com|ytimg\.com)$/;

/** /img fetches only https pictures on Google's and YouTube's image hosts. */
export function imgProxyAllowed(target) {
  return Boolean(target) && target.protocol === "https:" && !target.username && !target.password && IMG_HOSTS.test(target.hostname);
}

const IMG_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"]);

/** The picture type to answer with, or null for anything else (HTML, SVG, scripts...). */
export function imgProxyType(contentType) {
  const t = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (!t) return "image/jpeg"; // the hosts leave it out for some old pictures
  return IMG_TYPES.has(t) ? t : null;
}
