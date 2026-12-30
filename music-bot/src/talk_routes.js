// The routes of the talk of two friends (see talks.js), for an account that
// has friends: /account/friends/talk, .../react and .../writing. The caller
// has checked the token and the switch; the friendship is checked here, on
// every request.
const STATUS = {
  not_found: 404, not_yours: 403, not_for_them: 409, too_many: 429, too_long: 400,
  bad_text: 400, bad_cid: 400, bad_cursor: 400, bad_reaction: 400, bad_action: 400, texts_only: 400,
  too_late: 409,
};

/** A report as the operator reads it: who said what, the reported one first; one line each. */
export function reportText({ from, by, said, item = null }) {
  const line = (s, n) => {
    const words = s.deleted ? "(deleted)" : [s.song && `[${s.song.title} - ${s.song.artist}]`, s.text.slice(0, n)].filter(Boolean).join(" ");
    return `@${s.user}: ${words.replace(/\s*[\r\n\v\f\u0085\u2028\u2029]\s*/g, " / ")}`;
  };
  return {
    kind: "other", type: "message", target: `A message from @${from}`, name: `@${by}`, contact: "", confirm: true,
    details: ["Reported:", line(said.at(-1), 4000), ...(said.length > 1 ? ["", "Before it:", ...said.slice(0, -1).map((s) => line(s, 600))] : [])].join("\n"),
    ...(item ? { item } : {}),
  };
}

/**
 * [friends]: the Friends store, [presence]: who is online, [open](uid): has the friends pages, [flag]:
 * marks songs that can't be played, [changed](uid): an app of theirs that
 * waits looks again, [report](text): keeps a report (false: full; null: there is no place for them),
 * [reportSong](uid, id): words under a song.
 * [wrote](to): a new message for them, [looked](uid): something they had waiting
 * may be gone: read, muted or removed (notifications). [send]: a packed 200 answer.
 */
export async function handleTalkRoutes({ req, res, url, sub, uid, extras = false, friends, presence, open, flag, changed, report, reportSong, wrote = () => {}, looked = () => {}, readBody, sendJson, send }) {
  const { talks } = friends;
  const react = sub === "friends/react";
  const flagged = (items) => {
    const songs = items.filter((i) => i.track);
    const tracks = flag(songs.map((i) => i.track));
    songs.forEach((i, n) => (i.track = tracks[n]));
    return items;
  };
  const friendOf = (user) => {
    const other = typeof user === "string" ? friends.friendUid(uid, user) : null;
    if (!other || !open(other)) throw new Error("not_found");
    return other;
  };
  try {
    if (sub === "friends/writing") {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method" });
      const body = (await readBody(req, 1_000).catch(() => null)) || {};
      presence.writes(uid, friendOf(body.user));
      return sendJson(res, 200, { ok: true }); // the same whether or not anybody is told
    }
    if (react) {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method" });
      const body = (await readBody(req, 2_000).catch(() => null)) || {};
      if (body.action === "seen") talks.seeNews(uid);
      else {
        const other = friendOf(body.user);
        talks.react(uid, other, body.id, body.r ?? null);
        changed(uid);
        changed(other);
      }
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === "GET") {
      const query = (k) => url.searchParams.get(k);
      if (query("export") === "1") return await send({ messages: await talks.mine(uid) });
      talks.opened(uid);
      if (query("user") === null) {
        const list = talks.list(uid);
        flagged(list.map((t) => t.last));
        return await send({
          talks: list, songs: friends.songs.unseen(uid), ...talks.counts(uid),
          ...(friends.privacy.toAsk(uid) ? { ask: true } : {}),
        });
      }
      const other = friendOf(query("user"));
      const talk = query("since") !== null
        ? talks.since(uid, other, query("since"))
        : talks.page(uid, other, { before: query("before"), limit: Number(query("limit") ?? NaN) });
      flagged(talk.items);
      flagged(talk.quotes);
      return await send({ talk });
    }
    if (req.method !== "POST") return sendJson(res, 405, { error: "method" });
    // 4,000 units can be 24,000 bytes, written as \uXXXX.
    const body = (await readBody(req, 40_000).catch(() => null)) || {};
    const other = friendOf(body.user);
    const answer = {};
    if (body.action === "send") {
      const { item, again } = talks.send(uid, other, { cid: body.cid, text: body.text, replyTo: body.reply_to });
      answer.item = item;
      presence.wrote(uid);
      if (!again) {
        changed(other);
        if (!friends.songs.muted(other, uid)) wrote(other);
      }
    } else if (body.action === "read") {
      if (talks.read(uid, other, body.id)) changed(other);
      Object.assign(answer, { songs: friends.songs.unseen(uid), ...talks.counts(uid) });
    } else if (body.action === "delete") {
      talks.remove(uid, other, body.id, body.both === true);
      if (body.both === true) {
        changed(other);
        looked(other);
      }
    } else if (body.action === "edit" && extras) {
      if (talks.edit(uid, other, body.id, body.text)) changed(other);
    } else if (body.action === "mute" || body.action === "unmute") talks.mute(uid, other, body.action === "mute");
    else if (body.action === "report") {
      if (!report) return sendJson(res, 503, { error: "failed" });
      if (/^s\d{1,15}$/.test(body.id || "")) reportSong(uid, Number(body.id.slice(1)));
      else talks.report(uid, other, body.id, (r) => report(reportText(r)));
    } else throw new Error("bad_action");
    changed(uid);
    if (["read", "delete", "mute"].includes(body.action)) looked(uid);
    return sendJson(res, 200, { ok: true, ...answer });
  } catch (e) {
    const status = STATUS[e.message];
    // Never what somebody wrote: only where it broke.
    if (!status) console.error("[friends] talk", e.stack);
    return sendJson(res, status || 500, { error: status ? e.message : "failed", ...(e.wait ? { wait: e.wait } : {}) });
  }
}
