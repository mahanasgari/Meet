// Invite codes for MiniPlayer: each friend redeems a code and gets a
// personal token. Tokens are signed with the shared MUSIC_API_TOKEN, so any
// server (home or worker) can check them without a database; blocked users
// are listed in a small file the workers fetch from the home server.
//
// User-created invites are single-use (maxRedeems: 1) with a per-uid quota.
// Admin/Telegram invites stay unlimited (maxRedeems: null) for legacy devices.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WIDE_TIMES, wideKey } from "./client_ip.js";
import { googleClientIds } from "./google_auth.js";

const sign = (secret, body) =>
  createHmac("sha256", secret).update(body).digest("base64url").slice(0, 32);

/** Personal token for [uid]: "u1.<uid>.<signature>". */
export function makeUserToken(secret, uid) {
  const body = `u1.${uid}`;
  return `${body}.${sign(secret, body)}`;
}

/** The uid inside a valid token, or null (wrong format or signature). */
export function verifyUserToken(secret, token) {
  const m = /^u1\.([a-f0-9]{12})\.([A-Za-z0-9_-]{32})$/.exec(String(token || ""));
  if (!m || !secret) return null;
  const want = Buffer.from(sign(secret, `u1.${m[1]}`));
  const got = Buffer.from(m[2]);
  return want.length === got.length && timingSafeEqual(want, got) ? m[1] : null;
}

// No 0/O/1/I/L: codes get read out loud and typed by hand.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const MODES = new Set(["invite_only", "open", "approval", "disabled"]);

export function newCode() {
  let s = "";
  for (const b of randomBytes(8)) s += ALPHABET[b % ALPHABET.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** "k7p2 qx9m" / "K7P2QX9M" → "K7P2-QX9M". */
export function normalizeCode(c) {
  const s = String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : s;
}

export class InviteStore {
  /** [backend] (shared_docs): invites kept in the synced store, shared by every server. */
  constructor(dir, { backend = null } = {}) {
    this.dir = dir;
    this.file = join(dir, "invites.json");
    this.data = { invites: {}, settings: {}, quotas: {}, removed: [] };
    try {
      this.data = JSON.parse(readFileSync(this.file, "utf8"));
      this.data.invites ||= {};
      this.data.settings ||= {};
      this.data.quotas ||= {};
      this.data.removed ||= [];
    } catch {
      // first run
    }
    this.useBackend(backend);
  }

  /** Switches to the synced store (its records win over the old file's). */
  useBackend(backend) {
    this.backend = backend;
    if (!backend) return;
    this.data.invites = backend.load();
    backend.onChange(() => (this.data.invites = backend.load()));
  }

  save() {
    this.backend?.save(this.data.invites);
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    renameSync(tmp, this.file);
  }

  registrationMode() {
    const m = this.data.settings?.registrationMode;
    return MODES.has(m) ? m : "invite_only";
  }

  setRegistrationMode(mode) {
    if (!MODES.has(mode)) throw new Error("bad_mode");
    (this.data.settings ||= {}).registrationMode = mode;
    this.save();
    return mode;
  }

  defaultQuota() {
    const n = Number(this.data.settings?.defaultInviteQuota);
    return Number.isFinite(n) && n >= 0 ? Math.min(50, Math.floor(n)) : 3;
  }

  setDefaultQuota(n) {
    const v = Math.min(50, Math.max(0, Math.floor(Number(n))));
    if (!Number.isFinite(v)) throw new Error("bad_quota");
    (this.data.settings ||= {}).defaultInviteQuota = v;
    this.save();
    return v;
  }

  quotaOf(uid) {
    const o = this.data.quotas?.[uid];
    return o != null ? o : this.defaultQuota();
  }

  setQuota(uid, n) {
    const v = Math.min(50, Math.max(0, Math.floor(Number(n))));
    if (!uid || !Number.isFinite(v)) throw new Error("bad_quota");
    (this.data.quotas ||= {})[uid] = v;
    this.save();
    return v;
  }

  /** Invites this uid has created (pending or used), not revoked. */
  listByCreator(uid) {
    return Object.entries(this.data.invites)
      .filter(([, e]) => e.createdBy === uid)
      .map(([code, e]) => ({ code, ...e }));
  }

  remainingQuota(uid) {
    return Math.max(0, this.quotaOf(uid) - this.listByCreator(uid).length);
  }

  status() {
    return {
      mode: this.registrationMode(),
      defaultInviteQuota: this.defaultQuota(),
      google: googleClientIds().length > 0,
    };
  }

  /**
   * Create an invite. Admin/Telegram: omit createdBy → unlimited redeems.
   * User invites: pass createdBy → single-use, counts against quota.
   */
  create(name, { createdBy = null, maxRedeems = undefined } = {}) {
    let code;
    do code = newCode();
    while (this.data.invites[code]);
    const unlimited = createdBy == null && maxRedeems === undefined;
    const entry = {
      name: String(name || "Friend").slice(0, 60),
      uid: randomBytes(6).toString("hex"),
      created: new Date().toISOString(),
      redeemed: 0,
      disabled: false,
      maxRedeems: unlimited ? null : maxRedeems === undefined ? 1 : maxRedeems,
      createdBy: createdBy || null,
    };
    this.data.invites[code] = entry;
    this.save();
    return { code, ...entry };
  }

  /**
   * An existing user who came in another way (Google sign-up approved by the
   * admin): an entry with a code nobody can redeem, so they show in the
   * Users list and can be blocked or removed like everyone else.
   */
  member({ uid, name, email = null, source = "google", launch = null, now = Date.now() }) {
    this.namePlace(uid, name);
    const found = Object.entries(this.data.invites).find(([, e]) => e.uid === uid);
    if (found) return { code: found[0], ...found[1] };
    let code;
    do code = newCode();
    while (this.data.invites[code]);
    const entry = {
      name: String(name || email || "Friend").slice(0, 60),
      uid,
      created: new Date(now).toISOString(),
      redeemed: 1,
      disabled: false,
      maxRedeems: 0, // never redeemable
      createdBy: null,
      source,
      ...(email ? { email: String(email).slice(0, 200) } : {}),
      ...(launch ? { launch, unnamed: true } : {}), // a place on a launch code (launch_codes.js)
    };
    this.data.invites[code] = entry;
    this.save();
    return { code, ...entry };
  }

  /** A launch-code place got its account: the Users list shows [name] now. */
  namePlace(uid, name) {
    const e = Object.values(this.data.invites).find((x) => x.uid === uid && x.unnamed);
    if (!e || !name) return;
    e.name = String(name).slice(0, 60);
    delete e.unnamed;
    this.save();
  }

  /** User creates a single-use invite if quota allows. */
  createForUser(uid, name) {
    if (this.registrationMode() === "disabled") throw new Error("registration_disabled");
    if (!uid) throw new Error("no_user");
    if (this.remainingQuota(uid) <= 0) throw new Error("quota_exhausted");
    return this.create(name || "Friend", { createdBy: uid, maxRedeems: 1 });
  }

  /**
   * Redeem [code]. Returns the entry, or null if missing / exhausted.
   * Disabled invites: returns the entry without counting (callers check .disabled).
   * Single-use: refused once redeemed >= maxRedeems (atomic in-process).
   */
  /** The entry for [code] without counting a redeem, or null. */
  peek(code) {
    return this.data.invites[normalizeCode(code)] || null;
  }

  redeem(code) {
    if (this.registrationMode() === "disabled") return null;
    const key = normalizeCode(code);
    const entry = this.data.invites[key];
    if (!entry) return null;
    if (entry.disabled) return entry;
    const max = entry.maxRedeems;
    if (max != null && (entry.redeemed || 0) >= max) return null;
    entry.redeemed = (entry.redeemed || 0) + 1;
    entry.lastRedeemed = new Date().toISOString();
    this.save();
    return entry;
  }

  /** Revoke an unused invite (creator only). Frees quota. */
  revokeByCreator(code, uid) {
    const key = normalizeCode(code);
    const entry = this.data.invites[key];
    if (!entry || entry.createdBy !== uid) return null;
    if ((entry.redeemed || 0) > 0) throw new Error("already_used");
    delete this.data.invites[key];
    this.save();
    return entry;
  }

  /** Block or unblock by code or uid; returns the entry or null. */
  setDisabled(codeOrUid, disabled) {
    const key = normalizeCode(codeOrUid);
    const entry =
      this.data.invites[key] ||
      Object.values(this.data.invites).find((e) => e.uid === codeOrUid);
    if (!entry) return null;
    entry.disabled = Boolean(disabled);
    this.save();
    return entry;
  }

  /** Remove an invite for good (by code or uid); its token stops working. */
  remove(codeOrUid) {
    const key = normalizeCode(codeOrUid);
    const code = this.data.invites[key]
      ? key
      : Object.keys(this.data.invites).find((c) => this.data.invites[c].uid === codeOrUid);
    if (!code) return null;
    const entry = this.data.invites[code];
    delete this.data.invites[code];
    // Keep its uid blocked so a token already handed out can't come back.
    (this.data.removed ||= []).push(entry.uid);
    this.save();
    return entry;
  }

  /**
   * A deleted account: its entries (remove() keeps the uid blocked), the
   * invites it made that nobody used, and its quota. The uid is blocked even
   * without an entry (open registration).
   */
  purge(uid) {
    while (Object.values(this.data.invites).some((e) => e.uid === uid)) this.remove(uid);
    for (const [code, e] of Object.entries(this.data.invites)) {
      if (e.createdBy === uid && !(e.redeemed > 0)) delete this.data.invites[code];
    }
    delete this.data.quotas?.[uid];
    if (!(this.data.removed ||= []).includes(uid)) this.data.removed.push(uid);
    this.save();
  }

  list() {
    return Object.entries(this.data.invites).map(([code, e]) => ({ code, ...e }));
  }

  disabledUids() {
    return [
      ...Object.values(this.data.invites)
        .filter((e) => e.disabled)
        .map((e) => e.uid),
      ...(this.data.removed || []),
    ];
  }
}

/** Fixed-window counter: at most [limit] hits per [windowMs] per key. */
export class RateLimiter {
  constructor(limit, windowMs) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.hits = new Map();
  }

  /** Hits in the current window. Counts nothing. */
  count(key, now = Date.now()) {
    const w = this.hits.get(key);
    return w && now - w.start < this.windowMs ? w.count : 0;
  }

  /** At the limit already? Counts nothing. */
  full(key, now = Date.now()) {
    const wide = wideKey(key);
    return this.count(key, now) >= this.limit || Boolean(wide && this.count(wide, now) >= this.limit * WIDE_TIMES);
  }

  hit(key, now = Date.now(), limit = this.limit) {
    let w = this.hits.get(key);
    if (!w || now - w.start >= this.windowMs) {
      w = { start: now, count: 0 };
      this.hits.set(key, w);
    }
    w.count++;
    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits) {
        if (now - v.start >= this.windowMs) this.hits.delete(k);
      }
    }
    if (w.count > limit) return false;
    const wide = wideKey(key); // an IPv6 address: its /48 has a limit too
    return !wide || this.hit(wide, now, this.limit * WIDE_TIMES);
  }
}

/** Requests per user per day (last 30 days), saved now and then. */
export class Usage {
  constructor(dir) {
    this.file = join(dir, "usage.json");
    this.dir = dir;
    this.data = {};
    this.dirty = false;
    try {
      this.data = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      // first run
    }
  }

  /**
   * One request from [uid]. Also per day: by kind (first part of the path:
   * audio, thumb, lyrics, search…) and by UTC hour, so the dashboard can
   * show what an app is doing and when (a phone warned that the app used too
   * much battery, 2026-12-08: 30 requests a minute, nothing to say which).
   */
  touch(uid, now = new Date(), path = "") {
    const day = now.toISOString().slice(0, 10);
    const u = (this.data[uid] ||= { days: {}, lastSeen: null });
    u.days[day] = (u.days[day] || 0) + 1;
    u.lastSeen = now.toISOString();
    const m = /^\/(?:extractor\/)?([a-z][a-z0-9_-]{0,23})/.exec(String(path));
    const kind = m ? m[1] : "other";
    const k = ((u.kinds ||= {})[day] ||= {});
    k[kind] = (k[kind] || 0) + 1;
    const h = ((u.hours ||= {})[day] ||= new Array(24).fill(0));
    h[now.getUTCHours()]++;
    this.dirty = true;
  }

  save() {
    if (!this.dirty) return;
    const cutoff = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
    for (const u of Object.values(this.data)) {
      for (const d of Object.keys(u.days)) if (d < cutoff) delete u.days[d];
      for (const d of Object.keys(u.kinds || {})) if (d < cutoff) delete u.kinds[d];
      for (const d of Object.keys(u.hours || {})) if (d < cutoff) delete u.hours[d];
    }
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data));
    renameSync(tmp, this.file);
    this.dirty = false;
  }

  summary(uid) {
    const u = this.data[uid];
    if (!u) return { today: 0, last7: 0, lastSeen: null };
    const today = new Date().toISOString().slice(0, 10);
    let last7 = 0;
    for (let i = 0; i < 7; i++) {
      const d = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10);
      last7 += u.days[d] || 0;
    }
    return { today: u.days[today] || 0, last7, lastSeen: u.lastSeen };
  }
}

// --- What the inviter sees of their invites, and the reward for later.

const ACTIVE_MS = 7 * 86_400_000;

/** "K7P2-QX9M" → "K7P2QX9M" (the form in links: /i/<code>). */
export const linkCode = (code) => normalizeCode(code).replace(/-/g, "");

/**
 * The inviter's invites with how far each friend got: "sent" (nobody used
 * it yet), "joined" (used; [friend] is their username once they made an
 * account) or "active" (used the app in the last 7 days). Newest first.
 * [usernameOf](uid) and [lastSeen](uid) (ISO or null) come from the server.
 */
export function describeInvites(entries, { usernameOf = () => null, lastSeen = () => null, base = "", now = Date.now() } = {}) {
  return entries
    .map((e) => {
      const used = (e.redeemed || 0) > 0;
      const seen = used ? Date.parse(lastSeen(e.uid) || "") : NaN;
      const status = !used ? "sent" : Number.isFinite(seen) && now - seen < ACTIVE_MS ? "active" : "joined";
      return {
        code: e.code,
        name: e.name,
        created: e.created,
        redeemed: e.redeemed || 0,
        status,
        friend: used ? usernameOf(e.uid) || null : null,
        joinedAt: used ? e.lastRedeemed || null : null,
        ...(base ? { link: `${base}/i/${linkCode(e.code)}` } : {}),
      };
    })
    .sort((a, b) => String(b.created).localeCompare(String(a.created)));
}

/**
 * The reward for inviting (planned: a week of Plus for each invited friend
 * who stays active). [on] false: shown as "coming soon", nothing is given.
 * Nothing here changes a plan.
 */
export function inviteReward(described, { on = false, daysPerFriend = 7 } = {}) {
  const active = described.filter((d) => d.status === "active").length;
  return { on: Boolean(on), daysPerFriend, activeFriends: active, earnedDays: on ? active * daysPerFriend : 0 };
}

const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** What the page of a launch code that can't be used says, by LaunchCodes.refusal. */
const LAUNCH_CLOSED = {
  code_full: ["This invite code is full", "Everyone it was for has joined."],
  code_ended: ["This invite code has ended", "Ask for a new one."],
  code_paused: ["This invite code is paused", "Try again later."],
};

/**
 * The page an invite link (/i/<code>) opens: who invited them, the code, and
 * a button into the app. [who] null: the code is unknown or used up.
 * [launch] is for a shared launch code: "open", or why it can't be used
 * (LaunchCodes.refusal). That page never says who or how many joined.
 */
export function renderInvitePage(who, { base, code, launch = null }) {
  const c = escHtml(normalizeCode(code));
  const plain = escHtml(linkCode(code));
  const inviter = who ? escHtml(who.name || who.username || "A friend") : "";
  const open = Boolean(who) || launch === "open";
  const [closedTitle, closedText] = LAUNCH_CLOSED[launch] || ["This invite no longer works", "Ask your friend for a new one."];
  const title = who ? `${inviter} invited you to MiniPlayer` : open ? "You're invited to MiniPlayer" : closedTitle;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${title}</title>
<meta property="og:title" content="${title}">
<meta property="og:description" content="${open ? "Music, lyrics and your library on every device. Your invite code is inside." : closedText}">
<meta property="og:url" content="${escHtml(base)}/i/${plain}">
<meta name="robots" content="noindex"><meta name="theme-color" content="#0b0b0d">
<link rel="icon" href="/favicon.png">
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0b0d; color: #f4f4f6;
    font: 16px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Vazirmatn, Tahoma, sans-serif; text-align: center; }
  main { padding: 24px; max-width: 380px; }
  .mark { width: 76px; height: 76px; margin: 0 auto 18px; border-radius: 22px; background: #ff2d55; color: #fff;
    display: grid; place-items: center; font-size: 38px; }
  h1 { margin: 0 0 6px; font-size: 24px; line-height: 1.25; unicode-bidi: plaintext; overflow-wrap: anywhere; }
  p { margin: 0; color: #a0a0a8; }
  .code { margin: 22px auto 0; padding: 14px 18px; border-radius: 16px; background: #1c1c20; font-size: 26px;
    font-weight: 700; letter-spacing: 4px; color: #fff; user-select: all; }
  a.open { display: inline-block; margin: 22px 0 14px; padding: 13px 28px; border-radius: 999px; background: #ff2d55;
    color: #fff; text-decoration: none; font-weight: 600; }
  small { display: block; color: #74747c; margin-top: 8px; }
</style></head>
<body><main>
<div class="mark" aria-hidden="true">&#9835;</div>
${open ? `<h1>${title}</h1><p>Music, lyrics and your library on every device.</p>
<div class="code" aria-label="Invite code">${c}</div>
<small>Your invite code.${who ? " It works once." : ""}</small>
<a class="open" id="open" href="miniplayer://i/${plain}">Open MiniPlayer</a>
<p id="note">No app yet? <a href="/?i=${plain}" style="color:#ff6b88">Use it in the browser</a> and enter the code.</p>
<script>
  var open = document.getElementById('open'), ua = navigator.userAgent;
  if (/Android/i.test(ua)) open.href = 'intent://i/${plain}#Intent;scheme=miniplayer;package=com.miniplayer.mini_player;S.browser_fallback_url=' + encodeURIComponent(location.origin + '/?i=${plain}') + ';end';
  else if (/iPhone|iPad|iPod/.test(ua)) open.href = '/?i=${plain}';
</script>` : `<h1>${title}</h1><p>${closedText}</p>`}
</main></body></html>`;
}
