import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Catalog } from "../src/catalog.js";
import { createUsersPush } from "../src/users_push.js";
import { createStore, putFiles } from "../../deploy/catalog-store/mp-catalog-store.mjs";

const KEY = "test-key";
const quiet = { log() {}, error() {} };

test("store side: writes, keeps times, removes what home no longer has, refuses odd names", async () => {
  const d = mkdtempSync(join(tmpdir(), "upush2-"));
  const dir = join(d, "users");
  const data = (s) => Buffer.from(s).toString("base64");
  const r1 = putFiles(dir, { files: [{ name: "a.jsonl", mtimeMs: 1_700_000_000_000, data: data("x\n") }, { name: "../evil", data: data("no") }, { name: ".hidden", data: data("no") }], keep: ["a.jsonl"] });
  assert.deepEqual(r1, { written: 1, removed: 0 });
  assert.equal(readFileSync(join(dir, "a.jsonl"), "utf8"), "x\n");
  assert.equal(statSync(join(dir, "a.jsonl")).mtimeMs, 1_700_000_000_000);
  assert.ok(!existsSync(join(d, "evil")));
  putFiles(dir, { files: [{ name: "b.jsonl", data: data("y") }], keep: ["a.jsonl", "b.jsonl"] });
  assert.deepEqual(putFiles(dir, { files: [], keep: ["b.jsonl"] }), { written: 0, removed: 1 });
  assert.ok(!existsSync(join(dir, "a.jsonl")));
  rmSync(d, { recursive: true, force: true });
});

test("home pushes a change and a removal over HTTP", async () => {
  const d = mkdtempSync(join(tmpdir(), "upush3-"));
  const home = join(d, "home-users");
  mkdirSync(home);
  mkdirSync(join(d, "store"));
  new Catalog(join(d, "store", "full.db")).db.close();
  const store = createStore({ dbFile: join(d, "store", "full.db"), key: KEY, log: quiet });
  await new Promise((r) => store.server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${store.server.address().port}`;
  const there = join(d, "store", "users");
  try {
    writeFileSync(join(home, "u1.jsonl"), "1\n");
    writeFileSync(join(home, "u2.jsonl"), "2\n");
    const old = new Date(Date.UTC(2026, 8, 1));
    utimesSync(join(home, "u2.jsonl"), old, old);
    const p = createUsersPush({ dir: home, url, key: KEY, intervalMs: 0, log: quiet });
    await p.tick();
    assert.equal(readFileSync(join(there, "u1.jsonl"), "utf8"), "1\n");
    assert.equal(statSync(join(there, "u2.jsonl")).mtimeMs, old.getTime()); // its age kept (90-day window)
    assert.equal(p.status().sent, 2);
    await p.tick(); // nothing changed: nothing sent
    assert.equal(p.status().sent, 2);
    writeFileSync(join(home, "u1.jsonl"), "1\n1b\n");
    rmSync(join(home, "u2.jsonl"));
    await p.tick();
    assert.equal(p.status().lastError, null);
    assert.equal(readFileSync(join(there, "u1.jsonl"), "utf8"), "1\n1b\n");
    assert.ok(!existsSync(join(there, "u2.jsonl")));
    // A wrong key is refused.
    const bad = createUsersPush({ dir: home, url, key: "nope", intervalMs: 0, log: quiet });
    await bad.tick();
    assert.match(bad.status().lastError, /401/);
    p.stop();
    bad.stop();
  } finally {
    store.close();
    rmSync(d, { recursive: true, force: true });
  }
});
