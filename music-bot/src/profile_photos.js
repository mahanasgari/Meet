// Profile photos (home only): up to 6 per account, each private (friends the
// user approved) or public (every user). One folder per account:
//   <dir>/<uid>/index.json   { items: [{ id, visibility, at }], main, mainAt }
//   <dir>/<uid>/<id>.jpg
// The app sends small square JPEGs; nothing else is accepted, and camera
// details (place, phone model) are cut out here too.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MAX_PHOTOS = 6;
export const MAX_BYTES = 400_000;
const MAX_SIDE = 1024;
const MAX_PER_DAY = 30;
const DAY = 86_400_000;
const VISIBILITY = ["private", "public"];
const okUid = (u) => /^[a-f0-9]{12}$/.test(u || "");

/**
 * [buf] as a clean JPEG (no Exif, comments or bytes after the picture) or an
 * Error: bad_image. Walks the segments, so a file that only starts like a
 * JPEG is refused.
 */
export function cleanJpeg(buf, maxSide = MAX_SIDE) {
  const bad = () => new Error("bad_image");
  if (!Buffer.isBuffer(buf) || buf.length < 100 || buf[0] !== 0xff || buf[1] !== 0xd8) throw bad();
  const out = [buf.subarray(0, 2)];
  let size = null;
  for (let i = 2; ; ) {
    if (i + 4 > buf.length || buf[i] !== 0xff) throw bad();
    const m = buf[i + 1];
    if (m === 0xff) {
      i++; // padding
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > buf.length) throw bad();
    const seg = buf.subarray(i, i + 2 + len);
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (len < 8) throw bad();
      size = { h: seg.readUInt16BE(5), w: seg.readUInt16BE(7) };
    }
    if (m === 0xda) {
      const end = buf.lastIndexOf(Buffer.from([0xff, 0xd9]));
      if (!size || end < i + 2 + len) throw bad();
      out.push(buf.subarray(i, end + 2));
      break;
    }
    // APP1-APP15 (Exif, XMP...) and comments stay out.
    if (!((m >= 0xe1 && m <= 0xef) || m === 0xfe)) out.push(seg);
    i += 2 + len;
  }
  if (!size.w || !size.h || size.w > maxSide || size.h > maxSide) throw bad();
  return Buffer.concat(out);
}

export class ProfilePhotos {
  constructor({ dir, now = Date.now, freeBytes = null }) {
    this.dir = dir;
    this.now = now;
    this.freeBytes = freeBytes || (() => {
      const s = statfsSync(this.dir);
      return s.bavail * s.bsize;
    });
    this.added = new Map(); // uid -> times of today's uploads
  }

  #read(uid) {
    if (!okUid(uid)) throw new Error("no_account");
    try {
      const j = JSON.parse(readFileSync(join(this.dir, uid, "index.json"), "utf8"));
      return { items: Array.isArray(j.items) ? j.items : [], main: j.main || null, mainAt: j.mainAt || 0 };
    } catch (e) {
      if (e.code !== "ENOENT") throw e; // never overwrite an album we can't read
      return { items: [], main: null, mainAt: 0 };
    }
  }

  #write(uid, j) {
    const f = join(this.dir, uid, "index.json");
    writeFileSync(`${f}.tmp`, JSON.stringify(j));
    renameSync(`${f}.tmp`, f);
    return this.#view(j);
  }

  #view(j) {
    return { max: MAX_PHOTOS, main: j.main, mainAt: j.mainAt, items: j.items };
  }

  list(uid) {
    return this.#view(this.#read(uid));
  }

  /** Makes [id] the picture; later than [after], the app's last other choice. */
  #setMain(j, id, after) {
    j.main = id;
    const a = Number(after);
    // A phone clock far ahead is not believed past a day.
    const floor = Number.isFinite(a) ? Math.min(a, this.now() + DAY) + 1 : 0;
    j.mainAt = Math.max(Math.trunc(floor), this.now(), j.mainAt + 1);
  }

  /** Adds a photo (private) and makes it the picture. */
  add(uid, bytes, { after } = {}) {
    const j = this.#read(uid);
    if (j.items.length >= MAX_PHOTOS) throw new Error("album_full");
    if (!bytes?.length || bytes.length > MAX_BYTES) throw new Error("bad_image");
    const jpg = cleanJpeg(bytes);
    const recent = (this.added.get(uid) || []).filter((t) => this.now() - t < DAY);
    if (recent.length >= MAX_PER_DAY) throw new Error("too_many");
    mkdirSync(join(this.dir, uid), { recursive: true });
    if (this.freeBytes() < 300_000_000) throw new Error("no_room");
    const id = randomBytes(12).toString("hex");
    writeFileSync(join(this.dir, uid, `${id}.jpg`), jpg);
    j.items.push({ id, visibility: "private", at: this.now() });
    this.#setMain(j, id, after);
    this.added.set(uid, [...recent, this.now()]);
    return this.#write(uid, j);
  }

  /** Changes who sees photo [id] and/or makes it the picture. */
  set(uid, { id, visibility, main, after } = {}) {
    const j = this.#read(uid);
    const p = j.items.find((x) => x.id === id);
    if (!p) throw new Error("not_found");
    if (visibility !== undefined) {
      if (!VISIBILITY.includes(visibility)) throw new Error("bad_visibility");
      p.visibility = visibility;
    }
    if (main === true) this.#setMain(j, id, after);
    return this.#write(uid, j);
  }

  remove(uid, id) {
    const j = this.#read(uid);
    if (!j.items.some((x) => x.id === id)) throw new Error("not_found");
    j.items = j.items.filter((x) => x.id !== id);
    if (j.main === id) j.main = null;
    const out = this.#write(uid, j);
    rmSync(join(this.dir, uid, `${id}.jpg`), { force: true });
    return out;
  }

  /** The picture's bytes for its owner, or null. */
  read(uid, id) {
    if (!okUid(uid) || !/^[a-f0-9]{24}$/.test(id || "")) return null;
    if (!this.#read(uid).items.some((x) => x.id === id)) return null;
    try {
      return readFileSync(join(this.dir, uid, `${id}.jpg`));
    } catch {
      return null;
    }
  }

  /** The account was deleted. */
  removeAll(uid) {
    if (!okUid(uid)) return;
    rmSync(join(this.dir, uid), { recursive: true, force: true });
    this.added.delete(uid);
  }
}
