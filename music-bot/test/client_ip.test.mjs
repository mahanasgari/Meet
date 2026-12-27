import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, rmSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { addressKey, ClientIp, isUnknown, parseProofs, PROOF_HEADER, readableAddress, UNKNOWN_LANES, WIDE_TIMES, wideKey } from "../src/client_ip.js";
import { clientIp } from "../src/http_common.js";
import { forwardHeaders } from "../src/home_routes.js";
import { RateLimiter } from "../src/invites.js";
import { ServerAuth } from "../src/server_keys.js";

const req = (headers, remote = "127.0.0.1") => ({ headers, socket: { remoteAddress: remote } });
const hex = (s) => createHash("sha256").update(s).digest("hex");
const CF = "test-cloudflare-proof", PROXY = "test-proxy-proof", US = "test-key-of-the-us-server-0001", HOME = "test-key-of-another-server-0002";
const auth = new ServerAuth({ keys: [
  { id: "us", hash: Buffer.from(hex(US), "hex"), scopes: new Set(["peer", "user"]) },
  { id: "home", hash: Buffer.from(hex(HOME), "hex"), scopes: new Set(["peer"]) },
] });
const logger = () => { const lines = []; return { lines, warn: (l) => lines.push(l) }; };
const make = (env = {}, extra = {}) => new ClientIp({
  env: { CLIENT_IP_PROOFS: `cf=${hex(CF)},proxy=${hex(PROXY)}`, CLIENT_IP_ENFORCE: "1", ...env }, serverAuth: auth, log: logger(), ...extra });
const UNKNOWN = /^unknown:\d+$/;

test("before enforcement: the older order of headers", () => {
  assert.equal(clientIp(req({ "cf-connecting-ip": "5.6.7.8", "x-forwarded-for": "1.1.1.1, 5.6.7.8", "x-real-ip": "127.0.0.1" })), "5.6.7.8");
  assert.equal(clientIp(req({ "x-forwarded-for": "151.240.1.2, 127.0.0.1", "x-real-ip": "127.0.0.1" })), "151.240.1.2");
  assert.equal(clientIp(req({ "x-forwarded-for": "not-an-ip, 127.0.0.1" }, "::ffff:9.9.9.9")), "9.9.9.9");
  assert.equal(clientIp(req({ "x-real-ip": "127.0.0.1" })), "local");
  assert.equal(clientIp(req({ "x-real-ip": "127.4.5.6" })), "local");
  assert.equal(clientIp({ headers: {} }), "local");
  assert.equal(clientIp(undefined), "local");
});

test("Cloudflare: its own header, never the caller's X-Forwarded-For", () => {
  const c = make();
  const h = (ip, xff) => req({ [PROOF_HEADER]: CF, "cf-connecting-ip": ip, "x-forwarded-for": xff, "x-real-ip": "127.0.0.1" });
  assert.equal(c.of(h("5.6.7.8", "1.1.1.1, 5.6.7.8")), "5.6.7.8");
  assert.equal(c.of(h("5.6.7.8", "2.2.2.2, 5.6.7.8")), "5.6.7.8");
  assert.match(c.of(h(undefined, "2.2.2.2")), UNKNOWN);
});

test("the Iran door: the hop it wrote, never a CF-Connecting-IP it passed on", () => {
  const c = make();
  const h = (cf, xff = "151.240.1.2, 127.0.0.1") => req({ [PROOF_HEADER]: PROXY, "cf-connecting-ip": cf, "x-forwarded-for": xff, "x-real-ip": "127.216.159.91" });
  assert.equal(c.of(h("1.1.1.1")), "151.240.1.2");
  assert.equal(c.of(h("2.2.2.2")), "151.240.1.2");
  assert.match(c.of(h("2.2.2.2", "junk, 3.3.3.3")), UNKNOWN);
});

test("a mirror proves itself with its server key; a key that can't speak for listeners doesn't", () => {
  const c = make();
  const sent = (proof, ip) => ({ ...forwardHeaders({ headers: { [PROOF_HEADER]: "from-the-caller" } }, { isMaster: false, ip, proof }), "x-real-ip": "127.37.191.251" });
  assert.equal(c.of(req(sent(US, "8.8.4.4"))), "8.8.4.4");
  assert.equal(c.of(req(sent(US, "2a01:4f8:1:2::"))), "2a01:4f8:1:2::");
  assert.match(c.of(req(sent(US, "unknown:3"))), UNKNOWN); // not the mirror's own address
  assert.match(c.of(req(sent(HOME, "8.8.4.4"))), UNKNOWN);
  assert.equal(sent("", "8.8.4.4")[PROOF_HEADER], undefined);
});

test("made-up headers never buy a fresh bucket", () => {
  const c = make();
  const limiter = new RateLimiter(10, 600_000);
  let ok = 0;
  for (let i = 0; i < 5000; i++) {
    const ip = `9.${i >> 8}.${i & 255}.1`;
    const h = [
      { "cf-connecting-ip": ip },
      { "x-forwarded-for": ip },
      { "x-forwarded-for": ip, [PROOF_HEADER]: `guess-${i}` },
      { "cf-connecting-ip": ip, [PROOF_HEADER]: hex(CF) }, // the hash is not the proof
    ][i % 4];
    if (limiter.hit(c.of(req({ ...h, "x-real-ip": "127.7.7.7" })))) ok++;
  }
  assert.equal(ok, 10 * UNKNOWN_LANES);
  // Someone with a known address is not touched by all that.
  assert.ok(limiter.hit(c.of(req({ "x-real-ip": "127.7.7.7" }))));
  assert.ok(limiter.hit(c.of(req({ [PROOF_HEADER]: PROXY, "x-forwarded-for": "151.240.1.2" }))));
});

test("no headers: what this machine's nginx saw", () => {
  const c = make();
  assert.equal(c.of(req({ "x-real-ip": "46.1.2.3" }, "172.17.0.1")), "46.1.2.3"); // a mirror
  assert.equal(c.of(req({ "x-real-ip": "127.51.100.7" }, "172.17.0.1")), "127.51.100.7"); // Germany, direct
  assert.notEqual(c.of(req({ "x-real-ip": "127.51.100.7" })), c.of(req({ "x-real-ip": "127.51.100.8" })));
  assert.match(c.of(req({ "x-real-ip": "127.0.0.1" }, "172.17.0.1")), UNKNOWN);
  assert.match(c.of({ headers: {} }), UNKNOWN);
});

test("the proof is taken off the request, and one request keeps one key", () => {
  const c = make();
  const r = req({ [PROOF_HEADER]: PROXY, "x-forwarded-for": "151.240.1.2" });
  assert.equal(c.of(r), "151.240.1.2");
  assert.equal(PROOF_HEADER in r.headers, false);
  assert.equal(c.of(r), "151.240.1.2");
  const u = req({ "x-real-ip": "127.0.0.1" });
  const first = c.of(u);
  for (let i = 0; i < 50; i++) assert.equal(c.of(u), first);
  // Also when nothing is configured.
  const off = req({ [PROOF_HEADER]: "x" });
  new ClientIp({ log: logger() }).of(off);
  assert.equal(PROOF_HEADER in off.headers, false);
});

test("a missing secret: the older way, with a warning, whatever ENFORCE says", () => {
  for (const proofs of ["", "cf=", "cf=abc", "other=" + hex(CF)]) {
    const log = logger();
    const c = make({ CLIENT_IP_PROOFS: proofs }, { log });
    assert.equal(c.of(req({ "x-forwarded-for": "151.240.1.2", "x-real-ip": "127.0.0.1" })), "151.240.1.2");
    assert.equal(c.status().enforced, false);
    assert.ok(log.lines.some((l) => l.includes("CLIENT_IP_ENFORCE=1 but")), proofs);
  }
});

test("trial run: proofs are used and counted, the unproven still pass and are reported hourly", () => {
  const log = logger();
  let t = 0;
  const c = make({ CLIENT_IP_ENFORCE: "" }, { log, now: () => t });
  assert.equal(c.of(req({ [PROOF_HEADER]: PROXY, "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "151.240.1.2" })), "151.240.1.2");
  for (let i = 0; i < 3; i++) assert.equal(c.of(req({ "x-forwarded-for": "151.240.1.3" })), "151.240.1.3");
  assert.equal(log.lines.length, 1);
  t = 3_600_001;
  c.of(req({ "cf-connecting-ip": "5.6.7.8" }));
  assert.equal(log.lines.length, 2);
  assert.match(log.lines[1], /^\[client-ip\] 3 request/);
  c.of(req({ "x-real-ip": "46.1.2.3" }));
  assert.equal(c.status().all.proxy, 1);
  assert.equal(c.status().all.direct, 1);
  assert.equal(c.status().all.unproven, 4);
});

test("two secrets of one kind while changing it; warnings never show an entry", () => {
  const c = make({ CLIENT_IP_PROOFS: `proxy=${hex("old-one")},proxy=${hex("new-one")}` });
  for (const p of ["old-one", "new-one"]) assert.equal(c.of(req({ [PROOF_HEADER]: p, "x-forwarded-for": "151.240.1.2" })), "151.240.1.2");
  const log = logger();
  assert.equal(parseProofs("cf=my-plain-secret", log).length, 0);
  assert.ok(log.lines.length === 1 && !log.lines[0].includes("my-plain-secret"));
});

test("IPv6 counts by /64, IPv4 written as IPv6 is IPv4", () => {
  const k = "2a01:4f8:1:2::";
  for (const v of ["2a01:4f8:1:2::1", "2a01:4f8:1:2:ffff:ffff:ffff:ffff", "2A01:04F8:0001:0002::", k]) assert.equal(addressKey(v), k);
  assert.notEqual(addressKey("2a01:4f8:1:3::1"), k);
  assert.equal(addressKey("2a01:4f8::1"), "2a01:4f8::");
  assert.equal(addressKey("::ffff:9.8.7.6"), "9.8.7.6");
  assert.equal(addressKey("::ffff:908:706"), "9.8.7.6");
  assert.equal(addressKey("::1"), "::1");
  for (const v of ["", null, undefined, "::", "local", "fe80::1%eth0", "1.2.3", "999.1.1.1", ":::", "1:2:3", "a".repeat(100)]) assert.equal(addressKey(v), null, String(v));
  const c = make();
  assert.equal(c.of(req({ [PROOF_HEADER]: CF, "cf-connecting-ip": "2a01:4f8:1:2::aa" })), c.of(req({ [PROOF_HEADER]: CF, "cf-connecting-ip": "2a01:4f8:1:2::bb" })));
});

test("the trial counts what enforcing would do, the same as enforcing does", () => {
  const run = (enforce) => {
    const c = make({ CLIENT_IP_ENFORCE: enforce });
    const send = (h, method = "GET", url = "/search") => c.of({ ...req(h, "172.17.0.1"), method, url });
    send({ [PROOF_HEADER]: CF, "cf-connecting-ip": "5.6.7.8" }, "POST", "/account/login");
    send({ [PROOF_HEADER]: CF });
    send({ [PROOF_HEADER]: PROXY, "x-forwarded-for": "151.240.1.2" });
    send({ "x-forwarded-for": "151.240.1.2" }, "POST", "/invite/redeem");
    send({ "x-real-ip": "127.0.0.1" });
    send({ "x-real-ip": "127.51.100.7" });
    send({ "x-real-ip": "46.1.2.3" });
    return c.status();
  };
  const trial = run(""), on = run("1");
  assert.deepEqual(trial.all, { cf: 2, proxy: 1, server: 0, direct: 1, directRouter: 1, direct127001: 1, unproven: 1,
    wouldBeUnknown: { cf: 1, proxy: 0, server: 0, direct127001: 1, unproven: 1 } });
  assert.equal(trial.signIn.cf, 1);
  assert.equal(trial.signIn.wouldBeUnknown.unproven, 1);
  assert.deepEqual({ ...on, enforced: false }, trial);
});

test("Docker and private addresses are not one caller", () => {
  const c = make();
  for (const ip of ["172.17.0.1", "::ffff:172.18.0.3", "10.0.0.4", "192.168.1.2", "100.64.1.1", "169.254.1.1", "127.0.0.1", "127.0.0.9", "127.5.6.7", "::1", "fd00::1", "fe80::1"]) {
    assert.ok(isUnknown(c.of(req({}, ip))), ip); // the socket
    if (ip !== "127.5.6.7") assert.ok(isUnknown(c.of(req({ "x-real-ip": ip }, "9.9.9.9"))), ip);
  }
  for (const ip of ["172.32.0.1", "100.128.0.1", "11.0.0.1"]) assert.equal(c.of(req({ "x-real-ip": ip })), ip);
  for (const k of ["9.9.9.9", "127.5.6.7", "local", "", null]) assert.equal(isUnknown(k), false);
});

test("an IPv6 /48 has its own limit on top of each /64", () => {
  assert.equal(wideKey("2a01:4f8:1:2::"), "2a01:4f8:1::/48");
  assert.equal(wideKey(addressKey("2a01:4f8::1")), "2a01:4f8::/48");
  for (const k of ["1.2.3.4", "unknown:1", "local", "abcdef012345", "2a01:4f8:1::/48", null]) assert.equal(wideKey(k), null);
  const l = new RateLimiter(10, 600_000);
  let ok = 0;
  for (let i = 0; i < 100; i++) if (l.hit(addressKey(`2a01:4f8:1:${i.toString(16)}::1`))) ok++;
  assert.equal(ok, 100);
  for (let i = 0; i < 400; i++) if (l.hit(addressKey(`2a01:4f8:1:${(i + 100).toString(16)}::1`))) ok++;
  assert.equal(ok, 10 * WIDE_TIMES);
  assert.ok(l.hit(addressKey("2a01:4f8:2::1")));
  // One /64 can't use up its /48: refused tries don't count there.
  const m = new RateLimiter(10, 600_000);
  for (let i = 0; i < 1000; i++) m.hit("2a01:4f8:1:2::");
  assert.ok(m.hit("2a01:4f8:1:3::"));
});

test("records keep a readable address or nothing", () => {
  for (const k of ["151.240.1.2", "2a01:4f8:1:2::"]) assert.equal(readableAddress(k), k);
  for (const k of ["127.51.100.7", "unknown:7", "local", "", null, undefined]) assert.equal(readableAddress(k), null);
});

const root = fileURLToPath(new URL("../..", import.meta.url));
for (const [file, name] of [["install.sh", "FILES"], ["install-iran.sh", "CAT_FILES"]]) {
  test(`the Iran catalog runs with only the files ${file} copies`, () => {
    const line = new RegExp(`^${name}="([^"]+)"`, "m").exec(readFileSync(join(root, "deploy/iran-catalog", file), "utf8"));
    const files = line[1].split(" ");
    const dir = mkdtempSync(join(tmpdir(), "mp-cat-"));
    try {
      for (const f of files) copyFileSync(join(root, "music-bot/src", f), join(dir, f));
      for (const f of files) {
        const near = [...readFileSync(join(dir, f), "utf8").matchAll(/(?:from|import)\s*\(?\s*"\.\/([^"]+)"/g)].map((m) => m[1]);
        for (const n of near) assert.ok(files.includes(n), `${f} needs ${n}`);
      }
      // Really loaded, but not the program itself (it would start serving).
      const load = files.filter((f) => f.endsWith(".js")).map((f) => `await import(${JSON.stringify(pathToFileURL(join(dir, f)).href)});`).join("");
      const r = spawnSync(process.execPath, ["--input-type=module", "-e", `${load}process.exit(0)`], { cwd: dir, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
