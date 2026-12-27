import { test } from "node:test";
import assert from "node:assert/strict";
import { Rest } from "../src/rest.js";

test("a few refusals in a row bring a rest, each further one a longer one; an answer ends it", () => {
  let now = 0;
  const said = [];
  const r = new Rest("search", { now: () => now, log: { error: (m) => said.push(m) } });
  r.refused();
  r.refused();
  assert.equal(r.resting(), false);
  r.refused();
  assert.equal(r.resting(), true);
  r.refused(); // one that was on its way already
  now += 10 * 60_000;
  assert.equal(r.resting(), false);
  r.refused();
  now += 19 * 60_000;
  assert.equal(r.resting(), true, "twice as long");
  now += 60_000;
  assert.equal(r.resting(), false);
  for (let i = 0; i < 6; i++) {
    r.refused();
    now = r.until;
  }
  r.refused();
  assert.equal(r.until - now, 2 * 3600_000, "never longer than two hours");
  r.answered();
  assert.equal(r.resting(), false);
  now += 1;
  r.refused();
  assert.equal(r.resting(), false, "counts from the start again");
  assert.match(said[0], /search refused 3 times in a row.*10 min/);
});

test("which errors are a refusal", () => {
  const r = new Rest("x", { log: { error() {} } });
  for (const e of ["video search HTTP 403", "youtube 429"]) assert.equal(r.note(new Error(e)), true);
  for (const e of ["fetch failed", "youtube 500", "video search HTTP 404"]) assert.equal(r.note(new Error(e)), false);
});
