// "Friends listening now" and room invites between friends (home only, in
// memory: nothing is written down, and a restart forgets it).
//
// The apps already say what they play on /connect/poll for the account's own
// devices. That is shown to friends only when the app adds friends: true (its
// "Friends can see what I play" switch); apps without the switch never do.
// Only songs everyone can open: uploads and files on a device stay private.
import { RateLimiter } from "./invites.js";

const SONG = /^yt_[A-Za-z0-9_-]{11}$/;
/** A paused or closed app may not say so: a song is over some time after its end. */
const AFTER_END_MS = 60_000;
const UNKNOWN_LENGTH_MS = 10 * 60_000;
const INVITE_MS = 10 * 60_000;
const MAX_DEVICES = 30;

export class FriendsNow {
  /** [hosts](room, uid): that open room was made by [uid], who is in it. */
  constructor({ now = Date.now, hosts = () => false } = {}) {
    Object.assign(this, { now, hosts });
    /** uid -> Map<device, { track, positionMs, durationMs, room, at, begun }> */
    this.playing = new Map();
    /** uid -> invites not picked up yet */
    this.waiting = new Map();
    /** uid -> Map<room, { by, at }> they were asked into and haven't answered */
    this.asked = new Map();
    this.inviting = new RateLimiter(30, 3_600_000);
    this.sameFriend = new RateLimiter(1, 30_000);
  }

  /**
   * [device] of [uid] checked in. [state]: as connect.js keeps it, [share]:
   * friends may see it, [room]: the Listen Together room it is in, [sid]:
   * the sign-in it came with, when known. [begunAgoMs]: how long ago the app
   * began this song, which need not be at its start; an older app says
   * nothing, then it began as long ago as its position says.
   */
  report(uid, device, { state, share, room, sid, begunAgoMs } = {}) {
    const mine = this.playing.get(uid);
    if (share !== true || !state?.playing || !SONG.test(state.track?.id || "")) {
      mine?.delete(device);
      if (mine && !mine.size) this.playing.delete(uid);
      return;
    }
    const { id, title, artist, art } = state.track;
    const entry = {
      track: { id, title, artist, art },
      positionMs: state.positionMs,
      durationMs: state.durationMs,
      room: typeof room === "string" && room.length <= 40 ? room : null,
      sid: sid || null,
      at: this.now(),
      begun: this.now() - (Number.isFinite(begunAgoMs) && begunAgoMs >= 0 ? begunAgoMs : state.positionMs || 0),
    };
    if (mine) {
      mine.delete(device);
      mine.set(device, entry);
      if (mine.size > MAX_DEVICES) mine.delete(mine.keys().next().value);
    } else this.playing.set(uid, new Map([[device, entry]]));
  }

  /** What [uid] plays now, as a friend sees it, or null. Songs that began before [since] are left out. */
  of(uid, since = 0) {
    const mine = this.playing.get(uid);
    if (!mine) return null;
    const now = this.now();
    let last = null;
    for (const [device, e] of mine) {
      const left = e.durationMs > 0 ? e.durationMs - e.positionMs + AFTER_END_MS : UNKNOWN_LENGTH_MS;
      if (now - e.at > left) mine.delete(device);
      else if (e.begun >= since && (!last || e.at > last.at)) last = e;
    }
    if (!mine.size) this.playing.delete(uid);
    if (!last) return null;
    const at = last.positionMs + now - last.at;
    return {
      track: last.track,
      positionMs: last.durationMs > 0 ? Math.min(at, last.durationMs) : at,
      durationMs: last.durationMs,
      // Only their own room: another host's isn't theirs to give away.
      room: last.room && this.hosts(last.room, uid) ? last.room : null,
    };
  }

  /** Keeps [invite] for [to]. Throws too_many. */
  invite(from, to, invite) {
    const now = this.now();
    // The same friend twice in a moment (a double tap) is one invite.
    if (!this.sameFriend.hit(`${from}>${to}`, now)) return false;
    if (!this.inviting.hit(from, now)) throw new Error("too_many");
    const list = (this.waiting.get(to) || []).filter((i) => now - i.at < INVITE_MS && i.by !== from);
    list.push({ ...invite, by: from, at: now });
    this.waiting.set(to, list.slice(-5));
    if (invite.room) {
      const rooms = this.asked.get(to) || new Map();
      rooms.delete(invite.room);
      rooms.set(invite.room, { by: from, at: now });
      if (rooms.size > 20) rooms.delete(rooms.keys().next().value);
      this.asked.set(to, rooms);
    }
    return true;
  }

  /** [uid] answered the invite into [room], or joined it. False when none was open. */
  answered(uid, room) {
    const rooms = this.asked.get(uid);
    if (!rooms?.delete(room)) return false;
    if (!rooms.size) this.asked.delete(uid);
    const list = this.waiting.get(uid)?.filter((i) => i.room !== room);
    if (list) this.waiting.set(uid, list);
    return true;
  }

  /** The rooms [uid] can still answer: [{ room, by, at, until }], whether an app picked them up or not. */
  invitesOf(uid) {
    const now = this.now();
    return [...(this.asked.get(uid) || [])].filter(([, i]) => now - i.at < INVITE_MS).map(([room, i]) => ({ room, ...i, until: i.at + INVITE_MS }));
  }

  /** Who was asked into [room] and hasn't answered. */
  askedInto(room) {
    return [...this.asked].filter(([, rooms]) => rooms.has(room)).map(([uid]) => uid);
  }

  /** The invites waiting for [uid]; each is handed out once. */
  take(uid) {
    const list = this.waiting.get(uid);
    if (!list) return [];
    this.waiting.delete(uid);
    return list.filter((i) => this.now() - i.at < INVITE_MS).map(({ by, at, ...i }) => i);
  }

  /** The sign-ins [gone](sid) names have ended: what they played isn't shown any more. */
  signedOut(uid, gone = () => true) {
    const mine = this.playing.get(uid);
    if (!mine) return;
    for (const [device, e] of mine) if (gone(e.sid)) mine.delete(device);
    if (!mine.size) this.playing.delete(uid);
  }

  removeAll(uid) {
    this.playing.delete(uid);
    this.waiting.delete(uid);
    this.asked.delete(uid);
  }
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The page a room link opens without the app; [room] null: it has ended. */
export function renderRoomPage(room, { code }) {
  const c = esc(code);
  const title = room ? "Listen together on MiniPlayer" : "This room has ended";
  const song = room?.song ? `${room.song.title}${room.song.artist ? ` · ${room.song.artist}` : ""}` : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${title}</title>
<meta property="og:title" content="${title}">
<meta property="og:description" content="${room ? "Open the link in the app to join the room" : "Ask your friend to start a new one."}">
<meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><meta name="theme-color" content="#0b0b0d">
<link rel="icon" href="/favicon.png">
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0b0d; color: #f4f4f6;
    font: 16px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Vazirmatn, Tahoma, sans-serif; text-align: center; }
  main { padding: 24px; max-width: 360px; }
  h1 { margin: 0 0 6px; font-size: 24px; line-height: 1.25; }
  p { margin: 0; color: #a0a0a8; unicode-bidi: plaintext; overflow-wrap: anywhere; }
  a.open { display: inline-block; margin: 26px 0 18px; padding: 13px 28px; border-radius: 999px; background: #ff2d55;
    color: #fff; text-decoration: none; font-weight: 600; }
  code { color: #f4f4f6; font-size: 18px; letter-spacing: 1px; user-select: all; }
  p + p { margin-top: 14px; }
  p a { color: #ff5c7c; }
</style></head>
<body><main>
<h1>${title}</h1>
${room ? `${song ? `<p>Playing now: ${esc(song)}</p>` : ""}
<a class="open" id="open" href="miniplayer://j/${c}">Join the room</a>
<p>Or open Together in MiniPlayer and type this code:</p><p><code>${c}</code></p>
<p><a href="/app/">Get MiniPlayer</a></p>
<script>
  if (/Android/i.test(navigator.userAgent)) {
    document.getElementById('open').href = 'intent://j/${c}#Intent;scheme=miniplayer;package=com.miniplayer.mini_player;end';
  } else if (/iPhone|iPad/i.test(navigator.userAgent)) {
    document.getElementById('open').href = '/?j=${c}'; // no app there: the web app reads the code
  }
</script>` : "<p>Ask your friend to start a new one.</p>"}
</main></body></html>`;
}
