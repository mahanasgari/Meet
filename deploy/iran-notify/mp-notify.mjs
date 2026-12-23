#!/usr/bin/env node
// Sends verification codes for the music server, on bl-iran (Germany can't
// send mail: port 25 is blocked there, and Iranian SMS APIs may refuse
// foreign addresses). Listens on 127.0.0.1:8099; nginx exposes it at
// /_notify/ on the 9443 server, to Germany only. No npm dependencies.
// Codes, numbers and addresses are never logged in full.
//
//   POST /_notify/sms {mobile, code}            -> {ok, status}
//   GET  /_notify/sms/credit                    -> {credit}
//   POST /_notify/mail {to, subject, text, html?} -> {ok}
//
// Env: NOTIFY_KEY, MAIL_FROM (/etc/mp-notify.env); AMOOTSMS_TOKEN,
// AMOOTSMS_OTP_PATTERN (/etc/mp-sms.env).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";

const AMOOT = "https://portal.amootsms.com/rest";
export const DEFAULT_FROM = "MiniPlayer <no-reply@miniplayer.ir>";
const EHLO = "mail.miniplayer.ir";

// --- amootSMS

/**
 * One code by SMS. status: amootSMS's own ("Success" = sent), "unknown" (it
 * sometimes answers nothing and still sends, so never send again by itself),
 * or "error" (not sent).
 */
export async function sendSms({ mobile, code, token, pattern, fetchImpl = fetch, timeoutMs = 20_000 }) {
  const body = new URLSearchParams({
    Mobile: mobile,
    CodeLength: String(code.length),
    OptionalCode: code,
    PatternCodeID: String(pattern),
  });
  let r, text;
  try {
    r = await fetchImpl(`${AMOOT}/SendQuickOTP`, {
      method: "POST",
      headers: { Authorization: token, "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = (await r.text()).trim();
  } catch (e) {
    // Never connected: surely not sent. Anything later: can't know.
    const never = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH"].includes(e?.cause?.code);
    return never ? { ok: false, status: "error" } : { ok: false, status: "unknown" };
  }
  if (!text) return { ok: false, status: "unknown" };
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return { ok: false, status: r.ok ? "unknown" : "error" };
  }
  const status = String(j?.Status || "error").slice(0, 80);
  return { ok: status === "Success", status };
}

/** The account's remaining credit (rial), or null when amootSMS doesn't say. */
export async function smsCredit({ token, fetchImpl = fetch, timeoutMs = 20_000 }) {
  const r = await fetchImpl(`${AMOOT}/AccountStatus`, {
    headers: { Authorization: token },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await r.json().catch(() => null);
  const v = j?.RemaindCredit ?? j?.Data?.RemaindCredit;
  const n = v == null || v === "" ? NaN : Number(v);
  return Number.isFinite(n) ? n : null;
}

// --- Mail through the local postfix

/** Exactly one plain address (nothing that could add a header or a recipient). */
export const isAddress = (s) =>
  typeof s === "string" && s.length <= 254 && /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(s);

/** RFC 2047 encoded words, never splitting a character. */
export function encodeHeader(s) {
  const words = [];
  let part = "";
  for (const ch of String(s)) {
    if (Buffer.byteLength(part + ch) > 42) {
      words.push(part);
      part = "";
    }
    part += ch;
  }
  words.push(part);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString("base64")}?=`).join("\r\n ");
}

const base64Lines = (s) => (Buffer.from(String(s)).toString("base64").match(/.{1,76}/g) || []).join("\r\n");

const part = (type, content) =>
  [`Content-Type: ${type}; charset=utf-8`, "Content-Transfer-Encoding: base64", "", base64Lines(content)].join("\r\n");

/** "Name <a@b>" -> { address, header }. */
function parseFrom(from) {
  const m = /^\s*([^<>\r\n]*?)\s*<([^<>\s]+)>\s*$/.exec(from);
  const address = m ? m[2] : String(from).trim();
  if (!isAddress(address)) throw new Error("bad_mail_from");
  const name = m?.[1].replace(/"/g, "");
  if (!name) return { address, header: address };
  const shown = /^[A-Za-z0-9 _.-]+$/.test(name) ? name : encodeHeader(name);
  return { address, header: `${shown} <${address}>` };
}

export function buildMessage({ from = DEFAULT_FROM, to, subject, text, html, now = new Date() }) {
  const head = [
    `From: ${parseFrom(from).header}`,
    `To: ${to}`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${now.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${randomBytes(16).toString("hex")}@miniplayer.ir>`,
    "MIME-Version: 1.0",
  ];
  if (!html) return `${head.join("\r\n")}\r\n${part("text/plain", text)}\r\n`;
  const b = `mp-${randomBytes(12).toString("hex")}`;
  return [
    ...head,
    `Content-Type: multipart/alternative; boundary="${b}"`,
    "",
    `--${b}`,
    part("text/plain", text),
    `--${b}`,
    part("text/html", html),
    `--${b}--`,
    "",
  ].join("\r\n");
}

export const dotStuff = (s) => s.replace(/(^|\r\n)\./g, "$1..");

/** Hands one message to the SMTP server; rejects unless it was accepted. */
export function sendMail({ to, subject, text, html, from = DEFAULT_FROM, host = "127.0.0.1", port = 25, timeoutMs = 20_000 }) {
  return new Promise((resolve, reject) => {
    if (!isAddress(to)) return reject(new Error("bad_to"));
    const sender = parseFrom(from).address;
    const message = dotStuff(buildMessage({ from, to, subject, text, html }));
    const steps = [
      [null, [220]],
      [`EHLO ${EHLO}`, [250]],
      [`MAIL FROM:<${sender}>`, [250]],
      [`RCPT TO:<${to}>`, [250, 251]],
      ["DATA", [354]],
      [`${message}.`, [250]],
    ];
    let step = 0;
    let buffer = "";
    let done = false;
    const socket = net.createConnection({ host, port });
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) {
        socket.destroy();
        reject(err);
        return;
      }
      socket.end("QUIT\r\n");
      setTimeout(() => socket.destroy(), 2_000).unref();
      resolve();
    };
    const timer = setTimeout(() => finish(new Error("smtp_timeout")), timeoutMs);
    socket.setEncoding("utf8");
    socket.on("error", finish);
    socket.on("close", () => finish(new Error("smtp_closed")));
    socket.on("data", (chunk) => {
      buffer += chunk;
      let end;
      while (!done && (end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).replace(/\r$/, "");
        buffer = buffer.slice(end + 1);
        if (/^\d{3}-/.test(line)) continue; // more lines of this reply follow
        const code = Number(line.slice(0, 3));
        if (!steps[step][1].includes(code)) return finish(new Error(`smtp_${code || "bad_reply"}`));
        if (++step === steps.length) return finish();
        socket.write(`${steps[step][0]}\r\n`);
      }
    });
  });
}

// --- HTTP

const sameKey = (a, b) =>
  timingSafeEqual(createHash("sha256").update(String(a)).digest(), createHash("sha256").update(String(b)).digest());

function readJson(req, limit = 64_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("too_big"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") || {});
      } catch {
        reject(new Error("bad_json"));
      }
    });
    req.on("error", reject);
  });
}

export function createNotifyServer({ env = process.env, fetchImpl = fetch, smtp = {}, log = console } = {}) {
  return http.createServer(async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      if (!env.NOTIFY_KEY || !sameKey(req.headers["x-mp-notify-key"] || "", env.NOTIFY_KEY)) return reply(401, { error: "unauthorized" });
      const path = String(req.url || "").split("?")[0];
      if (req.method === "GET" && path === "/_notify/sms/credit") {
        if (!env.AMOOTSMS_TOKEN) return reply(503, { error: "sms_off" });
        return reply(200, { credit: await smsCredit({ token: env.AMOOTSMS_TOKEN, fetchImpl }) });
      }
      if (req.method === "POST" && path === "/_notify/sms") {
        const { mobile, code } = await readJson(req);
        if (!/^09\d{9}$/.test(String(mobile)) || !/^\d{4,8}$/.test(String(code))) return reply(400, { error: "bad_request" });
        if (!env.AMOOTSMS_TOKEN || !env.AMOOTSMS_OTP_PATTERN) return reply(503, { error: "sms_off" });
        const r = await sendSms({ mobile, code: String(code), token: env.AMOOTSMS_TOKEN, pattern: env.AMOOTSMS_OTP_PATTERN, fetchImpl });
        log.log(`[notify] sms ${mobile.slice(0, 4)}***${mobile.slice(-2)}: ${r.status}`);
        return reply(200, r);
      }
      if (req.method === "POST" && path === "/_notify/mail") {
        const { to, subject, text, html } = await readJson(req);
        if (!isAddress(to) || typeof subject !== "string" || typeof text !== "string" || (html != null && typeof html !== "string"))
          return reply(400, { error: "bad_request" });
        const domain = to.slice(to.indexOf("@") + 1);
        try {
          await sendMail({ ...smtp, to, subject, text, html, from: env.MAIL_FROM || DEFAULT_FROM });
        } catch (e) {
          log.error(`[notify] mail to ***@${domain} failed: ${e.message}`);
          return reply(200, { ok: false });
        }
        log.log(`[notify] mail to ***@${domain} accepted`);
        return reply(200, { ok: true });
      }
      return reply(404, { error: "not_found" });
    } catch (e) {
      const bad = e.message === "bad_json" || e.message === "too_big";
      if (!bad) log.error(`[notify] ${e.name}: request failed`);
      if (!res.headersSent && !res.destroyed) reply(bad ? 400 : 502, { error: bad ? e.message : "failed" });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.NOTIFY_KEY) {
    console.error("[notify] NOTIFY_KEY is not set");
    process.exit(1);
  }
  createNotifyServer().listen(8099, "127.0.0.1", () => console.log("[notify] listening on 127.0.0.1:8099"));
}
