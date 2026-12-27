import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_BYTES, ProfilePhotos, cleanJpeg } from "../src/profile_photos.js";

const U = "aaaaaaaaaaaa";
const V = "bbbbbbbbbbbb";
const seg = (m, body) => {
  const h = Buffer.from([0xff, m, 0, 0]);
  h.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([h, body]);
};
const jpeg = ({ w = 512, h = 512, extra = [], tail = "" } = {}) => {
  const sof = Buffer.from([8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from("JFIF\0aaaaaaaaa")), ...extra, seg(0xdb, Buffer.alloc(65)),
    seg(0xc0, sof), seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.alloc(60, 7), Buffer.from([0xff, 0xd9]), Buffer.from(tail),
  ]);
};
const make = (o = {}) => {
  let now = 1_000_000;
  const p = new ProfilePhotos({ dir: join(mkdtempSync(join(tmpdir(), "ph-")), "photos"), now: () => (now += 10), freeBytes: () => 1e10, ...o });
  return p;
};

test("camera details and hidden bytes are cut out; the picture stays", () => {
  const dirty = jpeg({ extra: [seg(0xe1, Buffer.from("Exif\0\0GPS 35.7,51.4")), seg(0xfe, Buffer.from("secret note"))], tail: "<script>" });
  const clean = cleanJpeg(dirty);
  for (const s of ["GPS", "secret", "<script>"]) assert.equal(clean.includes(s), false);
  assert.deepEqual(clean, jpeg());
});

test("only small real JPEGs", () => {
  const no = (b) => assert.throws(() => cleanJpeg(b), /bad_image/);
  no(Buffer.from("<html>".repeat(50)));
  no(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(200)]));
  no(Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(200)]));
  no(jpeg().subarray(0, 120));
  no(jpeg({ w: 4000 }));
  no(jpeg({ h: 0 }));
  for (let i = 0; i < jpeg().length; i++) {
    try {
      cleanJpeg(jpeg().subarray(0, i));
      assert.fail(`cut at ${i} accepted`);
    } catch (e) {
      assert.equal(e.message, "bad_image");
    }
  }
  assert.throws(() => make().add(U, Buffer.alloc(MAX_BYTES + 1)), /bad_image/);
});

test("album: add, choose, publish, delete, full", () => {
  const p = make();
  assert.deepEqual(p.list(U).items, []);
  const a = p.add(U, jpeg()).main;
  const r = p.add(U, jpeg());
  assert.equal(r.items.length, 2);
  assert.equal(r.items[1].visibility, "private");
  assert.equal(r.main, r.items[1].id);
  const s = p.set(U, { id: a, visibility: "public", main: true });
  assert.equal(s.main, a);
  assert.ok(s.mainAt > r.mainAt);
  assert.equal(s.items[0].visibility, "public");
  assert.throws(() => p.set(U, { id: a, visibility: "all" }), /bad_visibility/);
  assert.equal(p.remove(U, a).main, null);
  assert.equal(p.read(U, a), null);
  for (let i = 0; i < 5; i++) p.add(U, jpeg());
  assert.throws(() => p.add(U, jpeg()), /album_full/);
  assert.equal(readdirSync(join(p.dir, U)).length, 7);
});

test("nobody reads or changes another account's photo", () => {
  const p = make();
  const id = p.add(U, jpeg()).main;
  p.set(U, { id, visibility: "public" });
  assert.deepEqual(p.read(U, id), jpeg());
  assert.equal(p.read(V, id), null);
  assert.throws(() => p.set(V, { id, main: true }), /not_found/);
  assert.throws(() => p.remove(V, id), /not_found/);
  assert.equal(p.read(U, "../index"), null);
  assert.equal(p.read("../..", id), null);
  assert.throws(() => p.list("../.."), /no_account/);
});

test("the newest choice wins over a Mini, whatever the phone's clock", () => {
  const p = make();
  const r = p.add(U, jpeg(), { after: 50_000_000 });
  assert.equal(r.mainAt, 50_000_001);
  assert.ok(p.set(U, { id: r.main, main: true, after: 9e15 }).mainAt < 1e9);
  assert.ok(p.set(U, { id: r.main, main: true, after: "x" }).mainAt > 0);
});

test("limits, full disk, broken index, deleted account", () => {
  const p = make();
  for (let i = 0; i < 30; i++) p.remove(U, p.add(U, jpeg()).main);
  assert.throws(() => p.add(U, jpeg()), /too_many/);
  assert.throws(() => make({ freeBytes: () => 1000 }).add(U, jpeg()), /no_room/);
  p.add(V, jpeg());
  p.removeAll(V);
  assert.equal(existsSync(join(p.dir, V)), false);
  p.removeAll("..");
  assert.ok(existsSync(p.dir));
  mkdirSync(join(p.dir, V), { recursive: true });
  writeFileSync(join(p.dir, V, "index.json"), "{oops");
  assert.throws(() => p.add(V, jpeg()), SyntaxError); // not silently replaced
});
