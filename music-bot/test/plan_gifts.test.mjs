import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { InviteStore } from "../src/invites.js";
import { GIFTS, PlanGifts, reallyListens } from "../src/plan_gifts.js";
import { Support } from "../src/support.js";
import { startServer } from "./real_server.mjs";

const DAY = 86_400_000;
const NOW = Date.now();
const id = (i) => `yt_${String(i).padStart(11, "a")}`;
/** [n] songs over [days] days, as the history keeps them. */
const plays = (n, days, o = {}) => Array.from({ length: n }, (_, i) => ({ id: id(i), a: "Ebi", at: NOW - (i % days) * DAY, s: 100, ...o }));

function make() {
  const dir = mkdtempSync(join(tmpdir(), "gift-"));
  const clock = { t: NOW };
  const accounts = new AccountStore({ dir });
  const invites = new InviteStore(dir);
  const heard = {};
  const docs = { get: (_, k) => (k.endsWith(new Date(clock.t).toISOString().slice(0, 7)) ? { e: heard[k.split(":")[0]] || [] } : null) };
  const open = () => new PlanGifts({ dir, accounts, invites, docs, now: () => clock.t, log: { error() {} } });
  accounts.signup({ username: "ada", password: "password1", uid: "aaaaaaaaaaaa" });
  const join1 = (name) => {
    const e = invites.createForUser("aaaaaaaaaaaa", name);
    const { uid } = invites.redeem(e.code);
    accounts.signup({ username: name, password: "password1", uid });
    return uid;
  };
  const left = (uid) => Math.round((Date.parse(accounts.access(uid, clock.t).plan.until) - clock.t) / DAY);
  return { dir, clock, accounts, invites, heard, open, join1, left };
}

test("really listens: enough songs on enough days, no skips, imports or removed", () => {
  assert.ok(reallyListens(plays(10, 2)));
  assert.ok(!reallyListens(plays(9, 2)));
  assert.ok(!reallyListens(plays(10, 1)));
  for (const o of [{ s: 5 }, { imp: 1 }, { del: 1 }, { id: id(1) }]) assert.ok(!reallyListens(plays(20, 3, o)), JSON.stringify(o));
});

test("welcome: 30 days once, 44 with a friend's invite, also after a restart", () => {
  const { open, join1, left, accounts, clock } = make();
  let g = open();
  const bob = join1("bob");
  assert.deepEqual([g.welcome("aaaaaaaaaaaa"), g.welcome(bob)], [30, 44]);
  assert.deepEqual([left("aaaaaaaaaaaa"), left(bob)], [30, 44]);
  assert.equal(accounts.access(bob).plan.id, "gift");
  g = open();
  assert.deepEqual([g.welcome("aaaaaaaaaaaa"), g.welcome(bob), g.welcome("nobody")], [0, 0, 0]);
  clock.t += 60 * DAY;
  assert.equal(accounts.access(bob, clock.t).plan.id, "free");
  assert.equal(g.welcome(bob), 0);
});

test("welcome days come on top of a bought plan and never lower it", () => {
  const { open, left, accounts } = make();
  accounts.extendPlan("aaaaaaaaaaaa", { plan: "family", days: 30, orderId: "o1" });
  assert.equal(open().welcome("aaaaaaaaaaaa"), 30);
  assert.equal(accounts.access("aaaaaaaaaaaa").plan.id, "family");
  assert.equal(left("aaaaaaaaaaaa"), 45); // 30 Plus days are 15 Family days
});

test("inviter: 14 days and an invite per friend who really listens, once", () => {
  const { open, join1, left, heard, invites } = make();
  const g = open();
  const me = "aaaaaaaaaaaa";
  const [bob, cy] = [join1("bob"), join1("cyr")];
  assert.equal(invites.remainingQuota(me), 1);
  assert.equal(g.reward(me), 0);
  heard[bob] = plays(12, 3);
  heard[cy] = plays(3, 3);
  assert.equal(g.reward(me), 1);
  assert.deepEqual([left(me), invites.remainingQuota(me), g.rewarded(bob), g.rewarded(cy)], [14, 2, true, false]);
  assert.equal(open().reward(me), 0);
  const s = g.summary(me, { on: true });
  assert.deepEqual([s.on, s.activeFriends, s.earnedDays, s.friendDays], [true, 1, 14, 14]);
  assert.equal(g.summary(me).earnedDays, 0);
  assert.equal(g.reward(bob), 0); // the friend gets nothing for being invited here
});

test("the page says what this inviter really gets, and how many a year", () => {
  const { open, join1, left, heard, accounts, clock } = make();
  const me = "aaaaaaaaaaaa";
  const g = open();
  const says = (on = true) => g.summary(me, { on });
  assert.deepEqual([says().daysPerFriend, says().perYear], [14, GIFTS.perYear]);
  accounts.extendPlan(me, { plan: "plus", days: 30, orderId: "p" }, clock.t);
  assert.equal(says().daysPerFriend, 14);
  accounts.extendPlan(me, { plan: "family", days: 30, orderId: "f" }, clock.t);
  const had = left(me);
  const { daysPerFriend } = says();
  assert.equal(daysPerFriend, 7);
  heard[join1("bob")] = plays(12, 3);
  assert.equal(g.reward(me), 1);
  assert.equal(left(me) - had, daysPerFriend); // what it said is what came
  assert.equal(says().earnedDays, 7);
  // A member of somebody's Family gets them on their own plan, later.
  const kid = join1("kid");
  accounts.joinFamily(me, kid, clock.t);
  assert.equal(g.summary(kid, { on: true }).daysPerFriend, 14);
  assert.equal(g.summary("nobody", { on: true }).daysPerFriend, 14);
});

test("a year has an end, and a broken file is not an empty one", () => {
  const { open, join1, heard, invites, dir, clock } = make();
  const g = open();
  const me = "aaaaaaaaaaaa";
  invites.setQuota(me, 20);
  for (let i = 0; i < GIFTS.perYear + 2; i++) heard[join1(`friend${i}`)] = plays(12, 3);
  assert.equal(g.reward(me), GIFTS.perYear);
  assert.equal(g.reward(me), 0);
  clock.t += 366 * DAY;
  for (const k of Object.keys(heard)) heard[k] = heard[k].map((p) => ({ ...p, at: p.at + 366 * DAY }));
  assert.equal(g.reward(me), 2);
  writeFileSync(join(dir, "plan_gifts.json"), "{broken");
  assert.throws(open);
});

test("a friend who listened is not forgotten: the days come later, once", () => {
  const { open, join1, left, heard, accounts, clock, invites } = make();
  const me = "aaaaaaaaaaaa";
  let g = open();
  const [bob, own] = [join1("bob"), "bbbbbbbbbbbb"];
  accounts.signup({ username: "owner", password: "password1", uid: own });
  accounts.extendPlan(own, { plan: "family", days: 400, orderId: "f" }, clock.t);
  accounts.joinFamily(own, me, clock.t);
  assert.equal(g.listened(bob), false); // nothing heard yet
  heard[bob] = plays(12, 3);
  assert.equal(g.listened(bob, () => false), false); // switched off for the inviter
  assert.equal(g.listened(bob), true);
  assert.equal(g.listened(bob), false); // written down once
  assert.equal(g.reward(me), 0); // in a family: not now
  clock.t += 70 * DAY; // long after the months that are looked at
  accounts.leaveFamily(own, me, clock.t);
  g = open();
  assert.equal(g.reward(me), 1);
  assert.deepEqual([left(me), invites.quotaOf(me), g.rewarded(bob)], [14, 4, true]);
  assert.deepEqual([g.listened(bob), g.reward(me), open().reward(me), left(me)], [false, 0, 0, 14]);
});

test("asking while in a family writes it down too; the yearly end counts what still waits", () => {
  const { open, join1, heard, accounts, clock, invites, left } = make();
  const me = "aaaaaaaaaaaa";
  const own = "bbbbbbbbbbbb";
  invites.setQuota(me, 30);
  const friends = Array.from({ length: GIFTS.perYear + 2 }, (_, i) => join1(`friend${i}`));
  accounts.signup({ username: "owner", password: "password1", uid: own });
  accounts.extendPlan(own, { plan: "family", days: 400, orderId: "f" }, clock.t);
  accounts.joinFamily(own, me, clock.t);
  heard[friends[0]] = plays(12, 3);
  const g = open();
  assert.equal(g.reward(me), 0);
  assert.equal(g.listened(friends[0]), false); // written down by the ask
  for (const f of friends.slice(1)) {
    heard[f] = plays(12, 3);
    g.listened(f);
  }
  accounts.leaveFamily(own, me, clock.t);
  assert.equal(g.reward(me), GIFTS.perYear);
  assert.equal(left(me), GIFTS.perYear * 14);
  assert.equal(g.reward(me), 0);
});

test("support: people with a plan are answered first, but only while they wait", () => {
  let t = NOW;
  const s = new Support({ file: ":memory:", now: () => ++t, planOf: (uid) => (uid === "p" ? "plus" : "free") });
  s.fromUser({ uid: "p", name: "Paid", text: "hi" });
  s.fromUser({ uid: "f", name: "Free", text: "hi" });
  assert.deepEqual(s.list().map((x) => [x.name, x.plan]), [["Paid", "plus"], ["Free", undefined]]);
  s.open(s.list()[0].id);
  assert.deepEqual(s.list().map((x) => x.name), ["Free", "Paid"]);
});

let s;
before(async () => {
  s = await startServer();
});
after(() => s?.stop());

test("through the real server: off gives nothing, on gives days at the next check-in", async () => {
  await s.setMode("invite_only");
  const first = await s.register({ username: "ada_g", inviteCode: (await s.invite("Ada")).code }, { ip: "5.4.1.1" });
  const ada = { token: first.body.token };
  const me = async (u) => (await s.call("GET", "/account/me", undefined, u)).body;
  const flag = (key) => s.admin("POST", "/admin/api/features", { key, audience: "everyone", percent: 100 });
  assert.equal((await me(ada)).plan.id, "free");
  assert.equal((await s.call("GET", "/account/invites", undefined, ada)).body.reward.on, false);
  assert.equal((await flag("welcome_plus")).status, 200);
  await flag("invite_rewards");
  await flag("free_limits");
  let a = await me(ada);
  assert.equal(a.plan.id, "gift");
  assert.equal(Math.round((Date.parse(a.plan.until) - Date.now()) / DAY), 30);
  assert.deepEqual([a.limits.skipsPerHour, a.freeLimits.skipsPerHour, a.freeLimits.allTimeStats], [undefined, 15, 0]);
  const { code } = (await s.post("/account/invites", { name: "Bob" }, ada)).body;
  const bob = { token: (await s.register({ username: "bob_g", inviteCode: code }, { ip: "5.4.1.2" })).body.token };
  assert.equal(Math.round((Date.parse((await me(bob)).plan.until) - Date.now()) / DAY), 44);
  const heard = plays(12, 3).map((p) => ({ ...p, t: "Song", d: 200 }));
  assert.equal((await s.post("/account/history", { plays: heard }, bob)).body.changed, 12);
  a = await me(ada);
  assert.equal(Math.round((Date.parse(a.plan.until) - Date.now()) / DAY), 44);
  const inv = (await s.call("GET", "/account/invites", undefined, ada)).body;
  assert.deepEqual([inv.quota, inv.remaining, inv.reward.earnedDays, inv.reward.activeFriends], [4, 3, 14, 1]);
});
