import {
  registerRendererLayer,
  type RendererLayerArgs,
} from '@luxalgo/vela';
import type { ChartNoteCardRecord } from './api';
import { showAppToast } from './buttonFeedback';
import {
  attachRichNoteEditor,
  createCompactFormattingToolbar,
  sanitizeNoteHtml,
  type ChartSnapshotCapture,
  type RichNoteEditorHandle,
} from './noteRichEditor';

export const LEGACY_CHART_NOTE_DRAWING_TYPE = 'rawcharting.note';
const COORD_LAYER_ID = 'rawcharting-note-coords';

const DEFAULT_W = 284;
const DEFAULT_H = 216;
const SNAPSHOT_DEFAULT_W = 304;
const SNAPSHOT_DEFAULT_H = 252;
const MIN_W = 220;
const MAX_W = 680;
const MIN_H = 148;
const MAX_H = 560;

export interface ChartNoteDropPayload {
  noteId: string;
  title: string;
  contentHtml: string;
}

export interface ChartNoteOverlayDeps {
  chartContainer: HTMLElement;
  onCaptureChartSnapshot?: () => ChartSnapshotCapture | null;
  onCardsChanged?: (cards: ChartNoteCardRecord[]) => void;
  onLinkedNoteEdited?: (noteId: string, title: string, contentHtml: string) => void;
  onPlacementCleared?: () => void;
}

export interface ChartNoteOverlayHandle {
  loadCards: (cards: ChartNoteCardRecord[]) => void;
  getCards: () => ChartNoteCardRecord[];
  addCardAtClient: (payload: ChartNoteDropPayload, clientX: number, clientY: number) => ChartNoteCardRecord | null;
  addCardAtDataPoint: (
    payload: ChartNoteDropPayload,
    point: { paneId?: string; time: number; price: number; w?: number; h?: number },
    opts?: { silent?: boolean },
  ) => ChartNoteCardRecord | null;
  armPlacement: (payload: ChartNoteDropPayload) => void;
  cancelPlacement: () => void;
  isPlacementArmed: () => boolean;
  syncFromSavedNote: (noteId: string, title: string, contentHtml: string) => void;
  setVisible: (visible: boolean) => void;
  isVisible: () => boolean;
  clearAll: () => void;
  destroy: () => void;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function clampWidth(raw: unknown, fallback = DEFAULT_W): number {
  const n = Number(raw);
  return Number.isFinite(n) ? Math.round(clamp(n, MIN_W, MAX_W)) : fallback;
}

function clampHeight(raw: unknown, fallback = DEFAULT_H): number {
  const n = Number(raw);
  return Number.isFinite(n) ? Math.round(clamp(n, MIN_H, MAX_H)) : fallback;
}

function generateCardId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  }
  return `cnc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

// Shared Vela renderer coordinate bridge (updates card anchors seamlessly on every pan/zoom frame)
let layerRegistered = false;
let latestLayerCanvas: HTMLCanvasElement | null = null;
let latestLayerArgs: RendererLayerArgs | null = null;
const frameSubscribers = new Set<(canvas: HTMLCanvasElement, args: RendererLayerArgs) => void>();

export function ensureChartNoteCoordLayer(): void {
  if (layerRegistered) return;
  layerRegistered = true;

  registerRendererLayer({
    id: COORD_LAYER_ID,
    placement: 'above-data',
    repaintOnCursor: false,
    create() {
      let ownCanvas: HTMLCanvasElement | null = null;
      return {
        mount(canvas: HTMLCanvasElement) {
          ownCanvas = canvas;
          latestLayerCanvas = canvas;
        },
        render(args: RendererLayerArgs) {
          if (ownCanvas) latestLayerCanvas = ownCanvas;
          latestLayerArgs = args;
          if (ownCanvas) {
            for (const sub of frameSubscribers) {
              sub(ownCanvas, args);
            }
          }
        },
        destroy() {
          if (latestLayerCanvas === ownCanvas) {
            latestLayerCanvas = null;
            latestLayerArgs = null;
          }
          ownCanvas = null;
        },
      };
    },
  });
}

export function projectClientPointToChart(
  clientX: number,
  clientY: number,
  cardW = DEFAULT_W,
  cardH = DEFAULT_H,
): { time: number; price: number; paneId: string } | null {
  if (!latestLayerCanvas || !latestLayerArgs) return null;
  const rect = latestLayerCanvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;

  const { coords, scale, bounds } = latestLayerArgs;
  const rightAxisReserve = 78;
  const maxPlotX = Math.max(8, coords.width - rightAxisReserve - clampWidth(cardW));
  const localX = clamp(clientX - rect.left, 8, maxPlotX);
  const minY = bounds.top + 8;
  const maxY = Math.max(minY, bounds.top + bounds.height - clampHeight(cardH) - 10);
  const localY = clamp(clientY - rect.top, minY, maxY);

  const logical = coords.xToLogical(localX);
  const time = coords.logicalToTime(logical);
  const price = coords.yToPrice(localY, scale, bounds);
  if (!Number.isFinite(time) || !Number.isFinite(price)) return null;
  return { time, price, paneId: 'price' };
}

interface MountedCardRuntime {
  record: ChartNoteCardRecord;
  el: HTMLElement;
  headerEl: HTMLElement;
  titleInput: HTMLInputElement;
  doneBtn: HTMLButtonElement;
  fmtToggleBtn: HTMLButtonElement;
  toolbarWrap: HTMLElement;
  editorEl: HTMLDivElement;
  richEditor: RichNoteEditorHandle;
  lastTransform: string;
  lastDisplay: string;
  isEditing: boolean;
  htmlDirty: boolean;
  isInteracting: boolean;
  hydrating: boolean;
  enterEdit: (part: 'title' | 'body', clientX?: number, clientY?: number) => void;
  exitEdit: () => void;
  abortInteraction: (() => void) | null;
}

export function createChartNoteOverlay(deps: ChartNoteOverlayDeps): ChartNoteOverlayHandle {
  ensureChartNoteCoordLayer();

  const layerEl = document.createElement('div');
  layerEl.id = 'chart-notes-layer';
  layerEl.className = 'chart-notes-layer';
  deps.chartContainer.appendChild(layerEl);

  const runtimes = new Map<string, MountedCardRuntime>();
  const linkedSyncTimers = new Map<string, number>();
  let cardsVisible = true;
  let armedPayload: ChartNoteDropPayload | null = null;
  let notifyTimer: number | null = null;
  let activeZCounter = 20;
  let boxSyncNeeded = true;
  let lastObservedCanvas: HTMLCanvasElement | null = null;
  let lastLayerSizeSig = '';

  const boxResizeObserver = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => {
        boxSyncNeeded = true;
      })
    : null;
  boxResizeObserver?.observe(deps.chartContainer);

  function syncRecordHtml(rt: MountedCardRuntime): void {
    if (!rt.htmlDirty) return;
    rt.record.contentHtml = rt.richEditor.getHtml();
    rt.htmlDirty = false;
  }

  function scheduleCardsChanged(): void {
    if (notifyTimer !== null) clearTimeout(notifyTimer);
    notifyTimer = window.setTimeout(() => {
      notifyTimer = null;
      deps.onCardsChanged?.(getCards());
    }, 180);
  }

  function flushCardsChangedNow(): void {
    if (notifyTimer !== null) {
      clearTimeout(notifyTimer);
      notifyTimer = null;
    }
    deps.onCardsChanged?.(getCards());
  }

  function flushLinkedNoteSyncForCard(cardId: string): void {
    const existingTimer = linkedSyncTimers.get(cardId);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
      linkedSyncTimers.delete(cardId);
      const rt = runtimes.get(cardId);
      if (rt) {
        syncRecordHtml(rt);
        if (rt.record.noteId) {
          deps.onLinkedNoteEdited?.(rt.record.noteId, rt.record.title, rt.record.contentHtml);
        }
      }
    }
  }

  function flushAllLinkedNoteSyncs(): void {
    for (const cid of Array.from(linkedSyncTimers.keys())) {
      flushLinkedNoteSyncForCard(cid);
    }
  }

  function scheduleLinkedNoteSync(rt: MountedCardRuntime): void {
    if (!rt.record.noteId) return;
    const prevTimer = linkedSyncTimers.get(rt.record.id);
    if (prevTimer !== undefined) clearTimeout(prevTimer);
    const cardId = rt.record.id;
    const tId = window.setTimeout(() => {
      linkedSyncTimers.delete(cardId);
      const liveRt = runtimes.get(cardId);
      if (!liveRt || !liveRt.record.noteId) return;
      syncRecordHtml(liveRt);
      deps.onLinkedNoteEdited?.(liveRt.record.noteId, liveRt.record.title, liveRt.record.contentHtml);
    }, 220);
    linkedSyncTimers.set(cardId, tId);
  }

  function syncLayerBox(canvas: HTMLCanvasElement, coordW: number, coordH: number): void {
    const sizeSig = `${coordW}x${coordH}`;
    if (lastObservedCanvas !== canvas) {
      if (lastObservedCanvas) boxResizeObserver?.unobserve(lastObservedCanvas);
      lastObservedCanvas = canvas;
      boxResizeObserver?.observe(canvas);
      boxSyncNeeded = true;
    }
    if (!boxSyncNeeded && lastLayerSizeSig === sizeSig) return;
    lastLayerSizeSig = sizeSig;
    boxSyncNeeded = false;

    const containerRect = deps.chartContainer.getBoundingClientRect();
    const canvasRect = canvas.getBoundingClientRect();
    if (containerRect.width <= 0 || canvasRect.width <= 0) return;
    const left = Math.round(canvasRect.left - containerRect.left);
    const top = Math.round(canvasRect.top - containerRect.top);
    const width = Math.round(canvasRect.width);
    const height = Math.round(canvasRect.height);
    const sig = `${left},${top},${width},${height}`;
    if (layerEl.dataset.boxSig !== sig) {
      layerEl.dataset.boxSig = sig;
      layerEl.style.left = `${left}px`;
      layerEl.style.top = `${top}px`;
      layerEl.style.width = `${width}px`;
      layerEl.style.height = `${height}px`;
    }
  }

  function positionAllCards(canvas: HTMLCanvasElement, args: RendererLayerArgs): void {
    if (!cardsVisible || runtimes.size === 0) {
      if (layerEl.style.display !== 'none' && !cardsVisible) {
        layerEl.style.display = 'none';
      }
      return;
    }
    if (layerEl.style.display === 'none') {
      layerEl.style.display = '';
    }

    const { coords, scale, bounds } = args;
    syncLayerBox(canvas, coords.width, coords.height);
    for (const rt of runtimes.values()) {
      if (rt.isInteracting) continue;
      const x = coords.timeToX(rt.record.time);
      const y = coords.priceToY(rt.record.price, scale, bounds);
      const outOfBounds =
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        x < -rt.record.w - 40 ||
        x > coords.width + 40 ||
        y < -rt.record.h - 40 ||
        y > bounds.top + bounds.height + 40;

      if (outOfBounds) {
        if (rt.lastDisplay !== 'none') {
          rt.el.style.display = 'none';
          rt.lastDisplay = 'none';
        }
        continue;
      }

      if (rt.lastDisplay !== 'flex') {
        rt.el.style.display = 'flex';
        rt.lastDisplay = 'flex';
      }
      const nextTransform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
      if (rt.lastTransform !== nextTransform) {
        rt.el.style.transform = nextTransform;
        rt.lastTransform = nextTransform;
      }
    }
  }

  const onFrame = (canvas: HTMLCanvasElement, args: RendererLayerArgs) => {
    positionAllCards(canvas, args);
  };
  frameSubscribers.add(onFrame);

  function bringToFront(rt: MountedCardRuntime): void {
    activeZCounter += 1;
    rt.el.style.zIndex = String(activeZCounter);
  }

  function removeCard(cardId: string): void {
    const rt = runtimes.get(cardId);
    if (!rt) return;
    rt.abortInteraction?.();
    const tId = linkedSyncTimers.get(cardId);
    if (tId !== undefined) {
      clearTimeout(tId);
      linkedSyncTimers.delete(cardId);
    }
    rt.richEditor.destroy();
    rt.el.remove();
    runtimes.delete(cardId);
    flushCardsChangedNow();
    showAppToast('Note removed from chart', 'neutral', 1100);
  }

  function mountCard(record: ChartNoteCardRecord): MountedCardRuntime {
    const cardEl = document.createElement('section');
    cardEl.className = 'chart-note-card';
    cardEl.dataset.cardId = record.id;
    cardEl.style.width = `${record.w}px`;
    cardEl.style.height = `${record.h}px`;
    cardEl.setAttribute('aria-label', record.title || 'Chart Note');
    if (record.toolbarCollapsed) {
      cardEl.classList.add('is-toolbar-collapsed');
    }

    // Header: Drag Grip + Editable Title + Formatting Toggle + Small Top-Right Close ×
    const headerEl = document.createElement('div');
    headerEl.className = 'cnc-header';
    headerEl.title = 'Drag to move · Double-click anywhere on box to edit';

    const gripEl = document.createElement('span');
    gripEl.className = 'cnc-grip';
    gripEl.setAttribute('aria-hidden', 'true');
    gripEl.innerHTML =
      '<svg width="8" height="12" viewBox="0 0 10 14" fill="currentColor"><circle cx="2.5" cy="2.5" r="1.2"/><circle cx="7.5" cy="2.5" r="1.2"/><circle cx="2.5" cy="7" r="1.2"/><circle cx="7.5" cy="7" r="1.2"/><circle cx="2.5" cy="11.5" r="1.2"/><circle cx="7.5" cy="11.5" r="1.2"/></svg>';

    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'cnc-title-input';
    titleInput.placeholder = 'Note...';
    titleInput.maxLength = 160;
    titleInput.autocomplete = 'off';
    titleInput.readOnly = true;
    titleInput.tabIndex = -1;
    titleInput.value = record.title || '';
    titleInput.setAttribute('aria-label', 'Chart note title');

    const hdrActions = document.createElement('div');
    hdrActions.className = 'cnc-hdr-actions';

    const fmtToggleBtn = document.createElement('button');
    fmtToggleBtn.type = 'button';
    fmtToggleBtn.className = 'cnc-hdr-btn cnc-fmt-toggle';
    fmtToggleBtn.title = record.toolbarCollapsed ? 'Show formatting bar' : 'Hide formatting bar';
    fmtToggleBtn.setAttribute('aria-expanded', String(!record.toolbarCollapsed));
    fmtToggleBtn.textContent = 'Aa';

    const doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.className = 'cnc-hdr-btn cnc-done-btn';
    doneBtn.title = 'Finish editing (Esc)';
    doneBtn.setAttribute('aria-label', 'Finish editing');
    doneBtn.textContent = '✓';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'cnc-hdr-btn cnc-close-btn';
    closeBtn.title = 'Close note card';
    closeBtn.setAttribute('aria-label', 'Close note card');
    closeBtn.textContent = '×';

    hdrActions.appendChild(fmtToggleBtn);
    hdrActions.appendChild(doneBtn);
    hdrActions.appendChild(closeBtn);
    headerEl.appendChild(gripEl);
    headerEl.appendChild(titleInput);
    headerEl.appendChild(hdrActions);

    // Compact small-size-friendly formatting toolbar (visible only while editing)
    const tb = createCompactFormattingToolbar();
    const toolbarWrap = document.createElement('div');
    toolbarWrap.className = 'cnc-toolbar-wrap';
    toolbarWrap.appendChild(tb.toolbar);

    // Rich body: non-editable view/drag mode on single click, editable on double-click
    const editorEl = document.createElement('div');
    editorEl.className = 'notes-editor cnc-editor';
    editorEl.contentEditable = 'false';
    editorEl.setAttribute('role', 'textbox');
    editorEl.setAttribute('aria-multiline', 'true');
    editorEl.setAttribute('data-placeholder', 'Double-click to edit...');

    const bodyWrap = document.createElement('div');
    bodyWrap.className = 'cnc-body';
    bodyWrap.appendChild(editorEl);

    // Resize handles (w, e, s, sw, se)
    const resizeDirs = ['w', 'e', 's', 'sw', 'se'] as const;
    for (const dir of resizeDirs) {
      const rh = document.createElement('div');
      rh.className = `cnc-resize-handle cnc-resize-${dir}`;
      rh.dataset.resize = dir;
      rh.title = 'Drag to resize note card';
      cardEl.appendChild(rh);
    }

    cardEl.appendChild(headerEl);
    cardEl.appendChild(toolbarWrap);
    cardEl.appendChild(bodyWrap);
    layerEl.appendChild(cardEl);

    const rt: MountedCardRuntime = {
      record,
      el: cardEl,
      headerEl,
      titleInput,
      doneBtn,
      fmtToggleBtn,
      toolbarWrap,
      editorEl,
      richEditor: null as unknown as RichNoteEditorHandle,
      lastTransform: '',
      lastDisplay: '',
      isEditing: false,
      htmlDirty: false,
      isInteracting: false,
      hydrating: false,
      enterEdit: () => {},
      exitEdit: () => {},
      abortInteraction: null,
    };

    const richEditor = attachRichNoteEditor({
      editor: editorEl,
      toolbar: tb.toolbar,
      colorBtn: tb.colorBtn,
      colorBar: tb.colorBar,
      colorPop: tb.colorPop,
      snapshotBtn: tb.snapshotBtn,
      getTitle: () => rt.record.title,
      isActive: () => rt.isEditing && (document.activeElement === editorEl || editorEl.contains(document.activeElement)),
      onCaptureChartSnapshot: deps.onCaptureChartSnapshot,
      onSaveShortcut: () => rt.exitEdit(),
      onContentChanged: (reason) => {
        if (rt.hydrating) return;
        rt.htmlDirty = true;
        if (reason === 'snapshot' || reason === 'todo') {
          syncRecordHtml(rt);
        }
        scheduleCardsChanged();
        scheduleLinkedNoteSync(rt);
      },
    });
    rt.richEditor = richEditor;
    rt.hydrating = true;
    richEditor.setHtml(record.contentHtml || '');
    rt.hydrating = false;

    const placeEditorCaret = (clientX?: number, clientY?: number) => {
      editorEl.focus();
      const sel = window.getSelection();
      if (!sel) return;
      if (typeof clientX === 'number' && typeof clientY === 'number' && typeof document.caretRangeFromPoint === 'function') {
        const hitRange = document.caretRangeFromPoint(clientX, clientY);
        if (
          hitRange &&
          editorEl.contains(hitRange.commonAncestorContainer) &&
          !(hitRange.commonAncestorContainer as Element).closest?.('.note-snapshot-card, .note-todo-check')
        ) {
          sel.removeAllRanges();
          sel.addRange(hitRange);
          return;
        }
      }
      const range = document.createRange();
      range.selectNodeContents(editorEl);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    };

    rt.enterEdit = (part: 'title' | 'body', clientX?: number, clientY?: number) => {
      for (const other of runtimes.values()) {
        if (other !== rt && other.isEditing) {
          other.exitEdit();
        }
      }
      rt.isEditing = true;
      cardEl.classList.add('is-editing');
      titleInput.readOnly = false;
      titleInput.tabIndex = 0;
      titleInput.placeholder = 'Note title...';
      editorEl.contentEditable = 'true';
      editorEl.setAttribute('data-placeholder', 'Write notes, type [] for checklist, or snap chart...');
      bringToFront(rt);
      if (part === 'title') {
        titleInput.focus();
        const len = titleInput.value.length;
        try {
          titleInput.setSelectionRange(len, len);
        } catch {
          // ignore selection quirks
        }
      } else {
        placeEditorCaret(clientX, clientY);
      }
      richEditor.updateToolbarActiveStates();
    };

    rt.exitEdit = () => {
      if (!rt.isEditing) return;
      rt.isEditing = false;
      richEditor.closeColorPopover();
      syncRecordHtml(rt);
      flushLinkedNoteSyncForCard(rt.record.id);
      titleInput.readOnly = true;
      titleInput.tabIndex = -1;
      titleInput.placeholder = 'Note...';
      titleInput.blur();
      editorEl.contentEditable = 'false';
      editorEl.setAttribute('data-placeholder', 'Double-click to edit...');
      editorEl.blur();
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && cardEl.contains(sel.getRangeAt(0).commonAncestorContainer)) {
        sel.removeAllRanges();
      }
      cardEl.classList.remove('is-editing');
    };

    bringToFront(rt);

    // Isolate card pointer & wheel & keyboard interactions from underlying Vela chart canvas
    for (const evtName of ['pointerdown', 'mousedown', 'click', 'dblclick'] as const) {
      cardEl.addEventListener(evtName, (ev) => {
        ev.stopPropagation();
        if (evtName === 'pointerdown') {
          bringToFront(rt);
        }
      });
    }
    cardEl.addEventListener('wheel', (ev) => {
      ev.stopPropagation();
    }, { passive: true });
    cardEl.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Escape' && rt.isEditing) {
        ev.preventDefault();
        if (!tb.colorPop.classList.contains('hidden')) {
          richEditor.closeColorPopover();
        } else {
          rt.exitEdit();
        }
      }
    });

    // In view mode, prevent accidental single-click snapshot lightbox or remove when user wants to drag or dblclick
    editorEl.addEventListener('click', (ev) => {
      if (rt.isEditing) return;
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      if (target.closest('.note-todo-check') || target.closest('.note-snapshot-action[data-snap-action="view"]')) {
        return;
      }
      if (target.closest('.note-snapshot-card')) {
        ev.stopPropagation();
      }
    }, true);

    // Double-click anywhere on card body/header (except buttons/handles/checkboxes) enters edit mode
    cardEl.addEventListener('dblclick', (ev) => {
      if (rt.isEditing) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest('button, .cnc-resize-handle, .note-todo-check, .note-snapshot-action')) return;
      ev.preventDefault();
      const inHeader = Boolean(target?.closest('.cnc-header'));
      rt.enterEdit(inHeader ? 'title' : 'body', ev.clientX, ev.clientY);
    });

    titleInput.addEventListener('input', () => {
      if (rt.hydrating) return;
      rt.record.title = titleInput.value.trim();
      cardEl.setAttribute('aria-label', rt.record.title || 'Chart Note');
      scheduleCardsChanged();
      scheduleLinkedNoteSync(rt);
    });

    doneBtn.addEventListener('click', () => {
      rt.exitEdit();
    });

    fmtToggleBtn.addEventListener('click', () => {
      const nextCollapsed = cardEl.classList.toggle('is-toolbar-collapsed');
      rt.record.toolbarCollapsed = nextCollapsed;
      fmtToggleBtn.title = nextCollapsed ? 'Show formatting bar' : 'Hide formatting bar';
      fmtToggleBtn.setAttribute('aria-expanded', String(!nextCollapsed));
      scheduleCardsChanged();
    });

    closeBtn.addEventListener('click', () => {
      removeCard(rt.record.id);
    });

    // Smooth Move Drag:
    // - When NOT editing: drag from ANYWHERE on card (with 5px slop so double-click stays crisp & steady)
    // - When editing: drag from header chrome outside inputs & buttons
    cardEl.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      const target = ev.target as HTMLElement | null;
      if (!latestLayerCanvas || !latestLayerArgs) return;
      if (target?.closest('.cnc-resize-handle, button, .note-todo-check, .note-snapshot-action[data-snap-action="view"]')) {
        return;
      }
      if (rt.isEditing) {
        if (!target?.closest('.cnc-header') || target.closest('input, button')) return;
      }

      const pointerId = ev.pointerId;
      const startClientX = ev.clientX;
      const startClientY = ev.clientY;
      let moveStarted = false;
      let grabOffsetX = 0;
      let grabOffsetY = 0;

      const beginMove = () => {
        if (!latestLayerCanvas || !latestLayerArgs) return;
        const canvasRect = latestLayerCanvas.getBoundingClientRect();
        const { coords, scale, bounds } = latestLayerArgs;
        const startCanvasX = coords.timeToX(rt.record.time);
        const startCanvasY = coords.priceToY(rt.record.price, scale, bounds);
        const baseX = Number.isFinite(startCanvasX)
          ? startCanvasX
          : startClientX - canvasRect.left - Math.round(rt.record.w / 2);
        const baseY = Number.isFinite(startCanvasY)
          ? startCanvasY
          : startClientY - canvasRect.top - 12;

        grabOffsetX = startClientX - canvasRect.left - baseX;
        grabOffsetY = startClientY - canvasRect.top - baseY;
        moveStarted = true;
        rt.isInteracting = true;
        cardEl.classList.add('is-dragging');
        document.body.classList.add('notes-dragging-to-chart');
        window.getSelection()?.removeAllRanges();
        bringToFront(rt);
      };

      const onMove = (moveEv: PointerEvent) => {
        if (moveEv.pointerId !== pointerId || !latestLayerCanvas || !latestLayerArgs) return;
        if (!moveStarted) {
          if (Math.hypot(moveEv.clientX - startClientX, moveEv.clientY - startClientY) < 5) return;
          beginMove();
        }
        const cr = latestLayerCanvas.getBoundingClientRect();
        const cur = latestLayerArgs;
        const maxX = Math.max(4, cur.coords.width - 52);
        const minY = cur.bounds.top + 4;
        const maxY = Math.max(minY, cur.bounds.top + cur.bounds.height - 34);

        const nextX = Math.round(clamp(moveEv.clientX - cr.left - grabOffsetX, 4 - Math.round(rt.record.w * 0.5), maxX));
        const nextY = Math.round(clamp(moveEv.clientY - cr.top - grabOffsetY, minY, maxY));

        const transform = `translate3d(${nextX}px, ${nextY}px, 0)`;
        rt.el.style.transform = transform;
        rt.lastTransform = transform;

        const logical = cur.coords.xToLogical(nextX);
        const nextTime = cur.coords.logicalToTime(logical);
        const nextPrice = cur.coords.yToPrice(nextY, cur.scale, cur.bounds);
        if (Number.isFinite(nextTime) && Number.isFinite(nextPrice)) {
          rt.record.time = nextTime;
          rt.record.price = nextPrice;
        }
      };

      const cleanupMove = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finishMove);
        window.removeEventListener('pointercancel', finishMove);
        window.removeEventListener('blur', onBlurAbort);
        if (rt.abortInteraction === cleanupMove) {
          rt.abortInteraction = null;
        }
        if (moveStarted) {
          rt.isInteracting = false;
          cardEl.classList.remove('is-dragging');
          document.body.classList.remove('notes-dragging-to-chart');
          scheduleCardsChanged();
        }
      };

      const finishMove = (endEv: PointerEvent) => {
        if (endEv.pointerId !== pointerId) return;
        cleanupMove();
      };

      const onBlurAbort = () => cleanupMove();
      rt.abortInteraction = cleanupMove;

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', finishMove);
      window.addEventListener('pointercancel', finishMove);
      window.addEventListener('blur', onBlurAbort);
    });

    // Smooth Multi-Direction Resize via edges/corners
    for (const handle of cardEl.querySelectorAll<HTMLElement>('.cnc-resize-handle[data-resize]')) {
      handle.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0 || !latestLayerCanvas || !latestLayerArgs) return;
        ev.preventDefault();
        ev.stopPropagation();
        bringToFront(rt);

        const activePointerId = ev.pointerId;
        const dir = handle.dataset.resize || 'se';
        const curArgs = latestLayerArgs;
        const startX = ev.clientX;
        const startY = ev.clientY;
        const startW = rt.record.w;
        const startH = rt.record.h;
        const curCardX = curArgs.coords.timeToX(rt.record.time);
        const curCardY = curArgs.coords.priceToY(rt.record.price, curArgs.scale, curArgs.bounds);
        const startLeft = Number.isFinite(curCardX) ? curCardX : 20;
        const startTop = Number.isFinite(curCardY) ? curCardY : 20;
        const rightEdge = startLeft + startW;

        rt.isInteracting = true;
        cardEl.classList.add('is-resizing');
        document.body.classList.add('notes-resizing-toolbox');
        try {
          handle.setPointerCapture(activePointerId);
        } catch {
          // ignore capture failures
        }

        const onMove = (moveEv: PointerEvent) => {
          if (moveEv.pointerId !== activePointerId || !latestLayerArgs) return;
          const dx = moveEv.clientX - startX;
          const dy = moveEv.clientY - startY;
          const cur = latestLayerArgs;

          let nextW = startW;
          let nextH = startH;

          if (dir === 'e' || dir === 'se') {
            nextW = Math.round(clamp(startW + dx, MIN_W, MAX_W));
          } else if (dir === 'w' || dir === 'sw') {
            nextW = Math.round(clamp(startW - dx, MIN_W, MAX_W));
            const nextLeft = Math.round(rightEdge - nextW);
            const transform = `translate3d(${nextLeft}px, ${Math.round(startTop)}px, 0)`;
            rt.el.style.transform = transform;
            rt.lastTransform = transform;
            const logical = cur.coords.xToLogical(nextLeft);
            const nextTime = cur.coords.logicalToTime(logical);
            if (Number.isFinite(nextTime)) {
              rt.record.time = nextTime;
            }
          }

          if (dir === 's' || dir === 'se' || dir === 'sw') {
            nextH = Math.round(clamp(startH + dy, MIN_H, MAX_H));
          }

          rt.record.w = nextW;
          rt.record.h = nextH;
          cardEl.style.width = `${nextW}px`;
          cardEl.style.height = `${nextH}px`;
        };

        const cleanupResize = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', finishResize);
          window.removeEventListener('pointercancel', finishResize);
          window.removeEventListener('blur', onBlurAbort);
          if (rt.abortInteraction === cleanupResize) {
            rt.abortInteraction = null;
          }
          try {
            if (handle.hasPointerCapture(activePointerId)) {
              handle.releasePointerCapture(activePointerId);
            }
          } catch {
            // ignore
          }
          rt.isInteracting = false;
          cardEl.classList.remove('is-resizing');
          document.body.classList.remove('notes-resizing-toolbox');
          scheduleCardsChanged();
        };

        const finishResize = (endEv: PointerEvent) => {
          if (endEv.pointerId !== activePointerId) return;
          cleanupResize();
        };

        const onBlurAbort = () => cleanupResize();
        rt.abortInteraction = cleanupResize;

        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', finishResize);
        window.addEventListener('pointercancel', finishResize);
        window.addEventListener('blur', onBlurAbort);
      });
    }

    runtimes.set(record.id, rt);
    if (latestLayerCanvas && latestLayerArgs) {
      positionAllCards(latestLayerCanvas, latestLayerArgs);
    }
    return rt;
  }

  // Click-to-place (Pin) capture handler on chart container
  const onArmedChartPointerDown = (ev: PointerEvent) => {
    if (!armedPayload || ev.button !== 0) return;
    const target = ev.target as HTMLElement | null;
    if (target?.closest('.chart-note-card, .vela-dtb, .notes-toolbox, .replay-bar')) return;

    ev.preventDefault();
    ev.stopPropagation();
    const payload = armedPayload;
    armedPayload = null;
    deps.chartContainer.classList.remove('is-note-pin-armed');
    deps.onPlacementCleared?.();

    addCardAtClient(payload, ev.clientX, ev.clientY);
  };

  const onDocumentPointerDown = (ev: PointerEvent) => {
    const target = ev.target as HTMLElement | null;
    if (target?.closest('.notes-snapshot-viewer')) return;
    for (const rt of runtimes.values()) {
      if (rt.isEditing && (!target || !rt.el.contains(target))) {
        rt.exitEdit();
      }
    }
  };

  const onArmedKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && armedPayload) {
      ev.preventDefault();
      cancelPlacement();
    }
  };

  deps.chartContainer.addEventListener('pointerdown', onArmedChartPointerDown, true);
  document.addEventListener('pointerdown', onDocumentPointerDown, true);
  window.addEventListener('keydown', onArmedKeyDown, true);

  function loadCards(cards: ChartNoteCardRecord[]): void {
    flushAllLinkedNoteSyncs();
    clearAllInternal();
    for (const raw of cards) {
      if (!Number.isFinite(raw.time) || !Number.isFinite(raw.price)) continue;
      const cleanHtml = sanitizeNoteHtml(raw.contentHtml || '');
      const hasSnap = cleanHtml.includes('data-snapshot="true"');
      const rec: ChartNoteCardRecord = {
        id: raw.id || generateCardId(),
        paneId: raw.paneId || 'price',
        time: raw.time,
        price: raw.price,
        w: clampWidth(raw.w, hasSnap ? SNAPSHOT_DEFAULT_W : DEFAULT_W),
        h: clampHeight(raw.h, hasSnap ? SNAPSHOT_DEFAULT_H : DEFAULT_H),
        noteId: raw.noteId || '',
        title: raw.title || '',
        contentHtml: cleanHtml,
        toolbarCollapsed: Boolean(raw.toolbarCollapsed),
      };
      mountCard(rec);
    }
    if (latestLayerCanvas && latestLayerArgs) {
      positionAllCards(latestLayerCanvas, latestLayerArgs);
    }
  }

  function clearAllInternal(): void {
    for (const tId of linkedSyncTimers.values()) {
      clearTimeout(tId);
    }
    linkedSyncTimers.clear();
    for (const rt of runtimes.values()) {
      rt.abortInteraction?.();
      rt.richEditor.destroy();
      rt.el.remove();
    }
    runtimes.clear();
  }

  function getCards(): ChartNoteCardRecord[] {
    return Array.from(runtimes.values()).map((rt) => {
      syncRecordHtml(rt);
      return { ...rt.record };
    });
  }

  function addCardAtDataPoint(
    payload: ChartNoteDropPayload,
    point: { paneId?: string; time: number; price: number; w?: number; h?: number },
    opts?: { silent?: boolean },
  ): ChartNoteCardRecord | null {
    if (!Number.isFinite(point.time) || !Number.isFinite(point.price)) return null;
    const cleanHtml = sanitizeNoteHtml(payload.contentHtml || '');
    const hasSnap = cleanHtml.includes('data-snapshot="true"');
    const rec: ChartNoteCardRecord = {
      id: generateCardId(),
      paneId: point.paneId || 'price',
      time: point.time,
      price: point.price,
      w: clampWidth(point.w, hasSnap ? SNAPSHOT_DEFAULT_W : DEFAULT_W),
      h: clampHeight(point.h, hasSnap ? SNAPSHOT_DEFAULT_H : DEFAULT_H),
      noteId: payload.noteId || '',
      title: payload.title || '',
      contentHtml: cleanHtml,
      toolbarCollapsed: false,
    };
    if (!cardsVisible) {
      setVisible(true);
    }
    mountCard(rec);
    if (!opts?.silent) {
      flushCardsChangedNow();
    }
    return rec;
  }

  function addCardAtClient(
    payload: ChartNoteDropPayload,
    clientX: number,
    clientY: number,
  ): ChartNoteCardRecord | null {
    const cleanHtml = sanitizeNoteHtml(payload.contentHtml || '');
    const hasSnap = cleanHtml.includes('data-snapshot="true"');
    const targetW = hasSnap ? SNAPSHOT_DEFAULT_W : DEFAULT_W;
    const targetH = hasSnap ? SNAPSHOT_DEFAULT_H : DEFAULT_H;
    const pt = projectClientPointToChart(clientX, clientY, targetW, targetH);
    if (!pt) {
      showAppToast('Chart is still loading — try again in a moment', 'warn');
      return null;
    }
    const created = addCardAtDataPoint(
      { ...payload, contentHtml: cleanHtml },
      { ...pt, w: targetW, h: targetH },
    );
    if (created) {
      showAppToast('Note placed on chart', 'success', 1200);
    }
    return created;
  }

  function armPlacement(payload: ChartNoteDropPayload): void {
    armedPayload = {
      noteId: payload.noteId || '',
      title: payload.title || '',
      contentHtml: sanitizeNoteHtml(payload.contentHtml || ''),
    };
    deps.chartContainer.classList.add('is-note-pin-armed');
  }

  function cancelPlacement(): void {
    if (!armedPayload) return;
    armedPayload = null;
    deps.chartContainer.classList.remove('is-note-pin-armed');
    deps.onPlacementCleared?.();
  }

  function syncFromSavedNote(noteId: string, title: string, contentHtml: string): void {
    if (!noteId) return;
    const cleanHtml = sanitizeNoteHtml(contentHtml || '');
    let changed = false;
    for (const rt of runtimes.values()) {
      if (rt.record.noteId !== noteId) continue;
      // Avoid resetting DOM/caret if this card is actively being edited
      if (rt.isEditing || rt.el.contains(document.activeElement)) continue;

      syncRecordHtml(rt);
      if (rt.record.title !== title || rt.record.contentHtml !== cleanHtml) {
        rt.hydrating = true;
        rt.record.title = title;
        rt.record.contentHtml = cleanHtml;
        rt.titleInput.value = title;
        rt.el.setAttribute('aria-label', title || 'Chart Note');
        rt.richEditor.setHtml(cleanHtml);
        rt.htmlDirty = false;
        rt.hydrating = false;
        changed = true;
      }
    }
    if (changed) {
      scheduleCardsChanged();
    }
  }

  function setVisible(visible: boolean): void {
    cardsVisible = visible;
    layerEl.style.display = visible ? '' : 'none';
    if (visible && latestLayerCanvas && latestLayerArgs) {
      positionAllCards(latestLayerCanvas, latestLayerArgs);
    }
  }

  return {
    loadCards,
    getCards,
    addCardAtClient,
    addCardAtDataPoint,
    armPlacement,
    cancelPlacement,
    isPlacementArmed: () => armedPayload !== null,
    syncFromSavedNote,
    setVisible,
    isVisible: () => cardsVisible,
    clearAll: () => {
      for (const rt of runtimes.values()) {
        if (rt.isEditing) {
          rt.exitEdit();
        }
      }
      flushAllLinkedNoteSyncs();
      clearAllInternal();
      flushCardsChangedNow();
    },
    destroy: () => {
      flushAllLinkedNoteSyncs();
      if (notifyTimer !== null) clearTimeout(notifyTimer);
      boxResizeObserver?.disconnect();
      deps.chartContainer.removeEventListener('pointerdown', onArmedChartPointerDown, true);
      document.removeEventListener('pointerdown', onDocumentPointerDown, true);
      window.removeEventListener('keydown', onArmedKeyDown, true);
      frameSubscribers.delete(onFrame);
      clearAllInternal();
      layerEl.remove();
    },
  };
}
