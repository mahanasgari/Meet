// Explore playlists from the platforms (home only), next to the ones
// listeners publish:
//   - YouTube Music: its Moods & genres playlists, the global charts, and
//     Persian community playlists found by search. Already YouTube songs.
//   - Deezer: chart, genre and Persian playlists (its keyless API).
//   - Spotify: big editorial playlists, from their public embed page (at
//     most 100 songs each).
// Deezer / Spotify songs are matched to YouTube videos with the playlist
// importer's matcher (same artist and title only; others are left out),
// remembered 60 days so a weekly refresh only searches new songs.
// One playlist at a time, with pauses: home has little memory.
import { fetchSpotifyEmbed, matchTracks } from "./import_match.js";

const DAY = 864e5;
const REFRESH_MS = 7 * DAY;
const MATCH_TTL_MS = 60 * DAY;
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";

/** YouTube Music category → Explore tag; categories not listed are skipped. */
export const YTM_CATEGORIES = {
  Chill: "chill", "Feel good": "happy", Energize: "party", Party: "party", Romance: "romantic", Sad: "sad",
  Sleep: "sleep", Focus: "focus", Workout: "workout", Commute: "other", Gaming: "electronic",
  Pop: "other", "Hip-hop": "rap", Rock: "rock", Metal: "rock", "Indie & alternative": "rock",
  "Dance & electronic": "electronic", Jazz: "jazz", Classical: "classical", "R&B & soul": "other",
  Arabic: "other", Latin: "party", "K-Pop": "other", Decades: "other", "Soundtracks & musicals": "other",
  "Folk & acoustic": "chill", Blues: "jazz", "Reggae & caribbean": "happy",
};
export const YTM_PER_CATEGORY = 12;

/** Persian playlists on YouTube Music: search → Explore tag. */
export const PERSIAN_SEARCHES = [
  ["persian pop", "persian-pop"], ["جدیدترین آهنگ های ایرانی", "persian-pop"], ["old persian songs", "persian-pop"],
  ["آهنگ شاد ایرانی", "happy"], ["آهنگ غمگین ایرانی", "sad"], ["persian love songs", "romantic"],
  ["persian classic music", "persian-classic"], ["موسیقی سنتی ایرانی", "persian-classic"], ["persian rap", "rap"],
  ["persian remix dance", "party"], ["persian chill", "chill"], ["persian rock", "rock"],
];
export const PERSIAN_PER_SEARCH = 4;

/** Deezer genre id → Explore tag (their chart playlists, a few each). */
export const DEEZER_GENRES = { 132: "other", 116: "rap", 152: "rock", 113: "electronic", 165: "other", 129: "jazz", 98: "classical", 197: "party", 85: "rock" };

/** Spotify editorial playlists (checked each round; gone ones are skipped). */
export const SPOTIFY_PLAYLISTS = [
  ["37i9dQZF1DXcBWIGoYBM5M", "other"], ["37i9dQZF1DX0XUsuxWHRQd", "rap"], ["37i9dQZF1DX4dyzvuaRJ0n", "electronic"],
  ["37i9dQZF1DX10zKzsJ2jva", "party"], ["37i9dQZF1DXcF6B6QPhFDv", "rock"], ["37i9dQZF1DX4sWSpwq3LiO", "focus"],
  ["37i9dQZF1DWXRqgorJj26U", "rock"], ["37i9dQZF1DX4SBhb3fqCJd", "other"], ["37i9dQZF1DX76Wlfdnj7AP", "workout"],
  ["37i9dQZF1DX3rxVfibe1L0", "happy"], ["37i9dQZF1DX4WYpdgoIcn6", "chill"], ["37i9dQZF1DWZeKCadgRdKQ", "focus"],
  ["37i9dQZF1DX0SM0LYsmbMT", "jazz"], ["37i9dQZF1DWWEJlAGA9gs0", "classical"], ["37i9dQZF1DX4o1oenSJRJd", "other"],
  ["37i9dQZF1DX5Ejj0EkURtP", "other"], ["37i9dQZF1DXbTxeAdrVG2l", "other"], ["37i9dQZF1DX4UtSsGT1Sbe", "other"],
  ["37i9dQZF1DX7qK8ma5wgG1", "sad"], ["37i9dQZF1DX0BcQWzuB7ZO", "electronic"], ["37i9dQZF1DWWQRwui0ExPn", "chill"],
  ["37i9dQZF1DWZd79rJ6a7lp", "sleep"], ["37i9dQZF1DXdPec7aLTmlC", "happy"], ["37i9dQZF1DXbYM3nMM0oPk", "party"],
  ["37i9dQZF1DWTwnEm1IYyoj", "chill"], ["37i9dQZF1DX50QitC6Oqtn", "romantic"], ["37i9dQZF1DX2sUQwD7tbmL", "rock"],
];

const OWNER = { youtube: "YouTube Music", deezer: "Deezer", spotify: "Spotify" };

function all(o, k, out = []) {
  if (o && typeof o === "object") {
    if (Object.hasOwn(o, k)) out.push(o[k]);
    for (const v of Object.values(o)) all(v, k, out);
  }
  return out;
}
const txt = (t) => t?.simpleText || (t?.runs || []).map((r) => r.text || "").join("") || "";
const ytTrack = (id, title, artist, d) => ({
  id: `yt_${id}`, t: title, a: artist || "", u: `https://www.youtube.com/watch?v=${id}`,
  art: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, d: Number.isFinite(d) ? d : undefined,
});
export const matchKey = (artist, title) => `${String(artist || "").toLowerCase().trim()}|${String(title || "").toLowerCase().trim()}`;

export class PlatformPlaylists {
  #running = false;
  #timer = null;
  constructor({ store, catalog, searchYtm, listEntries, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, log = console, ytGapMs = 15_000, matchGapMs = 1_200 }) {
    Object.assign(this, { store, catalog, searchYtm, listEntries, fetchImpl, sleep, now, log, ytGapMs, matchGapMs });
    this.last = null; // the last round's summary, for the logs / dashboard
  }

  async #ytm(endpoint, body) {
    const r = await this.fetchImpl(`https://music.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://music.youtube.com", "User-Agent": UA },
      body: JSON.stringify({ context: { client: { clientName: "WEB_REMIX", clientVersion: "1.20250101.01.00", hl: "en", gl: "US" } }, ...body }),
      signal: AbortSignal.timeout(15_000),
    });
    return r.ok ? r.json() : null;
  }

  async #json(url) {
    const r = await this.fetchImpl(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    return r.ok ? r.json() : null;
  }

  /** Every platform playlist to show: { source, ref, name, tag, kind, id }. */
  async discover() {
    const out = [];
    const add = (x) => {
      if (x.id && !out.some((o) => o.ref === x.ref)) out.push(x);
    };
    // YouTube Music: Moods & genres.
    try {
      const moods = await this.#ytm("browse", { browseId: "FEmusic_moods_and_genres" });
      const cats = all(moods, "musicNavigationButtonRenderer")
        .map((b) => ({ name: txt(b.buttonText), params: b.clickCommand?.browseEndpoint?.params }))
        .filter((c) => c.params && YTM_CATEGORIES[c.name]);
      for (const c of cats) {
        const page = await this.#ytm("browse", { browseId: "FEmusic_moods_and_genres_category", params: c.params });
        const cards = all(page, "musicTwoRowItemRenderer")
          .map((k) => ({ name: txt(k.title), id: all(k.navigationEndpoint, "browseId")[0] }))
          .filter((k) => /^VL/.test(k.id || ""))
          .slice(0, YTM_PER_CATEGORY);
        for (const k of cards) add({ source: "youtube", kind: "yt", ref: `yt:${k.id.slice(2)}`, id: k.id.slice(2), name: k.name, tag: YTM_CATEGORIES[c.name], description: `${c.name} · from YouTube Music` });
        await this.sleep(500);
      }
    } catch (e) {
      this.log.warn?.(`[platform] youtube moods: ${e.message}`);
    }
    // YouTube Music: global charts.
    try {
      const charts = await this.#ytm("browse", { browseId: "FEmusic_charts", formData: { selectedValues: ["ZZ"] } });
      for (const k of all(charts, "musicTwoRowItemRenderer")) {
        const id = all(k.navigationEndpoint, "browseId")[0];
        if (/^VL/.test(id || "")) add({ source: "youtube", kind: "yt", ref: `yt:${id.slice(2)}`, id: id.slice(2), name: txt(k.title), tag: "other", description: "Charts · from YouTube Music" });
      }
    } catch (e) {
      this.log.warn?.(`[platform] youtube charts: ${e.message}`);
    }
    // YouTube Music: Persian community playlists.
    for (const [q, tag] of PERSIAN_SEARCHES) {
      try {
        const res = await this.#ytm("search", { query: q, params: "EgeKAQQoAEABagwQDhAKEAMQBBAJEAU=" });
        const rows = all(res, "musicResponsiveListItemRenderer")
          .map((r) => ({ id: all(r, "browseId").find((x) => /^VL/.test(x)), name: txt(all(r, "musicResponsiveListItemFlexColumnRenderer")[0]?.text) }))
          .filter((r) => r.id && r.name)
          .slice(0, PERSIAN_PER_SEARCH);
        for (const r of rows) add({ source: "youtube", kind: "yt", ref: `yt:${r.id.slice(2)}`, id: r.id.slice(2), name: r.name, tag, description: "Persian · from YouTube Music" });
      } catch (e) {
        this.log.warn?.(`[platform] youtube search "${q}": ${e.message}`);
      }
      await this.sleep(500);
    }
    // Deezer: charts, genres, Persian.
    const dz = (p, tag, what) => add({ source: "deezer", kind: "deezer", ref: `dz:${p.id}`, id: String(p.id), name: p.title, tag, description: `${what} · from Deezer` });
    try {
      for (const p of ((await this.#json("https://api.deezer.com/chart/0/playlists?limit=20"))?.data || [])) dz(p, "other", "Charts");
      for (const [g, tag] of Object.entries(DEEZER_GENRES)) {
        for (const p of ((await this.#json(`https://api.deezer.com/chart/${g}/playlists?limit=4`))?.data || [])) dz(p, tag, "Genre charts");
        await this.sleep(300);
      }
      for (const q of ["persian", "iranian", "farsi"]) {
        const hits = ((await this.#json(`https://api.deezer.com/search/playlist?q=${q}&limit=25`))?.data || [])
          .filter((p) => p.nb_tracks >= 15)
          .slice(0, 6);
        for (const p of hits) dz(p, "persian-pop", "Persian");
      }
    } catch (e) {
      this.log.warn?.(`[platform] deezer: ${e.message}`);
    }
    // Spotify: editorial playlists.
    for (const [id, tag] of SPOTIFY_PLAYLISTS) add({ source: "spotify", kind: "spotify", ref: `sp:${id}`, id, name: "", tag, description: "From Spotify" });
    return out;
  }

  /** One platform song → a YouTube track (remembered), or null. */
  async #match(title, artist, durationS) {
    const key = matchKey(artist, title);
    const known = this.store.matchGet(key, MATCH_TTL_MS, this.now());
    if (known !== undefined) return known ? ytTrack(known.videoId, known.title, known.artist, known.d) : null;
    let m = null;
    try {
      const { matches } = await matchTracks({ tracks: [{ title, artist, durationS }], catalog: this.catalog, searchYtm: this.searchYtm });
      const r = matches[0];
      if (r?.videoId && r.status === "matched") m = { videoId: r.videoId, title: r.title || title, artist: r.artist || artist, d: durationS ?? undefined };
    } catch {
      return null; // not remembered: tried again next round
    }
    this.store.matchSet(key, m, this.now());
    await this.sleep(this.matchGapMs);
    return m ? ytTrack(m.videoId, m.title, m.artist, m.d) : null;
  }

  async #matchAll(rows) {
    const out = [];
    for (const r of rows) {
      const t = await this.#match(r.title, r.artist, r.durationS);
      if (t) out.push(t);
    }
    return out;
  }

  /** Reads one playlist's songs and stores it. True when stored. */
  async fill(item) {
    let name = item.name, tracks = [];
    if (item.kind === "yt") {
      const page = await this.listEntries(`https://music.youtube.com/playlist?list=${item.id}`, { limit: 200 });
      name = name || page?.title || "";
      tracks = (page?.results || []).map((r) => ytTrack(r.id, r.title, String(r.channel || "").replace(/\s*-\s*Topic$/i, ""), r.duration ?? undefined));
      await this.sleep(this.ytGapMs);
    } else if (item.kind === "deezer") {
      const info = await this.#json(`https://api.deezer.com/playlist/${item.id}`);
      if (!info || info.error) return false;
      name = name || info.title;
      const rows = (info.tracks?.data || []).slice(0, 100).map((t) => ({ title: t.title_short || t.title, artist: t.artist?.name || "", durationS: t.duration || null }));
      tracks = await this.#matchAll(rows);
    } else if (item.kind === "spotify") {
      const pl = await fetchSpotifyEmbed({ kind: "playlist", id: item.id }, { fetchImpl: this.fetchImpl }).catch(() => null);
      if (!pl) return false;
      name = pl.name;
      tracks = await this.#matchAll(pl.tracks.slice(0, 100));
    }
    const id = this.store.upsertPlatform({ source: item.source, ref: item.ref, ownerName: OWNER[item.source], name, description: item.description, tag: item.tag, tracks }, { min: 8 }, this.now());
    return Boolean(id);
  }

  /** A round: discover, refresh what's a week old, drop what's gone. */
  async run({ budgetMs = 3 * 3600_000 } = {}) {
    if (this.#running) return this.last;
    this.#running = true;
    const started = this.now();
    const sum = { found: 0, filled: 0, skipped: 0, failed: 0, pruned: 0, startedAt: new Date(started).toISOString() };
    try {
      const items = await this.discover();
      sum.found = items.length;
      for (const it of items) {
        const at = this.store.platformUpdatedAt(it.ref);
        if (at != null) this.store.platformSeen(it.ref, this.now());
        if (at != null && this.now() - at < REFRESH_MS) {
          sum.skipped++;
          continue;
        }
        if (this.now() - started > budgetMs) break; // the rest next round
        try {
          if (await this.fill(it)) sum.filled++;
          else sum.failed++;
        } catch (e) {
          sum.failed++;
          this.log.warn?.(`[platform] ${it.ref}: ${e.message}`);
        }
      }
      sum.pruned = this.store.prunePlatform(21, this.now());
    } finally {
      this.#running = false;
    }
    sum.counts = this.store.platformCounts();
    this.last = sum;
    this.log.log?.(`[platform] round: ${JSON.stringify(sum)}`);
    return sum;
  }

  /** First round 15 min after start, then every 6 hours. */
  start({ firstMs = 15 * 60_000, everyMs = 6 * 3600_000 } = {}) {
    const tick = () => {
      this.run().catch((e) => this.log.warn?.(`[platform] round failed: ${e.message}`));
      this.#timer = setTimeout(tick, everyMs);
      this.#timer.unref?.();
    };
    this.#timer = setTimeout(tick, firstMs);
    this.#timer.unref?.();
  }
}
