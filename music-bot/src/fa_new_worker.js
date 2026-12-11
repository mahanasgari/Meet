// Builds "New in Persian" (fa_new.js) on a worker thread with a read-only
// connection, so the 20 s catalog scan never blocks the server.
import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { buildPersianNew } from "./fa_new.js";

if (parentPort && workerData?.file) {
  const db = new DatabaseSync(workerData.file, { readOnly: true });
  try {
    const t = Date.now();
    const list = buildPersianNew(db);
    parentPort.postMessage({ ok: true, list, ms: Date.now() - t });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: e.message });
  } finally {
    db.close();
  }
}
