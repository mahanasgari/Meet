// Phone (SMS) and email verification codes (home server only): linking them to
// an account, signing in by SMS and resetting a password. Germany can't send
// either, so the relay on the Iran server does (deploy/iran-notify).
//
// Env: NOTIFY_URL (https://<bl-iran>:9443/_notify), NOTIFY_KEY, NOTIFY_CA (PEM
// file of the relay's self-signed certificate, CN=mp-iran-api; the address is
// an IP, so the name is checked as "mp-iran-api"), SMS_ENABLED=1,
// EMAIL_ENABLED=1, SMS_DAILY_CAP (100), SMS_CREDIT_ALERT (rial, 20000).
//
// Codes live in memory (a restart forgets them and the send counts), are
// stored hashed, and are never logged.
import { changedMailHtml, codeMailHtml } from "./mail_design.js";
import { heldInvite, inviteRefusal, refusalStatus, takeInvite } from "./signups.js";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";

export const CODE_TTL_MS = 10 * 60_000;
export const MAX_TRIES = 5;
export const COOLDOWN_MS = 60_000;
export const TARGET_PER_DAY = 5;
/** Many people share one address in Iran; targets and SMS have their own caps. */
export const IP_PER_HOUR = 60;
const HOUR = 3600_000;
const DAY = 24 * HOUR;

export const CODE_ROUTES = [
  "phone/start", "phone/verify", "email/start", "email/verify",
  "sms/start", "sms/verify", "mail/start", "mail/verify",
  "reset/start", "reset/finish",
];

/** Persian and Arabic digits -> ASCII. */
export const asciiDigits = (s) =>
  String(s ?? "").replace(/[۰-۹٠-٩]/g, (c) => String(c.charCodeAt(0) & 0xf));

/** An Iranian mobile number as 09xxxxxxxxx, or null. */
export function normalizePhone(input) {
  if (typeof input !== "string" || input.length > 40) return null;
  const s = asciiDigits(input).replace(/[\s\-().\u200c\u200e\u200f]/g, "");
  const m = /^(?:\+98|0098|0)?(9\d{9})$/.exec(s);
  return m ? `0${m[1]}` : null;
}

/** Lowercased address, or null. */
export function normalizeEmail(input) {
  if (typeof input !== "string") return null;
  const s = input.trim().toLowerCase();
  if (s.length > 254 || s.includes("..")) return null;
  return /^[a-z0-9._%+-]{1,64}@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/.test(s) ? s : null;
}

export const maskPhone = (p) => `${String(p).slice(0, 4)}***${String(p).slice(-2)}`;
export const maskEmail = (e) => `${String(e).slice(0, 1)}***@${String(e).split("@")[1] || ""}`;

const hashCode = (salt, code) => createHash("sha256").update(salt).update(code).digest();

/** Codes and the send limits. */
export class CodeStore {
  constructor({ now = Date.now, smsDailyCap = 100, ipPerHour = IP_PER_HOUR } = {}) {
    Object.assign(this, { now, smsDailyCap, ipPerHour, codes: new Map(), targets: new Map(), ips: new Map(), sms: [] });
  }

  #recent(map, key, windowMs) {
    const t = this.now() - windowMs;
    const list = (map.get(key) || []).filter((at) => at > t);
    if (list.length) map.set(key, list);
    else map.delete(key);
    return list;
  }

  #prune() {
    for (const [k, c] of this.codes) if (c.expires <= this.now()) this.codes.delete(k);
    for (const k of [...this.targets.keys()]) this.#recent(this.targets, k, DAY);
    for (const k of [...this.ips.keys()]) this.#recent(this.ips, k, HOUR);
  }

  /**
   * Counts one send to [target] (from [ip]; [sms] also against the daily cap),
   * or says why not: { refused: {status, body} } or { release() } to give the
   * count back when nothing was sent (the address's count stays).
   */
  reserve({ target, ip = null, sms = false }) {
    if (this.targets.size + this.ips.size + this.codes.size > 30_000) this.#prune();
    const now = this.now();
    const no = (status, error, until) => ({
      refused: { status, body: { error, ...(until ? { retryAfter: Math.max(1, Math.ceil((until - now) / 1000)) } : {}) } },
    });
    const byIp = ip ? this.#recent(this.ips, ip, HOUR) : [];
    if (ip && byIp.length >= this.ipPerHour) return no(429, "too_many_attempts", byIp[0] + HOUR);
    const sent = this.#recent(this.targets, target, DAY);
    if (sent.length && now - sent.at(-1) < COOLDOWN_MS) return no(429, "too_soon", sent.at(-1) + COOLDOWN_MS);
    if (sent.length >= TARGET_PER_DAY) return no(429, "too_many_codes", sent[0] + DAY);
    this.sms = this.sms.filter((at) => at > now - DAY);
    if (sms && this.sms.length >= this.smsDailyCap) return no(503, "sms_limit");
    if (ip) this.ips.set(ip, [...byIp, now]);
    this.targets.set(target, [...sent, now]);
    if (sms) this.sms.push(now);
    const drop = (list) => {
      const i = list?.lastIndexOf(now) ?? -1;
      if (i >= 0) list.splice(i, 1);
    };
    return {
      release: () => {
        drop(this.targets.get(target));
        if (sms) drop(this.sms);
      },
    };
  }

  /** A new code under [key], replacing any older one: { code, discard() }. */
  issue(key) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const salt = randomBytes(16);
    const record = { salt, hash: hashCode(salt, code), expires: this.now() + CODE_TTL_MS, tries: 0 };
    this.codes.set(key, record);
    return {
      code,
      discard: () => {
        if (this.codes.get(key) === record) this.codes.delete(key);
      },
    };
  }

  /** "ok" (the code is used up, unless [keep]), "wrong", "locked" (that was the last try) or "expired". */
  check(key, input, { keep = false } = {}) {
    const c = this.codes.get(key);
    if (!c || c.expires <= this.now()) {
      this.codes.delete(key);
      return "expired";
    }
    const got = hashCode(c.salt, asciiDigits(input).trim().slice(0, 20));
    if (timingSafeEqual(got, c.hash)) {
      if (!keep) this.codes.delete(key);
      return "ok";
    }
    if (++c.tries < MAX_TRIES) return "wrong";
    this.codes.delete(key);
    return "locked";
  }
}

/**
 * Talks to the relay. sms() and mail() answer "sent", "unknown" (may have
 * been sent: the code stays good, nothing is retried) or "failed".
 */
export class NotifyClient {
  constructor({ url, key = "", ca = null, timeoutMs = 30_000, log = console }) {
    Object.assign(this, { url: String(url || "").replace(/\/+$/, ""), key, ca, timeoutMs, log });
  }

  static fromEnv(env = process.env, log = console) {
    let ca = null;
    if (env.NOTIFY_CA) {
      try {
        ca = readFileSync(env.NOTIFY_CA);
      } catch (e) {
        log.error(`[verify] NOTIFY_CA unreadable: ${e.code || e.message}`);
      }
    }
    return new NotifyClient({ url: env.NOTIFY_URL, key: env.NOTIFY_KEY || "", ca, log });
  }

  #call(method, path, body) {
    return new Promise((resolve, reject) => {
      const url = new URL(this.url + path);
      const secure = url.protocol === "https:";
      const data = body ? JSON.stringify(body) : null;
      let connected = false;
      const req = (secure ? https : http).request(
        url,
        {
          method,
          headers: {
            "X-MP-Notify-Key": this.key,
            ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
          },
          // A new connection each time: idle links abroad die silently.
          agent: false,
          ...(secure && this.ca ? { ca: this.ca, servername: "mp-iran-api" } : {}),
          signal: AbortSignal.timeout(this.timeoutMs),
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("error", fail);
          res.on("end", () => {
            let json = null;
            try {
              json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
              // not the relay's answer
            }
            resolve({ status: res.statusCode, json });
          });
        },
      );
      const fail = (e) => reject(Object.assign(new Error(e.code || e.name || "failed"), { maybeSent: connected }));
      req.on("socket", (s) => s.once(secure ? "secureConnect" : "connect", () => (connected = true)));
      req.on("error", fail);
      req.end(data);
    });
  }

  async #send(path, body) {
    try {
      const { status, json } = await this.#call("POST", path, body);
      if (status === 200 && json?.ok) return "sent";
      if (status === 200 && json?.status === "unknown") return "unknown";
      this.log.error(`[verify] relay ${path}: HTTP ${status} ${String(json?.status || json?.error || "").slice(0, 60)}`);
      return "failed";
    } catch (e) {
      this.log.error(`[verify] relay ${path}: ${e.message}`);
      return e.maybeSent ? "unknown" : "failed";
    }
  }

  sms(mobile, code) {
    return this.#send("/sms", { mobile, code });
  }

  mail(message) {
    return this.#send("/mail", message);
  }

  async credit() {
    const { status, json } = await this.#call("GET", "/sms/credit");
    return status === 200 && typeof json?.credit === "number" ? json.credit : null;
  }
}

const codeMail = (to, code) => ({
  to,
  subject: `MiniPlayer code: ${code}`,
  text: [
    `کد تأیید مینی‌پلیر: ${code}`,
    "این کد تا ۱۰ دقیقه معتبر است. اگر شما آن را نخواسته‌اید، این ایمیل را نادیده بگیرید.",
    "",
    `Your MiniPlayer code: ${code}`,
    "It works for 10 minutes. If you didn't ask for it, ignore this email.",
    "",
  ].join("\n"),
  html: codeMailHtml(code),
});

/** To the account's earlier address, so a change nobody asked for is noticed. */
const changedMail = (to, field) => ({
  to,
  subject: `MiniPlayer: your ${field} was changed`,
  text: [
    `${field === "email" ? "ایمیل" : "شماره تلفن"} حساب مینی‌پلیر شما تغییر کرد.`,
    "اگر کار شما نبوده، رمز عبور را عوض کنید و از همه دستگاه‌ها خارج شوید.",
    "",
    `Your MiniPlayer ${field} was changed.`,
    "If it wasn't you, change your password and sign out of all devices.",
    "",
  ].join("\n"),
  html: changedMailHtml(field),
});

const reply = (status, body) => ({ status, body });
const fail = (status, error) => reply(status, { error });
const SENT = () => reply(200, { sent: true });

/** The /account/{phone,email,sms,reset}/* routes: each answers { status, body }. */
export class VerifyService {
  /**
   * [safety] AccountSafety (tokens, wrong-code limit, sign-out everywhere);
   * [alert](text) tells the admin, resolving false when it couldn't;
   * [codeLimiter] counts tries per invite code.
   */
  constructor({ accounts, invites, signups, safety, isBlocked, notify, sms = false, email = false, smsDailyCap = 100, ipPerHour = IP_PER_HOUR, codeLimiter = null, creditAlert = 20_000, alert = null, log = console, now = Date.now }) {
    Object.assign(this, { accounts, invites, signups, safety, isBlocked, notify, sms, email, creditAlert, alert, log, now, codeLimiter });
    this.codes = new CodeStore({ now, smsDailyCap, ipPerHour });
    this.creditCheckedAt = -Infinity;
    this.creditAlertedAt = -Infinity;
    this.background = new Set();
  }

  static fromEnv(deps, env = process.env) {
    const on = (flag) => Boolean(env.NOTIFY_URL) && env[flag] === "1";
    const num = (v, d) => (v != null && v !== "" && Number(v) >= 0 ? Number(v) : d);
    return new VerifyService({
      ...deps,
      notify: NotifyClient.fromEnv(env, deps.log),
      sms: on("SMS_ENABLED"),
      email: on("EMAIL_ENABLED"),
      smsDailyCap: num(env.SMS_DAILY_CAP, 100),
      creditAlert: num(env.SMS_CREDIT_ALERT, 20_000),
    });
  }

  /** For GET /invite/status. */
  features() {
    return { sms: this.sms, email: this.email };
  }

  #later(promise) {
    const p = promise.catch((e) => this.log.error(`[verify] ${e.message}`)).finally(() => this.background.delete(p));
    this.background.add(p);
  }

  /** Waits for sends and credit checks started in the background. */
  async idle() {
    while (this.background.size) await Promise.all([...this.background]);
  }

  async #checkCredit() {
    if (!this.alert || this.now() - this.creditCheckedAt < HOUR) return;
    this.creditCheckedAt = this.now();
    const credit = await this.notify.credit();
    if (credit == null || credit >= this.creditAlert || this.now() - this.creditAlertedAt < DAY) return;
    this.creditAlertedAt = this.now();
    if ((await this.alert(`SMS credit is low: ${credit} rial left (amootSMS).`)) === false) this.creditAlertedAt = -Infinity;
  }

  /** Makes a code under [key] and sends it; false when it surely wasn't sent. */
  async #deliver(channel, to, key, reservation) {
    const { code, discard } = this.codes.issue(key);
    const result = channel === "sms" ? await this.notify.sms(to, code) : await this.notify.mail(codeMail(to, code));
    if (channel === "sms") this.#later(this.#checkCredit());
    this.log.log(`[verify] ${channel} to ${channel === "sms" ? maskPhone(to) : maskEmail(to)}: ${result}`);
    if (result !== "failed") return true;
    discard();
    reservation.release();
    return false;
  }

  async #start(channel, to, key, ip) {
    const r = this.codes.reserve({ target: `${channel}:${to}`, ip, sms: channel === "sms" });
    if (r.refused) return r.refused;
    return (await this.#deliver(channel, to, key, r)) ? SENT() : fail(502, "send_failed");
  }

  /** null when [code] is right (and then used up, unless [keep]). */
  #wrong(key, code, { keep = false } = {}) {
    const r = this.codes.check(key, code, { keep });
    if (r === "ok") return null;
    if (r === "wrong") return fail(400, "wrong_code");
    return r === "locked" ? fail(429, "too_many_tries") : fail(400, "code_expired");
  }

  async route(sub, { body = {}, uid = null, session = null, ip = "", guesses = null }) {
    body ||= {};
    if (sub.startsWith("phone/") || sub.startsWith("sms/")) {
      if (!this.sms) return fail(503, "sms_off");
    } else if (sub.startsWith("email/") || sub.startsWith("mail/")) {
      if (!this.email) return fail(503, "email_off");
    } else if (!this.sms && !this.email) return fail(503, "sms_off");

    if (sub === "reset/start") return this.#resetStart(body, ip);
    if (sub === "reset/finish") return this.#resetFinish(body);

    const channel = sub.startsWith("email/") || sub.startsWith("mail/") ? "email" : "sms";
    const to = channel === "email" ? normalizeEmail(body.email) : normalizePhone(body.phone);
    if (!to) return fail(400, channel === "email" ? "bad_email" : "bad_phone");

    if (sub === "sms/start") return this.#start("sms", to, `signin:${to}`, ip);
    if (sub === "sms/verify") return this.#signInVerify("phone", to, body, uid, guesses);
    // Sign-in by a code sent to the email.
    if (sub === "mail/start") return this.#start("email", to, `signin:${to}`, ip);
    if (sub === "mail/verify") return this.#signInVerify("email", to, body, uid, guesses);

    // Linking to the signed-in account.
    if (!uid) return fail(400, "no_user");
    if (!this.accounts.usernameOf(uid)) return fail(403, "no_account");
    // Both steps, and before the code is looked at (a wrong password keeps it).
    const refusal = this.safety.confirm(session?.uid === uid ? session : { uid }, body);
    if (refusal) return refusal;
    const key = `link:${uid}:${to}`;
    if (sub.endsWith("/start")) return this.#start(channel, to, key, ip);
    const wrong = this.#wrong(key, body.code);
    if (wrong) return wrong;
    const field = channel === "email" ? "email" : "phone";
    const before = this.accounts.profile(this.accounts.usernameOf(uid));
    try {
      if (field === "email") this.accounts.setEmail(uid, to);
      else this.accounts.setPhone(uid, to);
    } catch (e) {
      return fail(e.message.endsWith("_taken") ? 409 : 400, e.message);
    }
    if (this.email && before.email && before[field] !== to) {
      // Not awaited, and a failure changes nothing.
      this.#later(this.notify.mail(changedMail(before.email, field)));
    }
    return reply(200, { ok: true, [field]: to });
  }

  /** A sign-in code for [to] (a phone or an email) was entered. */
  #signInVerify(field, to, body, holderUid, guesses) {
    const key = `signin:${to}`;
    // Looked at first and used up last: a mistyped invite code must not cost
    // the code that was sent.
    const wrong = this.#wrong(key, body.code, { keep: true });
    if (wrong) return wrong;
    const byEmail = field === "email";
    let uid = null;
    if (!(byEmail ? this.accounts.findForEmail(to) : this.accounts.findByPhone(to))) {
      const mode = this.invites.registrationMode();
      if (mode === "disabled") return fail(403, "registration_disabled");
      // Invited people (this device's invite, or a code sent along) get in now.
      if (heldInvite(this.invites, this.accounts, holderUid) && !this.isBlocked(holderUid)) uid = holderUid;
      else if (mode === "open") uid = randomBytes(6).toString("hex");
      else if (body.inviteCode) {
        const inviteCode = String(body.inviteCode);
        const refused = inviteRefusal(this.invites, this.accounts, inviteCode, { holderUid, codeLimiter: this.codeLimiter, guesses, device: body.device });
        if (refused) return fail(refusalStatus(refused), refused);
        uid = takeInvite(this.invites, inviteCode, { holderUid, device: body.device });
        if (!uid) return fail(403, "invalid_code");
      } else if (mode === "approval") {
        const { error, token } = byEmail ? this.signups.requestEmail(to) : this.signups.requestPhone(to);
        if (error) return fail(429, error);
        this.#wrong(key, body.code);
        return reply(202, { pending: true, request: token, [field]: to });
      } else return fail(403, "invite_required");
    }
    this.#wrong(key, body.code);
    const r = byEmail
      ? this.accounts.loginOrRegisterEmail({ email: to, uid })
      : this.accounts.loginOrRegisterPhone({ phone: to, uid });
    if (r.created) {
      this.signups?.settle(`${field}:${to}`); // no longer waiting
      this.invites.member({ uid: r.uid, name: r.username, source: field });
    }
    if (this.isBlocked(r.uid)) return fail(403, "blocked");
    const token = this.safety.issue(r.uid);
    this.safety.noteGoogleLogin(token); // a fresh proof of who this is
    const name = this.invites.list().find((e) => e.uid === r.uid)?.name || r.username;
    return reply(200, {
      token,
      name,
      username: r.username,
      uid: r.uid,
      created: r.created,
      ...(r.recoveryCode ? { recoveryCode: r.recoveryCode } : {}),
    });
  }

  /** A reset "login": username, verified email or phone -> the account, if any, and the key codes go under. */
  #resolve(input) {
    // "@ali" is the name ali here too, as when signing in.
    const raw = String(input ?? "").trim().slice(0, 254).replace(/^@+(?=[^@]*$)/, "");
    const phone = normalizePhone(raw);
    const login = phone || raw.toLowerCase();
    let account = raw.includes("@") ? (this.accounts.findByEmail(login) || this.accounts.findForEmail(login)) : phone ? this.accounts.findByPhone(phone) : null;
    if (!account && !raw.includes("@")) {
      const profile = this.accounts.profile(raw);
      if (profile) account = { ...profile, username: raw.toLowerCase() };
    }
    return { login, account, key: account?.username || login };
  }

  #resetStart(body, ip) {
    const { login, account, key } = this.#resolve(body.login);
    if (!login) return fail(400, "bad_login");
    // Limited by what was typed, known or not, so the answers don't differ.
    const r = this.codes.reserve({ target: `reset:${login}`, ip });
    if (r.refused) return r.refused;
    const channel = account?.email && this.email ? "email" : account?.phone && this.sms ? "sms" : null;
    if (channel) {
      const to = channel === "email" ? account.email : account.phone;
      const send = this.codes.reserve({ target: `${channel}:${to}`, sms: channel === "sms" });
      // Not awaited: how long the answer takes must not say the account exists.
      if (!send.refused) this.#later(this.#deliver(channel, to, `reset:${key}`, send));
    }
    return SENT();
  }

  #resetFinish(body) {
    const pw = body.newPassword;
    if (typeof pw !== "string" || pw.length < 8 || pw.length > 200) return fail(400, "bad_password");
    const { login, account, key } = this.#resolve(body.login);
    if (!login) return fail(400, "bad_login");
    const tried = this.safety.attempt(key, () =>
      this.codes.check(`reset:${key}`, body.code) === "ok" && account ? account.uid : null,
    );
    if (tried.status) return reply(tried.status, tried.body);
    // One answer for wrong, expired and unknown.
    if (!tried.uid) return fail(400, "wrong_code");
    this.accounts.resetPassword({ uid: tried.uid, newPassword: pw });
    this.safety.signOutEverywhere(tried.uid);
    if (this.isBlocked(tried.uid)) return fail(403, "blocked");
    return reply(200, { token: this.safety.issue(tried.uid), username: account.username, uid: tried.uid });
  }
}
