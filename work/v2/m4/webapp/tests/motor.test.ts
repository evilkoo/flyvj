// M4.9 motor unit tests — discovery (audio-only layer protection, Transform skip, Strobe cap,
// dashboard links), arm/hold/music release laws, the 400ms strobe cutoff, 20Hz rate limit +
// DEADBAND jitter suppression, self-write echo guard and the 15s Soft Takeover latch.
// Erasable-syntax-only; pure modules only (no DOM, no timers — every tick's clock is injected).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEADBAND,
  MotorController,
  RATE_LIMIT_MS,
  SELF_WRITE_ECHO_MS,
  STROBE_MAX_MS,
  TAKEOVER_PAUSE_MS,
  discoverMotorParams,
  formatLayerName,
  isAudioOnlyLayer,
  type MotorChannel,
  type MotorTickInput,
  type MotorWrite,
} from "../src/motor.ts";
import { createDefaultMapping } from "../src/mapping.ts";
import type { WsClip, WsComposition, WsLayer } from "../src/protocol.ts";
import { isClipNonEmpty } from "../src/deck-pool.ts";

const clip = (id: number, name: string, connected = "Connected"): WsClip => ({
  id,
  name: { value: name },
  connected: { value: connected },
});

const layer = (id: number, name: string, clips: WsClip[], masterId?: number, opacityId?: number): WsLayer => ({
  id,
  name: { value: name },
  clips,
  ...(masterId !== undefined ? { master: { id: masterId, value: 1 } } : {}),
  ...(opacityId !== undefined ? { video: { opacity: { id: opacityId, value: 0 } } } : {}),
});

/** Venue-like comp: L1–L3 exclusive (skipped), L4 overlay fader, L5 overlay `.mp3` bed,
 *  L6 overlay fader via video.opacity, plus Transform / Strobe / RadialBlur + dashboard links. */
function venueComp(): WsComposition {
  return {
    name: { value: "venue" },
    layers: [
      layer(1, "L1", [clip(101, "a.mp4")], 301),
      layer(2, "L2", [clip(102, "b.mp4")], 302),
      layer(3, "L3", [clip(103, "c.mp4")], 303),
      layer(4, "L4 Overlay", [clip(104, "d.mp4")], 404),
      layer(5, "L5 Bed", [clip(105, "bed.mp3")], 405),
      layer(6, "L6", [], undefined, 406),
    ],
    columns: [{ id: 1 }, { id: 2 }, { id: 3 }],
    video: {
      effects: [
        { name: "Transform", params: { Opacity: { id: 901, value: 0 } } },
        { name: "Strobe", bypassed: { id: 910, value: false }, params: { Opacity: { id: 902, value: 0 } } },
        { name: "RadialBlur", params: { opacity: { id: 903, value: 0 } } },
      ],
    },
    dashboard: {
      link1: { id: 601, value: 0.3, min: 0, max: 1 },
      "Link 8": { id: 608, value: 0.2, min: 0, max: 2 },
      link9: { id: 609, value: 0.1 },
      other: { id: 610, value: 0.5 },
    },
  };
}

const mapping = (): ReturnType<typeof createDefaultMapping> => createDefaultMapping(6, 3);

const tick = (nowMs: number, over: Partial<MotorTickInput> = {}): MotorTickInput => ({
  nowMs,
  musicPresent: true,
  holdMode: false,
  energy: 0.8,
  buildupScore: 1.5,
  hiHatActive: false,
  dropPulseAgeMs: 1e9,
  ...over,
});

function makeCtrl(): MotorController {
  const c = new MotorController();
  c.setChannels(discoverMotorParams(venueComp(), mapping()));
  c.updateChannel("layer-4", { enabled: true, safeMax: 1 });
  return c;
}

function valueWrites(writes: MotorWrite[], paramId: number): number[] {
  return writes.filter((w) => w.kind === "value" && w.paramId === paramId).map((w) => w.value);
}

test("isAudioOnlyLayer: `.mp3` bed protects L5; mixed / empty / video layers stay motorisable", () => {
  assert.equal(isAudioOnlyLayer({ id: 1, clips: [clip(1, "bed.mp3")] }), true);
  assert.equal(isAudioOnlyLayer({ id: 1, clips: [clip(1, "bed.wav"), clip(2, "fx.ogg")] }), true);
  assert.equal(isAudioOnlyLayer({ id: 1, clips: [clip(1, "vis.mp4")] }), false);
  assert.equal(isAudioOnlyLayer({ id: 1, clips: [clip(1, "bed.mp3"), clip(2, "vis.mp4")] }), false);
  assert.equal(isAudioOnlyLayer({ id: 1, clips: [] }), false);
  assert.equal(isAudioOnlyLayer({ id: 1, clips: [clip(1, "no-extension")] }), false);
  const audioOnly = { id: 9, name: { value: "bed" }, connected: { value: "Connected" }, audio: { id: 1 } };
  assert.equal(isAudioOnlyLayer({ id: 1, clips: [{ ...audioOnly }] }), true, "audio field without video field");
  assert.equal(isClipNonEmpty({ id: 1, connected: { value: "Empty" } }), false);
});

test("discoverMotorParams: overlay faders only, audio bed skipped, Transform skipped, Strobe capped, links 1..8", () => {
  const channels = discoverMotorParams(venueComp(), mapping());
  assert.deepEqual(
    channels.map((c) => c.key).sort(),
    ["fx-RadialBlur", "fx-Strobe", "layer-4", "layer-6", "link1", "link8"],
  );
  assert.ok(channels.every((c) => c.enabled === false), "nothing moves until the operator opts in");

  const strobe = channels.find((c) => c.key === "fx-Strobe") as MotorChannel;
  assert.equal(strobe.id, 902);
  assert.equal(strobe.bypassId, 910);
  assert.equal(strobe.isStrobe, true);
  assert.ok(strobe.safeMax <= 0.65, `strobe safeMax capped (${strobe.safeMax})`);
  assert.equal(strobe.envelope, "drop-punch");

  assert.equal(channels.find((c) => c.key === "fx-RadialBlur")?.envelope, "buildup");
  assert.equal(channels.find((c) => c.key === "layer-4")?.id, 404);
  assert.equal(channels.find((c) => c.key === "layer-6")?.id, 406, "falls back to video.opacity");
  assert.equal(channels.find((c) => c.key === "link1")?.safeMax, 0.75);
  assert.equal(channels.find((c) => c.key === "link8")?.safeMax, 0.75);
  assert.equal(channels.find((c) => c.key === "link8")?.currentVal, 0.2);
  assert.equal(channels.find((c) => c.key === "link8")?.envelope, "off");
});

test("armed=false emits zero writes (release path stays silent at the floor)", () => {
  const c = makeCtrl();
  assert.deepEqual(c.tick(tick(0, { energy: 1 })), []);
  assert.deepEqual(c.tick(tick(1000, { energy: 1 })), []);
  assert.equal(c.isArmed(), false);
});

test("musicPresent=false / holdMode=true release an active fader to a silent safe zero", () => {
  const c = makeCtrl();
  c.setArmed(true);
  const w0 = c.tick(tick(0, { energy: 1 }));
  assert.deepEqual(valueWrites(w0, 404), [0.625]);
  for (let t = 50; t <= 300; t += 50) c.tick(tick(t, { energy: 1 }));
  assert.equal(c.getChannels().find((ch) => ch.key === "layer-4")?.currentVal, 1);

  const released: MotorWrite[] = [];
  let floorAt = -1;
  for (let t = 350; t <= 1000; t += 50) {
    const w = c.tick(tick(t, { energy: 1, musicPresent: false }));
    released.push(...valueWrites(w, 404).map((value) => ({ paramId: 404, key: "layer-4", value, kind: "value" as const })));
    if (floorAt < 0 && w.some((x) => x.kind === "value" && x.paramId === 404 && x.value === 0)) floorAt = t;
  }
  assert.ok(released.length >= 2, "release slews with real writes");
  assert.ok(floorAt > 0, "a terminal zero is written");
  assert.equal(released[released.length - 1].value, 0, "last released value is the safe floor");
  assert.deepEqual(c.tick(tick(1050, { energy: 1, musicPresent: false })), [], "steady zeros stay silent");
  assert.equal(c.getChannels().find((ch) => ch.key === "layer-4")?.currentVal, 0);

  const h = makeCtrl();
  h.setArmed(true);
  for (let t = 0; t <= 300; t += 50) h.tick(tick(t, { energy: 1 }));
  const held = h.tick(tick(350, { energy: 1, holdMode: true }));
  assert.ok(valueWrites(held, 404).length === 1 && valueWrites(held, 404)[0] < 1, "hold releases");
});

test("Strobe hard auto-off: continuous-on cutoff at <=400ms, then an 800ms cooldown", () => {
  const c = new MotorController();
  c.setChannels(discoverMotorParams(venueComp(), mapping()));
  c.updateChannel("fx-Strobe", { enabled: true });
  c.setArmed(true);

  let offAt = -1;
  let firedAt = -1;
  for (let t = 0; t <= 700; t += 50) {
    const vals = valueWrites(c.tick(tick(t, { energy: 1, dropPulseAgeMs: 0 })), 902);
    if (firedAt < 0 && vals.some((v) => v > 0)) firedAt = t;
    if (offAt < 0 && firedAt >= 0 && vals.some((v) => v === 0)) offAt = t;
  }
  assert.equal(firedAt, 0, "drop-punch strobe fires on the tick");
  assert.ok(offAt >= 0, "strobe cut off");
  assert.ok(offAt - firedAt <= STROBE_MAX_MS, `auto-off within ${STROBE_MAX_MS}ms (got ${offAt - firedAt}ms)`);

  let resumed = -1;
  for (let t = 750; t <= 1400; t += 50) {
    const vals = valueWrites(c.tick(tick(t, { energy: 1, dropPulseAgeMs: 0 })), 902);
    if (resumed < 0 && vals.some((v) => v > 0)) resumed = t;
  }
  assert.ok(resumed - offAt >= 800, `cooldown respected (resumed at +${resumed - offAt}ms)`);
});

test("20Hz rate limit + DEADBAND: no write inside 50ms, sub-threshold deltas suppressed", () => {
  const c = makeCtrl();
  c.setArmed(true);

  assert.deepEqual(valueWrites(c.tick(tick(0, { energy: 0.5 })), 404), [0.5]);
  assert.deepEqual(valueWrites(c.tick(tick(20, { energy: 0.55 })), 404), [], "blocked by the 50ms rate limit");
  assert.deepEqual(valueWrites(c.tick(tick(60, { energy: 0.55 })), 404), [0.55]);
  const quiet = valueWrites(c.tick(tick(20 + RATE_LIMIT_MS * 2, { energy: 0.56 })), 404);
  assert.deepEqual(quiet, [], `delta <= DEADBAND (${DEADBAND}) is suppressed`);
});

test("onExternalParamUpdate: self-write echo ignored, human move latches a 15s Soft Takeover", () => {
  const c = makeCtrl();
  c.setArmed(true);
  c.tick(tick(0, { energy: 1 }));
  const echoUntil = SELF_WRITE_ECHO_MS;

  assert.equal(c.onExternalParamUpdate(404, 0.2, echoUntil - 500), false, "echo inside 1500ms ignored");
  assert.equal(c.onExternalParamUpdate(999, 0.9, 2000), false, "unknown param ignored");

  c.tick(tick(2000, { energy: 1 }));
  const sentVal = (c.getChannels().find((ch) => ch.key === "layer-4") as MotorChannel).lastSentVal;
  assert.equal(c.onExternalParamUpdate(404, sentVal + 0.01, 3600), false, "near-value jitter ignored");

  assert.equal(c.onExternalParamUpdate(404, 0.1, 3700), true, "human move latches takeover");
  const ch = c.getChannels().find((x) => x.key === "layer-4") as MotorChannel;
  assert.equal(ch.overriddenUntil, 3700 + TAKEOVER_PAUSE_MS);
  assert.equal(ch.currentVal, 0.1);

  const during = c.tick(tick(3800, { energy: 1 }));
  assert.deepEqual(valueWrites(during, 404), [], "motor leaves the channel alone while overridden");

  c.rearmChannel("layer-4");
  const after = c.tick(tick(3900, { energy: 1 }));
  assert.ok(valueWrites(after, 404).length === 1, "rearm resumes the motor");
});

test("exportPrefs / applyPrefs round-trip only known keys and valid values", () => {
  const c = makeCtrl();
  c.updateChannel("fx-Strobe", { enabled: true, envelope: "buildup", safeMax: 0.5 });
  const prefs = c.exportPrefs();
  assert.equal(prefs.version, 1);
  assert.equal(prefs.channels.length, 6);

  const c2 = new MotorController();
  c2.setChannels(discoverMotorParams(venueComp(), mapping()));
  c2.applyPrefs(JSON.parse(JSON.stringify(prefs)));
  assert.equal(c2.getChannels().find((ch) => ch.key === "fx-Strobe")?.enabled, true);
  assert.equal(c2.getChannels().find((ch) => ch.key === "fx-Strobe")?.envelope, "buildup");

  c2.applyPrefs({ channels: [{ key: "nope", enabled: true }, { key: "link1", enabled: "yes" }, null] });
  assert.equal(c2.getChannels().find((ch) => ch.key === "link1")?.enabled, false, "invalid enabled ignored");
});

// ── M4.9.3 layer-level discovery ─────────────────────────────────────────────

test("formatLayerName: `#` becomes the layer number, custom names pass through, empty falls back", () => {
  assert.equal(formatLayerName("圖層 #", 2), "圖層 2");
  assert.equal(formatLayerName("Layer #", 4), "Layer 4");
  assert.equal(formatLayerName("Mirror", 6), "Mirror");
  assert.equal(formatLayerName(undefined, 3), "Layer 3");
  assert.equal(formatLayerName("  ", 5), "Layer 5");
  assert.equal(formatLayerName(" 圖層 # ", 7), "圖層 7");
});

/** Layer FX/dashboard fixture: Strobe+Reveal on exclusive L2, Transform skipped, `.mp3` bed L5
 *  and ignore-role L6 filtered, plus an overlay fader literally named `圖層 #`. */
function layerFxComp(): WsComposition {
  return {
    name: { value: "layer-fx" },
    layers: [
      {
        id: 1,
        name: { value: "A" },
        clips: [clip(201, "a.mp4")],
        master: { id: 501, value: 1 },
        video: { effects: [{ name: "Transform", params: { Opacity: { id: 991, value: 0 } } }] },
      },
      {
        id: 2,
        name: { value: "B" },
        clips: [clip(202, "b.mp4")],
        master: { id: 502, value: 1 },
        video: {
          effects: [
            { name: "Strobe", bypassed: { id: 592, value: false }, params: { Opacity: { id: 591, value: 1 } } },
            { name: "Reveal", params: { opacity: { id: 593, value: 1 } } },
            { name: "Transform", params: { Opacity: { id: 594, value: 1 } } },
          ],
        },
        dashboard: {
          "Link 1": { id: 6901, value: 0.5, min: 0, max: 1, view: { alternative_name: "Frequency" } },
          "Link 2": { id: 6902, value: 0.25, min: 0, max: 1 },
          "Link 3": { id: 6903, value: 0, min: 0, max: 1 },
          "Link 8": { id: 6908, value: 0, min: 0, max: 1 },
        },
      },
      { id: 3, name: { value: "C" }, clips: [] },
      { id: 4, name: { value: "圖層 #" }, clips: [], master: { id: 504, value: 1 } },
      {
        id: 5,
        name: { value: "Bed" },
        clips: [clip(205, "bed.mp3")],
        video: { effects: [{ name: "Strobe", params: { Opacity: { id: 595, value: 1 } } }] },
        dashboard: { "Link 1": { id: 6951, value: 0.5, min: 0, max: 1 } },
      },
      {
        id: 6,
        name: { value: "Ignored" },
        clips: [clip(206, "v.mp4")],
        video: { effects: [{ name: "Strobe", params: { Opacity: { id: 596, value: 1 } } }] },
        dashboard: { "Link 1": { id: 6961, value: 0.5, min: 0, max: 1 } },
      },
    ],
    columns: [{ id: 1 }],
  };
}

/** Default 6-layer roles plus L6 flipped to `ignore`. */
function roleMapping(): ReturnType<typeof createDefaultMapping> {
  const m = createDefaultMapping(6, 3);
  m.layerRoles[6] = "ignore";
  return m;
}

test("layer video.effects: exclusive L2 Strobe/Reveal discovered, Transform/audio-bed/ignore skipped", () => {
  const channels = discoverMotorParams(layerFxComp(), roleMapping());

  const strobe = channels.find((c) => c.key === "layer-2-fx-Strobe") as MotorChannel;
  assert.ok(strobe, "exclusive layer effects are discovered (no overlay-only filter)");
  assert.equal(strobe.label, "L2 · Strobe");
  assert.equal(strobe.kind, "effect-opacity");
  assert.equal(strobe.id, 591);
  assert.equal(strobe.bypassId, 592);
  assert.equal(strobe.isStrobe, true);
  assert.equal(strobe.safeMax, 0.65);
  assert.equal(strobe.envelope, "drop-punch");

  const reveal = channels.find((c) => c.key === "layer-2-fx-Reveal") as MotorChannel;
  assert.ok(reveal);
  assert.equal(reveal.label, "L2 · Reveal");
  assert.equal(reveal.id, 593);
  assert.equal(reveal.isStrobe, false);
  assert.equal(reveal.safeMax, 0.7);
  assert.equal(reveal.envelope, "energy");

  assert.ok(!channels.some((c) => c.id === 991 || c.id === 594), "Transform skipped per layer");
  assert.ok(!channels.some((c) => c.key.startsWith("layer-5-fx-")), "audio-only `.mp3` layer skipped");
  assert.ok(!channels.some((c) => c.key.startsWith("layer-6-fx-")), "ignore-role layer skipped");
  assert.equal(
    channels.find((c) => c.key === "layer-4")?.label,
    "圖層 4",
    "overlay fader label formats `#` via formatLayerName",
  );
});

test("layer dashboard: bound + non-zero links discovered, unassigned links and skipped layers filtered", () => {
  const channels = discoverMotorParams(layerFxComp(), roleMapping());

  const link1 = channels.find((c) => c.key === "layer-2-link1") as MotorChannel;
  assert.ok(link1, "aliased link discovered even though it also has a non-zero value");
  assert.equal(link1.label, "L2 Link 1 (Frequency)");
  assert.equal(link1.kind, "dashboard");
  assert.equal(link1.id, 6901);
  assert.equal(link1.safeMin, 0);
  assert.equal(link1.safeMax, 0.75);
  assert.equal(link1.envelope, "off");
  assert.equal(link1.isStrobe, false);
  assert.equal(link1.currentVal, 0.5);

  const link2 = channels.find((c) => c.key === "layer-2-link2") as MotorChannel;
  assert.equal(link2?.label, "L2 Link 2", "non-zero unaliased link keeps the plain label");
  assert.equal(link2?.currentVal, 0.25);

  assert.equal(channels.find((c) => c.key === "layer-2-link3"), undefined, "value 0 / no alias filtered");
  assert.equal(channels.find((c) => c.key === "layer-2-link8"), undefined);
  assert.ok(!channels.some((c) => c.key.startsWith("layer-5-link")), "audio-only layer links skipped");
  assert.ok(!channels.some((c) => c.key.startsWith("layer-6-link")), "ignore-role layer links skipped");
});

test("composition dashboard: view.alternative_name `Strobe` caps safeMax and picks drop-punch", () => {
  const comp: WsComposition = {
    layers: [],
    columns: [{ id: 1 }],
    dashboard: {
      "Link 1": { id: 7001, value: 0.4, min: 0, max: 1, view: { alternative_name: "Strobe" } },
    },
  };
  const [ch] = discoverMotorParams(comp, createDefaultMapping(0, 1));
  assert.equal(ch.key, "link1");
  assert.equal(ch.label, "Link 1 (Strobe)");
  assert.equal(ch.isStrobe, true);
  assert.ok(ch.safeMax <= 0.65, `strobe dashboard safeMax capped (${ch.safeMax})`);
  assert.equal(ch.envelope, "drop-punch");
});