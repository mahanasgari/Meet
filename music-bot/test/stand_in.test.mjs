import { strict as assert } from "node:assert";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Catalog, baseTitle } from "../src/catalog.js";

const NOW = Date.UTC(2026, 11, 2, 12);
const open = () => new Catalog(join(mkdtempSync(join(tmpdir(), "si-")), "catalog.db"));
const names = new Set(["koorosh"]);

test("baseTitle: no feat, brackets or the artist's own name", () => {
  assert.equal(baseTitle("Befuckam (feat. Saaren, Arman Miladi & Mr. MP)", names), "befuckam");
  assert.equal(baseTitle("Befuckam - Koorosh Ft ( Arta & Sami Beigi )", names), "befuckam");
  assert.equal(baseTitle("Koorosh - Befuckam [Official Video]", names), "befuckam");
  assert.equal(baseTitle("Befuckam ft. Arta", names), "befuckam");
  assert.equal(baseTitle("Another Song", names), "another song");
});

test("an unavailable song plays another archived copy of the same song", () => {
  const c = open();
  const song = (videoId, title, durationS) => ({ videoId, title, durationS, artists: [{ name: "Koorosh", id: "UCk" }] });
  c.saveArtistPage("UCk", {
    name: "Koorosh",
    songs: [
      song("official001", "Befuckam (feat. Saaren & Mr. MP)", 300),
      song("single00001", "Befuckam", 301),
      song("liveversion", "Befuckam (Live)", 300),
      song("otherlength", "Befuckam", 360),
      song("othersong01", "Another", 300),
    ],
  }, NOW);
  for (const id of ["single00001", "liveversion", "otherlength", "othersong01"]) {
    c.stored(id, { msgId: 10, size: 1000, durationS: c.db.prepare("SELECT duration_s d FROM tracks WHERE video_id=?").get(id).d }, NOW);
  }
  c.failed("official001", "s1", "Sign in to confirm your age", { unavailable: true }, NOW);
  const claim = c.claim("official001", "s1", NOW);
  assert.equal(claim.action, "unavailable");
  assert.equal(claim.standIn.videoId, "single00001"); // not the live one, not 1 min longer
  assert.equal(claim.standIn.msgId, 10);
  // Nothing alike archived: plain unavailable.
  c.saveArtistPage("UCz", { name: "Z", songs: [{ videoId: "lonely00001", title: "Lonely", durationS: 200, artists: [{ name: "Z", id: "UCz" }] }] }, NOW);
  c.failed("lonely00001", "s1", "removed", { unavailable: true }, NOW);
  assert.equal(c.claim("lonely00001", "s1", NOW).standIn, null);
  c.close();
});
