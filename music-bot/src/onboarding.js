// Artists for the new listener's "who do you listen to?" grid (Mini's
// Wanted Board): faces people know at once. Persian: the hand-picked seed
// artists (persian_artists why='seed'), biggest following first. World:
// artists with the most Last.fm listeners (YouTube's biggest channels are
// kids' songs and TV). Each carries a photo (read once from its YouTube
// Music page, kept in artist-faces.json) and up to 3 related artists of
// the same list, revealed when it's picked.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
const NO_PHOTO_AGAIN_MS = 7 * 24 * 3600_000;
const ARTIST_ID = /^UC[A-Za-z0-9_-]{22}$/;

export class ArtistFaces {
  constructor({ file, transport, gapMs = 1500, log = console, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    this.file = file;
    this.transport = transport;
    this.gapMs = gapMs;
    this.log = log;
    this.sleep = sleep;
    this.faces = {};
    this.busy = false;
    this.flying = new Map(); // id -> promise
    this.waiting = []; // artists to read, one entry each
    this.active = 0;
    try {
      if (file && existsSync(file)) this.faces = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      this.faces = {};
    }
  }

  get(id) {
    return this.faces[id]?.thumb || null;
  }

  #known(id) {
    const f = this.faces[id];
    return Boolean(f && (f.thumb || Date.now() - (f.at || 0) < NO_PHOTO_AGAIN_MS));
  }

  #save() {
    if (!this.file) return;
    clearTimeout(this.saving);
    this.saving = setTimeout(() => {
      try {
        writeFileSync(`${this.file}.tmp`, JSON.stringify(this.faces));
        renameSync(`${this.file}.tmp`, this.file);
      } catch (e) {
        this.log.warn?.(`[faces] not saved: ${e.message}`);
      }
    }, 5000);
    this.saving.unref?.();
  }

  #next(parallel) {
    while (this.active < parallel && this.waiting.length) {
      const { id, done } = this.waiting.shift();
      this.active++;
      Promise.resolve()
        .then(() => this.transport("browse", { browseId: id }))
        .then((j) => {
          this.faces[id] = { thumb: parseArtistPage(j).thumb || null, at: Date.now() };
          this.#save();
        })
        .catch((e) => this.log.warn?.(`[faces] ${id}: ${e.message}`))
        .finally(() => {
          this.active--;
          this.flying.delete(id);
          done();
          this.#next(parallel);
        });
    }
  }

  /**
   * Photos for a row of artists: { id: url }. Those not known yet are read
   * [parallel] at a time; the answer waits for them [waitMs] at most, the
   * rest are there on the next ask.
   */
  async want(ids, { waitMs = 3000, parallel = 4, maxWaiting = 200 } = {}) {
    const list = [...new Set(ids)].filter((id) => ARTIST_ID.test(id)).slice(0, 40);
    if (this.transport) {
      for (const id of list) {
        if (this.#known(id) || this.flying.has(id) || this.waiting.length >= maxWaiting) continue;
        this.flying.set(id, new Promise((done) => this.waiting.push({ id, done })));
      }
      this.#next(parallel);
      const mine = list.map((id) => this.flying.get(id)).filter(Boolean);
      if (mine.length) {
        let t;
        await Promise.race([Promise.all(mine), new Promise((r) => (t = setTimeout(r, waitMs)))]);
        clearTimeout(t);
      }
    }
    return Object.fromEntries(list.filter((id) => this.get(id)).map((id) => [id, this.get(id)]));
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
