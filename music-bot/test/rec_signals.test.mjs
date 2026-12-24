import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_WEIGHTS, artistKey, audioScore, audioSim, blend, camelot, effectiveYtWeight, familiarFactor, keySim, mmr,
  moodFactor, moodFit, oursConfidence, oursMax, oursScore, popScore, popularityFactor, soundProfile, tagIdf, tagSim,
  tempoSim, timbreSim, userLangFactor, weightsFromEnv, ytEdgeScore, ytWeightFromEnv, langMatch, songLang,
} from "../src/rec_signals.js";
import { decodeNeighbors, encodeNeighbors } from "../src/rec_neighbors.js";
import { sound } from "./rec_fixture.mjs";

const near = (a, b, msg = "") => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b} ${msg}`);

test("camelot wheel and harmonic compatibility", () => {
  assert.deepEqual(camelot("C", "major"), { n: 8, major: true });
  assert.deepEqual(camelot("A", "minor"), { n: 8, major: false });
  assert.deepEqual(camelot("G", "major"), { n: 9, major: true });
  assert.deepEqual(camelot("E", "minor"), { n: 9, major: false });
  assert.deepEqual(camelot("F", "major"), { n: 7, major: true });
  assert.deepEqual(camelot("Db", "major"), camelot("C#", "major"));
  assert.equal(camelot("H", "major"), null);
  assert.equal(camelot("C", null), null);
  assert.equal(keySim(camelot("C", "major"), camelot("C", "major")), 1);
  assert.equal(keySim(camelot("C", "major"), camelot("A", "minor")), 0.8, "relative minor");
  assert.equal(keySim(camelot("C", "major"), camelot("G", "major")), 0.8, "a fifth apart");
  assert.equal(keySim(camelot("B", "major"), camelot("F", "major")), 0.4, "wrap-around 1B vs 7B");
  assert.equal(keySim(camelot("B", "major"), camelot("F#", "major")), 0.8, "1B next to 2B");
  assert.equal(keySim(null, camelot("C", "major")), null);
});

test("tempo: half and double time are the same groove; 25% apart is nothing", () => {
  assert.equal(tempoSim(120, 120), 1);
  near(tempoSim(120, 60), 1);
  near(tempoSim(70, 140), 1);
  near(tempoSim(100, 125), 0);
  assert.ok(tempoSim(100, 110) > 0.5 && tempoSim(100, 110) < 1);
  assert.equal(tempoSim(null, 100), null);
});

test("audio similarity: identical 1, opposite lower; missing analysis null; audioScore stretches the top", () => {
  const a = soundProfile(sound(0.8));
  const b = soundProfile(sound(0.78));
  const c = soundProfile(sound(0.1, { bpm: 70, key: "F#", scale: "major" }));
  near(audioSim(a, a), 1);
  assert.ok(audioSim(a, b) > 0.95);
  assert.ok(audioSim(a, c) < 0.5);
  assert.equal(audioSim(a, null), null);
  assert.equal(soundProfile({ energy: 0.5 }), null, "fewer than 4 features");
  assert.equal(timbreSim(new Float32Array([NaN, NaN, NaN, NaN, 1]), new Float32Array([1, 1, 1, 1, 1])), null);
  near(audioScore(0.8), 0);
  assert.equal(audioScore(1), 1);
  near(audioScore(0.9), 0.5);
  assert.equal(audioScore(null), 0);
});

test("tag similarity: weighted cosine with idf; noise tags ignored", () => {
  const a = [{ tag: "persian pop", weight: 1 }, { tag: "pop", weight: 0.6 }, { tag: "seen live", weight: 1 }];
  const b = [{ tag: "Persian Pop", weight: 0.9 }, { tag: "seen live", weight: 1 }];
  const c = [{ tag: "metal", weight: 1 }];
  assert.ok(tagSim(a, b) > 0.8);
  assert.equal(tagSim(a, c), 0);
  assert.equal(tagSim([], b), 0);
  assert.equal(tagSim([{ tag: "seen live", weight: 1 }], [{ tag: "seen live", weight: 1 }]), 0, "noise only");
  // A common tag (low idf) counts less than a rare one.
  const idf = new Map([["pop", 0.2], ["persian pop", 1]]);
  const onlyPop = [{ tag: "pop", weight: 1 }];
  assert.ok(tagSim(a, onlyPop, idf) < tagSim(a, onlyPop));
  assert.ok(tagIdf(10, 100_000) > tagIdf(50_000, 100_000));
  assert.equal(tagIdf(0, 100), 1);
  assert.ok(tagIdf(100_000, 100_000) >= 0.2);
});

test("language: script, Persian artists, matching", () => {
  assert.equal(songLang("گل گلدون", "Googoosh"), "fa");
  assert.equal(songLang("Hello", "Adele"), "en");
  assert.equal(songLang("Hello", "Someone", true), "fa", "a known Persian artist");
  assert.equal(langMatch("fa", "fa"), 1);
  assert.equal(langMatch("fa", null), 1);
  assert.equal(langMatch("fa", "ar"), 0.8);
  assert.equal(langMatch("fa", "en"), 0.55);
});

test("ours score: weights, audio counts half without support, lang multiplies", () => {
  const w = DEFAULT_WEIGHTS;
  near(oursScore({ co: 1 }, w), w.co);
  near(oursScore({ audio: 1 }, w), w.audio * 0.5, "sound alone is weak");
  near(oursScore({ audio: 1, tag: 0.5 }, w), w.audio + w.tag * 0.5);
  near(oursScore({ co: 1, lang: 0.5 }, w), w.co * 0.5);
  near(oursMax(w), w.co + w.ext + w.tag + w.artist + w.audio);
  assert.equal(oursScore({}, w), 0);
});

test("confidence and YouTube's share: nothing known = YouTube only; strong signals = the base share", () => {
  assert.equal(oursConfidence([]), 0);
  assert.equal(oursConfidence([{ artist: 1 }, { artist: 1 }]), 0, "the artist's own songs don't count");
  near(oursConfidence(Array.from({ length: 5 }, () => ({ co: 0.5 }))), 1);
  assert.ok(oursConfidence([{ co: 0.5 }]) > oursConfidence([{ tag: 0.5 }]));
  assert.equal(effectiveYtWeight(0.35, 0), 1);
  assert.equal(effectiveYtWeight(0.35, 1), 0.35);
  near(effectiveYtWeight(0.35, 0.5), 0.675);
  assert.equal(effectiveYtWeight(0, 1), 0);
});

test("blend: sources and the agreement bonus", () => {
  assert.deepEqual(blend(1, 0, 0.35).source, "ours");
  assert.deepEqual(blend(0, 1, 0.35).source, "youtube");
  assert.deepEqual(blend(0.5, 0.5, 0.35).source, "both");
  near(blend(1, 0, 0.35).score, 0.65);
  near(blend(0, 1, 0.35).score, 0.35);
  near(blend(1, 1, 0.35).score, 1.1, "both lists agree: +10%");
  assert.equal(blend(0.04, 0.03, 0.5).source, "ours", "too weak to call both");
  assert.equal(ytEdgeScore("related", 0), 1);
  assert.ok(ytEdgeScore("next", 0) < ytEdgeScore("related", 0));
  assert.ok(ytEdgeScore("related", 10) < ytEdgeScore("related", 1));
});

test("env knobs: REC_YT_WEIGHT and REC_W_*", () => {
  assert.equal(ytWeightFromEnv({}), 0.35);
  assert.equal(ytWeightFromEnv({ REC_YT_WEIGHT: "0.6" }), 0.6);
  assert.equal(ytWeightFromEnv({ REC_YT_WEIGHT: "7" }), 1);
  assert.equal(ytWeightFromEnv({ REC_YT_WEIGHT: "x" }), 0.35);
  assert.equal(ytWeightFromEnv({ REC_YT_WEIGHT: "" }), 0.35);
  const w = weightsFromEnv({ REC_W_CO: "2", REC_W_AUDIO: "-1", REC_W_TAG: "nope" });
  assert.equal(w.co, 2);
  assert.equal(w.audio, DEFAULT_WEIGHTS.audio);
  assert.equal(w.tag, DEFAULT_WEIGHTS.tag);
});

test("moods, discovery, popularity and language factors", () => {
  const calm = { relaxed: 0.9, aggressive: 0.1, energy: 0.1, acoustic: 0.8, arousal: 0.1, instrumental: 0.7, party: 0.1, happy: 0.3, valence: 0.3, sad: 0.4 };
  const loud = { relaxed: 0.1, aggressive: 0.9, energy: 0.95, acoustic: 0.1, arousal: 0.9, instrumental: 0.1, party: 0.8, danceability: 0.9, happy: 0.7, valence: 0.7, sad: 0.1 };
  assert.ok(moodFit(calm, "chill") > moodFit(loud, "chill"));
  assert.ok(moodFit(loud, "energy") > moodFit(calm, "energy"));
  assert.ok(moodFit(calm, "sleep") > moodFit(loud, "sleep"));
  assert.ok(moodFit(loud, "party") > moodFit(calm, "party"));
  assert.equal(moodFit(null, "chill"), null);
  assert.equal(moodFit(calm, "unknown"), null);
  assert.equal(moodFactor(calm, []), 1);
  assert.equal(moodFactor(null, ["chill"]), 1);
  assert.ok(moodFactor(calm, ["chill"]) > 1.2 && moodFactor(loud, ["chill"]) < 1);
  // Familiar (0) likes known artists and popular songs; adventurous (1) the opposite.
  assert.ok(familiarFactor(true, 0) > familiarFactor(false, 0));
  assert.ok(familiarFactor(true, 1) < familiarFactor(false, 1));
  assert.ok(popularityFactor(1, 0) > popularityFactor(0, 0));
  assert.ok(popularityFactor(1, 1) < popularityFactor(0, 1));
  near(popularityFactor(0.9, 0.4), 1, "neutral at the default");
  assert.equal(popScore(0), 0);
  assert.ok(popScore(1e6) > popScore(1e3));
  // Languages: chosen = strict; learned = soft.
  assert.equal(userLangFactor("en", { langs: new Set(["fa"]) }), 0);
  assert.equal(userLangFactor("fa", { langs: new Set(["fa"]) }), 1);
  assert.equal(userLangFactor(null, { langs: new Set(["fa"]) }), 0.8);
  const share = new Map([["fa", 8], ["en", 2]]);
  assert.equal(userLangFactor("fa", { share }), 1);
  near(userLangFactor("en", { share }), 0.4 + 0.6 * 0.25);
  near(userLangFactor("tr", { share }), 0.4);
  assert.equal(userLangFactor("tr", {}), 1);
});

test("mmr: per-artist cap, redundancy spreads the list, stable order", () => {
  const items = [
    { id: 1, score: 1, artistKey: "a" }, { id: 2, score: 0.99, artistKey: "a" }, { id: 3, score: 0.98, artistKey: "a" },
    { id: 4, score: 0.9, artistKey: "b" }, { id: 5, score: 0.5, artistKey: "" }, { id: 6, score: 0.4, artistKey: "" },
  ];
  assert.deepEqual(mmr(items, { limit: 10, perArtist: 2 }).map((x) => x.id), [1, 2, 4, 5, 6]);
  // Redundant with the first pick (same group): the other group's item comes first.
  const group = (x) => (x.id <= 3 ? "g1" : "g2");
  const out = mmr(items, { limit: 3, lambda: 0.5, perArtist: 9, redundancy: (a, b) => (group(a) === group(b) ? 1 : 0) });
  assert.deepEqual(out.map((x) => x.id), [1, 4, 2]);
  assert.deepEqual(mmr([], { limit: 3 }), []);
  assert.equal(artistKey("Ebi, Googoosh"), "ebi");
  assert.equal(artistKey(null), "");
});

test("neighbour rows encode compactly and decode to the same parts (2 decimals)", () => {
  const list = [
    { id: "abcdefghijk", parts: { audio: 0.934, tag: 0.5, lang: 1 } },
    { id: "bcdefghijkl", parts: { artist: 1, ext: 0.123, lang: 0.55 } },
    { id: "bad", parts: { co: 1 } },
  ];
  const text = encodeNeighbors(list);
  assert.equal(text, "abcdefghijk,93,50,,,;bcdefghijkl,,,100,12,55;bad,,,,,");
  const back = decodeNeighbors(text);
  assert.deepEqual(back, [
    { id: "abcdefghijk", parts: { audio: 0.93, tag: 0.5, lang: 1 } },
    { id: "bcdefghijkl", parts: { artist: 1, ext: 0.12, lang: 0.55 } },
  ]);
  assert.deepEqual(decodeNeighbors(""), []);
  assert.ok(text.length / 2 < 40, "about 30 bytes a neighbour");
});
