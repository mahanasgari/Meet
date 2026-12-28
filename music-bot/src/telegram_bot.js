// MiniPlayer admin bot on Telegram: sends monitor alerts to the admin's
// chats and answers a few commands (/status, /today, /users, ...). Private:
// a chat is only served after it was linked with a one-time code from the
// dashboard (Alerts → Connect Telegram). Runs on the home server only.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REJECT_REASONS } from "./pay_receipts.js";

export const escHtml = (s) =>
  String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

/**
 * [s] escaped, in at most [max] characters: cut between characters, so an
 * entity is never split (Telegram refuses the whole message then).
 */
export function escClip(s, max) {
  const text = String(s ?? "");
  const all = escHtml(text);
  if (all.length <= max) return all;
  let out = "";
  for (const ch of text) {
    const e = escHtml(ch);
    if (out.length + e.length > max - 1) break;
    out += e;
  }
  return `${out}…`;
}

/** "2h" / "30m" / "1d" → milliseconds, or null. */
export function parseDuration(s) {
  const m = /^(\d{1,4})\s*(m|min|h|d)?$/i.exec(String(s || "").trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] || "h").toLowerCase();
  return n * (unit === "d" ? 864e5 : unit === "h" ? 3600_000 : 60_000);
}

/** "/invite@miniplayer_robot Ali" → { cmd: "invite", arg: "Ali" }. */
export function parseCommand(text) {
  const m = /^\/([a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(String(text || "").trim());
  return m ? { cmd: m[1].toLowerCase(), arg: (m[2] || "").trim() } : null;
}

const TEHRAN_MS = 3.5 * 3600_000;

/** A sign-up request as a message. */
export function signupText(r) {
  const at = new Date(Date.parse(r.createdAt) + TEHRAN_MS).toISOString().slice(5, 16).replace("T", " ");
  const who = r.byPassword ? `👤 @${escHtml(r.username)}` : r.phone ? `📱 ${escHtml(r.phone)}` : r.byEmail ? `✉️ ${escHtml(r.email)}` : `${escHtml(r.name || "(no name)")}\n${escHtml(r.email || "(no email)")}`;
  const same = r.sameEmail?.length ? `\nThis address already has the account ${r.sameEmail.map((n) => `@${escHtml(n)}`).join(", ")}` : "";
  return `🙋 <b>Sign-up request</b>\n${who}${same}\n${at} (Tehran)`;
}

const signupButtons = (id) => ({
  reply_markup: {
    inline_keyboard: [[
      { text: "Approve", callback_data: `su:a:${id}` },
      { text: "Reject", callback_data: `su:r:${id}` },
    ]],
  },
});

const toman = (n) => `${Number(n || 0).toLocaleString("en-US")} T`;

const tehranTime = (iso) => new Date(Date.parse(iso) + TEHRAN_MS).toISOString().slice(5, 16).replace("T", " ");

/**
 * A card-to-card order (adminView of payments.js) as a message; also a
 * photo's caption, so it stays well under Telegram's 1024 characters.
 */
export function paymentText(o, what = "claim") {
  const again = o.receipt?.uploads > 1;
  const head = what === "paid" ? "💳 <b>Payment approved</b>" : `🧾 <b>Payment to check</b>${again ? " (new picture)" : ""}`;
  const c = o.claim || {};
  const lines = [
    head,
    `${escHtml(o.plan === "family" ? "Family" : "Plus")} · ${o.months} ${o.months === 1 ? "month" : "months"} · <b>${toman(o.amount)}</b>`,
    `@${escHtml(o.username || o.uid)}`,
  ];
  if (o.discount) lines.push(`Discount: ${escHtml(o.discount.kind)}${o.discount.code ? ` ${escHtml(o.discount.code)}` : ""}`);
  if (c.last4) lines.push(`Card …${escHtml(c.last4)}`);
  if (c.ref) lines.push(`Tracking no. ${escHtml(c.ref)}`);
  if (o.receipt && what !== "paid") lines.push(`Sent ${tehranTime(o.receipt.uploadedAt)} (Tehran)`);
  if (o.earlier && what !== "paid") {
    const e = o.earlier;
    const n = [e.paid && `${e.paid} paid`, e.rejected && `${e.rejected} rejected`, e.refunded && `${e.refunded} refunded`].filter(Boolean);
    lines.push(`Earlier orders: ${n.join(", ") || "none"}`);
  }
  for (const w of what === "paid" ? [] : o.warnings || []) {
    const first = w.orders[0];
    const where = first ? `: ${first.same ? "this order, rejected before" : `@${escHtml(first.username || "deleted account")}, ${escHtml(first.status)}`}${w.orders.length > 1 ? ` and ${w.orders.length - 1} more` : ""}` : "";
    lines.push(`⚠️ <b>${w.kind === "picture" ? "Same picture used before" : w.kind === "discount" ? "Its discount was already used up" : w.kind === "paid" ? "This person paid another order since. Same money?" : "Same tracking number used before"}</b>${where}`);
  }
  if (what === "paid" && o.paidBy) lines.push(`By ${escHtml(o.paidBy.startsWith("auto:") ? "auto-approve" : o.paidBy)}`);
  lines.push(`<code>${escHtml(o.id)}</code>`);
  return lines.join("\n");
}

/** Every button names the picture it is about: a newer one is never decided unseen. */
const payTail = (id, receipt) => (receipt ? `${id}:${receipt}` : id);

const paymentButtons = (id, receipt = null) => ({
  reply_markup: {
    inline_keyboard: [[
      { text: "Money arrived: approve", callback_data: `pay:a:${payTail(id, receipt)}` },
      { text: "Reject", callback_data: `pay:r:${payTail(id, receipt)}` },
    ]],
  },
});

/** A support message (support.js thread and message) for the admin. */
export function supportText(thread, m) {
  const where = thread.source === "bot" ? "support bot" : [m.platform, m.version].filter(Boolean).join(" ");
  const extras = [m.hasImage ? "screenshot" : null, m.hasLog ? "error log (on the dashboard)" : null].filter(Boolean);
  return [
    `🛟 <b>${escClip(thread.name || "Listener", 200)}</b>${thread.plan ? " · ⭐ Plus" : ""}${where ? ` · ${escHtml(where)}` : ""}`,
    escClip(m.text || "(no text)", 3200),
    ...(extras.length ? [`<i>Attached: ${extras.join(", ")}</i>`] : []),
    "<i>Reply to this message to answer.</i>",
  ].join("\n");
}

const supportButtons = (thread) => ({
  reply_markup: {
    inline_keyboard: [[
      { text: "Reply", callback_data: `sp:r:${thread.id}` },
      thread.blocked ? { text: "Unblock", callback_data: `sp:u:${thread.id}` } : { text: "Block", callback_data: `sp:b:${thread.id}` },
    ]],
  },
});

const REASONS = Object.entries(REJECT_REASONS);
/** Pressing Reject asks why first. */
const reasonButtons = (id, receipt = null) => ({
  reply_markup: {
    inline_keyboard: [
      ...REASONS.map(([, text], i) => [{ text, callback_data: `pay:${i}:${payTail(id, receipt)}` }]),
      [
        { text: "Write a reason", callback_data: `pay:w:${payTail(id, receipt)}` },
        { text: "Back", callback_data: `pay:b:${payTail(id, receipt)}` },
      ],
    ],
  },
});

const WHY = "Why is this payment rejected?";
const PAY_ERRORS = {
  already_paid: "Already approved",
  already_rejected: "Already rejected",
  cancelled: "The order was cancelled",
  refunded: "Already refunded",
  receipt_changed: "They sent a newer picture: use that message",
  no_account: "The account was deleted: send the money back",
  not_found: "Order not found",
};

/** Which scheduled reports are due at `nowMs` (Tehran = UTC+3:30, no DST). */
export function dueReports(nowMs, state = {}) {
  const t = new Date(nowMs + TEHRAN_MS);
  const tehranDate = t.toISOString().slice(0, 10);
  const h = t.getUTCHours();
  const fresh = state.lastDaily !== tehranDate;
  return {
    daily: fresh && h >= 9 && h < 12,
    weekly: state.lastWeekly !== tehranDate && t.getUTCDay() === 5 && h >= 20,
    tehranDate,
    // true when a daily is past its window and should just be marked done
    skipDaily: fresh && h >= 12,
  };
}

export class TelegramBot {
  /**
   * @param {object} o
   * @param {string} o.token
   * @param {string} o.dir  where telegram.json (linked chats, mute) lives
   * @param {string} o.dashboardUrl
   * @param {Record<string, (arg: string) => string | Promise<string>>} o.commands  reply HTML per command
   * @param {string[]} [o.chatIds]  chats linked from the environment
   */
  constructor({ token, dir, dashboardUrl, commands, chatIds = [], signups = null, payments = null }) {
    this.signups = signups; // a SignupStore (home server)
    this.payments = payments; // payments.js (home server)
    this.support = null; // support.js (home server)
    this.plan = null; // release_plan.js (home server)
    this.api = `https://api.telegram.org/bot${token}`;
    this.dir = dir;
    this.file = join(dir, "telegram.json");
    this.dashboardUrl = dashboardUrl;
    this.commands = commands;
    this.codes = new Map(); // one-time link codes → expiry
    this.state = { chats: [], muteUntil: 0, offset: 0 };
    try {
      Object.assign(this.state, JSON.parse(readFileSync(this.file, "utf8")));
    } catch {
      // first run
    }
    for (const id of chatIds) if (id && !this.state.chats.includes(String(id))) this.state.chats.push(String(id));
    this.username = null;
    this.reportFns = null;
  }

  /** Schedule daily/weekly digests; each is an async () => html. */
  startReports({ daily, weekly }) {
    this.reportFns = { daily, weekly };
    const tick = async () => {
      try {
        const due = dueReports(Date.now(), this.state);
        if (due.skipDaily) {
          this.state.lastDaily = due.tehranDate;
          this.save();
        }
        const enabled = this.state.reports !== false && this.linked;
        if (due.daily) {
          this.state.lastDaily = due.tehranDate;
          this.save();
          if (enabled) await this.broadcast(daily);
        }
        if (due.weekly) {
          this.state.lastWeekly = due.tehranDate;
          this.save();
          if (enabled) await this.broadcast(weekly);
        }
      } catch (e) {
        console.error("[telegram] report tick failed:", e.message);
      }
    };
    const timer = setInterval(tick, 60_000);
    timer.unref?.();
    return tick;
  }

  /** Build a report and send it to every linked chat (never throws). */
  async broadcast(fn) {
    let html;
    try {
      html = await fn();
    } catch (e) {
      console.error("[telegram] report failed:", e.message);
      return false;
    }
    const res = await Promise.allSettled(this.state.chats.map((c) => this.send(c, html)));
    return res.some((r) => r.status === "fulfilled");
  }

  save() {
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state));
    renameSync(tmp, this.file);
  }

  async call(method, body, timeoutMs = 20_000) {
    const r = await fetch(`${this.api}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error(j.description || `HTTP ${r.status}`);
    return j.result;
  }

  get linked() {
    return this.state.chats.length > 0;
  }

  /** A t.me link that connects whoever opens it (valid 10 minutes, once). */
  linkUrl() {
    const code = randomBytes(9).toString("base64url");
    this.codes.set(code, Date.now() + 10 * 60_000);
    return `https://t.me/${this.username || "miniplayer_robot"}?start=${code}`;
  }

  send(chatId, html, extra = {}) {
    return this.call("sendMessage", {
      chat_id: chatId,
      text: html.slice(0, 4000),
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...extra,
    });
  }

  /** Monitor alerts: to every linked chat unless muted. */
  async notify(text, { force = false } = {}) {
    if (!this.linked || (!force && Date.now() < this.state.muteUntil)) return false;
    const results = await Promise.allSettled(this.state.chats.map((c) => this.send(c, escClip(text, 4000), this.dashButton())));
    return results.some((r) => r.status === "fulfilled");
  }

  /** A new sign-up request, to every linked chat (muting is for alerts). */
  async notifySignup(request) {
    const results = await Promise.allSettled(
      this.state.chats.map((c) => this.send(c, signupText(request), signupButtons(request.id))),
    );
    return results.some((r) => r.status === "fulfilled");
  }

  /** A payment claim (with its picture and Approve / Reject) or an approved payment, to every linked chat. */
  async notifyPayment(order, what = "claim") {
    const extra = what === "claim" ? paymentButtons(order.id, order.receipt?.id) : this.dashButton();
    const pic = what === "claim" && order.receipt ? this.payments?.receiptPicture(order.receipt.id) : null;
    const results = await Promise.allSettled(
      this.state.chats.map(async (c) => {
        const text = paymentText(order, what);
        if (!pic) return this.send(c, text, extra);
        try {
          return await this.sendPicture(c, pic, text, extra);
        } catch (e) {
          console.error("[telegram] receipt picture not sent:", e.message);
          return this.send(c, `${text}\n<i>The picture is on the dashboard.</i>`, extra);
        }
      }),
    );
    return results.some((r) => r.status === "fulfilled");
  }

  /** A listener's support message, to every linked chat (never muted). */
  async notifySupport(thread, message) {
    const results = await Promise.allSettled(
      this.state.chats.map(async (c) => {
        const sent = await this.send(c, supportText(thread, message), supportButtons(thread));
        this.support?.linkTelegram(c, sent.message_id, thread.id);
        if (!message.hasImage) return;
        const img = this.support?.image(message.id);
        if (!img) return;
        const photo = await this.sendImage(c, img);
        this.support.linkTelegram(c, photo.message_id, thread.id);
      }),
    );
    return results.some((r) => r.status === "fulfilled");
  }

  async sendImage(chatId, { data, type }) {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("photo", new Blob([data], { type }), type === "image/png" ? "screenshot.png" : "screenshot.jpg");
    const r = await fetch(`${this.api}/sendPhoto`, { method: "POST", body: form, signal: AbortSignal.timeout(30_000) });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error(j.description || `HTTP ${r.status}`);
    return j.result;
  }

  /** Reply / Block pressed under a support message. */
  async #supportCallback(cq, chat, m) {
    const answer = (text) => this.call("answerCallbackQuery", { callback_query_id: cq.id, ...(text ? { text } : {}) });
    const thread = this.support.byId(m[2]);
    if (!thread) {
      await answer("Conversation not found");
      return;
    }
    if (m[1] === "r") {
      await answer().catch(() => undefined);
      const sent = await this.send(String(chat.id), `Your answer to <b>${escHtml(thread.name || "Listener")}</b>:`, {
        reply_markup: { force_reply: true },
      });
      this.support.linkTelegram(chat.id, sent.message_id, thread.id);
      return;
    }
    const now = this.support.setBlocked(thread.id, m[1] === "b");
    await answer(now.blocked ? "Blocked" : "Unblocked").catch(() => undefined);
    await this.call("editMessageReplyMarkup", { chat_id: chat.id, message_id: cq.message.message_id, ...supportButtons(now) });
  }

  /** A Telegram reply to a support message answers the listener. */
  async #supportReply(chat, msg, thread) {
    if (!msg.text) {
      await this.send(chat, "Only text reaches the listener. Nothing was sent.");
      return;
    }
    try {
      await this.support.reply(thread.id, msg.text);
    } catch (e) {
      await this.send(chat, e.code === "not_delivered" ? "Not delivered: the support bot couldn't reach them." : "Failed, try the dashboard.");
      return;
    }
    await this.send(chat, `✅ Sent to ${escHtml(thread.name || "the listener")}.`);
  }

  /** A picture with a caption; as a file when Telegram won't take it as a photo. */
  async sendPicture(chatId, { type, data }, caption, extra = {}) {
    const send = async (method, field) => {
      const form = new FormData();
      form.set("chat_id", String(chatId));
      form.set("caption", caption);
      form.set("parse_mode", "HTML");
      if (extra.reply_markup) form.set("reply_markup", JSON.stringify(extra.reply_markup));
      form.set(field, new Blob([data], { type }), `receipt.${type.split("/")[1].replace("jpeg", "jpg")}`);
      const r = await fetch(`${this.api}/${method}`, { method: "POST", body: form, signal: AbortSignal.timeout(60_000) });
      const j = await r.json().catch(() => ({}));
      if (!j.ok) throw Object.assign(new Error(j.description || `HTTP ${r.status}`), { refused: r.status === 400 });
      return j.result;
    };
    try {
      return await send("sendPhoto", "photo");
    } catch (e) {
      if (!e.refused) throw e;
      return send("sendDocument", "document");
    }
  }

  /** A button pressed under a payment. */
  async #paymentCallback(cq, chat, [, act, id, receipt = null]) {
    const answer = (text) => this.call("answerCallbackQuery", { callback_query_id: cq.id, ...(text ? { text } : {}) }).catch(() => undefined);
    const at = { chat_id: chat.id, message_id: cq.message.message_id };
    if (act === "r" || act === "b") {
      await answer();
      await this.call("editMessageReplyMarkup", { ...at, ...(act === "r" ? reasonButtons : paymentButtons)(id, receipt) });
      return;
    }
    if (act === "w") {
      await answer();
      await this.send(String(chat.id), `${WHY} Reply with the reason: the listener sees it.\n<code>${payTail(id, receipt)}</code>`, { reply_markup: { force_reply: true } });
      return;
    }
    const who = cq.from.first_name || cq.from.username || "admin";
    const actor = `telegram:${who}`;
    let o;
    try {
      o = act === "a" ? this.payments.approve(id, actor, { receipt }) : this.payments.reject(id, actor, REASONS[Number(act)]?.[0], { receipt });
    } catch (e) {
      await answer(PAY_ERRORS[e.code] || "Failed, try the dashboard");
      // Decided elsewhere: these buttons have nothing left to do.
      if (e.status === 409) await this.call("editMessageReplyMarkup", { ...at, reply_markup: { inline_keyboard: [] } }).catch(() => undefined);
      return;
    }
    const applied = act !== "a" || o.appliedAt !== null;
    await answer(act !== "a" ? "Rejected" : applied ? "Approved" : "Approved, but the plan isn't on yet: see the dashboard");
    const outcome = act !== "a" ? `⛔ Rejected by ${escHtml(who)}: ${REASONS[Number(act)][1]}` : `✅ Approved by ${escHtml(who)}${applied ? "" : "\n⚠️ The plan isn't on yet: see the dashboard"}`;
    const text = `${paymentText(o, "claim")}\n\n${outcome}`;
    const media = cq.message.photo || cq.message.document;
    await this.call(media ? "editMessageCaption" : "editMessageText", { ...at, [media ? "caption" : "text"]: text, parse_mode: "HTML" });
  }

  /** The admin's own words for a rejection, as a reply to the bot's question. True when it was one. */
  async #rejectReply(chat, msg) {
    const q = msg.reply_to_message;
    if (!this.payments || !q?.from?.is_bot || !String(q.text || "").startsWith(WHY)) return false;
    const m = /(o_[a-f0-9]{16})(?::(r_[a-f0-9]{16}))?/.exec(q.text);
    if (!m) return false;
    const who = msg.from?.first_name || msg.from?.username || "admin";
    try {
      const o = this.payments.reject(m[1], `telegram:${who}`, msg.text, { receipt: m[2] || null });
      await this.send(chat, `⛔ Rejected: @${escHtml(o.username || o.uid)}, ${toman(o.amount)}\n${escHtml(o.reason)}`);
    } catch (e) {
      await this.send(chat, e.code === "need_reason" ? "Write the reason as text. Nothing was changed." : PAY_ERRORS[e.code] || "Failed, try the dashboard");
    }
    return true;
  }

  /** Approve / Reject pressed under a sign-up request or a payment. */
  async handleCallback(cq) {
    const chat = cq?.message?.chat;
    // Only the linked admin, pressing in their own private chat.
    if (chat?.type !== "private" || !this.state.chats.includes(String(chat.id)) || String(cq.from?.id) !== String(chat.id)) return;
    if (this.plan && /^pl:[a-z]{1,2}(:[a-z0-9_.]{1,24}(:[0-9.-]{1,10})?)?$/.test(String(cq.data || ""))) {
      await this.plan.press(this, cq);
      return;
    }
    const sp = /^sp:([rbu]):(\d{1,12})$/.exec(String(cq.data || ""));
    if (sp) {
      if (this.support) await this.#supportCallback(cq, chat, sp);
      return;
    }
    const pm = /^pay:([arwb0-9]):(o_[a-f0-9]{16})(?::(r_[a-f0-9]{16}))?$/.exec(String(cq.data || ""));
    if (pm) {
      if (this.payments) await this.#paymentCallback(cq, chat, pm);
      return;
    }
    const m = /^su:([ar]):([A-Za-z0-9]{1,32})$/.exec(String(cq.data || ""));
    if (!m || !this.signups) return;
    const answer = (text) => this.call("answerCallbackQuery", { callback_query_id: cq.id, text });
    const who = cq.from.first_name || cq.from.username || "admin";
    let r;
    try {
      r = m[1] === "a" ? this.signups.approve(m[2], who) : this.signups.reject(m[2], who);
    } catch (e) {
      console.error("[telegram] sign-up decision failed:", e.message);
      await answer("Failed, try the dashboard");
      return;
    }
    if (!r) {
      await answer("Request not found");
      return;
    }
    const outcome = r.status === "approved" ? `✅ Approved by ${escHtml(r.decidedBy)}` : "⛔ Rejected";
    await answer(r.status === "approved" ? "Approved" : "Rejected").catch(() => undefined);
    await this.call("editMessageText", {
      chat_id: chat.id,
      message_id: cq.message.message_id,
      text: `${signupText(r)}\n\n${outcome}`,
      parse_mode: "HTML",
    });
  }

  dashButton() {
    return { reply_markup: { inline_keyboard: [[{ text: "Open dashboard", url: this.dashboardUrl }]] } };
  }

  start() {
    this.call("getMe")
      .then((me) => (this.username = me.username))
      .catch(() => undefined);
    this.poll();
  }

  async poll() {
    for (;;) {
      try {
        const updates = await this.call(
          "getUpdates",
          { offset: this.state.offset, timeout: 50, allowed_updates: ["message", "callback_query"] },
          65_000,
        );
        for (const u of updates) {
          this.state.offset = u.update_id + 1;
          const work = u.callback_query ? this.handleCallback(u.callback_query) : this.handle(u.message);
          await work.catch((e) => console.error("[telegram] reply failed:", e.message));
        }
        if (updates.length) this.save();
      } catch (e) {
        // Network trouble or another poller: wait and retry.
        await new Promise((r) => setTimeout(r, String(e?.message).includes("Conflict") ? 30_000 : 10_000));
      }
    }
  }

  async handle(msg) {
    if (!msg || msg.chat?.type !== "private") return;
    const chat = String(msg.chat.id);
    // A post forwarded from a channel: register it as a backup channel.
    const fwd = msg.forward_origin?.chat || msg.forward_from_chat;
    if (fwd && this.state.chats.includes(chat)) {
      if (fwd.type !== "channel") {
        await this.send(chat, "That isn't a channel.");
        return;
      }
      const id = String(fwd.id);
      this.state.backupChannels ||= [];
      if (!this.state.backupChannels.includes(id)) this.state.backupChannels.push(id);
      this.save();
      await this.send(
        chat,
        `💾 <b>${escHtml(fwd.title || "Channel")}</b> (<code>${id}</code>) is now a backup channel. Every archived song and video will be copied there.\n\nMake sure the storage bot is an admin there. /backups lists them, /backup_remove ${id} stops it.`,
      );
      return;
    }
    const answered =
      msg.reply_to_message && this.support && this.state.chats.includes(chat)
        ? this.support.threadForTelegram(chat, msg.reply_to_message.message_id)
        : null;
    if (answered && !parseCommand(msg.text)) {
      await this.#supportReply(chat, msg, answered);
      return;
    }
    if (this.state.chats.includes(chat) && !parseCommand(msg.text) && (await this.#rejectReply(chat, msg))) return;
    if (this.plan && this.state.chats.includes(chat) && !parseCommand(msg.text) && (await this.plan.reply(this, chat, msg))) return;
    if (!msg.text) return;
    const c = parseCommand(msg.text);
    if (c?.cmd === "start" && c.arg) {
      const exp = this.codes.get(c.arg);
      if (exp && exp > Date.now()) {
        this.codes.delete(c.arg);
        if (!this.state.chats.includes(chat)) this.state.chats.push(chat);
        this.save();
        await this.send(chat, "✅ <b>Connected.</b> You'll get MiniPlayer alerts here.\n\nTry /status or /today.", this.dashButton());
        return;
      }
    }
    if (!this.state.chats.includes(chat)) {
      await this.send(chat, "This bot is private. To connect, open the MiniPlayer dashboard → Alerts → <b>Connect Telegram</b>.");
      return;
    }
    if (!c || c.cmd === "start" || c.cmd === "help") {
      await this.send(
        chat,
        [
          "<b>MiniPlayer admin</b>",
          "/status — servers and YouTube",
          "/today — listeners, plays, requests",
          "/users — friends and last activity",
          "/alerts — latest alerts",
          "/feedback — latest feedback",
          "/invite Name — new invite code",
          "/signups — sign-up requests waiting",
          "/payments — receipts waiting",
          "/report — yesterday's digest now",
          "/week — weekly digest now",
          "/reports off · /reports on — daily and weekly digests",
          "/mute 2h · /mute off — pause alerts",
          "/features — feature switches",
          "/feature key team|beta|everyone|off|kill|unkill|25% — change one",
          ...(this.plan ? ["/plan — what is made, and which version gets it"] : []),
          "/block songId reason · /unblock songId — take a song down",
          "/dashboard — open the dashboard",
          "/unlink — stop alerts in this chat",
        ].join("\n"),
      );
      return;
    }
    if (c.cmd === "signups") {
      const list = this.signups?.list("pending") || [];
      if (!list.length) await this.send(chat, "No sign-up requests waiting.");
      for (const r of list.slice(0, 10)) await this.send(chat, signupText(r), signupButtons(r.id));
      if (list.length > 10) await this.send(chat, `${list.length - 10} more on the dashboard.`, this.dashButton());
      return;
    }
    if (c.cmd === "payments" && this.payments) {
      const list = this.payments.waitingList();
      if (!list.length) await this.send(chat, "No payments waiting.");
      for (const o of list.slice(0, 5)) {
        const pic = o.receipt ? this.payments.receiptPicture(o.receipt.id) : null;
        const extra = paymentButtons(o.id, o.receipt?.id);
        if (pic) await this.sendPicture(chat, pic, paymentText(o), extra);
        else await this.send(chat, paymentText(o), extra);
      }
      if (list.length > 5) await this.send(chat, `${list.length - 5} more on the dashboard.`, this.dashButton());
      return;
    }
    if (c.cmd === "plan" && this.plan) {
      await this.plan.open(this, chat);
      return;
    }
    if (c.cmd === "dashboard") {
      await this.send(chat, "MiniPlayer dashboard", this.dashButton());
      return;
    }
    if (c.cmd === "mute") {
      if (/^(off|0|no)$/i.test(c.arg)) {
        this.state.muteUntil = 0;
        this.save();
        await this.send(chat, "🔔 Alerts are on.");
        return;
      }
      const ms = parseDuration(c.arg || "2h");
      if (!ms) {
        await this.send(chat, "Use /mute 30m, /mute 2h, /mute 1d or /mute off.");
        return;
      }
      this.state.muteUntil = Date.now() + ms;
      this.save();
      const until = new Date(this.state.muteUntil + 3.5 * 3600_000).toISOString().slice(11, 16);
      await this.send(chat, `🔕 Alerts paused until ${until} (Tehran). /mute off to resume.`);
      return;
    }
    if (c.cmd === "report" || c.cmd === "week") {
      const fn = this.reportFns?.[c.cmd === "report" ? "daily" : "weekly"];
      if (!fn) {
        await this.send(chat, "Reports aren't set up.");
        return;
      }
      try {
        await this.send(chat, await fn());
      } catch (e) {
        console.error("[telegram] report failed:", e.message);
        await this.send(chat, "Couldn't build the report.");
      }
      return;
    }
    if (c.cmd === "reports") {
      const on = /^on$/i.test(c.arg);
      if (!on && !/^off$/i.test(c.arg)) {
        await this.send(chat, `Reports are ${this.state.reports === false ? "off" : "on"}. Use /reports on or /reports off.`);
        return;
      }
      this.state.reports = on;
      this.save();
      await this.send(chat, on ? "📰 Daily and weekly reports are on." : "🔕 Daily and weekly reports are off.");
      return;
    }
    if (c.cmd === "backups") {
      const list = this.state.backupChannels || [];
      await this.send(chat, list.length ? `💾 Backup channels:\n${list.map((x) => `<code>${x}</code>`).join("\n")}` : "No backup channels. Forward any post from a channel here to add it.");
      return;
    }
    if (c.cmd === "backup_remove") {
      this.state.backupChannels = (this.state.backupChannels || []).filter((x) => x !== c.arg.trim());
      this.save();
      await this.send(chat, "Removed.");
      return;
    }
    if (c.cmd === "unlink") {
      this.state.chats = this.state.chats.filter((x) => x !== chat);
      this.save();
      await this.send(chat, "Disconnected. No more alerts here.");
      return;
    }
    const fn = this.commands[c.cmd];
    if (!fn) {
      await this.send(chat, "Unknown command. /help");
      return;
    }
    await this.send(chat, await fn(c.arg));
  }
}
