import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mkdtempSync } from "./temp_dirs.mjs";
import { ReleasePlan, byVersion, readDay, showDay } from "../src/release_plan.js";
import { TelegramBot } from "../src/telegram_bot.js";

const NOW = Date.parse("2026-12-28T12:00:00Z"); // a Monday
const ITEMS = [
  { id: "one", name: "First <part>", text: "What it does & why", state: "ready", picture: "one.png" },
  { id: "two", name: "Second part", text: "Another", state: "work" },
  { id: "old", name: "Old part", text: "Out", state: "live" },
];

function make({ items = ITEMS, dir = mkdtempSync(join(tmpdir(), "plan-")), now = NOW } = {}) {
  const at = join(dir, "plan");
  mkdirSync(join(at, "pictures"), { recursive: true });
  writeFileSync(join(at, "pictures", "one.png"), "png");
  if (items) writeFileSync(join(at, "items.json"), JSON.stringify({ items }));
  const bot = new TelegramBot({ token: "t", dir, dashboardUrl: "https://example.test/", commands: {}, chatIds: ["7"] });
  const clock = { now };
  bot.plan = new ReleasePlan({ dir: at, now: () => clock.now });
  const sent = [];
  let id = 100;
  bot.call = async (method, body) => (sent.push({ method, ...body }), { message_id: ++id });
  bot.sendPicture = async (chat, pic, text, extra) => (sent.push({ method: "picture", chat_id: chat, pic, text, ...extra }), { message_id: ++id });
  const from = { id: 7, first_name: "Admin" };
  return {
    bot, sent, dir, at, clock, plan: bot.plan,
    say: (text, reply) => bot.handle({ text, chat: { id: 7, type: "private" }, from, ...(reply ? { reply_to_message: { message_id: 1, from: { is_bot: true }, text: reply } } : {}) }),
    press: (data, message = {}, who = 7) => bot.handleCallback({ id: "c", data, from: { ...from, id: who }, message: { message_id: 50, chat: { id: who, type: "private" }, ...message } }),
  };
}
const buttons = (m) => m.reply_markup.inline_keyboard.flat();
const plain = (html) => html.replace(/<[^>]+>/g, "");

test("/plan lists everything as buttons, none longer than Telegram takes", async () => {
  const t = make();
  await t.say("/plan");
  const b = buttons(t.sent[0]);
  assert.deepEqual(b.map((x) => x.text), ["✅ First <part>", "🔨 Second part", "🎉 Old part", "🚀 Versions and dates"]);
  assert.match(t.sent[0].text, /2 without a version/);
  assert.ok(b.every((x) => Buffer.byteLength(x.callback_data) <= 64));
});

test("a part opens with its picture; a version is chosen with two taps and the list shows it", async () => {
  const t = make();
  await t.say("/plan");
  const listId = 101;
  await t.press("pl:i:one");
  const card = t.sent.at(-1);
  assert.equal(card.method, "picture");
  assert.match(card.text, /First &lt;part&gt;.*What it does &amp; why/s);
  await t.press("pl:c:one", { photo: [{}] });
  assert.equal(t.sent.at(-1).method, "editMessageCaption");
  assert.ok(buttons(t.sent.at(-1)).some((x) => x.callback_data === "pl:v:one:2.1"));
  await t.press("pl:v:one:2.1", { photo: [{}] });
  assert.equal(t.plan.answers.items.one.version, "2.1");
  const list = t.sent.at(-1);
  assert.equal(list.message_id, listId);
  assert.ok(buttons(list).some((x) => x.text === "✅ First <part> · 2.1"));
  // Kept on the disk for the next start.
  assert.equal(new ReleasePlan({ dir: t.at }).answers.items.one.version, "2.1");
});

test("a version gets a day, by button or by typing it; a past or wrong day changes nothing", async () => {
  const t = make();
  await t.press("pl:v:two:3.0");
  await t.press("pl:d:3.0");
  const days = buttons(t.sent.at(-1)).filter((x) => x.callback_data.startsWith("pl:t:3.0:2"));
  assert.deepEqual(days[0], { text: "Thu 31 Dec", callback_data: "pl:t:3.0:2026-12-31" });
  assert.equal(days.length, 6);
  await t.press(days[1].callback_data);
  assert.equal(t.plan.answers.versions["3.0"].date, "2027-01-07");
  assert.match(t.sent.at(-1).text, /Thu 7 Jan \(17 Dey\)/);
  assert.match(t.sent.at(-1).text, /Not everything in it is finished/);
  await t.press("pl:od:3.0");
  const question = plain(t.sent.at(-1).text);
  for (const wrong of ["2026-12-01", "2027-02-30", "soon"]) {
    await t.say(wrong, question);
    assert.equal(t.plan.answers.versions["3.0"].date, "2027-01-07", wrong);
  }
  await t.say("2027-1-20", question);
  assert.equal(t.plan.answers.versions["3.0"].date, "2027-01-20");
});

test("a change in the admin's words is kept with the part", async () => {
  const t = make();
  await t.press("pl:n:one");
  await t.say("Bigger <b>cover</b>, please", plain(t.sent.at(-1).text));
  assert.equal(t.plan.answers.items.one.notes[0].text, "Bigger <b>cover</b>, please");
  assert.match(t.plan.cardMessage(ITEMS[0]).text, /Bigger &lt;b&gt;cover/);
});

test("another number: for a part and for a new version; words are refused", async () => {
  const t = make();
  await t.press("pl:o:one");
  const q = plain(t.sent.at(-1).text);
  await t.say("next", q);
  assert.deepEqual(t.plan.versions(), []);
  await t.say("3.10", q);
  assert.equal(t.plan.answers.items.one.version, "3.10");
  await t.press("pl:nv");
  await t.say("3.2", plain(t.sent.at(-1).text));
  assert.deepEqual(t.plan.versions(), ["3.2", "3.10"]);
});

test("left out and back; removing a version frees its parts", async () => {
  const t = make();
  await t.press("pl:v:one:2.1");
  await t.press("pl:s:one");
  assert.deepEqual(t.plan.answers.items.one, { skip: true });
  await t.press("pl:s:one");
  await t.press("pl:v:one:2.1");
  await t.press("pl:r:2.1");
  assert.deepEqual(t.plan.versions(), []);
  assert.equal(t.plan.answers.items.one.version, undefined);
  await t.press("pl:d:2.1");
  assert.equal(t.sent.at(-1).text, "This version is gone");
});

test("only the linked admin's taps and replies count", async () => {
  const t = make();
  await t.press("pl:v:one:2.1", {}, 8);
  await t.bot.handle({ text: "x", chat: { id: 8, type: "private" }, from: { id: 8 }, reply_to_message: { from: { is_bot: true }, text: "plan:note:one" } });
  assert.deepEqual(t.plan.answers.items, {});
  // A person's own message that looks like the question isn't one.
  await t.bot.handle({ text: "x", chat: { id: 7, type: "private" }, from: { id: 7 }, reply_to_message: { from: { is_bot: false }, text: "plan:note:one" } });
  assert.deepEqual(t.plan.answers.items, {});
});

test("one reminder the day before and one on the day, from ten in the morning", async () => {
  const t = make();
  await t.press("pl:v:one:2.1");
  await t.press("pl:t:2.1:2026-12-31");
  t.sent.length = 0;
  const at = async (iso) => {
    t.clock.now = Date.parse(iso);
    await t.plan.remind(t.bot);
    return t.sent.splice(0).map((x) => x.text.split("\n")[0]);
  };
  assert.deepEqual(await at("2026-12-29T12:00:00Z"), []);
  assert.deepEqual(await at("2026-12-30T05:00:00Z"), []); // 08:30 in Tehran
  assert.deepEqual(await at("2026-12-30T07:00:00Z"), ["⏰ Version 2.1 is planned for tomorrow."]);
  assert.deepEqual(await at("2026-12-30T09:00:00Z"), []);
  assert.deepEqual(await at("2026-12-31T07:00:00Z"), ["⏰ Version 2.1 is planned for today."]);
  assert.deepEqual(await at("2027-01-01T07:00:00Z"), []);
});

test("no list yet, a broken list and broken answers: the bot goes on, the answers are kept aside", async () => {
  const t = make({ items: null });
  await t.say("/plan");
  assert.match(t.sent.at(-1).text, /empty/);
  writeFileSync(join(t.at, "items.json"), "{");
  assert.deepEqual(t.plan.items(), []);
  writeFileSync(join(t.at, "answers.json"), "{broken");
  assert.deepEqual(new ReleasePlan({ dir: t.at }).versions(), []);
  const kept = readdirSync(t.at).find((f) => f.startsWith("answers.broken-"));
  assert.equal(readFileSync(join(t.at, kept), "utf8"), "{broken");
  assert.ok(!existsSync(join(t.at, "answers.json")));
});

test("long texts stay inside what a picture's caption takes", () => {
  const t = make();
  const x = { id: "one", name: "N".repeat(200), text: "&".repeat(3000), state: "work" };
  t.plan.answers.items.one = { version: "2.1", notes: [{ text: "<".repeat(900) }] };
  assert.ok(t.plan.cardMessage(x).text.length <= 1024);
});

test("versions in order, days read and shown", () => {
  assert.deepEqual(["3.0", "2.10", "2.1", "2.1.1"].sort(byVersion), ["2.1", "2.1.1", "2.10", "3.0"]);
  assert.equal(readDay("2026-12-28", NOW), "2026-12-28");
  assert.equal(readDay("2026-12-27", NOW), null);
  assert.equal(showDay("2027-03-21", true), "Sun 21 Mar (1 Farvardin)");
});

test("a long list opens as groups; a choice shows in the open group", async () => {
  const items = Array.from({ length: 130 }, (_, i) => ({ id: `p${i}`, name: `Part ${i}`, text: "x", state: "ready", group: i < 20 ? "Friends & co" : `Group ${i % 5}` }));
  const t = make({ items });
  await t.say("/plan");
  const first = t.sent.at(-1);
  assert.deepEqual(buttons(first).map((b) => b.text).slice(0, 2), ["Friends & co · 20 of 20 open", "Group 0 · 22 of 22 open"]);
  assert.match(first.text, /130 of 130 without a version/);
  await t.press("pl:g:0", { message_id: 101 });
  const group = t.sent.at(-1);
  assert.equal(buttons(group).length, 22); // 20 parts, back, versions
  assert.match(group.text, /Friends &amp; co/);
  await t.press("pl:v:p3:3.0", { message_id: 102 });
  const list = t.sent.at(-1);
  assert.equal(list.message_id, 101);
  assert.ok(buttons(list).some((b) => b.text === "✅ Part 3 · 3.0"));
  assert.match(list.text, /19 without a version/);
  await t.press("pl:l", { message_id: 101 });
  assert.ok(buttons(t.sent.at(-1)).some((b) => b.text === "Friends & co · 19 of 20 open"));
  for (const x of items) t.plan.setVersion(x.id, "3.0");
  const all = t.plan.versionMessage("3.0");
  assert.ok(plain(all.text).length < 4096);
  assert.match(all.text, /and 70 more/);
  await t.press("pl:g:99", { message_id: 101 }); // a button of an older list
  assert.ok(buttons(t.sent.at(-1)).some((b) => b.text.startsWith("Friends & co · all 20")));
});

// --- Shown to people: app/next.json ---

const PARTS = [
  { id: "a", name: "Alpha", text: "OWNER-A. Not tried on a phone yet.", say: "People line A.", state: "ready" },
  { id: "b", name: "Beta <b>", text: "OWNER-B", state: "work", picture: "b.png", group: "OWNER-GROUP" },
  { id: "c", name: "Gone out", text: "OWNER-C", say: "Out.", state: "live" },
  ...[1, 2, 3, 4, 5].map((n) => ({ id: `d${n}`, name: `Extra ${n}`, text: "OWNER-D", say: "s".repeat(300), state: "ready" })),
];

function shop(items = PARTS) {
  const dir = mkdtempSync(join(tmpdir(), "plan-"));
  const t = make({ items, dir });
  const out = join(dir, "app", "next.json");
  t.bot.plan = t.plan = new ReleasePlan({ dir: t.at, out, now: () => t.clock.now });
  const file = () => (existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : null);
  const list = () => writeFileSync(join(t.at, "items.json"), JSON.stringify({ items: PARTS }));
  const toast = () => t.sent.filter((x) => x.method === "answerCallbackQuery").at(-1)?.text;
  const last = () => t.sent.filter((x) => x.method !== "answerCallbackQuery").at(-1);
  const show = async (v) => {
    await t.press(`pl:sp:${v}`);
    const yes = buttons(last()).find((b) => b.text === "Yes, show this");
    await t.press(yes.callback_data);
  };
  return { ...t, out, file, list, toast, last, show };
}

test("nothing goes out before the preview and the yes; only names, say lines and the day", async () => {
  const t = shop();
  for (const id of ["a", "b", "c"]) await t.press(`pl:v:${id}:2.1`);
  await t.press("pl:v:d1:3.0");
  await t.press("pl:t:2.1:2027-01-07");
  await t.press("pl:n:a");
  await t.say("OWNER-NOTE", plain(t.last().text));
  await t.press("pl:d:2.1");
  assert.ok(buttons(t.last()).some((b) => b.text === "📣 Show people" && b.callback_data === "pl:sp:2.1"));
  assert.equal(t.file(), null);

  await t.press("pl:sp:2.1");
  const preview = t.last();
  assert.equal(plain(preview.text), "People will read this in the app:\n\nComing next\n\nPlanned for 7 January\nAlpha\nPeople line A.\nBeta &lt;b&gt;\n\nPlans can change.");
  assert.deepEqual(buttons(preview).map((b) => b.text), ["Yes, show this", "◀ Back"]);
  assert.ok(buttons(preview).every((b) => Buffer.byteLength(b.callback_data) <= 64));
  await t.press("pl:d:2.1"); // Back
  assert.equal(t.file(), null);

  await t.show("2.1");
  assert.deepEqual(t.file(), { items: [{ name: "Alpha", text: "People line A.", day: "2027-01-07" }, { name: "Beta <b>", text: "", day: "2027-01-07" }] });
  assert.doesNotMatch(readFileSync(t.out, "utf8"), /OWNER|png|state|ready|work|2\.1|3\.0|Extra/);
  assert.ok(!existsSync(`${t.out}.tmp`));
  assert.match(t.last().text, /People see this version/);
  assert.ok(buttons(t.last()).some((b) => b.text === "🙈 Hide from people"));
  await t.press("pl:vs");
  assert.match(buttons(t.last())[0].text, /^📣 2\.1/);
});

test("five at most, in the order of the versions, and the message says who is left out", async () => {
  const t = shop();
  for (const id of ["d1", "d2", "d3", "d4"]) await t.press(`pl:v:${id}:3.0`);
  for (const id of ["a", "b"]) await t.press(`pl:v:${id}:2.10`);
  await t.show("3.0");
  await t.press("pl:sp:2.10");
  assert.match(t.last().text, /Only 5 are shown\. Left out: Extra 4\./);
  await t.show("2.10");
  const { items } = t.file();
  assert.deepEqual(items.map((x) => x.name), ["Alpha", "Beta <b>", "Extra 1", "Extra 2", "Extra 3"]);
  assert.equal([...items[2].text].length, 90);
  assert.match(t.last().text, /Left out: Extra 4\./);
});

test("a shown version keeps the file up to date by itself", async () => {
  const t = shop();
  await t.press("pl:v:a:2.1");
  await t.show("2.1");
  const names = () => t.file().items.map((x) => x.name);
  await t.press("pl:v:b:2.1"); // a part added: it waits for a new yes
  assert.deepEqual(names(), ["Alpha"]);
  await t.press("pl:d:2.1");
  assert.match(t.last().text, /people don't see it yet: Beta &lt;b&gt;\./);
  assert.ok(buttons(t.last()).some((b) => b.text === "📣 Show the new ones too"));
  await t.show("2.1");
  assert.deepEqual(names(), ["Alpha", "Beta <b>"]);
  assert.doesNotMatch(t.last().text, /don't see it yet/);
  await t.press("pl:t:2.1:2026-12-31");
  assert.equal(t.file().items[0].day, "2026-12-31");
  await t.press("pl:od:2.1");
  await t.say("2027-01-09", plain(t.last().text));
  assert.equal(t.file().items[0].day, "2027-01-09");
  await t.press("pl:t:2.1:0");
  assert.ok(!("day" in t.file().items[0]));
  await t.press("pl:s:b"); // not this one
  assert.deepEqual(names(), ["Alpha"]);
  await t.press("pl:v:b:2.1");
  await t.press("pl:v:b:0"); // taken out
  assert.deepEqual(names(), ["Alpha"]);
  // A new items.json: the part is out.
  writeFileSync(join(t.at, "items.json"), JSON.stringify({ items: PARTS.map((x) => (x.id === "a" ? { ...x, state: "live" } : x)) }));
  t.plan.publish();
  assert.deepEqual(t.file(), { items: [] });
  t.list();
  t.plan.publish();
  assert.deepEqual(names(), ["Alpha"]);
});

test("words changed in the list later stay as they were agreed to, until a new yes", async () => {
  const t = shop();
  await t.press("pl:v:a:2.1");
  await t.show("2.1");
  const before = t.file();
  writeFileSync(join(t.at, "items.json"), JSON.stringify({ items: PARTS.map((x) => (x.id === "a" ? { ...x, name: "Other", say: "Other words" } : x)) }));
  t.plan.publish();
  assert.deepEqual(t.file(), before);
  await t.press("pl:d:2.1");
  assert.match(t.last().text, /people don't see it yet: Other\./);
  await t.show("2.1");
  assert.deepEqual(t.file().items, [{ name: "Other", text: "Other words" }]);
});

test("left out and taken back, or moved away and back: waits for a new yes", async () => {
  const t = shop();
  await t.press("pl:v:a:2.1");
  await t.press("pl:v:b:2.1");
  await t.show("2.1");
  await t.press("pl:s:a");
  await t.press("pl:s:a");
  await t.press("pl:v:a:2.1");
  await t.press("pl:v:b:2.2");
  await t.press("pl:v:b:2.1");
  assert.deepEqual(t.file(), { items: [] });
  await t.show("2.1");
  assert.equal(t.file().items.length, 2);
});

test("half an emoji in the list never goes out; the sixth part is left out, not waiting", async () => {
  const many = Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, name: `Part ${i}`, text: "x", state: "ready", say: "Hi \ud83d" }));
  const t = shop(many);
  for (const x of many) await t.press(`pl:v:${x.id}:2.1`);
  await t.show("2.1");
  assert.equal(t.file().items[0].text, "Hi \ufffd");
  assert.match(t.last().text, /Left out: Part 5/);
  assert.doesNotMatch(t.last().text, /don't see it yet/);
});

test("the nearest day stands first; no day and a day that is over at the end", async () => {
  const t = shop();
  await t.press("pl:v:a:2.1");
  await t.press("pl:v:b:2.2");
  await t.show("2.1");
  await t.show("2.2");
  const names = () => t.file().items.map((x) => x.name);
  assert.deepEqual(names(), ["Alpha", "Beta <b>"]);
  await t.press("pl:t:2.2:2026-12-31");
  assert.deepEqual(names(), ["Beta <b>", "Alpha"]);
  t.clock.now = Date.parse("2027-02-01T09:00:00Z");
  t.plan.publish();
  assert.deepEqual(names(), ["Alpha", "Beta <b>"]);
});

test("five are shown already: a later version gets no yes", async () => {
  const many = Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, name: `Part ${i}`, text: "x", state: "ready" }));
  const t = shop(many);
  for (let i = 0; i < 5; i++) await t.press(`pl:v:m${i}:2.1`);
  await t.show("2.1");
  await t.press("pl:v:m5:2.2");
  await t.press("pl:sp:2.2");
  assert.match(t.last().text, /People see 5 parts already/);
  assert.ok(!buttons(t.last()).some((b) => b.text === "Yes, show this"));
  assert.equal(t.file().items.length, 5);
});

test("hide, and remove the version: an empty list", async () => {
  const t = shop();
  await t.press("pl:v:a:2.1");
  await t.show("2.1");
  await t.press("pl:sh:2.1");
  assert.equal(t.toast(), "Hidden");
  assert.deepEqual(t.file(), { items: [] });
  assert.ok(buttons(t.last()).some((b) => b.text === "📣 Show people"));
  await t.show("2.1");
  await t.press("pl:r:2.1");
  assert.deepEqual(t.file(), { items: [] });
});

test("a yes to words that changed meanwhile shows them again", async () => {
  const t = shop();
  await t.press("pl:v:a:2.1");
  await t.press("pl:sp:2.1");
  const yes = buttons(t.last())[0].callback_data;
  await t.press("pl:v:b:2.1");
  await t.press(yes);
  assert.equal(t.toast(), "It changed. Read it again.");
  assert.match(t.last().text, /Beta/);
  assert.equal(t.file(), null);
});

test("a broken or missing list keeps the file; hiding still empties it", async () => {
  const t = shop();
  for (const [id, v] of [["a", "2.1"], ["b", "3.0"]]) await t.press(`pl:v:${id}:${v}`);
  await t.show("2.1");
  await t.show("3.0");
  const before = readFileSync(t.out, "utf8");
  writeFileSync(join(t.at, "items.json"), "{half");
  assert.equal(t.plan.publish(), true);
  await t.press("pl:t:2.1:2027-01-07");
  assert.equal(readFileSync(t.out, "utf8"), before);
  await t.press("pl:sh:2.1");
  assert.deepEqual(t.file(), { items: [] });
  t.list();
  t.plan.publish();
  assert.deepEqual(t.file().items.map((x) => x.name), ["Beta <b>"]);
});

test("a file that cannot be written: nothing counts as shown, and the bot says so", async () => {
  const t = shop();
  await t.press("pl:v:a:2.1");
  mkdirSync(`${t.out}.tmp`, { recursive: true }); // in the way
  mkdirSync(t.out, { recursive: true });
  await t.show("2.1");
  assert.equal(t.toast(), "Could not save it. Nothing changed.");
  assert.ok(!t.plan.answers.versions["2.1"].shown);
});

test("a version with nothing to show offers no yes; only the admin can show", async () => {
  const t = shop();
  await t.press("pl:v:c:2.1");
  await t.press("pl:sp:2.1");
  assert.deepEqual(buttons(t.last()).map((b) => b.text), ["◀ Back"]);
  await t.press("pl:v:a:3.0");
  await t.press("pl:sp:3.0");
  await t.press(buttons(t.last())[0].callback_data, {}, 8);
  assert.equal(t.file(), null);
});

test("art: only a word of the list, shown in the preview; a new one waits for a yes", async () => {
  const parts = (bell) => [
    { id: "a", name: "Alpha", text: "OWNER-A", say: "Line A.", art: bell, state: "ready" },
    { id: "b", name: "Beta", text: "OWNER-B", art: "rocket", state: "ready" },
    { id: "c", name: "Gamma", text: "OWNER-C", art: "<b>x</b>", state: "ready" },
    { id: "d", name: "Delta", text: "OWNER-D", art: ["bell"], state: "ready" },
  ];
  const t = shop(parts("bell"));
  for (const id of ["a", "b", "c", "d"]) await t.press(`pl:v:${id}:2.1`);
  await t.press("pl:sp:2.1");
  assert.match(plain(t.last().text), /Alpha · picture: bell\nLine A\.\nBeta\nGamma\nDelta\n/);
  await t.show("2.1");
  assert.deepEqual(t.file().items, [{ name: "Alpha", text: "Line A.", art: "bell" }, { name: "Beta", text: "" }, { name: "Gamma", text: "" }, { name: "Delta", text: "" }]);
  assert.equal(t.plan.answers.versions["2.1"].shown[0].art, "bell");

  writeFileSync(join(t.at, "items.json"), JSON.stringify({ items: parts("gift") }));
  t.plan.publish();
  assert.equal(t.file().items[0].art, "bell");
  await t.press("pl:d:2.1");
  assert.match(t.last().text, /people don't see it yet: Alpha\./);
  await t.show("2.1");
  assert.equal(t.file().items[0].art, "gift");
});
