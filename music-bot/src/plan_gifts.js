// Free Plus days: once for every account (the welcome gift), and for
// inviting friends who really listen. Home only; what was given is kept in
// SHARES/pay/plan_gifts.json (in the nightly backup), so nothing is given twice even after years of
// orders. The days themselves are a normal "gift" plan (accounts.extendPlan).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HISTORY_COLL } from "./play_history.js";

/** The only place these numbers are written; the app shows what we send. */
export const GIFTS = {
  welcomeDays: 30, // every account, once
  friendDays: 14, // more, for someone who came with a friend's invite
  inviterDays: 14, // for the inviter, per friend who really listens
  inviterInvites: 1, // and that many new invites
  // "Really listens": this many songs (30 s or more), on this many days.
  songs: 10,
  days: 2,
  // One account's rewards in 365 days, so a chain of made-up friends ends.
  perYear: 12,
};
const DAY = 86_400_000;

/** Did these plays come from someone who really listens? */
export function reallyListens(plays, { songs = GIFTS.songs, days = GIFTS.days } = {}) {
  const heard = new Set();
  const on = new Set();
  for (const e of plays) {
    if (e.del || e.imp || !(e.s >= 30)) continue;
    heard.add(e.id);
    on.add(new Date(e.at).toISOString().slice(0, 10));
  }
  return heard.size >= songs && on.size >= days;
}

export class PlanGifts {
  /** [docs]: the synced store with the play history. */
  constructor({ dir, accounts, invites, docs, now = Date.now, log = console }) {
    Object.assign(this, { accounts, invites, docs, now, log });
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "plan_gifts.json");
    // welcome: uid -> {at, days}; friends: friend's uid -> {by, at, days};
    // earned: friend's uid -> {by, at}: they listen, the days are still to be given
    this.data = { welcome: {}, friends: {}, earned: {} };
    try {
      this.data = { ...this.data, ...JSON.parse(readFileSync(this.file, "utf8")) };
    } catch (e) {
      // An unreadable file must not mean "nothing was given yet".
      if (e.code !== "ENOENT") throw e;
    }
  }

  #save() {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data));
    renameSync(tmp, this.file);
  }

  /** Who invited [uid], or null (an admin's invite, or none). */
  inviterOf(uid) {
    for (const e of Object.values(this.invites.data.invites)) if (e.uid === uid) return e.createdBy || null;
    return null;
  }

  /** Adds gift days; false when the account can't take them now (try later), else the days they came to. */
  #give(uid, days, orderId) {
    try {
      const { addedMs } = this.accounts.extendPlan(uid, { plan: "gift", days, orderId, source: "gift" }, this.now());
      return addedMs / DAY || days; // added before: as planned
    } catch (e) {
      // A plan without an end needs no days: settled. In a family: later.
      if (e.message === "no_end_plan") return days;
      if (!["in_family", "no_account"].includes(e.message)) this.log.error?.("[gifts]", e);
      return false;
    }
  }

  /** The welcome days of [uid]'s account, once. The days given now, or 0. */
  welcome(uid) {
    if (!uid || this.data.welcome[uid] || !this.accounts.usernameOf(uid)) return 0;
    const days = GIFTS.welcomeDays + (this.inviterOf(uid) ? GIFTS.friendDays : 0);
    if (!this.#give(uid, days, "welcome")) return 0;
    this.data.welcome[uid] = { at: this.now(), days };
    this.#save();
    return days;
  }

  #plays(uid) {
    // This month and the one before.
    const months = new Set([this.now(), this.now() - 31 * DAY].map((t) => new Date(t).toISOString().slice(0, 7)));
    return [...months].flatMap((m) => this.docs?.get(HISTORY_COLL, `${uid}:${m}`)?.e || []);
  }

  #given(uid) {
    return Object.values(this.data.friends).filter((g) => g.by === uid);
  }

  /** Rewards of [uid] in the last 365 days, given or still to be given. */
  #year(uid) {
    return [...this.#given(uid), ...Object.values(this.data.earned).filter((g) => g.by === uid)].filter((g) => g.at > this.now() - 365 * DAY).length;
  }

  /**
   * [friend] just sent songs they heard: when that makes them a friend who
   * really listens, it is written down for who invited them. The days come
   * the next time the inviter can take them, however late that is.
   * [on](inviter uid): is this switched on for them?
   */
  listened(friend, on = () => true) {
    if (!friend || this.data.friends[friend] || this.data.earned[friend] || !this.accounts.usernameOf(friend)) return false;
    const by = this.inviterOf(friend);
    if (!by || by === friend || !this.accounts.usernameOf(by) || !on(by) || this.#year(by) >= GIFTS.perYear) return false;
    if (!reallyListens(this.#plays(friend))) return false;
    this.data.earned[friend] = { by, at: this.now() };
    this.#save();
    return true;
  }

  /** Rewards [uid] for invited friends who listen now, or did ([listened]). How many friends. */
  reward(uid) {
    if (!uid || !this.accounts.usernameOf(uid)) return 0;
    let year = this.#year(uid);
    let n = 0;
    const invited = this.invites.listByCreator(uid).filter((e) => e.redeemed > 0).map((e) => e.uid);
    const waiting = Object.keys(this.data.earned).filter((f) => this.data.earned[f].by === uid);
    for (const friend of new Set([...waiting, ...invited])) {
      const earned = this.data.earned[friend]; // counted in [year] already
      if (year >= GIFTS.perYear && !earned) continue;
      if (friend === uid || this.data.friends[friend] || !(earned || this.accounts.usernameOf(friend))) continue;
      if (!earned && !reallyListens(this.#plays(friend))) continue;
      const days = this.#give(uid, GIFTS.inviterDays, `friend:${friend}`);
      if (!days) {
        if (!earned) {
          this.data.earned[friend] = { by: uid, at: this.now() };
          this.#save();
          year++;
        }
        continue;
      }
      this.data.friends[friend] = { by: uid, at: earned?.at ?? this.now(), days };
      delete this.data.earned[friend];
      this.#save();
      this.invites.setQuota(uid, this.invites.quotaOf(uid) + GIFTS.inviterInvites);
      if (!earned) year++;
      n++;
    }
    return n;
  }

  /** What the invites page shows. */
  summary(uid, { on = false } = {}) {
    const given = on ? this.#given(uid) : [];
    return {
      on: Boolean(on),
      // What this inviter gets now: a Family day is worth more than a Plus day.
      daysPerFriend: Math.round(this.accounts.giftDays(uid, GIFTS.inviterDays, this.now())),
      perYear: GIFTS.perYear,
      friendDays: GIFTS.friendDays,
      invitesPerFriend: GIFTS.inviterInvites,
      needSongs: GIFTS.songs,
      needDays: GIFTS.days,
      activeFriends: given.length,
      earnedDays: Math.round(given.reduce((n, g) => n + g.days, 0)),
    };
  }

  rewarded(friendUid) {
    return Boolean(this.data.friends[friendUid]);
  }
}
