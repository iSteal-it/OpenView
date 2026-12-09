import { timeframeToMs, type OHLCV, type ReplayTick, type ReplayTickSource } from '@luxalgo/vela';
import { api } from './api';
import { stripProviderPrefix } from './rawChartingProvider';

interface SubTimeframePlan {
  subTf: string;
  subStepsPerBar: number;
  subBarsPerParent: number;
}

const REPLAY_SUB_TIMEFRAME: Record<string, SubTimeframePlan | undefined> = {
  '5m': { subTf: '1m', subStepsPerBar: 6, subBarsPerParent: 5 },
  '15m': { subTf: '1m', subStepsPerBar: 3, subBarsPerParent: 15 },
  '30m': { subTf: '1m', subStepsPerBar: 1, subBarsPerParent: 30 },
  '1h': { subTf: '1m', subStepsPerBar: 1, subBarsPerParent: 60 },
  '4h': { subTf: '5m', subStepsPerBar: 1, subBarsPerParent: 48 },
  '1D': { subTf: '30m', subStepsPerBar: 1, subBarsPerParent: 48 },
  '1W': { subTf: '4h', subStepsPerBar: 1, subBarsPerParent: 42 },
  '1M': { subTf: '1D', subStepsPerBar: 1, subBarsPerParent: 30 },
};

function resolveSubTimeframePlan(tf: string): SubTimeframePlan | undefined {
  const exact = REPLAY_SUB_TIMEFRAME[tf];
  if (exact) return exact;
  const ms = timeframeToMs(tf);
  if (!Number.isFinite(ms) || ms <= 60_000) return undefined;
  const mins = Math.round(ms / 60_000);
  if (mins <= 20) {
    return {
      subTf: '1m',
      subStepsPerBar: Math.max(1, Math.min(12, Math.round(24 / mins))),
      subBarsPerParent: Math.max(2, mins),
    };
  }
  if (mins <= 90) {
    return { subTf: '1m', subStepsPerBar: 1, subBarsPerParent: mins };
  }
  if (mins <= 180) {
    return { subTf: '5m', subStepsPerBar: 1, subBarsPerParent: Math.max(12, Math.ceil(mins / 5)) };
  }
  if (mins < 1440) {
    return { subTf: '15m', subStepsPerBar: 1, subBarsPerParent: Math.max(12, Math.ceil(mins / 15)) };
  }
  if (mins < 7 * 1440) {
    return { subTf: '1h', subStepsPerBar: 1, subBarsPerParent: Math.max(24, Math.ceil(mins / 60)) };
  }
  if (mins < 28 * 1440) {
    return { subTf: '4h', subStepsPerBar: 1, subBarsPerParent: Math.max(24, Math.ceil(mins / 240)) };
  }
  return { subTf: '1D', subStepsPerBar: 1, subBarsPerParent: Math.max(30, Math.ceil(mins / 1440)) };
}

const SYNTHETIC_BAR_STEPS = 24;
const BATCH_PARENT_BARS = 30;
const MAX_BATCH_BARS = 1800;
const MAX_CACHED_SERIES = 8;

interface CachedSubSeries {
  byTime: Map<number, OHLCV>;
  sorted: OHLCV[];
  ranges: Array<{ from: number; to: number }>;
}

function createSeededRandom(seed: number): () => number {
  let state = (Math.floor(seed) ^ 0x9e3779b9) >>> 0;
  if (state === 0) state = 0x6d2b79f5;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generate a deterministic intrabar price path strictly inside `[bar.low, bar.high]`,
 * opening at `bar.open`, visiting both extremes, and settling on `bar.close`.
 */
export function synthesizeBarTicks(
  bar: Pick<OHLCV, 'time' | 'open' | 'high' | 'low' | 'close' | 'volume'>,
  steps: number,
  includeOpen = true,
): ReplayTick[] {
  const safeSteps = Math.max(1, Math.floor(steps));
  const { open, high, low, close } = bar;

  if (!(high > low) || safeSteps === 1) {
    return [
      {
        ...(includeOpen ? { open } : {}),
        high,
        low,
        price: close,
        ...(bar.volume !== undefined ? { volume: bar.volume } : {}),
      },
    ];
  }

  const rand = createSeededRandom(Math.floor(bar.time / 1000) ^ Math.round(close * 1e5));
  const bullish = close >= open;
  const flipOrder = rand() < 0.25;
  const firstExtreme = bullish ? (flipOrder ? high : low) : flipOrder ? low : high;
  const secondExtreme = firstExtreme === low ? high : low;

  let path: number[];
  if (safeSteps === 2) {
    const mid = Math.abs(firstExtreme - open) > 0 ? firstExtreme : secondExtreme;
    path = [mid, close];
  } else if (safeSteps === 3) {
    path = [firstExtreme, secondExtreme, close];
  } else {
    const i1 = Math.max(1, Math.min(safeSteps - 2, Math.round(safeSteps * (0.18 + rand() * 0.2))));
    const i2 = Math.max(
      i1 + 1,
      Math.min(safeSteps - 1, Math.round(safeSteps * (0.62 + rand() * 0.22))),
    );
    const anchors: Array<{ idx: number; val: number }> = [
      { idx: 0, val: open },
      { idx: i1, val: firstExtreme },
      { idx: i2, val: secondExtreme },
      { idx: safeSteps, val: close },
    ];
    const spread = high - low;
    const pts = new Array<number>(safeSteps + 1);
    pts[0] = open;
    for (let a = 0; a < anchors.length - 1; a += 1) {
      const start = anchors[a];
      const end = anchors[a + 1];
      const span = end.idx - start.idx;
      for (let i = start.idx + 1; i <= end.idx; i += 1) {
        if (i === end.idx) {
          pts[i] = end.val;
        } else {
          const u = (i - start.idx) / span;
          const linear = start.val + (end.val - start.val) * u;
          const jitter = (rand() - 0.5) * 2 * Math.sin(Math.PI * u) * spread * 0.16;
          pts[i] = Math.min(high, Math.max(low, linear + jitter));
        }
      }
    }
    path = pts.slice(1);
  }

  const volEach = bar.volume !== undefined ? bar.volume / path.length : undefined;
  return path.map((price, idx) => ({
    ...(idx === 0 && includeOpen ? { open } : {}),
    price,
    ...(volEach !== undefined ? { volume: volEach } : {}),
  }));
}

function subBarsToReplayTicks(
  parentBar: OHLCV,
  subBars: OHLCV[],
  subStepsPerBar: number,
): ReplayTick[] {
  if (subBars.length === 0) {
    return synthesizeBarTicks(parentBar, SYNTHETIC_BAR_STEPS, true);
  }
  if (subStepsPerBar <= 1) {
    return subBars.map((sub, idx) => ({
      open: idx === 0 ? parentBar.open : sub.open,
      high: sub.high,
      low: sub.low,
      price: sub.close,
      ...(sub.volume !== undefined ? { volume: sub.volume } : {}),
    }));
  }
  const ticks: ReplayTick[] = [];
  for (let i = 0; i < subBars.length; i += 1) {
    const sub = subBars[i];
    const expanded = synthesizeBarTicks(sub, subStepsPerBar, i === 0);
    if (i === 0 && expanded.length > 0) {
      expanded[0].open = parentBar.open;
    }
    ticks.push(...expanded);
  }
  return ticks;
}

export function createRawChartingReplayTicks(chart: {
  readonly market: { readonly symbol?: string; readonly timeframe?: string };
}): ReplayTickSource {
  const cache = new Map<string, CachedSubSeries>();

  function getOrCreateCache(key: string): CachedSubSeries {
    let entry = cache.get(key);
    if (entry) {
      cache.delete(key);
      cache.set(key, entry);
      return entry;
    }
    entry = { byTime: new Map(), sorted: [], ranges: [] };
    cache.set(key, entry);
    while (cache.size > MAX_CACHED_SERIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
      else break;
    }
    return entry;
  }

  function mergeRange(entry: CachedSubSeries, bars: OHLCV[], from: number, to: number): void {
    if (bars.length > 0) {
      for (const b of bars) {
        entry.byTime.set(b.time, b);
      }
      entry.sorted = Array.from(entry.byTime.values()).sort((a, b) => a.time - b.time);
    }
    entry.ranges.push({ from, to });
    entry.ranges.sort((a, b) => a.from - b.from);
    const merged: Array<{ from: number; to: number }> = [];
    for (const r of entry.ranges) {
      const last = merged[merged.length - 1];
      if (last && r.from <= last.to + 1) {
        last.to = Math.max(last.to, r.to);
      } else {
        merged.push({ ...r });
      }
    }
    entry.ranges = merged;
  }

  function isCovered(entry: CachedSubSeries, from: number, to: number): boolean {
    return entry.ranges.some((r) => r.from <= from && r.to >= to);
  }

  function sliceCached(entry: CachedSubSeries, from: number, end: number): OHLCV[] {
    return entry.sorted.filter((b) => b.time >= from && b.time < end);
  }

  return async (bar: OHLCV, { end, signal }): Promise<ReplayTick[]> => {
    if (signal.aborted) return [];

    const rawSym = chart.market.symbol;
    const tf = chart.market.timeframe;
    if (!rawSym || !tf) {
      return synthesizeBarTicks(bar, SYNTHETIC_BAR_STEPS, true);
    }

    const plan = resolveSubTimeframePlan(tf);
    if (!plan) {
      return synthesizeBarTicks(bar, SYNTHETIC_BAR_STEPS, true);
    }

    const cleanSym = stripProviderPrefix(rawSym);
    const cacheKey = `${cleanSym}\0${plan.subTf}`;
    const entry = getOrCreateCache(cacheKey);
    const targetTo = Math.max(bar.time, end - 1);

    if (!isCovered(entry, bar.time, targetTo)) {
      const subTfMs = timeframeToMs(plan.subTf);
      const windowBars = Math.min(MAX_BATCH_BARS, BATCH_PARENT_BARS * plan.subBarsPerParent);
      const lookaheadMs = Math.max(0, windowBars - plan.subBarsPerParent) * subTfMs;
      const maxToMs = Math.max(end, Date.now() + subTfMs);
      const batchToMs = Math.min(maxToMs, end + lookaheadMs);
      const batchCount = windowBars + 100;

      try {
        const res = await api.getBars(cleanSym, plan.subTf, batchCount, batchToMs, signal);
        if (signal.aborted) return [];

        const fetched = res.bars;
        const coveredFrom =
          fetched.length === 0 || fetched.length < batchCount ? 0 : fetched[0].time;
        mergeRange(entry, fetched, coveredFrom, batchToMs);

        if (!isCovered(entry, bar.time, targetTo)) {
          const needed = Math.min(
            5000,
            Math.max(100, Math.ceil((targetTo - bar.time) / subTfMs) + 20),
          );
          const exactRes = await api.getBars(cleanSym, plan.subTf, needed, targetTo, signal);
          if (signal.aborted) return [];
          const exactBars = exactRes.bars;
          const exactFrom =
            exactBars.length === 0 || exactBars.length < needed ? 0 : exactBars[0].time;
          mergeRange(entry, exactBars, exactFrom, targetTo);
        }
      } catch {
        if (signal.aborted) return [];
        return synthesizeBarTicks(bar, SYNTHETIC_BAR_STEPS, true);
      }
    }

    const subBars = sliceCached(entry, bar.time, end);
    return subBarsToReplayTicks(bar, subBars, plan.subStepsPerBar);
  };
}
