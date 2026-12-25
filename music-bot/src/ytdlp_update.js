// Keeps yt-dlp current without `yt-dlp -U` (which asks the GitHub API and
// gets rate-limited on shared server addresses). The latest tag comes from
// the releases/latest redirect, the file from the plain download URL; the
// new binary must report the expected version before it replaces the old,
// and match the release's published SHA2-256SUMS (a damaged or swapped
// download is never run: the version check runs the file).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const RELEASES = "https://github.com/yt-dlp/yt-dlp/releases";

/** "https://github.com/yt-dlp/yt-dlp/releases/tag/2026.10.02" → "2026.10.02". */
export function tagFromLocation(loc) {
  const m = /\/releases\/tag\/([0-9]{4}\.[0-9]{2}\.[0-9]{2}(?:\.[0-9]+)?)\/?$/.exec(String(loc || ""));
  return m ? m[1] : null;
}

export async function latestVersion() {
  const r = await fetch(`${RELEASES}/latest`, { redirect: "manual", signal: AbortSignal.timeout(20_000) });
  return tagFromLocation(r.headers.get("location"));
}

/** The sha256 (hex) SHA2-256SUMS lists for [name], or null. */
export function sumFor(sums, name) {
  for (const line of String(sums || "").split("\n")) {
    const m = /^([a-f0-9]{64})\s+\*?(\S+)\s*$/i.exec(line.trim());
    if (m && m[2] === name) return m[1].toLowerCase();
  }
  return null;
}

/** Is [buf] the file SHA2-256SUMS of release [tag] lists as yt-dlp? */
export async function checksumOk(buf, tag, { fetchImpl = fetch } = {}) {
  const r = await fetchImpl(`${RELEASES}/download/${tag}/SHA2-256SUMS`, { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`SHA2-256SUMS HTTP ${r.status}`);
  const want = sumFor(await r.text(), "yt-dlp");
  if (!want) throw new Error("yt-dlp not in SHA2-256SUMS");
  return createHash("sha256").update(buf).digest("hex") === want;
}

function runVersion(bin) {
  return new Promise((resolve) => {
    const c = spawn(bin, ["--version"], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    const t = setTimeout(() => c.kill("SIGKILL"), 30_000);
    c.stdout.on("data", (d) => (out += d));
    c.on("error", () => resolve(null));
    c.on("close", () => {
      clearTimeout(t);
      resolve(out.trim() || null);
    });
  });
}

/**
 * Updates the yt-dlp at [target] to the latest release when it's older.
 * Returns { installed, latest, updated, error }.
 */
export async function updateYtdlp(target, installed) {
  const out = { installed, latest: null, updated: false, error: null };
  try {
    accessSync(dirname(target), constants.W_OK);
  } catch {
    out.error = "not writable";
    return out;
  }
  try {
    out.latest = await latestVersion();
    if (!out.latest) throw new Error("no latest tag");
    if (out.latest === installed) return out;
    const r = await fetch(`${RELEASES}/download/${out.latest}/yt-dlp`, { signal: AbortSignal.timeout(120_000) });
    if (!r.ok) throw new Error(`download HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 1_000_000) throw new Error("download too small");
    if (!(await checksumOk(buf, out.latest))) throw new Error("checksum mismatch");
    const tmp = join(dirname(target), ".yt-dlp.new");
    writeFileSync(tmp, buf);
    chmodSync(tmp, 0o755);
    const v = await runVersion(tmp);
    if (v !== out.latest) {
      rmSync(tmp, { force: true });
      throw new Error(`new binary says ${v}`);
    }
    renameSync(tmp, target);
    out.installed = v;
    out.updated = true;
  } catch (e) {
    out.error = String(e?.message || e).slice(0, 120);
  }
  return out;
}
