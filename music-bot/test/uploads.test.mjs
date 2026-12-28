import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createReadStream, writeFileSync, existsSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { Uploads, nameToTitle } from "../src/uploads.js";
import { handleUploads, handleUploadsAdmin } from "../src/upload_routes.js";

const work = mkdtempSync(join(tmpdir(), "up-"));
const tone = (name, secs, extra = []) => {
  const f = join(work, name);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=440:duration=${secs}`, ...extra, f]);
  return f;
};
const MP3 = tone("song.mp3", 12, ["-metadata", "title=Khalij", "-metadata", "artist=Ebi", "-metadata", "album=Live", "-b:a", "128k"]);
const FLAC = tone("lossless.flac", 12);
const SHORT = tone("blip.mp3", 3);
const TEXT = join(work, "notes.mp3");
writeFileSync(TEXT, "not a song at all ".repeat(200));

function fakeStore() {
  const s = { uploads: [], deleted: [], next: 100 };
  s.uploadAudio = async (path, meta) => {
    s.uploads.push({ path, meta, exists: existsSync(path) });
    return { msgId: s.next++, size: 5000, mime: path.endsWith(".m4a") ? "audio/mp4" : "audio/mpeg" };
  };
  s.delete = async (id) => s.deleted.push(id);
  return s;
}
const open = (store, limits) => new Uploads({ dir: mkdtempSync(join(tmpdir(), "upd-")), store, log: { error() {} }, ...(limits ? { limits } : {}) });

test("nameToTitle: Artist - Title from the file name", () => {
  assert.deepEqual(nameToTitle("Ebi - Khalij.mp3"), { artist: "Ebi", title: "Khalij" });
  assert.deepEqual(nameToTitle("C:\\Music\\my_song.flac"), { artist: null, title: "my song" });
});

test("an mp3 is kept as is, with its tags; the same file again is the same song", async () => {
  const store = fakeStore();
  const u = open(store);
  const a = await u.add("user1", createReadStream(MP3), { filename: "x.mp3" });
  assert.equal(a.existed, false);
  assert.match(a.song.id, /^up_[a-f0-9]{12}$/);
  assert.equal(a.song.title, "Khalij");
  assert.equal(a.song.artist, "Ebi");
  assert.equal(a.song.album, "Live");
  assert.ok(a.song.durationS > 11 && a.song.durationS < 13);
  assert.equal(a.song.visibility, "private");
  assert.equal(store.uploads.length, 1);
  assert.ok(store.uploads[0].path.endsWith("/in"));
  const again = await u.add("user1", createReadStream(MP3), { filename: "x.mp3" });
  assert.equal(again.existed, true);
  assert.equal(again.song.id, a.song.id);
  assert.equal(store.uploads.length, 1);
  // Another listener, same file: own song, no second channel upload.
  const b = await u.add("user2", createReadStream(MP3), { title: "My title" });
  assert.notEqual(b.song.id, a.song.id);
  assert.equal(b.song.title, "My title");
  assert.equal(store.uploads.length, 1);
  assert.equal(u.get(b.song.id).tg_msg_id, u.get(a.song.id).tg_msg_id);
  // Owners only.
  assert.equal(u.canPlay(a.song.id, "user1"), true);
  assert.equal(u.canPlay(a.song.id, "user2"), false);
  assert.deepEqual(u.list("user1").songs.map((s) => s.id), [a.song.id]);
  // Deleting one copy keeps the channel message while the other listener has it.
  assert.equal(await u.remove("user2", a.song.id), false);
  assert.equal(await u.remove("user1", a.song.id), true);
  assert.deepEqual(store.deleted, []);
  assert.equal(await u.remove("user2", b.song.id), true);
  assert.deepEqual(store.deleted, [100]);
  u.close();
});

test("flac becomes AAC; the file name gives the title without tags", async () => {
  const store = fakeStore();
  const u = open(store);
  const { song } = await u.add("u", createReadStream(FLAC), { filename: "Moein - Delam.flac" });
  assert.equal(song.title, "Delam");
  assert.equal(song.artist, "Moein");
  assert.equal(song.mime, "audio/mp4");
  assert.ok(store.uploads[0].path.endsWith("out.m4a"));
  assert.equal(store.uploads[0].exists, true);
  const edited = u.edit("u", song.id, { title: "  Delam Tange ", album: "" });
  assert.equal(edited.title, "Delam Tange");
  assert.equal(edited.album, null);
  assert.equal(edited.artist, "Moein");
  assert.equal(u.edit("someone", song.id, { title: "x" }), null);
  u.close();
});

test("refused: not audio, too short, too big, over the limits", async () => {
  const u = open(fakeStore(), { maxFileBytes: 300_000, maxSongs: 1, maxBytes: 1e9, minSeconds: 10, maxSeconds: 7200 });
  await assert.rejects(u.add("u", createReadStream(TEXT)), { code: "not_audio" });
  await assert.rejects(u.add("u", createReadStream(SHORT)), { code: "too_short" });
  await assert.rejects(u.add("u", Readable.from([Buffer.alloc(400_000)])), { code: "too_large" });
  await assert.rejects(u.add("u", createReadStream(MP3), { length: 500_000 }), { code: "too_large" });
  await u.add("u", createReadStream(MP3));
  await assert.rejects(u.add("u", createReadStream(FLAC)), { code: "quota_songs" });
  await assert.rejects(u.add(null, createReadStream(MP3)), { code: "no_user" });
  u.close();
});

/** A store whose uploads take until [go] is called. */
function slowStore() {
  const s = fakeStore();
  const quick = s.uploadAudio;
  let go;
  const line = new Promise((r) => (go = r));
  let began;
  s.began = new Promise((r) => (began = r));
  s.go = go;
  s.uploadAudio = async (...a) => {
    began();
    await line;
    if (s.fails-- > 0) throw new Error("no line");
    return quick(...a);
  };
  s.fails = 0;
  return s;
}

test("the same file again while it is being stored: one song", async () => {
  const store = slowStore();
  const u = open(store, { maxFileBytes: 1e6, maxSongs: 1, maxBytes: 1e9, minSeconds: 10, maxSeconds: 7200 });
  const first = u.add("u", createReadStream(MP3), { filename: "song.mp3" });
  await store.began;
  const second = u.add("u", createReadStream(MP3), { filename: "song.mp3" });
  const third = u.add("u", createReadStream(MP3), { filename: "song.mp3" });
  await new Promise((r) => setTimeout(r, 200));
  store.go();
  const all = await Promise.all([first, second, third]);
  assert.deepEqual(all.map((r) => r.existed), [false, true, true]);
  assert.equal(new Set(all.map((r) => r.song.id)).size, 1);
  assert.equal(u.list("u").songs.length, 1);
  assert.equal(store.uploads.length, 1);
  // The last place is taken by this very file: sent again it is done, another is refused.
  assert.equal((await u.add("u", createReadStream(MP3))).existed, true);
  await assert.rejects(u.add("u", createReadStream(FLAC)), { code: "quota_songs" });
  u.close();
});

test("the first try fails: the second one is stored instead", async () => {
  const store = slowStore();
  store.fails = 1;
  const u = open(store);
  const first = u.add("u", createReadStream(MP3));
  await store.began;
  const second = u.add("u", createReadStream(MP3));
  await new Promise((r) => setTimeout(r, 200));
  store.go();
  await assert.rejects(first, { code: "store_failed" });
  assert.equal((await second).existed, false);
  assert.equal(u.list("u").songs.length, 1);
  assert.equal(u.adding.size, 0);
  u.close();
});

test("a full list says so without reading the file, when nothing came lately", async () => {
  let now = Date.now();
  const u = new Uploads({ dir: mkdtempSync(join(tmpdir(), "upd-")), store: fakeStore(), log: { error() {} }, now: () => now });
  await u.add("u", createReadStream(MP3), { maxSongs: 1 });
  now += 3600_000;
  const file = Readable.from([Buffer.alloc(10)]);
  await assert.rejects(u.add("u", file, { maxSongs: 1 }), { code: "quota_songs" });
  assert.equal(file.readableDidRead, false);
  u.close();
});

test("a file someone else deletes while it is being added keeps its channel copy", async () => {
  // With a cover, so that adding it takes a moment.
  const cover = join(work, "c.jpg");
  const file = join(work, "covered.mp3");
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=red:s=2000x2000", "-frames:v", "1", cover]);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-i", MP3, "-i", cover, "-map", "0", "-map", "1", "-c", "copy", "-disposition:v", "attached_pic", file]);
  const store = fakeStore();
  const u = open(store);
  const { song } = await u.add("ada", createReadStream(file));
  const bob = u.add("bob", createReadStream(file));
  while (!u.saving.get("bob")) await new Promise((r) => setTimeout(r, 1));
  await u.remove("ada", song.id);
  const mine = u.get((await bob).song.id);
  assert.ok(!store.deleted.includes(mine.tg_msg_id));
  u.close();
});

test("/uploads: needs a signed-in listener; explains refusals", async () => {
  const u = open(fakeStore());
  const answers = [];
  const sendJson = (_res, code, body) => answers.push([code, body]);
  const call = (method, path, uid, stream = Readable.from([])) =>
    handleUploads({ req: Object.assign(stream, { method, headers: {} }), res: {}, url: new URL(`http://x${path}`), uploads: u, archive: null, uid, readBody: async () => ({}), sendJson });
  await call("GET", "/uploads", null);
  assert.equal(answers.pop()[0], 401);
  await call("POST", "/uploads?name=a.mp3", "u1", createReadStream(TEXT));
  const [code, body] = answers.pop();
  assert.equal(code, 415);
  assert.equal(body.error, "not_audio");
  assert.match(body.message, /isn't a song/);
  await call("POST", "/uploads?name=a.mp3", "u1", createReadStream(MP3));
  const [c2, b2] = answers.pop();
  assert.equal(c2, 201);
  await call("GET", `/uploads/audio?id=${b2.song.id}`, "u2");
  assert.equal(answers.pop()[0], 404);
  await call("GET", "/uploads", "u1");
  const [, list] = answers.pop();
  assert.equal(list.songs.length, 1);
  assert.equal(list.used.songs, 1);
  assert.equal(list.limits.songs, 1000);
  await call("POST", "/uploads/delete?id=../x", "u1");
  assert.equal(answers.pop()[0], 400);
  u.close();
});

test("publishing: asked by the owner, reviewed, then everyone finds and plays it", async () => {
  const u = open(fakeStore());
  const { song } = await u.add("owner", createReadStream(MP3), { filename: "x.mp3" });
  assert.equal(u.canPlay(song.id, "other"), false);
  assert.deepEqual(u.searchPublic("khalij"), []);
  assert.equal(u.requestPublish("other", song.id).error, "not_found");
  assert.equal(u.requestPublish("owner", song.id, { note: "my own song" }).song.visibility, "pending");
  // Waiting: still the owner's only; details locked.
  assert.equal(u.canPlay(song.id, "other"), false);
  assert.deepEqual(u.edit("owner", song.id, { title: "x" }), { locked: true });
  const q = u.reviewQueue();
  assert.equal(q.pending.length, 1);
  assert.equal(q.pending[0].owner, "owner");
  assert.equal(q.pending[0].ownerNote, "my own song");
  // The reviewer fixes the details and approves.
  const pub = u.review(song.id, { action: "approve", title: "Khalije Fars", artist: "Ebi" });
  assert.equal(pub.visibility, "public");
  assert.equal(pub.title, "Khalije Fars");
  assert.equal(u.canPlay(song.id, "other"), true);
  assert.equal(u.canPlay(song.id, null), true);
  const found = u.searchPublic("ebi khalije");
  assert.equal(found.length, 1);
  assert.equal(found[0].owner, undefined);
  assert.deepEqual(u.searchPublic("moein"), []);
  assert.equal(u.publicSong(song.id).title, "Khalije Fars");
  // The owner unpublishes: gone for everyone.
  assert.equal(u.makePrivate("owner", song.id).visibility, "private");
  assert.equal(u.canPlay(song.id, "other"), false);
  assert.equal(u.publicSong(song.id), null);
  // Asked again, found already on MiniPlayer: refused with the match.
  u.requestPublish("owner", song.id);
  assert.equal(u.review(song.id, { action: "exists" }), null);
  const ex = u.review(song.id, { action: "exists", matchedId: "dQw4w9WgXcQ" });
  assert.equal(ex.visibility, "rejected");
  assert.equal(ex.matchedId, "dQw4w9WgXcQ");
  assert.equal(ex.reviewNote, "Already on MiniPlayer");
  assert.deepEqual(u.searchPublic("khalije"), []);
  assert.equal(u.edit("owner", song.id, { album: "Mine" }).album, "Mine");
  assert.equal(u.review(song.id, { action: "nope" }), null);
  u.close();
});

test("/uploads publish routes and admin review", async () => {
  const u = open(fakeStore());
  const answers = [];
  const sendJson = (_res, code, body) => answers.push([code, body]);
  const call = (method, path, uid, body = {}) =>
    handleUploads({ req: Object.assign(Readable.from([]), { method, headers: {} }), res: {}, url: new URL(`http://x${path}`), uploads: u, archive: null, uid, readBody: async () => body, sendJson });
  const admin = (method, path, body = {}) =>
    handleUploadsAdmin({ req: { method, headers: {} }, res: {}, url: new URL(`http://x${path}`), uploads: u, archive: null, readBody: async () => body, sendJson, findMatches: (a, t) => [{ videoId: "abcdefghijk", title: t, artists: [a] }] });
  const { song } = await u.add("u1", createReadStream(MP3));
  await call("POST", `/uploads/publish?id=${song.id}`, "u1", { note: "mine" });
  assert.equal(answers.pop()[1].song.visibility, "pending");
  await call("POST", `/uploads/edit?id=${song.id}`, "u1", { title: "x" });
  assert.equal(answers.pop()[0], 409);
  await admin("GET", "/admin/api/uploads");
  const [, q] = answers.pop();
  assert.equal(q.pending[0].matches[0].videoId, "abcdefghijk");
  await admin("POST", "/admin/api/uploads/review", { id: song.id, action: "approve", album: "Live 2026" });
  assert.equal(answers.pop()[1].song.visibility, "public");
  // Anyone, even without a listener account, finds it and may fetch it.
  await call("GET", "/uploads/public/search?q=khalij", null);
  assert.equal(answers.pop()[1].songs[0].album, "Live 2026");
  await call("GET", `/uploads/art?id=${song.id}`, null);
  assert.notEqual(answers.pop()?.[0], 401);
  await call("POST", `/uploads/private?id=${song.id}`, "u1");
  assert.equal(answers.pop()[1].song.visibility, "private");
  await call("GET", `/uploads/art?id=${song.id}`, null);
  assert.equal(answers.pop()[0], 401);
  await admin("POST", "/admin/api/uploads/review", { id: "bad", action: "approve" });
  assert.equal(answers.pop()[0], 400);
  u.close();
});
