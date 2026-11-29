/// <reference types="vite/client" />
// FlyVJ M4.6 — Adaptive M×N Semantic-Physical Mapping, Safe Attach,
// Zero-Rebuild Grid, Imitation Capture & External Arena Launch Detection.

import {
  isParamMsg, isComposition, connectedValue, columnConnectPath, clipConnectPath, layerClearPath, paramByIdPath,
  paramSetMsg, paramSubscribeMsg, paramUnsubscribeMsg, deckSelectPath,
  type WsComposition, type WsColumn, type WsLayer, type WsClip, type WsDeck, type WsParamMsg,
} from "./src/protocol.ts";
import { parseManifest, planSync, manifestClipAt, ENERGIES, MOTIONS, type Manifest } from "./src/manifest.ts";
import {
  MAPPING_STORAGE_KEY, createDefaultMapping, cycleLayerRole, ensureLayerRoles, getLayerRole,
  layersToClearForTarget, physicalToSemantic, resolveSemanticToPhysical, sanitizeMappingConfig,
  slotsForPhysical, toggleSlotBinding,
  type LayerRole, type MappingConfig, type PhysicalClipRef,
} from "./src/mapping.ts";
import { sanitizeSession, type BatchTrainResult, type CapturePair } from "./src/capture.ts";
import { ExternalLaunchDetector } from "./src/external-detect.ts";
import {
  activeDeckOf, collectSubscriptionPlan, diffSubscriptions, isClipNonEmpty,
  ColumnDeckPool, DECK_RANGES_STORAGE_KEY, sanitizeDeckRanges,
  type DeckRange, type SubTarget,
} from "./src/deck-pool.ts";
import { MotorController, MOTOR_STORAGE_KEY, discoverMotorParams, formatLayerName, type MotorChannel, type MotorEnvelopeKind } from "./src/motor.ts";
import { Watchdog } from "./src/watchdog.ts";
import { startMicPipeline, startSystemAudioPipeline, stopMicPipeline, BandSampler, type AudioPipeline } from "./src/audio.ts";
import { bandEnergies as bandEnergiesRaw, FFT_SIZE } from "./src/dsp.ts";
import {
  DIAG_ENDPOINTS, DIAG_AUDIO_MAX_MS, DIAG_MAX_BAND_SAMPLES, chooseAudioMimeType,
  type DiagEvent, type DiagAudioMeta,
} from "./src/diag.ts";
import { FlyViewport, CANVAS_MAX_W, CANVAS_MAX_H } from "./src/renderer.ts";
import { cartoonFlySource } from "./src/flyrig.ts";
import { cellIdx, idxCell, type Decision, type MasterMode, type TriggerMode, type CellCandidate } from "./src/decision.ts";
import { cellLabel, type DetectorState, type GridCell } from "./src/detector.ts";
import type { WorkerInMsg } from "./src/decision.worker.ts";
import type { SemanticFrame, ContentState, PaceMode } from "./src/content.ts";

const HOST = "127.0.0.1";
const PORT_OVERRIDE = new URLSearchParams(location.search).get("port");

const BRAIN_STORAGE_KEY = "flyvj.mb.v1";
const DEMO_STORAGE_KEY = "flyvj.demo.v1";
const CAPTURE_STORAGE_KEY = "flyvj.capture.v1";
const TRIGGER_MODE_STORAGE_KEY = "flyvj.triggerMode.v1";
const PACE_STORAGE_KEY = "flyvj.pace.v1";
const SPARSE_GRID_STORAGE_KEY = "flyvj.sparseGrid.v1";

const statusEl = document.getElementById("status")!;
const gridEl = document.getElementById("grid")!;
const logEl = document.getElementById("log")!;
const wdEl = document.getElementById("watchdog")!;
const startBtn = document.getElementById("start-btn") as HTMLButtonElement;
const micStateEl = document.getElementById("mic-state")!;
const agcBoxEl = document.getElementById("agc-box")!;
const rendererInfoEl = document.getElementById("renderer-info")!;
const canvasEl = document.getElementById("fly-canvas") as HTMLCanvasElement;

// Safe Attach elements
const attachBadgeEl = document.getElementById("attach-badge")!;
const btnSyncArena = document.getElementById("btn-sync-arena") as HTMLButtonElement;

// M4 cockpit elements
const masterModeEl = document.getElementById("master-mode")!;
const btnAuto = document.getElementById("btn-auto") as HTMLButtonElement;
const btnHold = document.getElementById("btn-hold") as HTMLButtonElement;
const btnTMode = document.getElementById("btn-tmode") as HTMLButtonElement;
const btnExportBrain = document.getElementById("btn-export-brain") as HTMLButtonElement;
const btnResetBrain = document.getElementById("btn-reset-brain") as HTMLButtonElement;
const recalBtn = document.getElementById("recal-btn") as HTMLButtonElement;
const sysAudioBtn = document.getElementById("sys-audio-btn") as HTMLButtonElement;
const tickerEl = document.getElementById("ticker")!;
const historyEl = document.getElementById("history")!;
const detStateEl = document.getElementById("det-state")!;
const perfLineEl = document.getElementById("perf-line")!;
const c1DotEl = document.getElementById("c1-dot")!;
const c1TextEl = document.getElementById("c1-text")!;
const c1TagEl = document.getElementById("c1-tag")!;
const btnDiagAudio = document.getElementById("btn-diag-audio") as HTMLButtonElement;
const diagStatusEl = document.getElementById("diag-status")!;
const clipWarnEl = document.getElementById("clip-warn")!;

// Phase 1 bind controls
const btnBindMode = document.getElementById("btn-bind-mode") as HTMLButtonElement;
const bindSlotSelect = document.getElementById("bind-slot-select") as HTMLSelectElement;

// M4.9 pace toggle
const paceGroupEl = document.getElementById("pace-group")!;

// M4.9 deck bar
const deckPillsEl = document.getElementById("deck-pills")!;
const btnSyncDeck = document.getElementById("btn-sync-deck") as HTMLButtonElement;
const btnSparseGrid = document.getElementById("btn-sparse-grid") as HTMLButtonElement;
const rangeMinEl = document.getElementById("range-min") as HTMLInputElement;
const rangeMaxEl = document.getElementById("range-max") as HTMLInputElement;
const btnRangeAll = document.getElementById("btn-range-all") as HTMLButtonElement;
const deckPoolInfoEl = document.getElementById("deck-pool-info")!;
const gridNoticeEl = document.getElementById("grid-notice")!;

// M4.9 motor panel
const motorPanelEl = document.getElementById("motor-panel")!;
const motorSummaryEl = document.getElementById("motor-summary")!;
const motorListEl = document.getElementById("motor-list")!;
const btnMotorArm = document.getElementById("btn-motor-arm") as HTMLButtonElement;
const btnMotorToggle = document.getElementById("btn-motor-toggle") as HTMLButtonElement;
const btnMotorSync = document.getElementById("btn-motor-sync") as HTMLButtonElement;

// Phase 2 M4.6 Capture Bar elements
const btnRec = document.getElementById("btn-rec") as HTMLButtonElement;
const btnTrain = document.getElementById("btn-train") as HTMLButtonElement;
const btnRollback = document.getElementById("btn-rollback") as HTMLButtonElement;
const btnClearRec = document.getElementById("btn-clear-rec") as HTMLButtonElement;
const recStatusEl = document.getElementById("rec-status")!;

type ParamTarget = SubTarget;

const live = new Map<number, unknown>();
const paramIdToTarget = new Map<number, ParamTarget>();
const clipCellEls = new Map<string, HTMLElement>();
const colCellEls = new Map<number, HTMLElement[]>();
const lastPhysicalBySlot = new Map<number, string>();
const externalDetector = new ExternalLaunchDetector(1500);

// M4.9 multi-deck state
const columnDeckPool = new ColumnDeckPool();
const subscribedIds = new Set<number>();
const motorController = new MotorController();
const motorRowEls = new Map<string, { row: HTMLElement; bar: HTMLElement; val: HTMLElement; takeover: HTMLButtonElement }>();
let deckRanges: Record<string, DeckRange> = loadDeckRanges();
let showOnlyNonEmptyCols = loadSparseGridPref();
let activeColsCache: number[] = [];
let displayCols: number[] = [];
let deckRefreshTimer: number | null = null;
let deckRefreshInFlight = false;
let lastPhysicalCol: number | null = null;
let lastDropPulseAt = -1e9;
let softGraceUntilMs = -1e9;
let lastGraceSetAtMs = -1e9;
let clipWarnOverride: boolean | null = null;
let lastMotorWritesForTest: { paramId: number; key: string; value: number; kind: string }[] = [];
let motorPanelExpanded = false;

const SOFT_GRACE_MS = 10_000;
const SOFT_GRACE_BURST_MS = 500;

function loadDeckRanges(): Record<string, DeckRange> {
  try {
    const raw = localStorage.getItem(DECK_RANGES_STORAGE_KEY);
    if (!raw) return {};
    return sanitizeDeckRanges(JSON.parse(raw));
  } catch { /* corrupt deck ranges — fallback to no range */ }
  return {};
}

function saveDeckRanges(): void {
  try { localStorage.setItem(DECK_RANGES_STORAGE_KEY, JSON.stringify(deckRanges)); }
  catch (err) { logLine(`deck ranges persist FAILED: ${(err as Error).message}`, true); }
}

function loadSparseGridPref(): boolean {
  try {
    const raw = localStorage.getItem(SPARSE_GRID_STORAGE_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch { /* corrupt pref — default */ }
  return true;
}

function saveSparseGridPref(): void {
  try { localStorage.setItem(SPARSE_GRID_STORAGE_KEY, showOnlyNonEmptyCols ? "true" : "false"); }
  catch (err) { logLine(`sparse grid pref persist FAILED: ${(err as Error).message}`, true); }
}

function loadMotorPrefs(): unknown {
  try {
    const raw = localStorage.getItem(MOTOR_STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch { /* corrupt motor prefs — fallback to defaults */ }
}

function saveMotorPrefs(): void {
  try { localStorage.setItem(MOTOR_STORAGE_KEY, JSON.stringify(motorController.exportPrefs())); }
  catch (err) { logLine(`motor prefs persist FAILED: ${(err as Error).message}`, true); }
}

let composition: WsComposition | null = null;
let manifest: Manifest | null = null;
let arenaRows = 3;
let arenaCols = 3;
let ws: WebSocket | null = null;
let retryCount = 0;
let closedByUs = false;
let wsPort = PORT_OVERRIDE ?? "8080";
let syncInFlight = false;
let syncRounds = 0;
const SYNC_ROUNDS_MAX = 3;
let liveRenderQueued = false;

let bindMode = false;
let selectedBindSlot = 0;

function loadMappingFromStorage(): MappingConfig {
  try {
    const raw = localStorage.getItem(MAPPING_STORAGE_KEY);
    if (raw) return sanitizeMappingConfig(JSON.parse(raw), arenaRows, arenaCols);
  } catch { /* corrupt mapping — fallback to default */ }
  return createDefaultMapping(arenaRows, arenaCols);
}

function saveMappingToStorage(cfg: MappingConfig): void {
  try {
    localStorage.setItem(MAPPING_STORAGE_KEY, JSON.stringify(cfg));
  } catch (err) {
    logLine(`mapping persist FAILED: ${(err as Error).message}`, true);
  }
}

let mappingConfig: MappingConfig = loadMappingFromStorage();

function wsUrl() { return `ws://${HOST}:${wsPort}/api/v1`; }
function restBase() { return `/api/v1`; }

function logLine(msg: string, isErr = false) {
  const line = document.createElement("div");
  if (isErr) line.className = "err";
  line.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  logEl.prepend(line);
  while (logEl.childElementCount > 300) logEl.lastElementChild!.remove();
  console.log(msg);
}

function setStatus(cls: "ok" | "bad" | "wait", text: string) {
  statusEl.className = cls;
  statusEl.textContent = text;
}

function setWatchdogBar(text: string, bad = false) {
  wdEl.textContent = `watchdog: ${text}`;
  wdEl.className = bad ? "bad" : "";
}

function updateAttachBadge(): void {
  if (!composition) {
    attachBadgeEl.textContent = "Safe Attach 只讀連線 — 未連線 Arena（唔會自動覆寫）";
    btnSyncArena.disabled = true;
    return;
  }
  const pendingOps = manifest ? planSync(manifest, composition).length : 0;
  attachBadgeEl.textContent = `Safe Attach 只讀連線 — 唔會自動覆寫 Arena · manifest 差異 ${pendingOps} 項`;
  btnSyncArena.disabled = syncInFlight || !manifest;
}

// ── Viewport (M3) ───────────────────────────────────────────────────────────
const viewport = new FlyViewport(canvasEl, cartoonFlySource);
viewport.start();
window.addEventListener("resize", () => viewport.resize());
window.addEventListener("flyvj:contextlost", () => {
  rendererInfoEl.textContent = "renderer: CONTEXT LOST — disposed, waiting for restore…";
  logLine("WebGL context lost → scene disposed (contract (e))", true);
});
window.addEventListener("flyvj:contextrestored", (e) => {
  const n = (e as CustomEvent<{ rebuilds: number }>).detail?.rebuilds ?? 0;
  rendererInfoEl.textContent = `renderer: REBUILT after context loss (#${n})`;
  logLine(`WebGL context restored → full rebuild #${n} (contract (e))`);
});
function updateRendererInfo() {
  const s = viewport.getState();
  rendererInfoEl.textContent = `renderer: ${s.running ? "running" : "idle"} · backing ${s.canvasW}×${s.canvasH} (cap ${CANVAS_MAX_W}×${CANVAS_MAX_H}) · rebuilds ${s.rebuilds}`;
}

// ── Audio (M3) ──────────────────────────────────────────────────────────────
let pipeline: AudioPipeline | null = null;
let sampler: BandSampler | null = null;
let bands = { low: 0, mid: 0, high: 0 };

function renderAgc() {
  if (!pipeline) { agcBoxEl.innerHTML = "AGC/echo/NS 實際狀態：未開始"; return; }
  const s = pipeline.settings;
  if (pipeline.sourceKind === "system") {
    agcBoxEl.innerHTML =
      `來源：<b>系統原音（getDisplayMedia）</b> — 未經 AGC/echo/NS 處理 · track: ${s.label} · sampleRate ${s.sampleRate ?? "?"}<br>` +
      `requested: AGC=false echo=false NS=false · getSettings() 實讀（contract (d)）`;
    return;
  }
  const fmt = (v: boolean | null, badWhenTrue: boolean) => {
    if (v === null) return "<span class='warn'>未知</span>";
    const bad = badWhenTrue ? v : !v;
    return bad ? `<span class='warn'>${v ? "ON" : "OFF"} ⚠</span>` : `${v ? "ON" : "OFF"} ✓`;
  };
  const agcWarn = s.autoGainControl === true;
  agcBoxEl.innerHTML =
    `AGC 實際：<b>${fmt(s.autoGainControl, true)}</b> · echo：<b>${fmt(s.echoCancellation, true)}</b> · NS：<b>${fmt(s.noiseSuppression, true)}</b><br>` +
    `requested: AGC=false echo=false NS=false · getSettings() 實讀（contract (d)）<br>` +
    `track: ${s.label} · sampleRate ${s.sampleRate ?? "?"}` +
    (agcWarn ? "<br><span class='warn'>AGC 仍然開 — 三頻分析可信度受限（firmware/OS 層，唔係 bug）</span>" : "");
}

async function startAudio() {
  startBtn.disabled = true;
  micStateEl.textContent = "mic: starting…（等用戶批 mic 權限）";
  try {
    pipeline = await startMicPipeline((samples) => {
      semanticWorker?.postMessage({ type: "pcm16k", tMs: songNow(), samples }, [samples.buffer]);
    });
    sampler = new BandSampler(pipeline.analyser, pipeline.context.sampleRate);
    startWallAnchor = Date.now();
    songEpoch = performance.now();
    postWorker({ type: "reset" });
    perf.mainSampleMaxMs = 0; perf.mainSampleSumMs = 0; perf.mainSampleCount = 0;
    perf.longTasks = 0; perf.longTaskMaxMs = 0; perf.workerComputeMaxMs = 0;
    decisionJournal.length = 0;
    historyEl.innerHTML = "";
    startSampling();
    const s = pipeline.settings;
    micStateEl.textContent = `mic: RUNNING · ${s.label}`;
    logLine(`mic started: AGC=${s.autoGainControl} echo=${s.echoCancellation} NS=${s.noiseSuppression} rate=${s.sampleRate} (getSettings 實讀) · decision worker armed · anchor ${startWallAnchor}`);
    renderAgc();
  } catch (e) {
    micStateEl.textContent = `mic: ERROR — ${(e as Error).message}`;
    logLine(`mic FAILED: ${(e as Error).message}`, true);
    startBtn.disabled = false;
    return;
  }
  startBtn.textContent = "■ Stop";
  startBtn.disabled = false;
  startBtn.onclick = stopAudio;
}

function stopAudio() {
  if (diagAudioRec?.state === "recording") stopAudioDiag();
  if (pipeline) { stopMicPipeline(pipeline); pipeline = null; }
  semanticWorker?.postMessage({ type: "reset" });
  stopSampling();
  sampler = null;
  bands = { low: 0, mid: 0, high: 0 };
  viewport.setBands(bands);
  updateBandMeters();
  micStateEl.textContent = "mic: stopped（2 秒內歸零 contract）";
  renderAgc();
  startBtn.textContent = "▶ Start（開 mic 分析）";
  startBtn.onclick = startAudio;
  sysAudioBtn.disabled = false;
}
startBtn.onclick = startAudio;

/** M4.8: capture the system/Resolume audio feed directly (getDisplayMedia) instead of a mic. */
async function startSystemAudio() {
  if (pipeline) stopAudio();
  startBtn.disabled = true;
  sysAudioBtn.disabled = true;
  micStateEl.textContent = "audio: waiting…（彈窗揀「整個畫面」並剔選「同時分享系統音訊」）";
  try {
    pipeline = await startSystemAudioPipeline((samples) => {
      semanticWorker?.postMessage({ type: "pcm16k", tMs: songNow(), samples }, [samples.buffer]);
    }, () => stopAudio());
    sampler = new BandSampler(pipeline.analyser, pipeline.context.sampleRate);
    startWallAnchor = Date.now();
    songEpoch = performance.now();
    postWorker({ type: "reset" });
    perf.mainSampleMaxMs = 0; perf.mainSampleSumMs = 0; perf.mainSampleCount = 0;
    perf.longTasks = 0; perf.longTaskMaxMs = 0; perf.workerComputeMaxMs = 0;
    decisionJournal.length = 0;
    historyEl.innerHTML = "";
    startSampling();
    micStateEl.textContent = `audio: RUNNING [系統原音] · ${pipeline.settings.label}`;
    logLine(`system audio started: track=${pipeline.settings.label} rate=${pipeline.settings.sampleRate} (getSettings 實讀) · decision worker armed · anchor ${startWallAnchor}`);
    renderAgc();
  } catch (e) {
    micStateEl.textContent = `audio: ERROR — ${(e as Error).message}`;
    logLine(`system audio FAILED: ${(e as Error).message}`, true);
    renderAgc();
  } finally {
    startBtn.textContent = pipeline ? "■ Stop" : "▶ Start（開 mic 分析）";
    startBtn.disabled = false;
    startBtn.onclick = pipeline ? stopAudio : startAudio;
    sysAudioBtn.disabled = false;
  }
}
sysAudioBtn.onclick = () => { void startSystemAudio(); };

function updateBandMeters() {
  for (const k of ["low", "mid", "high"] as const) {
    const v = bands[k];
    (document.getElementById(`fill-${k}`) as HTMLElement).style.width = `${Math.min(100, v * 140).toFixed(1)}%`;
    (document.getElementById(`num-${k}`) as HTMLElement).textContent = v.toFixed(3);
  }
}

let sampleTimer: number | null = null;
function startSampling() {
  if (sampleTimer !== null) return;
  sampleTimer = window.setInterval(() => {
    if (!sampler) return;
    const c0 = performance.now();
    bands = sampler.sample(c0);
    viewport.setBands(bands);
    const tSong = c0 - (songEpoch ?? pageLoadPerf);
    const raw = sampler.lastRaw();
    postWorker({ type: "sample", tMs: tSong, bands, raw, chroma: sampler.lastChroma() });
    if (bandLog !== null) {
      bandLog.push([+tSong.toFixed(1), +bands.low.toFixed(4), +bands.mid.toFixed(4), +bands.high.toFixed(4),
        +raw.low.toFixed(4), +raw.mid.toFixed(4), +raw.high.toFixed(4)]);
      if (bandLog.length > 5000) bandLog.shift();
    }
    if (diagAudioRec?.state === "recording" && diagAudioBands.length < DIAG_MAX_BAND_SAMPLES) {
      diagAudioBands.push([+tSong.toFixed(1), +bands.low.toFixed(4), +bands.mid.toFixed(4), +bands.high.toFixed(4),
        +raw.low.toFixed(4), +raw.mid.toFixed(4), +raw.high.toFixed(4)]);
    }
    const dt = performance.now() - c0;
    if (dt > perf.mainSampleMaxMs) perf.mainSampleMaxMs = dt;
    perf.mainSampleSumMs += dt;
    perf.mainSampleCount++;
  }, 16);
}
function stopSampling() {
  if (sampleTimer !== null) { window.clearInterval(sampleTimer); sampleTimer = null; }
}

// ── Dev diag: raw mic capture + 16ms band/decision log for AI analysis ──────
const DIAG_BTN_IDLE_TEXT = "🎙 錄 5m 診斷音訊";

function setDiagAudioBtn(recording: boolean, remSec = 0): void {
  btnDiagAudio.classList.toggle("recording", recording);
  const remLabel = remSec >= 60 ? `${Math.floor(remSec / 60)}:${String(remSec % 60).padStart(2, "0")}` : `${remSec}s`;
  btnDiagAudio.textContent = recording ? `⏹ 停止診斷錄音 (${remLabel})` : DIAG_BTN_IDLE_TEXT;
}

function clearDiagAudioTimers(): void {
  if (diagAudioCountdown !== null) { window.clearInterval(diagAudioCountdown); diagAudioCountdown = null; }
  if (diagAudioTimer !== null) { window.clearTimeout(diagAudioTimer); diagAudioTimer = null; }
}

function downloadDiagAudio(blob: Blob): void {
  const ext = blob.type.includes("ogg") ? "ogg" : blob.type.includes("mp4") ? "m4a" : "webm";
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `flyvj-diag-${Date.now()}.${ext}`;
  a.click();
  URL.revokeObjectURL(a.href);
  diagStatusEl.textContent = `已本機下載診斷音檔（${Math.round(blob.size / 1024)} KB）— 非 dev server，改為保存到 Downloads`;
  logLine(`🎙 diag audio downloaded locally (${Math.round(blob.size / 1024)}KB) — dev diag off`);
}

function startAudioDiag(maxMs = DIAG_AUDIO_MAX_MS): boolean {
  if (diagAudioRec && diagAudioRec.state === "recording") { stopAudioDiag(); return true; }
  if (!pipeline?.stream) {
    diagStatusEl.textContent = "請先撳 ▶ Start 開 mic 再錄診斷音訊";
    return false;
  }
  if (typeof MediaRecorder === "undefined") {
    diagStatusEl.textContent = "此瀏覽器唔支援 MediaRecorder";
    return false;
  }
  const mime = chooseAudioMimeType((m: string) => MediaRecorder.isTypeSupported(m));
  let rec: MediaRecorder;
  try {
    rec = new MediaRecorder(pipeline.stream, mime ? { mimeType: mime } : undefined);
  } catch (e) {
    diagStatusEl.textContent = `診斷錄音啟動失敗：${(e as Error).message}`;
    logLine(`diag audio recorder FAILED: ${(e as Error).message}`, true);
    return false;
  }
  const limitMs = Math.min(Math.max(1000, maxMs), DIAG_AUDIO_MAX_MS);
  const startWall = Date.now();
  const startSongMs = songNow();
  const chunks: Blob[] = [];
  const bandRows: number[][] = [];

  diagAudioRec = rec;
  diagAudioChunks = chunks;
  diagAudioBands = bandRows;
  diagAudioStartWall = startWall;
  diagAudioStartSongMs = startSongMs;

  rec.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) chunks.push(ev.data); };
  rec.onstop = () => {
    clearDiagAudioTimers();
    setDiagAudioBtn(false);
    const blob = new Blob(chunks, { type: mime || "audio/webm" });
    if (blob.size === 0) {
      diagStatusEl.textContent = "診斷錄音冇收到音訊（mic 未出聲？）";
      logLine("diag audio empty — no data captured", true);
      return;
    }
    const decisions = decisionJournal
      .filter((j) => j.wall >= startWall - 1000)
      .map((j) => ({
        wall: j.wall, tMs: +j.tMs.toFixed(1), kind: j.kind,
        cell: j.cell ? cellLabel(j.cell) : null,
        column: j.column, confidence: j.confidence, reason: j.reason,
        mode: j.mode, source: j.source,
      }));
    const meta: DiagAudioMeta = {
      startWall,
      endWall: Date.now(),
      startSongMs: +startSongMs.toFixed(1),
      endSongMs: +songNow().toFixed(1),
      mimeType: blob.type || "audio/webm",
      agc: pipeline?.settings ?? null,
      bandSampleCount: bandRows.length,
      bandSamples: bandRows,
      decisions,
      perf: { ...perf },
    };
    if (import.meta.env.DEV && diagEnabled) {
      const clipId = String(Date.now());
      void fetch(DIAG_ENDPOINTS.audio, {
        method: "POST",
        headers: { "Content-Type": blob.type || "audio/webm", "X-Diag-Clip-Id": clipId },
        body: blob,
      })
        .then(async (res) => {
          if (!res.ok) throw new Error(`audio HTTP ${res.status}`);
          const j = (await res.json().catch(() => ({}))) as { audioPath?: string; clipId?: string; bytes?: number };
          const metaRes = await fetch(DIAG_ENDPOINTS.audioMeta, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Diag-Clip-Id": clipId },
            body: JSON.stringify(meta),
          });
          if (!metaRes.ok) throw new Error(`meta HTTP ${metaRes.status}`);
          diagLastUpload = { audioPath: j.audioPath ?? DIAG_ENDPOINTS.audio, bytes: j.bytes ?? blob.size, wall: Date.now() };
          diagStatusEl.textContent = `✓ 診斷音檔已保存（${Math.round(blob.size / 1024)} KB）— 可叫 AI 聽聲分析`;
          logLine(`🎙 diag audio saved: ${diagLastUpload.audioPath} · ${Math.round(blob.size / 1024)}KB · ${bandRows.length} band rows · ${decisions.length} decisions`);
        })
        .catch((err) => {
          diagStatusEl.textContent = `診斷音檔上傳失敗：${(err as Error).message}`;
          logLine(`diag audio upload FAILED: ${(err as Error).message}`, true);
        });
    } else {
      downloadDiagAudio(blob);
    }
  };

  const tickCountdown = () => {
    const rem = Math.max(0, Math.ceil((limitMs - (Date.now() - startWall)) / 1000));
    setDiagAudioBtn(true, rem);
  };
  tickCountdown();
  diagAudioCountdown = window.setInterval(tickCountdown, 200);
  diagAudioTimer = window.setTimeout(() => stopAudioDiag(), limitMs);
  rec.start(500);
  const limitLabel = limitMs >= 60_000 ? `${Math.round(limitMs / 60_000)} 分鐘` : `${Math.round(limitMs / 1000)}s`;
  diagStatusEl.textContent = `診斷錄音中… 最多 ${limitLabel}（可隨時按停止提前上傳 · 同步記錄 16ms 頻段＋決策）`;
  logLine(`🎙 diag audio recording started (${mime || "default mime"} · max ${limitMs}ms)`);
  return true;
}

function stopAudioDiag(): void {
  clearDiagAudioTimers();
  const rec = diagAudioRec;
  if (rec && rec.state === "recording") {
    try { rec.stop(); } catch { /* noop */ }
  } else {
    setDiagAudioBtn(false);
  }
}

// ── M4 Decision worker + cockpit ────────────────────────────────────────────
const worker: Worker | null = new Worker(new URL("./src/decision.worker.ts", import.meta.url), { type: "module" });
function postWorker(msg: WorkerInMsg): void { worker?.postMessage(msg); }

// ── M4.7 C1 semantic sidecar (offline YAMNet WASM, 0 MB VRAM) ───────────────
type SemanticWorkerOutMsg =
  | { kind: "status"; status: "ready"; initMs: number }
  | { kind: "status"; status: "error"; error: string }
  | { kind: "semantic"; frame: SemanticFrame };

let yamnetStatus: "loading" | "ready" | "error" = "loading";
let yamnetError: string | null = null;
let lastSemantic: SemanticFrame | null = null;
let lastContent: ContentState | null = null;
let semanticWorker: Worker | null = null;

function renderClipWarn(): void {
  const clipping = clipWarnOverride ?? (lastContent?.lowClipping ?? false);
  if (!clipping) {
    clipWarnEl.hidden = true;
    clipWarnEl.textContent = "";
    return;
  }
  const frac = Math.round((lastContent?.clipFrac ?? 1) * 100);
  clipWarnEl.hidden = false;
  clipWarnEl.textContent = `爆咪削頂（${frac}%）— 建議將 Windows 咪音量調低至 25–40%，已自動補用中／高頻捉拍`;
}

function renderC1Strip(): void {
  c1DotEl.className = yamnetStatus === "ready" ? "ready" : yamnetStatus === "error" ? "error" : "";
  if (yamnetStatus === "loading") {
    c1TextEl.textContent = "C1 語義: 載入 YAMNet WASM…";
  } else if (yamnetStatus === "error") {
    c1TextEl.textContent = `C1 語義: ERROR — ${yamnetError ?? "unknown"}`;
  } else {
    const sem = lastSemantic;
    const ms = sem ? `${sem.inferMs.toFixed(1)}ms` : "—";
    const music = sem ? sem.music.toFixed(2) : "—";
    const vocal = sem ? sem.vocalChant.toFixed(2) : "—";
    const speech = sem?.speech !== undefined ? sem.speech.toFixed(2) : "—";
    const harmony = lastContent ? lastContent.chromaNovelty.toFixed(2) : "—";
    const semanticNov = lastContent ? lastContent.yamnetNovelty.toFixed(2) : "—";
    let text = `C1 語義: YAMNet WASM (0 MB VRAM · ${ms}) · 和聲 ${harmony} · 語義 ${semanticNov} · Music ${music} · Vocal ${vocal} · Speech ${speech} (${sem?.topClass || "—"})`;
    const tags: string[] = [];
    if (lastContent?.inBreakdown) tags.push("BREAKDOWN");
    if (lastContent?.hiHatActive) tags.push("HI-HAT");
    if (lastContent?.vocalActive) tags.push("VOCAL");
    if (lastContent) {
      // M4.8: effective RELATIVE density → motion tier, same thresholds as decision.ts
      // priorScores (≥6 ACTIVE / ≥2.5 MEDIUM / else STATIC).
      const effD = lastContent.effectiveDensity;
      const motionCol = effD >= 6 ? 3 : effD >= 2.5 ? 2 : 1;
      text += ` · effD ${effD.toFixed(1)}→C${motionCol}`;
    }
    text += tags.length ? ` · ${tags.join(" ")}` : "";
    c1TextEl.textContent = text;
  }
  renderC1Tags();
  renderClipWarn();
}

/** M4.9 Music Gate + structure chips: one quiet chip row, no colour noise. */
function renderC1Tags(): void {
  const chips: { text: string; cls: string }[] = [];
  if (lastContent) {
    chips.push(lastContent.musicPresent
      ? { text: "音樂中", cls: "c1-chip music" }
      : { text: lastContent.speechDominant ? "人聲 HOLD" : "靜音/人聲 HOLD", cls: "c1-chip silence" });
    if (lastContent.inBreakdown) chips.push({ text: "BREAKDOWN", cls: "c1-chip" });
    if (lastContent.hiHatActive) chips.push({ text: "HI-HAT", cls: "c1-chip" });
    if (lastContent.vocalActive) chips.push({ text: "VOCAL", cls: "c1-chip" });
    if (lastContent.lowClipping) chips.push({ text: "clip", cls: "c1-chip clip" });
  }
  c1TagEl.replaceChildren();
  if (chips.length === 0) {
    c1TagEl.className = "";
    return;
  }
  for (const chip of chips) {
    const span = document.createElement("span");
    span.className = chip.cls;
    span.textContent = chip.text;
    c1TagEl.appendChild(span);
  }
  c1TagEl.className = "active";
}

function spawnSemanticWorker(): void {
  semanticWorker = new Worker(new URL("./src/semantic.worker.ts", import.meta.url), { type: "module" });
  semanticWorker.onmessage = (e: MessageEvent<SemanticWorkerOutMsg>) => {
    const m = e.data;
    if (m.kind === "status") {
      if (m.status === "ready") {
        yamnetStatus = "ready";
        yamnetError = null;
        logLine(`YAMNet WASM ready (0 MB VRAM · init ${m.initMs.toFixed(0)}ms)`);
      } else {
        yamnetStatus = "error";
        yamnetError = m.error;
        logLine(`YAMNet WASM init FAILED: ${m.error}`, true);
      }
      renderC1Strip();
      return;
    }
    if (m.kind === "semantic") {
      lastSemantic = m.frame;
      postWorker({ type: "semantic", frame: m.frame });
      renderC1Strip();
    }
  };
  semanticWorker.onerror = (e) => {
    yamnetStatus = "error";
    yamnetError = e.message;
    renderC1Strip();
  };
  semanticWorker.postMessage({ type: "init" });
}
spawnSemanticWorker();
let songEpoch: number | null = null;
const pageLoadPerf = performance.now();
function songNow(): number { return performance.now() - (songEpoch ?? pageLoadPerf); }

const perf = { mainSampleMaxMs: 0, mainSampleSumMs: 0, mainSampleCount: 0, longTasks: 0, longTaskMaxMs: 0, workerComputeMaxMs: 0 };
if ("PerformanceObserver" in window) {
  try {
    const po = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        perf.longTasks++;
        if (e.duration > perf.longTaskMaxMs) perf.longTaskMaxMs = e.duration;
      }
    });
    po.observe({ entryTypes: ["longtask"] });
  } catch { /* longtask unsupported */ }
}

// ── Dev diagnostics (Vite dev server only; static dist silently disables) ────
let diagEnabled = false;
let diagTickTimer: number | null = null;
let diagAudioRec: MediaRecorder | null = null;
let diagAudioChunks: Blob[] = [];
let diagAudioStartWall = 0;
let diagAudioStartSongMs = 0;
let diagAudioBands: number[][] = [];
let diagAudioTimer: number | null = null;
let diagAudioCountdown: number | null = null;
let diagLastUpload: { audioPath: string; bytes: number; wall: number } | null = null;
let latestLiveTopCand: { cell: string; prob: number } | null = null;

function sendDiagEvent(ev: DiagEvent): void {
  if (!import.meta.env.DEV || !diagEnabled) return;
  void fetch(DIAG_ENDPOINTS.telemetry, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(ev),
  }).catch(() => undefined);
}

// interval-driven (not rAF) so background/occluded tabs keep streaming
function emitDiagTick(): void {
  // DiagTickEvent (diag.ts) predates the C1 layer; the telemetry sink accepts any JSON
  // object, so the extra `content` field rides along via a widening cast.
  const tick = {
    kind: "tick",
    wall: Date.now(),
    tMs: +songNow().toFixed(1),
    mode: masterMode,
    triggerMode,
    wsOpen: ws !== null && ws.readyState === WebSocket.OPEN,
    compName: composition?.name?.value ?? null,
    dims: { rows: arenaRows, cols: arenaCols },
    micRunning: pipeline !== null,
    agc: pipeline?.settings ?? null,
    ambient: sampler ? sampler.ambient() : null,
    bands: { ...bands },
    raw: sampler ? sampler.lastRaw() : null,
    detector: detectorState,
    content: lastContent,
    topCand: latestLiveTopCand,
    perf: { ...perf },
  };
  sendDiagEvent(tick as DiagEvent);
}

async function initDevDiag(): Promise<void> {
  if (!import.meta.env.DEV) return;
  try {
    const res = await fetch(DIAG_ENDPOINTS.status, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { devDiag?: boolean } | null;
    if (data?.devDiag !== true) throw new Error("devDiag off");
    diagEnabled = true;
    diagStatusEl.textContent = "Dev 監控：已連線（即時同步中）";
    logLine(`dev diag connected → ${DIAG_ENDPOINTS.telemetry} · tick 250ms`);
    if (diagTickTimer === null) diagTickTimer = window.setInterval(emitDiagTick, 250);
  } catch {
    diagEnabled = false;
    diagStatusEl.textContent = "Dev 監控：關閉（非 dev server）";
  }
}

let masterMode: MasterMode = "AUTO";

function loadTriggerMode(): TriggerMode {
  try {
    const raw = localStorage.getItem(TRIGGER_MODE_STORAGE_KEY);
    if (raw === "clip" || raw === "column") return raw;
  } catch { /* corrupt pref — default */ }
  return "column";
}

function saveTriggerMode(): void {
  try { localStorage.setItem(TRIGGER_MODE_STORAGE_KEY, triggerMode); }
  catch (err) { logLine(`trigger mode persist FAILED: ${(err as Error).message}`, true); }
}

function loadPace(): PaceMode {
  try {
    const raw = localStorage.getItem(PACE_STORAGE_KEY);
    if (raw === "slow" || raw === "medium" || raw === "fast") return raw;
  } catch { /* corrupt pref — default */ }
  return "medium";
}

function savePace(): void {
  try { localStorage.setItem(PACE_STORAGE_KEY, pace); }
  catch (err) { logLine(`pace persist FAILED: ${(err as Error).message}`, true); }
}

/** M4.9 default: whole-column launch (the deck pool drives the physical column). */
let triggerMode: TriggerMode = loadTriggerMode();
let pace: PaceMode = loadPace();
let learnCount = 0;

interface HumanDemoEntry {
  wall: number; tMs: number; cell: string; row: number; col: number;
  bands: { low: number; mid: number; high: number };
  raw: { low: number; mid: number; high: number } | null;
  detector: { phase: string; bpm: number | null; density: number; novLow: number; regularity: number; buildupScore: number; signature: { low: number; mid: number; high: number } } | null;
}
const humanDemoLog: HumanDemoEntry[] = [];
try {
  const rawDemo = localStorage.getItem(DEMO_STORAGE_KEY);
  if (rawDemo) { const parsed = JSON.parse(rawDemo); if (Array.isArray(parsed)) humanDemoLog.push(...parsed); }
} catch { /* corrupt demo log */ }

// M4.6 Capture Bar state
let isRecording = false;
let captureCanRollback = false;
let captureTotal = 0;
let captureTrainableCount = 0;
let captureUnmappedCount = 0;
let captureTrainedCount = 0;
let captureSessionCache: CapturePair[] = [];

function recomputeCaptureCounts(session: CapturePair[]): void {
  captureSessionCache = session;
  captureTotal = session.length;
  let trainable = 0;
  let unmapped = 0;
  let trained = 0;
  for (const p of session) {
    if (p.trained) trained++;
    else if (!p.cell) unmapped++;
    else trainable++;
  }
  captureTrainableCount = trainable;
  captureUnmappedCount = unmapped;
  captureTrainedCount = trained;
}

function saveCaptureToStorage(session: CapturePair[]): void {
  try {
    if (session.length > 0) {
      localStorage.setItem(CAPTURE_STORAGE_KEY, JSON.stringify(session));
    } else {
      localStorage.removeItem(CAPTURE_STORAGE_KEY);
    }
  } catch (err) {
    logLine(`capture persist FAILED: ${(err as Error).message}`, true);
  }
}

function renderCaptureBar(customStatus?: string): void {
  btnRec.textContent = isRecording ? "⏹ 停止錄製" : "⏺ 錄製表演";
  btnRec.classList.toggle("recording", isRecording);
  btnRollback.disabled = !captureCanRollback;
  if (customStatus) {
    recStatusEl.textContent = customStatus;
    return;
  }
  const prefix = isRecording ? "錄製中" : "未錄製";
  recStatusEl.textContent =
    `${prefix} · 已錄 ${captureTotal} 條（可訓練 ${captureTrainableCount} · 未綁定 ${captureUnmappedCount} · 已訓練 ${captureTrainedCount}）`;
}

function startCaptureRec(): boolean {
  isRecording = true;
  postWorker({ type: "setRecording", enabled: true });
  renderCaptureBar();
  logLine("⏺ 開始錄製表演（捕捉 Arena 外部換片＋cockpit override）");
  return isRecording;
}

function stopCaptureRec(): boolean {
  isRecording = false;
  postWorker({ type: "setRecording", enabled: false });
  renderCaptureBar();
  logLine("⏹ 停止錄製表演");
  return isRecording;
}

function trainCapture(): string {
  postWorker({ type: "trainCapture" });
  return "train-sent";
}

function rollbackCapture(): string {
  postWorker({ type: "rollbackTrain" });
  return "rollback-sent";
}

function clearCapture(): string {
  captureSessionCache = [];
  captureTotal = 0;
  captureTrainableCount = 0;
  captureUnmappedCount = 0;
  captureTrainedCount = 0;
  captureCanRollback = false;
  try { localStorage.removeItem(CAPTURE_STORAGE_KEY); } catch { /* noop */ }
  postWorker({ type: "clearCapture" });
  renderCaptureBar();
  logLine("🧹 已清空錄製紀錄");
  return "clear-sent";
}

function renderLearnBadge(): void {
  const badge = document.getElementById("learn-badge");
  if (badge) badge.textContent = `已學習: ${learnCount} 次`;
}

let detectorState: DetectorState | null = null;
let lastDecision: Decision | null = null;
const decisionJournal: { wall: number; tMs: number; kind: string; column: number | null; cell: GridCell | null; confidence: number; reason: string; mode: MasterMode; source: string }[] = [];
let bandLog: number[][] | null = null;
let startWallAnchor: number | null = null;

function confBucket(c: number): "HIGH" | "MED" | "LOW" {
  if (c >= 0.7) return "HIGH";
  if (c >= 0.4) return "MED";
  return "LOW";
}

function journal(d: Decision) {
  const wall = Date.now();
  decisionJournal.push({
    wall, tMs: d.tMs, kind: d.kind, column: d.column, cell: d.cell, confidence: +d.confidence.toFixed(3),
    reason: d.reason, mode: masterMode, source: d.source ?? "auto",
  });
  while (decisionJournal.length > 200) decisionJournal.shift();
  const el = document.createElement("div");
  el.className = d.kind === "trigger" ? "h-trig" : "h-hold";
  const label = d.kind === "trigger"
    ? (d.layer ? `TRIGGER L${d.layer}C${d.column}` : `TRIGGER C${d.column}`)
    : "HOLD";
  el.textContent = `[${new Date(wall).toLocaleTimeString()}] ${label} · conf ${d.confidence.toFixed(2)} · ${d.reason}`;
  historyEl.prepend(el);
  while (historyEl.childElementCount > 40) historyEl.lastElementChild!.remove();
  sendDiagEvent({
    kind: "decision", wall, tMs: d.tMs, decisionKind: d.kind,
    cell: d.cell ? cellLabel(d.cell) : null,
    physical: { layer: d.layer ?? 0, col: d.column ?? 0 },
    confidence: +d.confidence.toFixed(3), reason: d.reason,
    source: d.source ?? "auto", mode: masterMode,
  });
}

function renderTicker(d: Decision) {
  lastDecision = d;
  tickerEl.className = d.kind === "trigger" ? "trigger" : "hold";
  tickerEl.textContent = d.kind === "trigger" ? `▶ L${d.layer}C${d.column} · ${d.reason}` : d.reason;
}

function cellIdxOf(cell: GridCell | null | undefined): number {
  return cell ? cellIdx(cell) : -1;
}

function renderCandidates(d: Decision) {
  if (!d.candidates || d.candidates.length === 0) return;
  paintProbs(d.candidates);
  if (d.kind === "trigger" && d.cell) {
    const topIdx = cellIdxOf(d.cell);
    for (let i = 0; i < 9; i++) document.getElementById(`cand-${i + 1}`)!.classList.toggle("top", i === topIdx);
  }
}

function paintProbs(cands: CellCandidate[]): void {
  if (!cands || cands.length === 0) return;
  const top = cands.reduce((a, b) => (b.prob > a.prob ? b : a), cands[0]);
  latestLiveTopCand = { cell: cellLabel(top.cell), prob: +top.prob.toFixed(3) };
  for (let i = 0; i < 9; i++) {
    const c = cands.find((x) => x.idx === i);
    if (!c) continue;
    const confEl = document.getElementById(`conf-${i + 1}`)!;
    const barEl = document.getElementById(`bar-${i + 1}`)!;
    confEl.innerHTML = `<span class="conf-chip conf-${confBucket(c.prob)}">${confBucket(c.prob)}</span> ${(c.prob * 100).toFixed(0)}%`;
    barEl.style.width = `${Math.min(100, c.prob * 100 * 3).toFixed(0)}%`;
  }
}

function renderMaster() {
  masterModeEl.textContent = masterMode;
  masterModeEl.className = masterMode;
  btnAuto.className = masterMode === "AUTO" ? "active-auto" : "";
  btnHold.className = masterMode === "HOLD" ? "active-hold" : "";
  btnTMode.textContent = triggerMode === "clip" ? "TRIGGER: CLIP（單格 9 選 1）" : "TRIGGER: COLUMN（全列輪播）";
  renderPaceGroup();
}

/** M4.9 pace pills — the active one is a surface step, not a glow. */
function renderPaceGroup(): void {
  for (const btn of Array.from(paceGroupEl.querySelectorAll<HTMLButtonElement>("button[data-pace]"))) {
    btn.classList.toggle("active", btn.dataset.pace === pace);
    btn.setAttribute("aria-pressed", btn.dataset.pace === pace ? "true" : "false");
  }
}

function renderDetectorState(s: DetectorState) {
  detectorState = s;
  const phase = s.warm ? s.phase : "warmup";
  detStateEl.innerHTML =
    `detector: <span class="phase ${s.phase}">${phase}</span>` +
    ` · bpm ${s.bpm ? Math.round(s.bpm) : "—"}${s.tempoFrozen ? "❄" : ""} · dens ${s.density.toFixed(1)}/s` +
    ` · novLow ${s.novLow.toFixed(1)} · reg ${s.regularity.toFixed(2)} · bu ${s.buildupScore.toFixed(1)}/3` +
    ` · sig ${cellLabel(s.cell)}`;
}

type WorkerOutMsg =
  | { kind: "decision"; decision: Decision; triggerMode: TriggerMode }
  | { kind: "state"; state: DetectorState; mode: MasterMode; overrideCell: GridCell | null; overrideColumn: number | null; computeMaxMs: number; triggerMode: TriggerMode; learnCount: number; lastAutoCell: GridCell | null; liveCandidates?: CellCandidate[]; content?: ContentState }
  | { kind: "dropPulse"; tMs: number }
  | { kind: "weights"; weights: number[]; learnCount: number }
  | { kind: "weights-loaded"; ok: boolean; learnCount: number }
  | { kind: "capture-state"; recording: boolean; total: number; trainableCount: number; unmappedCount: number; trainedCount: number; canRollback: boolean; session: CapturePair[] }
  | { kind: "capture-warning"; reason: string }
  | { kind: "train-result"; result: BatchTrainResult; canRollback: boolean; session: CapturePair[] }
  | { kind: "train-rollback"; ok: boolean; session: CapturePair[] };

if (worker) {
  worker.onmessage = (e: MessageEvent<WorkerOutMsg>) => {
    const m = e.data;
    if (m.kind === "dropPulse") {
      lastDropPulseAt = performance.now();
      viewport.fireDropPulse();
      return;
    }
    if (m.kind === "weights") {
      try {
        if (m.learnCount > 0) {
          localStorage.setItem(BRAIN_STORAGE_KEY, JSON.stringify({ weights: m.weights, learnCount: m.learnCount, updatedAt: Date.now() }));
        } else {
          localStorage.removeItem(BRAIN_STORAGE_KEY);
        }
      } catch (err) { logLine(`brain persist FAILED: ${(err as Error).message}`, true); }
      learnCount = m.learnCount;
      renderLearnBadge();
      return;
    }
    if (m.kind === "weights-loaded") {
      logLine(m.ok ? `果蠅腦記憶已載入（學咗 ${m.learnCount} 次）` : "腦記憶格式不符，用新腦開始");
      learnCount = m.learnCount;
      renderLearnBadge();
      return;
    }
    if (m.kind === "capture-state") {
      isRecording = m.recording;
      captureTotal = m.total;
      captureTrainableCount = m.trainableCount;
      captureUnmappedCount = m.unmappedCount;
      captureTrainedCount = m.trainedCount;
      captureCanRollback = m.canRollback;
      if (Array.isArray(m.session)) {
        captureSessionCache = m.session;
        saveCaptureToStorage(captureSessionCache);
      }
      renderCaptureBar();
      return;
    }
    if (m.kind === "capture-warning") {
      logLine(`錄製警告：${m.reason}`, true);
      return;
    }
    if (m.kind === "train-result") {
      captureCanRollback = m.canRollback;
      if (Array.isArray(m.session)) {
        recomputeCaptureCounts(m.session);
        saveCaptureToStorage(captureSessionCache);
      }
      const fitText = `訓練完成：已訓練 ${m.result.trainedCount} 條 · 覆核一致率 ${m.result.beforeMatchCount}→${m.result.afterMatchCount} / ${m.result.trainedCount}`;
      renderCaptureBar(fitText);
      tickerEl.className = "trigger";
      tickerEl.textContent = fitText;
      logLine(fitText);
      return;
    }
    if (m.kind === "train-rollback") {
      captureCanRollback = false;
      if (Array.isArray(m.session)) {
        recomputeCaptureCounts(m.session);
        saveCaptureToStorage(captureSessionCache);
      }
      renderCaptureBar();
      logLine(m.ok ? "↩ 已還原上一批訓練權重" : "↩ 無可還原的訓練紀錄", !m.ok);
      return;
    }
    if (m.kind === "state") {
      masterMode = m.mode;
      perf.workerComputeMaxMs = m.computeMaxMs;
      learnCount = m.learnCount;
      lastContent = m.content ?? null;
      // The main frame owns triggerMode / pace (persisted operator choices); a worker that
      // drifted (fresh worker, stale message) is pushed back into sync.
      if (m.triggerMode !== triggerMode) postWorker({ type: "setTriggerMode", mode: triggerMode });
      renderMaster();
      renderDetectorState(m.state);
      renderC1Strip();
      if (m.liveCandidates) paintProbs(m.liveCandidates);
      return;
    }
    if (m.kind === "decision") {
      const d = m.decision;
      let displayD = d;
      if (d.kind === "trigger" && d.cell) {
        const fired = fireDecision(d.cell, "auto");
        displayD = fired
          ? { ...d, layer: triggerMode === "column" ? null : fired.layer, column: fired.col }
          : d;
      }
      renderTicker(displayD);
      renderCandidates(displayD);
      journal(displayD);
    }
  };
  worker.onerror = (e) => logLine(`decision worker error: ${e.message}`, true);
}

// Boot-time restore of persisted brain weights + capture session
try {
  const rawBrain = localStorage.getItem(BRAIN_STORAGE_KEY);
  if (rawBrain) {
    const saved = JSON.parse(rawBrain) as { weights: number[]; learnCount: number };
    if (Array.isArray(saved.weights)) postWorker({ type: "loadWeights", weights: saved.weights, learnCount: saved.learnCount ?? 0 });
  }
} catch { /* corrupt brain storage */ }

try {
  const rawCap = localStorage.getItem(CAPTURE_STORAGE_KEY);
  if (rawCap) {
    const pairs = sanitizeSession(JSON.parse(rawCap));
    if (pairs.length > 0) {
      recomputeCaptureCounts(pairs);
      postWorker({ type: "loadCapture", pairs });
    }
  }
} catch { /* corrupt capture storage */ }
renderCaptureBar();

// ── Semantic → Physical Dispatch & Triggering ───────────────────────────────
/**
 * M4.8 Auto-Pool input: layer → live non-empty Arena clip columns. Same predicate as
 * buildGridDom's "(no state)" placeholder test — a slot only counts when Arena reports a
 * real clip name for it, so auto-pooled triggers never land on empty slots.
 */
function nonEmptyColsByLayer(): Map<number, number[]> {
  const out = new Map<number, number[]>();
  if (!composition) return out;
  for (let r = 1; r <= arenaRows; r++) {
    const clips = composition.layers?.[r - 1]?.clips ?? [];
    const cols: number[] = [];
    for (let c = 1; c <= arenaCols; c++) {
      const name = clips[c - 1]?.name?.value?.trim() ?? "";
      if (name && name !== "(no state)") cols.push(c);
    }
    if (cols.length > 0) out.set(r, cols);
  }
  return out;
}

function fireDecision(cell: GridCell, source: "auto" | "override"): PhysicalClipRef | null {
  const slot = cellIdx(cell);
  const phys = resolveSemanticToPhysical(
    slot, mappingConfig, lastPhysicalBySlot,
    { rows: arenaRows, cols: arenaCols }, nonEmptyColsByLayer(),
  );
  if (!phys) {
    logLine(`${source} decision ${cellLabel(cell)} — no physical clip in ${arenaRows}×${arenaCols}`, true);
    return null;
  }
  lastPhysicalBySlot.set(slot, `${phys.layer}:${phys.col}`);

  if (triggerMode === "clip") {
    if (composition?.layers?.[phys.layer - 1]?.clips?.[phys.col - 1]) {
      triggerPhysicalClip(phys, source);
    } else {
      logLine(`${source} decision ${cellLabel(cell)} → L${phys.layer}C${phys.col} — Arena state offline; trigger skipped`, true);
    }
    return phys;
  }

  // M4.9 COLUMN mode: the deck pool owns the physical column so the auto-advance never
  // repeats; an operator override keeps the semantic column when that column has content.
  const physCol = source === "auto"
    ? columnDeckPool.next()
    : (activeColsCache.includes(cell.col) ? cell.col : (columnDeckPool.next() ?? cell.col));
  if (physCol === null) {
    logLine(`${source} decision ${cellLabel(cell)} — 輪播池冇可播嘅列（empty deck）`, true);
    return null;
  }
  const col = composition?.columns?.[physCol - 1];
  if (!col) {
    logLine(`${source} decision col ${physCol} — Arena not connected; trigger skipped`, true);
    return null;
  }
  columnDeckPool.notePlayed(physCol);
  lastPhysicalCol = physCol;
  triggerColumn(col.id, physCol, source);
  return { layer: phys.layer, col: physCol };
}

function triggerPhysicalClip(phys: PhysicalClipRef, source: "auto" | "override" | "manual" = "manual"): void {
  externalDetector.markSelfFiredClip(phys.layer, phys.col, performance.now());
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    logLine(`cannot trigger clip L${phys.layer}C${phys.col} (${source}): socket not open`, true);
    return;
  }
  const toClear = layersToClearForTarget(phys.layer, arenaRows, mappingConfig);
  for (const r of toClear) {
    ws.send(JSON.stringify({ action: "trigger", parameter: layerClearPath(r) }));
  }
  ws.send(JSON.stringify({ action: "trigger", parameter: clipConnectPath(phys.layer, phys.col) }));
  sendDiagEvent({ kind: "arena-exec", wall: Date.now(), tMs: +songNow().toFixed(1), physical: phys, source, stage: "fired" });
  logLine(`TRIGGER clip L${phys.layer}C${phys.col} (${source}) · cleared layers [${toClear.join(",")}]`);
  watchdog.expectEcho();

  window.setTimeout(() => {
    void (async () => {
      try {
        const res = await fetch(`${restBase()}/composition`, { cache: "no-store" });
        if (!res.ok) return;
        const j = (await res.json()) as WsComposition;
        const target = j.layers?.[phys.layer - 1]?.clips?.[phys.col - 1];
        if (connectedValue(target?.connected?.value)) {
          sendDiagEvent({ kind: "arena-exec", wall: Date.now(), tMs: +songNow().toFixed(1), physical: phys, source, stage: "verified-latched" });
          return;
        }
        let hasOverlay = false;
        for (let r = 1; r <= arenaRows; r++) {
          if (getLayerRole(mappingConfig, r) === "overlay") { hasOverlay = true; break; }
        }
        if (hasOverlay) {
          logLine(`skip column fallback for L${phys.layer}C${phys.col} — overlay layer active (protecting overlay/audio)`);
          return;
        }
        if (composition && phys.col <= composition.columns.length) {
          const col = composition.columns[phys.col - 1];
          if (col && ws && ws.readyState === WebSocket.OPEN) {
            externalDetector.markSelfFiredColumn(phys.col, performance.now());
            ws.send(JSON.stringify({ action: "trigger", parameter: columnConnectPath(col.id) }));
            sendDiagEvent({ kind: "arena-exec", wall: Date.now(), tMs: +songNow().toFixed(1), physical: phys, source, stage: "verified-fallback" });
            logLine(`clip trigger L${phys.layer}C${phys.col} NOT latched → fallback column trigger col ${phys.col}`);
            watchdog.expectEcho();
          }
        }
      } catch { /* Arena offline */ }
    })();
  }, 900);
}

function recordDemoEntry(cell: GridCell, phys: PhysicalClipRef): void {
  humanDemoLog.push({
    wall: Date.now(),
    tMs: +songNow().toFixed(1),
    cell: cellLabel(cell),
    row: phys.layer,
    col: phys.col,
    bands: { ...bands },
    raw: sampler ? sampler.lastRaw() : null,
    detector: detectorState ? {
      phase: detectorState.phase,
      bpm: detectorState.bpm,
      density: +detectorState.density.toFixed(2),
      novLow: +detectorState.novLow.toFixed(2),
      regularity: +detectorState.regularity.toFixed(3),
      buildupScore: +detectorState.buildupScore.toFixed(2),
      signature: detectorState.signature,
    } : null,
  });
  try { localStorage.setItem(DEMO_STORAGE_KEY, JSON.stringify(humanDemoLog.slice(-500))); }
  catch { /* demo log persistence is best-effort */ }
}

/** Semantic 3×3 candidate cell override (clicks on #cand-1..9 or m4.overrideCell). */
function userOverrideCell(cell: GridCell): number {
  const t0 = performance.now();
  masterMode = "OVERRIDE";
  renderMaster();
  const denied = lastDecision?.kind === "trigger" ? lastDecision.cell : null;
  const phys = fireDecision(cell, "override");
  const targetPhys: PhysicalClipRef = phys ?? { layer: cell.row, col: cell.col };
  postWorker({ type: "override", cell, physical: targetPhys, denied, tMs: songNow() });
  recordDemoEntry(cell, targetPhys);
  tickerEl.className = "trigger";
  tickerEl.textContent = `OVERRIDE → ${cellLabel(cell)} (L${targetPhys.layer}C${targetPhys.col})（自動決定讓位＋在線學習；撳 AUTO 還畀）`;
  journal({
    kind: "trigger", cell, layer: targetPhys.layer, column: targetPhys.col, candidates: [], confidence: 1,
    reason: `user override → ${cellLabel(cell)} (L${targetPhys.layer}C${targetPhys.col})`, event: null, tMs: songNow(), source: "override",
  });
  const elapsed = performance.now() - t0;
  logLine(`override → ${cellLabel(cell)} (L${targetPhys.layer}C${targetPhys.col}) in ${elapsed.toFixed(1)}ms`);
  return elapsed;
}

/** Physical M×N grid cell click (when Bind Mode is OFF). */
function overridePhysicalCell(phys: PhysicalClipRef): number {
  const t0 = performance.now();
  masterMode = "OVERRIDE";
  renderMaster();
  const denied = lastDecision?.kind === "trigger" ? lastDecision.cell : null;
  const mapped = physicalToSemantic(phys, mappingConfig);
  triggerPhysicalClip(phys, "override");
  if (mapped) {
    lastPhysicalBySlot.set(cellIdx(mapped.cell), `${phys.layer}:${phys.col}`);
    postWorker({
      type: "override",
      cell: mapped.cell,
      physical: { layer: phys.layer, col: phys.col },
      denied,
      tMs: songNow(),
    });
    recordDemoEntry(mapped.cell, phys);
    tickerEl.className = "trigger";
    tickerEl.textContent = `OVERRIDE → ${cellLabel(mapped.cell)} (L${phys.layer}C${phys.col})（自動決定讓位＋在線學習；撳 AUTO 還畀）`;
    journal({
      kind: "trigger", cell: mapped.cell, layer: phys.layer, column: phys.col, candidates: [], confidence: 1,
      reason: `physical override L${phys.layer}C${phys.col} → ${cellLabel(mapped.cell)}`, event: null, tMs: songNow(), source: "override",
    });
  } else {
    tickerEl.className = "trigger";
    tickerEl.textContent = `OVERRIDE → L${phys.layer}C${phys.col}（未綁定語義槽 · 僅觸發 Arena）`;
    journal({
      kind: "trigger", cell: null, layer: phys.layer, column: phys.col, candidates: [], confidence: 1,
      reason: `unmapped physical trigger L${phys.layer}C${phys.col}`, event: null, tMs: songNow(), source: "override",
    });
  }
  const elapsed = performance.now() - t0;
  logLine(`physical click L${phys.layer}C${phys.col} (${mapped ? cellLabel(mapped.cell) : "unmapped"}) in ${elapsed.toFixed(1)}ms`);
  return elapsed;
}

function userOverride(column: number): number {
  const row = dominantRow();
  return userOverrideCell({ row, col: Math.min(3, Math.max(1, column)) as 1 | 2 | 3 });
}

function dominantRow(): 1 | 2 | 3 {
  const { low, mid, high } = bands;
  if (mid >= low && mid >= high) return 2;
  if (high >= low && high >= mid) return 3;
  return 1;
}

for (let i = 1; i <= 9; i++) {
  document.getElementById(`cand-${i}`)!.onclick = () => {
    const cell: GridCell = { row: (Math.floor((i - 1) / 3) + 1) as 1 | 2 | 3, col: (((i - 1) % 3) + 1) as 1 | 2 | 3 };
    userOverrideCell(cell);
  };
}

btnTMode.onclick = () => {
  triggerMode = triggerMode === "clip" ? "column" : "clip";
  saveTriggerMode();
  postWorker({ type: "setTriggerMode", mode: triggerMode });
  renderMaster();
  logLine(`trigger mode → ${triggerMode}`);
};
btnAuto.onclick = () => {
  masterMode = "AUTO";
  postWorker({ type: "auto", tMs: songNow() });
  renderMaster();
  tickerEl.className = "hold";
  tickerEl.textContent = "AUTO 已還畀 — 自動決定恢復";
  logLine("master → AUTO");
};
btnHold.onclick = () => {
  masterMode = "HOLD";
  postWorker({ type: "hold", tMs: songNow() });
  renderMaster();
  tickerEl.className = "hold";
  tickerEl.textContent = "HOLD — 決策凍結（panic freeze）";
  logLine("master → HOLD");
};
recalBtn.onclick = () => {
  if (!sampler) { logLine("recalibrate: no sampler (Start first)", true); return; }
  sampler.recalibrate();
  postWorker({ type: "reset" });
  semanticWorker?.postMessage({ type: "reset" });
  lastSemantic = null;
  renderC1Strip();
  logLine("ambient recalibration started (1.2s window)");
};

function performResetBrain(): void {
  postWorker({ type: "resetWeights" });
  try { localStorage.removeItem(BRAIN_STORAGE_KEY); } catch { /* noop */ }
  logLine("果蠅腦學習權重已重置（示範與錄製紀錄保留）");
}

btnExportBrain.onclick = () => {
  let weights: number[] = [];
  try {
    const saved = JSON.parse(localStorage.getItem(BRAIN_STORAGE_KEY) ?? "{}") as { weights?: number[]; learnCount?: number };
    weights = saved.weights ?? [];
  } catch { /* fresh brain */ }
  const dump = {
    exportedAt: new Date().toISOString(),
    weights,
    learnCount,
    humanDemoLog,
    mapping: mappingConfig,
    capturePairs: captureSessionCache,
  };
  const blob = new Blob([JSON.stringify(dump)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `flyvj-brain-${Date.now()}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  logLine(`匯出經驗：weights ${weights.length} 項 · 示範 ${humanDemoLog.length} 條 · 錄製 ${captureSessionCache.length} 條`);
};

btnResetBrain.onclick = () => {
  if (!window.confirm("確定清空果蠅腦所有學習權重？（示範與錄製紀錄會保留）")) return;
  performResetBrain();
};

btnSyncArena.onclick = () => {
  if (!window.confirm("確定要將 manifest.json 同步寫入 Arena？（會覆寫對應格位 clip 同改名）")) return;
  void syncManifestToArena();
};

btnBindMode.onclick = () => {
  bindMode = !bindMode;
  btnBindMode.textContent = bindMode ? "綁定語義槽：開" : "綁定語義槽：關";
  btnBindMode.classList.toggle("active-bind", bindMode);
  buildGridDom();
};

bindSlotSelect.onchange = () => {
  selectedBindSlot = Math.max(0, Math.min(8, Number(bindSlotSelect.value) || 0));
  if (bindMode) buildGridDom();
};

btnRec.onclick = () => {
  if (isRecording) stopCaptureRec();
  else startCaptureRec();
};
btnTrain.onclick = () => { trainCapture(); };
btnRollback.onclick = () => { rollbackCapture(); };
btnClearRec.onclick = () => { clearCapture(); };
btnDiagAudio.onclick = () => {
  if (diagAudioRec?.state === "recording") stopAudioDiag();
  else startAudioDiag();
};

// ── M4.9 deck bar + motor panel + pace wiring ───────────────────────────────
for (const btn of Array.from(paceGroupEl.querySelectorAll<HTMLButtonElement>("button[data-pace]"))) {
  btn.onclick = () => {
    const next = btn.dataset.pace as PaceMode | undefined;
    if (!next) return;
    pace = next;
    savePace();
    postWorker({ type: "setPace", pace: next });
    renderPaceGroup();
    logLine(`節奏 → ${next}`);
  };
}

btnSyncDeck.onclick = () => {
  void refreshCompositionFromRest(0);
  logLine("同步疊 — 重新讀取 Arena 狀態");
};

btnSparseGrid.onclick = () => {
  showOnlyNonEmptyCols = !showOnlyNonEmptyCols;
  saveSparseGridPref();
  renderDeckBar();
  buildGridDom();
  logLine(showOnlyNonEmptyCols ? "格仔：只顯示有片列" : "格仔：顯示全部分頁");
};

const applyRangeInputs = (): void => {
  const minRaw = rangeMinEl.value.trim();
  const maxRaw = rangeMaxEl.value.trim();
  const minCol = minRaw === "" ? null : Math.max(1, Math.floor(Number(minRaw)));
  const maxCol = maxRaw === "" ? null : Math.max(1, Math.floor(Number(maxRaw)));
  const deckId = columnDeckPool.deckId;
  const key = deckId === null ? "default" : String(deckId);
  deckRanges = { ...deckRanges, [key]: { minCol, maxCol } };
  saveDeckRanges();
  columnDeckPool.setRange({ minCol, maxCol });
  renderDeckBar();
  logLine(`列範圍 → ${minCol ?? "起"} – ${maxCol ?? "終"}`);
};

rangeMinEl.onchange = applyRangeInputs;
rangeMaxEl.onchange = applyRangeInputs;

btnRangeAll.onclick = () => {
  rangeMinEl.value = "";
  rangeMaxEl.value = "";
  applyRangeInputs();
  logLine("列範圍 → 全疊");
};

btnMotorArm.onclick = () => {
  const armed = !motorController.isArmed();
  motorController.setArmed(armed);
  renderMotorPanel();
  logLine(armed ? "MOTOR 已解鎖 — 20Hz 參數推動開始" : "MOTOR 已鎖回待命");
};

btnMotorToggle.onclick = () => {
  motorPanelExpanded = !motorPanelExpanded;
  renderMotorPanel();
};

// Re-derive the Overlay layers, effect params and Dashboard channels from the current
// composition (REST refresh in live mode, re-apply in mock mode).
btnMotorSync.onclick = () => {
  if (mockMode) {
    if (composition !== null) applyComposition(composition);
    logLine("Motor 同步參數（MOCK）— 已重掃 Overlay 層與特效參數");
    return;
  }
  void refreshCompositionFromRest(0);
  logLine("Motor 同步參數 — 重新從 Resolume 讀取 Overlay 層、特效同 Dashboard 參數");
};

// 20 Hz motor loop — the controller does the clamping, the strobe cap and the takeover
// latch; this loop only feeds it the current audio context and ships the writes.
window.setInterval(() => {
  const now = performance.now();
  const energy = bands.low + bands.mid + bands.high;
  const writes = motorController.tick({
    nowMs: now,
    musicPresent: lastContent?.musicPresent ?? false,
    holdMode: masterMode === "HOLD",
    energy: Math.min(1, energy),
    buildupScore: detectorState?.buildupScore ?? 0,
    hiHatActive: lastContent?.hiHatActive ?? false,
    dropPulseAgeMs: lastDropPulseAt > -1e8 ? now - lastDropPulseAt : -1,
  });
  if (writes.length === 0) return;
  if (ws && ws.readyState === WebSocket.OPEN) {
    for (const w of writes) {
      ws.send(paramSetMsg(w.paramId, w.kind === "bypass" ? w.value >= 0.5 : w.value));
    }
  }
  lastMotorWritesForTest.push(...writes.map((w) => ({
    paramId: w.paramId, key: w.key, value: w.value, kind: w.kind,
  })));
  if (lastMotorWritesForTest.length > 200) lastMotorWritesForTest.splice(0, lastMotorWritesForTest.length - 200);
}, 50);

// Panel values refresh at ~7 Hz — enough to read, cheap enough to stay out of the way.
window.setInterval(() => {
  if (!motorPanelExpanded) return;
  refreshMotorValues();
}, 150);

// HUD loop (rAF)
let lastSampleT = performance.now();
function hudTick() {
  const now = performance.now();
  if (sampler) {
    updateBandMeters();
    const isSys = pipeline?.sourceKind === "system";
    if (sampler.isCalibrating()) {
      micStateEl.textContent = `${isSys ? "audio" : "mic"}: calibrating ambient noise floor (1.2s)…`;
    } else {
      const amb = sampler.ambient();
      const srcLabel = `${isSys ? "audio: RUNNING [系統原音]" : "mic: RUNNING"} · ${pipeline?.settings.label ?? ""}`;
      micStateEl.textContent = `${srcLabel} · ambient L${amb.low.toFixed(2)}/M${amb.mid.toFixed(2)}/H${amb.high.toFixed(2)}`;
    }
  }
  if (now - lastSampleT > 250) {
    lastSampleT = now;
    updateRendererInfo();
    const avg = perf.mainSampleCount ? perf.mainSampleSumMs / perf.mainSampleCount : 0;
    perfLineEl.textContent =
      `main-frame sample max ${perf.mainSampleMaxMs.toFixed(2)}ms · avg ${avg.toFixed(3)}ms (n=${perf.mainSampleCount})` +
      ` · worker compute max ${perf.workerComputeMaxMs.toFixed(2)}ms · longtasks ${perf.longTasks} (max ${perf.longTaskMaxMs.toFixed(0)}ms)`;
  }
  requestAnimationFrame(hudTick);
}
requestAnimationFrame(hudTick);

// ── Watchdog (M2, kept) ─────────────────────────────────────────────────────
const watchdog = new Watchdog({
  triggerEchoTimeoutMs: 2000,
  heartbeatMs: 30000,
  maxStrikes: 3,
  onRecover: (reason) => {
    logLine(`WATCHDOG strike: ${reason} → forcing reconnect+resubscribe`, true);
    setWatchdogBar(`strike — ${reason}`, true);
    forceReconnect();
  },
  onError: (reason) => {
    logLine(`WATCHDOG ERROR: ${reason}`, true);
    setWatchdogBar(`CHANNEL DEAD — ${reason} (recovery attempts continue)`, true);
    setStatus("bad", `CHANNEL DEAD — ${reason}. Auto-recovery continues.`);
  },
  onHeartbeat: () => {
    const col = composition?.columns?.[0];
    const pid = col?.connected?.id;
    if (ws && ws.readyState === WebSocket.OPEN && pid !== undefined) {
      ws.send(JSON.stringify({ action: "subscribe", parameter: paramByIdPath(pid) }));
    } else {
      watchdog.markLiveness("echo");
    }
  },
});

function forceReconnect() {
  if (!ws) return;
  closedByUs = false;
  try { ws.onclose = null; ws.onerror = null; ws.onmessage = null; ws.onopen = null; } catch { /* noop */ }
  try { ws.close(); } catch { /* noop */ }
  ws = null;
  composition = null;
  arenaRows = 3;
  arenaCols = 3;
  live.clear();
  paramIdToTarget.clear();
  resetSubscriptionState();
  externalDetector.reset();
  updateAttachBadge();
  buildGridDom();
  connect();
}

// ── Manifest (M2, kept) ─────────────────────────────────────────────────────
async function loadManifest(): Promise<Manifest | null> {
  try {
    const res = await fetch("/manifest.json", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return parseManifest(await res.json());
  } catch (e) {
    logLine(`manifest load/parse FAILED: ${(e as Error).message}`, true);
    setStatus("bad", `MANIFEST ERROR — ${(e as Error).message}`);
    return null;
  }
}

async function syncManifestToArena() {
  if (!manifest || !composition || syncInFlight) return;
  const ops = planSync(manifest, composition);
  if (ops.length === 0) { syncRounds = 0; logLine("manifest sync: Arena already matches (0 ops)"); updateAttachBadge(); return; }
  if (syncRounds >= SYNC_ROUNDS_MAX) {
    logLine(`manifest sync: giving up after ${SYNC_ROUNDS_MAX} rounds`, true);
    setStatus("bad", `MANIFEST SYNC FAILED — Arena did not converge after ${SYNC_ROUNDS_MAX} attempts.`);
    return;
  }
  syncRounds++;
  syncInFlight = true;
  updateAttachBadge();
  logLine(`manifest sync: ${ops.length} op(s) needed`);
  try {
    for (const op of ops) {
      if (op.kind === "open") {
        const res = await fetch(`${restBase()}/composition/layers/${op.layer}/clips/${op.column}/open`, {
          method: "POST", headers: { "Content-Type": "text/plain" }, body: op.source,
        });
        if (!res.ok) throw new Error(`open L${op.layer}C${op.column} → HTTP ${res.status}`);
        logLine(`sync: open L${op.layer}C${op.column} ← ${op.source}`);
      } else {
        const res = await fetch(`${restBase()}/composition/layers/${op.layer}/clips/${op.column}`, {
          method: "PUT", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: { value: op.name } }),
        });
        if (!res.ok) throw new Error(`rename L${op.layer}C${op.column} → HTTP ${res.status}`);
        logLine(`sync: rename L${op.layer}C${op.column} → "${op.name}"`);
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    logLine("manifest sync: ops done → reconnecting for fresh state");
    syncInFlight = false;
    updateAttachBadge();
    forceReconnect();
  } catch (e) {
    logLine(`manifest sync FAILED: ${(e as Error).message}`, true);
    syncInFlight = false;
    updateAttachBadge();
  }
}

// ── Dynamic M×N Grid DOM + Zero-Rebuild Live Updates ────────────────────────
function columnConnected(col: WsColumn): boolean {
  const pid = col.connected?.id;
  const v = (pid !== undefined && live.has(pid)) ? live.get(pid) : col.connected?.value;
  return connectedValue(v);
}

function clipConnected(layer: WsLayer, colIdx: number): boolean {
  const clip = (layer.clips ?? [])[colIdx];
  const pid = clip?.connected?.id;
  const v = (pid !== undefined && live.has(pid)) ? live.get(pid) : clip?.connected?.value;
  return connectedValue(v);
}

function slotShortLabel(slotIdx: number): string {
  const c = idxCell(slotIdx);
  return `L${c.row}·${MOTIONS[c.col - 1][0]}`;
}

function roleShortLabel(role: LayerRole): string {
  if (role === "exclusive") return "EXCL";
  if (role === "overlay") return "OVLY";
  return "IGN";
}

function mkHead(text: string): HTMLElement {
  const d = document.createElement("div");
  d.className = "head";
  d.textContent = text;
  d.title = text;
  return d;
}

function scheduleLiveGridUpdate(): void {
  if (liveRenderQueued) return;
  liveRenderQueued = true;
  requestAnimationFrame(() => {
    liveRenderQueued = false;
    updateGridLiveState();
  });
}

function updateGridLiveState(): void {
  if (!composition) {
    for (const el of clipCellEls.values()) {
      el.classList.remove("connected", "col-on");
    }
    return;
  }
  // Iterate the DOM maps, not 1..arenaCols — the sparse grid only renders the columns
  // that carry content, so most of a 256-column composition is simply not in the DOM.
  for (const [c, els] of colCellEls) {
    const col = composition.columns[c - 1];
    const colOn = !!col && columnConnected(col);
    for (const el of els) el.classList.toggle("col-on", colOn);
  }
  for (const [key, el] of clipCellEls) {
    const sep = key.indexOf(":");
    const r = Number(key.slice(0, sep));
    const c = Number(key.slice(sep + 1));
    const layer = composition.layers[r - 1];
    el.classList.toggle("connected", !!layer && clipConnected(layer, c - 1));
  }
}

/** Columns actually rendered in the grid (sparse by default, full on demand). */
function computeDisplayCols(): number[] {
  if (!showOnlyNonEmptyCols) {
    const all: number[] = [];
    for (let c = 1; c <= arenaCols; c++) all.push(c);
    return all;
  }
  if (activeColsCache.length > 0) return [...activeColsCache];
  const fallback: number[] = [];
  for (let c = 1; c <= Math.min(8, arenaCols); c++) fallback.push(c);
  return fallback;
}

function buildGridDom(): void {
  gridEl.replaceChildren();
  clipCellEls.clear();
  colCellEls.clear();
  displayCols = computeDisplayCols();
  gridEl.style.setProperty("--arena-cols", String(displayCols.length));

  // Sparse view: the deck may carry content in 18 of 256 columns — the grid shows the
  // content columns, the notice explains the empty case instead of a blank table.
  const deckEmpty = composition !== null && activeColsCache.length === 0;
  gridNoticeEl.hidden = !deckEmpty;
  if (deckEmpty) {
    gridNoticeEl.textContent = "此疊冇任何有片嘅列 — 撳「全疊」或關閉「只顯示有片列」睇全部 256 欄";
  }

  gridEl.appendChild(mkHead(`L${arenaRows}..1 × C${displayCols.length}`));
  for (const c of displayCols) {
    const col = composition?.columns?.[c - 1];
    const realName = col?.name?.value?.trim() ?? "";
    const label = realName || (c <= MOTIONS.length ? MOTIONS[c - 1] : `C${c}`);
    const head = mkHead("");
    head.classList.add("col-head");
    const title = document.createElement("span");
    title.className = "col-title";
    title.textContent = label;
    title.title = realName || label;
    const badge = document.createElement("span");
    badge.className = "col-badge";
    badge.textContent = `C${c}`;
    head.appendChild(title);
    head.appendChild(badge);
    gridEl.appendChild(head);
    colCellEls.set(c, []);
  }

  // Stack top-down (r = arenaRows down to 1, matching Resolume's layer visual order)
  for (let r = arenaRows; r >= 1; r--) {
    const layer = composition?.layers?.[r - 1];
    const rawLayerName = layer?.name?.value?.trim() ?? "";
    const layerName = rawLayerName
      ? formatLayerName(rawLayerName, r)
      : (r <= ENERGIES.length ? `${ENERGIES[r - 1]} (L${r})` : `L${r}`);
    const role = getLayerRole(mappingConfig, r);

    const rowHead = document.createElement("div");
    rowHead.className = "row-head";
    const nameSpan = document.createElement("span");
    nameSpan.className = "layer-name";
    nameSpan.textContent = layerName;
    nameSpan.title = `${layerName} (Layer ${r})`;
    const roleBtn = document.createElement("button");
    roleBtn.type = "button";
    roleBtn.className = `role-pill role-${role}`;
    roleBtn.textContent = roleShortLabel(role);
    roleBtn.title = `Layer ${r} role: ${role}（點擊切換 EXCL / OVLY / IGN）`;
    roleBtn.onclick = (e) => {
      e.stopPropagation();
      const nextRole = cycleLayerRole(getLayerRole(mappingConfig, r));
      mappingConfig = {
        ...mappingConfig,
        layerRoles: { ...mappingConfig.layerRoles, [r]: nextRole },
      };
      saveMappingToStorage(mappingConfig);
      logLine(`Layer ${r} role → ${nextRole}`);
      // Re-derive motor channels/pool against the new role set instead of a bare repaint.
      if (composition !== null) applyComposition(composition);
      else buildGridDom();
    };
    rowHead.appendChild(nameSpan);
    rowHead.appendChild(roleBtn);
    gridEl.appendChild(rowHead);

    for (const c of displayCols) {
      const phys: PhysicalClipRef = { layer: r, col: c };
      const mClip = manifestClipAt(manifest, r, c);
      const clip = layer?.clips?.[c - 1];
      const arenaName = clip?.name?.value?.trim() ?? "";
      const nonEmpty = isClipNonEmpty(clip);
      const nameMismatch = mClip && arenaName && arenaName !== mClip.name;

      const explicitSlots = slotsForPhysical(mappingConfig, phys);
      const isSelectedTarget = bindMode && explicitSlots.includes(selectedBindSlot);

      const cellEl = document.createElement("div");
      cellEl.className = "cell" + (isSelectedTarget ? " bind-target" : "") + (nonEmpty ? "" : " empty");
      cellEl.dataset.layer = String(r);
      cellEl.dataset.col = String(c);

      // Real Arena content wins over the manifest — the operator needs to see what is
      // actually loaded, not what was planned.
      const primaryName = arenaName || (nonEmpty ? `L${r}C${c}` : "空");
      const subName = `L${r}C${c}`;

      const nameEl = document.createElement("span");
      nameEl.className = "cell-name";
      nameEl.textContent = primaryName;
      const dimEl = document.createElement("span");
      dimEl.className = "dim";
      dimEl.textContent = subName;
      cellEl.appendChild(nameEl);
      cellEl.appendChild(dimEl);

      const badgesWrap = document.createElement("div");
      badgesWrap.className = "slot-badges";
      if (explicitSlots.length > 0) {
        for (const s of explicitSlots) {
          const b = document.createElement("span");
          b.className = "slot-badge";
          b.textContent = slotShortLabel(s);
          badgesWrap.appendChild(b);
        }
      } else {
        const implicit = physicalToSemantic(phys, mappingConfig);
        if (implicit) {
          const b = document.createElement("span");
          b.className = "slot-badge implicit";
          b.textContent = `~${slotShortLabel(cellIdx(implicit.cell))}`;
          badgesWrap.appendChild(b);
        }
      }
      if (badgesWrap.childElementCount > 0) cellEl.appendChild(badgesWrap);

      cellEl.title = mClip
        ? `L${r}×C${c} · ${mClip.source}${nameMismatch ? ` ⚠ manifest「${mClip.name}」唔同` : ""}`
        : `L${r}×C${c} (${arenaName || "空"})`;

      cellEl.onclick = () => {
        if (bindMode) {
          mappingConfig = toggleSlotBinding(mappingConfig, selectedBindSlot, phys);
          saveMappingToStorage(mappingConfig);
          logLine(`綁定 ${slotShortLabel(selectedBindSlot)} ↔ L${r}C${c}`);
          buildGridDom();
          return;
        }
        overridePhysicalCell(phys);
      };

      clipCellEls.set(`${r}:${c}`, cellEl);
      colCellEls.get(c)!.push(cellEl);
      gridEl.appendChild(cellEl);
    }
  }

  updateGridLiveState();
}

function triggerColumn(colId: number, n: number, source: "manual" | "auto" | "override" = "manual") {
  externalDetector.markSelfFiredColumn(n, performance.now());
  if (!ws || ws.readyState !== WebSocket.OPEN) { logLine(`cannot trigger col ${n} (${source}): socket not open`, true); return; }
  ws.send(JSON.stringify({ action: "trigger", parameter: columnConnectPath(colId) }));
  sendDiagEvent({
    kind: "arena-exec", wall: Date.now(), tMs: +songNow().toFixed(1),
    physical: { layer: 0, col: n }, source, stage: "fired",
  });
  logLine(`TRIGGER column ${n} (${source})`);
  watchdog.expectEcho();
}

/**
 * M4.9 unified composition apply — the single entry point for every source of Arena state
 * (WS `isComposition`, REST refresh after a deck switch, and the offline mock helpers).
 * Keeps the sparse 6×256 subscription set, the motor channel discovery and the deck pool
 * in sync with whatever composition is current.
 */
function applyComposition(comp: WsComposition): void {
  composition = comp;
  arenaRows = comp.layers.length || 3;
  arenaCols = comp.columns.length || 3;
  mappingConfig = ensureLayerRoles(mappingConfig, arenaRows);
  saveMappingToStorage(mappingConfig);

  const discovered = discoverMotorParams(comp, mappingConfig);
  motorController.setChannels(discovered);
  motorController.applyPrefs(loadMotorPrefs());

  // Only the primary param id goes into the plan — subscribing a bypass id too would let
  // our own bypass echo steal the channel back from the motor.
  const motorIds = discovered.map((ch) => ({ id: ch.id, key: ch.key }));
  const plan = collectSubscriptionPlan(comp, mappingConfig, motorIds);
  activeColsCache = [...plan.activeCols];

  paramIdToTarget.clear();
  for (const [id, target] of plan.targets) paramIdToTarget.set(id, target);

  const diff = diffSubscriptions(subscribedIds, plan.ids);
  if (ws && ws.readyState === WebSocket.OPEN) {
    for (const id of diff.toUnsubscribe) ws.send(paramUnsubscribeMsg(id));
    for (const id of diff.toSubscribe) ws.send(paramSubscribeMsg(id));
  }
  for (const id of diff.toUnsubscribe) {
    subscribedIds.delete(id);
    live.delete(id);
  }
  for (const id of diff.toSubscribe) subscribedIds.add(id);
  externalDetector.pruneExcept(subscribedIds);

  // Hydrate the newly subscribed connection states so the first external rising edge is
  // detected against the real Arena state instead of an assumed "Empty".
  for (const id of diff.toSubscribe) {
    const target = plan.targets.get(id);
    if (target?.kind === "clip") {
      const clip = comp.layers[target.layer - 1]?.clips?.[target.col - 1];
      externalDetector.hydrate(id, connectedValue(clip?.connected?.value));
    } else if (target?.kind === "column") {
      const col = comp.columns[target.col - 1];
      externalDetector.hydrate(id, connectedValue(col?.connected?.value));
    }
  }

  const activeDeck = activeDeckOf(comp);
  columnDeckPool.setDeck(
    activeDeck?.id ?? null,
    plan.activeCols,
    activeDeck ? deckRanges[String(activeDeck.id)] : undefined,
  );
  // Pre-fill the shuffle bag so an external launch can actually evict its column from
  // the cycle (notePlayed) instead of landing on an empty bag.
  if (columnDeckPool.bag.length === 0) columnDeckPool.setRange(columnDeckPool.range);

  renderDeckBar();
  renderMotorPanel();
  updateAttachBadge();
  buildGridDom();
}

/**
 * M4.9 deck bar — one pill per Arena deck, the column-range filter and the pool size.
 * The pool counter is the operator's answer to "how many columns will actually rotate".
 */
function renderDeckBar(): void {
  const decks = composition?.decks ?? [];
  const activeId = composition ? activeDeckOf(composition)?.id ?? null : null;
  deckPillsEl.replaceChildren();
  if (decks.length === 0) {
    const span = document.createElement("span");
    span.className = "deck-label";
    span.textContent = "未有疊資料";
    deckPillsEl.appendChild(span);
  } else {
    decks.forEach((d, i) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "deck-pill" + (d.id === activeId ? " active" : "");
      btn.textContent = d.name?.value?.trim() || `Deck ${i + 1}`;
      btn.title = `切去疊 ${i + 1}：${d.name?.value ?? ""}`;
      btn.onclick = () => { selectDeck(d.id); };
      deckPillsEl.appendChild(btn);
    });
  }

  const st = columnDeckPool.getState();
  deckPoolInfoEl.textContent = `輪播池 ${st.activeCount}/${columnDeckPool.activeCols.length} 列`;

  const range = columnDeckPool.range;
  rangeMinEl.value = range.minCol === null ? "" : String(range.minCol);
  rangeMaxEl.value = range.maxCol === null ? "" : String(range.maxCol);

  btnSparseGrid.textContent = showOnlyNonEmptyCols
    ? `只顯示有片列 (${activeColsCache.length}/${arenaCols})`
    : `顯示全部分頁 (${arenaCols})`;
  btnSparseGrid.classList.toggle("active", showOnlyNonEmptyCols);
}

/** Switch decks in Arena, then pull the new composition so the pool follows. */
function selectDeck(deckId: number): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ action: "trigger", parameter: deckSelectPath(deckId) }));
    logLine(`切疊 → deck ${deckId}`);
    void refreshCompositionFromRest(250);
  } else {
    logLine(`切疊失敗：socket 未開（deck ${deckId}）`, true);
  }
}

const MOTOR_KIND_CHIP: Record<string, string> = {
  "layer-fader": "FADER",
  "effect-opacity": "FX",
  "dashboard": "LINK",
};

const MOTOR_ENVELOPES: { value: MotorEnvelopeKind; label: string }[] = [
  { value: "off", label: "關" },
  { value: "energy", label: "能量" },
  { value: "buildup", label: "疊起" },
  { value: "drop-punch", label: "重拍" },
  { value: "hihat", label: "碎拍" },
];

let motorRowsSignature = "";

/**
 * M4.9 motor panel — one row per motorisable Arena parameter. Every write is gated by
 * the global ARM switch, the per-row enable and the safe range, so the panel is inert
 * until the operator opts in.
 */
function renderMotorPanel(): void {
  const channels = motorController.getChannels();
  const armed = motorController.isArmed();
  btnMotorArm.textContent = armed ? "Motor: ON" : "Motor: 關";
  btnMotorArm.classList.toggle("armed", armed);
  btnMotorArm.setAttribute("aria-pressed", armed ? "true" : "false");
  btnMotorToggle.textContent = motorPanelExpanded ? "收起" : "展開";
  btnMotorToggle.setAttribute("aria-expanded", motorPanelExpanded ? "true" : "false");
  motorListEl.classList.toggle("collapsed", !motorPanelExpanded);

  const enabledCount = channels.filter((c) => c.enabled).length;
  motorSummaryEl.textContent = channels.length === 0
    ? "預設待命 · 未偵測到可推嘅參數"
    : `已偵測 ${channels.length} 條 · 啟用 ${enabledCount} 條 · ${armed ? "已解鎖" : "待命（未解鎖）"}`;

  const signature = channels.map((c) => c.key).join("|");
  if (signature !== motorRowsSignature) {
    motorRowsSignature = signature;
    motorRowEls.clear();
    motorListEl.replaceChildren();
    for (const ch of channels) {
      motorListEl.appendChild(buildMotorRow(ch));
    }
  }
  refreshMotorValues();
}

function buildMotorRow(ch: MotorChannel): HTMLElement {
  const row = document.createElement("div");
  row.className = "motor-row";

  const enable = document.createElement("input");
  enable.type = "checkbox";
  enable.checked = ch.enabled;
  enable.title = "啟用呢條參數";
  enable.onchange = () => {
    motorController.updateChannel(ch.key, { enabled: enable.checked });
    saveMotorPrefs();
    renderMotorPanel();
  };
  row.appendChild(enable);

  const name = document.createElement("span");
  name.className = "m-name";
  name.textContent = ch.label;
  name.title = `${ch.label} (${ch.key})`;
  row.appendChild(name);

  const chip = document.createElement("span");
  chip.className = "m-chip" + (ch.kind === "effect-opacity" ? " fx" : ch.kind === "dashboard" ? " link" : "");
  chip.textContent = MOTOR_KIND_CHIP[ch.kind] ?? "PARAM";
  row.appendChild(chip);

  if (ch.isStrobe) {
    const strobe = document.createElement("span");
    strobe.className = "m-chip strobe";
    strobe.textContent = "400ms上限";
    row.appendChild(strobe);
  }

  const env = document.createElement("select");
  for (const opt of MOTOR_ENVELOPES) {
    const o = document.createElement("option");
    o.value = opt.value;
    o.textContent = opt.label;
    env.appendChild(o);
  }
  env.value = ch.envelope;
  env.title = "包絡：驅動呢條參數嘅音樂特徵";
  env.onchange = () => {
    motorController.updateChannel(ch.key, { envelope: env.value as MotorEnvelopeKind });
    saveMotorPrefs();
  };
  row.appendChild(env);

  const range = document.createElement("input");
  range.type = "range";
  range.min = "0";
  range.max = "1";
  range.step = "0.01";
  range.value = String(ch.safeMax);
  range.title = "Safe Max — 呢條參數最多推到幾高";
  range.oninput = () => {
    const v = Number(range.value);
    motorController.updateChannel(ch.key, { safeMax: v });
    saveMotorPrefs();
    refreshMotorValues();
  };
  row.appendChild(range);

  const val = document.createElement("span");
  val.className = "m-val";
  val.textContent = `${Math.round(ch.safeMax * 100)}%`;
  row.appendChild(val);

  const barWrap = document.createElement("span");
  barWrap.className = "m-bar";
  const bar = document.createElement("i");
  barWrap.appendChild(bar);
  row.appendChild(barWrap);

  const takeover = document.createElement("button");
  takeover.type = "button";
  takeover.className = "m-take";
  takeover.textContent = "手控讓位";
  takeover.title = "人手郁咗呢條參數 — 撳呢粒就還畀自動";
  takeover.hidden = true;
  takeover.onclick = () => {
    motorController.rearmChannel(ch.key);
    refreshMotorValues();
    logLine(`motor ${ch.label} — 手控讓位`);
  };
  row.appendChild(takeover);

  motorRowEls.set(ch.key, { row, bar, val, takeover });
  return row;
}

/** Live values only — no DOM rebuild, so the panel never fights the 20 Hz loop. */
function refreshMotorValues(): void {
  const now = performance.now();
  for (const ch of motorController.getChannels()) {
    const els = motorRowEls.get(ch.key);
    if (!els) continue;
    const span = Math.max(0.0001, ch.safeMax - ch.safeMin);
    const pct = Math.max(0, Math.min(100, ((ch.currentVal - ch.safeMin) / span) * 100));
    els.bar.style.width = `${pct.toFixed(0)}%`;
    els.val.textContent = `${Math.round(ch.safeMax * 100)}%`;
    const takenOver = ch.overriddenUntil > now;
    els.takeover.hidden = !takenOver;
    els.row.classList.toggle("taken-over", takenOver);
  }
}

/** Fetch the live composition over REST and re-apply it (deck switch / manual sync). */
async function refreshCompositionFromRest(delayMs = 0): Promise<void> {
  if (delayMs > 0) {
    if (deckRefreshTimer !== null) window.clearTimeout(deckRefreshTimer);
    deckRefreshTimer = window.setTimeout(() => {
      deckRefreshTimer = null;
      void refreshCompositionFromRest(0);
    }, delayMs);
    return;
  }
  if (deckRefreshInFlight) return;
  deckRefreshInFlight = true;
  try {
    const res = await fetch(`${restBase()}/composition`, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j: unknown = await res.json();
    if (!isComposition(j)) throw new Error("payload is not a composition");
    applyComposition(j);
    logLine("composition refreshed from REST");
  } catch (err) {
    logLine(`composition refresh FAILED: ${(err as Error).message}`, true);
    if (!mockMode && ws !== null) {
      logLine("REST 同步失敗，改用 Arena WS 重連讀取最新參數…");
      forceReconnect();
    } else {
      motorSummaryEl.textContent = "同步失敗 — 未連上 Arena 或本機伺服器";
    }
  } finally {
    deckRefreshInFlight = false;
  }
}

/** Cancel any pending deck refresh and drop the sparse subscription bookkeeping. */
function resetSubscriptionState(): void {
  subscribedIds.clear();
  activeColsCache = [];
  columnDeckPool.setDeck(null, [], undefined);
  if (deckRefreshTimer !== null) {
    window.clearTimeout(deckRefreshTimer);
    deckRefreshTimer = null;
  }
  deckRefreshInFlight = false;
}

/**
 * M4.9 soft grace: an external human launch in Arena yields to the operator for 10s
 * WITHOUT locking the master into OVERRIDE. A whole-column click pushes one column
 * update plus one update per clip in that column, so the burst is collapsed into a
 * single grace window, a single log line and a single capture pair.
 */
function noteExternalLaunch(kind: "clip" | "column", layer: number, col: number): void {
  const nowSong = songNow();
  const sameBurst = nowSong - lastGraceSetAtMs < SOFT_GRACE_BURST_MS;
  if (!sameBurst) {
    lastGraceSetAtMs = nowSong;
    softGraceUntilMs = nowSong + SOFT_GRACE_MS;
    postWorker({ type: "softGrace", untilMs: softGraceUntilMs });
  }
  columnDeckPool.notePlayed(col);

  if (kind === "clip") {
    if (!sameBurst) logLine(`偵測到 Arena 外部換片 L${layer}C${col} · AUTO 暫避 ${SOFT_GRACE_MS / 1000}s`);
    if (isRecording && !sameBurst) {
      const mapped = physicalToSemantic({ layer, col }, mappingConfig);
      postWorker({
        type: "captureExternal",
        physical: { layer, col },
        semanticCell: mapped?.cell ?? null,
        tMs: nowSong,
        wall: Date.now(),
      });
    }
    return;
  }

  if (!sameBurst) {
    tickerEl.className = "hold";
    tickerEl.textContent = `人手操作 C${col} · 暫避 10s 後自動接返`;
    logLine(`人手操作 C${col} · 暫避 10s 後自動接返（唔會鎖入 OVERRIDE）`);
  }
}

function handleParamMessage(m: WsParamMsg): { external: boolean; risingEdge: boolean } {
  live.set(m.id, m.value);
  if (m.type === "parameter_update") { watchdog.markLiveness("push"); }
  else { watchdog.markLiveness("echo"); }

  let detectResult = { external: false, risingEdge: false };
  const target = paramIdToTarget.get(m.id);
  if (m.type === "parameter_subscribed") {
    externalDetector.hydrate(m.id, connectedValue(m.value));
  } else if (m.type === "parameter_update") {
    if (target && target.kind === "clip") {
      detectResult = externalDetector.onClipParamUpdate(
        m.id, target.layer, target.col, connectedValue(m.value), performance.now(),
      );
      if (detectResult.external) noteExternalLaunch("clip", target.layer, target.col);
    } else if (target && target.kind === "column") {
      detectResult = externalDetector.onColumnParamUpdate(
        m.id, target.col, connectedValue(m.value), performance.now(),
      );
      if (detectResult.external) noteExternalLaunch("column", 0, target.col);
    } else if (target && target.kind === "deck") {
      if (m.value === true || (typeof m.value === "number" && m.value > 0)) {
        // The deck switched in Arena — pull the fresh composition so the pool, the
        // subscriptions and the grid follow the new deck.
        void refreshCompositionFromRest(180);
      }
    } else if (target && target.kind === "motor") {
      if (typeof m.value === "number") {
        const tookOver = motorController.onExternalParamUpdate(m.id, m.value, performance.now());
        if (tookOver) refreshMotorValues();
      }
    }
  }

  scheduleLiveGridUpdate();
  return detectResult;
}

// ── WS lifecycle (M2, kept + Safe Attach) ───────────────────────────────────
function connect() {
  if (mockMode) return;
  setStatus("wait", retryCount === 0 ? "connecting…" : `reconnecting (attempt ${retryCount + 1})…`);
  watchdog.stop();
  ws = new WebSocket(wsUrl());

  ws.onopen = () => {
    retryCount = 0;
    logLine(`WS open ${wsUrl()}`);
    setStatus("wait", "CONNECTED — waiting for composition state…");
  };

  ws.onmessage = (e) => {
    let m: unknown;
    try { m = JSON.parse(e.data as string); } catch { return; }
    if (isParamMsg(m)) {
      handleParamMessage(m);
      return;
    }
    if (isComposition(m)) {
      mockMode = false;
      watchdog.markLiveness("state");
      logLine(`STATE: comp="${m.name?.value ?? "?"}" layers=${m.layers.length} columns=${m.columns.length}`);
      // A fresh composition supersedes any pending REST refresh — no double apply.
      if (deckRefreshTimer !== null) {
        window.clearTimeout(deckRefreshTimer);
        deckRefreshTimer = null;
      }
      applyComposition(m);
      watchdog.start();
      setWatchdogBar(`armed (echo 2s / heartbeat 30s / strikes ${watchdog.getState().strikes})`);
      setStatus("ok", `CONNECTED — comp "${m.name?.value}" ${m.layers.length}L×${m.columns.length}C`);
      return;
    }
  };

  ws.onerror = () => logLine(`WS error — Arena running with webserver enabled on ${HOST}:${wsPort}?`, true);

  ws.onclose = (e) => {
    logLine(`WS close code=${e.code} reason="${e.reason}"`);
    watchdog.stop();
    if (mockMode) {
      logLine("MOCK 模式 — 保留 mock 狀態，唔會被 socket 關閉清走");
      return;
    }
    composition = null;
    arenaRows = 3;
    arenaCols = 3;
    live.clear();
    paramIdToTarget.clear();
    resetSubscriptionState();
    externalDetector.reset();
    updateAttachBadge();
    buildGridDom();
    if (closedByUs) return;
    setStatus("bad", `CONNECTION FAILED — Arena webserver not reachable at ${wsUrl()}. Auto-retrying…`);
    setWatchdogBar("stopped (socket closed)", true);
    retryCount++;
    setTimeout(connect, Math.min(30_000, 1000 * 2 ** Math.min(retryCount, 5)));
  };
}

// ── Test helpers for deterministic QC without Arena ─────────────────────────
function setMockCompositionForTest(rows: number, cols: number): { rows: number; cols: number; paramCount: number } {
  const safeRows = Math.max(1, Math.floor(rows));
  const safeCols = Math.max(1, Math.floor(cols));
  const columns: WsColumn[] = [];
  for (let c = 1; c <= safeCols; c++) {
    columns.push({
      id: 1000 + c,
      name: { value: c <= MOTIONS.length ? MOTIONS[c - 1] : `Col ${c}` },
      connected: { id: 2000 + c, value: "Disconnected" },
    });
  }
  const layers: WsLayer[] = [];
  for (let r = 1; r <= safeRows; r++) {
    const clips = [];
    for (let c = 1; c <= safeCols; c++) {
      clips.push({
        id: 10000 + r * 100 + c,
        name: { value: `Mock L${r}C${c}` },
        connected: { id: 20000 + r * 100 + c, value: "Disconnected" },
      });
    }
    layers.push({
      id: 3000 + r,
      name: { value: r <= ENERGIES.length ? ENERGIES[r - 1] : `Layer ${r}` },
      clips,
    });
  }
  const mockComp: WsComposition = {
    name: { value: `Mock ${safeRows}×${safeCols}` },
    layers,
    columns,
  };
  live.clear();
  externalDetector.reset();
  enterMockMode();
  applyComposition(mockComp);
  setStatus("ok", `MOCK — comp "${mockComp.name?.value}" ${safeRows}L×${safeCols}C`);
  return { rows: arenaRows, cols: arenaCols, paramCount: paramIdToTarget.size };
}

function simulateExternalLaunch(layer: number, col: number): { ok: boolean; external?: boolean; risingEdge?: boolean; id?: number; reason?: string } {
  const clip = composition?.layers?.[layer - 1]?.clips?.[col - 1];
  const pid = clip?.connected?.id;
  if (pid === undefined) return { ok: false, reason: "no-clip-param" };
  const res = handleParamMessage({ type: "parameter_update", id: pid, value: "Connected" });
  return { ok: true, id: pid, ...res };
}

let mockMode = false;

/**
 * Offline mock mode: the operator (or a QC script) drives a synthetic composition.
 * The Arena socket must not wipe it on reconnect, so the socket is closed for good
 * until a real composition arrives.
 */
function enterMockMode(): void {
  mockMode = true;
  closedByUs = true;
  try { ws?.close(); } catch { /* noop */ }
  ws = null;
  setWatchdogBar("MOCK 模式 — 冇 Arena 連線");
}

// ── M4.9 test hooks: 6-layer × 256-column multi-deck mock ───────────────────
const MOCK_CONTENT_COLS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 24, 35, 64, 96, 128, 150, 180, 220];
const MOCK_ROWS = 6;
const MOCK_COLS = 256;
const MOCK_LAYER_NAMES = [
  "第659期 (1)",
  "第659期 (1)",
  "第659期 (1)",
  "Mirror/VideoWall",
  "Bakari_DJ_intro_edit_no_voice.mp3",
  "Lines",
];
const MOCK_DECK_NAMES = ["第659期", "Metaballs"];

let mockDeckIndex = 0;

function buildMock6x256(selectedDeck: number): WsComposition {
  const layers: WsLayer[] = [];
  for (let r = 1; r <= MOCK_ROWS; r++) {
    const clips: WsClip[] = [];
    for (let c = 1; c <= MOCK_COLS; c++) {
      const clipId = 100_000 + r * 1000 + c;
      const pid = 200_000 + r * 1000 + c;
      if (r === 5 && c === 1) {
        // Audio-only overlay bed — the motor must refuse to touch this layer.
        clips.push({
          id: clipId,
          name: { value: MOCK_LAYER_NAMES[4] },
          connected: { id: pid, value: "Connected" },
          audio: {},
        });
        continue;
      }
      if (r === 5) {
        // The rest of L5 stays empty so isAudioOnlyLayer() holds for the whole layer.
        clips.push({ id: clipId, connected: { id: pid, value: "Empty" } });
        continue;
      }
      if (MOCK_CONTENT_COLS.includes(c)) {
        clips.push({
          id: clipId,
          name: { value: selectedDeck === 1 ? "Metaballs" : MOCK_LAYER_NAMES[r - 1] },
          connected: { id: pid, value: "Connected" },
        });
        continue;
      }
      clips.push({ id: clipId, connected: { id: pid, value: "Empty" } });
    }
    layers.push({
      id: 3000 + r,
      name: { value: MOCK_LAYER_NAMES[r - 1] },
      clips,
      master: { id: 4000 + r, value: 1 },
      video: {
        opacity: { id: 4100 + r, value: 1 },
        ...(r === 2 ? {
          effects: [{
            id: 590,
            name: "Strobe",
            display_name: "Strobe",
            bypassed: { id: 5902, value: false },
            params: { Opacity: { id: 5901, value: 1, min: 0, max: 1 } },
          }],
        } : {}),
      },
      ...(r === 2 ? {
        dashboard: {
          "Link 1": { id: 6901, value: 0.5, min: 0, max: 1, view: { alternative_name: "Frequency" } },
          "Link 2": { id: 6902, value: 0, min: 0, max: 1 },
        },
      } : {}),
    });
  }

  const columns: WsColumn[] = [];
  for (let c = 1; c <= MOCK_COLS; c++) {
    const content = MOCK_CONTENT_COLS.includes(c);
    columns.push({
      id: 1000 + c,
      name: { value: content ? `列 ${c}` : `Col ${c}` },
      connected: { id: 2000 + c, value: content ? "Disconnected" : "Empty" },
    });
  }

  const decks: WsDeck[] = MOCK_DECK_NAMES.map((name, i) => ({
    id: 71 + i,
    name: { value: name },
    selected: { id: 9001 + i, value: i === selectedDeck },
  }));

  return {
    name: { value: `${MOCK_DECK_NAMES[selectedDeck]} 6×256` },
    layers,
    columns,
    decks,
    video: {
      effects: [
        { id: 501, name: "Transform", display_name: "Transform", params: { opacity: { id: 5011, value: 1, min: 0, max: 1 } } },
        { id: 502, name: "RadialBlur", display_name: "Radial Blur", params: { opacity: { id: 5021, value: 0.8, min: 0, max: 1 } }, bypassed: { id: 5022, value: 0 } },
        { id: 503, name: "Strobe", display_name: "Strobe", params: { opacity: { id: 5031, value: 0.5, min: 0, max: 1 } }, bypassed: { id: 5032, value: 0 } },
        { id: 504, name: "Delay RGB", display_name: "Delay RGB", params: { opacity: { id: 5041, value: 0.4, min: 0, max: 1 } } },
        { id: 505, name: "Hue Rotate", display_name: "Hue Rotate", params: { opacity: { id: 5051, value: 0.6, min: 0, max: 1 } } },
      ],
    },
    dashboard: {
      "link 1": { id: 6001, value: 0.5, min: 0, max: 1 },
      "link 2": { id: 6002, value: 0.3, min: 0, max: 1 },
    },
  };
}

function setMock6x256ForTest(): {
  rows: number; cols: number; activeCols: number; pool: number; decks: number; motorChannels: number;
} {
  mockDeckIndex = 0;
  live.clear();
  externalDetector.reset();
  enterMockMode();
  applyComposition(buildMock6x256(0));
  setStatus("ok", `MOCK 6×256 — ${MOCK_DECK_NAMES[0]}`);
  return {
    rows: arenaRows,
    cols: arenaCols,
    activeCols: activeColsCache.length,
    pool: columnDeckPool.getState().activeCount,
    decks: composition?.decks?.length ?? 0,
    motorChannels: motorController.getChannels().length,
  };
}

function switchMockDeck(deckIndex: number): { deckIndex: number; deckName: string; activeCols: number } {
  mockDeckIndex = deckIndex === 1 ? 1 : 0;
  applyComposition(buildMock6x256(mockDeckIndex));
  logLine(`MOCK 切疊 → ${MOCK_DECK_NAMES[mockDeckIndex]}`);
  return {
    deckIndex: mockDeckIndex,
    deckName: MOCK_DECK_NAMES[mockDeckIndex],
    activeCols: activeColsCache.length,
  };
}

function simulateColumnExternalLaunch(col: number): {
  ok: boolean; external?: boolean; risingEdge?: boolean; reason?: string;
} {
  const target = composition?.columns?.[col - 1];
  const pid = target?.connected?.id;
  if (pid === undefined) return { ok: false, reason: "no-column-param" };
  const res = handleParamMessage({ type: "parameter_update", id: pid, value: "Connected" });
  return { ok: true, ...res };
}

function simulateMotorExternalMove(paramId: number, val: number): { ok: boolean; takeover: boolean } {
  const tookOver = motorController.onExternalParamUpdate(paramId, val, performance.now());
  refreshMotorValues();
  return { ok: true, takeover: tookOver };
}

function simulateClipping(on: boolean): { clipping: boolean } {
  clipWarnOverride = on;
  if (lastContent) {
    lastContent = { ...lastContent, lowClipping: on, clipFrac: on ? 0.42 : lastContent.clipFrac };
  }
  renderC1Strip();
  return { clipping: clipWarnOverride };
}

function m49GetState(): Record<string, unknown> {
  return {
    triggerMode,
    pace,
    masterMode,
    sparseGrid: showOnlyNonEmptyCols,
    displayCols: [...displayCols],
    activeCols: [...activeColsCache],
    deckPool: columnDeckPool.getState(),
    deckRanges: JSON.parse(JSON.stringify(deckRanges)) as Record<string, DeckRange>,
    motor: {
      armed: motorController.isArmed(),
      channels: motorController.getChannels().map((c) => ({
        key: c.key, label: c.label, kind: c.kind, enabled: c.enabled,
        envelope: c.envelope, safeMax: c.safeMax, currentVal: c.currentVal,
        isStrobe: c.isStrobe, overridden: c.overriddenUntil > performance.now(),
      })),
      writes: lastMotorWritesForTest.slice(-40),
    },
    lastPhysicalCol,
    softGraceUntilMs,
    clipping: clipWarnOverride ?? (lastContent?.lowClipping ?? false),
    subscribedIds: [...subscribedIds],
    clipFrac: lastContent?.clipFrac ?? 0,
  };
}

// ── Boot ────────────────────────────────────────────────────────────────────
async function boot() {
  // The worker starts with its own defaults; the main frame owns the operator's
  // persisted choices, so push them before the first sample arrives.
  postWorker({ type: "setTriggerMode", mode: triggerMode });
  postWorker({ type: "setPace", pace });
  saveTriggerMode();
  savePace();
  renderMaster();
  if (import.meta.env.DEV) {
    void initDevDiag();
  } else {
    diagStatusEl.textContent = "Dev 監控：關閉（正式版）";
  }
  manifest = await loadManifest();
  if (manifest && !PORT_OVERRIDE && manifest.arenaPort) wsPort = String(manifest.arenaPort);
  updateAttachBadge();
  buildGridDom();
  connect();
}

(window as unknown as Record<string, unknown>).__flyvj = {
  boot, triggerColumn, forceReconnect, lastPhysicalBySlot,
  simulateDrop: () => { closedByUs = false; watchdog.stop(); try { ws?.close(); } catch { /* noop */ } },
  getState: () => ({ composition: !!composition, manifest, live: [...live], watchdog: watchdog.getState() }),
  close: () => { closedByUs = true; watchdog.stop(); ws?.close(); },
  diag: {
    isEnabled: () => diagEnabled,
    startAudioDiag,
    stopAudioDiag,
    getState: () => ({
      diagEnabled,
      recording: diagAudioRec?.state === "recording",
      samples: diagAudioBands.length,
      lastUpload: diagLastUpload,
    }),
  },
  m3: {
    startAudio, stopAudio,
    getBands: () => ({ ...bands }),
    getAmbient: () => (sampler ? sampler.ambient() : null),
    isCalibrating: () => (sampler ? sampler.isCalibrating() : null),
    getRawBands: () => {
      if (!pipeline) return null;
      const buf = new Uint8Array(pipeline.analyser.frequencyBinCount);
      pipeline.analyser.getByteFrequencyData(buf as Uint8Array<ArrayBuffer>);
      return bandEnergiesRaw(buf, pipeline.context.sampleRate, FFT_SIZE);
    },
    micSettings: () => (pipeline ? pipeline.settings : null),
    rendererState: () => viewport.getState(),
    canvasBacking: () => ({ w: canvasEl.width, h: canvasEl.height }),
    setBandsForTest: (b: { low: number; mid: number; high: number }) => { bands = b; viewport.setBands(b); updateBandMeters(); },
    disposeViewport: () => viewport.dispose(),
    loseContextForTest: () => {
      const gl = canvasEl.getContext("webgl2") ?? canvasEl.getContext("webgl");
      const ext = gl?.getExtension("WEBGL_lose_context");
      if (!ext) return "NO_EXT";
      ext.loseContext();
      setTimeout(() => ext.restoreContext(), 800);
      return "LOST";
    },
  },
  m4: {
    getAnchor: () => startWallAnchor,
    getJournal: () => decisionJournal.map((j) => ({ ...j })),
    getDecision: () => ({ decision: lastDecision, state: detectorState, mode: masterMode }),
    override: (column: number) => userOverride(column),
    overrideCell: (cell: GridCell) => userOverrideCell(cell),
    handBack: () => { btnAuto.click(); return masterMode; },
    hold: () => { btnHold.click(); return masterMode; },
    getMode: () => masterMode,
    getTriggerMode: () => triggerMode,
    setTriggerMode: (_mode: TriggerMode) => { btnTMode.click(); return triggerMode; },
    getLearnCount: () => learnCount,
    recalibrate: () => { recalBtn.click(); return sampler ? sampler.isCalibrating() : null; },
    getPerf: () => ({ ...perf }),
    getDropPulse: () => viewport.getDropPulse(),
    feedBands: (tMs: number, b: { low: number; mid: number; high: number }) => {
      postWorker({ type: "sample", tMs, bands: b });
    },
    resetDetector: () => { postWorker({ type: "reset" }); decisionJournal.length = 0; },
    wsOpen: () => ws !== null && ws.readyState === WebSocket.OPEN,
    startBandLog: () => { bandLog = []; return "recording"; },
    stopBandLog: () => { const out = bandLog; bandLog = null; return out; },
    bandLogLen: () => (bandLog ? bandLog.length : -1),
    getHumanDemoLog: () => humanDemoLog.map((h) => ({ ...h })),
    exportBrain: () => { btnExportBrain.click(); return { learnCount, demos: humanDemoLog.length }; },
    resetBrain: () => { performResetBrain(); return "reset-sent"; },
    getBrainStorage: () => localStorage.getItem(BRAIN_STORAGE_KEY)?.length ?? 0,
  },
  c1: {
    status: () => yamnetStatus,
    error: () => yamnetError,
    lastSemantic: () => lastSemantic,
    lastContent: () => lastContent,
  },
  m46: {
    startRec: startCaptureRec,
    stopRec: stopCaptureRec,
    train: trainCapture,
    rollback: rollbackCapture,
    clearRec: clearCapture,
    getCaptureState: () => ({
      recording: isRecording,
      total: captureTotal,
      trainableCount: captureTrainableCount,
      unmappedCount: captureUnmappedCount,
      trainedCount: captureTrainedCount,
      canRollback: captureCanRollback,
      session: captureSessionCache.map((p) => ({ ...p })),
    }),
    getMapping: () => JSON.parse(JSON.stringify(mappingConfig)) as MappingConfig,
    setLayerRole: (layer: number, role: LayerRole) => {
      mappingConfig = {
        ...mappingConfig,
        layerRoles: { ...mappingConfig.layerRoles, [layer]: role },
      };
      saveMappingToStorage(mappingConfig);
      buildGridDom();
      return getLayerRole(mappingConfig, layer);
    },
    toggleSlotBinding: (slotIdx: number, phys: PhysicalClipRef) => {
      mappingConfig = toggleSlotBinding(mappingConfig, slotIdx, phys);
      saveMappingToStorage(mappingConfig);
      buildGridDom();
      return slotsForPhysical(mappingConfig, phys);
    },
    simulateExternalLaunch,
    setMockCompositionForTest,
    syncManifestToArena,
  },
  m49: {
    setMock6x256ForTest,
    switchMockDeck,
    getState: m49GetState,
    setMotorArmed: (on: boolean) => {
      motorController.setArmed(on);
      renderMotorPanel();
      return motorController.isArmed();
    },
    simulateColumnExternalLaunch,
    simulateMotorExternalMove,
    simulateClipping,
    getMotorWrites: () => lastMotorWritesForTest.slice(-100),
    setPace: (p: PaceMode) => {
      pace = p;
      savePace();
      postWorker({ type: "setPace", pace: p });
      renderPaceGroup();
      return pace;
    },
    setSparseGrid: (on: boolean) => {
      showOnlyNonEmptyCols = on;
      saveSparseGridPref();
      renderDeckBar();
      buildGridDom();
      return showOnlyNonEmptyCols;
    },
    setDeckRange: (minCol: number | null, maxCol: number | null) => {
      const deckId = columnDeckPool.deckId;
      const key = deckId === null ? "default" : String(deckId);
      deckRanges = { ...deckRanges, [key]: { minCol, maxCol } };
      saveDeckRanges();
      columnDeckPool.setRange({ minCol, maxCol });
      renderDeckBar();
      return columnDeckPool.getState().range;
    },
  },
};

void boot();
