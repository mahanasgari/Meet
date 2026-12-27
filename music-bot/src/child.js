// Programs this server starts (yt-dlp, ffmpeg). They share the container's
// memory with it, so two things are kept here: when memory runs out the system
// ends one of them and not the server, and only as many downloaders run side
// by side as fit, listeners first.
import { spawn as spawnChild } from "node:child_process";
import { writeFileSync } from "node:fs";
import { memoryFreeMb, memorySwapFreeMb, roomMb, treeMb, treePids } from "./memory.js";

/** spawn(), with the child (and what it starts) first in line when memory runs out. */
export function spawn(bin, args, options) {
  const child = spawnChild(bin, args, options);
  giveWay(child);
  return child;
}

/** The higher [score], the sooner the system ends [child] when memory runs out. */
export function giveWay(child, score = 900) {
  if (!child.pid || process.platform !== "linux") return;
  try {
    writeFileSync(`/proc/${child.pid}/oom_score_adj`, String(score));
  } catch {
    // already gone, or not allowed here
  }
}

/** Ends [child] and all it started: a JS runtime left alone would go on growing. */
export function killTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const others = treePids(child.pid).slice(1);
  child.kill("SIGKILL");
  for (const pid of others) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

/** Who waits for a download: a play, an answer on screen, a song fetched ahead, nobody. */
export const PLAY = 0;
export const ASK = 1;
export const AHEAD = 2;
export const BACKGROUND = 3;

/**
 * What one downloader needs, as measured on the servers: Python about 65 MB;
 * for some seconds at the start also a JS runtime of up to 300 MB, gone when
 * the song begins to come.
 */
const EACH_MB = 70;
const SOLVE_MB = 340;
/** What the server itself usually needs (only for how many at most; what fits is measured). */
const SERVER_MB = 260;
/** Memory a start must leave free: the only one, one beside others, one beside another start. */
const SPARE_ALONE_MB = 40;
const SPARE_MB = 60;
const SPARE_TWO_MB = 90;
/** At most this much of a start may go to the disk instead of memory. */
const SWAP_MB = 250;
/** After this a start may count as over without a word: its JS runtime came and went. */
const SOLVE_MS = 25_000;
const LOOK_MS = 500;
const PATIENCE_MS = 5_000;
const PEAK_MB = 100;
/** "No memory for a new song" is written down at most this often. */
const SAY_MS = 10 * 60_000;

const needMb = (solves) => (solves ? SOLVE_MB : EACH_MB);

/** How many may be at their start (at their biggest) side by side. */
export const solvesFor = (mb) => Math.max(1, Math.min(6, Math.floor((mb - SERVER_MB) / SOLVE_MB)));

/** How many downloaders fit beside the server, those at their start included. */
export const slotsFor = (mb) => {
  const n = solvesFor(mb);
  return Math.max(2, Math.min(8, n + Math.floor((mb - SERVER_MB - n * SOLVE_MB) / EACH_MB)));
};

export class BusyError extends Error {
  constructor() {
    super("server_busy");
    this.status = 503;
  }
}

/**
 * Places for downloaders. A place goes to the most urgent one waiting. Work
 * nobody waits for (AHEAD, BACKGROUND) leaves one place free for listeners,
 * and hands its place back when a listener needs it ([onYield]).
 *
 *   const slot = downloaders.slot(PLAY);
 *   await slot.ready();  // BusyError when it takes too long
 *   try { ...; slot.settled(); ... } finally { slot.release(); }
 *
 * A downloader is at its biggest at its start: one begins only when the memory
 * really free now holds it, together with what those still at their start may
 * yet take. settled() says that a start is over; [solves] false: never that big.
 */
export class Slots {
  /** [size] places; [extra]: more for listeners. [starts]: at their start at once, for the rest. */
  constructor({ size = slotsFor(roomMb()), starts = solvesFor(roomMb()), extra = 0, freeMb = memoryFreeMb, swapMb = freeMb === memoryFreeMb ? memorySwapFreeMb : () => 0, solveMs = SOLVE_MS, log = null, clock = () => performance.now() } = {}) {
    this.size = size;
    this.starts = starts;
    this.extra = extra;
    this.freeMb = freeMb;
    this.swapMb = swapMb;
    this.solveMs = solveMs;
    this.log = log;
    this.clock = clock;
    this.saidAt = -Infinity;
    /** @type {Set<Slot>} */
    this.running = new Set();
    /** @type {Set<Slot>} waiting, oldest first */
    this.waiting = new Set();
    /** @type {Set<{pid: number, mb: number}>} other big programs and what they may grow to */
    this.beside = new Set();
    this.stats = { started: 0, waited: 0, yielded: 0, refused: 0 };
  }

  slot(level, { onYield = null, solves = true } = {}) {
    return new Slot(this, level, onYield, solves);
  }

  /** Could work of this [level] start right now? */
  hasRoom(level = BACKGROUND, solves = true) {
    if (level < AHEAD) return this.running.size < this.size + this.extra && this.#fits(solves);
    return this.running.size < this.size - 1 && (!solves || this.solving < this.starts) && !this.#listeners().length && this.#fits(solves);
  }

  /** How many are at their start. */
  get solving() {
    return [...this.running].filter((s) => s.solving).length;
  }

  /** Listeners in line for a start. */
  get line() {
    return this.#listeners().filter((s) => s.solves).length;
  }

  /** What other big programs may still take. */
  get #besideMb() {
    let mb = 0;
    for (const p of this.beside) mb += Math.max(0, p.mb - treeMb(p.pid));
    return mb;
  }

  /** Free memory less what those running may still take. */
  spareMb() {
    let free = this.freeMb();
    for (const s of this.running) if (s.growing) free -= Math.max(0, needMb(s.solves) - s.takenMb());
    return free - this.#besideMb;
  }

  #fits(solves) {
    // Two starts at once only in real memory: moved to the disk both would crawl.
    const swap = solves && this.solving ? 0 : Math.min(SWAP_MB, this.swapMb());
    return this.spareMb() + swap >= needMb(solves) + (this.solving ? SPARE_TWO_MB : this.running.size ? SPARE_MB : SPARE_ALONE_MB);
  }

  /** Could it start once the others are done? (No: a server with more memory should do it.) */
  canStart(solves = true) {
    const [free, swap, beside] = [this.freeMb(), Math.min(SWAP_MB, this.swapMb()), this.#besideMb];
    let held = 0;
    for (const s of this.running) held += s.takenMb();
    const need = needMb(solves) + SPARE_ALONE_MB;
    const ok = free + held + swap - beside >= need;
    if (!ok && solves) this.#say({ free, held, swap, beside, need });
    return ok;
  }

  /** A download runs here: there was room for one, and may be again when it is over. */
  get maySoon() {
    return [...this.running].some((s) => s.solves);
  }

  #say({ free, held, swap, beside, need }) {
    const now = this.clock();
    if (!this.log || now - this.saidAt < SAY_MS) return;
    this.saidAt = now;
    this.log(`[downloads] no memory for a new song: ${free} MB free, ${held} MB held by downloads, ${swap} MB swap to use, ${beside} MB kept for a big job; a start needs ${need} MB (server: ${roomMb()} MB)`);
  }

  /** Looks again while somebody waits: memory comes back without a word. */
  #watch() {
    this.watching ??= setInterval(() => {
      if (this.waiting.size) return this.next();
      clearInterval(this.watching);
      this.watching = null;
    }, LOOK_MS);
    this.watching.unref?.();
  }

  #listeners() {
    return [...this.waiting].filter((s) => s.level < AHEAD);
  }

  /** Starts whoever is next; asks work nobody waits for to make room for listeners. */
  next() {
    if (this.waiting.size) this.#watch();
    let short = false; // a listener waits for memory that work nobody waits for may hold
    let first = false; // ... and has waited for long: those that just came don't take the room before it
    const now = performance.now();
    for (const s of [...this.waiting].sort((a, b) => a.level - b.level)) {
      const long = now - s.since > PATIENCE_MS;
      if (first && !long) continue;
      if (this.hasRoom(s.level, s.solves)) s.start();
      else if (s.level < AHEAD && this.canStart(s.solves)) {
        short = true;
        first ||= long;
      }
    }
    const running = [...this.running];
    const full = (short && !running.some((s) => s.solving)) || running.length >= this.size;
    let need = this.#listeners().length - running.filter((s) => s.leaving).length;
    // With places free it is the start of another one that a listener waits for.
    for (const s of running.filter((x) => x.level >= AHEAD && !x.leaving && x.onYield && (full || x.solving)).sort((a, b) => b.solving - a.solving || b.level - a.level)) {
      if (need-- <= 0) break;
      s.leaving = true;
      this.stats.yielded++;
      s.onYield();
    }
  }
}

class Slot {
  constructor(slots, level, onYield, solves) {
    this.slots = slots;
    this.level = level;
    this.onYield = onYield;
    this.solves = solves;
    this.solving = false;
    this.growing = false; // hasn't taken all of its memory yet
    this.leaving = false;
    this.pid = null;
    this.most = 0;
    this.start = () => {};
  }

  /** The program [child] runs in this place (its memory is looked at). */
  uses(child) {
    this.pid = child?.pid ?? null;
  }

  /** MB it holds now, with all it started. */
  takenMb() {
    if (!this.pid) return this.growing ? 0 : EACH_MB;
    const mb = treeMb(this.pid);
    this.most = Math.max(this.most, mb);
    return mb;
  }

  /** Its start is over without a word: unknown inside, or its JS runtime has come and gone. */
  #look(begun) {
    const mb = this.pid ? this.takenMb() : 0;
    if (performance.now() - begun >= this.slots.solveMs && (!this.pid || this.most > mb + PEAK_MB)) this.settled();
  }

  /** Resolves with the place; BusyError after [waitMs], or when [signal] ends (the listener left). */
  ready({ waitMs = 30_000, signal = null } = {}) {
    const { slots } = this;
    return new Promise((resolve, reject) => {
      const end = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", giveUp);
        slots.waiting.delete(this);
      };
      const giveUp = () => {
        end();
        slots.stats.refused++;
        reject(new BusyError());
        slots.next(); // work held back by this one may go on
      };
      const timer = setTimeout(giveUp, waitMs);
      timer.unref?.();
      if (signal?.aborted) return void giveUp();
      signal?.addEventListener("abort", giveUp, { once: true });
      this.start = () => {
        end();
        slots.running.add(this);
        this.solving = this.solves;
        this.growing = true;
        const begun = performance.now();
        this.settling = setInterval(() => this.#look(begun), Math.min(1_000, slots.solveMs));
        this.settling.unref?.();
        slots.stats.started++;
        resolve(this);
      };
      this.since = performance.now();
      slots.waiting.add(this);
      slots.next();
      if (slots.waiting.has(this)) slots.stats.waited++;
    });
  }

  /** A listener now waits for this very work. */
  raise(level) {
    if (level >= this.level) return;
    this.level = level;
    if (this.slots.waiting.has(this)) this.slots.next();
  }

  /** Nobody waits for it any more: it gives way when a listener needs the place. */
  lower(level) {
    if (level <= this.level) return;
    this.level = level;
    this.slots.next();
  }

  /** Its start is over (the song is coming): the next one may begin. */
  settled() {
    clearInterval(this.settling);
    if (!this.growing) return;
    this.solving = this.growing = false;
    if (this.slots.running.has(this)) this.slots.next();
  }

  release() {
    clearInterval(this.settling);
    this.solving = this.growing = false;
    if (this.slots.running.delete(this)) this.slots.next();
  }
}

/** This server's downloaders. */
export const downloaders = new Slots({ extra: 4, log: (line) => console.log(line) });

/** Runs [fn] while holding a place. */
export async function withSlot(level, fn, { waitMs = 30_000, solves = true, slots = downloaders } = {}) {
  const slot = await slots.slot(level, { solves }).ready({ waitMs });
  try {
    return await fn();
  } finally {
    slot.release();
  }
}

/**
 * Runs yt-dlp for an answer (JSON, a link), in its turn. Never rejects:
 * { code, stdout, stderr, error } — error set when it didn't run to its end
 * (status 503: every place stayed taken; 504: took over [timeoutMs]).
 */
export async function runDownloader(bin, args, { level = ASK, waitMs = 20_000, timeoutMs = 45_000, timeoutError = "timeout", slots = downloaders } = {}) {
  let child = null;
  let error = null;
  const kill = () => {
    child?.stdout.destroy();
    child?.stderr.destroy();
    killTree(child);
  };
  const slot = slots.slot(level, {
    // A flat list or search is read without a JS runtime.
    solves: !args.includes("--flat-playlist"),
    onYield: () => {
      error = new BusyError();
      kill();
    },
  });
  try {
    await slot.ready({ waitMs });
  } catch (e) {
    return { code: -1, stdout: "", stderr: "", error: e };
  }
  const parts = [];
  let stderr = "";
  const timer = setTimeout(() => {
    error = Object.assign(new Error(timeoutError), { status: 504 });
    kill();
  }, timeoutMs);
  try {
    const code = await new Promise((resolve) => {
      child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
      slot.uses(child);
      child.stdout.on("data", (d) => parts.push(d));
      child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-8000)));
      child.on("error", (e) => {
        error ??= e;
        resolve(-1);
      });
      child.on("close", resolve);
    });
    return { code, stdout: Buffer.concat(parts).toString("utf8"), stderr, error };
  } catch (e) {
    return { code: -1, stdout: "", stderr, error: e }; // it couldn't be started
  } finally {
    clearTimeout(timer);
    slot.release();
  }
}
