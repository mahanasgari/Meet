// Pictures of card-to-card receipts (home server only). The rows are in
// payments.db (payments.js); the pictures are files in SHARES/pay-receipts/,
// apart from pay/: the nightly home backup takes the records but leaves the
// pictures out unless the operator turns that on. Nothing serves this folder:
// a picture is only read for the dashboard and the admin's Telegram bot.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";

/** 3 MB. The mirrors' own request limit is this too. */
export const MAX_RECEIPT = 3_000_000;
const MIN_SIDE = 100;
const MAX_SIDE = 12_000;
const MAX_PIXELS = 60_000_000;

/** Why the admin rejected: codes the app has words for (anything else is shown as written). */
export const REJECT_REASONS = {
  not_received: "The money didn't arrive",
  wrong_amount: "The amount is different",
  unclear: "The picture can't be read",
  not_receipt: "The picture isn't a receipt",
};

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngSize(b) {
  if (b.length < 33 || !b.subarray(0, 8).equals(PNG) || b.toString("latin1", 12, 16) !== "IHDR") return null;
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

/** Walks the JPEG's segments to its frame header. */
function jpegSize(b) {
  if (b.length < 20 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) {
      i++; // fill byte
      continue;
    }
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      i += 2;
      continue;
    }
    if (m === 0xd9 || m === 0xda) return null; // the picture's data before any frame header
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
    const len = b.readUInt16BE(i + 2);
    if (len < 2) return null;
    i += 2 + len;
  }
  return null;
}

function webpSize(b) {
  if (b.length < 30 || b.toString("latin1", 0, 4) !== "RIFF" || b.toString("latin1", 8, 12) !== "WEBP") return null;
  const kind = b.toString("latin1", 12, 16);
  if (kind === "VP8X") return [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1];
  if (kind === "VP8L" && b[20] === 0x2f) {
    const v = b.readUInt32LE(21);
    return [(v & 0x3fff) + 1, ((v >>> 14) & 0x3fff) + 1];
  }
  if (kind === "VP8 " && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
  return null;
}

/**
 * { type, ext, width, height } read from the bytes themselves (never from the
 * name or Content-Type), or null when it isn't a JPEG, PNG or WebP picture of
 * a sensible size.
 */
export function pictureInfo(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  for (const [type, ext, read] of [["image/jpeg", "jpg", jpegSize], ["image/png", "png", pngSize], ["image/webp", "webp", webpSize]]) {
    const size = read(buf);
    if (!size) continue;
    const [width, height] = size;
    if (Math.min(width, height) < MIN_SIDE || Math.max(width, height) > MAX_SIDE || width * height > MAX_PIXELS) return null;
    return { type, ext, width, height };
  }
  return null;
}

/** Persian and Arabic digits as 0-9; letters, digits, - and _ kept. */
export function cleanRef(v) {
  return String(v ?? "")
    .replace(/[\u06F0-\u06F9\u0660-\u0669]/g, (c) => String(c.charCodeAt(0) & 0xf))
    .replace(/[^\w-]/g, "")
    .slice(0, 40);
}

/** What two spellings of one tracking number share; null when too short to tell anything. */
export function refKey(ref) {
  const k = cleanRef(ref).replace(/[-_]/g, "").toUpperCase().replace(/^0+/, "");
  return k.length >= 4 ? k : null;
}

/** A whole bank card number (16 digits that pass the check digit): never stored. */
export function looksLikeCard(v) {
  const d = cleanRef(v).replace(/[-_]/g, "");
  if (!/^[2-9]\d{15}$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < 16; i++) {
    let n = Number(d[i]);
    if (i % 2 === 0) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
    sum += n;
  }
  return sum % 10 === 0;
}

const FILE = /^r_[a-f0-9]{16}\.(jpg|png|webp)$/;

/** The picture files, readable by this process only. */
export class ReceiptFiles {
  constructor(dir) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  #path(name) {
    if (!FILE.test(name)) throw new Error("bad_file");
    return join(this.dir, name);
  }

  /** On disk for good before the order says it has a receipt. */
  save(name, data) {
    const path = this.#path(name);
    const tmp = `${path}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      let at = 0;
      while (at < data.length) at += writeSync(fd, data, at);
      fsyncSync(fd);
    } catch (e) {
      closeSync(fd);
      rmSync(tmp, { force: true });
      throw e;
    }
    closeSync(fd);
    renameSync(tmp, path);
  }

  read(name) {
    try {
      return readFileSync(this.#path(name));
    } catch {
      return null;
    }
  }

  remove(name) {
    rmSync(this.#path(name), { force: true });
  }

  /** Deletes files no row knows (left by a crash), once they are an hour old. */
  sweep(known, now = Date.now()) {
    let n = 0;
    for (const name of readdirSync(this.dir)) {
      if (known.has(name)) continue;
      const path = join(this.dir, name);
      try {
        if (now - statSync(path).mtimeMs < 3_600_000) continue;
        rmSync(path, { force: true });
        n++;
      } catch {
        // gone already
      }
    }
    return n;
  }
}
