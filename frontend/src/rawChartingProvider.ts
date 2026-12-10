import {
  clockCorrection,
  timeframeToMs,
  type BarRange,
  type DataProvider,
  type OHLCV,
  type ProviderInfo,
  type SymbolDescriptor,
  type SymbolInfo,
} from '@luxalgo/vela';
import { api, type BarsResponse, type Mt5Status, type WatchlistTick } from './api';
import { expectedNy17OffsetMs, setActiveBrokerOffsetMs } from './replayBrokerSpecs';
import { MT5_STANDARD_TIMEFRAMES } from './timeframePicker';

type Unsubscribe = () => void;

export interface LiveTickQuote {
  symbol: string;
  bid: number;
  ask: number;
  time: number;
}

const MAX_WS_CLOCK_LAG_MS = 1500;
const SERVER_TIME_TIMEOUT_MS = 2000;

let latestServerOffsetMs: number | null = null;
let latestBrokerName = 'MT5';

export function setMt5ServerOffsetMs(offsetMs: number | null | undefined): void {
  if (typeof offsetMs === 'number' && Number.isFinite(offsetMs)) {
    latestServerOffsetMs = offsetMs;
    setActiveBrokerOffsetMs(offsetMs);
  }
}

export function setActiveBrokerName(name: string | null | undefined): void {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (trimmed) {
    latestBrokerName = trimmed;
  }
}

function formatOffsetZone(offsetMs: number): string {
  const totalMins = Math.round(offsetMs / 60_000);
  const sign = totalMins >= 0 ? '+' : '-';
  const absMins = Math.abs(totalMins);
  const hh = String(Math.floor(absMins / 60)).padStart(2, '0');
  const mm = String(absMins % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

const ATHENS_OFFSET_FMT = (() => {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'Europe/Athens',
      timeZoneName: 'shortOffset',
    });
  } catch {
    return null;
  }
})();

export function resolveMt5ExchangeZone(nowMs: number = Date.now()): string {
  const targetOffsetMs = latestServerOffsetMs ?? expectedNy17OffsetMs(nowMs);
  const targetLabel = formatOffsetZone(targetOffsetMs);
  if (ATHENS_OFFSET_FMT) {
    try {
      const parts = ATHENS_OFFSET_FMT.formatToParts(new Date(nowMs));
      const tzName = parts.find((p) => p.type === 'timeZoneName')?.value ?? '';
      const m = /^GMT([+-])(\d{1,2})(?::(\d{2}))?$/.exec(tzName);
      if (m) {
        const athensMins =
          (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0));
        if (athensMins === Math.round(targetOffsetMs / 60_000)) {
          return 'Europe/Athens';
        }
      }
    } catch {
      // fallback to fixed offset below
    }
  }
  return targetLabel;
}

export async function fetchMt5ServerTime(): Promise<number> {
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), SERVER_TIME_TIMEOUT_MS);
  try {
    const res = await api.getServerTime(controller.signal);
    if (typeof res.offset_ms === 'number' && Number.isFinite(res.offset_ms)) {
      latestServerOffsetMs = res.offset_ms;
    }
    return res.mt5_utc_ms ?? res.utc_time_ms;
  } finally {
    clearTimeout(timeoutId);
  }
}

let refiningClockPromise: Promise<void> | null = null;

export function refineMt5ServerClock(): Promise<void> {
  if (refiningClockPromise) return refiningClockPromise;
  refiningClockPromise = (async () => {
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    try {
      const utcMs = await fetchMt5ServerTime();
      const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
      clockCorrection.observeServerTime(utcMs, Math.max(0, endedAt - startedAt));
    } catch {
      // MT5 may not be connected yet; ClockCorrection retry/WS will sync once available.
    } finally {
      refiningClockPromise = null;
    }
  })();
  return refiningClockPromise;
}

export function stripProviderPrefix(symbol: string): string {
  return symbol.replace(/^rawcharting:/i, '').trim();
}

export class RawChartingLiveBridge {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private currentSymbol: string;
  private currentTf: string;
  private replayActive = false;
  private watchlistActive = true;
  private tabVisible = true;
  private destroyed = false;

  private digitsBySymbol = new Map<string, number>();
  private descriptionBySymbol = new Map<string, string>();
  private latestBarByMarket = new Map<string, OHLCV>();
  private seriesBarsByMarket = new Map<string, OHLCV[]>();
  private latestTickBySymbol = new Map<string, LiveTickQuote>();
  private barListeners = new Set<{
    symbol: string;
    tf: string;
    lastEmittedSig: string;
    onBar: (bar: OHLCV) => void;
  }>();
  private tickListeners = new Set<(tick: LiveTickQuote) => void>();
  private statusListeners = new Set<(status: Mt5Status) => void>();
  private watchlistListeners = new Set<(items: WatchlistTick[]) => void>();
  private symbolMetaListeners = new Set<(symbol: string) => void>();
  private cacheClearHandlers = new Set<() => void>();

  constructor(initialSymbol: string, initialTf: string) {
    this.currentSymbol = stripProviderPrefix(initialSymbol);
    this.currentTf = initialTf;
  }

  connect(): void {
    if (this.destroyed || this.ws) return;

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws/live?symbol=${encodeURIComponent(
      this.currentSymbol,
    )}&tf=${encodeURIComponent(this.currentTf)}&watchlist=${this.watchlistActive ? '1' : '0'}`;

    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      if (this.replayActive) {
        this.send({ type: 'replay', active: true });
      }
      if (!this.watchlistActive) {
        this.send({ type: 'watchlist', active: false });
      }
      if (!this.tabVisible) {
        this.send({ type: 'visibility', visible: false });
      }
    };

    ws.onmessage = (event) => {
      let msg: any;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'status' && msg.data) {
        const status = msg.data as Mt5Status;
        if (status.connected) {
          setActiveBrokerName(status.broker_name);
          if (typeof status.server_offset_ms === 'number' && Number.isFinite(status.server_offset_ms)) {
            latestServerOffsetMs = status.server_offset_ms;
          }
          const syncUtcMs = status.mt5_utc_ms ?? status.utc_time_ms;
          if (typeof syncUtcMs === 'number') {
            const isFreshWsFrame =
              typeof status.utc_time_ms !== 'number' ||
              Math.abs(Date.now() - status.utc_time_ms) <= MAX_WS_CLOCK_LAG_MS;
            if (isFreshWsFrame) {
              clockCorrection.observeServerTime(syncUtcMs, 80);
            } else {
              void refineMt5ServerClock();
            }
          }
        }
        for (const cb of this.statusListeners) cb(status);
      } else if (msg.type === 'watchlist_update' && Array.isArray(msg.items)) {
        for (const item of msg.items as WatchlistTick[]) {
          if (typeof item.digits === 'number') {
            this.digitsBySymbol.set(item.symbol, item.digits);
          }
        }
        for (const cb of this.watchlistListeners) cb(msg.items as WatchlistTick[]);
      } else if (msg.type === 'bar_update' && Array.isArray(msg.bars)) {
        if (this.replayActive) return;
        if (typeof msg.digits === 'number') {
          this.digitsBySymbol.set(msg.symbol, msg.digits);
        }
        const rawTick = msg.tick as { bid?: number | null; ask?: number | null; time?: number | null } | undefined;
        let emittedTick: LiveTickQuote | null = null;
        if (rawTick && typeof rawTick.bid === 'number' && Number.isFinite(rawTick.bid) && rawTick.bid > 0) {
          const cleanSym = stripProviderPrefix(String(msg.symbol || ''));
          const ask =
            typeof rawTick.ask === 'number' && Number.isFinite(rawTick.ask) && rawTick.ask > 0
              ? rawTick.ask
              : rawTick.bid;
          const time =
            typeof rawTick.time === 'number' && Number.isFinite(rawTick.time) && rawTick.time > 0
              ? rawTick.time
              : Date.now();
          emittedTick = { symbol: cleanSym, bid: rawTick.bid, ask, time };
          this.latestTickBySymbol.set(cleanSym, emittedTick);
        }
        const bars = msg.bars as OHLCV[];
        for (const sub of this.barListeners) {
          if (sub.symbol !== msg.symbol || sub.tf !== msg.tf) continue;
          // Emit the previous bar if closed/updated, then the latest forming bar.
          if (bars.length >= 2) {
            const prev = bars[bars.length - 2];
            const latest = bars[bars.length - 1];
            this.setLatestBar(msg.symbol, msg.tf, latest);
            const sig = `${prev.time}:${prev.close}|${latest.time}:${latest.open}:${latest.high}:${latest.low}:${latest.close}:${latest.volume ?? 0}`;
            if (sig === sub.lastEmittedSig) continue;
            sub.lastEmittedSig = sig;
            sub.onBar(prev);
            sub.onBar(latest);
          } else if (bars.length === 1) {
            const latest = bars[0];
            this.setLatestBar(msg.symbol, msg.tf, latest);
            const sig = `${latest.time}:${latest.open}:${latest.high}:${latest.low}:${latest.close}:${latest.volume ?? 0}`;
            if (sig === sub.lastEmittedSig) continue;
            sub.lastEmittedSig = sig;
            sub.onBar(latest);
          }
        }
        if (emittedTick) {
          for (const cb of this.tickListeners) cb(emittedTick);
        }
      }
    };

    ws.onclose = () => {
      this.ws = null;
      if (!this.destroyed) {
        this.reconnectTimer = window.setTimeout(() => {
          this.reconnectTimer = null;
          this.connect();
        }, 2000);
      }
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };
  }

  private send(payload: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  setActiveMarket(symbol: string, tf: string): void {
    this.currentSymbol = stripProviderPrefix(symbol);
    this.currentTf = tf;
    this.send({ type: 'subscribe', symbol: this.currentSymbol, tf: this.currentTf });
  }

  setReplayActive(active: boolean): void {
    this.replayActive = active;
    this.send({ type: 'replay', active });
  }

  setWatchlistActive(active: boolean): void {
    const next = Boolean(active);
    if (this.watchlistActive === next) return;
    this.watchlistActive = next;
    this.send({ type: 'watchlist', active: next });
  }

  setTabVisible(visible: boolean): void {
    const next = Boolean(visible);
    if (this.tabVisible === next) return;
    this.tabVisible = next;
    this.send({ type: 'visibility', visible: next });
  }

  onStatus(cb: (status: Mt5Status) => void): Unsubscribe {
    this.statusListeners.add(cb);
    return () => this.statusListeners.delete(cb);
  }

  onWatchlist(cb: (items: WatchlistTick[]) => void): Unsubscribe {
    this.watchlistListeners.add(cb);
    return () => this.watchlistListeners.delete(cb);
  }

  onSymbolMeta(cb: (symbol: string) => void): Unsubscribe {
    this.symbolMetaListeners.add(cb);
    return () => this.symbolMetaListeners.delete(cb);
  }

  hasDigits(symbol: string): boolean {
    return this.digitsBySymbol.has(stripProviderPrefix(symbol));
  }

  getDigits(symbol: string): number {
    return this.digitsBySymbol.get(stripProviderPrefix(symbol)) ?? 5;
  }

  setDigits(symbol: string, digits: number): void {
    const clean = stripProviderPrefix(symbol);
    const prev = this.digitsBySymbol.get(clean);
    this.digitsBySymbol.set(clean, digits);
    if (prev !== digits) {
      for (const cb of this.symbolMetaListeners) cb(clean);
    }
  }

  getDescription(symbol: string): string | null {
    return this.descriptionBySymbol.get(stripProviderPrefix(symbol)) ?? null;
  }

  setDescription(symbol: string, description: string | null | undefined): void {
    const clean = stripProviderPrefix(symbol);
    const trimmed = typeof description === 'string' ? description.trim() : '';
    if (!trimmed) return;
    const prev = this.descriptionBySymbol.get(clean);
    if (prev === trimmed) return;
    this.descriptionBySymbol.set(clean, trimmed);
    for (const cb of this.symbolMetaListeners) cb(clean);
  }

  setLatestBar(symbol: string, tf: string, bar: OHLCV): void {
    this.latestBarByMarket.set(`${stripProviderPrefix(symbol)}\0${tf}`, bar);
  }

  getLatestBar(symbol: string, tf: string): OHLCV | null {
    return this.latestBarByMarket.get(`${stripProviderPrefix(symbol)}\0${tf}`) ?? null;
  }

  setSeriesBars(symbol: string, tf: string, bars: OHLCV[]): void {
    const key = `${stripProviderPrefix(symbol)}\0${tf}`;
    if (this.seriesBarsByMarket.has(key)) this.seriesBarsByMarket.delete(key);
    this.seriesBarsByMarket.set(key, bars);
    while (this.seriesBarsByMarket.size > 3) {
      const oldestKey = this.seriesBarsByMarket.keys().next().value;
      if (oldestKey !== undefined) this.seriesBarsByMarket.delete(oldestKey);
      else break;
    }
    if (bars.length > 0) {
      this.latestBarByMarket.set(key, bars[bars.length - 1]);
    }
  }

  getBarAtOrBefore(symbol: string, tf: string, timeMs: number): OHLCV | null {
    const bars = this.seriesBarsByMarket.get(`${stripProviderPrefix(symbol)}\0${tf}`);
    if (!bars || bars.length === 0) return null;
    let lo = 0;
    let hi = bars.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (bars[mid].time <= timeMs) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans >= 0 ? bars[ans] : null;
  }

  getLatestTick(symbol: string): LiveTickQuote | null {
    return this.latestTickBySymbol.get(stripProviderPrefix(symbol)) ?? null;
  }

  onTick(cb: (tick: LiveTickQuote) => void): Unsubscribe {
    this.tickListeners.add(cb);
    return () => this.tickListeners.delete(cb);
  }

  onCacheClear(cb: () => void): Unsubscribe {
    this.cacheClearHandlers.add(cb);
    return () => this.cacheClearHandlers.delete(cb);
  }

  clearAllCaches(): void {
    this.digitsBySymbol.clear();
    this.descriptionBySymbol.clear();
    this.latestBarByMarket.clear();
    this.seriesBarsByMarket.clear();
    this.latestTickBySymbol.clear();
    for (const entry of this.barListeners) {
      entry.lastEmittedSig = '';
    }
    for (const cb of this.cacheClearHandlers) {
      cb();
    }
  }

  subscribeBars(symbol: string, tf: string, onBar: (bar: OHLCV) => void): Unsubscribe {
    const cleanSym = stripProviderPrefix(symbol);
    this.setActiveMarket(cleanSym, tf);
    const entry = { symbol: cleanSym, tf, lastEmittedSig: '', onBar };
    this.barListeners.add(entry);
    return () => {
      this.barListeners.delete(entry);
    };
  }

  destroy(): void {
    this.destroyed = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}

function dedupSortBars(bars: OHLCV[]): OHLCV[] {
  if (bars.length <= 1) return bars;
  let strictAsc = true;
  for (let i = 1; i < bars.length; i += 1) {
    if (bars[i].time <= bars[i - 1].time) {
      strictAsc = false;
      break;
    }
  }
  if (strictAsc) return bars;
  const dedup = new Map<number, OHLCV>();
  for (const b of bars) {
    dedup.set(b.time, b);
  }
  return Array.from(dedup.values()).sort((a, b) => a.time - b.time);
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface RawChartingProviderOptions {
  onRangeError?: () => void;
  onColdSyncing?: (symbol: string) => void;
  getSupportedTimeframes?: () => string[];
}

export function createRawChartingDataProvider(
  liveBridge: RawChartingLiveBridge,
  opts?: RawChartingProviderOptions,
): DataProvider {
  // Lightweight LRU cache for recent (symbol, tf) series so switching back is near-instant.
  const MAX_CACHED_SERIES = 6;
  const MAX_CACHED_SERIES_BARS = 3000;
  const FIRST_PAINT_BATCH = 150;
  const PROGRESSIVE_SETTLE_MS = 60;
  const COLD_RETRY_DELAYS_MS = [200, 350, 500, 750, 1000, 1200];
  const seriesCache = new Map<string, { bars: OHLCV[]; digits: number }>();
  let activeFetchAbort: AbortController | null = null;

  const beginPrimaryAbortController = (external?: AbortSignal): { controller: AbortController; cleanup: () => void } => {
    activeFetchAbort?.abort();
    const controller = new AbortController();
    activeFetchAbort = controller;
    if (!external) {
      return { controller, cleanup: () => {} };
    }
    if (external.aborted) {
      controller.abort();
      return { controller, cleanup: () => {} };
    }
    const onExternalAbort = () => controller.abort();
    external.addEventListener('abort', onExternalAbort, { once: true });
    return {
      controller,
      cleanup: () => external.removeEventListener('abort', onExternalAbort),
    };
  };

  const cacheSeries = (key: string, bars: OHLCV[], digits: number) => {
    const bounded =
      bars.length > MAX_CACHED_SERIES_BARS ? bars.slice(-MAX_CACHED_SERIES_BARS) : bars;
    if (bounded.length > 0) {
      const [sym, tf] = key.split('\0');
      if (sym && tf) liveBridge.setSeriesBars(sym, tf, bounded);
    }
    if (seriesCache.has(key)) seriesCache.delete(key);
    seriesCache.set(key, { bars: bounded, digits });
    while (seriesCache.size > MAX_CACHED_SERIES) {
      const oldestKey = seriesCache.keys().next().value;
      if (oldestKey !== undefined) seriesCache.delete(oldestKey);
      else break;
    }
  };

  liveBridge.onCacheClear(() => {
    activeFetchAbort?.abort();
    seriesCache.clear();
  });

  const resolveSupportedTimeframes = (): string[] =>
    opts?.getSupportedTimeframes?.() ?? MT5_STANDARD_TIMEFRAMES.map((t) => t.id);

  return {
    info(): ProviderInfo {
      return {
        name: 'rawcharting',
        displayName: `${latestBrokerName} MT5`,
        supportedTimeframes: resolveSupportedTimeframes(),
        capabilities: {
          enumerate: true,
          stream: true,
          symbolInfo: true,
        },
      };
    },

    async listSymbols(): Promise<SymbolDescriptor[]> {
      try {
        const [{ symbols }, { symbols: wl }] = await Promise.all([
          api.getSymbols(),
          api.getWatchlist(),
        ]);
        const map = new Map<string, SymbolDescriptor>();
        for (const s of symbols) {
          liveBridge.setDigits(s.name, s.digits);
          liveBridge.setDescription(s.name, s.description);
          map.set(s.name, {
            ticker: s.name,
            description: s.description || s.name,
          });
        }
        for (const sym of wl) {
          if (!map.has(sym)) {
            map.set(sym, { ticker: sym, description: sym });
          }
        }
        return Array.from(map.values());
      } catch {
        return [];
      }
    },

    async getSymbolInfo(ticker: string): Promise<SymbolInfo | undefined> {
      const clean = stripProviderPrefix(ticker);
      let digits = liveBridge.getDigits(clean);
      if (!liveBridge.hasDigits(clean)) {
        try {
          const info = await api.selectSymbol(clean);
          digits = info.digits;
          liveBridge.setDigits(clean, digits);
          liveBridge.setDescription(clean, info.description);
        } catch {
          // fallback to cached digits
        }
      }
      const mintick = Math.pow(10, -digits);
      return {
        ticker: clean,
        timezone: resolveMt5ExchangeZone(),
        session: '24x7',
        mintick,
        volume: true,
        timeframes: {
          finest: '1s',
          default: '1h',
          list: resolveSupportedTimeframes(),
        },
      };
    },

    async getBars(ticker: string, timeframe: string, range: BarRange): Promise<OHLCV[]> {
      const clean = stripProviderPrefix(ticker);
      const toMs = typeof range.to === 'number' && Number.isFinite(range.to) ? range.to : undefined;
      const minLimit = toMs === undefined && range.from === undefined ? 100 : 1;
      let count = 5000;
      if (range.limit) {
        count = Math.min(Math.max(range.limit, minLimit), 50000);
      } else if (typeof range.from === 'number' && toMs !== undefined) {
        const est = Math.ceil(Math.max(0, toMs - range.from) / timeframeToMs(timeframe)) + 5;
        count = Math.min(Math.max(est, 10), 50000);
      }
      const cacheKey = `${clean}\0${timeframe}`;
      const cached = seriesCache.get(cacheKey);

      let mergedBars: OHLCV[];
      if (toMs === undefined && range.from === undefined && cached && cached.bars.length >= count) {
        // Fast path: we already have enough history for this (symbol, tf); fetch only recent tail bars.
        const tailRes = await api.getBars(clean, timeframe, 60);
        liveBridge.setDigits(clean, tailRes.digits);
        mergedBars = dedupSortBars([...cached.bars, ...tailRes.bars]);
        cacheSeries(cacheKey, mergedBars, tailRes.digits);
      } else {
        let signal: AbortSignal | undefined;
        let cleanup = () => {};
        if (toMs === undefined && range.from === undefined) {
          const linked = beginPrimaryAbortController();
          signal = linked.controller.signal;
          cleanup = linked.cleanup;
        }
        try {
          let res: BarsResponse;
          if (toMs !== undefined) {
            try {
              res = await api.getBars(clean, timeframe, count, toMs, signal);
            } catch (err) {
              if (signal?.aborted) throw err;
              const ok = await abortableDelay(250, signal);
              if (!ok) throw err;
              try {
                res = await api.getBars(clean, timeframe, count, toMs, signal);
              } catch (retryErr) {
                opts?.onRangeError?.();
                throw retryErr;
              }
            }
          } else {
            res = await api.getBars(clean, timeframe, count, toMs, signal);
          }
          liveBridge.setDigits(clean, res.digits);

          const allMerged = dedupSortBars([...(cached?.bars ?? []), ...res.bars]);
          if (allMerged.length > 0) {
            cacheSeries(cacheKey, allMerged, res.digits);
          }

          // Return only the newly requested slice when paging older history (`toMs`) or tail (`from`).
          mergedBars = res.bars;
        } finally {
          cleanup();
        }
      }

      let bars = mergedBars;
      if (typeof range.from === 'number') {
        bars = bars.filter((b) => b.time >= range.from!);
      }
      if (toMs !== undefined) {
        bars = bars.filter((b) => b.time <= toMs);
      }

      return dedupSortBars(bars);
    },

    async getBarsProgressive(
      ticker: string,
      timeframe: string,
      range: BarRange,
      onBatch: (bars: OHLCV[]) => void,
      progOpts?: { signal?: AbortSignal },
    ): Promise<OHLCV[]> {
      const clean = stripProviderPrefix(ticker);
      const count = range.limit ? Math.min(Math.max(range.limit, 100), 50000) : 2000;
      const cacheKey = `${clean}\0${timeframe}`;
      const cached = seriesCache.get(cacheKey);
      const { controller, cleanup } = beginPrimaryAbortController(progOpts?.signal);
      const signal = controller.signal;

      try {
        if (cached && cached.bars.length >= count) {
          const tailRes = await api.getBars(clean, timeframe, 60, undefined, signal);
          liveBridge.setDigits(clean, tailRes.digits);
          const merged = dedupSortBars([...cached.bars, ...tailRes.bars]);
          cacheSeries(cacheKey, merged, tailRes.digits);
          return merged.slice(-count);
        }

        const firstCount = Math.min(count, FIRST_PAINT_BATCH);
        const minPaintBars = Math.min(firstCount, 20);
        let firstRes: BarsResponse | null = null;
        let firstBars: OHLCV[] = [];
        let lastErr: unknown = null;

        for (let attempt = 0; attempt <= COLD_RETRY_DELAYS_MS.length; attempt++) {
          if (signal.aborted) return [];
          try {
            const candidate = await api.getBars(clean, timeframe, firstCount, undefined, signal);
            if (signal.aborted) return [];
            liveBridge.setDigits(clean, candidate.digits);
            const sorted = dedupSortBars(candidate.bars);
            firstRes = candidate;
            firstBars = sorted;
            lastErr = null;
            if (sorted.length >= minPaintBars || attempt === COLD_RETRY_DELAYS_MS.length) {
              break;
            }
          } catch (err: any) {
            if (signal.aborted) return [];
            const status = typeof err?.status === 'number' ? err.status : 0;
            const msg = String(err?.message || '');
            if (
              (status >= 400 && status < 500) ||
              /not running|not logged in|does not exist|disconnected|unreachable|unsupported timeframe|invalid_timeframe|invalid timeframe/i.test(
                msg,
              )
            ) {
              throw err;
            }
            lastErr = err;
            if (attempt === COLD_RETRY_DELAYS_MS.length) {
              throw err;
            }
          }

          if (attempt === 0) {
            opts?.onColdSyncing?.(clean);
          }
          const ok = await abortableDelay(COLD_RETRY_DELAYS_MS[attempt], signal);
          if (!ok) return [];
        }

        if (signal.aborted || !firstRes || firstBars.length === 0) {
          if (lastErr) throw lastErr;
          return firstBars;
        }

        // Paint recent candles immediately so switching never stalls on a blank screen.
        const initialMerged = dedupSortBars([...(cached?.bars ?? []), ...firstBars]);
        cacheSeries(cacheKey, initialMerged, firstRes.digits);
        onBatch(firstBars);

        if (firstBars.length >= count) {
          return initialMerged.slice(-count);
        }

        // Short settle pause lets rapid timeframe clicks skip deep history downloads.
        const settleMs = firstBars.length < firstCount - 5 ? 280 : PROGRESSIVE_SETTLE_MS;
        const stillActive = await abortableDelay(settleMs, signal);
        if (!stillActive) {
          return [];
        }

        try {
          const fullRes = await api.getBars(
            clean,
            timeframe,
            count,
            undefined,
            signal,
          );
          if (signal.aborted) {
            return [];
          }
          const combined = dedupSortBars([...(cached?.bars ?? []), ...firstBars, ...fullRes.bars]);
          if (combined.length > 0) {
            cacheSeries(cacheKey, combined, fullRes.digits);
          }
          return combined.slice(-count);
        } catch (fullErr) {
          if (signal.aborted) return [];
          // First batch already painted; keep the chart visible instead of wiping it to blank.
          return initialMerged.slice(-count);
        }
      } catch (err) {
        if (signal.aborted) {
          return [];
        }
        throw err;
      } finally {
        cleanup();
      }
    },

    subscribe(ticker: string, timeframe: string, onBar: (bar: OHLCV) => void): Unsubscribe {
      return liveBridge.subscribeBars(ticker, timeframe, onBar);
    },
  };
}
