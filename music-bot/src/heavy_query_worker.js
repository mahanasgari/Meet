// Runs one heavy read-only query on a worker thread, so the main thread's
// event loop is never blocked by it (a 90 s scan froze home before).
// workerData: {file, sql, args}. Answers {ok, rows, ms} or {ok:false, error}.
import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";

if (parentPort && workerData?.file) {
  const db = new DatabaseSync(workerData.file, { readOnly: true });
  try {
    const t = Date.now();
    const rows = db.prepare(workerData.sql).all(...(workerData.args || []));
    parentPort.postMessage({ ok: true, rows, ms: Date.now() - t });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: e.message });
  } finally {
    db.close();
  }
}
