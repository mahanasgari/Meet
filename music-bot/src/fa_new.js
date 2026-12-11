// "New in Persian": Persian songs really released in the last weeks.
//
// The old list took the 200 newest songs of the whole catalog, then kept the
// Persian-looking ones (by script): one song was left, and "new" meant "new
// in our archive". Here: songs of our Persian artists (or with Persian
// letters), by the release date YouTube gives ("Released on:" of official
// tracks, else the upload day), ranked by views, the artist's following and
// our listeners' plays, and fading with age. Built on a worker (a scan of
// ~60k rows takes 20 s on home's disk), served from memory.

import { cleanTitle, normTitle } from "./lastfm.js";

const DAY = 864e5;

// Not new music (title and artist): remakes, mixes, AI, live, compilations.
export const NOT_NEW = new RegExp(
  [
    "remix", "cover", "\\bmix\\b", "mashup", "medley", "\\bai\\b", "nostalgia", "episode", "\\bvol\\b",
    "version", "\\blive\\b", "instrumental", "slowed", "reverb", "sped up", "karaoke", "compilation",
    "کاور", "ریمیکس", "بی ?کلام", "بازخوانی", "بازآفرینی", "اجرای زنده",
  ].join("|"),
  "i",
);

// Not this list (also checked in the description, which often credits a
// "Mix & Master"): religious recitation, other countries' Persian-script
// music (Afghan, Tajik, Pashto).
export const NOT_HERE = new RegExp(
  [
    "مداحی", "نوحه", "مناجات", "مولودی", "روضه", "munajat", "madahi", "maddahi", "noheh",
    "afghan", "افغان", "pashto", "پشتو", "hazaragi", "هزارگی", "tajik", "تاجیک", "qawwali", "naat",
  ].join("|"),
  "i",
);

const PERSIAN_ONLY = /[پچژگ]/;

/** Release day (ms) from a song's metadata: "Released on:", else upload day. */
export function releaseDate(meta) {
  const d = /Released on: (\d{4}-\d{2}-\d{2})/.exec(meta?.description || "")?.[1];
  if (d) return Date.parse(`${d}T00:00:00Z`);
  const u = String(meta?.uploadDate || "");
  if (/^\d{8}$/.test(u)) return Date.parse(`${u.slice(0, 4)}-${u.slice(4, 6)}-${u.slice(6, 8)}T00:00:00Z`);
  return null;
}

/**
 * Ranked new Persian songs from candidates [{ id, title, artist, rel, views,
 * plays, subs, persian }] (subs: the Persian artist's subscribers; persian:
 * one of our Persian artists). At most two per artist, one per title.
 */
export function rankPersianNew(candidates, { now = Date.now(), days = 75, limit = 60 } = {}) {
  const since = now - days * DAY;
  const score = (c) =>
    Math.log10(1 + (c.views || 0)) +
    0.3 * Math.log10(1 + (c.subs || 0)) +
    Math.log10(1 + (c.plays || 0)) -
    (now - c.rel) / DAY / 30;
  const fresh = candidates.filter(
    (c) =>
      c.rel && c.rel >= since && c.rel <= now + DAY &&
      (c.persian || PERSIAN_ONLY.test(`${c.title} ${c.artist}`)) &&
      !NOT_NEW.test(`${c.title} ${c.artist}`) &&
      !NOT_HERE.test(`${c.title} ${c.artist} ${c.about || ""}`),
  );
  fresh.sort((a, b) => score(b) - score(a));
  const perArtist = new Map();
  const titles = new Set();
  const out = [];
  for (const c of fresh) {
    const artist = String(c.artist || "").split(",")[0].trim().toLowerCase();
    const key = normTitle(c.title, c.artist);
    if ((perArtist.get(artist) || 0) >= 2 || (key && titles.has(key))) continue;
    perArtist.set(artist, (perArtist.get(artist) || 0) + 1);
    if (key) titles.add(key);
    out.push({ id: c.id, title: cleanTitle(c.title, c.artist) || c.title, artist: c.artist || "", at: c.rel });
    if (out.length >= limit) break;
  }
  return out;
}

/** Candidates from the catalog (bulk reads only), ranked. */
export function buildPersianNew(db, { now = Date.now(), days = 75, limit = 60 } = {}) {
  const subs = new Map();
  for (const r of db
    .prepare(
      `SELECT sa.video_id id, MAX(COALESCE(a.subscribers, 0)) subs
       FROM persian_artists pa
       JOIN song_artists sa ON sa.artist_id = pa.artist_id
       LEFT JOIN artists a ON a.id = pa.artist_id
       GROUP BY sa.video_id`,
    )
    .iterate()) subs.set(r.id, r.subs);
  const since = now - days * DAY;
  const year = new Date(since).getUTCFullYear();
  const candidates = [];
  for (const r of db
    .prepare(
      `SELECT video_id id, title, artist, plays, meta_json FROM songs
       WHERE status = 'stored' AND meta_json IS NOT NULL AND year >= ? AND title IS NOT NULL`,
    )
    .iterate(year)) {
    let meta;
    try {
      meta = JSON.parse(r.meta_json);
    } catch {
      continue;
    }
    const rel = releaseDate(meta);
    if (!rel || rel < since) continue;
    candidates.push({
      id: r.id, title: r.title, artist: r.artist, plays: r.plays || 0, rel,
      views: Number(meta.views) || 0, subs: subs.get(r.id) || 0, persian: subs.has(r.id),
      about: String(meta.description || "").slice(0, 400),
    });
  }
  return rankPersianNew(candidates, { now, days, limit });
}

/** The list as /discover/new items. */
export function persianNewItems(list, limit) {
  return list.slice(0, limit).map((s) => ({
    id: `yt_${s.id}`,
    title: s.title,
    artist: s.artist,
    dateKind: "release",
    at: s.at,
    archived: true,
  }));
}
