// Security review 2026-12: per-server keys, u3 session tokens, the /img
// picture check, address checks, invites that belong to an account, the
// yt-dlp checksum and the upload format list.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerAuth, outgoingServerToken, parseServerKeys, sameSecret, serverCaller } from "../src/server_keys.js";
import {
  Revocations,
  issueUserToken,
  makeSessionToken,
  makeSessionToken3,
  renewedToken,
  sessionKeyPair,
  verifyAnyUserToken,
  SESSION_LIFETIME_S,
} from "../src/sessions.js";
import { makeUserToken } from "../src/invites.js";
import { imgProxyAllowed, imgProxyType, isPrivateIp, isPublicHttpUrl } from "../src/url_guard.js";
import { checksumOk, sumFor } from "../src/ytdlp_update.js";
import { AUDIO_FORMATS } from "../src/uploads.js";
import { AccountStore } from "../src/accounts.js";
import { InviteStore } from "../src/invites.js";
import { SignupStore, googleSignIn } from "../src/signups.js";
import { AccountSafety } from "../src/account_safety.js";
import { Catalog } from "../src/catalog.js";
import { createIranCatalog } from "../src/iran_catalog.js";

const quiet = { error() {}, warn() {}, log() {} };
const hex = (s) => createHash("sha256").update(s).digest("hex");
const MASTER = "m".repeat(40);
const US_KEY = "u".repeat(40);
const STORE_KEY = "s".repeat(40);
const KEYS = JSON.stringify([
  { id: "us", sha256: hex(US_KEY), scopes: ["peer", "user", "archive", "sync"] },
  { id: "store", key: STORE_KEY, scopes: ["peer"] },
  { id: "bad-scope", key: "b".repeat(40), scopes: ["root"] },
  { id: "short", key: "short", scopes: ["peer"] },
  { id: "bad-hash", sha256: "zz", scopes: ["peer"] },
]);

test("server keys: entries by hash or plain key; bad ones skipped", () => {
  const keys = parseServerKeys({ SERVER_KEYS: KEYS }, { log: quiet });
  assert.deepEqual(keys.map((k) => k.id), ["us", "store"]);
  assert.deepEqual([...keys[0].scopes], ["peer", "user", "archive", "sync"]);
  // Object form and a file work too; broken JSON accepts nothing.
  assert.equal(parseServerKeys({ SERVER_KEYS: JSON.stringify({ tr: { key: US_KEY, scopes: ["peer"] } }) }, { log: quiet })[0].id, "tr");
  const dir = mkdtempSync(join(tmpdir(), "keys-"));
  writeFileSync(join(dir, "k.json"), KEYS);
  assert.equal(parseServerKeys({ SERVER_KEYS_FILE: join(dir, "k.json") }, { log: quiet }).length, 2);
  assert.deepEqual(parseServerKeys({ SERVER_KEYS: "{nope" }, { log: quiet }), []);
  assert.deepEqual(parseServerKeys({ SERVER_KEYS_FILE: join(dir, "missing") }, { log: quiet }), []);
});

test("server keys: the shared token keeps every scope until MASTER_TOKEN_OFF", () => {
  const auth = ServerAuth.fromEnv({ MUSIC_API_TOKEN: MASTER, SERVER_KEYS: KEYS }, { log: quiet });
  assert.ok(auth.configured);
  for (const scope of ["admin", "archive", "sync", "user", "peer", "prefill"]) assert.ok(auth.has(MASTER, scope), scope);
  assert.ok(auth.has(US_KEY, "archive"));
  assert.ok(!auth.has(US_KEY, "admin"), "a mirror key is no admin key");
  assert.ok(!auth.has(STORE_KEY, "sync"));
  assert.ok(auth.has(STORE_KEY, "peer"));
  assert.equal(auth.identify("nope"), null);
  assert.equal(auth.identify(""), null);
  assert.equal(auth.identify("x".repeat(600)), null);

  const off = ServerAuth.fromEnv({ MUSIC_API_TOKEN: MASTER, SERVER_KEYS: KEYS, MASTER_TOKEN_OFF: "1" }, { log: quiet });
  assert.equal(off.identify(MASTER), null);
  assert.ok(off.has(US_KEY, "sync"));
  assert.ok(!new ServerAuth({}).configured);
});

test("server keys: X-MP-User counts only for keys with the user scope", () => {
  const auth = ServerAuth.fromEnv({ MUSIC_API_TOKEN: MASTER, SERVER_KEYS: KEYS }, { log: quiet });
  assert.deepEqual(serverCaller(auth, MASTER, "aaaaaaaaaaaa"), { id: "master", mpUser: "aaaaaaaaaaaa" });
  assert.deepEqual(serverCaller(auth, US_KEY, "aaaaaaaaaaaa"), { id: "us", mpUser: "aaaaaaaaaaaa" });
  assert.deepEqual(serverCaller(auth, STORE_KEY, "aaaaaaaaaaaa"), { id: "store", mpUser: null });
  assert.deepEqual(serverCaller(auth, US_KEY, "not-a-uid"), { id: "us", mpUser: null });
  const archiveOnly = new ServerAuth({ keys: parseServerKeys({ SERVER_KEYS: JSON.stringify([{ id: "w", key: US_KEY, scopes: ["archive"] }]) }) });
  assert.equal(serverCaller(archiveOnly, US_KEY, ""), null, "an archive-only key can't call listener routes");
  assert.equal(serverCaller(auth, "u1.aaaaaaaaaaaa.x", ""), null);
});

test("server keys: outgoing key and constant-time compare", () => {
  assert.equal(outgoingServerToken({ SERVER_KEY: "a", MUSIC_API_TOKEN: "b" }), "a");
  assert.equal(outgoingServerToken({ MUSIC_API_TOKEN: "b" }), "b");
  assert.equal(outgoingServerToken({}), "");
  assert.ok(sameSecret("abc", "abc"));
  assert.ok(!sameSecret("abc", "abd"));
  assert.ok(!sameSecret("", ""));
});

const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    signing: privateKey.export({ type: "pkcs8", format: "pem" }),
    verify: publicKey.export({ type: "spki", format: "pem" }),
  };
};
const UID = "aaaaaaaaaaaa";
const NOW = Date.parse("2026-12-25T10:00:00Z");

test("u3 tokens: home signs, every server checks with the public key only", () => {
  const pem = pair();
  const home = sessionKeyPair({ signing: pem.signing });
  const mirror = sessionKeyPair({ verify: pem.verify.replace(/\n/g, "\\n") }); // an env var with \n written out
  assert.equal(mirror.signingKey, null);
  const t = issueUserToken({ signingKey: home.signingKey, sessionKey: "k", legacyKey: "l", uid: UID, now: NOW });
  assert.match(t, /^u3\.aaaaaaaaaaaa\.[a-f0-9]{12}\.\d+\.[A-Za-z0-9_-]{86}$/);
  const s = verifyAnyUserToken({ verifyKey: mirror.verifyKey, token: t, now: NOW });
  assert.equal(s.uid, UID);
  assert.equal(s.kind, "u3");
  assert.equal(s.legacy, false);
  // Tampered, another key, expired, or a server without the key: refused.
  const other = sessionKeyPair({ verify: pair().verify });
  const forged = t.replace("u3.aaaaaaaaaaaa", "u3.bbbbbbbbbbbb");
  assert.equal(verifyAnyUserToken({ verifyKey: mirror.verifyKey, token: forged, now: NOW }), null);
  assert.equal(verifyAnyUserToken({ verifyKey: other.verifyKey, token: t, now: NOW }), null);
  assert.equal(verifyAnyUserToken({ verifyKey: mirror.verifyKey, token: t, now: NOW + (SESSION_LIFETIME_S + 1) * 1000 }), null);
  assert.equal(verifyAnyUserToken({ sessionKey: "k", legacyKey: "l", token: t, now: NOW }), null);
  assert.throws(() => sessionKeyPair({ signing: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey }), /Ed25519/);
});

test("u3 tokens: a u2 session moves to u3 at its next renewal, same sid; u1 can be refused", () => {
  const keys = sessionKeyPair(pair());
  const u2 = makeSessionToken({ key: "sk", uid: UID, now: NOW });
  const s2 = verifyAnyUserToken({ sessionKey: "sk", verifyKey: keys.verifyKey, token: u2, now: NOW });
  assert.equal(s2.kind, "u2");
  const fresh = renewedToken({ sessionKey: "sk", signingKey: keys.signingKey, session: s2, now: NOW });
  const s3 = verifyAnyUserToken({ verifyKey: keys.verifyKey, token: fresh, now: NOW });
  assert.equal(s3.sid, s2.sid);
  // A fresh u3 isn't renewed again; one near its end is.
  assert.equal(renewedToken({ signingKey: keys.signingKey, session: s3, now: NOW }), null);
  const old = makeSessionToken3({ signingKey: keys.signingKey, uid: UID, now: NOW - (SESSION_LIFETIME_S - 86_400) * 1000 });
  const sOld = verifyAnyUserToken({ verifyKey: keys.verifyKey, token: old, now: NOW });
  assert.ok(renewedToken({ signingKey: keys.signingKey, session: sOld, now: NOW }));
  // Without the signing key (a mirror) nothing is renewed into u3.
  assert.equal(renewedToken({ sessionKey: "sk", session: s3, now: NOW }), null);
  // Signing out still works by sid.
  const rev = new Revocations({ now: () => NOW });
  rev.revoke(s3.sid);
  assert.ok(rev.isRevoked(s3));
  // u1: accepted with the legacy key unless turned off.
  const u1 = makeUserToken("legacy", UID);
  assert.equal(verifyAnyUserToken({ legacyKey: "legacy", token: u1 }).kind, "u1");
  assert.equal(verifyAnyUserToken({ legacyKey: "legacy", legacyOff: true, token: u1 }), null);
});

test("AccountSafety gives u3 tokens with the signing key and knows Google logins by them", () => {
  const keys = sessionKeyPair(pair());
  const dir = mkdtempSync(join(tmpdir(), "safety-"));
  const accounts = new AccountStore({ dir });
  const invites = new InviteStore(dir);
  const safety = new AccountSafety({ sessionKey: "sk", legacyKey: "lk", ...keys, accounts, invites, revocations: new Revocations(), dataDir: dir, log: quiet });
  const t = safety.issue(UID);
  assert.ok(t.startsWith("u3."));
  safety.noteGoogleLogin(t);
  assert.equal(safety.googleLogins.size, 1);
});

test("address checks: no private, loopback or link-local targets", () => {
  for (const ok of ["https://example.com/a.mp3", "http://8.8.8.8/x", "https://[2606:4700::1111]/"]) assert.ok(isPublicHttpUrl(ok), ok);
  for (const bad of [
    "http://127.0.0.1:4100/health", "http://localhost/", "http://2130706433/", "http://0x7f.1/", "http://10.1.2.3/", "http://172.17.0.1/",
    "http://192.168.1.1/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[fd00::1]/",
    "http://music-bot:4100/", "file:///etc/passwd", "ftp://example.com/", "http://user:pw@example.com/", "http://x.internal/", "not a url",
  ]) assert.ok(!isPublicHttpUrl(bad), bad);
  assert.ok(isPrivateIp("100.64.0.1"));
  assert.ok(!isPrivateIp("100.128.0.1"));
});

test("/img: Google and YouTube picture hosts, pictures only", () => {
  assert.ok(imgProxyAllowed(new URL("https://lh3.googleusercontent.com/abc=s120")));
  assert.ok(imgProxyAllowed(new URL("https://i.ytimg.com/vi/x/hq.jpg")));
  assert.ok(!imgProxyAllowed(new URL("http://lh3.googleusercontent.com/a")));
  assert.ok(!imgProxyAllowed(new URL("https://evil.com/?googleusercontent.com")));
  assert.ok(!imgProxyAllowed(new URL("https://googleusercontent.com.evil.com/")));
  assert.equal(imgProxyType("image/png"), "image/png");
  assert.equal(imgProxyType("image/jpeg; charset=binary"), "image/jpeg");
  assert.equal(imgProxyType(""), "image/jpeg");
  // Apps Script pages live on script.googleusercontent.com: never passed on as pages.
  for (const t of ["text/html; charset=utf-8", "image/svg+xml", "application/javascript", "application/xml", "text/plain"]) assert.equal(imgProxyType(t), null, t);
});

test("yt-dlp update: the download must match the release's SHA2-256SUMS", async () => {
  const buf = Buffer.from("binary");
  const sums = `${hex("other")}  yt-dlp.exe\n${hex("binary")}  yt-dlp\n${hex("x")}  yt-dlp_linux\n`;
  assert.equal(sumFor(sums, "yt-dlp"), hex("binary"));
  assert.equal(sumFor(sums, "yt-dlp_macos"), null);
  const fetchImpl = async (url) => {
    assert.match(url, /\/download\/2026\.12\.01\/SHA2-256SUMS$/);
    return new Response(sums);
  };
  assert.equal(await checksumOk(buf, "2026.12.01", { fetchImpl }), true);
  assert.equal(await checksumOk(Buffer.from("swapped"), "2026.12.01", { fetchImpl }), false);
  await assert.rejects(checksumOk(buf, "2026.12.01", { fetchImpl: async () => new Response("", { status: 404 }) }), /HTTP 404/);
  await assert.rejects(checksumOk(buf, "2026.12.01", { fetchImpl: async () => new Response("nothing") }), /not in SHA2-256SUMS/);
});

test("uploads are read only as audio containers (no playlists or file lists)", () => {
  assert.equal(AUDIO_FORMATS[0], "-format_whitelist");
  const names = AUDIO_FORMATS[1].split(",");
  for (const bad of ["hls", "concat", "applehttp", "image2", "lavfi"]) assert.ok(!names.includes(bad), bad);
  for (const good of ["mov", "mp3", "flac", "ogg", "matroska"]) assert.ok(names.includes(good), good);
});

test("Google sign-in with an invite that already belongs to an account is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "inv-"));
  const accounts = new AccountStore({ dir });
  const invites = new InviteStore(dir);
  const signups = new SignupStore(dir);
  invites.setRegistrationMode("invite_only");
  const { code, uid } = invites.create("Sara"); // an admin invite: unlimited redeems
  accounts.signup({ username: "sara", password: "password1", uid });
  const r = googleSignIn({
    verified: { sub: "g-attacker", email: "x@example.com", name: "X" },
    inviteCode: code,
    accounts,
    invites,
    signups,
    isMirror: false,
    isBlocked: () => false,
    makeToken: () => "t",
  });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, "invite_used");
  assert.equal(accounts.findByGoogleSub("g-attacker"), null);
  assert.equal(accounts.record(uid).googleSub ?? null, null);
  // A fresh invite still works, and a blocked one says so.
  const fresh = invites.create("New");
  const ok = googleSignIn({ verified: { sub: "g-new", email: "n@example.com" }, inviteCode: fresh.code, accounts, invites, signups, isMirror: false, isBlocked: () => false, makeToken: () => "t" });
  assert.equal(ok.status, 200);
  const off = invites.create("Off");
  invites.setDisabled(off.code, true);
  const blocked = googleSignIn({ verified: { sub: "g-off", email: "o@example.com" }, inviteCode: off.code, accounts, invites, signups, isMirror: false, isBlocked: () => false, makeToken: () => "t" });
  assert.equal(blocked.body.error, "blocked");
});

test("the Iran catalog server takes scoped keys and can stop taking the shared token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "irankeys-"));
  const file = join(dir, "c.db");
  new Catalog(file).close();
  const copy = new Catalog(file, { readOnly: true });
  const auth = ServerAuth.fromEnv({ MUSIC_API_TOKEN: MASTER, SERVER_KEYS: KEYS, MASTER_TOKEN_OFF: "1" }, { log: quiet });
  const keys = sessionKeyPair(pair());
  const iran = createIranCatalog({ catalog: copy, serverAuth: auth, legacyKey: MASTER, verifyKey: keys.verifyKey, legacyOff: false, log: quiet });
  const server = http.createServer(async (req, res) => {
    if (await iran.handle(req, res, new URL(req.url, "http://x"))) return;
    res.writeHead(418);
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const status = async (token) => (await fetch(`${base}/song/meta?id=aaaaaaaaaaa`, { headers: token ? { authorization: `Bearer ${token}` } : {} })).status;
  try {
    assert.equal(await status(MASTER), 401, "the shared token is off here");
    assert.equal(await status(STORE_KEY), 404, "a peer key reads");
    assert.equal(await status(makeUserToken(MASTER, UID)), 404, "old u1 listener tokens still work");
    assert.equal(await status(makeSessionToken3({ signingKey: keys.signingKey, uid: UID })), 404, "u3 works");
    assert.equal(await status(""), 401);
  } finally {
    server.close();
    copy.close();
  }
});
