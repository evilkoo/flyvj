// M4.9 Motor — pure module (zero DOM): audio-reactive parameter motor for Arena overlay
// layer faders, composition effect opacities and dashboard Link knobs.
// Safety rails: opt-in per channel (`enabled`), global arm switch, safe min/max clamps,
// hard 400ms cap on strobe effects, 20 Hz rate limit, DEADBAND jitter suppression,
// self-write echo suppression and 15s human Soft Takeover.
// Erasable-syntax-only for node --test.

import type { WsComposition, WsLayer } from "./protocol.ts";
import { getLayerRole, type MappingConfig } from "./mapping.ts";
import { isClipNonEmpty } from "./deck-pool.ts";

export const MOTOR_STORAGE_KEY = "flyvj.motor.v1";

export const STROBE_MAX_MS = 400;
export const RATE_LIMIT_MS = 50; // 20 Hz
export const DEADBAND = 0.015;
export const SELF_WRITE_ECHO_MS = 1500;
export const TAKEOVER_PAUSE_MS = 15000;
export const SLEW_PER_SEC = 2.5;

const STROBE_COOLDOWN_MS = 800;
const STROBE_SAFE_MAX = 0.65;
const DROP_PUNCH_MS = 380;
const EXTERNAL_DELTA = 0.03;
const AUDIO_EXT_RE = /\.(mp3|wav|aiff|flac|ogg|m4a)$/i;

export type MotorEnvelopeKind = "off" | "energy" | "buildup" | "drop-punch" | "hihat";

export interface MotorChannel {
  key: string;
  id: number;
  bypassId?: number;
  label: string;
  kind: "layer-fader" | "effect-opacity" | "dashboard";
  min: number;
  max: number;
  safeMin: number;
  safeMax: number;
  enabled: boolean;
  envelope: MotorEnvelopeKind;
  isStrobe: boolean;
  currentVal: number;
  targetVal: number;
  bypassed?: boolean;
  selfWriteUntil: number;
  lastSentAt: number;
  lastSentVal: number;
  overriddenUntil: number;
  strobeOnSince: number | null;
}

export interface MotorWrite {
  paramId: number;
  key: string;
  value: number;
  kind: "value" | "bypass";
}

export interface MotorTickInput {
  nowMs: number;
  musicPresent: boolean;
  holdMode: boolean;
  energy: number;
  buildupScore: number;
  hiHatActive: boolean;
  dropPulseAgeMs: number;
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

function isAudioOnlyClipName(name: string): boolean {
  return AUDIO_EXT_RE.test(name);
}

/**
 * Audio-only overlay layers (L5 `.mp3` bed in the venue comp) must never be motorised:
 * true only when the layer HAS a non-empty clip and EVERY non-empty clip is audio-only.
 * Empty overlay layers stay `false` so a visually empty layer is never treated as audio.
 */
export function isAudioOnlyLayer(layer: WsLayer): boolean {
  const nonEmpty = layer.clips.filter((c) => isClipNonEmpty(c));
  if (nonEmpty.length === 0) return false;
  return nonEmpty.every((clip) => {
    const name = clip.name?.value ?? "";
    return isAudioOnlyClipName(name) || (clip.audio !== undefined && clip.video === undefined);
  });
}

function makeChannel(init: {
  key: string;
  id: number;
  bypassId?: number;
  label: string;
  kind: MotorChannel["kind"];
  min?: number;
  max?: number;
  safeMin?: number;
  safeMax?: number;
  envelope: MotorEnvelopeKind;
  isStrobe?: boolean;
  currentVal?: number;
}): MotorChannel {
  return {
    key: init.key,
    id: init.id,
    ...(init.bypassId !== undefined ? { bypassId: init.bypassId } : {}),
    label: init.label,
    kind: init.kind,
    min: init.min ?? 0,
    max: init.max ?? 1,
    safeMin: init.safeMin ?? 0,
    safeMax: init.safeMax ?? 0.75,
    enabled: false,
    envelope: init.envelope,
    isStrobe: init.isStrobe ?? false,
    currentVal: init.currentVal ?? 0,
    targetVal: init.currentVal ?? 0,
    selfWriteUntil: 0,
    lastSentAt: -1e9,
    lastSentVal: -1,
    overriddenUntil: -1e9,
    strobeOnSince: null,
  };
}

function effectName(fx: { name?: string; display_name?: string }): string {
  return fx.name ?? fx.display_name ?? "";
}

function opacityParamId(fx: { params?: Record<string, { id?: number }> }): number | undefined {
  const params = fx.params;
  if (!params) return undefined;
  for (const [key, val] of Object.entries(params)) {
    if (key.toLowerCase() === "opacity" && typeof val?.id === "number") return val.id;
  }
  return undefined;
}

/** Default envelope suggestion per effect family (user can override in the cockpit). */
function suggestEnvelope(name: string): MotorEnvelopeKind {
  if (/radialblur|radial blur|delay rgb|delayrgb|feedback/i.test(name)) return "buildup";
  return "energy";
}

/**
 * Display name for a layer: Resolume writes names like `圖層 #` / `Layer #` where `#`
 * is the 1-based layer number. Empty names fall back to `Layer N`.
 */
export function formatLayerName(rawName: string | undefined, layerNum: number): string {
  const trimmed = (rawName ?? "").trim();
  if (trimmed.length === 0) return `Layer ${layerNum}`;
  return trimmed.replaceAll("#", String(layerNum));
}

/**
 * Discover motorisable params in a composition:
 * - fader on every non-audio overlay layer (`master` id, else `video.opacity` id)
 * - composition effect opacities (Transform skipped; Strobe capped at 0.65 / drop-punch)
 * - layer effect opacities on every non-audio, non-ignored layer (exclusive included:
 *   operators put Strobe/FX on Layers 1-3 too)
 * - composition / layer dashboard Link 1..8 knobs (layer links need an operator alias
 *   or a non-zero value, so unassigned slots stay out of the cockpit)
 * Every channel starts disabled so nothing moves until the operator opts in.
 */
export function discoverMotorParams(comp: WsComposition, mapping: MappingConfig): MotorChannel[] {
  const out: MotorChannel[] = [];
  const keys = new Set<string>();
  const push = (ch: MotorChannel): void => {
    if (keys.has(ch.key)) return;
    keys.add(ch.key);
    out.push(ch);
  };

  comp.layers.forEach((layer, i) => {
    if (getLayerRole(mapping, i + 1) !== "overlay") return;
    if (isAudioOnlyLayer(layer)) return;
    const paramId = layer.master?.id ?? layer.video?.opacity?.id;
    if (typeof paramId !== "number") return;
    push(makeChannel({
      key: `layer-${i + 1}`,
      id: paramId,
      label: formatLayerName(layer.name?.value, i + 1),
      kind: "layer-fader",
      envelope: "energy",
    }));
  });

  for (const fx of comp.video?.effects ?? []) {
    const name = effectName(fx);
    if (/transform/i.test(name)) continue;
    const paramId = opacityParamId(fx);
    if (typeof paramId !== "number") continue;
    const isStrobe = /strobe/i.test(name);
    push(makeChannel({
      key: `fx-${name || paramId}`,
      id: paramId,
      ...(typeof fx.bypassed?.id === "number" ? { bypassId: fx.bypassed.id } : {}),
      label: name || `Effect ${paramId}`,
      kind: "effect-opacity",
      safeMin: 0,
      safeMax: isStrobe ? STROBE_SAFE_MAX : 0.70,
      envelope: isStrobe ? "drop-punch" : suggestEnvelope(name),
      isStrobe,
    }));
  }

  comp.layers.forEach((layer, i) => {
    const lNum = i + 1;
    if (isAudioOnlyLayer(layer) || getLayerRole(mapping, lNum) === "ignore") return;
    for (const fx of layer.video?.effects ?? []) {
      const name = effectName(fx);
      if (/transform/i.test(name)) continue;
      const paramId = opacityParamId(fx);
      if (typeof paramId !== "number") continue;
      const isStrobe = /strobe/i.test(name);
      push(makeChannel({
        key: "layer-" + lNum + "-fx-" + (name || paramId),
        id: paramId,
        ...(typeof fx.bypassed?.id === "number" ? { bypassId: fx.bypassed.id } : {}),
        label: "L" + lNum + " · " + (name || "Effect " + paramId),
        kind: "effect-opacity",
        safeMin: 0,
        safeMax: isStrobe ? STROBE_SAFE_MAX : 0.70,
        envelope: isStrobe ? "drop-punch" : suggestEnvelope(name),
        isStrobe,
      }));
    }
  });

  for (const [rawKey, param] of Object.entries(comp.dashboard ?? {})) {
    const m = /^link\s*([1-8])$/i.exec(rawKey.trim());
    if (!m) continue;
    if (typeof param.id !== "number" || typeof param.value !== "number") continue;
    const min = typeof param.min === "number" ? param.min : 0;
    const max = typeof param.max === "number" ? param.max : 1;
    const n = Number(m[1]);
    const alt = param.view?.alternative_name?.trim() ?? "";
    const isStrobe = /strobe/i.test(alt);
    push(makeChannel({
      key: `link${n}`,
      id: param.id,
      label: alt ? "Link " + n + " (" + alt + ")" : "Link " + n,
      kind: "dashboard",
      min,
      max,
      safeMin: min,
      safeMax: isStrobe ? Math.min(max, STROBE_SAFE_MAX) : Math.min(max, 0.75),
      envelope: isStrobe ? "drop-punch" : "off",
      isStrobe,
      currentVal: param.value,
    }));
  }

  comp.layers.forEach((layer, i) => {
    const lNum = i + 1;
    if (isAudioOnlyLayer(layer) || getLayerRole(mapping, lNum) === "ignore") return;
    for (const [rawKey, param] of Object.entries(layer.dashboard ?? {})) {
      const m = /^link\s*([1-8])$/i.exec(rawKey.trim());
      if (!m) continue;
      if (typeof param.id !== "number" || typeof param.value !== "number") continue;
      const n = Number(m[1]);
      const min = typeof param.min === "number" ? param.min : 0;
      const max = typeof param.max === "number" ? param.max : 1;
      const alt = param.view?.alternative_name?.trim() ?? "";
      // Unassigned layer links (value parked at min, no operator alias) stay out of the cockpit.
      if (!(alt.length > 0 || Math.abs(param.value - min) > 0.001)) continue;
      const isStrobe = /strobe/i.test(alt);
      push(makeChannel({
        key: "layer-" + lNum + "-link" + n,
        id: param.id,
        label: alt ? "L" + lNum + " Link " + n + " (" + alt + ")" : "L" + lNum + " Link " + n,
        kind: "dashboard",
        min,
        max,
        safeMin: min,
        safeMax: isStrobe ? Math.min(max, STROBE_SAFE_MAX) : Math.min(max, 0.75),
        envelope: isStrobe ? "drop-punch" : "off",
        isStrobe,
        currentVal: param.value,
      }));
    }
  });

  return out;
}

/** Raw envelope 0..1 for the current audio tick. */
function envelopeValue(kind: MotorEnvelopeKind, input: MotorTickInput): number {
  switch (kind) {
    case "energy":
      return clamp(input.energy, 0, 1);
    case "buildup":
      return clamp(input.buildupScore / 3, 0, 1);
    case "hihat":
      return input.hiHatActive ? clamp(0.45 + input.energy * 0.55, 0, 1) : 0;
    case "drop-punch":
      return input.dropPulseAgeMs >= 0 && input.dropPulseAgeMs < DROP_PUNCH_MS
        ? 1 - input.dropPulseAgeMs / DROP_PUNCH_MS
        : 0;
    case "off":
    default:
      return 0;
  }
}

function parseBool(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

function parseNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function isEnvelopeKind(v: unknown): v is MotorEnvelopeKind {
  return v === "off" || v === "energy" || v === "buildup" || v === "drop-punch" || v === "hihat";
}

/**
 * Audio-reactive motor runtime. `armed` starts false; channels must also be enabled.
 * Every write goes through safe-clamp → strobe latch → slew → rate-limit → DEADBAND.
 */
export class MotorController {
  private channels: MotorChannel[] = [];
  private armed = false;
  private lastTickAt = -1e9;
  private readonly strobeOffAt = new Map<string, number>();

  setChannels(channels: MotorChannel[]): void {
    this.channels = channels.map((c) => ({ ...c }));
    for (const ch of this.channels) this.enforceStrobeSafety(ch);
  }

  setArmed(armed: boolean): void {
    this.armed = armed;
  }

  isArmed(): boolean {
    return this.armed;
  }

  rearmChannel(key: string): void {
    const ch = this.find(key);
    if (ch) ch.overriddenUntil = -1e9;
  }

  updateChannel(key: string, patch: Partial<MotorChannel>): void {
    const ch = this.find(key);
    if (!ch) return;
    Object.assign(ch, patch);
    ch.key = key; // key is the lookup identity, never patched away
    ch.currentVal = clamp(ch.currentVal, ch.safeMin, ch.safeMax);
    this.enforceStrobeSafety(ch);
  }

  getChannels(): MotorChannel[] {
    return this.channels.map((c) => ({ ...c }));
  }

  exportPrefs(): { version: 1; channels: { key: string; enabled: boolean; envelope: MotorEnvelopeKind; safeMin: number; safeMax: number }[] } {
    return {
      version: 1,
      channels: this.channels.map((c) => ({
        key: c.key,
        enabled: c.enabled,
        envelope: c.envelope,
        safeMin: c.safeMin,
        safeMax: c.safeMax,
      })),
    };
  }

  applyPrefs(raw: unknown): void {
    if (raw === null || typeof raw !== "object") return;
    const list = (raw as { channels?: unknown }).channels;
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (item === null || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const key = typeof rec.key === "string" ? rec.key : "";
      const ch = this.find(key);
      if (!ch) continue;
      const patch: Partial<MotorChannel> = {};
      const enabled = parseBool(rec.enabled);
      if (enabled !== undefined) patch.enabled = enabled;
      if (isEnvelopeKind(rec.envelope)) patch.envelope = rec.envelope;
      const safeMin = parseNum(rec.safeMin);
      if (safeMin !== undefined) patch.safeMin = safeMin;
      const safeMax = parseNum(rec.safeMax);
      if (safeMax !== undefined) patch.safeMax = safeMax;
      this.updateChannel(key, patch);
    }
  }

  /**
   * Advance every enabled channel one tick. Releases only emit writes while the value is
   * still above safeMin + DEADBAND (plus one terminal zero), so steady zeros stay silent.
   */
  tick(input: MotorTickInput): MotorWrite[] {
    const nowMs = input.nowMs;
    const dtSec = clamp((nowMs - this.lastTickAt) / 1000, 0, 0.25);
    this.lastTickAt = nowMs;
    const driving = this.armed && !input.holdMode && input.musicPresent;
    const writes: MotorWrite[] = [];

    for (const ch of this.channels) {
      if (nowMs < ch.overriddenUntil) continue; // Soft Takeover: human owns this channel
      this.enforceStrobeSafety(ch);
      if (!ch.enabled || !driving) {
        this.releaseChannel(ch, nowMs, dtSec, writes, false);
        continue;
      }

      const env = envelopeValue(ch.envelope, input);
      let desired = clamp(ch.safeMin + (ch.safeMax - ch.safeMin) * env, ch.safeMin, ch.safeMax);
      const latchOff = ch.isStrobe ? this.gateStrobe(ch, desired, nowMs) : false;
      if (latchOff) desired = ch.safeMin;
      ch.targetVal = desired;

      let nextVal: number;
      if (latchOff) {
        nextVal = ch.safeMin; // safety cutoff is instant, not slewed
      } else if (ch.envelope === "drop-punch") {
        nextVal = desired; // snappy attack/release follows the 380ms punch envelope
      } else {
        const maxStep = SLEW_PER_SEC * dtSec;
        nextVal = desired > ch.currentVal
          ? Math.min(desired, ch.currentVal + maxStep)
          : Math.max(desired, ch.currentVal - maxStep);
      }
      ch.currentVal = clamp(nextVal, ch.safeMin, ch.safeMax);

      if (ch.currentVal <= ch.safeMin + DEADBAND) {
        ch.currentVal = ch.safeMin;
        this.writeFloor(ch, nowMs, writes, latchOff);
        continue;
      }
      if (!latchOff) {
        if (nowMs - ch.lastSentAt < RATE_LIMIT_MS) continue;
        if (Math.abs(ch.currentVal - ch.lastSentVal) <= DEADBAND) continue;
      }
      this.emitValue(ch, ch.currentVal, nowMs, writes);
      if (ch.bypassId !== undefined && ch.bypassed !== false) {
        ch.bypassed = false;
        writes.push({ paramId: ch.bypassId, key: ch.key, value: 0, kind: "bypass" });
      }
    }
    return writes;
  }

  /**
   * Human move on a motorised param: latch a 15s takeover unless it is our own echo
   * (within SELF_WRITE_ECHO_MS) or too close to the value we last sent.
   */
  onExternalParamUpdate(paramId: number, value: number, nowMs: number): boolean {
    const ch = this.channels.find((c) => c.id === paramId || c.bypassId === paramId);
    if (!ch) return false;
    if (nowMs <= ch.selfWriteUntil) return false;
    if (Math.abs(value - ch.lastSentVal) <= EXTERNAL_DELTA) return false;
    ch.overriddenUntil = nowMs + TAKEOVER_PAUSE_MS;
    ch.currentVal = value;
    return true;
  }

  private find(key: string): MotorChannel | undefined {
    return this.channels.find((c) => c.key === key);
  }

  private enforceStrobeSafety(ch: MotorChannel): void {
    if (ch.isStrobe) ch.safeMax = Math.min(ch.safeMax, STROBE_SAFE_MAX);
    if (ch.safeMax < ch.safeMin) ch.safeMax = ch.safeMin;
  }

  /** True when the strobe must be cut right now (continuous-on cap or 800ms cooldown). */
  private gateStrobe(ch: MotorChannel, desired: number, nowMs: number): boolean {
    const threshold = ch.safeMin + 0.05;
    if (desired <= threshold) {
      if (ch.strobeOnSince !== null) {
        ch.strobeOnSince = null;
        this.strobeOffAt.set(ch.key, nowMs);
      }
      return false;
    }
    if (ch.strobeOnSince === null) {
      const offAt = this.strobeOffAt.get(ch.key) ?? -1e9;
      if (nowMs - offAt < STROBE_COOLDOWN_MS) return true;
      ch.strobeOnSince = nowMs;
      return false;
    }
    if (nowMs - ch.strobeOnSince >= STROBE_MAX_MS) {
      ch.strobeOnSince = null;
      this.strobeOffAt.set(ch.key, nowMs);
      return true;
    }
    return false;
  }

  /** Slew toward safeMin (or a disabled flag) without spamming steady zeros. */
  private releaseChannel(ch: MotorChannel, nowMs: number, dtSec: number, writes: MotorWrite[], force: boolean): void {
    if (ch.isStrobe) ch.strobeOnSince = null;
    ch.targetVal = ch.safeMin;
    if (ch.bypassId !== undefined && ch.bypassed === false) {
      ch.bypassed = true;
      writes.push({ paramId: ch.bypassId, key: ch.key, value: 1, kind: "bypass" });
    }
    const maxStep = SLEW_PER_SEC * Math.max(dtSec, 0.016);
    ch.currentVal = clamp(Math.max(ch.safeMin, ch.currentVal - maxStep), ch.safeMin, ch.safeMax);
    if (ch.currentVal <= ch.safeMin + DEADBAND) {
      ch.currentVal = ch.safeMin;
      this.writeFloor(ch, nowMs, writes, force);
      return;
    }
    if (nowMs - ch.lastSentAt < RATE_LIMIT_MS) return;
    this.emitValue(ch, ch.currentVal, nowMs, writes);
  }

  /** One terminal safeMin write after leaving the deadband; never repeats. */
  private writeFloor(ch: MotorChannel, nowMs: number, writes: MotorWrite[], force: boolean): void {
    if (ch.lastSentVal <= ch.safeMin + DEADBAND) return;
    if (!force && nowMs - ch.lastSentAt < RATE_LIMIT_MS) return;
    this.emitValue(ch, ch.safeMin, nowMs, writes);
  }

  private emitValue(ch: MotorChannel, value: number, nowMs: number, writes: MotorWrite[]): void {
    writes.push({ paramId: ch.id, key: ch.key, value, kind: "value" });
    ch.lastSentAt = nowMs;
    ch.lastSentVal = value;
    ch.selfWriteUntil = nowMs + SELF_WRITE_ECHO_MS;
  }
}