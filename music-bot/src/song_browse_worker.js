// Builds the song Browse tiles (song_browse.js) on a worker thread with a
// read-only connection: bulk reads only (per-song lookups over 150k songs
// take minutes on these disks), then the result goes back to the server.
import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { buildBrowse, SEEDS, PERSIAN_LETTERS } from "./song_browse.js";

export function loadSongs(db, { perSeedArtist = 400 } = {}) {
  const songs = new Map();
  const add = (r) => {
    if (songs.has(r.id)) return songs.get(r.id);
    const s = {
      id: r.id, title: r.title || "", artist: r.artist || "", year: r.year > 1900 ? r.year : null,
      plays: r.plays || 0, listeners: 0, createdAt: r.created_at || r.stored_at || 0, stored: r.status === "stored",
      fa: false, tags: new Map(), a: null, seeds: null,
    };
    songs.set(r.id, s);
    return s;
  };
  for (const r of db.prepare("SELECT video_id id, title, artist, year, plays, status, created_at, stored_at FROM songs WHERE status='stored'").iterate()) add(r);

  const byArtist = db.prepare("SELECT video_id FROM song_artists WHERE artist_id=?");
  const songRow = db.prepare("SELECT video_id id, title, artist, year, plays, status, created_at, stored_at FROM songs WHERE video_id=?");

  // Persian artists' songs (stored ones are already loaded).
  for (const { artist_id } of db.prepare("SELECT artist_id FROM persian_artists").all()) {
    for (const { video_id } of byArtist.all(artist_id)) songs.get(video_id) && (songs.get(video_id).fa = true);
  }

  // Known artists for small kinds: their songs even when not archived yet.
  const byName = db.prepare("SELECT id FROM artists WHERE name = ? COLLATE NOCASE");
  for (const [key, names] of Object.entries(SEEDS)) {
    for (const name of names) {
      for (const { id: artistId } of byName.all(name)) {
        let n = 0;
        for (const { video_id } of byArtist.all(artistId)) {
          let s = songs.get(video_id);
          if (!s) {
            if (n >= perSeedArtist) continue;
            const r = songRow.get(video_id);
            if (!r || r.status === "failed" || r.status === "unavailable") continue;
            s = add(r);
            n++;
          }
          (s.seeds ||= new Set()).add(key);
          if (key !== "religious" && key !== "kurdish" && key !== "azeri") s.fa = true;
        }
      }
    }
  }
  for (const s of songs.values()) if (!s.fa && PERSIAN_LETTERS.test(`${s.title} ${s.artist}`)) s.fa = true;

  // ~400k tag rows share a few thousand names: keep one copy of each.
  const names = new Map();
  const intern = (x) => {
    let v = names.get(x);
    if (v === undefined) names.set(x, (v = x));
    return v;
  };
  const setTag = (s, tag, w, src) => {
    const k = intern(String(tag || "").toLowerCase().trim());
    if (!k) return;
    const old = s.tags.get(k);
    if (!old || (old.src === "analysis" && src !== "analysis") || (old.src === src && w > old.w)) s.tags.set(k, { w, src: intern(src) });
  };
  for (const r of db.prepare("SELECT tag, video_id, weight, src FROM song_tags").iterate()) {
    const s = songs.get(r.video_id);
    if (s) setTag(s, r.tag, r.weight ?? 0.5, r.src || "lastfm");
  }

  // Artists' genre tags (Last.fm, MusicBrainz) for their songs without own tags.
  const artistTags = (rows, col) => {
    for (const r of rows) {
      let list;
      try {
        list = JSON.parse(r[col] || "[]");
      } catch {
        continue;
      }
      if (!Array.isArray(list) || !list.length) continue;
      const names = list.slice(0, 5).map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean);
      for (const { video_id } of byArtist.all(r.artist_id)) {
        const s = songs.get(video_id);
        if (!s) continue;
        names.forEach((t, i) => setTag(s, t, 0.7 - i * 0.08, "artist"));
      }
    }
  };
  artistTags(db.prepare("SELECT artist_id, tags_json FROM lastfm_artists WHERE tags_json IS NOT NULL AND tags_json<>'[]'").all(), "tags_json");
  artistTags(db.prepare("SELECT artist_id, genres_json FROM mb_artists WHERE genres_json IS NOT NULL AND genres_json<>'[]'").all(), "genres_json");

  for (const r of db.prepare("SELECT video_id, bpm, energy, danceability, acoustic, electronic, instrumental, valence, relaxed FROM song_analysis WHERE analyzed_at IS NOT NULL AND error IS NULL").iterate()) {
    const s = songs.get(r.video_id);
    if (s) s.a = r;
  }
  // Release year: the earliest one known (YouTube's is often a re-upload's).
  const earliest = (s, y) => {
    if (y > 1900 && y <= new Date().getUTCFullYear() + 1 && (!s.year || y < s.year)) s.year = y;
  };
  for (const r of db.prepare("SELECT video_id, year FROM discogs_releases WHERE year > 0").iterate()) {
    const s = songs.get(r.video_id);
    if (s) earliest(s, r.year);
  }
  for (const r of db.prepare("SELECT video_id, first_release, lb_listens FROM mb_recordings WHERE first_release IS NOT NULL OR lb_listens > 0").iterate()) {
    const s = songs.get(r.video_id);
    if (!s) continue;
    if (r.first_release) earliest(s, Number(String(r.first_release).slice(0, 4)));
    if (r.lb_listens) s.listeners = Math.max(s.listeners, r.lb_listens);
  }
  for (const r of db.prepare("SELECT video_id, listeners FROM lastfm_tracks WHERE listeners > 0").iterate()) {
    const s = songs.get(r.video_id);
    if (s) s.listeners = Math.max(s.listeners, r.listeners);
  }
  return [...songs.values()];
}

if (parentPort && workerData?.file) {
  const db = new DatabaseSync(workerData.file, { readOnly: true });
  try {
    const t = Date.now();
    const songs = loadSongs(db);
    const loadMs = Date.now() - t;
    const built = buildBrowse(songs);
    parentPort.postMessage({ ok: true, built, songs: songs.length, loadMs, buildMs: Date.now() - t - loadMs });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: e.message });
  } finally {
    db.close();
  }
}
