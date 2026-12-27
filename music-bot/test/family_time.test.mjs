import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountSafety } from "../src/account_safety.js";
import { AccountStore, FAMILY_SEATS } from "../src/accounts.js";
import { Payments } from "../src/payments.js";
import { parsePrices } from "../src/pay_prices.js";

const DAY = 86_400_000;
const MIN = 60_000;
const T0 = Date.parse("2027-02-01T08:00:00Z");
const iso = (t) => new Date(t).toISOString();

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "fam-"));
  const clock = { t: T0 };
  const accounts = new AccountStore({ dir, now: () => clock.t });
  const prices = parsePrices({ launch: { off: true }, newUser: { percent: 0 } });
  const pay = new Payments({
    file: join(dir, "pay", "payments.db"), accounts, prices: () => prices,
    card: { number: "1111222233337890", holder: "Holder" }, now: () => clock.t, log: { warn() {}, error() {} },
  });
  let n = 0;
  const user = (name) => {
    const uid = (++n).toString(16).padStart(12, "a");
    accounts.signup({ username: name, password: "password1", uid });
    return uid;
  };
  const rec = (uid) => accounts.data.users[accounts.usernameOf(uid)];
  // An owner with 30 days of Family, a member with a paid year, one without a plan.
  const owner = user("owner");
  const ann = user("ann");
  const ben = user("ben");
  accounts.extendPlan(owner, { plan: "family", days: 30, orderId: "f1" }, clock.t);
  accounts.extendPlan(ann, { plan: "plus", days: 365, orderId: "a1" }, clock.t);
  accounts.joinFamily(owner, ann, clock.t);
  accounts.joinFamily(owner, ben, clock.t);
  const plan = (uid) => accounts.access(uid, clock.t).plan;
  const leftDays = (uid) => Math.round((Date.parse(plan(uid).until) - clock.t) / DAY);
  return { dir, clock, accounts, pay, user, rec, owner, ann, ben, plan, leftDays };
}

test("the owner's account is deleted: members get their own time back at once, once", async () => {
  const { accounts, pay, clock, rec, owner, ann, ben, plan, dir } = setup();
  clock.t += 5 * DAY;
  const noop = { purge() {}, logoutAll() {} };
  const safety = new AccountSafety({ accounts, invites: noop, revocations: noop, dataDir: dir, now: () => clock.t, log: { log() {}, error() {} } });
  assert.equal(await safety.deleteUser(owner), true);
  assert.deepEqual([plan(ann).id, plan(ann).until], ["plus", iso(clock.t + 365 * DAY)]);
  assert.equal(rec(ann).savedPlan, undefined);
  assert.equal(plan(ben).id, "free");
  assert.equal(rec(ben).plan, undefined);
  const until = plan(ann).until;
  clock.t += 10 * DAY;
  pay.tick();
  assert.equal(plan(ann).until, until);
});

test("the family runs out: nothing changes in the 3 grace days, then the member's time runs", () => {
  const { accounts, pay, clock, owner, ann, ben, plan, leftDays } = setup();
  clock.t += 32 * DAY; // 2 days into the grace
  pay.tick();
  assert.equal(plan(ann).id, "family");
  assert.ok(accounts.frozenTime(ann));
  clock.t += DAY + MIN;
  assert.equal(plan(ann).id, "plus"); // also before the job wrote it down
  pay.tick();
  assert.equal(leftDays(ann), 365);
  assert.equal(accounts.frozenTime(ann), null);
  const until = plan(ann).until;
  for (let i = 0; i < 5; i++) {
    clock.t += DAY;
    pay.tick();
  }
  assert.equal(plan(ann).until, until);
  // Someone without time of their own keeps the seat for a late renewal.
  assert.equal(plan(ben).id, "free");
  assert.deepEqual(accounts.family(owner, clock.t).members.map((m) => m.uid), [ben]);
  accounts.extendPlan(owner, { plan: "family", days: 30, orderId: "f2" }, clock.t);
  assert.equal(plan(ben).id, "family");
  assert.deepEqual([plan(ann).id, plan(ann).until], ["plus", until]);
  // The first member may come back in: their time waits again.
  accounts.joinFamily(owner, ann, clock.t);
  assert.equal(plan(ann).id, "family");
  clock.t += 10 * DAY;
  accounts.leaveFamily(owner, ann, clock.t);
  assert.equal(leftDays(ann), 360);
});

test("the owner renews within the grace: nothing changes for a member", () => {
  const { accounts, pay, clock, owner, ann, plan, leftDays } = setup();
  clock.t += 32 * DAY;
  pay.tick();
  accounts.extendPlan(owner, { plan: "family", days: 30, orderId: "f2" }, clock.t);
  clock.t += 20 * DAY;
  pay.tick();
  assert.equal(plan(ann).id, "family");
  accounts.leaveFamily(owner, ann, clock.t);
  assert.equal(leftDays(ann), 365);
});

test("the owner has Plus or Free now: members' own time is back", () => {
  const a = setup();
  a.clock.t += 40 * DAY;
  a.accounts.extendPlan(a.owner, { plan: "plus", days: 30, orderId: "p1" }, a.clock.t);
  a.pay.tick();
  assert.deepEqual([a.plan(a.ann).id, a.leftDays(a.ann)], ["plus", 365]);
  assert.deepEqual([a.pay.familyView(a.ben).family, a.pay.familyView(a.ben).ended], [null, true]);
  a.clock.t += 15 * DAY;
  assert.equal(a.pay.familyView(a.ben).ended, undefined);
  const b = setup();
  b.accounts.setAccess(b.owner, { plan: "free" });
  b.pay.tick();
  assert.equal(b.plan(b.ann).id, "plus");
  assert.equal(b.accounts.frozenTime(b.ann), null);
});

test("records left behind by an earlier version are put right on their own, once", () => {
  const { accounts, pay, clock, rec, owner, ann, ben, plan, leftDays, user } = setup();
  const cat = user("cat");
  accounts.extendPlan(cat, { plan: "plus", days: 100, orderId: "c1" }, clock.t);
  accounts.joinFamily(owner, cat, clock.t);
  // As it was left: the owner's record is gone, theirs still names it.
  delete accounts.data.users.owner;
  clock.t += 200 * DAY;
  const back = accounts.settleFamilies(clock.t);
  assert.deepEqual(back.map((b) => b.uid).sort(), [ann, ben, cat].sort());
  assert.deepEqual([plan(ann).id, leftDays(ann), leftDays(cat)], ["plus", 365, 100]);
  assert.equal(rec(ben).plan, undefined);
  assert.deepEqual(accounts.settleFamilies(clock.t), []);
  clock.t += DAY;
  pay.tick();
  assert.deepEqual([leftDays(ann), leftDays(cat)], [364, 99]);
  // A restart reads the same records and changes nothing.
  const again = new AccountStore({ dir: accounts.dir, now: () => clock.t });
  assert.deepEqual(again.settleFamilies(clock.t), []);
  assert.equal(again.access(ann, clock.t).plan.until, plan(ann).until);
});

test("a plan set by hand keeps the frozen time: it starts when that plan ends", () => {
  const { accounts, pay, clock, owner, ann, plan, leftDays } = setup();
  accounts.setAccess(ann, { plan: "plus", until: iso(clock.t + 10 * DAY) });
  assert.equal(leftDays(ann), 10);
  assert.equal(accounts.frozenTime(ann).days, 365);
  assert.equal(accounts.family(owner, clock.t).members.length, 1);
  pay.tick();
  assert.equal(leftDays(ann), 10);
  clock.t += 10 * DAY + MIN;
  pay.tick();
  assert.deepEqual([plan(ann).id, leftDays(ann)], ["plus", 365]);
  assert.equal(accounts.frozenTime(ann), null);
  // Set to Free while in a family: out of it, their own time runs.
  const b = setup();
  assert.equal(b.accounts.setAccess(b.ann, { plan: "free" }).plan.id, "plus");
  assert.equal(b.leftDays(b.ann), 365);
  // The dashboard sends the plan along with a new group: nobody leaves a family by it.
  const c = setup();
  const shown = c.plan(c.ann);
  c.accounts.setAccess(c.ann, { group: "beta", plan: shown.id, until: shown.until.slice(0, 10) });
  assert.deepEqual([c.plan(c.ann).family?.role, c.accounts.frozenTime(c.ann).days], ["member", 365]);
  assert.equal(c.accounts.access(c.ann, c.clock.t).group, "beta");
  // Nothing frozen is left: Free is Free.
  assert.equal(b.accounts.setAccess(b.ann, { plan: "free" }).plan.id, "free");
});

test("frozen time and a plan set by hand are both kept when joining a family again", () => {
  const { accounts, clock, owner, ann, leftDays } = setup();
  accounts.setAccess(ann, { plan: "plus", until: iso(clock.t + 10 * DAY) });
  accounts.joinFamily(owner, ann, clock.t);
  assert.equal(accounts.frozenTime(ann).days, 375);
  accounts.leaveFamily(owner, ann, clock.t);
  assert.equal(leftDays(ann), 375);
});

test("a refund of time bought before joining comes off the frozen time", () => {
  const { accounts, clock, owner, ann, plan } = setup();
  accounts.removePlanDays(ann, { orderId: "a1", ms: 365 * DAY, plan: "plus" }, clock.t);
  assert.equal(accounts.frozenTime(ann), null);
  assert.equal(plan(ann).id, "family");
  accounts.leaveFamily(owner, ann, clock.t);
  assert.equal(plan(ann).id, "free");
});

test("a deleted member frees the seat; a seat already lost comes back; removing one works", () => {
  const { accounts, pay, clock, owner, ann, ben, user } = setup();
  const more = [user("cat"), user("dan")];
  for (const m of more) accounts.joinFamily(owner, m, clock.t);
  assert.equal(pay.familyView(owner).family.free, 0);
  accounts.remove(ben);
  assert.equal(pay.familyView(owner).family.free, 1);
  assert.equal(accounts.family(owner, clock.t).members.length, FAMILY_SEATS - 2);
  // As an earlier version left it: the record is gone, the seat still taken.
  delete accounts.data.users.cat;
  assert.equal(pay.familyView(owner).family.free, 1);
  assert.equal(pay.removeMember(owner, more[0]).family.free, 2);
  delete accounts.data.users.dan;
  pay.tick();
  assert.equal(pay.familyView(owner).family.free, 3);
  assert.deepEqual(accounts.family(owner, clock.t).members.map((m) => m.uid), [ann]);
});

test("an invite waiting for a deleted account doesn't hold a seat", () => {
  const { accounts, pay, owner, user } = setup();
  const eve = user("eve");
  pay.invite(owner, "eve");
  assert.equal(pay.familyView(owner).family.free, 1);
  accounts.remove(eve);
  pay.tick();
  assert.equal(pay.familyView(owner).family.free, 2);
  assert.deepEqual(pay.familyView(owner).family.pending, []);
});

test("a member whose family ended is told, and can buy", () => {
  const { accounts, pay, clock, owner, ann, ben } = setup();
  clock.t += 34 * DAY;
  pay.tick();
  assert.equal(pay.familyView(ann).family, null);
  assert.equal(pay.familyView(ann).ended, true);
  assert.equal(pay.familyView(ben).family.active, false);
  assert.equal(pay.createOrder(ann, { plan: "plus", months: 1 }).order.status, "open");
  const o = pay.createOrder(ben, { plan: "plus", months: 1 }).order;
  pay.approve(o.id);
  assert.equal(accounts.access(ben, clock.t).plan.id, "plus");
  assert.equal(accounts.family(owner, clock.t).members.length, 0);
  clock.t += 15 * DAY;
  assert.equal(pay.familyView(ann).ended, undefined);
});
