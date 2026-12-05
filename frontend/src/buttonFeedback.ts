const INTERACTIVE_SELECTOR = [
  'button:not(:disabled)',
  '[role="button"]:not([aria-disabled="true"])',
  '.vela-dtb-btn',
  '.vela-dtb-item',
  '.wl-row',
  '.wl-search-item',
  '.news-card',
  '.symbol-row',
  '.tz-pop-row',
  '.news-ext-link',
].join(', ');

const MIN_PRESS_MS = 140;

let initialized = false;
let toastTimer: number | null = null;

function isTargetDisabled(el: HTMLElement): boolean {
  if ((el as HTMLButtonElement).disabled) return true;
  if (el.getAttribute('aria-disabled') === 'true') return true;
  if (el.classList.contains('unsupported')) return true;
  return false;
}

function pulsePressed(el: HTMLElement): () => void {
  const prevTimer = Number(el.dataset.pressTimer || '0');
  if (prevTimer) {
    window.clearTimeout(prevTimer);
  }
  const startedAt = performance.now();
  el.classList.add('is-pressed');

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const elapsed = performance.now() - startedAt;
    const wait = Math.max(0, MIN_PRESS_MS - elapsed);
    const tid = window.setTimeout(() => {
      el.classList.remove('is-pressed');
      delete el.dataset.pressTimer;
    }, wait);
    el.dataset.pressTimer = String(tid);
  };

  // Fallback release if pointerup occurs outside window or element is detached
  window.setTimeout(release, 450);
  return release;
}

export function initGlobalButtonFeedback(): void {
  if (initialized) return;
  initialized = true;

  let activeRelease: (() => void) | null = null;

  document.addEventListener(
    'pointerdown',
    (ev) => {
      if (ev.button !== 0 && ev.pointerType === 'mouse') return;
      const raw = ev.target as HTMLElement | null;
      if (!raw) return;
      const target = raw.closest<HTMLElement>(INTERACTIVE_SELECTOR);
      if (!target || isTargetDisabled(target)) return;

      activeRelease?.();
      activeRelease = pulsePressed(target);
    },
    { capture: true, passive: true },
  );

  const handleUp = () => {
    if (activeRelease) {
      activeRelease();
      activeRelease = null;
    }
  };

  window.addEventListener('pointerup', handleUp, { capture: true, passive: true });
  window.addEventListener('pointercancel', handleUp, { capture: true, passive: true });
  window.addEventListener('blur', handleUp, { passive: true });

  document.addEventListener(
    'keydown',
    (ev) => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const raw = ev.target as HTMLElement | null;
      if (!raw) return;
      if (raw.tagName === 'INPUT' || raw.tagName === 'TEXTAREA' || raw.isContentEditable) return;
      const target = raw.closest<HTMLElement>(INTERACTIVE_SELECTOR);
      if (!target || isTargetDisabled(target)) return;
      const rel = pulsePressed(target);
      window.setTimeout(rel, MIN_PRESS_MS);
    },
    { capture: true, passive: true },
  );
}

export function flashButtonConfirm(el: HTMLElement | null | undefined, durationMs = 900): void {
  if (!el) return;
  const prev = Number(el.dataset.confirmTimer || '0');
  if (prev) window.clearTimeout(prev);
  el.classList.remove('is-confirmed');
  void el.offsetWidth;
  el.classList.add('is-confirmed');
  const tid = window.setTimeout(() => {
    el.classList.remove('is-confirmed');
    delete el.dataset.confirmTimer;
  }, durationMs);
  el.dataset.confirmTimer = String(tid);
}

export function showAppToast(
  message: string,
  tone: 'neutral' | 'success' | 'warn' = 'neutral',
  durationMs = 1700,
): void {
  const node = document.getElementById('app-toast');
  if (!node) return;
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  node.textContent = message;
  node.className = `app-toast ${tone}`;
  void node.offsetWidth;
  node.classList.add('visible');

  toastTimer = window.setTimeout(() => {
    node.classList.remove('visible');
    toastTimer = window.setTimeout(() => {
      node.classList.add('hidden');
      toastTimer = null;
    }, 160);
  }, durationMs);
}
