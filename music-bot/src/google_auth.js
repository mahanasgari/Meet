// Google sign-in: ID tokens are checked here, against Google's public keys
// (cached), so a sign-in doesn't need a call to Google. The desktop app has
// no Google SDK: its one-time code is exchanged for an ID token.
import { createPublicKey, verify as verifySignature } from "node:crypto";

const CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);
const MIN_CACHE_MS = 3600_000;
const RETRY_MS = 60_000;
const SKEW_S = 300;

/** Every client id an ID token may be made for (web, Android, desktop). */
export function googleClientIds(env = process.env) {
  return [...new Set(
    [env.GOOGLE_CLIENT_IDS, env.GOOGLE_CLIENT_ID, env.GOOGLE_DESKTOP_CLIENT_ID]
      .flatMap((v) => String(v || "").split(","))
      .map((v) => v.trim())
      .filter(Boolean),
  )];
}

const decodePart = (s) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));

export class GoogleVerifier {
  /** [fetchImpl] and [now] (ms) are for tests. */
  constructor({ clientIds = googleClientIds(), fetchImpl = (...a) => fetch(...a), now = Date.now } = {}) {
    this.clientIds = new Set(clientIds);
    this.fetch = fetchImpl;
    this.now = now;
    this.jwks = []; // the last good key set
    this.expiresAt = 0;
    this.kidRefetchAt = -Infinity;
    this.loading = null;
  }

  get enabled() {
    return this.clientIds.size > 0;
  }

  #refresh() {
    this.loading ||= (async () => {
      try {
        const r = await this.fetch(CERTS_URL, { signal: AbortSignal.timeout(8_000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const keys = (await r.json()).keys;
        if (!Array.isArray(keys) || !keys.length) throw new Error("no keys");
        const maxAge = Number(/max-age=(\d+)/.exec(r.headers.get("cache-control") || "")?.[1] || 0);
        this.jwks = keys;
        this.expiresAt = this.now() + Math.max(MIN_CACHE_MS, maxAge * 1000);
      } catch (e) {
        console.error("[google] keys:", e.message);
        this.expiresAt = this.now() + RETRY_MS; // keep the old ones meanwhile
      } finally {
        this.loading = null;
      }
    })();
    return this.loading;
  }

  /** Google's current public keys: { keys: [jwk], expiresAt }. */
  async keys() {
    if (this.now() >= this.expiresAt) await this.#refresh();
    return { keys: this.jwks, expiresAt: this.expiresAt };
  }

  async #key(kid) {
    await this.keys();
    let key = this.jwks.find((k) => k.kid === kid);
    if (!key && this.now() - this.kidRefetchAt >= RETRY_MS) {
      this.kidRefetchAt = this.now();
      await this.#refresh();
      key = this.jwks.find((k) => k.kid === kid);
    }
    return key || null;
  }

  /** { sub, email, name, picture, ownsEmail } of a valid ID token, or null. */
  async verify(idToken) {
    try {
      const parts = String(idToken || "").split(".");
      if (parts.length !== 3 || !this.enabled) return null;
      const header = decodePart(parts[0]);
      if (header.alg !== "RS256" || !header.kid) return null;
      const jwk = await this.#key(header.kid);
      if (!jwk) return null;
      const ok = verifySignature(
        "RSA-SHA256",
        Buffer.from(`${parts[0]}.${parts[1]}`),
        createPublicKey({ key: jwk, format: "jwk" }),
        Buffer.from(parts[2], "base64url"),
      );
      if (!ok) return null;
      const c = decodePart(parts[1]);
      const now = this.now() / 1000;
      if (!ISSUERS.has(c.iss) || !this.clientIds.has(c.aud)) return null;
      if (!(Number(c.exp) + SKEW_S > now) || !(Number(c.iat) - SKEW_S <= now)) return null;
      if (!(c.email_verified === true || c.email_verified === "true") || !c.sub) return null;
      const text = (v, max) => (typeof v === "string" && v ? v.slice(0, max) : null);
      const email = text(c.email, 200);
      return {
        sub: String(c.sub), email, name: text(c.name, 100), picture: text(c.picture, 500),
        // Google itself runs this mailbox (Gmail, Workspace), so whoever signs
        // in owns it today. Other addresses were only checked once, long ago.
        ownsEmail: Boolean(email) && (/@(gmail|googlemail)\.com$/i.test(email) || Boolean(text(c.hd, 200))),
      };
    } catch {
      return null;
    }
  }
}

/** Can this server exchange the desktop app's codes? */
export const desktopGoogleOn = (env = process.env) => Boolean(env.GOOGLE_DESKTOP_CLIENT_ID && env.GOOGLE_DESKTOP_CLIENT_SECRET);

const LOOPBACK_RE = /^http:\/\/(127\.0\.0\.1|localhost):\d+(\/.*)?$/;

/**
 * The desktop app's one-time [code] → { idToken } or { status, error }.
 * Google's answer is never logged (it holds tokens).
 */
export async function exchangeDesktopCode({ code, codeVerifier, redirectUri }, { env = process.env, fetchImpl = fetch } = {}) {
  const clientId = env.GOOGLE_DESKTOP_CLIENT_ID;
  const clientSecret = env.GOOGLE_DESKTOP_CLIENT_SECRET;
  if (!desktopGoogleOn(env)) return { status: 503, error: "desktop_google_off" };
  if (typeof redirectUri !== "string" || !LOOPBACK_RE.test(redirectUri)) return { status: 400, error: "bad_redirect_uri" };
  if (typeof code !== "string" || !code || typeof codeVerifier !== "string" || !codeVerifier) return { status: 400, error: "bad_request" };
  try {
    const r = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "authorization_code",
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
      }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (r.status >= 500) return { status: 502, error: "google_unreachable" };
    const j = await r.json().catch(() => ({}));
    if (!r.ok || typeof j.id_token !== "string") return { status: 401, error: "bad_google_code" };
    return { idToken: j.id_token };
  } catch {
    return { status: 502, error: "google_unreachable" };
  }
}
