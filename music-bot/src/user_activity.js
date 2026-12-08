// One listener's whole activity for the dashboard's user page
// (GET /admin/api/user?uid=, master token). Joins what the server knows:
//  - the server's own play log (catalog plays: every song started through
//    any server, with where it came from), the base of the timeline;
//  - the app's listening sync (users/<sync id>.jsonl, opt-in): one event per
//    listen when it ends, with the seconds heard and skip/complete, plus likes;
//  - an account's play history (play_history docs): start, heard, length,
//    finished, also for songs played offline.
// A sync or history play is matched to the server play of the same song that
// started closest to it (within 10 min); unmatched ones are added (offline
// plays). Heard time unknown (server log only): estimated as the time until
// the next play, capped by the song's length (est: 1).

const MATCH_MS = 10 * 60_000;
const CHUNK_MS = 90_000;
const SESSION_GAP_MS = 20 * 60_000;
const DEFAULT_LEN_S = 210;

/**
 * @param {object} o
 * @param {Array<{at:number,id:string,t?:string,a?:string,d?:number,ctx?:string,srv?:string,src?:string}>} o.serverPlays
 * @param {Array<{t:string,id:string,ti?:string,a?:string,s?:number,ctx?:string,ts:number}>} o.syncEvents
 * @param {Array<{id:string,t?:string,a?:string,at:number,s?:number,d?:number,f?:number,del?:number,imp?:number}>} o.history
 * @returns {{plays: object[], likes: object[], sessions: object[], totals: object}}
 */
export function mergeActivity({ serverPlays = [], syncEvents = [], history = [] }, now = Date.now()) {
  const plays = serverPlays
    .filter((p) => p && p.id && Number.isFinite(p.at))
    .map((p) => ({
      at: p.at, id: p.id, t: p.t || "", a: p.a || "", d: p.d ? Math.round(p.d) : null, h: null,
      f: 0, skip: 0, ctx: p.ctx || null, srv: p.srv || null, src: p.src || null, from: "server",
    }));
  plays.sort((x, y) => x.at - y.at);
  // The server logs every request for a song, and a player fetches one song
  // in several pieces (and again after a stall): requests for the same song
  // within [CHUNK_MS] of the last one are the same play.
  const lastOf = new Map();
  for (let i = 0; i < plays.length; i++) {
    const p = plays[i];
    const prev = lastOf.get(p.id);
    if (prev && p.at - prev.lastAt <= CHUNK_MS) {
      prev.lastAt = p.at;
      prev.requests++;
      if (p.srv && prev.srv !== p.srv && !prev.srv.includes(p.srv)) prev.srv += `, ${p.srv}`;
      plays.splice(i--, 1);
      continue;
    }
    p.lastAt = p.at;
    p.requests = 1;
    lastOf.set(p.id, p);
  }
  for (const p of plays) delete p.lastAt;
  const byId = new Map();
  for (const p of plays) {
    if (!byId.has(p.id)) byId.set(p.id, []);
    byId.get(p.id).push(p);
  }
  const used = new Set();
  const match = (id, start) => {
    let best = null;
    for (const p of byId.get(id) || []) {
      const gap = Math.abs(p.at - start);
      if (gap <= MATCH_MS && !used.has(p) && (!best || gap < Math.abs(best.at - start))) best = p;
    }
    if (best) used.add(best);
    return best;
  };
  const addOrMerge = (e, from) => {
    let p = match(e.id, e.at);
    if (!p) {
      p = { at: e.at, id: e.id, t: "", a: "", d: null, h: null, f: 0, skip: 0, ctx: e.ctx || null, srv: null, src: null, from, requests: 0 };
      plays.push(p);
      if (!byId.has(e.id)) byId.set(e.id, []);
      byId.get(e.id).push(p);
      used.add(p);
    }
    if (!p.t && e.t) p.t = e.t;
    if (!p.a && e.a) p.a = e.a;
    if (e.d && !p.d) p.d = Math.round(e.d);
    if (Number.isFinite(e.s)) p.h = Math.max(p.h || 0, Math.round(e.s));
    if (e.f) p.f = 1;
    if (e.skip) p.skip = 1;
    if (!p.ctx && e.ctx) p.ctx = e.ctx;
  };

  const likes = [];
  for (const e of syncEvents) {
    if (!e || !e.id || !Number.isFinite(e.ts)) continue;
    if (e.t === "like" || e.t === "dislike") {
      likes.push({ at: e.ts, id: e.id, t: e.ti || "", a: e.a || "", v: e.t === "like" ? 1 : -1 });
      continue;
    }
    if (e.t !== "play" && e.t !== "skip" && e.t !== "complete") continue;
    const s = Number.isFinite(e.s) ? e.s : 0;
    addOrMerge({ id: e.id, at: e.ts - s * 1000, s, t: e.ti, a: e.a, ctx: e.ctx, f: e.t === "complete", skip: e.t === "skip" }, "sync");
  }
  const removed = new Set(history.filter((e) => e?.del).map((e) => `${e.id}@${e.at}`));
  for (const e of history) {
    if (!e || e.del || e.imp || !e.id || !Number.isFinite(e.at) || removed.has(`${e.id}@${e.at}`)) continue;
    addOrMerge({ id: e.id, at: e.at, s: e.s, d: e.d, t: e.t, a: e.a, f: e.f }, "history");
  }

  plays.sort((x, y) => x.at - y.at);
  for (let i = 0; i < plays.length; i++) {
    const p = plays[i];
    if (p.h != null) continue;
    const len = p.d || DEFAULT_LEN_S;
    const next = plays[i + 1];
    const gap = next ? (next.at - p.at) / 1000 : Math.min(len, (now - p.at) / 1000);
    p.h = Math.max(0, Math.round(Math.min(len, gap)));
    p.est = 1;
  }

  const sessions = [];
  let cur = null;
  for (const p of plays) {
    const end = p.at + p.h * 1000;
    if (cur && p.at - cur.end <= SESSION_GAP_MS) {
      cur.end = Math.max(cur.end, end);
      cur.n++;
      cur.sec += p.h;
    } else {
      cur = { start: p.at, end, n: 1, sec: p.h };
      sessions.push(cur);
    }
  }

  const finished = plays.filter((p) => p.f).length;
  const totals = {
    plays: plays.length,
    seconds: plays.reduce((n, p) => n + p.h, 0),
    estimatedSeconds: plays.filter((p) => p.est).reduce((n, p) => n + p.h, 0),
    skips: plays.filter((p) => p.skip).length,
    finished,
    songs: new Set(plays.map((p) => p.id)).size,
    artists: new Set(plays.map((p) => p.a).filter(Boolean)).size,
    likes: likes.filter((l) => l.v > 0).length,
    dislikes: likes.filter((l) => l.v < 0).length,
    first: plays[0]?.at ?? null,
    last: plays.at(-1)?.at ?? null,
    sessions: sessions.length,
  };
  likes.sort((x, y) => x.at - y.at);
  return { plays, likes, sessions, totals };
}
