// The real server: /audio with X-MP-Early, and what an app sees of it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MASTER, startServer } from "./real_server.mjs";

test("early requests over HTTP: announced in /health, header or _h, no download for an unknown song", async () => {
  const s = await startServer();
  try {
    assert.equal((await s.call("GET", "/health")).body.early, true);
    const url = (id, h) => `${s.url}/audio?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}${h ? `&_h=${Buffer.from(JSON.stringify(h)).toString("base64url")}` : ""}`;
    const auth = { Authorization: `Bearer ${MASTER}` };
    const none = await fetch(url("abcdefghijk"), { headers: { ...auth, "X-MP-Early": "1", Range: "bytes=0-1000" } });
    assert.equal(none.status, 404);
    assert.equal(none.headers.get("x-mp-early"), "1");
    const web = await fetch(url("abcdefghijk", { authorization: `Bearer ${MASTER}`, "x-mp-early": "1" }), { headers: { Origin: "http://x" } });
    assert.equal(web.status, 404);
    assert.match(web.headers.get("access-control-expose-headers"), /X-MP-Early/);
  } finally {
    await s.stop();
  }
});
