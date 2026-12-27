import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../src/catalog.js";
import { discoverNew, discoverTrending, guessLang } from "../src/discover.js";

const DAY = 864e5;
const NOW = Date.UTC(2026, 5, 1, 12);
const id = (c) => c.repeat(11);

test("guessLang: persian / english / turkish", () => {
  assert.equal(guessLang("سلام", "گوگوش"), "fa");
  assert.equal(guessLang("Hello", "Adele"), "en");
  assert.equal(guessLang("Şarkı", "Tarkan"), "tr");
});

test("discoverNew prefers release_date and labels stored honestly", () => {
  const dir = mkdtempSync(join(tmpdir(), "disc-"));
  const catalog = new Catalog(join(dir, "c.db"));
  const A = id("A");
  const B = id("B");
  catalog.stored(A, { title: "Fresh Release", artist: "Band" });
  catalog.stored(B, { title: "Just Archived", artist: "Other" });
  catalog.db.prepare(
    `INSERT OR REPLACE INTO spotify_tracks(video_id, spotify_id, release_date, checked_at)
     VALUES(?,?,?,?)`,
  ).run(A, "sp1", "2026-05-20", NOW);
  catalog.db.prepare("UPDATE songs SET stored_at=? WHERE video_id=?").run(NOW - DAY, A);
  catalog.db.prepare("UPDATE songs SET stored_at=? WHERE video_id=?").run(NOW - 2 * DAY, B);

  const items = discoverNew(catalog, { limit: 10, now: NOW });
  assert.ok(items.some((x) => x.id === `yt_${A}` && x.dateKind === "release"));
  const archived = items.find((x) => x.id === `yt_${B}`);
  assert.ok(archived);
  assert.equal(archived.dateKind, "stored");
  catalog.close();
  rmSync(dir, { recursive: true, force: true });
});

test("discoverTrending scores recent growth over lifetime", () => {
  const dir = mkdtempSync(join(tmpdir(), "disc-"));
  const catalog = new Catalog(join(dir, "c.db"));
  const HOT = id("H");
  const OLD = id("O");
  catalog.stored(HOT, { title: "Rising", artist: "NewAct" });
  catalog.stored(OLD, { title: "Classic", artist: "OldAct" });
  // Classic: many plays last month only (outside 14d) — should not dominate.
  catalog.recordPlays([
    ...[20, 25, 30, 35].map((d) => ({ videoId: OLD, uid: "u1", at: NOW - d * DAY, source: "disk" })),
    ...[20, 25, 30].map((d) => ({ videoId: OLD, uid: "u2", at: NOW - d * DAY, source: "disk" })),
    // Rising: burst this week
    { videoId: HOT, uid: "u1", at: NOW - DAY, source: "disk" },
    { videoId: HOT, uid: "u2", at: NOW - DAY, source: "disk" },
    { videoId: HOT, uid: "u3", at: NOW - 2 * DAY, source: "disk" },
  ]);

  const { items, mode } = discoverTrending(catalog, { limit: 10, now: NOW, windowMs: 7 * DAY });
  assert.ok(mode === "growth" || mode === "recent_plays");
  assert.ok(items.length >= 1);
  assert.equal(items[0].id, `yt_${HOT}`);
  catalog.close();
  rmSync(dir, { recursive: true, force: true });
});

test("New: the same songs in the same order as ranking every stored song", () => {
  const c = new Catalog(":memory:");
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  const now = 1.8e12;
  c.db.exec("BEGIN");
  const song = c.db.prepare("INSERT INTO songs(video_id,status,title,artist,stored_at,created_at) VALUES(?,?,?,?,?,0)");
  const sp = c.db.prepare("INSERT INTO spotify_tracks(video_id,spotify_id,release_date) VALUES(?,?,?)");
  for (let i = 0; i < 3000; i++) {
    const id = `v${String(i).padStart(10, "0")}`;
    song.run(id, pick(["stored", "stored", "pending"]), pick([`T ${i}`, `T ${i}`, "", " Unknown ", null]), `A ${i}`, pick([now - i * 1e8, null]));
    if (i % 40 === 0) sp.run(id, pick(["x", null]), pick(["2024-01-02", "2025", "19", null, `2023-05-${10 + (i % 19)}`]));
  }
  c.db.exec("COMMIT");
  const all = c.db.prepare(`SELECT s.video_id, s.stored_at, sp.release_date r FROM songs s
    LEFT JOIN spotify_tracks sp ON sp.video_id = s.video_id AND sp.spotify_id IS NOT NULL
    WHERE s.status='stored' AND s.title IS NOT NULL AND TRIM(s.title) != '' AND NOT (LOWER(TRIM(s.title)) IN ('unknown','untitled','n/a','na'))
      AND ((sp.release_date IS NOT NULL AND length(sp.release_date) >= 4) OR (s.stored_at IS NOT NULL AND s.stored_at >= ?))
    ORDER BY CASE WHEN sp.release_date IS NOT NULL THEN 0 ELSE 1 END, COALESCE(sp.release_date,'') DESC, s.stored_at DESC LIMIT 200`);
  for (const limit of [5, 60]) {
    const want = all.all(now - 90 * 864e5).slice(0, limit).map((r) => [r.r?.length >= 4 ? r.r : null, r.stored_at]);
    const got = discoverNew(c, { limit, now }).map((x) => x.id.slice(3));
    const facts = c.db.prepare("SELECT s.stored_at, sp.release_date r, sp.spotify_id sid FROM songs s LEFT JOIN spotify_tracks sp ON sp.video_id=s.video_id WHERE s.video_id=?");
    assert.deepEqual(got.map((id) => { const f = facts.get(id); return [f.sid && f.r?.length >= 4 ? f.r : null, f.stored_at]; }), want);
  }
});
