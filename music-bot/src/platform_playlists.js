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
import { cleanTags, langFromTracks, tagsFromText } from "./explore_taxonomy.js";

const DAY = 864e5;
const REFRESH_MS = 7 * DAY;
const MATCH_TTL_MS = 60 * DAY;
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";

/** YouTube Music category → Explore tags; categories not listed are skipped. */
export const YTM_CATEGORIES = {
  Chill: ["mood:chill"], "Feel good": ["mood:happy"], Energize: ["mood:energize"], Party: ["mood:party"],
  Romance: ["mood:romantic"], Sad: ["mood:sad"], Sleep: ["mood:sleep"], Focus: ["mood:focus"], Workout: ["mood:workout"],
  Commute: ["mood:road-trip"], Gaming: ["mood:gaming"], Summer: ["mood:happy"],
  Pop: ["genre:pop"], "Hip-hop": ["genre:rap"], Rock: ["genre:rock"], Metal: ["genre:metal"], "Indie & alternative": ["genre:indie"],
  "Dance & electronic": ["genre:electronic"], Jazz: ["genre:jazz"], Classical: ["genre:classical"], "R&B & soul": ["genre:rnb"],
  "Folk & acoustic": ["genre:folk"], Blues: ["genre:blues"], "Reggae & caribbean": ["genre:reggae"], Latin: ["genre:latin"],
  "Country & Americana": ["genre:country"], "Soundtracks & musicals": ["genre:soundtrack"], Decades: [],
  Arabic: ["lang:ar"], "K-Pop": ["lang:ko", "sub:k-pop"], "J-Pop": ["lang:ja", "sub:j-pop"], "Mandopop & cantopop": ["lang:zh", "genre:pop"],
  "Bollywood & Indian": ["lang:hi"], "German hip-hop": ["lang:de", "genre:rap"], "German pop": ["lang:de", "genre:pop"],
};
export const YTM_PER_CATEGORY = 12;

/** YouTube Music playlist searches → tags (Persian first: most listeners). */
export const SEARCHES = [
  ["persian pop", ["lang:fa", "genre:pop"]], ["جدیدترین آهنگ های ایرانی", ["lang:fa", "era:new"]],
  ["old persian songs", ["lang:fa", "era:70s"]], ["آهنگ شاد ایرانی", ["lang:fa", "mood:happy"]],
  ["آهنگ غمگین ایرانی", ["lang:fa", "mood:sad"]], ["persian love songs", ["lang:fa", "mood:romantic"]],
  ["persian classic music", ["lang:fa", "genre:traditional", "sub:persian-classical"]],
  ["موسیقی سنتی ایرانی", ["lang:fa", "genre:traditional", "sub:persian-classical"]], ["persian rap", ["lang:fa", "genre:rap"]],
  ["persian remix dance", ["lang:fa", "style:remix", "mood:party"]], ["persian chill", ["lang:fa", "mood:chill"]],
  ["persian rock", ["lang:fa", "genre:rock"]], ["persian instrumental", ["lang:fa", "style:instrumental"]],
  ["persian 90s", ["lang:fa", "era:90s"]], ["آهنگ کردی", ["lang:ku"]], ["persian acoustic", ["lang:fa", "style:acoustic"]],
  ["french rock", ["lang:fr", "genre:rock"]], ["chanson française", ["lang:fr", "genre:pop"]], ["french rap", ["lang:fr", "genre:rap"]],
  ["turkish pop", ["lang:tr", "genre:pop"]], ["turkish rap", ["lang:tr", "genre:rap"]], ["arabic pop", ["lang:ar", "genre:pop"]],
  ["spanish pop", ["lang:es", "genre:pop"]], ["italian hits", ["lang:it"]], ["brazilian music", ["lang:pt"]],
  ["russian pop", ["lang:ru", "genre:pop"]], ["indie rock", ["sub:indie-rock"]], ["classic rock", ["sub:classic-rock"]],
  ["alternative rock", ["sub:alt-rock"]], ["punk rock", ["sub:punk"]], ["r&b hits", ["genre:rnb"]], ["neo soul", ["sub:neo-soul"]],
  ["house music", ["sub:house"]], ["techno", ["sub:techno"]], ["trance", ["sub:trance"]], ["trap music", ["sub:trap"]],
  ["old school hip hop", ["sub:old-school-rap"]], ["synthwave", ["sub:synth-pop"]], ["smooth jazz", ["sub:smooth-jazz"]],
  ["piano relaxing", ["sub:piano", "mood:chill"]], ["remix hits", ["style:remix"]], ["acoustic covers", ["style:acoustic", "style:cover"]],
  ["live concert hits", ["style:live"]], ["lofi hip hop", ["style:lofi", "mood:focus"]], ["instrumental music", ["style:instrumental"]],
  ["slowed and reverb", ["style:slowed"]], ["60s hits", ["era:60s"]], ["70s hits", ["era:70s"]], ["80s hits", ["era:80s"]],
  ["90s hits", ["era:90s"]], ["2000s hits", ["era:2000s"]], ["2010s hits", ["era:2010s"]], ["road trip songs", ["mood:road-trip"]],
];
export const PER_SEARCH = 4;

/** Deezer genre id → tags (their chart playlists, a few each). */
export const DEEZER_GENRES = {
  132: ["genre:pop"], 116: ["genre:rap"], 152: ["genre:rock"], 113: ["genre:electronic"], 165: ["genre:rnb"], 129: ["genre:jazz"],
  98: ["genre:classical"], 197: ["genre:latin"], 85: ["genre:indie"], 464: ["genre:metal"], 84: ["genre:country"],
  153: ["genre:blues"], 144: ["genre:reggae"], 173: ["genre:soundtrack"], 466: ["genre:folk"],
};

/** Spotify editorial playlists (checked each round; gone ones are skipped). */
export const SPOTIFY_PLAYLISTS = [
  ["37i9dQZF1DXcBWIGoYBM5M", ["genre:pop", "era:new"]], ["37i9dQZF1DX0XUsuxWHRQd", ["genre:rap"]],
  ["37i9dQZF1DX4dyzvuaRJ0n", ["genre:electronic"]], ["37i9dQZF1DX10zKzsJ2jva", ["genre:latin", "mood:party"]],
  ["37i9dQZF1DXcF6B6QPhFDv", ["genre:rock"]], ["37i9dQZF1DX4sWSpwq3LiO", ["mood:focus", "style:instrumental"]],
  ["37i9dQZF1DWXRqgorJj26U", ["sub:classic-rock"]], ["37i9dQZF1DX4SBhb3fqCJd", ["genre:rnb"]],
  ["37i9dQZF1DX76Wlfdnj7AP", ["mood:workout"]], ["37i9dQZF1DX3rxVfibe1L0", ["mood:happy"]],
  ["37i9dQZF1DX4WYpdgoIcn6", ["mood:chill"]], ["37i9dQZF1DWZeKCadgRdKQ", ["mood:focus"]],
  ["37i9dQZF1DX0SM0LYsmbMT", ["genre:jazz"]], ["37i9dQZF1DWWEJlAGA9gs0", ["genre:classical"]],
  ["37i9dQZF1DX4o1oenSJRJd", ["era:2000s"]], ["37i9dQZF1DX5Ejj0EkURtP", ["era:2010s"]],
  ["37i9dQZF1DXbTxeAdrVG2l", ["era:90s"]], ["37i9dQZF1DX4UtSsGT1Sbe", ["era:80s"]],
  ["37i9dQZF1DX7qK8ma5wgG1", ["mood:sad"]], ["37i9dQZF1DX0BcQWzuB7ZO", ["genre:electronic", "mood:party"]],
  ["37i9dQZF1DWWQRwui0ExPn", ["style:lofi", "mood:chill"]], ["37i9dQZF1DWZd79rJ6a7lp", ["mood:sleep"]],
  ["37i9dQZF1DXdPec7aLTmlC", ["mood:happy"]], ["37i9dQZF1DXbYM3nMM0oPk", ["mood:party"]],
  ["37i9dQZF1DWTwnEm1IYyoj", ["mood:chill"]], ["37i9dQZF1DX50QitC6Oqtn", ["mood:romantic"]],
  ["37i9dQZF1DX2sUQwD7tbmL", ["genre:indie"]],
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
        for (const k of cards) add({ source: "youtube", kind: "yt", ref: `yt:${k.id.slice(2)}`, id: k.id.slice(2), name: k.name, tags: YTM_CATEGORIES[c.name], description: `${c.name} · from YouTube Music` });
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
        if (/^VL/.test(id || "")) add({ source: "youtube", kind: "yt", ref: `yt:${id.slice(2)}`, id: id.slice(2), name: txt(k.title), tags: ["era:new"], description: "Charts · from YouTube Music" });
      }
    } catch (e) {
      this.log.warn?.(`[platform] youtube charts: ${e.message}`);
    }
    // YouTube Music: community playlists by search (Persian, languages, styles, eras).
    for (const [q, tags] of SEARCHES) {
      try {
        const res = await this.#ytm("search", { query: q, params: "EgeKAQQoAEABagwQDhAKEAMQBBAJEAU=" });
        const rows = all(res, "musicResponsiveListItemRenderer")
          .map((r) => ({ id: all(r, "browseId").find((x) => /^VL/.test(x)), name: txt(all(r, "musicResponsiveListItemFlexColumnRenderer")[0]?.text) }))
          .filter((r) => r.id && r.name)
          .slice(0, PER_SEARCH);
        for (const r of rows) add({ source: "youtube", kind: "yt", ref: `yt:${r.id.slice(2)}`, id: r.id.slice(2), name: r.name, tags, description: "From YouTube Music" });
      } catch (e) {
        this.log.warn?.(`[platform] youtube search "${q}": ${e.message}`);
      }
      await this.sleep(500);
    }
    // Deezer: charts, genres, Persian.
    const dz = (p, tags, what) => add({ source: "deezer", kind: "deezer", ref: `dz:${p.id}`, id: String(p.id), name: p.title, tags, description: `${what} · from Deezer` });
    try {
      for (const p of ((await this.#json("https://api.deezer.com/chart/0/playlists?limit=20"))?.data || [])) dz(p, [], "Charts");
      for (const [g, tags] of Object.entries(DEEZER_GENRES)) {
        for (const p of ((await this.#json(`https://api.deezer.com/chart/${g}/playlists?limit=4`))?.data || [])) dz(p, tags, "Genre charts");
        await this.sleep(300);
      }
      for (const q of ["persian", "iranian", "farsi"]) {
        const hits = ((await this.#json(`https://api.deezer.com/search/playlist?q=${q}&limit=25`))?.data || [])
          .filter((p) => p.nb_tracks >= 15)
          .slice(0, 6);
        for (const p of hits) dz(p, ["lang:fa"], "Persian");
      }
    } catch (e) {
      this.log.warn?.(`[platform] deezer: ${e.message}`);
    }
    // Spotify: editorial playlists.
    for (const [id, tags] of SPOTIFY_PLAYLISTS) add({ source: "spotify", kind: "spotify", ref: `sp:${id}`, id, name: "", tags, description: "From Spotify" });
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
    const tags = cleanTags([...(item.tags || []), ...tagsFromText(name, item.description), langFromTracks(tracks)].filter(Boolean));
    const id = this.store.upsertPlatform({ source: item.source, ref: item.ref, ownerName: OWNER[item.source], name, description: item.description, tags, tracks }, { min: 8 }, this.now());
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
          if (this.store.retagPlatform(it.ref, it.tags || [])) sum.retagged = (sum.retagged || 0) + 1;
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
