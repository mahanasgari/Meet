// Finds the Persian artists (persian.js) on a worker thread with a read-only
// connection: it walks every artist, song title and similar-artist link,
// which takes a while on home's disk and would freeze the server.
import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { findPersianArtists } from "./persian.js";

const db = new DatabaseSync(workerData.file, { readOnly: true });
try {
  parentPort.postMessage({ ok: true, list: [...findPersianArtists(db)] });
} catch (e) {
  parentPort.postMessage({ ok: false, error: e.message });
} finally {
  db.close();
}
