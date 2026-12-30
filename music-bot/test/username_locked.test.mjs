// Short usernames are locked: nobody takes one, who has one keeps it, the operator gives them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { startServer } from "./real_server.mjs";

const DAY = 86_400_000;
const store = (o = {}) => new AccountStore({ dir: mkdtempSync(join(tmpdir(), "acc-")), lockedTo: 6, ...o });

test("signing up and changing: seven characters or more", () => {
  let t = 0;
  const a = store({ now: () => t });
  a.data.users.sara = { uid: "aaaaaaaaaaaa" }; // from before
  for (const name of ["ali", "mahan1", "a.b.cd"]) assert.equal(a.newAccountProblem(name, "password1"), "reserved", name);
  assert.equal(a.newAccountProblem("mahan12", "password1"), null);
  assert.deepEqual(a.checkUsername("aaaaaaaaaaaa", "reza"), { ok: false, error: "reserved" });
  assert.equal(a.uidOf("sara"), "aaaaaaaaaaaa", "keeps it");
  // Left for another one: theirs to take back for a while, then locked.
  a.rename("aaaaaaaaaaaa", "sara_music");
  assert.equal(a.checkUsername("aaaaaaaaaaaa", "sara").ok, true);
  t += 31 * DAY;
  assert.equal(a.checkUsername("aaaaaaaaaaaa", "sara").error, "reserved");
});

test("with Google a short address gets digits, until it is long enough", () => {
  const a = store();
  for (const [i, mail] of ["ali@gmail.com", "ali@example.com", "x@gmail.com", "sara.k@gmail.com", "longname@gmail.com"].entries()) {
    const r = a.loginOrRegisterGoogle({ googleSub: `s${i}`, googleEmail: mail, uid: `aaaaaaaaaaa${i}` });
    assert.ok(r.created && r.username.length >= 7, r.username);
  }
  assert.equal(a.usernameOf("aaaaaaaaaaa4"), "longname");
});

test("the operator gives a short one, at any time, never one that is taken or the app's", async () => {
  const s = await startServer({ env: { USERNAME_LOCKED_TO: "6" } });
  try {
    await s.setMode("open");
    const reg = async (username, ip) => s.register({ username, inviteCode: (await s.invite(username)).code }, { ip });
    assert.equal((await reg("ali", "5.3.4.1")).body.error, "reserved");
    const tokens = [];
    for (const [i, n] of ["ali_music", "sara_music"].entries()) {
      const r = await reg(n, `5.3.4.${i + 2}`);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      tokens.push(r.body.token);
    }
    const change = (i, username) => s.post("/account/username", { username }, { token: tokens[i] });
    assert.deepEqual([(await change(0, "ali")).status, (await change(0, "ali")).body.error], [409, "reserved"]);
    const uids = tokens.map((t) => t.split(".").find((p) => /^[a-f0-9]{12}$/.test(p)));
    const give = (i, username) => s.admin("POST", "/admin/api/username", { uid: uids[i], username });
    assert.deepEqual((await give(0, "ali")).body, { username: "ali" });
    assert.equal((await give(1, "ali")).body.error, "taken");
    assert.equal((await give(1, "admin")).body.error, "reserved");
    assert.equal((await give(0, "alireza")).status, 200, "no waiting for the operator");
    assert.equal((await s.post("/admin/api/username", { uid: uids[1], username: "sara" }, { token: tokens[1] })).status, 401);
  } finally {
    await s.stop();
  }
});
