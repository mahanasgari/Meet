import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { ContentReports, PAGES, cleanContentReport, handleLegal, legalConfig, renderPage } from "../src/legal_pages.js";
import { isHomeOnlyPath, proxyToHome } from "../src/home_routes.js";
import { Payments, refundDays } from "../src/payments.js";
import { AccountStore } from "../src/accounts.js";
import { parsePrices } from "../src/pay_prices.js";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENV = { LEGAL_PAGES: "1", LEGAL_FA: "1", LEGAL_PROVIDER_NAME: "Test <Person>", LEGAL_CONTACT: "help@example.org", LEGAL_REFUND_DAYS: "3", LEGAL_TAKEDOWN_DAYS: "5" };
const GOOD = { kind: "offensive", type: "song", target: "Some song", details: "Why it is wrong" };

async function serve(t, opts) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (await handleLegal({ req, res, url, ip: "1.2.3.4", ...opts })) return;
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    get: (p) => fetch(base + p),
    post: (p, fields) => fetch(base + p, { method: "POST", body: new URLSearchParams(fields) }),
  };
}

test("off unless switched on with every value set", () => {
  assert.equal(legalConfig({}), null);
  assert.equal(legalConfig({ ...ENV, LEGAL_PAGES: "0" }), null);
  assert.equal(legalConfig({ ...ENV, LEGAL_CONTACT: " " }), null);
  assert.equal(legalConfig(ENV).CONTACT, "help@example.org");
});

test("every page renders in both languages with no placeholder left", () => {
  const vars = legalConfig(ENV);
  for (const page of PAGES) {
    for (const lang of ["en", "fa"]) {
      const html = renderPage(page, lang, vars);
      assert.ok(!html.includes("{{"), `${page}.${lang}`);
      assert.ok(!html.includes("Form fields") && !html.includes("فیلدهای فرم"));
      assert.ok(html.includes(`dir="${lang === "fa" ? "rtl" : "ltr"}"`));
      assert.ok(!html.includes("gradient") && !html.includes("<Person>"));
    }
  }
  const dir = new URL("../src/legal/", import.meta.url);
  assert.equal(readdirSync(dir).length, PAGES.length * 2);
  for (const f of readdirSync(dir)) assert.match(readFileSync(new URL(f, dir), "utf8"), /(Version 1\.0|نسخهٔ ۱٫۰) · /);
});

test("Persian stays hidden until LEGAL_FA=1", async (t) => {
  const on = await serve(t, { vars: legalConfig({ ...ENV, LEGAL_FA: "" }), reports: new ContentReports({ file: ":memory:" }) });
  const html = await (await on.get("/terms?lang=fa")).text();
  assert.match(html, /<html lang="en"/);
  assert.doesNotMatch(html, /[\u0600-\u06ff]/);
});

test("pages are served, and nothing is when off", async (t) => {
  const on = await serve(t, { vars: legalConfig(ENV), reports: new ContentReports({ file: ":memory:" }) });
  const res = await on.get("/web/terms?lang=fa");
  assert.equal(res.status, 200);
  assert.match(await res.text(), /شرایط استفاده/);
  assert.equal((await on.get("/other")).status, 404);
  const off = await serve(t, { vars: null, reports: null });
  assert.equal((await off.get("/privacy")).status, 404);
  assert.equal((await off.post("/report", GOOD)).status, 404);
});

test("a report is stored and the operator told, without the sender's contact", async (t) => {
  const reports = new ContentReports({ file: ":memory:" });
  const notes = [];
  const s = await serve(t, { vars: legalConfig(ENV), reports, notify: async (m) => notes.push(m) });
  const res = await s.post("/report", { ...GOOD, target: "آهنگ", contact: "me@example.org" });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /received your report/);
  assert.equal(reports.list()[0].target, "آهنگ");
  assert.equal(notes.length, 1);
  assert.ok(notes[0].includes("#1") && !notes[0].includes("me@example.org"));
  assert.ok(reports.close(1, "hidden"));
  assert.ok(!reports.close(1, "again"));
  assert.equal(reports.list()[0].note, "hidden");
});

test("bad reports, robots and floods are not stored", async (t) => {
  const reports = new ContentReports({ file: ":memory:", perAddress: 2 });
  const s = await serve(t, { vars: legalConfig(ENV), reports });
  const bad = await s.post("/report", { ...GOOD, details: "", target: `"><script>` });
  assert.equal(bad.status, 400);
  assert.ok(!(await bad.text()).includes("<script>"));
  assert.equal((await s.post("/report", { ...GOOD, kind: "copyright" })).status, 400);
  assert.equal((await s.post("/report", { ...GOOD, details: "x".repeat(60_000) })).status, 400);
  assert.equal((await s.post("/report", { ...GOOD, website: "spam" })).status, 200);
  assert.equal(reports.list().length, 0);
  assert.equal((await s.post("/report", GOOD)).status, 200);
  assert.equal((await s.post("/report", GOOD)).status, 200);
  assert.equal((await s.post("/report", GOOD)).status, 429);
  assert.equal(reports.list().length, 2);
});

test("the daily ceiling holds across addresses; long Persian text is allowed", () => {
  const reports = new ContentReports({ file: ":memory:", perDay: 1 });
  const { report } = cleanContentReport({ ...GOOD, details: "ی".repeat(4000) });
  assert.ok(report);
  assert.equal(reports.add(report, { ip: "a" }), 1);
  assert.equal(reports.add(report, { ip: "b" }), null);
});

test("mirrors hand the legal pages to home", () => {
  for (const p of ["/privacy", "/terms", "/refunds", "/report", "/web/report"]) assert.ok(isHomeOnlyPath(p), p);
});

test("a JSON body with objects for fields is refused, not left hanging", async (t) => {
  const reports = new ContentReports({ file: ":memory:" });
  const s = await serve(t, { vars: legalConfig(ENV), reports });
  for (const body of [{ target: { toString: 1 } }, { ...GOOD, details: "", name: { toString: 1 }, website: { toString: 1 } }, null, 5]) {
    const res = await fetch(s.base + "/report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal(reports.list().length, 0);
});

test("copyright has its own daily quota", () => {
  const reports = new ContentReports({ file: ":memory:", perDay: 1, copyrightPerDay: 1 });
  const other = cleanContentReport(GOOD).report;
  const own = { ...other, kind: "copyright" };
  assert.ok(reports.add(other, { ip: "a" }));
  assert.equal(reports.add(other, { ip: "b" }), null);
  assert.ok(reports.add(own, { ip: "c" }));
  assert.equal(reports.add(own, { ip: "d" }), null);
});

test("alerts stop after 20 a day with one summary", async (t) => {
  let time = Date.now();
  const reports = new ContentReports({ file: ":memory:", perAddress: 100, now: () => time });
  const notes = [];
  const s = await serve(t, { vars: legalConfig(ENV), reports, notify: async (m) => notes.push(m) });
  for (let i = 0; i < 23; i++) assert.equal((await s.post("/report", GOOD)).status, 200);
  assert.equal(notes.length, 21);
  assert.match(notes[20], /More content reports are waiting/);
  time += 86_400_000;
  await s.post("/report", GOOD);
  assert.match(notes[21], /Content report #24/);
});

test("the report list pages, and can start at the oldest open one", () => {
  const reports = new ContentReports({ file: ":memory:" });
  const { report } = cleanContentReport(GOOD);
  for (let i = 0; i < 4; i++) reports.add(report);
  reports.close(1);
  const ids = (o) => reports.list(o).map((r) => r.id);
  assert.deepEqual(ids(), [4, 3, 2, 1]);
  assert.deepEqual(ids({ oldest: true, limit: 2 }), [2, 3]);
  assert.deepEqual(ids({ oldest: true, limit: "2", offset: "2" }), [4, 1]);
  assert.deepEqual({ ...reports.counts() }, { total: 4, open: 3 });
});

test("refund window: 3 days unless set, the same in the page and the price list", () => {
  const warned = [];
  const log = { warn: (m) => warned.push(m) };
  assert.equal(refundDays({}, log), 3);
  assert.equal(refundDays({ LEGAL_REFUND_DAYS: "3" }, log), 3);
  assert.equal(warned.length, 0);
  assert.equal(refundDays({ LEGAL_REFUND_DAYS: "7" }, log), 7);
  assert.equal(refundDays({ LEGAL_REFUND_DAYS: "soon" }, log), 3);
  assert.equal(warned.length, 2);
  assert.equal(legalConfig({ ...ENV, LEGAL_REFUND_DAYS: "" }).REFUND_DAYS, "3");
  const dir = mkdtempSync(join(tmpdir(), "legal-"));
  const prices = parsePrices({});
  const pay = new Payments({ file: join(dir, "pay", "p.db"), accounts: new AccountStore({ dir }), prices: () => prices, refundWindowDays: 7 });
  assert.equal(pay.priceList(null).refundHours, 168);
});

test("Persian pages write the day counts in Persian digits, not the contact's", () => {
  const vars = { ...legalConfig(ENV), CONTACT: "help2@example.org" };
  const fa = renderPage("refunds", "fa", vars);
  assert.ok(fa.includes("۳ روز") && !fa.includes("3 روز") && fa.includes("help2@example.org"));
  assert.ok(renderPage("report", "fa", vars).includes("۵ روز"));
  assert.ok(renderPage("refunds", "en", vars).includes("3 days"));
});

test("a mirror keeps the page's Content-Security-Policy", async () => {
  const headers = {};
  const res = { writeHead: (_, h) => Object.assign(headers, h), end() {} };
  await proxyToHome({
    fetchImpl: async () => new Response(null, { headers: { "content-security-policy": "default-src 'none'" } }),
    homeUrl: "http://home",
    req: { method: "GET", headers: {} },
    res,
    url: new URL("http://x/privacy"),
  });
  assert.equal(headers["content-security-policy"], "default-src 'none'");
});

test("push services are named only once notifications are on for everyone (docs/push.md, last step)", () => {
  const pages = ["../src/legal/privacy.en.md", "../src/legal/privacy.fa.md", "../../deploy/iran-front/legal/privacy.html"];
  for (const p of pages) assert.doesNotMatch(readFileSync(new URL(p, import.meta.url), "utf8"), /push service|Mozilla|موزیلا/, p);
  const step = readFileSync(new URL("../docs/push.md", import.meta.url), "utf8");
  assert.match(step, /push service\. It gets a technical address/);
  assert.match(step, /موزیلا/);
});

test("many reports from the public form leave room for those from the app", () => {
  const r = new ContentReports({ file: ":memory:", perAddress: 1e6, perDay: 3 });
  const web = { kind: "other", type: "other", target: "t", details: "d", name: "", contact: "" };
  while (r.add(web) !== null);
  const one = { ...web, item: { k: "words", id: 1, uid: "a", show: {} } };
  assert.ok(r.add(one));
  while (r.add(one) !== null);
  assert.equal(r.counts().total, 6, "they have a ceiling too");
  assert.equal(r.things(), 4, "the reports of one thing count once");
  assert.ok(!("item" in r.list()[0]), "the older list is as it was");
});
