// The public support bot (home only, only with SUPPORT_BOT_TOKEN): people who
// can't open the app write here and land in the same threads as the app's
// chat. Private chats only; text and screenshots.
import { MAX_IMAGE, SupportError } from "./support.js";

const HELLO = "Hi, this is MiniPlayer support.\n\nWrite what’s wrong (a screenshot helps) and a person will answer you here.";
const RECEIVED = "Got it. You’ll get the answer here.";

export class SupportBot {
  constructor({ token, support, faqUrl = "", fetch: fetchImpl = fetch, now = Date.now }) {
    Object.assign(this, { support, faqUrl, fetch: fetchImpl, now });
    this.api = `https://api.telegram.org/bot${token}`;
    this.files = `https://api.telegram.org/file/bot${token}`;
    this.username = null;
    this.quiet = new Map(); // chat -> when it was last told something automatic
    this.stopped = false;
  }

  async call(method, body, timeoutMs = 20_000) {
    const r = await this.fetch(`${this.api}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error(j.description || `HTTP ${r.status}`);
    return j.result;
  }

  /** Plain text: nothing a person or the admin typed is read as markup. */
  send(chat, text) {
    return this.call("sendMessage", { chat_id: chat, text: String(text).slice(0, 4096), disable_web_page_preview: true });
  }

  /** An automatic note, at most one a minute per chat and kind (no ping-pong). */
  async note(chat, text, kind = "note") {
    const now = this.now();
    const key = `${kind}:${chat}`;
    if (now - (this.quiet.get(key) ?? -Infinity) < 60_000) return;
    if (this.quiet.size > 5000) this.quiet.clear();
    this.quiet.set(key, now);
    await this.send(chat, text);
  }

  async download(fileId) {
    const f = await this.call("getFile", { file_id: fileId });
    const r = await this.fetch(`${this.files}/${f.file_path}`, { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  }

  async handle(msg) {
    if (!msg || msg.chat?.type !== "private") return;
    const chat = String(msg.chat.id);
    if (/^\/(start|help)\b/.test(msg.text || "")) {
      await this.note(chat, this.faqUrl ? `${HELLO}\n\nCommon questions: ${this.faqUrl}` : HELLO);
      return;
    }
    // The largest size of a photo that still fits, or an image sent as a file.
    const photo = [...(msg.photo || [])].reverse().find((p) => (p.file_size ?? 0) <= MAX_IMAGE);
    const file = photo || (/^image\/(jpeg|png)$/.test(msg.document?.mime_type || "") ? msg.document : null);
    const text = msg.text ?? msg.caption ?? "";
    if (!text && !file) {
      await this.note(chat, "Please send text or a screenshot.");
      return;
    }
    const from = msg.from || {};
    const name = from.username ? `@${from.username} (Telegram)` : `${[from.first_name, from.last_name].filter(Boolean).join(" ") || chat} (Telegram)`;
    let lost = false;
    try {
      if (file && (file.file_size ?? 0) > MAX_IMAGE) throw new SupportError("image_too_big", 413);
      // Blocked or over a limit: nothing is downloaded for them.
      this.support.admit({ chat });
      let image = null;
      if (file) {
        try {
          image = await this.download(file.file_id);
        } catch (e) {
          console.error("[support-bot] picture:", e.message);
          lost = true;
        }
      }
      // The words are kept even when the picture didn't come.
      if (!lost || text.trim()) this.support.fromUser({ chat, name, text, image, platform: "telegram" });
    } catch (e) {
      if (!(e instanceof SupportError)) throw e;
      if (e.code === "blocked") return;
      const why = {
        slow_down: "That’s a lot of messages. Please wait a while and write again.",
        busy: "Support is very busy right now. Please write again tomorrow.",
        image_too_big: "That picture is too big. Send it as a photo, not as a file.",
        too_long: "That message is too long. Please shorten it.",
      }[e.code];
      await this.note(chat, why || "Couldn’t read that. Please send text or a screenshot.", "refused");
      return;
    }
    if (!lost) await this.note(chat, RECEIVED);
    else {
      const got = text.trim() ? "Your message arrived, but the" : "The";
      await this.note(chat, `${got} picture didn’t come through. Please send it again.`, "lost");
    }
  }

  async start() {
    this.call("getMe")
      .then((me) => (this.username = me.username))
      .catch(() => undefined);
    let offset = Number(this.support.meta("bot_offset")) || 0;
    while (!this.stopped) {
      try {
        const updates = await this.call("getUpdates", { offset, timeout: 50, allowed_updates: ["message"] }, 65_000);
        for (const u of updates) {
          offset = u.update_id + 1;
          await this.handle(u.message).catch((e) => console.error("[support-bot] message:", e.message));
        }
        if (updates.length) this.support.meta("bot_offset", offset);
      } catch (e) {
        await new Promise((r) => setTimeout(r, String(e?.message).includes("Conflict") ? 30_000 : 10_000));
      }
    }
  }
}
