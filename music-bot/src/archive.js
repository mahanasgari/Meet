// Song archive: every song someone plays is downloaded once (by whichever
// server the listener uses), uploaded to a private Telegram channel and
// recorded in the home server's catalog. Later plays — by anyone, on any
// server — come from the local disk cache or the channel instead of YouTube.
// A server YouTube is blocking hands its listeners to a healthy peer.
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { youtubeId as videoIdFromUrl } from "./blocked_songs.js";
import { wantedArchivedIds } from "./catalog_reads.js";
import { AHEAD, ASK, BACKGROUND, BusyError, PLAY, downloaders, spawn } from "./child.js";
import { DiskCache, parseRange, serveFile } from "./disk_cache.js";
import { GrowingFile, drainOrClose } from "./growing_file.js";
import { notCounted } from "./http_common.js";
import { memoryFreeMb, systemKills } from "./memory.js";

export { drainOrClose, videoIdFromUrl };

const ARCHIVE_FORMAT = "bestaudio[ext=m4a]/bestaudio";

/** Ends a write stream; true when everything reached the disk. */
async function endFile(file) {
  file.end();
  try {
    await once(file, "finish");
    return true;
  } catch {
    return false; // its error handler removed the piece
  }
}

const COOL_MS = 20 * 60_000;
// Songs fetched ahead at once per server, and how long a play waits for a
// download already running here before asking YouTube itself.
const WARM_MAX = 4;
// Fetching ahead stops when the disk gets this low (plays still work).
const WARM_MIN_FREE = 2 * 1024 ** 3;
const WAIT_INFLIGHT_MS = 45_000;
// How long a play waits for a free downloader here before a peer is asked.
const SLOT_WAIT_MS = 8_000;
// The first bytes a peer needs for a song it has to download itself.
const PEER_ANSWER_MS = 30_000;
// ... and in all, before it is told to try again; a song fetched ahead waits longer.
const PLAY_WAIT_MS = 30_000;
const AHEAD_WAIT_MS = 60_000;
// Peers without a place are asked again after this.
const ASK_AGAIN_MS = 1_500;
// With so many listeners in line here, a peer's listener is sent on at once.
const PEER_LINE = 2;
// A server YouTube refuses tries a song itself only this often (and only when its peers can't).
const TRY_MS = 60_000;
/** When a play that finds everything busy is told so. */
const until = (req) => req.mpUntil ?? Date.now() + PLAY_WAIT_MS;
/** The first words of an answer that isn't a song. */
const sayingOf = async (r) => {
  try {
    return (await r.text()).slice(0, 2000);
  } catch {
    return "";
  }
};
// Channel songs still being kept on disk after their listener left, at once.
const MAX_LEFT_FILLS = 3;
// A listener who starts this far into a song had its first piece already
// (fetched early): the song is still kept whole for the next time.
const NEAR_START = 1024 * 1024;
// "Early" requests (X-MP-Early): the first piece of a song that may be played
// soon. Never a download, this much at most, and only when nothing else waits.
const EARLY_BYTES = 512 * 1024;
const EARLY_MAX = 2;
const EARLY_WAIT_MS = 1_500;
const EARLY_MIN_FREE_MB = 60;
// HTTP 403 again and again: background downloads rest here, longer each time.
const FORBIDDEN_RE = /HTTP Error 403|403:? Forbidden/i;
const FORBIDDEN_MAX = 3;
const FORBIDDEN_REST_MS = 10 * 60_000;
const FORBIDDEN_REST_MAX_MS = 2 * 3600_000;
// A song no server could get: the same quick answer for this long.
const NOWHERE_MS = 60 * 60_000;
const NOWHERE_SHORT_MS = 30_000;
const NOWHERE_MAX = 5_000;
// A download that sends nothing for this long is stuck (an ffmpeg yt-dlp
// started can hang on YouTube's connection for hours).
const STALL_MS = 2 * 60_000;
const MAX_REFUSED_PER_HOUR = 60;
// How often background downloads are considered (each tick starts at most one per spacing).
const JOB_TICK_MS = 5_000;
// After yt-dlp exits, how long a leftover child may keep its output open.
const EXIT_GRACE_MS = 5_000;
const BLOCKED_RE = /confirm you.?re not a bot|sign in to confirm|HTTP Error 429|too many requests/i;
// Gone for good. A bare "Video unavailable" is NOT here: YouTube also says
// that to a server it distrusts (verified: such songs download fine from
// another server), so that case is retried elsewhere instead.
// Age-restricted songs need a signed-in YouTube account, so retrying on
// another server never helps either.
const UNAVAILABLE_RE = /private video|has been removed|account associated with this video has been terminated|copyright claim|members-only|no longer available because|confirm your age|age-restricted|inappropriate for some users/i;
// Not retried on THIS server for 30 days once yt-dlp said so (about 540 failed
// runs a day asked YouTube again and again). Only this server skips: others
// still try, because YouTube also says "Video unavailable" to a server it
// distrusts. "Sign in to confirm you're not a bot" is never in here (BLOCKED_RE),
// nor "Requested format is not available": yt-dlp says that too when a program
// it needs has failed here.
export const PERMANENT_RE = /video unavailable|this video is not available/i;
/** Does yt-dlp's [error] say the song itself can't be had (not: try again)? */
export const isGone = (error) => !BLOCKED_RE.test(error) && (PERMANENT_RE.test(error) || UNAVAILABLE_RE.test(error));
/** Did YouTube say what is wrong (not: a program failed here)? */
export const isClear = (error) => [BLOCKED_RE, PERMANENT_RE, UNAVAILABLE_RE, SERVER_REFUSED_RE, FORBIDDEN_RE].some((re) => re.test(error));
export const DEAD_MS = 30 * 864e5;
// Songs remembered by an earlier version, which took unclear answers too: they
// count for a day, then the song is asked for again. So many an hour, for
// listeners and for work nobody waits for.
const OLD_DEAD_MS = 864e5;
const OLD_LOOKS = 60;
const OLD_LOOKS_BACKGROUND = 10;
const DEAD_MAX = 100_000;
const SERVER_REFUSED_RE = /video unavailable|this video is unavailable|not available in your country|uploader has not made this video available/i;

/**
 * Where a song comes from, for mapping videos to official tracks later:
 * "ytm_track" — an official audio release (YouTube Music "Topic" channel /
 * "Provided to YouTube by"), "ytm_video" — a video YouTube Music knows as a
 * song (has artist/track/album data), "youtube" — a plain upload.
 */
export function sourceKind(j) {
  const ch = String(j?.channel || j?.uploader || "");
  const desc = String(j?.description || "");
  if (/\s-\sTopic$/i.test(ch) || /^Provided to YouTube by /i.test(desc) || /Auto-generated by YouTube\.?\s*$/i.test(desc)) {
    return "ytm_track";
  }
  if (j?.track || j?.album || (Array.isArray(j?.artists) && j.artists.length)) return "ytm_video";
  return "youtube";
}

export const KIND_LABEL = { ytm_track: "YouTube Music (track)", ytm_video: "YouTube Music (video)", youtube: "YouTube" };

const CODEC_NAME = [
  [/^mp4a\.40\.(2|02)$/i, "AAC"],
  [/^mp4a\.40\.5$/i, "HE-AAC"],
  [/^mp4a/i, "AAC"],
  [/^opus$/i, "Opus"],
  [/^vorbis$/i, "Vorbis"],
  [/^mp3$/i, "MP3"],
  [/^flac$/i, "FLAC"],
];

/** Audio quality of the stored file: {codec, bitrateKbps, sampleRate, channels, formatId, container, label}. */
export function audioQuality(j) {
  const raw = String(j?.acodec || "");
  const codec = (CODEC_NAME.find(([re]) => re.test(raw)) || [null, raw || "?"])[1];
  const kbps = Number(j?.abr) || (j?.filesize && j?.duration ? (j.filesize * 8) / j.duration / 1000 : null);
  const rate = Number(j?.asr) || null;
  const ch = Number(j?.audio_channels) || null;
  const parts = [`${codec}${kbps ? ` ${Math.round(kbps)} kbps` : ""}`];
  if (rate) parts.push(`${rate % 1000 ? (rate / 1000).toFixed(1) : rate / 1000} kHz`);
  if (ch) parts.push(ch === 1 ? "mono" : ch === 2 ? "stereo" : `${ch} ch`);
  if (j?.ext) parts.push(j.ext);
  return {
    codec,
    codecRaw: raw || null,
    bitrateKbps: kbps ? Math.round(kbps * 10) / 10 : null,
    sampleRate: rate,
    channels: ch,
    formatId: j?.format_id ? String(j.format_id) : null,
    container: j?.ext || null,
    label: parts.join(" · "),
  };
}

/** Telegram caption for an archived song (≤1024 chars). */
export function songCaption(id, info) {
  const lines = [`🎵 ${info.title || id}`];
  if (info.artist) lines.push(`👤 ${(info.artists && info.artists.length ? info.artists.join(", ") : info.artist).slice(0, 200)}`);
  const album = [info.album, info.year].filter(Boolean).join(" · ");
  if (album) lines.push(`💿 ${album}`);
  if (info.quality?.label) lines.push(`🎧 ${info.quality.label}`);
  if (info.sourceKind) lines.push(`📺 ${KIND_LABEL[info.sourceKind] || info.sourceKind}`);
  lines.push(`youtu.be/${id}`);
  return lines.join("\n").slice(0, 1024);
}

/** The fields worth keeping from yt-dlp's info JSON (catalog + future recommendations). */
export function songInfoFromYtdlp(j) {
  if (!j || typeof j !== "object") return {};
  const clean = (s) => (typeof s === "string" ? s.replace(/\s+-\s+Topic$/i, "").trim() : undefined);
  const artists = Array.isArray(j.artists) && j.artists.length ? j.artists : j.artist ? String(j.artist).split(/,\s*/) : [];
  const artist = artists[0] || clean(j.creator) || clean(j.channel) || clean(j.uploader);
  const year = j.release_year || (j.upload_date ? Number(String(j.upload_date).slice(0, 4)) : undefined);
  return {
    title: j.track || j.title,
    artist,
    artists: artists.length ? artists : artist ? [artist] : [],
    album: j.album,
    year: Number.isFinite(year) ? year : undefined,
    durationS: j.duration,
    isrc: j.isrc,
    ytChannelId: j.channel_id,
    ytChannel: clean(j.channel || j.uploader),
    thumbUrl: j.thumbnail,
    tags: Array.isArray(j.tags) ? j.tags.slice(0, 40) : [],
    categories: Array.isArray(j.categories) ? j.categories : [],
    codec: j.acodec,
    bitrateKbps: j.abr,
    sourceKind: sourceKind(j),
    quality: audioQuality(j),
    meta: {
      videoTitle: j.title,
      ext: j.ext,
      formatId: j.format_id,
      uploadDate: j.upload_date,
      views: j.view_count,
      likes: j.like_count,
      description: typeof j.description === "string" ? j.description.slice(0, 600) : undefined,
    },
  };
}

/** Talks to the catalog: directly on the home server, over HTTP elsewhere. */
export class HomeLink {
  /**
   * [catalog]: this is home. [replica]: this server's own copy of home's
   * catalog (kept in step by catalog_sync): reads come from it first and
   * still work when home is down; writes go to home.
   */
  constructor({ catalog = null, replica = null, homeUrl = "", token = "", peers = () => [] }) {
    this.catalog = catalog;
    this.replica = catalog ? null : replica;
    this.homeUrl = homeUrl.replace(/\/+$/, "");
    this.token = token;
    this.localPeers = peers;
  }

  async post(path, body, timeoutMs = 5000) {
    const r = await fetch(`${this.homeUrl}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) throw new Error(`home ${path}: HTTP ${r.status}`);
    return r.json();
  }

  /** Songs stored after [since], for the mirror's own index (see Archive.syncStored). */
  async storedSince(since) {
    if (this.catalog) return this.catalog.storedSince(since);
    return (await this.post("/archive/stored-since", { since }, 30000)).songs || [];
  }

  async lookup(id) {
    if (this.catalog) return this.catalog.lookup(id);
    const local = this.#replicaRead((r) => r.lookup(id));
    if (local?.status === "stored") return local;
    try {
      return (await this.post("/archive/lookup", { id }, 4000)).song || null;
    } catch (e) {
      if (this.replica) return local; // home down: what this copy knows
      throw e;
    }
  }
  async claim(id, server) {
    if (this.catalog) return this.catalog.claim(id, server);
    const local = this.#replicaRead((r) => r.lookup(id));
    if (local?.status === "stored" && local.msgId) return { action: "stored", song: local };
    try {
      return await this.post("/archive/claim", { id, server }, 4000);
    } catch {
      // Home's disk can hang ~30 s. Waiting beats falling through to YouTube,
      // which often fails here for a song the channel already has.
      try {
        return await this.post("/archive/claim", { id, server }, this.replica ? 8000 : 15000);
      } catch (e) {
        // Home is down: this server gets the song itself.
        if (this.replica) return { action: "download" };
        throw e;
      }
    }
  }

  /** [fn](replica) or null when there's no copy (or it fails). */
  #replicaRead(fn) {
    if (!this.replica) return null;
    try {
      return fn(this.replica);
    } catch {
      return null;
    }
  }
  /** An archived copy of the same song (Catalog.standInFor), or null. */
  standIn(id) {
    if (this.catalog) return this.catalog.standInFor(id);
    return this.#replicaRead((r) => r.standInFor(id));
  }
  /** A stored song as this server's own copy of the catalog knows it, or null. */
  storedHere(id) {
    const song = this.#replicaRead((r) => r.lookup(id));
    return song?.status === "stored" && song.msgId ? song : null;
  }
  async stored(id, info) {
    if (this.catalog) return this.catalog.stored(id, info);
    return this.#write("/archive/stored", { id, info }, 15000, (r) => r.stored(id, info));
  }
  async failed(id, server, error, flags) {
    if (this.catalog) return this.catalog.failed(id, server, error, flags);
    return this.#write("/archive/failed", { id, server, error, flags }, 5000, (r) => r.failed(id, server, error, flags));
  }

  /**
   * A change for home's catalog. Home down: it goes into this server's own
   * copy instead, and reaches home (and everyone) through the sync.
   */
  async #write(path, body, timeoutMs, local) {
    try {
      return await this.post(path, body, timeoutMs);
    } catch (e) {
      if (!this.replica) throw e;
      return local(this.replica);
    }
  }
  async nextJobs(server, limit, { urgentOnly = false } = {}) {
    if (this.catalog) return this.catalog.nextJobs(server, limit, Date.now(), { urgentOnly });
    return (await this.post("/archive/jobs", { server, limit, ...(urgentOnly ? { urgentOnly } : {}) })).ids || [];
  }
  /** Queue songs listeners are likely to play next (fire and forget). Async:
   * a busy catalog becomes a rejection the callers catch, not a crash. */
  async enqueue(ids, reason) {
    if (!ids.length) return Promise.resolve(0);
    if (this.catalog) return Promise.resolve(this.catalog.enqueue(ids, reason));
    return this.post("/archive/enqueue", { ids, reason }).then((r) => r.queued || 0);
  }
  async plays(events) {
    if (this.catalog) return this.catalog.recordPlays(events);
    return this.#write("/archive/plays", { events }, 10000, (r) => r.recordPlays(events));
  }
  async archivedIds(ids) {
    if (this.catalog) return this.catalog.archivedIds(ids);
    const local = this.#replicaRead((r) => r.archivedIds(ids));
    if (local) return local;
    return (await this.post("/archive/archived", { ids }, 5000)).ids || [];
  }
  // Music videos: same pattern as songs, kept in the catalog's videos table.
  async videoLookup(id) {
    if (this.catalog) return this.catalog.videoLookup(id);
    const local = this.#replicaRead((r) => r.videoLookup(id));
    if (local?.status === "stored") return local;
    try {
      return (await this.post("/archive/video-lookup", { id }, 4000)).video || null;
    } catch (e) {
      if (this.replica) return local;
      throw e;
    }
  }
  /** {srcId} — the video to play for [id] (an audio track's official video, or itself); srcId null = none. */
  async videoMap(id) {
    if (this.resolveVideo) return this.resolveVideo(id);
    try {
      return await this.post("/archive/video-map", { id }, 15000);
    } catch (e) {
      if (!this.replica) throw e;
      // Home down: the match this copy knows (a new match waits for home).
      const song = this.#replicaRead((r) => r.lookup(id));
      if (!song || song.sourceKind !== "ytm_track") return { srcId: id };
      return { srcId: this.#replicaRead((r) => r.videoMapGet(id))?.srcId || null };
    }
  }
  async videoClaim(id, server) {
    if (this.catalog) return this.catalog.videoClaim(id, server);
    const local = this.#replicaRead((r) => r.videoLookup(id));
    if (local?.status === "stored" && local.msgId) return { action: "stored", video: local };
    try {
      return await this.post("/archive/video-claim", { id, server }, 4000);
    } catch (e) {
      if (this.replica) return { action: "download" };
      throw e;
    }
  }
  async videoStored(id, info) {
    if (this.catalog) return this.catalog.videoStored(id, info);
    return this.#write("/archive/video-stored", { id, info }, 15000, (r) => r.videoStored(id, info));
  }
  async videoFailed(id, server, error, flags) {
    if (this.catalog) return this.catalog.videoFailed(id, server, error, flags);
    return this.#write("/archive/video-failed", { id, server, error, flags }, 5000, (r) => r.videoFailed(id, server, error, flags));
  }
  // Shared lyrics, kept in the home catalog.
  async lyricsGet(id) {
    if (this.catalog) return this.catalog.lyricsGet(id);
    const local = this.#replicaRead((r) => r.lyricsGet(id));
    if (local) return local;
    try {
      return (await this.post("/archive/lyrics-get", { id }, 4000)).entry || null;
    } catch (e) {
      if (this.replica) return null;
      throw e;
    }
  }
  // Only home changes them (it counts who agrees: lyric_votes.js), so the
  // listener's account id [uid] goes along. Home down: nothing changes; the
  // listener's own device keeps what they chose.
  async lyricsPut(id, lyrics, { picked = false, uid = null } = {}) {
    if (this.catalog) return this.catalog.lyricsPut(id, lyrics, { picked, uid });
    return (await this.post("/archive/lyrics-put", { id, lyrics, picked, uid }, 8000)).stored === true;
  }
  async lyricsReject(id, lyrics = null, uid = null) {
    if (this.catalog) return this.catalog.lyricsReject(id, lyrics, uid);
    return (await this.post("/archive/lyrics-reject", { id, lyrics, uid }, 8000)).removed === true;
  }
  // Lyric timing fixes (lyric_timing.js): sent to home, a listener's own read from the copy.
  async timingSubmit(fix) {
    if (this.catalog) return this.catalog.timing.submit(fix);
    const r = await this.post("/archive/timing-submit", fix, 8000);
    if (r.error) throw new Error(r.error);
    return r;
  }
  async timingMine(id, uid) {
    if (this.catalog) return this.catalog.timing.mine(id, uid);
    const local = this.#replicaRead((r) => r.timing.mine(id, uid));
    if (local !== undefined && local !== null) return local;
    if (this.replica) return null; // the copy has the table: nothing of theirs
    try {
      return (await this.post("/archive/timing-mine", { id, uid }, 3000)).mine || null;
    } catch {
      return null;
    }
  }
  async peers() {
    if (this.catalog) return this.localPeers();
    return (await this.post("/archive/peers", {}, 5000)).peers || [];
  }
}

export class Archive {
  /**
   * @param {object} o
   * @param {string} o.serverId      this server's id (matches the monitor's ids)
   * @param {HomeLink} o.home
   * @param {import("./tg_store.js").TgStore} o.tg
   * @param {import("./bale_store.js").BaleStore} [o.bale] optional secondary store
   * @param {import("./disk_cache.js").DiskCache} o.cache
   * @param {string} o.dir           upload queue folder
   * @param {string} o.token         master token (for peer hops)
   * @param {string} o.ytdlpBin
   * @param {() => string[]} o.ytdlpArgs  network/cookie args shared with playback
   * @param {number} [o.jobsPerHour] background downloads per hour on this server
   * @param {number} [o.parallel]    background downloads at once (default 1)
   */
  constructor(o) {
    Object.assign(this, o);
    this.jobsPerHour ??= 50;
    this.parallel = Math.max(1, Math.min(Number(this.parallel) || 1, 4));
    this.jobActive = 0;
    this.refusedIds = new Set();
    this.deadFile = o.dir ? join(o.dir, "unavailable-ids.json") : null;
    /** @type {Map<string, number>} video id -> when yt-dlp last said it is unavailable */
    this.dead = new Map();
    /** Those of [dead] an earlier version wrote down. */
    this.oldDead = new Set();
    this.oldLooks = [];
    try {
      for (const [id, at, clear] of JSON.parse(readFileSync(this.deadFile, "utf8"))) {
        this.dead.set(id, Math.min(at, Date.now()));
        if (!clear) this.oldDead.add(id);
      }
    } catch {
      // none yet
    }
    this.jobRuns = new Set();
    this.stallMs ??= STALL_MS;
    this.exitGraceMs ??= EXIT_GRACE_MS;
    this.systemEnded = new Map(); // song -> times the system ended its download
    this.queueDir = join(o.dir, "uploads");
    mkdirSync(this.queueDir, { recursive: true });
    this.coolUntil = 0;
    this.events = [];
    this.inflight = new Set(); // video ids downloading here
    /** @type {Map<string, Promise<boolean>>} finishes when a download here ends */
    this.pending = new Map();
    this.warming = new Set(); // ids being fetched ahead of a play
    this.knownArchived = new Set(); // ids the catalog said are stored
    // Mirrors: every stored song's channel message, synced from home, so a
    // song starts without a round trip to home (a home freeze no longer
    // delays it). video id -> { msgId, size }
    this.stored = new Map();
    this.storedAt = 0;
    this.storedFile = join(o.dir, "stored-index.json");
    this.slots ??= downloaders;
    this.systemKills ??= systemKills;
    /** @type {Map<string, {slot: object, file: GrowingFile | null}>} downloads here, by video id */
    this.works = new Map();
    this.starting = 0; // plays that have not sent their first byte yet
    this.early = 0;
    this.leftFills = 0;
    this.forbidden = 0; // HTTP 403s in a row
    this.restUntil = 0; // background downloads rest until then
    /** @type {Map<string, {until: number, error: string}>} songs no server could get */
    this.nowhere = new Map();
    this.jobTimes = [];
    this.peerCache = { at: 0, list: [] };
    this.counters = { disk: 0, telegram: 0, youtube: 0, peer: 0, downloads: 0, uploads: 0, uploadErrors: 0, blocked: 0, bale: 0 };
    this.log = o.log || console;
  }

  start() {
    this.tg.connect().catch((e) => this.log.error("[archive] telegram connect:", e.message));
    this.bale?.connect().catch((e) => this.log.error("[archive] bale connect:", e.message));
    // A mirror with its own copy of the catalog reads it there (newer than
    // this list, and hundreds of thousands of entries less in memory).
    if (!this.home.catalog && !this.home.replica) {
      this.loadStored();
      void this.syncStored();
      setInterval(() => void this.syncStored(), 5 * 60_000).unref();
    }
    setInterval(() => void this.flushPlays(), 30_000).unref();
    setInterval(() => void this.uploadTick(), 5_000).unref();
    setInterval(() => void this.jobTick(), JOB_TICK_MS).unref();
  }

  cooling() {
    return Date.now() < this.coolUntil;
  }

  /** YouTube refuses download after download here: no new ones nobody waits for. */
  resting(now = Date.now()) {
    return now < this.restUntil;
  }

  #noteForbidden(now = Date.now()) {
    if (this.resting(now)) return;
    if (++this.forbidden < FORBIDDEN_MAX) return;
    const rest = Math.min(FORBIDDEN_REST_MAX_MS, FORBIDDEN_REST_MS * 2 ** (this.forbidden - FORBIDDEN_MAX));
    this.restUntil = now + rest;
    this.log.error(`[archive] ${this.forbidden} downloads in a row refused (403); background downloads rest for ${Math.round(rest / 60_000)} min`);
  }

  /** No server could get [id]: for a while its plays get the same answer at once ([lasting]: longer). */
  noteNowhere(id, error, lasting = false, now = Date.now()) {
    if (!id) return;
    this.nowhere.delete(id);
    if (this.nowhere.size >= NOWHERE_MAX) this.nowhere.delete(this.nowhere.keys().next().value);
    this.nowhere.set(id, { until: now + (lasting ? NOWHERE_MS : NOWHERE_SHORT_MS), error: String(error).slice(0, 200), lasting });
  }

  #nowhereNow(id, now = Date.now()) {
    const n = this.nowhere.get(id);
    if (!n) return null;
    if (n.until > now) return n;
    this.nowhere.delete(id);
    return null;
  }

  loadStored() {
    try {
      const d = JSON.parse(readFileSync(this.storedFile, "utf8"));
      for (const [id, msgId, size, chan] of d.songs || []) this.stored.set(id, chan ? { msgId, size, chan } : { msgId, size });
      this.storedAt = Number(d.at) || 0;
    } catch {
      // first start: filled by the first sync
    }
  }

  /** Pulls songs stored since the last sync from home (pages of 5000). */
  async syncStored() {
    if (this.syncing) return;
    this.syncing = true;
    try {
      let added = 0;
      for (let page = 0; page < 100; page++) {
        const songs = await this.home.storedSince(this.storedAt);
        for (const s of songs) {
          this.stored.set(s.id, s.chan ? { msgId: s.msgId, size: s.size, chan: s.chan } : { msgId: s.msgId, size: s.size });
          if (s.at > this.storedAt) this.storedAt = s.at;
        }
        added += songs.length;
        if (songs.length < 5000) break;
      }
      if (added) {
        const tmp = `${this.storedFile}.tmp`;
        writeFileSync(tmp, JSON.stringify({ at: this.storedAt, songs: [...this.stored].map(([id, s]) => (s.chan ? [id, s.msgId, s.size, s.chan] : [id, s.msgId, s.size])) }));
        renameSync(tmp, this.storedFile);
        this.log.log(`[archive] stored index: ${this.stored.size} songs (+${added})`);
      }
    } catch (e) {
      this.log.error("[archive] stored index sync:", e.message);
    } finally {
      this.syncing = false;
    }
  }

  play(id, source, req) {
    this.counters[source] = (this.counters[source] || 0) + 1;
    if (notCounted(req)) return;
    const ctx = String(req?.headers?.["x-mp-context"] || "");
    this.events.push({
      videoId: id,
      at: Date.now(),
      server: this.serverId,
      source,
      uid: req?.mpUser || null,
      ctx: /^[a-z_]{1,20}$/.test(ctx) ? ctx : null,
    });
    if (this.events.length > 5000) this.events.splice(0, this.events.length - 5000);
  }

  async flushPlays() {
    if (!this.events.length) return;
    const batch = this.events.splice(0, 500);
    try {
      await this.home.plays(batch);
    } catch {
      this.events.unshift(...batch); // try again next time
    }
  }

  /**
   * Handles /audio for a YouTube URL. Returns false when the caller should
   * stream from YouTube the old way (not YouTube, home unreachable, or another
   * server is already archiving this song).
   */
  async handleAudio(req, res, pageUrl, quality) {
    const id = videoIdFromUrl(pageUrl);
    if (!id) return false;
    if (req.headers["x-mp-early"] === "1") {
      await this.serveEarly(req, res, id);
      return true;
    }
    this.starting++;
    let counted = true;
    const begun = () => {
      if (counted) this.starting--;
      counted = false;
    };
    res.once?.("close", begun);
    const writeHead = res.writeHead;
    if (writeHead) {
      res.writeHead = function (...args) {
        begun();
        return writeHead.apply(this, args);
      };
    }
    try {
      return await this.#playAudio(req, res, id, pageUrl, quality);
    } finally {
      // Still on its way (a download started for it): begun() at its first byte.
      if (!this.works.has(id)) begun();
    }
  }

  /**
   * The first piece of a song that may be played soon (X-MP-Early: 1): from
   * disk or the channel, 512 KB at most, always 206. It never starts a
   * download, isn't counted as a play, and waits behind plays: 404 when the
   * song isn't here, 429 when the server has better things to do.
   */
  async serveEarly(req, res, id) {
    res.setHeader("X-MP-Early", "1");
    const answer = (status, error) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...(status === 429 ? { "Retry-After": "5" } : {}) });
      res.end(JSON.stringify({ error }));
    };
    const asked = parseRange(req.headers.range, Number.MAX_SAFE_INTEGER);
    const start = asked && asked !== "unsatisfiable" ? asked.start : 0;
    const end = Math.min(asked && asked !== "unsatisfiable" ? asked.end : Infinity, start + EARLY_BYTES - 1);
    if (start > NEAR_START) return answer(416, "early_only");
    const early = { headers: { range: `bytes=${start}-${end}` }, method: req.method, on: (...a) => req.on(...a) };
    if (this.cache.has(id)) {
      this.counters.early = (this.counters.early || 0) + 1;
      return serveFile(early, res, this.cache.path(id), { mime: DiskCache.mimeOf(this.cache.path(id)), extraHeaders: { "X-MP-Source": `disk:${this.serverId}` } });
    }
    const song = this.stored.get(id) || this.home.storedHere?.(id) || (this.home.catalog ? this.home.catalog.lookup(id) : null);
    if (!song?.msgId || (song.status && song.status !== "stored")) return answer(404, "not_ready");
    if (this.early >= EARLY_MAX) return answer(429, "busy");
    this.early++;
    try {
      for (let t = Date.now(); this.#busy(); ) {
        if (Date.now() - t > EARLY_WAIT_MS || res.destroyed) return answer(429, "busy");
        await new Promise((r) => setTimeout(r, 50));
      }
      this.counters.early = (this.counters.early || 0) + 1;
      if (!(await this.serveFromTelegram(early, res, id, song, { noCache: true }))) answer(404, "not_ready");
    } finally {
      this.early--;
    }
  }

  /** Is a listener waiting for something, or memory short? */
  #busy() {
    return this.starting > 0 || !this.slots.hasRoom(AHEAD) || (this.freeMemoryMb ?? memoryFreeMb)() < EARLY_MIN_FREE_MB;
  }

  async #playAudio(req, res, id, pageUrl, quality) {
    const hop = req.headers["x-mp-hop"] === "1";
    req.mpUntil = Date.now() + (this.answerMs ?? PLAY_WAIT_MS);

    const fromDisk = () => {
      this.cache.touch(id);
      serveFile(req, res, this.cache.path(id), { mime: DiskCache.mimeOf(this.cache.path(id)), extraHeaders: { "X-MP-Source": `disk:${this.serverId}` } });
      this.play(id, "disk", req);
      return true;
    };
    if (this.cache.has(id)) return fromDisk();
    // Already downloading here (fetched ahead, or another listener): wait
    // for that rather than asking YouTube a second time.
    const running = this.pending.get(id);
    if (running) {
      const work = this.works.get(id);
      work?.slot.raise(PLAY); // fetched ahead until now; somebody waits for it now
      if (work) {
        // It has no place yet: as for a new download, a peer may have one, and
        // the listener isn't left waiting for good.
        const where = await this.#placeOrPeer(req, res, pageUrl, quality, work);
        if (where === "busy") this.#sayBusy(res);
        if (where !== "here") return true;
        // From the start: along with the download. (A player that asks for a
        // range needs the finished file.)
        if (!req.headers.range && (await this.#follow(req, res, id, work))) return true;
      }
      await Promise.race([running, new Promise((r) => setTimeout(r, WAIT_INFLIGHT_MS).unref())]);
      if (this.cache.has(id)) return fromDisk();
    }

    // Known stored (mirror's own index): straight from the channel, no call
    // to home. If the channel copy fails, the usual path below takes over.
    const known = this.stored.get(id) || this.home.storedHere?.(id);
    if (known?.msgId && (await this.serveFromTelegram(req, res, id, known))) {
      this.play(id, "telegram", req);
      return true;
    }

    // Blocked here: archived songs still come from the channel; anything
    // else goes to a healthy server (which archives it too).
    if (this.cooling() && !hop) {
      const song = await this.home.lookup(id).catch(() => null);
      if (song?.status === "stored" && song.msgId && (await this.serveFromTelegram(req, res, id, song))) {
        this.play(id, "telegram", req);
        return true;
      }
      if (await this.#askPeers(req, res, pageUrl, quality)) return true;
    }

    // Another server's listener, and no place for a new song: said without
    // claiming it (there would be nothing but giving it back). What home knows
    // about it is still answered below.
    const no = hop ? this.#notHere(req, hop) : 0;
    if (no) {
      const song = await this.home.lookup(id).catch(() => null);
      if (song?.status !== "stored" && song?.status !== "unavailable") {
        this.#sayBusy(res, no);
        return true;
      }
    }

    let c = null;
    try {
      c = await this.home.claim(id, this.serverId);
    } catch (e) {
      this.log.error("[archive] claim:", e.message);
    }
    // Taken down (this server's own list hadn't heard yet).
    if (c?.action === "blocked") {
      res.writeHead(451, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ error: "unavailable" }));
      return true;
    }
    // YouTube won't give this one (18+, removed): home found another archived
    // copy of the same song (Catalog.standInFor), so that plays instead.
    if (c?.action === "unavailable" && c.standIn?.msgId && c.standIn.videoId) {
      res.setHeader("X-MP-Stand-In", c.standIn.videoId);
      if (await this.serveFromTelegram(req, res, c.standIn.videoId, c.standIn)) {
        this.play(c.standIn.videoId, "telegram", req);
        return true;
      }
    }
    if (c?.action === "stored" && c.song?.msgId) {
      if (await this.serveFromTelegram(req, res, id, c.song)) {
        this.play(id, "telegram", req);
        return true;
      }
    }
    // Nobody had it a moment ago: the same answer, without asking everyone again.
    const nowhere = c?.action === "download" || c?.action === "unavailable" ? this.#nowhereNow(id) : null;
    if (nowhere && !hop && !req.headers["x-yt-cookie"] && !req.headers["x-yt-cookie-b64"]) {
      if (c.action === "download") void this.#reportFailed(id, nowhere.error, { later: true });
      if (nowhere.lasting && (await this.#playStandIn(req, res, id))) return true;
      this.#sayFailed(res, nowhere.error);
      return true;
    }
    // Another server is archiving it right now and has (or will soon have)
    // the file on disk: ask that server instead of YouTube.
    if (c?.action === "wait" && c.server && !hop && (await this.proxyToPeer(req, res, pageUrl, quality, { onlyId: c.server, until: until(req) }))) return true;
    // Not here: YouTube refuses this server, or a peer's listener would only
    // wait in line. Said at once, so another server is asked.
    const notNow = no || this.#notHere(req, hop);
    if (notNow) {
      if (c?.action === "download") void this.#reportFailed(id, "not tried here", { later: true });
      this.#sayBusy(res, notNow);
      return true;
    }
    if (c?.action === "download" && !this.inflight.has(id)) {
      // Refused here again and again: a server that isn't goes first.
      if (this.resting() && !hop && (await this.proxyToPeer(req, res, pageUrl, quality, { until: until(req) }))) {
        void this.#reportFailed(id, "refused here lately, a peer plays it", { later: true });
        return true;
      }
      // Left while home was asked: no download for nobody.
      if (res.destroyed) {
        void this.#reportFailed(id, "the listener left", { later: true });
        return true;
      }
      void this.download(id, pageUrl, { req, res }).catch((e) => {
        this.log.error("[archive] play:", e.message);
        res.destroy();
      });
      return true;
    }
    this.play(id, "youtube", req);
    return false;
  }

  /** Seconds until this server should be asked again for a song it would have to fetch; 0: it fetches it. */
  #notHere(req, hop) {
    if (hop && this.cooling()) return 60;
    if (hop && !this.slots.canStart()) return this.slots.maySoon ? 5 : 60;
    if (hop) return this.slots.line >= PEER_LINE ? 5 : 0;
    // Its own listeners: peers were asked and will have a place soon. Without
    // peers, or when they can't have it either, a try now and then.
    if (!this.cooling() || !this.peerCache.list.length) return 0;
    if (req.mpPeersFull || until(req) - Date.now() < 1_000 || Date.now() - (this.triedAt || 0) < TRY_MS) return 10;
    this.triedAt = Date.now();
    return 0;
  }

  /** Asks the peers for the time a listener has; again when they had no place (for now). */
  async #askPeers(req, res, pageUrl, quality) {
    for (;;) {
      if (await this.proxyToPeer(req, res, pageUrl, quality, { until: until(req) })) return true;
      if (!req.mpPeersFull || until(req) - Date.now() < 2 * ASK_AGAIN_MS) return false;
      await new Promise((r) => setTimeout(r, ASK_AGAIN_MS));
      if (res.destroyed) return true;
    }
  }

  /**
   * Waits for [work]'s place here, and after a while for a peer that plays the
   * song instead. "here": it has begun; "peer": answered (or the listener
   * left); "busy": neither in the time a listener has.
   */
  async #placeOrPeer(req, res, pageUrl, quality, work) {
    const hop = req.headers["x-mp-hop"] === "1";
    let here = true;
    const left = () => {
      if (here) this.#leave(work);
      here = false;
    };
    work.listeners++;
    res.once("close", left);
    if (res.destroyed) left();
    if (!hop) {
      // Every downloader is busy: a peer may have one free. (No memory for a
      // start here: at once.)
      let wait = this.slots.canStart() ? (this.slotWaitMs ?? SLOT_WAIT_MS) : 0;
      while (!(await this.#begins(work, wait))) {
        if (await this.proxyToPeer(req, res, pageUrl, quality, { until: until(req), work, onAnswer: left })) {
          left();
          return "peer";
        }
        wait = ASK_AGAIN_MS;
        if (!req.mpPeersFull || until(req) - Date.now() < 2 * wait) break;
      }
    }
    const most = this.slots.canStart() ? Infinity : (this.slotWaitMs ?? SLOT_WAIT_MS);
    return (await this.#begins(work, Math.min(most, until(req) - Date.now()))) ? "here" : "busy";
  }

  #reportFailed(id, error, flags) {
    return Promise.resolve()
      .then(() => this.home.failed(id, this.serverId, error, flags))
      .catch(() => undefined);
  }

  /** 502 with what went wrong. */
  #sayFailed(res, error) {
    if (res.headersSent) return;
    res.mpError = error;
    res.writeHead(502, { "Content-Type": "application/json", "X-MP-Source": `youtube:${this.serverId}:failed` });
    res.end(JSON.stringify({ error }));
  }

  /** Plays an archived copy of the same song when there is one (see Catalog.standInFor). */
  async #playStandIn(req, res, id) {
    let s = null;
    try {
      s = this.home.standIn?.(id) || null;
    } catch {
      // a busy catalog
    }
    if (!s?.msgId || !s.videoId || res.headersSent) return false;
    res.setHeader("X-MP-Stand-In", s.videoId);
    if (await this.serveFromTelegram(req, res, s.videoId, s)) {
      this.play(s.videoId, "telegram", req);
      return true;
    }
    res.removeHeader("X-MP-Stand-In");
    return false;
  }

  /** Sends a song to [res] while it downloads. False: it failed before its first byte (nothing sent). */
  async #follow(req, res, id, work) {
    const over = () => res.headersSent || res.destroyed;
    if (!work.file) await Promise.race([work.begun, new Promise((r) => setTimeout(r, WAIT_INFLIGHT_MS).unref())]);
    // (Ended meanwhile: it is on disk, or it failed.)
    if (!work.file || !(await work.file.started()) || over() || work.file.ended) return over();
    this.play(id, "youtube", req); // counted once bytes flow (a blocked try isn't a play)
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store",
      "Accept-Ranges": "none",
      "X-MP-Source": `youtube:${this.serverId}:archiving`,
    });
    await work.file.sendTo(res);
    return true;
  }

  /**
   * Audio of a stored song for the analyzer (GET /analysis/audio): disk copy
   * or the channel, never YouTube, no play counted, no disk-cache fill.
   * Returns false when the song is not stored here.
   */
  async serveForAnalysis(req, res, id) {
    if (this.cache.has(id)) {
      serveFile(req, res, this.cache.path(id), { mime: DiskCache.mimeOf(this.cache.path(id)), extraHeaders: { "X-MP-Source": `disk:${this.serverId}` } });
      return true;
    }
    const song = await this.home.lookup(id).catch(() => null);
    if (song?.status !== "stored" || !song.msgId) return false;
    return this.serveFromTelegram(req, res, id, song, { noCache: true });
  }

  /** Local catalog (home) or replica, if this process has one. */
  #catalog() {
    return this.home?.catalog || this.home?.replica || null;
  }

  /** Bale file_id for [id], when a secondary copy was recorded. */
  #baleRef(id) {
    if (!this.bale) return null;
    const cat = this.#catalog();
    return cat?.baleCopy?.(id, this.bale.backupChannel) || null;
  }

  /** Streams an archived song from Telegram (or Bale fallback), Range-aware. */
  async serveFromTelegram(req, res, id, song, { noCache = false } = {}) {
    let f;
    let source = "telegram";
    try {
      if (!this.tg.ready) await this.tg.connect();
      f = await this.tg.open(song.msgId, song.chan);
    } catch (e) {
      this.log.error("[archive] telegram open:", e.message);
      const bale = this.#baleRef(id);
      if (!bale?.fileId || !this.bale) return false;
      try {
        if (!this.bale.ready) await this.bale.connect();
        f = await this.bale.open(bale.fileId);
        source = "bale";
      } catch (e2) {
        this.log.error("[archive] bale open:", e2.message);
        return false;
      }
    }
    const range = parseRange(req.headers.range, f.size);
    if (range === "unsatisfiable") {
      res.writeHead(416, { "Content-Range": `bytes */${f.size}` });
      res.end();
      return true;
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : f.size - 1;
    const whole = start === 0 && end === f.size - 1;
    res.writeHead(range ? 206 : 200, {
      "Content-Type": f.mime || "audio/mp4",
      "Content-Length": end - start + 1,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "X-MP-Source": `${source}:${this.serverId}`,
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${f.size}` } : {}),
    });
    if (req.method === "HEAD") {
      res.end();
      return true;
    }
    // A full read also fills the disk cache, even if the listener leaves (a
    // few at a time). So does one that begins just after the first piece.
    // Not for listeners' uploads (up_…): the cache only takes YouTube ids,
    // and its error here broke every upload's playback (2026-12-08).
    const toEnd = end === f.size - 1 && start <= NEAR_START;
    const tmp = toEnd && !noCache && DiskCache.validId(id) && !this.cache.has(id) ? this.cache.tmpPath(id) : null;
    let file = tmp ? createWriteStream(tmp, start ? { start } : {}) : null;
    const drop = () => {
      file = null;
      this.cache.discard(tmp);
    };
    file?.on("error", (e) => {
      // A full disk: the listener still gets the song.
      this.log.error("[archive] keeping a song:", e.message);
      drop();
    });
    const keep = async (chunk) => {
      const f2 = file;
      if (f2 && !f2.write(chunk)) await drainOrClose(f2);
    };
    let gone = false;
    let left = false; // still reading for the disk copy alone
    let stopped = false;
    const onGone = () => (gone = true);
    req.on("close", onGone);
    const key = source === "bale" ? "baleBytes" : "telegramBytes";
    try {
      for await (const chunk of f.read(start, end - start + 1)) {
        await keep(chunk);
        this.counters[key] = (this.counters[key] || 0) + chunk.length;
        if (!gone && !res.write(chunk)) await drainOrClose(res);
        if (gone && !left) {
          left = Boolean(file) && this.leftFills < MAX_LEFT_FILLS;
          if (left) this.leftFills++;
        }
        if (gone && !(left && file)) {
          stopped = true;
          break;
        }
      }
      if (!gone) res.end();
      if (file && !stopped) {
        if (!(await endFile(file))) return true;
        if (start) {
          file = createWriteStream(tmp, { flags: "r+" });
          file.on("error", drop);
          for await (const chunk of f.read(0, start)) await keep(chunk);
          if (!file || !(await endFile(file))) return true;
        }
        if (statSync(tmp).size === f.size) this.cache.commit(tmp, id);
        else this.cache.discard(tmp);
      } else if (file) {
        file.destroy();
        this.cache.discard(tmp);
      }
    } catch (e) {
      this.log.error(`[archive] ${source} read:`, e.message);
      if (file) {
        file.destroy();
        this.cache.discard(tmp);
      }
      if (!res.writableEnded) res.destroy();
    } finally {
      if (left) this.leftFills--;
    }
    return true;
  }

  /** True while [id] is remembered as unavailable on this server (30 days). */
  isDead(id, now = Date.now()) {
    const at = this.dead.get(id);
    if (at === undefined) return false;
    if (now - at > DEAD_MS) {
      this.dead.delete(id);
      return false;
    }
    return true;
  }

  markDead(id, now = Date.now()) {
    if (this.dead.size >= DEAD_MAX) {
      for (const [k, at] of this.dead) if (now - at > DEAD_MS) this.dead.delete(k);
      if (this.dead.size >= DEAD_MAX) this.dead.delete(this.dead.keys().next().value);
    }
    this.dead.set(id, now);
    this.oldDead.delete(id);
    this.#saveDead();
  }

  /** Is it time to ask again for a song an earlier version remembered? Then it is forgotten. */
  #lookAgain(id, level, now = Date.now()) {
    if (!this.oldDead.has(id) || now - this.dead.get(id) < OLD_DEAD_MS) return false;
    this.oldLooks = this.oldLooks.filter((t) => t > now - 3600_000 && t <= now);
    if (this.oldLooks.length >= (level < AHEAD ? OLD_LOOKS : OLD_LOOKS_BACKGROUND)) return false;
    this.oldLooks.push(now);
    this.dead.delete(id);
    this.oldDead.delete(id);
    this.#saveDead();
    return true;
  }

  #saveDead() {
    if (!this.deadFile || this.deadSaving) return;
    this.deadSaving = setTimeout(() => {
      this.deadSaving = null;
      try {
        const tmp = `${this.deadFile}.tmp`;
        writeFileSync(tmp, JSON.stringify([...this.dead].map(([k, at]) => (this.oldDead.has(k) ? [k, at] : [k, at, 1]))));
        renameSync(tmp, this.deadFile);
      } catch {
        // kept in memory
      }
    }, 5_000);
    this.deadSaving.unref?.();
  }

  /**
   * Downloads [id] from YouTube to the cache (one request), streaming it to
   * the listener when there is one, then queues the upload. The download
   * goes on when the listener skips (unless others need its place).
   * [level]: how urgent it is (child.js).
   */
  download(id, pageUrl, { req = null, res = null, level = res ? PLAY : BACKGROUND } = {}) {
    if (this.isDead(id) && !this.#lookAgain(id, level)) {
      // yt-dlp already said no here: no new run, same answer as that failure
      // (peers take over, as for a refusal in this server's country).
      const last = "Video unavailable (remembered, not asked again)";
      this.lastRefused = true;
      this.refusedIds.add(id);
      return this.#reportFailed(id, last, { blocked: true, unavailable: false, refused: true }).then(async () => {
        if (res) await this.#playElsewhere(req, res, id, pageUrl, { error: last });
        return false;
      });
    }
    const work = this.#startWork(id, pageUrl, level, level === AHEAD ? AHEAD_WAIT_MS : PLAY_WAIT_MS);
    if (!res) return work.done.then((r) => r.ok);
    return this.#playWork(req, res, id, pageUrl, work);
  }

  /** The listener's side of a download started for them. Resolves true when the song is on disk. */
  async #playWork(req, res, id, pageUrl, work) {
    const where = await this.#placeOrPeer(req, res, pageUrl, "", work);
    if (where === "peer") return false;
    if (where === "busy") {
      this.#sayBusy(res); // (its place in the line goes when the answer is sent)
      return (await work.done).ok;
    }
    if (await this.#follow(req, res, id, work)) return (await work.done).ok;
    const r = await work.done;
    if (r.ok && !res.headersSent) {
      serveFile(req, res, this.cache.path(id), { mime: DiskCache.mimeOf(this.cache.path(id)), extraHeaders: { "X-MP-Source": `disk:${this.serverId}` } });
      this.play(id, "disk", req);
    } else if (!r.ok) {
      await this.#playElsewhere(req, res, id, pageUrl, r);
    }
    return r.ok;
  }

  /** This server couldn't get the song: a peer, an archived copy, else what went wrong. */
  async #playElsewhere(req, res, id, pageUrl, { error, unavailable = false, busy = false }) {
    const over = () => res.headersSent || res.destroyed;
    if (over()) return;
    const hop = req?.headers?.["x-mp-hop"] === "1";
    // Anything but a removed video: let a healthy server try right away.
    // (Those that said no while this one waited: not again.)
    const wasBusy = req.mpPeersBusy; // asking again forgets it, also when no time is left
    if (!unavailable && !hop && (!req.mpPeersAsked || req.mpPeersFull)) {
      if (!busy && !req.mpPeersFull) req.mpUntil = Math.max(until(req), Date.now() + PEER_ANSWER_MS / 2);
      if (await this.#askPeers(req, res, pageUrl, "")) return;
    }
    if (over()) return;
    if (busy) return this.#sayBusy(res);
    const gone = unavailable || PERMANENT_RE.test(error);
    const later = !hop && !unavailable && (wasBusy || req.mpPeersBusy); // a peer may have it in a moment
    if (!hop && !later) this.noteNowhere(id, error, gone && (unavailable || req.mpPeersRefused > 0));
    if (gone && !hop && (await this.#playStandIn(req, res, id))) return;
    if (later) return this.#sayBusy(res);
    this.#sayFailed(res, error);
  }

  #sayBusy(res, again = 10) {
    if (res.headersSent || res.destroyed) return;
    res.mpError = "busy";
    res.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": String(again) });
    res.end(JSON.stringify({ error: "server_busy" }));
  }

  /** Has [work] its place within [ms] (or ended without one)? */
  #begins(work, ms) {
    if (work.file) return Promise.resolve(true);
    return Promise.race([work.begun.then(() => true), new Promise((r) => setTimeout(r, Math.max(0, ms), false).unref())]);
  }

  /** A listener of [work] left: nobody waits for it any more, so it gives way to others. */
  #leave(work) {
    if (--work.listeners > 0) return;
    if (work.child) work.slot.lower(AHEAD);
    else work.givenUp.abort();
  }

  #startWork(id, pageUrl, level, waitMs) {
    let begun;
    const work = { slot: null, file: null, child: null, kill: null, stopped: false, listeners: 0, givenUp: new AbortController(), begun: new Promise((r) => (begun = r)), done: null };
    work.slot = this.slots.slot(level, {
      onYield: () => {
        work.stopped = true;
        work.kill?.();
      },
    });
    this.inflight.add(id);
    this.works.set(id, work);
    work.done = this.#runWork(id, pageUrl, work, waitMs, begun)
      .catch((e) => ({ ok: false, error: String(e?.message || e).slice(0, 200) }))
      .finally(() => {
        work.slot.release();
        this.inflight.delete(id);
        this.works.delete(id);
        begun();
      });
    const finished = work.done.then((r) => r.ok);
    this.pending.set(id, finished);
    void finished.finally(() => this.pending.get(id) === finished && this.pending.delete(id));
    return work;
  }

  async #runWork(id, pageUrl, work, waitMs, begun) {
    try {
      await work.slot.ready({ waitMs, signal: work.givenUp.signal });
    } catch {
      await this.#reportFailed(id, "no free downloader", { later: true });
      return { ok: false, busy: true, error: "server_busy" };
    }
    const tmp = this.cache.tmpPath(id);
    const metaFile = `${tmp}.json`;
    const killsBefore = this.systemKills();
    const notStarted = async (e) => {
      this.log.error(`[archive] download ${id} couldn't be started: ${e.message}`);
      await this.#reportFailed(id, "couldn't be started", { later: true });
      return { ok: false, error: "server_busy", busy: true };
    };
    let child;
    try {
      child = spawn(
        this.ytdlpBin,
        ["-f", ARCHIVE_FORMAT, "--no-playlist", "--no-warnings", "--print-to-file", "%()j", metaFile, ...this.ytdlpArgs(), "-o", "-", pageUrl],
        // Own process group, so a kill also reaches the ffmpeg it starts.
        { stdio: ["ignore", "pipe", "pipe"], detached: true },
      );
    } catch (e) {
      return notStarted(e); // no memory for a new process, for example
    }
    const kill = () => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    work.child = child;
    work.slot.uses(child);
    work.kill = kill;
    // The song goes to disk; listeners read it from there at their own pace.
    const file = new GrowingFile(tmp);
    file.from(child.stdout);
    file.out.on("error", kill);
    work.file = file;
    begun();
    let stderr = "";
    let late = false; // over its time: whatever is there isn't the whole song
    let ours = false; // ended by us, not by the system
    const timer = setTimeout(() => {
      late = ours = true;
      kill();
    }, this.longestMs ?? 10 * 60_000);
    let idle = null;
    const stalled = () => {
      if (file.behind) return bump(); // the disk stands still, not the download
      ours = true;
      stderr += `\nstalled: no data for ${Math.round(this.stallMs / 1000)} s`;
      kill();
    };
    const bump = () => {
      clearTimeout(idle);
      idle = setTimeout(stalled, this.stallMs);
    };
    bump();
    child.stderr.on("data", (d) => {
      stderr = (stderr + d).slice(-4000);
      bump(); // progress lines while yt-dlp fetches the page
    });
    child.stdout.on("data", bump);
    child.stdout.once("data", () => work.slot.settled());
    let signal = null;
    const ended = await new Promise((resolve) => {
      child.on("error", (e) => {
        stderr += String(e?.message || e);
        resolve(-1);
      });
      let closed = false;
      child.on("close", (c, s) => {
        closed = true;
        signal = s;
        resolve(c);
      });
      // A leftover child holding the output open would delay "close" forever.
      // A slow disk does too: what is still on its way to it belongs to the song.
      child.on("exit", (c) => {
        const look = () => {
          if (closed) return; // all done (and the group id may be reused)
          if (!late && (file.behind || Date.now() - file.movedAt < this.exitGraceMs)) return void setTimeout(look, this.exitGraceMs).unref();
          kill();
          child.stdout.destroy();
          child.stderr.destroy();
          resolve(c);
        };
        setTimeout(look, this.exitGraceMs).unref();
      });
    });
    const code = late ? -1 : ended;
    clearTimeout(timer);
    clearTimeout(idle);
    work.slot.release();
    // A download that died midway looks broken to its players (reset), not
    // finished — otherwise they jump to the next song.
    const complete = await file.end(code === 0);
    const size = existsSync(tmp) ? statSync(tmp).size : 0;
    let info = {};
    try {
      info = songInfoFromYtdlp(JSON.parse(readFileSync(metaFile, "utf8")));
    } catch {
      // no metadata
    }
    rmSync(metaFile, { force: true });
    this.inflight.delete(id);
    this.works.delete(id);
    if (complete && size > 50_000) {
      this.forbidden = 0;
      this.coolUntil = 0; // YouTube gives songs here again
      this.nowhere.delete(id);
      this.cache.commit(tmp, id);
      this.counters.downloads++;
      this.queueUpload(id, info);
      return { ok: true };
    }
    this.cache.discard(tmp);
    if (!child.pid) return notStarted(new Error(stderr.trim()));
    if (work.stopped || file.error) {
      // Not the song's fault: it goes back in the queue as it was.
      const error = file.error ? `disk: ${file.error.message}` : "stopped for a listener";
      this.log.log(`[archive] download ${id} ${error}`);
      await this.#reportFailed(id, error, { later: true });
      return { ok: false, error: "server_busy", busy: true };
    }
    // Ended by the system (no memory left), itself or the JS runtime it needs:
    // not the song's fault either, unless it keeps happening with this one.
    const killed = signal === "SIGKILL" || (code !== 0 && this.systemKills() > killsBefore && !isClear(stderr));
    if (killed && !ours && this.#endedBySystem(id) <= 2) {
      this.log.error(`[archive] download ${id} was ended by the system`);
      await this.#reportFailed(id, "ended by the system", { later: true });
      return { ok: false, error: "server_busy", busy: true };
    }
    const last = (stderr.trim().split("\n").pop() || `yt-dlp exit ${code}`).slice(0, 200);
    // "Sign in to confirm your age" shares words with the bot check but
    // only means this one song needs an account: never cool the server.
    const ageGate = /confirm your age|age-restricted|inappropriate for some users/i.test(stderr);
    const blocked = !ageGate && BLOCKED_RE.test(stderr);
    const unavailable = ageGate || (!blocked && UNAVAILABLE_RE.test(stderr));
    // Refused on this server only: skip this server for the song, no cooldown.
    const refusedHere = !blocked && !unavailable && SERVER_REFUSED_RE.test(stderr);
    if (!blocked && PERMANENT_RE.test(stderr)) this.markDead(id);
    if (!blocked && FORBIDDEN_RE.test(stderr)) this.#noteForbidden();
    this.lastRefused = refusedHere;
    if (refusedHere) this.refusedIds.add(id); // per song: downloads may run side by side
    if (blocked) {
      this.coolUntil = Date.now() + COOL_MS;
      this.counters.blocked++;
      this.log.error(`[archive] YouTube is blocking ${this.serverId}; peers take over for 20 min`);
    }
    this.log.error(`[archive] download ${id} failed${blocked ? " (blocked)" : unavailable ? " (unavailable)" : ""}: ${last}`);
    await this.#reportFailed(id, last, { blocked: blocked || refusedHere, unavailable, refused: refusedHere });
    return { ok: false, error: last, unavailable };
  }

  /** How often the system ended [id]'s download, this time counted. */
  #endedBySystem(id) {
    const n = (this.systemEnded.get(id) || 0) + 1;
    if (this.systemEnded.size >= 500) this.systemEnded.clear();
    this.systemEnded.set(id, n);
    return n;
  }

  /** Free space where the cache lives (Infinity when it can't be read). */
  freeBytes() {
    try {
      const st = statfsSync(this.cache.dir || this.queueDir);
      return st.bavail * st.bsize;
    } catch {
      return Infinity;
    }
  }

  /**
   * Get [id] onto this server's disk ahead of a play (the app's next song):
   * from the channel when archived, else archived now. Returns at once.
   */
  warm(id) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(id || "")) return "invalid";
    if (this.cache.has(id)) return "ready";
    if (this.inflight.has(id) || this.warming.has(id)) return "fetching";
    if (this.cooling() || this.warming.size + this.inflight.size >= WARM_MAX || this.starting > 1 || (this.freeMemoryMb ?? memoryFreeMb)() < EARLY_MIN_FREE_MB) return "busy";
    if (this.freeBytes() < WARM_MIN_FREE) return "low_disk";
    this.warming.add(id);
    this.counters.warms = (this.counters.warms || 0) + 1;
    void this.localFile(id, AHEAD)
      .catch(() => null)
      .finally(() => this.warming.delete(id));
    return "started";
  }

  /**
   * Which of [ids] start from the channel (the app's "archived" badge).
   * Stored songs stay stored, so yeses are remembered here and only the
   * rest go to the catalog.
   */
  async archived(ids) {
    const want = wantedArchivedIds(ids);
    const ask = want.filter((id) => !this.knownArchived.has(id));
    if (ask.length) {
      for (const id of await this.home.archivedIds(ask)) {
        if (this.knownArchived.size >= 50_000) this.knownArchived.clear();
        this.knownArchived.add(id);
      }
    }
    return want.filter((id) => this.knownArchived.has(id));
  }

  /**
   * A local file for [id] for clips and "share as file": the disk cache,
   * else fetched from the channel, else archived now (one YouTube request
   * that also serves future plays). Null when another server is archiving
   * it or it can't be had.
   */
  async localFile(id, level = ASK) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(id || "")) return null;
    if (this.cache.has(id)) {
      this.cache.touch(id);
      this.counters.shareFromArchive = (this.counters.shareFromArchive || 0) + 1;
      return this.cache.path(id);
    }
    const running = this.pending.get(id);
    if (running) {
      const work = this.works.get(id);
      work?.slot.raise(level);
      // Somebody waits for the file: it goes on when its other listeners leave.
      if (work && level < AHEAD) work.listeners++;
      try {
        return (await running) && this.cache.has(id) ? this.cache.path(id) : null;
      } finally {
        if (work && level < AHEAD) this.#leave(work);
      }
    }
    let c = null;
    try {
      c = await this.home.claim(id, this.serverId);
    } catch {
      return null;
    }
    if (c?.action === "stored" && c.song?.msgId) {
      const tmp = this.cache.tmpPath(id);
      try {
        if (!this.tg.ready) await this.tg.connect();
        const f = await this.tg.open(c.song.msgId, c.song.chan);
        const out = createWriteStream(tmp);
        for await (const chunk of f.read(0, f.size)) {
          if (!out.write(chunk)) await once(out, "drain");
        }
        out.end();
        await once(out, "finish");
        if (statSync(tmp).size !== f.size) throw new Error("short read");
        this.cache.commit(tmp, id);
        this.counters.shareFromArchive = (this.counters.shareFromArchive || 0) + 1;
        return this.cache.path(id);
      } catch (e) {
        this.cache.discard(tmp);
        this.log.error("[archive] share fetch:", e.message);
        return null;
      }
    }
    if (c?.action === "download" && !this.inflight.has(id)) {
      if (level >= AHEAD && this.resting()) {
        void this.#reportFailed(id, "refused here lately", { later: true });
        return null;
      }
      const ok = await this.download(id, `https://www.youtube.com/watch?v=${id}`, { level });
      return ok && this.cache.has(id) ? this.cache.path(id) : null;
    }
    return null;
  }

  queueUpload(id, info) {
    writeFileSync(join(this.queueDir, `${id}.json`), JSON.stringify({ id, info, tries: 0, nextAt: 0 }));
  }

  async uploadTick() {
    if (!this.tg.ready) {
      // Reconnect after a failed start (the store spaces out the attempts).
      this.tg.connect().catch(() => undefined);
      return;
    }
    // One upload at a time per store target: each has its own pacing, so a
    // pool of N targets uploads N songs side by side.
    this.uploadingIds ??= new Set();
    const slots = Math.max(1, Number(this.tg.size) || 1) - this.uploadingIds.size;
    if (slots <= 0) return;
    let files = [];
    try {
      files = readdirSync(this.queueDir).filter((f) => f.endsWith(".json"));
    } catch {
      return;
    }
    const now = Date.now();
    let started = 0;
    for (const f of files) {
      if (started >= slots) break;
      const p = join(this.queueDir, f);
      let job;
      try {
        job = JSON.parse(readFileSync(p, "utf8"));
      } catch {
        rmSync(p, { force: true });
        continue;
      }
      if (job.nextAt > now || this.uploadingIds.has(job.id)) continue;
      this.uploadingIds.add(job.id);
      this.uploading = true;
      started++;
      const run = (async () => {
        try {
          await this.upload(job);
          rmSync(p, { force: true });
          this.counters.uploads++;
          this.log.log(`[archive] stored ${job.id}`); // yt-guard counts these
        } catch (e) {
          this.counters.uploadErrors++;
          job.tries++;
          job.nextAt = now + Math.min(6 * 3600_000, 60_000 * 2 ** job.tries);
          this.log.error(`[archive] upload ${job.id} failed (${job.tries}):`, e.message);
          if (job.tries >= 8 || e.message === "evicted") {
            rmSync(p, { force: true });
            await Promise.resolve(this.home.failed(job.id, this.serverId, `upload: ${e.message}`)).catch(() => undefined);
          } else {
            writeFileSync(p, JSON.stringify(job));
          }
        } finally {
          this.uploadingIds.delete(job.id);
          this.uploading = this.uploadingIds.size > 0;
        }
      })();
      // Single store: wait for it, one per tick as before (the store spaces uploads out anyway).
      if ((Number(this.tg.size) || 1) <= 1) {
        await run;
        return;
      }
    }
  }

  async upload({ id, info }) {
    if (!this.cache.has(id)) throw new Error("evicted");
    const path = this.cache.path(id);
    const thumb = await this.thumbnail(id, info.thumbUrl).catch(() => null);
    const title = info.title || id;
    const artist = info.artist || "";
    try {
      const r = await this.tg.uploadAudio(path, {
        title,
        artist,
        durationS: info.durationS,
        thumbPath: thumb,
        caption: songCaption(id, info),
      });
      await this.home.stored(id, { ...info, msgId: r.msgId, size: r.size, mime: r.mime, ...(r.chan ? { chan: r.chan } : {}), server: this.serverId });
      this.stored.set(id, r.chan ? { msgId: r.msgId, size: r.size, chan: r.chan } : { msgId: r.msgId, size: r.size });
      // Best-effort secondary mirror (never fails the Telegram archive).
      void this.mirrorToBale(id, path, info, r.size).catch((e) => this.log.error("[archive] bale mirror:", e.message));
    } finally {
      if (thumb) rmSync(thumb, { force: true });
    }
  }

  /**
   * Copy a just-archived (or backfilled) song into the Bale channel when it
   * fits the Bot API download cap. Records the copy in catalog.backups.
   */
  async mirrorToBale(id, path, info = {}, size = 0) {
    if (!this.bale) return false;
    const cat = this.#catalog();
    if (!cat?.markBackupIn) return false;
    const ch = this.bale.backupChannel;
    if (cat.baleCopy?.(id, ch)?.fileId) return true;
    const bytes = size || (existsSync(path) ? statSync(path).size : 0);
    const { BALE_MAX_DOWNLOAD_BYTES } = await import("./bale_store.js");
    if (!bytes || bytes > (this.bale.maxDownloadBytes || BALE_MAX_DOWNLOAD_BYTES)) return false;
    if (!this.bale.ready) await this.bale.connect();
    const r = await this.bale.uploadAudio(path, {
      title: info.title || id,
      artist: info.artist || "",
      durationS: info.durationS,
      caption: songCaption(id, info),
      fileName: `${id}.m4a`,
    });
    cat.markBackupIn("song", id, ch, r.msgId, Date.now(), { fileId: r.fileId, size: r.size });
    this.counters.bale = (this.counters.bale || 0) + 1;
    return true;
  }

  /** Square 320 px JPEG cover for the Telegram message (best effort). */
  async thumbnail(id, url) {
    const src = url || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
    const r = await fetch(src, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return null;
    const raw = join(this.queueDir, `.${id}.src`);
    const out = join(this.queueDir, `.${id}.jpg`);
    writeFileSync(raw, Buffer.from(await r.arrayBuffer()));
    const code = await new Promise((resolve) => {
      const c = spawn(this.ffmpegBin || "ffmpeg", ["-loglevel", "error", "-y", "-i", raw, "-vf", "scale=320:320:force_original_aspect_ratio=increase,crop=320:320", "-q:v", "4", out], { stdio: "ignore" });
      c.on("error", () => resolve(-1));
      c.on("close", resolve);
    });
    rmSync(raw, { force: true });
    return code === 0 && existsSync(out) ? out : null;
  }

  /** Background archiving: jobs the home server hands out (retries, prefetch). */
  async jobTick() {
    if (this.cooling() || this.resting() || !this.tg.ready) return;
    // Up to [parallel] downloads at once: one at a time left the server idle
    // while YouTube took 10-20 s to refuse a song.
    while (this.jobActive < this.parallel) {
      if (!(await this.#startJob())) break;
    }
  }

  /** Claims one background song and starts downloading it. False: none now. */
  async #startJob() {
    if (!this.slots.hasRoom(BACKGROUND)) return false;
    const hourAgo = Date.now() - 3600_000;
    this.jobTimes = this.jobTimes.filter((t) => t > hourAgo);
    if (this.jobTimes.length >= this.jobsPerHour) return false;
    // Background downloads are spread over the hour and leave a quarter of
    // the budget for songs about to play; those may start right away.
    const sinceLast = Date.now() - (this.jobTimes.at(-1) || 0);
    // Minus a tick: starts only happen on ticks, so a gap of exactly the
    // spacing would round up to two ticks (20 s ticks capped every server at
    // 180 starts an hour, whatever ARCHIVE_JOBS_PER_HOUR said).
    const tooSoon = sinceLast < Math.max(0, 1800_000 / this.jobsPerHour - JOB_TICK_MS);
    const reserved = this.jobTimes.length >= Math.floor(this.jobsPerHour * 0.75);
    let ids = [];
    try {
      ids = await this.home.nextJobs(this.serverId, 1, tooSoon || reserved ? { urgentOnly: true } : undefined);
      // The reserve is for songs about to play; with none waiting, background
      // songs may use it rather than leave it idle (songs played right away
      // download outside this budget anyway).
      if (!ids.length && reserved && !tooSoon) ids = await this.home.nextJobs(this.serverId, 1);
    } catch {
      return false;
    }
    const id = ids[0];
    if (!id || this.inflight.has(id) || this.cache.has(id)) return false;
    this.jobActive++;
    this.jobTimes.push(Date.now());
    const run = this.#runJob(id, hourAgo).finally(() => {
      this.jobActive--;
      this.jobRuns.delete(run);
    });
    this.jobRuns.add(run);
    return true;
  }

  /** Resolves when the background downloads running now are done (tests). */
  async jobsIdle() {
    await Promise.allSettled([...this.jobRuns]);
  }

  async #runJob(id, hourAgo) {
    this.refusedIds.delete(id);
    await this.download(id, `https://www.youtube.com/watch?v=${id}`);
    // Refused in this server's country (Germany and Persian music): no
    // download happened, so it doesn't use up the hour's budget. Capped,
    // so a server refused everything doesn't keep asking YouTube.
    const refused = this.refusedIds.delete(id);
    if (refused) {
      this.refusedTimes = (this.refusedTimes || []).filter((t) => t > hourAgo);
      if (this.refusedTimes.length < MAX_REFUSED_PER_HOUR) {
        this.refusedTimes.push(Date.now());
        this.jobTimes.pop();
      }
    }
  }


  /** Healthy peers, best first (from the home server's monitor). */
  async peerList() {
    if (Date.now() - this.peerCache.at < 120_000) return this.peerCache.list;
    try {
      const list = (await this.home.peers()).filter((p) => p.id !== this.serverId);
      this.peerCache = { at: Date.now(), list };
    } catch {
      // keep the old list
    }
    return this.peerCache.list;
  }

  /**
   * Streams /audio from a peer (which archives the song itself).
   * [until]: when the listener is told something else. [work]: this server's
   * own download of the song; when that begins, no peer is needed. [onAnswer]:
   * a peer has the song.
   */
  async proxyToPeer(req, res, pageUrl, quality, { onlyId = null, until = null, work = null, onAnswer = null } = {}) {
    const all = await this.peerList();
    const list = onlyId ? all.filter((p) => p.id === onlyId) : all.slice(0, 2);
    if (!onlyId) {
      req.mpPeersAsked = true;
      req.mpPeersBusy = req.mpPeersFull = false; // one of them may do it later; soon
    }
    for (const peer of list) {
      // All the time that is left: a peer without a place says so at once, and
      // one that is silent is fetching the song (the next would fetch it too).
      const each = Math.min(this.peerAnswerMs ?? PEER_ANSWER_MS, until ? until - Date.now() : Infinity);
      if (work?.file) req.mpPeersAsked = false; // dropped, not refused: they may be asked again
      if (each <= 0 || work?.file) break;
      try {
        const u = `${peer.url}/audio?url=${encodeURIComponent(pageUrl)}${quality ? `&q=${encodeURIComponent(quality)}` : ""}`;
        const ac = new AbortController();
        const gone = () => ac.abort();
        res.on("close", gone);
        let answered = false;
        void work?.begun.then(() => work.file && !answered && gone());
        const slow = setTimeout(gone, each);
        const r = await fetch(u, {
          method: req.method === "HEAD" ? "HEAD" : "GET",
          headers: {
            Authorization: `Bearer ${this.token}`,
            "X-MP-Hop": "1",
            ...(req.headers.range ? { Range: req.headers.range } : {}),
            ...(req.headers["x-mp-context"] ? { "X-MP-Context": String(req.headers["x-mp-context"]) } : {}),
            ...(req.mpUser ? { "X-MP-User": req.mpUser } : {}),
          },
          signal: ac.signal,
        }).finally(() => {
          answered = true;
          clearTimeout(slow);
        });
        if (!r.ok && r.status !== 206) {
          if (r.status === 503) {
            req.mpPeersBusy = true;
            const again = Number(r.headers.get("retry-after")); // 0: it didn't say
            if (again > 0 && again <= 10) req.mpPeersFull = true;
          }
          // Only a peer that says the song itself is gone counts as a second
          // "no": older ones answer 502 for anything.
          if (r.status === 502 && PERMANENT_RE.test(await sayingOf(r))) req.mpPeersRefused = (req.mpPeersRefused || 0) + 1;
          else await r.body?.cancel().catch(() => undefined);
          continue;
        }
        onAnswer?.();
        const h = { "Cache-Control": "no-store" };
        for (const k of ["content-type", "content-length", "content-range", "accept-ranges"]) {
          const v = r.headers.get(k);
          if (v) h[k] = v;
        }
        h["X-MP-Source"] = `peer:${this.serverId}>${r.headers.get("x-mp-source") || peer.id}`;
        res.writeHead(r.status, h);
        this.counters.peer++;
        for await (const chunk of r.body ?? []) {
          if (!res.write(chunk)) await drainOrClose(res);
          if (res.destroyed) break;
        }
        res.end();
        return true;
      } catch (e) {
        if (res.headersSent) {
          res.destroy();
          return true;
        }
        if (res.destroyed) return true; // the listener left
        if (work?.file) {
          req.mpPeersAsked = false;
          break; // it comes from here after all
        }
        this.log.error(`[archive] peer ${peer.id}:`, e.message);
      }
    }
    return false;
  }

  /** For /admin/stats. */
  localStats() {
    let queued = 0;
    try {
      queued = readdirSync(this.queueDir).filter((f) => f.endsWith(".json")).length;
    } catch {
      // none
    }
    return {
      ready: this.tg.ready,
      baleReady: this.bale ? this.bale.ready : false,
      cooling: this.cooling() ? new Date(this.coolUntil).toISOString() : null,
      cache: this.cache.stats(),
      uploadQueue: queued,
      ...(this.tg.stats ? { targets: this.tg.stats() } : {}),
      downloading: this.inflight.size,
      counters: this.counters,
    };
  }
}

/** An account id a mirror passed on, or null (servers of an earlier version send none). */
const listenerId = (v) => (/^[a-f0-9]{12}$/.test(String(v || "")) ? String(v) : null);

/** Home-server routes the other servers call (master token checked by the caller). */
export async function handleHomeRoute(path, body, { catalog, peers, resolveVideo = null }) {
  switch (path) {
    case "/archive/lookup":
      return { song: catalog.lookup(String(body.id)) };
    case "/archive/claim":
      return catalog.claim(String(body.id), String(body.server || "?"));
    case "/archive/stored":
      return { ok: true, song: catalog.stored(String(body.id), body.info || {}) };
    case "/archive/failed":
      catalog.failed(String(body.id), String(body.server || "?"), String(body.error || ""), body.flags || {});
      return { ok: true };
    case "/archive/jobs":
      return {
        ids: catalog.nextJobs(String(body.server || "?"), Math.max(1, Math.min(Number(body.limit) || 1, 5)), Date.now(), {
          urgentOnly: body.urgentOnly === true,
        }),
      };
    case "/archive/enqueue": {
      const reason = ["next", "interest", "prefetch"].includes(body.reason) ? body.reason : "prefetch";
      const ids = (Array.isArray(body.ids) ? body.ids : []).filter((id) => /^[A-Za-z0-9_-]{11}$/.test(id)).slice(0, 300);
      return { queued: catalog.enqueue(ids, reason) };
    }
    case "/archive/stored-since":
      return { songs: catalog.storedSince(Number(body.since) || 0, Math.min(Number(body.limit) || 5000, 5000)) };
    case "/archive/archived":
      return { ids: catalog.archivedIds(Array.isArray(body.ids) ? body.ids.map(String) : []) };
    case "/archive/plays":
      catalog.recordPlays(Array.isArray(body.events) ? body.events.slice(0, 1000) : []);
      return { ok: true };
    case "/archive/video-map":
      return resolveVideo ? resolveVideo(String(body.id)) : { srcId: String(body.id) };
    case "/archive/video-lookup":
      return { video: catalog.videoLookup(String(body.id)) };
    case "/archive/video-claim":
      return catalog.videoClaim(String(body.id), String(body.server || "?"));
    case "/archive/video-stored":
      return { ok: true, video: catalog.videoStored(String(body.id), body.info || {}) };
    case "/archive/video-failed":
      catalog.videoFailed(String(body.id), String(body.server || "?"), String(body.error || ""), body.flags || {});
      return { ok: true };
    case "/archive/peers":
      return { peers: peers() };
    case "/archive/lyrics-get":
      return { entry: catalog.lyricsGet(String(body.id)) };
    case "/archive/lyrics-put":
      return { stored: catalog.lyricsPut(String(body.id), body.lyrics, { picked: body.picked === true, uid: listenerId(body.uid) }) };
    case "/archive/lyrics-reject":
      return { ok: true, removed: catalog.lyricsReject(String(body.id), body.lyrics || null, listenerId(body.uid)) };
    case "/archive/timing-submit":
      try {
        return catalog.timing.submit({ ...body, videoId: String(body.videoId || "") });
      } catch (e) {
        return { error: ["bad_lyrics", "not_timed", "too_many", "no_change", "rejected_lyrics"].includes(e.message) ? e.message : "bad_request" };
      }
    case "/archive/timing-mine":
      return { mine: catalog.timing.mine(String(body.id), String(body.uid || "")) };
    default:
      return null;
  }
}
