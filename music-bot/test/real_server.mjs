// Runs the real src/index.js in its own process, offline, for tests of the
// wiring (routes, limits, tokens). Not a test itself.
import { spawn } from "node:child_process";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import http from "node:http";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
export const MASTER = "test-master-token-0123456789";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };

/** An ID token as Google would sign it. */
export function googleIdToken(sub, email = `${sub}@example.com`) {
  const part = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = `${part({ alg: "RS256", kid: "k1" })}.${part({ iss: "https://accounts.google.com", aud: "client-1", sub, email, email_verified: true, name: sub, iat: now, exp: now + 3600 })}`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(privateKey, "base64url")}`;
}

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

/** The number the bot check asks for. */
export function solve({ challenge, bits }) {
  for (let nonce = 0; ; nonce++) {
    const h = createHash("sha256").update(`${challenge}:${nonce}`).digest();
    let i = 0;
    while (i < bits && !(h[i >> 3] & (0x80 >> (i & 7)))) i++;
    if (i === bits) return { challenge, nonce };
  }
}

/**
 * Starts a server (home, or a mirror with [env].HOME_URL) on [dir].
 * call(method, path, body, { token, ip, headers }) → { status, body }.
 */
export async function startServer({ dir = mkdtempSync(join(tmpdir(), "srv-")), env = {} } = {}) {
  const codes = new Map(); // what the mail / SMS relay was given: address -> code
  const relay = http.createServer((req, res) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", () => {
      const b = text ? JSON.parse(text) : {};
      if (req.url === "/mail") codes.set(b.to, /\d{6}/.exec(b.subject)?.[0]);
      if (req.url === "/sms") codes.set(b.mobile, b.code);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, credit: 1e6 }));
    });
  });
  const relayPort = await listen(relay);
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));
  const child = spawn(process.execPath, ["--import", here("./fixtures/offline_server.mjs"), here("../src/index.js")], {
    cwd: dir,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: "/nonexistent", HOME: dir, TMPDIR: tmpdir(), PORT: String(port), SHARES_DIR: dir, MUSIC_API_TOKEN: MASTER, SESSION_KEY: "test-session-key",
      // The synced store comes with the song archive; its Telegram is a stand-in.
      TG_API_ID: "1", TG_API_HASH: "x", TG_STORE_BOT_TOKEN: "x", TG_STORE_CHANNEL: "1",
      SYNC_PEERS: "nobody=http://127.0.0.1:9", MONITOR: "0", PAYMENTS: "0", PLATFORM_PLAYLISTS: "0", YTDLP_AUTO_UPDATE: "0", YTDLP_PATH: "/bin/false",
      ARTIST_CRAWL: "0", GRAPH: "0", SONG_INFO: "0", SONG_BROWSE: "0", MUSICBRAINZ: "0", PERSIAN_FIRST: "0", PERSIAN_DEEP: "0", REC_BUILD: "0",
      GOOGLE_CLIENT_ID: "client-1", GOOGLE_DESKTOP_CLIENT_ID: "client-1", GOOGLE_DESKTOP_CLIENT_SECRET: "x", TEST_GOOGLE_JWK: JSON.stringify(jwk),
      NOTIFY_URL: `http://127.0.0.1:${relayPort}`, NOTIFY_KEY: "x", EMAIL_ENABLED: "1", SMS_ENABLED: "1",
      USERNAME_LOCKED_TO: "0", SIGNUP_POW_BITS: "4", SIGNUP_POW_HARD_BITS: "8",
      ...env,
    },
  });
  let log = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no start:\n${log}`)), 30_000);
    const seen = (c) => {
      log += c;
      if (log.includes("listening on")) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on("data", seen);
    child.stderr.on("data", seen);
    child.once("exit", (code) => reject(new Error(`exit ${code}:\n${log}`)));
  });
  const call = async (method, path, body, { token, ip = "5.1.1.1", headers = {} } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { "x-forwarded-for": ip, ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const admin = (method, path, body) => call(method, path, body, { token: MASTER, ip: "9.9.9.9" });
  return {
    dir, url: `http://127.0.0.1:${port}`, call, admin, codes, log: () => log,
    post: (path, body, opts) => call("POST", path, body, opts),
    /** POST /account/register with a solved bot check. */
    register: async (body, opts) => {
      const pow = body.inviteCode ? undefined : solve((await call("GET", "/account/signup/challenge", undefined, opts)).body);
      return call("POST", "/account/register", { password: "correct-horse", ...(pow ? { pow } : {}), ...body }, opts);
    },
    setMode: (mode) => admin("POST", "/admin/invites/settings", { mode }),
    flag: (patch) => admin("POST", "/admin/api/features", { key: "signup_queue", ...patch }),
    invite: async (name = "Friend") => (await admin("POST", "/admin/invites", { name })).body,
    waiting: async () => (await admin("GET", "/admin/signups")).body.requests,
    stop: async () => {
      relay.close();
      if (child.exitCode === null) {
        const gone = new Promise((r) => child.once("exit", r));
        child.kill("SIGTERM");
        await gone;
      }
    },
  };
}
