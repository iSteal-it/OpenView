import { showAppToast } from './buttonFeedback';

export type TimeframeUnit = 's' | 'm' | 'h' | 'D' | 'W' | 'M';

export type TimeframeGroup =
  | 'Custom'
  | 'Seconds'
  | 'Minutes'
  | 'Hours'
  | 'Daily / Weekly / Monthly';

export interface TimeframeInfo {
  id: string;
  mt5Code: string | null;
  unit: TimeframeUnit;
  count: number;
  ms: number;
  group: TimeframeGroup;
  label: string;
  isNative: boolean;
  sourceNote: string;
}

export const MT5_STANDARD_TIMEFRAMES: readonly TimeframeInfo[] = [
  // Minutes (11)
  { id: '1m', mt5Code: 'M1', unit: 'm', count: 1, ms: 60_000, group: 'Minutes', label: '1 minute', isNative: true, sourceNote: 'Native MT5 M1' },
  { id: '2m', mt5Code: 'M2', unit: 'm', count: 2, ms: 120_000, group: 'Minutes', label: '2 minutes', isNative: true, sourceNote: 'Native MT5 M2' },
  { id: '3m', mt5Code: 'M3', unit: 'm', count: 3, ms: 180_000, group: 'Minutes', label: '3 minutes', isNative: true, sourceNote: 'Native MT5 M3' },
  { id: '4m', mt5Code: 'M4', unit: 'm', count: 4, ms: 240_000, group: 'Minutes', label: '4 minutes', isNative: true, sourceNote: 'Native MT5 M4' },
  { id: '5m', mt5Code: 'M5', unit: 'm', count: 5, ms: 300_000, group: 'Minutes', label: '5 minutes', isNative: true, sourceNote: 'Native MT5 M5' },
  { id: '6m', mt5Code: 'M6', unit: 'm', count: 6, ms: 360_000, group: 'Minutes', label: '6 minutes', isNative: true, sourceNote: 'Native MT5 M6' },
  { id: '10m', mt5Code: 'M10', unit: 'm', count: 10, ms: 600_000, group: 'Minutes', label: '10 minutes', isNative: true, sourceNote: 'Native MT5 M10' },
  { id: '12m', mt5Code: 'M12', unit: 'm', count: 12, ms: 720_000, group: 'Minutes', label: '12 minutes', isNative: true, sourceNote: 'Native MT5 M12' },
  { id: '15m', mt5Code: 'M15', unit: 'm', count: 15, ms: 900_000, group: 'Minutes', label: '15 minutes', isNative: true, sourceNote: 'Native MT5 M15' },
  { id: '20m', mt5Code: 'M20', unit: 'm', count: 20, ms: 1_200_000, group: 'Minutes', label: '20 minutes', isNative: true, sourceNote: 'Native MT5 M20' },
  { id: '30m', mt5Code: 'M30', unit: 'm', count: 30, ms: 1_800_000, group: 'Minutes', label: '30 minutes', isNative: true, sourceNote: 'Native MT5 M30' },
  // Hours (7)
  { id: '1h', mt5Code: 'H1', unit: 'h', count: 1, ms: 3_600_000, group: 'Hours', label: '1 hour', isNative: true, sourceNote: 'Native MT5 H1' },
  { id: '2h', mt5Code: 'H2', unit: 'h', count: 2, ms: 7_200_000, group: 'Hours', label: '2 hours', isNative: true, sourceNote: 'Native MT5 H2' },
  { id: '3h', mt5Code: 'H3', unit: 'h', count: 3, ms: 10_800_000, group: 'Hours', label: '3 hours', isNative: true, sourceNote: 'Native MT5 H3' },
  { id: '4h', mt5Code: 'H4', unit: 'h', count: 4, ms: 14_400_000, group: 'Hours', label: '4 hours', isNative: true, sourceNote: 'Native MT5 H4' },
  { id: '6h', mt5Code: 'H6', unit: 'h', count: 6, ms: 21_600_000, group: 'Hours', label: '6 hours', isNative: true, sourceNote: 'Native MT5 H6' },
  { id: '8h', mt5Code: 'H8', unit: 'h', count: 8, ms: 28_800_000, group: 'Hours', label: '8 hours', isNative: true, sourceNote: 'Native MT5 H8' },
  { id: '12h', mt5Code: 'H12', unit: 'h', count: 12, ms: 43_200_000, group: 'Hours', label: '12 hours', isNative: true, sourceNote: 'Native MT5 H12' },
  // Days / Weeks / Months (3)
  { id: '1D', mt5Code: 'D1', unit: 'D', count: 1, ms: 86_400_000, group: 'Daily / Weekly / Monthly', label: 'Daily', isNative: true, sourceNote: 'Native MT5 D1' },
  { id: '1W', mt5Code: 'W1', unit: 'W', count: 1, ms: 604_800_000, group: 'Daily / Weekly / Monthly', label: 'Weekly', isNative: true, sourceNote: 'Native MT5 W1' },
  { id: '1M', mt5Code: 'MN1', unit: 'M', count: 1, ms: 2_592_000_000, group: 'Daily / Weekly / Monthly', label: 'Monthly', isNative: true, sourceNote: 'Native MT5 MN1' },
];

export const DEFAULT_TOOLBAR_TIMEFRAMES: readonly string[] = [
  '1m',
  '5m',
  '15m',
  '30m',
  '1h',
  '4h',
  '1D',
  '1W',
  '1M',
];

const NATIVE_BY_ID = new Map<string, TimeframeInfo>(
  MT5_STANDARD_TIMEFRAMES.map((item) => [item.id, item]),
);

const NATIVE_MINUTE_BASES: ReadonlyArray<{ id: string; mins: number }> = [
  { id: '12h', mins: 720 },
  { id: '8h', mins: 480 },
  { id: '6h', mins: 360 },
  { id: '4h', mins: 240 },
  { id: '3h', mins: 180 },
  { id: '2h', mins: 120 },
  { id: '1h', mins: 60 },
  { id: '30m', mins: 30 },
  { id: '20m', mins: 20 },
  { id: '15m', mins: 15 },
  { id: '12m', mins: 12 },
  { id: '10m', mins: 10 },
  { id: '6m', mins: 6 },
  { id: '5m', mins: 5 },
  { id: '4m', mins: 4 },
  { id: '3m', mins: 3 },
  { id: '2m', mins: 2 },
  { id: '1m', mins: 1 },
];

const NATIVE_HOUR_COUNTS = new Set([1, 2, 3, 4, 6, 8, 12]);
const NATIVE_MINUTE_COUNTS = new Set([1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30]);

function plural(n: number, singular: string): string {
  return n === 1 ? `1 ${singular}` : `${n} ${singular}s`;
}

function buildCanonicalInfo(unit: TimeframeUnit, count: number): TimeframeInfo | null {
  if (!Number.isInteger(count) || count < 1) return null;

  if (unit === 's') {
    if (count >= 60 && count % 60 === 0) {
      return buildCanonicalInfo('m', count / 60);
    }
    if (count > 3599) return null;
    return {
      id: `${count}s`,
      mt5Code: null,
      unit: 's',
      count,
      ms: count * 1000,
      group: 'Seconds',
      label: plural(count, 'second'),
      isNative: false,
      sourceNote: 'Custom · built from MT5 ticks',
    };
  }

  if (unit === 'm') {
    if (count > 1440) {
      if (count % 1440 === 0) return buildCanonicalInfo('D', count / 1440);
      return null;
    }
    if (count === 1440) return buildCanonicalInfo('D', 1);
    if (count % 60 === 0 && NATIVE_HOUR_COUNTS.has(count / 60)) {
      return buildCanonicalInfo('h', count / 60);
    }
    if (NATIVE_MINUTE_COUNTS.has(count)) {
      return NATIVE_BY_ID.get(`${count}m`) ?? null;
    }
    const base = NATIVE_MINUTE_BASES.find((b) => count % b.mins === 0)?.id ?? '1m';
    return {
      id: `${count}m`,
      mt5Code: null,
      unit: 'm',
      count,
      ms: count * 60_000,
      group: 'Minutes',
      label: plural(count, 'minute'),
      isNative: false,
      sourceNote: `Custom · built from MT5 ${base}`,
    };
  }

  if (unit === 'h') {
    if (count > 24) {
      if (count % 24 === 0) return buildCanonicalInfo('D', count / 24);
      return null;
    }
    if (count === 24) return buildCanonicalInfo('D', 1);
    if (NATIVE_HOUR_COUNTS.has(count)) {
      return NATIVE_BY_ID.get(`${count}h`) ?? null;
    }
    const totalMins = count * 60;
    const base = NATIVE_MINUTE_BASES.find((b) => totalMins % b.mins === 0)?.id ?? '1h';
    return {
      id: `${count}h`,
      mt5Code: null,
      unit: 'h',
      count,
      ms: totalMins * 60_000,
      group: 'Hours',
      label: plural(count, 'hour'),
      isNative: false,
      sourceNote: `Custom · built from MT5 ${base}`,
    };
  }

  if (unit === 'D') {
    if (count > 365) return null;
    if (count === 1) return NATIVE_BY_ID.get('1D') ?? null;
    return {
      id: `${count}D`,
      mt5Code: null,
      unit: 'D',
      count,
      ms: count * 86_400_000,
      group: 'Daily / Weekly / Monthly',
      label: plural(count, 'day'),
      isNative: false,
      sourceNote: 'Custom · built from MT5 D1',
    };
  }

  if (unit === 'W') {
    if (count > 52) return null;
    if (count === 1) return NATIVE_BY_ID.get('1W') ?? null;
    return {
      id: `${count}W`,
      mt5Code: null,
      unit: 'W',
      count,
      ms: count * 604_800_000,
      group: 'Daily / Weekly / Monthly',
      label: plural(count, 'week'),
      isNative: false,
      sourceNote: 'Custom · built from MT5 W1',
    };
  }

  if (unit === 'M') {
    if (count > 120) return null;
    if (count === 1) return NATIVE_BY_ID.get('1M') ?? null;
    return {
      id: `${count}M`,
      mt5Code: null,
      unit: 'M',
      count,
      ms: count * 2_592_000_000,
      group: 'Daily / Weekly / Monthly',
      label: count % 12 === 0 ? `${plural(count, 'month')} (${plural(count / 12, 'year')})` : plural(count, 'month'),
      isNative: false,
      sourceNote: 'Custom · built from MT5 MN1',
    };
  }

  return null;
}

export function buildTimeframeFromParts(unit: TimeframeUnit, count: number): {
  info: TimeframeInfo | null;
  error: string | null;
} {
  if (!Number.isFinite(count) || !Number.isInteger(count) || count < 1) {
    return { info: null, error: 'Enter a whole number greater than 0.' };
  }
  if (unit === 's' && count > 3599) {
    return { info: null, error: 'Seconds max is 3599s (or use Minutes).' };
  }
  if (unit === 'm' && count > 1440 && count % 1440 !== 0) {
    return { info: null, error: 'Minutes max is 1440m (or use Days, e.g. 2D).' };
  }
  if (unit === 'h' && count > 24 && count % 24 !== 0) {
    return { info: null, error: 'For 24h+, use Days (e.g. 2D, 3D).' };
  }
  if (unit === 'D' && count > 365) {
    return { info: null, error: 'Days max is 365D.' };
  }
  if (unit === 'W' && count > 52) {
    return { info: null, error: 'Weeks max is 52W.' };
  }
  if (unit === 'M' && count > 120) {
    return { info: null, error: 'Months max is 120M.' };
  }
  const info = buildCanonicalInfo(unit, count);
  return info
    ? { info, error: null }
    : { info: null, error: 'Unsupported timeframe interval.' };
}

export function parseTimeframeInput(raw: string): TimeframeInfo | null {
  const cleaned = String(raw || '').trim();
  if (!cleaned || cleaned.length > 24) return null;

  if (cleaned === 'D' || cleaned === 'd') return buildCanonicalInfo('D', 1);
  if (cleaned === 'W' || cleaned === 'w') return buildCanonicalInfo('W', 1);
  if (cleaned === 'M') return buildCanonicalInfo('M', 1);

  if (/^\d+$/.test(cleaned)) {
    return buildCanonicalInfo('m', parseInt(cleaned, 10));
  }

  const sm = /^(\d+)\s*([a-zA-Z]+)$/.exec(cleaned);
  if (sm) {
    const count = parseInt(sm[1], 10);
    const sufRaw = sm[2];
    const sufLow = sufRaw.toLowerCase();
    if (sufRaw === 'M' || sufLow === 'mo' || sufLow === 'mos' || sufLow === 'mon' || sufLow === 'month' || sufLow === 'months') {
      return buildCanonicalInfo('M', count);
    }
    if (sufRaw === 'm' || sufLow === 'min' || sufLow === 'mins' || sufLow === 'minute' || sufLow === 'minutes') {
      return buildCanonicalInfo('m', count);
    }
    if (sufLow === 's' || sufLow === 'sec' || sufLow === 'secs' || sufLow === 'second' || sufLow === 'seconds') {
      return buildCanonicalInfo('s', count);
    }
    if (sufLow === 'h' || sufLow === 'hr' || sufLow === 'hrs' || sufLow === 'hour' || sufLow === 'hours') {
      return buildCanonicalInfo('h', count);
    }
    if (sufLow === 'd' || sufLow === 'day' || sufLow === 'days') {
      return buildCanonicalInfo('D', count);
    }
    if (sufLow === 'w' || sufLow === 'wk' || sufLow === 'wks' || sufLow === 'week' || sufLow === 'weeks') {
      return buildCanonicalInfo('W', count);
    }
    if (sufLow === 'y' || sufLow === 'yr' || sufLow === 'yrs' || sufLow === 'year' || sufLow === 'years') {
      return buildCanonicalInfo('M', count * 12);
    }
    return null;
  }

  const pm = /^(MN|S|M|H|D|W|Y)(\d*)$/i.exec(cleaned);
  if (pm) {
    const prefix = pm[1].toUpperCase();
    const numStr = pm[2];
    const count = numStr ? parseInt(numStr, 10) : 1;
    if (prefix === 'MN') return buildCanonicalInfo('M', count);
    if (prefix === 'M') return numStr ? buildCanonicalInfo('m', count) : buildCanonicalInfo('M', 1);
    if (prefix === 'S') return numStr ? buildCanonicalInfo('s', count) : null;
    if (prefix === 'H') return buildCanonicalInfo('h', count);
    if (prefix === 'D') return buildCanonicalInfo('D', count);
    if (prefix === 'W') return buildCanonicalInfo('W', count);
    if (prefix === 'Y') return buildCanonicalInfo('M', count * 12);
  }

  return null;
}

export function normalizeTimeframeId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return parseTimeframeInput(raw)?.id ?? null;
}

export function getTimeframeInfo(tf: string): TimeframeInfo {
  return (
    NATIVE_BY_ID.get(tf) ??
    parseTimeframeInput(tf) ?? {
      id: tf,
      mt5Code: null,
      unit: 'h',
      count: 1,
      ms: 3_600_000,
      group: 'Custom',
      label: tf,
      isNative: false,
      sourceNote: 'Custom',
    }
  );
}

export function sanitizeToolbarTimeframes(
  raw: unknown,
  fallback: readonly string[] = DEFAULT_TOOLBAR_TIMEFRAMES,
): string[] {
  if (!Array.isArray(raw)) return [...fallback];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const norm = normalizeTimeframeId(item);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
    if (out.length >= 32) break;
  }
  return out.length > 0 ? out : [...fallback];
}

export function sanitizeCustomTimeframes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const info = parseTimeframeInput(item);
    if (!info || info.isNative || seen.has(info.id)) continue;
    seen.add(info.id);
    out.push(info.id);
    if (out.length >= 32) break;
  }
  return out;
}

export function sortTimeframesByDuration(ids: readonly string[]): string[] {
  return [...ids].sort((a, b) => getTimeframeInfo(a).ms - getTimeframeInfo(b).ms);
}

export function isDurationSorted(ids: readonly string[]): boolean {
  for (let i = 1; i < ids.length; i++) {
    if (getTimeframeInfo(ids[i]).ms < getTimeframeInfo(ids[i - 1]).ms) return false;
  }
  return true;
}

export interface TimeframePickerDeps {
  groupEl: HTMLElement;
  getActiveTimeframe: () => string;
  getToolbarTimeframes: () => string[];
  getCustomTimeframes: () => string[];
  onSelectTimeframe: (tf: string) => void;
  onChangeToolbarTimeframes: (nextToolbar: string[]) => void;
  onAddCustomTimeframe: (tf: string, pinToToolbar: boolean) => void;
  onRemoveCustomTimeframe: (tf: string) => void;
  onApplyCustomize?: (nextToolbar: string[], nextCustom: string[]) => void;
}

export interface TimeframePickerHandle {
  refresh: () => void;
  openPopover: () => void;
  openCustomizeModal: () => void;
  closeAll: () => void;
  destroy: () => void;
}

export function createTimeframePicker(deps: TimeframePickerDeps): TimeframePickerHandle {
  const doc = deps.groupEl.ownerDocument;

  // Build floating Timeframes Popover (outside .topbar so overflow never clips it)
  const popover = doc.createElement('div');
  popover.id = 'tf-popover';
  popover.className = 'tf-popover hidden';
  popover.setAttribute('role', 'dialog');
  popover.setAttribute('aria-label', 'All MT5 & Custom Timeframes');
  popover.innerHTML = `
    <div class="tf-pop-header">
      <div class="tf-pop-title-wrap">
        <span class="tf-pop-title">Timeframes</span>
        <span id="tf-pop-active-badge" class="tf-pop-active-badge">1h · H1</span>
      </div>
      <div class="tf-pop-header-actions">
        <button type="button" id="tf-open-customize-btn" class="tf-hdr-btn" title="Customize toolbar buttons (MT5 style)">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="12" cy="12" r="3"></circle>
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
          </svg>
          <span>Customize</span>
        </button>
        <button type="button" id="tf-pop-close" class="tf-pop-close" title="Close">✕</button>
      </div>
    </div>
    <div class="tf-pop-search-wrap">
      <input
        id="tf-search-input"
        class="tf-search-input"
        type="text"
        placeholder="Filter or jump to timeframe (e.g. M2, H6, MN1, 45m, 10s)..."
        autocomplete="off"
      />
    </div>
    <div class="tf-custom-box">
      <div class="tf-custom-top">
        <span class="tf-custom-heading">Add Custom Timeframe</span>
        <label class="tf-pin-check" title="Also pin this timeframe button to the top toolbar">
          <input id="tf-custom-pin" type="checkbox" checked />
          <span>Pin to bar</span>
        </label>
      </div>
      <div class="tf-custom-row">
        <input
          id="tf-custom-num"
          class="tf-custom-num"
          type="number"
          min="1"
          max="3599"
          step="1"
          value="45"
          aria-label="Custom timeframe interval"
        />
        <select id="tf-custom-unit" class="tf-custom-unit" aria-label="Custom timeframe unit">
          <option value="s">Seconds (s)</option>
          <option value="m" selected>Minutes (m)</option>
          <option value="h">Hours (h)</option>
          <option value="D">Days (D)</option>
          <option value="W">Weeks (W)</option>
          <option value="M">Months (M)</option>
        </select>
        <button type="button" id="tf-custom-add-btn" class="tf-add-btn">Add</button>
      </div>
      <div id="tf-custom-preview" class="tf-custom-preview">45m · 45 minutes (Custom · built from MT5 15m)</div>
      <div id="tf-custom-error" class="tf-custom-error hidden"></div>
    </div>
    <div id="tf-pop-body" class="tf-pop-body"></div>
    <div class="tf-pop-footer">
      <span>Click tile to switch · ★ to pin on top bar · Right-click bar to customize</span>
    </div>
  `;
  doc.body.appendChild(popover);

  // Build Right-Click Context Menu (MT5 toolbar style)
  const ctxMenu = doc.createElement('div');
  ctxMenu.id = 'tf-context-menu';
  ctxMenu.className = 'tf-context-menu hidden';
  ctxMenu.setAttribute('role', 'menu');
  ctxMenu.setAttribute('aria-label', 'Timeframe Toolbar Menu');
  doc.body.appendChild(ctxMenu);

  // Build MT5-style Customize Timeframes Modal
  const modal = doc.createElement('div');
  modal.id = 'tf-customize-modal';
  modal.className = 'modal-backdrop hidden';
  modal.innerHTML = `
    <div class="modal tf-customize-modal" role="dialog" aria-modal="true" aria-label="Customize Timeframes Toolbar">
      <div class="modal-header">
        <div class="tf-cust-hdr-left">
          <span>Customize Timeframes</span>
          <span class="tf-cust-hdr-sub">MT5 Toolbar &amp; Custom Timeframes</span>
        </div>
        <button type="button" id="tf-cust-close" class="modal-close" title="Close">✕</button>
      </div>
      <div class="tf-cust-body">
        <div class="tf-cust-dual">
          <div class="tf-cust-pane">
            <div class="tf-cust-pane-hdr">
              <span>Available Timeframes</span>
              <span id="tf-cust-avail-count" class="tf-cust-count">0</span>
            </div>
            <input
              id="tf-cust-avail-filter"
              class="tf-cust-filter"
              type="text"
              placeholder="Filter available (e.g. M2, H6, 45m)..."
              autocomplete="off"
            />
            <div id="tf-cust-avail-list" class="tf-cust-list" role="listbox" aria-label="Available Timeframes"></div>
          </div>

          <div class="tf-cust-mid">
            <button type="button" id="tf-cust-insert-btn" class="tf-cust-mid-btn primary" title="Add selected timeframe to toolbar">
              <span>Insert →</span>
            </button>
            <button type="button" id="tf-cust-remove-btn" class="tf-cust-mid-btn" title="Remove selected timeframe from toolbar">
              <span>← Remove</span>
            </button>
            <div class="tf-cust-mid-sep"></div>
            <button type="button" id="tf-cust-up-btn" class="tf-cust-mid-btn" title="Move selected toolbar button left/up">
              <span>Move Up ↑</span>
            </button>
            <button type="button" id="tf-cust-down-btn" class="tf-cust-mid-btn" title="Move selected toolbar button right/down">
              <span>Move Down ↓</span>
            </button>
            <div class="tf-cust-mid-sep"></div>
            <button type="button" id="tf-cust-sort-btn" class="tf-cust-mid-btn" title="Sort toolbar timeframes by duration">
              <span>Sort Order</span>
            </button>
            <button type="button" id="tf-cust-all-mt5-btn" class="tf-cust-mid-btn" title="Add all 21 standard MT5 timeframes to toolbar">
              <span>Add All 21 MT5</span>
            </button>
            <button type="button" id="tf-cust-reset-btn" class="tf-cust-mid-btn" title="Restore default 9 MT5 timeframes">
              <span>Reset Default</span>
            </button>
          </div>

          <div class="tf-cust-pane">
            <div class="tf-cust-pane-hdr">
              <span>Selected (Top Toolbar)</span>
              <span id="tf-cust-sel-count" class="tf-cust-count">0</span>
            </div>
            <div class="tf-cust-pane-hint">Double-click items to add/remove, or reorder with Move Up / Down.</div>
            <div id="tf-cust-sel-list" class="tf-cust-list" role="listbox" aria-label="Selected Toolbar Timeframes"></div>
          </div>
        </div>

        <div class="tf-cust-custom-bar">
          <span class="tf-cust-custom-label">Create Custom Timeframe:</span>
          <input
            id="tf-cust-custom-num"
            class="tf-custom-num"
            type="number"
            min="1"
            max="3599"
            step="1"
            value="45"
          />
          <select id="tf-cust-custom-unit" class="tf-custom-unit">
            <option value="s">Seconds (s)</option>
            <option value="m" selected>Minutes (m)</option>
            <option value="h">Hours (h)</option>
            <option value="D">Days (D)</option>
            <option value="W">Weeks (W)</option>
            <option value="M">Months (M)</option>
          </select>
          <button type="button" id="tf-cust-custom-add" class="tf-add-btn">Create &amp; Insert</button>
          <span id="tf-cust-custom-preview" class="tf-cust-custom-preview"></span>
        </div>

        <div class="tf-cust-preview-wrap">
          <span class="tf-cust-preview-lbl">Toolbar Preview:</span>
          <div id="tf-cust-toolbar-preview" class="tf-cust-toolbar-preview"></div>
        </div>
      </div>
      <div class="tf-cust-footer">
        <button type="button" id="tf-cust-cancel-btn" class="tb-btn">Cancel</button>
        <button type="button" id="tf-cust-save-btn" class="tb-btn primary">Save Toolbar</button>
      </div>
    </div>
  `;
  doc.body.appendChild(modal);

  // Popover DOM refs
  const popActiveBadge = popover.querySelector<HTMLElement>('#tf-pop-active-badge')!;
  const openCustomizeBtn = popover.querySelector<HTMLButtonElement>('#tf-open-customize-btn')!;
  const popCloseBtn = popover.querySelector<HTMLButtonElement>('#tf-pop-close')!;
  const searchInput = popover.querySelector<HTMLInputElement>('#tf-search-input')!;
  const customPinCheck = popover.querySelector<HTMLInputElement>('#tf-custom-pin')!;
  const customNumInput = popover.querySelector<HTMLInputElement>('#tf-custom-num')!;
  const customUnitSelect = popover.querySelector<HTMLSelectElement>('#tf-custom-unit')!;
  const customAddBtn = popover.querySelector<HTMLButtonElement>('#tf-custom-add-btn')!;
  const customPreviewEl = popover.querySelector<HTMLElement>('#tf-custom-preview')!;
  const customErrorEl = popover.querySelector<HTMLElement>('#tf-custom-error')!;
  const popBody = popover.querySelector<HTMLElement>('#tf-pop-body')!;

  // Customize Modal DOM refs
  const custCloseBtn = modal.querySelector<HTMLButtonElement>('#tf-cust-close')!;
  const custAvailCount = modal.querySelector<HTMLElement>('#tf-cust-avail-count')!;
  const custAvailFilter = modal.querySelector<HTMLInputElement>('#tf-cust-avail-filter')!;
  const custAvailList = modal.querySelector<HTMLElement>('#tf-cust-avail-list')!;
  const custSelCount = modal.querySelector<HTMLElement>('#tf-cust-sel-count')!;
  const custSelList = modal.querySelector<HTMLElement>('#tf-cust-sel-list')!;
  const custInsertBtn = modal.querySelector<HTMLButtonElement>('#tf-cust-insert-btn')!;
  const custRemoveBtn = modal.querySelector<HTMLButtonElement>('#tf-cust-remove-btn')!;
  const custUpBtn = modal.querySelector<HTMLButtonElement>('#tf-cust-up-btn')!;
  const custDownBtn = modal.querySelector<HTMLButtonElement>('#tf-cust-down-btn')!;
  const custSortBtn = modal.querySelector<HTMLButtonElement>('#tf-cust-sort-btn')!;
  const custAllMt5Btn = modal.querySelector<HTMLButtonElement>('#tf-cust-all-mt5-btn')!;
  const custResetBtn = modal.querySelector<HTMLButtonElement>('#tf-cust-reset-btn')!;
  const custCustomNum = modal.querySelector<HTMLInputElement>('#tf-cust-custom-num')!;
  const custCustomUnit = modal.querySelector<HTMLSelectElement>('#tf-cust-custom-unit')!;
  const custCustomAdd = modal.querySelector<HTMLButtonElement>('#tf-cust-custom-add')!;
  const custCustomPreview = modal.querySelector<HTMLElement>('#tf-cust-custom-preview')!;
  const custToolbarPreview = modal.querySelector<HTMLElement>('#tf-cust-toolbar-preview')!;
  const custCancelBtn = modal.querySelector<HTMLButtonElement>('#tf-cust-cancel-btn')!;
  const custSaveBtn = modal.querySelector<HTMLButtonElement>('#tf-cust-save-btn')!;

  let isPopoverOpen = false;
  let isContextOpen = false;
  let isModalOpen = false;
  let moreBtnEl: HTMLButtonElement | null = null;

  // Draft state inside Customize Modal
  let draftToolbar: string[] = [];
  let draftCustom: string[] = [];
  let selectedAvailId: string | null = null;
  let selectedToolbarId: string | null = null;

  function renderToolbarButtons() {
    const activeTf = deps.getActiveTimeframe();
    const toolbar = deps.getToolbarTimeframes();
    const toolbarSet = new Set(toolbar);

    deps.groupEl.innerHTML = '';

    for (const tf of toolbar) {
      const info = getTimeframeInfo(tf);
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = `tf-btn${tf === activeTf ? ' active' : ''}`;
      btn.dataset.tf = tf;
      btn.textContent = tf;
      btn.title = info.mt5Code
        ? `${info.label} (MT5 ${info.mt5Code}) · Right-click to customize`
        : `${info.label} (${info.sourceNote}) · Right-click to customize`;
      deps.groupEl.appendChild(btn);
    }

    if (activeTf && !toolbarSet.has(activeTf)) {
      const info = getTimeframeInfo(activeTf);
      const extraWrap = doc.createElement('span');
      extraWrap.className = 'tf-active-unpinned';

      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'tf-btn active is-unpinned';
      btn.dataset.tf = activeTf;
      btn.textContent = activeTf;
      btn.title = `${info.label} (active, not pinned) · Click ★ to pin to toolbar`;

      const pinBtn = doc.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'tf-unpinned-star';
      pinBtn.textContent = '☆';
      pinBtn.title = `Pin ${activeTf} to top bar`;
      pinBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        togglePinTimeframe(activeTf);
      });

      extraWrap.append(btn, pinBtn);
      deps.groupEl.appendChild(extraWrap);
    }

    const moreBtn = doc.createElement('button');
    moreBtn.type = 'button';
    moreBtn.id = 'tf-more-btn';
    moreBtn.className = `tf-more-btn${isPopoverOpen ? ' open' : ''}`;
    moreBtn.title = 'All MT5 & custom timeframes · Customize toolbar';
    moreBtn.setAttribute('aria-haspopup', 'dialog');
    moreBtn.setAttribute('aria-expanded', String(isPopoverOpen));
    moreBtn.innerHTML = `<span class="tf-more-caret">▾</span>`;
    moreBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closeContextMenu();
      if (isPopoverOpen) closePopover();
      else openPopover();
    });
    moreBtnEl = moreBtn;
    deps.groupEl.appendChild(moreBtn);
  }

  function insertIntoToolbarSmart(current: string[], tf: string): string[] {
    if (current.includes(tf)) return current;
    if (isDurationSorted(current)) {
      return sortTimeframesByDuration([...current, tf]);
    }
    return [...current, tf];
  }

  function togglePinTimeframe(tf: string) {
    const current = deps.getToolbarTimeframes();
    if (current.includes(tf)) {
      if (current.length <= 1) {
        showAppToast('Keep at least one timeframe on the toolbar', 'warn');
        return;
      }
      deps.onChangeToolbarTimeframes(current.filter((x) => x !== tf));
    } else {
      deps.onChangeToolbarTimeframes(insertIntoToolbarSmart(current, tf));
    }
  }

  function moveToolbarItem(tf: string, delta: -1 | 1) {
    const list = [...deps.getToolbarTimeframes()];
    const idx = list.indexOf(tf);
    if (idx < 0) return;
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= list.length) return;
    const [moved] = list.splice(idx, 1);
    list.splice(nextIdx, 0, moved);
    deps.onChangeToolbarTimeframes(list);
  }

  function updateCustomCreatorPreview() {
    const val = Number(customNumInput.value);
    const unit = customUnitSelect.value as TimeframeUnit;
    const { info, error } = buildTimeframeFromParts(unit, val);
    if (error || !info) {
      customPreviewEl.textContent = '';
      customErrorEl.textContent = error || 'Invalid interval';
      customErrorEl.classList.remove('hidden');
      return;
    }
    customErrorEl.classList.add('hidden');
    customErrorEl.textContent = '';
    const mt5Tag = info.mt5Code ? ` · MT5 ${info.mt5Code}` : '';
    customPreviewEl.textContent = `${info.id} · ${info.label}${mt5Tag} (${info.sourceNote})`;
  }

  function handleAddCustomFromPopover() {
    const val = Number(customNumInput.value);
    const unit = customUnitSelect.value as TimeframeUnit;
    const { info, error } = buildTimeframeFromParts(unit, val);
    if (error || !info) {
      customErrorEl.textContent = error || 'Invalid interval';
      customErrorEl.classList.remove('hidden');
      return;
    }
    const pin = customPinCheck.checked;
    if (!info.isNative) {
      deps.onAddCustomTimeframe(info.id, pin);
    } else if (pin && !deps.getToolbarTimeframes().includes(info.id)) {
      deps.onChangeToolbarTimeframes(insertIntoToolbarSmart(deps.getToolbarTimeframes(), info.id));
    }
    deps.onSelectTimeframe(info.id);
    closePopover();
  }

  function renderPopoverBody() {
    const activeTf = deps.getActiveTimeframe();
    const activeInfo = getTimeframeInfo(activeTf);
    popActiveBadge.textContent = activeInfo.mt5Code
      ? `${activeInfo.id} · ${activeInfo.mt5Code}`
      : activeInfo.id;

    const toolbarSet = new Set(deps.getToolbarTimeframes());
    const customIds = deps.getCustomTimeframes();
    const query = searchInput.value.trim().toLowerCase();

    popBody.innerHTML = '';

    // Surface a direct "Jump / Add" action when user types a valid custom timeframe in search box
    if (query) {
      const parsed = parseTimeframeInput(searchInput.value.trim());
      if (parsed && !parsed.isNative && !customIds.includes(parsed.id)) {
        const quickBanner = doc.createElement('button');
        quickBanner.type = 'button';
        quickBanner.className = 'tf-quick-parse-btn';
        quickBanner.innerHTML = `
          <span>+ Create &amp; switch to <strong>${parsed.id}</strong> (${parsed.label})</span>
          <span class="tf-quick-parse-note">${parsed.sourceNote}</span>
        `;
        quickBanner.addEventListener('click', () => {
          deps.onAddCustomTimeframe(parsed.id, true);
          deps.onSelectTimeframe(parsed.id);
          closePopover();
        });
        popBody.appendChild(quickBanner);
      }
    }

    const matchesQuery = (info: TimeframeInfo): boolean => {
      if (!query) return true;
      const hay = `${info.id} ${info.mt5Code ?? ''} ${info.label} ${info.group} ${info.sourceNote}`.toLowerCase();
      return query.split(/\s+/).every((part) => hay.includes(part));
    };

    const renderSection = (
      title: string,
      items: TimeframeInfo[],
      options?: { removable?: boolean; cols?: number },
    ) => {
      const filtered = items.filter(matchesQuery);
      if (filtered.length === 0) return false;

      const sec = doc.createElement('div');
      sec.className = 'tf-pop-section';

      const secHdr = doc.createElement('div');
      secHdr.className = 'tf-pop-sec-hdr';
      secHdr.textContent = title;
      sec.appendChild(secHdr);

      const grid = doc.createElement('div');
      grid.className = `tf-pop-grid${options?.cols === 3 ? ' cols-3' : ''}`;

      for (const item of filtered) {
        const isActive = item.id === activeTf;
        const isPinned = toolbarSet.has(item.id);

        const tile = doc.createElement('div');
        tile.className = `tf-tile${isActive ? ' active' : ''}${isPinned ? ' pinned' : ''}`;
        tile.setAttribute('role', 'button');
        tile.tabIndex = 0;
        tile.title = item.mt5Code
          ? `${item.label} (MT5 ${item.mt5Code})`
          : `${item.label} (${item.sourceNote})`;

        const main = doc.createElement('div');
        main.className = 'tf-tile-main';

        const idEl = doc.createElement('span');
        idEl.className = 'tf-tile-id';
        idEl.textContent = item.id;
        main.appendChild(idEl);

        if (item.mt5Code) {
          const codeEl = doc.createElement('span');
          codeEl.className = 'tf-tile-mt5';
          codeEl.textContent = item.mt5Code;
          main.appendChild(codeEl);
        }

        const tools = doc.createElement('div');
        tools.className = 'tf-tile-tools';

        const starBtn = doc.createElement('button');
        starBtn.type = 'button';
        starBtn.className = `tf-tile-star${isPinned ? ' on' : ''}`;
        starBtn.textContent = isPinned ? '★' : '☆';
        starBtn.title = isPinned
          ? `Remove ${item.id} from top toolbar`
          : `Pin ${item.id} to top toolbar`;
        starBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          togglePinTimeframe(item.id);
        });
        tools.appendChild(starBtn);

        if (options?.removable) {
          const delBtn = doc.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'tf-tile-del';
          delBtn.textContent = '×';
          delBtn.title = `Delete custom timeframe ${item.id}`;
          delBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            deps.onRemoveCustomTimeframe(item.id);
          });
          tools.appendChild(delBtn);
        }

        tile.append(main, tools);
        const activateTile = () => {
          deps.onSelectTimeframe(item.id);
          closePopover();
        };
        tile.addEventListener('click', activateTile);
        tile.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            activateTile();
          }
        });
        grid.appendChild(tile);
      }

      sec.appendChild(grid);
      popBody.appendChild(sec);
      return true;
    };

    const customInfos = sortTimeframesByDuration(customIds).map(getTimeframeInfo);
    const minuteInfos = MT5_STANDARD_TIMEFRAMES.filter((t) => t.group === 'Minutes');
    const hourInfos = MT5_STANDARD_TIMEFRAMES.filter((t) => t.group === 'Hours');
    const higherInfos = MT5_STANDARD_TIMEFRAMES.filter(
      (t) => t.group === 'Daily / Weekly / Monthly',
    );

    let anyShown = false;
    if (customInfos.length > 0) {
      anyShown = renderSection('Custom Timeframes', customInfos, { removable: true }) || anyShown;
    }
    anyShown = renderSection('Minutes (MT5 M1–M30)', minuteInfos) || anyShown;
    anyShown = renderSection('Hours (MT5 H1–H12)', hourInfos) || anyShown;
    anyShown =
      renderSection('Daily / Weekly / Monthly (MT5 D1–MN1)', higherInfos, { cols: 3 }) || anyShown;

    if (!anyShown) {
      const empty = doc.createElement('div');
      empty.className = 'tf-pop-empty';
      empty.textContent = 'No matching timeframe. Use "Add Custom Timeframe" above (e.g. 45m, 10s, 2D, 3M).';
      popBody.appendChild(empty);
    }
  }

  function positionPopover() {
    const anchor = moreBtnEl ?? deps.groupEl;
    const rect = anchor.getBoundingClientRect();
    const popW = Math.min(372, window.innerWidth - 16);
    const maxH = Math.min(540, window.innerHeight - rect.bottom - 16);
    popover.style.width = `${popW}px`;
    popover.style.maxHeight = `${Math.max(260, maxH)}px`;
    const left = Math.max(8, Math.min(deps.groupEl.getBoundingClientRect().left, window.innerWidth - popW - 8));
    popover.style.left = `${left}px`;
    popover.style.top = `${rect.bottom + 6}px`;
  }

  function openPopover() {
    closeContextMenu();
    closeCustomizeModal();
    isPopoverOpen = true;
    searchInput.value = '';
    popover.classList.remove('hidden');
    renderToolbarButtons();
    updateCustomCreatorPreview();
    renderPopoverBody();
    positionPopover();
    searchInput.focus();
  }

  function closePopover() {
    if (!isPopoverOpen) return;
    isPopoverOpen = false;
    popover.classList.add('hidden');
    renderToolbarButtons();
  }

  // ---------------- Right-Click Context Menu ----------------
  function closeContextMenu() {
    if (!isContextOpen) return;
    isContextOpen = false;
    ctxMenu.classList.add('hidden');
  }

  function openContextMenu(clientX: number, clientY: number, clickedTf: string | null) {
    closePopover();
    const toolbar = deps.getToolbarTimeframes();
    const isPinned = clickedTf !== null && toolbar.includes(clickedTf);
    const idx = clickedTf !== null ? toolbar.indexOf(clickedTf) : -1;

    ctxMenu.innerHTML = '';

    const addItem = (
      label: string,
      onClick: () => void,
      opts?: { disabled?: boolean; separatorBefore?: boolean; bold?: boolean },
    ) => {
      if (opts?.separatorBefore) {
        const sep = doc.createElement('div');
        sep.className = 'tf-ctx-sep';
        ctxMenu.appendChild(sep);
      }
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = `tf-ctx-item${opts?.bold ? ' bold' : ''}`;
      btn.textContent = label;
      btn.disabled = Boolean(opts?.disabled);
      btn.addEventListener('click', () => {
        closeContextMenu();
        onClick();
      });
      ctxMenu.appendChild(btn);
    };

    if (clickedTf) {
      if (isPinned) {
        addItem(`Remove "${clickedTf}" from Toolbar`, () => togglePinTimeframe(clickedTf), {
          disabled: toolbar.length <= 1,
        });
        addItem(`Move "${clickedTf}" Left`, () => moveToolbarItem(clickedTf, -1), {
          disabled: idx <= 0,
        });
        addItem(`Move "${clickedTf}" Right`, () => moveToolbarItem(clickedTf, 1), {
          disabled: idx < 0 || idx >= toolbar.length - 1,
        });
      } else {
        addItem(`Pin "${clickedTf}" to Toolbar`, () => togglePinTimeframe(clickedTf));
      }
    }

    addItem('All Timeframes & Custom…', () => openPopover(), {
      separatorBefore: Boolean(clickedTf),
    });
    addItem('Customize Timeframes Toolbar…', () => openCustomizeModal(), { bold: true });
    addItem('Add All 21 MT5 Timeframes', () => {
      const next = [...MT5_STANDARD_TIMEFRAMES.map((t) => t.id), ...deps.getCustomTimeframes()];
      deps.onChangeToolbarTimeframes(sanitizeToolbarTimeframes(next));
    }, { separatorBefore: true });
    addItem('Reset Toolbar to Default', () => {
      deps.onChangeToolbarTimeframes([...DEFAULT_TOOLBAR_TIMEFRAMES]);
    });

    ctxMenu.classList.remove('hidden');
    isContextOpen = true;
    const menuW = ctxMenu.offsetWidth || 228;
    const menuH = ctxMenu.offsetHeight || 200;
    const left = Math.max(8, Math.min(clientX, window.innerWidth - menuW - 8));
    const top = Math.max(8, Math.min(clientY, window.innerHeight - menuH - 8));
    ctxMenu.style.left = `${left}px`;
    ctxMenu.style.top = `${top}px`;
  }

  // ---------------- MT5-Style Customize Modal ----------------
  function allKnownUniverse(): string[] {
    const merged = [...MT5_STANDARD_TIMEFRAMES.map((t) => t.id), ...draftCustom];
    return Array.from(new Set(merged));
  }

  function updateModalCustomPreview() {
    const val = Number(custCustomNum.value);
    const unit = custCustomUnit.value as TimeframeUnit;
    const { info, error } = buildTimeframeFromParts(unit, val);
    if (error || !info) {
      custCustomPreview.textContent = error || 'Invalid interval';
      custCustomPreview.classList.add('is-error');
      return;
    }
    custCustomPreview.classList.remove('is-error');
    custCustomPreview.textContent = `${info.id} · ${info.label} (${info.sourceNote})`;
  }

  function renderCustomizeModal() {
    const selectedSet = new Set(draftToolbar);
    const availAll = allKnownUniverse().filter((id) => !selectedSet.has(id));
    const q = custAvailFilter.value.trim().toLowerCase();
    const availFiltered = availAll.filter((id) => {
      if (!q) return true;
      const info = getTimeframeInfo(id);
      const hay = `${info.id} ${info.mt5Code ?? ''} ${info.label} ${info.group}`.toLowerCase();
      return q.split(/\s+/).every((part) => hay.includes(part));
    });

    if (selectedAvailId && !availFiltered.includes(selectedAvailId)) {
      selectedAvailId = availFiltered[0] ?? null;
    } else if (!selectedAvailId && availFiltered.length > 0) {
      selectedAvailId = availFiltered[0];
    }

    if (selectedToolbarId && !draftToolbar.includes(selectedToolbarId)) {
      selectedToolbarId = draftToolbar[0] ?? null;
    } else if (!selectedToolbarId && draftToolbar.length > 0) {
      selectedToolbarId = draftToolbar[0];
    }

    custAvailCount.textContent = String(availAll.length);
    custSelCount.textContent = String(draftToolbar.length);

    // Render Available list
    custAvailList.innerHTML = '';
    if (availFiltered.length === 0) {
      const empty = doc.createElement('div');
      empty.className = 'tf-cust-empty';
      empty.textContent = availAll.length === 0
        ? 'All MT5 & custom timeframes are already on your toolbar.'
        : 'No matching available timeframes.';
      custAvailList.appendChild(empty);
    } else {
      for (const id of availFiltered) {
        const info = getTimeframeInfo(id);
        const row = doc.createElement('button');
        row.type = 'button';
        row.className = `tf-cust-row${id === selectedAvailId ? ' selected' : ''}`;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(id === selectedAvailId));

        const left = doc.createElement('span');
        left.className = 'tf-cust-row-left';
        const codeBadge = doc.createElement('span');
        codeBadge.className = 'tf-cust-id';
        codeBadge.textContent = info.id;
        left.appendChild(codeBadge);

        if (info.mt5Code) {
          const mt5Badge = doc.createElement('span');
          mt5Badge.className = 'tf-cust-mt5';
          mt5Badge.textContent = info.mt5Code;
          left.appendChild(mt5Badge);
        }

        const desc = doc.createElement('span');
        desc.className = 'tf-cust-desc';
        desc.textContent = info.label;
        left.appendChild(desc);

        row.appendChild(left);

        if (!info.isNative) {
          const rm = doc.createElement('span');
          rm.className = 'tf-cust-del';
          rm.title = `Delete custom timeframe ${info.id}`;
          rm.textContent = '×';
          rm.addEventListener('click', (ev) => {
            ev.stopPropagation();
            draftCustom = draftCustom.filter((x) => x !== id);
            draftToolbar = draftToolbar.filter((x) => x !== id);
            if (selectedAvailId === id) selectedAvailId = null;
            renderCustomizeModal();
          });
          row.appendChild(rm);
        }

        row.addEventListener('click', () => {
          selectedAvailId = id;
          renderCustomizeModal();
        });
        row.addEventListener('dblclick', () => {
          insertSelectedIntoDraft(id);
        });
        custAvailList.appendChild(row);
      }
    }

    // Render Selected list
    custSelList.innerHTML = '';
    for (const id of draftToolbar) {
      const info = getTimeframeInfo(id);
      const row = doc.createElement('button');
      row.type = 'button';
      row.className = `tf-cust-row${id === selectedToolbarId ? ' selected' : ''}`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(id === selectedToolbarId));

      const left = doc.createElement('span');
      left.className = 'tf-cust-row-left';

      const idEl = doc.createElement('span');
      idEl.className = 'tf-cust-id';
      idEl.textContent = info.id;
      left.appendChild(idEl);

      if (info.mt5Code) {
        const mt5Badge = doc.createElement('span');
        mt5Badge.className = 'tf-cust-mt5';
        mt5Badge.textContent = info.mt5Code;
        left.appendChild(mt5Badge);
      }

      const desc = doc.createElement('span');
      desc.className = 'tf-cust-desc';
      desc.textContent = info.label;
      left.appendChild(desc);

      row.appendChild(left);
      row.addEventListener('click', () => {
        selectedToolbarId = id;
        renderCustomizeModal();
      });
      row.addEventListener('dblclick', () => {
        removeSelectedFromDraft(id);
      });
      custSelList.appendChild(row);
    }

    // Middle buttons enabled state
    const selIdx = selectedToolbarId ? draftToolbar.indexOf(selectedToolbarId) : -1;
    custInsertBtn.disabled = !selectedAvailId;
    custRemoveBtn.disabled = !selectedToolbarId || draftToolbar.length <= 1;
    custUpBtn.disabled = selIdx <= 0;
    custDownBtn.disabled = selIdx < 0 || selIdx >= draftToolbar.length - 1;

    // Toolbar preview chips
    custToolbarPreview.innerHTML = '';
    for (const id of draftToolbar) {
      const chip = doc.createElement('span');
      chip.className = `tf-cust-preview-chip${id === deps.getActiveTimeframe() ? ' active' : ''}`;
      chip.textContent = id;
      custToolbarPreview.appendChild(chip);
    }
  }

  function insertSelectedIntoDraft(targetId: string | null) {
    if (!targetId || draftToolbar.includes(targetId)) return;
    if (selectedToolbarId && draftToolbar.includes(selectedToolbarId)) {
      const idx = draftToolbar.indexOf(selectedToolbarId);
      draftToolbar.splice(idx + 1, 0, targetId);
    } else {
      draftToolbar = insertIntoToolbarSmart(draftToolbar, targetId);
    }
    selectedToolbarId = targetId;
    selectedAvailId = null;
    renderCustomizeModal();
  }

  function removeSelectedFromDraft(targetId: string | null) {
    if (!targetId || draftToolbar.length <= 1) return;
    const idx = draftToolbar.indexOf(targetId);
    if (idx < 0) return;
    draftToolbar = draftToolbar.filter((x) => x !== targetId);
    selectedAvailId = targetId;
    selectedToolbarId = draftToolbar[Math.min(idx, draftToolbar.length - 1)] ?? null;
    renderCustomizeModal();
  }

  function openCustomizeModal() {
    closePopover();
    closeContextMenu();
    draftToolbar = [...deps.getToolbarTimeframes()];
    draftCustom = [...deps.getCustomTimeframes()];
    selectedAvailId = null;
    selectedToolbarId = draftToolbar[0] ?? null;
    custAvailFilter.value = '';
    modal.classList.remove('hidden');
    isModalOpen = true;
    updateModalCustomPreview();
    renderCustomizeModal();
  }

  function closeCustomizeModal() {
    if (!isModalOpen) return;
    isModalOpen = false;
    modal.classList.add('hidden');
  }

  // Events: Toolbar right-click -> MT5 context menu
  deps.groupEl.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('.tf-btn');
    const tf = btn?.dataset.tf ?? null;
    openContextMenu(ev.clientX, ev.clientY, tf);
  });

  // Popover events
  popCloseBtn.addEventListener('click', closePopover);
  openCustomizeBtn.addEventListener('click', openCustomizeModal);
  searchInput.addEventListener('input', renderPopoverBody);
  searchInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.stopPropagation();
      closePopover();
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      const parsed = parseTimeframeInput(searchInput.value.trim());
      if (parsed) {
        if (!parsed.isNative && !deps.getCustomTimeframes().includes(parsed.id)) {
          deps.onAddCustomTimeframe(parsed.id, true);
        }
        deps.onSelectTimeframe(parsed.id);
        closePopover();
        return;
      }
      const firstTile = popBody.querySelector<HTMLElement>('.tf-tile');
      firstTile?.click();
    }
  });

  customNumInput.addEventListener('input', updateCustomCreatorPreview);
  customUnitSelect.addEventListener('change', updateCustomCreatorPreview);
  customNumInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      handleAddCustomFromPopover();
    } else if (ev.key === 'Escape') {
      ev.stopPropagation();
      closePopover();
    }
  });
  customAddBtn.addEventListener('click', handleAddCustomFromPopover);

  // Customize Modal events
  custCloseBtn.addEventListener('click', closeCustomizeModal);
  custCancelBtn.addEventListener('click', closeCustomizeModal);
  modal.addEventListener('click', (ev) => {
    if (ev.target === modal) closeCustomizeModal();
  });
  custAvailFilter.addEventListener('input', renderCustomizeModal);

  custInsertBtn.addEventListener('click', () => insertSelectedIntoDraft(selectedAvailId));
  custRemoveBtn.addEventListener('click', () => removeSelectedFromDraft(selectedToolbarId));

  custUpBtn.addEventListener('click', () => {
    if (!selectedToolbarId) return;
    const idx = draftToolbar.indexOf(selectedToolbarId);
    if (idx <= 0) return;
    const [item] = draftToolbar.splice(idx, 1);
    draftToolbar.splice(idx - 1, 0, item);
    renderCustomizeModal();
  });

  custDownBtn.addEventListener('click', () => {
    if (!selectedToolbarId) return;
    const idx = draftToolbar.indexOf(selectedToolbarId);
    if (idx < 0 || idx >= draftToolbar.length - 1) return;
    const [item] = draftToolbar.splice(idx, 1);
    draftToolbar.splice(idx + 1, 0, item);
    renderCustomizeModal();
  });

  custSortBtn.addEventListener('click', () => {
    draftToolbar = sortTimeframesByDuration(draftToolbar);
    renderCustomizeModal();
  });

  custAllMt5Btn.addEventListener('click', () => {
    const next = [...MT5_STANDARD_TIMEFRAMES.map((t) => t.id)];
    for (const id of draftToolbar) {
      if (!next.includes(id)) next.push(id);
    }
    draftToolbar = sortTimeframesByDuration(next);
    renderCustomizeModal();
  });

  custResetBtn.addEventListener('click', () => {
    draftToolbar = [...DEFAULT_TOOLBAR_TIMEFRAMES];
    selectedToolbarId = draftToolbar[0] ?? null;
    renderCustomizeModal();
  });

  custCustomNum.addEventListener('input', updateModalCustomPreview);
  custCustomUnit.addEventListener('change', updateModalCustomPreview);
  custCustomNum.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      custCustomAdd.click();
    }
  });
  custCustomAdd.addEventListener('click', () => {
    const val = Number(custCustomNum.value);
    const unit = custCustomUnit.value as TimeframeUnit;
    const { info, error } = buildTimeframeFromParts(unit, val);
    if (error || !info) {
      showAppToast(error || 'Invalid timeframe', 'warn');
      return;
    }
    if (!info.isNative && !draftCustom.includes(info.id)) {
      draftCustom.push(info.id);
    }
    if (!draftToolbar.includes(info.id)) {
      draftToolbar = insertIntoToolbarSmart(draftToolbar, info.id);
    }
    selectedToolbarId = info.id;
    renderCustomizeModal();
  });

  custSaveBtn.addEventListener('click', () => {
    const nextToolbar = sanitizeToolbarTimeframes(draftToolbar);
    const nextCustom = sanitizeCustomTimeframes(draftCustom);
    if (deps.onApplyCustomize) {
      deps.onApplyCustomize(nextToolbar, nextCustom);
    } else {
      const prevCustom = deps.getCustomTimeframes();
      for (const oldId of prevCustom) {
        if (!nextCustom.includes(oldId)) deps.onRemoveCustomTimeframe(oldId);
      }
      for (const newId of nextCustom) {
        if (!prevCustom.includes(newId)) deps.onAddCustomTimeframe(newId, false);
      }
      deps.onChangeToolbarTimeframes(nextToolbar);
    }
    closeCustomizeModal();
    showAppToast('Timeframes toolbar saved', 'success');
  });

  // Global outside click & resize
  const onPointerDown = (ev: PointerEvent) => {
    const target = ev.target as Node;
    if (isContextOpen && !ctxMenu.contains(target)) {
      closeContextMenu();
    }
    if (
      isPopoverOpen &&
      !popover.contains(target) &&
      !deps.groupEl.contains(target)
    ) {
      closePopover();
    }
  };
  const onResize = () => {
    if (isPopoverOpen) positionPopover();
    if (isContextOpen) closeContextMenu();
  };

  doc.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('resize', onResize);

  renderToolbarButtons();

  return {
    refresh: () => {
      renderToolbarButtons();
      if (isPopoverOpen) renderPopoverBody();
    },
    openPopover,
    openCustomizeModal,
    closeAll: () => {
      closePopover();
      closeContextMenu();
      closeCustomizeModal();
    },
    destroy: () => {
      doc.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('resize', onResize);
      popover.remove();
      ctxMenu.remove();
      modal.remove();
    },
  };
}
