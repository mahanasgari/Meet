// /prefill/*: the Iran storage server (bl-store, 459 GB free) fills its song
// cache ahead of listeners, so Iranian listeners get archived songs from
// inside Iran (Telegram is blocked there; the store only reaches home).
//
// Its own key (PREFILL_KEY, sent as X-MP-Prefill): list archived songs and
// fetch their audio, nothing else. Audio comes from the disk copy or the
// channel, never YouTube; no play is counted and nothing is kept on this
// disk (Archive.serveForAnalysis).
import { timingSafeEqual } from "node:crypto";

const ID = /^[A-Za-z0-9_-]{11}$/;
const PHASES = new Set(["played", "persian", "recent", "all"]);

/** True when [got] is [key] (constant time; an empty key matches nothing). */
export function prefillKeyOk(key, got) {
  if (!key || typeof got !== "string") return false;
  const a = Buffer.from(key);
  const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}

let busy = 0;

/**
 * Handles one /prefill/ request; always answers [res]. [key]: PREFILL_KEY;
 * [isMaster]: the caller used MUSIC_API_TOKEN. [maxBusy]: audio fetches at
 * once (home has 1.9 GB RAM).
 */
export async function handlePrefill({ req, res, url, catalog, archive, key, isMaster, sendJson, maxBusy = 2 }) {
  if (!isMaster && !prefillKeyOk(key, req.headers["x-mp-prefill"])) return sendJson(res, 401, { error: "unauthorized" });
  if (!catalog || !archive) return sendJson(res, 404, { error: "no_archive" });
  if (req.method !== "GET") return sendJson(res, 405, { error: "method" });
  const path = url.pathname;
  if (path === "/prefill/new") {
    return sendJson(res, 200, catalog.prefillNew(url.searchParams.get("since") || "0", url.searchParams.get("limit")));
  }
  if (path === "/prefill/list") {
    const phase = String(url.searchParams.get("phase") || "");
    if (!PHASES.has(phase)) return sendJson(res, 400, { error: "invalid_phase" });
    const out = catalog.prefillList(phase, url.searchParams.get("after") || "", url.searchParams.get("limit"));
    return sendJson(res, 200, out);
  }
  // The Iran store's own list of songs in Bale (it fetches them inside
  // Iran when the international link is slow): [videoId, fileId, size].
  if (path === "/prefill/bale-map") {
    const ch = archive.bale?.backupChannel;
    if (!ch) return sendJson(res, 404, { error: "no_bale" });
    return sendJson(res, 200, catalog.baleMap(ch, url.searchParams.get("after"), url.searchParams.get("limit")));
  }
  if (path === "/prefill/audio") {
    const id = String(url.searchParams.get("id") || "");
    if (!ID.test(id)) return sendJson(res, 400, { error: "invalid_id" });
    if (busy >= maxBusy) return sendJson(res, 429, { error: "busy" });
    busy++;
    try {
      if (!(await archive.serveForAnalysis(req, res, id))) sendJson(res, 404, { error: "not_stored" });
    } finally {
      busy--;
    }
    return;
  }
  return sendJson(res, 404, { error: "not_found" });
}
