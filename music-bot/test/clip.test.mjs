import { strict as assert } from "node:assert";
import { test } from "node:test";
import { clipParams } from "../src/clip.js";

const q = (o) => new URLSearchParams(o);

test("valid clip request", () => {
  const p = clipParams(q({ url: "https://music.youtube.com/watch?v=jIZFZQgURX8&list=x", start: "42.7", dur: "30", title: 'A "B"', artist: "C" }));
  assert.equal(p.url, "https://www.youtube.com/watch?v=jIZFZQgURX8");
  assert.equal(p.start, 42);
  assert.equal(p.dur, 30);
  assert.equal(p.title, "A B");
});

test("rejects bad urls, lengths and starts", () => {
  assert.equal(clipParams(q({ url: "https://evil.com/watch?v=jIZFZQgURX8", start: 0, dur: 30 })), null);
  assert.equal(clipParams(q({ url: "https://www.youtube.com/watch?v=jIZFZQgURX8", start: 0, dur: 61 })), null);
  assert.equal(clipParams(q({ url: "https://www.youtube.com/watch?v=jIZFZQgURX8", start: 0, dur: 2 })), null);
  assert.equal(clipParams(q({ url: "https://www.youtube.com/watch?v=jIZFZQgURX8", start: -5, dur: 30 })), null);
  assert.equal(clipParams(q({ url: "https://www.youtube.com/watch?v=jIZFZQgURX8", start: "x", dur: 30 })), null);
});

test("full=1 asks for the whole song, ignoring start/dur", () => {
  const p = clipParams(new URLSearchParams({ url: "https://www.youtube.com/watch?v=jIZFZQgURX8", full: "1", title: "T" }));
  assert.equal(p.full, true);
  assert.equal(p.start, 0);
  assert.equal(clipParams(new URLSearchParams({ url: "https://www.youtube.com/watch?v=jIZFZQgURX8" })), null, "no full, no range");
});

test("voice=1: a mono Ogg/Opus voice message with no tags or cover", async () => {
  const { execFileSync } = await import("node:child_process");
  const { rmSync } = await import("node:fs");
  const { mkdtempSync } = await import("./temp_dirs.mjs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { makeClip } = await import("../src/clip.js");
  const p = clipParams(q({ url: "https://www.youtube.com/watch?v=jIZFZQgURX8", start: "2", dur: "8", voice: "1", title: "T", artist: "A" }));
  assert.equal(p.voice, true);
  assert.equal(clipParams(q({ url: "https://www.youtube.com/watch?v=jIZFZQgURX8", full: "1", voice: "1" })).voice, false, "never the whole song");
  let ff = "ffmpeg";
  try { execFileSync(ff, ["-version"], { stdio: "ignore" }); } catch { return; } // no ffmpeg here
  const d = mkdtempSync(join(tmpdir(), "vc-"));
  const src = join(d, "tone.mp3");
  execFileSync(ff, ["-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=15", "-ac", "2", "-metadata", "title=Song", src]);
  const made = await makeClip(p, { ytdlp: "false", ffmpeg: ff, localFile: src });
  try {
    assert.equal(made.mime, "audio/ogg");
    const info = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", made.file]));
    assert.equal(info.streams.length, 1);
    assert.equal(info.streams[0].codec_name, "opus");
    assert.equal(info.streams[0].channels, 1);
    assert.ok(Math.abs(Number(info.format.duration) - 8) < 0.5);
    assert.equal(info.format.tags?.title ?? info.streams[0].tags?.title, undefined);
  } finally {
    rmSync(made.dir, { recursive: true, force: true });
    rmSync(d, { recursive: true, force: true });
  }
});
