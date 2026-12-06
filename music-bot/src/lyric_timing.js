// Lyric timing fixes sent by listeners (home catalog, table lyric_timing).
//
// A listener shifts a song's lyrics or taps along line by line, and sends
// the fixed lyrics. The fix is theirs at once (GET /lyrics/song returns it to
// them); for everyone it waits on the dashboard, where it is accepted or
// rejected. When AUTO_USERS different listeners send the same fix (shifts
// within 150 ms, or every line within 300 ms), it is accepted on its own with
// the middle value of each line.
import { cleanLyrics, lyricsSig } from "./catalog.js";

export const AUTO_USERS = 3;
export const PER_USER_DAY = 30;
const SHIFT_TOL_MS = 150;
const LINE_TOL_MS = 300;
const AGREE_SHARE = 0.95;
const DAY = 864e5;

const parse = (s, d = null) => {
  try {
    return s == null ? d : JSON.parse(s);
  } catch {
    return d;
  }
};
const times = (body) => body.lines.map((l) => (Number.isFinite(l.t) ? l.t : null));
const isGap = (l) => !String(l.x ?? "").trim();

/** Two fixes of the same lyrics agree on (almost) every sung line. */
export function agree(a, b, tol) {
  if (a.lines.length !== b.lines.length) return false;
  let n = 0, ok = 0;
  for (let i = 0; i < a.lines.length; i++) {
    if (isGap(a.lines[i])) continue;
    n++;
    if (Math.abs((a.lines[i].t ?? 0) - (b.lines[i].t ?? 0)) <= tol) ok++;
  }
  return n > 0 && ok / n >= AGREE_SHARE;
}

/** Each line at the middle time of [bodies]; words move with their line. */
export function medianBody(bodies) {
  const base = bodies[0];
  const lines = base.lines.map((l, i) => {
    const ts = bodies.map((b) => b.lines[i]?.t).filter(Number.isFinite).sort((x, y) => x - y);
    const t = ts.length ? ts[(ts.length - 1) >> 1] : l.t;
    const d = t - (l.t ?? t);
    return { ...l, t, ...(Array.isArray(l.w) ? { w: l.w.map((w) => ({ ...w, s: w.s + d, e: w.e + d })) } : {}) };
  });
  return { ...base, lines };
}

export class LyricTiming {
  constructor(catalog) {
    this.c = catalog;
    this.db = catalog.db;
  }

  #row(r, { body = false } = {}) {
    const out = {
      id: r.id, videoId: r.video_id, uid: r.uid, who: r.who, title: r.title, artist: r.artist, kind: r.kind,
      shiftMs: r.shift_ms, status: r.status, by: r.decided_by, createdAt: r.created_at, decidedAt: r.decided_at,
    };
    if (body) out.lyrics = parse(r.body);
    return out;
  }

  /**
   * A listener's fix: { videoId, uid, who, title, artist, kind: shift|lines,
   * shiftMs, lyrics }. Throws Error(code): bad_lyrics, not_timed, too_many,
   * no_change. Returns { id, status } ("pending" or "approved" when it made
   * the agreeing set big enough).
   */
  submit({ videoId, uid, who = null, title = null, artist = null, kind, shiftMs = null, lyrics }, now = Date.now()) {
    const text = cleanLyrics(lyrics);
    if (!text) throw new Error("bad_lyrics");
    const body = JSON.parse(text);
    if (body.sync === "none" || !body.lines.every((l) => isGap(l) || Number.isFinite(l.t))) throw new Error("not_timed");
    const k = kind === "shift" ? "shift" : "lines";
    const sig = lyricsSig(text);
    const recent = this.db.prepare("SELECT COUNT(*) n FROM lyric_timing WHERE uid=? AND created_at>?").get(uid, now - DAY).n;
    if (recent >= PER_USER_DAY) throw new Error("too_many");
    const shared = this.c.lyricsGet(videoId);
    if (shared?.lyrics && JSON.stringify(times(shared.lyrics)) === JSON.stringify(times(body)) && lyricsSig(JSON.stringify(shared.lyrics)) === sig) {
      throw new Error("no_change");
    }
    const shift = k === "shift" && Number.isFinite(shiftMs) ? Math.max(-60000, Math.min(60000, Math.round(shiftMs))) : null;
    const clip = (s, n) => (typeof s === "string" ? s.trim().slice(0, n) || null : null);
    // One open request per listener and song: a new one replaces it.
    const open = this.db.prepare("SELECT id FROM lyric_timing WHERE video_id=? AND uid=? AND status='pending'").get(videoId, uid);
    let id;
    if (open) {
      this.db.prepare(`UPDATE lyric_timing SET sig=?, kind=?, shift_ms=?, body=?, who=?, title=?, artist=?, created_at=? WHERE id=?`)
        .run(sig, k, shift, text, clip(who, 60), clip(title, 200), clip(artist, 200), now, open.id);
      id = open.id;
    } else {
      id = Number(this.db.prepare(`INSERT INTO lyric_timing(video_id, uid, who, title, artist, sig, kind, shift_ms, body, status, created_at)
        VALUES(?,?,?,?,?,?,?,?,?, 'pending', ?)`)
        .run(videoId, uid, clip(who, 60), clip(title, 200), clip(artist, 200), sig, k, shift, text, now).lastInsertRowid);
    }
    return { id, status: this.#autoApprove(id, now) ? "approved" : "pending" };
  }

  /** Enough different listeners sent the same fix as request [id]: accept them all. */
  #autoApprove(id, now) {
    const me = this.db.prepare("SELECT * FROM lyric_timing WHERE id=?").get(id);
    const mine = JSON.parse(me.body);
    const others = this.db.prepare(`SELECT * FROM lyric_timing WHERE video_id=? AND sig=? AND status='pending' AND uid<>?
      ORDER BY created_at DESC`).all(me.video_id, me.sig, me.uid);
    const group = [me];
    const uids = new Set([me.uid]);
    for (const o of others) {
      if (uids.has(o.uid)) continue;
      const tol = me.kind === "shift" && o.kind === "shift" ? SHIFT_TOL_MS : LINE_TOL_MS;
      if (agree(mine, JSON.parse(o.body), tol)) {
        group.push(o);
        uids.add(o.uid);
      }
    }
    if (uids.size < AUTO_USERS) return false;
    this.#apply(group, medianBody(group.map((g) => JSON.parse(g.body))), "auto", now);
    return true;
  }

  /** Makes [body] the song's shared lyrics and marks [rows] accepted. */
  #apply(rows, body, by, now) {
    const videoId = rows[0].video_id;
    const before = this.c.lyricsGet(videoId)?.lyrics ?? null;
    const stored = this.c.lyricsPut(videoId, body, { picked: true }, now);
    if (!stored) throw new Error("rejected_lyrics");
    this.db.prepare("UPDATE lyrics SET timing_at=?, timing_req=? WHERE video_id=?").run(now, rows[0].id, videoId);
    const mark = this.db.prepare("UPDATE lyric_timing SET status='approved', decided_by=?, decided_at=?, before=? WHERE id=?");
    for (const r of rows) mark.run(by, now, before ? JSON.stringify(before) : null, r.id);
  }

  /** Dashboard: accept request [id] as it is. */
  approve(id, now = Date.now()) {
    const r = this.db.prepare("SELECT * FROM lyric_timing WHERE id=?").get(id);
    if (!r) throw new Error("not_found");
    this.#apply([r], JSON.parse(r.body), "admin", now);
    return true;
  }

  /** Dashboard: turn request [id] down (its sender keeps their own copy). */
  reject(id, now = Date.now()) {
    return this.db.prepare("UPDATE lyric_timing SET status='rejected', decided_by='admin', decided_at=? WHERE id=? AND status='pending'")
      .run(now, id).changes > 0;
  }

  /**
   * Dashboard: undo an accepted fix — the song goes back to the lyrics it had
   * before (when kept) or none; the request is marked rejected.
   */
  undo(id, now = Date.now()) {
    const r = this.db.prepare("SELECT * FROM lyric_timing WHERE id=? AND status='approved'").get(id);
    if (!r) return false;
    const prev = this.db.prepare("SELECT body FROM lyric_timing WHERE video_id=? AND status='approved' AND id<>? AND sig=? ORDER BY decided_at DESC LIMIT 1")
      .get(r.video_id, id, r.sig);
    if (prev) this.c.lyricsPut(r.video_id, JSON.parse(prev.body), { picked: true }, now);
    else if (r.before) this.c.lyricsPut(r.video_id, JSON.parse(r.before), { picked: true }, now);
    this.db.prepare("UPDATE lyrics SET timing_at=? WHERE video_id=?").run(now, r.video_id);
    this.db.prepare("UPDATE lyric_timing SET status='rejected', decided_by='admin', decided_at=? WHERE id=?").run(now, id);
    return true;
  }

  /** Dashboard list ([status]: pending / approved / rejected / all), newest first, with the current shared lyrics. */
  list({ status = "pending", limit = 100 } = {}) {
    const rows = status === "all"
      ? this.db.prepare("SELECT * FROM lyric_timing ORDER BY created_at DESC LIMIT ?").all(limit)
      : this.db.prepare("SELECT * FROM lyric_timing WHERE status=? ORDER BY COALESCE(decided_at, created_at) DESC LIMIT ?").all(status, limit);
    const agreeing = this.db.prepare("SELECT COUNT(DISTINCT uid) n FROM lyric_timing WHERE video_id=? AND sig=? AND status='pending'");
    return rows.map((r) => {
      const out = this.#row(r, { body: true });
      const shared = this.c.lyricsGet(r.video_id);
      out.shared = shared?.lyrics || null;
      out.sameWords = shared?.lyrics ? lyricsSig(JSON.stringify(shared.lyrics)) === r.sig : false;
      out.pendingUsers = agreeing.get(r.video_id, r.sig).n;
      return out;
    });
  }

  counts() {
    return Object.fromEntries(this.db.prepare("SELECT status, COUNT(*) n FROM lyric_timing GROUP BY status").all().map((r) => [r.status, r.n]));
  }

  /**
   * [uid]'s own fix of the song, when newer than the shared timing (pending,
   * or rejected: they keep it): { lyrics, status } or null.
   */
  mine(videoId, uid) {
    if (!uid) return null;
    const r = this.db.prepare(`SELECT * FROM lyric_timing WHERE video_id=? AND uid=? AND status IN ('pending','rejected')
      ORDER BY created_at DESC LIMIT 1`).get(videoId, uid);
    if (!r) return null;
    const sharedAt = this.db.prepare("SELECT timing_at FROM lyrics WHERE video_id=?").get(videoId)?.timing_at ?? 0;
    if (sharedAt > r.created_at) return null;
    return { lyrics: parse(r.body), status: r.status };
  }
}
