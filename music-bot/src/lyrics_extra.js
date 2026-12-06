// Lyrics sources that take more than relaying one request (BitChord's
// YouTubeLyrics.kt):
//   - YouTube Music's Lyrics tab for the exact video: `next` gives the tab's
//     browse id, `browse` as the Android app gives timedLyricsData (its
//     lines come without times when asked anonymously, as of 2026-12), as
//     the web app the plain text.
//   - YouTube captions: the website's transcript panel (`next` → its
//     getTranscriptEndpoint → `get_transcript`).
// Each returns { lines: [{ ms, text }], timed } or null when there's none.
// (Genius, BitChord's plain-text fallback, answers servers with 403.)

const YT_ID = /^[\w-]{11}$/;
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";
const WEB_REMIX = { clientName: "WEB_REMIX", clientVersion: "1.20250101.01.00" };
const ANDROID_MUSIC = { clientName: "ANDROID_MUSIC", clientVersion: "7.21.50", androidSdkVersion: 34 };
const WEB = { clientName: "WEB", clientVersion: "2.20260708.00.00" };

/** Every value under key [k], depth-first. */
function all(o, k, out = []) {
  if (o && typeof o === "object") {
    if (Object.hasOwn(o, k)) out.push(o[k]);
    for (const v of Object.values(o)) all(v, k, out);
  }
  return out;
}

/** "runs" / "simpleText" text of a YouTube text object. */
function ytText(t) {
  if (!t) return "";
  if (typeof t === "string") return t;
  if (t.simpleText) return t.simpleText;
  return (t.runs || []).map((r) => r.text || "").join("");
}

async function innertube(fetchImpl, host, endpoint, client, body) {
  const android = client.clientName === "ANDROID_MUSIC";
  const r = await fetchImpl(`https://${host}/youtubei/v1/${endpoint}?prettyPrint=false`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: `https://${host}`,
      "User-Agent": android ? "com.google.android.apps.youtube.music/7.21.50 (Linux; U; Android 14) gzip" : UA,
      ...(android ? { "X-YouTube-Client-Name": "21", "X-YouTube-Client-Version": client.clientVersion } : {}),
    },
    body: JSON.stringify({ context: { client: { ...client, hl: "en", gl: "US" } }, ...body }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!r.ok) return null;
  return r.json().catch(() => null);
}

/** YouTube Music's Lyrics tab: timed lines when it has them, else plain text. */
export async function ytmLyrics(videoId, { fetchImpl = fetch } = {}) {
  if (!YT_ID.test(videoId)) return null;
  const next = await innertube(fetchImpl, "music.youtube.com", "next", WEB_REMIX, { videoId });
  const tabs = all(next, "tabRenderer");
  const tab = tabs.find((t) => /lyrics/i.test(ytText(t.title))) || null;
  const ep = tab ? all(tab, "browseEndpoint")[0] : null;
  if (!ep?.browseId) return null;
  const body = { browseId: ep.browseId, ...(ep.params ? { params: ep.params } : {}) };
  const mobile = await innertube(fetchImpl, "music.youtube.com", "browse", ANDROID_MUSIC, body).catch(() => null);
  const data = all(mobile, "timedLyricsData")[0];
  if (Array.isArray(data) && data.length) {
    const lines = data
      .map((l) => ({ ms: Number(l?.cueRange?.startTimeMilliseconds), text: String(l?.lyricLine || "").trim() }))
      .filter((l) => Number.isFinite(l.ms) && l.text && l.text !== "♪")
      .sort((a, b) => a.ms - b.ms);
    if (lines.length) return { lines, timed: true };
  }
  const web = await innertube(fetchImpl, "music.youtube.com", "browse", WEB_REMIX, body).catch(() => null);
  const shelf = all(web, "musicDescriptionShelfRenderer")[0];
  const text = ytText(shelf?.description).trim();
  if (!text) return null;
  return { lines: text.split("\n").map((t) => t.trim()).filter(Boolean).map((t) => ({ ms: 0, text: t })), timed: false };
}

/** The video's transcript (timed captions), when it has one. */
export async function ytCaptions(videoId, { fetchImpl = fetch } = {}) {
  if (!YT_ID.test(videoId)) return null;
  const next = await innertube(fetchImpl, "www.youtube.com", "next", WEB, { videoId });
  const ep = all(next, "getTranscriptEndpoint")[0];
  if (!ep?.params) return null;
  const tr = await innertube(fetchImpl, "www.youtube.com", "get_transcript", WEB, { params: ep.params });
  const segs = all(tr, "transcriptSegmentRenderer");
  const lines = segs
    .map((s) => ({ ms: Number(s.startMs), text: ytText(s.snippet).replace(/[♪♫]/g, "").replace(/\s+/g, " ").trim() }))
    .filter((l) => Number.isFinite(l.ms) && l.text && !/^\[[^\]]*\]$/.test(l.text))
    .sort((a, b) => a.ms - b.ms);
  return lines.length ? { lines, timed: true } : null;
}
