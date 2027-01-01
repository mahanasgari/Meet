// Wakes a phone (Google's FCM) or a browser (Web Push, our own VAPID key),
// with node:crypto only. A wake-up says "ask the server", nothing else: no
// name, title, text, account or kind of news goes out, here or in a log.
// Who is woken and when: push.js. Keys: docs/push.md.
import { createCipheriv, createECDH, createPrivateKey, ECDH, hkdfSync, randomBytes, sign } from "node:crypto";

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const ANSWER_MS = 10_000; // Google: at least 10 s before giving up on a request
const TOKEN_MS = 50 * 60_000; // access tokens last an hour
const JWT_S = 12 * 3600; // browsers' services take a day at most
const FIRST_WAIT_MS = 60_000;
const LONGEST_WAIT_MS = 8 * 60_000;
const GIVE_UP_MS = 60 * 60_000;
const STOP_MS = 60 * 60_000;
const TELL_DOWN_MS = 15 * 60_000;
const TELL_AGAIN_MS = 24 * 3600_000;
/** So many failures in a row, and everything for that service waits. */
const DOWN_AFTER = 3;
/** So many browsers refused in a row without one success: it is our key. */
const REFUSED_AFTER = 10;
const AT_ONCE = 4;
const MAX_WAITING = 20_000;

// ---------------------------------------------------------------- timers

/** Things to do later, by name (the same name again replaces it), on one timer. */
export class Jobs {
  /** [real] false: nothing runs by itself; a test calls run(). */
  constructor({ now = Date.now, real = true, log = console } = {}) {
    Object.assign(this, { now, real, log, list: new Map(), next: Infinity, timer: null });
  }

  at(due, name, run) {
    this.list.set(name, { due, run });
    if (due < this.next) this.#arm(due);
  }

  has(name) {
    return this.list.has(name);
  }

  delete(name) {
    this.list.delete(name);
  }

  #arm(due) {
    this.next = due;
    if (!this.real) return;
    clearTimeout(this.timer);
    if (due === Infinity) return;
    this.timer = setTimeout(() => this.run(), Math.min(Math.max(due - this.now(), 0), 60_000));
    this.timer.unref?.();
  }

  /** Runs what is due. */
  run() {
    const now = this.now();
    const due = [];
    for (const [name, j] of this.list) if (j.due <= now) due.push([name, j]);
    due.sort((a, b) => a[1].due - b[1].due);
    for (const [name, j] of due) {
      if (this.list.get(name) !== j) continue; // an earlier one changed it
      this.list.delete(name);
      try {
        j.run();
      } catch (e) {
        this.log.error?.("[push]", e.message);
      }
    }
    let next = Infinity;
    for (const j of this.list.values()) if (j.due < next) next = j.due;
    this.#arm(next);
  }

  close() {
    clearTimeout(this.timer);
    this.list.clear();
  }
}

// -------------------------------------------------------------- Web Push

const h = (ikm, salt, info, n) => Buffer.from(hkdfSync("sha256", ikm, salt, info, n));

/** The body for a browser's push address (RFC 8291, aes128gcm). Tests give [ecdh] and [salt]. */
export function seal(text, { p256dh, auth }, { ecdh, salt = randomBytes(16) } = {}) {
  const ua = Buffer.from(p256dh, "base64url");
  const e = ecdh || createECDH("prime256v1");
  const pub = ecdh ? e.getPublicKey() : e.generateKeys();
  const ikm = h(e.computeSecret(ua), Buffer.from(auth, "base64url"), Buffer.concat([Buffer.from("WebPush: info\0"), ua, pub]), 32);
  const c = createCipheriv("aes-128-gcm", h(ikm, salt, "Content-Encoding: aes128gcm\0", 16), h(ikm, salt, "Content-Encoding: nonce\0", 12));
  const size = Buffer.alloc(5);
  size.writeUInt32BE(4096);
  size[4] = pub.length;
  return Buffer.concat([salt, size, pub, c.update(text), c.update(Buffer.from([2])), c.final(), c.getAuthTag()]);
}

export const publicKey = (jwk) => Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]).toString("base64url");

const part = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

/** The Authorization header. [jwk]: our private P-256 key. [sub]: the public site address. */
export function vapid(jwk, endpoint, sub, now = Date.now()) {
  const body = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + JWT_S, sub })}`;
  const sig = sign("sha256", Buffer.from(body), { key: createPrivateKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `vapid t=${body}.${sig}, k=${publicKey(jwk)}`;
}

const HOSTS = ["fcm.googleapis.com", "web.push.apple.com", "updates.push.services.mozilla.com"];
const HOST_ENDS = [".push.apple.com", ".push.services.mozilla.com", ".notify.windows.com"];
const knownHost = (u) => HOSTS.includes(u.hostname) || HOST_ENDS.some((e) => u.hostname.endsWith(e));

/**
 * A browser's subscription as we keep it ({ address, p256dh, auth }), or null.
 * The endpoint is an address this server calls: only the browser makers' own.
 * [allowHost](url): tests let their stand-in through.
 */
export function cleanSubscription(sub, allowHost = null) {
  const endpoint = sub?.endpoint;
  if (typeof endpoint !== "string" || endpoint.length > 1000 || !URL.canParse(endpoint)) return null;
  const u = new URL(endpoint);
  if (!allowHost?.(u) && (u.protocol !== "https:" || u.username || u.password || u.port || !knownHost(u))) return null;
  const bytes = (v, n) => (typeof v === "string" && v.length < 200 && Buffer.from(v, "base64url").length === n ? Buffer.from(v, "base64url").toString("base64url") : null);
  const p256dh = bytes(sub.keys?.p256dh, 65);
  const auth = bytes(sub.keys?.auth, 16);
  if (!p256dh || !auth) return null;
  try {
    ECDH.convertKey(p256dh, "prime256v1", "base64url", "base64url", "uncompressed"); // on the curve
  } catch {
    return null;
  }
  return { address: u.href, p256dh, auth };
}

export const cleanFid = (fid) => (typeof fid === "string" && /^[A-Za-z0-9_:-]{10,300}$/.test(fid) ? fid : null);

// ------------------------------------------------------------------ keys

/** The service account from its JSON as one base64 line, or null. */
export function readFcmKey(b64) {
  try {
    const k = JSON.parse(Buffer.from(String(b64).trim(), "base64").toString("utf8"));
    if (typeof k.client_email !== "string" || !/^[a-z0-9.:-]{4,64}$/.test(k.project_id)) return null;
    return { email: k.client_email, project: k.project_id, key: createPrivateKey(k.private_key) };
  } catch {
    return null;
  }
}

/** Our private JWK from its base64url line, or null. */
export function readVapidKey(line) {
  try {
    const { kty, crv, x, y, d } = JSON.parse(Buffer.from(String(line).trim(), "base64url").toString("utf8"));
    const jwk = { kty, crv, x, y, d };
    if (crv !== "P-256" || !d || createPrivateKey({ key: jwk, format: "jwk" }).asymmetricKeyType !== "ec") return null;
    return jwk;
  } catch {
    return null;
  }
}

/** An address from the environment, for tests: only this computer. */
const local = (url) => (url && URL.canParse(url) && new URL(url).hostname === "127.0.0.1" ? url : null);

// --------------------------------------------------------------- sending

/** At most [max] bytes of an answer, as text; the rest is not read. */
async function start(res, max) {
  const out = [];
  let size = 0;
  const reader = res.body?.getReader();
  if (!reader) return "";
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      out.push(value);
      size += value.length;
    }
  } catch {
    // cut off: what came is enough
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(out).subarray(0, max).toString("utf8");
}

const json = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

/** "120" or a date, as milliseconds from now, or null. */
function retryAfter(res, now) {
  const v = res.headers.get("retry-after");
  if (!v) return null;
  const ms = /^\d+$/.test(v) ? Number(v) * 1000 : Date.parse(v) - now;
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, GIVE_UP_MS) : null;
}

export class PushSender {
  /**
   * [fcmKey] from readFcmKey, [vapidKey] from readVapidKey: null turns that
   * sender off. [tell](text): the operator, at most once a day per trouble.
   */
  constructor({ fcmKey = null, vapidKey = null, sub = "https://miniplayer.ir", sendUrl = null, tokenUrl = null, allowHost = null, fetchImpl = (...a) => fetch(...a), now = Date.now, jobs = new Jobs({ now }), tell = () => {}, log = console }) {
    Object.assign(this, { fcmKey, vapidKey, sub, allowHost, fetchImpl, now, jobs, log });
    this.sendUrl = local(sendUrl) || (fcmKey && `https://fcm.googleapis.com/v1/projects/${fcmKey.project}/messages:send`);
    this.tokenUrl = local(tokenUrl) || "https://oauth2.googleapis.com/token";
    this.tellOperator = tell;
    this.told = new Map();
    /** name -> { make, done, lane, tries, from, due, busy } */
    this.waiting = new Map();
    /** "fcm" or a browser service's host -> how it is doing */
    this.lanes = new Map();
    this.jwts = new Map();
    this.token = null;
  }

  static fromEnv(env, more = {}) {
    const fcmKey = env.FCM_KEY_B64 ? readFcmKey(env.FCM_KEY_B64) : null;
    const vapidKey = env.PUSH_VAPID_KEY ? readVapidKey(env.PUSH_VAPID_KEY) : null;
    return new PushSender({ fcmKey, vapidKey, sendUrl: env.FCM_SEND_URL, tokenUrl: env.FCM_TOKEN_URL, ...more });
  }

  /** Is there a key to wake devices of [type]? */
  can(type) {
    return type === "fcm" ? Boolean(this.fcmKey) : type === "web" ? Boolean(this.vapidKey) : false;
  }

  /** What browsers subscribe with, or null. */
  get vapidPublic() {
    return this.vapidKey ? publicKey(this.vapidKey) : null;
  }

  #lane(name) {
    let l = this.lanes.get(name);
    if (!l) {
      if (this.lanes.size > 500) for (const [k, x] of this.lanes) if (!x.busy && !x.good) this.lanes.delete(k);
      l = { busy: 0, fails: 0, looks: 0, refused: 0, good: false, until: 0, stopped: false, downSince: 0, last: "" };
      this.lanes.set(name, l);
    }
    if (l.stopped && this.now() >= l.until) Object.assign(l, { stopped: false, refused: 0, fails: 0 });
    return l;
  }

  /**
   * Sends one message to [address] of [type]. [make]() is asked right before
   * every try and says what to send: { w, s, high, ttl, p256dh, auth, site },
   * or null when it isn't wanted any more. [done](result, w): "sent", "gone"
   * (the address is dead), "refused" or "late". One message at a time per
   * [name]: the caller waits for [done] before the next.
   */
  send(name, { type, address, make, done = () => {} }) {
    if (!this.can(type)) return;
    const lane = type === "fcm" ? "fcm" : new URL(address).hostname;
    if (this.#lane(lane).stopped) return done("refused");
    if (this.waiting.has(name)) return;
    if (this.waiting.size >= MAX_WAITING) return done("late");
    this.waiting.set(name, { type, address, make, done, lane, tries: 0, from: this.now(), due: 0, busy: false });
    this.#pump();
  }

  #pump() {
    const now = this.now();
    let next = Infinity;
    for (const [name, m] of this.waiting) {
      if (m.busy) continue;
      const l = this.#lane(m.lane);
      // After failures one goes first, to see if the service is back.
      if (l.busy >= (l.fails ? 1 : AT_ONCE)) continue; // goes on when one is done
      const due = l.stopped ? 0 : Math.max(m.due, l.until); // stopped: let go of at once
      if (due > now) {
        next = Math.min(next, due);
        continue;
      }
      m.busy = true;
      l.busy++;
      void this.#try(m).then((result) => {
        l.busy--;
        m.busy = false;
        if (result) {
          this.waiting.delete(name);
          try {
            m.done(result, m.w);
          } catch (e) {
            this.log.error?.("[push]", e.message);
          }
        }
        this.#pump();
      });
    }
    if (next < Infinity) this.jobs.at(next, "send", () => this.#pump());
  }

  /** One try: what became of the message, or null (it waits for another). */
  async #try(m) {
    const l = this.#lane(m.lane);
    if (l.stopped) return "refused";
    let what;
    try {
      what = m.make();
    } catch (e) {
      this.log.error?.("[push]", e.message);
      return "late";
    }
    if (!what) return "late";
    m.w = what.w;
    m.ttl = what.ttl;
    let r;
    try {
      r = m.type === "fcm" ? await this.#fcm(m.address, what) : await this.#web(m.address, what);
    } catch (e) {
      r = { wait: true, code: e.name === "TimeoutError" ? "timeout" : "no answer" };
    }
    l.last = r.code;
    if (r.wait) return this.#later(m, l, r.after);
    Object.assign(l, { fails: 0, looks: 0, until: 0, downSince: 0 });
    if (r.key) {
      this.#stop(m.lane, l, r.code);
      return "refused";
    }
    if (r.sent) Object.assign(l, { refused: 0, good: true });
    if (r.refused) {
      // One browser subscribed with another key, or is our key wrong?
      if (l.good) return "gone";
      if (++l.refused >= REFUSED_AFTER) this.#stop(m.lane, l, r.code);
      return "refused";
    }
    return r.sent ? "sent" : r.gone ? "gone" : "refused";
  }

  #later(m, l, after) {
    const now = this.now();
    l.fails++;
    l.downSince ||= now;
    m.tries++;
    const wait = after ?? Math.min(FIRST_WAIT_MS * 2 ** (m.tries - 1), LONGEST_WAIT_MS) * (1 + Math.random() / 10);
    m.due = now + wait;
    // Several that failed at the same moment are one look at the service.
    if (l.fails >= DOWN_AFTER && now >= l.until) l.until = now + (after ?? Math.min(FIRST_WAIT_MS * 2 ** l.looks++, LONGEST_WAIT_MS));
    // An address on a host nobody ever reached is no news.
    if (now - l.downSince > TELL_DOWN_MS && (l.good || HOSTS.includes(m.lane) || m.lane === "fcm")) this.#tell(m.lane, `Notifications: ${m.lane === "fcm" ? "Google" : m.lane} has not answered for 15 minutes (${l.last}). Nothing is lost: phones also check by themselves.`);
    return m.due > m.from + Math.min(GIVE_UP_MS, (m.ttl ?? GIVE_UP_MS / 1000) * 1000) ? "late" : null;
  }

  #stop(name, l, code) {
    Object.assign(l, { stopped: true, until: this.now() + STOP_MS });
    if (name === "fcm") this.token = null;
    if (name === "fcm" || HOSTS.includes(name)) this.#tell(name, `Notifications: ${name === "fcm" ? "Google" : name} refuses our key (${code}). That way is off for an hour; see docs/push.md.`);
  }

  #tell(name, text) {
    if (this.now() - (this.told.get(name) ?? -Infinity) < TELL_AGAIN_MS) return;
    this.told.set(name, this.now());
    this.log.error?.(`[push] ${text}`);
    try {
      Promise.resolve(this.tellOperator(text)).catch(() => {});
    } catch {
      // the log has it
    }
  }

  // ---------------------------------------------------------- Google

  /** The access token; one request for all who wait. { token } or what #try understands. */
  #accessToken() {
    if (this.token && this.now() < this.token.until) return this.token.value;
    const value = (async () => {
      const iat = Math.floor(this.now() / 1000);
      const body = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iss: this.fcmKey.email, scope: SCOPE, aud: "https://oauth2.googleapis.com/token", iat, exp: iat + 3600 })}`;
      const assertion = `${body}.${sign("sha256", Buffer.from(body), this.fcmKey.key).toString("base64url")}`;
      const res = await this.fetchImpl(this.tokenUrl, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
        signal: AbortSignal.timeout(ANSWER_MS),
      });
      const token = res.ok ? json(await start(res, 8192))?.access_token : null;
      if (token) return { token };
      if (!res.ok) await start(res, 4096);
      return res.status === 429 || res.status >= 500 || res.ok ? { wait: true, code: `token ${res.status}`, after: retryAfter(res, this.now()) } : { key: true, code: `token ${res.status}` };
    })();
    const mine = (this.token = { value, until: this.now() + TOKEN_MS });
    const forget = () => {
      if (this.token === mine) this.token = null;
    };
    value.then((r) => r.token || forget(), forget);
    return value;
  }

  async #fcm(fid, { w, s, high, ttl }, again = true) {
    const t = await this.#accessToken();
    if (!t.token) return t;
    const res = await this.fetchImpl(this.sendUrl, {
      method: "POST",
      redirect: "manual",
      headers: { Authorization: `Bearer ${t.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ message: { fid, data: { w, s: String(s) }, android: { priority: high ? "HIGH" : "NORMAL", ttl: `${ttl}s`, restricted_package_name: "com.miniplayer.mini_player" } } }),
      signal: AbortSignal.timeout(ANSWER_MS),
    });
    const { status } = res;
    if (status === 200) {
      await start(res, 4096); // to its end: the connection is used again
      return { sent: true, code: "200" };
    }
    const error = json(await start(res, 4096))?.error;
    const details = Array.isArray(error?.details) ? error.details : [];
    const code = details.find((d) => typeof d?.errorCode === "string")?.errorCode || "";
    const said = `${status}${code ? ` ${code}` : ""}`;
    if (status === 404 && code === "UNREGISTERED") return { gone: true, code: said };
    if (status === 403 && code === "SENDER_ID_MISMATCH") return { gone: true, code: said }; // another project's phone
    if (status === 401) {
      this.token = null;
      return again ? this.#fcm(fid, { w, s, high, ttl }, false) : { key: true, code: said };
    }
    if (status === 403 || status === 404) return { key: true, code: said }; // the project or our rights in it
    if (status === 429 || status >= 500) return { wait: true, code: said, after: retryAfter(res, this.now()) };
    const names = details.some((d) => Array.isArray(d?.fieldViolations) && d.fieldViolations.some((v) => /(^|\.)(fid|token)$/.test(String(v?.field))));
    if (!names) this.#once(`fcm ${said}`);
    return { gone: names, code: said };
  }

  // -------------------------------------------------------- browsers

  #vapid(endpoint) {
    const { origin } = new URL(endpoint);
    const kept = this.jwts.get(origin);
    if (kept && this.now() < kept.until) return kept.value;
    const value = vapid(this.vapidKey, endpoint, this.sub, this.now());
    if (this.jwts.size > 100) this.jwts.clear();
    this.jwts.set(origin, { value, until: this.now() + (JWT_S * 1000) / 2 });
    return value;
  }

  async #web(endpoint, { w, ttl, p256dh, auth, site }) {
    const text = { web_push: 8030, notification: { title: "MiniPlayer", body: "Something new for you", navigate: `${site || this.sub}/?n=home` }, w };
    const res = await this.fetchImpl(endpoint, {
      method: "POST",
      redirect: "manual",
      headers: { TTL: String(ttl), Urgency: "high", "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", Authorization: this.#vapid(endpoint) },
      body: seal(JSON.stringify(text), { p256dh, auth }),
      signal: AbortSignal.timeout(ANSWER_MS),
    });
    const { status } = res;
    await start(res, 1024); // nothing in it is needed
    const code = String(status);
    if (status >= 200 && status < 300) return { sent: true, code };
    if (status === 404 || status === 410) return { gone: true, code };
    if (status === 401 || status === 403) return { refused: true, code };
    if (status === 429 || status >= 500) return { wait: true, code, after: retryAfter(res, this.now()) };
    this.#once(`web ${code}`);
    return { code };
  }

  /** A refusal nobody expected: one line in the log per kind, without addresses. */
  #once(what) {
    if (this.told.has(what)) return;
    this.told.set(what, this.now());
    this.log.error?.(`[push] not taken: ${what}`);
  }

  /** For the dashboard: no addresses. */
  status() {
    return {
      fcm: this.can("fcm"),
      web: this.can("web"),
      waiting: this.waiting.size,
      lanes: Object.fromEntries([...this.lanes].map(([name, l]) => [name, { stopped: l.stopped && this.now() < l.until, failing: l.fails > 0, last: l.last }])),
    };
  }
}
