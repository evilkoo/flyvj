// M4.9 deck-pool unit tests — sparse-column discovery on a 6×256 comp, subscription-plan
// slimming, subscription diffing, persisted deck ranges, and the zero-repeat shuffle bag.
// Erasable-syntax-only; pure modules only.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ColumnDeckPool,
  DECK_RANGES_STORAGE_KEY,
  activeDeckOf,
  collectSubscriptionPlan,
  diffSubscriptions,
  discoverActiveColumns,
  isClipNonEmpty,
  isColumnNonEmpty,
  sanitizeDeckRanges,
} from "../src/deck-pool.ts";
import { createDefaultMapping } from "../src/mapping.ts";
import type { WsClip, WsComposition } from "../src/protocol.ts";

const clip = (layer: number, col: number, nonEmpty: boolean): WsClip => ({
  id: layer * 1000 + col,
  name: { value: nonEmpty ? `clip-${layer}-${col}` : "" },
  connected: { id: 100000 + layer * 1000 + col, value: nonEmpty ? "Connected" : "Empty" },
});

/**
 * Venue-like 6×256 comp: only every 20th column holds clips on layers 1..5, and layer 6
 * (mapped "ignore") holds a lone clip at col 5 to prove ignored layers never widen the pool.
 */
function sparseComp(): WsComposition {
  const NON_EMPTY_COL_STEP = 20;
  const layers = Array.from({ length: 6 }, (_, li) => {
    const layer = li + 1;
    return {
      id: layer,
      name: { value: `L${layer}` },
      clips: Array.from({ length: 256 }, (_, ci) => {
        const col = ci + 1;
        const nonEmpty =
          (layer <= 5 && (col - 1) % NON_EMPTY_COL_STEP === 0) || (layer === 6 && col === 5);
        return clip(layer, col, nonEmpty);
      }),
    };
  });
  return {
    name: { value: "venue-6x256" },
    layers,
    columns: Array.from({ length: 256 }, (_, i) => ({
      id: 500 + i + 1,
      name: { value: `C${i + 1}` },
      connected: { id: 9000 + i + 1, value: i % 20 === 0 ? "Connected" : "Empty" },
    })),
    decks: [
      { id: 71, name: { value: "Deck A" }, selected: { id: 701, value: true } },
      { id: 72, name: { value: "Deck B" }, selected: { id: 702, value: false } },
    ],
  };
}

const activeCols13 = Array.from({ length: 13 }, (_, i) => i * 20 + 1); // 1,21,…,241

test("isClipNonEmpty: connected ParamState wins; name only falls back when absent", () => {
  assert.equal(isClipNonEmpty(undefined), false);
  assert.equal(isClipNonEmpty({ id: 1, connected: { value: "Empty" } }), false);
  assert.equal(isClipNonEmpty({ id: 1, connected: { value: "Connected" } }), true);
  assert.equal(isClipNonEmpty({ id: 1, connected: { value: "Disconnected" } }), true);
  assert.equal(isClipNonEmpty({ id: 1, connected: { value: "Connected & previewing" } }), true);
  assert.equal(isClipNonEmpty({ id: 1, name: { value: "" } }), false);
  assert.equal(isClipNonEmpty({ id: 1, name: { value: "  " } }), false);
  assert.equal(isClipNonEmpty({ id: 1, name: { value: "(no state)" } }), false);
  assert.equal(isClipNonEmpty({ id: 1, name: { value: "kick.mp4" } }), true);
});

test("discoverActiveColumns: sparse 6×256 returns only non-empty columns, ignore layer excluded", () => {
  const comp = sparseComp();
  const mapping = createDefaultMapping(6, 3);
  mapping.layerRoles[6] = "ignore";

  assert.deepEqual(discoverActiveColumns(comp, mapping), activeCols13);
  assert.equal(isColumnNonEmpty(comp, 5), true, "col 5 has a clip on the ignored layer");
  assert.equal(isColumnNonEmpty(comp, 5, mapping), false, "ignored layer must not activate col 5");
  assert.equal(isColumnNonEmpty(comp, 257), false, "out-of-range column");
  assert.deepEqual(discoverActiveColumns(comp), [...activeCols13.slice(0, 1), 5, ...activeCols13.slice(1)].sort((a, b) => a - b));
});

test("collectSubscriptionPlan: 6×256 comp slims to <100 ids (13 cols × 5 layers + decks + motor)", () => {
  const comp = sparseComp();
  const mapping = createDefaultMapping(6, 3);
  mapping.layerRoles[6] = "ignore";
  const motorIds = [
    { id: 5001, key: "layer-4" },
    { id: 5002, key: "layer-5" },
    { id: 5003, key: "fx-Strobe" },
    { id: 5004, key: "link1" },
  ];

  const plan = collectSubscriptionPlan(comp, mapping, motorIds);
  assert.deepEqual(plan.activeCols, activeCols13);
  assert.ok(plan.ids.length < 100, `expected <100 ids, got ${plan.ids.length}`);
  assert.equal(plan.ids.length, 13 + 13 * 5 + 2 + 4, "13 cols + 65 non-empty clips + 2 decks + 4 motor");
  assert.equal(new Set(plan.ids).size, plan.ids.length, "no duplicate ids");

  const colTarget = plan.targets.get(9000 + 1);
  assert.deepEqual(colTarget, { kind: "column", col: 1 });
  assert.deepEqual(plan.targets.get(100000 + 1 * 1000 + 1), { kind: "clip", layer: 1, col: 1 });
  assert.deepEqual(plan.targets.get(701), { kind: "deck", deckId: 71, index: 1, name: "Deck A" });
  assert.deepEqual(plan.targets.get(5003), { kind: "motor", key: "fx-Strobe" });
  assert.equal(plan.targets.has(100000 + 6 * 1000 + 5), false, "ignored-layer clip must not be subscribed");
});

test("diffSubscriptions: subscribes only new ids, unsubscribes only dropped ids, order-stable", () => {
  const prev = new Set([10, 11, 12]);
  assert.deepEqual(diffSubscriptions(prev, [12, 13, 14]), { toSubscribe: [13, 14], toUnsubscribe: [10, 11] });
  assert.deepEqual(diffSubscriptions(prev, [10, 11, 12]), { toSubscribe: [], toUnsubscribe: [] });
  assert.deepEqual(diffSubscriptions(new Set(), [1]), { toSubscribe: [1], toUnsubscribe: [] });
});

test("activeDeckOf: first deck with a truthy selected ParamState; index is 1-based", () => {
  const comp = sparseComp();
  assert.deepEqual(activeDeckOf(comp), { id: 71, name: "Deck A", index: 1 });
  comp.decks = [{ id: 9 }, { id: 10, name: { value: "B" }, selected: { id: 1, value: 3 } }];
  assert.deepEqual(activeDeckOf(comp), { id: 10, name: "B", index: 2 });
  assert.equal(activeDeckOf({ layers: [], columns: [] }), null);
});

test("sanitizeDeckRanges: bad deck keys dropped, swapped bounds fixed, invalid bounds nulled", () => {
  assert.deepEqual(
    sanitizeDeckRanges({
      "3": { minCol: 5, maxCol: 2 },
      "0": { minCol: 1, maxCol: 2 },
      "abc": { minCol: 1, maxCol: 2 },
      "4": { minCol: "9", maxCol: 12 },
      "5": null,
    }),
    { "3": { minCol: 2, maxCol: 5 }, "4": { minCol: null, maxCol: 12 } },
  );
  assert.deepEqual(sanitizeDeckRanges(null), {});
  assert.deepEqual(sanitizeDeckRanges([1, 2]), {});
  assert.equal(DECK_RANGES_STORAGE_KEY, "flyvj.deckRanges.v1");
});

/** Deterministic LCG so shuffle assertions are reproducible. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

test("ColumnDeckPool: zero-repeat shuffle covers all 20 columns per cycle, no back-to-back", () => {
  const pool = new ColumnDeckPool();
  const cols = Array.from({ length: 20 }, (_, i) => i + 1);
  pool.setDeck(1, cols);
  const rng = lcg(12345);

  const draws: number[] = [];
  for (let i = 0; i < 60; i++) draws.push(pool.next(rng) as number);

  for (let i = 1; i < draws.length; i++) {
    assert.notEqual(draws[i], draws[i - 1], `repeat at draw ${i}`);
  }
  for (let cycle = 0; cycle < 3; cycle++) {
    const block = draws.slice(cycle * 20, cycle * 20 + 20);
    assert.equal(new Set(block).size, 20, `cycle ${cycle + 1} must be a full permutation`);
  }
  const st = pool.getState();
  assert.equal(pool.cycleCount, 3);
  assert.deepEqual(st.bagRemaining, []);
  assert.equal(st.activeCount, 20);
});

test("ColumnDeckPool: per-deck [min..max] range limits draws; empty range falls back to all cols", () => {
  const pool = new ColumnDeckPool();
  pool.setDeck(2, Array.from({ length: 10 }, (_, i) => i + 1));
  pool.setRange({ minCol: 3, maxCol: 6 });
  assert.deepEqual(pool.getState().poolCols, [3, 4, 5, 6]);

  const rng = lcg(777);
  const draws: number[] = [];
  for (let i = 0; i < 8; i++) draws.push(pool.next(rng) as number);
  assert.ok(draws.every((c) => c >= 3 && c <= 6), `draws inside range (${draws})`);
  assert.equal(new Set(draws.slice(0, 4)).size, 4);
  assert.equal(new Set(draws.slice(4, 8)).size, 4);

  pool.setRange({ minCol: 50, maxCol: 60 });
  assert.deepEqual(pool.getState().poolCols, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], "empty intersection falls back");
});

test("ColumnDeckPool: notePlayed drops the column from the rest of the cycle; deck switch resets", () => {
  const pool = new ColumnDeckPool();
  pool.setDeck(3, [1, 2, 3, 4, 5]);
  pool.bag = [1, 2, 3, 5];
  pool.notePlayed(3);
  assert.deepEqual(pool.bag, [1, 2, 5]);
  assert.deepEqual(pool.getState().recent, [3]);

  const rng = lcg(99);
  const draws = [1, 2, 3].map(() => pool.next(rng) as number);
  assert.deepEqual([...draws].sort((a, b) => a - b), [1, 2, 5], "drawn from the remaining bag only");

  pool.setDeck(4, [7, 8]);
  const st = pool.getState();
  assert.equal(st.deckId, 4);
  assert.deepEqual(st.bagRemaining, []);
  assert.deepEqual(st.recent, []);
  assert.equal(pool.next(rng) !== null, true);
});