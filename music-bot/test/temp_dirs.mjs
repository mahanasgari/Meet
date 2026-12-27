// mkdtempSync for tests: the folder goes when the test file ends. (/tmp is
// memory on many machines.)
import { mkdtempSync as make, rmSync } from "node:fs";

const made = [];
process.on("exit", () => {
  for (const dir of made) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // still in use by something: left behind
    }
  }
});

export function mkdtempSync(prefix, options) {
  const dir = make(prefix, options);
  made.push(dir);
  return dir;
}
