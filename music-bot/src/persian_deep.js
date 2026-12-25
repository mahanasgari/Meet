// Persian artists read in full (home only). The artist crawl reads a page
// and the first page of "Songs → See all" (up to ~100), and no albums: a
// prolific artist's older songs and album tracks never reached the archive.
// For each Persian artist (persian.js), most subscribed first, this reads
// the page, every page of the song list and every album and single on it,
// saves the songs to the artist and queues the new ones with the Persian
// boost (after what listeners asked for, before everything else). One
// request every few seconds; each artist again after a month (new releases).
import { parseArtistPage, parseSongList, crawlWeight } from "./artist_crawl.js";
import { persianWeight } from "./persian.js";

const MAX_SONG_S = 15 * 60; // not concerts, mixes or full albums
const MAX_PAGES = 40; // song list pages (~100 each)
const MAX_ALBUMS = 60;

/** First continuation token in an InnerTube answer, if any. */
export function findContinuation(node) {
  if (!node || typeof node !== "object") return null;
  if (node.nextContinuationData?.continuation) return node.nextContinuationData.continuation;
  if (node.continuationCommand?.token) return node.continuationCommand.token;
  for (const v of Object.values(node)) {
    const t = findContinuation(v);
    if (t) return t;
  }
  return null;
}

export class PersianDeepCrawler {
  /**
   * [transport](path, body): YouTube Music InnerTube. [gapMs]: between
   * requests. [redoMs]: read an artist again after this long.
   */
  constructor({ catalog, transport, log = console, now = () => Date.now(), gapMs = 4000, redoMs = 30 * 86400_000, sleep }) {
    this.catalog = catalog;
    this.transport = transport;
    this.log = log;
    this.now = now;
    this.gapMs = gapMs;
    this.redoMs = redoMs;
    this.sleep = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms).unref?.()));
    this.running = false;
    this.pauseUntil = 0;
    this.done = 0;
  }

  async #browse(body) {
    await this.sleep(this.gapMs);
    return this.transport("browse", body);
  }

  /** Reads one artist in full: {songs, albums, queued}. */
  async read(id) {
    const page = parseArtistPage(await this.#browse({ browseId: id }));
    const songs = new Map();
    const add = (list, album = null) => {
      for (const s of list) {
        if (!s?.videoId || songs.has(s.videoId)) continue;
        songs.set(s.videoId, album && !s.album ? { ...s, album } : s);
      }
    };
    add(page.songs);
    if (page.songsPlaylist) {
      let json = await this.#browse({ browseId: page.songsPlaylist });
      add(parseSongList(json));
      let token = findContinuation(json);
      for (let pages = 1; token && pages < MAX_PAGES; pages++) {
        json = await this.#browse({ continuation: token });
        const before = songs.size;
        add(parseSongList(json));
        const next = findContinuation(json);
        if (songs.size === before || next === token) break; // nothing new: the end
        token = next;
      }
    }
    let albums = 0;
    for (const al of page.albums.slice(0, MAX_ALBUMS)) {
      try {
        add(parseSongList(await this.#browse({ browseId: al.id })), { id: al.id, name: al.title });
        albums++;
      } catch (e) {
        if (/HTTP (429|403)/.test(String(e?.message))) throw e;
      }
    }
    const list = [...songs.values()];
    this.catalog.saveArtistPage(id, { ...page, songs: list }, this.now());
    const keep = list.filter((s) => !(s.durationS > MAX_SONG_S));
    const queued = this.catalog.enqueue(
      keep.map((s) => s.videoId),
      "crawl",
      this.now(),
      new Map(keep.map((s, i) => [s.videoId, persianWeight(id) + crawlWeight(page.subscribers, i)])),
    );
    return { songs: list.length, albums, queued };
  }

  /** The next due artist; false when none is due or it's resting. */
  async step() {
    if (this.running || this.now() < this.pauseUntil) return false;
    // Failed reads are tried again after a day.
    const id = this.catalog.persianDeepNext(this.now() - this.redoMs, this.now() - 86400_000);
    if (!id) return false;
    this.running = true;
    try {
      const r = await this.read(id);
      this.catalog.markPersianDeep(id, { songs: r.songs, albums: r.albums }, this.now());
      if (++this.done % 25 === 0) {
        const st = this.catalog.persianDeepStats();
        this.log.log(`[persian] read in full: ${st.read} of ${st.artists} artists, ${st.songs} songs (last: ${r.songs} songs, ${r.albums} albums, ${r.queued} new to archive)`);
      }
      return true;
    } catch (e) {
      const msg = String(e?.message || e);
      if (/HTTP (429|403)/.test(msg)) {
        this.pauseUntil = this.now() + 30 * 60_000;
        this.log.error(`[persian] YouTube Music pushed back (${msg.slice(0, 80)}); resting 30 min`);
      } else {
        this.catalog.markPersianDeep(id, { ok: false, error: msg }, this.now());
        this.log.error(`[persian] ${id}: ${msg.slice(0, 120)}`);
      }
      return false;
    } finally {
      this.running = false;
    }
  }
}
