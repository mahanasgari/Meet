// Catalog of songs archived in the private Telegram channel, the shared
// download-job queue and play events. Home server only; peers use HTTP.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { similarity, splitUploadTitle } from "./song_meta.js";
import { dirname } from "node:path";
import { normSearch, cleanTag } from "./search_text.js";
import { MoodModel, MOOD_FELT, FELT_TAG } from "./mood_model.js";
import { PERSIAN_WEIGHT, persianWeight } from "./persian.js";
import { LyricTiming } from "./lyric_timing.js";
import { LyricVotes } from "./lyric_votes.js";
import { BlockList } from "./blocked_songs.js";
import { DONT_COUNT } from "./http_common.js";

const MIN = 6e4;
const HOUR = 36e5;
const DAY = 864e5;
const LEASE_MS = 15 * MIN;
const EXCLUDE_MS = 24 * HOUR;
const REFUSED_RESET_MS = 24 * 3600_000;
const MAX_ATTEMPTS = 6;
const BACKOFF = [2 * MIN, 10 * MIN, HOUR, 6 * HOUR, 24 * HOUR];
const SOURCES = ["disk", "telegram", "youtube", "peer"];
const KINDS = ["ytm_track", "ytm_video", "youtube"];

// Ordered migrations; index + 1 is the schema version.
const ANALYSIS_LEASE_MS = 30 * 60_000;
const ANALYSIS_MAX_S = 15 * 60;

/** Listeners who must choose the same video before it becomes the song's default. */
export const VIDEO_VOTES_TO_DEFAULT = 2;

const MIGRATIONS = [
  `CREATE TABLE songs (
    video_id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('pending','stored','failed','unavailable')),
    title TEXT, artist TEXT, artists_json TEXT, album TEXT, year INTEGER,
    duration_s REAL, isrc TEXT, yt_channel_id TEXT, yt_channel TEXT,
    thumb_url TEXT, tags_json TEXT, categories_json TEXT,
    tg_msg_id INTEGER, tg_size INTEGER, mime TEXT, codec TEXT, bitrate_kbps REAL,
    source_server TEXT, created_at INTEGER, stored_at INTEGER,
    plays INTEGER NOT NULL DEFAULT 0, last_played_at INTEGER,
    error TEXT, meta_json TEXT
  );
  CREATE INDEX songs_status ON songs(status);
  CREATE INDEX songs_stored_at ON songs(stored_at);
  CREATE TABLE jobs (
    video_id TEXT PRIMARY KEY REFERENCES songs(video_id),
    state TEXT NOT NULL CHECK (state IN ('queued','running','done','failed')),
    server TEXT, lease_until INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL DEFAULT 0, excluded_json TEXT NOT NULL DEFAULT '[]',
    reason TEXT, error TEXT, created_at INTEGER, updated_at INTEGER
  );
  CREATE INDEX jobs_state_next ON jobs(state, next_at);
  CREATE TABLE related (
    video_id TEXT NOT NULL, related_id TEXT NOT NULL, kind TEXT NOT NULL,
    rank INTEGER, PRIMARY KEY (video_id, related_id, kind)
  );
  CREATE TABLE plays (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id TEXT NOT NULL, at INTEGER NOT NULL, server TEXT, source TEXT, uid TEXT
  );
  CREATE INDEX plays_at ON plays(at);
  CREATE INDEX plays_video ON plays(video_id);`,
  `ALTER TABLE songs ADD COLUMN source_kind TEXT;
  ALTER TABLE songs ADD COLUMN quality_label TEXT;
  ALTER TABLE songs ADD COLUMN sample_rate INTEGER;
  ALTER TABLE songs ADD COLUMN channels INTEGER;
  ALTER TABLE songs ADD COLUMN format_id TEXT;
  ALTER TABLE songs ADD COLUMN container TEXT;
  CREATE INDEX songs_source_kind ON songs(source_kind);`,
  `CREATE TABLE tracks (
    video_id TEXT PRIMARY KEY, title TEXT, artists_json TEXT, album TEXT, album_id TEXT,
    year INTEGER, duration_s REAL, first_seen INTEGER, last_seen INTEGER
  );
  CREATE TABLE artists (
    id TEXT PRIMARY KEY, name TEXT, subscribers INTEGER, description TEXT,
    first_seen INTEGER, last_seen INTEGER
  );
  CREATE TABLE song_artists (
    video_id TEXT NOT NULL, artist_id TEXT NOT NULL, position INTEGER,
    PRIMARY KEY (video_id, artist_id)
  );
  CREATE INDEX song_artists_artist ON song_artists(artist_id);
  CREATE TABLE artist_related (
    artist_id TEXT NOT NULL, related_id TEXT NOT NULL, rank INTEGER, seen_at INTEGER,
    PRIMARY KEY (artist_id, related_id)
  );
  CREATE TABLE albums (
    id TEXT PRIMARY KEY, title TEXT, kind TEXT, year INTEGER, artist_id TEXT
  );
  CREATE TABLE crawl (
    video_id TEXT PRIMARY KEY, crawled_at INTEGER, ok INTEGER, error TEXT,
    up_next INTEGER, related INTEGER
  );
  CREATE INDEX crawl_at ON crawl(crawled_at);`,
  `ALTER TABLE plays ADD COLUMN ctx TEXT;
  ALTER TABLE songs ADD COLUMN backup_msg_id INTEGER;
  ALTER TABLE songs ADD COLUMN backup_at INTEGER;
  CREATE TABLE videos (
    video_id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('stored','failed','none')),
    tg_msg_id INTEGER, size INTEGER, width INTEGER, height INTEGER, vcodec TEXT, acodec TEXT,
    duration_s REAL, format_id TEXT, source_server TEXT, stored_at INTEGER, error TEXT,
    backup_msg_id INTEGER, backup_at INTEGER, lease_server TEXT, lease_until INTEGER,
    plays INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX videos_status ON videos(status);`,
  // v5: official audio tracks (YouTube Music "art tracks") map to the
  // song's real music video, which has a different video id.
  `CREATE TABLE video_map (
    video_id TEXT PRIMARY KEY, src_id TEXT, title TEXT, checked_at INTEGER NOT NULL
  );`,
  // v6: copies in any number of backup channels.
  `CREATE TABLE backups (
    kind TEXT NOT NULL, video_id TEXT NOT NULL, channel TEXT NOT NULL, msg_id INTEGER, at INTEGER,
    PRIMARY KEY (kind, video_id, channel)
  );`,
  // v7: music videos reported as wrong for a song (never picked again).
  `ALTER TABLE video_map ADD COLUMN rejected_json TEXT;`,
  // v8: lyrics one listener found, shared with everyone (the app's own JSON).
  `CREATE TABLE IF NOT EXISTS lyrics (
    video_id TEXT PRIMARY KEY, body TEXT, sig TEXT, picked INTEGER NOT NULL DEFAULT 0,
    rejected_json TEXT, updated_at INTEGER NOT NULL
  );`,
  // v9: artist pages fetched (the artist crawler): when, ok, songs found.
  `ALTER TABLE artists ADD COLUMN page_at INTEGER;
  ALTER TABLE artists ADD COLUMN page_ok INTEGER;
  ALTER TABLE artists ADD COLUMN page_songs INTEGER;
  CREATE INDEX artists_page ON artists(page_at);`,
  // v10: the artist crawl's songs wait last, most popular first (weight).
  `ALTER TABLE jobs ADD COLUMN weight INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX jobs_crawl ON jobs(reason, state, weight);`,
  // v11: Spotify metadata per song (spotify_id NULL = looked, no match).
  `CREATE TABLE spotify_tracks (
    video_id TEXT PRIMARY KEY, spotify_id TEXT, isrc TEXT, popularity INTEGER, explicit INTEGER,
    release_date TEXT, album_id TEXT, album_name TEXT, album_type TEXT, track_number INTEGER,
    score REAL, checked_at INTEGER
  );
  CREATE TABLE spotify_artists (
    spotify_id TEXT PRIMARY KEY, name TEXT, genres_json TEXT, popularity INTEGER,
    followers INTEGER, fetched_at INTEGER
  );
  CREATE TABLE spotify_track_artists (
    video_id TEXT, spotify_artist_id TEXT, position INTEGER,
    PRIMARY KEY (video_id, spotify_artist_id)
  );
  CREATE INDEX spotify_tracks_id ON spotify_tracks(spotify_id);
  CREATE INDEX spotify_tracks_isrc ON spotify_tracks(isrc);`,
  // v12: Deezer + iTunes info per song (NULL ids = looked, no match).
  `CREATE TABLE song_info (
    video_id TEXT PRIMARY KEY, deezer_id INTEGER, isrc TEXT, rank INTEGER, bpm REAL,
    release_date TEXT, genre TEXT, album TEXT, itunes_id INTEGER,
    deezer_score REAL, itunes_score REAL, checked_at INTEGER
  );
  CREATE INDEX song_info_isrc ON song_info(isrc);`,
  // v13: picking the next download must not walk the crawl's ~800k jobs.
  `CREATE INDEX IF NOT EXISTS jobs_queued_main ON jobs(next_at) WHERE state='queued' AND reason IS NOT 'crawl';`,
  // v14: Last.fm per song (listeners NULL = looked, not found), similar songs/artists.
  `CREATE TABLE lastfm_tracks (video_id TEXT PRIMARY KEY, mbid TEXT, listeners INTEGER, playcount INTEGER,
    tags_json TEXT, lf_artist TEXT, lf_title TEXT, checked_at INTEGER);
  CREATE TABLE lastfm_similar (video_id TEXT NOT NULL, similar_id TEXT NOT NULL, match REAL,
    PRIMARY KEY (video_id, similar_id));
  CREATE INDEX lastfm_similar_rev ON lastfm_similar(similar_id);
  CREATE TABLE lastfm_similar_names (video_id TEXT NOT NULL, artist TEXT NOT NULL, title TEXT NOT NULL, match REAL,
    PRIMARY KEY (video_id, artist, title));
  CREATE TABLE lastfm_artists (artist_id TEXT PRIMARY KEY, mbid TEXT, listeners INTEGER, playcount INTEGER,
    tags_json TEXT, checked_at INTEGER);
  CREATE TABLE lastfm_artist_similar (artist_id TEXT NOT NULL, similar_id TEXT NOT NULL, match REAL,
    PRIMARY KEY (artist_id, similar_id));
  CREATE INDEX IF NOT EXISTS artists_name_nocase ON artists(name COLLATE NOCASE);`,
  // v15: MusicBrainz + ListenBrainz (mbid NULL = looked, no match), artist aliases for search.
  `CREATE TABLE mb_recordings (video_id TEXT PRIMARY KEY, mbid TEXT, artist_mbids_json TEXT, title TEXT,
    first_release TEXT, length_ms INTEGER, isrcs_json TEXT, score INTEGER,
    lb_listens INTEGER, lb_users INTEGER, lb_checked_at INTEGER, checked_at INTEGER);
  CREATE INDEX mb_recordings_mbid ON mb_recordings(mbid);
  CREATE INDEX mb_recordings_lb ON mb_recordings(checked_at) WHERE mbid IS NOT NULL AND lb_checked_at IS NULL;
  CREATE TABLE mb_artists (artist_id TEXT PRIMARY KEY, mbid TEXT, name TEXT, sort_name TEXT, type TEXT, country TEXT,
    begin TEXT, end TEXT, aliases_json TEXT, genres_json TEXT, checked_at INTEGER);
  CREATE INDEX mb_artists_mbid ON mb_artists(mbid);
  CREATE TABLE mb_aliases (alias_norm TEXT NOT NULL, artist_id TEXT NOT NULL, alias TEXT, locale TEXT,
    PRIMARY KEY (alias_norm, artist_id));
  CREATE TABLE lb_similar (video_id TEXT NOT NULL, similar_id TEXT NOT NULL, score REAL, PRIMARY KEY (video_id, similar_id));
  CREATE INDEX lb_similar_rev ON lb_similar(similar_id);
  CREATE TABLE lb_artist_similar (artist_id TEXT NOT NULL, similar_id TEXT NOT NULL, score REAL, PRIMARY KEY (artist_id, similar_id));
  CREATE INDEX lb_artist_similar_rev ON lb_artist_similar(similar_id);
  CREATE INDEX IF NOT EXISTS lastfm_artist_similar_rev ON lastfm_artist_similar(similar_id);`,
  // v16: audio analysis by the analyzer containers (BPM, key, mood, genres); lease_until = job handed out.
  `CREATE TABLE song_analysis (video_id TEXT PRIMARY KEY, bpm REAL, key TEXT, scale TEXT, key_strength REAL,
    loudness REAL, energy REAL, danceability REAL, happy REAL, sad REAL, relaxed REAL, aggressive REAL, party REAL,
    acoustic REAL, electronic REAL, instrumental REAL, valence REAL, arousal REAL, genres_json TEXT,
    model TEXT, server TEXT, lease_until INTEGER, analyzed_at INTEGER, error TEXT);
  CREATE INDEX song_analysis_lease ON song_analysis(lease_until) WHERE analyzed_at IS NULL;`,
  // v17: Discogs, Odesli links, tags per song. Empty tables only (no backfill here: background tickers fill them).
  // search_fts is created outside the migrations (see #initFts) because its tokenizer depends on the SQLite build.
  `CREATE TABLE discogs_releases (video_id TEXT PRIMARY KEY, release_id INTEGER, master_id INTEGER, year INTEGER,
    genres_json TEXT, styles_json TEXT, country TEXT, label TEXT, checked_at INTEGER);
  CREATE TABLE discogs_artists (artist_id TEXT PRIMARY KEY, discogs_id INTEGER, profile TEXT, checked_at INTEGER);
  CREATE TABLE song_links_ext (video_id TEXT PRIMARY KEY, page_url TEXT, links_json TEXT, fetched_at INTEGER);
  CREATE TABLE song_tags (tag TEXT NOT NULL, video_id TEXT NOT NULL, weight REAL, src TEXT,
    PRIMARY KEY (tag, video_id));
  CREATE INDEX song_tags_video ON song_tags(video_id);
  CREATE INDEX song_tags_tag_w ON song_tags(tag, weight DESC);`,
  // v18: the recommender looks up songs by artist name and plays by listener;
  // without these each lookup read all ~840k songs (up to 30 s, server frozen).
  `CREATE INDEX IF NOT EXISTS songs_artist ON songs(artist);
  CREATE INDEX IF NOT EXISTS plays_uid ON plays(uid, at);`,
  // v19: the dashboard's "failed downloads" list walked all ~834k jobs.
  `CREATE INDEX IF NOT EXISTS jobs_problems ON jobs(updated_at) WHERE state='failed' OR (state='queued' AND attempts>0);`,
  // v20: the artist crawl's next pick sorted every not-yet-fetched artist.
  `CREATE INDEX IF NOT EXISTS artists_page_todo ON artists(first_seen) WHERE page_at IS NULL;`,
  // v21: /mood/songs filters song_analysis by one mood probability (partial = only usable rows).
  ["happy", "sad", "relaxed", "aggressive", "party", "danceability", "energy"].map((c) =>
    `CREATE INDEX IF NOT EXISTS song_analysis_${c} ON song_analysis(${c}) WHERE analyzed_at IS NOT NULL AND error IS NULL;`).join("\n  "),
  // v22: listeners' own answer to "how does this song feel" (one per user and song).
  `CREATE TABLE mood_votes (video_id TEXT NOT NULL, uid TEXT NOT NULL, mood TEXT NOT NULL, at INTEGER, PRIMARY KEY (video_id, uid));
  CREATE INDEX mood_votes_video ON mood_votes(video_id);`,
  // v23: the music video each listener chose for a song (Videos list).
  `CREATE TABLE IF NOT EXISTS video_votes (video_id TEXT NOT NULL, uid TEXT NOT NULL, src_id TEXT NOT NULL,
    title TEXT, at INTEGER, PRIMARY KEY (video_id, uid));
  CREATE INDEX IF NOT EXISTS video_votes_video ON video_votes(video_id);`,
  // v24: missingMeta() used to walk every stored song looking for source_kind
  // IS NULL (17s+ on home), freezing the bot so Telegram and archive stalled.
  // (rowid can't appear in a CREATE INDEX expression.)
  `CREATE INDEX IF NOT EXISTS songs_stored_no_kind ON songs(stored_at)
    WHERE status='stored' AND source_kind IS NULL;`,
  // v25: Bale (and other Bot-API) backup copies need a string file_id; size
  // lets the mirror skip files over the download cap without a getFile call.
  `ALTER TABLE backups ADD COLUMN file_id TEXT;
  ALTER TABLE backups ADD COLUMN size INTEGER;`,
  // v26: the artist crawl never ends: once every known artist is fetched, it
  // re-fetches the oldest pages for new releases (oldest first, no scan).
  `CREATE INDEX IF NOT EXISTS artists_page_old ON artists(page_at) WHERE page_ok=1;`,
  // v27: Persian artists (persian.js), found daily: their songs and pages go first.
  `CREATE TABLE IF NOT EXISTS persian_artists (artist_id TEXT PRIMARY KEY, why TEXT, found_at INTEGER);`,
  // v28: listeners' lyric timing fixes (lyric_timing.js); lyrics.timing_at =
  // when the shared copy's timing was last changed by an accepted fix.
  `CREATE TABLE IF NOT EXISTS lyric_timing (id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT NOT NULL, uid TEXT NOT NULL,
    who TEXT, title TEXT, artist TEXT, sig TEXT NOT NULL, kind TEXT NOT NULL, shift_ms INTEGER, body TEXT NOT NULL,
    status TEXT NOT NULL, decided_by TEXT, decided_at INTEGER, before TEXT, created_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS lyric_timing_song ON lyric_timing(video_id, status);
  CREATE INDEX IF NOT EXISTS lyric_timing_user ON lyric_timing(uid, created_at);
  CREATE INDEX IF NOT EXISTS lyric_timing_status ON lyric_timing(status, created_at);
  ALTER TABLE lyrics ADD COLUMN timing_at INTEGER;
  ALTER TABLE lyrics ADD COLUMN timing_req INTEGER;`,
  // v29: Persian artists read in full (persian_deep.js): every song page,
  // every album and single, redone monthly for new releases.
  `CREATE TABLE IF NOT EXISTS persian_deep (artist_id TEXT PRIMARY KEY, at INTEGER NOT NULL,
    songs INTEGER, albums INTEGER, ok INTEGER, error TEXT);`,
  // v30: which Telegram store target (channel id as text) holds the song's
  // message. NULL = the primary channel (every song stored before targets).
  `ALTER TABLE songs ADD COLUMN tg_chan TEXT;`,
  // v31: recommender v2's precomputed neighbours of played songs (rec_neighbors.js):
  // one row per seed song, a compact text list. LOCAL (catalog_sync.js isLocal:
  // "rec_" tables are never synced): derived data each server rebuilds itself.
  // A rowid table on purpose (catalog_prune.js walks tables by rowid).
  `CREATE TABLE IF NOT EXISTS rec_neighbors (video_id TEXT PRIMARY KEY, built_at INTEGER NOT NULL,
    ver INTEGER NOT NULL DEFAULT 1, n INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL);`,
  // v32: songs taken down (blocked_songs.js). Synced to every copy.
  `CREATE TABLE IF NOT EXISTS blocked_songs (id TEXT PRIMARY KEY, reason TEXT, report_id TEXT, blocked_at INTEGER NOT NULL);`,
];
export const MOOD_COLUMNS = { happy: "happy", sad: "sad", relaxed: "relaxed", aggressive: "aggressive", party: "party", dance: "danceability", energy: "energy" };
const VIDEO_LEASE_MS = 10 * MIN;
const VIDEO_RETRY_MS = HOUR;
const VIDEO_NONE_MS = 7 * 24 * HOUR;
const CTX_RE = /^[a-z_]{1,20}$/;
const CRAWL_OK_MS = 30 * DAY;
const CRAWL_FAIL_MS = DAY;

import { normTitle } from "./lastfm.js";
// Last.fm / MusicBrainz tags that name a genre (not "persian", "seen live", moods…).
const GENRE_WORD = /\b(rap|hip[- ]?hop|trap|drill|grime|pop|rock|metal|punk|indie|jazz|blues|soul|funk|r&b|rnb|disco|house|techno|trance|edm|electronic|electronica|dubstep|drum and bass|ambient|lo-?fi|folk|country|classical|opera|reggae|dancehall|latin|reggaeton|salsa|traditional|sonati|maghami|soundtrack|singer-songwriter|new age|world music|chanson|k-pop|j-pop|bandari)\b/i;
const isGenreTag = (t) => typeof t === "string" && t.length <= 40 && GENRE_WORD.test(t);
/** "persian rap" → "Persian rap", "hip-hop" → "Hip-hop" (kept: "R&B", "K-pop"). */
const niceGenre = (t) => (t === t.toLowerCase() ? t[0].toUpperCase() + t.slice(1) : t);
/** The first genre tag, or a later one that narrows it ("rap" → "Persian rap"). */
const pickGenre = (list) => {
  const g = list.filter(isGenreTag);
  if (!g.length) return null;
  const first = g[0].toLowerCase();
  return g.find((t) => t.toLowerCase() !== first && new RegExp(`\\b${first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i").test(t)) || g[0];
};
const parse = (s, fallback = null) => {
  if (s == null) return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
};
const json = (v) => (v == null ? null : JSON.stringify(v));
const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
const kindCounts = () => Object.fromEntries([...KINDS, "unknown"].map((k) => [k, 0]));

// Short codec name for the quality breakdown.
const codecShort = (codec) => {
  if (!codec) return "Unknown";
  if (codec === "mp4a.40.5") return "HE-AAC";
  if (codec === "mp4a.40.2" || codec === "mp4a.40.02" || codec.startsWith("mp4a")) return "AAC";
  if (codec === "opus") return "Opus";
  return codec;
};
const qualityLabel = (codec, kbps) => {
  const short = codecShort(codec);
  return kbps > 0 ? `${short} ${Math.round(kbps / 16) * 16} kbps` : short;
};

const LYRICS_SYNC = ["none", "line", "word"];
const LYRICS_MAX_BYTES = 400_000;

/**
 * The app's lyrics JSON ({source, sync, score?, lines: [...]}) checked and
 * re-serialised, or null when it isn't one.
 */
export function cleanLyrics(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { source, sync, score, lines } = body;
  if (typeof source !== "string" || !/^[A-Za-z0-9 ._-]{1,40}$/.test(source)) return null;
  if (!LYRICS_SYNC.includes(sync)) return null;
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > 3000) return null;
  if (!lines.every((l) => l && typeof l === "object" && !Array.isArray(l))) return null;
  const out = { source, sync, ...(typeof score === "number" && score >= 0 && score <= 1 ? { score } : {}), lines };
  const text = JSON.stringify(out);
  return Buffer.byteLength(text) <= LYRICS_MAX_BYTES ? text : null;
}

/** Identity of a set of lyrics: source + the words (timings ignored). */
export function lyricsSig(text) {
  const { source, lines } = JSON.parse(text);
  const words = lines.map((l) => String(l.x ?? l.text ?? "")).join("\n");
  return `${source}|${createHash("sha1").update(words).digest("hex").slice(0, 16)}`;
}

const JOB_ORDER = ["play", "retry", "next", "interest", "prefetch", "crawl"];
/** SQL rank of a job's reason (lower runs first). */
const JOB_PRIORITY = `CASE reason ${JOB_ORDER.map((r, i) => `WHEN '${r}' THEN ${i >= 1 ? i - 1 : 0}`).join(" ")} ELSE 9 END`;
const jobPriority = (reason) => Math.max(0, JOB_ORDER.indexOf(reason) - 1);

/**
 * A song's title without "(feat. ...)", "[Official Video]", "ft ..." or the
 * artist's own name ("Artist - Title", "Title - Artist"), for comparing copies.
 */
export function baseTitle(title, artistNames = new Set()) {
  const s = String(title ?? "").replace(/[([{【].*?[)\]}】]/g, " ").replace(/[([{].*$/, " ");
  const parts = s.split(/\s[-–—|:]\s|\s[-–—]|[-–—]\s/)
    .map((p) => normSearch(p.replace(/\b(ft|feat|featuring|prod|by)\b.*$/i, " ")))
    .filter(Boolean);
  const kept = parts.filter((p) => !artistNames.has(p));
  return (kept[0] ?? parts[0] ?? "").trim();
}

const OTHER_VERSION_RE = /\b(live|unplugged|acoustic|remix|cover|karaoke|teaser|trailer|behind the scenes)\b|لایو|آنپلاگد|ریمیکس|کاور|تیزر/i;

const BALE_DONE_MARGIN_MS = 30 * 60_000;
const SLOW_QUERY_MS = Number(process.env.SLOW_QUERY_MS) || 300;

/**
 * node:sqlite is synchronous: a slow statement freezes the whole server. Log
 * every statement slower than SLOW_QUERY_MS with its SQL, so the culprit is
 * named in the logs instead of guessed.
 */
function watchSlowQueries(db) {
  const slow = (sql, ms) => console.error(`[slow-sql] ${Math.round(ms)} ms ${String(sql).replace(/\s+/g, " ").slice(0, 160)}`);
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const st = prepare(sql);
    for (const m of ["all", "get", "run"]) {
      const f = st[m].bind(st);
      st[m] = (...a) => {
        const t = performance.now();
        try { return f(...a); } finally {
          const ms = performance.now() - t;
          if (ms > SLOW_QUERY_MS) slow(sql, ms);
        }
      };
    }
    return st;
  };
  const exec = db.exec.bind(db);
  db.exec = (sql) => {
    const t = performance.now();
    try { return exec(sql); } finally {
      const ms = performance.now() - t;
      if (ms > SLOW_QUERY_MS) slow(sql, ms);
    }
  };
}

/**
 * A song's artists for cards: the tracks table's [{name, id}] first (YouTube
 * Music, with channel ids); archived songs keep plain names ["A", "B"] from
 * yt-dlp. Unnamed and repeated entries are dropped.
 */
function cardArtists(tracksJson, songsJson) {
  const out = [];
  const seen = new Set();
  for (const src of [tracksJson, songsJson]) {
    for (const a of parse(src, [])) {
      const name = typeof a === "string" ? a : a?.name;
      const key = String(name ?? "").trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ id: typeof a === "object" ? a?.id ?? null : null, name: String(name).trim() });
    }
    if (out.length) break;
  }
  return out.slice(0, 6);
}

export class Catalog {
  /**
   * Artists with at least [min] plays since [since], most played first.
   * Small pieces with pauses between them: as one join this froze the server
   * for 30-80 s every hour on a cold cache, and audio streams on this thread.
   */
  async topPlayedArtists(since, { min = 3, limit = 40, chunk = 100, pauseMs = 50 } = {}) {
    const songs = this.#sql("SELECT video_id id, COUNT(*) n FROM plays WHERE at > ? GROUP BY video_id").all(since);
    const counts = new Map();
    for (let i = 0; i < songs.length; i += chunk) {
      const part = songs.slice(i, i + chunk);
      const plays = new Map(part.map((s) => [s.id, s.n]));
      const marks = part.map(() => "?").join(",");
      const rows = this.db.prepare(`SELECT video_id, artist_id FROM song_artists WHERE video_id IN (${marks})`).all(...part.map((s) => s.id));
      for (const r of rows) counts.set(r.artist_id, (counts.get(r.artist_id) ?? 0) + plays.get(r.video_id));
      if (i + chunk < songs.length) await new Promise((done) => setTimeout(done, pauseMs));
    }
    return [...counts].filter(([, n]) => n >= min).sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id, n]) => ({ id, n }));
  }

  /** ftsTokenizer: override (tests) e.g. "unicode61 remove_diacritics 2" to force the fallback. */
  constructor(file, { ftsTokenizer, readOnly = false } = {}) {
    this.file = file;
    if (readOnly) {
      // A second, read-only connection (stats worker): no migrations, no writes.
      this.db = new DatabaseSync(file, { readOnly: true });
      const fts = this.db.prepare("SELECT sql FROM sqlite_master WHERE name='search_fts'").get();
      this.ftsMode = fts ? (/trigram/i.test(fts.sql) ? "trigram" : "unicode61") : null;
      this.blocked = new BlockList(this.db);
      return;
    }
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    // synchronous=NORMAL: in WAL mode a commit no longer waits for a disk sync
    // (only checkpoints do). On home's slow disk those syncs froze the whole
    // server for ~30 s, cutting audio. A power cut can lose the last commits,
    // never corrupt the database.
    // journal_size_limit: after a checkpoint the WAL file shrinks back to
    // 64 MB (it stayed at its biggest ever, 438 MB, on Germany's 38 GB disk).
    // busy_timeout: wait a moment for another writer (catalog_prune.js runs
    // beside the bot) instead of failing the request at once.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA journal_size_limit = 67108864; PRAGMA busy_timeout = 2000;");
    watchSlowQueries(this.db);
    this.#migrate();
    this.#initFts(ftsTokenizer);
    this.blocked = new BlockList(this.db);
    // The queue index is built a couple of minutes after start, not during it.
    this.#scheduleIndexes();
  }

  /** "trigram", "unicode61" or null (no fts5). Chosen at runtime, remembered by the table's own SQL. */
  ftsMode = null;
  #ftsDone = false;

  #initFts(want) {
    const db = this.db;
    const exists = db.prepare("SELECT sql FROM sqlite_master WHERE name='search_fts'").get();
    const mode = (sql) => (/trigram/i.test(sql) ? "trigram" : "unicode61");
    if (exists) { this.ftsMode = mode(exists.sql); return; }
    const tries = want ? [want] : ["trigram", "unicode61 remove_diacritics 2"];
    if (!want || want === "trigram") tries.push("unicode61 remove_diacritics 2");
    for (const tok of tries) {
      try {
        db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(video_id UNINDEXED, title, artists, tokenize='${tok}')`);
        this.ftsMode = mode(tok);
        return;
      } catch { /* try the next tokenizer */ }
    }
  }

  #migrate() {
    const db = this.db;
    db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");
    const row = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
    for (let v = row ? Number(row.value) : 0; v < MIGRATIONS.length; v++) {
      db.exec("BEGIN");
      try {
        db.exec(MIGRATIONS[v]);
        db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('schema_version',?)").run(String(v + 1));
        db.exec("COMMIT");
      } catch (e) { db.exec("ROLLBACK"); throw e; }
    }
  }

  // Run fn inside a transaction (rolls back on throw). IMMEDIATE: a deferred
  // BEGIN that later needs to write fails at once with "database is locked"
  // when another connection wrote meanwhile (busy_timeout doesn't apply);
  // IMMEDIATE waits for the lock up front (2026-12-24, prune beside the bot).
  #tx(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try { const r = fn(); this.db.exec("COMMIT"); return r; }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }

  #q = new Map();
  #cursor = {}; // per enricher: last tracks rowid handed out
  #cursorIdle = {};
  #sql(text) {
    let s = this.#q.get(text);
    if (!s) this.#q.set(text, (s = this.db.prepare(text)));
    return s;
  }

  #song(row) {
    if (!row) return null;
    return {
      videoId: row.video_id, status: row.status, title: row.title, artist: row.artist,
      artists: parse(row.artists_json, []), album: row.album, year: row.year,
      durationS: row.duration_s, isrc: row.isrc, ytChannelId: row.yt_channel_id,
      ytChannel: row.yt_channel, thumbUrl: row.thumb_url, tags: parse(row.tags_json, []),
      categories: parse(row.categories_json, []), msgId: row.tg_msg_id, chan: row.tg_chan ?? null, size: row.tg_size,
      mime: row.mime, codec: row.codec, bitrateKbps: row.bitrate_kbps,
      sourceKind: row.source_kind,
      quality: {
        label: row.quality_label, codec: row.codec, bitrateKbps: row.bitrate_kbps,
        sampleRate: row.sample_rate, channels: row.channels, formatId: row.format_id,
        container: row.container,
      },
      sourceServer: row.source_server, createdAt: row.created_at, storedAt: row.stored_at,
      plays: row.plays, lastPlayedAt: row.last_played_at, error: row.error,
      meta: parse(row.meta_json, {}),
    };
  }

  lookup(videoId) {
    return this.#song(this.#sql("SELECT * FROM songs WHERE video_id=?").get(videoId));
  }

  /** Whether this copy knows the song at all (home is thinned: catalog_prune.js). */
  has(videoId) {
    return Boolean(this.#sql("SELECT 1 FROM songs WHERE video_id=? UNION ALL SELECT 1 FROM tracks WHERE video_id=? LIMIT 1").get(videoId, videoId));
  }

  /**
   * An archived copy of the same song, for one YouTube won't give (18+,
   * removed): same artist, same title once "(feat. ...)", "[Official ...]"
   * and the artist's name are taken out, length within 5 s, and not a
   * live/remix/cover unless the song itself is one. Closest length wins.
   */
  standInFor(videoId, now = Date.now()) {
    // ~100 ms of lookups: remembered an hour per song (it's asked on every play).
    const hit = this.#standIns.get(videoId);
    if (hit && now - hit.at < 3600_000 && !this.blocked.has(hit.song?.videoId)) return hit.song;
    const song = this.#findStandIn(videoId);
    if (this.#standIns.size > 500) this.#standIns.clear();
    this.#standIns.set(videoId, { at: now, song });
    return song;
  }
  #standIns = new Map();

  #findStandIn(videoId) {
    const me = this.#sql(`SELECT s.title, s.artist, s.duration_s, t.title t_title, t.artists_json, t.duration_s t_dur
      FROM songs s LEFT JOIN tracks t ON t.video_id=s.video_id WHERE s.video_id=?`).get(videoId)
      ?? this.#sql("SELECT NULL title, NULL artist, NULL duration_s, title t_title, artists_json, duration_s t_dur FROM tracks WHERE video_id=?").get(videoId);
    if (!me) return null;
    const artists = parse(me.artists_json, []);
    const names = new Set([me.artist, ...artists.map((a) => a?.name)].filter(Boolean).map((n) => normSearch(n)));
    const ids = new Set([
      ...artists.map((a) => a?.id).filter(Boolean),
      ...this.#sql("SELECT artist_id FROM song_artists WHERE video_id=?").all(videoId).map((r) => r.artist_id),
    ]);
    const title = me.t_title || me.title;
    const want = baseTitle(title, names);
    if (want.length < 2) return null;
    const dur = me.duration_s ?? me.t_dur;
    const other = OTHER_VERSION_RE.test(title || "");
    const seen = new Set([videoId]);
    let best = null;
    const consider = (r) => {
      if (seen.has(r.video_id)) return;
      seen.add(r.video_id);
      if (r.status !== "stored" || !r.tg_msg_id || this.blocked.has(r.video_id)) return;
      const t = r.t_title || r.title;
      if (!t || OTHER_VERSION_RE.test(t) !== other) return;
      if (baseTitle(t, names) !== want) return;
      const d = r.duration_s ?? r.t_dur;
      const diff = dur != null && d != null ? Math.abs(d - dur) : 0;
      if (diff > 5) return;
      if (!best || diff < best.diff) best = { id: r.video_id, diff };
    };
    const cols = `s.video_id, s.status, s.tg_msg_id, s.title, s.duration_s, t.title t_title, t.duration_s t_dur`;
    for (const id of ids) {
      for (const r of this.#sql(`SELECT ${cols} FROM song_artists sa JOIN songs s ON s.video_id=sa.video_id
        LEFT JOIN tracks t ON t.video_id=s.video_id WHERE sa.artist_id=? LIMIT 3000`).all(id)) consider(r);
    }
    for (const n of new Set([me.artist, ...artists.map((a) => a?.name)].filter(Boolean))) {
      for (const r of this.#sql(`SELECT ${cols} FROM songs s LEFT JOIN tracks t ON t.video_id=s.video_id
        WHERE s.artist=? LIMIT 3000`).all(n)) consider(r);
    }
    return best ? { ...this.lookup(best.id), standInFor: videoId } : null;
  }

  /** Which of [videoIds] are stored in the channel (at most 200 asked). */
  archivedIds(videoIds) {
    const ids = [...new Set(videoIds)].filter((id) => /^[A-Za-z0-9_-]{11}$/.test(id)).slice(0, 200);
    if (!ids.length) return [];
    // No status in the WHERE: with it the planner walked the songs_status
    // index (every stored song, 8-13 s) instead of the video_id primary key.
    return this.#sql(`SELECT video_id, status FROM songs WHERE video_id IN (${ids.map(() => "?").join(",")})`)
      .all(...ids)
      .filter((r) => r.status === "stored")
      .map((r) => r.video_id);
  }

  // Stored songs with no source kind yet, oldest first.
  // Uses songs_stored_no_kind (partial) so home doesn't scan the whole catalog.
  missingMeta(limit = 20) {
    // INDEXED BY: left alone, the planner walked songs_stored_at through every
    // stored song to find the few without a kind (11 s).
    return this.#sql(`SELECT video_id FROM songs INDEXED BY songs_stored_no_kind
      WHERE status='stored' AND source_kind IS NULL
      ORDER BY stored_at LIMIT ?`).all(limit).map((r) => r.video_id);
  }

  // Jobs whose lease ran out go back to the queue.
  #reap(now) {
    this.#sql(`UPDATE jobs SET state='queued', server=NULL, lease_until=NULL, updated_at=?
      WHERE state='running' AND lease_until<=?`).run(now, now);
  }

  #ensureSong(videoId, now) {
    this.#sql("INSERT OR IGNORE INTO songs(video_id,status,created_at) VALUES(?,'pending',?)").run(videoId, now);
  }

  // Excluded servers still within the 24 h window.
  #blocked(job, now) {
    return parse(job.excluded_json, []).filter((e) => e.at > now - EXCLUDE_MS).map((e) => e.server);
  }

  // Artists a server's country refuses (Germany and much Persian music): after
  // two refusals that server stops getting the artist's background songs, which
  // otherwise use up its hour asking YouTube for songs it can't have. In memory,
  // forgotten daily (and on restart), so an artist gets another chance.
  #refused = new Map(); // server -> Map(artistId -> count)
  #refusedSince = 0;

  #noteRefused(server, videoId, now) {
    if (now - this.#refusedSince > REFUSED_RESET_MS) {
      this.#refused.clear();
      this.#refusedSince = now;
    }
    const a = this.firstArtistId(videoId);
    if (!a) return;
    let m = this.#refused.get(server);
    if (!m) this.#refused.set(server, (m = new Map()));
    if (m.size < 50_000) m.set(a, (m.get(a) || 0) + 1);
  }

  #refusedFor(server, videoId, now = Date.now()) {
    if (now - this.#refusedSince > REFUSED_RESET_MS) return false; // forgotten daily even when nothing new is refused
    const m = this.#refused.get(server);
    if (!m?.size) return false;
    const a = this.firstArtistId(videoId);
    return !!a && (m.get(a) || 0) >= 2;
  }

  claim(videoId, server, now = Date.now()) {
    if (this.blocked.has(videoId)) return { action: "blocked" };
    return this.#tx(() => {
      this.#reap(now);
      const song = this.lookup(videoId);
      if (song?.status === "stored") return { action: "stored", song };
      // YouTube won't give it (18+, removed): another archived copy of the same song plays instead.
      if (song?.status === "unavailable") return { action: "unavailable", standIn: this.standInFor(videoId) };
      const job = this.#sql("SELECT * FROM jobs WHERE video_id=?").get(videoId);
      if (job?.state === "running" && job.lease_until > now && job.server !== server) {
        return { action: "wait", server: job.server };
      }
      this.#ensureSong(videoId, now);
      this.#sql("UPDATE songs SET status='pending' WHERE video_id=? AND status='failed'").run(videoId);
      this.#sql(`INSERT INTO jobs(video_id,state,server,lease_until,reason,created_at,updated_at)
        VALUES(?, 'running', ?, ?, 'play', ?, ?)
        ON CONFLICT(video_id) DO UPDATE SET state='running', server=excluded.server,
          lease_until=excluded.lease_until, updated_at=excluded.updated_at`)
        .run(videoId, server, now + LEASE_MS, now, now);
      return { action: "download" };
    });
  }

  stored(videoId, info = {}, now = Date.now()) {
    const q = info.quality ?? {};
    // New for the analyzer: offered next without a scan of every song.
    this.#analysisNew.add(videoId);
    if (this.#analysisNew.size > 5000) this.#analysisNew.delete(this.#analysisNew.values().next().value);
    return this.#tx(() => {
      this.#ensureSong(videoId, now);
      // COALESCE keeps existing values where info has none.
      this.#sql(`UPDATE songs SET status='stored', stored_at=?, error=NULL,
        title=COALESCE(?,title), artist=COALESCE(?,artist), artists_json=COALESCE(?,artists_json),
        album=COALESCE(?,album), year=COALESCE(?,year), duration_s=COALESCE(?,duration_s),
        isrc=COALESCE(?,isrc), yt_channel_id=COALESCE(?,yt_channel_id), yt_channel=COALESCE(?,yt_channel),
        thumb_url=COALESCE(?,thumb_url), tags_json=COALESCE(?,tags_json),
        categories_json=COALESCE(?,categories_json), tg_msg_id=COALESCE(?,tg_msg_id),
        tg_chan=CASE WHEN ? IS NULL THEN tg_chan ELSE NULLIF(?, '') END,
        tg_size=COALESCE(?,tg_size), mime=COALESCE(?,mime), codec=COALESCE(?,codec),
        bitrate_kbps=COALESCE(?,bitrate_kbps), source_server=COALESCE(?,source_server),
        meta_json=COALESCE(?,meta_json), source_kind=COALESCE(?,source_kind),
        quality_label=COALESCE(?,quality_label), sample_rate=COALESCE(?,sample_rate),
        channels=COALESCE(?,channels), format_id=COALESCE(?,format_id), container=COALESCE(?,container)
        WHERE video_id=?`).run(
        now, info.title ?? null, info.artist ?? null, json(info.artists), info.album ?? null,
        info.year ?? null, info.durationS ?? null, info.isrc ?? null, info.ytChannelId ?? null,
        info.ytChannel ?? null, info.thumbUrl ?? null, json(info.tags), json(info.categories),
        info.msgId ?? null, info.msgId == null ? null : String(info.chan ?? ""), info.msgId == null ? null : String(info.chan ?? ""), info.size ?? null, info.mime ?? null, q.codecRaw ?? info.codec ?? null,
        q.bitrateKbps ?? info.bitrateKbps ?? null, info.server ?? null, json(info.meta),
        info.sourceKind ?? null, q.label ?? null, q.sampleRate ?? null, q.channels ?? null,
        q.formatId ?? null, q.container ?? null, videoId);
      this.#sql(`UPDATE jobs SET state='done', lease_until=NULL, error=NULL, updated_at=? WHERE video_id=?`)
        .run(now, videoId);
      return this.lookup(videoId);
    });
  }

  failed(videoId, server, error, { blocked = false, unavailable = false, refused = false, later = false } = {}, now = Date.now()) {
    // The server gave the song back untried (busy): no attempt is counted.
    if (later) {
      this.#sql(`UPDATE jobs SET state='queued', server=NULL, lease_until=NULL, next_at=?, updated_at=?
        WHERE video_id=? AND state='running' AND server=?`).run(now + BACKOFF[0], now, videoId, server);
      return;
    }
    if (refused && server) this.#noteRefused(server, videoId, now);
    this.#tx(() => {
      this.#ensureSong(videoId, now);
      this.#sql(`INSERT OR IGNORE INTO jobs(video_id,state,reason,created_at,updated_at)
        VALUES(?, 'queued', 'play', ?, ?)`).run(videoId, now, now);
      const job = this.#sql("SELECT * FROM jobs WHERE video_id=?").get(videoId);
      const msg = error == null ? null : String(error);
      if (unavailable) {
        this.#sql("UPDATE songs SET status='unavailable', error=? WHERE video_id=?").run(msg, videoId);
        this.#sql(`UPDATE jobs SET state='failed', server=NULL, lease_until=NULL, error=?, updated_at=?
          WHERE video_id=?`).run(msg, now, videoId);
        return;
      }
      const attempts = job.attempts + 1;
      const dead = attempts >= MAX_ATTEMPTS;
      const excluded = parse(job.excluded_json, []);
      if (blocked && server) excluded.push({ server, at: now });
      // One entry per server: keep the latest.
      const uniq = [...new Map(excluded.map((e) => [e.server, e])).values()];
      const nextAt = now + BACKOFF[Math.min(attempts - 1, BACKOFF.length - 1)];
      this.#sql(`UPDATE jobs SET state=?, attempts=?, next_at=?, server=NULL, lease_until=NULL,
        error=?, excluded_json=?, updated_at=? WHERE video_id=?`)
        .run(dead ? "failed" : "queued", attempts, nextAt, msg, JSON.stringify(uniq), now, videoId);
      if (dead) this.#sql("UPDATE songs SET status='failed', error=? WHERE video_id=?").run(msg, videoId);
      else this.#sql("UPDATE songs SET error=? WHERE video_id=? AND status!='stored'").run(msg, videoId);
    });
  }

  /**
   * Indexes built in the background, one at a time, a few minutes after start
   * (never during startup): each is a single scan of its table that blocks the
   * event loop while it runs, and the queries that need them check for them
   * and fall back (or skip a tier) until they exist.
   *   jobs_queued_prio  jobs: queued non-crawl jobs by (reason, created_at).
   *                     ~830k-row scan, several seconds.
   *   songs_played      songs(plays) WHERE plays>0: the played songs only.
   *                     Scan of the songs table (~840k rows), est. 10-60 s on home's disk.
   *   artists_failed    artists(page_ok) WHERE page_ok=0: a few thousand rows.
   *                     Scan of the artists table, est. 3-6 s.
   *   spotify_tracks_release  spotify_tracks(release_date): "New" by release
   *                     date without sorting them all. A few seconds.
   * CATALOG_BG_INDEX=0 turns the timers off (build them offline with sqlite3
   * using the same CREATE INDEX statements instead).
   */
  static BG_INDEXES = [
    ["jobs_queued_prio", `CREATE INDEX IF NOT EXISTS jobs_queued_prio ON jobs(reason, created_at)
        WHERE state='queued' AND reason IS NOT 'crawl'`],
    ["songs_played", "CREATE INDEX IF NOT EXISTS songs_played ON songs(plays) WHERE plays>0"],
    ["artists_failed", "CREATE INDEX IF NOT EXISTS artists_failed ON artists(page_ok) WHERE page_ok=0"],
    ["spotify_tracks_release", `CREATE INDEX IF NOT EXISTS spotify_tracks_release ON spotify_tracks(release_date)
        WHERE spotify_id IS NOT NULL AND release_date IS NOT NULL`],
  ];

  #haveIndex = new Set();
  #prioIndex = false;

  #checkIndexes() {
    try {
      for (const r of this.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all()) {
        if (Catalog.BG_INDEXES.some(([n]) => n === r.name)) this.#haveIndex.add(r.name);
      }
    } catch { /* keep what is known */ }
    this.#prioIndex = this.#haveIndex.has("jobs_queued_prio");
    return this.#haveIndex.size === Catalog.BG_INDEXES.length;
  }

  #scheduleIndexes() {
    if (this.#checkIndexes() || process.env.CATALOG_BG_INDEX === "0") return;
    let delay = 120_000;
    for (const [name] of Catalog.BG_INDEXES) {
      if (this.#haveIndex.has(name)) continue;
      setTimeout(() => this.ensureIndex(name), delay).unref();
      delay += 120_000;
    }
  }

  /** Builds one background index (see BG_INDEXES); true when it exists. Safe to repeat. */
  ensureIndex(name) {
    if (this.#haveIndex.has(name)) return true;
    const def = Catalog.BG_INDEXES.find(([n]) => n === name);
    if (!def) return false;
    try {
      this.db.exec(def[1]);
      this.#checkIndexes();
    } catch (e) {
      console.error(`[catalog] ${name}:`, e.message);
    }
    return this.#haveIndex.has(name);
  }

  ensureJobPrioIndex() {
    return this.ensureIndex("jobs_queued_prio");
  }

  /** Same rows and order as the jobs_queued_main query, read tier by tier, at most [cap]. */
  #queuedByTier(now, cap, urgentOnly) {
    const tiers = urgentOnly ? [["play", "retry"], ["next"]] : [["play", "retry"], ["next"], ["interest"], ["prefetch"]];
    const out = [];
    for (const reasons of tiers) {
      if (out.length >= cap) break;
      const parts = [];
      for (const reason of reasons) {
        const desc = reason === "next" || reason === "interest";
        parts.push(...this.#sql(`SELECT *, rowid _rid FROM jobs INDEXED BY jobs_queued_prio
          WHERE state='queued' AND reason IS NOT 'crawl' AND reason=? AND next_at<=?
          ORDER BY ${desc ? "-created_at" : "created_at"}, rowid LIMIT ?`).all(reason, now, cap - out.length));
      }
      if (reasons.length > 1) parts.sort((a, b) => a.created_at - b.created_at || a._rid - b._rid);
      out.push(...parts.slice(0, cap - out.length));
    }
    return out;
  }

  /**
   * Claim up to [limit] queued downloads. Plays and retries first, then
   * songs about to play ("next"), then what listeners opened ("interest",
   * newest first: the freshest intent), then background prefetch.
   * [urgentOnly] skips interest and prefetch (the hourly budget is nearly
   * used up and up-next songs need the room).
   */
  nextJobs(server, limit = 2, now = Date.now(), { urgentOnly = false } = {}) {
    return this.#tx(() => {
      this.#reap(now);
      // The artist crawl's songs (hundreds of thousands) are looked at only
      // when nothing else waits, through their own index.
      // LIMIT: tens of thousands wait (prefetch); reading them all on every
      // call, for several servers at once, ran home out of memory (crash
      // loop every ~40 s, 2026-11-29). A few hundred cover blocked/refused ones.
      const rows = this.#prioIndex
        ? this.#queuedByTier(now, limit * 50 + 200, urgentOnly)
        : this.#sql(`SELECT * FROM jobs INDEXED BY jobs_queued_main
        WHERE state='queued' AND next_at<=? AND reason IS NOT 'crawl'
        ${urgentOnly ? "AND reason IN ('play','retry','next')" : ""}
        ORDER BY ${JOB_PRIORITY},
          CASE WHEN reason IN ('next','interest') THEN -created_at ELSE created_at END, rowid
        LIMIT ?`).all(now, limit * 50 + 200);
      const picked = [];
      const take = (job) => {
        if (picked.length >= limit || this.#blocked(job, now).includes(server)) return;
        if (this.blocked.has(job.video_id)) return;
        if ((job.reason === "crawl" || job.reason === "prefetch") && this.#refusedFor(server, job.video_id, now)) return;
        this.#sql(`UPDATE jobs SET state='running', server=?, lease_until=?, updated_at=? WHERE video_id=?`)
          .run(server, now + LEASE_MS, now, job.video_id);
        picked.push(job.video_id);
      };
      // Persian songs (crawl jobs weighted PERSIAN_WEIGHT+, see persian.js):
      // after what listeners asked for, before prefetch and the rest of the crawl.
      let persianDone = urgentOnly;
      const takePersian = () => {
        persianDone = true;
        if (picked.length >= limit) return;
        const rows = this.#sql(`SELECT * FROM jobs INDEXED BY jobs_crawl
          WHERE reason='crawl' AND state='queued' AND weight>=? AND next_at<=?
          ORDER BY weight DESC LIMIT ?`).all(PERSIAN_WEIGHT, now, (limit - picked.length) * 10 + 20);
        for (const job of rows) take(job);
      };
      for (const job of rows) {
        if (!persianDone && jobPriority(job.reason) >= jobPriority("prefetch")) takePersian();
        take(job);
      }
      if (!persianDone) takePersian();
      if (picked.length < limit && !urgentOnly) {
        // Straight down the (reason, state, weight) index: stops after a few rows.
        const crawl = this.#sql(`SELECT * FROM jobs INDEXED BY jobs_crawl
          WHERE reason='crawl' AND state='queued' AND next_at<=?
          ORDER BY weight DESC LIMIT ?`).all(now, (limit - picked.length) * 10 + 20);
        for (const job of crawl) take(job);
      }
      return picked;
    });
  }

  /** [weights]: video id → weight (crawl jobs: higher goes first). */
  enqueue(videoIds, reason = "prefetch", now = Date.now(), weights = null) {
    return this.#tx(() => {
      let n = 0;
      for (const id of new Set(videoIds)) {
        if (this.blocked.has(id)) continue;
        if (this.lookup(id)) {
          // Already waiting with a lower priority: move it up, as fresh.
          const r = this.#sql(`UPDATE jobs SET reason=?, created_at=?, updated_at=?
            WHERE video_id=? AND state='queued' AND ${JOB_PRIORITY} > ${jobPriority(reason)}`)
            .run(reason, now, now, id);
          n += Number(r.changes);
          continue;
        }
        this.#ensureSong(id, now);
        this.#sql(`INSERT INTO jobs(video_id,state,reason,created_at,updated_at,weight)
          VALUES(?, 'queued', ?, ?, ?, ?)`).run(id, reason, now, now, Math.round(weights?.get?.(id) ?? 0));
        n++;
      }
      return n;
    });
  }

  retry(videoId, now = Date.now()) {
    if (this.blocked.has(videoId)) return false;
    return this.#tx(() => {
      const job = this.#sql("SELECT state FROM jobs WHERE video_id=?").get(videoId);
      if (!job || !["failed", "queued"].includes(job.state)) return false;
      this.#sql(`UPDATE jobs SET state='queued', next_at=?, attempts=0, excluded_json='[]',
        server=NULL, lease_until=NULL, reason='retry', error=NULL, updated_at=? WHERE video_id=?`)
        .run(now, now, videoId);
      this.#sql("UPDATE songs SET status='pending', error=NULL WHERE video_id=? AND status IN ('failed','pending','unavailable')")
        .run(videoId);
      return true;
    });
  }

  recordPlays(events) {
    this.#tx(() => {
      for (const e of events) {
        if (e.ctx === DONT_COUNT) continue; // from a server of an earlier version
        const at = e.at ?? Date.now();
        const ctx = typeof e.ctx === "string" && CTX_RE.test(e.ctx) ? e.ctx : null;
        this.#sql("INSERT INTO plays(video_id,at,server,source,uid,ctx) VALUES(?,?,?,?,?,?)")
          .run(e.videoId, at, e.server ?? null, e.source ?? null, e.uid ?? null, ctx);
        this.#sql(`UPDATE songs SET plays=plays+1, last_played_at=MAX(COALESCE(last_played_at,0),?)
          WHERE video_id=?`).run(at, e.videoId);
      }
    });
  }

  /**
   * Stored songs archived after [since] (stored_at, ms), oldest first. Mirrors
   * keep their own copy, so a song starts without asking home (whose disk can
   * hang for 30 s).
   */
  storedSince(since = 0, limit = 5000) {
    return this.#sql(`SELECT video_id, tg_msg_id, tg_chan, tg_size, stored_at FROM songs INDEXED BY songs_stored_at
      WHERE stored_at > ? AND status='stored' AND tg_msg_id IS NOT NULL ORDER BY stored_at LIMIT ?`)
      .all(since, limit)
      .map((r) => ({ id: r.video_id, msgId: r.tg_msg_id, ...(r.tg_chan ? { chan: r.tg_chan } : {}), size: r.tg_size, at: r.stored_at }));
  }

  // Stored songs not yet copied to the backup channel, oldest first.
  needsBackup(limit = 5) {
    return this.#sql(`SELECT video_id, tg_msg_id, tg_chan FROM songs WHERE status='stored' AND tg_msg_id IS NOT NULL
      AND backup_msg_id IS NULL ORDER BY stored_at, rowid LIMIT ?`).all(limit)
      .map((r) => ({ videoId: r.video_id, msgId: r.tg_msg_id, ...(r.tg_chan ? { chan: r.tg_chan } : {}) }));
  }

  markBackup(videoId, backupMsgId, now = Date.now()) {
    this.#sql("UPDATE songs SET backup_msg_id=?, backup_at=? WHERE video_id=?").run(backupMsgId, now, videoId);
  }

  #video(r) {
    if (!r) return null;
    return {
      videoId: r.video_id, status: r.status, msgId: r.tg_msg_id, size: r.size, width: r.width,
      height: r.height, vcodec: r.vcodec, acodec: r.acodec, durationS: r.duration_s,
      formatId: r.format_id, sourceServer: r.source_server, storedAt: r.stored_at, error: r.error,
      backupMsgId: r.backup_msg_id, backupAt: r.backup_at, leaseServer: r.lease_server,
      leaseUntil: r.lease_until, plays: r.plays,
    };
  }

  videoLookup(videoId) {
    return this.#video(this.#sql("SELECT * FROM videos WHERE video_id=?").get(videoId));
  }

  // For status 'failed', stored_at holds the time of the failure (retry clock).
  videoClaim(videoId, server, now = Date.now()) {
    if (this.blocked.has(videoId)) return { action: "none" };
    return this.#tx(() => {
      const v = this.videoLookup(videoId);
      if (v?.status === "stored") return { action: "stored", video: v };
      // "Requested format" may also mean that a program failed on the server: asked again after a while.
      if (v?.status === "none" && !(/requested format/i.test(v.error || "") && (v.storedAt ?? 0) < now - VIDEO_NONE_MS)) return { action: "none" };
      if (v?.status === "failed" && (v.storedAt ?? 0) > now - VIDEO_RETRY_MS) {
        return { action: "none", failed: true, error: v.error, retryAt: v.storedAt + VIDEO_RETRY_MS };
      }
      if (v?.leaseServer && v.leaseUntil > now && v.leaseServer !== server) {
        return { action: "wait", server: v.leaseServer };
      }
      this.#sql(`INSERT INTO videos(video_id,status,lease_server,lease_until) VALUES(?, 'failed', ?, ?)
        ON CONFLICT(video_id) DO UPDATE SET lease_server=excluded.lease_server, lease_until=excluded.lease_until`)
        .run(videoId, server, now + VIDEO_LEASE_MS);
      return { action: "download" };
    });
  }

  videoStored(videoId, info = {}, now = Date.now()) {
    this.#sql(`INSERT INTO videos(video_id,status,tg_msg_id,size,width,height,vcodec,acodec,duration_s,
        format_id,source_server,stored_at,error,lease_server,lease_until)
      VALUES(?, 'stored', ?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL)
      ON CONFLICT(video_id) DO UPDATE SET status='stored', tg_msg_id=excluded.tg_msg_id, size=excluded.size,
        width=excluded.width, height=excluded.height, vcodec=excluded.vcodec, acodec=excluded.acodec,
        duration_s=excluded.duration_s, format_id=excluded.format_id, source_server=excluded.source_server,
        stored_at=excluded.stored_at, error=NULL, lease_server=NULL, lease_until=NULL`)
      .run(videoId, info.msgId ?? null, info.size ?? null, info.width ?? null, info.height ?? null,
        info.vcodec ?? null, info.acodec ?? null, info.durationS ?? null, info.formatId ?? null,
        info.server ?? null, now);
    return this.videoLookup(videoId);
  }

  videoFailed(videoId, server, error, { none = false } = {}, now = Date.now()) {
    const msg = error == null ? null : String(error);
    this.#sql(`INSERT INTO videos(video_id,status,error,stored_at,source_server) VALUES(?,?,?,?,?)
      ON CONFLICT(video_id) DO UPDATE SET status=excluded.status, error=excluded.error,
        stored_at=excluded.stored_at, lease_server=NULL, lease_until=NULL`)
      .run(videoId, none ? "none" : "failed", msg, now, server ?? null);
  }

  videoPlay(videoId) {
    this.#sql("UPDATE videos SET plays=plays+1 WHERE video_id=?").run(videoId);
  }

  videoNeedsBackup(limit = 5) {
    return this.#sql(`SELECT video_id, tg_msg_id FROM videos WHERE status='stored' AND tg_msg_id IS NOT NULL
      AND backup_msg_id IS NULL ORDER BY stored_at, rowid LIMIT ?`).all(limit)
      .map((r) => ({ videoId: r.video_id, msgId: r.tg_msg_id }));
  }

  videoMarkBackup(videoId, backupMsgId, now = Date.now()) {
    this.#sql("UPDATE videos SET backup_msg_id=?, backup_at=? WHERE video_id=?").run(backupMsgId, now, videoId);
  }

  /** Archived songs/videos not yet copied to [channel]: [{kind, videoId, msgId}]. */
  // Per channel: songs stored before this time are all copied already, so the
  // minute-by-minute check starts there instead of walking every stored song
  // (that walk froze home's disk for up to 50 s). In memory: after a restart
  // the first check walks once.
  #backupFrom = new Map();

  needsBackupIn(channel, limit = 5, now = Date.now()) {
    const ch = String(channel);
    // After restart, don't scan from 0 (that walked the catalog and froze
    // home ~30 s). Only look at the last week until #backupFrom is warm.
    let from = this.#backupFrom.get(ch);
    if (from == null) from = now - 7 * 864e5;
    const songs = this.#sql(`SELECT 'song' kind, video_id, tg_msg_id, tg_chan, stored_at FROM songs s INDEXED BY songs_stored_at
      WHERE stored_at >= ? AND status='stored' AND tg_msg_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM backups b WHERE b.kind='song' AND b.video_id=s.video_id AND b.channel=?)
      ORDER BY stored_at, rowid LIMIT ?`).all(from, ch, limit);
    // Nothing waiting: later checks only look at songs stored from now on.
    this.#backupFrom.set(ch, songs.length ? songs[0].stored_at : now - 60_000);
    const vids = this.#sql(`SELECT 'video' kind, video_id, tg_msg_id FROM videos v WHERE status='stored' AND tg_msg_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM backups b WHERE b.kind='video' AND b.video_id=v.video_id AND b.channel=?)
      ORDER BY stored_at, rowid LIMIT ?`).all(ch, limit);
    return [...songs, ...vids].slice(0, limit).map((r) => ({ kind: r.kind, videoId: r.video_id, msgId: r.tg_msg_id, ...(r.tg_chan ? { chan: r.tg_chan } : {}) }));
  }

  markBackupIn(kind, videoId, channel, msgId, now = Date.now(), { fileId = null, size = null } = {}) {
    this.#sql(`INSERT OR REPLACE INTO backups(kind, video_id, channel, msg_id, at, file_id, size) VALUES(?,?,?,?,?,?,?)`)
      .run(kind, videoId, String(channel), msgId, now, fileId ?? null, size ?? null);
  }

  /**
   * Stored songs not yet mirrored to a Bale (Bot API) channel, only those
   * whose Telegram copy fits [maxBytes] (getFile download cap).
   */
  needsBaleBackup(channel, limit = 3, maxBytes = 20 * 1024 * 1024, now = Date.now()) {
    const ch = String(channel);
    let from = this.#backupFrom.get(ch);
    if (from == null) from = now - 7 * 864e5;
    const songs = this.#sql(`SELECT video_id, tg_msg_id, tg_size, stored_at FROM songs s INDEXED BY songs_stored_at
      WHERE stored_at >= ? AND status='stored' AND tg_msg_id IS NOT NULL
      AND tg_size IS NOT NULL AND tg_size > 0 AND tg_size <= ?
      AND NOT EXISTS (SELECT 1 FROM backups b WHERE b.kind='song' AND b.video_id=s.video_id AND b.channel=?)
      ORDER BY stored_at, rowid LIMIT ?`).all(from, maxBytes, ch, limit);
    this.#backupFrom.set(ch, songs.length ? songs[0].stored_at : now - 60_000);
    return songs.map((r) => ({
      kind: "song",
      videoId: r.video_id,
      msgId: r.tg_msg_id,
      size: r.tg_size,
    }));
  }

  /**
   * The whole archive for the Bale mirror, oldest first, after [cursor]
   * ({at, rowid}; null = from the start): stored songs whose Telegram copy
   * fits [maxBytes] and that [channel] doesn't have yet. Rows carry their
   * cursor, so a song that fails is passed over instead of blocking the walk.
   */
  #baleDoneFrom = new Map(); // channel|maxBytes -> {from: stored_at to restart empty walks from, until}

  baleBacklog(channel, limit = 10, maxBytes = 20 * 1024 * 1024, cursor = null) {
    const q = this.#baleQuery(channel, limit, maxBytes, cursor);
    return this.#baleDone(q, this.#sql(q.sql).all(...q.args));
  }

  /**
   * [baleBacklog] with its walk on a worker thread (own read-only
   * connection): the walk reads up to the whole stored index with a backups
   * lookup per song, 12-15 s on home's disk, and ran every minute on the
   * main thread ("home stalled" all day, 2026-12-19). [runQuery] is
   * (file, sql, args) => Promise<rows>; without it (tests) it runs here.
   */
  async baleBacklogAsync(channel, limit = 10, maxBytes = 20 * 1024 * 1024, cursor = null, runQuery = null) {
    const q = this.#baleQuery(channel, limit, maxBytes, cursor);
    const rows = runQuery && this.file ? await runQuery(this.file, q.sql, q.args) : this.#sql(q.sql).all(...q.args);
    return this.#baleDone(q, rows);
  }

  #baleQuery(channel, limit, maxBytes, cursor) {
    // A walk from the start that found nothing means every fitting song is
    // already copied; reading all stored songs again (a backups lookup
    // for each) took 10-30 s, every pass. Later walks from the start begin
    // where that empty one began (minus a margin): songs stored since have
    // newer stored_at. In memory: after a restart the first walk reads
    // everything once. A full walk is still repeated hourly.
    const key = `${channel}|${maxBytes}`;
    const mark = cursor ? null : this.#baleDoneFrom.get(key);
    const useMark = mark && Date.now() < mark.until;
    const at = cursor?.at ?? (useMark ? mark.from : -1);
    const rowid = cursor?.rowid ?? -1;
    // Row value: walks the index from the cursor (an OR form scanned all of it, ~1.5 s).
    const sql = `SELECT rowid, video_id, tg_msg_id, tg_size, stored_at FROM songs s INDEXED BY songs_stored_at
      WHERE (stored_at, rowid) > (?, ?) AND status='stored' AND tg_msg_id IS NOT NULL
      AND tg_size > 0 AND tg_size <= ?
      AND NOT EXISTS (SELECT 1 FROM backups b WHERE b.kind='song' AND b.video_id=s.video_id AND b.channel=?)
      ORDER BY stored_at, rowid LIMIT ?`;
    return { key, fromStart: !cursor, startedAt: Date.now(), sql, args: [at, rowid, maxBytes, String(channel), limit] };
  }

  #baleDone(q, raw) {
    const rows = raw.map((r) => ({ kind: "song", videoId: r.video_id, msgId: r.tg_msg_id, size: r.tg_size, cursor: { at: r.stored_at, rowid: r.rowid } }));
    if (q.fromStart) {
      if (rows.length) this.#baleDoneFrom.delete(q.key);
      else if (this.#baleDoneFrom.size < 50) {
        this.#baleDoneFrom.set(q.key, { from: Math.max(0, q.startedAt - BALE_DONE_MARGIN_MS), until: q.startedAt + 3600_000 });
      }
    }
    return rows;
  }

  /** Bale (or other Bot-API) copy of a song, if one was recorded. */
  baleCopy(videoId, channel) {
    const r = this.#sql(
      `SELECT msg_id, file_id, size, at FROM backups WHERE kind='song' AND video_id=? AND channel=?`,
    ).get(videoId, String(channel));
    if (!r?.file_id) return null;
    return { msgId: r.msg_id, fileId: r.file_id, size: r.size, at: r.at };
  }

  /** Per channel: {channel, songs, videos} copied, plus totals to copy. */
  backupStats(channels) {
    const songs = this.#sql("SELECT COUNT(*) n FROM songs WHERE status='stored' AND tg_msg_id IS NOT NULL").get().n;
    const videos = this.#sql("SELECT COUNT(*) n FROM videos WHERE status='stored' AND tg_msg_id IS NOT NULL").get().n;
    return {
      songs,
      videos,
      channels: channels.map((c) => ({
        channel: String(c),
        songs: this.#sql("SELECT COUNT(*) n FROM backups WHERE kind='song' AND channel=?").get(String(c)).n,
        videos: this.#sql("SELECT COUNT(*) n FROM backups WHERE kind='video' AND channel=?").get(String(c)).n,
      })),
    };
  }

  /**
   * Bale mirror of the archive: songs copied to [channel] (count, bytes,
   * last 24 h, last copy) against the stored songs that fit Bale's download
   * cap [maxBytes] (bigger ones are never copied). Walks songs: worker only.
   */
  baleStats(channel, maxBytes, now = Date.now()) {
    const ch = String(channel);
    const n = (sql, ...a) => this.#sql(sql).get(...a);
    const copied = n("SELECT COUNT(*) n, COALESCE(SUM(size),0) bytes, MAX(at) last FROM backups WHERE kind='song' AND channel=?", ch);
    const day = n("SELECT COUNT(*) n FROM backups WHERE kind='song' AND channel=? AND at>=?", ch, now - 864e5).n;
    const fit = n(`SELECT COUNT(*) n FROM songs WHERE status='stored' AND tg_msg_id IS NOT NULL
      AND tg_size > 0 AND tg_size <= ?`, maxBytes).n;
    const big = n("SELECT COUNT(*) n FROM songs WHERE status='stored' AND tg_msg_id IS NOT NULL AND tg_size > ?", maxBytes).n;
    return { channel: ch, copied: copied.n, bytes: copied.bytes, lastAt: copied.last ?? null, last24h: day, eligible: fit, tooBig: big, maxBytes };
  }

  /** The matched music video for an audio track: {srcId|null, title, checkedAt} or null (never checked). */
  videoMapGet(videoId) {
    const r = this.#sql("SELECT src_id, title, checked_at, rejected_json FROM video_map WHERE video_id=?").get(videoId);
    if (!r) return null;
    let rejected = [];
    try {
      rejected = JSON.parse(r.rejected_json || "[]");
    } catch {
      rejected = [];
    }
    return { srcId: r.src_id, title: r.title, checkedAt: r.checked_at, rejected };
  }

  /** "Wrong video": remember the current pick as rejected and force a fresh match. */
  videoMapReject(videoId, now = Date.now()) {
    const cur = this.videoMapGet(videoId);
    const rejected = [...new Set([...(cur?.rejected || []), ...(cur?.srcId ? [cur.srcId] : [])])].slice(-20);
    this.#sql(`INSERT INTO video_map(video_id, src_id, title, checked_at, rejected_json) VALUES(?, NULL, NULL, 0, ?)
      ON CONFLICT(video_id) DO UPDATE SET src_id=NULL, title=NULL, checked_at=0, rejected_json=excluded.rejected_json`)
      .run(videoId, JSON.stringify(rejected));
    return rejected;
  }

  /** Forget all matches (keeps rejections) so they're redone with a better matcher. */
  videoMapResetMatches() {
    this.#sql("DELETE FROM video_map WHERE rejected_json IS NULL OR rejected_json='[]'").run();
    this.#sql("UPDATE video_map SET src_id=NULL, title=NULL, checked_at=0").run();
  }

  /**
   * [uid] chose [srcId] as the video for song [videoId]. Once
   * [VIDEO_VOTES_TO_DEFAULT] listeners chose the same video it becomes the
   * song's video for everyone. Returns {votes, isDefault}.
   */
  videoVote(videoId, uid, srcId, title = null, now = Date.now()) {
    this.#sql(`INSERT INTO video_votes(video_id, uid, src_id, title, at) VALUES(?,?,?,?,?)
      ON CONFLICT(video_id, uid) DO UPDATE SET src_id=excluded.src_id, title=excluded.title, at=excluded.at`)
      .run(videoId, uid, srcId, title, now);
    const votes = this.#sql("SELECT COUNT(*) n FROM video_votes WHERE video_id=? AND src_id=?").get(videoId, srcId).n;
    let isDefault = this.videoMapGet(videoId)?.srcId === srcId;
    if (!isDefault && votes >= VIDEO_VOTES_TO_DEFAULT) {
      // A song that is itself the video maps to itself only through a vote.
      this.videoMapSet(videoId, srcId, title, now);
      isDefault = true;
    }
    return { votes, isDefault };
  }

  /** Votes per chosen video for song [videoId], and [uid]'s own choice. */
  videoVotes(videoId, uid = null) {
    const counts = {};
    for (const r of this.#sql("SELECT src_id, COUNT(*) n FROM video_votes WHERE video_id=? GROUP BY src_id").all(videoId)) {
      counts[r.src_id] = r.n;
    }
    const mine = uid ? this.#sql("SELECT src_id FROM video_votes WHERE video_id=? AND uid=?").get(videoId, uid)?.src_id || null : null;
    return { counts, mine };
  }

  videoMapSet(videoId, srcId, title = null, now = Date.now()) {
    this.#sql(`INSERT INTO video_map(video_id, src_id, title, checked_at) VALUES(?,?,?,?)
      ON CONFLICT(video_id) DO UPDATE SET src_id=excluded.src_id, title=excluded.title, checked_at=excluded.checked_at`)
      .run(videoId, srcId, title, now);
  }

  /**
   * Official videos from an artist's page → video matches for that artist's
   * songs with the same title. Never overrides an existing match or a
   * rejected video. Returns how many songs got a match.
   */
  matchArtistVideos(artistId, videos, now = Date.now()) {
    if (!videos?.length) return 0;
    const name = this.#sql("SELECT name FROM artists WHERE id=?").get(artistId)?.name || "";
    const songs = this.#sql(`SELECT t.video_id id, t.title FROM song_artists sa JOIN tracks t ON t.video_id=sa.video_id
      WHERE sa.artist_id=?`).all(artistId);
    let n = 0;
    this.#tx(() => {
      for (const v of videos) {
        const want = splitUploadTitle(v.title, name).title;
        // A live / unplugged / remix video isn't the studio song's video.
        const version = OTHER_VERSION_RE.test(v.title);
        let best = null;
        let bestScore = 0.85;
        for (const s of songs) {
          if (version && !OTHER_VERSION_RE.test(s.title || "")) continue;
          const sc = similarity(s.title, want);
          if (sc >= bestScore) [best, bestScore] = [s, sc];
        }
        if (!best || best.id === v.videoId) continue;
        const cur = this.videoMapGet(best.id);
        if (cur?.srcId || cur?.rejected.includes(v.videoId)) continue;
        this.#sql(`INSERT INTO video_map(video_id, src_id, title, checked_at) VALUES(?,?,?,?)
          ON CONFLICT(video_id) DO UPDATE SET src_id=excluded.src_id, title=excluded.title, checked_at=excluded.checked_at`)
          .run(best.id, v.videoId, v.title, now);
        n++;
      }
    });
    return n;
  }

  /**
   * Stored YouTube Music songs with no video match yet: most played first,
   * then a slow walk over the rest, newest first. (One query grouping every
   * stored song's plays took 15-34 s.) The played tier needs songs_played
   * (background index, see BG_INDEXES); the walk reads at most two windows
   * of 500 songs per call and remembers where it stopped.
   */
  #videoWalk = null; // [stored_at, rowid] of the last song looked at; null = from the newest

  nextVideoMatches(limit = 100) {
    const out = [];
    if (this.#haveIndex.has("songs_played")) {
      out.push(...this.#sql(`SELECT s.video_id FROM songs s INDEXED BY songs_played
        WHERE s.plays>0 AND s.status='stored' AND s.source_kind='ytm_track'
          AND NOT EXISTS (SELECT 1 FROM video_map m WHERE m.video_id=s.video_id)
        ORDER BY s.plays DESC, s.stored_at DESC LIMIT ?`).all(limit).map((r) => r.video_id));
    }
    const seen = new Set(out);
    for (let w = 0; w < 2 && out.length < limit; w++) {
      const [at, rid] = this.#videoWalk ?? [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER];
      const win = this.#sql(`SELECT v.rid, v.stored_at, v.video_id, v.status, v.source_kind, v.plays FROM (
          SELECT rowid rid, stored_at, video_id, status, source_kind, plays FROM songs INDEXED BY songs_stored_at
          WHERE (stored_at, rowid) < (?, ?) ORDER BY stored_at DESC, rowid DESC LIMIT 500) v`).all(at, rid);
      this.#videoWalk = win.length < 500 ? null : [win.at(-1).stored_at, win.at(-1).rid];
      const cand = win.filter((r) => r.status === "stored" && r.source_kind === "ytm_track" && !seen.has(r.video_id) && !out.includes(r.video_id));
      const count = this.#sql("SELECT COUNT(*) n FROM plays WHERE video_id=?");
      for (const r of cand) r.n = r.plays ? r.plays : count.get(r.video_id).n;
      cand.sort((a, b) => b.n - a.n); // stable: newest first among equals
      for (const r of cand) {
        if (out.length >= limit) break;
        if (!this.#sql("SELECT 1 FROM video_map WHERE video_id=?").get(r.video_id)) out.push(r.video_id);
      }
      if (win.length < 500) break; // reached the oldest song: the walk starts over next call
    }
    return out;
  }

  // --- Shared lyrics ----------------------------------------------------

  /** {lyrics (parsed) | null, picked, updatedAt} or null when nobody has looked yet. */
  lyricsGet(videoId) {
    const r = this.#sql("SELECT body, picked, updated_at, timing_at FROM lyrics WHERE video_id=?").get(videoId);
    if (!r) return null;
    return { lyrics: parse(r.body), picked: r.picked === 1, updatedAt: r.updated_at, ...(r.timing_at ? { timingAt: r.timing_at } : {}) };
  }

  /**
   * Lyrics a listener's app sends ([uid]: whose; [picked]: a source they chose).
   * True when they are the shared copy now. Who may change it: lyric_votes.js.
   */
  lyricsPut(videoId, body, { picked = false, uid = null } = {}, now = Date.now()) {
    return this.lyricVotes.put(videoId, body, { picked, uid }, now);
  }

  /** The shared copy as decided (an accepted timing fix). Refused (false) when these lyrics were reported wrong. */
  lyricsSet(videoId, body, now = Date.now()) {
    const text = cleanLyrics(body);
    if (!text) return false;
    const sig = lyricsSig(text);
    const cur = this.#sql("SELECT rejected_json FROM lyrics WHERE video_id=?").get(videoId);
    if (parse(cur?.rejected_json, []).includes(sig)) return false;
    this.#sql(`INSERT INTO lyrics(video_id, body, sig, picked, updated_at) VALUES(?,?,?,1,?)
      ON CONFLICT(video_id) DO UPDATE SET body=excluded.body, sig=excluded.sig, picked=excluded.picked,
        updated_at=excluded.updated_at`)
      .run(videoId, text, sig, now);
    return true;
  }

  /** "Wrong lyrics" from [uid] about [lyrics], or the shared copy: one vote. True when they are gone for everyone. */
  lyricsReject(videoId, lyrics = null, uid = null, now = Date.now()) {
    return this.lyricVotes.wrong(videoId, lyrics, uid, now);
  }

  lyricsStats() {
    return { ...this.#sql("SELECT COALESCE(SUM(body IS NOT NULL),0) songs, COALESCE(SUM(picked),0) picked FROM lyrics").get() };
  }

  videoStats() {
    const r = this.#sql(`SELECT
      COALESCE(SUM(status='stored'),0) stored,
      -- A claim leaves a 'failed' placeholder until the download finishes;
      -- only rows with a recorded failure time count as failed.
      COALESCE(SUM(status='failed' AND stored_at IS NOT NULL),0) failed,
      COALESCE(SUM(status='none'),0) none,
      COALESCE(SUM(CASE WHEN status='stored' THEN size END),0) bytes,
      COALESCE(SUM(plays),0) plays,
      COALESCE(SUM(status='stored' AND backup_msg_id IS NOT NULL),0) backedUp FROM videos`).get();
    return { stored: r.stored, failed: r.failed, none: r.none, bytes: r.bytes, plays: r.plays, backedUp: r.backedUp };
  }

  // Replace the related rows of one video for each kind present in items.
  setRelated(videoId, items) {
    this.#tx(() => {
      for (const kind of new Set(items.map((i) => i.kind))) {
        this.#sql("DELETE FROM related WHERE video_id=? AND kind=?").run(videoId, kind);
      }
      for (const [i, it] of items.entries()) {
        this.#sql("INSERT OR REPLACE INTO related(video_id,related_id,kind,rank) VALUES(?,?,?,?)")
          .run(videoId, it.id, it.kind, it.rank ?? i);
      }
    });
  }

  // Stored songs that still need a graph crawl: never crawled first, then oldest.
  /**
   * Stored songs the song graph should (re)crawl, in archive order: never
   * crawled, crawled over 30 days ago, or failed over a day ago. Walks the
   * stored_at index from a remembered spot (the first song still needed), a
   * few thousand rows at most per call, and starts over at the end. (One
   * query sorting every stored song took 3.8 s, freezing home each time.)
   */
  needsCrawl(limit = 1, now = Date.now()) {
    const page = this.#sql(`SELECT s.rowid r, s.video_id, s.stored_at, c.ok, c.crawled_at FROM songs s INDEXED BY songs_stored_at
      LEFT JOIN crawl c ON c.video_id=s.video_id
      WHERE s.stored_at IS NOT NULL AND (s.stored_at, s.rowid) > (?, ?) AND s.status='stored'
      ORDER BY s.stored_at, s.rowid LIMIT 500`);
    const out = [];
    let [at, row] = this.#crawlFrom;
    let wrapped = false;
    for (let scanned = 0; out.length < limit && scanned < 4000;) {
      const rows = page.all(at, row);
      for (const r of rows) {
        const need = r.crawled_at == null
          || (r.ok === 1 && r.crawled_at <= now - CRAWL_OK_MS)
          || (r.ok !== 1 && r.crawled_at <= now - CRAWL_FAIL_MS);
        if (need) out.push(r.video_id);
        // The spot stays just before the first song still needed.
        else if (!out.length) this.#crawlFrom = [r.stored_at, r.r];
        if (out.length >= limit) break;
      }
      scanned += rows.length;
      if (rows.length < 500) {
        if (wrapped || out.length) break;
        wrapped = true; // the end: once more from the start (stale songs)
        [at, row] = [-1, -1];
        this.#crawlFrom = [-1, -1];
        continue;
      }
      [at, row] = [rows.at(-1).stored_at, rows.at(-1).r];
    }
    return out;
  }
  #crawlFrom = [-1, -1];

  markCrawl(videoId, ok, error = null, now = Date.now()) {
    this.#sql(`INSERT INTO crawl(video_id,crawled_at,ok,error,up_next,related) VALUES(?,?,?,?,0,0)
      ON CONFLICT(video_id) DO UPDATE SET crawled_at=excluded.crawled_at, ok=excluded.ok,
        error=excluded.error`).run(videoId, now, ok ? 1 : 0, ok || error == null ? null : String(error));
  }

  #upsertTrack(t, now) {
    const old = this.ftsMode ? this.#sql("SELECT title, artists_json FROM tracks WHERE video_id=?").get(t.videoId) : null;
    this.#sql(`INSERT INTO tracks(video_id,title,artists_json,album,album_id,year,duration_s,first_seen,last_seen)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(video_id) DO UPDATE SET title=COALESCE(excluded.title,title),
        artists_json=COALESCE(excluded.artists_json,artists_json), album=COALESCE(excluded.album,album),
        album_id=COALESCE(excluded.album_id,album_id), year=COALESCE(excluded.year,year),
        duration_s=COALESCE(excluded.duration_s,duration_s), last_seen=excluded.last_seen`)
      .run(t.videoId, t.title ?? null, t.artists?.length ? json(t.artists) : null, t.album?.name ?? null,
        t.album?.id ?? null, t.year ?? null, t.durationS ?? null, now, now);
    if (this.ftsMode) {
      const r = this.#sql("SELECT rowid r, title, artists_json FROM tracks WHERE video_id=?").get(t.videoId);
      if (r && (!old || old.title !== r.title || old.artists_json !== r.artists_json)) this.#ftsPut(r.r, t.videoId, r.title, r.artists_json);
    }
    for (const [i, a] of (t.artists ?? []).entries()) {
      if (!a?.id) continue;
      this.#upsertArtist(a, now);
      this.#sql("INSERT OR REPLACE INTO song_artists(video_id,artist_id,position) VALUES(?,?,?)")
        .run(t.videoId, a.id, i);
    }
  }

  #upsertArtist(a, now) {
    this.#sql(`INSERT INTO artists(id,name,subscribers,first_seen,last_seen) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=COALESCE(excluded.name,name),
        subscribers=COALESCE(excluded.subscribers,subscribers), last_seen=excluded.last_seen`)
      .run(a.id, a.name ?? null, a.subscribers ?? null, now, now);
  }

  // ---- Artist pages (artist_crawl.js) ----

  /** Artists known since before [cutoff] whose page hasn't been fetched. */
  #persianIdleUntil = 0;

  nextArtistPages(limit = 1, cutoff = Date.now()) {
    // Persian artists first (persian.js).
    // CROSS JOIN: walk the (short) Persian list, not every artist without a
    // page (a plain JOIN took 721 ms on home, every 8 s).
    // Nothing due last time: don't look again for 30 s (it cost 0.4 s, every 8 s).
    const nowMs = Date.now();
    let persian = [];
    if (nowMs >= this.#persianIdleUntil) {
      persian = this.#sql(`SELECT p.artist_id id FROM persian_artists p CROSS JOIN artists a ON a.id=p.artist_id
      WHERE a.page_at IS NULL AND a.first_seen<=? LIMIT ?`).all(cutoff, limit).map((r) => r.id);
      this.#persianIdleUntil = persian.length ? 0 : nowMs + 30_000;
    }
    if (persian.length >= limit) return persian;
    return [...persian, ...this.#sql(`SELECT id FROM artists INDEXED BY artists_page_todo WHERE page_at IS NULL AND first_seen<=?
      ORDER BY first_seen, rowid LIMIT ?`).all(cutoff, limit).map((r) => r.id).filter((id) => !persian.includes(id))].slice(0, limit);
  }

  // ---- Persian artists (persian.js) ----

  /** Replace the Persian artist list: [[id, why], ...]. */
  setPersianArtists(list, now = Date.now()) {
    this.#tx(() => {
      this.#persianIdleUntil = 0;
      this.#sql("DELETE FROM persian_artists").run();
      const ins = this.#sql("INSERT OR IGNORE INTO persian_artists(artist_id,why,found_at) VALUES(?,?,?)");
      for (const [id, why] of list) ins.run(id, why, now);
    });
  }

  /**
   * The next Persian artist to read in full: never read first, then the
   * longest ago (before [before]); the most subscribed first. Null: none due.
   */
  persianDeepNext(before, retryBefore = before) {
    const r = this.#sql(`SELECT p.artist_id id FROM persian_artists p
      LEFT JOIN artists a ON a.id = p.artist_id LEFT JOIN persian_deep d ON d.artist_id = p.artist_id
      WHERE d.at IS NULL OR d.at < ? OR (d.ok = 0 AND d.at < ?)
      ORDER BY (d.at IS NOT NULL), COALESCE(a.subscribers, 0) DESC LIMIT 1`).get(before, retryBefore);
    return r?.id ?? null;
  }

  markPersianDeep(id, { songs = null, albums = null, ok = true, error = null } = {}, now = Date.now()) {
    this.#sql(`INSERT OR REPLACE INTO persian_deep(artist_id, at, songs, albums, ok, error) VALUES(?,?,?,?,?,?)`)
      .run(id, now, songs, albums, ok ? 1 : 0, error ? String(error).slice(0, 200) : null);
  }

  /** {artists, read, songs} for the deep read's progress line. */
  persianDeepStats() {
    const r = this.#sql(`SELECT (SELECT COUNT(*) FROM persian_artists) artists,
      (SELECT COUNT(*) FROM persian_deep WHERE ok=1) read, (SELECT COALESCE(SUM(songs),0) FROM persian_deep WHERE ok=1) songs`).get();
    return { artists: r.artists, read: r.read, songs: r.songs };
  }

  isPersianArtist(id) {
    return !!this.#sql("SELECT 1 FROM persian_artists WHERE artist_id=?").get(id);
  }

  persianArtistIds() {
    return this.#sql("SELECT artist_id FROM persian_artists").all().map((r) => r.artist_id);
  }

  /**
   * Archived songs for the Iran storage server to keep ahead of listeners
   * (GET /prefill/list), a page at a time: [phase] "played" (most played
   * first), "persian" (Persian artists' songs), "all" (oldest archived
   * first, so songs archived later still come up). A song can appear in more
   * than one phase (the store already has it then). [after]: the last
   * page's next. Returns { ids: [{id, size}], next } (next null: phase done).
   */
  /**
   * Bale copies in the order they were made: [[videoId, fileId, size], ...]
   * after backups row [after], for the Iran store's local Bale list.
   */
  baleMap(channel, after = 0, limit = 5000) {
    const n = Math.max(1, Math.min(20000, Number(limit) || 5000));
    const rows = this.#sql(
      `SELECT rowid, video_id, file_id, size FROM backups
       WHERE kind='song' AND channel=? AND rowid>? AND file_id IS NOT NULL ORDER BY rowid LIMIT ?`,
    ).all(String(channel), Number(after) || 0, n);
    return { items: rows.filter((r) => !this.blocked.has(r.video_id)).map((r) => [r.video_id, r.file_id, r.size || 0]), next: rows.length ? rows[rows.length - 1].rowid : Number(after) || 0 };
  }

  #storedAfter(at, rid, n) {
    // +status: walk songs_stored_at in order rather than all stored songs by status.
    return this.#sql(`SELECT rowid r, video_id, tg_size, stored_at FROM songs
      WHERE +status='stored' AND tg_msg_id IS NOT NULL AND (stored_at, rowid) > (?, ?)
      ORDER BY stored_at, rowid LIMIT ?`).all(at, rid, n);
  }

  #playedCache = { at: 0, ids: [] };

  /** Archived songs played in the last 30 days, most played first (top 20000, cached 1 h). */
  #playedRecent(now = Date.now()) {
    const c = this.#playedCache;
    if (c.at && now - c.at < 3600_000) return c.ids;
    const top = this.#sql(`SELECT video_id, COUNT(*) n FROM plays WHERE at > ?
      GROUP BY video_id ORDER BY n DESC, video_id LIMIT 20000`).all(now - 30 * 86400_000);
    const one = this.#sql("SELECT tg_size FROM songs WHERE video_id=? AND status='stored' AND tg_msg_id IS NOT NULL");
    const ids = [];
    for (const t of top) {
      const r = one.get(t.video_id);
      if (r) ids.push({ id: t.video_id, size: r.tg_size ?? null });
    }
    this.#playedCache = { at: now, ids };
    return ids;
  }

  /**
   * Songs archived after [since] (a ms timestamp, or the "at:rowid" cursor
   * this returned), oldest first, up to [limit] (max 500): the feed the Iran
   * store polls for newly archived songs. {ids, next, more}: pass next again.
   */
  prefillNew(since = "0", limit = 500) {
    const out = this.#prefillNew(since, limit);
    return { ...out, ids: out.ids.filter((x) => !this.blocked.has(x.id)) };
  }

  #prefillNew(since, limit) {
    const n = Math.max(1, Math.min(500, Number(limit) || 500));
    const [at, rid = 0] = String(since || "0").split(":").map((x) => Number(x) || 0);
    const rows = this.#storedAfter(at, rid, n);
    const end = rows.at(-1);
    return {
      ids: rows.map((r) => ({ id: r.video_id, size: r.tg_size ?? null })),
      next: end ? `${end.stored_at}:${end.r}` : (rid ? `${at}:${rid}` : String(at)),
      more: rows.length === n,
    };
  }

  prefillList(phase, after = "", limit = 500) {
    const out = this.#prefillList(phase, after, limit);
    return { ...out, ids: out.ids.filter((x) => !this.blocked.has(x.id)) };
  }

  #prefillList(phase, after, limit) {
    const n = Math.max(1, Math.min(1000, Number(limit) || 500));
    const row = (r) => ({ id: r.video_id, size: r.tg_size ?? null });
    if (phase === "played") {
      // Songs listeners played in the last 30 days, most played first. One
      // bounded read of plays(at), kept for an hour (the page cursor is an
      // offset into that list).
      const offset = Math.max(0, Number(after) || 0);
      const ids = this.#playedRecent();
      const page = ids.slice(offset, offset + n);
      return { ids: page, next: offset + n < ids.length ? String(offset + n) : null };
    }
    if (phase === "persian") {
      // Whole artists per page (a page can run a little over [limit]).
      const artists = this.#sql("SELECT artist_id FROM persian_artists WHERE artist_id > ? ORDER BY artist_id");
      const songs = this.#sql(`SELECT s.video_id, s.tg_size FROM song_artists sa CROSS JOIN songs s ON s.video_id=sa.video_id
        WHERE sa.artist_id=? AND s.status='stored' AND s.tg_msg_id IS NOT NULL`);
      const ids = [];
      let last = null;
      for (const a of artists.iterate(String(after || ""))) {
        for (const r of songs.all(a.artist_id)) ids.push(row(r));
        last = a.artist_id;
        if (ids.length >= n) return { ids, next: last };
      }
      return { ids, next: null };
    }
    if (phase === "all") {
      const [at, rid] = String(after || "0:0").split(":").map((x) => Number(x) || 0);
      const rows = this.#storedAfter(at, rid, n);
      const end = rows.at(-1);
      return { ids: rows.map(row), next: rows.length === n ? `${end.stored_at}:${end.r}` : null };
    }
    if (phase === "recent") {
      // Newest archived first (keyset on stored_at, rowid; walks the index backwards).
      const [at, rid] = after ? String(after).split(":").map((x) => Number(x) || 0) : [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER];
      const rows = this.#sql(`SELECT rowid r, video_id, tg_size, stored_at FROM songs
        WHERE +status='stored' AND tg_msg_id IS NOT NULL AND (stored_at, rowid) < (?, ?)
        ORDER BY stored_at DESC, rowid DESC LIMIT ?`).all(at, rid, n);
      const end = rows.at(-1);
      return { ids: rows.map(row), next: rows.length === n ? `${end.stored_at}:${end.r}` : null };
    }
    throw new Error("invalid_phase");
  }

  /**
   * Move these artists' waiting songs to the front: queued crawl/prefetch
   * jobs become Persian crawl jobs (PERSIAN_WEIGHT + the artist's size), and
   * known songs with no job yet (up to [maxS] long) are queued that way.
   * One transaction per call: pass a few hundred artists at a time.
   */
  boostPersian(artistIds, now = Date.now(), { maxS = 900 } = {}) {
    let boosted = 0, added = 0;
    this.#tx(() => {
      const artist = this.#sql("SELECT subscribers FROM artists WHERE id=?");
      const songs = this.#sql(`SELECT sa.video_id, j.state, j.reason, j.weight, t.duration_s FROM song_artists sa
        LEFT JOIN jobs j ON j.video_id=sa.video_id LEFT JOIN tracks t ON t.video_id=sa.video_id
        WHERE sa.artist_id=?`);
      const up = this.#sql("UPDATE jobs SET reason='crawl', weight=?, updated_at=? WHERE video_id=? AND state='queued'");
      const ins = this.#sql(`INSERT OR IGNORE INTO jobs(video_id,state,reason,created_at,updated_at,weight)
        VALUES(?, 'queued', 'crawl', ?, ?, ?)`);
      for (const id of artistIds) {
        const base = persianWeight(id);
        const w = base + Math.round(100 * Math.log10((artist.get(id)?.subscribers || 0) + 10));
        for (const s of songs.all(id)) {
          if (this.blocked.has(s.video_id)) continue;
          if (s.state == null) {
            if (s.duration_s > maxS) continue;
            this.#ensureSong(s.video_id, now);
            added += Number(ins.run(s.video_id, now, now, w).changes);
          } else if (s.state === "queued" && (s.reason === "crawl" || s.reason === "prefetch") && s.weight < base) {
            boosted += Number(up.run(w, now, s.video_id).changes);
          }
        }
      }
    });
    return { boosted, added };
  }

  /** Fetched artist pages last fetched before [before], oldest first. */
  staleArtistPages(limit = 1, before = Date.now()) {
    return this.#sql(`SELECT id FROM artists INDEXED BY artists_page_old WHERE page_ok=1 AND page_at<?
      ORDER BY page_at LIMIT ?`).all(before, limit).map((r) => r.id);
  }

  /** One artist page: its details, songs, albums and similar artists. */
  saveArtistPage(id, { name = null, subscribers = null, description = null, songs = [], albums = [], related = [] } = {}, now = Date.now()) {
    this.#tx(() => {
      this.#upsertArtist({ id, name, subscribers }, now);
      if (description) this.#sql("UPDATE artists SET description=? WHERE id=?").run(description, id);
      for (const t of songs) {
        if (!t?.videoId) continue;
        this.#upsertTrack(t, now);
        // The page's own artist, even when the song credits another channel.
        const at = (t.artists ?? []).findIndex((a) => a?.id === id);
        this.#sql("INSERT OR IGNORE INTO song_artists(video_id,artist_id,position) VALUES(?,?,?)")
          .run(t.videoId, id, at >= 0 ? at : 9);
      }
      for (const al of albums) {
        if (!al?.id) continue;
        this.#sql(`INSERT INTO albums(id,title,kind,year,artist_id) VALUES(?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET title=COALESCE(excluded.title,title), kind=COALESCE(excluded.kind,kind),
            year=COALESCE(excluded.year,year), artist_id=COALESCE(artist_id,excluded.artist_id)`)
          .run(al.id, al.title ?? null, al.kind ?? null, al.year ?? null, id);
      }
      for (const [i, a] of related.entries()) {
        if (!a?.id || a.id === id) continue;
        this.#upsertArtist(a, now);
        this.#sql("INSERT OR REPLACE INTO artist_related(artist_id,related_id,rank,seen_at) VALUES(?,?,?,?)")
          .run(id, a.id, a.rank ?? i, now);
      }
      this.#sql("UPDATE artists SET page_at=?, page_ok=1, page_songs=? WHERE id=?").run(now, songs.length, id);
    });
  }

  markArtistPageFailed(id, now = Date.now()) {
    this.#sql("UPDATE artists SET page_at=?, page_ok=0 WHERE id=?").run(now, id);
  }

  #counts = new Map();

  /** [fn]'s number, recomputed at most every [ttl] ms (a count over a big table froze home for 4-10 s each time). */
  #cachedCount(key, fn, ttl = 30 * 60_000) {
    const c = this.#counts.get(key);
    if (c && Date.now() - c.at < ttl) return c.n;
    const n = fn();
    this.#counts.set(key, { n, at: Date.now() });
    return n;
  }

  /** Number of tracks: the highest rowid (tracks are only added; COUNT(*) took 10 s). */
  #trackCount() {
    return this.#cachedCount("tracks", () => this.#sql("SELECT COALESCE(MAX(rowid), 0) n FROM tracks").get().n, 5 * 60_000);
  }

  artistPageStats(cutoff = Date.now()) {
    const n = (sql, ...a) => this.#sql(sql).get(...a).n;
    return {
      fetched: n("SELECT COUNT(*) n FROM artists WHERE page_ok=1"),
      failed: this.#cachedCount("artists_failed", () => n("SELECT COUNT(*) n FROM artists WHERE page_ok=0")),
      pending: n("SELECT COUNT(*) n FROM artists INDEXED BY artists_page_todo WHERE page_at IS NULL AND first_seen<=?", cutoff),
      artists: n("SELECT COUNT(*) n FROM artists"),
      songs: this.#trackCount(),
    };
  }

  // Store one crawl result atomically.
  saveGraph(videoId, { upNext = [], related = [], similarArtists = [], albums = [], description = null } = {}, now = Date.now()) {
    this.#tx(() => {
      this.#sql("DELETE FROM related WHERE video_id=? AND kind IN ('next','related')").run(videoId);
      const edge = (kind, list) => {
        for (const [i, s] of list.entries()) {
          this.#upsertTrack(s, now);
          this.#sql("INSERT OR REPLACE INTO related(video_id,related_id,kind,rank) VALUES(?,?,?,?)")
            .run(videoId, s.videoId, kind, s.rank ?? i);
        }
      };
      edge("next", upNext);
      edge("related", related);
      // Main artist: the song's own UC channel, else the first up-next artist.
      const row = this.#sql("SELECT yt_channel_id, artists_json FROM songs WHERE video_id=?").get(videoId);
      let main = row?.yt_channel_id?.startsWith("UC") ? row.yt_channel_id : null;
      if (!main) main = parse(row?.artists_json, []).find((a) => a?.id?.startsWith?.("UC"))?.id ?? null;
      if (!main) main = this.#sql("SELECT artist_id FROM song_artists WHERE video_id=? ORDER BY position LIMIT 1")
        .get(videoId)?.artist_id ?? null;
      if (main) {
        this.#upsertArtist({ id: main, name: null }, now);
        this.#sql("INSERT OR IGNORE INTO song_artists(video_id,artist_id,position) VALUES(?,?,0)").run(videoId, main);
        for (const [i, a] of similarArtists.entries()) {
          if (!a?.id || a.id === main) continue;
          this.#upsertArtist(a, now);
          this.#sql("INSERT OR REPLACE INTO artist_related(artist_id,related_id,rank,seen_at) VALUES(?,?,?,?)")
            .run(main, a.id, a.rank ?? i, now);
        }
        for (const al of albums) {
          if (!al?.id) continue;
          this.#sql(`INSERT INTO albums(id,title,kind,year,artist_id) VALUES(?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET title=COALESCE(excluded.title,title), kind=COALESCE(excluded.kind,kind),
              year=COALESCE(excluded.year,year), artist_id=COALESCE(artist_id,excluded.artist_id)`)
            .run(al.id, al.title ?? null, al.kind ?? null, al.year ?? null, main);
        }
        if (description) this.#sql("UPDATE artists SET description=? WHERE id=?").run(description, main);
      }
      this.#sql(`INSERT INTO crawl(video_id,crawled_at,ok,error,up_next,related) VALUES(?,?,1,NULL,?,?)
        ON CONFLICT(video_id) DO UPDATE SET crawled_at=excluded.crawled_at, ok=1, error=NULL,
          up_next=excluded.up_next, related=excluded.related`).run(videoId, now, upNext.length, related.length);
    });
  }

  graphStats() {
    const n = (t, ...a) => this.#sql(t).get(...a).n;
    return {
      crawled: n("SELECT COUNT(*) n FROM crawl WHERE ok=1"),
      failed: n("SELECT COUNT(*) n FROM crawl WHERE ok=0"),
      pending: n(`SELECT COUNT(*) n FROM songs s LEFT JOIN crawl c ON c.video_id=s.video_id
        WHERE s.status='stored' AND c.video_id IS NULL`),
      edges: {
        next: n("SELECT COUNT(*) n FROM related WHERE kind='next'"),
        related: n("SELECT COUNT(*) n FROM related WHERE kind='related'"),
      },
      tracks: this.#trackCount(),
      artists: n("SELECT COUNT(*) n FROM artists"),
      artistLinks: n("SELECT COUNT(*) n FROM artist_related"),
      albums: n("SELECT COUNT(*) n FROM albums"),
    };
  }

  neighbors(videoId, limit = 20) {
    const edges = (kind) => this.#sql(`SELECT r.related_id id, r.rank, t.title tt, t.artists_json ta,
        s.title st, s.artists_json sa, s.status FROM related r
        LEFT JOIN tracks t ON t.video_id=r.related_id LEFT JOIN songs s ON s.video_id=r.related_id
        WHERE r.video_id=? AND r.kind=? ORDER BY r.rank LIMIT ?`).all(videoId, kind, limit).map((r) => ({
        videoId: r.id, title: r.tt ?? r.st ?? null, artists: parse(r.ta ?? r.sa, []),
        rank: r.rank, archived: r.status === "stored",
      }));
    return {
      next: edges("next"),
      related: edges("related"),
      artists: this.#sql(`SELECT a.id, a.name FROM song_artists sa JOIN artists a ON a.id=sa.artist_id
        WHERE sa.video_id=? ORDER BY sa.position`).all(videoId).map((r) => ({ id: r.id, name: r.name })),
      similarArtists: this.#sql(`SELECT a.id, a.name, a.subscribers FROM song_artists sa
        JOIN artist_related ar ON ar.artist_id=sa.artist_id JOIN artists a ON a.id=ar.related_id
        WHERE sa.video_id=? ORDER BY sa.position, ar.rank LIMIT ?`).all(videoId, limit)
        .map((r) => ({ id: r.id, name: r.name, subscribers: r.subscribers })),
    };
  }

  stats(days = 7, now = Date.now()) {
    const q = (t, ...a) => this.#sql(t).all(...a);
    const dayStart = Math.floor(now / DAY) * DAY - (days - 1) * DAY;
    const t = q(`SELECT status, COUNT(*) n FROM songs GROUP BY status`);
    const cnt = (s) => t.find((r) => r.status === s)?.n ?? 0;
    const sum = this.#sql(`SELECT COALESCE(SUM(tg_size),0) bytes, COALESCE(SUM(duration_s),0) dur
      FROM songs WHERE status='stored'`).get();
    const byDay = [];
    const idx = new Map();
    for (let i = 0; i < days; i++) {
      const day = dayKey(dayStart + i * DAY);
      idx.set(day, byDay.length);
      byDay.push({ day, stored: 0, plays: Object.fromEntries(SOURCES.map((s) => [s, 0])) });
    }
    for (const r of q(`SELECT strftime('%Y-%m-%d', stored_at/1000, 'unixepoch') d, COUNT(*) n FROM songs
      WHERE status='stored' AND stored_at>=? AND stored_at<=? GROUP BY d`, dayStart, now)) {
      byDay[idx.get(r.d)].stored = r.n;
    }
    const sources = Object.fromEntries(SOURCES.map((s) => [s, 0]));
    for (const r of q(`SELECT strftime('%Y-%m-%d', at/1000, 'unixepoch') d, source, COUNT(*) n FROM plays
      WHERE at>=? AND at<=? GROUP BY d, source`, dayStart, now)) {
      if (!(r.source in sources)) continue;
      byDay[idx.get(r.d)].plays[r.source] = r.n;
      sources[r.source] += r.n;
    }
    // Per-server stored + plays over the range.
    const srv = new Map();
    const row = (s) => srv.get(s) ?? srv.set(s, { server: s, stored: 0, plays: 0 }).get(s);
    for (const r of q(`SELECT source_server s, COUNT(*) n FROM songs WHERE status='stored'
      AND stored_at>=? AND stored_at<=? AND source_server IS NOT NULL GROUP BY s`, dayStart, now)) row(r.s).stored = r.n;
    for (const r of q(`SELECT server s, COUNT(*) n FROM plays WHERE at>=? AND at<=?
      AND server IS NOT NULL GROUP BY s`, dayStart, now)) row(r.s).plays = r.n;
    // Stored songs per source kind (all time, like totals); unrecognised -> unknown.
    const byKind = kindCounts();
    for (const r of q(`SELECT source_kind k, COUNT(*) n FROM songs WHERE status='stored' GROUP BY k`)) {
      byKind[Object.hasOwn(byKind, r.k) ? r.k : "unknown"] += r.n;
    }
    // Stored songs grouped by codec + bitrate, collapsed to a short label.
    const qual = new Map();
    for (const r of q(`SELECT codec, bitrate_kbps kbps, COUNT(*) n FROM songs WHERE status='stored'
      GROUP BY codec, bitrate_kbps`)) {
      const label = qualityLabel(r.codec, r.kbps);
      qual.set(label, (qual.get(label) ?? 0) + r.n);
    }
    const byQuality = [...qual].map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    // Plays in range by the song's source kind.
    const kindPlays = kindCounts();
    for (const r of q(`SELECT s.source_kind k, COUNT(*) n FROM plays p
      LEFT JOIN songs s ON s.video_id=p.video_id WHERE p.at>=? AND p.at<=? GROUP BY k`, dayStart, now)) {
      kindPlays[Object.hasOwn(kindPlays, r.k) ? r.k : "unknown"] += r.n;
    }
    const ctxPlays = q(`SELECT ctx, COUNT(*) plays FROM plays WHERE at>=? AND at<=? AND ctx IS NOT NULL
      GROUP BY ctx ORDER BY plays DESC, ctx`, dayStart, now).map((r) => ({ ctx: r.ctx, plays: r.plays }));
    const backup = this.#sql(`SELECT COALESCE(SUM(backup_msg_id IS NOT NULL),0) done,
      COALESCE(SUM(backup_msg_id IS NULL),0) pending FROM songs WHERE status='stored' AND tg_msg_id IS NOT NULL`).get();
    const jq = (s) => this.#sql("SELECT COUNT(*) n FROM jobs WHERE state=?").get(s).n;
    return {
      totals: {
        stored: cnt("stored"), pending: cnt("pending"), failed: cnt("failed"),
        unavailable: cnt("unavailable"), bytes: sum.bytes, durationS: sum.dur,
      },
      byDay,
      byServer: [...srv.values()].sort((a, b) => b.plays - a.plays || a.server.localeCompare(b.server)),
      sources,
      byKind,
      byQuality,
      kindPlays,
      backup: { done: backup.done, pending: backup.pending },
      ctxPlays,
      queue: { queued: jq("queued"), running: jq("running"), failed: jq("failed") },
      recent: q(`SELECT * FROM songs WHERE status='stored' ORDER BY stored_at DESC, rowid DESC LIMIT 20`)
        .map((r) => ({
          videoId: r.video_id, title: r.title, artist: r.artist, durationS: r.duration_s,
          size: r.tg_size, storedAt: r.stored_at, server: r.source_server, plays: r.plays,
          sourceKind: r.source_kind ?? null, quality: r.quality_label ?? null,
        })),
      top: q(`SELECT p.video_id, s.title, s.artist, s.source_kind, COUNT(*) n FROM plays p
        LEFT JOIN songs s ON s.video_id=p.video_id WHERE p.at>=? AND p.at<=?
        GROUP BY p.video_id ORDER BY n DESC, p.video_id LIMIT 20`, dayStart, now)
        .map((r) => ({
          videoId: r.video_id, title: r.title, artist: r.artist, plays: r.n,
          sourceKind: r.source_kind ?? null,
        })),
      failedJobs: q(`SELECT j.*, s.title FROM jobs j LEFT JOIN songs s ON s.video_id=j.video_id
        WHERE j.state='failed' OR (j.state='queued' AND j.attempts>0)
        ORDER BY j.updated_at DESC, j.rowid DESC LIMIT 30`).map((r) => ({
          videoId: r.video_id, title: r.title, state: r.state, attempts: r.attempts,
          error: r.error, nextAt: r.next_at,
          excluded: parse(r.excluded_json, []).map((e) => e.server),
        })),
    };
  }

  #storedCur = {};

  /**
   * Stored songs not yet in [doneTable] (spotify_tracks, song_info, lastfm_tracks,
   * mb_recordings, discogs_releases), read in oldest-stored-first windows of 500
   * songs from a remembered spot, so no call reads the whole catalog (the
   * old "stored songs first" query sorted all of them: 36-65 s).
   */
  #storedTier(doneTable, limit) {
    const cur = this.#storedCur[doneTable] ?? [-1, -1];
    const end = this.#sql(`SELECT stored_at, rowid rid FROM songs INDEXED BY songs_stored_at
      WHERE (stored_at, rowid) > (?, ?) ORDER BY stored_at, rowid LIMIT 1 OFFSET 499`).get(cur[0], cur[1]);
    const rows = this.#sql(`SELECT s.rowid rid, s.stored_at, s.video_id, COALESCE(s.title, t.title) title, s.artist,
        COALESCE(s.artists_json, t.artists_json) artists_json, t.duration_s
      FROM songs s INDEXED BY songs_stored_at LEFT JOIN tracks t ON t.video_id = s.video_id
      WHERE (s.stored_at, s.rowid) > (?, ?) ${end ? "AND (s.stored_at, s.rowid) <= (?, ?)" : ""}
        AND s.status = 'stored' AND COALESCE(s.title, t.title, '') != ''
        AND NOT EXISTS (SELECT 1 FROM ${doneTable} x WHERE x.video_id = s.video_id)
      ORDER BY s.stored_at, s.rowid LIMIT ?`).all(...(end ? [cur[0], cur[1], end.stored_at, end.rid, limit] : [cur[0], cur[1], limit]));
    if (rows.length >= limit) this.#storedCur[doneTable] = [rows.at(-1).stored_at, rows.at(-1).rid];
    else this.#storedCur[doneTable] = end ? [end.stored_at, end.rid] : [-1, -1]; // no end: wrapped
    return rows;
  }

  #addStored(out, doneTable, limit, row) {
    if (out.length >= limit) return out;
    const seen = new Set(out.map((o) => o.videoId));
    for (const r of this.#storedTier(doneTable, limit - out.length)) if (!seen.has(r.video_id)) out.push(row(r));
    return out;
  }

  #playedIdle = {};

  /** Played, stored songs not yet looked up, most played first (needs songs_played; else none). */
  #playedTier(key, sql, limit) {
    if (!this.#haveIndex.has("songs_played") || Date.now() < (this.#playedIdle[key] ?? 0)) return [];
    const rows = this.#sql(sql).all(limit);
    if (!rows.length) this.#playedIdle[key] = Date.now() + 10 * 60_000;
    return rows;
  }

  /** Tracks not yet looked up on Spotify: archived + most played first, then the rest. */
  // Picks without sorting the whole catalog (the artist crawl makes it
  // hundreds of thousands of songs; a full sort froze the server for a
  // minute): archived songs first, most played first, then the rest in
  // insertion order from where the last pick stopped.
  nextSpotifyTracks(limit) {
    const row = (r) => ({
      videoId: r.video_id, title: r.title,
      artist: parse(r.artists_json, [])[0]?.name ?? null, durationS: r.duration_s,
    });
    const out = this.#playedTier("spotify_tracks", `SELECT t.video_id, t.title, t.artists_json, t.duration_s
      FROM songs s INDEXED BY songs_played JOIN tracks t ON t.video_id = s.video_id
      WHERE s.plays > 0 AND s.status = 'stored' AND t.title IS NOT NULL AND t.title != ''
        AND NOT EXISTS (SELECT 1 FROM spotify_tracks x WHERE x.video_id = t.video_id)
      ORDER BY s.plays DESC
      LIMIT ?`, limit).map(row);
    this.#addStored(out, "spotify_tracks", limit, row);
    if (out.length >= limit || Date.now() < (this.#cursorIdle.spotify_tracks ?? 0)) return out;
    const seen = new Set(out.map((t) => t.videoId));
    const rest = this.#sql(`SELECT t.rowid r, t.video_id, t.title, t.artists_json, t.duration_s
      FROM tracks t
      WHERE t.rowid > ? AND t.title IS NOT NULL AND t.title != ''
        AND NOT EXISTS (SELECT 1 FROM spotify_tracks x WHERE x.video_id = t.video_id)
      ORDER BY t.rowid LIMIT ?`).all(this.#cursor.spotify_tracks ?? 0, limit - out.length);
    if (rest.length) this.#cursor.spotify_tracks = rest.at(-1).r;
    else {
      // Reached the end: start over later, for songs added since.
      this.#cursor.spotify_tracks = 0;
      this.#cursorIdle.spotify_tracks = Date.now() + 30 * 60_000;
    }
    for (const r of rest) if (!seen.has(r.video_id)) out.push(row(r));
    return out;
  }


  /** [match]: null = looked, nothing found (not looked up again). */
  saveSpotifyTrack(videoId, match, now = Date.now()) {
    this.#tx(() => {
      if (!match) {
        this.#sql("INSERT OR REPLACE INTO spotify_tracks(video_id, checked_at) VALUES(?, ?)").run(videoId, now);
        return;
      }
      this.#sql(`INSERT OR REPLACE INTO spotify_tracks(video_id, spotify_id, isrc, popularity, explicit,
        release_date, album_id, album_name, album_type, track_number, score, checked_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        videoId, match.id, match.isrc ?? null, match.popularity ?? null, match.explicit ? 1 : 0,
        match.releaseDate ?? null, match.albumId ?? null, match.albumName ?? null,
        match.albumType ?? null, match.trackNumber ?? null, match.score ?? null, now);
      (match.artists ?? []).forEach((a, i) => {
        this.#sql("INSERT OR IGNORE INTO spotify_artists(spotify_id, name) VALUES(?, ?)").run(a.id, a.name ?? null);
        this.#sql("INSERT OR REPLACE INTO spotify_track_artists(video_id, spotify_artist_id, position) VALUES(?,?,?)").run(videoId, a.id, i);
      });
    });
  }

  spotifyArtistsToFetch(limit) {
    return this.#sql("SELECT spotify_id FROM spotify_artists WHERE fetched_at IS NULL LIMIT ?").all(limit).map((r) => r.spotify_id);
  }

  saveSpotifyArtists(list, now = Date.now()) {
    this.#tx(() => {
      for (const a of list) {
        this.#sql(`INSERT INTO spotify_artists(spotify_id, name, genres_json, popularity, followers, fetched_at)
          VALUES(?,?,?,?,?,?) ON CONFLICT(spotify_id) DO UPDATE SET
          name=COALESCE(excluded.name, name), genres_json=excluded.genres_json,
          popularity=excluded.popularity, followers=excluded.followers, fetched_at=excluded.fetched_at`)
          .run(a.id, a.name ?? null, JSON.stringify(a.genres ?? []), a.popularity ?? null, a.followers ?? null, now);
      }
    });
  }

  spotifyStats() {
    const n = (q) => this.#sql(q).get().n;
    return {
      checked: n("SELECT COUNT(*) n FROM spotify_tracks"),
      matched: n("SELECT COUNT(*) n FROM spotify_tracks WHERE spotify_id IS NOT NULL"),
      artists: n("SELECT COUNT(*) n FROM spotify_artists"),
      artistsFetched: n("SELECT COUNT(*) n FROM spotify_artists WHERE fetched_at IS NOT NULL"),
    };
  }

  /** Tracks without Deezer/iTunes info yet: archived + most played first, then the rest. */
  // Picks without sorting the whole catalog (the artist crawl makes it
  // hundreds of thousands of songs; a full sort froze the server for a
  // minute): archived songs first, most played first, then the rest in
  // insertion order from where the last pick stopped.
  nextSongInfo(limit) {
    const row = (r) => ({
      videoId: r.video_id, title: r.title,
      artist: parse(r.artists_json, [])[0]?.name ?? null, durationS: r.duration_s,
    });
    const out = this.#playedTier("song_info", `SELECT t.video_id, t.title, t.artists_json, t.duration_s
      FROM songs s INDEXED BY songs_played JOIN tracks t ON t.video_id = s.video_id
      WHERE s.plays > 0 AND s.status = 'stored' AND t.title IS NOT NULL AND t.title != ''
        AND NOT EXISTS (SELECT 1 FROM song_info x WHERE x.video_id = t.video_id)
      ORDER BY s.plays DESC
      LIMIT ?`, limit).map(row);
    this.#addStored(out, "song_info", limit, row);
    if (out.length >= limit || Date.now() < (this.#cursorIdle.song_info ?? 0)) return out;
    const seen = new Set(out.map((t) => t.videoId));
    const rest = this.#sql(`SELECT t.rowid r, t.video_id, t.title, t.artists_json, t.duration_s
      FROM tracks t
      WHERE t.rowid > ? AND t.title IS NOT NULL AND t.title != ''
        AND NOT EXISTS (SELECT 1 FROM song_info x WHERE x.video_id = t.video_id)
      ORDER BY t.rowid LIMIT ?`).all(this.#cursor.song_info ?? 0, limit - out.length);
    if (rest.length) this.#cursor.song_info = rest.at(-1).r;
    else {
      // Reached the end: start over later, for songs added since.
      this.#cursor.song_info = 0;
      this.#cursorIdle.song_info = Date.now() + 30 * 60_000;
    }
    for (const r of rest) if (!seen.has(r.video_id)) out.push(row(r));
    return out;
  }


  /** [deezer]/[itunes]: null = looked, nothing found (not looked up again). */
  saveSongInfo(videoId, { deezer = null, itunes = null } = {}, now = Date.now()) {
    this.#sql(`INSERT OR REPLACE INTO song_info(video_id, deezer_id, isrc, rank, bpm, release_date,
      genre, album, itunes_id, deezer_score, itunes_score, checked_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      videoId, deezer?.deezerId ?? null, deezer?.isrc ?? null, deezer?.rank ?? null, deezer?.bpm ?? null,
      deezer?.releaseDate ?? itunes?.releaseDate ?? null, itunes?.genre ?? null,
      deezer?.album ?? itunes?.album ?? null, itunes?.itunesId ?? null,
      deezer?.score ?? null, itunes?.score ?? null, now);
  }

  songInfo(videoId) {
    const r = this.#sql("SELECT * FROM song_info WHERE video_id = ?").get(videoId);
    if (!r) return null;
    return {
      isrc: r.isrc, rank: r.rank, bpm: r.bpm, releaseDate: r.release_date, genre: r.genre,
      album: r.album, deezerId: r.deezer_id, itunesId: r.itunes_id,
    };
  }

  songInfoStats() {
    const n = (q) => this.#sql(q).get().n;
    return {
      checked: n("SELECT COUNT(*) n FROM song_info"),
      deezer: n("SELECT COUNT(*) n FROM song_info WHERE deezer_id IS NOT NULL"),
      itunes: n("SELECT COUNT(*) n FROM song_info WHERE itunes_id IS NOT NULL"),
    };
  }

  // ------------------------------------------------------------ Last.fm

  /** Songs not yet looked up on Last.fm: archived + most played first, then a rowid cursor over tracks. */
  nextLastfmTracks(limit) {
    const row = (r) => ({
      videoId: r.video_id, title: r.title,
      artist: parse(r.artists_json, [])[0]?.name ?? r.artist ?? null,
    });
    const out = this.#playedTier("lastfm_tracks", `SELECT s.video_id, COALESCE(s.title, t.title) title, s.artist, COALESCE(s.artists_json, t.artists_json) artists_json
      FROM songs s INDEXED BY songs_played LEFT JOIN tracks t ON t.video_id = s.video_id
      WHERE s.plays > 0 AND s.status = 'stored' AND COALESCE(s.title, t.title, '') != ''
        AND NOT EXISTS (SELECT 1 FROM lastfm_tracks x WHERE x.video_id = s.video_id)
      ORDER BY s.plays DESC
      LIMIT ?`, limit).map(row);
    this.#addStored(out, "lastfm_tracks", limit, row);
    if (out.length >= limit || Date.now() < (this.#cursorIdle.lastfm ?? 0)) return out;
    const seen = new Set(out.map((t) => t.videoId));
    const rest = this.#sql(`SELECT t.rowid r, t.video_id, t.title, t.artists_json
      FROM tracks t
      WHERE t.rowid > ? AND t.title IS NOT NULL AND t.title != ''
        AND NOT EXISTS (SELECT 1 FROM lastfm_tracks x WHERE x.video_id = t.video_id)
      ORDER BY t.rowid LIMIT ?`).all(this.#cursor.lastfm ?? 0, limit - out.length);
    if (rest.length) this.#cursor.lastfm = rest.at(-1).r;
    else {
      this.#cursor.lastfm = 0;
      this.#cursorIdle.lastfm = Date.now() + 30 * 60_000;
    }
    for (const r of rest) if (!seen.has(r.video_id)) out.push(row(r));
    return out;
  }

  /** First artist id of a song (song_artists primary key prefix: indexed). */
  firstArtistId(videoId) {
    return this.#sql("SELECT artist_id FROM song_artists WHERE video_id=? ORDER BY position LIMIT 1").get(videoId)?.artist_id ?? null;
  }

  hasLastfmArtist(artistId) {
    return !!this.#sql("SELECT 1 FROM lastfm_artists WHERE artist_id=?").get(artistId);
  }

  /**
   * The id of artist [name] of song [videoId]: the song's own artist of that
   * name (or the one a joined name begins with), else the only artist called
   * so. Null rather than a namesake.
   */
  artistIdOfSong(name, videoId) {
    const wanted = String(name || "").trim().toLowerCase();
    if (!wanted) return null;
    const own = this.#sql(
      "SELECT a.id, a.name FROM song_artists s JOIN artists a ON a.id = s.artist_id WHERE s.video_id = ? ORDER BY s.position LIMIT 10",
    ).all(videoId).map((a) => ({ id: a.id, name: String(a.name || "").trim().toLowerCase() })).filter((a) => a.name);
    const hit = own.find((a) => a.name === wanted) || own.find((a) => wanted.startsWith(a.name) && /^\s*(,|&|x\s|feat|ft\b|و\s|،)/.test(wanted.slice(a.name.length)));
    if (hit) return hit.id;
    const named = this.artistIdsByName(String(name).trim());
    return named.length === 1 ? named[0] : null;
  }

  /** Our artist ids by name (NOCASE index). */
  artistIdsByName(name) {
    return this.#sql("SELECT id FROM artists WHERE name = ? COLLATE NOCASE LIMIT 5").all(name).map((r) => r.id);
  }

  /**
   * Our video_id for a (artist, title) pair: artists by name (NOCASE index),
   * their songs via song_artists, then title comparison. Stored songs first, then most plays.
   */
  findSongByName(artist, title) {
    const want = normTitle(title, artist);
    if (!want || !artist) return null;
    const rows = this.#ftsDone ? this.#songsByNameFts(artist, title) : this.#sql(`SELECT sa.video_id, COALESCE(s.title, t.title) title, s.status, s.plays
      FROM artists a JOIN song_artists sa ON sa.artist_id = a.id
      LEFT JOIN songs s ON s.video_id = sa.video_id
      LEFT JOIN tracks t ON t.video_id = sa.video_id
      WHERE a.name = ? COLLATE NOCASE LIMIT 100`).all(artist);
    let best = null;
    for (const r of rows) {
      const have = normTitle(r.title, artist);
      if (!have) continue;
      const ok = have === want || (have.length >= 4 && want.length >= 4 && (have.includes(want) || want.includes(have)));
      if (!ok) continue;
      const rank = [have === want ? 1 : 0, r.status === "stored" ? 1 : 0, r.plays ?? 0];
      if (!best || rank[1] > best.rank[1] || (rank[1] === best.rank[1] && (rank[0] > best.rank[0] || (rank[0] === best.rank[0] && rank[2] > best.rank[2])))) best = { id: r.video_id, rank };
    }
    return best?.id ?? null;
  }

  /** Catalog video_id for a known Spotify track id, or null. */
  videoIdBySpotifyId(spotifyId) {
    if (!spotifyId) return null;
    try {
      return this.#sql(
        "SELECT video_id FROM spotify_tracks WHERE spotify_id=? AND spotify_id IS NOT NULL LIMIT 1",
      ).get(String(spotifyId))?.video_id ?? null;
    } catch {
      return null;
    }
  }

  /** Catalog video_id for an ISRC (spotify_tracks or song_info), or null. */
  videoIdByIsrc(isrc) {
    const id = String(isrc || "").replace(/\s/g, "").toUpperCase();
    if (id.length < 8) return null;
    try {
      const a = this.#sql(
        "SELECT video_id FROM spotify_tracks WHERE isrc=? AND spotify_id IS NOT NULL LIMIT 1",
      ).get(id);
      if (a?.video_id) return a.video_id;
      return this.#sql(
        "SELECT video_id FROM song_info WHERE isrc=? LIMIT 1",
      ).get(id)?.video_id ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Candidates for findSongByName from the finished search index: a few index
   * reads, where walking a big artist's songs took 30 s on home's disk. Most
   * Last.fm names aren't in the catalog, so a miss must be cheap too.
   */
  #songsByNameFts(artist, title) {
    const phrase = normSearch(title).replace(/"/g, " ").trim();
    const who = normSearch(artist);
    if (phrase.length < 3 || !who) return [];
    const ids = this.ftsSearch(`"${phrase}"`, 60, false).filter((r) => r.artists?.includes(who)).slice(0, 20);
    return ids.map((r) => {
      const song = this.#sql("SELECT status, plays FROM songs WHERE video_id=?").get(r.videoId);
      return { video_id: r.videoId, title: r.title, status: song?.status, plays: song?.plays };
    });
  }

  /** Write everything one Last.fm tick learned, in one transaction. */
  saveLastfm({ videoId, track, similar = [], names = [], artistId = null, artist = null, artistSimilar = [] }, now = Date.now()) {
    this.#tx(() => {
      this.#sql(`INSERT OR REPLACE INTO lastfm_tracks(video_id,mbid,listeners,playcount,tags_json,lf_artist,lf_title,checked_at)
        VALUES(?,?,?,?,?,?,?,?)`).run(videoId, track?.mbid ?? null, track?.listeners ?? null, track?.playcount ?? null,
        track ? json(track.tags ?? []) : null, track?.artist ?? null, track?.title ?? null, now);
      if (track?.tags?.length) this.#lastfmTags(videoId, track.tags);
      this.#sql("DELETE FROM lastfm_similar WHERE video_id=?").run(videoId);
      this.#sql("DELETE FROM lastfm_similar_names WHERE video_id=?").run(videoId);
      for (const s of similar) this.#sql("INSERT OR REPLACE INTO lastfm_similar(video_id,similar_id,match) VALUES(?,?,?)").run(videoId, s.id, s.match);
      for (const s of names.slice(0, 50)) this.#sql("INSERT OR REPLACE INTO lastfm_similar_names(video_id,artist,title,match) VALUES(?,?,?,?)").run(videoId, s.artist, s.title, s.match);
      if (artistId) {
        this.#sql(`INSERT OR REPLACE INTO lastfm_artists(artist_id,mbid,listeners,playcount,tags_json,checked_at)
          VALUES(?,?,?,?,?,?)`).run(artistId, artist?.mbid ?? null, artist?.listeners ?? null, artist?.playcount ?? null,
          artist ? json(artist.tags ?? []) : null, now);
        for (const s of artistSimilar) this.#sql("INSERT OR REPLACE INTO lastfm_artist_similar(artist_id,similar_id,match) VALUES(?,?,?)").run(artistId, s.id, s.match);
      }
    });
  }

  lastfmInfo(videoId) {
    const r = this.#sql("SELECT listeners, playcount, tags_json FROM lastfm_tracks WHERE video_id=?").get(videoId);
    if (!r || r.listeners == null) return null;
    return { listeners: r.listeners, playcount: r.playcount, tags: parse(r.tags_json, []) };
  }

  lastfmStats() {
    const n = (q) => this.#sql(q).get().n;
    return {
      checked: n("SELECT COUNT(*) n FROM lastfm_tracks"),
      found: n("SELECT COUNT(*) n FROM lastfm_tracks WHERE listeners IS NOT NULL"),
    };
  }

  // ------------------------------------------------------------ MusicBrainz / ListenBrainz

  /** Songs not yet looked up on MusicBrainz: archived + most played first, then a rowid cursor over tracks. */
  nextMbRecordings(limit) {
    const row = (r) => ({
      videoId: r.video_id, title: r.title,
      artist: parse(r.artists_json, [])[0]?.name ?? r.artist ?? null,
    });
    const out = this.#playedTier("mb_recordings", `SELECT s.video_id, COALESCE(s.title, t.title) title, s.artist, COALESCE(s.artists_json, t.artists_json) artists_json
      FROM songs s INDEXED BY songs_played LEFT JOIN tracks t ON t.video_id = s.video_id
      WHERE s.plays > 0 AND s.status = 'stored' AND COALESCE(s.title, t.title, '') != ''
        AND NOT EXISTS (SELECT 1 FROM mb_recordings x WHERE x.video_id = s.video_id)
      ORDER BY s.plays DESC
      LIMIT ?`, limit).map(row);
    this.#addStored(out, "mb_recordings", limit, row);
    if (out.length >= limit || Date.now() < (this.#cursorIdle.musicbrainz ?? 0)) return out;
    const seen = new Set(out.map((t) => t.videoId));
    const rest = this.#sql(`SELECT t.rowid r, t.video_id, t.title, t.artists_json
      FROM tracks t
      WHERE t.rowid > ? AND t.title IS NOT NULL AND t.title != ''
        AND NOT EXISTS (SELECT 1 FROM mb_recordings x WHERE x.video_id = t.video_id)
      ORDER BY t.rowid LIMIT ?`).all(this.#cursor.musicbrainz ?? 0, limit - out.length);
    if (rest.length) this.#cursor.musicbrainz = rest.at(-1).r;
    else {
      this.#cursor.musicbrainz = 0;
      this.#cursorIdle.musicbrainz = Date.now() + 30 * 60_000;
    }
    for (const r of rest) if (!seen.has(r.video_id)) out.push(row(r));
    return out;
  }

  hasMbArtist(artistId) {
    return !!this.#sql("SELECT 1 FROM mb_artists WHERE artist_id=?").get(artistId);
  }

  /** Our songs with a MusicBrainz recording id (few per id). */
  videoIdsByMbid(mbid) {
    return this.#sql("SELECT video_id FROM mb_recordings WHERE mbid=? LIMIT 3").all(mbid).map((r) => r.video_id);
  }

  artistIdsByMbid(mbid) {
    return this.#sql("SELECT artist_id FROM mb_artists WHERE mbid=? LIMIT 3").all(mbid).map((r) => r.artist_id);
  }

  /** Recordings waiting for listen counts (partial index mb_recordings_lb). */
  mbPopularityBatch(limit) {
    return this.#sql(`SELECT video_id, mbid FROM mb_recordings
      WHERE mbid IS NOT NULL AND lb_checked_at IS NULL ORDER BY checked_at LIMIT ?`).all(limit);
  }

  /** Store listen counts for [mbids]; ones missing from [pop] are marked checked with NULL counts. */
  saveMbPopularity(mbids, pop, now = Date.now()) {
    this.#tx(() => {
      const up = this.#sql("UPDATE mb_recordings SET lb_listens=?, lb_users=?, lb_checked_at=? WHERE mbid=?");
      for (const m of mbids) {
        const p = pop.get(m);
        up.run(p?.listens ?? null, p?.users ?? null, now, m);
      }
    });
  }

  /** Write everything one MusicBrainz tick learned, in one transaction. */
  saveMusicBrainz({ videoId, recording, artistId = null, artist = null, lbSimilar = null, lbArtistSimilar = null }, now = Date.now()) {
    this.#tx(() => {
      const r = recording;
      this.#sql(`INSERT OR REPLACE INTO mb_recordings(video_id,mbid,artist_mbids_json,title,first_release,length_ms,isrcs_json,score,
        lb_listens,lb_users,lb_checked_at,checked_at) VALUES(?,?,?,?,?,?,?,?,NULL,NULL,NULL,?)`).run(
        videoId, r?.mbid ?? null, r ? json(r.artistMbids ?? []) : null, r?.title ?? null, r?.firstRelease ?? null,
        r?.lengthMs ?? null, r ? json(r.isrcs ?? []) : null, r?.score ?? null, now);
      if (lbSimilar) {
        this.#sql("DELETE FROM lb_similar WHERE video_id=?").run(videoId);
        for (const s of lbSimilar) this.#sql("INSERT OR REPLACE INTO lb_similar(video_id,similar_id,score) VALUES(?,?,?)").run(videoId, s.id, s.score);
      }
      if (artistId) {
        this.#sql(`INSERT OR REPLACE INTO mb_artists(artist_id,mbid,name,sort_name,type,country,begin,end,aliases_json,genres_json,checked_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(artistId, artist?.mbid ?? null, artist?.name ?? null, artist?.sortName ?? null,
          artist?.type ?? null, artist?.country ?? null, artist?.begin ?? null, artist?.end ?? null,
          artist ? json(artist.aliases ?? []) : null, artist ? json(artist.genres ?? []) : null, now);
        if (artist) {
          const ins = this.#sql("INSERT OR IGNORE INTO mb_aliases(alias_norm,artist_id,alias,locale) VALUES(?,?,?,?)");
          const all = [...(artist.aliases ?? []), { name: artist.name }, { name: artist.sortName }];
          for (const a of all) {
            const norm = a?.name ? normTitle(a.name) : "";
            if (norm) ins.run(norm, artistId, a.name, a.locale ?? null);
          }
        }
        if (lbArtistSimilar) {
          this.#sql("DELETE FROM lb_artist_similar WHERE artist_id=?").run(artistId);
          for (const s of lbArtistSimilar) this.#sql("INSERT OR REPLACE INTO lb_artist_similar(artist_id,similar_id,score) VALUES(?,?,?)").run(artistId, s.id, s.score);
        }
      }
    });
  }

  /** What /song/info shows: the recording and, for the first artist, country/type/genres/aliases. */
  mbInfo(videoId) {
    const r = this.#sql("SELECT mbid, first_release, lb_listens, lb_users FROM mb_recordings WHERE video_id=?").get(videoId);
    const out = {};
    if (r?.mbid) out.mb = { mbid: r.mbid, firstRelease: r.first_release, listens: r.lb_listens, users: r.lb_users };
    const aid = this.firstArtistId(videoId);
    const a = aid ? this.#sql("SELECT mbid, country, type, begin, genres_json, aliases_json FROM mb_artists WHERE artist_id=?").get(aid) : null;
    if (a?.mbid) {
      out.artist = {
        country: a.country, type: a.type, begin: a.begin, genres: parse(a.genres_json, []),
        aliases: parse(a.aliases_json, []).map((x) => x?.name).filter(Boolean).slice(0, 10),
      };
    }
    // MusicBrainz often has no genres for Persian artists: their Last.fm tags.
    if (!out.artist?.genres?.length) {
      const g = this.artistGenreTags(videoId);
      if (g.length) out.artist = { ...(out.artist || {}), genres: g };
    }
    return out;
  }

  /** Artists whose name or alias (any script) equals or starts with the query; PK prefix of mb_aliases. */
  artistsByAlias(query) {
    const q = normTitle(query);
    if (!q) return [];
    const exact = this.#sql("SELECT artist_id, alias FROM mb_aliases WHERE alias_norm = ? LIMIT 20").all(q);
    const prefix = this.#sql(`SELECT artist_id, alias FROM mb_aliases
      WHERE alias_norm >= ? AND alias_norm < ? || char(0x10FFFF) LIMIT 20`).all(q, q);
    const seen = new Set(), out = [];
    for (const r of [...exact, ...prefix]) {
      if (seen.has(r.artist_id)) continue;
      seen.add(r.artist_id);
      const a = this.#sql("SELECT id, name, subscribers FROM artists WHERE id=?").get(r.artist_id);
      if (a) out.push({ id: a.id, name: a.name, alias: r.alias, subscribers: a.subscribers });
      if (out.length >= 20) break;
    }
    return out;
  }

  mbStats() {
    const n = (q) => this.#sql(q).get().n;
    return {
      checked: n("SELECT COUNT(*) n FROM mb_recordings"),
      found: n("SELECT COUNT(*) n FROM mb_recordings WHERE mbid IS NOT NULL"),
    };
  }

  // ------------------------------------------------------------ audio analysis

  /**
   * Hand [n] stored songs to analyzer [server]: expired leases first, then
   * never-offered songs, most played first. Skips songs over 15 minutes.
   */
  #analysisDry = false;
  #analysisNew = new Set();

  leaseAnalysis(server, n, now = Date.now()) {
    n = Math.max(1, Math.min(Math.floor(Number(n)) || 1, 10));
    const until = now + ANALYSIS_LEASE_MS;
    return this.#tx(() => {
      // CROSS JOIN keeps SQLite on the few waiting rows (partial index): a
      // plain JOIN walked all ~80k stored songs first (108 s, froze home).
      const out = this.#sql(`SELECT a.video_id, s.duration_s FROM song_analysis a CROSS JOIN songs s ON s.video_id = a.video_id
        WHERE a.analyzed_at IS NULL AND a.lease_until < ? AND s.status = 'stored'
          AND (s.duration_s IS NULL OR s.duration_s <= ?)
        ORDER BY a.lease_until LIMIT ?`).all(now, ANALYSIS_MAX_S, n);
      // Songs stored since start, by id (cheap): most played first.
      if (out.length < n && this.#analysisNew.size) {
        const ids = [...this.#analysisNew];
        this.#analysisNew.clear();
        const seen = new Set(out.map((r) => r.video_id));
        const rows = [];
        for (let i = 0; i < ids.length; i += 500) {
          const part = ids.slice(i, i + 500);
          // +s.status: look the ids up by key. Past ~30 ids SQLite chose the
          // status index instead, walking every stored song (2-5 s on home).
          rows.push(...this.#sql(`SELECT s.video_id, s.duration_s, s.plays FROM songs s
            WHERE s.video_id IN (${part.map(() => "?").join(",")}) AND +s.status = 'stored'
              AND (s.duration_s IS NULL OR s.duration_s <= ?)
              AND NOT EXISTS (SELECT 1 FROM song_analysis x WHERE x.video_id = s.video_id)`).all(...part, ANALYSIS_MAX_S));
        }
        rows.sort((x, y) => (y.plays || 0) - (x.plays || 0));
        for (const r of rows) {
          if (seen.has(r.video_id)) continue;
          if (out.length < n) out.push(r);
          else this.#analysisNew.add(r.video_id); // next time
        }
      }
      // The never-offered scan walks every stored song (~45 s on home), so
      // it runs only until it finds none; later songs come via stored().
      if (out.length < n && !this.#analysisDry) {
        const fresh = this.#sql(`SELECT s.video_id, s.duration_s FROM songs s
          WHERE s.status = 'stored' AND (s.duration_s IS NULL OR s.duration_s <= ?)
            AND NOT EXISTS (SELECT 1 FROM song_analysis x WHERE x.video_id = s.video_id)
          ORDER BY s.plays DESC LIMIT ?`).all(ANALYSIS_MAX_S, n - out.length);
        if (!fresh.length) this.#analysisDry = true;
        const have = new Set(out.map((r) => r.video_id));
        out.push(...fresh.filter((r) => !have.has(r.video_id)));
      }
      const up = this.#sql(`INSERT INTO song_analysis(video_id, server, lease_until) VALUES(?,?,?)
        ON CONFLICT(video_id) DO UPDATE SET server=excluded.server, lease_until=excluded.lease_until`);
      for (const r of out) up.run(r.video_id, String(server || "?").slice(0, 40), until);
      return out.map((r) => ({ videoId: r.video_id, durationS: r.duration_s ?? null }));
    });
  }

  /** Store an analyzer's result; throws Error("invalid_...") on bad values. */
  saveAnalysis(videoId, result, server, now = Date.now()) {
    const r = result || {};
    const num = (v, lo, hi, name, { clamp = false, required = false } = {}) => {
      if (v == null) {
        if (required) throw new Error(`invalid_${name}`);
        return null;
      }
      const x = Number(v);
      if (typeof v === "boolean" || !Number.isFinite(x)) throw new Error(`invalid_${name}`);
      if (clamp) return Math.min(hi, Math.max(lo, x));
      if (x < lo || x > hi) throw new Error(`invalid_${name}`);
      return x;
    };
    const p = (name) => num(r[name], 0, 1, name, { clamp: true });
    const bpm = num(r.bpm, 30, 300, "bpm");
    const strength = num(r.keyStrength, 0, 1, "keyStrength", { clamp: true });
    const loudness = num(r.loudness, -100, 20, "loudness");
    let key = null, scale = null;
    if (r.key != null) {
      if (!/^[A-G][#b]?$/.test(String(r.key))) throw new Error("invalid_key");
      key = String(r.key);
    }
    if (r.scale != null) {
      if (r.scale !== "major" && r.scale !== "minor") throw new Error("invalid_scale");
      scale = r.scale;
    }
    let genres = null;
    if (r.genres != null) {
      if (!Array.isArray(r.genres)) throw new Error("invalid_genres");
      genres = r.genres.slice(0, 5).map((g) => ({
        name: String(g?.name ?? "").slice(0, 100),
        p: Math.min(1, Math.max(0, Number(g?.p) || 0)),
      })).filter((g) => g.name);
    }
    const row = [bpm, key, scale, strength, loudness, p("energy"), p("danceability"), p("happy"), p("sad"), p("relaxed"),
      p("aggressive"), p("party"), p("acoustic"), p("electronic"), p("instrumental"), p("valence"), p("arousal"),
      genres ? JSON.stringify(genres) : null, r.model == null ? null : String(r.model).slice(0, 80),
      String(server || "?").slice(0, 40), now];
    this.#tx(() => {
    this.#sql(`INSERT INTO song_analysis(video_id, bpm, key, scale, key_strength, loudness, energy, danceability, happy,
      sad, relaxed, aggressive, party, acoustic, electronic, instrumental, valence, arousal, genres_json, model, server,
      analyzed_at, lease_until, error) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)
      ON CONFLICT(video_id) DO UPDATE SET bpm=excluded.bpm, key=excluded.key, scale=excluded.scale,
        key_strength=excluded.key_strength, loudness=excluded.loudness, energy=excluded.energy,
        danceability=excluded.danceability, happy=excluded.happy, sad=excluded.sad, relaxed=excluded.relaxed,
        aggressive=excluded.aggressive, party=excluded.party, acoustic=excluded.acoustic,
        electronic=excluded.electronic, instrumental=excluded.instrumental, valence=excluded.valence,
        arousal=excluded.arousal, genres_json=excluded.genres_json, model=excluded.model, server=excluded.server,
        analyzed_at=excluded.analyzed_at, lease_until=NULL, error=NULL`).run(videoId, ...row);
    this.mood.invalidate(videoId);
    this.#analysisTags(videoId, genres);
    });
  }

  /** The song could not be analyzed: marked done so it is not offered again. */
  saveAnalysisError(videoId, error, now = Date.now()) {
    this.#sql(`INSERT INTO song_analysis(video_id, analyzed_at, error) VALUES(?,?,?)
      ON CONFLICT(video_id) DO UPDATE SET analyzed_at=excluded.analyzed_at, error=excluded.error, lease_until=NULL`)
      .run(videoId, now, String(error || "error").slice(0, 300));
  }

  /** null until analyzed successfully. */
  analysisInfo(videoId) {
    const r = this.#sql("SELECT * FROM song_analysis WHERE video_id=?").get(videoId);
    if (!r || r.analyzed_at == null || r.error != null) return null;
    return {
      bpm: r.bpm, key: r.key, scale: r.scale, keyStrength: r.key_strength, loudness: r.loudness,
      energy: r.energy, danceability: r.danceability,
      mood: { happy: r.happy, sad: r.sad, relaxed: r.relaxed, aggressive: r.aggressive, party: r.party },
      valence: r.valence, arousal: r.arousal, acoustic: r.acoustic, electronic: r.electronic,
      instrumental: r.instrumental, genres: parse(r.genres_json, []),
    };
  }

  analysisStats(now = Date.now()) {
    const n = (q, ...a) => this.#sql(q).get(...a).n;
    return {
      analyzed: n("SELECT COUNT(*) n FROM song_analysis WHERE analyzed_at IS NOT NULL AND error IS NULL"),
      failed: n("SELECT COUNT(*) n FROM song_analysis WHERE error IS NOT NULL"),
      leased: n("SELECT COUNT(*) n FROM song_analysis WHERE analyzed_at IS NULL AND lease_until >= ?", now),
    };
  }

  // ------------------------------------------------------------ tags per song (song_tags)

  /** Replace what [src] said about a song; tags already given by another source keep the higher weight. */
  #setTags(videoId, src, list) {
    this.#sql("DELETE FROM song_tags WHERE video_id=? AND src=?").run(videoId, src);
    const ins = this.#sql(`INSERT INTO song_tags(tag,video_id,weight,src) VALUES(?,?,?,?)
      ON CONFLICT(tag,video_id) DO UPDATE SET weight=MAX(COALESCE(weight,0),COALESCE(excluded.weight,0))`);
    const seen = new Set();
    for (const { tag, weight } of list) {
      const t = cleanTag(tag);
      if (!t || seen.has(t)) continue;
      seen.add(t);
      ins.run(t, videoId, weight, src);
    }
  }

  /** Last.fm tags in order: weight 1 for the first down to 0.3 for the last. */
  #lastfmTags(videoId, tags) {
    const n = tags.length;
    this.#setTags(videoId, "lastfm", tags.map((tag, i) => ({ tag, weight: n > 1 ? 1 - (0.7 * i) / (n - 1) : 1 })));
  }

  #analysisTags(videoId, genres) {
    // Essentia genres read "Hip Hop---Trap": tag both the family and the style.
    const tags = (genres ?? []).flatMap((g) =>
      String(g?.name ?? "").split("---").map((t) => t.trim()).filter(Boolean).map((tag) => ({ tag, weight: g.p })));
    this.#setTags(videoId, "analysis", tags);
    // The mood tag is the felt label (title, tags, lyrics, votes and the catalog's own percentiles).
    const f = this.mood.feltFor(videoId);
    // Every strong felt mood (a party rap song is energetic and dance).
    const moods = f ? Object.keys(FELT_TAG).filter((m) => m === f.label || f[m] >= 0.6).sort((a, b) => f[b] - f[a]) : [];
    this.#setTags(videoId, "mood", moods.map((m) => ({ tag: FELT_TAG[m], weight: f[m] })));
  }

  // ------------------------------------------------------------ felt mood

  get mood() { return (this.#moodModel ??= new MoodModel({ catalog: this })); }
  #moodModel = null;

  /** Raw numbers of every analyzed song (calibration and candidate lists). */
  analysisMoodRows(cap = 10_000) {
    // Above [cap] rows only every stride-th rowid is read, so the pass stays bounded (a sample is plenty for percentiles).
    const stride = Math.max(1, Math.ceil((this.#sql("SELECT MAX(rowid) m FROM song_analysis").get().m ?? 0) / cap));
    return this.#sql(`SELECT video_id id, sad, happy, relaxed, aggressive, party, danceability, energy, valence, arousal, scale
      FROM song_analysis WHERE analyzed_at IS NOT NULL AND error IS NULL AND rowid % ? = 0`.replace("rowid % ? = 0", stride > 1 ? "rowid % ? = 0" : "? > 0")).all(stride);
  }

  /** What the felt model reads about one song; null without analysis. */
  moodInputs(videoId) {
    const row = this.#sql(`SELECT video_id id, sad, happy, relaxed, aggressive, party, danceability, energy, valence, arousal, scale
      FROM song_analysis WHERE video_id=? AND analyzed_at IS NOT NULL AND error IS NULL`).get(videoId);
    if (!row) return null;
    const s = this.#sql("SELECT title FROM songs WHERE video_id=?").get(videoId) ?? this.#sql("SELECT title FROM tracks WHERE video_id=?").get(videoId);
    const tags = this.#sql("SELECT tag, weight, src FROM song_tags WHERE video_id=? LIMIT 50").all(videoId);
    const l = this.#sql("SELECT body FROM lyrics WHERE video_id=? AND body IS NOT NULL").get(videoId);
    let lyrics = null;
    if (l) {
      const lines = parse(l.body, {})?.lines;
      if (Array.isArray(lines)) lyrics = lines.map((x) => String(x?.x ?? x?.text ?? "")).join("\n");
    }
    return { row, title: s?.title ?? "", tags, lyrics };
  }

  /** {counts, mine} of the votes on a song; [uid] = the asker. */
  moodVotes(videoId, uid = null) {
    const counts = {};
    let mine = null;
    for (const r of this.#sql("SELECT uid, mood FROM mood_votes WHERE video_id=?").all(videoId)) {
      counts[r.mood] = (counts[r.mood] ?? 0) + 1;
      if (uid && r.uid === uid) mine = r.mood;
    }
    return Object.keys(counts).length ? { counts, mine } : null;
  }

  /** One vote per user and song (a new one replaces the old). */
  voteMood(videoId, uid, mood, now = Date.now()) {
    if (!["sad", "happy", "chill", "energetic", "dance"].includes(mood) || !uid) throw new Error("invalid_vote");
    this.#sql(`INSERT INTO mood_votes(video_id, uid, mood, at) VALUES(?,?,?,?)
      ON CONFLICT(video_id, uid) DO UPDATE SET mood=excluded.mood, at=excluded.at`).run(videoId, String(uid), mood, now);
    this.mood.invalidate(videoId);
    if (this.analysisInfo(videoId)) this.#tx(() => this.#analysisTags(videoId, parse(this.#sql("SELECT genres_json FROM song_analysis WHERE video_id=?").get(videoId)?.genres_json, [])));
  }

  /** One slice of the one-off re-tag of analyzed songs with the felt label: { done, n }. */
  retagMoods(limit = 500) {
    // v2: the mood model changed (2026-12-06; energetic minor-key songs
    // were tagged sad). Runs only where backfills are on (HOME_BACKFILLS=1).
    const key = "mood_retag_v2";
    const st = parse(this.#sql("SELECT value FROM meta WHERE key=?").get(key)?.value, { a: 0, d: false });
    if (st.d) return { done: true, n: 0 };
    let n = 0;
    this.#tx(() => {
      const maxA = this.#sql("SELECT MAX(rowid) m FROM song_analysis").get().m ?? 0;
      if (st.a < maxA) {
        const rows = this.#sql(`SELECT video_id, genres_json FROM song_analysis
          WHERE rowid > ? AND rowid <= ? AND analyzed_at IS NOT NULL AND error IS NULL`).all(st.a, st.a + limit);
        for (const r of rows) { this.#analysisTags(r.video_id, parse(r.genres_json, [])); n++; }
        st.a += limit;
      } else st.d = true;
      this.#sql("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)").run(key, JSON.stringify(st));
    });
    return { done: st.d, n };
  }

  tagsOf(videoId) {
    return this.#sql("SELECT tag, weight, src FROM song_tags WHERE video_id=? ORDER BY weight DESC LIMIT 50").all(videoId);
  }

  tagExists(tag) { return !!this.#sql("SELECT 1 FROM song_tags WHERE tag=? LIMIT 1").get(tag); }

  /** Songs having [tag], at most [cap] counted (index song_tags_tag_w). */
  tagCount(tag, cap = 2001) {
    return this.#sql("SELECT COUNT(*) n FROM (SELECT 1 FROM song_tags WHERE tag=? LIMIT ?)").get(tag, cap).n;
  }

  /** Best weighted songs of a tag (index song_tags_tag_w). */
  tagTop(tag, limit) {
    return this.#sql("SELECT video_id, weight FROM song_tags WHERE tag=? ORDER BY weight DESC LIMIT ?").all(tag, limit)
      .map((r) => ({ videoId: r.video_id, weight: r.weight }));
  }

  hasTag(tag, videoId) { return !!this.#sql("SELECT 1 FROM song_tags WHERE tag=? AND video_id=?").get(tag, videoId); }

  /**
   * One slice of the one-off copy of old Last.fm tags and analysis into song_tags:
   * a window of [limit] rowids per call, progress remembered in meta. { done, n }.
   */
  backfillSongTags(limit = 1000) {
    const key = "song_tags_backfill";
    const st = parse(this.#sql("SELECT value FROM meta WHERE key=?").get(key)?.value, { l: 0, a: 0, d: false });
    if (st.d) return { done: true, n: 0 };
    let n = 0;
    this.#tx(() => {
      const maxL = this.#sql("SELECT MAX(rowid) m FROM lastfm_tracks").get().m ?? 0;
      if (st.l < maxL) {
        const rows = this.#sql(`SELECT video_id, tags_json FROM lastfm_tracks WHERE rowid > ? AND rowid <= ?`).all(st.l, st.l + limit);
        for (const r of rows) {
          const tags = parse(r.tags_json, []);
          if (Array.isArray(tags) && tags.length) { this.#lastfmTags(r.video_id, tags); n++; }
        }
        st.l += limit;
      } else {
        const maxA = this.#sql("SELECT MAX(rowid) m FROM song_analysis").get().m ?? 0;
        if (st.a < maxA) {
          const rows = this.#sql(`SELECT video_id, genres_json, happy, sad, relaxed, aggressive, party FROM song_analysis
            WHERE rowid > ? AND rowid <= ? AND analyzed_at IS NOT NULL AND error IS NULL`).all(st.a, st.a + limit);
          for (const r of rows) { this.#analysisTags(r.video_id, parse(r.genres_json, [])); n++; }
          st.a += limit;
        } else st.d = true;
      }
      this.#sql("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)").run(key, JSON.stringify(st));
    });
    return { done: st.d, n };
  }

  // ------------------------------------------------------------ Discogs

  /** Songs not yet looked up on Discogs: archived + most played first, then a rowid cursor over tracks. */
  nextDiscogs(limit) {
    const row = (r) => ({
      videoId: r.video_id, title: r.title,
      artist: parse(r.artists_json, [])[0]?.name ?? r.artist ?? null,
    });
    const out = this.#playedTier("discogs_releases", `SELECT s.video_id, COALESCE(s.title, t.title) title, s.artist, COALESCE(s.artists_json, t.artists_json) artists_json
      FROM songs s INDEXED BY songs_played LEFT JOIN tracks t ON t.video_id = s.video_id
      WHERE s.plays > 0 AND s.status = 'stored' AND COALESCE(s.title, t.title, '') != ''
        AND NOT EXISTS (SELECT 1 FROM discogs_releases x WHERE x.video_id = s.video_id)
      ORDER BY s.plays DESC
      LIMIT ?`, limit).map(row);
    this.#addStored(out, "discogs_releases", limit, row);
    if (out.length >= limit || Date.now() < (this.#cursorIdle.discogs ?? 0)) return out;
    const seen = new Set(out.map((t) => t.videoId));
    const rest = this.#sql(`SELECT t.rowid r, t.video_id, t.title, t.artists_json
      FROM tracks t
      WHERE t.rowid > ? AND t.title IS NOT NULL AND t.title != ''
        AND NOT EXISTS (SELECT 1 FROM discogs_releases x WHERE x.video_id = t.video_id)
      ORDER BY t.rowid LIMIT ?`).all(this.#cursor.discogs ?? 0, limit - out.length);
    if (rest.length) this.#cursor.discogs = rest.at(-1).r;
    else {
      this.#cursor.discogs = 0;
      this.#cursorIdle.discogs = Date.now() + 30 * 60_000;
    }
    for (const r of rest) if (!seen.has(r.video_id)) out.push(row(r));
    return out;
  }

  /** release null = looked, nothing found. Genres and styles also become song tags. */
  saveDiscogs(videoId, release, now = Date.now()) {
    this.#tx(() => {
      this.#sql(`INSERT OR REPLACE INTO discogs_releases(video_id,release_id,master_id,year,genres_json,styles_json,country,label,checked_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(videoId, release?.releaseId ?? null, release?.masterId ?? null, release?.year ?? null,
        release ? json(release.genres ?? []) : null, release ? json(release.styles ?? []) : null,
        release?.country ?? null, release?.label ?? null, now);
      if (release) this.#setTags(videoId, "discogs", [...(release.genres ?? []), ...(release.styles ?? [])].map((tag) => ({ tag, weight: 1 })));
    });
  }

  /**
   * A genre when Deezer has none: Discogs (style, then genre), MusicBrainz
   * artist genres, the song's Last.fm tags, its artists' Last.fm tags, then
   * the genre heard in the audio. { genre, source } or null. Only key lookups.
   */
  genreGuess(videoId) {
    const d = this.#sql("SELECT genres_json, styles_json FROM discogs_releases WHERE video_id=?").get(videoId);
    const dg = [...parse(d?.styles_json, []), ...parse(d?.genres_json, [])].find((x) => typeof x === "string" && x);
    if (dg) return { genre: dg, source: "discogs" };
    const artists = this.#sql("SELECT artist_id FROM song_artists WHERE video_id=? ORDER BY position LIMIT 4").all(videoId).map((r) => r.artist_id);
    for (const a of artists) {
      const g = parse(this.#sql("SELECT genres_json FROM mb_artists WHERE artist_id=?").get(a)?.genres_json, [])
        .map((x) => (typeof x === "string" ? x : x?.name)).find(isGenreTag);
      if (g) return { genre: niceGenre(g), source: "musicbrainz" };
    }
    const lt = pickGenre(parse(this.#sql("SELECT tags_json FROM lastfm_tracks WHERE video_id=?").get(videoId)?.tags_json, []));
    if (lt) return { genre: niceGenre(lt), source: "lastfm" };
    for (const a of artists) {
      const g = pickGenre(parse(this.#sql("SELECT tags_json FROM lastfm_artists WHERE artist_id=?").get(a)?.tags_json, []));
      if (g) return { genre: niceGenre(g), source: "lastfm-artist" };
    }
    const top = parse(this.#sql("SELECT genres_json FROM song_analysis WHERE video_id=? AND error IS NULL").get(videoId)?.genres_json, [])[0];
    if (top?.name && top.p >= 0.25) {
      const [family, style] = String(top.name).split("---").map((x) => x.trim());
      return { genre: style && style !== family ? `${family} / ${style}` : family, source: "audio" };
    }
    return null;
  }

  /** The song's artists' genre-like Last.fm tags (when MusicBrainz has none). */
  artistGenreTags(videoId, limit = 5) {
    const out = [];
    for (const { artist_id: a } of this.#sql("SELECT artist_id FROM song_artists WHERE video_id=? ORDER BY position LIMIT 4").all(videoId)) {
      for (const t of parse(this.#sql("SELECT tags_json FROM lastfm_artists WHERE artist_id=?").get(a)?.tags_json, [])) {
        const g = isGenreTag(t) ? niceGenre(t) : null;
        if (g && !out.some((x) => x.toLowerCase() === g.toLowerCase())) out.push(g);
      }
    }
    return out.slice(0, limit);
  }

  discogsInfo(videoId) {
    const r = this.#sql("SELECT * FROM discogs_releases WHERE video_id=?").get(videoId);
    if (!r || r.release_id == null) return null;
    return { releaseId: r.release_id, masterId: r.master_id, year: r.year, genres: parse(r.genres_json, []),
      styles: parse(r.styles_json, []), country: r.country, label: r.label };
  }

  discogsStats() {
    const n = (q) => this.#sql(q).get().n;
    return {
      checked: n("SELECT COUNT(*) n FROM discogs_releases"),
      found: n("SELECT COUNT(*) n FROM discogs_releases WHERE release_id IS NOT NULL"),
    };
  }

  // ------------------------------------------------------------ Odesli links

  linksExt(videoId) {
    const r = this.#sql("SELECT page_url, links_json, fetched_at FROM song_links_ext WHERE video_id=?").get(videoId);
    return r ? { pageUrl: r.page_url, links: parse(r.links_json, {}), fetchedAt: r.fetched_at } : null;
  }

  saveLinksExt(videoId, pageUrl, links, now = Date.now()) {
    this.#sql("INSERT OR REPLACE INTO song_links_ext(video_id,page_url,links_json,fetched_at) VALUES(?,?,?,?)")
      .run(videoId, pageUrl ?? null, JSON.stringify(links ?? {}), now);
  }

  // ------------------------------------------------------------ smart search (search_fts)

  #ftsPut(rowid, videoId, title, artistsJson) {
    this.#sql("DELETE FROM search_fts WHERE rowid=?").run(rowid);
    if (!title) return;
    const artists = parse(artistsJson, []).map((a) => a?.name).filter(Boolean).join(" ");
    this.#sql("INSERT INTO search_fts(rowid,video_id,title,artists) VALUES(?,?,?,?)")
      .run(rowid, videoId, normSearch(title), normSearch(artists));
  }

  /** Index one slice of tracks (rowid cursor in meta search_fts_cursor). { n, done }. */
  ftsFill(limit = 2000) {
    if (!this.ftsMode || this.#ftsDone) return { n: 0, done: true };
    const cur = Number(this.#sql("SELECT value FROM meta WHERE key='search_fts_cursor'").get()?.value) || 0;
    const rows = this.#sql("SELECT rowid r, video_id, title, artists_json FROM tracks WHERE rowid > ? ORDER BY rowid LIMIT ?").all(cur, limit);
    if (!rows.length) { this.#ftsDone = true; return { n: 0, done: true }; }
    this.#tx(() => {
      for (const r of rows) this.#ftsPut(r.r, r.video_id, r.title, r.artists_json);
      this.#sql("INSERT OR REPLACE INTO meta(key,value) VALUES('search_fts_cursor',?)").run(String(rows.at(-1).r));
    });
    return { n: rows.length, done: false };
  }

  ftsStats() {
    const cursor = Number(this.#sql("SELECT value FROM meta WHERE key='search_fts_cursor'").get()?.value) || 0;
    const max = this.#sql("SELECT MAX(rowid) m FROM tracks").get().m ?? 0;
    return { mode: this.ftsMode, cursor, maxRowid: max, done: cursor >= max };
  }

  /** Raw FTS hits for a MATCH expression: { videoId, title, artists, rank }. Ordered by bm25 only when asked. */
  ftsSearch(expr, limit, ranked = true) {
    if (!this.ftsMode) return [];
    const q = ranked
      ? "SELECT video_id, title, artists, bm25(search_fts) rank FROM search_fts WHERE search_fts MATCH ? ORDER BY rank LIMIT ?"
      : "SELECT video_id, title, artists, 0 rank FROM search_fts WHERE search_fts MATCH ? LIMIT ?";
    try {
      return this.#sql(q).all(expr, limit).map((r) => ({ videoId: r.video_id, title: r.title, artists: r.artists, rank: r.rank }));
    } catch { return []; } // malformed expression
  }

  /** Cards for result songs: three batched primary key lookups (tracks, songs, lastfm_tracks). */
  songCards(videoIds) {
    const out = new Map();
    const ids = [...new Set(videoIds)];
    const rows = (table, cols, chunk) => {
      const q = `SELECT video_id, ${cols} FROM ${table} WHERE video_id IN (${chunk.map(() => "?").join(",")})`;
      return this.db.prepare(q).all(...chunk);
    };
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      const T = new Map(rows("tracks", "title, artists_json, album, duration_s", chunk).map((r) => [r.video_id, r]));
      const S = new Map(rows("songs", "status, plays, title, artists_json, album, duration_s", chunk).map((r) => [r.video_id, r]));
      const L = new Map(rows("lastfm_tracks", "listeners", chunk).map((r) => [r.video_id, r]));
      for (const id of chunk) {
        const t = T.get(id), s = S.get(id);
        if ((!t && !s) || this.blocked.has(id)) continue;
        const src = t ?? s;
        out.set(id, {
          videoId: id, title: s?.title ?? t?.title ?? null,
          artists: cardArtists(t?.artists_json, s?.artists_json),
          album: src.album ?? s?.album ?? null, durationS: src.duration_s ?? s?.duration_s ?? null,
          archived: s?.status === "stored", plays: s?.plays ?? 0, listeners: L.get(id)?.listeners ?? 0,
        });
      }
    }
    return out;
  }

  /**
   * Candidates for a mood shelf: analyzed songs whose FELT score for [mood] is at least [min], best first
   * (score, then archived, then plays). Candidate lists come from the model's calibration pass (in memory);
   * only the best few hundred are re-scored with title, tags, lyrics and votes.
   */
  moodSongs(mood, n, min = 0.55) {
    const felt = MOOD_FELT[mood];
    if (!felt) return [];
    const top = this.mood.candidates(felt).slice(0, Math.max(200, n * 4));
    const rows = [];
    for (const c of top) {
      const f = this.mood.feltFor(c.id);
      if (!f || f[felt] < min) continue;
      const s = this.#sql("SELECT status, plays FROM songs WHERE video_id=?").get(c.id);
      rows.push({ id: c.id, p: f[felt], status: s?.status, plays: s?.plays });
    }
    const score = (r) => r.p + (r.status === "stored" ? 0.15 : 0) + Math.min(0.2, Math.log10(1 + (r.plays ?? 0)) * 0.07);
    rows.sort((x, y) => score(y) - score(x));
    const cards = this.songCards(rows.slice(0, n * 2).map((r) => r.id));
    const out = [];
    for (const r of rows.slice(0, n * 2)) {
      const c = cards.get(r.id);
      if (c?.title) out.push(c);
      if (out.length >= n) break;
    }
    return out;
  }

  /** Artists whose name starts with the query, any case (index artists_name_nocase). */
  artistsByNamePrefix(query, limit = 20) {
    const q = String(query ?? "").trim();
    if (q.length < 2) return [];
    return this.#sql(`SELECT id, name, subscribers FROM artists
      WHERE name COLLATE NOCASE >= ? AND name COLLATE NOCASE < ? || char(0x10FFFF) LIMIT 200`).all(q, q)
      .sort((a, b) => (b.subscribers ?? 0) - (a.subscribers ?? 0)).slice(0, limit)
      .map((a) => ({ id: a.id, name: a.name, alias: null, subscribers: a.subscribers }));
  }

  /** A few songs of an artist (index song_artists_artist). */
  songIdsOfArtist(artistId, limit = 100) {
    return this.#sql("SELECT video_id, position FROM song_artists WHERE artist_id=? LIMIT ?").all(artistId, limit)
      .map((r) => ({ videoId: r.video_id, position: r.position ?? 0 }));
  }

  /** Artist facts for the player's "About": artists row, MusicBrainz country/begin/genres, Last.fm listeners (PK lookups). */
  artistBrief(artistId) {
    const a = this.#sql("SELECT id, name, subscribers FROM artists WHERE id=?").get(artistId);
    if (!a) return null;
    const m = this.#sql("SELECT country, begin, genres_json FROM mb_artists WHERE artist_id=? AND mbid IS NOT NULL").get(artistId);
    const l = this.#sql("SELECT listeners FROM lastfm_artists WHERE artist_id=?").get(artistId);
    return {
      id: a.id, name: a.name, subscribers: a.subscribers ?? null, listeners: l?.listeners ?? null,
      country: m?.country ?? null, genres: parse(m?.genres_json, []).filter((g) => typeof g === "string").slice(0, 6), begin: m?.begin ?? null,
    };
  }

  /** Similar artists: YouTube Music's related first, then Last.fm, then ListenBrainz; unique, with names. */
  similarArtists(artistId, limit = 12) {
    const out = [], seen = new Set([artistId]);
    const take = (rows) => {
      for (const r of rows) {
        if (out.length >= limit) return;
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        const a = this.#sql("SELECT name, subscribers FROM artists WHERE id=?").get(r.id);
        if (a?.name) out.push({ id: r.id, name: a.name, subscribers: a.subscribers ?? null });
      }
    };
    const n = limit * 2;
    take(this.#sql("SELECT related_id id FROM artist_related WHERE artist_id=? ORDER BY rank LIMIT ?").all(artistId, n));
    take(this.#sql("SELECT similar_id id FROM lastfm_artist_similar WHERE artist_id=? ORDER BY match DESC LIMIT ?").all(artistId, n));
    take(this.#sql("SELECT similar_id id FROM lb_artist_similar WHERE artist_id=? ORDER BY score DESC LIMIT ?").all(artistId, n));
    return out;
  }

  /** Release facts for result songs, batched primary key lookups: Map id -> {date: "YYYY-.."|null, users}. */
  songFacts(videoIds) {
    const out = new Map();
    const ids = [...new Set(videoIds)];
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400), ph = chunk.map(() => "?").join(",");
      const q = (sql) => this.#sql(sql.replace("?", ph)).all(...chunk);
      const I = new Map(q("SELECT video_id, release_date FROM song_info WHERE video_id IN (?)").map((r) => [r.video_id, r]));
      const M = new Map(q("SELECT video_id, first_release, lb_users FROM mb_recordings WHERE video_id IN (?)").map((r) => [r.video_id, r]));
      const T = new Map(q("SELECT video_id, year FROM tracks WHERE video_id IN (?)").map((r) => [r.video_id, r]));
      for (const id of chunk) {
        const y = T.get(id)?.year;
        out.set(id, {
          date: I.get(id)?.release_date || M.get(id)?.first_release || (y ? String(y) : null) || null,
          users: M.get(id)?.lb_users ?? 0,
        });
      }
    }
    return out;
  }

  /** Subscribers and Last.fm listeners per artist id (batched primary key lookups): Map id -> {name, subscribers, listeners}. */
  artistFacts(artistIds) {
    const out = new Map();
    const ids = [...new Set(artistIds)];
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400), ph = chunk.map(() => "?").join(",");
      const A = this.#sql(`SELECT id, name, subscribers FROM artists WHERE id IN (${ph})`).all(...chunk);
      const L = new Map(this.#sql(`SELECT artist_id, listeners FROM lastfm_artists WHERE artist_id IN (${ph})`).all(...chunk).map((r) => [r.artist_id, r.listeners]));
      for (const a of A) out.set(a.id, { name: a.name, subscribers: a.subscribers ?? null, listeners: L.get(a.id) ?? null });
    }
    return out;
  }

  /** Artist ids of the given songs (batched index lookups), for "artists the listener has played". */
  artistIdsOfSongs(videoIds, max = 1500) {
    const out = new Set();
    const ids = [...videoIds].slice(0, max);
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      for (const r of this.#sql(`SELECT DISTINCT artist_id FROM song_artists WHERE video_id IN (${chunk.map(() => "?").join(",")})`).all(...chunk)) out.add(r.artist_id);
    }
    return out;
  }

  close() { this.db.close(); }

  /** Listeners' lyric timing fixes (lyric_timing.js). */
  get timing() { return (this.#timing ??= new LyricTiming(this)); }
  #timing = null;
  /** Who may change shared lyrics, and the versions before (lyric_votes.js). Home only. */
  get lyricVotes() { return (this.#lyricVotes ??= new LyricVotes(this)); }
  #lyricVotes = null;
}
