// "Listen on" links of a song on other platforms, on demand and cached for
// 30 days. song.link's free API closed in 2026 (401 PUBLIC_API_ACCESS_
// DEPRECATED), so the links come from free sources:
//   exact:  YouTube / YouTube Music (the video itself), Deezer (the id the
//           song-info job found, else its ISRC, else a matching search hit),
//           Apple Music (the iTunes id found, else a matching search hit);
//   search: Spotify, SoundCloud, TIDAL, Amazon Music open that app's search
//           for "artist title" (their song pages need keys or a browser).
// Old song.link answers already cached keep their exact links until expiry.
// Deezer / iTunes calls are paced (1 s apart for the whole server); when the
// wait would pass 20 s callers get a "busy" error (the route answers 503).
import { cleanImportTitle, scoreImportMatch } from "./import_match.js";
import { cleanTitle } from "./lastfm.js";

const TTL_MS = 30 * 864e5;
const GAP_MS = 1000;
const MAX_WAIT_MS = 20_000;
const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

export class OdesliBusy extends Error {
  constructor() { super("links busy"); this.busy = true; }
}

/** Search pages for platforms without a free song lookup. */
export function searchLinks(artist, title) {
  const q = `${artist || ""} ${cleanImportTitle(title || "")}`.replace(/\s+/g, " ").trim();
  if (!q) return {};
  const e = encodeURIComponent(q);
  return {
    spotify: `https://open.spotify.com/search/${e}`,
    soundcloud: `https://soundcloud.com/search/sounds?q=${e}`,
    tidal: `https://tidal.com/search?q=${e}`,
    amazonMusic: `https://music.amazon.com/search/${e}`,
  };
}

export class SongLinks {
  #chain = Promise.resolve(); #nextSlot = -Infinity; #inflight = new Map();
  constructor({ catalog, fetch = globalThis.fetch, sleep = sleepReal, now = Date.now, gapMs = GAP_MS, maxWaitMs = MAX_WAIT_MS }) {
    Object.assign(this, { catalog, _fetch: fetch, sleep, now, gapMs, maxWaitMs });
  }

  /** { pageUrl, links, search: [platforms whose link is a search page] }. Throws OdesliBusy. */
  async get(videoId) {
    const row = this.catalog.linksExt(videoId);
    if (row && this.now() - row.fetchedAt < TTL_MS && Object.keys(row.links || {}).length) {
      return withSearch({ pageUrl: row.pageUrl, links: row.links });
    }
    let p = this.#inflight.get(videoId);
    if (!p) {
      p = this.#build(videoId).finally(() => this.#inflight.delete(videoId));
      this.#inflight.set(videoId, p);
    }
    return p;
  }

  #song(videoId) {
    const card = this.catalog.songCards?.([videoId])?.get(videoId) || null;
    const song = this.catalog.lookup?.(videoId) || null;
    const info = this.catalog.songInfo?.(videoId) || null;
    const artists = card?.artists || song?.artists || [];
    const artist = artists.map((a) => (a && a.name) || a).filter((x) => typeof x === "string").join(", ") || song?.artist || "";
    const firstArtist = artist.split(", ")[0] || "";
    return {
      // "Artist - Song (Official Video)" → "Song", for searching other apps.
      title: cleanTitle(card?.title || song?.title || "", firstArtist),
      artist,
      durationS: card?.durationS ?? song?.durationS ?? null,
      isrc: info?.isrc || song?.isrc || null,
      deezerId: info?.deezerId || null,
      itunesId: info?.itunesId || null,
    };
  }

  async #build(videoId) {
    const s = this.#song(videoId);
    const links = {
      youtube: `https://www.youtube.com/watch?v=${videoId}`,
      youtubeMusic: `https://music.youtube.com/watch?v=${videoId}`,
      ...searchLinks(s.artist, s.title),
    };
    let complete = true;
    if (s.deezerId) links.deezer = `https://www.deezer.com/track/${s.deezerId}`;
    if (s.itunesId) links.appleMusic = `https://music.apple.com/us/song/${s.itunesId}`;
    const want = { title: s.title, artist: s.artist, durationS: s.durationS };
    if (!links.deezer && s.title) {
      try {
        const u = s.isrc
          ? `https://api.deezer.com/track/isrc:${encodeURIComponent(s.isrc)}`
          : `https://api.deezer.com/search?limit=5&q=${encodeURIComponent(`artist:"${s.artist}" track:"${cleanImportTitle(s.title)}"`)}`;
        const j = await this.#paced(u);
        const hits = s.isrc ? (j?.id ? [j] : []) : j?.data || [];
        const best = pick(hits.map((t) => ({ url: t.link, score: s.isrc ? 1 : scoreImportMatch(want, { title: t.title, artist: t.artist?.name, durationS: t.duration }) })));
        if (best) links.deezer = best;
      } catch (e) {
        if (e instanceof OdesliBusy) throw e;
        complete = false;
      }
    }
    if (!links.appleMusic && s.title) {
      try {
        const j = await this.#paced(`https://itunes.apple.com/search?entity=song&limit=5&term=${encodeURIComponent(`${s.artist} ${cleanImportTitle(s.title)}`)}`);
        const best = pick((j?.results || []).map((t) => ({
          url: String(t.trackViewUrl || "").replace(/[?&]uo=\d+/, ""),
          score: scoreImportMatch(want, { title: t.trackName, artist: t.artistName, durationS: t.trackTimeMillis ? t.trackTimeMillis / 1000 : null }),
        })));
        if (best) links.appleMusic = best;
      } catch (e) {
        if (e instanceof OdesliBusy) throw e;
        complete = false;
      }
    }
    // A failed lookup is tried again next time; a finished one is kept 30 days.
    if (complete) this.catalog.saveLinksExt(videoId, null, links, this.now());
    return withSearch({ pageUrl: null, links });
  }

  /** One Deezer / iTunes call, [gapMs] after the previous one. */
  #paced(url) {
    const slot = Math.max(this.now(), this.#nextSlot);
    if (slot - this.now() > this.maxWaitMs) return Promise.reject(new OdesliBusy());
    this.#nextSlot = slot + this.gapMs;
    const run = async () => {
      const wait = slot - this.now();
      if (wait > 0) await this.sleep(wait);
      const r = await this._fetch(url, { headers: { Accept: "application/json", "User-Agent": "MiniPlayer/1.0" } });
      if (r.status === 429) throw new OdesliBusy();
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`links: HTTP ${r.status}`);
      return r.json();
    };
    const p = this.#chain.then(run);
    this.#chain = p.catch(() => {});
    return p;
  }
}

/** The best candidate's url when it's clearly the song. */
function pick(cands) {
  const best = cands.filter((c) => c.url && c.url.startsWith("https://")).sort((a, b) => b.score - a.score)[0];
  return best && best.score >= 0.75 ? best.url : null;
}

const SEARCHY = /\/search(\/|\?|$)/;
function withSearch(out) {
  return { ...out, search: Object.entries(out.links || {}).filter(([, u]) => SEARCHY.test(u)).map(([k]) => k) };
}
