// M4.9 Deck Pool — pure module (zero DOM): active-deck discovery, sparse-column discovery,
// subscription planning (only non-empty clips get subscribed — a 6×256 comp drops from
// ~1,800 subscriptions to <150), subscription diffing, persisted per-deck column ranges,
// and the zero-repeat column shuffle bag used by the groove auto-advance.
// Erasable-syntax-only for node --test.

import type { WsClip, WsComposition } from "./protocol.ts";
import { getLayerRole, type MappingConfig } from "./mapping.ts";

export const DECK_RANGES_STORAGE_KEY = "flyvj.deckRanges.v1";

export interface DeckRange {
  minCol: number | null;
  maxCol: number | null;
}

export type SubTarget =
  | { kind: "deck"; deckId: number; index: number; name: string }
  | { kind: "column"; col: number }
  | { kind: "clip"; layer: number; col: number }
  | { kind: "motor"; key: string };

const RECENT_MAX = 3;

function isPositiveInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1;
}

function isSelected(param: { value: unknown } | undefined): boolean {
  if (!param) return false;
  const v = param.value;
  return v === true || (typeof v === "number" && v > 0);
}

/** First deck whose `selected` ParamState is truthy; `index` is the 1-based deck tab. */
export function activeDeckOf(comp: WsComposition): { id: number; name: string; index: number } | null {
  const decks = comp.decks ?? [];
  for (let i = 0; i < decks.length; i++) {
    const d = decks[i];
    if (isSelected(d.selected)) {
      return { id: d.id, name: d.name?.value ?? "", index: i + 1 };
    }
  }
  return null;
}

/**
 * A clip is non-empty when its `connected` ParamState is anything but "Empty" — Arena's
 * "Disconnected" / "Previewing" / "Connected" / "Connected & previewing" all mean a source
 * is loaded. Only when `connected` is absent do we fall back to the clip name.
 */
export function isClipNonEmpty(clip: WsClip | undefined): boolean {
  if (!clip) return false;
  if (clip.connected?.value !== undefined) return clip.connected.value !== "Empty";
  const name = clip.name?.value?.trim() ?? "";
  return name !== "" && name !== "(no state)";
}

/** True when any non-ignored layer holds a non-empty clip in the 1-based column. */
export function isColumnNonEmpty(comp: WsComposition, col: number, mapping?: MappingConfig): boolean {
  if (!isPositiveInt(col) || col > comp.columns.length) return false;
  for (let r = 0; r < comp.layers.length; r++) {
    if (mapping && getLayerRole(mapping, r + 1) === "ignore") continue;
    if (isClipNonEmpty(comp.layers[r].clips[col - 1])) return true;
  }
  return false;
}

/** Sorted 1-based column indices that hold at least one non-empty clip on a used layer. */
export function discoverActiveColumns(comp: WsComposition, mapping?: MappingConfig): number[] {
  const out: number[] = [];
  for (let col = 1; col <= comp.columns.length; col++) {
    if (isColumnNonEmpty(comp, col, mapping)) out.push(col);
  }
  return out;
}

/**
 * Minimal subscription set for live feedback: every deck `selected` param, only non-empty
 * columns' `connected`, only non-empty clips' `connected`, plus the motor param ids.
 */
export function collectSubscriptionPlan(
  comp: WsComposition,
  mapping?: MappingConfig,
  motorParamIds: readonly { id: number; key: string }[] = [],
): { ids: number[]; targets: Map<number, SubTarget>; activeCols: number[] } {
  const ids: number[] = [];
  const targets = new Map<number, SubTarget>();
  const seen = new Set<number>();
  const add = (id: unknown, target: SubTarget): void => {
    if (typeof id !== "number" || !Number.isFinite(id) || seen.has(id)) return;
    seen.add(id);
    ids.push(id);
    targets.set(id, target);
  };

  (comp.decks ?? []).forEach((d, i) => {
    add(d.selected?.id, { kind: "deck", deckId: d.id, index: i + 1, name: d.name?.value ?? `Deck ${i + 1}` });
  });

  const activeCols = discoverActiveColumns(comp, mapping);
  for (const col of activeCols) {
    add(comp.columns[col - 1]?.connected?.id, { kind: "column", col });
  }

  for (let r = 0; r < comp.layers.length; r++) {
    if (mapping && getLayerRole(mapping, r + 1) === "ignore") continue;
    for (const col of activeCols) {
      const clip = comp.layers[r].clips[col - 1];
      if (!isClipNonEmpty(clip)) continue;
      add(clip?.connected?.id, { kind: "clip", layer: r + 1, col });
    }
  }

  for (const m of motorParamIds) add(m.id, { kind: "motor", key: m.key });
  return { ids, targets, activeCols };
}

/** Subscribe the newly planned ids, unsubscribe the dropped ones (both order-stable). */
export function diffSubscriptions(
  prev: ReadonlySet<number>,
  next: readonly number[],
): { toSubscribe: number[]; toUnsubscribe: number[] } {
  const nextSet = new Set(next);
  return {
    toSubscribe: next.filter((id) => !prev.has(id)),
    toUnsubscribe: [...prev].filter((id) => !nextSet.has(id)),
  };
}

function sanitizeCol(v: unknown): number | null {
  return isPositiveInt(v) ? v : null;
}

/** Validate persisted `{ [deckId]: { minCol, maxCol } }` maps; invalid bounds become null. */
export function sanitizeDeckRanges(raw: unknown): Record<string, DeckRange> {
  const out: Record<string, DeckRange> = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[1-9]\d*$/.test(key)) continue;
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const rec = value as Record<string, unknown>;
    let minCol = sanitizeCol(rec.minCol);
    let maxCol = sanitizeCol(rec.maxCol);
    if (minCol !== null && maxCol !== null && minCol > maxCol) {
      [minCol, maxCol] = [maxCol, minCol];
    }
    out[key] = { minCol, maxCol };
  }
  return out;
}

function normalizeRange(range: DeckRange): DeckRange {
  let minCol = sanitizeCol(range.minCol);
  let maxCol = sanitizeCol(range.maxCol);
  if (minCol !== null && maxCol !== null && minCol > maxCol) {
    [minCol, maxCol] = [maxCol, minCol];
  }
  return { minCol, maxCol };
}

/** In-place: move one earlier element to the tail position. */
function moveToTail(arr: number[], target: number, predicate: (v: number) => boolean): void {
  for (let i = 0; i < target; i++) {
    if (predicate(arr[i])) {
      const tmp = arr[i];
      arr[i] = arr[target];
      arr[target] = tmp;
      return;
    }
  }
}

/**
 * Zero-repeat shuffle bag over the active columns of one deck (optionally range-limited).
 * A new cycle never opens with the previously played column (and with ≥4 columns avoids
 * the last three played), so a music-only stretch keeps rotating instead of ping-ponging.
 */
export class ColumnDeckPool {
  deckId: number | null = null;
  activeCols: number[] = [];
  range: DeckRange = { minCol: null, maxCol: null };
  bag: number[] = [];
  recent: number[] = [];
  cycleCount = 0;

  /** Columns currently eligible; an empty range intersection falls back to all active cols. */
  effectivePool(): number[] {
    const lo = this.range.minCol ?? 1;
    const hi = this.range.maxCol ?? Number.POSITIVE_INFINITY;
    const within = this.activeCols.filter((c) => c >= lo && c <= hi);
    return within.length > 0 ? within : this.activeCols;
  }

  setDeck(deckId: number | null, activeCols: number[], range?: DeckRange): void {
    const oldPool = this.effectivePool();
    const deckChanged = deckId !== this.deckId;
    this.deckId = deckId;
    this.activeCols = [...new Set(activeCols)]
      .filter((c) => isPositiveInt(c))
      .sort((a, b) => a - b);
    if (range) this.range = normalizeRange(range);
    const newPool = this.effectivePool();
    if (deckChanged) {
      this.bag = [];
      this.recent = [];
      this.cycleCount = 0;
      return;
    }
    const oldSet = new Set(oldPool);
    const newSet = new Set(newPool);
    const membershipChanged =
      oldPool.length !== newPool.length || oldPool.some((c) => !newSet.has(c));
    if (!membershipChanged) return;
    const inBag = new Set(this.bag);
    this.bag = this.bag.filter((c) => newSet.has(c));
    for (const c of newPool) {
      if (!inBag.has(c) && !this.bag.includes(c)) this.bag.push(c);
    }
    this.recent = this.recent.filter((c) => newSet.has(c));
  }

  setRange(range: DeckRange): void {
    this.range = normalizeRange(range);
    this.bag = this.shuffleCycle(this.effectivePool(), Math.random);
  }

  /** External/synced trigger already played `col`: drop it from the rest of the cycle. */
  notePlayed(col: number): void {
    const idx = this.bag.indexOf(col);
    if (idx >= 0) this.bag.splice(idx, 1);
    this.pushRecent(col);
  }

  next(rng: () => number = Math.random): number | null {
    const pool = this.effectivePool();
    if (pool.length === 0) return null;
    if (this.bag.length === 0) {
      this.bag = this.shuffleCycle(pool, rng);
      this.cycleCount++;
    }
    const poolSet = new Set(pool);
    while (this.bag.length > 0 && !poolSet.has(this.bag[this.bag.length - 1])) this.bag.pop();
    if (this.bag.length === 0) {
      this.bag = this.shuffleCycle(pool, rng);
      this.cycleCount++;
    }
    const col = this.bag.pop() as number;
    this.pushRecent(col);
    return col;
  }

  getState(): {
    deckId: number | null;
    activeCount: number;
    poolCols: number[];
    bagRemaining: number[];
    recent: number[];
    range: DeckRange;
  } {
    const pool = this.effectivePool();
    return {
      deckId: this.deckId,
      activeCount: pool.length,
      poolCols: [...pool],
      bagRemaining: [...this.bag],
      recent: [...this.recent],
      range: { ...this.range },
    };
  }

  private pushRecent(col: number): void {
    this.recent.push(col);
    if (this.recent.length > RECENT_MAX) this.recent.shift();
  }

  private shuffleCycle(pool: readonly number[], rng: () => number): number[] {
    const arr = [...pool];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    this.avoidRecentTail(arr);
    return arr;
  }

  /** Tail = next pick (bag pops from the end); keep it out of the last-played window. */
  private avoidRecentTail(arr: number[]): void {
    if (arr.length === 0) return;
    const last = arr.length - 1;
    const head = this.recent[this.recent.length - 1];
    if (arr.length >= 2 && head !== undefined && arr[last] === head) {
      moveToTail(arr, last, (v) => v !== head);
    }
    if (arr.length >= 4) {
      const banned = new Set(this.recent.slice(-Math.min(RECENT_MAX, arr.length - 1)));
      if (banned.has(arr[last])) {
        moveToTail(arr, last, (v) => !banned.has(v));
      }
    }
  }
}