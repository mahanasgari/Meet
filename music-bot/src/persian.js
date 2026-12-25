// Persian music first. Most listeners are Iranian, but the artist crawl
// queues songs by worldwide size (CoComelon before Shajarian), so Persian
// songs waited behind millions of others.
//
// Once a day (on a worker thread, read-only) we find the Persian artists:
//  - seeds: Persian letters in the name, MusicBrainz country IR, a list of
//    well-known names, or several songs titled in Persian;
//  - then their similar artists, but only those whose own similar-artist
//    list is mostly Persian (so a link to a global star doesn't pull in the
//    whole world).
// Home stores them (persian_artists) and their queued songs go to the front:
// after what listeners asked for, before background prefetch and the crawl.

import { CHART_IDS } from "./persian_chart.js";

/** Crawl jobs at or above this weight are Persian (crawlWeight tops out near 1000). */
export const PERSIAN_WEIGHT = 100_000;

/** The base weight of a Persian artist's songs: the chart's artists go first. */
export const persianWeight = (artistId) => (CHART_IDS.has(artistId) ? 2 : 1) * PERSIAN_WEIGHT;

// Persian letters Arabic doesn't have (پ چ ژ گ, Persian ی and ک); letters of
// Urdu / Pashto / Sindhi (which share the first ones) rule a name out.
const PERSIAN_RE = /[پچژگیک]/;
const OTHER_RE = /[ٹڈڑںےھټډړښږځڅۍې]/;
const PERSIAN_GLOB = "*[پچژگیک]*";
const OTHER_GLOB = "*[ٹڈڑںےھټډړښږځڅۍې]*";

/** A name written in Persian (not Arabic, Urdu or Pashto). */
export function isPersianText(s) {
  const t = String(s ?? "");
  return PERSIAN_RE.test(t) && !OTHER_RE.test(t);
}

// Well-known Persian artists as YouTube Music spells them. Short names that
// other artists share (Andy, Yas, Masih...) are left to the similar-artist step.
export const SEED_NAMES = [
  "Googoosh", "Ebi", "Dariush", "Moein", "Hayedeh", "Mahasti", "Viguen", "Sattar", "Shahram Shabpareh",
  "Siavash Ghomayshi", "Faramarz Aslani", "Fereydoun Farrokhzad", "Leila Forouhar", "Shohreh Solati",
  "Kourosh Yaghmaei", "Farhad Mehrad", "Mohammad Reza Shajarian", "Homayoun Shajarian", "Shahram Nazeri",
  "Alireza Eftekhari", "Alireza Ghorbani", "Hossein Alizadeh", "Kayhan Kalhor", "Salar Aghili",
  "Mohsen Yeganeh", "Mohsen Chavoshi", "Reza Sadeghi", "Benyamin Bahadori", "Mehdi Ahmadvand",
  "Hamed Homayoun", "Sirvan Khosravi", "Xaniar Khosravi", "Babak Jahanbakhsh", "Mohsen Ebrahimzadeh",
  "Ehsan Khajeh Amiri", "Farzad Farzin", "Shadmehr Aghili", "Mohammad Alizadeh", "Hamid Hiraad",
  "Masoud Saeedi", "Macan Band", "Amir Tataloo", "Reza Pishro", "Hichkas", "Shayea", "Sorena",
  "Hiphopologist", "Behzad Leito", "Kaveh Afagh", "Mohsen Namjoo", "Rastak", "Chaartaar", "Arash",
  "Kamran & Hooman", "Mazyar Fallahi", "Puzzle Band", "Mehrad Hidden", "Zedbazi", "Shahin Najafi",
  "Ali Lohrasbi", "Hojat Ashrafzadeh", "Majid Kharatha", "Morteza Pashaei", "Roozbeh Bemani",
  "Shahab Mozaffari", "Amir Abbas Golab", "Mehdi Jahani", "Pouya Bayati", "Shahab Tiam",
  "Mohammad Esfahani", "Erfan Tahmasbi", "Ho3ein", "Putak", "Bahram Nouraei", "Garsha Rezaei",
  "Ragheb", "Hamed Pahlan", "Reza Bahram", "Saeed Asayesh", "Sami Beigi", "Ali Yasini", "Babak Mafi",
  "Navid Zardi", "Amin Rostami", "Arash AP", "Siamak Abbasi", "Aron Afshar", "Mehdi Yarrahi",
  "Hamid Askari", "Ahmad Saeedi", "Mohammad Motamedi", "Shervin Hajipour", "Mohsen Lorestani",
  "Behnam Bani", "Ali Zand Vakili",
];

/**
 * Persian artists the names and similar artists don't settle (another artist
 * has the name, or YouTube Music lists few similar ones): the exact ids,
 * checked by their songs (2026-12-25).
 */
export const SEED_IDS = [
  "UCf0ZrFvu4ku8P55cnuXHUDw", "UChf_4Als-PftZUUe3DqnMBg", // Black Cats, Blackcats Edvin
  "UCbv7Ogi5uwo13RwlLanrspg", "UCnVlcKVC9DTchwIWm2h5QAQ", // Mansour
  "UCZikxIBTmZj73GcbfdgFduQ", "UCUJD9BxSElGBaawGR_Y5ceA", // Mehrshad
  "UCPiu0vAw2RVMze9F62KNEQQ", // Afshin
  "UCWXWIbSLfgaB-DLKSDwdUxg", // Valy
  "UCv7LK8Kr2DQB2POpgfXgP4Q", "UCeH6hDDFKVDQD1n-tC1cMYw", // Andy
  "UCjNt9nMbnjJJ2rSmrBwiJ1w", "UC2LBLqHHAT0s0KtwYodyljw", // Miras
  "UCDkr7y_H2RFrOVDve6mZ5BA", // Khashayar
  "UC6WCkh6KEU0tY7LTDIyB5Kg", // Farshid Amin
  "UCIVsOzLkqLyvv7SVycKg8Vg", // Babak Amini
  "UC7Hs0659Yc82h7Snhjnfd4g", // Avang Music
  "UC-KJH5zoP2xBsCZ_8kykKTA", "UCQ1OoCIIwIOY6LUcdstKs_g", // Barad, Emad Talebzadeh
  "UCyUmMuNuwugC2Ik_OwX3kBA", // Shayan Asphalt
  "UCQptxOl4QipB_ysNSc3aZtQ", // Dang Show
  "UCCe0HdjqwaU263dSYGXSRBw", // Aslikid
  "UCPVgYWNCKyQizofMWhUUWQw", "UCjDoERr3AimabhcoIkLQLmg", // Reza Rohani
  "UCSfTPR7Czs-Ie3-54tZ4Gog", "UCOW2_UYzjaqtdKZ0mHcZCqA", // Sara Naeini
];

/**
 * { id: "fa" | null } for [songs] ({ id: "yt_…", a: artist }): "fa" when one
 * of the song's artists is Persian. A song the catalog doesn't have goes by
 * its artist names, each the most followed artist of that name.
 */
export function songLanguages(db, songs) {
  const seeds = new Set(SEED_IDS);
  const artists = db.prepare(`SELECT sa.artist_id id, p.artist_id fa FROM song_artists sa
    LEFT JOIN persian_artists p ON p.artist_id=sa.artist_id WHERE sa.video_id=?`);
  const named = db.prepare(`SELECT a.id, p.artist_id fa FROM artists a LEFT JOIN persian_artists p ON p.artist_id=a.id
    WHERE a.name=? COLLATE NOCASE ORDER BY a.subscribers DESC LIMIT 1`);
  const persian = (r) => Boolean(r && (r.fa || seeds.has(r.id)));
  const out = {};
  for (const s of songs) {
    const video = /^yt_([A-Za-z0-9_-]{11})$/.exec(typeof s?.id === "string" ? s.id : "")?.[1];
    if (!video) continue;
    let rows = artists.all(video);
    if (!rows.length) {
      const names = String(s.a ?? "").slice(0, 200).split(/,|&|،|\bfeat\.?|\s[xX]\s/).map((n) => n.trim()).filter(Boolean);
      rows = names.slice(0, 5).map((n) => named.get(n));
    }
    out[s.id] = rows.some(persian) ? "fa" : null;
  }
  return out;
}

/**
 * Persian artists: id → why ("name", "mb", "seed", "titles", "related").
 * [db]: a node:sqlite connection to the catalog (read-only is enough).
 */
export function findPersianArtists(db, { rounds = 4, minTitles = 3 } = {}) {
  const found = new Map();
  const seedNames = new Set(SEED_NAMES.map((n) => n.toLowerCase()));
  const bestByName = new Map(); // seed name → [id, subscribers]
  for (const a of db.prepare("SELECT id, name, subscribers FROM artists").iterate()) {
    if (!a.name) continue;
    if (isPersianText(a.name)) found.set(a.id, "name");
    const low = a.name.toLowerCase();
    if (seedNames.has(low)) {
      const best = bestByName.get(low);
      if (!best || (a.subscribers ?? 0) > best[1]) bestByName.set(low, [a.id, a.subscribers ?? 0]);
    }
  }
  for (const [id] of bestByName.values()) if (!found.has(id)) found.set(id, "seed");
  const exists = db.prepare("SELECT 1 FROM artists WHERE id=?");
  for (const id of SEED_IDS) if (!found.has(id) && exists.get(id)) found.set(id, "seed");
  // MusicBrainz country IR: checked against similar artists below (a wrong
  // match once made Tech N9ne Iranian).
  const mb = [];
  try {
    for (const r of db.prepare("SELECT artist_id FROM mb_artists WHERE country='IR'").iterate()) {
      if (!found.has(r.artist_id)) mb.push(r.artist_id);
    }
  } catch {
    // no MusicBrainz table (tests)
  }
  // Several songs titled in Persian, and they're a good part of the artist's songs.
  const titled = db.prepare(`SELECT sa.artist_id, COUNT(*) n FROM tracks t
    JOIN song_artists sa ON sa.video_id=t.video_id
    WHERE t.title GLOB ? AND t.title NOT GLOB ? GROUP BY sa.artist_id HAVING n>=?`).all(PERSIAN_GLOB, OTHER_GLOB, minTitles);
  const total = db.prepare("SELECT COUNT(*) n FROM song_artists WHERE artist_id=?");
  for (const r of titled) {
    if (found.has(r.artist_id)) continue;
    if (r.n / Math.max(1, total.get(r.artist_id).n) >= 0.3) found.set(r.artist_id, "titles");
  }

  // Similar artists, a few steps out: only those mostly similar to Persian ones.
  const rel = new Map();
  for (const r of db.prepare("SELECT artist_id, related_id FROM artist_related").iterate()) {
    let list = rel.get(r.artist_id);
    if (!list) rel.set(r.artist_id, (list = []));
    list.push(r.related_id);
  }
  for (let round = 0; round < rounds; round++) {
    const inbound = new Map(); // candidate → Persian artists listing it
    for (const id of found.keys()) {
      for (const c of rel.get(id) ?? []) if (!found.has(c)) inbound.set(c, (inbound.get(c) ?? 0) + 1);
    }
    let added = 0;
    for (const [c, links] of inbound) {
      const own = rel.get(c) ?? [];
      const ok = own.length >= 3
        ? own.filter((x) => found.has(x)).length / own.length >= 0.5 && links >= 2
        : links >= 3;
      if (ok) {
        found.set(c, "related");
        added++;
      }
    }
    if (!added) break;
  }
  for (const id of mb) {
    if (found.has(id)) continue;
    const own = rel.get(id) ?? [];
    if (own.length < 3 || own.filter((x) => found.has(x)).length / own.length >= 0.3) found.set(id, "mb");
  }
  // Not "seed": onboarding shows those by size, and some here are world stars.
  // Last, so their similar artists (German rap...) don't come along.
  // No "exists" check: one we don't know yet must be read (persian_deep.js).
  for (const id of CHART_IDS) if (!found.has(id)) found.set(id, "chart");
  return found;
}
