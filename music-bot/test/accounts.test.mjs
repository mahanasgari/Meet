import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";

const store = () => new AccountStore({ dir: mkdtempSync(join(tmpdir(), "acc-")) });
const U = "aaaaaaaaaaaa";

test("signup, login, wrong password, persistence", () => {
  const s = store();
  const { recoveryCode } = s.signup({ username: " Bob_1 ", password: "password1", uid: U });
  assert.match(recoveryCode, /^([A-Z2-9]{4}-){3}[A-Z2-9]{4}$/);
  assert.equal(s.login({ username: "bob_1", password: "password1" }), U);
  assert.equal(s.login({ username: "bob_1", password: "nope" }), null);
  assert.equal(s.login({ username: "ghost", password: "password1" }), null);
  assert.equal(s.usernameOf(U), "bob_1");
  assert.equal(new AccountStore({ dir: s.dir }).login({ username: "BOB_1", password: "password1" }), U);
});

test("taken, has_account, bad input", () => {
  const s = store();
  s.signup({ username: "alice", password: "password1", uid: U });
  assert.throws(() => s.signup({ username: "alice", password: "password1", uid: "bbbbbbbbbbbb" }), /taken/);
  assert.throws(() => s.signup({ username: "alice2", password: "password1", uid: U }), /has_account/);
  for (const u of ["ab", "a b c", "x".repeat(25), "bad!"])
    assert.throws(() => s.signup({ username: u, password: "password1", uid: "cccccccccccc" }), /bad_username/);
  assert.throws(() => s.signup({ username: "okname", password: "short", uid: "cccccccccccc" }), /bad_password/);
  assert.throws(() => s.signup({ username: "okname", password: "x".repeat(201), uid: "cccccccccccc" }), /bad_password/);
});

test("recover sets a new password", () => {
  const s = store();
  const { recoveryCode } = s.signup({ username: "carol", password: "password1", uid: U });
  assert.equal(s.recover({ username: "carol", recoveryCode: "AAAA-AAAA-AAAA-AAAA", newPassword: "newpass99" }), null);
  assert.equal(s.recover({ username: "carol", recoveryCode: recoveryCode.toLowerCase(), newPassword: "short" }), null);
  assert.equal(s.recover({ username: "carol", recoveryCode: recoveryCode.toLowerCase(), newPassword: "newpass99" }), U);
  assert.equal(s.login({ username: "carol", password: "password1" }), null);
  assert.equal(s.login({ username: "carol", password: "newpass99" }), U);
});

test("data round trip and size limit", () => {
  const s = store();
  assert.deepEqual(s.getData(U), { data: null, updatedAt: 0 });
  assert.equal(s.putData(U, { a: [1, 2] }, 123), 123);
  assert.deepEqual(s.getData(U), { data: { a: [1, 2] }, updatedAt: 123 });
  assert.throws(() => s.putData(U, "x".repeat(2_000_001)), /too_big/);
  assert.deepEqual(s.getData(U).data, { a: [1, 2] });
});

test("removals stay when an older app saves without them", () => {
  const s = store();
  const changes = { favorites: { a: -100 }, artists: {}, playlists: {} };
  s.putData(U, { favorites: [{ id: "b" }], changes }, 1);
  s.putData(U, { favorites: [{ id: "a" }, { id: "b" }] }, 2);
  assert.deepEqual(s.getData(U), { data: { favorites: [{ id: "a" }, { id: "b" }], changes }, updatedAt: 2 });
  // An app that knows them replaces them.
  s.putData(U, { favorites: [], changes: { favorites: { a: 5 } } }, 3);
  assert.deepEqual(s.getData(U).data.changes, { favorites: { a: 5 } });
  // The links of playlists saved from Explore stay the same way.
  const savedLists = { pl_1: { id: "AAAA1111", at: 5, songs: ["a"] } };
  s.putData(U, { favorites: [], changes: {}, savedLists }, 3);
  s.putData(U, { favorites: [], changes: {} }, 3);
  assert.deepEqual(s.getData(U).data.savedLists, savedLists);
  s.putData(U, { favorites: [] }, 3);
  assert.deepEqual(s.getData(U).data, { favorites: [], changes: {}, savedLists });
  s.putData(U, { favorites: [], changes: { favorites: { a: 5 } }, savedLists: {} }, 3);
  assert.deepEqual(s.getData(U).data.savedLists, {}, "an app that knows them may empty them");
  // No room for all: the library itself is saved.
  s.putData(U, { favorites: [], changes: { favorites: { a: 5 } }, savedLists }, 3);
  const big = "x".repeat(1_999_940);
  s.putData(U, { big }, 4);
  assert.deepEqual(Object.keys(s.getData(U).data), ["big"]);
});

test("links to shared playlists: only what can be one; they stay before the list of removals", () => {
  const s = store();
  const link = { id: "AAAA1111", at: 5, songs: ["a"] };
  s.putData(U, { savedLists: { ok: link, ["k".repeat(300)]: link, a: 5, b: { id: 7 }, c: { id: "x".repeat(90_000) } } }, 1);
  assert.deepEqual(s.getData(U).data.savedLists, { ok: link });
  // Too long with their songs: the links alone.
  const songs = [...Array(3000)].map((_, i) => `yt_${String(i).padStart(11, "0")}`);
  const many = Object.fromEntries([...Array(1200)].map((_, i) => [`pl_${i}`, { id: "AAAA1111", at: i, songs }]));
  s.putData(U, { favorites: [], savedLists: many }, 2);
  const kept = s.getData(U).data.savedLists;
  assert.deepEqual([Object.keys(kept).length, kept.pl_7], [1000, { id: "AAAA1111", at: 7 }]);
  // An older app's library leaves room for one of the two.
  s.putData(U, { changes: { favorites: { ["y".repeat(1000)]: 1 } }, savedLists: { pl: { id: "AAAA1111", at: 5, songs: ["z".repeat(800)] } } }, 3);
  s.putData(U, { big: "x".repeat(1_999_800) }, 4);
  assert.deepEqual(s.getData(U).data.savedLists, { pl: { id: "AAAA1111", at: 5 } });
  assert.equal(s.getData(U).data.changes, undefined);
});

test("a save based on an older copy is refused; without a base it works as before", () => {
  const s = store();
  assert.equal(s.putData(U, { n: 1 }, 10, { basedOn: 0 }), 10);
  assert.throws(() => s.putData(U, { n: 2 }, 11, { basedOn: 0 }), /changed/);
  assert.deepEqual(s.getData(U).data, { n: 1 });
  // Two saves in one millisecond still have different times.
  assert.equal(s.putData(U, { n: 2 }, 10, { basedOn: 10 }), 11);
  assert.throws(() => s.putData(U, { n: 3 }, 12, { basedOn: 10 }), /changed/);
  assert.equal(s.putData(U, { n: 4 }, 12), 12);
});

test("change password and rotate recovery", () => {
  const s = store();
  const { recoveryCode } = s.signup({ username: "dave", password: "password1", uid: U });
  assert.throws(() => s.changePassword({ uid: U, currentPassword: "nope", newPassword: "password2" }), /wrong_password/);
  s.changePassword({ uid: U, currentPassword: "password1", newPassword: "password2" });
  assert.equal(s.login({ username: "dave", password: "password2" }), U);
  const { recoveryCode: next } = s.rotateRecovery({ uid: U, password: "password2" });
  assert.notEqual(next, recoveryCode);
  assert.equal(s.recover({ username: "dave", recoveryCode, newPassword: "password3" }), null);
  assert.equal(s.recover({ username: "dave", recoveryCode: next, newPassword: "password3" }), U);
});

test("registerOpen and google link", () => {
  const s = store();
  const { uid, recoveryCode } = s.registerOpen({ username: "erin", password: "password1" });
  assert.match(recoveryCode, /^([A-Z2-9]{4}-){3}[A-Z2-9]{4}$/);
  assert.equal(s.login({ username: "erin", password: "password1" }), uid);
  s.linkGoogle({ uid, googleSub: "g-1", googleEmail: "erin@gmail.com" });
  assert.equal(s.findByGoogleSub("g-1").uid, uid);
  const other = s.registerOpen({ username: "frank", password: "password1" });
  assert.throws(
    () => s.linkGoogle({ uid: other.uid, googleSub: "g-1", googleEmail: "x@gmail.com" }),
    /google_taken/,
  );
});

test("admin sets a password without the current one", () => {
  const s = store();
  s.signup({ username: "erin", password: "password1", uid: U });
  assert.throws(() => s.adminSetPassword({ username: "nobody", newPassword: "password2" }), /no_account/);
  assert.throws(() => s.adminSetPassword({ username: "erin", newPassword: "short" }), /bad_password/);
  s.adminSetPassword({ username: " Erin ", newPassword: "password2" });
  assert.equal(s.login({ username: "erin", password: "password1" }), null);
  assert.equal(s.login({ username: "erin", password: "password2" }), U);
});

test("Google fills the email, name and photo; a chosen name and an existing email stay", () => {
  const s = store();
  const pic = "https://lh3.googleusercontent.com/a/photo=s96-c";
  const r = s.loginOrRegisterGoogle({ googleSub: "g-9", googleEmail: "Sara.K@Gmail.com", googleName: "Sara K", googlePicture: pic, uid: U });
  let p = s.profile(r.username);
  assert.equal(p.email, "sara.k@gmail.com", "Google's verified address is the account email");
  assert.equal(p.displayName, "Sara K");
  assert.equal(p.picture, pic);
  assert.equal(p.hasPassword, false);
  assert.equal(s.findByEmail("sara.k@gmail.com").uid, U, "reset by email finds it");

  s.setDisplayName(U, "  Sara  ");
  s.loginOrRegisterGoogle({ googleSub: "g-9", googleEmail: "sara.k@gmail.com", googleName: "Sara K", googlePicture: "https://evil.example/x.png" });
  p = s.profile(r.username);
  assert.equal(p.displayName, "Sara", "a chosen name is kept");
  assert.equal(p.picture, pic, "only Google's photo host is accepted");
  s.setDisplayName(U, "");
  assert.equal(s.profile(r.username).displayName, null);

  // Someone else already uses the address: it isn't taken over.
  const other = s.registerOpen({ username: "omid", password: "password1" });
  s.loginOrRegisterGoogle({ googleSub: "g-10", googleEmail: "SARA.K@gmail.com", uid: "bbbbbbbbbbbb" });
  assert.equal(s.findByEmail("sara.k@gmail.com").uid, U);
  s.linkGoogle({ uid: other.uid, googleSub: "g-11", googleEmail: "omid@gmail.com", googleName: "Omid" });
  assert.equal(s.profile("omid").email, "omid@gmail.com");
  assert.equal(s.profile("omid").hasPassword, true);
});
