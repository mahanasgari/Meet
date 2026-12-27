// The answers of catalog read routes, shared by the main server (index.js)
// and the Iran catalog server (iran_catalog.js): one implementation, so the
// app gets the same JSON from both.
import { discoverTrending } from "./discover.js";
import { labelName } from "./mood_model.js";
import { isMood, moodShelf } from "./mood_songs.js";
import { songMeta } from "./song_meta.js";

/** POST /archived: the ids worth asking the catalog about. */
export function wantedArchivedIds(ids) {
  return [...new Set(ids)].filter((id) => /^[A-Za-z0-9_-]{11}$/.test(id)).slice(0, 200);
}

/** POST /archived: the archived ones; blocked songs asked about are named (the app marks them). */
export function archivedAnswer(catalog, archived, asked) {
  const blocked = catalog ? asked.filter((id) => catalog.blocked.has(id)) : [];
  if (!blocked.length) return { ids: archived };
  return { ids: archived.filter((id) => !blocked.includes(id)), blocked };
}

/** GET /song/meta: null when the song is unknown. */
export function songMetaWithIsrc(song, catalog, id) {
  const meta = songMeta(song);
  // The recording's ISRC (lyrics by recording: lrc.red), from Deezer's
  // song info when the song row has none.
  if (meta && !meta.isrc) meta.isrc = catalog?.songInfo?.(id)?.isrc || null;
  return meta;
}

/** GET /lyrics/song: the listener's own timing fix first, else the shared lyrics; null when neither. */
export function lyricsSongBody(mine, entry) {
  if (!mine?.lyrics && !entry?.lyrics) return null;
  return mine?.lyrics
    ? { ...mine.lyrics, picked: true, mine: true, timingStatus: mine.status }
    : { ...entry.lyrics, picked: entry.picked, ...(entry.timingAt ? { timingAt: entry.timingAt } : {}) };
}

/** GET /song/info. [uid]: asked only when the song has a felt mood (whose vote counts). */
export function songInfoAnswer(catalog, id, uid) {
  const info = catalog.songInfo(id) || {};
  if (!info.genre) {
    // Deezer has no genre for many independent (Persian) releases.
    const g = catalog.genreGuess(id);
    if (g) Object.assign(info, { genre: g.genre, genreSource: g.source });
  }
  const lastfm = catalog.lastfmInfo(id);
  const analysis = catalog.analysisInfo(id);
  if (analysis) {
    const f = catalog.mood.feltFor(id, { uid: uid() });
    if (f) analysis.felt = { ...f, label: labelName(f.label) };
  }
  return { ...info, ...(lastfm ? { lastfm } : {}), ...catalog.mbInfo(id), ...(analysis ? { analysis } : {}) };
}

/** GET /mood/songs: [status, body]. */
export function moodSongsAnswer(catalog, url) {
  const mood = String(url.searchParams.get("mood") || "");
  if (!isMood(mood)) return [400, { error: "invalid_mood" }];
  const seed = url.searchParams.get("seed");
  return [200, moodShelf(catalog, mood, Number(url.searchParams.get("limit")) || 40, seed == null || seed === "" ? undefined : Number(seed))];
}

const recommendLimit = (url) => Math.min(Math.max(Number(url.searchParams.get("limit")) || 20, 1), 50);

/**
 * Like /charts/weekly's items, so the app parses them the same way.
 * [source] (recommender v2 only: "ours" | "youtube" | "both") is for
 * debugging; the app ignores keys it doesn't know.
 */
const recommendItems = (list) => ({
  items: list.filter((x) => x.title).map((x) => ({
    id: `yt_${x.videoId}`,
    title: x.title,
    artist: x.artist || "",
    reason: (x.reasons || [])[0] || "",
    archived: Boolean(x.archived),
    ...(x.source ? { source: x.source } : {}),
  })),
});

/** GET /recommend/similar. */
export function recommendSimilarAnswer(recommender, url) {
  const limit = recommendLimit(url);
  const id = String(url.searchParams.get("id") || "").replace(/^yt_/, "");
  return recommendItems(/^[A-Za-z0-9_-]{11}$/.test(id) ? recommender.similarTo(id, { limit }) : []);
}

/**
 * GET /recommend. [mpUser]: the friend asking; [isMaster]: the server's own
 * secret was sent; [ownerUid]: who the owner is taken to be.
 */
export async function recommendAnswer(recommender, url, { mpUser, isMaster, ownerUid }) {
  const limit = recommendLimit(url);
  // A friend gets their own picks; the owner's secret may ask for anyone.
  // (The owner's PC uses the secret: default to the heaviest listener.)
  let uid = mpUser || (isMaster ? String(url.searchParams.get("uid") || "") : "");
  if (!uid && isMaster) uid = ownerUid() || "";
  // Optional cold-start seeds from the app's Tune sheet (comma-separated names).
  const seedArtists = String(url.searchParams.get("seeds") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 12);
  // The app's on-device choices (recommender v2 reads them; v1 ignores them):
  // langs=fa,en  moods=chill,sad  discovery=0..1  disliked=<ids>  dislikedArtists=<names>
  const p = (k) => url.searchParams.get(k);
  const prefs = {
    langs: p("langs") ?? p("languages") ?? "",
    moods: p("moods") ?? "",
    discovery: p("discovery") ?? undefined,
    dislikedTracks: p("disliked") ?? "",
    dislikedArtists: p("dislikedArtists") ?? "",
  };
  await recommender.prepare?.(uid, { seedArtists });
  return recommendItems(recommender.forUser(uid, { limit, seedArtists, ...prefs }).items);
}

/** limit and lang of GET /discover/new and /discover/trending. */
export function discoverParams(url) {
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 30, 1), 80);
  const langRaw = String(url.searchParams.get("lang") || "").toLowerCase();
  const lang = ["fa", "en", "tr", "ar"].includes(langRaw) ? langRaw : null;
  return { limit, lang };
}

/** GET /discover/trending. */
export function trendingAnswer(catalog, { limit, lang }) {
  const { items, mode, windowMs } = discoverTrending(catalog, { limit, lang });
  return { items, source: "miniplayer_plays", mode, windowDays: Math.round((windowMs || 0) / 864e5), lang };
}
