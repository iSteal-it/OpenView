import { registerRendererLayer, type RendererLayerArgs } from '@luxalgo/vela';
import {
  formatPrice,
  formatUsdSigned,
  normalizeBrokerSymbol,
  resolveInstrumentSpec,
  roundToDigits,
  type QuoteRateLookup,
} from './replayBrokerSpecs';
import {
  evaluateTargetImpact,
  validateStopLevels,
  type ReplayClosedTrade,
  type ReplayPosition,
} from './replaySimulator';

export const REPLAY_TRADES_LAYER_ID = 'rawcharting-replay-trades';
export const LIVE_TRADES_LAYER_ID = 'rawcharting-live-trades';

export interface ReplayTradeOverlayDeps {
  layerId?: string;
  isVisible: () => boolean;
  isPickingReplayCandle: () => boolean;
  getActiveSymbol: () => string;
  getOpenPositions: () => readonly ReplayPosition[];
  getClosedTrades: () => readonly ReplayClosedTrade[];
  getCurrentQuotes: (
    symbol: string,
    digitsHint?: number | null,
  ) => { bid: number; ask: number } | null;
  getSpreadPoints: () => number;
  lookupRate: QuoteRateLookup;
  onUpdateStops: (
    id: number,
    patch: { sl?: number | null; tp?: number | null },
  ) => { ok: boolean; error?: string };
  onClosePosition: (id: number) => void;
  onOpenEditModal: (id: number, focus?: 'sl' | 'tp' | 'entry') => void;
  onNotifyError?: (message: string) => void;
}

export interface ReplayTradeOverlayHandle {
  redraw: () => void;
  destroy: () => void;
}

type LineKind = 'entry' | 'sl' | 'tp';

interface HitTarget {
  position: ReplayPosition;
  kind: LineKind;
  y: number;
}

interface DragSession {
  positionId: number;
  sourceKind: LineKind;
  activeKind: 'sl' | 'tp' | null;
  startY: number;
  currY: number;
  moved: boolean;
  previewPrice: number | null;
  valid: boolean;
  invalidMsg: string | null;
}

interface OverlayBinding {
  bind(
    canvas: HTMLCanvasElement,
  ): void;
  render(args: RendererLayerArgs): void;
  unmount(): void;
}

interface LayerSlot {
  registered: boolean;
  activeBinding: OverlayBinding | null;
  mountedLayerCanvas: HTMLCanvasElement | null;
  lastLayerArgs: RendererLayerArgs | null;
}

const layerSlots = new Map<string, LayerSlot>();

function getLayerSlot(layerId: string): LayerSlot {
  let slot = layerSlots.get(layerId);
  if (!slot) {
    slot = {
      registered: false,
      activeBinding: null,
      mountedLayerCanvas: null,
      lastLayerArgs: null,
    };
    layerSlots.set(layerId, slot);
  }
  return slot;
}

function ensureLayerRegistered(layerId: string) {
  const slot = getLayerSlot(layerId);
  if (slot.registered) return;
  slot.registered = true;
  registerRendererLayer({
    id: layerId,
    placement: 'above-data',
    repaintOnCursor: true,
    create() {
      let ownCanvas: HTMLCanvasElement | null = null;
      return {
        mount(canvas: HTMLCanvasElement) {
          ownCanvas = canvas;
          slot.mountedLayerCanvas = canvas;
          slot.activeBinding?.bind(canvas);
        },
        render(args: RendererLayerArgs) {
          slot.lastLayerArgs = args;
          if (!slot.mountedLayerCanvas && ownCanvas) {
            slot.mountedLayerCanvas = ownCanvas;
          }
          slot.activeBinding?.render(args);
        },
        destroy() {
          if (slot.mountedLayerCanvas === ownCanvas) {
            slot.mountedLayerCanvas = null;
            slot.lastLayerArgs = null;
          }
          if (ownCanvas) {
            slot.activeBinding?.unmount();
          }
          ownCanvas = null;
        },
      };
    },
  });
}

/**
 * Call BEFORE creating the Vela chart so the SDK mounts our synced trade-line canvas layer.
 */
export function registerReplayTradeOverlayLayer(layerId: string = REPLAY_TRADES_LAYER_ID): void {
  ensureLayerRegistered(layerId);
}

export function attachReplayTradeOverlay(deps: ReplayTradeOverlayDeps): ReplayTradeOverlayHandle {
  const layerId = deps.layerId ?? REPLAY_TRADES_LAYER_ID;
  const slot = getLayerSlot(layerId);
  ensureLayerRegistered(layerId);

  let canvasEl: HTMLCanvasElement | null = null;
  let plotEl: HTMLElement | null = null;
  let domOverlayEl: HTMLDivElement | null = null;
  let dragBadgeEl: HTMLDivElement | null = null;
  let lastArgs: RendererLayerArgs | null = null;
  let hoverTarget: HitTarget | null = null;
  let drag: DragSession | null = null;
  let destroyed = false;

  const pillMap = new Map<string, HTMLDivElement>();

  function activePositions(): ReplayPosition[] {
    if (!deps.isVisible()) return [];
    const sym = normalizeBrokerSymbol(deps.getActiveSymbol());
    return deps.getOpenPositions().filter((p) => p.cleanSymbol === sym);
  }

  function ensureDomOverlay() {
    if (!canvasEl || !plotEl) return;
    if (!domOverlayEl) {
      domOverlayEl = document.createElement('div');
      domOverlayEl.className = 'rp-chart-overlay';
      plotEl.appendChild(domOverlayEl);
    }
    if (!dragBadgeEl) {
      dragBadgeEl = document.createElement('div');
      dragBadgeEl.className = 'rp-drag-badge hidden';
      domOverlayEl.appendChild(dragBadgeEl);
    }
  }

  let domPillsVisible = false;
  let lastOverlayBoxSig = '';
  let lastBadgeSig = '';

  function clearDomPills() {
    if (!domPillsVisible && pillMap.size === 0 && lastOverlayBoxSig === '' && lastBadgeSig === '') {
      return;
    }
    domPillsVisible = false;
    lastOverlayBoxSig = '';
    lastBadgeSig = '';
    if (domOverlayEl) {
      domOverlayEl.classList.add('hidden');
    }
    for (const el of pillMap.values()) {
      el.remove();
    }
    pillMap.clear();
    if (dragBadgeEl) {
      dragBadgeEl.classList.add('hidden');
    }
  }

  function hitTestLines(plotX: number, plotY: number): HitTarget | null {
    if (!lastArgs || !deps.isVisible()) return null;
    if (deps.isPickingReplayCandle()) return null;
    const { coords, scale, bounds } = lastArgs;
    if (plotX < 0 || plotX > coords.width) return null;
    if (plotY < bounds.top || plotY > bounds.top + bounds.height) return null;

    const positions = activePositions();
    if (positions.length === 0) return null;

    const tol = 7;
    let best: HitTarget | null = null;
    let bestDist = Infinity;

    // Prefer SL / TP over Entry if stacked closely
    const candidates: HitTarget[] = [];
    for (const pos of positions) {
      if (pos.sl !== null) {
        const y = coords.priceToY(pos.sl, scale, bounds);
        if (Number.isFinite(y)) candidates.push({ position: pos, kind: 'sl', y });
      }
      if (pos.tp !== null) {
        const y = coords.priceToY(pos.tp, scale, bounds);
        if (Number.isFinite(y)) candidates.push({ position: pos, kind: 'tp', y });
      }
    }
    for (const pos of positions) {
      const y = coords.priceToY(pos.openPrice, scale, bounds);
      if (Number.isFinite(y)) candidates.push({ position: pos, kind: 'entry', y });
    }

    for (const c of candidates) {
      const d = Math.abs(plotY - c.y);
      if (d <= tol && d < bestDist - (c.kind === 'entry' ? 2 : 0)) {
        best = c;
        bestDist = d;
      }
    }
    return best;
  }

  function defaultStopDistancePrice(pos: ReplayPosition): number {
    if (!lastArgs) {
      const spec = resolveInstrumentSpec(pos.symbol, pos.digits);
      return spec.pipSize * 20;
    }
    const visibleSpan = Math.abs(lastArgs.scale.max - lastArgs.scale.min);
    if (visibleSpan > 0) {
      return roundToDigits(visibleSpan * 0.14, pos.digits);
    }
    const spec = resolveInstrumentSpec(pos.symbol, pos.digits);
    return spec.pipSize * 20;
  }

  function spawnQuickStop(pos: ReplayPosition, kind: 'sl' | 'tp') {
    const quotes = deps.getCurrentQuotes(pos.symbol, pos.digits);
    const refPrice = pos.side === 'BUY' ? quotes?.bid : quotes?.ask;
    const base = typeof refPrice === 'number' && refPrice > 0 ? refPrice : pos.currentPrice;
    const dist = defaultStopDistancePrice(pos);
    const target =
      pos.side === 'BUY'
        ? kind === 'tp'
          ? base + dist
          : base - dist
        : kind === 'tp'
          ? base - dist
          : base + dist;
    const snapped = roundToDigits(Math.max(resolveInstrumentSpec(pos.symbol, pos.digits).point, target), pos.digits);
    const res = deps.onUpdateStops(pos.id, kind === 'sl' ? { sl: snapped } : { tp: snapped });
    if (!res.ok && res.error) {
      deps.onNotifyError?.(res.error);
    }
  }

  function updateDragFromClientY(clientY: number) {
    if (!drag || !plotEl || !lastArgs) return;
    const pos = deps.getOpenPositions().find((p) => p.id === drag!.positionId);
    if (!pos) return;

    const rect = plotEl.getBoundingClientRect();
    const { coords, scale, bounds } = lastArgs;
    const minY = bounds.top + 3;
    const maxY = bounds.top + bounds.height - 3;
    const localY = Math.max(minY, Math.min(maxY, clientY - rect.top));
    drag.currY = localY;

    if (!drag.moved && Math.abs(localY - drag.startY) >= 4) {
      drag.moved = true;
    }
    if (!drag.moved) return;

    const rawPrice = coords.yToPrice(localY, scale, bounds);
    if (!Number.isFinite(rawPrice) || rawPrice <= 0) return;
    const snapped = roundToDigits(rawPrice, pos.digits);
    drag.previewPrice = snapped;

    const quotes = deps.getCurrentQuotes(pos.symbol, pos.digits);
    const bid = quotes?.bid ?? pos.currentPrice;
    const ask = quotes?.ask ?? pos.currentPrice;

    if (drag.sourceKind === 'entry') {
      // MT5 behavior: drag above market = TP (BUY) / SL (SELL), drag below = SL (BUY) / TP (SELL)
      if (pos.side === 'BUY') {
        drag.activeKind = snapped >= bid ? 'tp' : 'sl';
      } else {
        drag.activeKind = snapped <= ask ? 'tp' : 'sl';
      }
    } else {
      drag.activeKind = drag.sourceKind;
    }

    const check = validateStopLevels({
      side: pos.side,
      bid,
      ask,
      sl: drag.activeKind === 'sl' ? snapped : pos.sl,
      tp: drag.activeKind === 'tp' ? snapped : pos.tp,
    });
    drag.valid = check.ok;
    drag.invalidMsg = check.ok ? null : check.message;
  }

  function startDragSession(hit: HitTarget, e: PointerEvent) {
    drag = {
      positionId: hit.position.id,
      sourceKind: hit.kind,
      activeKind: hit.kind === 'entry' ? null : hit.kind,
      startY: hit.y,
      currY: hit.y,
      moved: false,
      previewPrice: hit.kind === 'sl' ? hit.position.sl : hit.kind === 'tp' ? hit.position.tp : hit.position.openPrice,
      valid: true,
      invalidMsg: null,
    };

    if (plotEl) plotEl.style.cursor = 'ns-resize';
    document.body.style.cursor = 'ns-resize';

    const onWinMove = (ev: PointerEvent) => {
      updateDragFromClientY(ev.clientY);
      renderAll();
    };

    const finish = () => {
      window.removeEventListener('pointermove', onWinMove, true);
      window.removeEventListener('pointerup', onWinUp, true);
      window.removeEventListener('pointercancel', onWinUp, true);
      if (plotEl) plotEl.style.cursor = '';
      document.body.style.cursor = '';

      const session = drag;
      drag = null;
      if (!session) return;

      if (session.moved && session.activeKind && session.previewPrice !== null) {
        if (!session.valid) {
          deps.onNotifyError?.(session.invalidMsg || 'Invalid stop level relative to current price.');
        } else {
          const res = deps.onUpdateStops(
            session.positionId,
            session.activeKind === 'sl' ? { sl: session.previewPrice } : { tp: session.previewPrice },
          );
          if (!res.ok && res.error) {
            deps.onNotifyError?.(res.error);
          }
        }
      } else if (!session.moved) {
        deps.onOpenEditModal(session.positionId, session.sourceKind);
      }

      renderAll();
    };

    const onWinUp = () => finish();

    window.addEventListener('pointermove', onWinMove, true);
    window.addEventListener('pointerup', onWinUp, true);
    window.addEventListener('pointercancel', onWinUp, true);

    e.preventDefault();
    e.stopPropagation();
    renderAll();
  }

  const onPlotPointerDownCapture = (e: PointerEvent) => {
    if (destroyed || !plotEl || !lastArgs) return;
    if (e.button !== 0 || drag) return;
    if (!deps.isVisible() || deps.isPickingReplayCandle()) return;

    const targetEl = e.target as HTMLElement | null;
    if (targetEl?.closest('.rp-chart-pill-btn')) return;

    // Check if user grabbed an interactive pill body directly
    const dragPill = targetEl?.closest<HTMLElement>('[data-rp-pos-id][data-rp-kind]');
    if (dragPill) {
      const posId = Number(dragPill.dataset.rpPosId);
      const kind = dragPill.dataset.rpKind as LineKind;
      const pos = activePositions().find((p) => p.id === posId);
      if (pos) {
        const rect = plotEl.getBoundingClientRect();
        const y = e.clientY - rect.top;
        startDragSession({ position: pos, kind, y }, e);
        return;
      }
    }

    const rect = plotEl.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const hit = hitTestLines(x, y);
    if (hit) {
      startDragSession(hit, e);
    }
  };

  const onPlotPointerMove = (e: PointerEvent) => {
    if (destroyed || !plotEl || !lastArgs || drag) return;
    if (!deps.isVisible()) {
      if (hoverTarget) {
        hoverTarget = null;
        renderCanvasOnly();
      }
      return;
    }
    const rect = plotEl.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const nextHover = hitTestLines(x, y);
    const changed =
      hoverTarget?.position.id !== nextHover?.position.id || hoverTarget?.kind !== nextHover?.kind;
    hoverTarget = nextHover;
    if (plotEl) {
      plotEl.style.cursor = nextHover ? 'ns-resize' : '';
    }
    if (changed) {
      renderCanvasOnly();
    }
  };

  const onPlotPointerLeave = () => {
    if (drag || !hoverTarget) return;
    hoverTarget = null;
    if (plotEl) plotEl.style.cursor = '';
    renderCanvasOnly();
  };

  function getOrCreatePill(key: string, kind: LineKind, pos: ReplayPosition): HTMLDivElement {
    let pill = pillMap.get(key);
    if (pill) return pill;

    pill = document.createElement('div');
    pill.className = `rp-chart-pill rp-pill-${kind} rp-side-${pos.side.toLowerCase()}`;
    pill.dataset.rpPosId = String(pos.id);
    pill.dataset.rpKind = kind;

    const dragPart = document.createElement('span');
    dragPart.className = 'rp-chart-pill-main';
    dragPart.title =
      kind === 'entry'
        ? 'Drag up/down to set SL or TP (click to edit)'
        : `Drag line up/down to move ${kind.toUpperCase()} (click to type exact price)`;

    pill.appendChild(dragPart);

    if (kind === 'entry') {
      const quickSlBtn = document.createElement('button');
      quickSlBtn.type = 'button';
      quickSlBtn.className = 'rp-chart-pill-btn rp-pill-quick';
      quickSlBtn.dataset.role = 'quick-sl';
      quickSlBtn.textContent = 'SL';
      quickSlBtn.title = 'Add Stop Loss line (or edit manually)';

      const quickTpBtn = document.createElement('button');
      quickTpBtn.type = 'button';
      quickTpBtn.className = 'rp-chart-pill-btn rp-pill-quick';
      quickTpBtn.dataset.role = 'quick-tp';
      quickTpBtn.textContent = 'TP';
      quickTpBtn.title = 'Add Take Profit line (or edit manually)';

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'rp-chart-pill-btn rp-pill-edit';
      editBtn.dataset.role = 'edit';
      editBtn.textContent = '✎';
      editBtn.title = 'Enter SL / TP manually';

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'rp-chart-pill-btn rp-pill-close';
      closeBtn.dataset.role = 'close';
      closeBtn.textContent = '×';
      closeBtn.title = 'Close position at market';

      for (const b of [quickSlBtn, quickTpBtn, editBtn, closeBtn]) {
        b.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      }
      quickSlBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const cur = deps.getOpenPositions().find((p) => p.id === pos.id);
        if (!cur) return;
        if (cur.sl === null) spawnQuickStop(cur, 'sl');
        else deps.onOpenEditModal(cur.id, 'sl');
      });
      quickTpBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const cur = deps.getOpenPositions().find((p) => p.id === pos.id);
        if (!cur) return;
        if (cur.tp === null) spawnQuickStop(cur, 'tp');
        else deps.onOpenEditModal(cur.id, 'tp');
      });
      editBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        deps.onOpenEditModal(pos.id, 'sl');
      });
      closeBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        deps.onClosePosition(pos.id);
      });

      pill.append(quickSlBtn, quickTpBtn, editBtn, closeBtn);
    } else {
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'rp-chart-pill-btn rp-pill-close';
      clearBtn.dataset.role = 'clear-stop';
      clearBtn.textContent = '×';
      clearBtn.title = `Remove ${kind.toUpperCase()}`;
      clearBtn.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      clearBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        deps.onUpdateStops(pos.id, kind === 'sl' ? { sl: null } : { tp: null });
      });
      pill.appendChild(clearBtn);
    }

    ensureDomOverlay();
    domOverlayEl?.appendChild(pill);
    pillMap.set(key, pill);
    return pill;
  }

  function drawLineWithMarker(
    ctx: CanvasRenderingContext2D,
    plotW: number,
    bounds: { top: number; height: number },
    y: number,
    color: string,
    dashed: number[] | null,
    lineWidth: number,
    openX?: number | null,
    side?: 'BUY' | 'SELL',
  ) {
    if (y < bounds.top - 2 || y > bounds.top + bounds.height + 2) return;
    const py = Math.round(y) + 0.5;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.setLineDash(dashed ?? []);
    ctx.beginPath();
    ctx.moveTo(0, py);
    ctx.lineTo(plotW, py);
    ctx.stroke();

    if (typeof openX === 'number' && Number.isFinite(openX) && openX >= -12 && openX <= plotW + 12 && side) {
      ctx.setLineDash([]);
      ctx.fillStyle = color;
      ctx.beginPath();
      const s = 5;
      if (side === 'BUY') {
        ctx.moveTo(openX, py - s - 2);
        ctx.lineTo(openX - s, py + 2);
        ctx.lineTo(openX + s, py + 2);
      } else {
        ctx.moveTo(openX, py + s + 2);
        ctx.lineTo(openX - s, py - 2);
        ctx.lineTo(openX + s, py - 2);
      }
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  function renderCanvasOnly() {
    if (!canvasEl || !lastArgs) return;
    const ctx = canvasEl.getContext('2d');
    if (!ctx) return;

    const dpr = lastArgs.coords.dpr || window.devicePixelRatio || 1;
    const fullW = canvasEl.width / dpr;
    const fullH = canvasEl.height / dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, fullW, fullH);

    if (!deps.isVisible()) return;

    const { coords, scale, bounds } = lastArgs;
    if (bounds.height <= 4 || coords.width <= 4) return;

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, bounds.top, coords.width, bounds.height);
    ctx.clip();

    const sym = normalizeBrokerSymbol(deps.getActiveSymbol());
    const closedTrades = deps
      .getClosedTrades()
      .filter((t) => t.cleanSymbol === sym)
      .slice(0, 30);

    // Subtle open -> close history dotted connectors for session trades
    for (const tr of closedTrades) {
      const x1 = coords.timeToX(tr.openTime);
      const x2 = coords.timeToX(tr.closeTime);
      const y1 = coords.priceToY(tr.openPrice, scale, bounds);
      const y2 = coords.priceToY(tr.closePrice, scale, bounds);
      if (
        !Number.isFinite(x1) ||
        !Number.isFinite(x2) ||
        !Number.isFinite(y1) ||
        !Number.isFinite(y2)
      ) {
        continue;
      }
      if (Math.max(x1, x2) < -10 || Math.min(x1, x2) > coords.width + 10) continue;

      const winColor = tr.netPnlUsd >= 0 ? 'rgba(16, 185, 129, 0.55)' : 'rgba(244, 63, 94, 0.55)';
      ctx.save();
      ctx.strokeStyle = winColor;
      ctx.lineWidth = 1.25;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = tr.side === 'BUY' ? '#089981' : '#f23645';
      ctx.beginPath();
      ctx.arc(x1, y1, 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = winColor;
      ctx.beginPath();
      ctx.arc(x2, y2, 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    const positions = activePositions();
    for (const pos of positions) {
      const entryY = coords.priceToY(pos.openPrice, scale, bounds);
      const openX = coords.timeToX(pos.openTime);
      const isBuy = pos.side === 'BUY';
      const entryColor = isBuy ? '#089981' : '#f23645';

      const activeDragForPos = drag && drag.positionId === pos.id && drag.moved ? drag : null;
      const slPrice =
        activeDragForPos && activeDragForPos.activeKind === 'sl'
          ? activeDragForPos.previewPrice
          : pos.sl;
      const tpPrice =
        activeDragForPos && activeDragForPos.activeKind === 'tp'
          ? activeDragForPos.previewPrice
          : pos.tp;

      // Subtle shaded target/stop regions while actively dragging
      if (activeDragForPos && activeDragForPos.previewPrice !== null && Number.isFinite(entryY)) {
        const py = coords.priceToY(activeDragForPos.previewPrice, scale, bounds);
        if (Number.isFinite(py)) {
          const top = Math.min(entryY, py);
          const h = Math.abs(py - entryY);
          ctx.fillStyle =
            activeDragForPos.activeKind === 'tp'
              ? 'rgba(16, 185, 129, 0.08)'
              : 'rgba(225, 29, 72, 0.08)';
          ctx.fillRect(0, top, coords.width, h);
        }
      }

      // Draw Entry line
      const entryHover = hoverTarget?.position.id === pos.id && hoverTarget?.kind === 'entry';
      drawLineWithMarker(
        ctx,
        coords.width,
        bounds,
        entryY,
        entryColor,
        null,
        entryHover ? 2 : 1.35,
        openX,
        pos.side,
      );

      // Draw SL line
      if (slPrice !== null) {
        const slY = coords.priceToY(slPrice, scale, bounds);
        const isDraggingSl = activeDragForPos?.activeKind === 'sl';
        const isHoverSl = hoverTarget?.position.id === pos.id && hoverTarget?.kind === 'sl';
        const slColor = isDraggingSl && !activeDragForPos?.valid ? '#f59e0b' : '#e11d48';
        drawLineWithMarker(
          ctx,
          coords.width,
          bounds,
          slY,
          slColor,
          [6, 4],
          isDraggingSl || isHoverSl ? 2.1 : 1.35,
        );
      }

      // Draw TP line
      if (tpPrice !== null) {
        const tpY = coords.priceToY(tpPrice, scale, bounds);
        const isDraggingTp = activeDragForPos?.activeKind === 'tp';
        const isHoverTp = hoverTarget?.position.id === pos.id && hoverTarget?.kind === 'tp';
        const tpColor = isDraggingTp && !activeDragForPos?.valid ? '#f59e0b' : '#059669';
        drawLineWithMarker(
          ctx,
          coords.width,
          bounds,
          tpY,
          tpColor,
          [6, 4],
          isDraggingTp || isHoverTp ? 2.1 : 1.35,
        );
      }
    }

    ctx.restore();
  }

  function renderDomPills() {
    if (!lastArgs || !plotEl || !deps.isVisible()) {
      clearDomPills();
      return;
    }

    const positions = activePositions();
    if (positions.length === 0) {
      clearDomPills();
      return;
    }

    ensureDomOverlay();
    if (!domOverlayEl || !plotEl) return;

    const { coords, scale, bounds } = lastArgs;
    const rightGutter = Math.max(0, plotEl.clientWidth - coords.width);
    const boxSig = `${bounds.top}|${bounds.height}|${rightGutter}`;
    if (!domPillsVisible) {
      domOverlayEl.classList.remove('hidden');
      domPillsVisible = true;
    }
    if (boxSig !== lastOverlayBoxSig) {
      lastOverlayBoxSig = boxSig;
      domOverlayEl.style.top = `${bounds.top}px`;
      domOverlayEl.style.height = `${Math.max(0, bounds.height)}px`;
      domOverlayEl.style.right = `${rightGutter}px`;
      domOverlayEl.style.left = '0px';
    }

    const wantedKeys = new Set<string>();
    interface PlacedPill {
      el: HTMLDivElement;
      idealY: number;
    }
    const placed: PlacedPill[] = [];

    for (const pos of positions) {
      const activeDragForPos = drag && drag.positionId === pos.id && drag.moved ? drag : null;
      const spec = resolveInstrumentSpec(pos.symbol, pos.digits);
      const quotes = deps.getCurrentQuotes(pos.symbol, pos.digits);
      const currentBid = quotes?.bid ?? pos.currentPrice;

      // 1) Entry pill
      const entryYRel = coords.priceToY(pos.openPrice, scale, bounds) - bounds.top;
      if (Number.isFinite(entryYRel) && entryYRel >= -16 && entryYRel <= bounds.height + 16) {
        const key = `${pos.id}:entry`;
        wantedKeys.add(key);
        const pill = getOrCreatePill(key, 'entry', pos);
        const sideLower = pos.side.toLowerCase();
        if (pill.dataset.side !== sideLower) {
          pill.dataset.side = sideLower;
          pill.className = `rp-chart-pill rp-pill-entry rp-side-${sideLower}`;
        }
        const net = pos.netPnlUsd;
        const netStr = formatUsdSigned(net);
        const netCls = net >= 0 ? 'pos' : 'neg';
        const entryHtml = `<span class="rp-pill-tag">${pos.side} ${pos.lots.toFixed(2)}</span><span class="rp-pill-pnl ${netCls}">${netStr}</span>`;
        if (pill.dataset.htmlSig !== entryHtml) {
          pill.dataset.htmlSig = entryHtml;
          const main = pill.querySelector('.rp-chart-pill-main') as HTMLElement;
          main.innerHTML = entryHtml;
        }
        const slFlag = pos.sl !== null ? '1' : '0';
        if (pill.dataset.slSet !== slFlag) {
          pill.dataset.slSet = slFlag;
          pill.querySelector<HTMLButtonElement>('[data-role="quick-sl"]')?.classList.toggle('is-set', pos.sl !== null);
        }
        const tpFlag = pos.tp !== null ? '1' : '0';
        if (pill.dataset.tpSet !== tpFlag) {
          pill.dataset.tpSet = tpFlag;
          pill.querySelector<HTMLButtonElement>('[data-role="quick-tp"]')?.classList.toggle('is-set', pos.tp !== null);
        }
        placed.push({ el: pill, idealY: entryYRel });
      }

      // 2) SL pill
      const slPrice =
        activeDragForPos && activeDragForPos.activeKind === 'sl'
          ? activeDragForPos.previewPrice
          : pos.sl;
      if (slPrice !== null) {
        const slYRel = coords.priceToY(slPrice, scale, bounds) - bounds.top;
        if (Number.isFinite(slYRel) && slYRel >= -16 && slYRel <= bounds.height + 16) {
          const key = `${pos.id}:sl`;
          wantedKeys.add(key);
          const pill = getOrCreatePill(key, 'sl', pos);
          const impact = evaluateTargetImpact({
            side: pos.side,
            lots: pos.lots,
            entryPrice: pos.openPrice,
            targetPrice: slPrice,
            spec,
            currentBid,
            lookupRate: deps.lookupRate,
          });
          const slHtml = `<span class="rp-pill-tag">SL</span><span>${formatPrice(slPrice, pos.digits)}</span><span class="rp-pill-impact">${formatUsdSigned(impact.usd)} (${impact.pips >= 0 ? '+' : ''}${impact.pips}p)</span>`;
          if (pill.dataset.htmlSig !== slHtml) {
            pill.dataset.htmlSig = slHtml;
            const main = pill.querySelector('.rp-chart-pill-main') as HTMLElement;
            main.innerHTML = slHtml;
          }
          placed.push({ el: pill, idealY: slYRel });
        }
      }

      // 3) TP pill
      const tpPrice =
        activeDragForPos && activeDragForPos.activeKind === 'tp'
          ? activeDragForPos.previewPrice
          : pos.tp;
      if (tpPrice !== null) {
        const tpYRel = coords.priceToY(tpPrice, scale, bounds) - bounds.top;
        if (Number.isFinite(tpYRel) && tpYRel >= -16 && tpYRel <= bounds.height + 16) {
          const key = `${pos.id}:tp`;
          wantedKeys.add(key);
          const pill = getOrCreatePill(key, 'tp', pos);
          const impact = evaluateTargetImpact({
            side: pos.side,
            lots: pos.lots,
            entryPrice: pos.openPrice,
            targetPrice: tpPrice,
            spec,
            currentBid,
            lookupRate: deps.lookupRate,
          });
          const tpHtml = `<span class="rp-pill-tag">TP</span><span>${formatPrice(tpPrice, pos.digits)}</span><span class="rp-pill-impact">${formatUsdSigned(impact.usd)} (${impact.pips >= 0 ? '+' : ''}${impact.pips}p)</span>`;
          if (pill.dataset.htmlSig !== tpHtml) {
            pill.dataset.htmlSig = tpHtml;
            const main = pill.querySelector('.rp-chart-pill-main') as HTMLElement;
            main.innerHTML = tpHtml;
          }
          placed.push({ el: pill, idealY: tpYRel });
        }
      }
    }

    // Prune stale pills
    for (const [k, el] of pillMap.entries()) {
      if (!wantedKeys.has(k)) {
        el.remove();
        pillMap.delete(k);
      }
    }

    // Avoid overlapping pills vertically while keeping each near its exact price line
    placed.sort((a, b) => a.idealY - b.idealY);
    const minTop = 4;
    const maxTop = Math.max(minTop, bounds.height - 26);
    let prevBottom = -Infinity;
    for (const item of placed) {
      let top = Math.max(minTop, Math.min(maxTop, item.idealY - 12));
      if (top < prevBottom + 3) {
        top = Math.min(maxTop, prevBottom + 3);
      }
      const roundedTop = String(Math.round(top));
      if (item.el.dataset.topPx !== roundedTop) {
        item.el.dataset.topPx = roundedTop;
        item.el.style.top = `${roundedTop}px`;
      }
      prevBottom = top + 22;
    }

    // Live floating drag readout badge
    if (drag && drag.moved && drag.previewPrice !== null && dragBadgeEl) {
      const pos = positions.find((p) => p.id === drag!.positionId);
      if (pos && drag.activeKind) {
        const spec = resolveInstrumentSpec(pos.symbol, pos.digits);
        const quotes = deps.getCurrentQuotes(pos.symbol, pos.digits);
        const bid = quotes?.bid ?? pos.currentPrice;
        const impact = evaluateTargetImpact({
          side: pos.side,
          lots: pos.lots,
          entryPrice: pos.openPrice,
          targetPrice: drag.previewPrice,
          spec,
          currentBid: bid,
          lookupRate: deps.lookupRate,
        });
        const label = drag.activeKind === 'tp' ? 'Take Profit' : 'Stop Loss';
        const priceStr = formatPrice(drag.previewPrice, pos.digits);
        const yRel = Math.round(Math.max(8, Math.min(bounds.height - 30, drag.currY - bounds.top - 12)));
        const txt = drag.valid
          ? `${label}: ${priceStr} · ${formatUsdSigned(impact.usd)} (${impact.pips >= 0 ? '+' : ''}${impact.pips}p)`
          : drag.invalidMsg || 'Invalid stop level';
        const nextBadgeSig = `${drag.valid ? drag.activeKind : 'invalid'}|${yRel}|${txt}`;
        if (nextBadgeSig !== lastBadgeSig) {
          lastBadgeSig = nextBadgeSig;
          dragBadgeEl.classList.remove('hidden', 'is-sl', 'is-tp', 'is-invalid');
          dragBadgeEl.classList.add(drag.valid ? `is-${drag.activeKind}` : 'is-invalid');
          dragBadgeEl.style.top = `${yRel}px`;
          dragBadgeEl.textContent = txt;
        }
      } else if (lastBadgeSig !== '') {
        lastBadgeSig = '';
        dragBadgeEl.classList.add('hidden');
      }
    } else if (dragBadgeEl && lastBadgeSig !== '') {
      lastBadgeSig = '';
      dragBadgeEl.classList.add('hidden');
    }
  }

  function renderAll() {
    renderCanvasOnly();
    renderDomPills();
  }

  function attachPlot(plot: HTMLElement) {
    if (plotEl === plot) return;
    detachPlot();
    plotEl = plot;
    plotEl.addEventListener('pointerdown', onPlotPointerDownCapture, true);
    plotEl.addEventListener('pointermove', onPlotPointerMove);
    plotEl.addEventListener('pointerleave', onPlotPointerLeave);
    ensureDomOverlay();
  }

  function detachPlot() {
    if (plotEl) {
      plotEl.removeEventListener('pointerdown', onPlotPointerDownCapture, true);
      plotEl.removeEventListener('pointermove', onPlotPointerMove);
      plotEl.removeEventListener('pointerleave', onPlotPointerLeave);
      plotEl.style.cursor = '';
    }
    domOverlayEl?.remove();
    domOverlayEl = null;
    dragBadgeEl = null;
    pillMap.clear();
    plotEl = null;
  }

  slot.activeBinding = {
    bind(canvas: HTMLCanvasElement) {
      canvasEl = canvas;
      if (canvas.parentElement) {
        attachPlot(canvas.parentElement);
      }
    },
    render(args: RendererLayerArgs) {
      lastArgs = args;
      if (canvasEl?.parentElement && canvasEl.parentElement !== plotEl) {
        attachPlot(canvasEl.parentElement);
      }
      renderAll();
    },
    unmount() {
      detachPlot();
      canvasEl = null;
      lastArgs = null;
    },
  };

  if (slot.mountedLayerCanvas) {
    slot.activeBinding.bind(slot.mountedLayerCanvas);
    if (slot.lastLayerArgs) {
      slot.activeBinding.render(slot.lastLayerArgs);
    }
  }

  return {
    redraw: () => {
      if (!deps.isVisible()) {
        hoverTarget = null;
      }
      renderAll();
    },
    destroy: () => {
      destroyed = true;
      detachPlot();
      slot.activeBinding = null;
      canvasEl = null;
      lastArgs = null;
    },
  };
}
