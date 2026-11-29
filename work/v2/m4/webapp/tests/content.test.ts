// M4.7 C1 content-layer unit tests — chroma extraction/cosine novelty, raw groove +
// anti-drop breakdown, kick-return drop, false-drop suppression, YAMNet vocal hysteresis,
// fused arrangement shift with shared cooldowns, and the decision-layer cellBias /
// precision-floor hooks. CONTRACT-LEVEL behaviour only (no accuracy claims).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ContentAnalyzer, cosineDistance, extractChroma12, PACE_GROOVE_MS,
  type ContentCue, type SemanticFrame,
} from "../src/content.ts";
import { decideOnEvent, MushroomBody } from "../src/decision.ts";
import type { BandEnergy } from "../src/dsp.ts";
import type { GridCell, StructureEvent } from "../src/detector.ts";

const cell = (row: 1 | 2 | 3, col: 1 | 2 | 3): GridCell => ({ row, col });

const frame = (tMs: number, over: Partial<SemanticFrame> = {}): SemanticFrame => ({
  tMs, ready: true, music: 0.9, electronic: 0.1, vocalChant: 0.05, drums: 0.1,
  silence: 0.02, yamnetNovelty: 0.05, topClass: "Music", inferMs: 25, ...over,
});

/** M4.9.2 sustained-music entry: two clean music frames MUSIC_CONFIRM_MS (2000ms) apart. */
const primeMusic = (c: ContentAnalyzer, tEnd: number): void => {
  c.updateSemantic(frame(tEnd - 2000));
  c.updateSemantic(frame(tEnd));
};

// ── chroma extraction / cosine novelty ──────────────────────────────────────

test("extractChroma12: L1-normalised 12 bins, A4=440Hz peaks in bin 0, silence → zeros", () => {
  const sr = 48000;
  const fft = 2048;
  const freq = new Uint8Array(fft / 2);
  freq[19] = 255; // 19 × 23.44Hz ≈ 445Hz ≈ A4
  const chroma = extractChroma12(freq, sr, fft);
  assert.equal(chroma.length, 12);
  const sum = chroma.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9, `L1 norm (got ${sum})`);
  assert.equal(chroma.indexOf(Math.max(...chroma)), 0, "A pitch class");
  assert.ok(chroma[0] > 0.99);

  const silence = extractChroma12(new Uint8Array(fft / 2), sr, fft);
  assert.deepEqual(silence, new Array<number>(12).fill(0));
});

test("cosineDistance: identical → 0, orthogonal → 1, zero vector → 0, clamped", () => {
  assert.equal(cosineDistance([1, 0, 0], [1, 0, 0]), 0);
  assert.equal(cosineDistance([1, 0], [0, 1]), 1);
  assert.equal(cosineDistance([0, 0], [1, 0]), 0);
  assert.equal(cosineDistance([1, 0], [-1, 0]), 1, "clamped to 1");
  const d = cosineDistance([1, 0], [1, 1]);
  assert.ok(Math.abs(d - (1 - 1 / Math.sqrt(2))) < 1e-12);
});

// ── raw groove / breakdown / kick-return ────────────────────────────────────

test("ContentAnalyzer: bass collapse after a groove → breakdown cue with STATIC col-1 bias", () => {
  const c = new ContentAnalyzer();
  const cues: ContentCue[] = [];
  const pushLocal = (q: ContentCue | null): void => { if (q) cues.push(q); };
  const rawGroove: BandEnergy = { low: 0.6, mid: 0.2, high: 0.1 };
  const grooveParams = { density: 3.5, regularity: 0.6, novLow: 0.5, bpm: 128, cell: { row: 1 as const, col: 1 as const } };

  for (let t = 0; t <= 5000; t += 50) {
    pushLocal(c.updateSample({ tMs: t, raw: rawGroove, ...grooveParams }));
  }
  assert.equal(cues.length, 0, "steady groove emits nothing");

  const rawBroken: BandEnergy = { low: 0.05, mid: 0.15, high: 0.08 };
  const brokenParams = { density: 1.2, regularity: 0.3, novLow: 0.4, bpm: 128 as number | null, cell: cell(2, 1) };
  let t = 5050;
  for (; t <= 8400; t += 50) {
    pushLocal(c.updateSample({ tMs: t, raw: rawBroken, ...brokenParams }));
  }
  const bd = cues.find((q) => q.cueKind === "breakdown");
  assert.ok(bd, "expected a breakdown cue");
  assert.deepEqual(bd.cellBias, [0.55, 0, 0, 0.55, 0, 0, 0.55, 0, 0], "STATIC col 1 bias");
  assert.equal(bd.event.type, "section");
  assert.equal(bd.event.reason, "C1 BREAKDOWN anti-drop");
  assert.ok(Math.abs(bd.event.confidence - 0.72) < 1e-9);
  assert.equal(c.inBreakdown, true);
  assert.equal(cues.filter((q) => q.cueKind === "breakdown").length, 1, "breakdown fires once");

  const kick: BandEnergy = { low: 0.6, mid: 0.2, high: 0.1 };
  pushLocal(c.updateSample({ tMs: t, raw: kick, ...grooveParams }));
  const dr = cues.find((q) => q.cueKind === "drop-return");
  assert.ok(dr, "kick return after the dip must emit drop-return");
  assert.deepEqual(dr.cellBias, [0, 0.55, 0.55, 0, 0, 0, 0, 0, 0], "LOW-MEDIUM / LOW-ACTIVE bias");
  assert.equal(dr.event.type, "drop");
  assert.equal(dr.event.reason, "C1 DROP kick-return");
  assert.equal(c.inBreakdown, false, "drop-return clears the breakdown");
  assert.equal(c.state().lastCue, "drop-return");
});

test("shouldAllowBaselineDrop: ambient swells / breakdown bumps / speech rejected; legacy allowed", () => {
  const c = new ContentAnalyzer();
  assert.equal(c.shouldAllowBaselineDrop(undefined, 0, 1000), true, "legacy band-only mode passes");
  assert.equal(
    c.shouldAllowBaselineDrop({ low: 0.2, mid: 0.15, high: 0.1 }, 1.0, 1000), false,
    "ambient low-density intro swell",
  );

  for (let t = 0; t <= 5000; t += 50) {
    c.updateSample({ tMs: t, raw: { low: 0.6, mid: 0.2, high: 0.1 }, density: 3.5, regularity: 0.6, novLow: 0.5, bpm: 128, cell: cell(1, 1) });
  }
  assert.equal(
    c.shouldAllowBaselineDrop({ low: 0.3, mid: 0.2, high: 0.1 }, 3.5, 6000), false,
    "mid-breakdown bump below the groove reference",
  );
  assert.equal(
    c.shouldAllowBaselineDrop({ low: 0.55, mid: 0.2, high: 0.1 }, 3.5, 6000), true,
    "genuine bass return passes",
  );

  const speech = new ContentAnalyzer();
  speech.updateSemantic(frame(1000, { music: 0.1, vocalChant: 0.1, topClass: "Speech", silence: 0.6 }));
  assert.equal(
    speech.shouldAllowBaselineDrop({ low: 0.5, mid: 0.4, high: 0.2 }, 3.5, 1200), false,
    "YAMNet non-music frame (speech/crowd)",
  );
});

test("vocal entry cooldown: high salience (≥0.70) bypasses to 2.5s, moderate waits without latching", () => {
  const c = new ContentAnalyzer();
  c.noteAutoTrigger(10000, false);
  primeMusic(c, 13000); // M4.9.2: music entry confirms only after 2s of clean frames
  const hot = c.updateSemantic(frame(13000, { vocalChant: 0.85, topClass: "Singing" }));
  assert.ok(hot, "high-salience vocal entry 3s after a section must fire");
  assert.equal(hot.cueKind, "vocal-entry");
  assert.equal(hot.event.type, "section");
  assert.deepEqual(hot.cellBias, [0, 0, 0, 0.55, 0, 0, 0.55, 0.55, 0]);
  assert.equal(c.state().vocalActive, true);

  const c2 = new ContentAnalyzer();
  c2.noteAutoTrigger(20000, false);
  primeMusic(c2, 22000);
  assert.equal(
    c2.updateSemantic(frame(22000, { vocalChant: 0.58 })), null,
    "moderate entry inside the 4.5s cooldown does not fire",
  );
  assert.equal(c2.state().vocalActive, false, "moderate entry must not silently latch vocalActive");
  const fired = c2.updateSemantic(frame(25000, { vocalChant: 0.58 }));
  assert.ok(fired, "the same moderate entry fires once the cooldown clears");
  assert.equal(fired.cueKind, "vocal-entry");
  assert.equal(c2.state().vocalActive, true);
});

// ── YAMNet vocal hysteresis ─────────────────────────────────────────────────

test("vocal hysteresis: entry ≥0.55, exit <0.20 sustained 3s", () => {
  const c = new ContentAnalyzer();
  c.updateSample({ tMs: 500, raw: { low: 0.3, mid: 0.2, high: 0.1 }, density: 3, regularity: 0.5, novLow: 0.6, bpm: 128, cell: cell(2, 2) });

  primeMusic(c, 1000);
  const entry = c.updateSemantic(frame(1000, { vocalChant: 0.6, topClass: "Singing" }));
  assert.ok(entry, "vocal entry cue");
  assert.equal(entry.cueKind, "vocal-entry");
  assert.deepEqual(entry.cellBias, [0, 0, 0, 0.55, 0, 0, 0.55, 0.55, 0]);
  assert.equal(entry.event.type, "section");
  assert.match(entry.event.reason, /C1 VOCAL\/CHANT entry \(Singing\)/);
  assert.equal(c.state().vocalActive, true);

  assert.equal(c.updateSemantic(frame(1500, { vocalChant: 0.3 })), null, "mid band holds state");
  assert.equal(c.updateSemantic(frame(2000, { vocalChant: 0.1 })), null, "exit needs 3s sustain");
  assert.equal(c.updateSemantic(frame(3000, { vocalChant: 0.1 })), null);

  const exit = c.updateSemantic(frame(5600, { vocalChant: 0.1 }));
  assert.ok(exit, "sustained vocal loss emits exit");
  assert.equal(exit.cueKind, "vocal-exit");
  assert.deepEqual(exit.cellBias, [0, 0.48, 0, 0, 0.48, 0.48, 0, 0, 0]);
  assert.equal(exit.event.reason, "C1 VOCAL/CHANT exit");
  assert.equal(c.state().vocalActive, false);
});

test("vocal exit shortcut: YAMNet novelty ≥0.38 exits before the 3s sustain", () => {
  const c = new ContentAnalyzer();
  primeMusic(c, 1000);
  assert.ok(c.updateSemantic(frame(1000, { vocalChant: 0.6 })));
  assert.equal(c.updateSemantic(frame(3000, { vocalChant: 0.1 })), null, "novelty still low");
  const exit = c.updateSemantic(frame(5600, { vocalChant: 0.1, yamnetNovelty: 0.5 }));
  assert.ok(exit, "novelty jump exits early");
  assert.equal(exit.cueKind, "vocal-exit");
  assert.equal(c.state().vocalActive, false);
});

// ── fused arrangement shift + shared cooldown ───────────────────────────────

test("arrangement shift: YAMNet novelty fires with 4.5s cooldown; chroma drives it in updateSample", () => {
  const c = new ContentAnalyzer();
  // primeMusic itself keeps yamnetNovelty at 0.05 and refreshes lastMusicSeenT, so the
  // 4.5s cooldown / novelty assertions below are unaffected.
  primeMusic(c, 1000);
  const first = c.updateSemantic(frame(1000, { yamnetNovelty: 0.5 }));
  assert.ok(first, "strong YAMNet novelty emits arrangement");
  assert.equal(first.cueKind, "arrangement");
  assert.match(first.event.reason, /^C1 ARRANGEMENT shift \(\d\.\d{2}\)/);
  assert.deepEqual(first.cellBias, [0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.ok(first.event.confidence >= 0.55 && first.event.confidence <= 0.88);
  assert.equal(c.updateSemantic(frame(2000, { yamnetNovelty: 0.5 })), null, "shared 4.5s cooldown");
  assert.ok(c.updateSemantic(frame(5600, { yamnetNovelty: 0.5 })), "cooldown cleared after 4.6s");

  const c2 = new ContentAnalyzer();
  const cues: ContentCue[] = [];
  const a = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const b = [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let t = 0; t <= 3450; t += 50) {
    const q = c2.updateSample({ tMs: t, density: 3, regularity: 0.6, novLow: 0.5, chroma: a, bpm: 128, cell: cell(1, 1) });
    if (q) cues.push(q);
  }
  for (let t = 3500; t <= 5400; t += 50) {
    const q = c2.updateSample({ tMs: t, density: 3, regularity: 0.6, novLow: 0.5, chroma: b, bpm: 128, cell: cell(1, 1) });
    if (q) cues.push(q);
  }
  assert.ok(cues.some((q) => q.cueKind === "arrangement"), "chroma pivot emits arrangement without YAMNet");
  assert.ok(c2.chromaNovelty > 0.2, `chroma novelty tracked (${c2.chromaNovelty})`);
});

test("canAutoTrigger: 4.5s section cooldown, 2.5s post-section drop allowance, 4.5s drop cooldown", () => {
  const c = new ContentAnalyzer();
  c.noteAutoTrigger(10000, false);
  assert.equal(c.canAutoTrigger(12000, true), false, "drop within 2.5s of a section is blocked");
  assert.equal(c.canAutoTrigger(12500, true), true, "drop ≥2.5s after a section is allowed");
  assert.equal(c.canAutoTrigger(14000, false), false);
  assert.equal(c.canAutoTrigger(14500, false), true);

  c.noteAutoTrigger(20000, true);
  assert.equal(c.canAutoTrigger(24499, true), false, "4.5s drop cooldown");
  assert.equal(c.canAutoTrigger(24500, true), true);
  assert.equal(c.canAutoTrigger(23000, false), false, "drops also arm the section cooldown");
});

// ── M4.8 adaptive relative density + independent hi-hat lift ────────────────

const PULSE_PERIOD = 192; // 12 samples @16ms → ~5.2 HIGH pulses/s
const PULSE_ON = 64;      // 4 samples on (64ms hat ring)

/** Steady low groove + a HIGH hat layer that is either flat (floor) or pulsing (lift). */
const hiHatRaw = (tMs: number, base: number, peak: number, pulsing: boolean): BandEnergy => ({
  low: 0.45,
  mid: 0.12,
  high: pulsing && tMs % PULSE_PERIOD < PULSE_ON ? peak : base,
});

function driveHats(
  c: ContentAnalyzer, from: number, to: number, base: number, peak: number, pulsing: boolean, density = 2.0,
): ContentCue[] {
  const out: ContentCue[] = [];
  for (let t = from; t <= to; t += 16) {
    const q = c.updateSample({
      tMs: t, raw: hiHatRaw(t, base, peak, pulsing), density,
      regularity: 0.5, novLow: 0.5, bpm: 128, cell: cell(1, 1),
    });
    if (q) out.push(q);
  }
  return out;
}

test("M4.8 hihat-lift: clean-level HIGH pulses (0.20→0.45) latch, force Col 3, release after 2s", () => {
  const c = new ContentAnalyzer();
  driveHats(c, 0, 8000, 0.20, 0.20, false); // settle fast/slow at the clean floor
  const cues = driveHats(c, 8016, 10400, 0.20, 0.45, true);

  const lift = cues.find((q) => q.cueKind === "hihat-lift");
  assert.ok(lift, "clean-level hi-hat lift cue");
  assert.equal(lift.event.type, "section");
  assert.equal(lift.event.reason, "C1 HI-HAT lift (high pulse)");
  assert.ok(Math.abs(lift.event.confidence - 0.74) < 1e-9);
  assert.deepEqual(lift.cellBias, [0, 0.20, 0.45, 0, 0.35, 0.55, 0, 0.40, 0.65]);
  assert.equal(c.state().hiHatActive, true);
  assert.equal(c.state().lastCue, "hihat-lift");
  assert.ok(c.getEffectiveDensity() >= 6.0, `ACTIVE Col 3 tier while lifted (${c.getEffectiveDensity()})`);

  // Hats stop → fast falls back under slow*1.10 and the onset window empties → 2s release
  driveHats(c, 10416, 15600, 0.20, 0.45, false);
  assert.equal(c.state().hiHatActive, false, "hi-hat lift releases after the 2s low hysteresis");
  const back = c.getEffectiveDensity();
  assert.ok(back >= 2.5 && back < 6.0, `returns to Col 2 MEDIUM (${back})`);
});

test("M4.8 hihat-lift: quieter room-mic HIGH pulses (0.04→0.11) lift at density ~2/s", () => {
  const c = new ContentAnalyzer();
  driveHats(c, 0, 8000, 0.04, 0.04, false); // room-mic floor, no hats
  assert.equal(c.state().hiHatActive, false);
  const cues = driveHats(c, 8016, 10400, 0.04, 0.11, true);

  assert.ok(cues.some((q) => q.cueKind === "hihat-lift"), "mic-level hi-hat lift cue");
  assert.equal(c.state().hiHatActive, true);
  assert.ok(
    c.getEffectiveDensity() >= 6.0,
    `mic density ~2/s still reaches Col 3 (${c.getEffectiveDensity()})`,
  );
});

test("M4.8 effectiveDensity: steady groove (density ~2/s) sits in Col 2 MEDIUM", () => {
  const c = new ContentAnalyzer();
  for (let t = 0; t <= 3000; t += 16) {
    c.updateSample({
      tMs: t, raw: { low: 0.45, mid: 0.12, high: 0.04 }, density: 2.0,
      regularity: 0.5, novLow: 0.4, bpm: 128, cell: cell(1, 1),
    });
  }
  const d = c.getEffectiveDensity();
  assert.ok(d >= 2.5 && d < 6.0, `Col 2 MEDIUM tier (${d})`);
  const st = c.state();
  assert.equal(st.effectiveDensity, d);
  assert.equal(st.hiHatActive, false);
});

// ── M4.9 Music Gate / low-band clipping / dual-track groove pulse ───────────

const grooveRaw: BandEnergy = { low: 0.45, mid: 0.12, high: 0.04 };
const steadyGroove = { density: 2.0, regularity: 0.5, novLow: 0.5, bpm: 128 as number | null, cell: cell(1, 1) };

test("M4.9 Music Gate: pure speech (music 0.001, Speech) suppresses vocal-entry and groove-pulse", () => {
  const c = new ContentAnalyzer();
  const raw: BandEnergy = { low: 0.47, mid: 0.18, high: 0.05 };
  const quiet = { density: 0.8, regularity: 0.2, novLow: 0.1, bpm: null as number | null, cell: cell(1, 1) };
  const speech = { music: 0.001, electronic: 0, drums: 0.01, vocalChant: 0.7, topClass: "Speech" };
  c.updateSemantic(frame(0, speech)); // YAMNet is up BEFORE the room ticks: no raw-only evidence
  for (let t = 0; t <= 3000; t += 16) c.updateSample({ tMs: t, raw, ...quiet });

  assert.equal(c.isMusicPresent(), false, "speech posteriors + quiet unclipped low = no music");
  assert.equal(c.updateSemantic(frame(3160, speech)), null, "no vocal-entry without music evidence");
  assert.equal(c.state().vocalActive, false);

  c.noteAutoTrigger(0, false); // seed the groove window: the filler must still hold
  let groovePulses = 0;
  for (let t = 3200; t <= 16000; t += 16) {
    const q = c.updateSample({ tMs: t, raw, ...quiet });
    if (q && q.cueKind === "groove-pulse") groovePulses++;
  }
  assert.equal(groovePulses, 0, "groove-pulse holds while the room is speech");
});

test("M4.9 Music Gate: music + vocal passes; an 8s hold keeps music alive between YAMNet frames", () => {
  const c = new ContentAnalyzer();
  c.updateSample({ tMs: 500, raw: { low: 0.3, mid: 0.2, high: 0.1 }, density: 3, regularity: 0.5, novLow: 0.6, bpm: 128, cell: cell(2, 2) });
  primeMusic(c, 1000);
  const entry = c.updateSemantic(frame(1000, { vocalChant: 0.6, topClass: "Singing" }));
  assert.ok(entry, "music + vocal entry passes the gate");
  assert.equal(entry.cueKind, "vocal-entry");
  assert.equal(c.isMusicPresent(), true);

  // YAMNet goes quiet at 1200 — the prior evidence holds for 8s, nothing after.
  c.updateSemantic(frame(1200, { music: 0, electronic: 0, drums: 0, vocalChant: 0.1 }));
  const raw: BandEnergy = { low: 0.3, mid: 0.2, high: 0.1 };
  const p = { density: 1.0, regularity: 0.3, novLow: 0.2, bpm: null as number | null, cell: cell(2, 2) };
  c.updateSample({ tMs: 8000, raw, ...p });
  assert.equal(c.isMusicPresent(), true, "still inside the 8000ms hold");
  c.updateSample({ tMs: 9500, raw, ...p });
  assert.equal(c.isMusicPresent(), false, "hold expired");
});

test("M4.9 Music Gate: clipped sub-bass club PA confirms music even when YAMNet says Vehicle", () => {
  const c = new ContentAnalyzer();
  const PULSE = 192;
  const ON = 64;
  for (let t = 0; t <= 6000; t += 16) {
    const mid = 0.12 + (t % PULSE < ON ? 0.25 : 0);
    c.updateSample({
      tMs: t, raw: { low: 1.0, mid, high: 0.30 }, density: 2.5,
      regularity: 0.5, novLow: 0.6, bpm: 128, cell: cell(1, 1),
    });
  }
  assert.equal(c.state().lowClipping, true);
  assert.ok(c.state().clipFrac >= 0.25, `clipFrac ${c.state().clipFrac}`);

  const vehicle = { music: 0.001, electronic: 0, drums: 0.01, vocalChant: 0.7, topClass: "Vehicle" };
  const entry = c.updateSemantic(frame(6000, vehicle));
  assert.equal(c.isMusicPresent(), true, "loud sustained LOW + rhythmic onsets still confirms music");
  assert.ok(entry, "vocal entry on the PA passes despite the Vehicle label");
  assert.equal(entry.cueKind, "vocal-entry");
});

test("M4.9 low-band clipping: raw.low pinned ≥0.99 for 25%+ of 3s flips lowClipping on, then releases", () => {
  const c = new ContentAnalyzer();
  for (let t = 0; t <= 4000; t += 16) {
    c.updateSample({ tMs: t, raw: { low: 1.0, mid: 0.2, high: 0.1 }, density: 2, regularity: 0.5, novLow: 0.4, bpm: 128, cell: cell(1, 1) });
  }
  assert.equal(c.state().lowClipping, true);
  assert.ok(c.state().clipFrac >= 0.25);

  for (let t = 4016; t <= 14000; t += 16) {
    c.updateSample({ tMs: t, raw: { low: 0.4, mid: 0.2, high: 0.1 }, density: 2, regularity: 0.5, novLow: 0.4, bpm: 128, cell: cell(1, 1) });
  }
  assert.equal(c.state().lowClipping, false, "clipFrac decays once the LOW stops pinning");
  assert.ok(c.state().clipFrac < 0.25);
});

test("M4.9 groove-pulse: one filler per PACE_GROOVE_MS window at slow / medium / fast", () => {
  for (const pace of ["slow", "medium", "fast"] as const) {
    const c = new ContentAnalyzer();
    c.setPace(pace);
    c.noteAutoTrigger(0, false);
    const grooveMs = PACE_GROOVE_MS[pace];
    const pulses: ContentCue[] = [];
    // t starts at 0 so musicPresentSince is anchored at the same clock as the trigger seed
    // (M4.9.2: the filler now also requires a full continuous music run).
    for (let t = 0; t <= grooveMs + 1000; t += 16) {
      const q = c.updateSample({ tMs: t, raw: grooveRaw, ...steadyGroove });
      if (q && q.cueKind === "groove-pulse") pulses.push(q);
    }
    assert.equal(pulses.length, 1, `${pace}: exactly one filler`);
    assert.ok(Math.abs(pulses[0].event.tMs - grooveMs) <= 16, `${pace}: fires at its cadence (${pulses[0].event.tMs})`);
    assert.equal(pulses[0].event.reason, `C1 GROOVE pulse (${pace})`);
    assert.equal(pulses[0].event.type, "section");
    assert.ok(Math.abs(pulses[0].event.confidence - 0.72) < 1e-9);
    assert.deepEqual(pulses[0].cellBias, [0.42, 0.42, 0.42, 0, 0, 0, 0, 0, 0]);
  }
});

test("M4.9 groove-pulse: holds through a breakdown; the first auto cue never comes from the filler", () => {
  const c = new ContentAnalyzer();
  c.noteAutoTrigger(0, false);
  // 8s of groove so the 3s LOW mean clears the anti-drop floor after the collapse.
  for (let t = 0; t <= 8000; t += 16) c.updateSample({ tMs: t, raw: grooveRaw, ...steadyGroove });
  const collapse = { density: 1.2, regularity: 0.2, novLow: 0.2, bpm: 128 as number | null, cell: cell(1, 1) };
  const pulses: number[] = [];
  for (let t = 8016; t <= 22000; t += 16) {
    const q = c.updateSample({ tMs: t, raw: { low: 0.05, mid: 0.12, high: 0.04 }, ...collapse });
    if (q && q.cueKind === "groove-pulse") pulses.push(t);
  }
  assert.equal(c.inBreakdown, true, "the drop stayed open");
  assert.equal(pulses.length, 0, "no filler while the breakdown is open (a 12s window elapsed)");

  const fresh = new ContentAnalyzer();
  fresh.setPace("fast");
  const cues: ContentCue[] = [];
  for (let t = 0; t <= 20000; t += 16) {
    const q = fresh.updateSample({ tMs: t, raw: grooveRaw, ...steadyGroove });
    if (q) cues.push(q);
  }
  assert.equal(cues.length, 0, "no real detection → no cue at all (filler never opens the set)");
});

test("M4.9 pace survives reset (Start/Recalibrate must not erase the operator's pace)", () => {
  const c = new ContentAnalyzer();
  c.setPace("fast");
  c.reset();
  assert.equal(c.state().pace, "fast");
  assert.equal(c.state().musicPresent, false);
  assert.equal(c.state().lowClipping, false);
  assert.equal(c.state().clipFrac, 0);
});

// ── M4.9.1 speech / Instagram Reels false-trigger hotfix ────────────────────

test("M4.9.1 startup latch wipe: raw-only music dies on the first ready Speech frame", () => {
  const c = new ContentAnalyzer();
  const raw: BandEnergy = { low: 0.35, mid: 0.25, high: 0.15 }; // total 0.75, density 2/s
  for (let t = 0; t <= 1000; t += 16) {
    c.updateSample({ tMs: t, raw, density: 2.0, regularity: 0.5, novLow: 0.4, bpm: 120, cell: cell(1, 1) });
  }
  assert.equal(c.isMusicPresent(), true, "legacy raw gate latches before YAMNet is ready");

  const firstSpeech = c.updateSemantic(frame(1000, {
    music: 0.05, electronic: 0.02, drums: 0.03, vocalChant: 0.85, speech: 0.85, topClass: "Speech",
  }));
  assert.equal(firstSpeech, null, "vocal-entry must not fire on the first Speech frame");
  assert.equal(c.state().vocalActive, false);
  assert.equal(c.state().speechDominant, true);
  assert.equal(c.isMusicPresent(), false, "startup raw-only latch wiped");
});

test("M4.9.1 IG talking over faint BGM: every cue path holds", () => {
  const c = new ContentAnalyzer();
  const talk = { music: 0.28, electronic: 0.05, drums: 0.08, vocalChant: 0.75, speech: 0.72, topClass: "Speech" };
  const talkRaw: BandEnergy = { low: 0.42, mid: 0.30, high: 0.10 };
  const quiet = { density: 2.2, regularity: 0.5, novLow: 0.6, bpm: 120 as number | null, cell: cell(2, 1) };
  const cues: ContentCue[] = [];
  let lastSem = -480;
  for (let t = 0; t <= 12000; t += 16) {
    if (t - lastSem >= 480) {
      lastSem = t;
      const q = c.updateSemantic(frame(t, talk));
      if (q) cues.push(q);
    }
    const q = c.updateSample({ tMs: t, raw: talkRaw, ...quiet });
    if (q) cues.push(q);
  }
  const counts = new Map<string, number>();
  for (const q of cues) counts.set(q.cueKind, (counts.get(q.cueKind) ?? 0) + 1);
  for (const kind of ["vocal-entry", "breakdown", "hihat-lift", "groove-pulse", "arrangement"]) {
    assert.equal(counts.get(kind) ?? 0, 0, `${kind} must hold under speech`);
  }
  assert.equal(c.state().vocalActive, false);
  assert.equal(c.state().musicPresent, false);
  assert.equal(c.shouldAllowBaselineDrop({ low: 0.55, mid: 0.35, high: 0.15 }, 3.0, 12000), false);
});

test("M4.9.1 3-hop confirm: one weak music hop inside speech never latches the 8s hold", () => {
  const c = new ContentAnalyzer();
  const raw: BandEnergy = { low: 0.30, mid: 0.22, high: 0.08 };
  const p = { density: 1.6, regularity: 0.4, novLow: 0.4, bpm: null as number | null, cell: cell(1, 1) };
  const speechFrame = (t: number) => frame(t, {
    music: 0.10, electronic: 0.04, drums: 0.05, vocalChant: 0.70, speech: 0.85, topClass: "Speech",
  });
  const hopFrame = (t: number) => frame(t, {
    music: 0.34, electronic: 0.05, drums: 0.05, vocalChant: 0.25, speech: 0.25, topClass: "Music",
  });
  c.updateSemantic(speechFrame(0)); // first ready frame wipes the raw-only latch, speech dominates
  for (let t = 16; t <= 2000; t += 16) c.updateSample({ tMs: t, raw, ...p });
  assert.equal(c.isMusicPresent(), false);

  const hopCue = c.updateSemantic(hopFrame(2000)); // one weak hop → streak 1/3 only
  assert.equal(hopCue, null);
  assert.equal(c.isMusicPresent(), false, "single hop must not latch");
  for (let t = 2016; t <= 12000; t += 480) {
    c.updateSemantic(speechFrame(t));
    c.updateSample({ tMs: t + 16, raw, ...p });
  }
  assert.equal(c.isMusicPresent(), false, "back to speech: streak reset, no 8s latch");
  assert.equal(c.state().speechDominant, true);
});

test("M4.9.1 swipe transition: talking drops musicPresent instantly and cancels the 8s latch", () => {
  const c = new ContentAnalyzer();
  const musicRaw: BandEnergy = { low: 0.55, mid: 0.20, high: 0.10 };
  const groove = { density: 3.0, regularity: 0.6, novLow: 0.5, bpm: 128 as number | null, cell: cell(1, 1) };
  const musicFrame = (t: number) => frame(t, {
    music: 0.85, electronic: 0.10, drums: 0.15, vocalChant: 0.20, speech: 0.05, topClass: "Electronic music",
  });
  const talkFrame = (t: number) => frame(t, {
    music: 0.15, electronic: 0.04, drums: 0.05, vocalChant: 0.78, speech: 0.80, topClass: "Speech",
  });
  const silentFrame = (t: number) => frame(t, {
    music: 0.02, electronic: 0.01, drums: 0.01, vocalChant: 0.02, speech: 0.02, topClass: "Silence",
  });

  primeMusic(c, 0); // M4.9.2: 2s clean-music entry before the first ready musicFrame
  c.updateSemantic(musicFrame(0)); // first ready frame: wipe → sustained entry already confirmed
  assert.equal(c.isMusicPresent(), true);
  for (let t = 16; t <= 4200; t += 16) c.updateSample({ tMs: t, raw: musicRaw, ...groove });
  c.updateSemantic(musicFrame(4320));
  assert.equal(c.isMusicPresent(), true, "music still latched before the swipe");

  c.updateSemantic(talkFrame(5000));
  assert.equal(c.isMusicPresent(), false, "first talking frame drops the music latch immediately");
  assert.equal(c.state().speechDominant, true);

  const talkRaw: BandEnergy = { low: 0.25, mid: 0.25, high: 0.10 };
  for (let t = 5000; t <= 6320; t += 16) c.updateSample({ tMs: t, raw: talkRaw, ...groove });
  c.updateSemantic(talkFrame(6320)); // ≥1s of talking re-arms lastMusicSeenT to -1e9
  assert.equal(c.isMusicPresent(), false);

  for (let t = 6320; t <= 14000; t += 480) {
    c.updateSemantic(silentFrame(t));
    c.updateSample({ tMs: t + 16, raw: { low: 0.02, mid: 0.02, high: 0.01 }, density: 0.3, regularity: 0.1, novLow: 0.1, bpm: null, cell: cell(1, 1) });
  }
  assert.equal(c.isMusicPresent(), false, "pausing into silence stays held — 8s latch cancelled");
});

test("M4.9.1 vocal over a real dance track: strong backing keeps vocal-entry live", () => {
  const c = new ContentAnalyzer();
  const raw: BandEnergy = { low: 0.55, mid: 0.22, high: 0.12 };
  const groove = { density: 3.0, regularity: 0.6, novLow: 0.5, bpm: 124 as number | null, cell: cell(1, 1) };
  const disco = {
    music: 0.65, electronic: 0.30, drums: 0.20, vocalChant: 0.78, speech: 0.45, topClass: "Singing",
  };
  primeMusic(c, 0); // M4.9.2: hold gate opens from the clean music run, then survives via the 8s hold
  c.updateSample({ tMs: 16, raw, ...groove }); // raw evidence present before the first YAMNet hop
  const entry = c.updateSemantic(frame(16, disco));
  assert.ok(entry, "vocal-entry still fires on a sung dance track");
  assert.equal(entry.cueKind, "vocal-entry");
  for (let t = 32; t <= 480; t += 16) c.updateSample({ tMs: t, raw, ...groove });
  c.updateSemantic(frame(480, disco));
  assert.equal(c.state().speechDominant, false);
  assert.equal(c.isMusicPresent(), true);
});

test("M4.9.1 breakdown blocked without music even after a groove reference was built", () => {
  const c = new ContentAnalyzer();
  const grooveRaw: BandEnergy = { low: 0.60, mid: 0.20, high: 0.10 };
  const groove = { density: 3.5, regularity: 0.6, novLow: 0.5, bpm: 128 as number | null, cell: cell(1, 1) };
  const cues: ContentCue[] = [];
  c.updateSemantic(frame(0, { music: 0.85, topClass: "Music" }));
  for (let t = 0; t <= 8000; t += 16) {
    const q = c.updateSample({ tMs: t, raw: grooveRaw, ...groove });
    if (q) cues.push(q);
  }
  assert.equal(c.isMusicPresent(), true, "groove reference built while music was present");

  c.updateSemantic(frame(8000, { music: 0.15, vocalChant: 0.70, speech: 0.80, topClass: "Speech" }));
  assert.equal(c.isMusicPresent(), false, "speech dropped the gate");
  for (let t = 8016; t <= 9000; t += 16) {
    const q = c.updateSample({
      tMs: t, raw: { low: 0.05, mid: 0.15, high: 0.08 }, density: 1.2,
      regularity: 0.3, novLow: 0.4, bpm: 128, cell: cell(2, 1),
    });
    if (q) cues.push(q);
  }
  assert.equal(c.state().inBreakdown, false, "bass collapse detected but breakdown held");
  assert.equal(cues.filter((q) => q.cueKind === "breakdown").length, 0);
});

// ── M4.9.2 speech / room-noise / short-blip hardening ──────────────────────

test("M4.9.2 multi-label Speech+Music: 'Speech' top class with high music posterior still holds", () => {
  const c = new ContentAnalyzer();
  const talk = { topClass: "Speech", music: 0.66, electronic: 0, drums: 0.10, vocalChant: 0.30, speech: 0.93 };
  const raw: BandEnergy = { low: 0.35, mid: 0.25, high: 0.10 };
  const p = { density: 2.0, regularity: 0.5, novLow: 0.6, bpm: 120 as number | null, cell: cell(2, 1) };
  let cues = 0;
  for (let t = 0; t <= 12000; t += 16) {
    if (t % 480 === 0 && c.updateSemantic(frame(t, talk))) cues++;
    if (c.updateSample({ tMs: t, raw, ...p })) cues++;
  }
  assert.equal(c.state().speechDominant, true, "bare musicProb 0.66 must NOT override speech");
  assert.equal(c.isMusicPresent(), false);
  assert.equal(cues, 0, "no cue path may fire under multi-label speech");
});

test("M4.9.2 mixed Music+heavy Speech: 'Music' top class with speech 0.66 holds every cue", () => {
  const c = new ContentAnalyzer();
  const reel = { topClass: "Music", music: 0.76, electronic: 0, drums: 0.10, vocalChant: 0.30, speech: 0.66 };
  const raw: BandEnergy = { low: 0.35, mid: 0.25, high: 0.10 };
  const p = { density: 2.0, regularity: 0.5, novLow: 0.6, bpm: 120 as number | null, cell: cell(2, 1) };
  let cues = 0;
  for (let t = 0; t <= 12000; t += 16) {
    if (t % 480 === 0 && c.updateSemantic(frame(t, reel))) cues++;
    if (c.updateSample({ tMs: t, raw, ...p })) cues++;
  }
  assert.equal(c.state().speechDominant, true, "speech 0.66 vs music 0.76 is still speech-dominant");
  assert.equal(c.isMusicPresent(), false);
  assert.equal(cues, 0);
});

test("M4.9.2 desk knock: bare Percussion drums (music 0.16) never open the music gate", () => {
  const c = new ContentAnalyzer();
  const knock = { topClass: "Percussion", music: 0.16, electronic: 0, drums: 0.80, vocalChant: 0.05, speech: 0.05 };
  const raw: BandEnergy = { low: 0.30, mid: 0.30, high: 0.10 };
  const p = { density: 2.0, regularity: 0.5, novLow: 0.6, bpm: 120 as number | null, cell: cell(2, 1) };
  const seen: boolean[] = [];
  for (let t = 0; t <= 6000; t += 16) {
    if (t % 480 === 0) c.updateSemantic(frame(t, knock));
    c.updateSample({ tMs: t, raw, ...p });
    if (t === 2400 || t === 4800 || t === 6000) seen.push(c.isMusicPresent());
  }
  assert.deepEqual(seen, [false, false, false], "drums ≥0.25 without music ≥0.35 is not music evidence");
});

test("M4.9.2 short blip: 1s pure music after 30s silence never opens; groove filler waits a full run", () => {
  const raw: BandEnergy = { low: 0.45, mid: 0.12, high: 0.04 };
  const quiet = { density: 0.3, regularity: 0.1, novLow: 0.1, bpm: null as number | null, cell: cell(1, 1) };
  const groove = { density: 2.0, regularity: 0.5, novLow: 0.5, bpm: 128 as number | null, cell: cell(1, 1) };
  const silent = (t: number) => frame(t, {
    music: 0, electronic: 0, drums: 0, vocalChant: 0, silence: 0.9, topClass: "Silence",
  });

  const c = new ContentAnalyzer();
  let blipCues = 0;
  let openedDuringBlip = false;
  for (let t = 0; t <= 32000; t += 16) {
    if (t % 480 === 0) {
      const blip = t >= 30000 && t < 31000;
      if (c.updateSemantic(blip ? frame(t, { music: 0.9, electronic: 0.1 }) : silent(t))) blipCues++;
      if (blip && c.isMusicPresent()) openedDuringBlip = true;
    }
    if (c.updateSample({ tMs: t, raw, ...quiet })) blipCues++;
  }
  assert.equal(openedDuringBlip, false, "a 1.0s blip must not confirm 2s of sustained music");
  assert.equal(c.isMusicPresent(), false);
  assert.equal(blipCues, 0);

  // Fresh analyzer: a stale trigger at t=0 plus a music run confirmed at ~2s must NOT let
  // the filler fire at the old 12s clock — it needs PACE_GROOVE_MS of continuous music.
  const g = new ContentAnalyzer();
  g.noteAutoTrigger(0, false);
  const pulses: number[] = [];
  let musicOpenAt = -1;
  for (let t = 0; t <= 47000; t += 16) {
    if (t % 480 === 0) {
      g.updateSemantic(t >= 32160 ? frame(t, { music: 0.9, electronic: 0.1 }) : silent(t));
    }
    const q = g.updateSample({ tMs: t, raw, ...groove });
    if (g.isMusicPresent() && musicOpenAt < 0) musicOpenAt = t;
    if (q && q.cueKind === "groove-pulse") pulses.push(t);
  }
  assert.ok(musicOpenAt >= 34000, `musicPresent opens 2s after the clean run starts (${musicOpenAt})`);
  assert.equal(pulses.length, 1, `exactly one filler (${pulses.join(",")})`);
  assert.ok(
    pulses[0] >= musicOpenAt + PACE_GROOVE_MS.medium - 1500,
    `filler waits a continuous music window, not the stale trigger clock (${pulses[0]} vs open ${musicOpenAt})`,
  );
});

test("M4.9.2 room-noise hold cap: fan/silence holds 2s, a real breakdown still holds 8s", () => {
  const p = { density: 1.0, regularity: 0.3, novLow: 0.2, bpm: null as number | null, cell: cell(1, 1) };

  const fan = new ContentAnalyzer();
  primeMusic(fan, 0);
  const fanFrame = (t: number) => frame(t, {
    music: 0.05, electronic: 0.02, drums: 0.02, vocalChant: 0.02, silence: 0.5, topClass: "Mechanical fan",
  });
  const fanSeen: Record<number, boolean> = {};
  for (let t = 0; t <= 2480; t += 16) {
    if (t > 0 && t % 480 === 0) fan.updateSemantic(fanFrame(t));
    fan.updateSample({ tMs: t, raw: { low: 0.60, mid: 0.15, high: 0.05 }, ...p });
    if (t === 1920 || t === 2320 || t === 2480) fanSeen[t] = fan.isMusicPresent();
  }
  assert.equal(fanSeen[1920], true, "room noise keeps the short 2s hold");
  assert.equal(fanSeen[2320], true);
  assert.equal(fanSeen[2480], false, "room noise hold capped at 2000ms from the last evidence");

  const real = new ContentAnalyzer();
  primeMusic(real, 0);
  const bdFrame = (t: number) => frame(t, {
    music: 0.05, electronic: 0.02, drums: 0.02, vocalChant: 0.02, silence: 0.05, topClass: "Music",
  });
  const bdSeen: Record<number, boolean> = {};
  for (let t = 0; t <= 8500; t += 16) {
    if (t > 0 && t % 480 === 0) real.updateSemantic(bdFrame(t));
    real.updateSample({ tMs: t, raw: { low: 0.30, mid: 0.20, high: 0.10 }, ...p });
    if (t === 1920 || t === 8320 || t === 8480) bdSeen[t] = real.isMusicPresent();
  }
  assert.equal(bdSeen[1920], true);
  assert.equal(bdSeen[8320], true, "a real breakdown keeps the full 8s hold");
  assert.equal(bdSeen[8480], false, "the 8s hold still expires");
});

test("M4.9.2 NaN safety: frame.speech NaN never leaks into speechProb", () => {
  const c = new ContentAnalyzer();
  c.updateSemantic(frame(1000, { speech: NaN }));
  assert.equal(c.state().speechProb, 0);
  assert.ok(Number.isFinite(c.state().speechProb));

  const d = new ContentAnalyzer();
  d.updateSemantic(frame(1000, { speech: NaN, topClass: "Speech", vocalChant: 0.8 }));
  assert.ok(Number.isFinite(d.state().speechProb), "SPEECH_TOP_RE fallback stays finite");
  assert.equal(d.state().speechProb, 0.8);
});

// ── decision-layer hooks ────────────────────────────────────────────────────

const bands: BandEnergy = { low: 0.6, mid: 0.25, high: 0.25 };
const ev = (confidence: number): StructureEvent => ({
  type: "section", tMs: 5000, confidence, reason: "C1 BREAKDOWN anti-drop", novLow: 1, density: 4, bpm: 128,
});

test("decideOnEvent: cellBias steers the prior pick (C1 cue signature)", () => {
  const mb = new MushroomBody(3);
  const plain = decideOnEvent(ev(0.72), bands, 4, { lastAutoCell: null, kc: null, mb }, 5000);
  assert.equal(plain.kind, "trigger");
  assert.deepEqual(plain.cell, { row: 1, col: 2 }, "prior pick without a bias");

  const bias = [0, 0, 0, 0, 0, 0, 0, 0, 2.5];
  const biased = decideOnEvent(ev(0.72), bands, 4, { lastAutoCell: null, kc: null, mb, cellBias: bias }, 5000);
  assert.equal(biased.kind, "trigger");
  assert.deepEqual(biased.cell, { row: 3, col: 3 });
  assert.deepEqual(biased.candidates[0].cell, { row: 3, col: 3 });
});

test("decideOnEvent: strong event (≥0.70) may fire at the 0.15 precision floor", () => {
  const mb = new MushroomBody(3);
  const strong = decideOnEvent(ev(0.75), bands, 4, { lastAutoCell: null, kc: null, mb, bandFloor: 0.9 }, 5000);
  assert.equal(strong.kind, "trigger", "eff floor drops to 0.15 for strong events");
  const weak = decideOnEvent(ev(0.69), bands, 4, { lastAutoCell: null, kc: null, mb, bandFloor: 0.9 }, 5000);
  assert.equal(weak.kind, "hold", "below 0.70 the full 0.9 floor still applies");
});
