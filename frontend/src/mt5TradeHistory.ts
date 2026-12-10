import {
  clockCorrection,
  distToSegment,
  registerRendererLayer,
  timeframeToMs,
  type RendererLayerArgs,
  type Vela,
} from '@luxalgo/vela';
import {
  api,
  type Mt5ClosedTrade,
  type Mt5OpenPosition,
  type Mt5Status,
} from './api';
import { formatPrice } from './replayBrokerSpecs';

export const MT5_TRADE_HISTORY_LAYER_ID = 'rawcharting-mt5-trade-history';

type TimeInterval = [number, number];

interface SymbolHistoryCache {
  accountCurrency: string;
  digits: number;
  covered: TimeInterval[];
  closedById: Map<string, Mt5ClosedTrade>;
  closedTradesList: Mt5ClosedTrade[];
  openPositions: Mt5OpenPosition[];
  lastOpenSyncMs: number;
}

interface RenderSnapshot {
  enabled: boolean;
  accountCurrency: string;
  digits: number;
  closedTrades: Mt5ClosedTrade[];
  openPositions: Mt5OpenPosition[];
  replayActive: boolean;
  replayCursorTime: number | null;
  version: number;
}

interface OverlayHooks {
  formatTime: (ms: number) => string;
  getSnapshot: () => RenderSnapshot;
}

interface PlacedRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface HoverHit {
  kind: 'closed' | 'open';
  closed?: Mt5ClosedTrade;
  open?: Mt5OpenPosition;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  dist: number;
}

const layerSlot: {
  registered: boolean;
  mountedCanvas: HTMLCanvasElement | null;
  lastLayerArgs: RendererLayerArgs | null;
} = {
  registered: false,
  mountedCanvas: null,
  lastLayerArgs: null,
};
let activeHooks: OverlayHooks | null = null;

function redrawLayer(): void {
  if (layerSlot.mountedCanvas && layerSlot.lastLayerArgs) {
    renderTradeHistoryLayer(layerSlot.mountedCanvas, layerSlot.lastLayerArgs);
  }
}

function isDarkTheme(args: RendererLayerArgs): boolean {
  const bg = String(args.theme?.background ?? '').trim();
  const m = bg.match(/^#?([0-9a-f]{6})$/i);
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.45;
}

function formatLots(lots: number): string {
  if (!Number.isFinite(lots)) return '0.00';
  if (Math.abs(lots * 100 - Math.round(lots * 100)) < 1e-6) {
    return lots.toFixed(2);
  }
  return lots.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

function formatAccountPnl(value: number, currency: string): string {
  if (!Number.isFinite(value)) return '0.00';
  const ccy = (currency || 'USD').trim().toUpperCase() || 'USD';
  const absVal = Math.abs(value);
  const rounded = Math.round((absVal + Number.EPSILON) * 100) / 100;
  const isJpy = ccy === 'JPY';
  const formatted = rounded.toLocaleString('en-US', {
    minimumFractionDigits: isJpy && Math.abs(rounded - Math.round(rounded)) < 1e-6 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  const sign = value > 0.0001 ? '+' : value < -0.0001 ? '-' : '';
  switch (ccy) {
    case 'USD':
      return `${sign}$${formatted}`;
    case 'EUR':
      return `${sign}€${formatted}`;
    case 'GBP':
      return `${sign}£${formatted}`;
    case 'JPY':
      return `${sign}¥${formatted}`;
    default:
      return `${sign}${formatted} ${ccy}`;
  }
}

function rectsOverlap(a: PlacedRect, b: PlacedRect, pad = 4): boolean {
  return !(
    a.x + a.w + pad <= b.x ||
    b.x + b.w + pad <= a.x ||
    a.y + a.h + pad <= b.y ||
    b.y + b.h + pad <= a.y
  );
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function drawEntryMarker(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  side: 'BUY' | 'SELL',
  fill: string,
  outline: string,
  scaleFactor = 1,
) {
  const s = 5.5 * scaleFactor;
  ctx.save();
  ctx.fillStyle = fill;
  ctx.strokeStyle = outline;
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  if (side === 'BUY') {
    ctx.moveTo(x, y - s);
    ctx.lineTo(x - s * 0.88, y + s * 0.72);
    ctx.lineTo(x + s * 0.88, y + s * 0.72);
  } else {
    ctx.moveTo(x, y + s);
    ctx.lineTo(x - s * 0.88, y - s * 0.72);
    ctx.lineTo(x + s * 0.88, y - s * 0.72);
  }
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

function drawExitMarker(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  fill: string,
  outline: string,
  scaleFactor = 1,
) {
  const r = 4.6 * scaleFactor;
  ctx.save();
  ctx.fillStyle = fill;
  ctx.strokeStyle = outline;
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  ctx.moveTo(x, y - r);
  ctx.lineTo(x + r, y);
  ctx.lineTo(x, y + r);
  ctx.lineTo(x - r, y);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

function renderTradeHistoryLayer(canvas: HTMLCanvasElement, args: RendererLayerArgs) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = args.coords.dpr || window.devicePixelRatio || 1;
  const fullW = canvas.width / dpr;
  const fullH = canvas.height / dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, fullW, fullH);

  const hooks = activeHooks;
  if (!hooks) return;
  const snap = hooks.getSnapshot();
  if (!snap.enabled) return;

  const { coords, scale, bounds, cursor } = args;
  if (coords.width <= 4 || bounds.height <= 4) return;

  const dark = isDarkTheme(args);
  const markerOutline = dark ? '#0b101a' : '#ffffff';
  const buyColor = dark ? '#10b981' : '#089981';
  const sellColor = dark ? '#fb7185' : '#f23645';
  const winColor = dark ? '#34d399' : '#059669';
  const lossColor = dark ? '#fb7185' : '#e11d48';
  const pillBg = dark ? 'rgba(15, 23, 42, 0.90)' : 'rgba(255, 255, 255, 0.92)';
  const pillText = dark ? '#e2e8f0' : '#0f172a';
  const pillSubText = dark ? '#94a3b8' : '#475569';

  const replayCutoff = snap.replayActive ? snap.replayCursorTime : null;

  interface VisibleClosed {
    trade: Mt5ClosedTrade;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    isWin: boolean;
  }

  interface VisibleOpen {
    pos: Mt5OpenPosition;
    x1: number;
    y1: number;
  }

  const visibleClosed: VisibleClosed[] = [];
  for (const tr of snap.closedTrades) {
    if (replayCutoff !== null && (tr.open_time > replayCutoff || tr.close_time > replayCutoff)) {
      continue;
    }
    const x1 = coords.timeToX(tr.open_time);
    const x2 = coords.timeToX(tr.close_time);
    const y1 = coords.priceToY(tr.open_price, scale, bounds);
    const y2 = coords.priceToY(tr.close_price, scale, bounds);
    if (!Number.isFinite(x1) || !Number.isFinite(x2) || !Number.isFinite(y1) || !Number.isFinite(y2)) {
      continue;
    }
    if (Math.max(x1, x2) < -24 || Math.min(x1, x2) > coords.width + 24) {
      continue;
    }
    visibleClosed.push({
      trade: tr,
      x1,
      y1,
      x2,
      y2,
      isWin: tr.net_pnl >= 0,
    });
  }

  const visibleOpen: VisibleOpen[] = [];
  for (const pos of snap.openPositions) {
    if (replayCutoff !== null && pos.open_time > replayCutoff) {
      continue;
    }
    const x1 = coords.timeToX(pos.open_time);
    const y1 = coords.priceToY(pos.open_price, scale, bounds);
    if (!Number.isFinite(x1) || !Number.isFinite(y1)) continue;
    visibleOpen.push({ pos, x1, y1 });
  }

  if (visibleClosed.length === 0 && visibleOpen.length === 0) return;

  // Hit-test cursor against visible trades (only inside price pane bounds)
  let hoverHit: HoverHit | null = null;
  if (
    cursor &&
    cursor.x >= 0 &&
    cursor.x <= coords.width &&
    cursor.y >= bounds.top &&
    cursor.y <= bounds.top + bounds.height
  ) {
    let bestDist = 9;
    for (const item of visibleClosed) {
      const dEntry = Math.hypot(cursor.x - item.x1, cursor.y - item.y1);
      const dExit = Math.hypot(cursor.x - item.x2, cursor.y - item.y2);
      const dSeg = distToSegment(cursor.x, cursor.y, item.x1, item.y1, item.x2, item.y2);
      const d = Math.min(dEntry, dExit, dSeg);
      if (d < bestDist) {
        bestDist = d;
        hoverHit = {
          kind: 'closed',
          closed: item.trade,
          x1: item.x1,
          y1: item.y1,
          x2: item.x2,
          y2: item.y2,
          dist: d,
        };
      }
    }
    for (const item of visibleOpen) {
      const startX = Math.max(0, item.x1);
      const dEntry = Math.hypot(cursor.x - item.x1, cursor.y - item.y1);
      const dLine =
        cursor.x >= startX - 6 ? Math.abs(cursor.y - item.y1) : Infinity;
      const d = Math.min(dEntry, dLine);
      if (d < bestDist) {
        bestDist = d;
        hoverHit = {
          kind: 'open',
          open: item.pos,
          x1: item.x1,
          y1: item.y1,
          x2: coords.width,
          y2: item.y1,
          dist: d,
        };
      }
    }
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, bounds.top, coords.width, bounds.height);
  ctx.clip();

  // 1) Draw closed trade dashed connector lines
  for (const item of visibleClosed) {
    const isHovered = hoverHit?.kind === 'closed' && hoverHit.closed?.id === item.trade.id;
    const lineColor = item.isWin ? winColor : lossColor;
    ctx.save();
    ctx.strokeStyle = lineColor;
    ctx.globalAlpha = isHovered ? 0.98 : 0.72;
    ctx.lineWidth = isHovered ? 2.4 : 1.4;
    ctx.setLineDash(isHovered ? [5, 3] : [4, 3]);
    ctx.beginPath();
    ctx.moveTo(item.x1, item.y1);
    ctx.lineTo(item.x2, item.y2);
    ctx.stroke();
    ctx.restore();
  }

  // 2) Draw open MT5 positions (entry line + optional SL/TP reference lines)
  for (const item of visibleOpen) {
    const { pos, x1, y1 } = item;
    const isHovered = hoverHit?.kind === 'open' && hoverHit.open?.id === pos.id;
    const sideColor = pos.side === 'BUY' ? buyColor : sellColor;
    const startX = Math.max(0, x1);

    if (y1 >= bounds.top - 4 && y1 <= bounds.top + bounds.height + 4 && startX <= coords.width) {
      ctx.save();
      ctx.strokeStyle = sideColor;
      ctx.globalAlpha = isHovered ? 0.95 : 0.78;
      ctx.lineWidth = isHovered ? 2 : 1.35;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(startX, Math.round(y1) + 0.5);
      ctx.lineTo(coords.width, Math.round(y1) + 0.5);
      ctx.stroke();
      ctx.restore();
    }

    if (pos.sl !== null && pos.sl > 0) {
      const slY = coords.priceToY(pos.sl, scale, bounds);
      if (Number.isFinite(slY) && slY >= bounds.top - 2 && slY <= bounds.top + bounds.height + 2) {
        ctx.save();
        ctx.strokeStyle = lossColor;
        ctx.globalAlpha = 0.5;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(startX, Math.round(slY) + 0.5);
        ctx.lineTo(coords.width, Math.round(slY) + 0.5);
        ctx.stroke();
        ctx.restore();
      }
    }

    if (pos.tp !== null && pos.tp > 0) {
      const tpY = coords.priceToY(pos.tp, scale, bounds);
      if (Number.isFinite(tpY) && tpY >= bounds.top - 2 && tpY <= bounds.top + bounds.height + 2) {
        ctx.save();
        ctx.strokeStyle = winColor;
        ctx.globalAlpha = 0.5;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(startX, Math.round(tpY) + 0.5);
        ctx.lineTo(coords.width, Math.round(tpY) + 0.5);
        ctx.stroke();
        ctx.restore();
      }
    }

    if (x1 >= -12 && x1 <= coords.width + 12) {
      drawEntryMarker(ctx, x1, y1, pos.side, sideColor, markerOutline, isHovered ? 1.25 : 1);
    }
  }

  // 3) Draw closed trade entry & exit markers
  for (const item of visibleClosed) {
    const isHovered = hoverHit?.kind === 'closed' && hoverHit.closed?.id === item.trade.id;
    const scaleFactor = isHovered ? 1.25 : 1;
    const entryColor = item.trade.side === 'BUY' ? buyColor : sellColor;
    const exitColor = item.isWin ? winColor : lossColor;
    if (item.x1 >= -12 && item.x1 <= coords.width + 12) {
      drawEntryMarker(ctx, item.x1, item.y1, item.trade.side, entryColor, markerOutline, scaleFactor);
    }
    if (item.x2 >= -12 && item.x2 <= coords.width + 12) {
      drawExitMarker(ctx, item.x2, item.y2, exitColor, markerOutline, scaleFactor);
    }
  }

  // 4) Draw lot size + PnL badges with collision avoidance
  const placedRects: PlacedRect[] = [];
  ctx.font = '600 10.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.textBaseline = 'middle';

  const pillH = 18;
  const padX = 6;
  const minX = 4;
  const maxX = Math.max(minX, coords.width - 4);
  const minY = bounds.top + 4;
  const maxY = Math.max(minY, bounds.top + bounds.height - pillH - 4);

  const tryPlaceBadge = (
    idealX: number,
    idealY: number,
    altY: number,
    sideLabel: string,
    sideColor: string,
    pnlLabel: string,
    pnlColor: string,
    borderColor: string,
    force = false,
  ) => {
    const sideW = ctx.measureText(sideLabel).width;
    const sepW = ctx.measureText(' · ').width;
    const pnlW = ctx.measureText(pnlLabel).width;
    const w = Math.ceil(padX * 2 + sideW + sepW + pnlW);

    const clampX = Math.max(minX, Math.min(maxX - w, idealX));
    const candidatesY = [
      Math.max(minY, Math.min(maxY, idealY)),
      Math.max(minY, Math.min(maxY, altY)),
      Math.max(minY, Math.min(maxY, idealY - pillH - 4)),
      Math.max(minY, Math.min(maxY, altY + pillH + 4)),
    ];

    let chosen: PlacedRect | null = null;
    for (const cy of candidatesY) {
      const cand: PlacedRect = { x: clampX, y: cy, w, h: pillH };
      if (!placedRects.some((r) => rectsOverlap(r, cand, 3))) {
        chosen = cand;
        break;
      }
    }
    if (!chosen && !force) return;
    if (!chosen) {
      chosen = { x: clampX, y: candidatesY[0], w, h: pillH };
    }
    placedRects.push(chosen);

    ctx.save();
    drawRoundedRect(ctx, chosen.x, chosen.y, chosen.w, chosen.h, 4);
    ctx.fillStyle = pillBg;
    ctx.fill();
    ctx.strokeStyle = borderColor;
    ctx.lineWidth = force ? 1.5 : 1;
    ctx.stroke();

    const midY = chosen.y + chosen.h / 2 + 0.5;
    let curX = chosen.x + padX;
    ctx.fillStyle = sideColor;
    ctx.fillText(sideLabel, curX, midY);
    curX += sideW;
    ctx.fillStyle = pillSubText;
    ctx.fillText(' · ', curX, midY);
    curX += sepW;
    ctx.fillStyle = pnlColor;
    ctx.fillText(pnlLabel, curX, midY);
    ctx.restore();
  };

  // Open position badges first (anchored near right side so always clear)
  for (const item of visibleOpen) {
    const { pos, y1 } = item;
    if (y1 < bounds.top - 14 || y1 > bounds.top + bounds.height + 14) continue;
    const sideColor = pos.side === 'BUY' ? buyColor : sellColor;
    const pnlColor = pos.net_pnl >= 0 ? winColor : lossColor;
    const sideLabel = `${pos.side} ${formatLots(pos.lots)}`;
    const pnlLabel = `${formatAccountPnl(pos.net_pnl, snap.accountCurrency)} OPEN`;
    const totalW = Math.ceil(padX * 2 + ctx.measureText(`${sideLabel} · ${pnlLabel}`).width);
    const isHovered = hoverHit?.kind === 'open' && hoverHit.open?.id === pos.id;
    tryPlaceBadge(
      coords.width - totalW - 10,
      y1 - pillH / 2,
      y1 - pillH - 6,
      sideLabel,
      sideColor,
      pnlLabel,
      pnlColor,
      sideColor,
      isHovered,
    );
  }

  // Closed trade badges anchored at exit (or entry if exit is offscreen while entry is visible)
  const sortedClosedForBadges = [...visibleClosed].sort(
    (a, b) => b.trade.close_time - a.trade.close_time,
  );
  for (const item of sortedClosedForBadges) {
    const tr = item.trade;
    const isHovered = hoverHit?.kind === 'closed' && hoverHit.closed?.id === tr.id;
    const exitVisible =
      item.x2 >= -6 &&
      item.x2 <= coords.width + 6 &&
      item.y2 >= bounds.top - 12 &&
      item.y2 <= bounds.top + bounds.height + 12;
    const entryVisible =
      item.x1 >= -6 &&
      item.x1 <= coords.width + 6 &&
      item.y1 >= bounds.top - 12 &&
      item.y1 <= bounds.top + bounds.height + 12;

    if (!exitVisible && !entryVisible) continue;
    const anchorX = exitVisible ? item.x2 : item.x1;
    const anchorY = exitVisible ? item.y2 : item.y1;

    const sideColor = tr.side === 'BUY' ? buyColor : sellColor;
    const pnlColor = item.isWin ? winColor : lossColor;
    const sideLabel = `${tr.side} ${formatLots(tr.lots)}`;
    const pnlLabel = formatAccountPnl(tr.net_pnl, snap.accountCurrency);
    const totalW = Math.ceil(padX * 2 + ctx.measureText(`${sideLabel} · ${pnlLabel}`).width);

    const placeAbove = tr.side === 'BUY' ? item.isWin : !item.isWin;
    const idealY = placeAbove ? anchorY - pillH - 8 : anchorY + 8;
    const altY = placeAbove ? anchorY + 8 : anchorY - pillH - 8;

    tryPlaceBadge(
      anchorX - totalW / 2,
      idealY,
      altY,
      sideLabel,
      sideColor,
      pnlLabel,
      pnlColor,
      pnlColor,
      isHovered,
    );
  }

  // 5) Draw rich hover tooltip if cursor is over any trade
  if (hoverHit && cursor) {
    const digits = snap.digits;
    const lines: Array<{ text: string; color: string; bold?: boolean }> = [];
    let accentColor = winColor;

    if (hoverHit.kind === 'closed' && hoverHit.closed) {
      const tr = hoverHit.closed;
      const isWin = tr.net_pnl >= 0;
      accentColor = isWin ? winColor : lossColor;
      const sideCol = tr.side === 'BUY' ? buyColor : sellColor;
      lines.push({
        text: `${tr.side} ${formatLots(tr.lots)} lots   ${formatAccountPnl(tr.net_pnl, snap.accountCurrency)}`,
        color: isWin ? winColor : lossColor,
        bold: true,
      });
      lines.push({
        text: `Entry: ${formatPrice(tr.open_price, digits)} · ${hooks.formatTime(tr.open_time)}`,
        color: sideCol,
      });
      lines.push({
        text: `Exit:  ${formatPrice(tr.close_price, digits)} · ${hooks.formatTime(tr.close_time)} (${tr.reason})`,
        color: pillText,
      });
      const details: string[] = [];
      if (tr.commission !== 0 || tr.swap !== 0 || tr.fee !== 0) {
        details.push(`Gross ${formatAccountPnl(tr.profit, snap.accountCurrency)}`);
        if (tr.commission !== 0) details.push(`Comm ${formatAccountPnl(tr.commission, snap.accountCurrency)}`);
        if (tr.swap !== 0) details.push(`Swap ${formatAccountPnl(tr.swap, snap.accountCurrency)}`);
        if (tr.fee !== 0) details.push(`Fee ${formatAccountPnl(tr.fee, snap.accountCurrency)}`);
      }
      if (tr.comment) details.push(tr.comment);
      if (details.length > 0) {
        lines.push({ text: details.join(' · '), color: pillSubText });
      }
    } else if (hoverHit.kind === 'open' && hoverHit.open) {
      const pos = hoverHit.open;
      const isWin = pos.net_pnl >= 0;
      accentColor = pos.side === 'BUY' ? buyColor : sellColor;
      lines.push({
        text: `${pos.side} ${formatLots(pos.lots)} lots · OPEN   ${formatAccountPnl(pos.net_pnl, snap.accountCurrency)}`,
        color: isWin ? winColor : lossColor,
        bold: true,
      });
      lines.push({
        text: `Entry: ${formatPrice(pos.open_price, digits)} · ${hooks.formatTime(pos.open_time)}`,
        color: pillText,
      });
      const levels: string[] = [`Now: ${formatPrice(pos.current_price, digits)}`];
      if (pos.sl !== null) levels.push(`SL: ${formatPrice(pos.sl, digits)}`);
      if (pos.tp !== null) levels.push(`TP: ${formatPrice(pos.tp, digits)}`);
      lines.push({ text: levels.join(' · '), color: pillSubText });
      if (pos.commission !== 0 || pos.swap !== 0) {
        const extra = [`Float ${formatAccountPnl(pos.profit, snap.accountCurrency)}`];
        if (pos.commission !== 0) extra.push(`Comm ${formatAccountPnl(pos.commission, snap.accountCurrency)}`);
        if (pos.swap !== 0) extra.push(`Swap ${formatAccountPnl(pos.swap, snap.accountCurrency)}`);
        lines.push({ text: extra.join(' · '), color: pillSubText });
      }
    }

    if (lines.length > 0) {
      ctx.save();
      const lineH = 16;
      const boxPadX = 10;
      const boxPadY = 8;
      let maxW = 0;
      for (const ln of lines) {
        ctx.font = `${ln.bold ? '700' : '500'} 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
        maxW = Math.max(maxW, ctx.measureText(ln.text).width);
      }
      const boxW = Math.ceil(maxW + boxPadX * 2);
      const boxH = Math.ceil(lines.length * lineH + boxPadY * 2);

      let bx = cursor.x + 14;
      if (bx + boxW > coords.width - 8) {
        bx = cursor.x - boxW - 14;
      }
      bx = Math.max(6, Math.min(coords.width - boxW - 6, bx));

      let by = cursor.y - boxH - 12;
      if (by < bounds.top + 6) {
        by = cursor.y + 16;
      }
      by = Math.max(bounds.top + 6, Math.min(bounds.top + bounds.height - boxH - 6, by));

      drawRoundedRect(ctx, bx, by, boxW, boxH, 7);
      ctx.fillStyle = dark ? 'rgba(15, 23, 42, 0.96)' : 'rgba(255, 255, 255, 0.97)';
      ctx.fill();
      ctx.strokeStyle = accentColor;
      ctx.lineWidth = 1.25;
      ctx.stroke();

      ctx.textBaseline = 'middle';
      for (let i = 0; i < lines.length; i++) {
        const ln = lines[i];
        ctx.font = `${ln.bold ? '700' : '500'} 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
        ctx.fillStyle = ln.color;
        ctx.fillText(ln.text, bx + boxPadX, by + boxPadY + i * lineH + lineH / 2);
      }
      ctx.restore();
    }
  }

  ctx.restore();
}

export function registerMt5TradeHistoryLayer(): void {
  if (layerSlot.registered) return;
  layerSlot.registered = true;
  registerRendererLayer({
    id: MT5_TRADE_HISTORY_LAYER_ID,
    placement: 'above-data',
    repaintOnCursor: true,
    create() {
      let ownCanvas: HTMLCanvasElement | null = null;
      return {
        mount(canvas: HTMLCanvasElement) {
          ownCanvas = canvas;
          layerSlot.mountedCanvas = canvas;
        },
        render(args: RendererLayerArgs) {
          layerSlot.lastLayerArgs = args;
          if (!layerSlot.mountedCanvas && ownCanvas) {
            layerSlot.mountedCanvas = ownCanvas;
          }
          if (!ownCanvas) return;
          renderTradeHistoryLayer(ownCanvas, args);
        },
        destroy() {
          if (layerSlot.mountedCanvas === ownCanvas) {
            layerSlot.mountedCanvas = null;
            layerSlot.lastLayerArgs = null;
          }
          ownCanvas = null;
        },
      };
    },
  });
}

function mergeIntervals(intervals: TimeInterval[]): TimeInterval[] {
  if (intervals.length === 0) return [];
  const sorted = [...intervals]
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b >= a)
    .sort((a, b) => a[0] - b[0]);
  if (sorted.length === 0) return [];
  const merged: TimeInterval[] = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i];
    const last = merged[merged.length - 1];
    if (s <= last[1] + 5_000) {
      last[1] = Math.max(last[1], e);
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

function isRangeCovered(covered: TimeInterval[], fromMs: number, toMs: number): boolean {
  for (const [s, e] of covered) {
    if (s <= fromMs && e >= toMs) return true;
  }
  return false;
}

function computeMissingRanges(
  covered: TimeInterval[],
  targetFrom: number,
  targetTo: number,
): TimeInterval[] {
  if (targetTo < targetFrom) return [];
  const missing: TimeInterval[] = [];
  let cursor = targetFrom;
  for (const [s, e] of covered) {
    if (e < cursor) continue;
    if (s > targetTo) break;
    if (s > cursor) {
      missing.push([cursor, Math.min(s, targetTo)]);
    }
    cursor = Math.max(cursor, e + 1);
    if (cursor > targetTo) break;
  }
  if (cursor <= targetTo) {
    missing.push([cursor, targetTo]);
  }
  return missing;
}

export interface Mt5TradeHistoryDeps {
  chart: Vela;
  toggleBtn: HTMLButtonElement;
  countBadge: HTMLSpanElement;
  getMarket: () => { symbol: string; timeframe: string };
  getStatus: () => Mt5Status | null;
  getLatestBarTime: (symbol: string, tf: string) => number | null;
  isSwitchingMarket?: () => boolean;
  formatTime: (ms: number) => string;
  onToggleChange?: (enabled: boolean) => void;
  onError?: (message: string) => void;
}

export interface Mt5TradeHistoryController {
  isEnabled: () => boolean;
  setEnabled: (enabled: boolean, opts?: { notify?: boolean }) => void;
  onMarketChanged: () => void;
  onViewportChanged: (range?: { from: number; to: number } | null) => void;
  onBarsUpdated: () => void;
  onAccountChanged: () => void;
  onReplayChanged: () => void;
  destroy: () => void;
}

export function createMt5TradeHistoryController(
  deps: Mt5TradeHistoryDeps,
): Mt5TradeHistoryController {
  registerMt5TradeHistoryLayer();

  let enabled = false;
  let destroyed = false;
  let versionCounter = 0;
  let debounceTimer: number | null = null;
  let liveTailTimer: number | null = null;
  let inFlightAbort: AbortController | null = null;
  let inFlightKey: string | null = null;
  let pendingRecheck = false;
  let lastViewport: { from: number; to: number } | null = null;
  let lastErrorKey = '';

  const symbolCache = new Map<string, SymbolHistoryCache>();

  function getAccountKey(): string {
    const st = deps.getStatus();
    if (!st || !st.connected) return '';
    return `${st.active_terminal_path ?? ''}|${st.account_login ?? ''}|${st.server ?? ''}`;
  }

  function normalizeSymbolKey(symbol: string): string {
    return symbol.replace(/^rawcharting:/i, '').trim().toUpperCase();
  }

  function getCacheKey(symbol: string): string | null {
    const acct = getAccountKey();
    const sym = normalizeSymbolKey(symbol);
    if (!acct || !sym) return null;
    return `${acct}\0${sym}`;
  }

  function getOrCreateCache(key: string): SymbolHistoryCache {
    let entry = symbolCache.get(key);
    if (!entry) {
      entry = {
        accountCurrency: deps.getStatus()?.account_currency || 'USD',
        digits: 5,
        covered: [],
        closedById: new Map(),
        closedTradesList: [],
        openPositions: [],
        lastOpenSyncMs: 0,
      };
      symbolCache.set(key, entry);
    }
    return entry;
  }

  function setLoadingState(loading: boolean) {
    deps.toggleBtn.classList.toggle('is-loading', loading && enabled);
  }

  function buildSnapshot(): RenderSnapshot {
    const replayState = deps.chart.replay.state;
    const { symbol } = deps.getMarket();
    const key = getCacheKey(symbol);
    const entry = key ? symbolCache.get(key) : undefined;
    const st = deps.getStatus();
    const acctCcy = entry?.accountCurrency || st?.account_currency || 'USD';

    if (!enabled || !st?.connected || !entry) {
      return {
        enabled: false,
        accountCurrency: acctCcy,
        digits: entry?.digits ?? 5,
        closedTrades: [],
        openPositions: [],
        replayActive: replayState.active,
        replayCursorTime: replayState.cursorTime ?? null,
        version: versionCounter,
      };
    }

    return {
      enabled: true,
      accountCurrency: acctCcy,
      digits: entry.digits,
      closedTrades: entry.closedTradesList,
      openPositions: entry.openPositions,
      replayActive: replayState.active,
      replayCursorTime: replayState.cursorTime ?? null,
      version: versionCounter,
    };
  }

  function updateCountBadge(snap: RenderSnapshot): void {
    const vr = lastViewport ?? deps.chart.getVisibleRange();
    let visibleCount = 0;
    if (snap.enabled) {
      if (vr) {
        const replayCutoff = snap.replayActive ? snap.replayCursorTime : null;
        for (const tr of snap.closedTrades) {
          if (replayCutoff !== null && (tr.open_time > replayCutoff || tr.close_time > replayCutoff)) {
            continue;
          }
          if (Math.max(tr.open_time, tr.close_time) >= vr.from && Math.min(tr.open_time, tr.close_time) <= vr.to) {
            visibleCount += 1;
          }
        }
        for (const pos of snap.openPositions) {
          if (replayCutoff !== null && pos.open_time > replayCutoff) continue;
          visibleCount += 1;
        }
      } else {
        visibleCount = snap.closedTrades.length + snap.openPositions.length;
      }
    }

    if (enabled && visibleCount > 0) {
      deps.countBadge.textContent = String(visibleCount);
      deps.countBadge.classList.remove('hidden');
    } else {
      deps.countBadge.classList.add('hidden');
    }
  }

  function syncUiAndPushLayer() {
    if (destroyed) return;
    deps.toggleBtn.classList.toggle('active', enabled);
    deps.toggleBtn.setAttribute('aria-pressed', enabled ? 'true' : 'false');

    const snap = buildSnapshot();
    updateCountBadge(snap);

    versionCounter += 1;
    redrawLayer();
  }

  activeHooks = {
    formatTime: deps.formatTime,
    getSnapshot: buildSnapshot,
  };

  function cancelInFlight() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (inFlightAbort) {
      inFlightAbort.abort();
      inFlightAbort = null;
    }
    inFlightKey = null;
    pendingRecheck = false;
    setLoadingState(false);
  }

  function computeWindowParams(vr: { from: number; to: number }, tf: string) {
    const tfMs = Math.max(60_000, timeframeToMs(tf));
    const visSpan = Math.max(vr.to - vr.from, tfMs * 20);
    const softMargin = Math.min(Math.max(visSpan * 0.25, tfMs * 10, 15 * 60_000), 14 * 86_400_000);
    const fetchMargin = Math.min(Math.max(visSpan * 0.65, tfMs * 30, 2 * 3_600_000), 45 * 86_400_000);
    const nowMs = clockCorrection.now();
    const upperBound = Math.max(vr.to, nowMs);
    return {
      softFrom: Math.floor(vr.from - softMargin),
      softTo: Math.floor(Math.min(vr.to + softMargin, upperBound)),
      fetchFrom: Math.floor(vr.from - fetchMargin),
      fetchTo: Math.floor(Math.min(vr.to + fetchMargin, upperBound + 120_000)),
      nowMs,
    };
  }

  async function ensureVisibleWindowLoaded(forceTail = false): Promise<void> {
    if (destroyed || !enabled) return;
    if (deps.isSwitchingMarket?.()) return;
    const st = deps.getStatus();
    if (!st?.connected) return;

    const { symbol, timeframe } = deps.getMarket();
    const key = getCacheKey(symbol);
    if (!key) return;

    const vr = deps.chart.getVisibleRange() ?? lastViewport;
    if (!vr) return;
    lastViewport = vr;

    const entry = getOrCreateCache(key);
    const { softFrom, softTo, fetchFrom, fetchTo, nowMs } = computeWindowParams(vr, timeframe);

    const needsCoverage = !isRangeCovered(entry.covered, softFrom, softTo);
    const gaps = needsCoverage ? computeMissingRanges(entry.covered, fetchFrom, fetchTo) : [];

    // Tail sync check only when viewing near live edge or when open positions exist
    const tfMs = Math.max(60_000, timeframeToMs(timeframe));
    const latestBar = deps.getLatestBarTime(symbol, timeframe);
    const nearLiveEdge = vr.to >= (latestBar ?? nowMs) - Math.max(tfMs * 4, 180_000);
    const needTailSync =
      gaps.length === 0 &&
      (forceTail ||
        ((nearLiveEdge || entry.openPositions.length > 0) &&
          nowMs - entry.lastOpenSyncMs >= 3500));

    if (gaps.length === 0 && !needTailSync) {
      syncUiAndPushLayer();
      return;
    }

    if (inFlightAbort) {
      if (inFlightKey === key) {
        pendingRecheck = true;
        return;
      }
      cancelInFlight();
    }

    const controller = new AbortController();
    inFlightAbort = controller;
    inFlightKey = key;
    setLoadingState(true);

    try {
      const requestRanges: TimeInterval[] =
        gaps.length > 0
          ? gaps
          : [[Math.max(fetchFrom, nowMs - 180_000), nowMs + 60_000]];

      for (const [gFrom, gTo] of requestRanges) {
        if (controller.signal.aborted || destroyed || !enabled) break;
        const queryFrom = Math.max(0, Math.floor(gFrom - 30_000));
        const queryTo = Math.floor(gTo + 30_000);
        const res = await api.getTradeHistory(
          symbol,
          queryFrom,
          queryTo,
          true,
          controller.signal,
        );
        if (controller.signal.aborted || destroyed || !enabled) break;

        // Re-verify active key hasn't changed while awaiting
        if (getCacheKey(deps.getMarket().symbol) !== key) break;

        if (res.account_currency) entry.accountCurrency = res.account_currency;
        if (typeof res.digits === 'number' && res.digits >= 0) entry.digits = res.digits;

        for (const tr of res.closed_trades) {
          entry.closedById.set(tr.id, tr);
        }
        if (res.closed_trades.length > 0) {
          entry.closedTradesList = Array.from(entry.closedById.values());
        }
        entry.openPositions = Array.isArray(res.open_positions) ? res.open_positions : [];
        const syncedNow = clockCorrection.now();
        entry.lastOpenSyncMs = syncedNow;
        entry.covered = mergeIntervals([
          ...entry.covered,
          [gFrom, Math.min(gTo, syncedNow - 2_000)],
        ]);
      }

      if (!controller.signal.aborted && !destroyed) {
        lastErrorKey = '';
        syncUiAndPushLayer();
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        const rawMsg = String(err?.message || 'Failed to load MT5 trade history');
        const friendly =
          /not found|404/i.test(rawMsg)
            ? 'Trade History backend route not active yet — restart RawCharting (stopchart.bat -> Launch_Chart.bat).'
            : rawMsg;
        if (lastErrorKey !== friendly) {
          lastErrorKey = friendly;
          deps.onError?.(friendly);
        }
      }
    } finally {
      if (inFlightAbort === controller) {
        inFlightAbort = null;
        inFlightKey = null;
        setLoadingState(false);
        if (pendingRecheck && !destroyed && enabled) {
          pendingRecheck = false;
          void ensureVisibleWindowLoaded(false);
        } else {
          pendingRecheck = false;
        }
      }
    }
  }

  function scheduleWindowCheck(delayMs = 130, forceTail = false) {
    if (!enabled || destroyed) return;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = window.setTimeout(() => {
      debounceTimer = null;
      void ensureVisibleWindowLoaded(forceTail);
    }, delayMs);
  }

  function startOrStopLiveTailTimer() {
    if (liveTailTimer !== null) {
      clearInterval(liveTailTimer);
      liveTailTimer = null;
    }
    if (!enabled || destroyed) return;
    liveTailTimer = window.setInterval(() => {
      if (destroyed || !enabled) return;
      if (document.visibilityState === 'hidden') return;
      if (deps.chart.replay.state.active) return;
      if (!deps.getStatus()?.connected) return;
      void ensureVisibleWindowLoaded(false);
    }, 4000);
  }

  return {
    isEnabled: () => enabled,

    setEnabled: (nextEnabled: boolean, opts) => {
      const target = Boolean(nextEnabled);
      if (enabled === target) return;
      enabled = target;
      if (!enabled) {
        lastErrorKey = '';
        cancelInFlight();
        startOrStopLiveTailTimer();
        syncUiAndPushLayer();
      } else {
        startOrStopLiveTailTimer();
        syncUiAndPushLayer();
        scheduleWindowCheck(0, true);
      }
      if (opts?.notify !== false) {
        deps.onToggleChange?.(enabled);
      }
    },

    onMarketChanged: () => {
      cancelInFlight();
      lastViewport = null;
      syncUiAndPushLayer();
      if (enabled && !deps.isSwitchingMarket?.()) {
        scheduleWindowCheck(40, true);
      }
    },

    onViewportChanged: (range) => {
      if (deps.isSwitchingMarket?.()) return;
      if (range) lastViewport = range;
      if (!enabled) return;
      updateCountBadge(buildSnapshot());
      scheduleWindowCheck(130, false);
    },

    onBarsUpdated: () => {
      if (deps.isSwitchingMarket?.()) return;
      const vr = deps.chart.getVisibleRange();
      if (vr) lastViewport = vr;
      if (!enabled) return;
      syncUiAndPushLayer();
      scheduleWindowCheck(60, false);
    },

    onAccountChanged: () => {
      cancelInFlight();
      if (!deps.getStatus()?.connected) {
        syncUiAndPushLayer();
        return;
      }
      syncUiAndPushLayer();
      if (enabled) {
        scheduleWindowCheck(60, true);
      }
    },

    onReplayChanged: () => {
      syncUiAndPushLayer();
    },

    destroy: () => {
      destroyed = true;
      cancelInFlight();
      if (liveTailTimer !== null) {
        clearInterval(liveTailTimer);
        liveTailTimer = null;
      }
      if (activeHooks?.getSnapshot === buildSnapshot) {
        activeHooks = null;
      }
      versionCounter += 1;
      redrawLayer();
    },
  };
}
