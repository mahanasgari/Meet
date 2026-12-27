// Linking a Google account from a computer: the browser's one-time code
// instead of an ID token (POST /account/link/google).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { GoogleLink } from "../src/google_link.js";
import { googleIdToken, startServer } from "./real_server.mjs";

const PASSWORD = "correct-horse";
const REDIRECT = "http://127.0.0.1:4567/";
let s;
let mirror;
before(async () => {
  s = await startServer({ env: { TEST_GOOGLE_ONCE: "1" } });
  await s.setMode("open");
  mirror = await startServer({ env: { HOME_URL: s.url } });
});
after(async () => {
  await s?.stop();
  await mirror?.stop();
});

let n = 0;
/** Somebody with a password (each has an own limit of 10 calls). */
async function person(name) {
  const { code } = await s.invite(name);
  const r = await s.register({ username: name, inviteCode: code }, { ip: `5.6.7.${++n}` });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { token: r.body.token };
}
const asked = () => s.log().split("[test] google asked").length - 1;
const link = (who, body, server = s) => server.post("/account/link/google", { codeVerifier: "v", redirectUri: REDIRECT, ...body }, who);
const linked = async (who) => (await s.call("GET", "/account/me", undefined, who)).body.googleLinked;
const same = (r, status, error) => assert.deepEqual([r.status, r.body?.error], [status, error]);

test("the password first, then the code, which still works after a wrong one", async () => {
  const who = await person("link_one");
  const code = googleIdToken("g-one", "one@example.com");
  const before = asked();
  same(await link(who, { code }), 400, "password_required");
  same(await link(who, { code, password: "wrong-password" }), 401, "wrong_password");
  same(await link({}, { code, password: PASSWORD }), 401, "unauthorized");
  assert.equal(asked(), before, "Google wasn't asked yet");
  assert.equal(await linked(who), false);
  const r = await link(who, { code, password: PASSWORD });
  assert.deepEqual([r.status, r.body.username, r.body.googleEmail, r.body.token], [200, "link_one", "one@example.com", undefined]);
  assert.equal(await linked(who), true);
});

test("sent again after a lost answer, or twice at once: the same answer, and only for the one who sent it", async () => {
  const [who, other] = [await person("link_two"), await person("link_other")];
  const code = googleIdToken("g-two", "two@example.com");
  const before = asked();
  const both = await Promise.all([link(who, { code, password: PASSWORD }), link(who, { code, password: PASSWORD })]);
  assert.deepEqual(both.map((r) => r.status), [200, 200]);
  const again = await link(who, { code, password: PASSWORD });
  assert.deepEqual([again.status, again.body], [200, both[0].body]);
  assert.equal(asked(), before + 1);
  same(await link(who, { code }), 400, "password_required"); // a repeat proves who it is too
  same(await link(who, { code, password: "wrong-password" }), 401, "wrong_password");
  same(await link(other, { code, password: PASSWORD }), 401, "bad_google_code");
  assert.equal(await linked(other), false);
  // Another Google account since then: the old answer would be wrong.
  assert.equal((await link(who, { code: googleIdToken("g-two-b", "two-b@example.com"), password: PASSWORD })).status, 200);
  same(await link(who, { code, password: PASSWORD }), 401, "bad_google_code");
});

test("somebody else's Google account is refused, with a code as with an ID token", async () => {
  const [owner, who] = [await person("link_owner"), await person("link_second")];
  assert.equal((await link(owner, { code: googleIdToken("g-owned"), password: PASSWORD })).status, 200);
  same(await link(who, { code: googleIdToken("g-owned", "x@example.com"), password: "wrong-password" }), 401, "wrong_password");
  same(await link(who, { code: googleIdToken("g-owned", "y@example.com"), password: PASSWORD }), 409, "google_taken");
  same(await s.post("/account/link/google", { idToken: googleIdToken("g-owned"), password: PASSWORD }, who), 409, "google_taken");
  assert.deepEqual([await linked(owner), await linked(who)], [true, false]);
});

test("an account without a password needs a sign-in just now", async () => {
  const { code } = await s.invite("Gmail");
  const ip = "5.6.8.1";
  const r = await s.post("/account/google", { idToken: googleIdToken("g-only"), inviteCode: code }, { ip });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const changed = googleIdToken("g-only-new");
  const up = await s.post("/account/session/upgrade", {}, { token: r.body.token });
  assert.equal(up.status, 200);
  assert.equal((await link({ token: r.body.token }, { code: changed })).status, 200, "signed in just now");
  // The same account after a restart, which forgets who signed in just now.
  const old = await startServer({ dir: s.dir, env: { TEST_GOOGLE_ONCE: "1" } });
  try {
    same(await link({ token: r.body.token }, { code: googleIdToken("g-third"), password: "any-password" }, old), 403, "reauth_needed");
    assert.equal(old.log().includes("google asked"), false);
  } finally {
    await old.stop();
  }
});

test("a redirect that isn't this computer, a code that is no text, no Google", async () => {
  const who = await person("link_bad");
  const before = asked();
  const code = googleIdToken("g-bad");
  for (const redirectUri of ["https://example.com/", "http://127.0.0.1.example.com:80/", "http://10.0.0.1:80/", undefined])
    same(await link(who, { code, password: PASSWORD, redirectUri }), 400, "bad_redirect_uri");
  same(await link(who, { code: { a: 1 }, password: PASSWORD }), 400, "bad_request");
  same(await link(who, { code, codeVerifier: "", password: PASSWORD }), 400, "bad_request");
  assert.equal(asked(), before);
  same(await link(who, { code: "down", password: PASSWORD }), 502, "google_unreachable");
  assert.equal(await linked(who), false);
  assert.equal((await link(who, { code, password: PASSWORD })).status, 200);
});

test("signed out everywhere while Google answers: nothing is linked", async () => {
  const who = await person("link_gone");
  const waiting = link(who, { code: googleIdToken("g-gone"), password: PASSWORD });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await s.post("/account/logout-all", {}, who)).status, 200);
  same(await waiting, 401, "unauthorized");
  const back = await s.post("/account/login", { username: "link_gone", password: PASSWORD }, { ip: "5.6.9.1" });
  assert.equal(await linked({ token: back.body.token }), false);
});

test("the existing limit counts codes too", async () => {
  const who = await person("link_many");
  for (let i = 0; i < 10; i++) same(await link(who, { code: "x" }), 400, "password_required");
  same(await link(who, { code: "x", password: PASSWORD }), 429, "too_many_attempts");
});

test("/invite/status says it only where a code can be exchanged, and a mirror says what home says", async () => {
  const says = async (server) => (await server.call("GET", "/invite/status")).body?.googleLinkCode;
  assert.deepEqual([await says(s), await says(mirror)], [true, true]);
  const who = await person("link_far");
  assert.equal((await link(who, { code: googleIdToken("g-far"), password: PASSWORD }, mirror)).status, 200);

  const without = await startServer({ env: { GOOGLE_DESKTOP_CLIENT_SECRET: "" } });
  const ready = await startServer({ env: { HOME_URL: without.url } }); // has the settings itself
  try {
    assert.deepEqual([await says(without), await says(ready)], [false, false]);
    await without.stop();
    assert.notEqual(await says(ready), true, "home is down");
  } finally {
    await without.stop();
    await ready.stop();
  }
});

test("older apps: an ID token links as before", async () => {
  const who = await person("link_phone");
  const send = (body) => s.post("/account/link/google", body, who);
  const idToken = googleIdToken("g-phone", "phone@example.com");
  same(await send({}), 401, "bad_google_token");
  same(await send({ idToken: "x", password: PASSWORD }), 401, "bad_google_token");
  same(await send({ idToken }), 400, "password_required");
  same(await send({ idToken, password: "wrong-password" }), 401, "wrong_password");
  const before = asked();
  const r = await send({ idToken, password: PASSWORD, code: "x", codeVerifier: "v", redirectUri: REDIRECT });
  assert.deepEqual([r.status, r.body.username, r.body.googleEmail], [200, "link_phone", "phone@example.com"]);
  assert.equal(asked(), before, "with both, the ID token counts");
});

test("Google's keys missing: the code isn't used; what changed meanwhile counts", async () => {
  let keys = [];
  let exchanged = 0;
  let linkedTo = null;
  let refusals = [null];
  const link = new GoogleLink({
    accounts: { record: () => ({ googleSub: linkedTo }), linkGoogle: ({ googleSub }) => ((linkedTo = googleSub), { username: "a", uid: "u" }) },
    safety: { confirm: () => (refusals.length > 1 ? refusals.shift() : refusals[0]) },
    verifier: { enabled: true, keys: async () => ({ keys }), verify: async (t) => ({ sub: t, email: "a@example.com" }) },
    exchange: async () => (exchanged++, { idToken: "g" }),
  });
  const body = { code: "c", codeVerifier: "v", redirectUri: REDIRECT, password: PASSWORD };
  same(await link.byCode({ uid: "u" }, body), 502, "google_unreachable");
  assert.equal(exchanged, 0);
  keys = [{}];
  const wrong = { status: 401, body: { error: "wrong_password" } };
  refusals = [null, wrong]; // the password was changed while Google answered
  same(await link.byCode({ uid: "u" }, body), 401, "wrong_password");
  assert.equal(linkedTo, null);
  refusals = [null];
  assert.equal((await link.byCode({ uid: "u" }, body)).status, 200);
});
