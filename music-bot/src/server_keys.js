// Keys servers use to talk to each other, each allowed only what it needs.
//
// Until 2026-12 every server (home, the mirrors, the Iran door and store, the
// analyzers, the owner's own devices) used one shared MUSIC_API_TOKEN, and
// that token was "master" everywhere: the admin dashboard, deleting accounts,
// setting passwords, acting as any listener (X-MP-User), and it signed the
// old u1 listener tokens. One leaked copy from any server gave all of it.
//
// Now each caller can have its own key with a list of scopes:
//
//   SERVER_KEYS      JSON list of the keys this server accepts:
//                    [{"id":"us","sha256":"<hex of the key>","scopes":["peer","user","archive","sync"]}, ...]
//                    ("key":"<plain>" also works; "sha256" keeps the secret
//                    itself off the receiving server). Or SERVER_KEYS_FILE:
//                    a file with the same JSON (mode 600).
//   SERVER_KEY       the key this server sends when it calls another server
//                    (falls back to MUSIC_API_TOKEN).
//   MASTER_TOKEN_OFF "1": MUSIC_API_TOKEN is no longer accepted as a key here
//                    (the end of a rollout; old u1 listener tokens are still
//                    checked with it, see LEGACY_USER_KEY in sessions.js use).
//
// Until MASTER_TOKEN_OFF=1, MUSIC_API_TOKEN keeps working exactly as before
// (every scope), so servers can move one at a time.
//
// Scopes:
//   *         everything (the owner's admin key; MUSIC_API_TOKEN until it is turned off)
//   admin     the dashboard and /admin/*, setting passwords, the owner's own listening
//   monitor   /admin/stats only (home's monitor asking a mirror how it is)
//   peer      anything a signed-in listener may call, without being one
//   user      with peer: X-MP-User says which listener a forwarded request is for
//   archive   POST /archive/* (song archive workers -> home)
//   sync      GET /sync/* (catalog and shared-store sync between servers)
//   analysis  /analysis/* (audio analyzer containers)
//   prefill   /prefill/* (the Iran store filling its song cache; PREFILL_KEY still works)
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

export const SCOPES = new Set(["*", "admin", "monitor", "peer", "user", "archive", "sync", "analysis", "prefill"]);

const ALL = new Set(["*"]);
const sha256 = (s) => createHash("sha256").update(String(s)).digest();
const HEX64 = /^[a-f0-9]{64}$/;

/**
 * The accepted keys from [env] (SERVER_KEYS or SERVER_KEYS_FILE). Bad entries
 * are skipped with a warning; a key never appears in a message.
 * @returns {{ id: string, hash: Buffer, scopes: Set<string> }[]}
 */
export function parseServerKeys(env = process.env, { log = console, readFile = readFileSync } = {}) {
  let raw = env.SERVER_KEYS || "";
  if (!raw && env.SERVER_KEYS_FILE) {
    try {
      raw = readFile(env.SERVER_KEYS_FILE, "utf8");
    } catch (e) {
      log.error?.(`[server-keys] SERVER_KEYS_FILE unreadable: ${e.code || e.message}`);
      return [];
    }
  }
  if (!raw.trim()) return [];
  let list;
  try {
    list = JSON.parse(raw);
  } catch {
    log.error?.("[server-keys] SERVER_KEYS is not JSON: no server keys accepted");
    return [];
  }
  if (!Array.isArray(list)) list = Object.entries(list || {}).map(([id, v]) => ({ id, ...v }));
  const out = [];
  const seen = new Set();
  for (const e of list) {
    const id = String(e?.id || "").slice(0, 40);
    const hex = typeof e?.sha256 === "string" ? e.sha256.toLowerCase() : null;
    const plain = typeof e?.key === "string" ? e.key : null;
    const scopes = new Set((Array.isArray(e?.scopes) ? e.scopes : []).map(String).filter((s) => SCOPES.has(s)));
    if (!id || (!hex && !plain) || (hex && !HEX64.test(hex)) || (plain && plain.length < 24) || !scopes.size) {
      log.warn?.(`[server-keys] entry "${id || "?"}" skipped (needs id, sha256 or a key of 24+ characters, and known scopes)`);
      continue;
    }
    const hash = hex ? Buffer.from(hex, "hex") : sha256(plain);
    if (seen.has(hash.toString("hex"))) continue;
    seen.add(hash.toString("hex"));
    out.push({ id, hash, scopes });
  }
  return out;
}

/** Who a server key belongs to and what it may do. */
export class ServerAuth {
  /**
   * [masterToken] MUSIC_API_TOKEN ("" = none); [masterOff] stops accepting it.
   * [keys] from parseServerKeys.
   */
  constructor({ masterToken = "", keys = [], masterOff = false } = {}) {
    this.master = masterToken && !masterOff ? sha256(masterToken) : null;
    this.byHash = new Map(keys.map((k) => [k.hash.toString("hex"), k]));
  }

  static fromEnv(env = process.env, opts = {}) {
    return new ServerAuth({
      masterToken: env.MUSIC_API_TOKEN || "",
      keys: parseServerKeys(env, opts),
      masterOff: env.MASTER_TOKEN_OFF === "1",
    });
  }

  /** True when any key at all is accepted (an open server has none). */
  get configured() {
    return Boolean(this.master) || this.byHash.size > 0;
  }

  /** { id, scopes } for a key this server accepts, else null. Constant time for the master compare. */
  identify(token) {
    if (typeof token !== "string" || !token || token.length > 512) return null;
    const h = sha256(token);
    if (this.master && timingSafeEqual(h, this.master)) return { id: "master", scopes: ALL };
    // A lookup by the key's hash: what it costs says nothing about the key.
    return this.byHash.get(h.toString("hex")) || null;
  }

  /** Does [token] carry [scope]? ("*" carries every scope.) */
  has(token, scope) {
    const who = this.identify(token);
    return Boolean(who && (who.scopes.has("*") || who.scopes.has(scope)));
  }
}


/** The key this server sends to other servers. */
export const outgoingServerToken = (env = process.env) => env.SERVER_KEY || env.MUSIC_API_TOKEN || "";

/** Same-length compare of two secrets (any lengths), in constant time. */
export const sameSecret = (a, b) => typeof a === "string" && typeof b === "string" && a.length > 0 && b.length > 0 && timingSafeEqual(sha256(a), sha256(b));

/**
 * A request made with a server key that may call listener routes: { id,
 * mpUser } (mpUser from X-MP-User, only for keys with "user"), else null.
 * Shared by index.js requireApiToken and the Iran catalog server.
 */
export function serverCaller(auth, token, xMpUser) {
  const who = auth.identify(token);
  if (!who) return null;
  const all = who.scopes.has("*");
  if (!all && !who.scopes.has("peer") && !who.scopes.has("admin")) return null;
  const uid = String(xMpUser || "");
  const mpUser = /^[a-f0-9]{12}$/.test(uid) && (all || who.scopes.has("user")) ? uid : null;
  return { id: who.id, mpUser };
}
