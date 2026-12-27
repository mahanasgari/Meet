// Songs streamed directly (not through the archive) when the downloader can't be started.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mkdtempSync } from "./temp_dirs.mjs";
import { MASTER, startServer } from "./real_server.mjs";

test("a downloader that can't be started: a clear answer each time, and songs play again afterwards", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "start-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const program = () => {
    writeFileSync(join(bin, "yt"), "#!/bin/sh\nprintf song\n");
    chmodSync(join(bin, "yt"), 0o755);
  };
  program();
  const s = await startServer({ env: { YTDLP_PATH: join(bin, "yt") } });
  t.after(() => s.stop());
  const ask = async (i) => {
    const r = await fetch(`${s.url}/audio?url=${encodeURIComponent(`https://soundcloud.com/a/song${i}`)}`, {
      headers: { authorization: `Bearer ${MASTER}` }, signal: AbortSignal.timeout(20_000),
    });
    return [r.status, await r.text()];
  };
  assert.deepEqual(await ask(0), [200, "song"]);
  // A file where the folder was: spawn() throws, as when there is no memory for a new process.
  rmSync(bin, { recursive: true });
  writeFileSync(bin, "");
  for (let i = 1; i <= 14; i++) assert.deepEqual(await ask(i), [503, JSON.stringify({ error: "server_busy" })]);
  rmSync(bin);
  mkdirSync(bin);
  program();
  assert.deepEqual(await ask(99), [200, "song"]);
});
