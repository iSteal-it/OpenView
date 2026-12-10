export interface DraggablePanelOptions {
  element: HTMLElement;
  handle?: HTMLElement | null;
  resetHandle?: HTMLElement | null;
  getBounds?: () => HTMLElement | null;
  allowSurfaceDrag?: boolean;
  storageKey?: string;
  edgePadding?: number;
  getMinLeft?: () => number;
  onMove?: (moved: boolean) => void;
  onMoveEnd?: (moved: boolean) => void;
}

export interface DraggablePanelHandle {
  syncPosition: () => void;
  setPosition: (left: number, top: number, opts?: { persist?: boolean }) => void;
  setSyncSuspended: (suspended: boolean) => void;
  isMoved: () => boolean;
  reset: (opts?: { silent?: boolean }) => void;
  destroy: () => void;
}

const INTERACTIVE_SELECTOR = 'button, input, select, textarea, a, label, [data-no-drag]';

interface StoredPos {
  left: number;
  top: number;
}

function clamp(val: number, min: number, max: number): number {
  if (max <= min) return min;
  return Math.max(min, Math.min(max, val));
}

function loadStoredPos(key: string | undefined): StoredPos | null {
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredPos>;
    if (
      typeof parsed?.left === 'number' &&
      Number.isFinite(parsed.left) &&
      typeof parsed?.top === 'number' &&
      Number.isFinite(parsed.top)
    ) {
      return { left: parsed.left, top: parsed.top };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function saveStoredPos(key: string | undefined, pos: StoredPos | null): void {
  if (!key) return;
  try {
    if (!pos) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify({
        left: Math.round(pos.left),
        top: Math.round(pos.top),
      }));
    }
  } catch {
    // ignore storage errors
  }
}

export function attachDraggablePanel(opts: DraggablePanelOptions): DraggablePanelHandle {
  const { element } = opts;
  const handle = opts.handle ?? null;
  const resetHandle = opts.resetHandle ?? handle;
  const allowSurfaceDrag = opts.allowSurfaceDrag ?? true;
  const pad = Math.max(0, opts.edgePadding ?? 8);

  let storedPos: StoredPos | null = loadStoredPos(opts.storageKey);
  let activePointerId: number | null = null;
  let dragging = false;
  let startPointerX = 0;
  let startPointerY = 0;
  let startElLeft = 0;
  let startElTop = 0;
  let lastAppliedLeft = 0;
  let lastAppliedTop = 0;
  let clickSuppressTimer: number | null = null;

  element.classList.add('rc-draggable-panel');

  function resolveBounds(): HTMLElement | null {
    return (
      opts.getBounds?.() ??
      (element.offsetParent as HTMLElement | null) ??
      element.parentElement
    );
  }

  function isVisible(el: HTMLElement): boolean {
    return !el.classList.contains('hidden') && el.offsetWidth > 0 && el.offsetHeight > 0;
  }

  function applyClampedCoords(rawLeft: number, rawTop: number): StoredPos | null {
    const bounds = resolveBounds();
    if (!bounds || !isVisible(element)) return null;

    const cw = bounds.clientWidth;
    const ch = bounds.clientHeight;
    const ew = element.offsetWidth;
    const eh = element.offsetHeight;
    if (cw <= 0 || ch <= 0 || ew <= 0 || eh <= 0) return null;

    const customMinLeft = opts.getMinLeft?.() ?? 0;
    const minLeft = Math.max(pad, customMinLeft);
    const maxLeft = Math.max(minLeft, cw - ew - pad);
    const maxTop = Math.max(pad, ch - eh - pad);

    const left = Math.round(clamp(rawLeft, minLeft, maxLeft));
    const top = Math.round(clamp(rawTop, pad, maxTop));

    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
    element.style.bottom = 'auto';
    element.style.right = 'auto';
    element.style.transform = 'none';
    element.dataset.moved = 'true';
    element.classList.add('has-custom-pos');

    lastAppliedLeft = left;
    lastAppliedTop = top;
    return { left, top };
  }

  let syncSuspended = false;

  function setSyncSuspended(suspended: boolean): void {
    syncSuspended = suspended;
  }

  function syncPosition(): void {
    if (syncSuspended || !storedPos) return;
    applyClampedCoords(storedPos.left, storedPos.top);
  }

  function setPosition(left: number, top: number, posOpts?: { persist?: boolean }): void {
    const clamped = applyClampedCoords(left, top);
    if (!clamped) return;
    storedPos = clamped;
    if (posOpts?.persist !== false) {
      saveStoredPos(opts.storageKey, clamped);
    }
  }

  function reset(resetOpts?: { silent?: boolean }): void {
    storedPos = null;
    saveStoredPos(opts.storageKey, null);
    element.style.left = '';
    element.style.top = '';
    element.style.bottom = '';
    element.style.right = '';
    element.style.transform = '';
    delete element.dataset.moved;
    element.classList.remove('has-custom-pos', 'is-dragging');
    if (!resetOpts?.silent) {
      opts.onMove?.(false);
      opts.onMoveEnd?.(false);
    }
  }

  function isDragStartAllowed(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    if (handle && handle.contains(target)) {
      return !target.closest(INTERACTIVE_SELECTOR) || target === handle || Boolean(target.closest('.rp-drag-handle'));
    }
    if (!allowSurfaceDrag) return false;
    if (target.closest(INTERACTIVE_SELECTOR)) return false;
    return element.contains(target);
  }

  function suppressTrailingClick(): void {
    if (clickSuppressTimer !== null) {
      window.clearTimeout(clickSuppressTimer);
      clickSuppressTimer = null;
    }
    const swallow = (ev: MouseEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
      cleanupSwallow();
    };
    const cleanupSwallow = () => {
      window.removeEventListener('click', swallow, true);
      if (clickSuppressTimer !== null) {
        window.clearTimeout(clickSuppressTimer);
        clickSuppressTimer = null;
      }
    };
    window.addEventListener('click', swallow, true);
    clickSuppressTimer = window.setTimeout(cleanupSwallow, 120);
  }

  function onPointerMove(e: PointerEvent): void {
    if (activePointerId === null || e.pointerId !== activePointerId) return;
    const dx = e.clientX - startPointerX;
    const dy = e.clientY - startPointerY;

    if (!dragging) {
      if (Math.hypot(dx, dy) < 4) return;
      dragging = true;
      element.classList.add('is-dragging');
      document.body.classList.add('rc-dragging-panel');
    }

    e.preventDefault();
    const applied = applyClampedCoords(startElLeft + dx, startElTop + dy);
    if (applied) {
      opts.onMove?.(true);
    }
  }

  function stopDragSession(e?: PointerEvent): void {
    if (activePointerId === null) return;
    if (e && e.pointerId !== activePointerId) return;

    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', stopDragSession);
    window.removeEventListener('pointercancel', stopDragSession);

    const wasDragging = dragging;
    activePointerId = null;
    dragging = false;
    element.classList.remove('is-dragging');
    document.body.classList.remove('rc-dragging-panel');

    if (wasDragging) {
      storedPos = { left: lastAppliedLeft, top: lastAppliedTop };
      saveStoredPos(opts.storageKey, storedPos);
      suppressTrailingClick();
      opts.onMove?.(true);
      opts.onMoveEnd?.(true);
    }
  }

  function onPointerDown(e: PointerEvent): void {
    if (e.button !== 0 || activePointerId !== null) return;
    if (!isDragStartAllowed(e.target)) return;

    const bounds = resolveBounds();
    if (!bounds || !isVisible(element)) return;

    // Prevent underlying chart canvas inside parent containers from interpreting drag as chart pan.
    if (bounds.id === 'chart-container') {
      e.stopPropagation();
    }

    const boundsRect = bounds.getBoundingClientRect();
    const elRect = element.getBoundingClientRect();
    startElLeft = elRect.left - boundsRect.left;
    startElTop = elRect.top - boundsRect.top;
    startPointerX = e.clientX;
    startPointerY = e.clientY;
    activePointerId = e.pointerId;
    dragging = false;

    if (handle && e.target instanceof Node && handle.contains(e.target)) {
      e.preventDefault();
    }

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', stopDragSession);
    window.addEventListener('pointercancel', stopDragSession);
  }

  function onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return;
    if (!isDragStartAllowed(e.target)) return;
    const bounds = resolveBounds();
    if (bounds?.id === 'chart-container') {
      e.stopPropagation();
    }
  }

  function onDoubleClick(e: MouseEvent): void {
    if (!resetHandle) return;
    if (!(e.target instanceof Element) || !resetHandle.contains(e.target)) return;
    if (e.target.closest(INTERACTIVE_SELECTOR)) return;
    e.preventDefault();
    e.stopPropagation();
    reset();
  }

  const downRoot = handle && !allowSurfaceDrag ? handle : element;
  downRoot.addEventListener('pointerdown', onPointerDown);
  downRoot.addEventListener('mousedown', onMouseDown);
  if (resetHandle) {
    resetHandle.addEventListener('dblclick', onDoubleClick);
  }

  const onWindowResize = () => syncPosition();
  window.addEventListener('resize', onWindowResize);

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      if (!syncSuspended && storedPos && isVisible(element)) {
        syncPosition();
      }
    });
    const bounds = resolveBounds();
    if (bounds) resizeObserver.observe(bounds);
    resizeObserver.observe(element);
  }

  syncPosition();

  return {
    syncPosition,
    setPosition,
    setSyncSuspended,
    isMoved: () => element.dataset.moved === 'true',
    reset,
    destroy: () => {
      stopDragSession();
      downRoot.removeEventListener('pointerdown', onPointerDown);
      downRoot.removeEventListener('mousedown', onMouseDown);
      if (resetHandle) {
        resetHandle.removeEventListener('dblclick', onDoubleClick);
      }
      window.removeEventListener('resize', onWindowResize);
      resizeObserver?.disconnect();
    },
  };
}
