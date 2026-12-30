// What waits for an account, who is woken and who makes the sound (push.js),
// with the real stores behind it and a sender that only writes down.
import assert from "node:assert/strict";
import { createECDH, createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AccountStore } from "../src/accounts.js";
import { Connect } from "../src/connect.js";
import { Friends } from "../src/friends.js";
import { FriendsNow } from "../src/friends_now.js";
import { parsePrices } from "../src/pay_prices.js";
import { Payments } from "../src/payments.js";
import { Push } from "../src/push.js";
import { Jobs, PushSender } from "../src/push_send.js";
import { pushSources, watchPayments } from "../src/push_sources.js";
import { SignupStore } from "../src/signups.js";
import { Support } from "../src/support.js";
import { mkdtempSync } from "./temp_dirs.mjs";

const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.parse("2027-02-01T08:00:00Z"); // 11:30 in Tehran
const NAMES = { sara: "Sara Moradi", ali: "Ali Rezaei", bahar: "Bahar", cyrus: "Cyrus" };
const song = (n = 1) => ({ id: `yt_${String(n).padStart(11, "a")}`, title: `Secret Title ${n}`, artist: "Hidden Artist", d: 200 });
const keyOf = () => randomBytes(32).toString("base64url");

/** Everything home has, in memory and on one clock. [sender]: else one that writes down. */
function world({ sender = null, on = () => true, stillIn = () => true, file = ":memory:" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "push-"));
  const clock = { t: T0 };
  const now = () => clock.t;
  const errors = [];
  const log = { error: (...a) => errors.push(a.join(" ")) };
  const jobs = new Jobs({ now, real: false, log });
  const accounts = new AccountStore({ dir });
  const uid = {};
  let n = 0;
  for (const name of Object.keys(NAMES)) {
    uid[name] = (++n).toString(16).padStart(12, "a");
    accounts.signup({ username: name, password: "password1", uid: uid[name] });
    accounts.data.users[name].displayName = NAMES[name];
  }
  const signups = new SignupStore({ accounts, now, onApproved: (r) => push.happened(`s:${r.id}`, "account") });
  const friends = new Friends({
    file: ":memory:", accounts, now, on: () => true,
    onNews: ({ uid: to, kind, from }) => (kind === "request" ? push.happened(to, "friends", { from }) : kind === "accepted" ? push.news(to, "friends", "accepted", from) : push.changed(to)),
  });
  const friendsNow = new FriendsNow({ now });
  const support = new Support({ file: ":memory:", now, onReply: (u) => push.happened(u, "support"), onRead: (u) => push.changed(u) });
  const payments = new Payments({ file: join(dir, "pay", "p.db"), accounts, prices: () => parsePrices({}), card: { number: "1111222233337890", holder: "Card Holder" }, now });
  const connect = new Connect({ now });
  const sent = []; // { address, s, high, ttl, at }
  const mode = { fcm: true, web: true, result: "sent" };
  const pen = {
    can: (type) => mode[type] === true,
    vapidPublic: null,
    status: () => ({}),
    send(name, { address, make, done }) {
      const what = make();
      if (what) sent.push({ address, at: clock.t, ...what });
      done(what ? mode.result : "late");
    },
  };
  const rooms = new Set();
  const signedIn = new Map();
  const push = new Push({
    file, connect, now, jobs, log, on, stillIn, sender: sender?.({ now, jobs }) || pen, allowHost: (u) => u.hostname === "127.0.0.1",
    sources: pushSources({ accounts, friends, support, payments, signups, now, messagesOn: (_, app) => !app || app.build >= 120, rooms: (u) => friendsNow.invitesOf(u).filter((i) => rooms.has(i.room)), signedInSince: (u, at) => signedIn.get(u) > at }),
  });
  watchPayments(payments, push, accounts);
  const w = {
    push, clock, jobs, accounts, uid, friends, friendsNow, support, payments, signups, connect, sent, mode, rooms, signedIn, errors, dir,
    /** Time goes by, second by second: everything due runs in its order. */
    pass(ms) {
      for (const end = clock.t + ms; clock.t < end;) {
        clock.t = Math.min(end, clock.t + S);
        jobs.run();
      }
    },
    act: (who, action, user) => friends.act(uid[who], { action, user }),
    befriend(a, b) {
      w.act(a, "request", b);
      w.act(b, "accept", a);
    },
    songTo(from, to, k = 1, note = "") {
      if (friends.songs.send(uid[from], uid[to], song(k), note)) push.happened(uid[to], "songs", { from: uid[from] });
    },
    /** As /account/friends/talk does it. */
    say(from, to, text) {
      for (const x of [from, to]) friends.talks.opened(uid[x]);
      const { item } = friends.talks.send(uid[from], uid[to], { cid: String(++said).padStart(16, "0"), text });
      if (!friends.songs.muted(uid[to], uid[from])) push.happened(uid[to], "messages", { from: uid[from] });
      return item.id;
    },
    read(who, other, id) {
      friends.talks.read(uid[who], uid[other], id);
      push.read(uid[who]);
    },
    ask(from, to, room = "room12345678") {
      rooms.add(room);
      if (friendsNow.invite(uid[from], uid[to], { room })) push.happened(uid[to], `room:${room}`, { from: uid[from] });
    },
    /** A device of [who], as the app would be: it keeps what it has shown. */
    device(who, { hush = false, ...more } = {}) {
      const d = { key: keyOf(), device: `dev-${sentNo++}`, have: {}, fid: `fid-${keyOf().slice(0, 16)}` };
      const id = uid[who] || who;
      d.register = (o = {}) => push.register(id, { device: d.device, key: d.key, type: "fcm", fid: d.fid, platform: "android", build: 113, lang: "en", allowed: true, off: [], iran: true, ...more, ...o });
      d.every = d.register().every;
      d.raw = (o = {}) => push.pending({ key: d.key, have: d.have, front: false, ...o });
      /** Asks and shows: { tag: { ring, title ... } } of what is new or sounds. */
      d.ask = (o = {}) => {
        const r = d.raw({ woke: d.newest(), ...o });
        d.every = r.every;
        d.last = r.notices;
        const fresh = Object.fromEntries(r.notices.filter((x) => x.v > (d.have[x.tag] || 0) || x.ring).map((x) => [x.tag, x]));
        d.have = Object.fromEntries(r.notices.map((x) => [x.tag, x.v]));
        return fresh;
      };
      d.tags = () => d.raw().notices.map((x) => x.tag).sort();
      d.wakes = () => sent.filter((m) => m.address === d.fid);
      d.newest = () => d.wakes().at(-1)?.w;
      if (!hush && d.newest()) d.raw({ front: true, woke: d.newest() }); // the hello: the app is open
      d.screen = (front) => connect.hello(id, { id: d.device, name: d.device, platform: "android", front });
      return d;
    },
  };
  let sentNo = 1;
  let said = 0;
  return w;
}

test("every kind comes, says the right words in both languages, and goes when it is done", () => {
  const w = world();
  const { uid, push } = w;
  const d = w.device("sara");
  const fa = w.device("sara", { lang: "fa" });
  const words = (x, tag) => { const n = x.raw().notices.find((y) => y.tag === tag); return n && [n.title, n.body]; };
  const gone = (tag) => assert.ok(!d.tags().includes(tag), tag);
  assert.deepEqual(d.tags(), []);

  // A friend request, then two; answered.
  w.act("ali", "request", "sara");
  assert.deepEqual(words(d, "friends"), ["Ali Rezaei wants to be your friend", "Tap to answer."]);
  assert.match(words(fa, "friends")[0], /^Ali Rezaei می‌خواهد/);
  w.act("bahar", "request", "sara");
  assert.equal(words(d, "friends")[0], "2 friend requests");
  assert.equal(words(fa, "friends")[0], "۲ درخواست دوستی");
  w.act("sara", "accept", "ali");
  w.act("sara", "decline", "bahar");
  gone("friends");

  // Ours was accepted: until it was seen on screen, or the friendship ended.
  w.act("sara", "request", "cyrus");
  w.act("cyrus", "accept", "sara");
  assert.equal(words(d, "accepted")[0], "Cyrus accepted your request");
  const [note] = d.raw().notices.filter((n) => n.tag === "accepted");
  assert.deepEqual([note.kind, note.open, note.ring === true || note.ring === false], ["friends", "n/friends", true]);
  d.raw({ front: true, have: {} });
  assert.ok(d.tags().includes("accepted"), "on screen, but not told yet");
  d.raw({ front: true, have: { accepted: note.v } });
  gone("accepted");

  // Songs.
  w.songTo("ali", "sara", 1, "for you");
  assert.deepEqual(words(d, "songs"), ["Ali Rezaei sent you a song", "“for you”\nSecret Title 1 · Hidden Artist"]);
  w.songTo("cyrus", "sara", 2);
  assert.deepEqual(words(d, "songs"), ["2 songs from friends", "From Cyrus, Ali Rezaei"]);
  assert.deepEqual(words(fa, "songs"), ["۲ آهنگ از دوستان", "از Cyrus، Ali Rezaei"]);
  const { v } = d.raw().notices.find((n) => n.tag === "songs");
  assert.equal(v, w.friends.songs.list(uid.sara)[0].id);
  w.friends.songs.see(uid.sara, v);
  gone("songs");

  // A room: ten minutes, or until it is answered or closed.
  w.ask("ali", "sara");
  const room = d.raw().notices[0];
  assert.deepEqual({ ...room, v: 0, until: 0, ring: 0 }, {
    tag: "room:room12345678", v: 0, kind: "rooms", title: "Ali Rezaei wants to listen with you", body: "You’ll hear the same songs at the same moment.",
    open: "j/room12345678", until: 0, join: true, ring: 0,
  });
  assert.equal(room.until, room.v + 10 * MIN);
  w.pass(10 * MIN);
  gone(room.tag);
  w.ask("ali", "sara");
  assert.ok(d.tags().includes(room.tag));
  w.rooms.clear();
  gone(room.tag);
  w.ask("ali", "sara", "another1234");
  push.act({ key: d.key, tag: "room:another1234", action: "no" }, (u, r, dev) => {
    assert.deepEqual([u, r, dev], [uid.sara, "another1234", d.device]);
    w.friendsNow.answered(u, r);
  });
  gone("room:another1234");

  // Support: that there is an answer, not what it says.
  const { thread } = w.support.fromUser({ uid: uid.sara, text: "help" });
  return w.support.reply(thread.id, "THE ANSWER ITSELF").then(() => {
    assert.deepEqual(words(d, "support"), ["Support answered you", "Tap to read the answer."]);
    assert.ok(!JSON.stringify(d.raw()).includes("THE ANSWER"));
    w.support.userView(uid.sara, { read: false });
    assert.ok(d.tags().includes("support"));
    w.support.userView(uid.sara);
    gone("support");
    assert.deepEqual(w.errors, []);
  });
});

test("plan: paid, refused, ending soon, a family invite", () => {
  const w = world();
  const { uid, payments: pay } = w;
  const d = w.device("sara");
  const plan = () => d.raw().notices.find((n) => n.tag === "plan");
  const order = () => {
    const o = pay.createOrder(uid.sara, { plan: "plus", months: 1 });
    const id = (o.order || o).id;
    pay.claim(uid.sara, id, { last4: "1234" });
    return id;
  };
  const first = order();
  pay.reject(first, "admin", "THE REASON");
  assert.deepEqual([plan().title, plan().body, plan().kind, plan().open], ["Your payment wasn’t approved", "Tap to see why.", "plan", "n/plan"]);
  assert.equal(d.ask().plan.ring, true);
  pay.approve(first); // after all
  assert.match(plan().title, /^Payment approved: Plus until \d+ (Feb|Mar)$/);
  assert.equal(d.ask().plan.ring, true);
  const all = JSON.stringify(d.raw());
  for (const secret of ["THE REASON", "1234", "7890", "Card Holder", "250"]) assert.ok(!all.includes(secret), secret);
  d.raw({ front: true, have: { plan: plan().v } });
  assert.equal(plan(), undefined);

  // Ends within three days: once per end, by day in Tehran.
  const until = Date.parse(w.accounts.access(uid.sara, w.clock.t).plan.until);
  w.push.register(uid.sara, { device: d.device, key: d.key, type: "fcm", fid: d.fid, platform: "android" });
  const tick = () => (w.push.tick(), plan()?.title);
  w.clock.t = until - 4 * DAY;
  assert.equal(tick(), undefined);
  w.clock.t = Math.floor((until - 3 * DAY) / DAY) * DAY + DAY + 21 * HOUR; // half past midnight there
  assert.equal(tick(), undefined);
  w.clock.t += 10 * HOUR;
  assert.match(tick(), /^Your Plus ends (tomorrow|in \d days)$/);
  assert.equal(d.ask().plan.ring, true);
  d.raw({ front: true, have: { plan: plan().v } });
  w.clock.t += 5 * HOUR;
  assert.equal(tick(), undefined, "said once");
  // Renewed: the next end is another one, and an old note isn't true any more.
  w.push.news(uid.sara, "plan", "ends", 12345);
  assert.equal(plan(), undefined);

  // A refund takes the good news back.
  const second = order();
  pay.approve(second);
  assert.match(plan().title, /^Payment approved/);
  pay.refund(second);
  assert.equal(plan(), undefined);

  // Family.
  w.accounts.setAccess(uid.ali, { plan: "family", until: new Date(w.clock.t + 90 * DAY).toISOString() }, w.clock.t);
  const invite = pay.invite(uid.ali, "@Sara");
  const family = () => d.raw().notices.find((n) => n.tag === "family");
  assert.deepEqual([family().title, family().kind, family().open], ["Ali Rezaei invited you to their family", "plan", "n/plan"]);
  pay.cancelInvite(uid.ali, invite.id);
  assert.equal(family(), undefined);
  const next = pay.invite(uid.ali, "sara");
  pay.answerInvite(uid.sara, next.id, false);
  assert.equal(family(), undefined);
  assert.deepEqual(w.errors, []);
});

test("waiting for approval: told once approved, until somebody signs in with it", () => {
  const w = world();
  const r = w.signups.request({ sub: "g1", email: "x@example.com", name: "New Person" });
  const id = `s:${r.request.id}`;
  const d = w.device(id, { device: "phone" });
  assert.deepEqual(d.raw().notices, []);
  w.pass(MIN);
  const before = d.wakes().length;
  const { uid } = w.signups.approve(r.request.id);
  assert.equal(d.wakes().length, before + 1);
  const { account } = d.ask();
  assert.deepEqual([account.title, account.open, account.kind, account.ring], ["You’re in", "n/home", "account", true]);
  w.signups.approve(r.request.id);
  w.pass(MIN);
  assert.equal(d.wakes().length, before + 1, "approved twice, told once");
  w.signedIn.set(uid, w.clock.t);
  assert.deepEqual(d.raw().notices, []);
});

test("one device rings: the one used last; the others show it quietly", () => {
  const w = world();
  w.befriend("ali", "sara");
  const old = w.device("sara");
  w.pass(MIN);
  const phone = w.device("sara");
  w.pass(MIN);
  w.songTo("ali", "sara");
  assert.deepEqual([old, phone].map((d) => d.wakes().filter((m) => m.high).length), [1, 1]);
  assert.equal(old.ask({ woke: old.newest() }).songs.ring, false);
  assert.equal(phone.ask({ woke: phone.newest() }).songs.ring, true);
  assert.equal(phone.ask().songs, undefined);
  assert.equal(phone.ask({ have: {} }).songs.ring, true, "its answer got lost: the same one may ask again");
  w.pass(5 * MIN);
  assert.equal(old.wakes().filter((m) => m.high).length, 1, "nobody had to take over");
});

test("the one who should ring doesn't ask: the next takes over, at most twice, then whoever asks first", () => {
  const w = world();
  w.befriend("ali", "sara");
  const [a, b, c, e] = [0, 1, 2, 3].map(() => (w.pass(MIN), w.device("sara")));
  w.pass(MIN);
  const high = (d) => d.wakes().filter((m) => m.high).length;
  w.songTo("ali", "sara");
  assert.deepEqual([a, b, c, e].map(high), [1, 1, 1, 1]);
  assert.equal(c.ask().songs.ring, false); // shown quietly; e is the one
  w.pass(31 * S);
  assert.equal(high(c), 2);
  assert.equal(c.ask().songs.ring, true, "sounds now, though it has shown it before");
  assert.equal(c.ask().songs, undefined, "once");
  w.pass(5 * MIN);
  assert.deepEqual([a, b].map(high), [1, 1]);
  // Nobody answers at all: three tries, and the first that asks later rings.
  w.songTo("ali", "sara", 2);
  w.pass(5 * MIN);
  assert.deepEqual([e, c, b, a].map((d) => high(d)), [2, 4, 2, 2]); // a and b have two open by now: no third
  assert.equal(a.ask().songs.ring, true);
  assert.equal(e.ask().songs.ring, false);
});

test("on screen: the app tells it itself; the others only when it doesn't, or for a room", () => {
  const w = world();
  w.befriend("ali", "sara");
  const pc = w.device("sara", { type: "none", platform: "linux" });
  const phone = w.device("sara");
  w.pass(MIN);
  const high = () => phone.wakes().filter((m) => m.high).length;
  const front = (ms, more) => { for (const end = w.clock.t + ms; w.clock.t < end; w.pass(20 * S)) { pc.screen(true); more?.(); } };
  pc.screen(true);
  w.songTo("ali", "sara");
  assert.deepEqual(w.connect.take(w.uid.sara, pc.device).map((c) => c.cmd), ["notices"]);
  const [n] = pc.raw({ front: true }).notices;
  assert.equal(n.ring, false);
  pc.raw({ front: true, have: { songs: n.v } });
  front(2 * MIN);
  assert.equal(high(), 0, "told on screen");
  assert.equal(phone.ask().songs.ring, false, "the phone's own check: there, but quiet");

  // The app on screen says nothing: the phone after 45 s.
  w.songTo("ali", "sara", 2);
  front(40 * S);
  assert.equal(high(), 0);
  front(20 * S);
  assert.equal(high(), 1);
  assert.equal(phone.ask().songs.ring, true);

  // Seen before the time is up: nothing.
  w.songTo("ali", "sara", 3);
  w.friends.songs.see(w.uid.sara, 1e9);
  front(2 * MIN);
  assert.equal(high(), 1);

  // A room asks on the others too, after 10 s, unless it was answered.
  pc.screen(true);
  w.ask("ali", "sara");
  const [r] = pc.raw({ front: true }).notices;
  pc.raw({ front: true, have: { [r.tag]: r.v } });
  w.pass(9 * S);
  assert.equal(high(), 1);
  w.pass(2 * S);
  assert.equal(high(), 2);
  assert.equal(phone.ask()[r.tag].ring, true);
  w.friendsNow.answered(w.uid.sara, "room12345678");
  w.pass(MIN);
  pc.screen(true);
  w.ask("ali", "sara");
  w.friendsNow.answered(w.uid.sara, "room12345678");
  w.pass(MIN);
  assert.equal(high(), 2);
  // It checked in, but not for half a minute: not on screen.
  w.songTo("ali", "sara", 4);
  assert.equal(high(), 3);
});

test("a PC alone rings itself; with a phone, the one used last does", () => {
  const w = world();
  w.befriend("ali", "sara");
  const pc = w.device("sara", { type: "none", platform: "windows" });
  pc.screen(false);
  w.songTo("ali", "sara");
  assert.equal(pc.ask().songs.ring, true);
  w.pass(MIN);
  const phone = w.device("sara");
  phone.ask();
  w.pass(MIN);
  pc.screen(false);
  w.songTo("ali", "sara", 2);
  assert.equal(pc.ask().songs.ring, false);
  assert.equal(phone.ask().songs.ring, true);
  // The phone is dead: the PC, which has shown it already, sounds after all.
  w.pass(61 * S);
  pc.screen(false);
  w.songTo("ali", "sara", 3);
  assert.equal(pc.ask().songs.ring, false);
  for (let i = 0; i < 4; i++) {
    w.pass(10 * S);
    pc.screen(false);
  }
  assert.deepEqual(w.connect.take(w.uid.sara, pc.device).map((c) => c.cmd), ["notices"]);
  assert.equal(pc.ask().songs.ring, true);
});

test("a PC nobody looks at leaves the sound to the phone, also when it was used last", () => {
  const w = world();
  w.befriend("ali", "sara");
  const phone = w.device("sara");
  w.pass(HOUR);
  const pc = w.device("sara", { type: "none", platform: "linux" });
  pc.screen(true);
  pc.raw({ front: true });
  w.pass(MIN);
  pc.screen(false);
  w.songTo("ali", "sara");
  assert.equal(pc.ask().songs.ring, false);
  assert.equal(phone.ask().songs.ring, true);
  w.ask("ali", "sara");
  assert.equal(pc.ask()["room:room12345678"].ring, false);
  assert.equal(phone.ask()["room:room12345678"].ring, true);
  // Somebody holds the phone: the PC still waits for it.
  w.pass(2 * MIN);
  phone.screen(true);
  pc.screen(false);
  w.ask("ali", "sara", "room87654321");
  w.pass(12 * S);
  assert.equal(pc.ask()["room:room87654321"].ring, false);
  // In use, and alone with a PC in the tray: as ever, the other one sounds.
  const x = world();
  x.befriend("ali", "sara");
  const [desk, tray] = ["windows", "linux"].map((platform) => x.device("sara", { type: "none", platform }));
  tray.screen(false);
  desk.screen(true);
  x.ask("ali", "sara");
  x.pass(12 * S);
  assert.equal(tray.ask()["room:room12345678"].ring, true);
});

test("switched off kinds, a phone that may not show, and the switch itself", () => {
  const allowed = new Set();
  const w = world({ on: (u) => !allowed.has(u) });
  w.befriend("ali", "sara");
  const quiet = w.device("sara", { off: ["songs", "nonsense"] });
  const mute = w.device("sara", { allowed: false });
  w.pass(MIN);
  assert.equal(mute.wakes().length, 0, "not even a hello");
  const hellos = quiet.wakes().length;
  w.songTo("ali", "sara");
  w.pass(2 * MIN);
  assert.deepEqual([quiet.wakes().length - hellos, mute.wakes().length], [0, 0]);
  assert.deepEqual(quiet.raw().notices, []);
  assert.equal(mute.raw().notices[0].ring, false);
  w.ask("ali", "sara");
  assert.deepEqual([quiet.wakes().length - hellos, mute.wakes().length], [1, 0]);
  allowed.add(w.uid.sara);
  w.pass(MIN);
  w.ask("ali", "sara");
  w.pass(MIN);
  assert.equal(quiet.wakes().length - hellos, 1);
  assert.throws(() => quiet.raw(), /push_off/);
});

test("nobody hears of a request that was declined, taken back or blocked, nor what the other did", () => {
  const w = world();
  const sara = w.device("sara");
  const ali = w.device("ali");
  for (const [who, d] of [["sara", sara], ["ali", ali]]) d.screen(false), assert.ok(w.connect.devices(w.uid[who]).length);
  w.pass(MIN);
  const heard = (who, d) => { d.screen(false); const c = w.connect.take(w.uid[who], d.device).length; w.connect.take(w.uid[who], d.device, 1e15); return c; };
  heard("ali", ali);
  const high = (d) => d.wakes().filter((m) => m.high).length;

  w.act("ali", "request", "sara");
  assert.equal(high(sara), 1);
  sara.ask();
  heard("ali", ali);
  w.act("sara", "decline", "ali");
  w.pass(10 * S);
  assert.deepEqual([heard("ali", ali), high(ali)], [0, 0], "a decline is quiet");
  w.act("ali", "cancel", "sara");
  w.act("ali", "request", "sara"); // within 30 days: looks sent, arrives nowhere
  w.pass(MIN);
  assert.equal(high(sara), 1);

  // Asked, taken back, asked again and again: one sound a day.
  for (let i = 0; i < 5; i++) {
    w.act("cyrus", "request", "sara");
    w.pass(20 * S);
    if (i === 0) assert.equal(sara.ask().friends.ring, true);
    w.act("cyrus", "cancel", "sara");
    w.pass(20 * S);
  }
  assert.equal(high(sara), 2);
  w.act("cyrus", "request", "sara");
  assert.notEqual(sara.ask().friends?.ring, true);
  w.act("cyrus", "cancel", "sara");

  // Blocked: the sender sees nothing, the blocker gets nothing.
  w.act("sara", "block", "bahar");
  const bahar = w.device("bahar");
  bahar.screen(false);
  w.pass(MIN);
  w.act("bahar", "request", "sara");
  w.pass(2 * MIN);
  assert.equal(high(sara), 2);
  assert.ok(!sara.tags().includes("friends"));
  heard("bahar", bahar);
  w.act("sara", "unblock", "bahar");
  w.pass(MIN);
  assert.equal(heard("bahar", bahar), 0);
});

test("unfriended or blocked: what they sent is gone, also an open invite and a wake-up on its way", () => {
  const w = world();
  const sara = w.device("sara");
  w.pass(MIN);
  for (const how of ["remove", "block"]) {
    w.befriend("sara", "ali"); // sara asked, ali said yes
    w.pass(HOUR);
    w.songTo("ali", "sara");
    w.ask("ali", "sara");
    assert.deepEqual(sara.tags(), ["accepted", "room:room12345678", "songs"]);
    const before = sara.wakes().filter((m) => m.high).length;
    w.act("ali", how, "sara"); // within the 10 s in which wake-ups are gathered
    assert.deepEqual(sara.tags(), []);
    w.pass(5 * MIN);
    assert.equal(sara.wakes().filter((m) => m.high).length, before);
    w.pass(HOUR);
  }
  assert.deepEqual(w.errors, []);
});

test("thirty songs are one notification and few wake-ups; the same friend rings once a minute", () => {
  const w = world();
  w.befriend("ali", "sara");
  const d = w.device("sara");
  w.pass(MIN);
  const before = d.wakes().length;
  let rings = 0;
  for (let i = 1; i <= 30; i++) {
    w.songTo("ali", "sara", i);
    const n = d.wakes().length;
    if (n > (d.seen || 0)) rings += d.ask({ woke: d.newest() }).songs?.ring ? 1 : 0;
    d.seen = n;
    w.pass(S);
  }
  w.pass(MIN);
  d.ask();
  assert.ok(d.wakes().length - before <= 4, `${d.wakes().length - before} wake-ups`);
  assert.equal(rings, 1);
  assert.deepEqual([d.last.length, d.last[0].title], [1, "30 songs from friends"]);
  w.songTo("ali", "sara", 31);
  assert.equal(d.ask().songs.ring, true, "a minute later it may ring again");
});

test("answered elsewhere: phones that show it are told to take it away, browsers never", () => {
  const w = world();
  w.befriend("ali", "sara");
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const phone = w.device("sara");
  const other = w.device("sara");
  const web = w.device("sara", { type: "web", platform: "web", sub: { endpoint: "https://web.push.apple.com/Qabc", keys: { p256dh: ecdh.getPublicKey("base64url"), auth: randomBytes(16).toString("base64url") } } });
  w.pass(MIN);
  w.songTo("ali", "sara");
  assert.ok(w.sent.some((m) => m.address.startsWith("https://web.push") && m.high));
  phone.ask();
  web.ask();
  const at = w.sent.length;
  w.pass(20 * S);
  w.friends.songs.see(w.uid.sara, 1e9);
  w.push.changed(w.uid.sara);
  w.push.changed(w.uid.sara);
  w.pass(MIN);
  assert.deepEqual(w.sent.slice(at).filter((m) => !m.high).map((m) => [m.address, m.s, m.high, m.ttl]), [[phone.fid, 0, false, 3600]]);
  assert.deepEqual(phone.raw().notices, []);
  assert.equal(other.ask().songs, undefined);
});

test("wake-ups that nobody answers: the phone looks by itself every 15 minutes, until one is answered", () => {
  const w = world();
  w.befriend("ali", "sara");
  const d = w.device("sara", { hush: true });
  assert.equal(d.every, 180);
  assert.deepEqual(d.wakes().map((m) => [m.s, m.high]), [[0, false]], "the hello");
  w.pass(11 * MIN);
  w.songTo("ali", "sara", 1);
  w.pass(MIN);
  w.songTo("ali", "sara", 2);
  assert.equal(d.wakes().length, 2, "two are open: no more within the hour");
  w.ask("ali", "sara");
  assert.equal(d.wakes().length, 3, "but a room can't wait");
  w.pass(11 * MIN);
  assert.equal(d.ask({ woke: undefined }).songs.ring, true);
  assert.equal(d.every, 15);
  assert.equal(d.ask({ woke: "someone-elses" }) && d.every, 15);
  d.ask({ woke: d.newest(), high: false });
  assert.equal(d.every, 180);
  const s = w.push.stats();
  const n = (what, hello) => s.wakes.filter((x) => x.what === what && x.hello === hello && x.iran === 1).reduce((a, x) => a + x.n, 0);
  assert.deepEqual([n("sent", 1), n("sent", 0), n("late", 0), n("lowered", 0)], [1, 2, 1, 1]);
  w.pass(2 * HOUR);
  const later = w.push.stats().wakes.filter((x) => x.what === "never").reduce((a, x) => a + x.n, 0);
  assert.equal(later, 2);
  assert.ok(!JSON.stringify(w.push.stats()).match(/Sara|sara|fid-|aaaa/));
});

test("an address that is dead: every 15 minutes, until the phone brings a new one", () => {
  const w = world();
  w.befriend("ali", "sara");
  const d = w.device("sara");
  w.pass(MIN);
  w.mode.result = "gone";
  w.songTo("ali", "sara");
  w.mode.result = "sent";
  const n = d.wakes().length;
  assert.equal(d.ask().songs.ring, true);
  assert.equal(d.every, 15);
  w.pass(MIN);
  w.songTo("ali", "sara", 2);
  assert.equal(d.wakes().length, n);
  d.fid = "a-new-one-0123456789";
  assert.deepEqual(w.push.readdress({ key: d.key, type: "fcm", fid: d.fid }), { ok: true });
  assert.deepEqual(d.wakes().map((m) => m.s), [0]);
  assert.equal(d.ask() && d.every, 180);
});

test("without any key nobody is woken, and everything still answers", () => {
  const w = world();
  Object.assign(w.mode, { fcm: false, web: false });
  w.befriend("ali", "sara");
  const d = w.device("sara");
  assert.equal(d.every, 15);
  w.songTo("ali", "sara");
  w.ask("ali", "sara");
  w.pass(HOUR);
  assert.equal(w.sent.length, 0);
  assert.equal(d.ask().songs.ring, true);
  w.push.tick();
  assert.deepEqual([w.errors, w.push.open.size], [[], 0]);
});

test("one phone, two accounts: only the one signed in now gets anything", () => {
  const w = world();
  w.befriend("ali", "sara");
  w.befriend("ali", "bahar");
  const phone = w.device("sara");
  w.pass(MIN);
  // Bahar signs in on it; "/push/off" for Sara's key never arrived.
  const hers = w.device("bahar", { device: phone.device, fid: phone.fid });
  assert.throws(() => phone.raw(), /unknown_key/);
  w.pass(MIN);
  const n = w.sent.length;
  w.songTo("ali", "sara");
  w.ask("ali", "sara");
  w.pass(MIN);
  assert.equal(w.sent.length, n, "nothing for Sara goes to this phone");
  assert.deepEqual(hers.tags(), []);
  w.songTo("ali", "bahar", 5);
  assert.equal(w.sent.length, n + 1);
  assert.match(hers.ask().songs.body, /Secret Title 5/);
  // The same key under another account moves too; signed off, nobody is told.
  hers.register();
  w.push.register(w.uid.cyrus, { device: "x", key: hers.key, type: "none" });
  assert.deepEqual(hers.tags(), []);
  assert.deepEqual([w.push.off({ key: hers.key }), w.push.off({ key: hers.key }), w.push.off({})], [{ ok: true }, { ok: true }, { ok: true }]);
  assert.throws(() => hers.raw(), /unknown_key/);
});

test("signed out here, elsewhere, everywhere; deleted: no key works, no wake-up leaves", () => {
  const out = new Set();
  const w = world({ stillIn: (r) => !out.has(r.sid) });
  w.befriend("ali", "sara");
  const add = (sid) => {
    const d = w.device("sara");
    w.push.register(w.uid.sara, { device: d.device, key: d.key, type: "fcm", fid: d.fid, platform: "android" }, { sid, iat: 5 });
    return d;
  };
  const works = (d) => { try { d.raw(); return true; } catch (e) { assert.equal(e.code, "unknown_key"); return false; } };
  const [a, b, c, old] = [add("s1"), add("s2"), add("s3"), add("older")];
  w.push.signedOut(w.uid.sara, (x) => !x || x === "s1");
  assert.deepEqual([a, b, c, old].map(works), [false, true, true, false]);
  w.push.signedOut(w.uid.sara, (x) => x !== "s2", { renewed: true });
  assert.deepEqual([b, c].map(works), [true, false]);
  assert.equal(w.push.db.prepare("SELECT iat FROM devices").get().iat, Math.floor(w.clock.t / 1000));
  // Signed out some other way (a new password by e-mail): found when it matters.
  w.pass(MIN);
  out.add("s2");
  const n = w.sent.length;
  w.songTo("ali", "sara");
  w.pass(5 * MIN);
  assert.equal(w.sent.length, n);
  assert.equal(works(b), false);
  assert.equal(w.push.db.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 0);

  // Deleted: also as somebody else's news.
  const ali = w.device("ali");
  const sara = w.device("sara");
  w.befriend("ali", "cyrus");
  assert.deepEqual(ali.tags(), ["accepted"]);
  w.friends.removeAll(w.uid.cyrus);
  w.push.removeAll(w.uid.cyrus);
  assert.deepEqual(ali.tags(), []);
  w.push.removeAll(w.uid.sara);
  assert.equal(works(sara), false);
  assert.equal(works(ali), true);
});

test("a sign-out while a wake-up waits for its turn: it isn't sent", () => {
  const w = world();
  w.befriend("ali", "sara");
  const d = w.device("sara"); // its hello went now: the next one waits 10 s
  w.songTo("ali", "sara");
  assert.equal(d.wakes().length, 1);
  w.push.signedOut(w.uid.sara);
  w.pass(MIN);
  assert.equal(d.wakes().length, 1);
});

test("what leaves the server names nobody and nothing", async () => {
  const requests = [];
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const w = world({
    sender: (more) => new PushSender({
      ...more, vapidKey: ec, fcmKey: { email: "push@project.example", project: "project", key: rsa.privateKey }, sendUrl: "http://127.0.0.1/send", tokenUrl: "http://127.0.0.1/token",
      allowHost: () => true,
      fetchImpl: async (url, init) => (requests.push({ url, headers: { ...init.headers }, body: init.body }), String(url).endsWith("/token") ? Response.json({ access_token: "T" }) : new Response("{}", { status: url.includes("/send") ? 200 : 201 })),
    }),
  });
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const phone = w.device("sara");
  const web = w.device("sara", { type: "web", platform: "web", sub: { endpoint: "http://127.0.0.1/push/opaque", keys: { p256dh: ecdh.getPublicKey("base64url"), auth: randomBytes(16).toString("base64url") } } });
  for (const d of [phone, web]) d.newest = () => [...(w.push.open.get(createHash("sha256").update(d.key).digest("hex"))?.keys() || [])].at(-1);
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  await settle();
  w.befriend("sara", "ali"); // "accepted"
  const { thread } = w.support.fromUser({ uid: w.uid.sara, text: "help" });
  const steps = [
    () => w.act("bahar", "request", "sara"),
    () => w.songTo("ali", "sara", 1, "a private note"),
    () => w.ask("ali", "sara"),
    () => w.support.reply(thread.id, "a private answer"),
    () => w.push.news(w.uid.sara, "plan", "ends", 1),
  ];
  for (const step of steps) {
    await step();
    await settle();
    w.pass(12 * S);
    await settle();
    for (const d of [phone, web]) d.ask();
  }
  assert.ok(requests.length >= 8, `${requests.length} requests`);
  const never = [...Object.values(NAMES), ...Object.keys(NAMES), ...Object.values(w.uid), "Secret", "Hidden", "private", "room", "song", "friend", "support", "plan", "family", "accept", "account_id", phone.key, web.key, phone.device];
  const seen = new Set();
  for (const r of requests) {
    if (r.url.endsWith("/token")) continue;
    const text = `${r.url}\n${JSON.stringify(r.headers)}\n${Buffer.isBuffer(r.body) ? r.body.toString("latin1") : r.body}`;
    for (const x of never) assert.ok(!text.toLowerCase().includes(x.toLowerCase()), `${x} in ${text.slice(0, 200)}`);
    if (typeof r.body !== "string") continue;
    const { message } = JSON.parse(r.body);
    assert.deepEqual([Object.keys(message), Object.keys(message.data), Object.keys(message.android)], [["fid", "data", "android"], ["w", "s"], ["priority", "ttl", "restricted_package_name"]]);
    seen.add(`${message.data.s} ${message.android.priority}`);
  }
  assert.deepEqual([...seen].sort(), ["0 NORMAL", "1 HIGH"]);
});

test("limits: registrations, questions, devices per account; what is broken is refused", () => {
  const w = world();
  const good = () => ({ device: "d", key: keyOf(), type: "none" });
  const reg = (o, more) => { try { return w.push.register(w.uid.sara, { ...good(), ...o }, more); } catch (e) { return `${e.status} ${e.code}`; } };
  for (const bad of [{ key: "short" }, { key: null }, { device: "" }, { device: 5 }, { type: "sms" }, { type: undefined }]) assert.equal(reg(bad), "400 bad_body", JSON.stringify(bad));
  assert.equal(reg({ type: "fcm" }), "400 bad_address");
  assert.equal(reg({ type: "web", sub: { endpoint: "https://evil.example/" } }), "400 bad_address");
  let n = 0;
  while (reg({ device: `d${n}` }).ok) n++;
  assert.equal(n, 30);
  assert.equal(w.push.db.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 20);
  w.pass(HOUR);
  // A whole network behind one address: only what is new counts there.
  const k = keyOf();
  for (let i = 0; i < 25; i++) assert.ok(reg({ key: k }, { ip: "5.5.5.5" }).ok);
  assert.equal(w.push.limits.registerIp.count("5.5.5.5", w.clock.t), 1);
  const ask = (key, ip) => { try { w.push.pending({ key }, { ip }); return "ok"; } catch (e) { return e.code; } };
  const answers = Array.from({ length: 121 }, () => ask(k, "5.5.5.6"));
  assert.deepEqual([answers.at(-2), answers.at(-1)], ["ok", "slow_down"]);
  const guesses = Array.from({ length: 61 }, () => ask(keyOf(), "5.5.5.7"));
  assert.deepEqual([guesses.at(-2), guesses.at(-1)], ["unknown_key", "slow_down"]);
  assert.equal(ask(undefined), "bad_body");
  // Only keys that exist are counted one by one.
  assert.deepEqual([...w.push.limits.ask.hits.values()].map((h) => h.count), [121]);
  // Nonsense in "have" harms nobody.
  const d = w.device("ali");
  d.raw({ have: { __proto__: 5, songs: "x", friends: -1, "room:../..": 5, constructor: 9, plan: 1e400, ...Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`room:aaaaaaaa${i}`, i])) } });
  d.raw({ have: [1, 2] });
  assert.deepEqual(d.raw({ have: "x" }).notices, []);
});

test("kept over a restart; old entries are forgotten", () => {
  const dir = mkdtempSync(join(tmpdir(), "push-db-"));
  const file = join(dir, "push", "push.db");
  const a = world({ file });
  a.befriend("ali", "sara");
  const d = a.device("sara");
  a.songTo("ali", "sara");
  d.ask();
  a.push.flush();
  a.push.db.close();
  const b = world({ file });
  const again = () => b.push.pending({ key: d.key, have: {} });
  assert.deepEqual(again().notices, []);
  assert.equal(b.push.db.prepare("SELECT shown FROM devices").get().shown.includes("songs"), true);
  b.clock.t += 59 * DAY;
  b.push.tick();
  assert.deepEqual(again().notices, []);
  b.clock.t += 2 * DAY;
  b.push.tick();
  assert.throws(again, /unknown_key/);
  assert.deepEqual(b.errors, []);
});

test("an account's name is always the current one", () => {
  const accounts = new AccountStore({ dir: mkdtempSync(join(tmpdir(), "names-")) });
  accounts.data.users.first = { uid: "aaaaaaaaaaaa" };
  assert.equal(accounts.usernameOf("aaaaaaaaaaaa"), "first");
  accounts.data.users.second = accounts.data.users.first; // renamed
  delete accounts.data.users.first;
  assert.equal(accounts.usernameOf("aaaaaaaaaaaa"), "second");
  accounts.data = { users: { second: { uid: "bbbbbbbbbbbb" } } }; // somebody else has it now
  assert.deepEqual([accounts.usernameOf("aaaaaaaaaaaa"), accounts.usernameOf("bbbbbbbbbbbb")], [null, "second"]);
});

test("a message: who wrote, never what; once a minute for each friend, gone when it is read", () => {
  const w = world();
  w.befriend("ali", "sara");
  w.befriend("bahar", "sara");
  w.pass(MIN);
  const d = w.device("sara", { build: 120 });
  const fa = w.device("sara", { build: 120, lang: "fa", fid: null, type: "none" });
  const old = w.device("sara", { build: 113 });
  const mute = w.device("sara", { build: 120, off: ["songs"] });
  w.pass(MIN);
  const hello = [d, old, mute].map((x) => x.wakes().length);
  const woken = () => [d, old, mute].map((x, i) => x.wakes().length - hello[i]);
  w.say("ali", "sara", "THE SECRET WORDS");
  assert.deepEqual(woken(), [1, 0, 0], "not an app that can't show them, nor one that wants no songs");
  const { messages } = d.ask();
  assert.deepEqual({ ...messages, v: 0 }, { tag: "messages", v: 0, kind: "songs", title: "Ali Rezaei wrote to you", body: "Tap to read.", open: "n/friends", ring: true });
  assert.equal(fa.raw().notices.find((n) => n.tag === "messages").title, "Ali Rezaei برایتان پیام فرستاد");
  assert.deepEqual([old.tags(), mute.tags()].map((t) => t.includes("messages")), [false, false]);
  // He writes on: no new sound until a minute is over. Another friend is news.
  for (let i = 0; i < 5; i++) w.say("ali", "sara", `more ${i}`), w.pass(5 * S);
  assert.equal(woken()[0], 1);
  w.say("bahar", "sara", "hi");
  w.pass(10 * S);
  assert.equal(woken()[0], 2);
  const both = d.ask().messages;
  assert.deepEqual([both.title, both.body, both.ring], ["New messages from friends", "From Bahar, Ali Rezaei", true]);
  w.pass(MIN);
  const last = w.say("ali", "sara", "still there?");
  w.pass(10 * S);
  assert.equal(woken()[0], 3);
  assert.equal(d.ask().messages.ring, true);
  // Read on another device: it goes away here too.
  w.read("sara", "ali", last);
  w.read("sara", "bahar", "t1");
  w.pass(2 * MIN);
  assert.equal(d.wakes().at(-1).s, 0);
  d.ask();
  assert.ok(!d.tags().includes("messages"));
  // Muted, and after the friendship: nothing.
  w.friends.songs.mute(w.uid.sara, w.uid.ali, true);
  const n = woken()[0];
  w.say("ali", "sara", "listen");
  w.friends.songs.mute(w.uid.sara, w.uid.ali, false);
  w.act("sara", "block", "ali");
  w.pass(2 * MIN);
  assert.equal(woken()[0], n);
  assert.ok(!d.tags().includes("messages"));
  assert.ok(!JSON.stringify(w.sent).includes("SECRET"));
  assert.deepEqual(w.errors, []);
});

test("a talk that is open on a screen: nobody is woken, and nothing asks at every line", () => {
  const w = world();
  w.befriend("ali", "sara");
  w.pass(MIN);
  const d = w.device("sara", { build: 120 });
  const tablet = w.device("sara", { build: 120 });
  w.pass(MIN);
  // The tablet had shown an older one, and has been off since.
  const first = w.say("ali", "sara", "0");
  w.pass(2 * MIN);
  tablet.ask();
  const at = [d, tablet].map((x) => x.wakes().length);
  w.read("sara", "ali", first);
  let told = 0;
  const since = {};
  for (let i = 0; i < 200; i++) {
    d.screen(true);
    const id = w.say("ali", "sara", `line ${i}`);
    w.pass(2 * S);
    w.read("sara", "ali", id);
    w.pass(3 * S);
    for (const c of w.connect.take(w.uid.sara, d.device, since.seq || 0)) {
      since.seq = c.seq;
      if (c.cmd === "notices") told++;
    }
  }
  assert.ok(told <= 20, `told ${told} times in ${200 * 5} seconds`);
  assert.ok(d.wakes().length - at[0] <= 2 && tablet.wakes().length - at[1] <= 18, "only to take away what it shows");
  assert.ok([...d.wakes().slice(at[0]), ...tablet.wakes().slice(at[1])].every((m) => m.s === 0), "no sound anywhere");
  // Left unread on the screen for a while: the other one rings.
  w.say("ali", "sara", "hello?");
  w.pass(MIN);
  assert.ok([d, tablet].some((x) => x.wakes().at(-1).s === 1));
});

test("the second message within a minute is told when the minute is over, once", () => {
  const w = world();
  w.befriend("ali", "sara");
  w.pass(MIN);
  const d = w.device("sara", { build: 120 });
  w.pass(MIN);
  // The first is told in the open app, then the app is closed.
  d.screen(true);
  w.say("ali", "sara", "one");
  d.have = Object.fromEntries(d.raw({ front: true }).notices.map((n) => [n.tag, n.v]));
  d.raw({ front: true });
  d.screen(false);
  const n = d.wakes().length;
  w.pass(20 * S);
  const second = w.say("ali", "sara", "two");
  w.pass(10 * S);
  assert.equal(d.wakes().length, n, "not within the minute");
  w.pass(MIN);
  assert.equal(d.wakes().length, n + 1);
  assert.equal(d.ask().messages.ring, true);
  w.pass(5 * MIN);
  assert.equal(d.wakes().length, n + 1, "once");
  // Read before the minute is over: nothing.
  w.read("sara", "ali", second);
  w.pass(2 * MIN);
  w.say("ali", "sara", "three");
  d.ask();
  const four = w.say("ali", "sara", "four");
  w.read("sara", "ali", four);
  const sounds = () => d.wakes().filter((m) => m.s === 1).length;
  const before = sounds();
  w.pass(3 * MIN);
  assert.equal(sounds(), before);
  assert.deepEqual(w.errors, []);
});

test("only a computer: it is told of a message left unread when its window went away", () => {
  const w = world();
  w.befriend("ali", "sara");
  w.pass(MIN);
  const pc = w.device("sara", { build: 120, platform: "windows", fid: null, type: "none" });
  const hello = (front) => w.connect.hello(w.uid.sara, { id: pc.device, name: "pc", platform: "windows", front });
  hello(true);
  w.connect.take(w.uid.sara, pc.device, 0);
  w.say("ali", "sara", "one");
  hello(false);
  let told = 0, since = 0;
  for (let i = 0; i < 12; i++) {
    w.pass(5 * S);
    hello(false);
    for (const c of w.connect.take(w.uid.sara, pc.device, since)) {
      since = c.seq;
      if (c.cmd === "notices") told++;
    }
  }
  assert.ok(told >= 1);
  assert.equal(pc.ask().messages.ring, true);
});
