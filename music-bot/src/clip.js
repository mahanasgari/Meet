// Song clips for sharing: a 5–60 s piece of a song as an MP3 with title,
// artist and the cover embedded (so chat apps show it as music), or with
// voice=1 as a voice message: mono Ogg/Opus with no tags or cover, the form
// Telegram and WhatsApp play as a voice note.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const clean = (s, n) =>
  String(s || "")
    .replace(/[\u0000-\u001f"\\]/g, "")
    .trim()
    .slice(0, n);

/** Validated clip request, or null. */
export function clipParams(q) {
  const url = q.get("url") || "";
  const m = /[?&]v=([A-Za-z0-9_-]{11})/.exec(url);
  if (!m || !/^https:\/\/(www\.|music\.)?youtube\.com\/watch\?/.test(url)) return null;
  // full=1: the whole song as a file (songs up to 20 minutes).
  const full = q.get("full") === "1";
  const voice = !full && q.get("voice") === "1";
  const start = full ? 0 : Math.floor(Number(q.get("start")));
  const dur = full ? 0 : Math.floor(Number(q.get("dur")));
  if (!full) {
    if (!Number.isFinite(start) || start < 0 || start > 36000) return null;
    if (!Number.isFinite(dur) || dur < 5 || dur > 60) return null;
  }
  return {
    url: `https://www.youtube.com/watch?v=${m[1]}`,
    id: m[1],
    full,
    voice,
    start,
    dur,
    title: clean(q.get("title"), 120) || "Clip",
    artist: clean(q.get("artist"), 120),
  };
}

function run(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => {
      err = (err + d).slice(-2000);
    });
    const t = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(t);
      code === 0 ? resolve() : reject(new Error(`${bin} failed (${code}): ${err.slice(-300)}`));
    });
    child.on("error", (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

/** The whole song via yt-dlp into [dir]; returns its path. */
async function downloadSource(p, dir, ytdlp, ytdlpArgs) {
  // yt-dlp honours --proxy; a section download hands the fetch to ffmpeg,
  // which bypasses the proxy and gets 403s.
  await run(
    ytdlp,
    [
      "-f", "bestaudio/best",
      "--no-playlist", "--no-warnings",
      ...(p.full ? ["--match-filter", "duration < 1200"] : []),
      ...ytdlpArgs,
      "-o", join(dir, "src.%(ext)s"),
      p.url,
    ],
    120_000,
  );
  const src = readdirSync(dir).find((f) => f.startsWith("src."));
  // (A full song over 20 minutes is skipped by --match-filter: no file.)
  if (!src) throw new Error(p.full ? "too_long_or_unavailable" : "no audio");
  return join(dir, src);
}

/**
 * Builds the clip; returns { dir, file, name }. The caller removes `dir`.
 * @param {ReturnType<typeof clipParams>} p
 */
export async function makeClip(p, { ytdlp, ffmpeg, ytdlpArgs = [], localFile = null }) {
  const dir = mkdtempSync(join(tmpdir(), "mp-clip-"));
  try {
    // From the song archive when the server has the file (no YouTube request).
    const src = localFile || (await downloadSource(p, dir, ytdlp, ytdlpArgs));
    if (p.voice) return await voiceClip(p, src, dir, ffmpeg);
    // Cover art is optional: the clip still works without it.
    let cover = null;
    try {
      const r = await fetch(`https://i.ytimg.com/vi/${p.id}/hqdefault.jpg`, {
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) {
        cover = join(dir, "cover.jpg");
        writeFileSync(cover, Buffer.from(await r.arrayBuffer()));
      }
    } catch {
      cover = null;
    }
    const out = join(dir, "clip.mp3");
    const fadeOut = Math.max(0, p.dur - 1);
    await run(
      ffmpeg,
      [
        "-hide_banner", "-loglevel", "error", "-y",
        ...(p.full ? [] : ["-ss", String(p.start)]),
        "-i", src,
        ...(cover ? ["-i", cover] : []),
        "-map", "0:a",
        ...(cover
          ? ["-map", "1:v", "-c:v", "mjpeg", "-vf", "crop=ih:ih", "-disposition:v", "attached_pic",
             "-metadata:s:v", "title=Cover"]
          : []),
        ...(p.full
          ? []
          : ["-t", String(p.dur), "-af", `afade=t=in:d=0.4,afade=t=out:st=${fadeOut}:d=1`]),
        "-c:a", "libmp3lame", "-b:a", "160k",
        "-id3v2_version", "3",
        "-metadata", `title=${p.title}`,
        ...(p.artist ? ["-metadata", `artist=${p.artist}`] : []),
        out,
      ],
      60_000,
    );
    if (statSync(out).size < 10_000) throw new Error("clip too small");
    const safe = `${p.artist ? p.artist + " - " : ""}${p.title}`.replace(/[\/\\:*?<>|]/g, "").slice(0, 100);
    return { dir, file: out, name: p.full ? `${safe}.mp3` : `${safe} (clip).mp3`, mime: "audio/mpeg" };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

/** The voice-message form: mono 48 kHz Opus in Ogg, no metadata, no cover. */
async function voiceClip(p, src, dir, ffmpeg) {
  const out = join(dir, "voice.ogg");
  const fadeOut = Math.max(0, p.dur - 1);
  await run(
    ffmpeg,
    [
      "-hide_banner", "-loglevel", "error", "-y",
      "-ss", String(p.start),
      "-i", src,
      "-map", "0:a", "-vn", "-map_metadata", "-1",
      "-t", String(p.dur), "-af", `afade=t=in:d=0.4,afade=t=out:st=${fadeOut}:d=1`,
      "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "64k", "-application", "audio",
      out,
    ],
    60_000,
  );
  if (statSync(out).size < 5_000) throw new Error("clip too small");
  return { dir, file: out, name: "voice-message.ogg", mime: "audio/ogg" };
}
