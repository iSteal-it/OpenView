import {
  api,
  type WatchlistFlagColor,
  type WatchlistItem,
  type WatchlistList,
  type WatchlistSectionItem,
  type WatchlistSymbolItem,
  type WatchlistTick,
} from './api';
import { flashButtonConfirm, showAppToast } from './buttonFeedback';

export type WatchlistColumnKey =
  | 'last'
  | 'bid'
  | 'ask'
  | 'spread'
  | 'high'
  | 'low'
  | 'open'
  | 'prevClose'
  | 'change'
  | 'changePct'
  | 'volume'
  | 'time'
  | 'swapLong'
  | 'swapShort';

interface ColumnDef {
  key: WatchlistColumnKey;
  menuLabel: string;
  headerLabel: string;
  width: number;
}

export const WATCHLIST_COLUMNS: readonly ColumnDef[] = [
  { key: 'last', menuLabel: 'Last', headerLabel: 'Last', width: 64 },
  { key: 'bid', menuLabel: 'Bid', headerLabel: 'Bid', width: 64 },
  { key: 'ask', menuLabel: 'Ask', headerLabel: 'Ask', width: 64 },
  { key: 'spread', menuLabel: 'Spread', headerLabel: 'Sprd', width: 42 },
  { key: 'high', menuLabel: 'High', headerLabel: 'High', width: 64 },
  { key: 'low', menuLabel: 'Low', headerLabel: 'Low', width: 64 },
  { key: 'open', menuLabel: 'Open', headerLabel: 'Open', width: 64 },
  { key: 'prevClose', menuLabel: 'Prev Close', headerLabel: 'Prev', width: 64 },
  { key: 'change', menuLabel: 'Change', headerLabel: 'Chg', width: 58 },
  { key: 'changePct', menuLabel: 'Change %', headerLabel: 'Chg %', width: 54 },
  { key: 'volume', menuLabel: 'Volume', headerLabel: 'Vol', width: 54 },
  { key: 'time', menuLabel: 'Time', headerLabel: 'Time', width: 64 },
  { key: 'swapLong', menuLabel: 'Swap Long', headerLabel: 'Swp L', width: 52 },
  { key: 'swapShort', menuLabel: 'Swap Short', headerLabel: 'Swp S', width: 52 },
];

const COLUMN_DEF_MAP = new Map<WatchlistColumnKey, ColumnDef>(
  WATCHLIST_COLUMNS.map((c) => [c.key, c]),
);
const DEFAULT_COLUMNS: WatchlistColumnKey[] = ['last', 'changePct'];

export interface WatchlistPanelDeps {
  getActiveSymbol: () => string;
  formatTime?: (utcMs: number) => string;
  onSelectSymbol: (symbol: string) => Promise<void> | void;
  onResize?: () => void;
  onSymbolsChange?: (symbols: string[]) => void;
}

export interface WatchlistPanelHandle {
  loadFromServer: () => Promise<void>;
  setOpen: (open: boolean) => void;
  onTicks: (items: WatchlistTick[]) => void;
  clearTicks: () => void;
  setActiveSymbol: (symbol: string) => void;
  getSymbols: () => string[];
  getStructuredSummary: () => {
    active_list_id: string;
    active_list_name: string;
    lists: Array<{ id: string; name: string; count: number }>;
    items: WatchlistItem[];
    symbols: string[];
  };
  addSymbol: (
    symbol: string,
    opts?: { section?: string; flag?: WatchlistFlagColor | null; label?: string },
  ) => Promise<boolean>;
  removeSymbol: (symbol: string) => Promise<boolean>;
  addSection: (title: string, opts?: { beforeSymbol?: string }) => Promise<boolean>;
  setSymbolFlag: (symbol: string, flag: WatchlistFlagColor | null) => Promise<boolean>;
  setSymbolLabel: (symbol: string, label: string) => Promise<boolean>;
  moveSymbol: (
    symbol: string,
    opts: { section?: string; beforeSymbol?: string },
  ) => Promise<boolean>;
  closePopovers: () => void;
}

interface FlagColorMeta {
  id: WatchlistFlagColor;
  name: string;
  color: string;
}

export const WATCHLIST_FLAGS: readonly FlagColorMeta[] = [
  { id: 'red', name: 'Red', color: '#f23645' },
  { id: 'orange', name: 'Orange', color: '#ff9800' },
  { id: 'yellow', name: 'Yellow', color: '#eab308' },
  { id: 'green', name: 'Green', color: '#089981' },
  { id: 'cyan', name: 'Cyan', color: '#06b6d4' },
  { id: 'blue', name: 'Blue', color: '#2962ff' },
  { id: 'purple', name: 'Purple', color: '#9c27b0' },
];

const FLAG_COLOR_MAP = new Map<WatchlistFlagColor, FlagColorMeta>(
  WATCHLIST_FLAGS.map((f) => [f.id, f]),
);

const WATCHLIST_WIDTH_STORAGE_KEY = 'rawcharting.watchlist.width.v1';
const WATCHLIST_STATE_STORAGE_KEY = 'rawcharting.watchlist.state.v1';
const WATCHLIST_COLS_STORAGE_KEY = 'rawcharting.watchlist.columns.v1';
const DEFAULT_PANEL_WIDTH = 250;
const MIN_PANEL_WIDTH = 220;
const MAX_PANEL_WIDTH = 760;

interface StoredWatchlistMirror {
  active_id: string;
  lists: WatchlistList[];
  flag_names?: Record<string, string>;
}

interface RowDomRefs {
  rowEl: HTMLDivElement;
  cells: Map<WatchlistColumnKey, HTMLSpanElement>;
  lastTick: WatchlistTick | undefined;
}

function watchlistTickVisualEqual(
  a: WatchlistTick | undefined,
  b: WatchlistTick | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.price === b.price &&
    a.bid === b.bid &&
    a.ask === b.ask &&
    a.spread === b.spread &&
    a.high === b.high &&
    a.low === b.low &&
    a.open === b.open &&
    a.prev_close === b.prev_close &&
    a.change === b.change &&
    a.change_pct === b.change_pct &&
    a.volume === b.volume &&
    a.time_ms === b.time_ms &&
    a.swap_long === b.swap_long &&
    a.swap_short === b.swap_short &&
    a.digits === b.digits
  );
}

function loadEnabledColumns(): WatchlistColumnKey[] {
  try {
    const raw = localStorage.getItem(WATCHLIST_COLS_STORAGE_KEY);
    if (!raw) return [...DEFAULT_COLUMNS];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_COLUMNS];
    const validSet = new Set<WatchlistColumnKey>();
    for (const k of parsed) {
      if (typeof k === 'string' && COLUMN_DEF_MAP.has(k as WatchlistColumnKey)) {
        validSet.add(k as WatchlistColumnKey);
      }
    }
    if (validSet.size === 0) return [...DEFAULT_COLUMNS];
    // Keep canonical column order
    return WATCHLIST_COLUMNS.map((c) => c.key).filter((k) => validSet.has(k));
  } catch {
    return [...DEFAULT_COLUMNS];
  }
}

function saveEnabledColumns(cols: WatchlistColumnKey[]): void {
  try {
    localStorage.setItem(WATCHLIST_COLS_STORAGE_KEY, JSON.stringify(cols));
  } catch {
    // ignore storage quota errors
  }
}

function byId<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function loadMirrorState(): StoredWatchlistMirror | null {
  try {
    const raw = localStorage.getItem(WATCHLIST_STATE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredWatchlistMirror>;
    if (
      typeof parsed?.active_id === 'string' &&
      Array.isArray(parsed?.lists) &&
      parsed.lists.length > 0
    ) {
      return {
        active_id: parsed.active_id,
        lists: parsed.lists,
        flag_names: parsed.flag_names ?? {},
      };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function saveMirrorState(state: StoredWatchlistMirror): void {
  try {
    localStorage.setItem(WATCHLIST_STATE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage quota errors
  }
}

function hasRichStructure(lists: WatchlistList[]): boolean {
  return lists.some((l) =>
    l.items.some(
      (it) =>
        it.type === 'section' ||
        (it.type === 'symbol' && (Boolean(it.flag) || Boolean(it.label))),
    ),
  );
}

function formatPrice(price: number | null | undefined, digits: number): string {
  if (price === null || price === undefined || !Number.isFinite(price)) return '--';
  return price.toFixed(Math.min(Math.max(digits, 0), 8));
}

function deriveTickChange(tick: WatchlistTick | undefined): number | null {
  if (!tick) return null;
  if (typeof tick.change === 'number' && Number.isFinite(tick.change)) {
    return tick.change;
  }
  if (
    typeof tick.price === 'number' &&
    Number.isFinite(tick.price) &&
    typeof tick.change_pct === 'number' &&
    Number.isFinite(tick.change_pct)
  ) {
    if (tick.change_pct === 0) return 0;
    const denom = 1 + tick.change_pct / 100;
    if (denom > 0) return tick.price - tick.price / denom;
  }
  return null;
}

function formatSignedChange(
  val: number | null,
  digits: number,
): { text: string; cls: 'pos' | 'neg' | 'flat' } {
  if (val === null || !Number.isFinite(val)) return { text: '--', cls: 'flat' };
  const clampedDigits = Math.min(Math.max(digits, 0), 8);
  const normalized = Math.abs(val) < 0.5 * Math.pow(10, -clampedDigits) ? 0 : val;
  const cls = normalized > 0 ? 'pos' : normalized < 0 ? 'neg' : 'flat';
  return {
    text: `${normalized > 0 ? '+' : ''}${normalized.toFixed(clampedDigits)}`,
    cls,
  };
}

function formatChangePct(chg: number | null | undefined): { text: string; cls: 'pos' | 'neg' | 'flat' } {
  if (chg === null || chg === undefined || !Number.isFinite(chg)) {
    return { text: '--', cls: 'flat' };
  }
  const normalized = Math.abs(chg) < 0.005 ? 0 : chg;
  const cls = normalized > 0 ? 'pos' : normalized < 0 ? 'neg' : 'flat';
  return {
    text: `${normalized > 0 ? '+' : ''}${normalized.toFixed(2)}%`,
    cls,
  };
}

function formatVolumeCompact(vol: number | null | undefined): string {
  if (vol === null || vol === undefined || !Number.isFinite(vol) || vol <= 0) return '--';
  if (vol >= 1_000_000) return `${(vol / 1_000_000).toFixed(1)}M`;
  if (vol >= 1_000) return `${(vol / 1_000).toFixed(1)}K`;
  return String(Math.round(vol));
}

function formatSwapValue(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '--';
  return val.toFixed(2);
}

function defaultTimeFmt(utcMs: number): string {
  const d = new Date(utcMs);
  if (Number.isNaN(d.getTime())) return '--';
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function createFlagSvg(color: string | null): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('viewBox', '0 0 12 12');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute(
    'd',
    'M1.4 2.3A.8.8 0 0 1 2.2 1.5h7.6a.55.55 0 0 1 .45.86L8.25 6l2 3.64a.55.55 0 0 1-.45.86H2.2a.8.8 0 0 1-.8-.8V2.3Z',
  );
  if (color) {
    path.setAttribute('fill', color);
  } else {
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.25');
  }
  svg.appendChild(path);
  return svg;
}

function createChevronSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '10');
  svg.setAttribute('height', '10');
  svg.setAttribute('viewBox', '0 0 10 10');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M2.2 3.5 5 6.5l2.8-3');
  svg.appendChild(path);
  return svg;
}

function createMoreDotsSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  for (const cx of [3.2, 8, 12.8]) {
    const c = document.createElementNS(ns, 'circle');
    c.setAttribute('cx', String(cx));
    c.setAttribute('cy', '8');
    c.setAttribute('r', '1.3');
    svg.appendChild(c);
  }
  return svg;
}

function positionFloatingMenu(
  menu: HTMLElement,
  anchor: { left: number; top: number; right?: number; bottom?: number },
  alignRight = false,
): void {
  menu.classList.remove('hidden');
  menu.style.left = '0px';
  menu.style.top = '0px';
  const rect = menu.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const pad = 8;

  let x = alignRight && anchor.right !== undefined ? anchor.right - rect.width : anchor.left;
  if (x + rect.width > vw - pad) {
    x = Math.max(pad, vw - rect.width - pad);
  }
  if (x < pad) x = pad;

  let y = anchor.bottom !== undefined ? anchor.bottom : anchor.top;
  if (y + rect.height > vh - pad) {
    const above = anchor.top - rect.height;
    y = above >= pad ? above : Math.max(pad, vh - rect.height - pad);
  }
  if (y < pad) y = pad;

  menu.style.left = `${Math.round(x)}px`;
  menu.style.top = `${Math.round(y)}px`;
}

export function initWatchlistPanel(deps: WatchlistPanelDeps): WatchlistPanelHandle {
  const ui = {
    panel: byId<HTMLElement>('watchlist-panel'),
    resizer: byId<HTMLDivElement>('wl-resizer'),
    addBtn: byId<HTMLButtonElement>('wl-add-btn'),
    addSectionBtn: byId<HTMLButtonElement>('wl-add-section-btn'),
    colsBtn: byId<HTMLButtonElement>('wl-cols-btn'),
    addBox: byId<HTMLDivElement>('wl-add-box'),
    addTargetRow: byId<HTMLDivElement>('wl-add-target-row'),
    addTargetText: byId<HTMLSpanElement>('wl-add-target-text'),
    addTargetClear: byId<HTMLButtonElement>('wl-add-target-clear'),
    searchInput: byId<HTMLInputElement>('wl-search-input'),
    searchResults: byId<HTMLDivElement>('wl-search-results'),
    scrollWrap: byId<HTMLDivElement>('wl-scroll-wrap'),
    colsRow: byId<HTMLDivElement>('wl-cols'),
    list: byId<HTMLDivElement>('wl-list'),
    columnsMenu: byId<HTMLDivElement>('wl-columns-menu'),
    flagPopover: byId<HTMLDivElement>('wl-flag-popover'),
    contextMenu: byId<HTMLDivElement>('wl-context-menu'),
  };

  let lists: WatchlistList[] = [{ id: 'default', name: 'Watchlist', items: [] }];
  let activeListId = 'default';
  let flagNames: Record<string, string> = {};
  let activeSymbol = deps.getActiveSymbol() || '';
  let enabledColumns: WatchlistColumnKey[] = loadEnabledColumns();

  const tickMap = new Map<string, WatchlistTick>();
  const rowDomMap = new Map<string, RowDomRefs>();
  let isOpen = !ui.panel.classList.contains('hidden');
  let dirtyTicks = false;
  let lastColumnsHeaderSig = '';

  let targetSectionId: string | null = null;
  let editingSectionId: string | null = null;
  let searchTimer: number | null = null;
  let lastSearchSymbols: Array<{ name: string; description: string }> = [];

  let dragState: {
    kind: 'symbol' | 'section';
    isCollapsed: boolean;
    pointerId: number;
    fromIndex: number;
    blockEndIndex: number;
    sourceEl: HTMLElement;
    startX: number;
    startY: number;
    active: boolean;
    captured: boolean;
    ghostEl: HTMLDivElement | null;
    dropLineEl: HTMLDivElement | null;
    dropMode: 'before' | 'into-section' | null;
    targetInsertIndex: number | null;
    targetSectionEl: HTMLElement | null;
    lastClientY: number;
    rafId: number | null;
  } | null = null;
  let clickSuppressTimer: number | null = null;

  // ---------------- Panel Width Persistence & Resizer ----------------
  function applyPanelWidth(width: number, notify = false): void {
    const clamped = Math.round(Math.max(MIN_PANEL_WIDTH, Math.min(MAX_PANEL_WIDTH, width)));
    ui.panel.style.width = `${clamped}px`;
    ui.panel.style.minWidth = `${clamped}px`;
    if (notify) deps.onResize?.();
  }

  try {
    const savedW = Number(localStorage.getItem(WATCHLIST_WIDTH_STORAGE_KEY));
    if (Number.isFinite(savedW) && savedW >= MIN_PANEL_WIDTH && savedW <= MAX_PANEL_WIDTH) {
      applyPanelWidth(savedW, false);
    }
  } catch {
    // ignore storage errors
  }

  ui.resizer.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    const startX = ev.clientX;
    const startWidth = ui.panel.getBoundingClientRect().width || DEFAULT_PANEL_WIDTH;
    ui.resizer.classList.add('is-resizing');
    document.body.classList.add('wl-resizing-panel');

    const onMove = (moveEv: PointerEvent) => {
      applyPanelWidth(startWidth + (startX - moveEv.clientX), true);
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      ui.resizer.classList.remove('is-resizing');
      document.body.classList.remove('wl-resizing-panel');
      const finalWidth = Math.round(ui.panel.getBoundingClientRect().width || DEFAULT_PANEL_WIDTH);
      try {
        localStorage.setItem(WATCHLIST_WIDTH_STORAGE_KEY, String(finalWidth));
      } catch {
        // ignore storage errors
      }
      deps.onResize?.();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });

  ui.resizer.addEventListener('dblclick', () => {
    applyPanelWidth(DEFAULT_PANEL_WIDTH, true);
    try {
      localStorage.removeItem(WATCHLIST_WIDTH_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
  });

  // ---------------- List / Item Helpers ----------------
  function ensureValidLists(): void {
    if (!Array.isArray(lists) || lists.length === 0) {
      lists = [{ id: 'default', name: 'Watchlist', items: [] }];
    }
    for (const lst of lists) {
      if (!Array.isArray(lst.items)) lst.items = [];
    }
  }

  function getActiveList(): WatchlistList {
    ensureValidLists();
    const found = lists.find((l) => l.id === activeListId);
    if (found) return found;
    activeListId = lists[0].id;
    return lists[0];
  }

  function getActiveSymbols(): string[] {
    const syms: string[] = [];
    for (const it of getActiveList().items) {
      if (it.type === 'symbol') syms.push(it.symbol);
    }
    return syms;
  }

  function findSectionEndIndex(items: WatchlistItem[], secIdx: number): number {
    for (let i = secIdx + 1; i < items.length; i += 1) {
      if (items[i].type === 'section') return i;
    }
    return items.length;
  }

  function findEnclosingSectionIndex(items: WatchlistItem[], itemIdx: number): number {
    for (let i = itemIdx - 1; i >= 0; i -= 1) {
      if (items[i].type === 'section') return i;
    }
    return -1;
  }

  function getSections(
    items: WatchlistItem[],
  ): Array<{ index: number; item: WatchlistSectionItem; count: number }> {
    const res: Array<{ index: number; item: WatchlistSectionItem; count: number }> = [];
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      if (it.type === 'section') {
        const end = findSectionEndIndex(items, i);
        let count = 0;
        for (let j = i + 1; j < end; j += 1) {
          if (items[j].type === 'symbol') count += 1;
        }
        res.push({ index: i, item: it, count });
      }
    }
    return res;
  }

  function getUsedLabels(excludeLabel?: string): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const it of getActiveList().items) {
      if (it.type !== 'symbol') continue;
      const lbl = (it.label || '').trim();
      if (!lbl || lbl === excludeLabel || seen.has(lbl)) continue;
      seen.add(lbl);
      out.push(lbl);
      if (out.length >= 6) break;
    }
    return out;
  }

  function hydrateLegacySymbolsPreservingMirror(
    serverSymbols: string[],
    mirror: StoredWatchlistMirror | null,
  ): void {
    const cleanSyms: string[] = [];
    const seen = new Set<string>();
    for (const s of serverSymbols) {
      const sym = String(s || '').trim();
      if (sym && !seen.has(sym)) {
        seen.add(sym);
        cleanSyms.push(sym);
      }
    }

    if (mirror && Array.isArray(mirror.lists) && mirror.lists.length > 0) {
      const mirrorList =
        mirror.lists.find((l) => l.id === mirror.active_id) ?? mirror.lists[0];
      const existingMeta = new Map<string, WatchlistSymbolItem>();
      const preservedItems: WatchlistItem[] = [];
      const keptSyms = new Set<string>();

      for (const it of mirrorList.items) {
        if (it.type === 'section') {
          preservedItems.push({ ...it });
        } else if (it.type === 'symbol') {
          existingMeta.set(it.symbol, it);
          if (seen.has(it.symbol)) {
            preservedItems.push({ ...it });
            keptSyms.add(it.symbol);
          }
        }
      }
      for (const sym of cleanSyms) {
        if (!keptSyms.has(sym)) {
          const prev = existingMeta.get(sym);
          preservedItems.push({
            type: 'symbol',
            symbol: sym,
            flag: prev?.flag ?? null,
            label: prev?.label ?? '',
          });
        }
      }
      mirrorList.items = preservedItems;
      lists = mirror.lists;
      activeListId = mirror.active_id;
      flagNames = mirror.flag_names ?? {};
    } else {
      lists = [
        {
          id: 'default',
          name: 'Watchlist',
          items: cleanSyms.map((sym) => ({
            type: 'symbol',
            symbol: sym,
            flag: null,
            label: '',
          })),
        },
      ];
      activeListId = 'default';
      flagNames = {};
    }
    saveMirrorState({ active_id: activeListId, lists, flag_names: flagNames });
  }

  let saveCounter = 0;
  async function persistState(): Promise<void> {
    ensureValidLists();
    const seq = ++saveCounter;
    const activeSyms = getActiveSymbols();
    saveMirrorState({ active_id: activeListId, lists, flag_names: flagNames });
    deps.onSymbolsChange?.(activeSyms);
    try {
      const saved = await api.saveWatchlist({
        active_id: activeListId,
        lists,
        flag_names: flagNames,
        symbols: activeSyms,
      });
      if (seq !== saveCounter) return;
      if (
        Array.isArray(saved?.lists) &&
        saved.lists.length > 0 &&
        typeof saved.active_id === 'string'
      ) {
        activeListId = saved.active_id;
        lists = saved.lists;
        flagNames = saved.flag_names ?? {};
        saveMirrorState({ active_id: activeListId, lists, flag_names: flagNames });
      }
      deps.onSymbolsChange?.(getActiveSymbols());
    } catch {
      // keep local state in mirror; will retry on next mutation
    }
  }

  function syncFromServerResponse(res: Partial<{
    active_id: string;
    lists: WatchlistList[];
    flag_names?: Record<string, string>;
    symbols: string[];
  }>): void {
    const mirror = loadMirrorState();
    if (Array.isArray(res?.lists) && res.lists.length > 0 && typeof res.active_id === 'string') {
      const serverHasRich = hasRichStructure(res.lists);
      const mirrorHasRich = mirror ? hasRichStructure(mirror.lists) : false;
      const serverActive = res.lists.find((l) => l.id === res.active_id) ?? res.lists[0];
      const serverSyms = serverActive.items
        .filter((it): it is WatchlistSymbolItem => it.type === 'symbol')
        .map((it) => it.symbol);

      if (!serverHasRich && mirrorHasRich && mirror) {
        hydrateLegacySymbolsPreservingMirror(serverSyms, mirror);
      } else {
        activeListId = res.active_id;
        lists = res.lists;
        flagNames = res.flag_names ?? {};
        saveMirrorState({ active_id: activeListId, lists, flag_names: flagNames });
      }
    } else if (Array.isArray(res?.symbols)) {
      hydrateLegacySymbolsPreservingMirror(res.symbols, mirror);
    } else if (mirror) {
      activeListId = mirror.active_id;
      lists = mirror.lists;
      flagNames = mirror.flag_names ?? {};
    }

    ensureValidLists();
    deps.onSymbolsChange?.(getActiveSymbols());
    renderWatchlist();
  }

  // ---------------- Popover / Menu Coordination ----------------
  function closePopovers(except?: HTMLElement): void {
    const popovers = [ui.columnsMenu, ui.flagPopover, ui.contextMenu];
    for (const pop of popovers) {
      if (pop === except) continue;
      pop.classList.add('hidden');
    }
    if (except !== ui.columnsMenu) {
      ui.colsBtn.setAttribute('aria-expanded', 'false');
    }
  }

  function suppressTrailingClick(): void {
    if (clickSuppressTimer !== null) {
      window.clearTimeout(clickSuppressTimer);
      clickSuppressTimer = null;
    }
    const swallow = (ev: MouseEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
      cleanup();
    };
    const cleanup = () => {
      window.removeEventListener('click', swallow, true);
      if (clickSuppressTimer !== null) {
        window.clearTimeout(clickSuppressTimer);
        clickSuppressTimer = null;
      }
    };
    window.addEventListener('click', swallow, true);
    clickSuppressTimer = window.setTimeout(cleanup, 120);
  }

  // ---------------- Mutations ----------------
  function syncTargetSectionBadge(): void {
    const active = getActiveList();
    const sec = targetSectionId
      ? active.items.find(
          (it): it is WatchlistSectionItem => it.type === 'section' && it.id === targetSectionId,
        )
      : undefined;
    if (!sec) {
      targetSectionId = null;
      ui.addTargetRow.classList.add('hidden');
      ui.addTargetText.textContent = '';
      return;
    }
    ui.addTargetText.textContent = `Adding to: ${sec.title}`;
    ui.addTargetRow.classList.remove('hidden');
  }

  function openAddBoxForSection(secId: string | null): void {
    targetSectionId = secId;
    syncTargetSectionBadge();
    ui.addBox.classList.remove('hidden');
    ui.searchInput.value = '';
    ui.searchResults.innerHTML = '';
    ui.searchInput.focus();
  }

  function findSectionByQuery(items: WatchlistItem[], sectionQuery: string): number {
    const needle = sectionQuery.trim().toLowerCase();
    if (!needle) return -1;
    const exact = items.findIndex(
      (it) => it.type === 'section' && it.title.trim().toLowerCase() === needle,
    );
    if (exact >= 0) return exact;
    return items.findIndex(
      (it) => it.type === 'section' && it.title.trim().toLowerCase().includes(needle),
    );
  }

  async function addSymbol(
    symbol: string,
    opts?: { section?: string; sectionId?: string; flag?: WatchlistFlagColor | null; label?: string },
  ): Promise<boolean> {
    const clean = symbol.trim();
    if (!clean) return false;
    await api.selectSymbol(clean).catch(() => null);

    const active = getActiveList();
    const existingIdx = active.items.findIndex(
      (it) => it.type === 'symbol' && it.symbol === clean,
    );

    if (existingIdx >= 0) {
      const existing = active.items[existingIdx] as WatchlistSymbolItem;
      if (opts?.flag !== undefined) existing.flag = opts.flag;
      if (opts?.label !== undefined) existing.label = opts.label.trim().slice(0, 48);

      if (opts?.sectionId || opts?.section) {
        const secIdx = opts.sectionId
          ? active.items.findIndex((it) => it.type === 'section' && it.id === opts.sectionId)
          : findSectionByQuery(active.items, opts.section || '');
        if (secIdx >= 0) {
          const sec = active.items[secIdx] as WatchlistSectionItem;
          sec.collapsed = false;
          const endIdx = findSectionEndIndex(active.items, secIdx);
          moveItemRaw(existingIdx, endIdx);
        }
      }
      renderWatchlist();
      await persistState();
      return false;
    }

    const entry: WatchlistSymbolItem = {
      type: 'symbol',
      symbol: clean,
      flag: opts?.flag ?? null,
      label: (opts?.label ?? '').trim().slice(0, 48),
    };

    const resolvedSecId = opts?.sectionId ?? targetSectionId;
    let secIdx = -1;
    if (resolvedSecId) {
      secIdx = active.items.findIndex((it) => it.type === 'section' && it.id === resolvedSecId);
    } else if (opts?.section) {
      secIdx = findSectionByQuery(active.items, opts.section);
    }

    if (secIdx >= 0) {
      const sec = active.items[secIdx] as WatchlistSectionItem;
      sec.collapsed = false;
      const insertAt = findSectionEndIndex(active.items, secIdx);
      active.items.splice(insertAt, 0, entry);
    } else {
      active.items.push(entry);
    }

    renderWatchlist();
    await persistState();
    return true;
  }

  async function removeSymbol(symbol: string): Promise<boolean> {
    const clean = symbol.trim();
    const active = getActiveList();
    const next = active.items.filter(
      (it) => !(it.type === 'symbol' && it.symbol === clean),
    );
    if (next.length === active.items.length) return false;
    active.items = next;
    renderWatchlist();
    await persistState();
    return true;
  }

  function moveItemRaw(fromIndex: number, targetInsertIndex: number): boolean {
    const active = getActiveList();
    const items = active.items;
    if (fromIndex < 0 || fromIndex >= items.length) return false;
    const clampedTarget = Math.max(0, Math.min(items.length, targetInsertIndex));
    if (clampedTarget === fromIndex || clampedTarget === fromIndex + 1) return false;
    const [moved] = items.splice(fromIndex, 1);
    const adjusted = fromIndex < clampedTarget ? clampedTarget - 1 : clampedTarget;
    items.splice(adjusted, 0, moved);
    return true;
  }

  function moveSectionBlockRaw(secIndex: number, targetInsertIndex: number): boolean {
    const active = getActiveList();
    const items = active.items;
    if (secIndex < 0 || secIndex >= items.length || items[secIndex].type !== 'section') {
      return false;
    }
    const blockEnd = findSectionEndIndex(items, secIndex);
    const blockLen = blockEnd - secIndex;
    const clampedTarget = Math.max(0, Math.min(items.length, targetInsertIndex));
    if (clampedTarget >= secIndex && clampedTarget <= blockEnd) return false;
    const block = items.splice(secIndex, blockLen);
    const adjusted = secIndex < clampedTarget ? clampedTarget - blockLen : clampedTarget;
    items.splice(adjusted, 0, ...block);
    return true;
  }

  async function addSection(
    title: string,
    opts?: { beforeSymbol?: string; insertIndex?: number; startEdit?: boolean },
  ): Promise<boolean> {
    const active = getActiveList();
    const sec: WatchlistSectionItem = {
      type: 'section',
      id: makeId('sec'),
      title: (title || '').trim().slice(0, 60) || 'New Section',
      collapsed: false,
    };

    let insertAt: number;
    if (typeof opts?.insertIndex === 'number') {
      insertAt = Math.max(0, Math.min(active.items.length, opts.insertIndex));
    } else if (opts?.beforeSymbol) {
      const idx = active.items.findIndex(
        (it) => it.type === 'symbol' && it.symbol === opts.beforeSymbol,
      );
      insertAt = idx >= 0 ? idx : active.items.length;
    } else {
      const hasAnySection = active.items.some((it) => it.type === 'section');
      insertAt = hasAnySection ? active.items.length : 0;
    }

    active.items.splice(insertAt, 0, sec);
    if (opts?.startEdit) {
      editingSectionId = sec.id;
    }
    renderWatchlist();

    requestAnimationFrame(() => {
      const secEl = ui.list.querySelector<HTMLElement>(`[data-wl-sec-id="${sec.id}"]`);
      secEl?.scrollIntoView({ block: 'nearest' });
    });

    await persistState();
    return true;
  }

  async function renameSection(secId: string, nextTitle: string): Promise<void> {
    const active = getActiveList();
    const sec = active.items.find(
      (it): it is WatchlistSectionItem => it.type === 'section' && it.id === secId,
    );
    if (!sec) return;
    const cleaned = nextTitle.trim().slice(0, 60);
    const changed = Boolean(cleaned && cleaned !== sec.title);
    if (changed) {
      sec.title = cleaned;
    }
    editingSectionId = null;
    syncTargetSectionBadge();
    renderWatchlist();
    if (changed) {
      await persistState();
    }
  }

  async function toggleSectionCollapsed(secId: string): Promise<void> {
    const active = getActiveList();
    const sec = active.items.find(
      (it): it is WatchlistSectionItem => it.type === 'section' && it.id === secId,
    );
    if (!sec) return;
    sec.collapsed = !sec.collapsed;
    renderWatchlist();
    await persistState();
  }

  async function setAllSectionsCollapsed(collapsed: boolean): Promise<void> {
    const active = getActiveList();
    let changed = false;
    for (const it of active.items) {
      if (it.type === 'section' && Boolean(it.collapsed) !== collapsed) {
        it.collapsed = collapsed;
        changed = true;
      }
    }
    if (!changed) return;
    renderWatchlist();
    await persistState();
  }

  async function deleteSection(secId: string, deleteSymbols: boolean): Promise<void> {
    const active = getActiveList();
    const idx = active.items.findIndex((it) => it.type === 'section' && it.id === secId);
    if (idx < 0) return;
    const endIdx = findSectionEndIndex(active.items, idx);
    if (deleteSymbols) {
      active.items.splice(idx, endIdx - idx);
    } else {
      active.items.splice(idx, 1);
    }
    if (targetSectionId === secId) {
      targetSectionId = null;
      syncTargetSectionBadge();
    }
    renderWatchlist();
    await persistState();
  }

  async function setSymbolFlag(symbol: string, flag: WatchlistFlagColor | null): Promise<boolean> {
    const active = getActiveList();
    const item = active.items.find(
      (it): it is WatchlistSymbolItem => it.type === 'symbol' && it.symbol === symbol,
    );
    if (!item) return false;
    item.flag = flag;
    renderWatchlist();
    await persistState();
    return true;
  }

  async function setSymbolLabel(symbol: string, label: string): Promise<boolean> {
    const active = getActiveList();
    const item = active.items.find(
      (it): it is WatchlistSymbolItem => it.type === 'symbol' && it.symbol === symbol,
    );
    if (!item) return false;
    item.label = label.trim().slice(0, 48);
    renderWatchlist();
    await persistState();
    return true;
  }

  async function moveSymbol(
    symbol: string,
    opts: { section?: string; beforeSymbol?: string },
  ): Promise<boolean> {
    const active = getActiveList();
    const fromIdx = active.items.findIndex(
      (it) => it.type === 'symbol' && it.symbol === symbol,
    );
    if (fromIdx < 0) return false;
    let moved = false;

    if (opts.beforeSymbol) {
      const targetIdx = active.items.findIndex(
        (it) => it.type === 'symbol' && it.symbol === opts.beforeSymbol,
      );
      if (targetIdx >= 0) {
        moved = moveItemRaw(fromIdx, targetIdx);
      }
    } else if (opts.section !== undefined) {
      const secQuery = opts.section.trim();
      if (!secQuery) {
        const firstSec = active.items.findIndex((it) => it.type === 'section');
        const targetIdx = firstSec >= 0 ? firstSec : 0;
        moved = moveItemRaw(fromIdx, targetIdx);
      } else {
        const secIdx = findSectionByQuery(active.items, secQuery);
        if (secIdx >= 0) {
          (active.items[secIdx] as WatchlistSectionItem).collapsed = false;
          const endIdx = findSectionEndIndex(active.items, secIdx);
          moved = moveItemRaw(fromIdx, endIdx);
        }
      }
    }

    if (moved) {
      renderWatchlist();
      await persistState();
    }
    return moved;
  }

  async function moveSymbolToSectionId(fromIdx: number, secId: string | null): Promise<void> {
    const active = getActiveList();
    if (secId === null) {
      const firstSec = active.items.findIndex((it) => it.type === 'section');
      const targetIdx = firstSec >= 0 ? firstSec : 0;
      if (moveItemRaw(fromIdx, targetIdx)) {
        renderWatchlist();
        await persistState();
      }
      return;
    }
    const secIdx = active.items.findIndex((it) => it.type === 'section' && it.id === secId);
    if (secIdx < 0) return;
    (active.items[secIdx] as WatchlistSectionItem).collapsed = false;
    const endIdx = findSectionEndIndex(active.items, secIdx);
    if (moveItemRaw(fromIdx, endIdx)) {
      renderWatchlist();
      await persistState();
    }
  }

  async function moveSectionStep(secIdx: number, delta: -1 | 1): Promise<void> {
    const active = getActiveList();
    const sections = getSections(active.items);
    const pos = sections.findIndex((s) => s.index === secIdx);
    if (pos < 0) return;
    if (delta === -1) {
      if (pos === 0) {
        if (secIdx > 0 && moveSectionBlockRaw(secIdx, 0)) {
          renderWatchlist();
          await persistState();
        }
        return;
      }
      const prevSec = sections[pos - 1];
      if (moveSectionBlockRaw(secIdx, prevSec.index)) {
        renderWatchlist();
        await persistState();
      }
      return;
    }
    if (pos >= sections.length - 1) return;
    const nextSec = sections[pos + 1];
    const nextEnd = findSectionEndIndex(active.items, nextSec.index);
    if (moveSectionBlockRaw(secIdx, nextEnd)) {
      renderWatchlist();
      await persistState();
    }
  }

  // ---------------- Flag & Label Popover & Context Menus ----------------
  function openFlagAndLabelPopover(
    symbol: string,
    anchor: { left: number; top: number; right?: number; bottom?: number },
    focusInput = false,
  ): void {
    const active = getActiveList();
    const item = active.items.find(
      (it): it is WatchlistSymbolItem => it.type === 'symbol' && it.symbol === symbol,
    );
    if (!item) return;

    closePopovers(ui.flagPopover);
    ui.flagPopover.innerHTML = '';

    const hdr = document.createElement('div');
    hdr.className = 'wl-pop-hdr';
    const title = document.createElement('span');
    title.className = 'wl-pop-title';
    title.textContent = `Label · ${symbol}`;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wl-pop-close';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => closePopovers());
    hdr.append(title, closeBtn);

    const swatches = document.createElement('div');
    swatches.className = 'wl-flag-swatch-row';

    const swatchButtons: Array<{ flag: WatchlistFlagColor | null; el: HTMLButtonElement }> = [];
    const syncSwatches = (activeFlag: WatchlistFlagColor | null | undefined) => {
      for (const entry of swatchButtons) {
        entry.el.classList.toggle('active', (activeFlag ?? null) === entry.flag);
      }
    };

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = `wl-flag-swatch is-clear${!item.flag ? ' active' : ''}`;
    clearBtn.title = 'Clear Flag';
    clearBtn.innerHTML = '<span>∅</span>';
    clearBtn.addEventListener('click', () => {
      void setSymbolFlag(symbol, null);
      syncSwatches(null);
    });
    swatchButtons.push({ flag: null, el: clearBtn });
    swatches.appendChild(clearBtn);

    for (const meta of WATCHLIST_FLAGS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `wl-flag-swatch${item.flag === meta.id ? ' active' : ''}`;
      btn.title = `${meta.name} Flag`;
      btn.style.color = meta.color;
      btn.appendChild(createFlagSvg(meta.color));
      btn.addEventListener('click', () => {
        const nextFlag = item.flag === meta.id ? null : meta.id;
        void setSymbolFlag(symbol, nextFlag);
        syncSwatches(nextFlag);
      });
      swatchButtons.push({ flag: meta.id, el: btn });
      swatches.appendChild(btn);
    }

    const form = document.createElement('form');
    form.className = 'wl-label-form';
    const lblCap = document.createElement('label');
    lblCap.className = 'wl-pop-sub';
    lblCap.textContent = 'Text Label';

    const inputRow = document.createElement('div');
    inputRow.className = 'wl-label-input-row';
    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 48;
    input.placeholder = 'e.g. Low, High, BOS, Swing...';
    input.value = item.label || '';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'wl-pop-save-btn';
    saveBtn.textContent = 'Save';
    inputRow.append(input, saveBtn);
    form.append(lblCap, inputRow);

    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const nextVal = input.value;
      closePopovers();
      void setSymbolLabel(symbol, nextVal);
    });

    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        closePopovers();
      }
    });

    ui.flagPopover.append(hdr, swatches, form);

    const recentLabels = getUsedLabels(item.label || '');
    if (recentLabels.length > 0) {
      const recWrap = document.createElement('div');
      recWrap.className = 'wl-recent-labels';
      const recCap = document.createElement('span');
      recCap.className = 'wl-pop-sub';
      recCap.textContent = 'Quick labels';
      const chipList = document.createElement('div');
      chipList.className = 'wl-recent-chips';
      for (const rec of recentLabels) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'wl-recent-chip';
        chip.textContent = rec;
        chip.addEventListener('click', () => {
          void setSymbolLabel(symbol, rec);
          closePopovers();
        });
        chipList.appendChild(chip);
      }
      recWrap.append(recCap, chipList);
      ui.flagPopover.appendChild(recWrap);
    }

    if (item.label) {
      const foot = document.createElement('div');
      foot.className = 'wl-pop-footer';
      const clearLblBtn = document.createElement('button');
      clearLblBtn.type = 'button';
      clearLblBtn.className = 'wl-pop-link danger';
      clearLblBtn.textContent = 'Remove Label';
      clearLblBtn.addEventListener('click', () => {
        void setSymbolLabel(symbol, '');
        closePopovers();
      });
      foot.appendChild(clearLblBtn);
      ui.flagPopover.appendChild(foot);
    }

    positionFloatingMenu(ui.flagPopover, anchor, true);
    if (focusInput) {
      requestAnimationFrame(() => {
        input.focus();
        input.select();
      });
    }
  }

  function makeMenuButton(
    label: string,
    onClick: () => void,
    opts?: { danger?: boolean; active?: boolean; hint?: string; disabled?: boolean },
  ): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `wl-ctx-item${opts?.danger ? ' danger' : ''}${opts?.active ? ' active' : ''}`;
    btn.disabled = Boolean(opts?.disabled);
    const span = document.createElement('span');
    span.textContent = label;
    btn.appendChild(span);
    if (opts?.hint) {
      const hintEl = document.createElement('span');
      hintEl.className = 'wl-ctx-hint';
      hintEl.textContent = opts.hint;
      btn.appendChild(hintEl);
    }
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      onClick();
    });
    return btn;
  }

  function makeMenuDivider(): HTMLDivElement {
    const div = document.createElement('div');
    div.className = 'wl-ctx-sep';
    return div;
  }

  function makeMenuSubhead(text: string): HTMLDivElement {
    const div = document.createElement('div');
    div.className = 'wl-ctx-subhead';
    div.textContent = text;
    return div;
  }

  function openSymbolContextMenu(
    symbol: string,
    point: { left: number; top: number; right?: number; bottom?: number },
  ): void {
    const active = getActiveList();
    const idx = active.items.findIndex((it) => it.type === 'symbol' && it.symbol === symbol);
    if (idx < 0) return;
    const item = active.items[idx] as WatchlistSymbolItem;
    const sections = getSections(active.items);
    const currentSecIdx = findEnclosingSectionIndex(active.items, idx);
    const currentSecId =
      currentSecIdx >= 0 ? (active.items[currentSecIdx] as WatchlistSectionItem).id : null;

    closePopovers(ui.contextMenu);
    ui.contextMenu.innerHTML = '';

    const flagBar = document.createElement('div');
    flagBar.className = 'wl-ctx-flags';
    const clearFlag = document.createElement('button');
    clearFlag.type = 'button';
    clearFlag.className = `wl-flag-swatch is-clear${!item.flag ? ' active' : ''}`;
    clearFlag.title = 'Clear Flag';
    clearFlag.innerHTML = '<span>∅</span>';
    clearFlag.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closePopovers();
      void setSymbolFlag(symbol, null);
    });
    flagBar.appendChild(clearFlag);

    for (const meta of WATCHLIST_FLAGS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `wl-flag-swatch${item.flag === meta.id ? ' active' : ''}`;
      btn.title = `${meta.name} Flag`;
      btn.style.color = meta.color;
      btn.appendChild(createFlagSvg(meta.color));
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closePopovers();
        void setSymbolFlag(symbol, item.flag === meta.id ? null : meta.id);
      });
      flagBar.appendChild(btn);
    }
    ui.contextMenu.appendChild(flagBar);
    ui.contextMenu.appendChild(makeMenuDivider());

    ui.contextMenu.appendChild(
      makeMenuButton(item.label ? `Edit Label ("${item.label}")` : 'Add Label...', () => {
        const row = rowDomMap.get(symbol)?.rowEl;
        const rect = row?.getBoundingClientRect();
        openFlagAndLabelPopover(
          symbol,
          rect
            ? { left: rect.left, top: rect.top, right: rect.left - 6, bottom: rect.top }
            : point,
          true,
        );
      }),
    );

    if (item.label) {
      ui.contextMenu.appendChild(
        makeMenuButton('Remove Label', () => {
          closePopovers();
          void setSymbolLabel(symbol, '');
        }),
      );
    }

    ui.contextMenu.appendChild(makeMenuDivider());

    ui.contextMenu.appendChild(
      makeMenuButton('Add Section Above', () => {
        closePopovers();
        void addSection('New Section', { insertIndex: idx, startEdit: true });
      }),
    );

    if (sections.length > 0) {
      ui.contextMenu.appendChild(makeMenuSubhead('Move to Section'));

      if (currentSecId !== null) {
        ui.contextMenu.appendChild(
          makeMenuButton('Top (Unsectioned)', () => {
            closePopovers();
            void moveSymbolToSectionId(idx, null);
          }),
        );
      }

      for (const sec of sections) {
        const isHere = sec.item.id === currentSecId;
        ui.contextMenu.appendChild(
          makeMenuButton(
            sec.item.title,
            () => {
              closePopovers();
              void moveSymbolToSectionId(idx, sec.item.id);
            },
            { active: isHere, disabled: isHere, hint: `${sec.count}` },
          ),
        );
      }
    }

    ui.contextMenu.appendChild(makeMenuDivider());

    ui.contextMenu.appendChild(
      makeMenuButton(
        'Move Up',
        () => {
          closePopovers();
          if (moveItemRaw(idx, idx - 1)) {
            renderWatchlist();
            void persistState();
          }
        },
        { disabled: idx === 0 },
      ),
    );
    ui.contextMenu.appendChild(
      makeMenuButton(
        'Move Down',
        () => {
          closePopovers();
          if (moveItemRaw(idx, idx + 2)) {
            renderWatchlist();
            void persistState();
          }
        },
        { disabled: idx === active.items.length - 1 },
      ),
    );
    ui.contextMenu.appendChild(
      makeMenuButton(
        'Move to Top',
        () => {
          closePopovers();
          if (moveItemRaw(idx, 0)) {
            renderWatchlist();
            void persistState();
          }
        },
        { disabled: idx === 0 },
      ),
    );
    ui.contextMenu.appendChild(
      makeMenuButton(
        'Move to Bottom',
        () => {
          closePopovers();
          if (moveItemRaw(idx, active.items.length)) {
            renderWatchlist();
            void persistState();
          }
        },
        { disabled: idx === active.items.length - 1 },
      ),
    );

    ui.contextMenu.appendChild(makeMenuDivider());
    ui.contextMenu.appendChild(
      makeMenuButton(
        `Remove ${symbol}`,
        () => {
          closePopovers();
          void removeSymbol(symbol);
        },
        { danger: true },
      ),
    );

    positionFloatingMenu(ui.contextMenu, point);
  }

  function openSectionContextMenu(
    secId: string,
    point: { left: number; top: number; right?: number; bottom?: number },
  ): void {
    const active = getActiveList();
    const idx = active.items.findIndex((it) => it.type === 'section' && it.id === secId);
    if (idx < 0) return;
    const sec = active.items[idx] as WatchlistSectionItem;
    const endIdx = findSectionEndIndex(active.items, idx);
    let symCount = 0;
    for (let i = idx + 1; i < endIdx; i += 1) {
      if (active.items[i].type === 'symbol') symCount += 1;
    }
    const sections = getSections(active.items);
    const secPos = sections.findIndex((s) => s.item.id === secId);

    closePopovers(ui.contextMenu);
    ui.contextMenu.innerHTML = '';

    ui.contextMenu.appendChild(
      makeMenuButton('Add Symbol to Section', () => {
        closePopovers();
        openAddBoxForSection(sec.id);
      }),
    );
    ui.contextMenu.appendChild(
      makeMenuButton('Rename Section', () => {
        closePopovers();
        editingSectionId = sec.id;
        renderWatchlist();
      }),
    );
    ui.contextMenu.appendChild(
      makeMenuButton(sec.collapsed ? 'Expand Section' : 'Collapse Section', () => {
        closePopovers();
        void toggleSectionCollapsed(sec.id);
      }),
    );

    ui.contextMenu.appendChild(makeMenuDivider());

    ui.contextMenu.appendChild(
      makeMenuButton('Add Section Above', () => {
        closePopovers();
        void addSection('New Section', { insertIndex: idx, startEdit: true });
      }),
    );
    ui.contextMenu.appendChild(
      makeMenuButton('Add Section Below', () => {
        closePopovers();
        void addSection('New Section', { insertIndex: endIdx, startEdit: true });
      }),
    );

    ui.contextMenu.appendChild(makeMenuDivider());

    ui.contextMenu.appendChild(
      makeMenuButton(
        'Move Section Up',
        () => {
          closePopovers();
          void moveSectionStep(idx, -1);
        },
        { disabled: secPos === 0 && idx === 0 },
      ),
    );
    ui.contextMenu.appendChild(
      makeMenuButton(
        'Move Section Down',
        () => {
          closePopovers();
          void moveSectionStep(idx, 1);
        },
        { disabled: secPos >= sections.length - 1 },
      ),
    );

    ui.contextMenu.appendChild(makeMenuDivider());

    ui.contextMenu.appendChild(
      makeMenuButton('Delete Section (Keep Symbols)', () => {
        closePopovers();
        void deleteSection(sec.id, false);
      }),
    );
    if (symCount > 0) {
      ui.contextMenu.appendChild(
        makeMenuButton(
          `Delete Section & ${symCount} Symbol${symCount === 1 ? '' : 's'}`,
          () => {
            closePopovers();
            void deleteSection(sec.id, true);
          },
          { danger: true },
        ),
      );
    }

    positionFloatingMenu(ui.contextMenu, point);
  }

  function renderColumnsMenuContents(): void {
    ui.columnsMenu.innerHTML = '';
    ui.columnsMenu.appendChild(makeMenuSubhead('MT5 Columns'));

    const enabledSet = new Set(enabledColumns);
    for (const col of WATCHLIST_COLUMNS) {
      const checked = enabledSet.has(col.key);
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `wl-opt-check-row${checked ? ' checked' : ''}`;
      row.setAttribute('role', 'menuitemcheckbox');
      row.setAttribute('aria-checked', String(checked));

      const box = document.createElement('span');
      box.className = 'wl-chk-box';
      box.textContent = checked ? '✓' : '';

      const lbl = document.createElement('span');
      lbl.textContent = col.menuLabel;

      const hdrTag = document.createElement('span');
      hdrTag.className = 'wl-ctx-hint';
      hdrTag.textContent = col.headerLabel;

      row.append(box, lbl, hdrTag);
      row.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (checked && enabledColumns.length <= 1) {
          showAppToast('Keep at least one column visible', 'neutral');
          return;
        }
        const nextSet = new Set(enabledColumns);
        if (checked) nextSet.delete(col.key);
        else nextSet.add(col.key);
        enabledColumns = WATCHLIST_COLUMNS.map((c) => c.key).filter((k) => nextSet.has(k));
        saveEnabledColumns(enabledColumns);
        renderColumnsMenuContents();
        renderWatchlist();
      });
      ui.columnsMenu.appendChild(row);
    }

    ui.columnsMenu.appendChild(makeMenuDivider());
    ui.columnsMenu.appendChild(
      makeMenuButton('Reset Default (Last, Chg %)', () => {
        enabledColumns = [...DEFAULT_COLUMNS];
        saveEnabledColumns(enabledColumns);
        renderColumnsMenuContents();
        renderWatchlist();
      }),
    );
  }

  function openColumnsMenu(): void {
    if (!ui.columnsMenu.classList.contains('hidden')) {
      closePopovers();
      return;
    }
    closePopovers(ui.columnsMenu);
    ui.colsBtn.setAttribute('aria-expanded', 'true');
    renderColumnsMenuContents();
    const rect = ui.colsBtn.getBoundingClientRect();
    positionFloatingMenu(
      ui.columnsMenu,
      { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom + 4 },
      true,
    );
  }

  // ---------------- Drag & Drop Rearranging ----------------
  function cleanupDragSession(ev?: PointerEvent): void {
    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', onDragEnd);
    window.removeEventListener('pointercancel', onDragCancel);
    if (!dragState) return;
    if (ev && ev.pointerId !== dragState.pointerId) return;

    const state = dragState;
    if (state.rafId !== null) cancelAnimationFrame(state.rafId);
    clearDropIndicators();
    state.ghostEl?.remove();
    state.dropLineEl?.remove();
    ui.list.classList.remove('is-dragging-list');
    document.body.classList.remove('wl-dragging-items');
    ui.list.querySelectorAll('.is-dragging').forEach((n) => n.classList.remove('is-dragging'));
    if (state.captured) {
      try {
        if (state.sourceEl.hasPointerCapture(state.pointerId)) {
          state.sourceEl.releasePointerCapture(state.pointerId);
        }
      } catch {
        // ignore release errors
      }
    }
    dragState = null;
  }

  function startPointerDrag(
    ev: PointerEvent,
    kind: 'symbol' | 'section',
    fromIndex: number,
    sourceEl: HTMLElement,
  ): void {
    if (ev.button !== 0) return;
    if (editingSectionId !== null) return;
    const target = ev.target as HTMLElement | null;
    if (!target || target.closest('button, input, textarea, [data-no-drag]')) return;

    if (dragState) {
      cleanupDragSession();
    }

    const active = getActiveList();
    if (fromIndex < 0 || fromIndex >= active.items.length) return;
    const item = active.items[fromIndex];
    const isCollapsed = kind === 'section' && item.type === 'section' ? Boolean(item.collapsed) : false;
    const blockEndIndex =
      kind === 'section' ? findSectionEndIndex(active.items, fromIndex) : fromIndex + 1;

    dragState = {
      kind,
      isCollapsed,
      pointerId: ev.pointerId,
      fromIndex,
      blockEndIndex,
      sourceEl,
      startX: ev.clientX,
      startY: ev.clientY,
      active: false,
      captured: false,
      ghostEl: null,
      dropLineEl: null,
      dropMode: null,
      targetInsertIndex: null,
      targetSectionEl: null,
      lastClientY: ev.clientY,
      rafId: null,
    };

    window.addEventListener('pointermove', onDragMove);
    window.addEventListener('pointerup', onDragEnd);
    window.addEventListener('pointercancel', onDragCancel);
  }

  function clearDropIndicators(): void {
    if (!dragState) return;
    if (dragState.targetSectionEl) {
      dragState.targetSectionEl.classList.remove('wl-drop-into');
      dragState.targetSectionEl = null;
    }
    if (dragState.dropLineEl) {
      dragState.dropLineEl.style.display = 'none';
    }
    dragState.dropMode = null;
    dragState.targetInsertIndex = null;
  }

  function updateDropTarget(clientY: number): void {
    if (!dragState || !dragState.active || !dragState.dropLineEl) return;
    const active = getActiveList();
    const items = active.items;
    const listRect = ui.list.getBoundingClientRect();
    const visibleEls = Array.from(ui.list.querySelectorAll<HTMLElement>('[data-wl-idx]'));

    clearDropIndicators();
    if (visibleEls.length === 0) return;

    const showLineAt = (viewportY: number) => {
      if (!dragState?.dropLineEl) return;
      const relY = viewportY - listRect.top + ui.list.scrollTop;
      dragState.dropLineEl.style.display = 'block';
      dragState.dropLineEl.style.top = `${Math.round(relY)}px`;
    };

    // Symbols AND expanded section headers can be placed freely between any symbols/sections
    if (dragState.kind === 'symbol' || !dragState.isCollapsed) {
      const fromIdx = dragState.fromIndex;
      for (let i = 0; i < visibleEls.length; i += 1) {
        const el = visibleEls[i];
        const rect = el.getBoundingClientRect();
        const elIdx = Number(el.dataset.wlIdx);
        const elKind = el.dataset.wlKind;
        const isCollapsed = el.dataset.wlCollapsed === 'true';

        if (clientY <= rect.bottom || i === visibleEls.length - 1) {
          if (elKind === 'section' && isCollapsed) {
            if (dragState.kind === 'symbol') {
              const topZone = rect.top + rect.height * 0.24;
              const bottomZone = rect.bottom - rect.height * 0.24;
              if (clientY >= topZone && clientY <= bottomZone) {
                dragState.dropMode = 'into-section';
                dragState.targetInsertIndex = findSectionEndIndex(items, elIdx);
                dragState.targetSectionEl = el;
                el.classList.add('wl-drop-into');
                return;
              }
              if (clientY < topZone) {
                dragState.dropMode = 'before';
                dragState.targetInsertIndex = elIdx;
                showLineAt(rect.top);
                return;
              }
              dragState.dropMode = 'before';
              dragState.targetInsertIndex = findSectionEndIndex(items, elIdx);
              showLineAt(rect.bottom);
              return;
            }
            // Expanded section header dragged past another collapsed section -> snap before or after it
            const mid = rect.top + rect.height / 2;
            if (clientY < mid) {
              dragState.dropMode = 'before';
              dragState.targetInsertIndex = elIdx;
              showLineAt(rect.top);
            } else {
              dragState.dropMode = 'before';
              dragState.targetInsertIndex = findSectionEndIndex(items, elIdx);
              showLineAt(rect.bottom);
            }
            return;
          }

          // Directional snapping avoids a 50% no-op dead-zone when dragging by 1 row
          let splitRatio = 0.5;
          if (elIdx < fromIdx) splitRatio = 0.78;
          else if (elIdx > fromIdx) splitRatio = 0.22;

          const splitY = rect.top + rect.height * splitRatio;
          if (clientY < splitY) {
            dragState.dropMode = 'before';
            dragState.targetInsertIndex = elIdx;
            showLineAt(rect.top);
          } else {
            dragState.dropMode = 'before';
            dragState.targetInsertIndex = elIdx + 1;
            showLineAt(rect.bottom);
          }
          return;
        }
      }
      return;
    }

    // Collapsed section header moves its entire hidden block cleanly between boundaries
    const candidates: Array<{ insertIdx: number; y: number }> = [];
    const seenSlots = new Set<number>();
    const addCandidate = (insertIdx: number, y: number) => {
      if (insertIdx > dragState!.fromIndex && insertIdx < dragState!.blockEndIndex) return;
      if (seenSlots.has(insertIdx)) return;
      seenSlots.add(insertIdx);
      candidates.push({ insertIdx, y });
    };

    addCandidate(0, visibleEls[0].getBoundingClientRect().top);
    for (const el of visibleEls) {
      const idx = Number(el.dataset.wlIdx);
      const rect = el.getBoundingClientRect();
      if (el.dataset.wlKind === 'section') {
        addCandidate(idx, rect.top);
      } else {
        addCandidate(idx, rect.top);
      }
    }
    addCandidate(items.length, visibleEls[visibleEls.length - 1].getBoundingClientRect().bottom);

    let best: { insertIdx: number; y: number } | null = null;
    let bestDist = Infinity;
    for (const c of candidates) {
      const dist = Math.abs(clientY - c.y);
      if (dist < bestDist) {
        bestDist = dist;
        best = c;
      }
    }

    if (best) {
      dragState.dropMode = 'before';
      dragState.targetInsertIndex = best.insertIdx;
      showLineAt(best.y);
    }
  }

  function runDragAutoScroll(): void {
    if (!dragState || !dragState.active) return;
    const listRect = ui.list.getBoundingClientRect();
    const y = dragState.lastClientY;
    const edge = 30;
    let delta = 0;
    if (y < listRect.top + edge) {
      delta = -Math.max(2, Math.round(((listRect.top + edge - y) / edge) * 9));
    } else if (y > listRect.bottom - edge) {
      delta = Math.max(2, Math.round(((y - (listRect.bottom - edge)) / edge) * 9));
    }
    if (delta !== 0) {
      ui.list.scrollTop += delta;
      updateDropTarget(y);
    }
    dragState.rafId = requestAnimationFrame(runDragAutoScroll);
  }

  function onDragMove(ev: PointerEvent): void {
    if (!dragState || ev.pointerId !== dragState.pointerId) return;
    const dx = ev.clientX - dragState.startX;
    const dy = ev.clientY - dragState.startY;
    dragState.lastClientY = ev.clientY;

    if (!dragState.active) {
      if (Math.hypot(dx, dy) < 5) return;

      const active = getActiveList();
      const item = active.items[dragState.fromIndex];
      if (!item) {
        cleanupDragSession();
        return;
      }

      dragState.active = true;
      closePopovers();
      dragState.sourceEl.classList.remove('is-pressed');
      dragState.sourceEl.classList.add('is-dragging');
      ui.list.classList.add('is-dragging-list');
      document.body.classList.add('wl-dragging-items');

      try {
        dragState.sourceEl.setPointerCapture(dragState.pointerId);
        dragState.captured = true;
      } catch {
        dragState.captured = false;
      }

      if (dragState.kind === 'section' && dragState.isCollapsed) {
        ui.list.querySelectorAll<HTMLElement>('[data-wl-idx]').forEach((node) => {
          const nIdx = Number(node.dataset.wlIdx);
          if (nIdx >= dragState!.fromIndex && nIdx < dragState!.blockEndIndex) {
            node.classList.add('is-dragging');
          }
        });
      }

      const ghost = document.createElement('div');
      ghost.className = 'wl-drag-ghost';
      if (item.type === 'section') {
        ghost.textContent = `Section · ${item.title}`;
      } else {
        if (item.flag) {
          const meta = FLAG_COLOR_MAP.get(item.flag);
          if (meta) {
            const dot = document.createElement('span');
            dot.className = 'wl-drag-ghost-dot';
            dot.style.background = meta.color;
            ghost.appendChild(dot);
          }
        }
        const txt = document.createElement('span');
        txt.textContent = item.symbol;
        ghost.appendChild(txt);
      }
      document.body.appendChild(ghost);
      dragState.ghostEl = ghost;

      const dropLine = document.createElement('div');
      dropLine.className = 'wl-drop-line';
      ui.list.appendChild(dropLine);
      dragState.dropLineEl = dropLine;

      dragState.rafId = requestAnimationFrame(runDragAutoScroll);
    }

    ev.preventDefault();
    if (dragState.ghostEl) {
      dragState.ghostEl.style.left = `${Math.round(ev.clientX + 12)}px`;
      dragState.ghostEl.style.top = `${Math.round(ev.clientY - 14)}px`;
    }
    updateDropTarget(ev.clientY);
  }

  function onDragCancel(ev: PointerEvent): void {
    if (!dragState || ev.pointerId !== dragState.pointerId) return;
    const wasActive = dragState.active;
    cleanupDragSession(ev);
    if (wasActive) {
      renderWatchlist();
    }
  }

  function onDragEnd(ev: PointerEvent): void {
    if (!dragState || ev.pointerId !== dragState.pointerId) return;
    const wasActive = dragState.active;
    const kind = dragState.kind;
    const isCollapsed = dragState.isCollapsed;
    const fromIndex = dragState.fromIndex;
    const targetInsertIndex = dragState.targetInsertIndex;

    cleanupDragSession(ev);

    let changed = false;
    if (wasActive && targetInsertIndex !== null) {
      if (kind === 'symbol' || !isCollapsed) {
        changed = moveItemRaw(fromIndex, targetInsertIndex);
      } else {
        changed = moveSectionBlockRaw(fromIndex, targetInsertIndex);
      }
    }

    if (wasActive) {
      suppressTrailingClick();
      renderWatchlist();
      if (changed) {
        void persistState();
      }
    }
  }

  // ---------------- DOM Rendering & In-Place Ticks ----------------
  function getActiveColumnDefs(): ColumnDef[] {
    const defs: ColumnDef[] = [];
    for (const k of enabledColumns) {
      const def = COLUMN_DEF_MAP.get(k);
      if (def) defs.push(def);
    }
    return defs.length > 0 ? defs : [COLUMN_DEF_MAP.get('last')!];
  }

  function computeLayoutWidths(defs: ColumnDef[]): {
    colTemplate: string;
    rowTemplate: string;
    minTotalWidthPx: number;
  } {
    const colWidths = defs.map((d) => `${d.width}px`).join(' ');
    const sumCols = defs.reduce((acc, d) => acc + d.width, 0);
    const gaps = defs.length * 6;
    // Symbol column min 84px + flag 16px + padding 16px + gaps + numeric columns
    const minTotalWidthPx = 116 + gaps + sumCols;
    return {
      colTemplate: `1fr ${colWidths}`,
      rowTemplate: `16px 1fr ${colWidths}`,
      minTotalWidthPx,
    };
  }

  function renderColumnsHeader(): void {
    const defs = getActiveColumnDefs();
    const { colTemplate, minTotalWidthPx } = computeLayoutWidths(defs);
    const sig = `${colTemplate}|${minTotalWidthPx}`;
    if (sig === lastColumnsHeaderSig) return;
    lastColumnsHeaderSig = sig;
    ui.colsRow.style.gridTemplateColumns = colTemplate;
    ui.colsRow.style.minWidth = `${minTotalWidthPx}px`;
    ui.list.style.minWidth = `${minTotalWidthPx}px`;
    ui.colsRow.innerHTML = '';

    const symSpan = document.createElement('span');
    symSpan.textContent = 'Symbol';
    ui.colsRow.appendChild(symSpan);

    for (const def of defs) {
      const span = document.createElement('span');
      span.className = 'num';
      span.textContent = def.headerLabel;
      ui.colsRow.appendChild(span);
    }
  }

  function setCellState(cell: HTMLSpanElement, className: string, text: string): void {
    if (cell.className !== className) cell.className = className;
    if (cell.textContent !== text) cell.textContent = text;
  }

  function renderCellContent(
    cell: HTMLSpanElement,
    key: WatchlistColumnKey,
    tick: WatchlistTick | undefined,
  ): void {
    const digits = tick?.digits ?? 5;
    switch (key) {
      case 'last':
        setCellState(cell, 'wl-num-cell wl-price', tick ? formatPrice(tick.price, digits) : '--');
        return;
      case 'bid':
        setCellState(cell, 'wl-num-cell wl-price', tick ? formatPrice(tick.bid ?? tick.price, digits) : '--');
        return;
      case 'ask':
        setCellState(cell, 'wl-num-cell wl-price', tick ? formatPrice(tick.ask, digits) : '--');
        return;
      case 'spread':
        setCellState(
          cell,
          'wl-num-cell wl-muted-num',
          typeof tick?.spread === 'number' && Number.isFinite(tick.spread)
            ? String(tick.spread)
            : '--',
        );
        return;
      case 'high':
        setCellState(cell, 'wl-num-cell wl-price', tick ? formatPrice(tick.high, digits) : '--');
        return;
      case 'low':
        setCellState(cell, 'wl-num-cell wl-price', tick ? formatPrice(tick.low, digits) : '--');
        return;
      case 'open':
        setCellState(cell, 'wl-num-cell wl-price', tick ? formatPrice(tick.open, digits) : '--');
        return;
      case 'prevClose':
        setCellState(cell, 'wl-num-cell wl-price', tick ? formatPrice(tick.prev_close, digits) : '--');
        return;
      case 'change': {
        const chg = formatSignedChange(deriveTickChange(tick), digits);
        setCellState(cell, `wl-num-cell wl-chg ${chg.cls}`, chg.text);
        return;
      }
      case 'changePct': {
        const pct = formatChangePct(tick?.change_pct);
        setCellState(cell, `wl-num-cell wl-chg ${pct.cls}`, pct.text);
        return;
      }
      case 'volume':
        setCellState(cell, 'wl-num-cell wl-muted-num', formatVolumeCompact(tick?.volume));
        return;
      case 'time': {
        const ms = tick?.time_ms;
        setCellState(
          cell,
          'wl-num-cell wl-muted-num',
          typeof ms === 'number' && Number.isFinite(ms) && ms > 0
            ? (deps.formatTime ? deps.formatTime(ms) : defaultTimeFmt(ms))
            : '--',
        );
        return;
      }
      case 'swapLong':
        setCellState(cell, 'wl-num-cell wl-muted-num', formatSwapValue(tick?.swap_long));
        return;
      case 'swapShort':
        setCellState(cell, 'wl-num-cell wl-muted-num', formatSwapValue(tick?.swap_short));
        return;
    }
  }

  function renderSectionHeader(
    sec: WatchlistSectionItem,
    secIdx: number,
  ): HTMLDivElement {
    const row = document.createElement('div');
    row.className = `wl-section${sec.collapsed ? ' is-collapsed' : ''}`;
    row.dataset.wlIdx = String(secIdx);
    row.dataset.wlKind = 'section';
    row.dataset.wlSecId = sec.id;
    row.dataset.wlCollapsed = String(Boolean(sec.collapsed));

    const left = document.createElement('div');
    left.className = 'wl-sec-left';

    const chev = document.createElement('span');
    chev.className = 'wl-sec-chev';
    chev.appendChild(createChevronSvg());
    left.appendChild(chev);

    if (editingSectionId === sec.id) {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'wl-sec-input';
      input.maxLength = 60;
      input.value = sec.title;
      input.dataset.noDrag = 'true';
      let finished = false;
      const commit = (save: boolean) => {
        if (finished) return;
        finished = true;
        if (save) {
          void renameSection(sec.id, input.value);
        } else {
          editingSectionId = null;
          renderWatchlist();
        }
      };
      input.addEventListener('keydown', (ev) => {
        ev.stopPropagation();
        if (ev.key === 'Enter') {
          ev.preventDefault();
          commit(true);
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          commit(false);
        }
      });
      input.addEventListener('blur', () => commit(true));
      input.addEventListener('click', (ev) => ev.stopPropagation());
      left.appendChild(input);
      requestAnimationFrame(() => {
        input.focus();
        input.select();
      });
    } else {
      const title = document.createElement('span');
      title.className = 'wl-sec-title';
      title.textContent = sec.title;
      title.title = `${sec.title} (Double-click to rename)`;
      left.addEventListener('dblclick', (ev) => {
        ev.stopPropagation();
        editingSectionId = sec.id;
        renderWatchlist();
      });
      left.appendChild(title);
    }

    const right = document.createElement('div');
    right.className = 'wl-sec-right';

    const actions = document.createElement('div');
    actions.className = 'wl-sec-actions';

    const addHereBtn = document.createElement('button');
    addHereBtn.type = 'button';
    addHereBtn.className = 'wl-sec-act-btn';
    addHereBtn.title = `Add Symbol to ${sec.title}`;
    addHereBtn.textContent = '+';
    addHereBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      openAddBoxForSection(sec.id);
    });

    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'wl-sec-act-btn';
    moreBtn.title = 'Section Options';
    moreBtn.appendChild(createMoreDotsSvg());
    moreBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const rect = moreBtn.getBoundingClientRect();
      openSectionContextMenu(sec.id, {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom + 4,
      });
    });

    actions.append(addHereBtn, moreBtn);
    right.appendChild(actions);

    row.append(left, right);

    row.addEventListener('click', () => {
      if (editingSectionId === sec.id) return;
      void toggleSectionCollapsed(sec.id);
    });

    row.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openSectionContextMenu(sec.id, { left: ev.clientX, top: ev.clientY });
    });

    row.draggable = false;
    row.addEventListener('dragstart', (ev) => ev.preventDefault());
    row.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0 || editingSectionId !== null) return;
      const t = ev.target as HTMLElement | null;
      if (!t || t.closest('button, input, textarea, [data-no-drag]')) return;
      ev.preventDefault();
    });
    row.addEventListener('pointerdown', (ev) => {
      startPointerDrag(ev, 'section', secIdx, row);
    });

    return row;
  }

  function renderSymbolRow(
    item: WatchlistSymbolItem,
    itemIdx: number,
  ): HTMLDivElement {
    const tick = tickMap.get(item.symbol);
    const flagMeta = item.flag ? FLAG_COLOR_MAP.get(item.flag) : undefined;
    const defs = getActiveColumnDefs();
    const { rowTemplate } = computeLayoutWidths(defs);

    const row = document.createElement('div');
    row.className = `wl-row${item.symbol === activeSymbol ? ' active' : ''}${item.label ? ' has-label' : ''}`;
    row.style.gridTemplateColumns = rowTemplate;
    row.dataset.wlIdx = String(itemIdx);
    row.dataset.wlKind = 'symbol';
    row.dataset.wlSymbol = item.symbol;

    const flagBtn = document.createElement('button');
    flagBtn.type = 'button';
    flagBtn.className = `wl-flag-btn${flagMeta ? ' is-flagged' : ''}`;
    flagBtn.title = flagMeta ? `${flagMeta.name} Flag (Click to edit label)` : 'Add Flag / Label';
    if (flagMeta) {
      flagBtn.style.color = flagMeta.color;
    }
    flagBtn.appendChild(createFlagSvg(flagMeta?.color ?? null));
    flagBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const rect = flagBtn.getBoundingClientRect();
      openFlagAndLabelPopover(item.symbol, {
        left: rect.left,
        top: rect.top,
        right: rect.left - 6,
        bottom: rect.bottom + 4,
      });
    });

    const symCell = document.createElement('div');
    symCell.className = 'wl-sym-cell';

    const symEl = document.createElement('span');
    symEl.className = 'wl-sym';
    symEl.textContent = item.symbol;
    symCell.appendChild(symEl);

    if (item.label) {
      const labelPill = document.createElement('span');
      labelPill.className = `wl-label-pill${item.flag ? ` flag-${item.flag}` : ''}`;
      labelPill.textContent = item.label;
      labelPill.title = `${item.label} (Click to edit label)`;
      labelPill.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const rect = labelPill.getBoundingClientRect();
        openFlagAndLabelPopover(
          item.symbol,
          { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom + 4 },
          true,
        );
      });
      symCell.appendChild(labelPill);
    }

    row.append(flagBtn, symCell);

    const cells = new Map<WatchlistColumnKey, HTMLSpanElement>();
    for (const def of defs) {
      const cell = document.createElement('span');
      renderCellContent(cell, def.key, tick);
      cells.set(def.key, cell);
      row.appendChild(cell);
    }

    const hoverActions = document.createElement('div');
    hoverActions.className = 'wl-row-actions';

    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'wl-row-act-btn';
    moreBtn.title = `Options for ${item.symbol}`;
    moreBtn.appendChild(createMoreDotsSvg());
    moreBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const rect = moreBtn.getBoundingClientRect();
      openSymbolContextMenu(item.symbol, {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom + 4,
      });
    });

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'wl-remove';
    removeBtn.title = `Remove ${item.symbol}`;
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      void removeSymbol(item.symbol);
    });

    hoverActions.append(moreBtn, removeBtn);
    row.appendChild(hoverActions);

    row.addEventListener('click', () => {
      void deps.onSelectSymbol(item.symbol);
    });

    row.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openSymbolContextMenu(item.symbol, { left: ev.clientX, top: ev.clientY });
    });

    row.draggable = false;
    row.addEventListener('dragstart', (ev) => ev.preventDefault());
    row.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0 || editingSectionId !== null) return;
      const t = ev.target as HTMLElement | null;
      if (!t || t.closest('button, input, textarea, [data-no-drag]')) return;
      ev.preventDefault();
    });
    row.addEventListener('pointerdown', (ev) => {
      startPointerDrag(ev, 'symbol', itemIdx, row);
    });

    rowDomMap.set(item.symbol, { rowEl: row, cells, lastTick: tick });
    return row;
  }

  function renderWatchlist(): void {
    if (dragState?.active) return;

    renderColumnsHeader();
    const active = getActiveList();
    const items = active.items;
    const prevScroll = ui.list.scrollTop;

    ui.list.innerHTML = '';
    rowDomMap.clear();

    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'wl-empty';
      empty.innerHTML = `<div class="wl-empty-title">Watchlist is empty</div>
        <div class="wl-empty-sub">Add MT5 symbols or organize pairs into sections &amp; labels.</div>`;
      const btns = document.createElement('div');
      btns.className = 'wl-empty-actions';
      const addSymBtn = document.createElement('button');
      addSymBtn.type = 'button';
      addSymBtn.className = 'sm-btn';
      addSymBtn.textContent = '+ Add Symbol';
      addSymBtn.addEventListener('click', () => openAddBoxForSection(null));
      const addSecBtn = document.createElement('button');
      addSecBtn.type = 'button';
      addSecBtn.className = 'sm-btn';
      addSecBtn.textContent = '+ Add Section';
      addSecBtn.addEventListener('click', () => void addSection('New Section', { startEdit: true }));
      btns.append(addSymBtn, addSecBtn);
      empty.appendChild(btns);
      ui.list.appendChild(empty);
      return;
    }

    // Group items into chunks: optional leading unsectioned chunk + sections
    interface Chunk {
      section: { item: WatchlistSectionItem; index: number } | null;
      symbols: Array<{ item: WatchlistSymbolItem; index: number }>;
    }
    const chunks: Chunk[] = [];
    let currentChunk: Chunk = { section: null, symbols: [] };

    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      if (it.type === 'section') {
        if (currentChunk.section !== null || currentChunk.symbols.length > 0) {
          chunks.push(currentChunk);
        }
        currentChunk = { section: { item: it, index: i }, symbols: [] };
      } else {
        currentChunk.symbols.push({ item: it, index: i });
      }
    }
    if (currentChunk.section !== null || currentChunk.symbols.length > 0) {
      chunks.push(currentChunk);
    }

    for (const chunk of chunks) {
      if (chunk.section) {
        ui.list.appendChild(
          renderSectionHeader(chunk.section.item, chunk.section.index),
        );
        if (chunk.section.item.collapsed) continue;
      }
      for (const entry of chunk.symbols) {
        ui.list.appendChild(renderSymbolRow(entry.item, entry.index));
      }
    }

    ui.list.scrollTop = prevScroll;
  }

  function updatePricesInPlace(): void {
    for (const [sym, refs] of rowDomMap.entries()) {
      const tick = tickMap.get(sym);
      if (watchlistTickVisualEqual(refs.lastTick, tick)) {
        const timeCell = refs.cells.get('time');
        if (timeCell && tick) {
          renderCellContent(timeCell, 'time', tick);
        }
        continue;
      }
      refs.lastTick = tick;
      for (const [colKey, cellEl] of refs.cells.entries()) {
        renderCellContent(cellEl, colKey, tick);
      }
    }
  }

  // ---------------- Event Bindings ----------------
  ui.addBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    closePopovers();
    const willShow = ui.addBox.classList.contains('hidden');
    if (willShow) {
      openAddBoxForSection(null);
    } else {
      ui.addBox.classList.add('hidden');
      targetSectionId = null;
      syncTargetSectionBadge();
    }
  });

  ui.addTargetClear.addEventListener('click', () => {
    targetSectionId = null;
    syncTargetSectionBadge();
  });

  ui.addSectionBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    closePopovers();
    flashButtonConfirm(ui.addSectionBtn, 500);
    void addSection('New Section', { startEdit: true });
  });

  ui.colsBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openColumnsMenu();
  });

  ui.list.addEventListener('contextmenu', (ev) => {
    if (ev.target !== ui.list) return;
    ev.preventDefault();
    closePopovers(ui.contextMenu);
    ui.contextMenu.innerHTML = '';
    ui.contextMenu.appendChild(
      makeMenuButton('Add Symbol', () => {
        closePopovers();
        openAddBoxForSection(null);
      }),
    );
    ui.contextMenu.appendChild(
      makeMenuButton('Add Section', () => {
        closePopovers();
        void addSection('New Section', { startEdit: true });
      }),
    );
    const hasSections = getActiveList().items.some((it) => it.type === 'section');
    if (hasSections) {
      ui.contextMenu.appendChild(makeMenuDivider());
      ui.contextMenu.appendChild(
        makeMenuButton('Expand All Sections', () => {
          closePopovers();
          void setAllSectionsCollapsed(false);
        }),
      );
      ui.contextMenu.appendChild(
        makeMenuButton('Collapse All Sections', () => {
          closePopovers();
          void setAllSectionsCollapsed(true);
        }),
      );
    }
    positionFloatingMenu(ui.contextMenu, { left: ev.clientX, top: ev.clientY });
  });

  ui.searchInput.addEventListener('input', () => {
    if (searchTimer !== null) clearTimeout(searchTimer);
    const q = ui.searchInput.value.trim();
    searchTimer = window.setTimeout(async () => {
      if (!q) {
        lastSearchSymbols = [];
        ui.searchResults.innerHTML = '';
        return;
      }
      try {
        const res = await api.getSymbols(q);
        lastSearchSymbols = res.symbols.slice(0, 12);
        const existingSet = new Set(getActiveSymbols());
        ui.searchResults.innerHTML = '';
        if (lastSearchSymbols.length === 0) {
          const none = document.createElement('div');
          none.className = 'wl-search-empty';
          none.textContent = 'No matching symbols found';
          ui.searchResults.appendChild(none);
          return;
        }
        for (const s of lastSearchSymbols) {
          const alreadyIn = existingSet.has(s.name);
          const item = document.createElement('div');
          item.className = `wl-search-item${alreadyIn ? ' is-added' : ''}`;
          const nameSpan = document.createElement('span');
          nameSpan.textContent = s.name;
          const addSpan = document.createElement('span');
          addSpan.className = 'wl-search-status';
          addSpan.textContent = alreadyIn ? '✓ Added' : '+ Add';
          item.append(nameSpan, addSpan);
          item.addEventListener('click', async () => {
            await addSymbol(s.name, { sectionId: targetSectionId ?? undefined });
            ui.addBox.classList.add('hidden');
            targetSectionId = null;
            syncTargetSectionBadge();
          });
          ui.searchResults.appendChild(item);
        }
      } catch {
        lastSearchSymbols = [];
        ui.searchResults.innerHTML = '';
      }
    }, 180);
  });

  ui.searchInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.stopPropagation();
      ui.addBox.classList.add('hidden');
      targetSectionId = null;
      syncTargetSectionBadge();
      return;
    }
    if (ev.key === 'Enter' && lastSearchSymbols.length > 0) {
      ev.preventDefault();
      const top = lastSearchSymbols[0];
      void addSymbol(top.name, { sectionId: targetSectionId ?? undefined });
      ui.addBox.classList.add('hidden');
      targetSectionId = null;
      syncTargetSectionBadge();
    }
  });

  document.addEventListener('pointerdown', (ev) => {
    const target = ev.target as Node | null;
    if (!target) return;
    const insideMenu =
      ui.columnsMenu.contains(target) ||
      ui.flagPopover.contains(target) ||
      ui.contextMenu.contains(target) ||
      ui.colsBtn.contains(target);
    if (!insideMenu) {
      closePopovers();
    }
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    const hasOpenPopover =
      !ui.columnsMenu.classList.contains('hidden') ||
      !ui.flagPopover.classList.contains('hidden') ||
      !ui.contextMenu.classList.contains('hidden');
    if (hasOpenPopover) {
      closePopovers();
    }
  });

  window.addEventListener('blur', () => closePopovers());
  ui.list.addEventListener('scroll', () => {
    if (
      !ui.flagPopover.classList.contains('hidden') ||
      !ui.contextMenu.classList.contains('hidden')
    ) {
      closePopovers();
    }
  });

  const initialMirror = loadMirrorState();
  if (initialMirror) {
    activeListId = initialMirror.active_id;
    lists = initialMirror.lists;
    flagNames = initialMirror.flag_names ?? {};
    ensureValidLists();
  }
  renderWatchlist();

  return {
    loadFromServer: async () => {
      try {
        const res = await api.getWatchlist();
        syncFromServerResponse(res);
      } catch {
        renderWatchlist();
      }
    },
    setOpen: (open: boolean) => {
      isOpen = open;
      if (open && dirtyTicks) {
        dirtyTicks = false;
        if (rowDomMap.size === 0 && getActiveSymbols().length > 0) {
          renderWatchlist();
        } else {
          updatePricesInPlace();
        }
      }
    },
    onTicks: (items: WatchlistTick[]) => {
      for (const item of items) {
        tickMap.set(item.symbol, item);
      }
      if (!isOpen) {
        dirtyTicks = true;
        return;
      }
      dirtyTicks = false;
      if (rowDomMap.size === 0 && getActiveSymbols().length > 0) {
        renderWatchlist();
      } else {
        updatePricesInPlace();
      }
    },
    clearTicks: () => {
      tickMap.clear();
      updatePricesInPlace();
    },
    setActiveSymbol: (symbol: string) => {
      activeSymbol = symbol;
      for (const [sym, refs] of rowDomMap.entries()) {
        refs.rowEl.classList.toggle('active', sym === activeSymbol);
      }
    },
    getSymbols: () => getActiveSymbols(),
    getStructuredSummary: () => {
      const active = getActiveList();
      return {
        active_list_id: active.id,
        active_list_name: active.name,
        lists: lists.map((l) => ({
          id: l.id,
          name: l.name,
          count: l.items.filter((i) => i.type === 'symbol').length,
        })),
        items: active.items.map((it) => ({ ...it })),
        symbols: getActiveSymbols(),
      };
    },
    addSymbol: (symbol, opts) => addSymbol(symbol, opts),
    removeSymbol,
    addSection: (title, opts) => addSection(title, opts),
    setSymbolFlag,
    setSymbolLabel,
    moveSymbol,
    closePopovers: () => closePopovers(),
  };
}
