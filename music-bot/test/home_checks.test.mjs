// A mirror in front of a home of our own: what it says when a library is too
// big, and that a listener who left takes no downloader. And the container's
// health check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MASTER, startServer } from "./real_server.mjs";
import { mkdtempSync } from "./temp_dirs.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("through a mirror: too big is said, and nobody's song takes no downloader", async (t) => {
  let claims = 0;
  const home = http.createServer(async (req, res) => {
    for await (const _ of req);
    if (req.url.startsWith("/archive/claim")) {
      claims++;
      await sleep(300);
      return void res.writeHead(200, { "content-type": "application/json" }).end('{"action":"wait"}');
    }
    res.writeHead(req.url === "/account/data" ? 200 : 404, { "content-type": "application/json" }).end("{}");
  });
  await new Promise((r) => home.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "mirror-"));
  const bin = join(dir, "yt-dlp");
  writeFileSync(bin, `#!/bin/sh\necho "$@" >> ${dir}/runs\nhead -c 100000 /dev/zero\nexec /bin/sleep 5\n`);
  chmodSync(bin, 0o755);
  const s = await startServer({ dir, env: { HOME_URL: `http://127.0.0.1:${home.address().port}`, YTDLP_PATH: bin, PATH: "/usr/bin:/bin" } });
  t.after(async () => {
    await s.stop();
    home.closeAllConnections();
    home.close();
  });
  for (const [n, want] of [[2_700_000, 200], [3_500_000, 413], [9_000_000, 413]]) {
    const r = await s.call("PUT", "/account/data", { data: "a".repeat(n) }, { token: MASTER });
    assert.deepEqual([r.status, r.body], [want, want === 200 ? {} : { error: "too_big" }], String(n));
  }
  const ac = new AbortController();
  const gone = fetch(`${s.url}/audio?url=${encodeURIComponent("https://www.youtube.com/watch?v=dQw4w9WgXcQ")}`, { signal: ac.signal, headers: { authorization: `Bearer ${MASTER}` } }).catch(() => null);
  while (!claims) await sleep(10);
  ac.abort();
  await gone;
  await sleep(700);
  const runs = existsSync(join(dir, "runs")) ? readFileSync(join(dir, "runs"), "utf8") : "";
  assert.doesNotMatch(runs, /dQw4w9WgXcQ/);
});

test("the health check starts no second Node", () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  assert.match(read("../Dockerfile"), /HEALTHCHECK[^\n]*\\\n\s+CMD curl/);
  const compose = read("../../docker-compose.yml").split(/\n(?= {2}\w)/).find((x) => /4100:4100/.test(x));
  assert.doesNotMatch(compose.slice(compose.indexOf("healthcheck:")), /"node"/);
});
