// /privacy, /terms, /refunds and /report, in English and Persian (?lang=fa),
// plus the reports the /report form sends (content that breaks rights or rules).
// The texts are the markdown files in ./legal; the provider's name, contact and
// day counts come from the environment, never from this (public) repo. Nothing
// is served until LEGAL_PAGES=1 and they are set (the refund window has a
// default: the one the payments use).
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RateLimiter } from "./invites.js";
import { refundDays } from "./payments.js";
import { keyOf } from "./moderation.js";

export const PAGES = ["privacy", "terms", "refunds", "report"];
export const LEGAL_PATH = /^(?:\/web)?\/(privacy|terms|refunds|report)$/;
export const VARS = ["PROVIDER_NAME", "CONTACT", "TAKEDOWN_DAYS"];
export const KINDS = ["copyright", "offensive", "private", "impersonation", "other"];
export const TYPES = ["song", "upload", "playlist", "photo", "account", "other"];
const LIMITS = { target: 500, details: 4000, name: 120, contact: 200 };
const MAX_BODY = 48_000; // 4000 Persian letters, form-encoded, fit

/** The values the texts need, from LEGAL_*; null when the pages stay off. */
export function legalConfig(env = process.env) {
  if (env.LEGAL_PAGES !== "1") return null;
  const vars = {};
  for (const k of VARS) {
    const v = String(env[`LEGAL_${k}`] || "").trim();
    if (!v) return null;
    vars[k] = v;
  }
  vars.REFUND_DAYS = String(refundDays(env));
  // The Persian pages are shown only once the owner publishes Persian.
  vars.FA = env.LEGAL_FA === "1" ? "1" : "";
  return vars;
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The little markdown these texts use: #, ##, - lists, paragraphs, **bold**, [links](page). */
export function markdownToHtml(md, lang = "en") {
  const inline = (s) =>
    esc(s)
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\[([^\]]+)\]\(([a-z]+)\)/g, (_, text, page) => `<a href="${page}${lang === "fa" ? "?lang=fa" : ""}">${text}</a>`);
  return md
    .split("<!-- form -->")[0] // the rest describes the form, for the drafts only
    .trim()
    .split(/\n{2,}/)
    .map((block) => {
      if (block.startsWith("## ")) return `<h2>${inline(block.slice(3))}</h2>`;
      if (block.startsWith("# ")) return `<h1>${inline(block.slice(2))}</h1>`;
      if (block.startsWith("- ")) return `<ul>${block.split("\n").map((l) => `<li>${inline(l.slice(2))}</li>`).join("")}</ul>`;
      return `<p>${inline(block)}</p>`;
    })
    .join("\n");
}

const TEXT = {
  en: {
    other: "فارسی", formTitle: "Send a report", kind: "What is wrong", type: "What it is",
    target: "Link, song name and artist, or username", details: "Explain the problem",
    name: "Your name (needed for copyright)", contact: "Email or Telegram for our answer (needed for copyright)",
    confirm: "I own the rights, or I am allowed to act for the owner, and what I wrote is true (needed for copyright).",
    send: "Send report", sent: "Thank you. We received your report. Its number is",
    kinds: ["Copyright", "Illegal or offensive content", "Private information", "Impersonation", "Something else"],
    types: ["Song", "Uploaded file", "Playlist", "Photo", "Account", "Something else"],
    errors: {
      missing: "Please choose what is wrong and what it is, and fill in the link or name and the explanation.",
      copyright: "A copyright report needs your name, a contact and the confirmation.",
      too_long: "Some text is too long.",
      too_many: "Too many reports right now. Please try again later.",
    },
    nav: ["Privacy", "Terms", "Refunds", "Report"],
  },
  fa: {
    other: "English", formTitle: "ارسال گزارش", kind: "مشکل چیست", type: "نوع مورد",
    target: "پیوند، نام آهنگ و خواننده، یا نام کاربری", details: "توضیح مشکل",
    name: "نام شما (برای حق نشر الزامی است)", contact: "ایمیل یا تلگرام برای پاسخ (برای حق نشر الزامی است)",
    confirm: "صاحب حق هستم یا از طرف او اجازه دارم و آنچه نوشته‌ام درست است (برای حق نشر الزامی است).",
    send: "ارسال گزارش", sent: "سپاسگزاریم. گزارش شما دریافت شد. شمارهٔ آن",
    kinds: ["حق نشر", "محتوای غیرقانونی یا توهین‌آمیز", "اطلاعات خصوصی", "جعل هویت", "سایر"],
    types: ["آهنگ", "فایل بارگذاری‌شده", "فهرست پخش", "عکس", "حساب کاربری", "سایر"],
    errors: {
      missing: "لطفاً مشکل و نوع مورد را انتخاب کنید و پیوند یا نام و توضیح را بنویسید.",
      copyright: "گزارش حق نشر به نام، راه تماس و تأیید شما نیاز دارد.",
      too_long: "بخشی از متن بیش از اندازه بلند است.",
      too_many: "اکنون گزارش‌ها زیاد است. لطفاً بعداً دوباره تلاش کنید.",
    },
    nav: ["حریم خصوصی", "شرایط استفاده", "بازپرداخت", "گزارش محتوا"],
  },
};

const STYLE = `
:root { color-scheme: light dark; --bg:#f6f5f2; --card:#fff; --fg:#141416; --muted:#6b6b72; --line:#e4e2dd; --accent:#d81e47; --on:#fff; }
@media (prefers-color-scheme: dark) { :root { --bg:#0d0d0f; --card:#1a1a1e; --fg:#f2f2f4; --muted:#9a9aa3; --line:#2a2a30; --accent:#ff4d6d; --on:#14060a; } }
* { box-sizing:border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:16px/1.7 system-ui,-apple-system,"Segoe UI",Roboto,Vazirmatn,Tahoma,sans-serif; }
main { max-width:720px; margin:0 auto; padding:28px 18px 64px; overflow-wrap:break-word; }
header, nav { display:flex; flex-wrap:wrap; gap:14px; justify-content:space-between; font-size:14px; }
nav { justify-content:flex-start; margin-top:44px; border-top:1px solid var(--line); padding-top:18px; }
a { color:var(--accent); }
h1 { font-size:28px; line-height:1.3; margin:28px 0 4px; }
h2 { font-size:18px; margin:28px 0 6px; }
form { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:4px 16px 18px; margin-top:28px; }
label { display:block; margin-top:14px; }
input, select, textarea { width:100%; margin-top:4px; padding:10px; font:inherit; color:var(--fg); background:var(--bg); border:1px solid var(--line); border-radius:8px; }
input[type=checkbox] { width:auto; margin-inline-end:8px; }
button { margin-top:18px; padding:11px 22px; font:inherit; font-weight:600; border:0; border-radius:10px; background:var(--accent); color:var(--on); cursor:pointer; }
.notice { background:var(--card); border:2px solid var(--accent); border-radius:12px; padding:12px 16px; margin-top:24px; }
.trap { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); }`;

function form(lang, values) {
  const t = TEXT[lang];
  const v = (k) => esc(values[k]);
  const select = (name, keys, labels) =>
    `<label>${t[name]}<select name="${name}" required><option value=""></option>${keys
      .map((k, i) => `<option value="${k}"${values[name] === k ? " selected" : ""}>${labels[i]}</option>`)
      .join("")}</select></label>`;
  return `<form method="post" action="report${lang === "fa" ? "?lang=fa" : ""}">
<h2>${t.formTitle}</h2>
${select("kind", KINDS, t.kinds)}
${select("type", TYPES, t.types)}
<label>${t.target}<input name="target" dir="auto" required maxlength="${LIMITS.target}" value="${v("target")}"></label>
<label>${t.details}<textarea name="details" dir="auto" rows="6" required maxlength="${LIMITS.details}">${v("details")}</textarea></label>
<label>${t.name}<input name="name" dir="auto" maxlength="${LIMITS.name}" value="${v("name")}"></label>
<label>${t.contact}<input name="contact" dir="auto" maxlength="${LIMITS.contact}" value="${v("contact")}"></label>
<label><input type="checkbox" name="confirm" value="1"${values.confirm ? " checked" : ""}>${t.confirm}</label>
<div class="trap" aria-hidden="true"><input name="website" tabindex="-1" autocomplete="off"></div>
<button type="submit">${t.send}</button>
</form>`;
}

// Day counts only: digits in a name or an address must stay as typed.
const faDigits = (s) => String(s).replace(/[0-9]/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[d]);

export function renderPage(page, lang, vars, { values = {}, error = null, sent = null } = {}) {
  const t = TEXT[lang];
  const md = readFileSync(new URL(`./legal/${page}.${lang}.md`, import.meta.url), "utf8")
    .replace(/\{\{([A-Z_]+)\}\}/g, (all, k) => (vars[k] === undefined ? all : lang === "fa" && k.endsWith("_DAYS") ? faDigits(vars[k]) : vars[k]));
  const q = lang === "fa" ? "?lang=fa" : "";
  let body = markdownToHtml(md, lang);
  if (page === "report") {
    const note = sent ? `${t.sent} ${sent}.` : error ? t.errors[error] : "";
    if (note) body = `<p class="notice" role="status">${esc(note)}</p>\n${body}`;
    if (!sent) body += `\n${form(lang, values)}`;
  }
  return `<!doctype html>
<html lang="${lang}" dir="${lang === "fa" ? "rtl" : "ltr"}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${/<h1>(.*?)<\/h1>/.exec(body)?.[1] || "MiniPlayer"} · MiniPlayer</title>
<style>${STYLE}</style></head>
<body><main>
<header><strong>MiniPlayer</strong>${vars.FA ? `<a href="${page}${lang === "fa" ? "" : "?lang=fa"}">${t.other}</a>` : ""}</header>
${body}
<nav>${PAGES.map((p, i) => `<a href="${p}${q}">${t.nav[i]}</a>`).join("")}</nav>
</main></body></html>`;
}

/** A report from the form (or JSON), checked: { report } or { error }. */
export function cleanContentReport(input) {
  const str = (k) => (typeof input?.[k] === "string" ? input[k].replace(/\r\n/g, "\n").trim() : "");
  const r = {
    kind: str("kind"), type: str("type"), target: str("target"), details: str("details"),
    name: str("name"), contact: str("contact"), confirm: Boolean(input?.confirm),
  };
  if (!KINDS.includes(r.kind) || !TYPES.includes(r.type) || !r.target || !r.details) return { error: "missing" };
  if (Object.entries(LIMITS).some(([k, max]) => r[k].length > max)) return { error: "too_long" };
  if (r.kind === "copyright" && !(r.name && r.contact && r.confirm)) return { error: "copyright" };
  return { report: r };
}

/** The log of content reports (kept after they are closed). No addresses stored. */
export class ContentReports {
  constructor({ file, now = Date.now, perAddress = 10, perDay = 200, copyrightPerDay = 100, alertsPerDay = 20 }) {
    this.now = now;
    // The daily ceilings also hold when addresses can't be told apart.
    // Copyright has its own, and so have reports from inside the app, so a
    // flood of other reports can't shut them out.
    this.byAddress = new RateLimiter(perAddress, 3_600_000);
    this.others = new RateLimiter(perDay, 86_400_000);
    this.copyright = new RateLimiter(copyrightPerDay, 86_400_000);
    this.inApp = new RateLimiter(perDay, 86_400_000);
    this.alertsPerDay = alertsPerDay;
    this.alerts = { since: -Infinity, count: 0 };
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=TRUNCATE; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS content_reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, lang TEXT NOT NULL,
        kind TEXT NOT NULL, type TEXT NOT NULL, target TEXT NOT NULL, details TEXT NOT NULL,
        name TEXT NOT NULL, contact TEXT NOT NULL, confirmed INTEGER NOT NULL,
        closed_at INTEGER, note TEXT)`);
    // item: the reported thing, set by the app's own routes only; key: one
    // name for it, so that the reports of one thing stand together.
    const have = new Set(this.db.prepare("PRAGMA table_info(content_reports)").all().map((c) => c.name));
    for (const column of ["item", "key"]) if (!have.has(column)) this.db.exec(`ALTER TABLE content_reports ADD COLUMN ${column} TEXT`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS content_reports_open ON content_reports(key) WHERE closed_at IS NULL;`);
  }

  /** The new report's number, or null when there are too many. */
  add(r, { ip = "", lang = "en" } = {}) {
    const now = this.now();
    const day = r.kind === "copyright" ? this.copyright : r.item ? this.inApp : this.others;
    if (!this.byAddress.hit(ip, now) || !day.hit("all", now)) return null;
    const out = this.db
      .prepare("INSERT INTO content_reports (at, lang, kind, type, target, details, name, contact, confirmed, item, key) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(now, lang, r.kind, r.type, r.target, r.details, r.name, r.contact, r.confirm ? 1 : 0, r.item ? JSON.stringify(r.item) : null, keyOf(r.item));
    return Number(out.lastInsertRowid);
  }

  /** What to tell the operator now: "report", once "more" after the day's last one, then nothing. */
  alert() {
    const now = this.now();
    if (now - this.alerts.since >= 86_400_000) this.alerts = { since: now, count: 0 };
    const n = ++this.alerts.count;
    return n <= this.alertsPerDay ? "report" : n === this.alertsPerDay + 1 ? "more" : null;
  }

  /** A page of reports, open ones first; newest first unless [oldest]. */
  list({ offset = 0, limit = 100, oldest = false } = {}) {
    const n = Math.min(500, Math.max(1, Math.floor(Number(limit)) || 100));
    const skip = Math.max(0, Math.floor(Number(offset)) || 0);
    return this.db
      .prepare(`SELECT * FROM content_reports ORDER BY closed_at IS NOT NULL, id ${oldest ? "ASC" : "DESC"} LIMIT ? OFFSET ?`)
      .all(n, skip)
      .map(({ item, key, ...r }) => r);
  }

  /** The open ones, the newest first. */
  open(limit = 500) {
    return this.db.prepare("SELECT * FROM content_reports WHERE closed_at IS NULL ORDER BY id DESC LIMIT ?").all(limit);
  }

  /** How many reported things wait: the reports of one thing count once. */
  things() {
    return this.db.prepare("SELECT COUNT(DISTINCT COALESCE(key, id)) AS n FROM content_reports WHERE closed_at IS NULL").get().n;
  }

  get(id) {
    return this.db.prepare("SELECT * FROM content_reports WHERE id = ?").get(id) ?? null;
  }

  /** Closes [r] and every other open report of the same thing. */
  closeSame(r, note) {
    if (!r.key) return void this.close(r.id, note);
    this.db.prepare("UPDATE content_reports SET closed_at = ?, note = ? WHERE key = ? AND closed_at IS NULL").run(this.now(), note, r.key);
  }

  counts() {
    return this.db.prepare("SELECT COUNT(*) AS total, COUNT(*) - COUNT(closed_at) AS open FROM content_reports").get();
  }

  /** Records what was done; false when there is no such open report. */
  close(id, note = "") {
    return this.db.prepare("UPDATE content_reports SET closed_at = ?, note = ? WHERE id = ? AND closed_at IS NULL")
      .run(this.now(), String(note).slice(0, 500), Number(id) || 0).changes === 1;
  }
}

function readForm(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
    });
    req.on("end", () => {
      if (size > MAX_BODY) return resolve(null);
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(String(req.headers["content-type"] || "").startsWith("application/json")
          ? JSON.parse(text)
          : Object.fromEntries(new URLSearchParams(text)));
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => resolve(null));
  });
}

/** Answers a legal page or the report form; false when it isn't one (or they're off). */
export async function handleLegal({ req, res, url, vars, reports, ip, notify = async () => {} }) {
  const page = LEGAL_PATH.exec(url.pathname)?.[1];
  if (!page || !vars) return false;
  const lang = vars.FA && url.searchParams.get("lang") === "fa" ? "fa" : "en";
  const send = (status, opts) => {
    const html = renderPage(page, lang, vars, opts); // a throw here can still become a 500
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    });
    res.end(req.method === "HEAD" ? undefined : html);
    return true;
  };
  if (req.method === "GET" || req.method === "HEAD") return send(200);
  if (req.method !== "POST" || page !== "report" || !reports) return false;
  const raw = await readForm(req);
  if (!raw) return send(400, { error: "too_long" });
  // Text only: a JSON body can put anything under a field's name.
  const body = Object.fromEntries(Object.entries(Object(raw)).map(([k, v]) => [k, typeof v === "string" ? v : ""]));
  // The hidden field only a robot fills: thank it and keep nothing.
  if (body.website) return send(200, { sent: 1 });
  const { report, error } = cleanContentReport(body);
  if (error) return send(400, { error, values: body });
  const id = reports.add(report, { ip, lang });
  if (id === null) return send(429, { error: "too_many", values: body });
  const alert = reports.alert();
  // No name or contact in the chat: they stay in the report log.
  const text =
    alert === "report" ? `🚩 Content report #${id}: ${report.kind} (${report.type})\n${report.target.slice(0, 200)}\n${report.details.slice(0, 300)}`
    : alert === "more" ? `🚩 More content reports are waiting (${reports.counts().open} open). No more alerts for them today.`
    : null;
  if (text) notify(text)?.catch?.(() => {});
  return send(200, { sent: id });
}
