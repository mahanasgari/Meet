import test from "node:test";
import assert from "node:assert/strict";
import { corsAndPackedHeaders } from "../src/http_common.js";

test("the web app may read which server answered, on every address", () => {
  const set = {};
  const res = { setHeader: (k, v) => { set[k.toLowerCase()] = v; } };
  const req = { method: "GET", headers: { origin: "https://example.com" } };
  corsAndPackedHeaders(req, res, new URL("http://127.0.0.1/me/history"));
  const seen = set["access-control-expose-headers"].toLowerCase().split(/\s*,\s*/);
  for (const name of ["x-mp-answered-by", "x-mp-new-token", "x-mp-source", "content-range"]) {
    assert.ok(seen.includes(name), name);
  }
});
