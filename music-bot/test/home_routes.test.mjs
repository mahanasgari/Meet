import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { Readable } from "node:stream";
import { forwardHeaders, isHomeOnlyPath, proxyToHome } from "../src/home_routes.js";

test("home-only paths", () => {
  for (const p of ["/invite/redeem", "/app/latest.json", "/app/servers.json", "/app/next.json", "/app/files/x.apk", "/releases", "/chords",
    "/song/info", "/song/related", "/share/song", "/s/ABCD2345", "/s/ABCD2345/audio", "/recommend", "/recommend/similar", "/account/login", "/reports", "/artists/search", "/artists/faces", "/search/smart", "/search/names", "/song/links", "/mood/songs", "/mood/vote",
    "/share", "/share/Ab12Cd", "/feedback", "/charts/weekly", "/sync/events", "/sync/user", "/jam", "/jam/abcd1234", "/jam/abcd1234/skip"])
    assert.ok(isHomeOnlyPath(p), p);
  for (const p of ["/health", "/app/revoked.json", "/share/Ab12Cd7", "/stream", "/jamx", "/recommendx", "/releases/x", "/account", "/sx", "/s/player/base.js"])
    assert.ok(!isHomeOnlyPath(p), p);
});

test("waiting sign-ups and the desktop exchange go home", () => {
  for (const p of ["/account/google", "/account/google/poll", "/account/google/desktop"]) assert.ok(isHomeOnlyPath(p), p);
});

test("X-MP-User only forwarded for the master token", () => {
  const req = { headers: { authorization: "Bearer t", "x-mp-user": "aaaaaaaaaaaa", range: "bytes=0-1", cookie: "no" } };
  assert.equal(forwardHeaders(req, { isMaster: false, ip: "1.2.3.4" })["x-mp-user"], undefined);
  const h = forwardHeaders(req, { isMaster: true, ip: "1.2.3.4" });
  assert.equal(h["x-mp-user"], "aaaaaaaaaaaa");
  assert.equal(h["x-forwarded-for"], "1.2.3.4");
  assert.equal(h.cookie, undefined);
  // A gzip body must stay readable at home (publish, share, feedback).
  assert.equal(forwardHeaders({ headers: { "content-encoding": "gzip" } }, { isMaster: false })["content-encoding"], "gzip");
});

const fakeRes = () => {
  const r = { chunks: [], writeHead(s, h) { r.status = s; r.headers = h; r.headersSent = true; }, end(b) { if (b) r.chunks.push(Buffer.from(b)); r.done = true; r.emit?.("finish"); },
    write(b) { r.chunks.push(Buffer.from(b)); return true; }, on() { return r; }, once() { return r; }, emit() {}, destroy() { r.destroyed = true; } };
  return r;
};

test("proxy forwards body and copies the answer", async () => {
  const req = Readable.from([Buffer.from('{"a":1}')]);
  req.method = "POST";
  req.headers = { "content-type": "application/json" };
  let seen;
  const fetchImpl = async (u, init) => {
    seen = { u, init };
    return new Response('{"ok":true}', { status: 201, headers: { "content-type": "application/json", "x-other": "z" } });
  };
  const res = fakeRes();
  await proxyToHome({ fetchImpl, homeUrl: "https://home", req, res, url: new URL("http://x/account/login?q=1"), isMaster: false, ip: "9.9.9.9" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(seen.u, "https://home/account/login?q=1");
  assert.equal(seen.init.body.toString(), '{"a":1}');
  assert.equal(res.status, 201);
  assert.deepEqual(res.headers, { "content-type": "application/json" });
});

test("proxy answers 502 when home is down", async () => {
  const req = Readable.from([]);
  req.method = "GET";
  req.headers = {};
  const res = fakeRes();
  await proxyToHome({ fetchImpl: async () => { throw new Error("down"); }, homeUrl: "https://home", req, res, url: new URL("http://x/releases") });
  assert.equal(res.status, 502);
  assert.equal(res.chunks.toString(), '{"error":"home_unreachable"}');
});

test("a redirect from home is handed to the caller, never followed with the key", async () => {
  let elsewhere = 0;
  const other = http.createServer((q, r) => { elsewhere++; r.end("x"); }).listen(0, "127.0.0.1");
  await once(other, "listening");
  const to = `http://127.0.0.1:${other.address().port}/`;
  const home = http.createServer((q, r) => { r.writeHead(302, { Location: to }); r.end(); }).listen(0, "127.0.0.1");
  await once(home, "listening");
  try {
    const res = fakeRes();
    await proxyToHome({ homeUrl: `http://127.0.0.1:${home.address().port}`, req: { method: "GET", headers: {} }, res, url: new URL("http://x/releases"), isMaster: false, ip: "1.2.3.4", proof: "k" });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, to);
    assert.equal(elsewhere, 0);
  } finally {
    other.close();
    home.close();
  }
});

test("a big upload is passed on to home as it comes, not collected first", async () => {
  const http = await import("node:http");
  const seen = {};
  const home = http.createServer(async (req, res) => {
    seen.length = req.headers["content-length"];
    let n = 0;
    for await (const c of req) {
      if (!n) seen.first();
      n += c.length;
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ n }));
  });
  const firstPiece = new Promise((r) => (seen.first = r));
  await new Promise((r) => home.listen(0, "127.0.0.1", r));
  const mirror = http.createServer((req, res) =>
    proxyToHome({ homeUrl: `http://127.0.0.1:${home.address().port}`, req, res, url: new URL(req.url, "http://x"), isMaster: false, ip: "1.1.1.1", bodyLimit: 64_000_000 }));
  await new Promise((r) => mirror.listen(0, "127.0.0.1", r));
  try {
    const piece = Buffer.alloc(1_000_000);
    const answer = await new Promise((resolve, reject) => {
      const r = http.request({ port: mirror.address().port, host: "127.0.0.1", method: "POST", path: "/uploads", headers: { "Content-Length": 12_000_000 } }, (m) => {
        let t = "";
        m.on("data", (d) => (t += d)).on("end", () => resolve(JSON.parse(t)));
      });
      r.on("error", reject);
      r.write(piece);
      void firstPiece.then(() => { // home already has the start while the phone still sends
        for (let i = 1; i < 12; i++) r.write(piece);
        r.end();
      });
    });
    assert.equal(answer.n, 12_000_000);
    assert.equal(seen.length, "12000000");
    // Too big: said at once.
    const big = await fetch(`http://127.0.0.1:${mirror.address().port}/uploads`, { method: "POST", body: Buffer.alloc(65_000_000) }).catch((e) => ({ status: "cut", e }));
    assert.ok(big.status === 502 || big.status === "cut");
  } finally {
    mirror.closeAllConnections();
    home.closeAllConnections();
    mirror.close();
    home.close();
  }
});
