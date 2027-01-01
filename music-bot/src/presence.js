// Who has the app open on the screen right now (home only). Known from the
// check the apps make anyway (/connect/poll, here: true) and only in memory:
// nothing is written down or logged, and it is forgotten 75 seconds after the
// app's last word, when it leaves the screen, and at sign-out.
//
// A friend is told only the names of those who are there and show it, both
// ways (friend_privacy.js). Somebody who hides it is missing from that list
// exactly as if they were away: no times, no reasons, no other field.
//
// The same for "writing...": told only to somebody who has that very thread
// open, between two who see each other online, and gone six seconds after the
// last word of it. What is being written, or how much, is never known here.

export const HERE_MS = 75_000;
export const WRITES_MS = 6000;
const MAX_DEVICES = 30;

export class Presence {
  /**
   * [friends]: the Friends store. [look](uid): their waiting apps see whether
   * something changed for them. [now]: only for how long ago something was, so
   * not the clock of the day, which can be put back.
   */
  constructor({ friends, now = () => performance.now(), look = () => {} }) {
    Object.assign(this, { friends, now, look });
    /** uid -> Map<device, { at, sid, open }>, a device heard of last at the end. */
    this.people = new Map();
    /** uid -> { to, at, timer }: whom they write to just now. */
    this.writers = new Map();
  }

  /**
   * [device] of [uid] checked in: is the app [front] on its screen? [sid]:
   * the sign-in it came with, [open]: the friend (uid) whose thread is on the
   * screen. Kept only for someone who shows it to anyone.
   */
  report(uid, device, { front, sid = null, open = null }) {
    const { on, privacy } = this.friends;
    if (front !== true || !on("online_status", uid) || privacy.choice(uid, "online") === "off" || privacy.privateLeft(uid)) {
      this.#leave(uid, (id) => id === device);
      return;
    }
    const mine = this.people.get(uid) || new Map();
    mine.delete(device);
    mine.set(device, { at: this.now(), sid, open });
    if (mine.size > MAX_DEVICES) mine.delete(mine.keys().next().value);
    this.people.set(uid, mine);
  }

  #here(uid) {
    this.#leave(uid, (_, d) => this.now() - d.at >= HERE_MS);
    return this.people.has(uid);
  }

  /** The usernames of [uid]'s friends who are online, as [uid] may know it; by name, so the order tells nothing. */
  of(uid) {
    if (!this.people.size) return [];
    const { accounts, privacy } = this.friends;
    return privacy
      .mutual(uid, this.friends.ids(uid).filter((id) => this.#here(id)), "online")
      .map((id) => accounts.usernameOf(id))
      .filter(Boolean)
      .sort();
  }

  /** [uid] typed something for [to] just now. */
  writes(uid, to) {
    const before = this.writers.get(uid);
    const now = this.now();
    if (before?.to === to && now - before.at < 1000) return;
    if (before && before.to !== to) this.wrote(uid);
    clearTimeout(this.writers.get(uid)?.timer);
    this.writers.set(uid, { to, at: now, timer: setTimeout(() => this.wrote(uid), WRITES_MS).unref() });
    this.#tell(uid, to);
  }

  /** It is over: sent, or no word of it for a while. */
  wrote(uid) {
    const w = this.writers.get(uid);
    if (!w) return;
    clearTimeout(w.timer);
    this.writers.delete(uid);
    this.#tell(uid, w.to);
  }

  /** Is [other] writing to [uid], as [uid] may know it? Both have this thread open and see each other online. */
  writing(uid, other) {
    const w = this.writers.get(other);
    return w?.to === uid && this.now() - w.at < WRITES_MS && this.#open(uid, other) && this.#open(other, uid) &&
      this.friends.privacy.mutual(uid, [other], "online").length > 0;
  }

  /** Has [uid] the thread with [other] on a screen? */
  #open(uid, other) {
    return this.#here(uid) && [...this.people.get(uid).values()].some((d) => d.open === other);
  }

  #tell(uid, to) {
    if (this.#open(to, uid)) this.look(to);
  }

  /** The sign-ins [gone](sid) names have ended. */
  signedOut(uid, gone = () => true) {
    this.#leave(uid, (_, d) => gone(d.sid));
  }

  removeAll(uid) {
    this.people.delete(uid);
    this.wrote(uid);
  }

  #leave(uid, which) {
    const mine = this.people.get(uid);
    if (!mine) return;
    for (const [id, d] of mine) if (which(id, d)) mine.delete(id);
    if (mine.size) return;
    this.people.delete(uid);
    this.wrote(uid);
  }

  /** Forgets whoever wasn't heard of for a while, asked for or not. */
  sweep() {
    for (const uid of [...this.people.keys()]) this.#here(uid);
  }
}
