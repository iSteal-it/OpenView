import { clockCorrection, type OHLCV, type Vela } from '@luxalgo/vela';
import { api, type WatchlistTick } from './api';
import { showAppToast } from './buttonFeedback';
import { attachDraggablePanel, type DraggablePanelHandle } from './draggablePanel';
import {
  clearBrokerSymbolSpecs,
  formatPrice,
  formatUsd,
  formatUsdSigned,
  getBrokerSymbolSpec,
  normalizeBrokerSymbol,
  resolveInstrumentSpec,
  roundCents,
  setBrokerSymbolSpec,
  setBrokerSymbolSpecs,
  type QuoteRateLookup,
} from './replayBrokerSpecs';
import {
  LIVE_DEMO_SIM_STORAGE_KEY,
  REPLAY_SIM_STORAGE_KEY,
  ReplayAccountSimulator,
  evaluateTargetImpact,
  type OrderSide,
  type ReplayAccountSnapshot,
  type ReplayPosition,
} from './replaySimulator';
import {
  REPLAY_TRADES_LAYER_ID,
  attachReplayTradeOverlay,
  type ReplayTradeOverlayHandle,
} from './replayTradeOverlay';

let sharedSpecsPrefetchPromise: Promise<void> | null = null;
let hasPrefetchedBrokerSpecs = false;

export interface ReplayTradingDeps {
  mode?: 'replay' | 'live';
  idPrefix?: 'rp' | 'ld';
  barId?: string;
  quickTradeId?: string;
  storageKey?: string;
  layerId?: string;
  chart: Vela;
  getMarket: () => { symbol: string; timeframe: string; digits: number | null };
  isReplayVisible?: () => boolean;
  isPanelVisible?: () => boolean;
  isTradingReady?: () => boolean;
  isPickingReplayCandle?: () => boolean;
  getLiveBar?: (symbol: string, timeframe: string) => OHLCV | null;
  getBarAtOrBefore?: (symbol: string, timeframe: string, timeMs: number) => OHLCV | null;
  getLiveTick?: (symbol: string) => { bid: number; ask: number; time: number } | null;
  lookupWatchlistRate: (cleanPair: string) => number | null;
  formatTime: (ms: number) => string;
  getMinLeft?: () => number;
  onQuickTradeLayoutChange?: () => void;
  onAccountChange?: (snap: ReplayAccountSnapshot) => void;
}

export interface ReplayTradingController {
  onBarUpdate: (bar: OHLCV) => void;
  onLiveTick: (tick: { symbol: string; bid: number; ask: number; time: number }) => void;
  onWatchlistUpdate: (items: WatchlistTick[]) => void;
  onReplayStart: (cursorTime: number | null) => void;
  onReplayTick: () => void;
  onReplayStep: () => void;
  onReplayEnd: () => void;
  refreshBrokerSpecs: () => void;
  getSnapshot: () => ReplayAccountSnapshot;
  syncUI: () => void;
  closePopovers: () => void;
  destroy: () => void;
}

type PopoverKind = 'account' | 'sltp' | 'trades' | null;

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required element #${id}`);
  return el as T;
}

export function createReplayTradingController(deps: ReplayTradingDeps): ReplayTradingController {
  const mode = deps.mode ?? 'replay';
  const pfx = deps.idPrefix ?? (mode === 'live' ? 'ld' : 'rp');
  const defaultStorageKey = mode === 'live' ? LIVE_DEMO_SIM_STORAGE_KEY : REPLAY_SIM_STORAGE_KEY;
  const simulator = new ReplayAccountSimulator(deps.storageKey ?? defaultStorageKey);
  const isVisibleFn = () => deps.isPanelVisible?.() ?? deps.isReplayVisible?.() ?? false;
  const isPickingFn = () => deps.isPickingReplayCandle?.() ?? false;

  const cachedCrossRates = new Map<string, number>();
  const pendingRateFetches = new Set<string>();
  const fetchedSpecSymbols = new Set<string>();
  const pendingSpecSymbols = new Set<string>();
  const lastKnownBars = new Map<string, OHLCV>();
  const lastLiveBarTimeBySymbol = new Map<string, number>();

  const dom = {
    barEl: byId<HTMLDivElement>(deps.barId ?? (mode === 'live' ? 'live-demo-bar' : 'replay-bar')),
    quickTradeEl: deps.quickTradeId ? byId<HTMLDivElement>(deps.quickTradeId) : null,
    accountBtn: byId<HTMLButtonElement>(`${pfx}-account-btn`),
    balText: byId<HTMLElement>(`${pfx}-bal-text`),
    eqText: byId<HTMLElement>(`${pfx}-eq-text`),
    pnlPill: byId<HTMLSpanElement>(`${pfx}-pnl-pill`),
    commTag: byId<HTMLSpanElement>(`${pfx}-comm-tag`),

    sellBtn: byId<HTMLButtonElement>(`${pfx}-sell-btn`),
    buyBtn: byId<HTMLButtonElement>(`${pfx}-buy-btn`),
    bidPrice: byId<HTMLSpanElement>(`${pfx}-bid-price`),
    askPrice: byId<HTMLSpanElement>(`${pfx}-ask-price`),
    spreadText: document.getElementById(`${pfx}-spread-text`),
    lotsInput: byId<HTMLInputElement>(`${pfx}-lots-input`),
    lotDecBtn: byId<HTMLButtonElement>(`${pfx}-lot-dec-btn`),
    lotIncBtn: byId<HTMLButtonElement>(`${pfx}-lot-inc-btn`),

    sltpBtn: byId<HTMLButtonElement>(`${pfx}-sltp-btn`),
    sltpDot: byId<HTMLSpanElement>(`${pfx}-sltp-dot`),
    tradesBtn: byId<HTMLButtonElement>(`${pfx}-trades-btn`),
    tradesCount: byId<HTMLSpanElement>(`${pfx}-trades-count`),

    accountPopover: byId<HTMLDivElement>(`${pfx}-account-popover`),
    accountClose: byId<HTMLButtonElement>(`${pfx}-account-close`),
    specSymbol: byId<HTMLElement>(`${pfx}-spec-symbol`),
    specPip: byId<HTMLElement>(`${pfx}-spec-pip`),
    specSwapLine: byId<HTMLDivElement>(`${pfx}-spec-swap-line`),
    cfgLiveSpecs: byId<HTMLInputElement>(`${pfx}-cfg-live-specs`),
    cfgBalance: byId<HTMLInputElement>(`${pfx}-cfg-balance`),
    cfgCommission: byId<HTMLInputElement>(`${pfx}-cfg-commission`),
    cfgLeverage: byId<HTMLSelectElement>(`${pfx}-cfg-leverage`),
    cfgSpread: byId<HTMLInputElement>(`${pfx}-cfg-spread`),
    cfgSwapLong: byId<HTMLInputElement>(`${pfx}-cfg-swap-long`),
    cfgSwapShort: byId<HTMLInputElement>(`${pfx}-cfg-swap-short`),
    resetAccountBtn: byId<HTMLButtonElement>(`${pfx}-reset-account-btn`),
    cfgApplyBtn: byId<HTMLButtonElement>(`${pfx}-cfg-apply-btn`),

    sltpPopover: byId<HTMLDivElement>(`${pfx}-sltp-popover`),
    sltpClose: byId<HTMLButtonElement>(`${pfx}-sltp-close`),
    sltpTitle: byId<HTMLDivElement>(`${pfx}-sltp-title`),
    sltpSub: byId<HTMLDivElement>(`${pfx}-sltp-sub`),
    sltpTargetSelect: byId<HTMLSelectElement>(`${pfx}-sltp-target-select`),
    slInput: byId<HTMLInputElement>(`${pfx}-sl-input`),
    tpInput: byId<HTMLInputElement>(`${pfx}-tp-input`),
    slClearBtn: byId<HTMLButtonElement>(`${pfx}-sl-clear-btn`),
    tpClearBtn: byId<HTMLButtonElement>(`${pfx}-tp-clear-btn`),
    slEst: byId<HTMLElement>(`${pfx}-sl-est`),
    tpEst: byId<HTMLElement>(`${pfx}-tp-est`),
    sltpError: byId<HTMLDivElement>(`${pfx}-sltp-error`),
    posBeBtn: byId<HTMLButtonElement>(`${pfx}-pos-be-btn`),
    posCloseBtn: byId<HTMLButtonElement>(`${pfx}-pos-close-btn`),
    presetSellBtn: byId<HTMLButtonElement>(`${pfx}-preset-sell-btn`),
    presetBuyBtn: byId<HTMLButtonElement>(`${pfx}-preset-buy-btn`),
    sltpApplyBtn: byId<HTMLButtonElement>(`${pfx}-sltp-apply-btn`),

    tradesPopover: byId<HTMLDivElement>(`${pfx}-trades-popover`),
    tradesClose: byId<HTMLButtonElement>(`${pfx}-trades-close`),
    closeAllBtn: byId<HTMLButtonElement>(`${pfx}-close-all-btn`),
    stmtSummary: byId<HTMLDivElement>(`${pfx}-stmt-summary`),
    statRealized: byId<HTMLElement>(`${pfx}-stat-realized`),
    statFloating: byId<HTMLElement>(`${pfx}-stat-floating`),
    statMargin: byId<HTMLElement>(`${pfx}-stat-margin`),
    statMlevel: byId<HTMLElement>(`${pfx}-stat-mlevel`),
    statComm: byId<HTMLElement>(`${pfx}-stat-comm`),
    statSwap: byId<HTMLElement>(`${pfx}-stat-swap`),
    statWinrate: byId<HTMLElement>(`${pfx}-stat-winrate`),
    tabOpen: byId<HTMLButtonElement>(`${pfx}-tab-open`),
    tabHistory: byId<HTMLButtonElement>(`${pfx}-tab-history`),
    tradesList: byId<HTMLDivElement>(`${pfx}-trades-list`),
  };

  let openPopover: PopoverKind = null;
  let activeLedgerTab: 'open' | 'history' = 'open';
  let sltpTargetValue: string = 'preset';
  let presetSl: number | null = null;
  let presetTp: number | null = null;
  let lastLedgerListSig = '';
  let simNotifiedThisStep = false;
  let suppressSimSync = false;

  dom.tradesList.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-action][data-pos-id]');
    if (!btn) return;
    const posId = Number(btn.dataset.posId);
    if (!Number.isFinite(posId)) return;
    const action = btn.dataset.action;
    if (action === 'edit') {
      openSltpForTarget(String(posId), 'sl');
      return;
    }
    if (action === 'close') {
      const pos = simulator.getSnapshot().openPositions.find((p) => p.id === posId);
      if (!pos) return;
      const q = resolveCurrentQuotes(pos.symbol, pos.digits);
      simulator.closePosition(pos.id, {
        reason: 'Manual',
        currentBid: q?.bid,
        askOverride: q?.askOverride ?? null,
        closeTime: q?.time,
        lookupRate,
      });
    }
  });

  dom.lotsInput.value = simulator.getConfig().defaultLots.toFixed(2);

  const lookupRate: QuoteRateLookup = (cleanPair: string) => {
    const wl = deps.lookupWatchlistRate(cleanPair);
    if (typeof wl === 'number' && wl > 0) return wl;
    const bar = lastKnownBars.get(cleanPair);
    if (bar && bar.close > 0) return bar.close;
    const cached = cachedCrossRates.get(cleanPair);
    if (typeof cached === 'number' && cached > 0) return cached;
    prefetchPairRate(cleanPair);
    return null;
  };

  function prefetchPairRate(cleanPair: string) {
    if (pendingRateFetches.has(cleanPair) || cachedCrossRates.has(cleanPair)) return;
    pendingRateFetches.add(cleanPair);
    void api
      .getBars(cleanPair, '1m', 1)
      .then((res) => {
        const last = res.bars?.[res.bars.length - 1];
        if (last && last.close > 0) {
          cachedCrossRates.set(cleanPair, last.close);
        }
      })
      .catch(() => null)
      .finally(() => {
        pendingRateFetches.delete(cleanPair);
      });
  }

  function prefetchAllBrokerSpecs(force = false) {
    if (!force && hasPrefetchedBrokerSpecs) return;
    if (force) {
      hasPrefetchedBrokerSpecs = false;
      sharedSpecsPrefetchPromise = null;
    }
    if (!sharedSpecsPrefetchPromise) {
      sharedSpecsPrefetchPromise = api
        .getSymbolSpecs()
        .then((res) => {
          hasPrefetchedBrokerSpecs = true;
          setBrokerSymbolSpecs(res.specs);
          for (const sym of Object.keys(res.specs ?? {})) {
            fetchedSpecSymbols.add(normalizeBrokerSymbol(sym));
          }
        })
        .catch(() => {
          sharedSpecsPrefetchPromise = null;
        });
    }
    void sharedSpecsPrefetchPromise.then(() => {
      if (hasPrefetchedBrokerSpecs && (isVisibleFn() || simulator.getSnapshot().openPositions.length > 0)) {
        syncUI();
      }
    });
  }

  function ensureSymbolSpecLoaded(symbol: string) {
    const raw = symbol.replace(/^rawcharting:/i, '').trim();
    const clean = normalizeBrokerSymbol(raw);
    if (!clean || pendingSpecSymbols.has(clean)) return;
    if (fetchedSpecSymbols.has(clean) && getBrokerSymbolSpec(raw)) return;
    pendingSpecSymbols.add(clean);
    void api
      .getSymbolSpec(raw)
      .then((spec) => {
        setBrokerSymbolSpec(spec);
        fetchedSpecSymbols.add(clean);
        syncUI();
      })
      .catch(() => null)
      .finally(() => {
        pendingSpecSymbols.delete(clean);
      });
  }

  function resolveCurrentBar(): OHLCV | null {
    const market = deps.getMarket();
    const clean = normalizeBrokerSymbol(market.symbol);
    const replayState = deps.chart.replay.state;
    const cached = lastKnownBars.get(clean) ?? null;

    // Never pull from chart.renderer.dataWindowReadout(): that reflects the hovered crosshair candle,
    // which would corrupt live/replay trading price state whenever the user hovers or clicks in the chart.
    if (mode === 'replay' && replayState.active && replayState.cursorTime !== null) {
      if (cached && cached.time === replayState.cursorTime) {
        return cached;
      }
      const fromSeries =
        deps.getBarAtOrBefore?.(market.symbol, market.timeframe, replayState.cursorTime) ?? null;
      if (fromSeries) {
        lastKnownBars.set(clean, fromSeries);
        return fromSeries;
      }
      return cached;
    }

    const liveLatest = deps.getLiveBar?.(market.symbol, market.timeframe) ?? null;
    if (liveLatest && liveLatest.close > 0) {
      if (!cached || liveLatest.time >= cached.time) {
        lastKnownBars.set(clean, liveLatest);
        return liveLatest;
      }
    }

    return cached;
  }

  function resolveCurrentQuotes(symbol?: string, digitsHint?: number | null) {
    const market = deps.getMarket();
    const targetSym = symbol ?? market.symbol;
    const clean = normalizeBrokerSymbol(targetSym);
    const activeClean = normalizeBrokerSymbol(market.symbol);
    const liveTick = mode === 'live' ? (deps.getLiveTick?.(targetSym) ?? null) : null;
    const bar = clean === activeClean ? resolveCurrentBar() : (lastKnownBars.get(clean) ?? null);
    const bidVal = liveTick && liveTick.bid > 0 ? liveTick.bid : (bar && bar.close > 0 ? bar.close : null);
    if (!bidVal || !(bidVal > 0)) return null;
    const digits = digitsHint ?? (clean === activeClean ? market.digits : null);
    const askOverride = liveTick && liveTick.ask >= liveTick.bid ? liveTick.ask : null;
    const time =
      liveTick && liveTick.time > 0
        ? Math.max(liveTick.time, bar?.time ?? liveTick.time)
        : (bar?.time ?? Date.now());
    return {
      ...simulator.getQuotes(targetSym, bidVal, digits, askOverride),
      askOverride,
      time,
      candleTime: bar?.time ?? time,
    };
  }

  const overlay: ReplayTradeOverlayHandle = attachReplayTradeOverlay({
    layerId: deps.layerId ?? REPLAY_TRADES_LAYER_ID,
    isVisible: isVisibleFn,
    isPickingReplayCandle: isPickingFn,
    getActiveSymbol: () => deps.getMarket().symbol,
    getOpenPositions: () => simulator.getSnapshot().openPositions,
    getClosedTrades: () => simulator.getSnapshot().closedTrades,
    getCurrentQuotes: (symbol, digitsHint) => {
      const q = resolveCurrentQuotes(symbol, digitsHint);
      return q ? { bid: q.bid, ask: q.ask } : null;
    },
    getSpreadPoints: () => {
      const market = deps.getMarket();
      const tick = mode === 'live' ? (deps.getLiveTick?.(market.symbol) ?? null) : null;
      return simulator.getEffectiveSpreadPoints(
        resolveInstrumentSpec(market.symbol, market.digits),
        tick,
      );
    },
    lookupRate,
    onUpdateStops: (id, patch) => {
      const pos = simulator.getSnapshot().openPositions.find((p) => p.id === id);
      const q = pos ? resolveCurrentQuotes(pos.symbol, pos.digits) : null;
      const res = simulator.modifyPosition({
        id,
        ...patch,
        currentBid: q?.bid ?? null,
        askOverride: q?.askOverride ?? null,
      });
      if (!res.ok) {
        return { ok: false, error: res.error };
      }
      return { ok: true };
    },
    onClosePosition: (id) => {
      const pos = simulator.getSnapshot().openPositions.find((p) => p.id === id);
      if (!pos) return;
      const q = resolveCurrentQuotes(pos.symbol, pos.digits);
      simulator.closePosition(id, {
        reason: 'Manual',
        currentBid: q?.bid,
        askOverride: q?.askOverride ?? null,
        closeTime: q?.time,
        lookupRate,
      });
    },
    onOpenEditModal: (id, focus) => {
      openSltpForTarget(String(id), focus === 'tp' ? 'tp' : 'sl');
    },
    onNotifyError: (msg) => {
      showAppToast(msg, 'warn', 2400);
    },
  });

  const getBarBounds = () =>
    (dom.barEl.offsetParent as HTMLElement | null) ?? dom.barEl.parentElement;

  const barDrag: DraggablePanelHandle = attachDraggablePanel({
    element: dom.barEl,
    handle: dom.barEl.querySelector<HTMLElement>('.rp-drag-handle'),
    allowSurfaceDrag: true,
    storageKey:
      mode === 'live'
        ? 'rawcharting.panelPos.liveDemoBar.v1'
        : 'rawcharting.panelPos.replayBar.v1',
    edgePadding: 8,
    getMinLeft: deps.getMinLeft,
    onMove: () => {
      if (openPopover !== null) {
        positionPopoversAboveBar();
      }
    },
    onMoveEnd: (moved) => {
      if (!moved) {
        showAppToast('Panel position reset', 'neutral', 1200);
      }
      if (openPopover !== null) {
        positionPopoversAboveBar();
      }
    },
  });

  const quickTradeDrag: DraggablePanelHandle | null = dom.quickTradeEl
    ? attachDraggablePanel({
        element: dom.quickTradeEl,
        handle: dom.quickTradeEl.querySelector<HTMLElement>('.rp-drag-handle'),
        allowSurfaceDrag: true,
        storageKey: 'rawcharting.panelPos.liveQuickTrade.v1',
        edgePadding: 8,
        getMinLeft: deps.getMinLeft,
        onMove: () => deps.onQuickTradeLayoutChange?.(),
        onMoveEnd: (moved) => {
          deps.onQuickTradeLayoutChange?.();
          if (!moved) {
            showAppToast('Quick Order position reset', 'neutral', 1200);
          }
        },
      })
    : null;

  const popoverDrags: Record<Exclude<PopoverKind, null>, DraggablePanelHandle> = {
    account: attachDraggablePanel({
      element: dom.accountPopover,
      handle: dom.accountPopover.querySelector<HTMLElement>('.rp-pop-hdr'),
      allowSurfaceDrag: false,
      getBounds: getBarBounds,
      edgePadding: 10,
      getMinLeft: deps.getMinLeft,
    }),
    sltp: attachDraggablePanel({
      element: dom.sltpPopover,
      handle: dom.sltpPopover.querySelector<HTMLElement>('.rp-pop-hdr'),
      allowSurfaceDrag: false,
      getBounds: getBarBounds,
      edgePadding: 10,
      getMinLeft: deps.getMinLeft,
    }),
    trades: attachDraggablePanel({
      element: dom.tradesPopover,
      handle: dom.tradesPopover.querySelector<HTMLElement>('.rp-pop-hdr'),
      allowSurfaceDrag: false,
      getBounds: getBarBounds,
      edgePadding: 10,
      getMinLeft: deps.getMinLeft,
    }),
  };

  function positionPopoversAboveBar() {
    const container = getBarBounds();
    if (!container || dom.barEl.classList.contains('hidden')) return;

    const cRect = container.getBoundingClientRect();
    const bRect = dom.barEl.getBoundingClientRect();
    if (cRect.width <= 0 || cRect.height <= 0 || bRect.width <= 0 || bRect.height <= 0) return;

    const barLeft = bRect.left - cRect.left;
    const barTop = bRect.top - cRect.top;
    const barBottom = barTop + bRect.height;
    const pad = 10;
    const minLeft = Math.max(pad, deps.getMinLeft?.() ?? pad);

    const entries: Array<[Exclude<PopoverKind, null>, HTMLDivElement]> = [
      ['account', dom.accountPopover],
      ['sltp', dom.sltpPopover],
      ['trades', dom.tradesPopover],
    ];

    for (const [kind, pop] of entries) {
      if (pop.classList.contains('hidden')) continue;
      if (popoverDrags[kind].isMoved()) {
        popoverDrags[kind].syncPosition();
        continue;
      }

      const pw = pop.offsetWidth;
      const ph = pop.offsetHeight;
      if (pw <= 0 || ph <= 0) continue;

      const maxLeft = Math.max(minLeft, cRect.width - pw - pad);
      const desiredLeft = barLeft + (bRect.width - pw) / 2;
      const left = Math.max(minLeft, Math.min(maxLeft, desiredLeft));

      const spaceAbove = barTop - pad;
      const spaceBelow = cRect.height - barBottom - pad;
      let desiredTop = barTop - ph - 10;
      if (spaceAbove < ph + 10 && spaceBelow > spaceAbove) {
        desiredTop = barBottom + 10;
      }
      const maxTop = Math.max(pad, cRect.height - ph - pad);
      const top = Math.max(pad, Math.min(maxTop, desiredTop));

      pop.style.left = `${Math.round(left)}px`;
      pop.style.top = `${Math.round(top)}px`;
      pop.style.bottom = 'auto';
      pop.style.right = 'auto';
      pop.style.transform = 'none';
    }
  }

  function setPopover(next: PopoverKind) {
    openPopover = openPopover === next ? null : next;
    dom.accountPopover.classList.toggle('hidden', openPopover !== 'account');
    dom.sltpPopover.classList.toggle('hidden', openPopover !== 'sltp');
    dom.tradesPopover.classList.toggle('hidden', openPopover !== 'trades');
    dom.accountBtn.classList.toggle('active', openPopover === 'account');
    dom.sltpBtn.classList.toggle('active', openPopover === 'sltp');
    dom.tradesBtn.classList.toggle('active', openPopover === 'trades');

    if (openPopover === null) {
      popoverDrags.account.reset({ silent: true });
      popoverDrags.sltp.reset({ silent: true });
      popoverDrags.trades.reset({ silent: true });
      return;
    }

    popoverDrags[openPopover].reset({ silent: true });

    if (openPopover === 'account') {
      syncAccountFormFromSimulator();
    } else if (openPopover === 'sltp') {
      syncSltpPopoverUI();
    } else if (openPopover === 'trades') {
      syncLedgerUI();
    }

    positionPopoversAboveBar();
    requestAnimationFrame(positionPopoversAboveBar);
  }

  function closePopovers() {
    if (openPopover !== null) {
      setPopover(null);
    }
  }

  function syncAccountFormFromSimulator() {
    const snap = simulator.getSnapshot();
    dom.cfgLiveSpecs.checked = snap.config.useBrokerMarketSpecs;
    dom.cfgBalance.value = snap.balance.toFixed(2);
    dom.cfgCommission.value = String(snap.config.commissionPerLot);
    dom.cfgLeverage.value = String(snap.config.leverage);
    refreshPairSpecCardAndLiveInputs();
  }

  function refreshPairSpecCardAndLiveInputs() {
    const snap = simulator.getSnapshot();
    const market = deps.getMarket();
    const bar = resolveCurrentBar();
    const liveTick = mode === 'live' ? (deps.getLiveTick?.(market.symbol) ?? null) : null;
    const bid = liveTick && liveTick.bid > 0 ? liveTick.bid : (bar && bar.close > 0 ? bar.close : 1);
    const summary = simulator.getPairSummary({
      symbol: market.symbol,
      bid,
      ask: liveTick && liveTick.ask >= bid ? liveTick.ask : null,
      digitsHint: market.digits,
      lookupRate,
    });

    const useLive = dom.cfgLiveSpecs.checked;
    dom.cfgSpread.disabled = useLive;
    dom.cfgSwapLong.disabled = useLive;
    dom.cfgSwapShort.disabled = useLive;

    if (useLive && summary.spec.hasBrokerSpec) {
      dom.cfgSpread.value = String(summary.spreadPoints);
      dom.cfgSwapLong.value = summary.swapLongUsdNight.toFixed(2);
      dom.cfgSwapShort.value = summary.swapShortUsdNight.toFixed(2);
    } else {
      dom.cfgSpread.value = String(snap.config.spreadPoints);
      dom.cfgSwapLong.value = snap.config.swapLongPerLot.toFixed(2);
      dom.cfgSwapShort.value = snap.config.swapShortPerLot.toFixed(2);
    }

    const contractStr = summary.spec.contractSize.toLocaleString('en-US');
    dom.specSymbol.textContent = `${summary.spec.cleanSymbol} (${contractStr}/lot)`;
    dom.specPip.textContent = `10 pips @ 1 lot = ${formatUsd(summary.tenPipMoveUsd)}`;

    const srcTag = summary.spec.hasBrokerSpec ? 'MT5 Live' : 'Fallback';
    const rolloverTag = summary.spec.is7DayMarket ? '1× Daily' : `3× ${summary.tripleDayLabel}`;
    dom.specSwapLine.textContent = `${srcTag} Swap (1 lot/night): L ${formatUsdSigned(summary.swapLongUsdNight)} · S ${formatUsdSigned(summary.swapShortUsdNight)} · ${rolloverTag} · Spread ${summary.spreadPoints} pts`;
  }

  function readLotsInput(): number {
    const n = Number(dom.lotsInput.value);
    if (!Number.isFinite(n) || n <= 0) return simulator.getConfig().defaultLots;
    return Math.max(0.01, Math.min(100, roundCents(n)));
  }

  function placeOrder(side: OrderSide, customSl?: number | null, customTp?: number | null): boolean {
    if (mode === 'live' && !(deps.isTradingReady?.() ?? true)) {
      showAppToast('Connect MetaTrader 5 to place live demo orders.', 'warn', 2200);
      return false;
    }
    const quotes = resolveCurrentQuotes();
    if (!quotes) {
      showAppToast(
        mode === 'live'
          ? 'Waiting for live MT5 price for this symbol.'
          : 'Click a candle on the chart first to start Replay.',
        'warn',
        2000,
      );
      return false;
    }
    const lots = readLotsInput();
    const res = simulator.placeMarketOrder({
      side,
      lots,
      sl: customSl !== undefined ? customSl : presetSl,
      tp: customTp !== undefined ? customTp : presetTp,
      symbol: quotes.spec.symbol,
      digits: quotes.spec.digits,
      bid: quotes.bid,
      askOverride: quotes.askOverride,
      marketTime: quotes.time,
      openedOnBarTime: mode === 'live' ? quotes.candleTime : quotes.time,
      lookupRate,
    });
    if (!res.ok) {
      showAppToast(res.error, 'warn', 2600);
      if (openPopover === 'sltp') {
        dom.sltpError.textContent = res.error;
        dom.sltpError.classList.remove('hidden');
      }
      return false;
    }
    return true;
  }

  function parseOptionalPrice(input: HTMLInputElement): number | null {
    const raw = input.value.trim();
    if (!raw) return null;
    const val = Number(raw);
    return Number.isFinite(val) && val > 0 ? val : NaN;
  }

  function syncSltpEstimates() {
    const snap = simulator.getSnapshot();
    const targetPos =
      sltpTargetValue !== 'preset'
        ? (snap.openPositions.find((p) => String(p.id) === sltpTargetValue) ?? null)
        : null;

    const q = targetPos
      ? resolveCurrentQuotes(targetPos.symbol, targetPos.digits)
      : resolveCurrentQuotes();
    if (!q) {
      dom.slEst.textContent = '--';
      dom.tpEst.textContent = '--';
      return;
    }

    const slVal = parseOptionalPrice(dom.slInput);
    const tpVal = parseOptionalPrice(dom.tpInput);
    const lots = targetPos ? targetPos.lots : readLotsInput();
    const entryForSl = targetPos ? targetPos.openPrice : q.ask;
    const entryForTp = targetPos ? targetPos.openPrice : q.ask;
    const side: OrderSide = targetPos ? targetPos.side : slVal !== null && slVal > q.ask ? 'SELL' : 'BUY';

    if (slVal !== null && Number.isFinite(slVal)) {
      const imp = evaluateTargetImpact({
        side,
        lots,
        entryPrice: targetPos ? targetPos.openPrice : side === 'BUY' ? q.ask : q.bid,
        targetPrice: slVal,
        spec: q.spec,
        currentBid: q.bid,
        lookupRate,
      });
      dom.slEst.textContent = `${formatUsdSigned(imp.usd)} (${imp.pips >= 0 ? '+' : ''}${imp.pips}p)`;
    } else {
      dom.slEst.textContent = '--';
      void entryForSl;
    }

    if (tpVal !== null && Number.isFinite(tpVal)) {
      const imp = evaluateTargetImpact({
        side,
        lots,
        entryPrice: targetPos ? targetPos.openPrice : side === 'BUY' ? q.ask : q.bid,
        targetPrice: tpVal,
        spec: q.spec,
        currentBid: q.bid,
        lookupRate,
      });
      dom.tpEst.textContent = `${formatUsdSigned(imp.usd)} (${imp.pips >= 0 ? '+' : ''}${imp.pips}p)`;
    } else {
      dom.tpEst.textContent = '--';
      void entryForTp;
    }
  }

  function syncSltpPopoverUI(forcePopulateInputs = false) {
    const snap = simulator.getSnapshot();
    const options: Array<{ value: string; label: string }> = [
      { value: 'preset', label: 'Next Market Order (Preset SL / TP)' },
      ...snap.openPositions.map((p) => ({
        value: String(p.id),
        label: `#${p.id} ${p.side} ${p.lots.toFixed(2)} ${p.cleanSymbol} @ ${formatPrice(p.openPrice, p.digits)}`,
      })),
    ];

    const validValues = new Set(options.map((o) => o.value));
    if (!validValues.has(sltpTargetValue)) {
      sltpTargetValue = 'preset';
      forcePopulateInputs = true;
    }

    dom.sltpTargetSelect.innerHTML = '';
    for (const opt of options) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.label;
      dom.sltpTargetSelect.appendChild(o);
    }
    dom.sltpTargetSelect.value = sltpTargetValue;

    const targetPos =
      sltpTargetValue !== 'preset'
        ? (snap.openPositions.find((p) => String(p.id) === sltpTargetValue) ?? null)
        : null;

    if (forcePopulateInputs) {
      if (targetPos) {
        dom.slInput.value = targetPos.sl !== null ? formatPrice(targetPos.sl, targetPos.digits) : '';
        dom.tpInput.value = targetPos.tp !== null ? formatPrice(targetPos.tp, targetPos.digits) : '';
      } else {
        const marketDigits = deps.getMarket().digits ?? 5;
        dom.slInput.value = presetSl !== null ? formatPrice(presetSl, marketDigits) : '';
        dom.tpInput.value = presetTp !== null ? formatPrice(presetTp, marketDigits) : '';
      }
      dom.sltpError.classList.add('hidden');
    }

    if (targetPos) {
      dom.sltpTitle.textContent = `Edit #${targetPos.id} ${targetPos.side} ${targetPos.cleanSymbol}`;
      dom.sltpSub.textContent = `Entry ${formatPrice(targetPos.openPrice, targetPos.digits)} · Current ${formatPrice(targetPos.currentPrice, targetPos.digits)}`;
      dom.posBeBtn.classList.remove('hidden');
      dom.posCloseBtn.classList.remove('hidden');
      dom.presetSellBtn.classList.add('hidden');
      dom.presetBuyBtn.classList.add('hidden');
      dom.sltpApplyBtn.textContent = 'Update SL / TP';
    } else {
      dom.sltpTitle.textContent = 'Manual Order SL / TP';
      dom.sltpSub.textContent = 'Enter exact prices for your next order (or drag lines after opening)';
      dom.posBeBtn.classList.add('hidden');
      dom.posCloseBtn.classList.add('hidden');
      dom.presetSellBtn.classList.remove('hidden');
      dom.presetBuyBtn.classList.remove('hidden');
      dom.sltpApplyBtn.textContent = 'Save Preset';
    }

    const q = resolveCurrentQuotes();
    const step = q ? q.spec.point.toString() : 'any';
    dom.slInput.step = step;
    dom.tpInput.step = step;
    const orderReady = mode === 'live' ? (isVisibleFn() && (deps.isTradingReady?.() ?? true)) : deps.chart.replay.state.active;
    dom.presetSellBtn.disabled = !q || !orderReady;
    dom.presetBuyBtn.disabled = !q || !orderReady;

    syncSltpEstimates();
  }

  function openSltpForTarget(targetValue: string, focusField?: 'sl' | 'tp') {
    sltpTargetValue = targetValue;
    if (openPopover !== 'sltp') {
      setPopover('sltp');
    }
    syncSltpPopoverUI(true);
    requestAnimationFrame(() => {
      positionPopoversAboveBar();
      (focusField === 'tp' ? dom.tpInput : dom.slInput).focus();
      (focusField === 'tp' ? dom.tpInput : dom.slInput).select();
    });
  }

  function syncLedgerUI() {
    const snap = simulator.getSnapshot();
    const marginStr = snap.marginLevelPct !== null ? `${snap.marginLevelPct.toFixed(1)}%` : '--';
    dom.stmtSummary.textContent = `Bal ${formatUsd(snap.balance)} · Eq ${formatUsd(snap.equity)} · Free ${formatUsd(snap.freeMargin)} · Comm $${snap.config.commissionPerLot.toFixed(2)}/lot`;

    dom.statRealized.textContent = formatUsdSigned(snap.realizedNetUsd);
    dom.statRealized.className = snap.realizedNetUsd >= 0 ? 'pos' : 'neg';

    dom.statFloating.textContent = formatUsdSigned(snap.floatingNetUsd);
    dom.statFloating.className = snap.floatingNetUsd >= 0 ? 'pos' : 'neg';

    dom.statMargin.textContent = formatUsd(snap.usedMargin);
    dom.statMlevel.textContent = marginStr;
    dom.statComm.textContent = formatUsd(-snap.totalCommissionUsd);
    dom.statSwap.textContent = formatUsdSigned(snap.totalSwapUsd);
    dom.statWinrate.textContent =
      snap.winRatePct !== null
        ? `${snap.winRatePct.toFixed(1)}% (${snap.winCount}/${snap.winCount + snap.lossCount})`
        : '--';

    dom.tabOpen.textContent = `Open Positions (${snap.openPositions.length})`;
    dom.tabHistory.textContent = `Trade History (${snap.closedTrades.length})`;
    dom.tabOpen.classList.toggle('active', activeLedgerTab === 'open');
    dom.tabHistory.classList.toggle('active', activeLedgerTab === 'history');
    dom.closeAllBtn.classList.toggle('hidden', snap.openPositions.length === 0);

    if (activeLedgerTab === 'open') {
      if (snap.openPositions.length === 0) {
        const emptySig = `open:empty:${mode}`;
        if (lastLedgerListSig === emptySig) return;
        lastLedgerListSig = emptySig;
        const emptyHint =
          mode === 'live'
            ? 'No open positions. Click BUY or SELL on the Quick Order widget to open a live demo trade.'
            : 'No open positions. Click BUY or SELL on the Replay panel to open a trade.';
        dom.tradesList.innerHTML = `<div class="rp-trades-empty">${emptyHint}</div>`;
        return;
      }
      let openSig = 'open:';
      for (const pos of snap.openPositions) {
        openSig += `${pos.id}:${pos.currentPrice}:${pos.netPnlUsd}:${pos.sl ?? ''}:${pos.tp ?? ''}:${pos.swapUsd}:${pos.marginUsd};`;
      }
      if (lastLedgerListSig === openSig) return;
      lastLedgerListSig = openSig;

      const frag = document.createDocumentFragment();
      for (const pos of snap.openPositions) {
        const card = document.createElement('div');
        card.className = 'rp-trade-card';
        const slTxt = pos.sl !== null ? formatPrice(pos.sl, pos.digits) : '--';
        const tpTxt = pos.tp !== null ? formatPrice(pos.tp, pos.digits) : '--';
        const pnlClass = pos.netPnlUsd >= 0 ? 'pos' : 'neg';

        card.innerHTML = `
          <div class="rp-tc-left">
            <div class="rp-tc-top">
              <span class="rp-side-badge ${pos.side.toLowerCase()}">${pos.side}</span>
              <strong>#${pos.id} ${pos.cleanSymbol}</strong>
              <span>${pos.lots.toFixed(2)} lot</span>
              <span>@ ${formatPrice(pos.openPrice, pos.digits)} → ${formatPrice(pos.currentPrice, pos.digits)}</span>
            </div>
            <div class="rp-tc-meta">
              SL: ${slTxt} · TP: ${tpTxt} · Comm: -$${pos.commissionUsd.toFixed(2)} · Swap: ${formatUsdSigned(pos.swapUsd)} · Margin: $${pos.marginUsd.toFixed(2)}
            </div>
          </div>
          <div class="rp-tc-right">
            <span class="rp-tc-pnl ${pnlClass}">${formatUsdSigned(pos.netPnlUsd)}</span>
            <button class="rp-btn" type="button" data-action="edit" data-pos-id="${pos.id}">SL/TP</button>
            <button class="rp-btn rp-danger-outline" type="button" data-action="close" data-pos-id="${pos.id}">Close</button>
          </div>
        `;
        frag.appendChild(card);
      }
      dom.tradesList.replaceChildren(frag);
      return;
    }

    if (snap.closedTrades.length === 0) {
      const emptySig = 'history:empty';
      if (lastLedgerListSig === emptySig) return;
      lastLedgerListSig = emptySig;
      dom.tradesList.innerHTML = '<div class="rp-trades-empty">No closed trades yet. Completed trades (TP, SL, Stop-Out, Manual) appear here.</div>';
      return;
    }

    const firstClosed = snap.closedTrades[0];
    const lastClosed = snap.closedTrades[snap.closedTrades.length - 1];
    const histSig = `history:${snap.closedTrades.length}:${firstClosed?.id ?? ''}:${lastClosed?.id ?? ''}:${deps.formatTime(firstClosed?.closeTime ?? 0)}`;
    if (lastLedgerListSig === histSig) return;
    lastLedgerListSig = histSig;

    const frag = document.createDocumentFragment();
    for (const tr of snap.closedTrades) {
      const card = document.createElement('div');
      card.className = 'rp-trade-card';
      const pnlClass = tr.netPnlUsd >= 0 ? 'pos' : 'neg';
      const reasonCls = tr.reason.toLowerCase();
      card.innerHTML = `
        <div class="rp-tc-left">
          <div class="rp-tc-top">
            <span class="rp-side-badge ${tr.side.toLowerCase()}">${tr.side}</span>
            <strong>#${tr.id} ${tr.cleanSymbol}</strong>
            <span>${tr.lots.toFixed(2)} lot</span>
            <span class="rp-reason-badge ${reasonCls}">${tr.reason}</span>
            <span>${formatPrice(tr.openPrice, tr.digits)} → ${formatPrice(tr.closePrice, tr.digits)}</span>
          </div>
          <div class="rp-tc-meta">
            ${deps.formatTime(tr.closeTime)} · Gross: ${formatUsdSigned(tr.grossPnlUsd)} · Comm: -$${tr.commissionUsd.toFixed(2)} · Swap: ${formatUsdSigned(tr.swapUsd)}
          </div>
        </div>
        <div class="rp-tc-right">
          <span class="rp-tc-pnl ${pnlClass}">${formatUsdSigned(tr.netPnlUsd)}</span>
        </div>
      `;
      frag.appendChild(card);
    }
    dom.tradesList.replaceChildren(frag);
  }

  function syncUI() {
    const market = deps.getMarket();
    const snap = simulator.getSnapshot();
    const visible = isVisibleFn();
    if (visible || snap.openPositions.length > 0) {
      prefetchAllBrokerSpecs();
      ensureSymbolSpecLoaded(market.symbol);
    }
    const ready = mode === 'live' ? (visible && (deps.isTradingReady?.() ?? true)) : deps.chart.replay.state.active;
    const quotes = resolveCurrentQuotes();
    const liveTick = mode === 'live' ? (deps.getLiveTick?.(market.symbol) ?? null) : null;

    if (mode === 'live') {
      dom.barEl.classList.toggle('hidden', !visible);
      dom.quickTradeEl?.classList.toggle('hidden', !visible);
    }

    if (visible) {
      barDrag.syncPosition();
      quickTradeDrag?.syncPosition();
    }

    dom.balText.textContent = formatUsd(snap.balance);
    dom.eqText.textContent = formatUsd(snap.equity);
    dom.pnlPill.textContent = formatUsdSigned(snap.floatingNetUsd);
    dom.pnlPill.className =
      snap.openPositions.length === 0
        ? 'rp-pnl-pill'
        : `rp-pnl-pill ${snap.floatingNetUsd >= 0 ? 'pos' : 'neg'}`;
    dom.commTag.textContent = `$${snap.config.commissionPerLot % 1 === 0 ? snap.config.commissionPerLot.toFixed(0) : snap.config.commissionPerLot.toFixed(2)}/lot`;

    const hasPreset = presetSl !== null || presetTp !== null;
    dom.sltpDot.classList.toggle('hidden', !hasPreset);
    dom.tradesCount.textContent = String(snap.openPositions.length);

    if (dom.spreadText) {
      const spec = quotes?.spec ?? resolveInstrumentSpec(market.symbol, market.digits);
      const pts = simulator.getEffectiveSpreadPoints(spec, liveTick);
      dom.spreadText.textContent = quotes ? String(pts) : '--';
    }

    const lotsStr = readLotsInput().toFixed(2);
    if (quotes && ready) {
      dom.bidPrice.textContent = formatPrice(quotes.bid, quotes.spec.digits);
      dom.askPrice.textContent = formatPrice(quotes.ask, quotes.spec.digits);
      dom.sellBtn.disabled = false;
      dom.buyBtn.disabled = false;
      dom.sellBtn.title = `Place Market Sell (${lotsStr} lot) at Bid`;
      dom.buyBtn.title = `Place Market Buy (${lotsStr} lot) at Ask`;
    } else {
      dom.bidPrice.textContent = quotes ? formatPrice(quotes.bid, quotes.spec.digits) : '--';
      dom.askPrice.textContent = quotes ? formatPrice(quotes.ask, quotes.spec.digits) : '--';
      dom.sellBtn.disabled = true;
      dom.buyBtn.disabled = true;
      if (mode === 'live') {
        dom.sellBtn.title = 'Connect MetaTrader 5 to place live demo Sell';
        dom.buyBtn.title = 'Connect MetaTrader 5 to place live demo Buy';
      }
    }

    if (!visible) {
      closePopovers();
    } else if (openPopover === 'account') {
      refreshPairSpecCardAndLiveInputs();
    } else if (openPopover === 'trades') {
      syncLedgerUI();
    } else if (openPopover === 'sltp') {
      syncSltpPopoverUI(false);
    }

    overlay.redraw();
    deps.onAccountChange?.(snap);
  }

  const unsubSim = simulator.onChange((_snap, ev) => {
    if (ev?.kind === 'opened' || ev?.kind === 'closed' || ev?.kind === 'reset') {
      const tone =
        ev.kind === 'closed' && ev.trade && ev.trade.netPnlUsd >= 0
          ? 'success'
          : ev.kind === 'closed' && ev.trade && ev.trade.netPnlUsd < 0
            ? 'warn'
            : 'neutral';
      showAppToast(ev.message, tone, 2200);
    }
    simNotifiedThisStep = true;
    if (!suppressSimSync) {
      syncUI();
    }
  });

  // Button bindings
  dom.accountBtn.addEventListener('click', () => setPopover('account'));
  dom.accountClose.addEventListener('click', () => setPopover(null));
  dom.sltpBtn.addEventListener('click', () => {
    const snap = simulator.getSnapshot();
    const sym = normalizeBrokerSymbol(deps.getMarket().symbol);
    const preferred =
      sltpTargetValue !== 'preset' && snap.openPositions.some((p) => String(p.id) === sltpTargetValue)
        ? sltpTargetValue
        : snap.openPositions.find((p) => p.cleanSymbol === sym)
          ? String(snap.openPositions.find((p) => p.cleanSymbol === sym)!.id)
          : 'preset';
    sltpTargetValue = preferred;
    setPopover('sltp');
    if (openPopover === 'sltp') syncSltpPopoverUI(true);
  });
  dom.sltpClose.addEventListener('click', () => setPopover(null));
  dom.tradesBtn.addEventListener('click', () => setPopover('trades'));
  dom.tradesClose.addEventListener('click', () => setPopover(null));

  dom.sellBtn.addEventListener('click', () => placeOrder('SELL'));
  dom.buyBtn.addEventListener('click', () => placeOrder('BUY'));

  dom.lotDecBtn.addEventListener('click', () => {
    const next = Math.max(0.01, roundCents(readLotsInput() - 0.01));
    dom.lotsInput.value = next.toFixed(2);
    simulator.setDefaultLots(next);
    syncSltpEstimates();
    syncUI();
  });
  dom.lotIncBtn.addEventListener('click', () => {
    const next = Math.min(100, roundCents(readLotsInput() + 0.01));
    dom.lotsInput.value = next.toFixed(2);
    simulator.setDefaultLots(next);
    syncSltpEstimates();
    syncUI();
  });
  dom.lotsInput.addEventListener('change', () => {
    const clean = readLotsInput();
    dom.lotsInput.value = clean.toFixed(2);
    simulator.setDefaultLots(clean);
    syncSltpEstimates();
    syncUI();
  });

  dom.cfgLiveSpecs.addEventListener('change', () => {
    refreshPairSpecCardAndLiveInputs();
  });

  dom.cfgApplyBtn.addEventListener('click', () => {
    const nextBal = Number(dom.cfgBalance.value);
    const nextComm = Number(dom.cfgCommission.value);
    const nextLev = Number(dom.cfgLeverage.value);
    const useLive = dom.cfgLiveSpecs.checked;
    const nextSpread = Number(dom.cfgSpread.value);
    const nextSwapL = Number(dom.cfgSwapLong.value);
    const nextSwapS = Number(dom.cfgSwapShort.value);

    simulator.updateSettings(
      {
        liveBalance: Number.isFinite(nextBal) && nextBal >= 10 ? nextBal : undefined,
        commissionPerLot: Number.isFinite(nextComm) && nextComm >= 0 ? nextComm : undefined,
        leverage: Number.isFinite(nextLev) && nextLev >= 1 ? nextLev : undefined,
        useBrokerMarketSpecs: useLive,
        spreadPoints: !useLive && Number.isFinite(nextSpread) && nextSpread >= 0 ? nextSpread : undefined,
        swapLongPerLot: !useLive && Number.isFinite(nextSwapL) ? nextSwapL : undefined,
        swapShortPerLot: !useLive && Number.isFinite(nextSwapS) ? nextSwapS : undefined,
      },
      lookupRate,
    );
    showAppToast('Account & commission settings updated.', 'success', 1700);
    setPopover(null);
  });

  dom.resetAccountBtn.addEventListener('click', () => {
    simulator.resetAccount();
    syncAccountFormFromSimulator();
    setPopover(null);
  });

  dom.sltpTargetSelect.addEventListener('change', () => {
    sltpTargetValue = dom.sltpTargetSelect.value;
    syncSltpPopoverUI(true);
  });
  dom.slInput.addEventListener('input', () => {
    dom.sltpError.classList.add('hidden');
    syncSltpEstimates();
  });
  dom.tpInput.addEventListener('input', () => {
    dom.sltpError.classList.add('hidden');
    syncSltpEstimates();
  });
  dom.slClearBtn.addEventListener('click', () => {
    dom.slInput.value = '';
    dom.sltpError.classList.add('hidden');
    syncSltpEstimates();
  });
  dom.tpClearBtn.addEventListener('click', () => {
    dom.tpInput.value = '';
    dom.sltpError.classList.add('hidden');
    syncSltpEstimates();
  });

  function applySltpForm(closeAfter = true): boolean {
    const sl = parseOptionalPrice(dom.slInput);
    const tp = parseOptionalPrice(dom.tpInput);
    if (Number.isNaN(sl) || Number.isNaN(tp)) {
      dom.sltpError.textContent = 'Enter a valid positive price or leave blank.';
      dom.sltpError.classList.remove('hidden');
      return false;
    }

    if (sltpTargetValue === 'preset') {
      presetSl = sl;
      presetTp = tp;
      syncUI();
      if (closeAfter) setPopover(null);
      return true;
    }

    const posId = Number(sltpTargetValue);
    const pos = simulator.getSnapshot().openPositions.find((p) => p.id === posId);
    if (!pos) return false;
    const q = resolveCurrentQuotes(pos.symbol, pos.digits);
    const res = simulator.modifyPosition({
      id: posId,
      sl,
      tp,
      currentBid: q?.bid ?? null,
      askOverride: q?.askOverride ?? null,
    });
    if (!res.ok) {
      dom.sltpError.textContent = res.error;
      dom.sltpError.classList.remove('hidden');
      return false;
    }
    if (closeAfter) setPopover(null);
    return true;
  }

  dom.sltpApplyBtn.addEventListener('click', () => {
    applySltpForm(true);
  });

  dom.posBeBtn.addEventListener('click', () => {
    const pos = simulator.getSnapshot().openPositions.find((p) => String(p.id) === sltpTargetValue);
    if (!pos) return;
    const q = resolveCurrentQuotes(pos.symbol, pos.digits);
    const res = simulator.modifyPosition({
      id: pos.id,
      sl: pos.openPrice,
      currentBid: q?.bid ?? null,
      askOverride: q?.askOverride ?? null,
    });
    if (!res.ok) {
      dom.sltpError.textContent = res.error;
      dom.sltpError.classList.remove('hidden');
      return;
    }
    dom.slInput.value = formatPrice(pos.openPrice, pos.digits);
    dom.sltpError.classList.add('hidden');
    syncSltpEstimates();
  });

  dom.posCloseBtn.addEventListener('click', () => {
    const pos = simulator.getSnapshot().openPositions.find((p) => String(p.id) === sltpTargetValue);
    if (!pos) return;
    const q = resolveCurrentQuotes(pos.symbol, pos.digits);
    simulator.closePosition(pos.id, {
      reason: 'Manual',
      currentBid: q?.bid,
      askOverride: q?.askOverride ?? null,
      closeTime: q?.time,
      lookupRate,
    });
    setPopover(null);
  });

  dom.presetSellBtn.addEventListener('click', () => {
    const sl = parseOptionalPrice(dom.slInput);
    const tp = parseOptionalPrice(dom.tpInput);
    if (Number.isNaN(sl) || Number.isNaN(tp)) {
      dom.sltpError.textContent = 'Enter a valid positive price or leave blank.';
      dom.sltpError.classList.remove('hidden');
      return;
    }
    if (placeOrder('SELL', sl, tp)) {
      setPopover(null);
    }
  });

  dom.presetBuyBtn.addEventListener('click', () => {
    const sl = parseOptionalPrice(dom.slInput);
    const tp = parseOptionalPrice(dom.tpInput);
    if (Number.isNaN(sl) || Number.isNaN(tp)) {
      dom.sltpError.textContent = 'Enter a valid positive price or leave blank.';
      dom.sltpError.classList.remove('hidden');
      return;
    }
    if (placeOrder('BUY', sl, tp)) {
      setPopover(null);
    }
  });

  dom.tabOpen.addEventListener('click', () => {
    activeLedgerTab = 'open';
    syncLedgerUI();
    requestAnimationFrame(positionPopoversAboveBar);
  });
  dom.tabHistory.addEventListener('click', () => {
    activeLedgerTab = 'history';
    syncLedgerUI();
    requestAnimationFrame(positionPopoversAboveBar);
  });
  dom.closeAllBtn.addEventListener('click', () => {
    simulator.closeAllPositions(lookupRate);
  });

  const onWindowPointerDown = (e: PointerEvent) => {
    if (!openPopover) return;
    const t = e.target as Node | null;
    if (!t) return;
    if (
      dom.accountPopover.contains(t) ||
      dom.sltpPopover.contains(t) ||
      dom.tradesPopover.contains(t) ||
      dom.accountBtn.contains(t) ||
      dom.sltpBtn.contains(t) ||
      dom.tradesBtn.contains(t) ||
      dom.barEl.contains(t) ||
      Boolean(dom.quickTradeEl?.contains(t))
    ) {
      return;
    }
    setPopover(null);
  };
  document.addEventListener('pointerdown', onWindowPointerDown);

  return {
    onBarUpdate: (bar: OHLCV) => {
      const market = deps.getMarket();
      const clean = normalizeBrokerSymbol(market.symbol);
      if (mode === 'live') {
        const prevSeen = lastLiveBarTimeBySymbol.get(clean);
        if (prevSeen !== undefined && bar.time < prevSeen) {
          return;
        }
        lastLiveBarTimeBySymbol.set(clean, bar.time);
        lastKnownBars.set(clean, bar);
        if (!isVisibleFn()) return;
        const liveTick = deps.getLiveTick?.(market.symbol) ?? null;
        simNotifiedThisStep = false;
        simulator.processMarketBar(bar, {
          symbol: market.symbol,
          digits: market.digits,
          isBarStep: false,
          isLiveStream: true,
          skipGapCheck: false,
          skipOlderThanOpen: true,
          askOverride: liveTick && liveTick.ask >= bar.close ? liveTick.ask : null,
          lookupRate,
        });
        if (!simNotifiedThisStep) {
          syncUI();
        }
        return;
      }
      lastKnownBars.set(clean, bar);
      if (isVisibleFn() && !deps.chart.replay.state.active) {
        syncUI();
      }
    },
    onLiveTick: (tick: { symbol: string; bid: number; ask: number; time: number }) => {
      if (mode !== 'live' || !isVisibleFn()) return;
      const market = deps.getMarket();
      const activeClean = normalizeBrokerSymbol(market.symbol);
      const tickClean = normalizeBrokerSymbol(tick.symbol);
      if (tickClean !== activeClean || !(tick.bid > 0)) return;
      const latestBar = deps.getLiveBar?.(market.symbol, market.timeframe) ?? lastKnownBars.get(activeClean);
      const barTime = Math.max(tick.time || Date.now(), latestBar?.time ?? 0);
      // Intrabar tick: use tick.bid for OHLC and skip gap-open check so the current candle's
      // earlier open price never triggers a false SL/TP gap fill after entry.
      const synthBar: OHLCV = {
        time: barTime,
        open: tick.bid,
        high: tick.bid,
        low: tick.bid,
        close: tick.bid,
      };
      if (latestBar) {
        lastKnownBars.set(activeClean, {
          ...latestBar,
          high: Math.max(latestBar.high, tick.bid),
          low: Math.min(latestBar.low, tick.bid),
          close: tick.bid,
        });
      }
      simNotifiedThisStep = false;
      simulator.processMarketBar(synthBar, {
        symbol: market.symbol,
        digits: market.digits,
        isBarStep: false,
        isLiveStream: true,
        skipGapCheck: true,
        skipOlderThanOpen: true,
        askOverride: tick.ask >= tick.bid ? tick.ask : null,
        lookupRate,
      });
      if (!simNotifiedThisStep) {
        syncUI();
      }
    },
    onWatchlistUpdate: (items: WatchlistTick[]) => {
      if (mode !== 'live' || !isVisibleFn()) return;
      const openPositions = simulator.getSnapshot().openPositions;
      if (openPositions.length === 0) return;
      const activeClean = normalizeBrokerSymbol(deps.getMarket().symbol);
      const openByOtherSymbol = new Set(
        openPositions.map((p) => p.cleanSymbol).filter((sym) => sym !== activeClean),
      );
      if (openByOtherSymbol.size === 0) return;
      const nowMs = clockCorrection.now();
      let updatedAny = false;
      suppressSimSync = true;
      try {
        for (const item of items) {
          if (typeof item.price !== 'number' || !(item.price > 0)) continue;
          const clean = normalizeBrokerSymbol(item.symbol);
          if (!openByOtherSymbol.has(clean)) continue;
          const bar: OHLCV = {
            time: nowMs,
            open: item.price,
            high: item.price,
            low: item.price,
            close: item.price,
          };
          lastKnownBars.set(clean, bar);
          simulator.processMarketBar(bar, {
            symbol: item.symbol,
            digits: item.digits,
            isBarStep: false,
            isLiveStream: true,
            skipGapCheck: true,
            skipOlderThanOpen: true,
            lookupRate,
          });
          updatedAny = true;
        }
      } finally {
        suppressSimSync = false;
      }
      if (updatedAny) {
        syncUI();
      }
    },
    onReplayStart: (cursorTime: number | null) => {
      if (mode !== 'replay') return;
      const market = deps.getMarket();
      const clean = normalizeBrokerSymbol(market.symbol);
      if (cursorTime !== null) {
        const atCursor = deps.getBarAtOrBefore?.(market.symbol, market.timeframe, cursorTime) ?? null;
        if (atCursor) {
          lastKnownBars.set(clean, atCursor);
        }
      }
      const bar = resolveCurrentBar();
      simNotifiedThisStep = false;
      if (bar) {
        simulator.processMarketBar(bar, {
          symbol: market.symbol,
          digits: market.digits,
          isBarStep: false,
          lookupRate,
        });
      }
      if (!simNotifiedThisStep) {
        syncUI();
      }
    },
    onReplayTick: () => {
      if (mode !== 'replay') return;
      const market = deps.getMarket();
      const bar = resolveCurrentBar();
      simNotifiedThisStep = false;
      if (bar) {
        simulator.processMarketBar(bar, {
          symbol: market.symbol,
          digits: market.digits,
          isBarStep: false,
          lookupRate,
        });
      }
      if (!simNotifiedThisStep) {
        syncUI();
      }
    },
    onReplayStep: () => {
      if (mode !== 'replay') return;
      const market = deps.getMarket();
      const bar = resolveCurrentBar();
      simNotifiedThisStep = false;
      if (bar) {
        simulator.processMarketBar(bar, {
          symbol: market.symbol,
          digits: market.digits,
          isBarStep: true,
          lookupRate,
        });
      }
      if (!simNotifiedThisStep) {
        syncUI();
      }
    },
    onReplayEnd: () => {
      if (mode !== 'replay') return;
      lastKnownBars.delete(normalizeBrokerSymbol(deps.getMarket().symbol));
      closePopovers();
      syncUI();
    },
    refreshBrokerSpecs: () => {
      clearBrokerSymbolSpecs();
      fetchedSpecSymbols.clear();
      pendingSpecSymbols.clear();
      cachedCrossRates.clear();
      pendingRateFetches.clear();
      if (isVisibleFn() || simulator.getSnapshot().openPositions.length > 0) {
        prefetchAllBrokerSpecs(true);
        const market = deps.getMarket();
        if (market.symbol) {
          ensureSymbolSpecLoaded(market.symbol);
        }
      } else {
        hasPrefetchedBrokerSpecs = false;
        sharedSpecsPrefetchPromise = null;
      }
      syncUI();
    },
    getSnapshot: () => simulator.getSnapshot(),
    syncUI,
    closePopovers,
    destroy: () => {
      unsubSim();
      document.removeEventListener('pointerdown', onWindowPointerDown);
      barDrag.destroy();
      quickTradeDrag?.destroy();
      popoverDrags.account.destroy();
      popoverDrags.sltp.destroy();
      popoverDrags.trades.destroy();
      overlay.destroy();
    },
  };
}
