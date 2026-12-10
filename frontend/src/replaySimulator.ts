import type { OHLCV } from '@luxalgo/vela';
import {
  computeBrokerSwapPerLotNightUsd,
  computeGrossPnlUsd,
  computeRequiredMarginUsd,
  normalizeBrokerSymbol,
  resolveInstrumentSpec,
  roundCents,
  roundToDigits,
  serverRolloverDayIndex,
  swapMultiplierForServerDay,
  weekdayShortName,
  type InstrumentSpec,
  type QuoteRateLookup,
} from './replayBrokerSpecs';

export type OrderSide = 'BUY' | 'SELL';
export type TradeCloseReason = 'Manual' | 'SL' | 'TP' | 'SO';

export interface ReplaySimConfig {
  initialBalance: number;
  commissionPerLot: number;
  leverage: number;
  useBrokerMarketSpecs: boolean;
  spreadPoints: number;
  swapLongPerLot: number;
  swapShortPerLot: number;
  defaultLots: number;
}

export interface ReplayPosition {
  id: number;
  symbol: string;
  cleanSymbol: string;
  digits: number;
  side: OrderSide;
  lots: number;
  openTime: number;
  openPrice: number;
  sl: number | null;
  tp: number | null;
  commissionUsd: number;
  swapUsd: number;
  marginUsd: number;
  currentPrice: number;
  floatingGrossUsd: number;
  netPnlUsd: number;
  lastSwapDay: number;
  lastSwapTime: number;
  openedOnBarTime: number;
  lastGapCheckedBarTime: number;
  lastStepCheckedBarTime: number;
  lastEvaluatedBarTime: number;
  lastEvaluatedBid: number;
}

export interface ReplayClosedTrade {
  id: number;
  symbol: string;
  cleanSymbol: string;
  digits: number;
  side: OrderSide;
  lots: number;
  openTime: number;
  closeTime: number;
  openPrice: number;
  closePrice: number;
  sl: number | null;
  tp: number | null;
  commissionUsd: number;
  swapUsd: number;
  grossPnlUsd: number;
  netPnlUsd: number;
  reason: TradeCloseReason;
}

export interface ReplayAccountSnapshot {
  config: ReplaySimConfig;
  balance: number;
  equity: number;
  floatingGrossUsd: number;
  floatingSwapUsd: number;
  floatingNetUsd: number;
  usedMargin: number;
  freeMargin: number;
  marginLevelPct: number | null;
  realizedNetUsd: number;
  totalCommissionUsd: number;
  totalSwapUsd: number;
  winCount: number;
  lossCount: number;
  winRatePct: number | null;
  openPositions: readonly ReplayPosition[];
  closedTrades: readonly ReplayClosedTrade[];
}

export interface ReplaySimEvent {
  kind: 'opened' | 'modified' | 'closed' | 'settings' | 'reset';
  message: string;
  trade?: ReplayClosedTrade;
  position?: ReplayPosition;
}

interface PersistedReplaySimState {
  config: ReplaySimConfig;
  balance: number;
  nextId: number;
  openPositions: ReplayPosition[];
  closedTrades: ReplayClosedTrade[];
}

export const REPLAY_SIM_STORAGE_KEY = 'rawcharting_replay_sim_v1';
export const LIVE_DEMO_SIM_STORAGE_KEY = 'rawcharting_live_demo_sim_v1';

export const DEFAULT_SIM_CONFIG: ReplaySimConfig = {
  initialBalance: 1000,
  commissionPerLot: 8,
  leverage: 500,
  useBrokerMarketSpecs: true,
  spreadPoints: 10,
  swapLongPerLot: -4.5,
  swapShortPerLot: -1.5,
  defaultLots: 0.1,
};

function finiteOr(val: unknown, fallback: number): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

export function sanitizeSimConfig(raw?: Partial<ReplaySimConfig> | null): ReplaySimConfig {
  return {
    initialBalance: Math.max(10, roundCents(finiteOr(raw?.initialBalance, DEFAULT_SIM_CONFIG.initialBalance))),
    commissionPerLot: Math.max(0, roundCents(finiteOr(raw?.commissionPerLot, DEFAULT_SIM_CONFIG.commissionPerLot))),
    leverage: Math.max(1, Math.min(2000, Math.round(finiteOr(raw?.leverage, DEFAULT_SIM_CONFIG.leverage)))),
    useBrokerMarketSpecs:
      typeof raw?.useBrokerMarketSpecs === 'boolean'
        ? raw.useBrokerMarketSpecs
        : DEFAULT_SIM_CONFIG.useBrokerMarketSpecs,
    spreadPoints: Math.max(0, Math.min(5000, finiteOr(raw?.spreadPoints, DEFAULT_SIM_CONFIG.spreadPoints))),
    swapLongPerLot: roundCents(finiteOr(raw?.swapLongPerLot, DEFAULT_SIM_CONFIG.swapLongPerLot)),
    swapShortPerLot: roundCents(finiteOr(raw?.swapShortPerLot, DEFAULT_SIM_CONFIG.swapShortPerLot)),
    defaultLots: Math.max(0.01, Math.min(100, roundCents(finiteOr(raw?.defaultLots, DEFAULT_SIM_CONFIG.defaultLots)))),
  };
}

export function validateStopLevels(params: {
  side: OrderSide;
  bid: number;
  ask: number;
  sl: number | null;
  tp: number | null;
}): { ok: true } | { ok: false; message: string } {
  const { side, bid, ask, sl, tp } = params;
  const eps = 1e-9;

  if (sl !== null) {
    if (!Number.isFinite(sl) || sl <= 0) {
      return { ok: false, message: 'Stop Loss must be a positive price.' };
    }
    if (side === 'BUY' && sl >= bid - eps) {
      return { ok: false, message: 'BUY Stop Loss must be below current Bid.' };
    }
    if (side === 'SELL' && sl <= ask + eps) {
      return { ok: false, message: 'SELL Stop Loss must be above current Ask.' };
    }
  }

  if (tp !== null) {
    if (!Number.isFinite(tp) || tp <= 0) {
      return { ok: false, message: 'Take Profit must be a positive price.' };
    }
    if (side === 'BUY' && tp <= bid + eps) {
      return { ok: false, message: 'BUY Take Profit must be above current Bid.' };
    }
    if (side === 'SELL' && tp >= ask - eps) {
      return { ok: false, message: 'SELL Take Profit must be below current Ask.' };
    }
  }

  return { ok: true };
}

export function evaluateTargetImpact(params: {
  side: OrderSide;
  lots: number;
  entryPrice: number;
  targetPrice: number;
  spec: InstrumentSpec;
  currentBid: number;
  lookupRate: QuoteRateLookup;
}): { pips: number; usd: number } {
  const { side, lots, entryPrice, targetPrice, spec, currentBid, lookupRate } = params;
  const sign = side === 'BUY' ? 1 : -1;
  const diff = (targetPrice - entryPrice) * sign;
  const pips = diff / spec.pipSize;
  const usd = computeGrossPnlUsd(side, lots, entryPrice, targetPrice, spec, currentBid, lookupRate);
  return {
    pips: Math.round(pips * 10) / 10,
    usd: roundCents(usd),
  };
}

export class ReplayAccountSimulator {
  private readonly storageKey: string;
  private config: ReplaySimConfig;
  private balance: number;
  private nextId = 1001;
  private openPositions: ReplayPosition[] = [];
  private closedTrades: ReplayClosedTrade[] = [];
  private lastBidBySymbol = new Map<string, number>();
  private lastTimeBySymbol = new Map<string, number>();
  private listeners = new Set<(snap: ReplayAccountSnapshot, ev?: ReplaySimEvent) => void>();

  constructor(storageKey: string = REPLAY_SIM_STORAGE_KEY) {
    this.storageKey = storageKey;
    const loaded = this.loadState();
    this.config = loaded.config;
    this.balance = loaded.balance;
    this.nextId = loaded.nextId;
    this.openPositions = loaded.openPositions;
    this.closedTrades = loaded.closedTrades;
  }

  private loadState(): PersistedReplaySimState {
    try {
      const raw = localStorage.getItem(this.storageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedReplaySimState>;
        const config = sanitizeSimConfig(parsed?.config);
        const balance = roundCents(finiteOr(parsed?.balance, config.initialBalance));
        const nextId = Math.max(1001, Math.round(finiteOr(parsed?.nextId, 1001)));
        const openPositions = Array.isArray(parsed?.openPositions) ? parsed.openPositions : [];
        const closedTrades = Array.isArray(parsed?.closedTrades) ? parsed.closedTrades : [];
        return { config, balance, nextId, openPositions, closedTrades };
      }
    } catch {
      // ignore corrupted storage
    }
    return {
      config: { ...DEFAULT_SIM_CONFIG },
      balance: DEFAULT_SIM_CONFIG.initialBalance,
      nextId: 1001,
      openPositions: [],
      closedTrades: [],
    };
  }

  private lastPersistMs = 0;

  private persist(force = true): void {
    const now = Date.now();
    if (!force && now - this.lastPersistMs < 3000) {
      return;
    }
    try {
      const payload: PersistedReplaySimState = {
        config: this.config,
        balance: this.balance,
        nextId: this.nextId,
        openPositions: this.openPositions,
        closedTrades: this.closedTrades.slice(0, 250),
      };
      localStorage.setItem(this.storageKey, JSON.stringify(payload));
      this.lastPersistMs = now;
    } catch {
      // ignore storage quota failures
    }
  }

  onChange(cb: (snap: ReplayAccountSnapshot, ev?: ReplaySimEvent) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private notify(ev?: ReplaySimEvent, forcePersist = true): void {
    this.persist(forcePersist);
    const snap = this.getSnapshot();
    for (const cb of this.listeners) cb(snap, ev);
  }

  getConfig(): ReplaySimConfig {
    return { ...this.config };
  }

  getEffectiveSpreadPoints(
    spec: InstrumentSpec,
    liveQuote?: { bid: number; ask: number } | null,
  ): number {
    if (this.config.useBrokerMarketSpecs) {
      if (
        liveQuote &&
        Number.isFinite(liveQuote.bid) &&
        Number.isFinite(liveQuote.ask) &&
        liveQuote.bid > 0 &&
        liveQuote.ask >= liveQuote.bid &&
        spec.point > 0
      ) {
        return Math.max(0, Math.round((liveQuote.ask - liveQuote.bid) / spec.point));
      }
      if (spec.mt5SpreadPoints !== null) {
        return spec.mt5SpreadPoints;
      }
    }
    return this.config.spreadPoints;
  }

  getSpreadPrice(spec: InstrumentSpec, bid?: number, askOverride?: number | null): number {
    if (
      this.config.useBrokerMarketSpecs &&
      typeof bid === 'number' &&
      typeof askOverride === 'number' &&
      Number.isFinite(bid) &&
      Number.isFinite(askOverride) &&
      bid > 0 &&
      askOverride >= bid
    ) {
      return Math.max(0, roundToDigits(askOverride, spec.digits) - roundToDigits(bid, spec.digits));
    }
    return this.getEffectiveSpreadPoints(spec) * spec.point;
  }

  getPairSummary(params: {
    symbol: string;
    bid: number;
    ask?: number | null;
    digitsHint?: number | null;
    lookupRate: QuoteRateLookup;
  }) {
    const spec = resolveInstrumentSpec(params.symbol, params.digitsHint);
    const refBid = params.bid > 0 ? params.bid : 1;
    const liveQuote =
      typeof params.ask === 'number' && Number.isFinite(params.ask) && params.bid > 0
        ? { bid: params.bid, ask: params.ask }
        : null;
    const spreadPoints = this.getEffectiveSpreadPoints(spec, liveQuote);
    const pipValue1LotUsd = roundCents(
      computeGrossPnlUsd('BUY', 1, refBid, refBid + spec.pipSize, spec, refBid, params.lookupRate),
    );
    const tenPipMoveUsd = roundCents(
      computeGrossPnlUsd('BUY', 1, refBid, refBid + spec.pipSize * 10, spec, refBid, params.lookupRate),
    );
    const swapLongUsdNight =
      this.config.useBrokerMarketSpecs && spec.hasBrokerSpec
        ? roundCents(computeBrokerSwapPerLotNightUsd('BUY', refBid, refBid, spec, params.lookupRate))
        : this.config.swapLongPerLot;
    const swapShortUsdNight =
      this.config.useBrokerMarketSpecs && spec.hasBrokerSpec
        ? roundCents(computeBrokerSwapPerLotNightUsd('SELL', refBid, refBid, spec, params.lookupRate))
        : this.config.swapShortPerLot;
    return {
      spec,
      spreadPoints,
      pipValue1LotUsd,
      tenPipMoveUsd,
      swapLongUsdNight,
      swapShortUsdNight,
      tripleDayLabel: weekdayShortName(spec.swapRollover3Days),
    };
  }

  getQuotes(
    symbol: string,
    bid: number,
    digitsHint?: number | null,
    askOverride?: number | null,
  ): {
    spec: InstrumentSpec;
    bid: number;
    ask: number;
    spreadPrice: number;
  } {
    const spec = resolveInstrumentSpec(symbol, digitsHint);
    const cleanBid = roundToDigits(bid, spec.digits);
    const spreadPrice = this.getSpreadPrice(spec, cleanBid, askOverride);
    const ask =
      this.config.useBrokerMarketSpecs &&
      typeof askOverride === 'number' &&
      Number.isFinite(askOverride) &&
      askOverride >= cleanBid
        ? roundToDigits(askOverride, spec.digits)
        : roundToDigits(cleanBid + spreadPrice, spec.digits);
    return { spec, bid: cleanBid, ask, spreadPrice };
  }

  getSnapshot(): ReplayAccountSnapshot {
    let floatingGrossUsd = 0;
    let floatingSwapUsd = 0;
    let usedMargin = 0;
    let openCommission = 0;

    for (const p of this.openPositions) {
      floatingGrossUsd += p.floatingGrossUsd;
      floatingSwapUsd += p.swapUsd;
      usedMargin += p.marginUsd;
      openCommission += p.commissionUsd;
    }

    let realizedNetUsd = 0;
    let closedCommission = 0;
    let closedSwap = 0;
    let winCount = 0;
    let lossCount = 0;

    for (const t of this.closedTrades) {
      realizedNetUsd += t.netPnlUsd;
      closedCommission += t.commissionUsd;
      closedSwap += t.swapUsd;
      if (t.netPnlUsd > 0) winCount += 1;
      else if (t.netPnlUsd < 0) lossCount += 1;
    }

    const totalClosed = winCount + lossCount;
    const floatingNetUsd = roundCents(floatingGrossUsd + floatingSwapUsd - openCommission);
    const equity = roundCents(this.balance + floatingGrossUsd + floatingSwapUsd);
    const roundedUsedMargin = roundCents(usedMargin);
    const freeMargin = roundCents(equity - roundedUsedMargin);
    const marginLevelPct =
      roundedUsedMargin > 0 ? Math.round((equity / roundedUsedMargin) * 1000) / 10 : null;

    return {
      config: { ...this.config },
      balance: roundCents(this.balance),
      equity,
      floatingGrossUsd: roundCents(floatingGrossUsd),
      floatingSwapUsd: roundCents(floatingSwapUsd),
      floatingNetUsd,
      usedMargin: roundedUsedMargin,
      freeMargin,
      marginLevelPct,
      realizedNetUsd: roundCents(realizedNetUsd),
      totalCommissionUsd: roundCents(openCommission + closedCommission),
      totalSwapUsd: roundCents(floatingSwapUsd + closedSwap),
      winCount,
      lossCount,
      winRatePct: totalClosed > 0 ? Math.round((winCount / totalClosed) * 1000) / 10 : null,
      openPositions: this.openPositions.map((p) => ({ ...p })),
      closedTrades: this.closedTrades.map((t) => ({ ...t })),
    };
  }

  updateSettings(
    patch: Partial<ReplaySimConfig> & { liveBalance?: number },
    lookupRate?: QuoteRateLookup,
  ): void {
    const prev = this.config;
    const next = sanitizeSimConfig({ ...prev, ...patch });
    this.config = next;

    if (typeof patch.liveBalance === 'number' && Number.isFinite(patch.liveBalance) && patch.liveBalance >= 0) {
      this.balance = roundCents(patch.liveBalance);
      if (this.openPositions.length === 0 && this.closedTrades.length === 0) {
        this.config.initialBalance = this.balance;
      }
    } else if (
      patch.initialBalance !== undefined &&
      this.openPositions.length === 0 &&
      this.closedTrades.length === 0
    ) {
      this.balance = next.initialBalance;
    }

    if (next.leverage !== prev.leverage && lookupRate) {
      for (const pos of this.openPositions) {
        const spec = resolveInstrumentSpec(pos.symbol, pos.digits);
        pos.marginUsd = roundCents(
          computeRequiredMarginUsd(pos.lots, pos.openPrice, this.config.leverage, spec, lookupRate),
        );
      }
    }

    this.notify({
      kind: 'settings',
      message: `Account updated: Balance $${this.balance.toFixed(2)}, Comm $${this.config.commissionPerLot.toFixed(2)}/lot`,
    });
  }

  setDefaultLots(lots: number): void {
    const clean = Math.max(0.01, Math.min(100, roundCents(lots)));
    if (clean === this.config.defaultLots) return;
    this.config.defaultLots = clean;
    this.notify();
  }

  resetAccount(): void {
    this.config = {
      ...DEFAULT_SIM_CONFIG,
      defaultLots: this.config.defaultLots,
    };
    this.balance = this.config.initialBalance;
    this.openPositions = [];
    this.closedTrades = [];
    this.nextId = 1001;
    this.notify({
      kind: 'reset',
      message: `Account reset to $${this.balance.toFixed(2)} (defaults restored)`,
    });
  }

  placeMarketOrder(params: {
    side: OrderSide;
    lots: number;
    sl?: number | null;
    tp?: number | null;
    symbol: string;
    digits?: number | null;
    bid: number;
    askOverride?: number | null;
    marketTime: number;
    openedOnBarTime?: number;
    lookupRate: QuoteRateLookup;
  }): { ok: true; position: ReplayPosition } | { ok: false; error: string } {
    const cleanLots = roundCents(params.lots);
    if (!Number.isFinite(cleanLots) || cleanLots < 0.01) {
      return { ok: false, error: 'Lot size must be at least 0.01.' };
    }
    if (!Number.isFinite(params.bid) || params.bid <= 0) {
      return { ok: false, error: 'Waiting for current candle price.' };
    }

    const { spec, bid, ask } = this.getQuotes(params.symbol, params.bid, params.digits, params.askOverride);
    const sl =
      typeof params.sl === 'number' && Number.isFinite(params.sl) && params.sl > 0
        ? roundToDigits(params.sl, spec.digits)
        : null;
    const tp =
      typeof params.tp === 'number' && Number.isFinite(params.tp) && params.tp > 0
        ? roundToDigits(params.tp, spec.digits)
        : null;

    const validStops = validateStopLevels({ side: params.side, bid, ask, sl, tp });
    if (!validStops.ok) {
      return { ok: false, error: validStops.message };
    }

    const entryPrice = params.side === 'BUY' ? ask : bid;
    const markExit = params.side === 'BUY' ? bid : ask;
    const commissionUsd = roundCents(cleanLots * this.config.commissionPerLot);
    const marginUsd = roundCents(
      computeRequiredMarginUsd(cleanLots, entryPrice, this.config.leverage, spec, params.lookupRate),
    );

    const snap = this.getSnapshot();
    const freeAfterCommission = snap.freeMargin - commissionUsd;
    if (freeAfterCommission < marginUsd) {
      return {
        ok: false,
        error: `Insufficient free margin: need $${(marginUsd + commissionUsd).toFixed(2)}, available $${Math.max(0, snap.freeMargin).toFixed(2)}.`,
      };
    }

    const floatingGrossUsd = roundCents(
      computeGrossPnlUsd(params.side, cleanLots, entryPrice, markExit, spec, bid, params.lookupRate),
    );
    const netPnlUsd = roundCents(floatingGrossUsd - commissionUsd);

    this.balance = roundCents(this.balance - commissionUsd);
    const marketTime = Number.isFinite(params.marketTime) ? params.marketTime : Date.now();
    const openedBarTime =
      typeof params.openedOnBarTime === 'number' && Number.isFinite(params.openedOnBarTime)
        ? params.openedOnBarTime
        : marketTime;
    const position: ReplayPosition = {
      id: this.nextId++,
      symbol: params.symbol,
      cleanSymbol: spec.cleanSymbol,
      digits: spec.digits,
      side: params.side,
      lots: cleanLots,
      openTime: marketTime,
      openPrice: entryPrice,
      sl,
      tp,
      commissionUsd,
      swapUsd: 0,
      marginUsd,
      currentPrice: markExit,
      floatingGrossUsd,
      netPnlUsd,
      lastSwapDay: serverRolloverDayIndex(marketTime),
      lastSwapTime: marketTime,
      openedOnBarTime: openedBarTime,
      lastGapCheckedBarTime: openedBarTime,
      lastStepCheckedBarTime: openedBarTime,
      lastEvaluatedBarTime: marketTime,
      lastEvaluatedBid: bid,
    };

    this.openPositions.unshift(position);
    this.lastBidBySymbol.set(spec.cleanSymbol, bid);
    this.lastTimeBySymbol.set(spec.cleanSymbol, marketTime);

    this.notify({
      kind: 'opened',
      position: { ...position },
      message: `${params.side} ${cleanLots.toFixed(2)} ${spec.cleanSymbol} @ ${entryPrice.toFixed(spec.digits)} (Comm -$${commissionUsd.toFixed(2)})`,
    });
    return { ok: true, position };
  }

  modifyPosition(params: {
    id: number;
    sl?: number | null;
    tp?: number | null;
    currentBid?: number | null;
    askOverride?: number | null;
  }): { ok: true } | { ok: false; error: string } {
    const pos = this.openPositions.find((p) => p.id === params.id);
    if (!pos) return { ok: false, error: 'Position not found.' };

    const spec = resolveInstrumentSpec(pos.symbol, pos.digits);
    const refBid =
      typeof params.currentBid === 'number' && params.currentBid > 0
        ? params.currentBid
        : (this.lastBidBySymbol.get(pos.cleanSymbol) ??
          (pos.side === 'BUY' ? pos.currentPrice : pos.currentPrice - this.getSpreadPrice(spec)));
    const { bid, ask } = this.getQuotes(pos.symbol, refBid, pos.digits, params.askOverride);

    const nextSl =
      params.sl === undefined
        ? pos.sl
        : params.sl === null
          ? null
          : roundToDigits(params.sl, spec.digits);
    const nextTp =
      params.tp === undefined
        ? pos.tp
        : params.tp === null
          ? null
          : roundToDigits(params.tp, spec.digits);

    const valid = validateStopLevels({
      side: pos.side,
      bid,
      ask,
      sl: nextSl,
      tp: nextTp,
    });
    if (!valid.ok) {
      return { ok: false, error: valid.message };
    }

    pos.sl = nextSl;
    pos.tp = nextTp;
    this.notify({
      kind: 'modified',
      position: { ...pos },
      message: `Updated #${pos.id} ${pos.cleanSymbol} SL/TP`,
    });
    return { ok: true };
  }

  closePosition(
    id: number,
    options?: {
      reason?: TradeCloseReason;
      exitPrice?: number;
      closeTime?: number;
      currentBid?: number;
      askOverride?: number | null;
      lookupRate?: QuoteRateLookup;
    },
  ): ReplayClosedTrade | null {
    const idx = this.openPositions.findIndex((p) => p.id === id);
    if (idx < 0) return null;
    const pos = this.openPositions[idx];
    const spec = resolveInstrumentSpec(pos.symbol, pos.digits);
    const lookup: QuoteRateLookup = options?.lookupRate ?? (() => null);

    const rawBid =
      typeof options?.currentBid === 'number' && options.currentBid > 0
        ? options.currentBid
        : (this.lastBidBySymbol.get(pos.cleanSymbol) ??
          (pos.side === 'BUY' ? pos.currentPrice : pos.currentPrice - this.getSpreadPrice(spec)));
    const { bid, ask } = this.getQuotes(pos.symbol, rawBid, pos.digits, options?.askOverride);
    const defaultExit = pos.side === 'BUY' ? bid : ask;
    const closePrice = roundToDigits(
      typeof options?.exitPrice === 'number' && options.exitPrice > 0 ? options.exitPrice : defaultExit,
      spec.digits,
    );
    const closeTime =
      typeof options?.closeTime === 'number' && Number.isFinite(options.closeTime)
        ? options.closeTime
        : (this.lastTimeBySymbol.get(pos.cleanSymbol) ?? Date.now());

    const grossPnlUsd = roundCents(
      computeGrossPnlUsd(pos.side, pos.lots, pos.openPrice, closePrice, spec, bid, lookup),
    );
    const swapUsd = roundCents(pos.swapUsd);
    const netPnlUsd = roundCents(grossPnlUsd + swapUsd - pos.commissionUsd);

    // Commission was already subtracted from balance at open; settle gross + swap now.
    this.balance = roundCents(this.balance + grossPnlUsd + swapUsd);
    this.openPositions.splice(idx, 1);

    const closed: ReplayClosedTrade = {
      id: pos.id,
      symbol: pos.symbol,
      cleanSymbol: pos.cleanSymbol,
      digits: pos.digits,
      side: pos.side,
      lots: pos.lots,
      openTime: pos.openTime,
      closeTime,
      openPrice: pos.openPrice,
      closePrice,
      sl: pos.sl,
      tp: pos.tp,
      commissionUsd: pos.commissionUsd,
      swapUsd,
      grossPnlUsd,
      netPnlUsd,
      reason: options?.reason ?? 'Manual',
    };
    this.closedTrades.unshift(closed);
    if (this.closedTrades.length > 250) {
      this.closedTrades.length = 250;
    }

    const signStr = netPnlUsd >= 0 ? `+$${netPnlUsd.toFixed(2)}` : `-$${Math.abs(netPnlUsd).toFixed(2)}`;
    this.notify({
      kind: 'closed',
      trade: closed,
      message: `Closed #${closed.id} ${closed.side} ${closed.cleanSymbol} (${closed.reason}) ${signStr}`,
    });
    return closed;
  }

  closeAllPositions(lookupRate?: QuoteRateLookup): void {
    const ids = this.openPositions.map((p) => p.id);
    for (const id of ids) {
      this.closePosition(id, { reason: 'Manual', lookupRate });
    }
  }

  /**
   * Process a replay tick or completed bar: charge overnight swap rollovers across NY 17:00,
   * execute SL/TP hits cleanly without look-ahead, revalue equity/margin, and enforce 50% stop-out.
   */
  processMarketBar(
    bar: OHLCV,
    params: {
      symbol: string;
      digits?: number | null;
      isBarStep: boolean;
      isLiveStream?: boolean;
      skipGapCheck?: boolean;
      skipOlderThanOpen?: boolean;
      askOverride?: number | null;
      lookupRate: QuoteRateLookup;
    },
  ): ReplayClosedTrade[] {
    const cleanSym = normalizeBrokerSymbol(params.symbol);
    this.lastBidBySymbol.set(cleanSym, bar.close);
    this.lastTimeBySymbol.set(cleanSym, bar.time);

    if (this.openPositions.length === 0) {
      return [];
    }

    const closedNow: ReplayClosedTrade[] = [];
    const matching = this.openPositions.filter((p) => p.cleanSymbol === cleanSym);

    for (const pos of matching) {
      if ((params.skipOlderThanOpen || params.isLiveStream) && bar.time < pos.openedOnBarTime) {
        continue;
      }
      const spec = resolveInstrumentSpec(pos.symbol, params.digits ?? pos.digits);
      pos.digits = spec.digits;
      const spread = this.getSpreadPrice(spec, bar.close, params.askOverride);

      // 1) Swap rollover across MT5 server NY 17:00 boundaries
      const currDay = serverRolloverDayIndex(bar.time);
      if (!params.isLiveStream && bar.time < pos.lastSwapTime) {
        // Rewound earlier in history: re-anchor swap clock safely without double charging
        pos.lastSwapDay = currDay;
        pos.lastSwapTime = bar.time;
      } else if (currDay > pos.lastSwapDay) {
        let addedSwap = 0;
        const ratePerLot =
          this.config.useBrokerMarketSpecs && spec.hasBrokerSpec
            ? computeBrokerSwapPerLotNightUsd(pos.side, pos.openPrice, bar.close, spec, params.lookupRate)
            : (pos.side === 'BUY' ? this.config.swapLongPerLot : this.config.swapShortPerLot);
        for (let d = pos.lastSwapDay + 1; d <= currDay; d += 1) {
          const mult = swapMultiplierForServerDay(d, spec.is7DayMarket, spec.swapRollover3Days);
          if (mult > 0 && ratePerLot !== 0) {
            addedSwap += mult * ratePerLot * pos.lots;
          }
        }
        if (addedSwap !== 0) {
          pos.swapUsd = roundCents(pos.swapUsd + addedSwap);
        }
        pos.lastSwapDay = currDay;
        pos.lastSwapTime = bar.time;
      }

      // 2) SL / TP hit checks (respecting order open time so historical wicks never pre-fill)
      const isRewoundBackward = !params.isLiveStream && bar.time < pos.lastEvaluatedBarTime;
      if (isRewoundBackward) {
        pos.lastGapCheckedBarTime = Math.min(pos.lastGapCheckedBarTime ?? bar.time, bar.time);
        pos.lastStepCheckedBarTime = Math.min(pos.lastStepCheckedBarTime ?? bar.time, bar.time);
        pos.lastEvaluatedBid = bar.close;
      }

      const lastGapTime = pos.lastGapCheckedBarTime ?? pos.openedOnBarTime;
      const lastStepTime = pos.lastStepCheckedBarTime ?? pos.openedOnBarTime;
      let hit: { reason: TradeCloseReason; price: number } | null = null;

      if (!params.skipGapCheck && bar.time > pos.openedOnBarTime && bar.time > lastGapTime) {
        pos.lastGapCheckedBarTime = bar.time;
        // Check gap open first
        if (pos.side === 'BUY') {
          if (pos.sl !== null && bar.open <= pos.sl) {
            hit = { reason: 'SL', price: bar.open };
          } else if (pos.tp !== null && bar.open >= pos.tp) {
            hit = { reason: 'TP', price: bar.open };
          }
        } else {
          const openAsk = bar.open + spread;
          if (pos.sl !== null && openAsk >= pos.sl) {
            hit = { reason: 'SL', price: openAsk };
          } else if (pos.tp !== null && openAsk <= pos.tp) {
            hit = { reason: 'TP', price: openAsk };
          }
        }
      }

      // Tick-to-tick path check (accurate intrabar fills + safe on the candle where order was placed)
      if (!hit) {
        const prevBid = pos.lastEvaluatedBid;
        const minBid = Math.min(prevBid, bar.close);
        const maxBid = Math.max(prevBid, bar.close);
        if (pos.side === 'BUY') {
          if (pos.sl !== null && minBid <= pos.sl) {
            hit = { reason: 'SL', price: pos.sl };
          } else if (pos.tp !== null && maxBid >= pos.tp) {
            hit = { reason: 'TP', price: pos.tp };
          }
        } else {
          const minAsk = minBid + spread;
          const maxAsk = maxBid + spread;
          if (pos.sl !== null && maxAsk >= pos.sl) {
            hit = { reason: 'SL', price: pos.sl };
          } else if (pos.tp !== null && minAsk <= pos.tp) {
            hit = { reason: 'TP', price: pos.tp };
          }
        }
      }

      // When a later candle completes (`Step` or fast batched play), test its full [low, high] path
      if (!hit && params.isBarStep && bar.time > pos.openedOnBarTime && bar.time > lastStepTime) {
        pos.lastStepCheckedBarTime = bar.time;
        hit = this.checkBarHighLowHit(pos, bar, spread);
      }

      pos.lastEvaluatedBarTime = params.isLiveStream
        ? Math.max(pos.lastEvaluatedBarTime, bar.time)
        : bar.time;
      pos.lastEvaluatedBid = bar.close;

      if (hit) {
        const closed = this.closePosition(pos.id, {
          reason: hit.reason,
          exitPrice: hit.price,
          closeTime: bar.time,
          currentBid: bar.close,
          askOverride: params.askOverride,
          lookupRate: params.lookupRate,
        });
        if (closed) closedNow.push(closed);
        continue;
      }

      // 3) Revalue floating P&L & margin
      const markPrice = pos.side === 'BUY' ? bar.close : roundToDigits(bar.close + spread, spec.digits);
      pos.currentPrice = markPrice;
      pos.floatingGrossUsd = roundCents(
        computeGrossPnlUsd(pos.side, pos.lots, pos.openPrice, markPrice, spec, bar.close, params.lookupRate),
      );
      pos.netPnlUsd = roundCents(pos.floatingGrossUsd + pos.swapUsd - pos.commissionUsd);
    }

    // 4) Enforce Stop-Out at Margin Level <= 50%
    while (this.openPositions.length > 0) {
      const snap = this.getSnapshot();
      if (snap.marginLevelPct === null || snap.marginLevelPct > 50) break;
      const worst = [...this.openPositions].sort((a, b) => a.netPnlUsd - b.netPnlUsd)[0];
      if (!worst) break;
      const closed = this.closePosition(worst.id, {
        reason: 'SO',
        closeTime: bar.time,
        currentBid: worst.cleanSymbol === cleanSym ? bar.close : undefined,
        askOverride: worst.cleanSymbol === cleanSym ? params.askOverride : undefined,
        lookupRate: params.lookupRate,
      });
      if (closed) closedNow.push(closed);
      else break;
    }

    this.notify(undefined, closedNow.length > 0);
    return closedNow;
  }

  private checkBarHighLowHit(
    pos: ReplayPosition,
    bar: OHLCV,
    spread: number,
  ): { reason: TradeCloseReason; price: number } | null {
    const bullishBar = bar.close >= bar.open;
    if (pos.side === 'BUY') {
      const slHit = pos.sl !== null && bar.low <= pos.sl;
      const tpHit = pos.tp !== null && bar.high >= pos.tp;
      if (slHit && tpHit) {
        return bullishBar
          ? { reason: 'SL', price: pos.sl! }
          : { reason: 'TP', price: pos.tp! };
      }
      if (slHit) return { reason: 'SL', price: pos.sl! };
      if (tpHit) return { reason: 'TP', price: pos.tp! };
      return null;
    }

    const lowAsk = bar.low + spread;
    const highAsk = bar.high + spread;
    const slHit = pos.sl !== null && highAsk >= pos.sl;
    const tpHit = pos.tp !== null && lowAsk <= pos.tp;
    if (slHit && tpHit) {
      return bullishBar
        ? { reason: 'TP', price: pos.tp! }
        : { reason: 'SL', price: pos.sl! };
    }
    if (slHit) return { reason: 'SL', price: pos.sl! };
    if (tpHit) return { reason: 'TP', price: pos.tp! };
    return null;
  }
}
