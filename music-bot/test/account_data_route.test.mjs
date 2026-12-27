// /account/data through the real server: the removals an older app leaves
// out stay, and a save made from an older copy is answered 409.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { googleIdToken, startServer } from "./real_server.mjs";

test("account data: changes kept, basedOn checked", async (t) => {
  const s = await startServer();
  t.after(() => s.stop());
  await s.setMode("open");
  const { token } = (await s.call("POST", "/account/google", { idToken: googleIdToken("ann", "ann@gmail.com") })).body;
  const get = async () => (await s.call("GET", "/account/data", undefined, { token })).body;
  const put = (body) => s.call("PUT", "/account/data", body, { token });
  assert.deepEqual(await get(), { data: null, updatedAt: 0 });

  const changes = { favorites: { a: -5 } };
  const one = await put({ data: { favorites: [], changes }, basedOn: 0 });
  assert.equal(one.status, 200);
  assert.equal((await get()).updatedAt, one.body.updatedAt);
  // Merged from the empty copy, but there is one now.
  const late = await put({ data: { favorites: [{ id: "x" }] }, basedOn: 0 });
  assert.deepEqual([late.status, late.body], [409, { error: "changed" }]);
  assert.deepEqual((await get()).data, { favorites: [], changes });
  // An older app: no basedOn, no changes.
  assert.equal((await put({ data: { favorites: [{ id: "a" }] } })).status, 200);
  assert.deepEqual((await get()).data, { favorites: [{ id: "a" }], changes });
  // Bigger than an account may be, a little or a lot: told so, not cut off.
  for (const n of [2_100_000, 6_000_000]) {
    const big = await put({ data: { favorites: [{ id: "a".repeat(n) }] } });
    assert.deepEqual([big.status, big.body], [413, { error: "too_big" }]);
  }
  assert.deepEqual((await get()).data, { favorites: [{ id: "a" }], changes });
});
