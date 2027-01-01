// What waits for an account, read from the stores that hold it: for push.js,
// which asks again before every wake-up and at every /push/pending. Each
// function checks here and now that it is still true and still between people
// who are friends; null or an empty list: nothing.
import { TOKEN_KEEP_MS } from "./signups.js";

/**
 * [rooms](uid): open invites into rooms that are there and not closed to them,
 * [{ room, by, at, until }]. [friendsOn](uid) and [supportOn](uid): the switch
 * for that part reaches the account. [messagesOn](uid, app): the same for
 * written messages; app: { build, platform } of one device, or nothing. [isBlocked](song): a removed song.
 * [signedInSince](uid, at): somebody signed in to the account after [at].
 */
export function pushSources({ accounts, friends = null, rooms = () => [], support = null, payments = null, signups = null, friendsOn = () => true, messagesOn = () => false, supportOn = () => true, isBlocked = () => false, signedInSince = () => false, now = Date.now }) {
  const nameOf = (uid) => {
    const username = accounts.usernameOf(uid);
    return username && (accounts.profile(username)?.displayName || username);
  };
  const friend = (uid, other) => (friends && friendsOn(uid) && friends.are(uid, other) ? nameOf(other) : null);
  return {
    friend,

    rooms: (uid) => rooms(uid).map((r) => ({ room: r.room, at: r.at, until: r.until, name: friend(uid, r.by) })).filter((r) => r.name),

    requests: (uid) => (friends && friendsOn(uid) ? friends.requestsFor(uid).map((r) => ({ at: r.at, name: nameOf(r.id) })).filter((r) => r.name) : []),

    /** Unseen songs: { v, n, names, song }. */
    songs(uid) {
      if (!friends || !friendsOn(uid)) return null;
      const list = friends.songs.unseenList(uid).filter((s) => !isBlocked(s.track));
      if (!list.length) return null;
      const [last] = list;
      return { v: last.id, n: list.length, names: list.map((s) => s.name || s.user), song: { ...last.track, note: last.note } };
    },

    /** Messages not read yet, without a word of them: { v, names, people: [{ uid, n }] }. */
    messages(uid) {
      if (!friends || !friendsOn(uid) || !messagesOn(uid)) return null;
      const people = friends.talks.unseenFrom(uid).map((r) => ({ uid: r.from, n: r.n, v: r.last, name: nameOf(r.from) })).filter((r) => r.name);
      return people.length ? { v: people[0].v, names: people.map((p) => p.name), people } : null;
    },

    messagesIn: (uid, { build, platform }) => messagesOn(uid, { build, platform }),

    /** The newest answer they haven't read. */
    support: (uid) => (support && supportOn(uid) && support.unreadFor(uid) > 0 ? support.lastReply(uid) : 0),

    /** Is a note about their plan still true? What it is about, or null. */
    plan(uid, code, ref) {
      if (code === "ends") {
        const { plan } = accounts.access(uid, now());
        const until = Date.parse(plan.until || "");
        return plan.id !== "free" && plan.family?.role !== "member" && until === Number(ref) && until > now() ? { plan: plan.id, until } : null;
      }
      const o = payments?.userOrder(uid, ref);
      if (!o || o.status !== { paid: "paid", refused: "rejected" }[code]) return null;
      return { plan: o.plan, until: Date.parse(o.untilAfter || "") || null };
    },

    /** The newest invite into a family: { at, name }. */
    family(uid) {
      const [i] = payments?.familyView(uid).invites || [];
      const name = i && nameOf(accounts.uidOf(i.owner));
      return name ? { at: Date.parse(i.createdAt), name } : null;
    },

    /** When sign-up request [id] was approved, while nobody has signed in with it yet; else 0. */
    approved(id) {
      const r = signups?.byRequest(id);
      const at = r?.status === "approved" ? Date.parse(r.decidedAt) : 0;
      return at && now() - at < TOKEN_KEEP_MS && !signedInSince(r.uid, at) ? at : 0;
    },

    /** The accounts whose own plan ends in this time. One look at each account: seldom. */
    ending(from, to) {
      const out = [];
      for (const u of Object.values(accounts.data.users)) {
        const until = u.plan?.until && u.plan.id !== "free" && !u.plan.owner ? Date.parse(u.plan.until) : 0;
        if (until > from && until <= to) out.push({ uid: u.uid, until });
      }
      return out;
    },
  };
}

/**
 * Tells [push] what happens to orders and family invites. Called around
 * [payments]' own methods, whoever uses them (the app, the dashboard,
 * Telegram); what they do and answer stays as it is.
 */
export function watchPayments(payments, push, accounts) {
  const after = (name, tell, before = () => null) => {
    const work = payments[name].bind(payments);
    payments[name] = (...args) => {
      const was = before(...args);
      const out = work(...args);
      try {
        tell(out, args, was);
      } catch (e) {
        console.error("[push]", e.message);
      }
      return out;
    };
  };
  const { paid } = payments.notify;
  payments.notify.paid = (o) => {
    if (o.kind !== "shop") push.news(o.uid, "plan", "paid", o.id);
    return paid?.(o);
  };
  after("reject", (o) => o.kind !== "shop" && push.news(o.uid, "plan", "refused", o.id));
  after("refund", (o) => push.changed(o.uid));
  after("invite", (_, [owner, username]) => push.happened(accounts.uidOf(String(username || "").replace(/^@/, "")), "family", { from: owner }));
  after("answerInvite", (_, [uid]) => push.changed(uid));
  // Whose invite it is can only be asked before it is taken back.
  after("cancelInvite", (_, __, was) => was && push.changed(was), (owner, id) => {
    try {
      const i = payments.familyView(owner).family?.pending?.find((x) => x.id === id);
      return i ? accounts.uidOf(i.username) : null;
    } catch {
      return null;
    }
  });
}
