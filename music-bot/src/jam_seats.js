// Who may be in a Listen Together room (switch free_limits). A room has a
// host (the account that made it, never counted) and guests, one seat per
// account: the same person again, or on two devices, is one guest.
//
// The room lives on home only (mirrors pass /jam on), and sit() has no await
// in it, so two joins at the same moment can't both take the last seat.
//
// The limit is asked only when somebody new sits down. Whoever is in stays
// when the host's plan changes, and may come back under the limit they came
// in with. Rooms without a known host (older ones) have no limit.

/** A guest who hasn't asked for the room this long has left (apps ask every 1.5-4 s). */
export const SEAT_HOLD_MS = 60_000;
const FORGET_MS = 60 * 60_000;

const live = (s, now) => now - s.at < SEAT_HOLD_MS;

/**
 * [uid] joins or keeps their place in [session]. [limitOf](hostUid): how many
 * guests that host may have, or null for no limit. Returns
 * { ok: true, added } or { ok: false, limit }.
 */
export function sit(session, uid, { limitOf, now = Date.now() }) {
  if (!session.host || !uid || uid === session.host) return { ok: true, added: false };
  const seats = (session.seats ||= {});
  const mine = Object.hasOwn(seats, uid) ? seats[uid] : null;
  if (mine && live(mine, now)) {
    mine.at = now;
    return { ok: true, added: false };
  }
  for (const [id, s] of Object.entries(seats)) if (now - s.at > FORGET_MS) delete seats[id];
  const limit = limitOf(session.host) ?? null;
  // Back after a break: the limit they first came in under still holds.
  const cap = limit === null || (mine && mine.limit === null) ? null : Math.max(limit, mine?.limit ?? 0);
  if (cap !== null) {
    const others = Object.entries(seats).filter(([id, s]) => id !== uid && live(s, now)).length;
    if (others >= cap) {
      // For the host's app; not more than once a minute.
      if (!(now - (session.refusedAt || 0) < 60_000)) session.refusedAt = now;
      return { ok: false, limit: cap };
    }
  }
  seats[uid] = { ...mine, at: now, limit: cap };
  return { ok: true, added: true };
}

/** [uid] left: the seat is free at once (older apps just stop asking). */
export function leaveSeat(session, uid) {
  if (session.seats && Object.hasOwn(session.seats, uid)) session.seats[uid].at = 0;
}

/**
 * The guests here now, for the host's app: { id, name }. The id belongs to
 * the person's place in this room; accounts are never sent out. [nameOf](uid):
 * what to call a guest who set no name for rooms, or null.
 */
export function guestsOf(session, { nameOf = () => null, now = Date.now() } = {}) {
  return Object.entries(session.seats || {})
    .filter(([, s]) => live(s, now))
    .map(([uid, s]) => {
      s.id ||= `g${(session.guestNo = (session.guestNo || 0) + 1)}`;
      return { id: s.id, name: s.name && s.name !== "Guest" ? s.name : nameOf(uid) || "Guest" };
    });
}

/** The host removed guest [id]: this room is closed to them. False: no such guest. */
export function putOut(session, id) {
  const uid = Object.keys(session.seats || {}).find((u) => id && session.seats[u].id === id);
  if (!uid) return false;
  (session.out ||= []).push(uid);
  vacate(session, uid);
  session.quiet = true;
  return true;
}

export const isOut = (session, uid) => Boolean(session.out?.includes(uid));

/** [uid] is gone: the seat and the name in the list too. */
export function vacate(session, uid) {
  leaveSeat(session, uid);
  for (const [key, p] of session.seen || []) if (p.uid === uid) session.seen.delete(key);
}

/** After a restart: everyone who was in gets a minute to come back. */
export function restoreSeats(session, savedAt, now = Date.now()) {
  for (const s of Object.values(session.seats || {})) if (savedAt - s.at < SEAT_HOLD_MS) s.at = now;
}

/**
 * What a refused person is told: { status, json } or { status, text }.
 * Releases up to 94 don't send seats=1. They print the body of a refused join
 * as it is, so it is plain text; and they ask again for ever on any refusal
 * of a room they are in except 404, which makes them leave it.
 *
 * [closed]: the room isn't open to this person. 2.0.1 leaves a room only on
 * room_full (it shows the message), so that is the word for both.
 */
export function refusal({ limit, closed = false, knowsSeats, polling }) {
  const message = closed
    ? polling
      ? "You left the room. Start your own or join another."
      : "You can’t join this room. Start your own or join another."
    : `This room is full: its host can have ${limit} guest${limit === 1 ? "" : "s"} at a time.`;
  if (knowsSeats) return { status: 403, json: { error: "room_full", message, ...(closed ? { closed } : { limit }) } };
  if (polling) return { status: 404, json: { error: "room_not_found" } };
  return { status: 403, text: message };
}
