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

/** [track] as added by account [uid], named [by] in the room. */
export function stamp(session, track, { uid, by }) {
  session.added = (session.added || 0) + 1;
  return { ...track, n: session.added, ...(by && by !== "Guest" ? { by } : {}), ...(uid ? { uid } : {}) };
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
