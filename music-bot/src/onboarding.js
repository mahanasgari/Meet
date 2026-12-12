// Artists for the new listener's "who do you listen to?" grid (Mini's
// Wanted Board): faces people know at once. Persian: the hand-picked seed
// artists (persian_artists why='seed'), biggest following first. World:
// artists with the most Last.fm listeners (YouTube's biggest channels are
// kids' songs and TV). Each carries a photo (read once from its YouTube
// Music page, kept in artist-faces.json) and up to 3 related artists of
// the same list, revealed when it's picked.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArtistPage } from "./artist_crawl.js";

const NOT_ARTIST = /vevo|\btv\b|kids|nursery|cocomelon|pinkfong|series|records|music group|official channel/i;

/** [{ id, name, subs }] for [kind] "fa" or "world", one per name. */
export function boardArtists(db, kind, limit = 60) {
  const rows =
    kind === "fa"
      ? db
          .prepare(
            `SELECT a.id, a.name, a.subscribers subs FROM persian_artists pa
             JOIN artists a ON a.id = pa.artist_id
             WHERE pa.why = 'seed' AND a.name IS NOT NULL
             ORDER BY a.subscribers DESC`,
          )
          .all()
      : db
          .prepare(
            `SELECT a.id, a.name, l.listeners subs FROM lastfm_artists l
             JOIN artists a ON a.id = l.artist_id
             WHERE l.listeners > 0 AND a.name IS NOT NULL
               AND a.id NOT IN (SELECT artist_id FROM persian_artists)
             ORDER BY l.listeners DESC LIMIT ?`,
          )
          .all(limit * 3);
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const key = String(r.name).toLowerCase().trim();
    if (!key || seen.has(key) || NOT_ARTIST.test(r.name)) continue;
    seen.add(key);
    out.push({ id: r.id, name: r.name, subs: r.subs || 0 });
    if (out.length >= limit) break;
  }
  return out;
}

/** Related artists inside [list]: { id: [ids] }, at most [n] each. */
export function relatedWithin(db, list, n = 3) {
  const ids = new Set(list.map((a) => a.id));
  const q = db.prepare("SELECT related_id FROM artist_related WHERE artist_id = ? ORDER BY rank");
  const out = {};
  for (const a of list) {
    const rel = [];
    for (const { related_id } of q.all(a.id)) {
      if (ids.has(related_id) && related_id !== a.id && !rel.includes(related_id)) rel.push(related_id);
      if (rel.length >= n) break;
    }
    if (rel.length) out[a.id] = rel;
  }
  return out;
}

/** Artist photos, read from YouTube Music once and kept on disk. */
export class ArtistFaces {
  constructor({ file, transport, gapMs = 1500, log = console, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    this.file = file;
    this.transport = transport;
    this.gapMs = gapMs;
    this.log = log;
    this.sleep = sleep;
    this.faces = {};
    this.busy = false;
    try {
      if (file && existsSync(file)) this.faces = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      this.faces = {};
    }
  }

  get(id) {
    return this.faces[id]?.thumb || null;
  }

  /** Reads the photos still missing (one page at a time); true if any new. */
  async fill(ids) {
    if (this.busy || !this.transport) return false;
    this.busy = true;
    let added = 0;
    try {
      for (const id of ids) {
        if (this.faces[id]) continue;
        try {
          const page = parseArtistPage(await this.transport("browse", { browseId: id }));
          this.faces[id] = { thumb: page.thumb || null, at: Date.now() };
          if (page.thumb) added++;
        } catch (e) {
          this.log.warn?.(`[faces] ${id}: ${e.message}`);
        }
        await this.sleep(this.gapMs);
      }
      if (added && this.file) writeFileSync(this.file, JSON.stringify(this.faces));
    } finally {
      this.busy = false;
    }
    return added > 0;
  }
}

/** The board for [kind]: artists with photos first, and related ids. */
export function boardItems(db, faces, kind, limit = 48) {
  const list = boardArtists(db, kind, limit + 12);
  const related = relatedWithin(db, list);
  const items = list
    .map((a) => ({ id: a.id, name: a.name, thumb: faces.get(a.id), related: related[a.id] || [] }))
    .sort((a, b) => (b.thumb ? 1 : 0) - (a.thumb ? 1 : 0));
  return { items: items.slice(0, limit), missing: list.filter((a) => !faces.faces[a.id]).map((a) => a.id) };
}
