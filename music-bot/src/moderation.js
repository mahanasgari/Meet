// What the operator does with a report: the open ones, one card for each
// reported thing however many people reported it, and on it only the thing
// itself. "keep" closes it, "remove" takes the thing away for both friends.
// Doing something twice does no harm.

/** One name for one reported thing, or null: then every report stands alone. */
export function keyOf(i) {
  switch (i?.k) {
    case "words": return `words:${i.id}`;
    case "message": return `message:${i.uid}:${i.to}:${i.n}${i.at ? `:${i.at}` : ""}`;
    default: return null;
  }
}

const NOTICE = {
  message: "A message of yours was removed after a report.",
  words: "Something you shared was removed after a report.",
};

export class ModerationError extends Error {
  constructor(code, status) {
    super(code);
    this.status = status;
  }
}

export class Moderation {
  /**
   * [reports]: ContentReports, [friends]: the Friends store (may be missing).
   * [tell](uid, line): one line to that person. [changed](uid): their apps
   * look again.
   */
  constructor({ reports, accounts, friends = null, tell = () => {}, changed = () => {}, log = console.log }) {
    Object.assign(this, { reports, accounts, friends, tell, changed, log });
  }

  // --- The thing behind a report.

  /** Is it still there for people to see? */
  #there(i) {
    const get = (text, ...a) => Boolean(this.friends?.sql(text).get(...a));
    switch (i.k) {
      case "message": return get("SELECT 1 FROM texts WHERE sender = ?1 AND target = ?2 AND n = ?3 AND at = COALESCE(?4, at) AND gone = 0", i.uid, i.to, i.n, i.at ?? null);
      case "words": return get("SELECT 1 FROM songs WHERE id = ? AND sender = ? AND note != ''", i.id, i.uid);
      default: return false;
    }
  }

  /** Takes it away for both; false when it was gone already. */
  #take(i) {
    if (!this.#there(i)) return false;
    const { talks } = this.friends;
    let to = i.to;
    if (i.k === "message") talks.takeDown(i.uid, i.to, i.n);
    else to = talks.takeWords(i.uid, i.id);
    for (const uid of [i.uid, to]) if (uid) this.changed(uid);
    return true;
  }

  // --- The list.

  #name(uid) {
    return (uid && this.accounts.usernameOf(uid)) || null;
  }

  /** What a report without its thing may show: never more than the thing. */
  #loose(r) {
    if (r.type !== "message") return { title: r.target, words: r.details };
    const [head, first] = r.details.split("\n");
    return { title: r.target, ...(head === "Reported:" ? { words: first } : {}) };
  }

  /** The open reports, one card each thing, the newest first. */
  list() {
    const cards = new Map();
    for (const r of this.reports.open()) {
      const item = r.item ? JSON.parse(r.item) : null;
      const key = r.key || `report:${r.id}`;
      let c = cards.get(key);
      if (!c) {
        cards.set(key, (c = {
          id: r.id,
          kind: item?.k || "web",
          type: r.type,
          category: r.kind,
          at: r.at,
          reporters: [],
          ...(item ? { of: this.#name(item.uid), there: this.#there(item), show: item.show || {} } : { there: true, show: this.#loose(r) }),
          actions: item ? ["keep", "remove"] : ["keep"],
        }));
      }
      // Its writer changed it between two reports: both are to be read.
      else if (item?.show) {
        const said = JSON.stringify(item.show);
        if (![c.show, ...(c.earlier ?? [])].some((x) => JSON.stringify(x) === said)) (c.earlier ??= []).push(item.show);
      }
      c.at = Math.max(c.at, r.at);
      // The app asks for no reason; the web form does.
      c.reporters.push({ by: r.name || "", at: r.at, ...(item ? {} : { reason: r.kind, ...(r.contact ? { contact: r.contact } : {}) }) });
    }
    const items = [...cards.values()]
      .map((c) => ({ ...c, people: new Set(c.reporters.map((x) => x.by || `${x.at}`)).size }))
      .sort((a, b) => b.at - a.at);
    return { items };
  }

  // --- Doing.

  /** [action]: keep or remove. */
  act({ id, action } = {}) {
    if (!["keep", "remove"].includes(action)) throw new ModerationError("bad_action", 400);
    const r = Number.isSafeInteger(id) ? this.reports.get(id) : null;
    if (!r) throw new ModerationError("not_found", 404);
    const item = r.item ? JSON.parse(r.item) : null;
    if (action === "remove" && !item) throw new ModerationError("bad_action", 400);
    if (r.closed_at !== null) return { ok: true, again: true };
    let gone = false;
    if (action === "remove") {
      gone = !this.#take(item);
      if (!gone && this.#name(item.uid)) this.tell(item.uid, NOTICE[item.k]);
    }
    const note = action === "keep" ? "kept" : gone ? "already gone" : "removed";
    this.reports.closeSame(r, note);
    this.log(`[reports] admin: ${action} ${r.key || `report ${r.id}`} (${note})`);
    return { ok: true, ...(gone ? { gone: true } : {}) };
  }
}

/** /admin/api/reports*: the caller has checked the operator's key. */
export async function handleModeration({ req, res, url, moderation, readBody, sendJson }) {
  res.setHeader("Cache-Control", "no-store");
  if (!moderation) return sendJson(res, 404, { error: "not_here" });
  try {
    if (url.pathname === "/admin/api/reports") {
      if (req.method !== "GET") return sendJson(res, 405, { error: "method" });
      return sendJson(res, 200, moderation.list());
    }
    if (req.method !== "POST") return sendJson(res, 405, { error: "method" });
    const body = (await readBody(req, 1_000).catch(() => null)) || {};
    if (url.pathname === "/admin/api/reports/act") return sendJson(res, 200, moderation.act(body));
    return sendJson(res, 404, { error: "not_found" });
  } catch (e) {
    if (!e.status) console.error("[reports]", e.stack);
    return sendJson(res, e.status || 500, { error: e.status ? e.message : "failed" });
  }
}
