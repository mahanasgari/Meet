import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore, usernameShapeProblem } from "../src/accounts.js";
import { Friends } from "../src/friends.js";
import { SharedDocs, docsBackend } from "../src/shared_docs.js";
import { PublicPlaylists } from "../src/public_playlists.js";

const DAY = 86_400_000;
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const make = (o = {}) => {
  const clock = { t: Date.parse("2026-12-01T00:00:00Z") };
  const s = new AccountStore({ dir: mkdtempSync(join(tmpdir(), "un-")), now: () => clock.t, ...o });
  s.signup({ username: "sara", password: "password1", uid: A });
  s.signup({ username: "omid", password: "password1", uid: B });
  return { s, clock };
};

test("the rules: same shape as sign-up, reserved names, taken in any case", () => {
  const { s } = make();
  assert.deepEqual(s.checkUsername(A, "sara.k"), { ok: true });
  assert.deepEqual(s.checkUsername(A, "@Sara_K2"), { ok: true });
  assert.deepEqual(s.checkUsername(A, "sa"), { ok: false, error: "bad_username" });
  assert.deepEqual(s.checkUsername(A, "has space"), { ok: false, error: "bad_username" });
  assert.deepEqual(s.checkUsername(A, "x".repeat(25)), { ok: false, error: "bad_username" });
  assert.deepEqual(s.checkUsername(A, "سارا"), { ok: false, error: "bad_username" });
  assert.deepEqual(s.checkUsername(A, "Admin"), { ok: false, error: "reserved" });
  assert.deepEqual(s.checkUsername(A, "mini_player"), { ok: false, error: "reserved" });
  assert.deepEqual(s.checkUsername(A, "OMID"), { ok: false, error: "taken" });
  assert.deepEqual(s.checkUsername(A, "sara"), { ok: false, error: "same" });
  assert.equal(s.checkUsername(A, "constructor").ok, true, "no prototype names count as taken");
  assert.equal(usernameShapeProblem("support"), "reserved");
  assert.throws(() => s.signup({ username: "admin", password: "password1", uid: "cccccccccccc" }), /reserved/);
});

test("a change keeps the account; the old name still signs in and stays closed to others", () => {
  const { s, clock } = make();
  const r = s.rename(A, " Sara.K ");
  assert.equal(r.username, "sara.k");
  assert.equal(r.previous, "sara");
  assert.equal(s.usernameOf(A), "sara.k");
  assert.equal(s.login({ username: "sara.k", password: "password1" }), A);
  assert.equal(s.login({ username: "sara", password: "password1" }), A, "old name signs in during the alias window");
  assert.equal(s.uidOf("@SARA"), A);
  assert.equal(s.profile("sara").uid, A);
  assert.deepEqual(s.checkUsername(B, "sara"), { ok: false, error: "taken" });
  assert.throws(() => s.signup({ username: "sara", password: "password1", uid: "cccccccccccc" }), /taken/);
  assert.throws(() => s.rename(B, "sara"), /taken/);
  const info = s.usernameInfo(A);
  assert.equal(info.cooldownDays, 30);
  assert.deepEqual(info.aliases.map((a) => a.name), ["sara"]);
  assert.ok(info.nextChangeAt);
  // After 30 days the old name is free again.
  clock.t += 31 * DAY;
  assert.equal(s.uidOf("sara"), null);
  assert.equal(s.login({ username: "sara", password: "password1" }), null);
  assert.deepEqual(s.usernameInfo(A).aliases, []);
  s.signup({ username: "sara", password: "password1", uid: "cccccccccccc" });
  assert.equal(s.uidOf("sara"), "cccccccccccc");
  assert.equal(s.uidOf("sara.k"), A);
});

test("once per cooldown; one's own old name can be taken back after it", () => {
  const { s, clock } = make();
  s.rename(A, "sara_k");
  assert.throws(() => s.rename(A, "sara_k2"), (e) => e.message === "too_soon" && Boolean(e.nextChangeAt));
  clock.t += 29 * DAY;
  assert.throws(() => s.rename(A, "sara_k2"), /too_soon/);
  assert.equal(s.checkUsername(A, "sara").ok, true, "own alias is not taken for its owner");
  clock.t += 2 * DAY; // 31 days: cooldown over, "sara" alias just ended too
  s.rename(A, "sara");
  assert.equal(s.usernameOf(A), "sara");
  assert.deepEqual(s.usernameInfo(A).aliases.map((a) => a.name), ["sara_k"]);
  assert.equal(s.data.users.sara.usernameHistory.length, 2);
  assert.throws(() => s.rename("cccccccccccc", "nobody1"), /no_account/);
});

test("cooldown and alias window are configurable", () => {
  const { s, clock } = make({ renameCooldownDays: 0, aliasDays: 0 });
  s.rename(A, "sara1");
  s.rename(A, "sara2");
  assert.equal(s.uidOf("sara1"), null);
  assert.equal(s.uidOf("sara"), null);
  clock.t += 1;
  assert.equal(s.usernameInfo(A).nextChangeAt, null);
});

test("the change reaches the synced store (mirrors), the old record is gone", () => {
  const dir = mkdtempSync(join(tmpdir(), "un-docs-"));
  const docs = new SharedDocs(join(dir, "shared.db"));
  const s = new AccountStore({ dir, backend: docsBackend(docs, "accounts") });
  s.signup({ username: "sara", password: "password1", uid: A });
  s.rename(A, "sara.k");
  const all = docs.all("accounts");
  assert.deepEqual(Object.keys(all), ["sara.k"]);
  assert.equal(all["sara.k"].uid, A);
  assert.equal(all["sara.k"].aliases[0].name, "sara");
  const mirror = new AccountStore({ dir: mkdtempSync(join(tmpdir(), "un-m-")), backend: docsBackend(docs, "accounts") });
  assert.equal(mirror.login({ username: "sara", password: "password1" }), A);
});

test("friends follow the account: lists show the new name, the old one still finds them", () => {
  const { s } = make();
  const f = new Friends({ file: ":memory:", accounts: s });
  f.act(A, { action: "request", user: "omid" });
  f.act(B, { action: "accept", user: "sara" });
  const link = f.link(A);
  s.rename(A, "sara.k");
  assert.deepEqual(f.list(B).friends.map((p) => p.username), ["sara.k"]);
  assert.equal(f.find(B, { user: "sara" }).username, "sara.k", "old name finds the person");
  assert.equal(f.find(B, { user: "sara" }).relation, "friend");
  assert.equal(f.owner(link).username, "sara.k", "the friend link keeps working");
  f.act(B, { action: "remove", user: "sara" });
  assert.deepEqual(f.list(B).friends, []);
});

test("published playlists show the new name", () => {
  const clean = (t) => (t && t.id && t.u ? { id: t.id, t: t.t || "?", a: t.a || "", u: t.u } : null);
  const p = new PublicPlaylists({ file: join(mkdtempSync(join(tmpdir(), "un-pp-")), "p.db"), cleanTrack: clean });
  const tracks = Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, t: `Song ${i}`, u: `https://music.youtube.com/watch?v=s${i}` }));
  p.publish({ owner: A, ownerName: "sara", name: "Mix", tag: "happy", tracks });
  assert.equal(p.renameOwner(A, "sara.k"), 1);
  assert.equal(p.mine(A)[0].owner, "sara.k");
});
