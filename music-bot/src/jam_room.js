// What people in a Listen Together room may do with its queue: who added a
// song, votes for the next one, and the host's switch "only I control the
// music". Pure functions on the room (index.js holds the rooms and routes).
import { SEAT_HOLD_MS } from "./jam_seats.js";

const TAG = /^[a-z0-9]{6,24}$/;

/** A queued song as sent out: who voted is told by device tag, accounts never. */
export function publicTrack({ uid, voters, n, ...track }) {
  const votes = Object.values(voters || {});
  return votes.length ? { ...track, votes } : track;
}

/**
 * The room's songs as [uid] sees them, one by one: with who added it by the
 * same id as in talk()'s people ([byId], not for somebody [apart] from them),
 * and [mine] on their own.
 */
export function trackFor(session, uid, { apart = () => false } = {}) {
  const ids = new Map();
  const idOf = (by) => {
    if (!ids.has(by)) ids.set(by, uid && by !== uid && apart(uid, by) ? null : placeId(session, by));
    return ids.get(by);
  };
  return (track) => {
    const byId = track.uid ? idOf(track.uid) : null;
    return { ...publicTrack(track), ...(byId ? { byId } : {}), ...(uid && track.uid === uid ? { mine: true } : {}) };
  };
}

/** [track] as added by account [uid], named [by] in the room. */
export function stamp(session, track, { uid, by }) {
  session.added = (session.added || 0) + 1;
  return { ...track, n: session.added, ...(by && by !== "Guest" ? { by } : {}), ...(uid ? { uid } : {}) };
}

/** [uid] is here, named [name] (one account may be here on two devices). */
export function seen(session, uid, name, now = Date.now()) {
  const all = (session.seen ||= new Map());
  all.set(`${uid}\n${name}`, { uid, name, at: now });
  if (all.size > MAX_SEEN) for (const [key, p] of all) if (now - p.at >= HERE_MS || all.size > MAX_SEEN) all.delete(key);
  if (uid && session.seats && Object.hasOwn(session.seats, uid)) session.seats[uid].name = name;
}

const HERE_MS = 12_000;
const MAX_SEEN = 200;
const placeId = (session, who) => {
  const seat = session.seats && Object.hasOwn(session.seats, who) ? session.seats[who] : null;
  if (seat) return (seat.id ||= `g${(session.guestNo = (session.guestNo || 0) + 1)}`); // as in guestsOf
  if (who === session.host) return "host";
  const others = (session.others ||= {});
  return (others[who] ||= `n${Object.keys(others).length + 1}`);
};
const REACTION_MS = 15_000;

/**
 * The chat, the reactions and the names here, as [uid] sees them: without
 * those of people [apart](uid, other) says they don't meet.
 */
export function talk(session, uid, { apart = () => false, now = Date.now() } = {}) {
  const known = new Map();
  const hidden = (other) => {
    if (!uid || !other || other === uid) return false;
    if (!known.has(other)) known.set(other, apart(uid, other));
    return known.get(other);
  };
  const here = [...(session.seen || new Map()).values()].filter((p) => now - p.at < HERE_MS && !hidden(p.uid));
  const shown = (list) => (list || []).filter((x) => !hidden(x.uid)).map(({ uid: _, ...x }) => x);
  return {
    messages: shown(session.messages),
    // Recent reactions only; clients float each one once.
    reactions: shown((session.reactions || []).filter((r) => now - r.ts < REACTION_MS)),
    listeners: [...new Set(here.map((p) => p.name))],
    // The same by person (names repeat: many are just "Guest"). The id is a
    // place in this room, never the account.
    people: [...new Map(here.map((p) => [p.uid || p.name, p])).values()].map((p) => ({
      id: placeId(session, p.uid || p.name),
      name: p.name,
      ...(uid && p.uid === uid ? { me: true } : {}),
      ...(p.uid && p.uid === session.host ? { host: true } : {}),
    })),
  };
}

/**
 * Where the song meant by { index, id } is now: votes move songs, so a tap on
 * an older list goes by the song. -1 when it is gone. Apps without votes send
 * only the index.
 */
export function locate(session, { index, id }) {
  const i = Number(index);
  const ok = Number.isInteger(i) && i >= 0 && i < session.queue.length;
  if (typeof id !== "string" || !id) return ok ? i : -1;
  if (ok && session.queue[i].id === id) return i;
  const later = session.queue.findIndex((t, k) => k > session.index && t.id === id);
  return later >= 0 ? later : session.queue.findIndex((t) => t.id === id);
}

/**
 * [uid]'s vote for a song still to come (one per account; [on] false takes it
 * back), then the most wanted come first and the rest stay as they were added.
 * False when the song isn't waiting.
 */
export function vote(session, uid, { index, id, on, from }) {
  const i = locate(session, { index, id });
  if (!uid || i <= session.index) return false;
  const voters = (session.queue[i].voters ||= {});
  if (on === false) delete voters[uid];
  else voters[uid] = TAG.test(String(from)) ? from : "guest";
  const count = (t) => Object.keys(t.voters || {}).length;
  const next = session.queue
    .splice(session.index + 1)
    .sort((a, b) => count(b) - count(a) || (a.n || 0) - (b.n || 0));
  session.queue.push(...next);
  return true;
}

/** The account [uid] is deleted: nothing of it stays in the room's record. */
export function forget(session, uid) {
  session.messages = (session.messages || []).filter((m) => m.uid !== uid);
  session.reactions = (session.reactions || []).filter((r) => r.uid !== uid);
  if (session.seats) delete session.seats[uid];
  if (session.others) delete session.others[uid];
  for (const [key, p] of session.seen || []) if (p.uid === uid) session.seen.delete(key);
  for (const t of session.queue) {
    if (t.voters) delete t.voters[uid];
    if (t.uid === uid) {
      delete t.uid;
      delete t.by;
    }
  }
}

/** The host is here: their switch holds only then, so a room never gets stuck. */
export function hostSeen(session, uid, now = Date.now()) {
  if (session.host && uid === session.host) session.hostAt = now;
}

export const hostOnly = (session, now = Date.now()) =>
  Boolean(session.hostOnly && now - (session.hostAt || 0) < SEAT_HOLD_MS);

const CONTROLS = new Set(["pause", "resume", "skip", "seek", "stop", "playAt", "remove"]);

/**
 * May [uid] do [action] now? With the host's switch on, others may still move
 * on from a song that ended (every app asks for that) and take back a song
 * they added.
 */
export function mayControl(session, uid, action, body = {}, { positionMs = 0, now = Date.now() } = {}) {
  if (!CONTROLS.has(action) || !hostOnly(session, now) || uid === session.host) return true;
  if (action === "skip") {
    const length = (session.queue[session.index]?.d || 0) * 1000;
    return length > 0 ? positionMs >= length - 8000 : body.ended === true;
  }
  if (action === "remove") {
    const i = locate(session, body);
    return i > session.index && Boolean(uid) && session.queue[i].uid === uid;
  }
  return false;
}
