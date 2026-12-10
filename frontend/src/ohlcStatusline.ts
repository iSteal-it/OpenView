import type { CrosshairEvent, OHLCV, Vela } from '@luxalgo/vela';
import type { Mt5Status } from './api';

export interface OhlcStatuslineMarket {
  symbol: string;
  timeframe: string;
  description: string | null;
  digits: number | null;
}

export interface OhlcStatuslineDeps {
  container: HTMLElement;
  chart: Vela;
  getMarket: () => OhlcStatuslineMarket;
  getStatus: () => Mt5Status | null;
  getLatestRawBar?: () => OHLCV | null;
  extraShiftEl?: HTMLElement | null;
}

export interface OhlcStatuslineHandle {
  refresh: () => void;
  refreshMarket: () => void;
  refreshStatus: () => void;
  refreshLayout: () => void;
  destroy: () => void;
}

interface BarValues {
  time?: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

const DEFAULT_UP_COLOR = '#089981';
const DEFAULT_DOWN_COLOR = '#f23645';

function parseCssColorRgb(color: string | null | undefined): [number, number, number] | null {
  if (!color || typeof color !== 'string') return null;
  const trimmed = color.trim();

  const hex6 = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(trimmed);
  if (hex6) {
    const n = parseInt(hex6[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  const hex3 = /^#([0-9a-f]{3})$/i.exec(trimmed);
  if (hex3) {
    const s = hex3[1];
    return [
      parseInt(s[0] + s[0], 16),
      parseInt(s[1] + s[1], 16),
      parseInt(s[2] + s[2], 16),
    ];
  }

  const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(trimmed);
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  }

  return null;
}

function isDarkColorAny(color: string | null | undefined): boolean {
  const rgb = parseCssColorRgb(color);
  if (!rgb) return document.documentElement.classList.contains('dark');
  const [r, g, b] = rgb;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.45;
}

function toOpaqueColor(color: string | null | undefined): string | null {
  if (!color || typeof color !== 'string') return null;
  const trimmed = color.trim();
  const rgba = /^rgba\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*[\d.]+\s*\)$/i.exec(trimmed);
  if (rgba) {
    return `rgb(${rgba[1]}, ${rgba[2]}, ${rgba[3]})`;
  }
  return trimmed;
}

function tickDecimals(tick: number | undefined | null): number | null {
  if (typeof tick !== 'number' || !(tick > 0) || !Number.isFinite(tick)) return null;
  for (let d = 0; d <= 8; d += 1) {
    if (Math.abs(Number(tick.toFixed(d)) - tick) <= tick * 1e-6) return d;
  }
  return 8;
}

function parseNumeric(raw: string | undefined | null): number | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/,/g, '').trim();
  if (!cleaned) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

function inferDecimalsFromNumber(val: number): number {
  if (!Number.isFinite(val)) return 2;
  const abs = Math.abs(val);
  if (abs === 0) return 2;
  if (abs < 10) return 5;
  if (abs < 200) return 3;
  return 2;
}

function formatFixedPrice(val: number, decimals: number): string {
  if (!Number.isFinite(val)) return '--';
  const dp = Math.min(Math.max(decimals, 0), 8);
  return val.toFixed(dp);
}

export function createOhlcStatusline(deps: OhlcStatuslineDeps): OhlcStatuslineHandle {
  const { container, chart } = deps;
  const doc = container.ownerDocument;

  container.classList.add('has-ohlc-statusline');

  const root = doc.createElement('div');
  root.className = 'chart-ohlc-statusline';
  root.setAttribute('aria-live', 'off');

  const identityRow = doc.createElement('div');
  identityRow.className = 'ohlc-identity';

  const symbolEl = doc.createElement('span');
  symbolEl.className = 'ohlc-symbol';

  const descEl = doc.createElement('span');
  descEl.className = 'ohlc-desc hidden';

  const metaEl = doc.createElement('span');
  metaEl.className = 'ohlc-meta';

  const statusBadge = doc.createElement('span');
  statusBadge.className = 'ohlc-market-badge';
  const statusDot = doc.createElement('span');
  statusDot.className = 'ohlc-market-dot';
  const statusLabel = doc.createElement('span');
  statusLabel.className = 'ohlc-market-text';
  statusBadge.append(statusDot, statusLabel);

  identityRow.append(symbolEl, descEl, metaEl, statusBadge);

  const valuesRow = doc.createElement('div');
  valuesRow.className = 'ohlc-values hidden';

  function makeOhlcItem(letter: string): { wrap: HTMLSpanElement; val: HTMLElement } {
    const wrap = doc.createElement('span');
    wrap.className = 'ohlc-item';
    const lbl = doc.createElement('span');
    lbl.className = 'ohlc-lbl';
    lbl.textContent = letter;
    const val = doc.createElement('b');
    val.className = 'ohlc-val';
    wrap.append(lbl, val);
    return { wrap, val };
  }

  const openCell = makeOhlcItem('O');
  const highCell = makeOhlcItem('H');
  const lowCell = makeOhlcItem('L');
  const closeCell = makeOhlcItem('C');

  const changeEl = doc.createElement('span');
  changeEl.className = 'ohlc-change';

  valuesRow.append(
    openCell.wrap,
    highCell.wrap,
    lowCell.wrap,
    closeCell.wrap,
    changeEl,
  );

  root.append(identityRow, valuesRow);
  container.appendChild(root);

  let hoverBar: BarValues | null = null;
  let liveLatestBar: BarValues | null = null;
  let loadingBars = false;

  function resolveDecimals(refPrice: number): number {
    const market = deps.getMarket();
    if (typeof market.digits === 'number' && Number.isFinite(market.digits)) {
      return Math.min(Math.max(market.digits, 0), 8);
    }
    const mintick = chart.symbolFacts()?.mintick;
    const fromTick = tickDecimals(mintick);
    if (fromTick !== null) return fromTick;
    return inferDecimalsFromNumber(refPrice);
  }

  function resolveDirectionColors(bar: BarValues): { ink: string; up: boolean } {
    const cfg = chart.renderer.getConfig() as Record<string, any> | null;
    const style =
      (chart.renderer.get('shownPriceStyle') as string | undefined) ||
      cfg?.series?.style ||
      'candles';

    let upColor = DEFAULT_UP_COLOR;
    let downColor = DEFAULT_DOWN_COLOR;
    let isUp = bar.close >= bar.open;

    switch (style) {
      case 'bars': {
        upColor = cfg?.bars?.upColor || DEFAULT_UP_COLOR;
        downColor = cfg?.bars?.downColor || DEFAULT_DOWN_COLOR;
        break;
      }
      case 'line':
      case 'linemarkers':
      case 'stepline': {
        const lineColor = cfg?.line?.color || '#3b82f6';
        upColor = lineColor;
        downColor = lineColor;
        break;
      }
      case 'area': {
        const areaColor = cfg?.area?.lineColor || '#3b82f6';
        upColor = areaColor;
        downColor = areaColor;
        break;
      }
      case 'baseline': {
        upColor = cfg?.baseline?.topLineColor || DEFAULT_UP_COLOR;
        downColor = cfg?.baseline?.bottomLineColor || DEFAULT_DOWN_COLOR;
        const baselinePrice = Number(chart.renderer.get('baselinePrice'));
        if (Number.isFinite(baselinePrice)) {
          isUp = bar.close >= baselinePrice;
        }
        break;
      }
      case 'columns': {
        upColor = toOpaqueColor(cfg?.columns?.upColor) || DEFAULT_UP_COLOR;
        downColor = toOpaqueColor(cfg?.columns?.downColor) || DEFAULT_DOWN_COLOR;
        const prevClose = Number(chart.renderer.get('previousClose'));
        if (Number.isFinite(prevClose)) {
          isUp = bar.close >= prevClose;
        }
        break;
      }
      default: {
        const hollow =
          cfg?.candles?.bodyVisible === false && cfg?.candles?.borderVisible !== false;
        if (hollow) {
          upColor = cfg?.candles?.borderUpColor || cfg?.candles?.upColor || DEFAULT_UP_COLOR;
          downColor = cfg?.candles?.borderDownColor || cfg?.candles?.downColor || DEFAULT_DOWN_COLOR;
        } else {
          upColor = cfg?.candles?.upColor || DEFAULT_UP_COLOR;
          downColor = cfg?.candles?.downColor || DEFAULT_DOWN_COLOR;
        }
        break;
      }
    }

    return {
      ink: isUp ? upColor : downColor,
      up: isUp,
    };
  }

  let lastSurfaceSig = '';
  let lastLegendSig = '';
  let lastValuesSig = '';
  let lastValuesVisible: boolean | null = null;
  let lastCandleVisible: boolean | null = null;

  function applySurfaceTokens() {
    const cfg = chart.renderer.getConfig() as Record<string, any> | null;
    const bg = typeof cfg?.layout?.background === 'string' ? cfg.layout.background : null;
    const darkCanvas = isDarkColorAny(bg);
    const resolvedBg = bg || (darkCanvas ? '#151619' : '#ffffff');
    const resolvedText =
      typeof cfg?.layout?.textColor === 'string'
        ? cfg.layout.textColor
        : darkCanvas
          ? '#e6ebf5'
          : '#131722';

    const sig = `${resolvedBg}|${resolvedText}|${darkCanvas ? 1 : 0}`;
    if (sig === lastSurfaceSig) return;
    lastSurfaceSig = sig;
    lastValuesSig = '';

    root.style.setProperty(
      '--ohlc-surface',
      `color-mix(in srgb, ${resolvedBg} 74%, transparent)`,
    );
    root.style.setProperty('--ohlc-fg', resolvedText);
    root.style.setProperty(
      '--ohlc-muted',
      darkCanvas ? 'rgba(203, 213, 225, 0.78)' : 'rgba(71, 85, 105, 0.88)',
    );
    root.style.setProperty(
      '--ohlc-lbl',
      darkCanvas ? 'rgba(226, 232, 240, 0.78)' : 'rgba(30, 41, 59, 0.78)',
    );
    root.style.setProperty(
      '--ohlc-border',
      darkCanvas ? 'rgba(148, 163, 184, 0.2)' : 'rgba(15, 23, 42, 0.1)',
    );
  }

  function syncLegendShift() {
    let hasTables = false;
    try {
      hasTables = (chart.inspect()?.totals?.tables ?? 0) > 0;
    } catch {
      hasTables = false;
    }
    const w = container.clientWidth;
    const compact = w > 0 && (w < 1160 || hasTables);
    const stacked = w > 0 && (w < 960 || (hasTables && w < 1180));
    root.classList.toggle('ohlc-compact', compact);
    root.classList.toggle('ohlc-stacked', stacked);
    const h = root.offsetHeight;
    if (h > 0) {
      const extraEl = deps.extraShiftEl;
      const extraVisible =
        Boolean(extraEl) && !extraEl!.classList.contains('hidden') && extraEl!.offsetHeight > 0;
      const nearTopLeftDock =
        extraVisible &&
        (extraEl!.dataset.moved !== 'true' ||
          (extraEl!.offsetTop < h + 84 && extraEl!.offsetLeft < 340));
      const extraH = nearTopLeftDock ? extraEl!.offsetHeight + 6 : 0;
      const sig = `${h}|${extraH}|${compact ? 1 : 0}|${stacked ? 1 : 0}`;
      if (sig === lastLegendSig) return;
      lastLegendSig = sig;
      container.style.setProperty('--ohlc-statusline-height', `${h}px`);
      container.style.setProperty('--ohlc-legend-shift', `${h + 4 + extraH}px`);
    }
  }

  function readBarFromDataWindow(): BarValues | null {
    const ro = chart.renderer.dataWindowReadout();
    if (!ro?.ohlc) return null;
    const open = parseNumeric(ro.ohlc.o);
    const high = parseNumeric(ro.ohlc.h);
    const low = parseNumeric(ro.ohlc.l);
    const close = parseNumeric(ro.ohlc.c);
    if (open === null || high === null || low === null || close === null) return null;
    return { open, high, low, close };
  }

  function resolveDisplayedBar(): BarValues | null {
    if (loadingBars) return null;
    if (hoverBar) return hoverBar;

    const style = (chart.renderer.get('shownPriceStyle') as string | undefined) || 'candles';
    const inReplay = chart.replay.state.active;

    const fromWindow = readBarFromDataWindow();
    if (!inReplay && style !== 'heikinashi') {
      const candidate = liveLatestBar ?? deps.getLatestRawBar?.() ?? null;
      if (candidate) {
        if (!fromWindow) return candidate;
        const tol = Math.max(1e-6, Math.abs(fromWindow.close) * 0.0005);
        if (Math.abs(candidate.close - fromWindow.close) <= tol) {
          return candidate;
        }
      }
    }

    return fromWindow;
  }

  function renderMarketAndStatus() {
    const market = deps.getMarket();
    const status = deps.getStatus();
    const replaying = chart.replay.state.active;
    const brokerName = status?.broker_name?.trim() || 'MT5';

    symbolEl.textContent = market.symbol;
    const cleanDesc = market.description?.trim() || '';
    if (cleanDesc && cleanDesc.toUpperCase() !== market.symbol.toUpperCase()) {
      descEl.textContent = cleanDesc;
      descEl.classList.remove('hidden');
      identityRow.title = `${market.symbol} — ${cleanDesc} · ${market.timeframe} · ${brokerName}`;
    } else {
      descEl.textContent = '';
      descEl.classList.add('hidden');
      identityRow.title = `${market.symbol} · ${market.timeframe} · ${brokerName}`;
    }

    metaEl.textContent = `· ${market.timeframe} · ${brokerName}`;

    statusBadge.classList.remove('live', 'offline', 'replay');
    if (replaying) {
      statusBadge.classList.add('replay');
      statusLabel.textContent = 'Replay';
    } else if (status?.connected) {
      statusBadge.classList.add('live');
      statusLabel.textContent = 'Open';
    } else {
      statusBadge.classList.add('offline');
      statusLabel.textContent = 'Offline';
    }
  }

  function renderValues() {
    const candleVisible = chart.renderer.get('candleVisible') !== false;
    if (candleVisible !== lastCandleVisible) {
      lastCandleVisible = candleVisible;
      root.classList.toggle('ohlc-series-hidden', !candleVisible);
    }

    const bar = resolveDisplayedBar();
    const visible = Boolean(bar && candleVisible);
    if (!visible || !bar) {
      if (lastValuesVisible !== false) {
        lastValuesVisible = false;
        lastValuesSig = '';
        valuesRow.classList.add('hidden');
        syncLegendShift();
      }
      return;
    }

    const hovering = hoverBar !== null;
    const dp = resolveDecimals(bar.close);
    const { ink } = resolveDirectionColors(bar);
    const nextSig = `${hovering ? 1 : 0}|${dp}|${ink}|${bar.open}|${bar.high}|${bar.low}|${bar.close}`;
    if (lastValuesVisible === true && nextSig === lastValuesSig) {
      return;
    }
    lastValuesSig = nextSig;

    const visibilityChanged = lastValuesVisible !== true;
    lastValuesVisible = true;
    if (visibilityChanged) {
      valuesRow.classList.remove('hidden');
    }
    root.classList.toggle('ohlc-hovering', hovering);

    openCell.val.textContent = formatFixedPrice(bar.open, dp);
    highCell.val.textContent = formatFixedPrice(bar.high, dp);
    lowCell.val.textContent = formatFixedPrice(bar.low, dp);
    closeCell.val.textContent = formatFixedPrice(bar.close, dp);

    openCell.val.style.color = ink;
    highCell.val.style.color = ink;
    lowCell.val.style.color = ink;
    closeCell.val.style.color = ink;

    const diff = bar.close - bar.open;
    const pct = bar.open !== 0 ? (diff / bar.open) * 100 : 0;
    const sign = diff > 0 ? '+' : diff < 0 ? '-' : '';
    const diffText = `${sign}${formatFixedPrice(Math.abs(diff), dp)}`;
    const pctText = `${sign}${Math.abs(pct).toFixed(2)}%`;

    changeEl.textContent = `${diffText} (${pctText})`;
    changeEl.style.color = ink;

    if (visibilityChanged) {
      syncLegendShift();
    }
  }

  function refreshAll() {
    applySurfaceTokens();
    renderMarketAndStatus();
    renderValues();
  }

  const ro = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => syncLegendShift())
    : null;
  ro?.observe(container);
  ro?.observe(root);
  if (deps.extraShiftEl) {
    ro?.observe(deps.extraShiftEl);
  }

  const unsubs: Array<() => void> = [
    chart.renderer.onCrosshairMove((ev: CrosshairEvent) => {
      if (ev.ohlc) {
        hoverBar = {
          time: ev.ohlc.time,
          open: ev.ohlc.open,
          high: ev.ohlc.high,
          low: ev.ohlc.low,
          close: ev.ohlc.close,
        };
      } else {
        hoverBar = null;
      }
      renderValues();
    }),
    chart.on('bar', (b) => {
      liveLatestBar = b;
      if (hoverBar !== null) {
        const style = (chart.renderer.get('shownPriceStyle') as string | undefined) || 'candles';
        if (hoverBar.time === b.time) {
          if (style === 'heikinashi') {
            const fromWin = readBarFromDataWindow();
            if (fromWin) hoverBar = { ...fromWin, time: hoverBar.time };
          } else {
            hoverBar = b;
          }
        }
      }
      renderValues();
    }),
    chart.on('load:start', () => {
      loadingBars = true;
      hoverBar = null;
      liveLatestBar = null;
      refreshAll();
    }),
    chart.on('load:end', ({ bars }) => {
      loadingBars = false;
      if (bars > 0) {
        liveLatestBar = null;
      }
      refreshAll();
    }),
    chart.on('history:complete', () => {
      if (!loadingBars) {
        renderValues();
      }
    }),
    chart.on('market:changed', () => {
      hoverBar = null;
      liveLatestBar = null;
      refreshAll();
    }),
    chart.on('symbol:facts', () => {
      lastValuesSig = '';
      renderValues();
    }),
    chart.on('theme:changed', () => {
      applySurfaceTokens();
      renderValues();
    }),
    chart.on('priceStyle:change', () => {
      queueMicrotask(() => {
        if (hoverBar !== null) {
          const fromWin = readBarFromDataWindow();
          if (fromWin) hoverBar = { ...fromWin, time: hoverBar.time };
        }
        renderValues();
      });
    }),
    chart.renderer.onConfigChanged(() => {
      applySurfaceTokens();
      lastValuesSig = '';
      renderValues();
    }),
    chart.on('replay:start', () => {
      hoverBar = null;
      liveLatestBar = null;
      refreshAll();
    }),
    chart.on('replay:step', () => {
      if (hoverBar === null) {
        liveLatestBar = null;
      }
      renderValues();
    }),
    chart.on('replay:tick', () => {
      if (hoverBar !== null) {
        const fromWin = readBarFromDataWindow();
        if (fromWin) hoverBar = { ...fromWin, time: hoverBar.time };
      } else {
        liveLatestBar = null;
      }
      renderValues();
    }),
    chart.on('replay:end', () => {
      hoverBar = null;
      liveLatestBar = null;
      refreshAll();
    }),
    chart.on('script:run', () => {
      syncLegendShift();
    }),
    chart.on('indicator:added', () => {
      syncLegendShift();
    }),
    chart.on('indicator:removed', () => {
      syncLegendShift();
    }),
    chart.on('indicator:visibility', () => {
      syncLegendShift();
    }),
    chart.on('pane:changed', () => {
      syncLegendShift();
    }),
  ];

  refreshAll();

  return {
    refresh: refreshAll,
    refreshMarket: () => {
      renderMarketAndStatus();
      syncLegendShift();
    },
    refreshStatus: () => {
      renderMarketAndStatus();
      syncLegendShift();
    },
    refreshLayout: () => {
      syncLegendShift();
    },
    destroy: () => {
      for (const unsub of unsubs) unsub();
      ro?.disconnect();
      root.remove();
      container.classList.remove('has-ohlc-statusline');
      container.style.removeProperty('--ohlc-statusline-height');
      container.style.removeProperty('--ohlc-legend-shift');
    },
  };
}
