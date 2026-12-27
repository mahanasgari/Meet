// Long work done in small steps (generators), so other requests get their
// turn in between.

/** Runs [steps] to its end at once; its return value. */
export function runNow(steps) {
  for (;;) {
    const { done, value } = steps.next();
    if (done) return value;
  }
}

/** The same, at most about [ms] at a time. */
export async function runInSteps(steps, ms = 8) {
  const pause = () => new Promise((r) => setImmediate(r));
  await pause(); // whoever asked is answered first
  let t = performance.now();
  for (;;) {
    const { done, value } = steps.next();
    if (done) return value;
    if (performance.now() - t < ms) continue;
    await pause();
    t = performance.now();
  }
}
