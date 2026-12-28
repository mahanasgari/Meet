// Listeners' own songs (step 2: private). A signed-in listener uploads an
// audio file; home checks it is audio (ffprobe), makes huge lossless files
// smaller (AAC 256k), reads title/artist/album/cover, keeps the file in the
// private archive channel on Telegram, and the song plays on all of that
// listener's devices. Only the owner sees or plays it (publishing comes in
// step 3, with review). Same file twice: stored once.
//
// Own database (shares/uploads/uploads.db): not part of the catalog, so it
// doesn't sync to the mirrors. Covers in shares/uploads/art/<id>.jpg.
import { normSearch } from "./search_text.js";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "./child.js";
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const UPLOAD_LIMITS = {
  maxFileBytes: 60 * 1024 * 1024,
  maxSongs: 1000,
  maxBytes: 5 * 1024 ** 3,
  minSeconds: 10,
  maxSeconds: 2 * 3600,
};

// Kept as they are; anything else (flac, wav, alac, aiff...) becomes AAC 256k.
const KEEP_CODECS = new Set(["mp3", "aac", "opus", "vorbis"]);
// A listener's file is read only as an audio file: never as a playlist or
// list of other files (HLS, ffconcat...), which make ffmpeg open other paths
// or addresses from inside the server.
export const AUDIO_FORMATS = ["-format_whitelist", "mov,mp3,flac,ogg,wav,matroska,aac,asf,aiff,caf,w64,ape,wv,tta,amr,mpc,mpc8,dsf,au"];
const ID = /^up_[a-f0-9]{12}$/;

const clean = (s, max = 200) => {
  const t = String(s ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
  return t || null;
};

/** "Artist - Title.mp3" → {artist, title}; otherwise the name as the title. */
export function nameToTitle(filename) {
  const base = String(filename || "").replace(/^.*[\\/]/, "").replace(/\.[A-Za-z0-9]{1,5}$/, "").replace(/_/g, " ").trim();
  const dash = base.indexOf(" - ");
  if (dash > 0) return { artist: base.slice(0, dash).trim(), title: base.slice(dash + 3).trim() };
  return { artist: null, title: base || null };
}

function run(bin, args, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
    const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("error", (e) => {
      clearTimeout(t);
      reject(e);
    });
    p.on("close", (code) => {
      clearTimeout(t);
      code === 0 ? resolve(out) : reject(new Error(`${bin} exit ${code}: ${err.trim().split("\n").pop()}`));
    });
  });
}

const MAX_PENDING = 20;
const searchText = ({ title, artist, album }) => normSearch([title, artist, album].filter(Boolean).join(" "));

export class Uploads {
  /**
   * [dir]: shares/uploads. [store]: { uploadAudio(path, meta) → {msgId,size,mime}, delete(msgId) }
   * (the archive's Telegram store). [ffmpeg]/[ffprobe]: binaries.
   */
  constructor({ dir, store, ffmpeg = "ffmpeg", ffprobe = "ffprobe", limits = UPLOAD_LIMITS, now = Date.now, log = console }) {
    this.dir = dir;
    this.store = store;
    this.ffmpeg = ffmpeg;
    this.ffprobe = ffprobe;
    this.limits = limits;
    this.now = now;
    this.log = log;
    this.saving = new Map(); // owner -> songs being saved right now
    this.adding = new Map(); // "owner:sha256" -> the add() that is making this song
    mkdirSync(join(dir, "art"), { recursive: true });
    mkdirSync(join(dir, "tmp"), { recursive: true });
    this.db = new DatabaseSync(join(dir, "uploads.db"));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA journal_size_limit=16777216;
      CREATE TABLE IF NOT EXISTS uploads (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL,
        title TEXT NOT NULL, artist TEXT, album TEXT,
        duration_s REAL, size INTEGER NOT NULL, mime TEXT, codec TEXT, sha256 TEXT NOT NULL,
        tg_msg_id INTEGER NOT NULL, has_art INTEGER NOT NULL DEFAULT 0,
        visibility TEXT NOT NULL DEFAULT 'private', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS uploads_owner ON uploads(owner, created_at);
      CREATE INDEX IF NOT EXISTS uploads_sha ON uploads(sha256);`);
    // Step 3 (public): review fields, added to databases from step 2.
    const cols = new Set(this.db.prepare("PRAGMA table_info(uploads)").all().map((c) => c.name));
    for (const [c, type] of [["requested_at", "INTEGER"], ["reviewed_at", "INTEGER"], ["review_note", "TEXT"], ["matched_id", "TEXT"], ["owner_note", "TEXT"], ["search", "TEXT"]]) {
      if (!cols.has(c)) this.db.exec(`ALTER TABLE uploads ADD COLUMN ${c} ${type}`);
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS uploads_vis ON uploads(visibility, requested_at)");
    // Half-finished uploads from a restart.
    rmSync(join(dir, "tmp"), { recursive: true, force: true });
    mkdirSync(join(dir, "tmp"), { recursive: true });
  }

  static isId(id) {
    return ID.test(String(id || ""));
  }

  #row(r) {
    return r && {
      id: r.id,
      title: r.title,
      artist: r.artist,
      album: r.album,
      durationS: r.duration_s,
      size: r.size,
      mime: r.mime,
      hasArt: !!r.has_art,
      visibility: r.visibility,
      reviewNote: r.review_note ?? null,
      matchedId: r.matched_id ?? null,
      createdAt: r.created_at,
    };
  }

  /** What anyone sees of a published song (no owner, no file details). */
  #publicRow(r) {
    return { id: r.id, title: r.title, artist: r.artist, album: r.album, durationS: r.duration_s, hasArt: !!r.has_art, visibility: "public" };
  }

  /** The owner's songs (newest first) and how much of the limit they use. */
  list(owner, { maxSongs = this.limits.maxSongs } = {}) {
    const rows = this.db.prepare("SELECT * FROM uploads WHERE owner=? ORDER BY created_at DESC").all(owner);
    return { songs: rows.map((r) => this.#row(r)), used: this.usage(owner), limits: { songs: maxSongs, bytes: this.limits.maxBytes, fileBytes: this.limits.maxFileBytes } };
  }

  usage(owner) {
    const r = this.db.prepare("SELECT COUNT(*) n, COALESCE(SUM(size),0) b FROM uploads WHERE owner=?").get(owner);
    return { songs: r.n, bytes: r.b };
  }

  /** The stored row (internal: includes the owner and channel message). */
  get(id) {
    return this.db.prepare("SELECT * FROM uploads WHERE id=?").get(id) || null;
  }

  /** May [uid] play / see [id]? The owner always; anyone once it's public. */
  canPlay(id, uid) {
    const r = this.get(id);
    return Boolean(r && ((uid && r.owner === uid) || r.visibility === "public"));
  }

  /**
   * The owner asks for their song to be public: it waits for review
   * ("pending"). From private or after a refusal; [note] goes to the reviewer.
   */
  requestPublish(owner, id, { note } = {}) {
    const r = this.get(id);
    if (!r || r.owner !== owner) return { error: "not_found" };
    if (r.visibility === "public" || r.visibility === "pending") return { song: this.#row(r) };
    const waiting = this.db.prepare("SELECT COUNT(*) n FROM uploads WHERE owner=? AND visibility='pending'").get(owner).n;
    if (waiting >= MAX_PENDING) return { error: "too_many_pending" };
    this.db.prepare("UPDATE uploads SET visibility='pending', requested_at=?, owner_note=?, review_note=NULL, matched_id=NULL, updated_at=? WHERE id=?")
      .run(this.now(), clean(note)?.slice(0, 300) ?? null, this.now(), id);
    return { song: this.#row(this.get(id)) };
  }

  /** The owner takes it back: cancels the request, or unpublishes it. */
  makePrivate(owner, id) {
    const r = this.get(id);
    if (!r || r.owner !== owner) return null;
    this.db.prepare("UPDATE uploads SET visibility='private', requested_at=NULL, updated_at=? WHERE id=?").run(this.now(), id);
    return this.#row(this.get(id));
  }

  /** Published songs matching [q] (every word in title, artist or album). */
  searchPublic(q, limit = 10) {
    const words = normSearch(q).split(" ").filter((w) => w.length >= 2).slice(0, 6);
    if (!words.length) return [];
    const where = words.map(() => "search LIKE ?").join(" AND ");
    return this.db.prepare(`SELECT * FROM uploads WHERE visibility='public' AND ${where} ORDER BY reviewed_at DESC LIMIT ?`)
      .all(...words.map((w) => `%${w}%`), Math.min(Math.max(limit, 1), 50))
      .map((r) => this.#publicRow(r));
  }

  /** Public view of one published song (shared links, other listeners). */
  publicSong(id) {
    const r = this.get(id);
    return r && r.visibility === "public" ? this.#publicRow(r) : null;
  }

  /** Admin: waiting songs (oldest first), then the latest decisions. */
  reviewQueue({ recent = 30 } = {}) {
    const full = (r) => ({ ...this.#row(r), owner: r.owner, ownerNote: r.owner_note ?? null, requestedAt: r.requested_at, reviewedAt: r.reviewed_at, codec: r.codec, size: r.size });
    return {
      pending: this.db.prepare("SELECT * FROM uploads WHERE visibility='pending' ORDER BY requested_at LIMIT 200").all().map(full),
      recent: this.db.prepare("SELECT * FROM uploads WHERE reviewed_at IS NOT NULL ORDER BY reviewed_at DESC LIMIT ?").all(recent).map(full),
    };
  }

  /**
   * Admin decision on a song: "approve" (public, with any corrected
   * details), "reject" ([note] says why), or "exists" (already on MiniPlayer
   * as [matchedId]: stays private, the owner is pointed to that song).
   * Approving a public song again just saves new details.
   */
  review(id, { action, title, artist, album, note, matchedId } = {}) {
    const r = this.get(id);
    if (!r) return null;
    const t = this.now();
    const details = {
      title: title === undefined ? r.title : clean(title) || r.title,
      artist: artist === undefined ? r.artist : clean(artist),
      album: album === undefined ? r.album : clean(album),
    };
    if (action === "approve") {
      this.db.prepare("UPDATE uploads SET visibility='public', title=?, artist=?, album=?, search=?, review_note=?, matched_id=NULL, reviewed_at=?, updated_at=? WHERE id=?")
        .run(details.title, details.artist, details.album, searchText(details), clean(note) ?? null, t, t, id);
    } else if (action === "reject" || action === "exists") {
      const match = action === "exists" ? String(matchedId || "").trim().slice(0, 64) || null : null;
      if (action === "exists" && !match) return null;
      this.db.prepare("UPDATE uploads SET visibility='rejected', search=NULL, review_note=?, matched_id=?, reviewed_at=?, updated_at=? WHERE id=?")
        .run(clean(note) ?? (match ? "Already on MiniPlayer" : null), match, t, t, id);
    } else return null;
    return this.#row(this.get(id));
  }

  artPath(id) {
    return join(this.dir, "art", `${id}.jpg`);
  }

  /**
   * Takes one uploaded file from [stream] (the request), [length] bytes as
   * announced. [meta]: {filename, title, artist, album} from the app (wins
   * over the file's tags). Returns the song. Throws Error with .code:
   * [maxSongs]: their plan's number; songs already there stay when it is lower.
   * too_large, quota_songs, quota_bytes, not_audio, too_short, too_long, store_failed.
   */
  async add(owner, stream, { length = null, filename = "", title, artist, album, maxSongs = this.limits.maxSongs } = {}) {
    const fail = (code, status = 400) => Object.assign(new Error(code), { code, status });
    if (!owner) throw fail("no_user", 401);
    if (length != null && length > this.limits.maxFileBytes) throw fail("too_large", 413);
    const used = this.usage(owner);
    const full = used.songs >= maxSongs ? "quota_songs" : length != null && used.bytes + length > this.limits.maxBytes ? "quota_bytes" : null;
    // The song that took the last place may be this very file: an app whose
    // connection broke before the answer sends it again.
    if (full && !this.#addedLately(owner)) throw fail(full, 403);

    const tmp = join(this.dir, "tmp", randomBytes(8).toString("hex"));
    mkdirSync(tmp, { recursive: true });
    try {
      const src = join(tmp, "in");
      const sha = await this.#receive(stream, src, fail);
      const size0 = statSync(src).size;
      if (!size0) throw fail("empty");

      // This listener's same file is being stored right now: its song is the
      // answer. If that one fails, this one is stored instead.
      const key = `${owner}:${sha}`;
      while (this.adding.has(key)) {
        const id = await this.adding.get(key).then((r) => r.song.id, () => null);
        const row = id && this.get(id);
        if (row) return { song: this.#row(row), existed: true };
      }
      // The same file this listener already has: that song.
      const mine = this.db.prepare("SELECT * FROM uploads WHERE owner=? AND sha256=?").get(owner, sha);
      if (mine) return { song: this.#row(mine), existed: true };
      if (full) throw fail(full, 403);

      const making = this.#make({ owner, sha, src, tmp, used, fail, filename, title, artist, album, maxSongs }).finally(() => this.adding.delete(key));
      this.adding.set(key, making);
      return await making;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  /** A song of [owner] came in the last half hour. */
  #addedLately(owner) {
    return Boolean(this.db.prepare("SELECT 1 FROM uploads WHERE owner=? AND created_at>? LIMIT 1").get(owner, this.now() - 30 * 60_000));
  }

  /** Checks the received file [src], stores it and lists it as [owner]'s song. */
  async #make({ owner, sha, src, tmp, used, fail, filename, title, artist, album, maxSongs }) {
    let held = false;
    try {
      const probe = await this.#probe(src).catch(() => null);
      const audio = probe?.streams?.find((s) => s.codec_type === "audio");
      if (!audio) throw fail("not_audio", 415);
      const durationS = Number(probe.format?.duration) || 0;
      if (durationS < this.limits.minSeconds) throw fail("too_short");
      if (durationS > this.limits.maxSeconds) throw fail("too_long");
      const tags = Object.fromEntries(Object.entries(probe.format?.tags || {}).map(([k, v]) => [k.toLowerCase(), v]));
      const fromName = nameToTitle(filename);
      const song = {
        title: clean(title) || clean(tags.title) || fromName.title || "Untitled",
        artist: clean(artist) || clean(tags.artist) || clean(tags.album_artist) || fromName.artist,
        album: clean(album) || clean(tags.album),
      };

      const id = `up_${randomBytes(6).toString("hex")}`;
      // Uploads side by side all passed the check above: count again, with the
      // ones being saved now, and hold a place until this one is in the list.
      const saving = this.saving.get(owner) || 0;
      if (this.usage(owner).songs + saving >= maxSongs) throw fail("quota_songs", 403);
      this.saving.set(owner, saving + 1);
      held = true;
      let stored;
      let codec = audio.codec_name;
      let hasArt = false;
      const art = join(tmp, "art.jpg");
      if (probe.streams.some((s) => s.codec_type === "video")) {
        hasArt = await run(this.ffmpeg, ["-v", "error", "-y", ...AUDIO_FORMATS, "-i", src, "-an", "-frames:v", "1",
          "-vf", "scale=600:600:force_original_aspect_ratio=decrease", "-q:v", "3", art]).then(() => existsSync(art), () => false);
      }
      // Someone else uploaded this exact file: same channel copy, own row.
      // Nothing is waited for between this and the new row, so remove() sees
      // that the copy is still used.
      const other = this.db.prepare("SELECT * FROM uploads WHERE sha256=? LIMIT 1").get(sha);
      if (other) {
        stored = { msgId: other.tg_msg_id, size: other.size, mime: other.mime };
        codec = other.codec;
      } else {
        let file = src;
        let mime = null;
        if (!KEEP_CODECS.has(codec)) {
          file = join(tmp, "out.m4a");
          await run(this.ffmpeg, ["-v", "error", "-y", ...AUDIO_FORMATS, "-i", src, "-vn", "-map_metadata", "-1", "-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart", file], { timeoutMs: 600_000 });
          codec = "aac";
          mime = "audio/mp4";
        }
        if (used.bytes + statSync(file).size > this.limits.maxBytes) throw fail("quota_bytes", 403);
        try {
          stored = await this.store.uploadAudio(file, { title: song.title, artist: song.artist || "", durationS, caption: `upload ${id}`, ...(hasArt ? { thumbPath: art } : {}) });
        } catch (e) {
          this.log.error?.("[uploads] store:", e.message);
          throw fail("store_failed", 502);
        }
        if (mime) stored.mime = mime;
      }
      if (hasArt) renameSync(art, this.artPath(id));
      const t = this.now();
      this.db.prepare(`INSERT INTO uploads(id,owner,title,artist,album,duration_s,size,mime,codec,sha256,tg_msg_id,has_art,visibility,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'private',?,?)`).run(id, owner, song.title, song.artist, song.album, durationS, stored.size, stored.mime, codec, sha, stored.msgId, hasArt ? 1 : 0, t, t);
      return { song: this.#row(this.get(id)), existed: false };
    } finally {
      if (held) {
        const n = this.saving.get(owner) - 1;
        if (n > 0) this.saving.set(owner, n);
        else this.saving.delete(owner);
      }
    }
  }

  /** Edit the owner's song: {title, artist, album}. */
  edit(owner, id, { title, artist, album } = {}) {
    const r = this.get(id);
    if (!r || r.owner !== owner) return null;
    if (r.visibility === "public" || r.visibility === "pending") return { locked: true };
    const next = {
      title: title === undefined ? r.title : clean(title) || r.title,
      artist: artist === undefined ? r.artist : clean(artist),
      album: album === undefined ? r.album : clean(album),
    };
    this.db.prepare("UPDATE uploads SET title=?, artist=?, album=?, updated_at=? WHERE id=?").run(next.title, next.artist, next.album, this.now(), id);
    return this.#row(this.get(id));
  }

  /** Delete the owner's song (the channel copy too, when no one else has that file). */
  async remove(owner, id) {
    const r = this.get(id);
    if (!r || r.owner !== owner) return false;
    this.db.prepare("DELETE FROM uploads WHERE id=?").run(id);
    rmSync(this.artPath(id), { force: true });
    const still = this.db.prepare("SELECT 1 FROM uploads WHERE tg_msg_id=? LIMIT 1").get(r.tg_msg_id);
    if (!still) await Promise.resolve(this.store.delete?.(r.tg_msg_id)).catch((e) => this.log.error?.("[uploads] delete:", e.message));
    return true;
  }

  async #receive(stream, path, fail) {
    const hash = createHash("sha256");
    let size = 0;
    await new Promise((resolve, reject) => {
      const out = createWriteStream(path);
      let failed = false;
      stream.on("data", (chunk) => {
        size += chunk.length;
        if (size > this.limits.maxFileBytes && !failed) {
          failed = true;
          stream.destroy?.();
          out.destroy();
          reject(fail("too_large", 413));
          return;
        }
        hash.update(chunk);
        if (!out.write(chunk)) {
          stream.pause?.();
          out.once("drain", () => stream.resume?.());
        }
      });
      stream.on("end", () => !failed && out.end(resolve));
      stream.on("error", (e) => !failed && reject(e));
      out.on("error", (e) => !failed && reject(e));
    });
    return hash.digest("hex");
  }

  async #probe(path) {
    const out = await run(this.ffprobe, ["-v", "error", ...AUDIO_FORMATS, "-print_format", "json", "-show_format", "-show_streams", path], { timeoutMs: 30_000 });
    return JSON.parse(out);
  }

  close() {
    this.db.close();
  }

  /** The cover bytes, or null. */
  art(id) {
    try {
      return readFileSync(this.artPath(id));
    } catch {
      return null;
    }
  }
}
