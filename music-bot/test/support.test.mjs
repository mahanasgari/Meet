import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_IMAGE, Support, imageType } from "../src/support.js";
import { handleSupport, handleSupportAdmin } from "../src/support_routes.js";
import { SupportBot } from "../src/support_bot.js";
import { TelegramBot, escClip, supportText } from "../src/telegram_bot.js";
import { renderDownloadPage } from "../src/download_page.js";
import { FAQ, renderFaq } from "../src/faq.js";
import { isHomeOnlyPath } from "../src/home_routes.js";
import { KNOWN_FLAGS } from "../src/feature_flags.js";

const UID = "aaaaaaaaaaaa";
const jpeg = (n = 100) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n)]);
const make = (o = {}) => new Support({ file: ":memory:", ...o });
const code = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return null;
};

test("a message makes one thread; the reply shows as unread until read", async () => {
  const seen = [];
  const s = make({ onUserMessage: (t, m) => seen.push([t.name, m.text]) });
  const { thread } = s.fromUser({ uid: UID, name: "@ali", text: " hi ", log: "boom", version: "1.0", platform: "android" });
  s.fromUser({ uid: UID, name: "@ali", text: "again" });
  assert.deepEqual(seen, [["@ali", "hi"], ["@ali", "again"]]);
  assert.equal(s.list().length, 1);
  assert.equal(s.waiting(), 1);
  assert.equal(s.open(thread.id).messages[0].hasLog, true);
  assert.equal(s.waiting(), 0);
  assert.equal(s.log(1), "boom");
  await s.reply(thread.id, "hello");
  assert.equal(s.unreadFor(UID), 1);
  assert.equal(s.userView(UID, { read: false }).unread, 1);
  assert.deepEqual(s.userView(UID, { after: 2 }).messages.map((m) => [m.from, m.text]), [["support", "hello"]]);
  assert.equal(s.unreadFor(UID), 0);
});

test("limits: per hour, size, type, block", () => {
  let now = 1_000_000;
  const s = make({ perHour: 2, now: () => now });
  assert.equal(code(() => s.fromUser({ uid: UID, text: "  " })), "empty");
  assert.equal(code(() => s.fromUser({ uid: UID, text: "x".repeat(4001) })), "too_long");
  assert.equal(code(() => s.fromUser({ uid: UID, image: jpeg(MAX_IMAGE) })), "image_too_big");
  assert.equal(code(() => s.fromUser({ uid: UID, image: Buffer.from("<svg onload=x>") })), "bad_image");
  const { thread } = s.fromUser({ uid: UID, text: "1" });
  s.fromUser({ uid: UID, image: jpeg() });
  assert.equal(code(() => s.fromUser({ uid: UID, text: "3" })), "slow_down");
  now += 3_600_001;
  s.fromUser({ uid: UID, text: "3" });
  s.setBlocked(thread.id, true);
  assert.equal(code(() => s.fromUser({ uid: UID, text: "4" })), "blocked");
  assert.equal(s.waiting(), 0);
  s.setBlocked(thread.id, false);
  s.fromUser({ uid: UID, text: "4" });
});

test("new bot conversations are capped; the app's aren't", () => {
  const s = make({ newBotThreads: 1 });
  s.fromUser({ chat: "1", text: "a" });
  assert.equal(code(() => s.fromUser({ chat: "2", text: "a" })), "slow_down");
  s.fromUser({ chat: "1", text: "b" });
  s.fromUser({ uid: UID, text: "a" });
});

test("screenshots are only their owner's; deleting the account removes the thread; old files go", () => {
  let now = 1_000_000;
  const s = make({ now: () => now });
  const { message } = s.fromUser({ uid: UID, image: jpeg(), log: "l" });
  assert.equal(imageType(s.image(message.id, { uid: UID }).data), "image/jpeg");
  assert.equal(s.image(message.id, { uid: "bbbbbbbbbbbb" }), null);
  now += 91 * 86_400_000;
  s.prune();
  assert.equal(s.image(message.id), null);
  assert.equal(s.log(message.id), null);
  s.removeAll(UID);
  assert.equal(s.list().length, 0);
  assert.deepEqual(s.userView(UID).messages, []);
});

test("the database survives a restart", () => {
  const file = join(mkdtempSync(join(tmpdir(), "support-")), "support", "support.db");
  const a = new Support({ file });
  a.fromUser({ uid: UID, text: "kept" });
  a.close();
  assert.equal(new Support({ file }).userView(UID).messages[0].text, "kept");
});

function call(handler, { method = "GET", path, body, ...o }) {
  const out = {};
  const res = {
    setHeader() {},
    writeHead: (status, headers) => Object.assign(out, { status, headers }),
    end: (data) => (out.data = data),
  };
  return handler({
    req: { method },
    res,
    url: new URL(path, "http://x"),
    readBody: async () => body,
    sendJson: (_r, status, json) => Object.assign(out, { status, json }),
    log: { error() {} },
    ...o,
  }).then(() => out);
}

test("app routes: switch, identity, send, read, screenshot", async () => {
  const support = make();
  const base = { support, uid: UID, enabled: () => true, name: () => "@ali" };
  const off = await call(handleSupport, { ...base, path: "/support/thread", enabled: () => false });
  assert.deepEqual([off.status, off.json.error], [404, "support_off"]);
  assert.equal((await call(handleSupport, { ...base, uid: null, path: "/support/thread" })).status, 403);
  const sent = await call(handleSupport, { ...base, method: "POST", path: "/support/messages", body: { text: "help", image: jpeg().toString("base64") } });
  assert.equal(sent.status, 200);
  assert.equal(sent.json.message.hasImage, true);
  const img = await call(handleSupport, { ...base, path: `/support/image?id=${sent.json.message.id}` });
  assert.equal(img.headers["Content-Type"], "image/jpeg");
  assert.equal((await call(handleSupport, { ...base, path: "/support/thread" })).json.messages.length, 1);
  assert.equal((await call(handleSupport, { ...base, path: "/support/unread" })).json.unread, 0);
  const bad = await call(handleSupport, { ...base, method: "POST", path: "/support/messages", body: {} });
  assert.deepEqual([bad.status, bad.json.error], [400, "empty"]);
});

test("admin routes: list, open, reply, block", async () => {
  const support = make();
  const { thread } = support.fromUser({ uid: UID, name: "@ali", text: "help", log: "trace" });
  const list = await call(handleSupportAdmin, { support, path: "/admin/api/support" });
  assert.equal(list.json.waiting, 1);
  assert.equal(list.json.threads[0].last, "help");
  assert.equal((await call(handleSupportAdmin, { support, path: `/admin/api/support/thread?id=${thread.id}` })).json.messages.length, 1);
  assert.equal((await call(handleSupportAdmin, { support, path: "/admin/api/support/log?id=1" })).json.log, "trace");
  const r = await call(handleSupportAdmin, { support, method: "POST", path: "/admin/api/support/reply", body: { id: thread.id, text: "ok" } });
  assert.equal(r.json.message.from, "support");
  const b = await call(handleSupportAdmin, { support, method: "POST", path: "/admin/api/support/block", body: { id: thread.id } });
  assert.equal(b.json.thread.blocked, true);
  assert.equal((await call(handleSupportAdmin, { support, method: "POST", path: "/admin/api/support/reply", body: { id: 99, text: "x" } })).status, 404);
});

test("support bot: text and screenshot land in a thread; replies go back; blocked is silent", async () => {
  const support = make();
  const sent = [];
  const fetch = async (url, o) => {
    if (url.includes("/file/")) return new Response(jpeg());
    const method = url.split("/").pop();
    const body = JSON.parse(o.body);
    if (method === "sendMessage") sent.push(body);
    return new Response(JSON.stringify({ ok: true, result: method === "getFile" ? { file_path: "p.jpg" } : {} }));
  };
  const bot = new SupportBot({ token: "t", support, fetch, faqUrl: "https://x/faq" });
  support.sendToChat = (chat, text) => bot.send(chat, text);
  const chat = { id: 5, type: "private" };
  await bot.handle({ chat, text: "/start" });
  assert.match(sent[0].text, /https:\/\/x\/faq/);
  assert.equal(support.list().length, 0);
  bot.quiet.clear();
  await bot.handle({ chat, from: { username: "sara" }, caption: "look", photo: [{ file_id: "a", file_size: 100 }] });
  await bot.handle({ chat, from: { username: "sara" }, text: "more" });
  const [t] = support.list();
  assert.equal(t.name, "@sara (Telegram)");
  assert.equal(support.open(t.id).messages[0].hasImage, true);
  assert.equal(sent.length, 2); // one "got it" a minute
  await support.reply(t.id, "<b>try this</b>");
  assert.equal(sent.at(-1).text, "<b>try this</b>");
  assert.equal(sent.at(-1).parse_mode, undefined);
  support.setBlocked(t.id, true);
  bot.quiet.clear();
  const n = sent.length;
  await bot.handle({ chat, text: "spam" });
  await bot.handle({ chat: { id: -1, type: "group" }, text: "hi" });
  assert.equal(sent.length, n);
});

test("a reply that can't be delivered is not stored", async () => {
  const support = make();
  const { thread } = support.fromUser({ chat: "5", text: "hi" });
  await assert.rejects(support.reply(thread.id, "x"), { code: "not_delivered" });
  assert.equal(support.open(thread.id).messages.length, 1);
});

test("admin bot: posts the message, a Telegram reply answers, Reply and Block buttons", async () => {
  const support = make();
  const bot = new TelegramBot({ token: "t", dir: mkdtempSync(join(tmpdir(), "tg-")), dashboardUrl: "https://d/", commands: {}, chatIds: ["42"] });
  bot.support = support;
  const calls = [];
  let msgId = 100;
  bot.call = async (method, body) => {
    calls.push([method, body]);
    return { message_id: ++msgId };
  };
  const { thread, message } = support.fromUser({ uid: UID, name: "<ali>", text: "a <b>" });
  assert.match(supportText(thread, message), /&lt;ali&gt;[\s\S]*a &lt;b&gt;/);
  assert.equal(await bot.notifySupport(thread, message), true);
  assert.equal(calls[0][1].reply_markup.inline_keyboard[0][0].callback_data, `sp:r:${thread.id}`);
  const me = { id: 42, type: "private" };
  await bot.handle({ chat: me, text: "try now", reply_to_message: { message_id: 101 } });
  assert.equal(support.userView(UID, { read: false }).messages.at(-1).text, "try now");
  // Someone else's chat can't answer.
  await bot.handle({ chat: { id: 7, type: "private" }, text: "evil", reply_to_message: { message_id: 101 } });
  assert.equal(support.userView(UID, { read: false }).messages.length, 2);

  const cq = (data) => ({ id: "1", from: { id: 42 }, message: { chat: me, message_id: 101 }, data });
  await bot.handleCallback(cq(`sp:r:${thread.id}`));
  const prompt = msgId;
  await bot.handle({ chat: me, text: "second", reply_to_message: { message_id: prompt } });
  assert.equal(support.userView(UID, { read: false }).messages.at(-1).text, "second");
  await bot.handleCallback(cq(`sp:b:${thread.id}`));
  assert.equal(support.byId(thread.id).blocked, true);
  await bot.handleCallback(cq(`sp:u:${thread.id}`));
  assert.equal(support.byId(thread.id).blocked, false);
});

test("FAQ: every topic, contact line, unknown language falls back; switch and routing", () => {
  const html = renderFaq({ lang: "xx", bot: "mp_help_bot" });
  assert.deepEqual(FAQ.en.sections.map((s) => s.id), ["install", "sign-in", "payments", "offline", "wont-play"]);
  for (const s of FAQ.en.sections) assert.ok(html.includes(`id="${s.id}"`));
  assert.ok(html.includes("https://t.me/mp_help_bot"));
  assert.ok(!renderFaq().includes("t.me/"));
  assert.ok(KNOWN_FLAGS.support_chat);
  assert.ok(isHomeOnlyPath("/support/thread"));
  assert.ok(!isHomeOnlyPath("/faq"));
});

test("a deleted thread's id is never reused, so an old button can't reach someone else", () => {
  const s = make();
  const a = s.fromUser({ uid: UID, text: "a" }).thread;
  s.linkTelegram("42", 1, a.id);
  s.removeAll(UID);
  const b = s.fromUser({ uid: "bbbbbbbbbbbb", text: "b" }).thread;
  assert.notEqual(b.id, a.id);
  assert.equal(s.byId(a.id), null);
});

test("long text is cut before escaping: no half entity, under Telegram's limit", () => {
  const cut = escClip("&".repeat(100), 23);
  assert.match(cut, /^(&amp;){4}…$/);
  assert.equal(escClip("a<b", 100), "a&lt;b");
  const html = supportText({ source: "app", name: "<".repeat(80) }, { text: "&".repeat(4000), platform: "", version: "" });
  assert.ok(html.length <= 4000);
  assert.ok(!/&(?!amp;|lt;|gt;)/.test(html));
});

test("over everyone: attachments stay under the cap, the bot has a daily quota", () => {
  let now = 1_000_000;
  const s = make({ attachmentBytes: 250, botPerDay: 2, now: () => now });
  const first = s.fromUser({ uid: UID, image: jpeg(100) }).message.id;
  const second = s.fromUser({ chat: "1", image: jpeg(100) }).message.id;
  assert.ok(s.image(first));
  const third = s.fromUser({ chat: "2", image: jpeg(100) }).message.id;
  assert.equal(s.image(first), null);
  assert.ok(s.image(second) && s.image(third));
  assert.equal(code(() => s.fromUser({ chat: "3", text: "x" })), "busy");
  s.fromUser({ uid: UID, text: "the app isn't counted" });
  now += 86_400_001;
  s.fromUser({ chat: "3", text: "x" });
});

test("bot: nothing is downloaded for the blocked or the limited; a lost picture keeps the words", async () => {
  const support = make({ perHour: 2 });
  const sent = [];
  let downloads = 0;
  let broken = false;
  const fetch = async (url, o) => {
    if (url.includes("/file/")) {
      downloads++;
      return broken ? new Response("", { status: 500 }) : new Response(jpeg());
    }
    const method = url.split("/").pop();
    if (method === "sendMessage") sent.push(JSON.parse(o.body).text);
    return new Response(JSON.stringify({ ok: true, result: { file_path: "p.jpg" } }));
  };
  const bot = new SupportBot({ token: "t", support, fetch });
  const chat = { id: 5, type: "private" };
  const photo = [{ file_id: "a", file_size: 100 }];
  const log = console.error;
  console.error = () => {};
  try {
    broken = true;
    await bot.handle({ chat, photo });
    assert.equal(support.list().length, 0);
    assert.match(sent.at(-1), /send it again/);
    bot.quiet.clear();
    await bot.handle({ chat, photo, caption: "the player is stuck" });
  } finally {
    console.error = log;
  }
  const [t] = support.list();
  assert.equal(t.last, "the player is stuck");
  assert.match(sent.at(-1), /message arrived.*send it again/);
  broken = false;
  await bot.handle({ chat, text: "two" });
  downloads = 0;
  await bot.handle({ chat, photo }); // over the hour's limit
  support.setBlocked(t.id, true);
  await bot.handle({ chat, photo });
  assert.equal(downloads, 0);
});

test("support.db is in the home backup", () => {
  const script = readFileSync(new URL("../../deploy/home-backup/mp-home-backup.sh", import.meta.url), "utf8");
  assert.match(script, /^for f in [^\n]* support[ ;]/m);
});

test("the same message sent again (its answer was lost) is one message", async () => {
  const seen = [];
  const s = make({ onUserMessage: (t, m) => seen.push(m.text), perHour: 2 });
  const send = (o) => s.fromUser({ uid: UID, text: "No sound", key: "abcdefgh12345678", ...o }).message.id;
  const first = send();
  assert.equal(send(), first);
  assert.notEqual(s.fromUser({ uid: "bbbbbbbbbbbb", text: "No sound", key: "abcdefgh12345678" }).message.id, first);
  const second = send({ key: "zzzzzzzz12345678" }); // said twice on purpose
  assert.notEqual(second, first);
  assert.equal(send(), first); // also when no more may be sent now
  assert.equal(code(() => s.fromUser({ uid: UID, text: "hi" })), "slow_down");
  assert.equal(seen.length, 3);
  assert.equal(s.userView(UID).messages.length, 2);
});

test("a screenshot is kept without the camera's details", async () => {
  const seg = (m, body) => Buffer.concat([Buffer.from([0xff, m, 0, body.length + 2]), body]);
  const size = Buffer.from([8, 0x05, 0xa0, 0x02, 0x80, 1, 1, 0x11, 0]); // 1440 x 640
  const photo = Buffer.concat([
    Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from("JFIF\0aaaaaaa")), seg(0xe1, Buffer.from("Exif\0\0GPS 35.7 51.4")),
    seg(0xc0, size), seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.alloc(80, 7), Buffer.from([0xff, 0xd9]),
  ]);
  const s = make();
  const post = async (image) => {
    const out = {};
    await handleSupport({
      req: { method: "POST" }, res: {}, url: new URL("http://x/support/messages"), support: s, uid: UID, enabled: () => true, name: () => "@ali",
      readBody: async () => ({ text: "look", image: image.toString("base64") }), sendJson: (_, status, body) => Object.assign(out, { status, body }),
    });
    return out;
  };
  const kept = s.image((await post(photo)).body.message.id, { uid: UID }).data;
  assert.ok(photo.includes("GPS") && !kept.includes("GPS"));
  assert.ok(kept.includes("JFIF") && kept.includes(Buffer.alloc(80, 7)));
  // A picture we can't take apart still arrives, as it is.
  assert.equal((await post(jpeg())).status, 200);
});

test("updating is told as it is on each platform", () => {
  const html = renderFaq();
  assert.ok(!html.includes("updates itself"));
  assert.match(html, /the app tells you when there is a new version\. Tap Update\./);
  assert.match(html, /web app opens the newest version by itself/);
  assert.ok(!renderDownloadPage(null).includes("updates itself"));
});
