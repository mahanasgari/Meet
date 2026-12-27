// Big jobs (catalog walks, tiles, statistics): one at a time, and only when
// the container has the memory for it. A job that finds no room waits for
// some; after half an hour it is left out until its next turn.
//
// Each runs in a process of its own (heavy_job_main.js), not on a thread of
// the server: a thread that fills its heap ends the whole process, and what
// it used isn't all given back. The system ends a job before the server.
import { fork } from "node:child_process";
import { setPriority } from "node:os";
import { fileURLToPath } from "node:url";
import { downloaders, giveWay } from "./child.js";

const LOOK_AGAIN_MS = 15_000;
const GIVE_UP_MS = 30 * 60_000;
/** Longer than this it hangs (the longest takes about 10 minutes): the others get their turn. */
const LONGEST_MS = 60 * 60_000;
const MAIN = fileURLToPath(new URL("./heavy_job_main.js", import.meta.url));

export class HeavyJobs {
  constructor({ freeMb = () => downloaders.spareMb(), lookAgainMs = LOOK_AGAIN_MS, giveUpMs = GIVE_UP_MS, longestMs = LONGEST_MS } = {}) {
    this.freeMb = freeMb;
    this.lookAgainMs = lookAgainMs;
    this.giveUpMs = giveUpMs;
    this.longestMs = longestMs;
    this.chain = Promise.resolve();
    this.running = null;
  }

  /**
   * Runs the worker script [file] (a URL; with eval its text) when its turn
   * comes; resolves with its first message. [heapMb]: it may not grow over
   * this. [needMb]: free memory it needs to start (what it usually takes, not
   * its worst).
   */
  run(name, file, { heapMb, needMb = heapMb, ...options }) {
    const job = this.chain.then(() => this.#start(name, file, heapMb, needMb, options));
    this.chain = job.catch(() => undefined);
    return job;
  }

  async #start(name, file, heapMb, needMb, options) {
    const until = Date.now() + this.giveUpMs;
    while (this.freeMb() < needMb) {
      if (Date.now() >= until) throw new Error(`${name}: left out, no ${needMb} MB free`);
      await new Promise((r) => setTimeout(r, this.lookAgainMs).unref());
    }
    this.running = name;
    let grows = null;
    try {
      return await new Promise((resolve, reject) => {
        let answer;
        let error = null;
        const child = fork(MAIN, [], { execArgv: [`--max-old-space-size=${heapMb}`], serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"] });
        giveWay(child, 950);
        downloaders.beside.add((grows = { pid: child.pid, mb: needMb }));
        try {
          setPriority(child.pid, 10);
        } catch {
          // already gone, or not allowed here
        }
        let said = "";
        child.stderr.on("data", (d) => (said = (said + d).slice(0, 2000)));
        const timer = setTimeout(() => {
          error ??= new Error(`${name}: took too long`);
          child.kill("SIGKILL");
        }, this.longestMs);
        timer.unref();
        child.on("error", (e) => (error ??= e));
        child.on("message", (m) => (m.error ? (error = new Error(`${name}: ${m.error}`)) : (answer = m)));
        child.send({ file: String(file), options, heapMb }, (e) => e && (error ??= e));
        // Its memory is back only when it has ended (its answer may still be on its way).
        const read = new Promise((r) => child.once("disconnect", r));
        child.on("close", async (code, signal) => {
          clearTimeout(timer);
          if (child.connected) await read;
          if (answer) resolve(answer.message);
          else reject(error || new Error(`${name}: ended without an answer (${/out of memory/i.test(said) ? "out of memory" : signal || code})`));
        });
      });
    } finally {
      downloaders.beside.delete(grows);
      this.running = null;
    }
  }
}

export const heavyJobs = new HeavyJobs();
