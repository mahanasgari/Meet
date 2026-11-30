// One-off (2026-12-01): the artist crawl, borrowing other servers' YouTube
// Music relays, had its pages' songs queued as "interest" (what listeners
// opened): 404k of 405k queued interest jobs, each made within 2 minutes of
// the crawler fetching that artist's page. Put them back as crawl jobs
// (weighted by artist size, like the crawl does); the daily Persian pass then
// moves the Persian ones to the front.
// Run after the fix is deployed:
//   ssh bl-de 'docker exec -i music-bot node --input-type=module' < deploy/oneoff/demote-crawl-interest.mjs
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync("/shares/catalog/catalog.db");
db.exec("PRAGMA busy_timeout=10000");
const ids = db.prepare(`SELECT j.video_id,
  (SELECT MAX(COALESCE(a.subscribers,0)) FROM song_artists sa JOIN artists a ON a.id=sa.artist_id
    WHERE sa.video_id=j.video_id AND ABS(a.page_at - j.created_at) < 120000) subs
  FROM jobs j WHERE j.reason='interest' AND j.state='queued'`).all().filter((r) => r.subs != null);
console.log(`demoting ${ids.length} crawl-made interest jobs`);
const up = db.prepare("UPDATE jobs SET reason='crawl', weight=?, updated_at=? WHERE video_id=? AND state='queued' AND reason='interest'");
let n = 0;
for (let i = 0; i < ids.length; i += 2000) {
  db.exec("BEGIN IMMEDIATE");
  for (const r of ids.slice(i, i + 2000)) n += Number(up.run(Math.round(100 * Math.log10(r.subs + 10)), Date.now(), r.video_id).changes);
  db.exec("COMMIT");
  await new Promise((ok) => setTimeout(ok, 100)); // let the server write too
}
const left = db.prepare("SELECT COUNT(*) n FROM jobs WHERE reason='interest' AND state='queued'").get().n;
console.log(`done: ${n} moved to the crawl, ${left} real interest jobs left`);
