import { strict as assert } from "node:assert";
import { test } from "node:test";
import { ytCaptions, ytmLyrics } from "../src/lyrics_extra.js";

const json = (body, status = 200) => ({ ok: status === 200, status, json: async () => body, text: async () => JSON.stringify(body) });
const V = "JGwWNGJdvx8";

const nextWithLyricsTab = { contents: { tabs: [
  { tabRenderer: { title: "Up next", endpoint: { browseEndpoint: { browseId: "UPNEXT" } } } },
  { tabRenderer: { title: "Lyrics", endpoint: { browseEndpoint: { browseId: "MPLYt_x", params: "p" } } } },
] } };

test("YouTube Music: timed lines from the Lyrics tab, as the Android app", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push([url.split("/v1/")[1].split("?")[0], body.context.client.clientName, body.browseId]);
    if (url.includes("/next")) return json(nextWithLyricsTab);
    return json({ contents: { timedLyricsData: [
      { lyricLine: "The club isn't the best place", cueRange: { startTimeMilliseconds: "9000" } },
      { lyricLine: "♪", cueRange: { startTimeMilliseconds: "12000" } },
      { lyricLine: "So the bar is where I go", cueRange: { startTimeMilliseconds: "11000" } },
    ] } });
  };
  const out = await ytmLyrics(V, { fetchImpl });
  assert.equal(out.timed, true);
  assert.deepEqual(out.lines.map((l) => l.ms), [9000, 11000]);
  assert.deepEqual(calls[1], ["browse", "ANDROID_MUSIC", "MPLYt_x"]);
});

test("YouTube Music: plain text when there are no timings; nothing without a Lyrics tab", async () => {
  const fetchImpl = async (url, opts) => {
    if (url.includes("/next")) return json(nextWithLyricsTab);
    const c = JSON.parse(opts.body).context.client.clientName;
    if (c === "ANDROID_MUSIC") return json({});
    return json({ x: { musicDescriptionShelfRenderer: { description: { runs: [{ text: "Line one\nLine two" }] } } } });
  };
  const out = await ytmLyrics(V, { fetchImpl });
  assert.equal(out.timed, false);
  assert.deepEqual(out.lines, [{ ms: 0, text: "Line one" }, { ms: 0, text: "Line two" }]);
  assert.equal(await ytmLyrics(V, { fetchImpl: async () => json({ tabs: [] }) }), null);
  assert.equal(await ytmLyrics("bad", { fetchImpl }), null);
});

test("YouTube captions: the transcript's segments, without [Music] cues", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("/next")) return json({ panel: { getTranscriptEndpoint: { params: "TP" } } });
    return json({ segs: [
      { transcriptSegmentRenderer: { startMs: "1000", snippet: { runs: [{ text: "[Music]" }] } } },
      { transcriptSegmentRenderer: { startMs: "2000", snippet: { runs: [{ text: "♪ hello  there ♪" }] } } },
    ] });
  };
  assert.deepEqual(await ytCaptions(V, { fetchImpl }), { lines: [{ ms: 2000, text: "hello there" }], timed: true });
  assert.equal(await ytCaptions(V, { fetchImpl: async () => json({}) }), null);
});
