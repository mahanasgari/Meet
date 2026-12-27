// A whole list added to a room with one request.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./real_server.mjs";
import { mkdtempSync } from "./temp_dirs.mjs";

let s, host, guest;
before(async () => {
  s = await startServer();
  const token = async (username, ip) => (await s.register({ username, inviteCode: (await s.invite(username)).code }, { ip })).body.token;
  host = await token("host_p", "5.4.4.1");
  guest = await token("bob_p", "5.4.4.2");
});
after(() => s?.stop());

const as = (token) => (method, path, body) => s.call(method, path, body, { token });
const song = (i) => ({
  id: `yt_song${String(i).padStart(7, "0")}`,
  url: `https://www.youtube.com/watch?v=song${String(i).padStart(7, "0")}`,
  title: `Song ${i} ${"long title ".repeat(8)}`,
  artist: `Artist ${i}`,
  artworkUrl: `https://i.ytimg.com/vi/song${String(i).padStart(7, "0")}/hqdefault.jpg`,
  d: 200,
});
const songs = (from, n) => [...Array(n)].map((_, i) => song(from + i));
const room = async () => (await as(host)("POST", "/jam", {})).body.roomId;

test("a list goes in at once, in order, starts the music and says how many found a place", async () => {
  const id = await room();
  const add = (token, tracks) => as(token)("POST", `/jam/${id}/enqueue`, { name: "Bob", tracks });
  assert.equal((await as(host)("GET", `/jam/${id}?name=Ann`)).body.enqueueMany, 80);
  const one = await add(host, songs(0, 50));
  assert.equal(one.status, 200);
  assert.deepEqual([one.body.added, one.body.full, one.body.skipped], [50, 0, 0]);
  assert.deepEqual([one.body.status, one.body.index, one.body.current.id], ["playing", 0, song(0).id]);
  assert.deepEqual(one.body.queue.map((t) => t.id), songs(0, 50).map((t) => t.id));
  // A guest may add too; what doesn't fit is counted, the song goes on.
  const two = await add(guest, [...songs(50, 40), { id: "x", url: "file:///etc/x" }, null]);
  assert.deepEqual([two.body.added, two.body.full, two.body.skipped], [30, 10, 2]);
  assert.equal(two.body.queue.length, 80);
  assert.equal(two.body.index, 0);
  assert.equal(two.body.queue[79].by, "Bob");
  const three = await add(guest, songs(90, 3));
  assert.deepEqual([three.status, three.body.error], [400, "queue_full"]);
});

test("nothing that can be played, a guest who may not come in, a blocked song", async () => {
  const id = await room();
  const add = (token, tracks) => as(token)("POST", `/jam/${id}/enqueue`, { name: "Bob", tracks });
  for (const bad of [[], [{ title: "no address" }]]) {
    const r = await add(host, bad);
    assert.deepEqual([r.status, r.body.error], [400, "invalid_track"]);
  }
  assert.equal((await s.admin("POST", "/admin/api/songs/block", { id: song(1).id.slice(3), reason: "rights" })).status, 200);
  const r = await add(host, songs(0, 3));
  assert.deepEqual([r.body.added, r.body.skipped, r.body.queue.map((t) => t.id)], [2, 1, [song(0).id, song(2).id]]);
  // One song as always.
  const one = await as(guest)("POST", `/jam/${id}/enqueue`, { name: "Bob", ...song(9) });
  assert.deepEqual([one.status, one.body.queue.length, one.body.added], [200, 3, undefined]);
  const { guests } = (await as(host)("GET", `/jam/${id}?name=Ann`)).body;
  assert.equal((await as(host)("POST", `/jam/${id}/removeGuest`, { id: guests[0].id })).status, 200);
  assert.notEqual((await add(guest, songs(20, 2))).status, 200);
});

test("texts have a length: a song with too long an id stays out, too big a message is told so", async () => {
  const id = await room();
  const add = (body) => as(host)("POST", `/jam/${id}/enqueue`, body);
  const r = await add({ tracks: [{ ...song(1), id: "x".repeat(301) }, { ...song(2), url: `https://a.b/${"x".repeat(2100)}` }, { ...song(3), id: "x".repeat(300) }] });
  assert.deepEqual([r.body.added, r.body.skipped], [1, 2]);
  assert.deepEqual(await add({ ...song(1), id: "x".repeat(5000) }).then((a) => [a.status, a.body.error]), [400, "invalid_track"]);
  const big = await add({ tracks: [{ ...song(4), title: "x".repeat(300_000) }] });
  assert.deepEqual([big.status, big.body.error], [413, "too_big"]);
  const chat = await as(host)("POST", `/jam/${id}/chat`, { text: "x".repeat(20_000) });
  assert.deepEqual([chat.status, chat.body.error], [413, "too_big"]);
  assert.equal((await as(host)("GET", `/jam/${id}?name=Ann`)).body.queue.length, 1);
});

test("one person has 20 rooms at most: the one unused for longest ends", async () => {
  const first = await room();
  const made = [];
  for (let i = 0; i < 20; i++) made.push(await room());
  assert.equal((await as(host)("GET", `/jam/${first}`)).status, 404);
  assert.equal((await as(host)("GET", `/jam/${made.at(-1)}`)).status, 200);
});

test("a saved room comes back without the songs whose texts are too long", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rooms-"));
  const room = { roomId: "abcd2345", host: "u", status: "playing", basePositionMs: 0, startedAtMs: Date.now(), updatedAt: Date.now() };
  writeFileSync(join(dir, "jam-rooms.json"), JSON.stringify([
    { ...room, index: 1, queue: [{ ...song(1), id: "x".repeat(9000) }, song(2), song(3)] },
    { ...room, roomId: "efgh2345", index: 0, queue: [{ ...song(1), id: "x".repeat(9000) }] },
  ]));
  const own = await startServer({ dir });
  try {
    const at = async (id) => (await own.admin("GET", `/jam/${id}`)).body;
    const a = await at("abcd2345");
    assert.deepEqual([a.index, a.status, a.current.id, a.queue.length], [0, "playing", song(2).id, 2]);
    const b = await at("efgh2345");
    assert.deepEqual([b.index, b.status, b.queue.length], [-1, "idle", 0]);
  } finally {
    await own.stop();
  }
});
