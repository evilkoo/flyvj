// verify-venue-20261129.mjs — M4.9 morning venue replay (offline, no audio decode).
// Replays the SAME pure math as decision.worker.ts (StructureDetector → ContentAnalyzer →
// decideOnEvent, master = AUTO) over both recordings captured at the 2026-11-29 morning
// venue session, then compares the OLD live decision log against the M4.9-gated replay:
//
//   Source A — METADATA (06:18:18–06:22:50, 16,450 band rows, in-show music):
//     live-diag/venue-2026-11-29/mic-clip-1795904570238.meta.json
//     bandSamples rows = [tMs, gatedL, gatedM, gatedH, rawL, rawM, rawH] (main.ts diag log).
//     No YAMNet posteriors were recorded → replay runs the legacy music gate
//     (yamnetReady=false: lastRawTotal ≥ 0.25 || lastDensity ≥ 1.0). This is the dataset
//     where raw.low pins at the ADC ceiling → exercises clipFrac / lowClipping / the
//     clipped-bass effectiveDensity blend. OLD = meta.decisions (8 decisions / 6 triggers).
//
//   Source B — TELEMETRY (06:40:25–06:49:44, 2,229 ticks @10 Hz):
//     live-diag/venue-2026-11-29/telemetry.jsonl (tick = gated bands + raw + recorded
//     content posteriors; decision = the old worker's live decisions).
//     Synthesized SemanticFrame per tick from the recorded content snapshot:
//       ready=yamnetReady, music=musicProb, electronic, vocalChant, yamnetNovelty,
//       topClass, inferMs=yamnetInferMs; drums / silence were NOT recorded → 0
//       (so hasMusicEvidence's lastDrums term cannot fire here; musicProb/electronic can).
//     Windows (Asia/Hong_Kong): PRE music 06:40:00–06:41:55 (old 7 triggers) vs
//     POST-show Speech 06:42:00–06:49:44 (old 36 false triggers; M4.9 target 0–2).
//
// ColumnDeckPool: 24 non-empty venue columns, medium pace, one next() per trigger (the
// M4.9 default triggerMode is "column") — prints unique columns / back-to-back repeats.
//
// Run: node verify-venue-20261129.mjs   (exit 0 = POST-show gate within target)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StructureDetector } from "../webapp/src/detector.ts";
import {
  decideOnEvent, MushroomBody, rebalanceBands, BAND_REF_FLOOR, GRID_FLOOR_BALANCED,
} from "../webapp/src/decision.ts";
import { ContentAnalyzer } from "../webapp/src/content.ts";
import { ColumnDeckPool } from "../webapp/src/deck-pool.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VENUE_DIR = path.resolve(HERE, "..", "live-diag", "venue-2026-11-29");
const META_PATH = path.join(VENUE_DIR, "mic-clip-1795904570238.meta.json");
const TELEMETRY_PATH = path.join(VENUE_DIR, "telemetry.jsonl");

// 29 Nov 2026 00:00 HKT = 2026-11-28T16:00:00Z (UTC+8).
const HKT_MIDNIGHT = Date.UTC(2026, 10, 28, 16, 0, 0);
const hkt = (h, m, s) => HKT_MIDNIGHT + ((h * 60 + m) * 60 + s) * 1000;
const PRE_WINDOW = [hkt(6, 40, 0), hkt(6, 41, 55)];
const POST_WINDOW = [hkt(6, 42, 0), hkt(6, 49, 44)];
const POST_TARGET_MAX = 2;
const DECK_COLS = 24;

const fmtHkt = (ms) => new Date(ms).toLocaleTimeString("en-GB", { timeZone: "Asia/Hong_Kong", hour12: false });
const inWindow = (wall, [from, to]) => wall >= from && wall <= to;
const pct = (n, d) => (d === 0 ? "0.0%" : `${((100 * n) / d).toFixed(1)}%`);

/**
 * decision.worker.ts sample/semantic handlers replayed offline, master = AUTO, no softGrace
 * (the venue log ran in AUTO). Counts every dispatch attempt by cue kind and every trigger
 * that the grid floor would have let through.
 */
class VenueReplay {
  constructor() {
    this.detector = new StructureDetector();
    this.content = new ContentAnalyzer();
    this.mb = new MushroomBody();
    this.bandRef = { ...BAND_REF_FLOOR };
    this.lastRefT = 0;
    this.lastBands = { low: 0, mid: 0, high: 0 };
    this.prevSig = null;
    this.slopeLow = 0;
    this.slopeHigh = 0;
    this.lastKC = null;
    this.lastAutoCell = null;
    this.lastSampleT = 0;
    this.dispatched = {}; // cueKind → dispatch attempts
    this.triggered = {};  // cueKind → triggers that survived the grid floor
    this.triggers = [];   // { tMs, cueKind, cell, reason }
  }

  dispatch(ev, balanced, density, tMs, cueKind, cellBias) {
    const decision = decideOnEvent(
      ev, balanced, density,
      { lastAutoCell: this.lastAutoCell, kc: this.lastKC, mb: this.mb, bandFloor: GRID_FLOOR_BALANCED, cellBias },
      tMs, "auto",
    );
    this.dispatched[cueKind] = (this.dispatched[cueKind] ?? 0) + 1;
    if (decision.kind !== "trigger") return;
    this.triggered[cueKind] = (this.triggered[cueKind] ?? 0) + 1;
    this.lastAutoCell = decision.cell;
    this.content.noteAutoTrigger(tMs, ev.type === "drop");
    this.triggers.push({ tMs, cueKind, cell: decision.cell, reason: decision.reason });
  }

  sample(tMs, bands, raw) {
    this.lastSampleT = tMs;
    this.lastBands = bands;
    const ev = this.detector.update(tMs, bands, raw);
    const st = this.detector.state(tMs);
    if (this.prevSig) {
      this.slopeLow = st.signature.low - this.prevSig.low;
      this.slopeHigh = st.signature.high - this.prevSig.high;
    }
    this.prevSig = st.signature;
    const dtRef = Math.max(1, Math.min(250, tMs - this.lastRefT));
    this.lastRefT = tMs;
    if (st.total > 0.04) {
      const aRef = 1 - Math.exp(-dtRef / 15000);
      this.bandRef.low += (bands.low - this.bandRef.low) * aRef;
      this.bandRef.mid += (bands.mid - this.bandRef.mid) * aRef;
      this.bandRef.high += (bands.high - this.bandRef.high) * aRef;
    }
    const sig = st.signature;
    const x = [
      bands.low, bands.mid, bands.high,
      sig.low, sig.mid, sig.high,
      this.slopeLow, this.slopeHigh,
      st.novLow, st.density, st.regularity,
      st.buildupScore / 3, st.total, st.bpm !== null ? 1 : 0,
    ];
    this.lastKC = this.mb.project(x);
    const sigScaled = { low: sig.low * st.total, mid: sig.mid * st.total, high: sig.high * st.total };
    const liveBalanced = rebalanceBands(
      sigScaled.low + sigScaled.mid + sigScaled.high > 0 ? sigScaled : bands, this.bandRef);
    const cue = this.content.updateSample({
      tMs, raw, density: st.density, regularity: st.regularity,
      novLow: st.novLow, bpm: st.bpm, cell: st.cell,
    });
    const effDensity = raw ? this.content.getEffectiveDensity() : st.density;
    const musicBlocked = raw !== undefined && !this.content.isMusicPresent();
    const dropCue = cue !== null && cue.cueKind === "drop-return" ? cue : null;
    const baselineDrop = ev !== null && ev.type === "drop" &&
      this.content.shouldAllowBaselineDrop(raw, st.density, tMs);
    if (baselineDrop || dropCue !== null) {
      const dropBalanced = rebalanceBands(bands, this.bandRef);
      if (baselineDrop) this.dispatch(ev, dropBalanced, effDensity, tMs, "baseline-drop");
      else this.dispatch(dropCue.event, dropBalanced, effDensity, tMs, dropCue.cueKind, dropCue.cellBias);
      return;
    }
    if (cue !== null) {
      this.dispatch(cue.event, liveBalanced, effDensity, tMs, cue.cueKind, cue.cellBias);
      return;
    }
    if (ev !== null && ev.type === "section") {
      // M4.9 Music Gate: section/buildup wait for music when raw bands exist.
      if (!musicBlocked && this.content.canAutoTrigger(tMs, false)) {
        this.dispatch(ev, liveBalanced, effDensity, tMs, "baseline-section");
      }
      return;
    }
    if (ev !== null && ev.type === "buildup" && !musicBlocked && this.content.canAutoTrigger(tMs, false)) {
      this.dispatch(
        { ...ev, confidence: Math.max(ev.confidence, 0.65) },
        liveBalanced, Math.max(effDensity, 6.5), tMs, "baseline-buildup",
        [0, 0, 0.40, 0, 0, 0.55, 0, 0, 0.65],
      );
    }
  }

  semantic(frame) {
    const cue = this.content.updateSemantic(frame);
    if (cue === null || this.lastSampleT <= 0) return;
    let semBalanced = this.lastBands;
    let semDensity = 0;
    try {
      const s = this.detector.state(this.lastSampleT);
      semDensity = s.density;
      const sigScaled = { low: s.signature.low * s.total, mid: s.signature.mid * s.total, high: s.signature.high * s.total };
      semBalanced = rebalanceBands(
        sigScaled.low + sigScaled.mid + sigScaled.high > 0 ? sigScaled : this.lastBands, this.bandRef);
    } catch { /* pre-warmup — fall back to the last gated bands */ }
    this.dispatch(cue.event, semBalanced, semDensity, cue.event.tMs, cue.cueKind, cue.cellBias);
  }
}

/** Zero-repeat shuffle bag over the venue deck: one next() per trigger (column mode). */
function poolStats(triggers) {
  const pool = new ColumnDeckPool();
  pool.setDeck(1, Array.from({ length: DECK_COLS }, (_, i) => i + 1));
  pool.setRange({ minCol: null, maxCol: null });
  const picks = [];
  let backToBack = 0;
  for (let i = 0; i < triggers.length; i++) {
    const col = pool.next();
    if (col === null) continue;
    if (picks.length > 0 && picks[picks.length - 1] === col) backToBack++;
    picks.push(col);
  }
  return { picks, unique: new Set(picks).size, backToBack, cycles: pool.cycleCount };
}

function printBreakdown(replay) {
  const kinds = new Set([...Object.keys(replay.dispatched), ...Object.keys(replay.triggered)]);
  for (const kind of [...kinds].sort()) {
    const d = replay.dispatched[kind] ?? 0;
    const t = replay.triggered[kind] ?? 0;
    console.log(`    ${kind.padEnd(18)} dispatch ${String(d).padStart(2)}  trigger ${String(t).padStart(2)}  hold ${String(d - t).padStart(2)}`);
  }
}

function printPool(stats) {
  console.log(
    `  ColumnDeckPool ${DECK_COLS} cols (medium): ${stats.picks.length} picks → ` +
    `${stats.unique} unique cols, ${stats.backToBack} back-to-back repeats, ${stats.cycles} completed cycles`,
  );
}

// ── Source A: meta band replay ──────────────────────────────────────────────
const meta = JSON.parse(fs.readFileSync(META_PATH, "utf8"));
const metaReplay = new VenueReplay();
let lowPinned = 0;
for (const row of meta.bandSamples) {
  const [tMs, gl, gm, gh, rl, rm, rh] = row;
  if (rl >= 0.99) lowPinned++;
  metaReplay.sample(tMs, { low: gl, mid: gm, high: gh }, { low: rl, mid: rm, high: rh });
}
const metaContent = metaReplay.content.state();
const metaOldDecisions = meta.decisions.length;
const metaOldTriggers = meta.decisions.filter((d) => d.kind === "trigger").length;
const metaPool = poolStats(metaReplay.triggers);

// ── Source B: telemetry replay (synthesized SemanticFrames) ─────────────────
const rawLines = fs.readFileSync(TELEMETRY_PATH, "utf8").split("\n").filter((l) => l.trim().length > 0);
const messages = rawLines.map((l) => JSON.parse(l));
const ticks = messages.filter((m) => m.kind === "tick");
const recordedDecisions = messages.filter((m) => m.kind === "decision");

// tMs → wall lookup (ticks are 100 ms apart; nearest tick is accurate to ±50 ms).
const tickTMs = ticks.map((t) => t.tMs);
function wallAt(tMs) {
  let lo = 0;
  let hi = tickTMs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tickTMs[mid] < tMs) lo = mid + 1;
    else hi = mid;
  }
  const cand = [ticks[lo], ticks[Math.max(0, lo - 1)]];
  let best = cand[0];
  for (const t of cand) if (Math.abs(t.tMs - tMs) < Math.abs(best.tMs - tMs)) best = t;
  return best.wall;
}

const teleReplay = new VenueReplay();
let musicPresentTicks = 0;
let postMusicPresentTicks = 0;
let postTicks = 0;
for (const t of ticks) {
  const c = t.content ?? {};
  const frame = {
    tMs: t.tMs,
    ready: Boolean(c.yamnetReady),
    music: c.musicProb ?? 0,
    electronic: c.electronic ?? 0,
    vocalChant: c.vocalChant ?? 0,
    drums: 0, // not recorded in the telemetry content snapshot
    silence: 0,
    yamnetNovelty: c.yamnetNovelty ?? 0,
    topClass: c.topClass ?? "",
    inferMs: c.yamnetInferMs ?? 0,
  };
  teleReplay.semantic(frame);
  if (t.bands) teleReplay.sample(t.tMs, t.bands, t.raw);
  if (teleReplay.content.isMusicPresent()) musicPresentTicks++;
  if (inWindow(t.wall, POST_WINDOW)) {
    postTicks++;
    if (teleReplay.content.isMusicPresent()) postMusicPresentTicks++;
  }
}

const oldByWindow = { pre: 0, post: 0 };
for (const d of recordedDecisions) {
  if (d.decisionKind !== "trigger") continue;
  if (inWindow(d.wall, PRE_WINDOW)) oldByWindow.pre++;
  else if (inWindow(d.wall, POST_WINDOW)) oldByWindow.post++;
}
const newByWindow = { pre: 0, post: 0 };
const postTriggers = [];
for (const tr of teleReplay.triggers) {
  const wall = wallAt(tr.tMs);
  if (inWindow(wall, PRE_WINDOW)) newByWindow.pre++;
  else if (inWindow(wall, POST_WINDOW)) {
    newByWindow.post++;
    postTriggers.push({ ...tr, wall });
  }
}

// ── Report ───────────────────────────────────────────────────────────────────
console.log("=== M4.9 venue replay — 2026-11-29 morning (Arena 7.23.2) ===");
console.log("");
console.log(`[META] ${fmtHkt(meta.startWall)}–${fmtHkt(meta.endWall)} · ${meta.bandSamples.length} band rows · no YAMNet posteriors → legacy music gate`);
console.log(
  `  lowClipping=${metaContent.lowClipping} clipFrac=${metaContent.clipFrac.toFixed(3)} ` +
  `(raw.low ≥ 0.99 in ${pct(lowPinned, meta.bandSamples.length)} of rows)`,
);
console.log(`  OLD recorded: ${metaOldDecisions} decisions / ${metaOldTriggers} triggers`);
console.log(`  NEW replay:   ${metaReplay.triggers.length} triggers (${Object.values(metaReplay.dispatched).reduce((a, b) => a + b, 0)} dispatches)`);
printBreakdown(metaReplay);
printPool(metaPool);
console.log("");
console.log(`[TELEMETRY] ${fmtHkt(ticks[0].wall)}–${fmtHkt(ticks[ticks.length - 1].wall)} · ${ticks.length} ticks · SemanticFrame synthesized per tick from recorded posteriors (drums=0 n/a)`);
console.log(`  PRE  music 06:40:00–06:41:55:  OLD ${oldByWindow.pre} triggers / NEW ${newByWindow.pre} triggers`);
console.log(`  POST show  06:42:00–06:49:44:  OLD ${oldByWindow.post} triggers / NEW ${newByWindow.post} triggers  (M4.9 target 0–${POST_TARGET_MAX})`);
console.log(`  POST musicPresent duty: ${pct(postMusicPresentTicks, postTicks)} of ${postTicks} ticks (8 s hold from the music tail)`);
for (const tr of postTriggers) {
  console.log(`    NEW POST trigger → ${fmtHkt(tr.wall)} ${tr.cueKind} · ${tr.reason}`);
}
console.log("  NEW telemetry cue breakdown (all windows):");
printBreakdown(teleReplay);
const telePool = poolStats(teleReplay.triggers);
printPool(telePool);
console.log("");
const postPass = newByWindow.post <= POST_TARGET_MAX;
console.log(`RESULT: POST-show gate ${postPass ? "PASS" : "FAIL"} (old ${oldByWindow.post} false triggers → new ${newByWindow.post}, target ≤ ${POST_TARGET_MAX})`);
if (!postPass) process.exitCode = 1;