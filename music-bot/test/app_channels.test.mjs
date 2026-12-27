import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";
import { activePlan, updateFor } from "../src/app_channels.js";

const U = "aaaaaaaaaaaa";
const tmp = () => mkdtempSync(join(tmpdir(), "chan-"));

test("each group gets the newest build it may have", () => {
  const dir = tmp();
  const put = (n, build, ...keys) =>
    writeFileSync(join(dir, `${n}.json`), JSON.stringify({ version: "1.0.0", build, files: Object.fromEntries(keys.map((k) => [k, { name: `${n}-${k}` }])) }));
  const build = (group, platform) => updateFor({ dir, group, platform })?.build ?? null;
  assert.equal(build("team"), null);
  put("latest", 75, "android-arm64", "linux");
  assert.equal(build("team", "linux"), 75);
  put("beta", 83, "android-arm64");
  put("team", 84, "android-arm64");
  assert.equal(build("team", "android-arm64"), 84);
  assert.equal(build("beta", "android-arm64"), 83);
  assert.equal(build("everyone", "android-arm64"), 75);
  assert.equal(build("nonsense", "android-arm64"), 75);
  // An Android-only test build doesn't hide the PC release.
  assert.equal(build("team", "linux"), 75);
  assert.equal(build("team", "constructor"), null);
  // A release newer than the test builds goes to everyone.
  put("latest", 90, "android-arm64");
  assert.equal(build("team", "android-arm64"), 90);
  assert.equal(updateFor({ dir, group: "team" }).channel, "everyone");
  writeFileSync(join(dir, "team.json"), "{broken");
  assert.equal(build("team", "android-arm64"), 90);
});

test("group and plan: saved, checked, kept apart", () => {
  const s = new AccountStore({ dir: tmp() });
  assert.throws(() => s.setAccess(U, { group: "team" }), /no_account/);
  s.signup({ username: "ada", password: "password1", uid: U });
  assert.deepEqual(s.access(U), { group: "everyone", plan: { id: "free", until: null } });
  s.setAccess(U, { group: "team" });
  s.setAccess(U, { plan: "gift", until: "2099-01-01" });
  const want = { group: "team", plan: { id: "gift", until: "2099-01-01T00:00:00.000Z" } };
  assert.deepEqual(s.access(U), want);
  assert.deepEqual(new AccountStore({ dir: s.dir }).access(U), want);
  assert.throws(() => s.setAccess(U, { group: "admin" }), /bad_group/);
  assert.throws(() => s.setAccess(U, { group: "beta", plan: "gold" }), /bad_plan/);
  assert.throws(() => s.setAccess(U, { plan: "plus", until: "soon" }), /bad_until/);
  assert.deepEqual(s.access(U), want); // nothing half-saved
  s.setAccess(U, { group: "everyone", plan: "free" });
  assert.deepEqual(s.access(U), { group: "everyone", plan: { id: "free", until: null } });
  assert.deepEqual(s.access("bbbbbbbbbbbb").group, "everyone");
});

test("a plan past its end is free", () => {
  const plan = { id: "plus", until: "2027-01-01T00:00:00.000Z" };
  assert.equal(activePlan(plan, Date.parse("2026-12-31")).id, "plus");
  assert.equal(activePlan(plan, Date.parse("2027-01-02")).id, "free");
  assert.equal(activePlan({ id: "plus", until: null }).id, "plus");
  assert.equal(activePlan({ id: "x" }).id, "free");
});
