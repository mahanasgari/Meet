import { test } from "node:test";
import assert from "node:assert/strict";
import { clientIp } from "../src/http_common.js";

const req = (headers, remote = "127.0.0.1") => ({ headers, socket: { remoteAddress: remote } });

test("behind Germany's local nginx: Cloudflare's address wins over a faked X-Forwarded-For", () => {
  assert.equal(clientIp(req({ "cf-connecting-ip": "5.6.7.8", "x-forwarded-for": "1.1.1.1, 5.6.7.8", "x-real-ip": "127.0.0.1" })), "5.6.7.8");
});

test("from the Iran door: the user's address in X-Forwarded-For, not nginx's 127.0.0.1", () => {
  assert.equal(clientIp(req({ "x-forwarded-for": "151.240.1.2, 127.0.0.1", "x-real-ip": "127.0.0.1" })), "151.240.1.2");
});

test("two Iranian users get two buckets", () => {
  const a = clientIp(req({ "x-forwarded-for": "151.240.1.2, 127.0.0.1", "x-real-ip": "127.0.0.1" }));
  const b = clientIp(req({ "x-forwarded-for": "2.180.9.9, 127.0.0.1", "x-real-ip": "127.0.0.1" }));
  assert.notEqual(a, b);
});

test("junk and loopback are skipped; falls back to the socket, then 'local'", () => {
  assert.equal(clientIp(req({ "x-forwarded-for": "not-an-ip, 127.0.0.1" }, "::ffff:9.9.9.9")), "9.9.9.9");
  assert.equal(clientIp(req({ "x-real-ip": "127.0.0.1" })), "local");
  assert.equal(clientIp(req({ "cf-connecting-ip": "2a01:4f8::1" })), "2a01:4f8::1");
  assert.equal(clientIp({ headers: {} }), "local");
});
