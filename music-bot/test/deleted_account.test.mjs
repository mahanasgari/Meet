import { test } from "node:test";
import assert from "node:assert/strict";
import { googleIdToken, startServer } from "./real_server.mjs";

test("a deleted account signs its apps out; a blocked one stays blocked", async (t) => {
  const s = await startServer();
  t.after(() => s.stop());
  assert.equal((await s.admin("POST", "/admin/invites/settings", { mode: "open" })).status, 200);
  const signIn = (sub, token) => s.call("POST", "/account/google", { idToken: googleIdToken(sub, `${sub}@gmail.com`) }, token ? { token } : {});
  const a = (await signIn("ann")).body;
  assert.equal((await s.call("GET", "/account/me", null, { token: a.token })).status, 200);
  assert.equal((await s.admin("POST", "/admin/users/delete", { uid: a.uid })).status, 200);
  const gone = await s.call("GET", "/account/me", null, { token: a.token });
  assert.deepEqual([gone.status, gone.body], [401, { error: "unauthorized", signedOut: true }]);
  // Signing in again with Google, the old token still on the device.
  const again = await signIn("ann", a.token);
  assert.equal(again.status, 200);
  assert.notEqual(again.body.uid, a.uid);

  const b = (await signIn("bob")).body;
  await s.admin("POST", "/admin/invites/block", { id: b.uid });
  const blocked = await s.call("GET", "/account/me", null, { token: b.token });
  assert.deepEqual([blocked.status, blocked.body.error], [403, "blocked"]);
});
