// A file that is still being written, read by listeners at their own pace. A
// song being downloaded goes to disk as fast as it comes; a slow phone then
// costs one small piece of memory and not the rest of the song.
import { createWriteStream } from "node:fs";
import { open } from "node:fs/promises";

const PIECE = 64 * 1024;

/** Resolves when [res] can take more, or is gone. Leaves no listeners behind. */
export function drainOrClose(res) {
  return new Promise((resolve) => {
    if (res.destroyed) return resolve();
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      res.off("error", done);
      resolve();
    };
    res.on("drain", done);
    res.on("close", done);
    res.on("error", done);
  });
}

export class GrowingFile {
  constructor(path) {
    this.path = path;
    this.size = 0; // bytes on disk so far
    this.ended = false;
    this.ok = false;
    /** Set when the disk refused a write (full): nothing more is kept. */
    this.error = null;
    this.movedAt = Date.now(); // when something last came in, or could again
    this.wakes = new Set();
    this.opening = new Set();
    this.out = createWriteStream(path);
    this.closed = new Promise((resolve) => this.out.once("close", resolve));
    this.out.on("error", (e) => {
      this.error ??= e;
      this.#wake();
    });
  }

  #wake() {
    const all = [...this.wakes];
    this.wakes.clear();
    for (const w of all) w();
  }

  #change() {
    return new Promise((resolve) => this.wakes.add(resolve));
  }

  /** Takes everything [source] gives, no faster than the disk. */
  from(source) {
    source.on("data", (chunk) => {
      this.movedAt = Date.now();
      if (this.error) return;
      const more = this.out.write(chunk, (e) => {
        if (e) return;
        this.size += chunk.length;
        this.#wake();
      });
      if (!more && !source.destroyed) {
        source.pause();
        const go = () => {
          this.out.off("drain", go);
          this.out.off("close", go);
          this.movedAt = Date.now();
          source.resume();
        };
        this.out.on("drain", go);
        this.out.on("close", go);
      }
    });
  }

  /** Is the disk behind, so more may wait at the source? */
  get behind() {
    return !this.error && this.out.writableNeedDrain;
  }

  /** No more is coming; [ok]: it is the whole song. Resolves when the file is complete on disk. */
  async end(ok) {
    this.out.end();
    await this.closed;
    while (this.opening.size) await Promise.allSettled(this.opening); // the file may be renamed after this
    this.ok = ok && !this.error;
    this.ended = true;
    this.#wake();
    return this.ok;
  }

  /** Resolves true once there is something to send, false when it ended without. */
  async started() {
    while (!this.size && !this.ended && !this.error) await this.#change();
    return this.size > 0;
  }

  /**
   * Sends it to [res] from the start, on to the end of the download. A
   * download that broke off closes the connection, so the player doesn't take
   * the piece for the whole song. The file may be renamed or removed meanwhile.
   */
  async sendTo(res) {
    let fd = null;
    const gone = () => this.#wake();
    res.on("close", gone);
    try {
      const opening = open(this.path, "r");
      this.opening.add(opening);
      fd = await opening.finally(() => this.opening.delete(opening));
      let pos = 0;
      while (!res.destroyed) {
        if (pos < this.size) {
          const buf = Buffer.allocUnsafe(Math.min(PIECE, this.size - pos));
          const { bytesRead } = await fd.read(buf, 0, buf.length, pos);
          if (!bytesRead) throw new Error("file cut short");
          pos += bytesRead;
          if (!res.write(buf.subarray(0, bytesRead))) await drainOrClose(res);
        } else if (this.ended || this.error) {
          if (this.ok) res.end();
          else res.destroy();
          return this.ok;
        } else {
          await this.#change();
        }
      }
    } catch {
      res.destroy();
    } finally {
      res.off("close", gone);
      await fd?.close().catch(() => undefined);
    }
    return false;
  }
}
