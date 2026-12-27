// Playlist import: fetch tracks from Spotify / Apple / SoundCloud / YouTube /
// CSV, then match each row to a YouTube video_id for MiniPlayer's library.
import { ASK, spawn, withSlot } from "./child.js";
import { norm } from "./spotify.js";

const IMPORT_LIMIT = 500;
const YT_ID = /^[\w-]{11}$/;
/** { total }: how many songs the list really has, said only when we took fewer because of the limit. */
const cutFrom = (total, tracks) => (tracks.length >= IMPORT_LIMIT && total > tracks.length ? { total } : {});

// --- Matching an imported song to a YouTube Music result -------------------

/** Version tags that don't change which song it is ("- Original Mix", "(feat. X)"). */
const VERSION_TAIL = /\s+[-–—]\s+(original( mix| version)?|radio edit|remaster(ed)?( \d{4})?|\d{4} remaster(ed)?|single version|album version|explicit|clean)\s*$/i;
/** A different recording of the song, unless the import asks for it. */
const OTHER_TAKE = /\b(live|cover|reimagined|remix|karaoke|instrumental|acoustic|unplugged|sped ?up|slowed|reverb|8d|lofi|lo-fi|piano version|in concert)\b/i;

export function cleanImportTitle(t) {
  return String(t || "").replace(VERSION_TAIL, "").replace(/\s*[([](feat|ft|with)\.?\s[^)\]]*[)\]]/gi, "").trim();
}

/** "A, B & C feat. D" → ["A","B","C","D"]. */
export function splitArtists(s) {
  return String(s || "")
    .split(/\s*(?:,|&|\bfeat\.?|\bft\.?|\bx\b|\band\b|،)\s*/i)
    .map((x) => x.trim())
    .filter(Boolean);
}

/** 0..1 likeness of two normalized strings (edit distance). */
function likeness(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > Math.max(m, n) / 2) return 0;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[n] / Math.max(m, n);
}

function nameScore(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const l = likeness(a, b);
  if (l >= 0.8) return 0.9; // Persian spellings: shamaizadeh / shamaeezadeh
  if (Math.min(a.length, b.length) >= 4 && (a.includes(b) || b.includes(a))) return 0.7;
  return 0;
}

/**
 * 0..1: is [cand] ({title, artist, durationS}) the imported song ({title,
 * artist, durationS})? Title 45%, artist 35%, length 20%; a live/cover/remix
 * the import didn't ask for loses half its title score.
 */
export function scoreImportMatch(want, cand) {
  return importMatchParts(want, cand).score;
}

/** The score and its artist part (0..1), see [scoreImportMatch]. */
export function importMatchParts(want, cand) {
  const wt = norm(cleanImportTitle(want.title)), ct = norm(cleanImportTitle(cand.title));
  let title = nameScore(wt, ct);
  if (OTHER_TAKE.test(cand.title || "") && !OTHER_TAKE.test(want.title || "")) title *= 0.5;
  const wa = splitArtists(want.artist).map(norm).filter(Boolean);
  const ca = splitArtists(cand.artist).map(norm).filter(Boolean);
  let artist = 0;
  for (const a of wa) for (const b of ca) artist = Math.max(artist, nameScore(a, b));
  // The artist is often in the video title ("Artist - Song") instead.
  if (artist < 0.7 && wa.some((a) => a.length >= 4 && norm(cand.title).includes(a))) artist = Math.max(artist, 0.8);
  let dur = 0.5;
  if (Number.isFinite(want.durationS) && Number.isFinite(cand.durationS)) {
    const d = Math.abs(cand.durationS - want.durationS);
    dur = d <= 3 ? 1 : d <= 8 ? 0.7 : d <= 20 ? 0.3 : 0;
  }
  return { score: Math.round((0.45 * title + 0.35 * artist + 0.2 * dur) * 1000) / 1000, artist };
}

/** Detect which source a playlist URL belongs to. */
export function detectSource(url) {
  const u = String(url || "").trim();
  if (!u) return null;
  let host = "";
  try {
    host = new URL(u).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (/(^|\.)(youtube|music\.youtube)\.com$/.test(host) || host === "youtu.be") return "youtube";
  if (/(^|\.)spotify\.com$/.test(host) || host === "spotify.link" || host === "spotify.app.link") return "spotify";
  if (/(^|\.)soundcloud\.com$/.test(host)) return "soundcloud";
  if (/(^|\.)music\.apple\.com$/.test(host)) return "apple";
  return null;
}

/** Spotify playlist id from open.spotify.com / spotify:playlist:… */
export function parseSpotifyPlaylistId(url) {
  const s = String(url || "").trim();
  const m =
    /spotify\.com\/(?:intl-[a-z]{2}\/)?playlist\/([A-Za-z0-9]+)/i.exec(s) ||
    /spotify:playlist:([A-Za-z0-9]+)/i.exec(s);
  return m?.[1] || null;
}

/** Spotify playlist or album: { kind, id } from open.spotify.com / spotify:… links. */
export function parseSpotifyLink(url) {
  const s = String(url || "").trim();
  const m =
    /spotify\.com\/(?:intl-[a-z]{2}\/)?(?:embed\/)?(playlist|album)\/([A-Za-z0-9]+)/i.exec(s) ||
    /spotify:(playlist|album):([A-Za-z0-9]+)/i.exec(s);
  return m ? { kind: m[1].toLowerCase(), id: m[2] } : null;
}

/**
 * The phone app shares short links (spotify.link/…): their redirect gives
 * the open.spotify.com address. Other links come back unchanged.
 */
export async function expandSpotifyLink(url, { fetchImpl = fetch } = {}) {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return url;
  }
  if (host !== "spotify.link" && host !== "spotify.app.link") return url;
  let next = url;
  for (let i = 0; i < 3; i++) {
    const res = await fetchImpl(next, { redirect: "manual", signal: AbortSignal.timeout(10_000), headers: { "User-Agent": "Mozilla/5.0" } });
    const loc = res.headers.get("location");
    if (loc && parseSpotifyLink(loc)) return loc;
    if (!loc) {
      // Some short links answer a page that holds the address.
      const m = /https:\/\/open\.spotify\.com\/(?:playlist|album)\/[A-Za-z0-9]+/.exec(await res.text().catch(() => ""));
      return m ? m[0] : url;
    }
    next = new URL(loc, next).toString();
    if (!/^(spotify\.link|spotify\.app\.link)$/.test(new URL(next).hostname)) return next;
  }
  return next;
}

/**
 * A public Spotify playlist or album without API keys: the embed page
 * (open.spotify.com/embed/…) carries its name and songs (title, artists,
 * length) in its page data. Up to the first ~100 songs.
 */
export async function fetchSpotifyEmbed({ kind, id }, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`https://open.spotify.com/embed/${kind}/${id}`, {
    headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36", "Accept-Language": "en" },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 404) throw Object.assign(new Error("spotify_not_found"), { status: 404 });
  if (!res.ok) throw Object.assign(new Error(`spotify_${res.status}`), { status: 502 });
  const html = await res.text();
  const m = /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  if (!m) throw Object.assign(new Error("spotify_unreadable"), { status: 502 });
  let entity;
  try {
    entity = JSON.parse(m[1])?.props?.pageProps?.state?.data?.entity;
  } catch {
    entity = null;
  }
  const list = Array.isArray(entity?.trackList) ? entity.trackList : null;
  if (!list) throw Object.assign(new Error("spotify_unreadable"), { status: 502 });
  const tracks = [];
  for (const t of list) {
    const title = typeof t?.title === "string" ? t.title.trim() : "";
    if (!title) continue;
    tracks.push({
      title: title.slice(0, 200),
      artist: String(t.subtitle || "").replace(/\u00a0/g, " ").trim().slice(0, 200),
      durationS: Number.isFinite(t.duration) ? Math.round(t.duration / 1000) : null,
      isrc: null,
      externalId: typeof t.uri === "string" ? t.uri.split(":").pop() : null,
      videoId: null,
    });
    if (tracks.length >= IMPORT_LIMIT) break;
  }
  return { name: String(entity.name || entity.title || (kind === "album" ? "Spotify album" : "Spotify playlist")).slice(0, 200), tracks, ...cutFrom(list.length, tracks) };
}

/**
 * SoundCloud titles are often "Artist - Title" uploaded by a label or
 * channel: split them so matching sees the real artist.
 */
export function splitSoundcloudTitle(title, uploader) {
  const m = /^(.{1,80}?)\s+[-–—]\s+(.+)$/.exec(String(title || "").trim());
  if (!m) return { title, artist: uploader };
  return { title: m[2].trim(), artist: m[1].trim() };
}

/** Apple Music catalog playlist: { storefront, id } from music.apple.com URL. */
export function parseApplePlaylist(url) {
  const s = String(url || "").trim();
  const m = /music\.apple\.com\/([a-z]{2})\/playlist\/[^/]*\/(pl\.[A-Za-z0-9_-]+)/i.exec(s)
    || /music\.apple\.com\/([a-z]{2})\/playlist\/(pl\.[A-Za-z0-9_-]+)/i.exec(s);
  if (!m) return null;
  return { storefront: m[1].toLowerCase(), id: m[2] };
}

/** Minimal CSV → rows. Headers: Title/Track Name, Artist/Artist Name, optional ISRC, Duration. */
export function parseCsv(text) {
  const raw = String(text || "").replace(/^\uFEFF/, "").trim();
  if (!raw) return { name: "Imported playlist", tracks: [] };
  const lines = [];
  let cur = "", inQ = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"') {
      if (inQ && raw[i + 1] === '"') { cur += '"'; i++; }
      else inQ = !inQ;
    } else if ((c === "\n" || c === "\r") && !inQ) {
      if (c === "\r" && raw[i + 1] === "\n") i++;
      if (cur.trim()) lines.push(cur);
      cur = "";
    } else cur += c;
  }
  if (cur.trim()) lines.push(cur);

  const split = (line) => {
    const cells = [];
    let cell = "", q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') {
        if (q && line[i + 1] === '"') { cell += '"'; i++; }
        else q = !q;
      } else if (c === "," && !q) { cells.push(cell.trim()); cell = ""; }
      else cell += c;
    }
    cells.push(cell.trim());
    return cells;
  };

  const header = split(lines[0]).map((h) => h.toLowerCase());
  const col = (...names) => {
    for (const n of names) {
      const i = header.indexOf(n);
      if (i >= 0) return i;
    }
    return -1;
  };
  const iTitle = col("title", "track name", "track", "song", "name");
  const iArtist = col("artist", "artist name", "artists", "album artist");
  const iIsrc = col("isrc");
  const iDur = col("duration", "duration (ms)", "time", "length");
  if (iTitle < 0) throw new Error("csv_needs_title");

  const tracks = [];
  let total = 0;
  for (const line of lines.slice(1)) {
    const cells = split(line);
    const title = cells[iTitle] || "";
    if (!title) continue;
    total++;
    if (tracks.length >= IMPORT_LIMIT) continue; // only counted
    let durationS = null;
    if (iDur >= 0 && cells[iDur]) {
      const d = cells[iDur];
      if (/^\d+:\d{2}/.test(d)) {
        const p = d.split(":").map(Number);
        durationS = p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
      } else {
        const n = Number(d);
        if (Number.isFinite(n)) durationS = n > 1000 ? Math.round(n / 1000) : Math.round(n);
      }
    }
    tracks.push({
      title: title.slice(0, 200),
      artist: (iArtist >= 0 ? cells[iArtist] : "")?.slice(0, 200) || "",
      durationS,
      isrc: iIsrc >= 0 && cells[iIsrc] ? String(cells[iIsrc]).replace(/\s/g, "").toUpperCase() : null,
      externalId: null,
      videoId: null,
    });
  }
  return { name: "Imported playlist", tracks, ...cutFrom(total, tracks) };
}

/**
 * Flat playlist via yt-dlp (YouTube + SoundCloud). Returns rows with optional videoId.
 */
export async function flatPlaylistViaYtdlp(pageUrl, opts = {}) {
  if (!opts.full) return ytdlpPlaylistRun(pageUrl, opts);
  // Full read (SoundCloud): count the songs with a quick flat read, then
  // read them in up to 4 parts at once (~0.4 s a song each), in order.
  const lim = Math.min(Math.max(Number(opts.limit) || IMPORT_LIMIT, 1), IMPORT_LIMIT);
  const flat = await ytdlpPlaylistRun(pageUrl, { ...opts, full: false, keepNumbers: true, timeoutMs: 30_000 });
  const n = Math.min(flat.tracks.length, lim);
  if (n === 0) return { name: flat.name, tracks: [] };
  const parts = Math.min(4, Math.ceil(n / 60));
  const size = Math.ceil(n / parts);
  const runs = [];
  for (let i = 0; i < parts; i++) {
    const from = i * size + 1, to = Math.min(n, (i + 1) * size);
    if (from > to) break;
    runs.push(ytdlpPlaylistRun(pageUrl, { ...opts, items: `${from}-${to}` }).catch(() => ({ tracks: [] })));
  }
  const tracks = (await Promise.all(runs)).flatMap((r) => r.tracks);
  return { name: flat.name, tracks: tracks.slice(0, lim), ...(flat.total ? { total: flat.total } : {}) };
}

/** One read at a time per place (a long list is read in pieces). */
const ytdlpPlaylistRun = (pageUrl, opts = {}) => withSlot(ASK, () => ytdlpPlaylistPart(pageUrl, opts), { waitMs: 3 * 60_000, solves: Boolean(opts.full) });

function ytdlpPlaylistPart(pageUrl, { limit = IMPORT_LIMIT, ytdlpBin = "yt-dlp", spawnFn = spawn, extraArgs = [], full = false, timeoutMs = 90_000, items = null, keepNumbers = false } = {}) {
  const lim = Math.min(Math.max(Number(limit) || IMPORT_LIMIT, 1), IMPORT_LIMIT);
  return new Promise((resolve, reject) => {
    const child = spawnFn(
      ytdlpBin,
      // [full]: each song's own page (SoundCloud lists only song numbers in a
      // flat read; songs that can't be played here still give their details).
      [pageUrl, ...(full ? ["--skip-download", "--ignore-no-formats-error", "--ignore-errors"] : ["--flat-playlist"]), "-J", "--no-warnings", "--no-download", "--yes-playlist", ...(items ? [`--playlist-items=${items}`] : [`--playlist-end=${lim}`]), ...extraArgs],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "", stderr = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* */ }
      reject(Object.assign(new Error("playlist_timeout"), { status: 504 }));
    }, timeoutMs);
    child.stdout?.on("data", (c) => { stdout += c; });
    child.stderr?.on("data", (c) => { stderr += c; });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => {
      clearTimeout(timer);
      // --ignore-errors exits 1 when some songs failed but the list is fine.
      if (code !== 0 && !(full && stdout.trim().startsWith("{"))) {
        reject(Object.assign(new Error((stderr.trim().split("\n").pop() || "playlist_failed").slice(0, 200)), { status: 502 }));
        return;
      }
      try {
        const info = JSON.parse(stdout);
        const entries = Array.isArray(info.entries) ? info.entries : [];
        const tracks = [];
        for (const entry of entries) {
          if (!entry || typeof entry !== "object") continue;
          const id = typeof entry.id === "string" ? entry.id : typeof entry.id === "number" ? String(entry.id) : null;
          const videoId = id && YT_ID.test(id) ? id
            : (typeof entry.url === "string" && YT_ID.test(entry.url) ? entry.url : null);
          let title = (typeof entry.title === "string" && entry.title.trim()) ? entry.title.trim() : (videoId || id || "");
          if (!title) continue;
          // A bare song number (flat SoundCloud read) can't be matched.
          if (!videoId && /^\d+$/.test(title) && !keepNumbers) continue;
          let artist =
            (typeof entry.artist === "string" && full && entry.artist)
            || (typeof entry.uploader === "string" && entry.uploader)
            || (typeof entry.channel === "string" && entry.channel)
            || (typeof entry.creator === "string" && entry.creator)
            || "";
          if (full && /soundcloud\.com/i.test(pageUrl)) ({ title, artist } = splitSoundcloudTitle(title, artist));
          const durationS = typeof entry.duration === "number" && Number.isFinite(entry.duration)
            ? Math.round(entry.duration) : null;
          tracks.push({
            title: title.slice(0, 200),
            artist: String(artist).slice(0, 200),
            durationS,
            isrc: null,
            externalId: videoId ? null : id,
            videoId,
          });
          if (tracks.length >= lim) break;
        }
        resolve({
          name: typeof info.title === "string" && info.title.trim() ? info.title.trim() : "Imported playlist",
          tracks,
          ...cutFrom(Number(info.playlist_count) || 0, tracks),
        });
      } catch (err) {
        reject(err instanceof Error ? err : new Error("bad_playlist_json"));
      }
    });
  });
}

/** Fetch a public Spotify playlist's tracks (client-credentials). */
export async function fetchSpotifyPlaylist(client, playlistId) {
  const meta = await client.get(`/playlists/${playlistId}?fields=name`);
  const tracks = [];
  let total = 0;
  let path = `/playlists/${playlistId}/tracks?limit=100&fields=total,items(track(id,name,artists(name),duration_ms,external_ids)),next`;
  while (path && tracks.length < IMPORT_LIMIT) {
    const j = await client.get(path.startsWith("http") ? path.replace("https://api.spotify.com/v1", "") : path);
    total = Number(j.total) || total;
    for (const item of j.items ?? []) {
      const t = item?.track;
      if (!t || !t.name) continue;
      tracks.push({
        title: String(t.name).slice(0, 200),
        artist: (t.artists ?? []).map((a) => a.name).filter(Boolean).join(", ").slice(0, 200),
        durationS: t.duration_ms != null ? Math.round(t.duration_ms / 1000) : null,
        isrc: t.external_ids?.isrc ? String(t.external_ids.isrc).toUpperCase() : null,
        externalId: t.id || null,
        videoId: null,
      });
      if (tracks.length >= IMPORT_LIMIT) break;
    }
    if (!j.next || tracks.length >= IMPORT_LIMIT) break;
    path = j.next;
  }
  return { name: meta.name || "Spotify playlist", tracks, ...cutFrom(total, tracks) };
}

/** Fetch an Apple Music catalog playlist (MusicKit developer token). */
export async function fetchApplePlaylist({ storefront, id, token, fetchImpl = fetch }) {
  if (!token) throw Object.assign(new Error("apple_disabled"), { status: 503 });
  const tracks = [];
  let url = `https://api.music.apple.com/v1/catalog/${storefront}/playlists/${id}?include=tracks`;
  let name = "Apple Music playlist";
  // First page includes playlist attrs; tracks may be in relationships with next.
  const first = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } });
  if (first.status === 401 || first.status === 403) throw Object.assign(new Error("apple_unauthorized"), { status: 503 });
  if (!first.ok) throw Object.assign(new Error(`apple_http_${first.status}`), { status: 502 });
  const j = await first.json();
  name = j.data?.[0]?.attributes?.name || name;
  const pushItems = (items) => {
    for (const t of items ?? []) {
      const a = t.attributes || {};
      if (!a.name) continue;
      tracks.push({
        title: String(a.name).slice(0, 200),
        artist: String(a.artistName || "").slice(0, 200),
        durationS: a.durationInMillis != null ? Math.round(a.durationInMillis / 1000) : null,
        isrc: a.isrc ? String(a.isrc).toUpperCase() : null,
        externalId: t.id || null,
        videoId: null,
      });
      if (tracks.length >= IMPORT_LIMIT) return false;
    }
    return true;
  };
  const rel = j.data?.[0]?.relationships?.tracks;
  pushItems(rel?.data);
  let next = rel?.next;
  while (next && tracks.length < IMPORT_LIMIT) {
    const r = await fetchImpl(next.startsWith("http") ? next : `https://api.music.apple.com${next}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!r.ok) break;
    const page = await r.json();
    if (!pushItems(page.data)) break;
    next = page.next;
  }
  return { name, tracks, ...cutFrom(Number(rel?.meta?.total) || 0, tracks) };
}

/**
 * Match import rows to YouTube video ids.
 * @param {object} opts
 * @param {Array} opts.tracks
 * @param {object|null} opts.catalog
 * @param {(q: string, opts?: object) => Promise<Array>} opts.searchYtm
 */
export async function matchTracks({ tracks, catalog, searchYtm }) {
  const input = (tracks || []).slice(0, IMPORT_LIMIT);
  const matches = [];
  for (const row of input) {
    const base = {
      title: row.title || "",
      artist: row.artist || "",
      durationS: row.durationS ?? null,
      isrc: row.isrc || null,
      externalId: row.externalId || null,
    };
    // Already a YouTube id (YT playlist import).
    if (row.videoId && YT_ID.test(row.videoId)) {
      matches.push({
        input: base,
        videoId: row.videoId,
        title: base.title,
        artist: base.artist,
        score: 1,
        status: "matched",
        alternatives: [],
      });
      continue;
    }

    let hit = null;
    if (catalog) {
      if (row.externalId && typeof catalog.videoIdBySpotifyId === "function") {
        const id = catalog.videoIdBySpotifyId(row.externalId);
        if (id) hit = { videoId: id, title: base.title, artist: base.artist, score: 0.95, via: "spotify_id" };
      }
      if (!hit && row.isrc && typeof catalog.videoIdByIsrc === "function") {
        const id = catalog.videoIdByIsrc(row.isrc);
        if (id) hit = { videoId: id, title: base.title, artist: base.artist, score: 0.92, via: "isrc" };
      }
      if (!hit && base.title && base.artist && typeof catalog.findSongByName === "function") {
        const id = catalog.findSongByName(base.artist, base.title);
        if (id) hit = { videoId: id, title: base.title, artist: base.artist, score: 0.88, via: "catalog_name" };
      }
    }

    const alts = [];
    if (!hit || hit.score < 0.95) {
      // The main artist and the plain title search best ("A, B, C - Song
      // (feat. D) - Original Mix" finds covers and remixes).
      const q = `${splitArtists(base.artist)[0] || ""} ${cleanImportTitle(base.title)}`.trim();
      if (q && searchYtm) {
        try {
          let results = (await searchYtm(q, { limit: 5 })) || [];
          // Nothing close: the title alone (the artist's name is often spelled
          // differently on YouTube Music).
          const plain = cleanImportTitle(base.title);
          const best = Math.max(0, ...results.map((r) => scoreImportMatch(base, { title: r.title, artist: r.channel || "", durationS: r.duration ?? null })));
          if (best < 0.6 && plain && plain !== q) {
            const seen = new Set(results.map((r) => r.id));
            for (const r of (await searchYtm(plain, { limit: 5 }).catch(() => [])) || []) if (!seen.has(r.id)) results.push(r);
          }
          for (const r of results) {
            const score = scoreImportMatch(
              { title: base.title, artist: base.artist, durationS: base.durationS },
              { title: r.title, artist: r.channel || "", durationS: r.duration ?? null },
            );
            alts.push({
              videoId: r.id,
              title: r.title,
              artist: r.channel || "",
              score,
              artistOk: importMatchParts(base, { title: r.title, artist: r.channel || "", durationS: r.duration ?? null }).artist >= 0.7,
            });
          }
          alts.sort((a, b) => b.score - a.score);
          if (alts[0] && (!hit || alts[0].score > hit.score)) {
            hit = { ...alts[0], via: "ytm" };
          }
        } catch {
          // search failed — leave unmatched
        }
      }
    }

    let status = "unmatched";
    if (hit && hit.score >= 0.75) status = "matched";
    else if (hit && hit.score >= 0.45) status = "ambiguous";
    else if (alts[0]) {
      hit = alts[0];
      status = hit.score >= 0.45 ? "ambiguous" : "unmatched";
    }
    // Someone else's song (same title, other artist) is never added on its
    // own: the listener picks it from the alternatives if it's right.
    if (hit?.artistOk === false) status = "unmatched";

    // Unmatched: no song is chosen (apps add a chosen one), the guess is
    // offered first among the alternatives.
    const chosen = hit?.videoId && status !== "unmatched" ? hit : null;
    matches.push({
      input: base,
      videoId: chosen?.videoId || null,
      title: chosen?.title || base.title,
      artist: chosen?.artist || base.artist,
      score: chosen?.score ?? hit?.score ?? 0,
      status: chosen ? status : "unmatched",
      alternatives: alts.slice(0, 5).filter((a) => a.videoId !== chosen?.videoId).map(({ artistOk, ...a }) => a),
    });
  }
  return { matches };
}

export { IMPORT_LIMIT };
