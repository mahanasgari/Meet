// The process of one heavy job (heavy_jobs.js): runs the worker script it is
// sent, passes on the first answer, and ends. Ends too when the server does.
import { Worker } from "node:worker_threads";

const send = (m) => process.send(m, () => process.exit(0));
process.on("disconnect", () => process.exit(0));
process.once("message", ({ file, options, heapMb }) => {
  let answered = false;
  const say = (m) => {
    if (!answered) send(m);
    answered = true;
  };
  const w = new Worker(options.eval ? file : new URL(file), { ...options, resourceLimits: { ...options.resourceLimits, maxOldGenerationSizeMb: heapMb } });
  let message;
  let has = false;
  w.once("message", (m) => ((message = m), (has = true)));
  w.once("error", (e) => say({ error: String(e?.message || e) }));
  w.once("exit", () => say(has ? { message } : { error: "ended without an answer" }));
});
