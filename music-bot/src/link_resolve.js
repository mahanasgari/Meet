// One song from a link on any music app: Spotify, Apple Music, Shazam,
// Deezer, SoundCloud, YouTube / YouTube Music, Tidal and other apps whose
// song pages say "Song by Artist" in their title. All keyless (song.link's
// free API closed in 2026; Amazon Music pages are empty without a browser). The song's
// title / artist / length are read from the link, then matched to a YouTube
// video with the playlist importer's matcher (matchTracks).
//
// POST /resolve-link {url} → {kind:"song", source, song, match, alternatives}
//                         or {kind:"playlist", source, url} (the app imports it)
import { ASK, spawn, withSlot } from "./child.js";
import { expandSpotifyLink, matchTracks } from "./import_match.js";

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";
const YT_ID = /^[\w-]{11}$/;

/** The first link in shared text ("Listen to X on Spotify: https://…"). */
export function firstUrl(text) {
  const m = /https?:\/\/[^\s<>"']+/i.exec(String(text || ""));
  return m ? m[0].replace(/[).,!?]+$/, "") : null;
}

/** What a link points at: { platform, kind: song|playlist, id? } or null. */
export function classifyLink(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "").replace(/^m\./, "");
  const path = u.pathname;
  if (host === "youtu.be") {
    const id = path.slice(1, 12);
    return YT_ID.test(id) ? { platform: "youtube", kind: "song", id } : null;
  }
  if (host === "youtube.com" || host === "music.youtube.com") {
    const v = u.searchParams.get("v");
    if (v && YT_ID.test(v)) return { platform: "youtube", kind: "song", id: v };
    const short = /^\/(?:shorts|live|embed)\/([\w-]{11})/.exec(path);
    if (short) return { platform: "youtube", kind: "song", id: short[1] };
    if (u.searchParams.get("list")) return { platform: "youtube", kind: "playlist" };
    return null;
  }
  if (host === "open.spotify.com" || host === "spotify.link" || host === "spotify.app.link") {
    if (host !== "open.spotify.com") return { platform: "spotify", kind: "short" };
    const m = /\/(?:intl-[a-z]{2}\/)?(?:embed\/)?(track|playlist|album)\/([A-Za-z0-9]+)/.exec(path);
    if (!m) return null;
    return m[1] === "track" ? { platform: "spotify", kind: "song", id: m[2] } : { platform: "spotify", kind: "playlist" };
  }
  if (host === "music.apple.com" || host === "itunes.apple.com") {
    const i = u.searchParams.get("i");
    if (i && /^\d+$/.test(i)) return { platform: "apple", kind: "song", id: i };
    const song = /\/song\/(?:[^/]+\/)?(\d+)/.exec(path);
    if (song) return { platform: "apple", kind: "song", id: song[1] };
    if (/\/(playlist|album)\//.test(path)) return { platform: "apple", kind: "playlist" };
    return null;
  }
  if (host === "shazam.com") {
    return /\/(song|track)\//.test(path) ? { platform: "shazam", kind: "song" } : null;
  }
  if (host === "deezer.com" || host === "link.deezer.com" || host === "deezer.page.link") {
    const m = /\/track\/(\d+)/.exec(path);
    if (m) return { platform: "deezer", kind: "song", id: m[1] };
    if (host !== "deezer.com") return { platform: "deezer", kind: "short" };
    return /\/(playlist|album)\//.test(path) ? { platform: "deezer", kind: "playlist" } : null;
  }
  if (host === "soundcloud.com" || host === "on.soundcloud.com") {
    if (host === "on.soundcloud.com") return { platform: "soundcloud", kind: "short" };
    const parts = path.split("/").filter(Boolean);
    if (parts[1] === "sets") return { platform: "soundcloud", kind: "playlist" };
    return parts.length >= 2 ? { platform: "soundcloud", kind: "song" } : null;
  }
  // Song pages that name the song in their title ("Song by Artist on TIDAL").
  if (/(^|\.)(tidal\.com|anghami\.com|audiomack\.com|boomplay\.com|bandcamp\.com)$/.test(host)) {
    if (/\/(playlist|album|mix)\//.test(path)) return { platform: host.split(".").slice(-2)[0], kind: "playlist", page: true };
    return { platform: host.split(".").slice(-2)[0], kind: "song", page: true };
  }
  return null;
}

async function getText(fetchImpl, url, opts = {}) {
  const r = await fetchImpl(url, { headers: { "User-Agent": UA, "Accept-Language": "en", ...(opts.headers || {}) }, signal: AbortSignal.timeout(opts.timeoutMs || 15_000), redirect: opts.redirect || "follow" });
  if (r.status === 404) throw Object.assign(new Error("not_found"), { status: 404 });
  if (!r.ok) throw Object.assign(new Error(`upstream_${r.status}`), { status: 502 });
  return r.text();
}

/** Where a short link (spotify.link, on.soundcloud.com, link.deezer.com) leads. */
async function expandShort(url, fetchImpl) {
  if (/spotify\.(link|app\.link)/.test(url)) return expandSpotifyLink(url, { fetchImpl });
  let next = url;
  for (let i = 0; i < 4; i++) {
    const r = await fetchImpl(next, { redirect: "manual", headers: { "User-Agent": UA }, signal: AbortSignal.timeout(10_000) });
    const loc = r.headers.get("location");
    if (!loc) return next;
    next = new URL(loc, next).toString();
    const c = classifyLink(next);
    if (c && c.kind !== "short") return next;
  }
  return next;
}

const meta = (html, prop) => {
  const m = new RegExp(`<meta[^>]+(?:property|name)="${prop}"[^>]+content="([^"]*)"`, "i").exec(html);
  return m ? m[1].replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").trim() : null;
};

/** Song details per platform: { title, artist, durationS, isrc?, videoId?, artworkUrl? }. */
export async function readSong(c, url, { fetchImpl = fetch, ytdlpBin = "yt-dlp", ytdlpArgs = [], spawnFn = spawn } = {}) {
  if (c.page) return readSongPage(url, fetchImpl);
  switch (c.platform) {
    case "youtube": {
      let title = null, artist = null;
      try {
        const j = JSON.parse(await getText(fetchImpl, `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${c.id}`)}`));
        title = j.title || null;
        artist = String(j.author_name || "").replace(/\s*-\s*Topic$/i, "") || null;
      } catch {
        // the id is enough to play it
      }
      return { title, artist, durationS: null, videoId: c.id, artworkUrl: `https://i.ytimg.com/vi/${c.id}/hqdefault.jpg` };
    }
    case "spotify": {
      const html = await getText(fetchImpl, `https://open.spotify.com/embed/track/${c.id}`);
      const m = /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
      const e = m ? JSON.parse(m[1])?.props?.pageProps?.state?.data?.entity : null;
      if (!e?.name && !e?.title) throw Object.assign(new Error("unreadable"), { status: 502 });
      const art = e.visualIdentity?.image?.slice?.(-1)?.[0]?.url || e.coverArt?.sources?.[0]?.url || null;
      return {
        title: e.name || e.title,
        artist: (e.artists || []).map((a) => a?.name).filter(Boolean).join(", ") || e.subtitle || "",
        durationS: Number.isFinite(e.duration) ? Math.round(e.duration / 1000) : null,
        artworkUrl: art,
      };
    }
    case "apple": {
      const j = JSON.parse(await getText(fetchImpl, `https://itunes.apple.com/lookup?id=${c.id}&entity=song`));
      const r = (j.results || []).find((x) => x.wrapperType === "track" || x.kind === "song");
      if (!r) throw Object.assign(new Error("not_found"), { status: 404 });
      return {
        title: r.trackName,
        artist: r.artistName,
        durationS: r.trackTimeMillis ? Math.round(r.trackTimeMillis / 1000) : null,
        artworkUrl: r.artworkUrl100 ? r.artworkUrl100.replace("100x100", "600x600") : null,
      };
    }
    case "shazam": {
      // "Song - Artist: Song Lyrics, Music Videos & Concerts"
      const html = await getText(fetchImpl, url);
      const t = (meta(html, "og:title") || "").replace(/:\s*Song Lyrics.*$/i, "");
      const i = t.lastIndexOf(" - ");
      if (i <= 0) throw Object.assign(new Error("unreadable"), { status: 502 });
      return { title: t.slice(0, i).trim(), artist: t.slice(i + 3).trim(), durationS: null, artworkUrl: meta(html, "og:image") };
    }
    case "deezer": {
      const j = JSON.parse(await getText(fetchImpl, `https://api.deezer.com/track/${c.id}`));
      if (j.error) throw Object.assign(new Error("not_found"), { status: 404 });
      return { title: j.title, artist: j.artist?.name || "", durationS: j.duration || null, isrc: j.isrc || null, artworkUrl: j.album?.cover_xl || null };
    }
    case "soundcloud": {
      const j = await withSlot(ASK, () => ytdlpJson(url, { ytdlpBin, args: ytdlpArgs, spawnFn }), { solves: false });
      let title = j.title || "", artist = j.artist || j.uploader || "";
      const m = /^(.{1,80}?)\s+[-–—]\s+(.+)$/.exec(title);
      if (m && !j.artist) [artist, title] = [m[1].trim(), m[2].trim()];
      return { title, artist, durationS: j.duration ? Math.round(j.duration) : null, artworkUrl: j.thumbnail || null };
    }
    default:
      throw Object.assign(new Error("unsupported_url"), { status: 400 });
  }
}

/** "Song by Artist on X" in the page title, else og:title "Artist - Song". */
async function readSongPage(url, fetchImpl) {
  const html = await getText(fetchImpl, url);
  const title = (/<title>([^<]*)/i.exec(html)?.[1] || "").replace(/&amp;/g, "&").replace(/&#39;|&#x27;/g, "'").trim();
  const by = /^(.+?)\s+by\s+(.+?)(?:\s+on\s+[^|]+)?(?:\s*[|–-].*)?$/i.exec(title);
  if (by) return { title: by[1].trim(), artist: by[2].trim(), durationS: null, artworkUrl: meta(html, "og:image") };
  const og = meta(html, "og:title") || "";
  const i = og.indexOf(" - ");
  if (i > 0) return { title: og.slice(i + 3).trim(), artist: og.slice(0, i).trim(), durationS: null, artworkUrl: meta(html, "og:image") };
  throw Object.assign(new Error("unreadable"), { status: 502 });
}

function ytdlpJson(url, { ytdlpBin, args, spawnFn }) {
  return new Promise((resolve, reject) => {
    const child = spawnFn(ytdlpBin, [url, "-J", "--skip-download", "--ignore-no-formats-error", "--no-warnings", "--no-playlist", ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* */ }
      reject(Object.assign(new Error("timeout"), { status: 504 }));
    }, 40_000);
    child.stdout?.on("data", (d) => { out += d; });
    child.stderr?.on("data", (d) => { err += d; });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(out));
      } catch {
        reject(Object.assign(new Error(/404|not found/i.test(err) ? "not_found" : "unreadable"), { status: /404|not found/i.test(err) ? 404 : 502 }));
      }
    });
  });
}

/**
 * The whole lookup for one link. [deps]: { fetchImpl, catalog, searchYtm,
 * ytdlpBin, ytdlpArgs }.
 */
export async function resolveLink(text, deps = {}) {
  let url = firstUrl(text);
  if (!url) throw Object.assign(new Error("no_link"), { status: 400 });
  let c = classifyLink(url);
  if (c?.kind === "short") {
    url = await expandShort(url, deps.fetchImpl || fetch);
    c = classifyLink(url);
  }
  if (!c) throw Object.assign(new Error("unsupported_url"), { status: 400 });
  if (c.kind === "playlist") return { kind: "playlist", source: c.platform, url };
  const song = await readSong(c, url, deps);
  const base = { kind: "song", source: c.platform, url, song };
  // A YouTube link: that video.
  if (song.videoId) {
    return { ...base, match: { videoId: song.videoId, title: song.title || "", artist: song.artist || "", score: 1, status: "matched" }, alternatives: [] };
  }
  if (!song.title) throw Object.assign(new Error("not_found"), { status: 404 });
  const { matches } = await matchTracks({
    tracks: [{ title: song.title, artist: song.artist || "", durationS: song.durationS, isrc: song.isrc || null }],
    catalog: deps.catalog,
    searchYtm: deps.searchYtm,
  });
  const m = matches[0];
  return {
    ...base,
    match: m.videoId ? { videoId: m.videoId, title: m.title, artist: m.artist, score: m.score, status: m.status } : null,
    alternatives: m.alternatives || [],
  };
}
