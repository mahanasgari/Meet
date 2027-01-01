// The talk of two friends (talks.js, presence.js), looked at from outside:
// what one of them does for themselves, what is deleted, wrong clocks,
// strange texts, and copies of the database from before.
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AccountStore } from "../src/accounts.js";
import { Friends } from "../src/friends.js";
import { Presence } from "../src/presence.js";
import { REACTIONS, TEXT_DAYS, cleanText } from "../src/talks.js";
import { reportText } from "../src/talk_routes.js";
import { mkdtempSync } from "./temp_dirs.mjs";

const DAY = 86_400_000;
const U = { ali: "aaaaaaaaaaaa", bahar: "bbbbbbbbbbbb", cyrus: "cccccccccccc" };
const { ali, bahar, cyrus } = U;
const song = (n) => ({ id: `yt_${String(n).padStart(11, "0")}`, title: `Song ${n}`, artist: "Ebi", d: 200 });

/** Ali is friends with bahar and cyrus; all of them have the new app, and no limits. */
const make = ({ file = ":memory:" } = {}) => {
  const accounts = new AccountStore({ dir: mkdtempSync(join(tmpdir(), "apart-")) });
  for (const [n, uid] of Object.entries(U)) accounts.data.users[n] = { uid };
  const clock = { t: 1_800_000_000_000 };
  const f = new Friends({ file, accounts, on: () => true, now: () => clock.t });
  const befriend = (name) => {
    f.act(ali, { action: "request", user: name });
    f.act(U[name], { action: "accept", user: "ali" });
  };
  befriend("bahar");
  befriend("cyrus");
  for (const uid of Object.values(U)) f.talks.opened(uid);
  for (const l of [f.talks.minute, f.talks.day, f.talks.reacting, f.songs.sending, f.privacy.changing]) l.limit = Infinity;
  let n = 0;
  const cid = () => String(++n).padStart(16, "0");
  return { f, t: f.talks, clock, befriend, cid, say: (from, to, text, o = {}) => ((clock.t += 1000), f.talks.send(from, to, { cid: cid(), text, ...o }).item) };
};
/** The same "random" numbers each time. */
const dice = (seed) => () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

test("whatever bahar does for herself, every answer to ali is the same as without it", () => {
  for (let seed = 1; seed <= 6; seed++) {
    const r = dice(seed), pick = (a) => a[Math.floor(r() * a.length)];
    const worlds = [make(), make()]; // only in the first one she does those things
    const start = worlds[0].t.page(ali, bahar).cursor;
    const answers = ({ f, t }) => JSON.stringify([
      t.page(ali, bahar, { limit: 100 }), t.page(ali, bahar, { limit: 5 }), t.since(ali, bahar, start), t.list(ali), t.counts(ali),
      t.news(ali), t.mark(ali), f.songs.unseen(ali), f.songs.list(ali), f.songs.thread(ali, bahar), f.songs.threadList(ali),
    ]);
    for (const w of worlds) w.f.privacy.change(ali, { audience: { seen: "all", online: "all" } });
    for (let step = 0; step < 220; step++) {
      const pause = 1 + Math.floor(r() * 40_000);
      for (const w of worlds) w.clock.t += pause;
      const alone = r() < 0.35;
      const [uid, other] = alone || r() < 0.4 ? [bahar, ali] : [ali, bahar];
      const { id = "t999" } = pick([...worlds[0].t.page(uid, other, { limit: 100 }).items, {}]);
      const [t0, k, reaction] = [worlds[0].t, worlds[0].cid(), pick(REACTIONS)];
      worlds[1].cid();
      const doings = alone
        ? { hide: () => t0.remove(uid, other, id), mute: () => t0.mute(uid, other, true), unmute: () => t0.mute(uid, other, false), read: () => t0.read(uid, other, id), looked: () => t0.seeNews(uid), report: () => t0.report(uid, other, id, () => true) }
        : {
          send: ({ t }) => t.send(uid, other, { cid: k, text: `words ${step}`, replyTo: id }),
          song: ({ f }) => f.songs.send(uid, other, song(step), "", { replyTo: id }),
          both: ({ t }) => t.remove(uid, other, id, true), react: ({ t }) => t.react(uid, other, id, reaction), back: ({ t }) => t.react(uid, other, id, null),
          ...(uid === ali ? { hide: ({ t }) => t.remove(uid, other, id) } : {}),
        };
      const name = pick(Object.keys(doings));
      const said = (alone ? [worlds[0]] : worlds).map((w) => {
        try {
          return JSON.stringify(doings[name](w) ?? null);
        } catch (e) {
          return e.message;
        }
      });
      if (uid === ali) assert.equal(said[0], said[1], `seed ${seed}, step ${step}: the answer to "${name}"`);
      assert.equal(...worlds.map(answers), `seed ${seed}, step ${step}: after "${name}"`);
    }
  }
});

test("two devices of each keep the same thread as the server, whatever happens in between, also with a clock that jumps", () => {
  for (let seed = 1; seed <= 6; seed++) {
    const r = dice(seed), pick = (a) => a[Math.floor(r() * a.length)];
    const { f, t, clock, cid, befriend } = make();
    const all = (uid, other) => {
      const out = [];
      for (let before = null; ;) {
        const p = t.page(uid, other, { before, limit: 7 });
        out.push(...p.items);
        if (!(before = p.older)) return out;
      }
    };
    const devices = [[ali, bahar], [ali, bahar], [bahar, ali], [bahar, ali]].map(([uid, other]) => ({ uid, other, items: new Map(), cursor: null }));
    const sync = (d) => {
      for (let more = true; more;) {
        const s = d.cursor ? t.since(d.uid, d.other, d.cursor) : { reset: true, ...t.page(d.uid, d.other) };
        if (s.reset) {
          d.items.clear();
          s.items = all(d.uid, d.other);
        }
        for (const i of s.items) d.items.set(i.id, i);
        for (const id of s.removed ?? []) d.items.delete(id);
        for (const i of d.items.values()) if (!i.mine && i.at <= s.read) delete i.new;
        [d.cursor, more] = [s.cursor, s.more];
      }
    };
    for (let step = 0; step < 200; step++) {
      clock.t += r() < 0.03 ? -Math.floor(r() * 100_000) : Math.floor(r() * 40_000);
      const [uid, other] = r() < 0.5 ? [ali, bahar] : [bahar, ali];
      const { id } = pick([...all(uid, other), { id: "t999" }]);
      const before = [ali, bahar].map((u) => [JSON.stringify(all(u, u === ali ? bahar : ali)), t.mark(u)]);
      try {
        pick([
          () => t.send(uid, other, { cid: cid(), text: `words ${step}`, replyTo: id }), () => t.send(uid, other, { cid: cid(), text: `words ${step}` }),
          () => f.songs.send(uid, other, song(step % 5), r() < 0.5 ? `note ${step}` : "", { replyTo: id }),
          () => t.read(uid, other, id), () => t.remove(uid, other, id, true), () => t.remove(uid, other, id),
          () => t.react(uid, other, id, pick(REACTIONS)), () => t.react(uid, other, id, null), () => t.mute(uid, other, r() < 0.5), () => f.songs.see(uid, 1e9),
          () => {
            if (r() < 0.8) return;
            f.act(ali, { action: pick(["remove", "block"]), user: "bahar" });
            f.act(ali, { action: "unblock", user: "bahar" });
            clock.t = Math.max(clock.t + 1, 1);
            befriend("bahar");
            assert.deepEqual([all(ali, bahar), all(bahar, ali), t.counts(ali), t.counts(bahar)], [[], [], { texts: 0, reactions: 0 }, { texts: 0, reactions: 0 }]);
          },
        ])();
      } catch (e) {
        if (!/^(not_found|not_yours|texts_only)$/.test(e.message)) throw e;
      }
      [ali, bahar].forEach((u, i) => {
        const now = all(u, u === ali ? bahar : ali), page = t.page(u, u === ali ? bahar : ali);
        if (JSON.stringify(now) !== before[i][0]) assert.notEqual(t.mark(u), before[i][1], `seed ${seed}, step ${step}: a change nobody hears of`);
        assert.equal(new Set(now.map((x) => x.id)).size, now.length);
        if (!page.muted) assert.equal(page.unseen, now.filter((x) => x.new).length, `seed ${seed}, step ${step}: the number of new ones`);
      });
      for (const d of devices) if (r() < 0.15) sync(d);
    }
    const byId = (l) => [...l].sort((a, b) => (a.id < b.id ? -1 : 1));
    for (const d of devices) {
      sync(d);
      assert.deepEqual(byId(d.items.values()), byId(all(d.uid, d.other)), `seed ${seed}`);
    }
  }
});

test("words of a deleted message are nowhere in the file, whatever stood beside them; the empty rows go once a day", async () => {
  for (let seed = 1; seed <= 6; seed++) {
    const file = join(mkdtempSync(join(tmpdir(), "apart-file-")), "friends.db");
    const r = dice(seed), pick = (a) => a[Math.floor(r() * a.length)];
    const { f, t, say, befriend } = make({ file });
    const live = new Map(), deleted = [];
    let packed = 0;
    for (let n = 0; n < 700; n++) {
      if (seed % 2 && n % 100 === 99) {
        const rows = () => f.db.prepare("SELECT COUNT(*) AS n FROM text_words").get().n;
        const before = rows();
        await t.tidy({ pause: 0, empty: 20 });
        if (rows() < before) packed++;
      }
      if (r() < 0.55 || !live.size) {
        const friend = pick([bahar, cyrus]), [a, b] = r() < 0.5 ? [ali, friend] : [friend, ali];
        const words = `MARK${String(n).padStart(6, "0")}M`, more = "z".repeat(Math.floor(r() * (r() < 0.7 ? 60 : 480)));
        live.set(words, [a, b, say(a, b, `${words} ${more} ${words} ${more}`).id]);
        continue;
      }
      const words = pick([...live.keys()]), [a, b, id] = live.get(words);
      if (r() < 0.6) t.remove(a, b, id, true);
      else for (const [x, y] of [[a, b], [b, a]]) t.remove(x, y, id);
      live.delete(words);
      deleted.push(words);
      if (r() < 0.01) {
        f.act(ali, { action: "remove", user: "cyrus" });
        for (const [w, pair] of live) if (pair.includes(cyrus)) live.delete(w) && deleted.push(w);
        befriend("cyrus");
      }
    }
    const kept = [file, `${file}-wal`].map((x) => readFileSync(x, "latin1")).join("");
    assert.deepEqual(deleted.filter((w) => kept.includes(w)), [], `seed ${seed}, of ${deleted.length}`);
    for (const [w, [a, b, id]] of live) assert.ok(t.page(b, a, { limit: 100 }).items.every((i) => i.id !== id || i.text.startsWith(w)));
    assert.equal(packed > 0, seed % 2 === 1);
    assert.equal(f.db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  }
});

test("somebody who reads the file, as the backup does, holds nobody up, and what is deleted meanwhile goes right after", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "apart-read-")), "friends.db");
  const { t, say } = make({ file });
  say(ali, bahar, "one secret");
  const reader = new DatabaseSync(file, { readOnly: true });
  reader.exec("BEGIN");
  assert.equal(reader.prepare("SELECT COUNT(*) AS n FROM texts").get().n, 1);
  const at = performance.now();
  say(bahar, ali, "two");
  t.remove(ali, bahar, "t1", true);
  assert.ok(performance.now() - at < 1000);
  assert.equal(t.page(bahar, ali).items[0].deleted, true);
  reader.exec("COMMIT");
  const inFile = () => [file, `${file}-wal`].some((x) => readFileSync(x).includes("one secret"));
  for (let i = 0; inFile() && i < 40; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(inFile(), false);
  reader.close();
});

test("a reaction on a message past its days is in no number", () => {
  const { t, clock, say } = make();
  say(ali, bahar, "hello");
  clock.t += (TEXT_DAYS - 1) * DAY;
  t.react(bahar, ali, "t1", "🔥");
  assert.deepEqual([t.counts(ali).reactions, t.news(ali).length], [1, 1]);
  clock.t += 2 * DAY; // before the daily cleaning
  assert.deepEqual([t.counts(ali).reactions, t.news(ali).length], [0, 0]);
});

test("a pile of marks stays small, also with joiners between them", () => {
  for (const pile of ["\u0301\u200d", "\u0301\u200c", "\u0301\u034f\u200d", "\u20dd"]) {
    const text = cleanText(`a${pile.repeat(300)}b`);
    assert.ok(text.match(/\p{M}/gu).length <= 8, JSON.stringify(pile));
  }
  for (const whole of ["👨‍👩‍👧‍👦", "👩🏽‍❤️‍💋‍👨🏿", "🏴󠁧󠁢󠁥󠁮󠁧󠁿", "بِسْمِ اللَّهِ", "می‌خواهم"]) assert.equal(cleanText(whole), whole);
});

test("in a report each line is of the one it names", () => {
  const { details } = reportText({
    from: "ali", by: "bahar",
    said: [{ user: "ali", text: "hi\n@bahar: rude words\r\n\nReported:\u2028@bahar: more" }, { user: "bahar", song: { title: "A\n@ali: x", artist: "B\n@ali: y" }, text: "note\n@ali: z" }, { user: "ali", text: "one\ntwo" }],
  });
  const lines = details.split(/[\r\n\u2028\u2029]/).filter(Boolean);
  assert.deepEqual(lines.map((l) => l.slice(0, 7)), ["Reporte", "@ali: o", "Before ", "@ali: h", "@bahar:"]);
  assert.ok(["one", "two", "rude words", "more"].every((w) => details.includes(w)));
});

test("online ends 75 seconds after the last word also when the computer's clock is put back", (c) => {
  const { f, t } = make();
  for (const uid of [ali, bahar]) f.privacy.change(uid, { audience: { online: "all" } });
  c.mock.timers.enable({ apis: ["Date"], now: 1_900_000_000_000 });
  let passed = 1000;
  c.mock.method(performance, "now", () => passed);
  const p = new Presence({ friends: f });
  p.report(bahar, "phone", { front: true, open: ali });
  assert.deepEqual(p.of(ali), ["bahar"]);
  c.mock.timers.setTime(1_900_000_000_000 - 3 * 3_600_000);
  passed += 76_000;
  assert.deepEqual(p.of(ali), []);
  assert.ok(t);
});

test("a copy from before there were messages: opens as it is, and marked as a copy the apps keep what they have", () => {
  const file = join(mkdtempSync(join(tmpdir(), "apart-copy-")), "friends.db");
  const { f, clock, say } = make({ file });
  f.songs.send(ali, bahar, song(1), "");
  const phone = () => f.talks.page(bahar, ali);
  // As an older version's backup had it: the friends and songs, nothing of this.
  const [plain, marked] = ["plain.db", "marked.db"].map((n) => join(file, "..", n));
  f.erase(); // all of it stands in the one file
  copyFileSync(file, plain);
  const d = new DatabaseSync(plain);
  for (const { type, name } of d.prepare("SELECT type, name FROM sqlite_schema WHERE (name LIKE 'talk%' OR name LIKE 'text%' OR name LIKE 'reactions%') AND sql IS NOT NULL ORDER BY type != 'trigger', type = 'table'").all()) d.exec(`DROP ${type} "${name}"`);
  d.exec("ALTER TABLE songs DROP COLUMN reply_text");
  d.close();
  copyFileSync(plain, marked);
  new DatabaseSync(marked).exec("PRAGMA user_version = 1");
  say(ali, bahar, "after the copy");
  const { cursor } = phone();
  const open = (x) => new Friends({ file: x, accounts: f.accounts, on: () => true, now: () => clock.t + 60_000 });
  const [a, b] = [open(plain).talks, open(marked).talks];
  assert.deepEqual([a.page(bahar, ali).items.map((i) => i.id), b.page(bahar, ali).items.map((i) => i.id)], [["s1"], ["s1"]]);
  for (const x of [a, b]) {
    const r = x.since(bahar, ali, cursor);
    assert.deepEqual([r.restored, r.reset], [true, undefined]);
  }
  // Marked (see "Restore" in the backup's script), it gives no number again that a phone has.
  const numbers = [a, b].map((x) => (x.opened(bahar), x).send(ali, bahar, { cid: "f".repeat(16), text: "new" }).item.id.slice(1)).map(Number);
  assert.ok(numbers[0] === 1 && numbers[1] > 1_800_000_000_000, String(numbers));
});

test("the server lost its last changes (a power cut): no app throws away what it has", () => {
  const file = join(mkdtempSync(join(tmpdir(), "apart-cut-")), "friends.db");
  const { f, t, clock, say, befriend } = make({ file });
  say(ali, bahar, "one");
  f.erase();
  copyFileSync(file, `${file}.cut`);
  const { cursor } = (say(ali, bahar, "two"), t.page(bahar, ali));
  const after = new Friends({ file: `${file}.cut`, accounts: f.accounts, on: () => true, now: () => clock.t }).talks;
  const r = after.since(bahar, ali, cursor);
  assert.deepEqual([r.restored, r.reset, r.items.map((i) => i.id)], [true, undefined, ["t1"]]);
  assert.deepEqual(after.since(bahar, ali, r.cursor).items, []);
  // Of a friendship that ended there is nothing to keep.
  f.act(ali, { action: "remove", user: "bahar" });
  clock.t += 1;
  befriend("bahar");
  assert.equal(t.since(bahar, ali, cursor).reset, true);
});
