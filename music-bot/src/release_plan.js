// The release plan in the admin bot (/plan): a list of finished and planned
// parts, a card for each one, and the version and day the admin gives it, all
// with buttons. It only keeps what was chosen: nothing is published here.
//
// Two files in <dir>: items.json is put there by hand ({ items: [{ id, name,
// text, state, picture, group }] }), answers.json is written by the bot only.
// With groups the list opens as groups: Telegram takes about 100 buttons.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { escClip, escHtml } from "./telegram_bot.js";

const TEHRAN_MS = 3.5 * 3600_000;
const DAY = 864e5;
const ID = /^[a-z0-9_]{1,24}$/;
export const VERSION_RE = /^\d{1,2}\.\d{1,2}(?:\.\d{1,3})?$/;
const FIRST_VERSIONS = ["2.1", "2.2", "3.0"];
const MAX_NOTES = 30;
const MAX_ROWS = 90; // buttons under one message
const MAX_NAMES = 60; // parts named in one version's message

export const STATES = {
  ready: ["✅", "Finished"],
  work: ["🔨", "Being made"],
  demo: ["💡", "Only a demo"],
  wait: ["⏳", "Waits for something"],
  live: ["🎉", "Already out"],
};

/** Versions in order: 2.1 < 2.10 < 3.0. */
export function byVersion(a, b) {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  return x[0] - y[0] || x[1] - y[1] || (x[2] || 0) - (y[2] || 0);
}

/** Today in Tehran, "2027-01-07". */
export const tehranDay = (ms) => new Date(ms + TEHRAN_MS).toISOString().slice(0, 10);

const inUtc = (o) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...o });
const dayName = inUtc({ weekday: "short", day: "numeric", month: "short" });
const jalali = new Intl.DateTimeFormat("en-US-u-ca-persian", { timeZone: "UTC", day: "numeric", month: "long" });

/** "Thu 7 Jan"; [both] adds the Persian day: "Thu 7 Jan (17 Dey)". */
export function showDay(day, both = false) {
  const d = new Date(`${day}T00:00:00Z`);
  const s = dayName.format(d).replace(",", "");
  if (!both) return s;
  const p = Object.fromEntries(jalali.formatToParts(d).map((x) => [x.type, x.value]));
  return `${s} (${p.day} ${p.month})`;
}

/** A real day that is not over yet, or null. */
export function readDay(text, nowMs) {
  const m = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})\s*$/.exec(String(text || ""));
  if (!m) return null;
  const day = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  const t = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== day) return null;
  return day >= tehranDay(nowMs) ? day : null;
}

const button = (text, ...data) => ({ text, callback_data: ["pl", ...data].join(":") });
const rows = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));
const keys = (inline_keyboard) => ({ reply_markup: { inline_keyboard } });

export class ReleasePlan {
  constructor({ dir, now = Date.now }) {
    this.dir = dir;
    this.now = now;
    this.answers = { versions: {}, items: {}, lists: {}, groups: {}, reminded: {} };
    try {
      Object.assign(this.answers, JSON.parse(readFileSync(join(dir, "answers.json"), "utf8")));
    } catch (e) {
      // A file that can't be read is kept: it holds the admin's choices.
      if (e.code !== "ENOENT") {
        try {
          renameSync(join(dir, "answers.json"), join(dir, `answers.broken-${now()}.json`));
        } catch {}
      }
    }
  }

  /** Read each time: the list changes without a restart. */
  items() {
    try {
      const { items } = JSON.parse(readFileSync(join(this.dir, "items.json"), "utf8"));
      return items.filter((x) => ID.test(x?.id) && x.name);
    } catch {
      return [];
    }
  }

  #save() {
    mkdirSync(this.dir, { recursive: true });
    const file = join(this.dir, "answers.json");
    writeFileSync(`${file}.tmp`, JSON.stringify(this.answers, null, 1));
    renameSync(`${file}.tmp`, file);
  }

  #answer(id) {
    return (this.answers.items[id] ||= {});
  }

  versions() {
    return Object.keys(this.answers.versions).sort(byVersion);
  }

  inVersion(v) {
    return this.items().filter((x) => this.answers.items[x.id]?.version === v);
  }

  setVersion(id, v) {
    const a = this.#answer(id);
    if (v) {
      a.version = v;
      delete a.skip;
      this.answers.versions[v] ||= {};
    } else delete a.version;
    this.#save();
  }

  #picture(x) {
    if (!x.picture) return null;
    try {
      const name = basename(x.picture);
      const type = extname(name) === ".png" ? "image/png" : "image/jpeg";
      return { type, data: readFileSync(join(this.dir, "pictures", name)) };
    } catch {
      return null;
    }
  }

  // --- What the messages say ---

  /** The groups in the order of the list; empty when it has none. */
  #groups = (items) => [...new Set(items.map((x) => x.group).filter(Boolean))].slice(0, MAX_ROWS);

  #isOpen = (x) => x.state !== "live" && !this.answers.items[x.id]?.version && !this.answers.items[x.id]?.skip;

  /** [group]: only its parts. Without it the groups, or all parts when there are none. */
  listMessage(group) {
    const all = this.items();
    if (!all.length) return { text: "The plan is empty.", extra: keys([]) };
    const groups = this.#groups(all);
    const at = groups.indexOf(group);
    const open = all.filter(this.#isOpen).length;
    const versions = [button("🚀 Versions and dates", "vs")];
    if (groups.length && at < 0) {
      const about = (g) => {
        const own = all.filter((x) => x.group === g);
        const left = own.filter(this.#isOpen).length;
        return `${g} · ${left ? `${left} of ${own.length} open` : `all ${own.length} decided`}`;
      };
      return {
        text: ["<b>What is made, and which version gets it</b>", open ? `${open} of ${all.length} without a version. Choose a group.` : "Everything has a version or was left out."].join("\n"),
        extra: keys([...groups.map((g, i) => [button(about(g).slice(0, 60), "g", i)]), versions]),
      };
    }
    const items = (at < 0 ? all : all.filter((x) => x.group === group)).slice(0, MAX_ROWS);
    const line = (x) => {
      const a = this.answers.items[x.id] || {};
      return `${STATES[x.state]?.[0] || "•"} ${x.name}${a.skip ? " · not this one" : a.version ? ` · ${a.version}` : ""}`;
    };
    const here = at < 0 ? open : items.filter(this.#isOpen).length;
    const used = [...new Set(items.map((x) => x.state))].filter((s) => STATES[s]);
    return {
      text: [
        `<b>${at < 0 ? "What is made, and which version gets it" : escHtml(group)}</b>`,
        used.map((s) => STATES[s].join(" ")).join(" · "),
        here ? `${here} without a version. Tap one to see it.` : "Everything has a version or was left out.",
      ].join("\n"),
      extra: keys([...items.map((x) => [button(line(x).slice(0, 60), "i", x.id)]), ...(at < 0 ? [] : [[button("◀ All groups", "l")]]), versions]),
    };
  }

  cardMessage(x, choosing = false) {
    const a = this.answers.items[x.id] || {};
    const date = this.answers.versions[a.version]?.date;
    const last = a.notes?.at(-1);
    const text = [
      `${STATES[x.state]?.[0] || ""} <b>${escClip(x.name, 80)}</b> · ${STATES[x.state]?.[1] || ""}`,
      escClip(x.text, 560),
      a.skip ? "👎 Not this one" : a.version ? `🚀 Version ${a.version}${date ? `, ${showDay(date, true)}` : ", no day yet"}` : "🚀 No version yet",
      ...(last ? [`✏️ ${escClip(last.text, 180)}${a.notes.length > 1 ? ` (+${a.notes.length - 1})` : ""}`] : []),
    ].join("\n\n");
    if (!choosing) {
      const main = x.state === "live" ? [] : [
        [button(a.version ? `🚀 Version: ${a.version}` : "🚀 Choose the version", "c", x.id)],
        [button("✏️ Change something", "n", x.id), button(a.skip ? "↩️ Take it back" : "👎 Not this one", "s", x.id)],
      ];
      return { text, extra: keys([...main, [button("Close", "x")]]) };
    }
    const names = [...new Set([...this.versions(), ...FIRST_VERSIONS])].sort(byVersion).slice(0, 12);
    return {
      text,
      extra: keys([
        ...rows(names.map((v) => button(v === a.version ? `• ${v}` : v, "v", x.id, v)), 3),
        [button("Another number", "o", x.id), button("No version", "v", x.id, "0")],
        [button("◀ Back", "b", x.id)],
      ]),
    };
  }

  versionsMessage() {
    const vs = this.versions();
    const about = (v) => {
      const { date } = this.answers.versions[v];
      const n = this.inVersion(v).length;
      return `${v} · ${date ? showDay(date) : "no day"} · ${n} ${n === 1 ? "part" : "parts"}`;
    };
    return {
      text: ["<b>Versions and dates</b>", vs.length ? "Tap a version to choose its day." : "No version yet. Give a part a version first, or add one here."].join("\n"),
      extra: keys([...vs.map((v) => [button(about(v), "d", v)]), [button("➕ New version", "nv"), button("◀ The list", "l")]]),
    };
  }

  versionMessage(v) {
    const { date } = this.answers.versions[v];
    const parts = this.inVersion(v);
    const text = [
      `🚀 <b>Version ${v}</b>`,
      date ? `Planned for ${showDay(date, true)}` : "No day yet",
      parts.length
        ? [...parts.slice(0, MAX_NAMES).map((x) => `${STATES[x.state]?.[0] || "•"} ${escClip(x.name, 40)}`), ...(parts.length > MAX_NAMES ? [`and ${parts.length - MAX_NAMES} more`] : [])].join("\n")
        : "Nothing in it yet",
      ...(parts.some((x) => x.state !== "ready" && x.state !== "live") ? ["<i>Not everything in it is finished.</i>"] : []),
    ].join("\n\n");
    // The next six Thursdays: the evening before the weekend.
    const today = Date.parse(`${tehranDay(this.now())}T00:00:00Z`);
    const first = today + (((4 - new Date(today).getUTCDay() + 7) % 7) || 7) * DAY;
    const days = Array.from({ length: 6 }, (_, i) => new Date(first + i * 7 * DAY).toISOString().slice(0, 10));
    return {
      text,
      extra: keys([
        ...rows(days.map((d) => button(d === date ? `• ${showDay(d)}` : showDay(d), "t", v, d)), 3),
        [button("Another day", "od", v), button("No day", "t", v, "0")],
        [button("🗑 Remove the version", "r", v), button("◀ Versions", "vs")],
      ]),
    };
  }

  // --- Talking with Telegram; [bot] is the TelegramBot ---

  async open(bot, chat) {
    const m = this.listMessage();
    const sent = await bot.send(chat, m.text, m.extra);
    if (sent?.message_id) {
      this.answers.lists[chat] = sent.message_id;
      delete this.answers.groups[chat];
      this.#save();
    }
  }

  async #edit(bot, chat, message, m) {
    const picture = message.photo || message.document;
    await bot
      .call(picture ? "editMessageCaption" : "editMessageText", {
        chat_id: chat, message_id: message.message_id, [picture ? "caption" : "text"]: m.text, parse_mode: "HTML", ...m.extra,
      })
      .catch((e) => {
        if (!/not modified/i.test(e.message)) throw e;
      });
  }

  /** The list above shows what was just chosen; it may be gone, that is fine. */
  async #refreshList(bot, chat) {
    const id = this.answers.lists[chat];
    if (id) await this.#edit(bot, chat, { message_id: id }, this.listMessage(this.answers.groups[chat])).catch(() => undefined);
  }

  async #sendCard(bot, chat, x) {
    const m = this.cardMessage(x);
    const pic = this.#picture(x);
    if (pic) {
      try {
        return await bot.sendPicture(chat, pic, m.text, m.extra);
      } catch (e) {
        console.error("[plan] picture not sent:", e.message);
      }
    }
    return bot.send(chat, m.text, m.extra);
  }

  #ask(bot, chat, question, ...tag) {
    return bot.send(chat, `${question}\n<code>${["plan", ...tag].join(":")}</code>`, { reply_markup: { force_reply: true } });
  }

  /** A button of the plan was pressed. The bot has checked who pressed it. */
  async press(bot, cq) {
    const chat = String(cq.message.chat.id);
    const [, act, a, b] = String(cq.data).split(":");
    const say = (text) => bot.call("answerCallbackQuery", { callback_query_id: cq.id, ...(text ? { text } : {}) }).catch(() => undefined);
    const show = (m) => this.#edit(bot, chat, cq.message, m);
    if (act === "g") {
      const group = this.#groups(this.items())[Number(a)];
      this.answers.lists[chat] = cq.message.message_id;
      if (group) this.answers.groups[chat] = group;
      else delete this.answers.groups[chat];
      this.#save();
      await say();
      return show(this.listMessage(group));
    }
    if (act === "l" || act === "vs") {
      delete this.answers.groups[chat];
      this.answers.lists[chat] = cq.message.message_id;
      // While the versions are on the screen, the list isn't there to refresh.
      if (act === "vs") delete this.answers.lists[chat];
      this.#save();
      await say();
      return show(act === "l" ? this.listMessage() : this.versionsMessage());
    }
    if (act === "x") {
      await say();
      return bot.call("deleteMessage", { chat_id: chat, message_id: cq.message.message_id });
    }
    if (act === "nv") {
      await say();
      return this.#ask(bot, chat, "Which number? Reply with it, for example 3.1", "version");
    }
    if (act === "d" || act === "t" || act === "od" || act === "r") {
      const v = this.answers.versions[a];
      if (!v) return say("This version is gone");
      if (act === "od") {
        await say();
        return this.#ask(bot, chat, `Which day for version ${a}? Reply like 2027-01-20`, "day", a);
      }
      if (act === "r") {
        for (const x of Object.values(this.answers.items)) if (x.version === a) delete x.version;
        delete this.answers.versions[a];
        this.#save();
        await say(`Version ${a} removed`);
        return show(this.versionsMessage());
      }
      if (act === "t") {
        const day = b === "0" ? null : readDay(b, this.now());
        if (b !== "0" && !day) return say("That day is over");
        this.#setDay(a, day);
        await say(day ? `${a}: ${showDay(day)}` : `${a}: no day`);
      } else await say();
      return show(this.versionMessage(a));
    }
    const x = this.items().find((i) => i.id === a);
    if (!x) return say("Not in the plan any more");
    if (act === "i") {
      await say();
      return this.#sendCard(bot, chat, x);
    }
    if (act === "c" || act === "b") {
      await say();
      return show(this.cardMessage(x, act === "c"));
    }
    if (act === "n") {
      await say();
      return this.#ask(bot, chat, `What should change in <b>${escClip(x.name, 80)}</b>? Reply with your words.`, "note", x.id);
    }
    if (act === "o") {
      await say();
      return this.#ask(bot, chat, `Which version gets <b>${escClip(x.name, 80)}</b>? Reply with a number, for example 3.1`, "version", x.id);
    }
    if (act === "v" && (b === "0" || VERSION_RE.test(b))) {
      this.setVersion(x.id, b === "0" ? null : b);
      await say(b === "0" ? "No version" : `Version ${b}`);
    } else if (act === "s") {
      const it = this.#answer(x.id);
      if (it.skip) delete it.skip;
      else {
        it.skip = true;
        delete it.version;
      }
      this.#save();
      await say(it.skip ? "Left out" : "Back in the plan");
    } else return say();
    await show(this.cardMessage(x));
    return this.#refreshList(bot, chat);
  }

  #setDay(v, day) {
    if (day) this.answers.versions[v].date = day;
    else delete this.answers.versions[v].date;
    delete this.answers.reminded[v];
    this.#save();
  }

  /** A reply to one of the plan's questions. True when it was one. */
  async reply(bot, chat, msg) {
    const q = msg.reply_to_message;
    const m = q?.from?.is_bot && /^plan:(note|version|day)(?::([a-z0-9_.]{1,24}))?$/m.exec(String(q.text || ""));
    if (!m) return false;
    const text = String(msg.text || "").trim();
    const x = this.items().find((i) => i.id === m[2]);
    if (m[1] === "day") {
      const day = readDay(text, this.now());
      if (!this.answers.versions[m[2]]) await bot.send(chat, "This version is gone.");
      else if (!day) await bot.send(chat, "I need a day that is still to come, like 2027-01-20. Nothing was changed.");
      else {
        this.#setDay(m[2], day);
        const v = this.versionMessage(m[2]);
        await bot.send(chat, v.text, v.extra);
      }
      return true;
    }
    if (m[1] === "version" && !VERSION_RE.test(text)) {
      await bot.send(chat, "I need a number like 3.1. Nothing was changed.");
      return true;
    }
    if (m[2] && !x) {
      await bot.send(chat, "This is not in the plan any more.");
      return true;
    }
    if (m[1] === "version" && !m[2]) {
      this.answers.versions[text] ||= {};
      this.#save();
      const v = this.versionMessage(text);
      await bot.send(chat, v.text, v.extra);
      return true;
    }
    if (m[1] === "version") this.setVersion(x.id, text);
    else if (!text) {
      await bot.send(chat, "Write it as text. Nothing was changed.");
      return true;
    } else {
      const a = this.#answer(x.id);
      a.notes = [...(a.notes || []), { at: new Date(this.now()).toISOString(), text: text.slice(0, 1500) }].slice(-MAX_NOTES);
      this.#save();
    }
    await bot.send(chat, m[1] === "note" ? `✏️ Kept for <b>${escHtml(x.name)}</b>.` : `🚀 <b>${escHtml(x.name)}</b>: version ${text}.`);
    await this.#refreshList(bot, chat);
    return true;
  }

  /** The day before and on the day, from 10:00 in Tehran: one message each. */
  async remind(bot) {
    const now = this.now();
    if (new Date(now + TEHRAN_MS).getUTCHours() < 10) return;
    const today = tehranDay(now), tomorrow = tehranDay(now + DAY);
    for (const v of this.versions()) {
      const { date } = this.answers.versions[v];
      if ((date !== today && date !== tomorrow) || this.answers.reminded[v] === today) continue;
      this.answers.reminded[v] = today;
      this.#save();
      const m = this.versionMessage(v);
      await bot.broadcast(() => `⏰ Version ${v} is planned for ${date === today ? "today" : "tomorrow"}.\n\n${m.text}\n\nNothing goes out by itself.`);
    }
  }

  start(bot) {
    setInterval(() => this.remind(bot).catch((e) => console.error("[plan] reminder failed:", e.message)), 10 * 60_000).unref();
  }
}
