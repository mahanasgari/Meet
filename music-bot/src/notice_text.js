// The words of every notification, in English and Persian. Only a device
// that asks /push/pending with its own key gets them; what goes through
// Google or a browser company has none (push_send.js). No amounts, card
// numbers or support messages here.

const TEHRAN = "Asia/Tehran";
const DAY = 86_400_000;
const date = { en: new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: TEHRAN }), fa: new Intl.DateTimeFormat("fa-IR-u-ca-persian", { day: "numeric", month: "long", timeZone: TEHRAN }) };
const number = new Intl.NumberFormat("fa-IR", { useGrouping: false });
const fa = (n) => number.format(n);

/** A name or title for one line: no control or direction characters, not endless. */
export function line(s, max = 60) {
  const t = String(s ?? "")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/(?![\u200c\u200d])\p{Cf}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  const all = [...t];
  return all.length > max ? `${all.slice(0, max - 1).join("")}…` : t;
}

/** The calendar day in Tehran, as a number: "tomorrow" means the next day there. */
const dayOf = (ms) => Math.floor((ms + 3.5 * 3600_000) / DAY);

/** "Sara, Ali" and how many more, without repeats. */
function people(names, max = 3) {
  const all = [...new Set(names.map((n) => line(n, 40)))];
  return { shown: all.slice(0, max), more: Math.max(0, all.length - max) };
}

const TEXTS = {
  songs: {
    en: ({ n, names, song }) => {
      if (n === 1) return [`${line(names[0], 40)} sent you a song`, songLine(song)];
      const { shown, more } = people(names);
      return [`${n} songs from friends`, `From ${shown.join(", ")}${more ? ` and ${more} more` : ""}`];
    },
    fa: ({ n, names, song }) => {
      if (n === 1) return [`${line(names[0], 40)} برایتان آهنگی فرستاد`, songLine(song)];
      const { shown, more } = people(names);
      return [`${fa(n)} آهنگ از دوستان`, `از ${shown.join("، ")}${more ? ` و ${fa(more)} نفر دیگر` : ""}`];
    },
  },
  messages: {
    en: ({ names }) => {
      const { shown, more } = people(names);
      return [names.length === 1 ? `${line(names[0], 40)} wrote to you` : "New messages from friends", names.length === 1 ? "Tap to read." : `From ${shown.join(", ")}${more ? ` and ${more} more` : ""}`];
    },
    fa: ({ names }) => {
      const { shown, more } = people(names);
      return [names.length === 1 ? `${line(names[0], 40)} برایتان پیام فرستاد` : "پیام‌های تازه از دوستان", names.length === 1 ? "برای خواندن بزنید." : `از ${shown.join("، ")}${more ? ` و ${fa(more)} نفر دیگر` : ""}`];
    },
  },
  friends: {
    en: ({ names }) => (names.length === 1 ? [`${line(names[0], 40)} wants to be your friend`, "Tap to answer."] : [`${names.length} friend requests`, "Tap to answer."]),
    fa: ({ names }) => (names.length === 1 ? [`${line(names[0], 40)} می‌خواهد با شما دوست شود`, "برای پاسخ بزنید."] : [`${fa(names.length)} درخواست دوستی`, "برای پاسخ بزنید."]),
  },
  accepted: {
    en: ({ names }) => [names.length === 1 ? `${line(names[0], 40)} accepted your request` : `${names.length} friends accepted your request`, "You can send each other songs now."],
    fa: ({ names }) => [names.length === 1 ? `${line(names[0], 40)} درخواستتان را پذیرفت` : `${fa(names.length)} نفر درخواستتان را پذیرفتند`, "حالا می‌توانید برای هم آهنگ بفرستید."],
  },
  room: {
    en: ({ name }) => [`${line(name, 40)} wants to listen with you`, "You’ll hear the same songs at the same moment."],
    fa: ({ name }) => [`${line(name, 40)} می‌خواهد با شما گوش کند`, "هر دو یک آهنگ را هم‌زمان می‌شنوید."],
  },
  support: {
    en: () => ["Support answered you", "Tap to read the answer."],
    fa: () => ["پشتیبانی پاسخ داد", "برای خواندن پاسخ بزنید."],
  },
  family: {
    en: ({ name }) => [`${line(name, 40)} invited you to their family`, "Tap to answer."],
    fa: ({ name }) => [`${line(name, 40)} شما را به خانوادهٔ خود دعوت کرد`, "برای پاسخ بزنید."],
  },
  account: {
    en: () => ["You’re in", "Your MiniPlayer account is approved. Tap to start listening."],
    fa: () => ["خوش آمدید", "حساب مینی‌پلیر شما تأیید شد. برای شروع بزنید."],
  },
  plan: {
    en: ({ code, plan, until }, now) => {
      const name = plan === "family" ? "Family" : "Plus";
      if (code === "paid") return [until ? `Payment approved: ${name} until ${date.en.format(until)}` : "Payment approved", "Thank you. Tap to see your plan."];
      if (code === "refused") return ["Your payment wasn’t approved", "Tap to see why."];
      const days = dayOf(until) - dayOf(now);
      return [`Your ${name} ends ${days <= 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days`}`, "Tap to keep it."];
    },
    fa: ({ code, plan, until }, now) => {
      const name = plan === "family" ? "خانواده" : "پلاس";
      if (code === "paid") return [until ? `پرداخت تأیید شد: ${name} تا ${date.fa.format(until)}` : "پرداخت تأیید شد", "سپاسگزاریم. برای دیدن طرح بزنید."];
      if (code === "refused") return ["پرداخت شما تأیید نشد", "برای دیدن دلیل بزنید."];
      const days = dayOf(until) - dayOf(now);
      return [`طرح ${name} شما ${days <= 0 ? "امروز" : days === 1 ? "فردا" : `${fa(days)} روز دیگر`} تمام می‌شود`, "برای ادامه بزنید."];
    },
  },
};

function songLine({ title, artist, note }) {
  const song = [line(title, 80), line(artist, 60)].filter(Boolean).join(" · ");
  const said = line(note, 200);
  return said ? `“${said}”\n${song}` : song;
}

/** { title, body } of a notice of [kind] (a tag of push.js) about [data]. */
export function text(kind, data, lang = "en", now = Date.now()) {
  const [title, body] = TEXTS[kind][lang === "fa" ? "fa" : "en"](data, now);
  return { title, body };
}
