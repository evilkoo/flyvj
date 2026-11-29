// M4.7 C1 content layer — arrangement cues fused from DSP novelty (chroma ring) and YAMNet
// class posteriors. PURE module: zero DOM, zero ONNX imports — runs in the decision worker
// and directly under `node --test`. Emits ContentCue = StructureEvent + static nine-grid
// bias, which the worker funnels through decideOnEvent (cellBias term).
// Cue kinds:
//   breakdown  — raw bass collapses below the groove reference (instant anti-drop)
//   drop-return— kick energy rebounds after a prolonged bass dip / breakdown
//   vocal-entry/exit — YAMNet vocal-chant hysteresis on SemanticFrames
//   hihat-lift — relative HIGH-band pulse lift (independent of the room mic level)
//   arrangement— fused YAMNet + chroma novelty shift without loudness change
// M4.8: adaptive RELATIVE density (densityRef) + effectiveDensity so the Col 2/3 motion
// tiers unlock on room mics and clean feeds alike.
// M4.9: Music Gate (YAMNet posteriors with an 8s hold so post-show talking never fires
// cues), low-band clipping detector + MID-onset fallback (clipped sub-bass club PA pins
// raw.low at 1.0 → YAMNet says "Vehicle"), and the dual-track groove auto-advance.
// Erasable-syntax-only for node --test.

import type { BandEnergy } from "./dsp.ts";
import type { GridCell, StructureEvent } from "./detector.ts";

/** One YAMNet inference result (main thread posts these as `{ type: "semantic" }`). */
export interface SemanticFrame {
  tMs: number;
  ready: boolean;
  music: number;
  electronic: number;
  vocalChant: number;
  drums: number;
  silence: number;
  /** M4.9.1: spoken-voice group posterior (optional for older workers / replays). */
  speech?: number;
  yamnetNovelty: number;
  topClass: string;
  inferMs: number;
}

/** Snapshot attached to every `{ kind: "state" }` post (cockpit diagnostics). */
export interface ContentState {
  chromaNovelty: number;
  yamnetNovelty: number;
  shiftScore: number;
  antiDropActive: boolean;
  vocalActive: boolean;
  inBreakdown: boolean;
  musicProb: number;
  vocalChant: number;
  electronic: number;
  yamnetReady: boolean;
  yamnetInferMs: number;
  topClass: string;
  lastCue: string | null;
  hiHatActive: boolean;
  effectiveDensity: number;
  /** M4.9: Music Gate verdict (post-show speech must hold every auto cue). */
  musicPresent: boolean;
  /** M4.9.1: spoken-voice posterior actually used by the gate. */
  speechProb: number;
  /** M4.9.1: speech dominates and no strong music backing → hold every cue. */
  speechDominant: boolean;
  /** M4.9: raw.low ≥ 0.99 for ≥25% of the last 3s → the sub-bass is clipping. */
  lowClipping: boolean;
  clipFrac: number;
  pace: PaceMode;
}

export type PaceMode = "slow" | "medium" | "fast";

/** Groove auto-advance period per operator pace (no cue → keep the decks rotating). */
export const PACE_GROOVE_MS: Record<PaceMode, number> = { slow: 22000, medium: 12000, fast: 6500 };
/** Section cooldown per pace; medium stays at the M4.7 4.5s so existing contracts hold. */
export const PACE_COOLDOWN_MS: Record<PaceMode, number> = { slow: 7000, medium: 4500, fast: 2500 };

const MUSIC_CONFIRM_MS = 2000;
const MUSIC_HOLD_MS = 8000;
const NOISE_HOLD_MS = 2000;
const SPEECH_TOP_RE = /^(speech|child speech|conversation|narration|babbling|speech synthesizer|whispering|laughter|giggle|chuckle|chatter|hubbub)/i;
const NOISE_TOP_RE = /^(silence|mechanical fan|inside, small room|white noise|microwave oven|air conditioning|mechanisms|hum|buzz|static)/i;
const CLIP_EMA_MS = 3000;
const CLIP_THRESHOLD = 0.25;
const CLIP_DENSITY_FLOOR = 2.5;
const GROOVE_BEAT_SNAP_MS = 1500;

export type ContentCueKind =
  | "breakdown" | "drop-return" | "vocal-entry" | "vocal-exit" | "hihat-lift" | "arrangement"
  | "groove-pulse";

export interface ContentCue {
  event: StructureEvent;
  cellBias: number[];
  cueKind: ContentCueKind;
}

export const MAX_CHROMA_BUCKETS = 48; // 250ms buckets → 12s ring
const BUCKET_MS = 250;
const CHROMA_BINS = 12;

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/**
 * 12-bin chroma from a Web Audio byte frequency spectrum.
 * Byte value 0 = below the analyser floor (-100 dB) → skip; else byte v maps linearly to
 * -100..-30 dB, converted to linear power so a peak bin dominates the L1-normalised vector.
 */
export function extractChroma12(freq: Uint8Array, sampleRate: number, fftSize: number): number[] {
  const chroma = new Array<number>(CHROMA_BINS).fill(0);
  const topBin = Math.min(freq.length, fftSize / 2);
  for (let b = 1; b < topBin; b++) {
    const hz = (b * sampleRate) / fftSize;
    if (hz < 80 || hz > 2000) continue;
    const bVal = freq[b] ?? 0;
    if (bVal === 0) continue;
    const pc = ((Math.round(12 * Math.log2(hz / 440)) % 12) + 12) % 12;
    const db = -100 + (bVal / 255) * 70;
    chroma[pc] += Math.pow(10, db / 10);
  }
  let total = 0;
  for (let i = 0; i < CHROMA_BINS; i++) total += chroma[i];
  if (total <= 0) return new Array<number>(CHROMA_BINS).fill(0);
  for (let i = 0; i < CHROMA_BINS; i++) chroma[i] /= total;
  return chroma;
}

/** 1 − cosine similarity, clamped to [0, 1]; 0 when either vector has no energy. */
export function cosineDistance(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na <= 1e-12 || nb <= 1e-12) return 0;
  return clamp(1 - dot / Math.sqrt(na * nb), 0, 1);
}

export interface SampleParams {
  tMs: number;
  raw?: BandEnergy;
  density: number;
  regularity: number;
  novLow: number;
  chroma?: number[];
  bpm: number | null;
  cell: GridCell;
}

/**
 * Band onset density (onsets per second over a 2s window) with an adaptive 3s
 * mean/variance threshold — the M4.8 HIGH-band tracker extracted so the M4.9 MID
 * fallback can share the exact same EMA math instead of duplicating it.
 */
class BandPulseTracker {
  private ring: number[] = [];
  private deltaMean = 0;
  private deltaVar = 0;
  private onsets: number[] = [];
  private lastOnsetT = -1e9;
  density = 0;

  /** Feed one band value (0..1) at `tMs`; `dtMs` is clamped like the M4.8 predictor. */
  update(value: number, dtMs: number, tMs: number): void {
    this.ring.push(value);
    if (this.ring.length > 4) this.ring.shift();
    const delta = Math.max(0, value - this.ring[0]);
    const a = 1 - Math.exp(-Math.max(1, Math.min(250, dtMs)) / 3000);
    const dv = delta - this.deltaMean;
    this.deltaMean += dv * a;
    this.deltaVar += (dv * dv - this.deltaVar) * a;
    const std = Math.sqrt(Math.max(0, this.deltaVar));
    const threshold = Math.max(0.008, 1.5 * this.deltaMean + 0.9 * std);
    if (delta > threshold && tMs - this.lastOnsetT >= 90) {
      this.lastOnsetT = tMs;
      this.onsets.push(tMs);
    }
    while (this.onsets.length > 0 && this.onsets[0] < tMs - 2000) this.onsets.shift();
    this.density = this.onsets.length / 2;
  }

  reset(): void {
    this.ring = [];
    this.deltaMean = 0;
    this.deltaVar = 0;
    this.onsets = [];
    this.lastOnsetT = -1e9;
    this.density = 0;
  }
}

/**
 * C1 content analyzer: rolling chroma novelty + raw-energy groove/anti-drop tracker +
 * YAMNet vocal hysteresis + fused arrangement-shift detector. Every emitted cue calls
 * noteAutoTrigger() so the shared anti-chatter cooldowns hold even when the decision
 * layer HOLDs (e.g. master suppression).
 */
export class ContentAnalyzer {
  // rolling 250ms chroma buckets (12s ring)
  private readonly bucketId = new Int32Array(MAX_CHROMA_BUCKETS).fill(-1);
  private readonly bucketSum = new Float64Array(MAX_CHROMA_BUCKETS * CHROMA_BINS);
  private readonly bucketFrames = new Int32Array(MAX_CHROMA_BUCKETS);

  chromaNovelty = 0;
  yamnetNovelty = 0;
  shiftScore = 0;
  musicProb = 0;
  vocalChant = 0;
  electronic = 0;
  yamnetReady = false;
  yamnetInferMs = 0;
  topClass = "";
  antiDropActive = false;
  vocalActive = false;
  inBreakdown = false;
  hiHatActive = false;
  effectiveDensity = 0;
  musicPresent = false;
  speechProb = 0;
  speechDominant = false;
  lowClipping = false;
  clipFrac = 0;
  pace: PaceMode = "medium";

  private sawFirstYamnet = false;
  private musicConfirmSince: number | null = null;
  private musicPresentSince: number | null = null;
  private speechDominantSince: number | null = null;
  private lastSilence = 0;

  private densityRef = 2.2;
  private rawHighFast = 0;
  private rawHighSlow = 0;
  private readonly highPulse = new BandPulseTracker();
  private readonly midPulse = new BandPulseTracker();
  private highOnsetDensity = 0;
  private midOnsetDensity = 0;
  private hiHatHoldSince: number | null = null;
  private hiHatLowSince: number | null = null;

  private lastSemantic: SemanticFrame | null = null;
  private lastCue: string | null = null;
  private lastDrums = 0;
  private lastMusicSeenT = -1e9;

  private lastT = 0;
  private lastDensity = 0;
  private lastReg = 0;
  private lastNovLow = 0;
  private lastBpm: number | null = null;
  private lastCell: GridCell = { row: 1, col: 1 };
  private lastRawTotal = 0;

  private lowSigFast = 0;
  private lowSigMed = 0;
  private rawLowMed = 0;
  private prevLowSig = 0;
  private grooveLowRef = 0;

  private antiDropSince: number | null = null;
  private lowDipSince: number | null = null;
  private breakdownSince = -1;
  private vocalLowSince: number | null = null;

  private lastAutoTriggerT = -1e9;
  private lastSectionTriggerT = -1e9;
  private lastDropTriggerT = -1e9;
  private lastDropT = -1e9;

  constructor() {
    this.reset();
  }

  state(): ContentState {
    return {
      chromaNovelty: this.chromaNovelty,
      yamnetNovelty: this.yamnetNovelty,
      shiftScore: this.shiftScore,
      antiDropActive: this.antiDropActive,
      vocalActive: this.vocalActive,
      inBreakdown: this.inBreakdown,
      musicProb: this.musicProb,
      vocalChant: this.vocalChant,
      electronic: this.electronic,
      yamnetReady: this.yamnetReady,
      yamnetInferMs: this.yamnetInferMs,
      topClass: this.topClass,
      lastCue: this.lastCue,
      hiHatActive: this.hiHatActive,
      effectiveDensity: this.effectiveDensity,
      musicPresent: this.musicPresent,
      speechProb: this.speechProb,
      speechDominant: this.speechDominant,
      lowClipping: this.lowClipping,
      clipFrac: this.clipFrac,
      pace: this.pace,
    };
  }

  getEffectiveDensity(): number {
    return this.effectiveDensity;
  }

  isMusicPresent(): boolean {
    return this.musicPresent;
  }

  setPace(pace: PaceMode): void {
    this.pace = pace;
  }

  noteAutoTrigger(tMs: number, isDrop = false): void {
    this.lastAutoTriggerT = tMs;
    if (isDrop) this.lastDropTriggerT = tMs;
    else this.lastSectionTriggerT = tMs;
  }

  /** Shared cooldown. Drop: 4.5s since last drop AND 2.5s since last section (so a drop
   *  2.5s+ after a breakdown is never blocked). Section: pace-dependent since any auto trigger. */
  canAutoTrigger(tMs: number, isDrop: boolean): boolean {
    if (isDrop) return tMs - this.lastDropTriggerT >= 4500 && tMs - this.lastSectionTriggerT >= 2500;
    return tMs - this.lastAutoTriggerT >= PACE_COOLDOWN_MS[this.pace];
  }

  /** False-drop suppressor for the detector's baseline drops. `raw === undefined`
   *  (legacy band-only mode) always allows — keeps the M4 unit sims intact. */
  shouldAllowBaselineDrop(raw: BandEnergy | undefined, density: number, tMs: number): boolean {
    void tMs;
    if (!raw) return true;
    if (!this.musicPresent || this.speechDominant) return false;
    if (density < 1.3 && raw.low + raw.mid + raw.high < 0.85) return false;
    if (this.grooveLowRef >= 0.45 && raw.low < 0.74 * this.grooveLowRef) return false;
    if (
      this.yamnetReady &&
      !this.isClippedClubPa() &&
      this.musicProb < 0.22 && this.electronic < 0.12 && this.lastDrums < 0.14 &&
      (this.speechDominant || this.vocalChant < 0.30)
    ) return false;
    return true;
  }

  updateSample(params: SampleParams): ContentCue | null {
    const tMs = params.tMs;
    const dt = clamp(tMs - this.lastT, 1, 250);
    this.lastT = tMs;
    this.lastDensity = params.density;
    this.lastReg = params.regularity;
    this.lastNovLow = params.novLow;
    this.lastBpm = params.bpm;
    this.lastCell = params.cell;

    if (params.chroma && params.chroma.length >= CHROMA_BINS) {
      this.addChromaFrame(tMs, params.chroma);
      this.updateChromaNovelty(tMs);
      this.refreshShiftScore();
    }

    let cue: ContentCue | null = null;
    if (params.raw) {
      const raw = params.raw;
      this.lastRawTotal = raw.low + raw.mid + raw.high;
      const dtSlow = Math.min(dt, 250);

      // ── M4.9 low-band clipping: how often raw.low pins at the ADC ceiling ──
      const clipNow = raw.low >= 0.99 ? 1 : 0;
      this.clipFrac += (clipNow - this.clipFrac) * (1 - Math.exp(-dtSlow / CLIP_EMA_MS));
      this.lowClipping = this.clipFrac >= CLIP_THRESHOLD;

      // A clipped LOW has no contrast left — blend in MID so a kick/bass drop is still
      // visible (venue raws sit at 1.0 for minutes while YAMNet hears "Vehicle").
      const lowSig = this.lowClipping ? 0.35 * raw.low + 0.65 * raw.mid : raw.low;
      this.lowSigFast += (lowSig - this.lowSigFast) * (1 - Math.exp(-dtSlow / 250));
      this.lowSigMed += (lowSig - this.lowSigMed) * (1 - Math.exp(-dtSlow / 3000));
      this.rawLowMed += (raw.low - this.rawLowMed) * (1 - Math.exp(-dtSlow / 3000));
      this.refreshMusicGate(tMs);

      // Groove low reference: rises only in rhythmic music (density gate), decays very slowly
      // so an AmbientGate creep cannot erase "the bass used to be here".
      if (lowSig > this.grooveLowRef && params.density >= 1.5) {
        this.grooveLowRef += (lowSig - this.grooveLowRef) * (1 - Math.exp(-dtSlow / 500));
      } else if (lowSig < this.grooveLowRef) {
        this.grooveLowRef += (lowSig - this.grooveLowRef) * (1 - Math.exp(-dtSlow / 45000));
      }

      // Instant anti-drop / breakdown: bass collapses vs its 3s mean while a groove exists.
      if (this.grooveLowRef >= 0.40 && this.lowSigMed >= 0.35) {
        const lowDropped = lowSig <= this.lowSigMed * 0.65 || this.lowSigMed - lowSig >= 0.085;
        if (lowDropped) {
          if (this.antiDropSince === null) this.antiDropSince = tMs;
        } else {
          this.antiDropSince = null;
        }
        this.antiDropActive = lowDropped;
        if (lowDropped && this.antiDropSince !== null && tMs - this.antiDropSince >= 220 && !this.inBreakdown &&
            this.musicPresent && !this.speechDominant) {
          this.inBreakdown = true;
          this.breakdownSince = tMs;
          if (this.canAutoTrigger(tMs, false)) {
            cue = this.makeCue("breakdown", {
              type: "section", tMs, confidence: 0.72, reason: "C1 BREAKDOWN anti-drop",
              novLow: params.novLow, density: params.density, bpm: params.bpm, cell: params.cell,
            }, [0.55, 0, 0, 0.55, 0, 0, 0.55, 0, 0], false);
          }
        }
      } else {
        this.antiDropActive = false;
        this.antiDropSince = null;
      }

      // Bass-dip clock for the kick-return drop (starts before breakdown detection).
      if (this.inBreakdown || (this.grooveLowRef >= 0.40 && this.lowSigMed < 0.72 * this.grooveLowRef)) {
        if (this.lowDipSince === null) this.lowDipSince = tMs;
      } else {
        this.lowDipSince = null;
      }

      // Raw kick-return drop: bass comes back after a ≥3s dip.
      if (
        cue === null &&
        this.musicPresent &&
        !this.speechDominant &&
        (this.inBreakdown || (this.grooveLowRef >= 0.40 && this.lowSigMed < 0.72 * this.grooveLowRef)) &&
        this.lowDipSince !== null && tMs - this.lowDipSince >= 3000 &&
        lowSig >= Math.max(0.45, 0.84 * this.grooveLowRef) &&
        (lowSig - this.prevLowSig >= 0.018 || params.novLow >= 1.4) &&
        (!this.yamnetReady || this.musicProb >= 0.25 || this.electronic >= 0.15 || (!this.speechDominant && this.vocalChant >= 0.35)) &&
        this.canAutoTrigger(tMs, true) &&
        tMs - this.lastDropT >= 5000
      ) {
        this.inBreakdown = false;
        this.lowDipSince = null;
        this.antiDropSince = null;
        this.antiDropActive = false;
        this.lastDropT = tMs;
        cue = this.makeCue("drop-return", {
          type: "drop", tMs, confidence: 0.82, reason: "C1 DROP kick-return",
          novLow: params.novLow, density: params.density, bpm: params.bpm, cell: params.cell,
        }, [0, 0.55, 0.55, 0, 0, 0, 0, 0, 0], true);
      }
      this.prevLowSig = lowSig;

      // ── M4.8 adaptive RELATIVE density reference (30s EMA, only while sound is present) ──
      if (this.lastRawTotal > 0.20 || params.density > 0.5) {
        const aRef = 1 - Math.exp(-dtSlow / 30000);
        this.densityRef = clamp(this.densityRef + (params.density - this.densityRef) * aRef, 1.2, 6.0);
      }

      // ── independent RELATIVE hi-hat / high-band lift detector (shared MID tracker M4.9) ──
      // 4-sample ring ≈ 48ms lookback; the fast/slow HIGH EMAs run at 400ms / 6s so a hat
      // layer that is merely louder than the room floor still clears the RATIO test.
      this.rawHighFast += (raw.high - this.rawHighFast) * (1 - Math.exp(-dtSlow / 400));
      this.rawHighSlow += (raw.high - this.rawHighSlow) * (1 - Math.exp(-dtSlow / 6000));
      this.highPulse.update(raw.high, dtSlow, tMs);
      this.midPulse.update(raw.mid, dtSlow, tMs);
      this.highOnsetDensity = this.highPulse.density;
      this.midOnsetDensity = this.midPulse.density;

      const highLifted =
        (this.rawHighFast >= Math.max(0.04, this.rawHighSlow * 1.38) ||
          this.rawHighFast - this.rawHighSlow >= 0.055) &&
        this.highOnsetDensity >= 2.0 &&
        this.musicPresent &&
        !this.speechDominant &&
        !this.antiDropActive;

      if (!this.hiHatActive) {
        if (highLifted) {
          if (this.hiHatHoldSince === null) this.hiHatHoldSince = tMs;
          if (
            tMs - this.hiHatHoldSince >= 450 &&
            this.musicPresent &&
            !this.speechDominant &&
            (!this.yamnetReady || this.musicProb >= 0.28 || this.electronic >= 0.15 || (!this.speechDominant && this.vocalChant >= 0.35)) &&
            this.canAutoTrigger(tMs, false)
          ) {
            this.hiHatActive = true;
            this.hiHatLowSince = null;
            // never overwrite a higher-priority breakdown/drop-return on the same sample
            if (cue === null) {
              cue = this.makeCue("hihat-lift", {
                type: "section", tMs, confidence: 0.74, reason: "C1 HI-HAT lift (high pulse)",
                novLow: params.novLow, density: params.density, bpm: params.bpm, cell: params.cell,
              }, [0, 0.20, 0.45, 0, 0.35, 0.55, 0, 0.40, 0.65], false);
            }
          }
        } else {
          this.hiHatHoldSince = null;
        }
      } else if (this.rawHighFast < this.rawHighSlow * 1.10 && this.highOnsetDensity < 1.5) {
        if (this.hiHatLowSince === null) this.hiHatLowSince = tMs;
        if (tMs - this.hiHatLowSince >= 2000) {
          this.hiHatActive = false;
          this.hiHatLowSince = null;
        }
      } else {
        this.hiHatLowSince = null;
      }

      // ── M4.8 relative density → effectiveDensity (Col 1 STATIC breakdown, Col 2 groove,
      //    Col 3 when the relative groove + hat / high-onset energy lifts) ──
      if (this.inBreakdown && !this.hiHatActive) {
        this.effectiveDensity = clamp((params.density / Math.max(1.2, this.densityRef)) * 2.2, 0, 2.4);
      } else if (this.lowClipping) {
        // Clipped sub-bass: the LOW tier carries no contrast, so the MID/HIGH taps decide Col 3.
        const midHighOnset = Math.max(this.highOnsetDensity, this.midOnsetDensity);
        this.effectiveDensity = clamp(
          (params.density / Math.max(1.2, this.densityRef)) * 3.0 +
            (this.hiHatActive ? 1.8 : 0) +
            (midHighOnset >= CLIP_DENSITY_FLOOR ? 1.4 : 0),
          0, 8.5,
        );
      } else {
        this.effectiveDensity = clamp(
          (params.density / Math.max(1.2, this.densityRef)) * 3.3 +
            (this.hiHatActive ? 1.8 : 0) +
            (this.highOnsetDensity >= 3.0 ? 1.2 : 0),
          0, 8.5,
        );
      }
    } else {
      this.lastRawTotal = 0;
      this.refreshMusicGate(tMs);
    }

    if (cue === null && params.raw && this.musicPresent && !this.inBreakdown) {
      cue = this.maybeGroovePulse(params, tMs);
    }
    if (cue === null) cue = this.maybeArrangementCue(tMs);
    return cue;
  }

  updateSemantic(frame: SemanticFrame): ContentCue | null {
    this.lastSemantic = frame;
    this.yamnetReady = frame.ready;
    this.yamnetNovelty = frame.yamnetNovelty;
    this.musicProb = frame.music;
    this.vocalChant = frame.vocalChant;
    this.electronic = frame.electronic;
    this.lastDrums = frame.drums;
    this.yamnetInferMs = frame.inferMs;
    this.topClass = frame.topClass;
    this.refreshShiftScore();
    this.speechProb = typeof frame.speech === "number" && Number.isFinite(frame.speech)
      ? frame.speech
      : SPEECH_TOP_RE.test(frame.topClass) ? Math.max(frame.vocalChant, 0.65) : 0;
    this.lastSilence = Number.isFinite(frame.silence) ? frame.silence : 0;
    // First ready YAMNet frame: wipe any music latch accumulated from raw-only startup
    // (mic open before the WASM model warms up would otherwise hold cues for 8s).
    if (frame.ready && !this.sawFirstYamnet) {
      this.sawFirstYamnet = true;
      this.lastMusicSeenT = -1e9;
      this.musicPresent = false;
      this.musicConfirmSince = null;
      this.musicPresentSince = null;
    }
    this.speechDominant = this.evaluateSpeechDominant();
    // M4.9.2: sustained-music entry — 2s of continuous clean music frames. Time-based and
    // updated ONLY on semantic hops so the 16ms sample loop can never inflate the streak.
    const cleanMusicEntry = frame.ready && !this.speechDominant && this.speechProb < 0.25 &&
      (this.musicProb >= 0.45 || this.electronic >= 0.22 ||
        (this.lastDrums >= 0.25 && this.musicProb >= 0.35));
    if (cleanMusicEntry) this.musicConfirmSince ??= frame.tMs;
    else this.musicConfirmSince = null;
    if (this.speechDominant) {
      this.speechDominantSince ??= frame.tMs;
      if (frame.tMs - this.speechDominantSince >= 1000) this.lastMusicSeenT = -1e9;
    } else {
      this.speechDominantSince = null;
    }
    this.refreshMusicGate(frame.tMs);
    if (!frame.ready) return null;

    if (!this.vocalActive && frame.vocalChant >= 0.55) {
      const canFire = frame.vocalChant >= 0.70
        ? frame.tMs - this.lastAutoTriggerT >= 2500
        : this.canAutoTrigger(frame.tMs, false);
      if (canFire && this.musicPresent && !this.speechDominant) {
        this.vocalActive = true;
        this.vocalLowSince = null;
        return this.makeCue("vocal-entry", {
          type: "section", tMs: frame.tMs, confidence: 0.78,
          reason: `C1 VOCAL/CHANT entry (${frame.topClass})`,
          novLow: this.lastNovLow, density: this.lastDensity, bpm: this.lastBpm, cell: this.lastCell,
        }, [0, 0, 0, 0.55, 0, 0, 0.55, 0.55, 0], false);
      }
      return null;
    }
    if (this.vocalActive && frame.vocalChant < 0.20) {
      if (this.vocalLowSince === null) this.vocalLowSince = frame.tMs;
      if (frame.tMs - this.vocalLowSince >= 3000 || frame.yamnetNovelty >= 0.38) {
        this.vocalActive = false;
        this.vocalLowSince = null;
        if (this.canAutoTrigger(frame.tMs, false) && this.musicPresent && !this.speechDominant) {
          return this.makeCue("vocal-exit", {
            type: "section", tMs: frame.tMs, confidence: 0.72, reason: "C1 VOCAL/CHANT exit",
            novLow: this.lastNovLow, density: this.lastDensity, bpm: this.lastBpm, cell: this.lastCell,
          }, [0, 0.48, 0, 0, 0.48, 0.48, 0, 0, 0], false);
        }
      }
      return null;
    }
    if (this.vocalActive) this.vocalLowSince = null;
    return this.maybeArrangementCue(frame.tMs);
  }

  reset(): void {
    this.bucketId.fill(-1);
    this.bucketSum.fill(0);
    this.bucketFrames.fill(0);
    this.chromaNovelty = 0;
    this.yamnetNovelty = 0;
    this.shiftScore = 0;
    this.musicProb = 0;
    this.vocalChant = 0;
    this.electronic = 0;
    this.yamnetReady = false;
    this.yamnetInferMs = 0;
    this.topClass = "";
    this.antiDropActive = false;
    this.vocalActive = false;
    this.inBreakdown = false;
    this.hiHatActive = false;
    this.effectiveDensity = 0;
    this.musicPresent = false;
    this.speechProb = 0;
    this.speechDominant = false;
    this.sawFirstYamnet = false;
    this.musicConfirmSince = null;
    this.musicPresentSince = null;
    this.speechDominantSince = null;
    this.lastSilence = 0;
    this.lowClipping = false;
    this.clipFrac = 0;
    this.densityRef = 2.2;
    this.rawHighFast = 0;
    this.rawHighSlow = 0;
    this.highPulse.reset();
    this.midPulse.reset();
    this.highOnsetDensity = 0;
    this.midOnsetDensity = 0;
    this.hiHatHoldSince = null;
    this.hiHatLowSince = null;
    this.lastSemantic = null;
    this.lastCue = null;
    this.lastDrums = 0;
    this.lastMusicSeenT = -1e9;
    this.lastT = 0;
    this.lastDensity = 0;
    this.lastReg = 0;
    this.lastNovLow = 0;
    this.lastBpm = null;
    this.lastCell = { row: 1, col: 1 };
    this.lastRawTotal = 0;
    this.lowSigFast = 0;
    this.lowSigMed = 0;
    this.rawLowMed = 0;
    this.prevLowSig = 0;
    this.grooveLowRef = 0;
    this.antiDropSince = null;
    this.lowDipSince = null;
    this.breakdownSince = -1;
    this.vocalLowSince = null;
    this.lastAutoTriggerT = -1e9;
    this.lastSectionTriggerT = -1e9;
    this.lastDropTriggerT = -1e9;
    this.lastDropT = -1e9;
    // this.pace intentionally survives reset — Start/Recalibrate must not erase the
    // operator's selected pace (same rule as the master mode).
  }

  private makeCue(kind: ContentCueKind, event: StructureEvent, cellBias: number[], isDrop: boolean): ContentCue {
    this.lastCue = kind;
    this.noteAutoTrigger(event.tMs, isDrop);
    return { event, cellBias, cueKind: kind };
  }

  private refreshShiftScore(): void {
    this.shiftScore = this.yamnetReady
      ? 0.62 * clamp(this.yamnetNovelty / 0.42, 0, 1.5) + 0.38 * clamp(this.chromaNovelty / 0.26, 0, 1.5)
      : clamp(this.chromaNovelty / 0.26, 0, 1.5);
  }

  private maybeArrangementCue(tMs: number): ContentCue | null {
    if (!this.musicPresent || this.speechDominant) return null;
    if (!(this.shiftScore >= 0.80 || (this.yamnetReady && this.yamnetNovelty >= 0.45))) return null;
    const gate = this.yamnetReady
      ? this.musicProb >= 0.30 || this.electronic >= 0.15 || (!this.speechDominant && this.vocalChant >= 0.40)
      : this.lastReg >= 0.20 || this.lastRawTotal >= 0.35;
    if (!gate) return null;
    if (!this.canAutoTrigger(tMs, false)) return null;
    const confidence = clamp(0.55 + 0.25 * this.shiftScore, 0.55, 0.88);
    return this.makeCue("arrangement", {
      type: "section", tMs, confidence, reason: `C1 ARRANGEMENT shift (${this.shiftScore.toFixed(2)})`,
      novLow: this.lastNovLow, density: this.lastDensity, bpm: this.lastBpm, cell: this.lastCell,
    }, [0, 0, 0, 0, 0, 0, 0, 0, 0], false);
  }

  /**
   * Dual-track filler: keep the decks rotating when the music grooves but no real section
   * cue lands. Cadence = PACE_GROOVE_MS[pace]; the last 1.5s may snap early on a beat-ish
   * pulse (novLow spike or dense HIGH onsets) when the tempo sits in 70..170 BPM.
   */
  private maybeGroovePulse(params: SampleParams, tMs: number): ContentCue | null {
    if (!this.musicPresent || this.speechDominant || this.musicPresentSince === null) return null;
    // The first auto cue of a track must come from real detection — the filler never
    // pre-empts it, so it also never steals that event's cooldown.
    if (this.lastAutoTriggerT <= -1e8) return null;
    const grooveMs = PACE_GROOVE_MS[this.pace];
    // M4.9.2: the filler needs BOTH the trigger window and a full continuous music run —
    // a 2s clean entry seconds after Start must not fire at a stale lastAutoTriggerT.
    const since = Math.min(tMs - this.lastAutoTriggerT, tMs - this.musicPresentSince);
    if (since < grooveMs - GROOVE_BEAT_SNAP_MS) return null;
    if (!this.canAutoTrigger(tMs, false)) return null;
    const nearBeat = params.bpm !== null && params.bpm >= 70 && params.bpm <= 170 &&
      (params.novLow >= 0.8 || this.highOnsetDensity >= 2.5);
    if (since < grooveMs && !nearBeat) return null;
    return this.makeCue("groove-pulse", {
      type: "section", tMs, confidence: 0.72, reason: `C1 GROOVE pulse (${this.pace})`,
      novLow: params.novLow, density: params.density, bpm: params.bpm, cell: params.cell,
    }, [0.42, 0.42, 0.42, 0, 0, 0, 0, 0, 0], false);
  }

  /** Music evidence for the hold gate (YAMNet posteriors + clipped sub-bass fallback).
   *  M4.9.2: entry needs MUSIC_CONFIRM_MS of continuous clean frames; sustain needs a
   *  low speech posterior so a labelled music bed under talking never re-latches. */
  private hasMusicEvidence(tMs: number): boolean {
    if (this.yamnetReady) {
      if (this.isClippedClubPa()) return true;
      if (this.speechDominant) return false;
      if (!this.musicPresent) return this.musicConfirmSince !== null && tMs - this.musicConfirmSince >= MUSIC_CONFIRM_MS;
      return this.speechProb < 0.40 &&
        (this.musicProb >= 0.25 || this.electronic >= 0.12 || (this.lastDrums >= 0.20 && this.musicProb >= 0.20));
    }
    return this.isClippedClubPa() ||
      (this.lastRawTotal >= 0.40 && this.lastDensity >= 1.5) ||
      (this.lastRawTotal === 0 && this.lastDensity >= 1.5);
  }

  /** A clipped sub-bass club PA often reads as "Vehicle"/"Truck" to YAMNet; sustained loud
   *  LOW plus real MID/HIGH rhythmic onsets still confirms music (and defeats the speech gate). */
  private isClippedClubPa(): boolean {
    return this.rawLowMed >= 0.80 &&
      (this.highOnsetDensity >= 1.2 || this.midOnsetDensity >= 1.2 || this.lastDensity >= 1.2);
  }

  /** M4.9.1/2: spoken voice dominates only when no strong club backing is present.
   *  M4.9.2: bare musicProb or bare drums no longer count as backing — a Music-labelled
   *  Instagram Reel with loud speech posteriors must still hold. */
  private evaluateSpeechDominant(): boolean {
    if (!this.yamnetReady || this.isClippedClubPa()) return false;
    const strongClubBacking = this.electronic >= 0.22 || (this.lastDrums >= 0.22 && this.musicProb >= 0.35);
    return !strongClubBacking && (
      SPEECH_TOP_RE.test(this.topClass) ||
      (this.speechProb >= 0.45 && this.speechProb >= this.musicProb * 0.75) ||
      (this.speechProb >= 0.35 && this.speechProb >= this.musicProb * 1.15)
    );
  }

  private refreshMusicGate(tMs: number): void {
    const prevPresent = this.musicPresent;
    this.speechDominant = this.evaluateSpeechDominant();
    if (this.yamnetReady && this.speechDominant && !this.isClippedClubPa()) {
      this.musicPresent = false;
      this.musicPresentSince = null;
      return;
    }
    if (this.hasMusicEvidence(tMs)) {
      this.lastMusicSeenT = tMs;
      this.musicPresent = true;
      if (!prevPresent) this.musicPresentSince = tMs;
      return;
    }
    // M4.9.2: a quiet room (fan / hum / silence) gets a 2s hold so a short blip or a
    // stray percussive knock cannot keep the decks rotating; real breakdowns keep the 8s.
    const isRoomNoise = this.yamnetReady && !this.isClippedClubPa() &&
      this.musicProb < 0.20 && this.electronic < 0.10 &&
      (this.lastSilence >= 0.45 || NOISE_TOP_RE.test(this.topClass));
    const holdCap = isRoomNoise ? NOISE_HOLD_MS : MUSIC_HOLD_MS;
    this.musicPresent = tMs - this.lastMusicSeenT <= holdCap && this.lastRawTotal >= 0.20;
    if (!this.musicPresent) {
      this.musicPresentSince = null;
      // Keep the entry clock alive while music has never opened — the 16ms tick must not
      // wipe a clean 2s confirmation that updateSemantic is still building.
      if (prevPresent) this.musicConfirmSince = null;
    } else if (!prevPresent) {
      this.musicPresentSince = tMs;
    }
  }

  private addChromaFrame(tMs: number, chroma: number[]): void {
    const bId = Math.floor(tMs / BUCKET_MS);
    const slot = ((bId % MAX_CHROMA_BUCKETS) + MAX_CHROMA_BUCKETS) % MAX_CHROMA_BUCKETS;
    if (this.bucketId[slot] !== bId) {
      this.bucketId[slot] = bId;
      this.bucketFrames[slot] = 0;
      this.bucketSum.fill(0, slot * CHROMA_BINS, slot * CHROMA_BINS + CHROMA_BINS);
    }
    let energy = 0;
    for (let i = 0; i < CHROMA_BINS; i++) {
      const v = chroma[i];
      if (!Number.isFinite(v) || v <= 0) continue;
      this.bucketSum[slot * CHROMA_BINS + i] += v;
      energy += v;
    }
    if (energy > 0) this.bucketFrames[slot]++;
  }

  private meanChroma(startT: number, endT: number): number[] | null {
    const out = new Array<number>(CHROMA_BINS).fill(0);
    let frames = 0;
    const lo = Math.ceil(startT / BUCKET_MS);
    const hi = Math.floor((endT - 1) / BUCKET_MS);
    for (let b = lo; b <= hi; b++) {
      const slot = ((b % MAX_CHROMA_BUCKETS) + MAX_CHROMA_BUCKETS) % MAX_CHROMA_BUCKETS;
      if (this.bucketId[slot] !== b || this.bucketFrames[slot] <= 0) continue;
      for (let i = 0; i < CHROMA_BINS; i++) out[i] += this.bucketSum[slot * CHROMA_BINS + i];
      frames += this.bucketFrames[slot];
    }
    if (frames <= 0) return null;
    for (let i = 0; i < CHROMA_BINS; i++) out[i] /= frames;
    return out;
  }

  private updateChromaNovelty(tMs: number): void {
    const past = this.meanChroma(tMs - 5500, tMs - 1500);
    const now = this.meanChroma(tMs - 1500, tMs + 1);
    if (past && now) this.chromaNovelty = cosineDistance(past, now);
  }
}
