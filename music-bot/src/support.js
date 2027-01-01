// Support chat (home only): one thread per person, written from the app
// (by account) or from the public support bot (by Telegram chat). The admin
// answers on the dashboard or in the admin bot; see docs/support.md.
// Own database (support.db), never synced to mirrors.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const MAX_TEXT = 4000;
// Germany's web server takes 2 MB per request; base64 adds a third.
export const MAX_IMAGE = 1_000_000;
export const MAX_LOG = 100_000;
const PER_HOUR = 20;
// Anyone on Telegram can write to the bot, so it also has limits over everyone.
/** New bot threads per hour. */
const NEW_BOT_THREADS = 60;
/** Bot messages per day. */
const BOT_PER_DAY = 500;
/** Screenshots and logs kept over all threads; the oldest go first. */
const ATTACHMENT_BYTES = 200 * 1024 * 1024;
const ATTACHMENT_DAYS = 90;
/** Screenshots and logs one thread may keep; the oldest go first. */
const ATTACHMENTS_PER_THREAD = 20;

export class SupportError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

/** "image/jpeg" | "image/png" from the first bytes, else null. */
export function imageType(buf) {
  if (!buf || buf.length < 8) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  return null;
}

const clip = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");

export class Support {
  /**
   * [onUserMessage](thread, message): tell the admin (never awaited).
   * [sendToChat](chat, text): deliver a reply to a support bot chat.
   * [planOf](uid): their plan's id; people with a plan are answered first.
   * [onReply](uid): support answered in the app; [onRead](uid): they read it.
   */
  constructor({
    file,
    now = Date.now,
    perHour = PER_HOUR,
    newBotThreads = NEW_BOT_THREADS,
    botPerDay = BOT_PER_DAY,
    attachmentBytes = ATTACHMENT_BYTES,
    onUserMessage = null,
    sendToChat = null,
    planOf = null,
    onReply = null,
    onRead = null,
  }) {
    Object.assign(this, { now, perHour, newBotThreads, botPerDay, attachmentBytes, onUserMessage, sendToChat, planOf, onReply, onRead });
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    // One file at rest (no WAL): the nightly backup copies the folder as it is.
    this.db.exec(`
      PRAGMA journal_mode=TRUNCATE; PRAGMA busy_timeout=5000;
      -- AUTOINCREMENT: a deleted thread's id is never given to someone else
      -- (Reply / Block buttons already sent keep naming it).
      CREATE TABLE IF NOT EXISTS threads (
        id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT UNIQUE, chat TEXT UNIQUE, name TEXT NOT NULL DEFAULT '',
        blocked INTEGER NOT NULL DEFAULT 0, unread_admin INTEGER NOT NULL DEFAULT 0,
        unread_user INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, thread INTEGER NOT NULL, admin INTEGER NOT NULL,
        text TEXT NOT NULL, at INTEGER NOT NULL, version TEXT, platform TEXT,
        image BLOB, image_type TEXT, log TEXT);
      CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread, id);
      -- Which admin-bot message belongs to which thread (Telegram replies).
      CREATE TABLE IF NOT EXISTS telegram (
        chat TEXT NOT NULL, msg INTEGER NOT NULL, thread INTEGER NOT NULL, PRIMARY KEY (chat, msg)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    this.statements = new Map();
    /** "uid:key" -> message id, of the last messages (in memory). */
    this.byKey = new Map();
  }

  #sql(text) {
    let s = this.statements.get(text);
    if (!s) this.statements.set(text, (s = this.db.prepare(text)));
    return s;
  }
  #get = (text, ...a) => this.#sql(text).get(...a);
  #all = (text, ...a) => this.#sql(text).all(...a);
  #run = (text, ...a) => this.#sql(text).run(...a);

  #thread(row) {
    if (!row) return null;
    const plan = (row.uid && this.planOf?.(row.uid)) || "free";
    return {
      ...(plan !== "free" ? { plan } : {}),
      id: row.id,
      source: row.uid ? "app" : "bot",
      uid: row.uid,
      chat: row.chat,
      name: row.name,
      blocked: Boolean(row.blocked),
      unread: row.unread_admin,
      updated: row.updated,
    };
  }

  #message(row) {
    return {
      id: row.id,
      from: row.admin ? "support" : "user",
      text: row.text,
      at: row.at,
      version: row.version || "",
      platform: row.platform || "",
      hasImage: Boolean(row.has_image),
      hasLog: Boolean(row.has_log),
    };
  }

  #messages(thread, after = 0, limit = 200) {
    return this.#all(
      `SELECT id, admin, text, at, version, platform, image IS NOT NULL AS has_image, log IS NOT NULL AS has_log
       FROM messages WHERE thread = ? AND id > ? ORDER BY id DESC LIMIT ?`,
      thread,
      after,
      limit,
    )
      .reverse()
      .map((r) => this.#message(r));
  }

  byId(id) {
    return this.#thread(this.#get("SELECT * FROM threads WHERE id = ?", Number(id) || 0));
  }

  /**
   * Throws SupportError (blocked, slow_down) when this person may not send
   * now. The bot asks before it downloads a picture.
   */
  admit({ uid = null, chat = null }) {
    const now = this.now();
    const row = uid ? this.#get("SELECT * FROM threads WHERE uid = ?", uid) : this.#get("SELECT * FROM threads WHERE chat = ?", String(chat));
    if (row?.blocked) throw new SupportError("blocked", 403);
    if (row) {
      const sent = this.#get("SELECT count(*) AS n FROM messages WHERE thread = ? AND admin = 0 AND at > ?", row.id, now - 3_600_000).n;
      if (sent >= this.perHour) throw new SupportError("slow_down", 429);
    }
    if (!uid) {
      const today = this.#get(
        "SELECT count(*) AS n FROM messages m JOIN threads t ON t.id = m.thread WHERE m.admin = 0 AND m.at > ? AND t.chat IS NOT NULL",
        now - 86_400_000,
      ).n;
      if (today >= this.botPerDay) throw new SupportError("busy", 429);
      if (!row && this.#get("SELECT count(*) AS n FROM threads WHERE chat IS NOT NULL AND created > ?", now - 3_600_000).n >= this.newBotThreads) {
        throw new SupportError("slow_down", 429);
      }
    }
    return row ?? null;
  }

  /**
   * A message from a person: { uid } (the app) or { chat } (the bot).
   * Throws SupportError: empty, too_long, blocked, slow_down, bad_image,
   * image_too_big. [key]: the app's random id for the message; the same one
   * again (its answer got lost) is the message that is already here.
   */
  fromUser({ uid = null, chat = null, name = "", text = "", image = null, log = null, version = "", platform = "", key = "" }) {
    if (!uid && !chat) throw new SupportError("no_identity", 403);
    const known = uid && typeof key === "string" && /^[a-z0-9]{8,40}$/.test(key) ? `${uid}:${key}` : null;
    const before = known && this.byKey.get(known);
    const old = before && this.#get("SELECT thread FROM messages WHERE id = ?", before);
    if (old) return { thread: this.byId(old.thread), message: this.#messages(old.thread, before - 1, 1_000_000).find((m) => m.id === before) };
    const body = typeof text === "string" ? text.trim() : "";
    if (body.length > MAX_TEXT) throw new SupportError("too_long", 413);
    let type = null;
    if (image?.length) {
      if (image.length > MAX_IMAGE) throw new SupportError("image_too_big", 413);
      type = imageType(image);
      if (!type) throw new SupportError("bad_image");
    } else image = null;
    const logText = typeof log === "string" && log ? log.slice(-MAX_LOG) : null;
    if (!body && !image && !logText) throw new SupportError("empty");

    const now = this.now();
    let row = this.admit({ uid, chat });
    if (!row) {
      const r = this.#run("INSERT INTO threads (uid, chat, name, created, updated) VALUES (?, ?, ?, ?, ?)", uid, chat == null ? null : String(chat), clip(name, 80), now, now);
      row = this.#get("SELECT * FROM threads WHERE id = ?", Number(r.lastInsertRowid));
    }
    const id = Number(
      this.#run(
        "INSERT INTO messages (thread, admin, text, at, version, platform, image, image_type, log) VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?)",
        row.id,
        body,
        now,
        clip(version, 40),
        clip(platform, 40),
        image,
        type,
        logText,
      ).lastInsertRowid,
    );
    this.#run("UPDATE threads SET unread_admin = unread_admin + 1, updated = ?, name = ? WHERE id = ?", now, clip(name, 80) || row.name, row.id);
    if (image || logText) this.#trimAttachments(row.id);
    if (known) {
      this.byKey.set(known, id);
      if (this.byKey.size > 5000) this.byKey.delete(this.byKey.keys().next().value);
    }
    const thread = this.byId(row.id);
    const message = this.#messages(row.id, id - 1, 1)[0];
    try {
      Promise.resolve(this.onUserMessage?.(thread, message)).catch((e) => console.error("[support] notify:", e.message));
    } catch (e) {
      console.error("[support] notify:", e.message);
    }
    return { thread, message };
  }

  /** The admin's answer. A bot thread gets it on Telegram first. */
  async reply(threadId, text) {
    const thread = this.byId(threadId);
    if (!thread) throw new SupportError("not_found", 404);
    const body = typeof text === "string" ? text.trim().slice(0, MAX_TEXT) : "";
    if (!body) throw new SupportError("empty");
    if (thread.source === "bot") {
      try {
        if (!this.sendToChat) throw new Error("support bot is off");
        await this.sendToChat(thread.chat, body);
      } catch (e) {
        console.error("[support] reply not delivered:", e.message);
        throw new SupportError("not_delivered", 502);
      }
    }
    const now = this.now();
    const id = Number(this.#run("INSERT INTO messages (thread, admin, text, at) VALUES (?, 1, ?, ?)", thread.id, body, now).lastInsertRowid);
    this.#run(
      "UPDATE threads SET unread_admin = 0, unread_user = unread_user + ?, updated = ? WHERE id = ?",
      thread.source === "app" ? 1 : 0,
      now,
      thread.id,
    );
    if (thread.uid) this.onReply?.(thread.uid);
    return { thread: this.byId(thread.id), message: this.#messages(thread.id, id - 1, 1)[0] };
  }

  /** One line from the operator, also to somebody who never wrote here (the app only). */
  notice(uid, name, text) {
    const now = this.now();
    this.#run("INSERT OR IGNORE INTO threads (uid, chat, name, created, updated) VALUES (?, NULL, ?, ?, ?)", uid, clip(name, 80), now, now);
    const { id } = this.#get("SELECT id FROM threads WHERE uid = ?", uid);
    this.#run("INSERT INTO messages (thread, admin, text, at) VALUES (?, 1, ?, ?)", id, text, now);
    this.#run("UPDATE threads SET unread_user = unread_user + 1, updated = ? WHERE id = ?", now, id);
    this.onReply?.(uid);
  }

  /** What the app shows. [read]: the person is looking at it. */
  userView(uid, { after = 0, read = true } = {}) {
    const row = this.#get("SELECT * FROM threads WHERE uid = ?", uid);
    if (!row) return { messages: [], unread: 0, blocked: false };
    const messages = this.#messages(row.id, Number(after) || 0);
    if (read && row.unread_user) {
      this.#run("UPDATE threads SET unread_user = 0 WHERE id = ?", row.id);
      this.onRead?.(uid);
    }
    return { messages, unread: read ? 0 : row.unread_user, blocked: Boolean(row.blocked) };
  }

  unreadFor(uid) {
    return this.#get("SELECT unread_user AS n FROM threads WHERE uid = ?", uid)?.n ?? 0;
  }

  /** The id of support's newest message to [uid], or 0. */
  lastReply(uid) {
    return this.#get("SELECT max(m.id) AS id FROM messages m JOIN threads t ON t.id = m.thread WHERE t.uid = ? AND m.admin = 1", uid)?.id ?? 0;
  }

  /** Threads for the dashboard: waiting ones first (Plus before Free), then newest. */
  list({ limit = 200 } = {}) {
    return this.#all(
      `SELECT t.*, m.text AS last_text, m.admin AS last_admin FROM threads t
       LEFT JOIN messages m ON m.id = (SELECT max(id) FROM messages WHERE thread = t.id)
       ORDER BY t.unread_admin > 0 DESC, t.updated DESC LIMIT ?`,
      limit,
    )
      .map((r) => ({ ...this.#thread(r), last: clip(r.last_text, 160), lastFrom: r.last_admin ? "support" : "user" }))
      .sort((a, b) => Number(Boolean(b.unread && b.plan)) - Number(Boolean(a.unread && a.plan)));
  }

  /** Threads waiting for an answer to be read. */
  waiting() {
    return this.#get("SELECT count(*) AS n FROM threads WHERE unread_admin > 0").n;
  }

  /** One thread for the dashboard; opening it marks it read. */
  open(id) {
    const thread = this.byId(id);
    if (!thread) throw new SupportError("not_found", 404);
    this.#run("UPDATE threads SET unread_admin = 0 WHERE id = ?", thread.id);
    return { thread: { ...thread, unread: 0 }, messages: this.#messages(thread.id) };
  }

  /** { data, type } of a message's screenshot; [uid] limits it to that account's. */
  image(messageId, { uid = null } = {}) {
    const r = this.#get(
      "SELECT m.image AS data, m.image_type AS type, t.uid AS uid FROM messages m JOIN threads t ON t.id = m.thread WHERE m.id = ?",
      Number(messageId) || 0,
    );
    if (!r?.data || (uid && r.uid !== uid)) return null;
    return { data: Buffer.from(r.data), type: r.type };
  }

  log(messageId) {
    return this.#get("SELECT log FROM messages WHERE id = ?", Number(messageId) || 0)?.log ?? null;
  }

  setBlocked(id, blocked) {
    const thread = this.byId(id);
    if (!thread) throw new SupportError("not_found", 404);
    this.#run("UPDATE threads SET blocked = ?, unread_admin = CASE WHEN ? THEN 0 ELSE unread_admin END WHERE id = ?", blocked ? 1 : 0, blocked ? 1 : 0, thread.id);
    return this.byId(thread.id);
  }

  linkTelegram(chat, msg, thread) {
    this.#run("INSERT OR REPLACE INTO telegram (chat, msg, thread) VALUES (?, ?, ?)", String(chat), msg, thread);
  }

  threadForTelegram(chat, msg) {
    const r = this.#get("SELECT thread FROM telegram WHERE chat = ? AND msg = ?", String(chat), msg);
    return r ? this.byId(r.thread) : null;
  }

  meta(key, value) {
    if (value === undefined) return this.#get("SELECT value FROM meta WHERE key = ?", key)?.value ?? null;
    this.#run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", key, String(value));
    return String(value);
  }

  #trimAttachments(thread) {
    this.#run(
      `UPDATE messages SET image = NULL, image_type = NULL, log = NULL WHERE thread = ? AND id NOT IN (
         SELECT id FROM messages WHERE thread = ? AND (image IS NOT NULL OR log IS NOT NULL) ORDER BY id DESC LIMIT ?)
       AND (image IS NOT NULL OR log IS NOT NULL)`,
      thread,
      thread,
      ATTACHMENTS_PER_THREAD,
    );
    // Over everyone: drop the oldest until it fits.
    const size = "coalesce(length(image), 0) + coalesce(length(CAST(log AS BLOB)), 0)";
    let total = this.#get(`SELECT coalesce(sum(${size}), 0) AS n FROM messages WHERE image IS NOT NULL OR log IS NOT NULL`).n;
    if (total <= this.attachmentBytes) return;
    for (const r of this.#all(`SELECT id, ${size} AS n FROM messages WHERE image IS NOT NULL OR log IS NOT NULL ORDER BY id`)) {
      if (total <= this.attachmentBytes) break;
      this.#run("UPDATE messages SET image = NULL, image_type = NULL, log = NULL WHERE id = ?", r.id);
      total -= r.n;
    }
  }

  /** Old screenshots and logs go (the words stay). */
  prune() {
    this.#run(
      "UPDATE messages SET image = NULL, image_type = NULL, log = NULL WHERE at < ? AND (image IS NOT NULL OR log IS NOT NULL)",
      this.now() - ATTACHMENT_DAYS * 86_400_000,
    );
  }

  /** Account deletion. */
  removeAll(uid) {
    const id = this.#get("SELECT id FROM threads WHERE uid = ?", uid)?.id;
    if (id == null) return;
    this.#run("DELETE FROM messages WHERE thread = ?", id);
    this.#run("DELETE FROM telegram WHERE thread = ?", id);
    this.#run("DELETE FROM threads WHERE id = ?", id);
  }

  close() {
    this.db.close();
  }
}
