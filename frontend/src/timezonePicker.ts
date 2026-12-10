import { clockCorrection, type Vela } from '@luxalgo/vela';
import {
  TIMEZONES,
  normalizeTimezone,
  tzButtonLabel,
  tzMenuLabel,
  tzOffset,
} from '@luxalgo/vela/widget';

export const EXCHANGE_TIMEZONE_ID = 'exchange';

export interface TimezoneEntryInfo {
  value: string;
  label: string;
  keywords: string;
  group: 'custom' | 'quick' | 'preset' | 'iana';
}

export interface TimezonePickerDeps {
  bottombarEl: HTMLElement;
  quickGroupEl: HTMLElement;
  pickerBtn: HTMLButtonElement;
  clockTextEl: HTMLElement;
  labelTextEl: HTMLElement;
  chart: Vela;
  getChoice: () => string;
  getCustomZones: () => string[];
  getBrokerLabel?: () => string;
  resolveZone: (choice: string) => string;
  onSelect: (choice: string, opts?: { saveCustom?: boolean }) => void;
  onRemoveCustom: (zone: string) => void;
}

export interface TimezonePickerHandle {
  open: (focusMode?: 'search' | 'custom') => void;
  close: () => void;
  toggle: () => void;
  refresh: () => void;
  destroy: () => void;
}

const MAX_OFFSET_MINUTES = 14 * 60;
const MIN_OFFSET_MINUTES = -12 * 60;

const COMMON_TZ_ALIASES: Record<string, string> = {
  ist: 'Asia/Kolkata',
  india: 'Asia/Kolkata',
  bombay: 'Asia/Kolkata',
  delhi: 'Asia/Kolkata',
  mumbai: 'Asia/Kolkata',
  est: 'America/New_York',
  edt: 'America/New_York',
  nyc: 'America/New_York',
  ny: 'America/New_York',
  cst: 'America/Chicago',
  cdt: 'America/Chicago',
  mst: 'America/Denver',
  mdt: 'America/Denver',
  pst: 'America/Los_Angeles',
  pdt: 'America/Los_Angeles',
  la: 'America/Los_Angeles',
  gmt: 'Etc/UTC',
  utc: 'Etc/UTC',
  bst: 'Europe/London',
  uk: 'Europe/London',
  cet: 'Europe/Berlin',
  cest: 'Europe/Berlin',
  eet: 'Europe/Athens',
  eest: 'Europe/Athens',
  gst: 'Asia/Dubai',
  uae: 'Asia/Dubai',
  sgt: 'Asia/Singapore',
  hkt: 'Asia/Hong_Kong',
  jst: 'Asia/Tokyo',
  kst: 'Asia/Seoul',
  aest: 'Australia/Sydney',
  aedt: 'Australia/Sydney',
  nzst: 'Pacific/Auckland',
};

const ALL_IANA_ZONES: readonly string[] = (() => {
  try {
    const fn = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] })
      .supportedValuesOf;
    if (typeof fn === 'function') {
      return fn('timeZone');
    }
  } catch {
    // ignore if unsupported
  }
  return TIMEZONES.map((t) => t.value);
})();

const IANA_LOWER_MAP = new Map<string, string>();
for (const tz of ALL_IANA_ZONES) {
  IANA_LOWER_MAP.set(tz.toLowerCase(), tz);
}
IANA_LOWER_MAP.set('utc', 'Etc/UTC');
IANA_LOWER_MAP.set('etc/utc', 'Etc/UTC');
IANA_LOWER_MAP.set('etc/gmt', 'Etc/UTC');

export function isOffsetTimezone(zone: string): boolean {
  return /^[+-]\d{2}:\d{2}$/.test(zone.trim());
}

export function isValidIanaOrOffsetZone(zone: string): boolean {
  if (!zone || zone === EXCHANGE_TIMEZONE_ID) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function minutesToOffsetZone(totalMinutes: number): string {
  const clamped = Math.max(MIN_OFFSET_MINUTES, Math.min(MAX_OFFSET_MINUTES, Math.round(totalMinutes)));
  if (clamped === 0) return 'Etc/UTC';
  const sign = clamped >= 0 ? '+' : '-';
  const abs = Math.abs(clamped);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

export function offsetZoneToMinutes(zone: string): number | null {
  const norm = normalizeTimezone(zone.trim());
  if (norm === 'Etc/UTC') return 0;
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(norm);
  if (!m) return null;
  const mins = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === '-' ? -mins : mins;
}

const offsetDtfCache = new Map<string, Intl.DateTimeFormat>();
const clockDtfCache = new Map<string, Intl.DateTimeFormat>();
const timestampDtfCache = new Map<string, Intl.DateTimeFormat>();

function getCachedDtf(
  cache: Map<string, Intl.DateTimeFormat>,
  key: string,
  create: () => Intl.DateTimeFormat,
): Intl.DateTimeFormat {
  let dtf = cache.get(key);
  if (!dtf) {
    dtf = create();
    if (cache.size >= 128) cache.clear();
    cache.set(key, dtf);
  }
  return dtf;
}

export function getZoneOffsetMinutesAt(zone: string, ms: number = Date.now()): number {
  const fixed = offsetZoneToMinutes(zone);
  if (fixed !== null) return fixed;
  try {
    const dtf = getCachedDtf(offsetDtfCache, zone, () =>
      new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        timeZoneName: 'shortOffset',
      }),
    );
    const parts = dtf.formatToParts(new Date(ms));
    const raw = parts.find((p) => p.type === 'timeZoneName')?.value ?? '';
    const m = /^GMT(?:([+-])(\d{1,2})(?::(\d{2}))?)?$/.exec(raw);
    if (!m || !m[1]) return 0;
    const mins = Number(m[2]) * 60 + Number(m[3] || 0);
    return m[1] === '-' ? -mins : mins;
  } catch {
    return 0;
  }
}

export function parseCustomTimezoneInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const low = trimmed.toLowerCase();
  if (low === 'exchange' || low === 'pepperstone' || low === 'broker' || low === 'mt5') {
    return EXCHANGE_TIMEZONE_ID;
  }
  if (
    low === 'utc' ||
    low === 'gmt' ||
    low === 'z' ||
    low === '0' ||
    low === '+0' ||
    low === '-0' ||
    low === 'utc+0' ||
    low === 'utc-0' ||
    low === 'gmt+0' ||
    low === 'gmt-0' ||
    low === '+00:00' ||
    low === '-00:00' ||
    low === 'utc+00:00'
  ) {
    return 'Etc/UTC';
  }

  // Matches "+5:30", "UTC+5:30", "GMT-04:00"
  const colonMatch = /^(?:(?:utc|gmt)\s*)?([+-])\s*(\d{1,2}):(\d{2})$/i.exec(trimmed);
  if (colonMatch) {
    const sign = colonMatch[1] === '-' ? -1 : 1;
    const hh = Number(colonMatch[2]);
    const mm = Number(colonMatch[3]);
    if (mm >= 60) return null;
    const total = sign * (hh * 60 + mm);
    if (total < MIN_OFFSET_MINUTES || total > MAX_OFFSET_MINUTES) return null;
    const candidate = minutesToOffsetZone(total);
    return isValidIanaOrOffsetZone(candidate) ? candidate : null;
  }

  // Matches "+0530", "UTC-0430"
  const compactMatch = /^(?:(?:utc|gmt)\s*)?([+-])\s*(\d{2})(\d{2})$/i.exec(trimmed);
  if (compactMatch) {
    const sign = compactMatch[1] === '-' ? -1 : 1;
    const hh = Number(compactMatch[2]);
    const mm = Number(compactMatch[3]);
    if (mm >= 60) return null;
    const total = sign * (hh * 60 + mm);
    if (total < MIN_OFFSET_MINUTES || total > MAX_OFFSET_MINUTES) return null;
    const candidate = minutesToOffsetZone(total);
    return isValidIanaOrOffsetZone(candidate) ? candidate : null;
  }

  // Matches "+5", "-4", "UTC+5.5", "GMT-3.5"
  const decMatch = /^(?:(?:utc|gmt)\s*)?([+-])\s*(\d{1,2})(?:\.(\d{1,2}))?$/i.exec(trimmed);
  if (decMatch) {
    const sign = decMatch[1] === '-' ? -1 : 1;
    const hoursFloat = Number(decMatch[3] ? `${decMatch[2]}.${decMatch[3]}` : decMatch[2]);
    if (!Number.isFinite(hoursFloat)) return null;
    const total = Math.round(sign * hoursFloat * 60);
    if (total < MIN_OFFSET_MINUTES || total > MAX_OFFSET_MINUTES) return null;
    const candidate = minutesToOffsetZone(total);
    return isValidIanaOrOffsetZone(candidate) ? candidate : null;
  }

  // Direct IANA lookup (case-insensitive)
  const direct = IANA_LOWER_MAP.get(low);
  if (direct && isValidIanaOrOffsetZone(direct)) {
    return normalizeTimezone(direct);
  }

  // Friendly city/abbreviation alias
  const alias = COMMON_TZ_ALIASES[low];
  if (alias && isValidIanaOrOffsetZone(alias)) {
    return normalizeTimezone(alias);
  }

  return null;
}

export function parseTargetClockTimeToOffset(rawTime: string, referenceUtcMs: number): string | null {
  const trimmed = rawTime.trim();
  if (!trimmed) return null;

  const m = /^(\d{1,2}):(\d{2})(?:\s*(am|pm))?$/i.exec(trimmed);
  if (!m) return null;

  let hh = Number(m[1]);
  const mm = Number(m[2]);
  const ampm = m[3]?.toLowerCase();

  if (mm < 0 || mm >= 60) return null;
  if (ampm) {
    if (hh < 1 || hh > 12) return null;
    if (ampm === 'am') {
      if (hh === 12) hh = 0;
    } else if (hh !== 12) {
      hh += 12;
    }
  } else if (hh < 0 || hh > 23) {
    return null;
  }

  const d = new Date(referenceUtcMs);
  const utcMinsRaw =
    d.getUTCHours() * 60 + d.getUTCMinutes() + (d.getUTCSeconds() >= 30 ? 1 : 0);
  const utcMins = utcMinsRaw % 1440;
  const targetMins = hh * 60 + mm;

  let diff = targetMins - utcMins;
  while (diff > MAX_OFFSET_MINUTES) diff -= 1440;
  while (diff < MIN_OFFSET_MINUTES) diff += 1440;

  if (diff < MIN_OFFSET_MINUTES || diff > MAX_OFFSET_MINUTES) return null;
  const zone = minutesToOffsetZone(diff);
  return isValidIanaOrOffsetZone(zone) ? zone : null;
}

export function getLocalSystemTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && isValidIanaOrOffsetZone(tz)) {
      return normalizeTimezone(tz);
    }
  } catch {
    // fallback
  }
  return 'Etc/UTC';
}

export function formatClockTime(ms: number, timeZone: string, withSeconds = true): string {
  const key = `${withSeconds ? '1' : '0'}:${timeZone}`;
  try {
    const dtf = getCachedDtf(clockDtfCache, key, () =>
      new Intl.DateTimeFormat('en-GB', {
        timeZone,
        hour: '2-digit',
        minute: '2-digit',
        ...(withSeconds ? { second: '2-digit' } : {}),
        hourCycle: 'h23',
      }),
    );
    return dtf.format(new Date(ms));
  } catch {
    const fallbackKey = `${withSeconds ? '1' : '0'}:UTC`;
    const fallback = getCachedDtf(clockDtfCache, fallbackKey, () =>
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'UTC',
        hour: '2-digit',
        minute: '2-digit',
        ...(withSeconds ? { second: '2-digit' } : {}),
        hourCycle: 'h23',
      }),
    );
    return fallback.format(new Date(ms));
  }
}

export function formatTimestampInZone(ms: number, timeZone: string): string {
  try {
    const dtf = getCachedDtf(timestampDtfCache, timeZone, () =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }),
    );
    const parts = dtf.formatToParts(new Date(ms));
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
  } catch {
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
  }
}

export function describeTimezoneChoice(choice: string, resolvedZone: string): string {
  if (choice === EXCHANGE_TIMEZONE_ID) {
    return `Exchange (${tzButtonLabel(resolvedZone)})`;
  }
  const norm = normalizeTimezone(choice);
  if (norm === 'Etc/UTC') return 'UTC';
  if (isOffsetTimezone(norm)) return `Custom (${tzButtonLabel(norm)})`;
  const preset = TIMEZONES.find((t) => t.value === norm);
  if (preset) return tzMenuLabel(norm, preset.label);
  const city = norm.split('/').pop()?.replace(/_/g, ' ') ?? norm;
  return tzMenuLabel(norm, city);
}

function formatIanaCityLabel(zone: string): string {
  const norm = normalizeTimezone(zone);
  if (norm === 'Etc/UTC') return 'UTC';
  const preset = TIMEZONES.find((t) => t.value === norm);
  if (preset) return preset.label;
  return norm.replace(/_/g, ' ');
}

function isCustomTimezoneChoice(choice: string): boolean {
  if (!choice || choice === EXCHANGE_TIMEZONE_ID) return false;
  const norm = normalizeTimezone(choice);
  if (isOffsetTimezone(norm)) return true;
  return !TIMEZONES.some((t) => t.value === norm);
}

export function createTimezonePicker(deps: TimezonePickerDeps): TimezonePickerHandle {
  const doc = deps.bottombarEl.ownerDocument;
  const localTz = getLocalSystemTimezone();
  const presetSet = new Set(TIMEZONES.map((t) => t.value));

  // Build floating popover outside chart overflow containers
  const popover = doc.createElement('div');
  popover.id = 'tz-popover';
  popover.className = 'tz-popover hidden';
  popover.setAttribute('role', 'dialog');
  popover.setAttribute('aria-label', 'Chart Timezone and Custom Time');

  popover.innerHTML = `
    <div class="tz-pop-header">
      <div class="tz-pop-title-wrap">
        <span class="tz-pop-title">Timezone</span>
        <span class="tz-pop-active-badge" id="tz-pop-active-badge">UTC</span>
      </div>
      <button type="button" class="tz-pop-close" id="tz-pop-close" title="Close">✕</button>
    </div>
    <div class="tz-pop-search-wrap">
      <input
        id="tz-search-input"
        class="tz-search-input"
        type="text"
        placeholder="Search city, IANA zone, or type offset (+5:30, -4, IST)..."
        autocomplete="off"
      />
    </div>
    <div class="tz-custom-box">
      <div class="tz-custom-top">
        <span class="tz-custom-heading">Custom Time</span>
        <div class="tz-custom-modes" role="tablist">
          <button type="button" class="tz-mode-btn active" data-mode="offset" role="tab" aria-selected="true">UTC Offset</button>
          <button type="button" class="tz-mode-btn" data-mode="clock" role="tab" aria-selected="false">Clock Time</button>
        </div>
      </div>
      <div class="tz-custom-row" id="tz-mode-offset-row">
        <input
          id="tz-custom-offset-input"
          class="tz-custom-input"
          type="text"
          placeholder="e.g. +5:30, -4, UTC+2"
          autocomplete="off"
        />
        <div class="tz-nudge-group">
          <button type="button" class="tz-nudge-btn" data-delta="-60" title="Subtract 1 hour">-1h</button>
          <button type="button" class="tz-nudge-btn" data-delta="-30" title="Subtract 30 min">-30m</button>
          <button type="button" class="tz-nudge-btn" data-delta="30" title="Add 30 min">+30m</button>
          <button type="button" class="tz-nudge-btn" data-delta="60" title="Add 1 hour">+1h</button>
        </div>
        <button type="button" id="tz-custom-apply-btn" class="tz-apply-btn">Apply</button>
      </div>
      <div class="tz-custom-row hidden" id="tz-mode-clock-row">
        <input
          id="tz-custom-time-input"
          class="tz-custom-input"
          type="text"
          placeholder="Target time e.g. 14:30 or 2:30 PM"
          autocomplete="off"
        />
        <button type="button" id="tz-custom-time-apply-btn" class="tz-apply-btn">Apply</button>
      </div>
      <div class="tz-custom-preview-row">
        <span id="tz-custom-preview" class="tz-custom-preview"></span>
        <span id="tz-custom-error" class="tz-custom-error hidden"></span>
      </div>
    </div>
    <div id="tz-pop-list" class="tz-pop-list"></div>
  `;

  doc.body.appendChild(popover);

  const activeBadgeEl = popover.querySelector<HTMLElement>('#tz-pop-active-badge')!;
  const closeBtn = popover.querySelector<HTMLButtonElement>('#tz-pop-close')!;
  const searchInput = popover.querySelector<HTMLInputElement>('#tz-search-input')!;
  const modeBtns = Array.from(popover.querySelectorAll<HTMLButtonElement>('.tz-mode-btn'));
  const offsetModeRow = popover.querySelector<HTMLElement>('#tz-mode-offset-row')!;
  const clockModeRow = popover.querySelector<HTMLElement>('#tz-mode-clock-row')!;
  const customOffsetInput = popover.querySelector<HTMLInputElement>('#tz-custom-offset-input')!;
  const customTimeInput = popover.querySelector<HTMLInputElement>('#tz-custom-time-input')!;
  const customApplyBtn = popover.querySelector<HTMLButtonElement>('#tz-custom-apply-btn')!;
  const customTimeApplyBtn = popover.querySelector<HTMLButtonElement>('#tz-custom-time-apply-btn')!;
  const customPreviewEl = popover.querySelector<HTMLElement>('#tz-custom-preview')!;
  const customErrorEl = popover.querySelector<HTMLElement>('#tz-custom-error')!;
  const listEl = popover.querySelector<HTMLElement>('#tz-pop-list')!;

  let isOpen = false;
  let customMode: 'offset' | 'clock' = 'offset';
  let clockTimer: number | null = null;

  function setCustomMode(mode: 'offset' | 'clock') {
    customMode = mode;
    for (const btn of modeBtns) {
      const active = btn.dataset.mode === mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }
    offsetModeRow.classList.toggle('hidden', mode !== 'offset');
    clockModeRow.classList.toggle('hidden', mode !== 'clock');
    customErrorEl.classList.add('hidden');
    customErrorEl.textContent = '';
    updateCustomPreview();
  }

  function showCustomError(msg: string | null) {
    if (!msg) {
      customErrorEl.classList.add('hidden');
      customErrorEl.textContent = '';
    } else {
      customErrorEl.classList.remove('hidden');
      customErrorEl.textContent = msg;
    }
  }

  function updateCustomPreview() {
    const nowMs = clockCorrection.now();
    if (customMode === 'offset') {
      const raw = customOffsetInput.value.trim();
      if (!raw) {
        const curResolved = deps.resolveZone(deps.getChoice());
        customPreviewEl.textContent = `Current: ${tzButtonLabel(curResolved)} (${formatClockTime(nowMs, curResolved)})`;
        return;
      }
      const parsed = parseCustomTimezoneInput(raw);
      if (!parsed) {
        customPreviewEl.textContent = 'Enter offset like +5:30, -4, UTC+2, or IANA zone';
        return;
      }
      const resolved = deps.resolveZone(parsed);
      customPreviewEl.textContent = `Preview: ${describeTimezoneChoice(parsed, resolved)} → ${formatClockTime(nowMs, resolved)}`;
    } else {
      const raw = customTimeInput.value.trim();
      if (!raw) {
        customPreviewEl.textContent = `UTC now: ${formatClockTime(nowMs, 'Etc/UTC')} — type target HH:MM`;
        return;
      }
      const parsed = parseTargetClockTimeToOffset(raw, nowMs);
      if (!parsed) {
        customPreviewEl.textContent = 'Enter 24h or 12h time (e.g. 10:30 or 2:45 PM)';
        return;
      }
      customPreviewEl.textContent = `Preview: ${tzButtonLabel(parsed)} → ${formatClockTime(nowMs, parsed)}`;
    }
  }

  function nudgeOffsetInput(deltaMinutes: number) {
    const raw = customOffsetInput.value.trim();
    let currentMins: number | null = null;
    if (raw) {
      const parsed = parseCustomTimezoneInput(raw);
      if (parsed) {
        currentMins = getZoneOffsetMinutesAt(deps.resolveZone(parsed), clockCorrection.now());
      }
    }
    if (currentMins === null) {
      currentMins = getZoneOffsetMinutesAt(deps.resolveZone(deps.getChoice()), clockCorrection.now());
    }
    const nextMins = Math.max(MIN_OFFSET_MINUTES, Math.min(MAX_OFFSET_MINUTES, currentMins + deltaMinutes));
    const nextZone = minutesToOffsetZone(nextMins);
    customOffsetInput.value = nextZone === 'Etc/UTC' ? '+00:00' : nextZone;
    showCustomError(null);
    updateCustomPreview();
  }

  function applyCustomOffset() {
    const parsed = parseCustomTimezoneInput(customOffsetInput.value);
    if (!parsed) {
      showCustomError('Invalid offset or timezone (use e.g. +5:30, -4, UTC+2, or Asia/Kolkata).');
      return;
    }
    showCustomError(null);
    deps.onSelect(parsed, { saveCustom: isCustomTimezoneChoice(parsed) });
    close();
  }

  function applyCustomClockTime() {
    const nowMs = clockCorrection.now();
    const parsed = parseTargetClockTimeToOffset(customTimeInput.value, nowMs);
    if (!parsed) {
      showCustomError('Invalid clock time (use e.g. 14:30 or 2:30 PM).');
      return;
    }
    showCustomError(null);
    deps.onSelect(parsed, { saveCustom: isCustomTimezoneChoice(parsed) });
    close();
  }

  function renderQuickChips() {
    const choice = deps.getChoice();
    const normChoice = choice === EXCHANGE_TIMEZONE_ID ? EXCHANGE_TIMEZONE_ID : normalizeTimezone(choice);
    const resolved = deps.resolveZone(choice);
    const customZones = deps.getCustomZones();

    deps.quickGroupEl.innerHTML = '';

    const chips: Array<{ id: string; label: string; title: string; removable?: boolean }> = [
      {
        id: 'Etc/UTC',
        label: 'UTC',
        title: 'Coordinated Universal Time (UTC)',
      },
      {
        id: EXCHANGE_TIMEZONE_ID,
        label: `Exchange (${tzButtonLabel(deps.resolveZone(EXCHANGE_TIMEZONE_ID))})`,
        title: `${deps.getBrokerLabel?.() || 'Broker'} MT5 Server Time`,
      },
    ];

    if (localTz !== 'Etc/UTC') {
      chips.push({
        id: localTz,
        label: `Local (${tzButtonLabel(localTz)})`,
        title: `System Local Timezone (${localTz})`,
      });
    }

    for (const cz of customZones.slice(0, 4)) {
      const normCz = normalizeTimezone(cz);
      if (normCz === 'Etc/UTC' || normCz === localTz) continue;
      chips.push({
        id: normCz,
        label: isOffsetTimezone(normCz) ? tzButtonLabel(normCz) : formatIanaCityLabel(normCz),
        title: `Saved Custom Timezone (${describeTimezoneChoice(normCz, deps.resolveZone(normCz))})`,
        removable: true,
      });
    }

    // If current choice is a preset city (like New York or London) or unsaved custom, ensure user sees active chip or custom pill
    const activeInChips = chips.some((c) => c.id === normChoice);
    if (!activeInChips && isCustomTimezoneChoice(normChoice)) {
      chips.push({
        id: normChoice,
        label: isOffsetTimezone(normChoice) ? tzButtonLabel(normChoice) : formatIanaCityLabel(normChoice),
        title: `Active Custom Timezone (${describeTimezoneChoice(normChoice, resolved)})`,
        removable: false,
      });
    }

    for (const c of chips) {
      const wrap = doc.createElement('span');
      wrap.className = `tz-quick-chip-wrap${c.id === normChoice ? ' active' : ''}`;

      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = `tz-quick-chip${c.id === normChoice ? ' active' : ''}`;
      btn.textContent = c.label;
      btn.title = c.title;
      btn.addEventListener('click', () => {
        deps.onSelect(c.id);
      });
      wrap.appendChild(btn);

      if (c.removable) {
        const del = doc.createElement('button');
        del.type = 'button';
        del.className = 'tz-quick-remove';
        del.title = `Remove ${c.label}`;
        del.textContent = '×';
        del.addEventListener('click', (ev) => {
          ev.stopPropagation();
          deps.onRemoveCustom(c.id);
        });
        wrap.appendChild(del);
      }

      deps.quickGroupEl.appendChild(wrap);
    }

    const customBtn = doc.createElement('button');
    customBtn.type = 'button';
    customBtn.className = 'tz-quick-chip tz-quick-add';
    customBtn.textContent = '+ Custom';
    customBtn.title = 'Set custom UTC offset or custom clock time';
    customBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      open('custom');
    });
    deps.quickGroupEl.appendChild(customBtn);
  }

  function renderClockAndButton() {
    const choice = deps.getChoice();
    const resolved = deps.resolveZone(choice);
    const nowMs = clockCorrection.now();

    deps.clockTextEl.textContent = formatClockTime(nowMs, resolved, true);
    if (choice === EXCHANGE_TIMEZONE_ID) {
      deps.labelTextEl.textContent = `Exchange (${tzButtonLabel(resolved)})`;
    } else if (isOffsetTimezone(normalizeTimezone(choice))) {
      deps.labelTextEl.textContent = `${tzButtonLabel(resolved)} · Custom`;
    } else {
      deps.labelTextEl.textContent = tzButtonLabel(resolved);
    }

    deps.pickerBtn.title = `Timezone: ${describeTimezoneChoice(choice, resolved)} — Click to change or set custom time`;
    activeBadgeEl.textContent = describeTimezoneChoice(choice, resolved);

    if (isOpen) {
      updateCustomPreview();
      for (const timeNode of listEl.querySelectorAll<HTMLElement>('[data-tz-preview]')) {
        const zone = timeNode.dataset.tzPreview;
        if (zone) {
          timeNode.textContent = formatClockTime(nowMs, deps.resolveZone(zone), false);
        }
      }
    }
  }

  function buildCatalogRows(query: string): Array<{
    section: string;
    value: string;
    label: string;
    removable?: boolean;
    saveCustom?: boolean;
  }> {
    const q = query.trim().toLowerCase();
    const rows: Array<{
      section: string;
      value: string;
      label: string;
      removable?: boolean;
      saveCustom?: boolean;
    }> = [];
    const nowMs = clockCorrection.now();
    const nowDate = new Date(nowMs);

    // If user typed a valid custom offset / time directly in the search box, surface it first
    if (q) {
      const parsedSearch = parseCustomTimezoneInput(query);
      if (parsedSearch && isOffsetTimezone(parsedSearch)) {
        rows.push({
          section: 'Custom Match',
          value: parsedSearch,
          label: `Use custom offset ${tzButtonLabel(parsedSearch)}`,
          saveCustom: true,
        });
      } else {
        const parsedClock = parseTargetClockTimeToOffset(query, nowMs);
        if (parsedClock) {
          rows.push({
            section: 'Custom Match',
            value: parsedClock,
            label: `Set clock to ${query.trim()} (${tzButtonLabel(parsedClock)})`,
            saveCustom: true,
          });
        }
      }
    }

    const customZones = deps.getCustomZones();
    const activeChoice = deps.getChoice();
    const normActive =
      activeChoice === EXCHANGE_TIMEZONE_ID ? EXCHANGE_TIMEZONE_ID : normalizeTimezone(activeChoice);

    const customCandidates = new Set<string>(customZones.map((z) => normalizeTimezone(z)));
    if (isCustomTimezoneChoice(normActive)) {
      customCandidates.add(normActive);
    }

    for (const cz of customCandidates) {
      const label = isOffsetTimezone(cz)
        ? `${tzButtonLabel(cz)} (Custom Offset)`
        : `${tzMenuLabel(cz, formatIanaCityLabel(cz))}`;
      const hay = `${cz} ${label}`.toLowerCase();
      if (!q || hay.includes(q)) {
        rows.push({
          section: 'Saved Custom',
          value: cz,
          label,
          removable: customZones.map((z) => normalizeTimezone(z)).includes(cz),
        });
      }
    }

    const quickEntries: Array<{ value: string; label: string; keywords: string }> = [
      {
        value: 'Etc/UTC',
        label: 'UTC',
        keywords: 'utc gmt coordinated universal time 0',
      },
      {
        value: EXCHANGE_TIMEZONE_ID,
        label: `${tzMenuLabel(
          deps.resolveZone(EXCHANGE_TIMEZONE_ID),
          `Exchange — ${deps.getBrokerLabel?.() || 'Broker'} MT5`,
        )}`,
        keywords: `exchange ${(deps.getBrokerLabel?.() || '').toLowerCase()} pepperstone mt5 broker server eet eest`,
      },
    ];
    if (localTz !== 'Etc/UTC') {
      quickEntries.push({
        value: localTz,
        label: `${tzMenuLabel(localTz, `Local — ${formatIanaCityLabel(localTz)}`)}`,
        keywords: `local system ${localTz} ${tzOffset(localTz, nowDate)}`,
      });
    }

    for (const item of quickEntries) {
      const hay = `${item.value} ${item.label} ${item.keywords}`.toLowerCase();
      if (!q || q.split(/\s+/).every((part) => hay.includes(part))) {
        rows.push({
          section: 'Quick',
          value: item.value,
          label: item.label,
        });
      }
    }

    // Standard Vela/TradingView presets
    const aliasByZone = new Map<string, string[]>();
    for (const [alias, target] of Object.entries(COMMON_TZ_ALIASES)) {
      const list = aliasByZone.get(target) ?? [];
      list.push(alias);
      aliasByZone.set(target, list);
    }

    for (const t of TIMEZONES) {
      if (t.value === 'Etc/UTC') continue;
      const offsetStr = tzOffset(t.value, nowDate);
      const label = tzMenuLabel(t.value, t.label);
      const aliases = (aliasByZone.get(t.value) ?? []).join(' ');
      const hay = `${t.value} ${t.label} ${offsetStr} ${label} ${aliases}`.toLowerCase();
      if (!q || q.split(/\s+/).every((part) => hay.includes(part))) {
        rows.push({
          section: 'World Timezones',
          value: t.value,
          label,
        });
      }
    }

    // When searching, also surface any matching system IANA timezone not in the 52 presets
    if (q) {
      let extraCount = 0;
      for (const iana of ALL_IANA_ZONES) {
        const norm = normalizeTimezone(iana);
        if (presetSet.has(norm) || norm === localTz || customCandidates.has(norm)) continue;
        const offsetStr = tzOffset(norm, nowDate);
        const city = norm.replace(/_/g, ' ');
        const hay = `${norm} ${city} ${offsetStr}`.toLowerCase();
        if (q.split(/\s+/).every((part) => hay.includes(part))) {
          rows.push({
            section: 'More IANA Zones',
            value: norm,
            label: tzMenuLabel(norm, city),
            saveCustom: true,
          });
          extraCount += 1;
          if (extraCount >= 40) break;
        }
      }
    }

    return rows;
  }

  function renderList() {
    const query = searchInput.value;
    const rows = buildCatalogRows(query);
    const activeChoice = deps.getChoice();
    const normActive =
      activeChoice === EXCHANGE_TIMEZONE_ID ? EXCHANGE_TIMEZONE_ID : normalizeTimezone(activeChoice);
    const nowMs = clockCorrection.now();

    listEl.innerHTML = '';
    if (rows.length === 0) {
      const empty = doc.createElement('div');
      empty.className = 'tz-pop-empty';
      empty.textContent = 'No matching timezone. Use Custom Time above (e.g. +5:30 or 14:30).';
      listEl.appendChild(empty);
      return;
    }

    let currentSection = '';
    for (const r of rows) {
      if (r.section !== currentSection) {
        currentSection = r.section;
        const sec = doc.createElement('div');
        sec.className = 'tz-pop-section';
        sec.textContent = currentSection;
        listEl.appendChild(sec);
      }

      const rowBtn = doc.createElement('div');
      const isSelected = r.value === normActive;
      rowBtn.className = `tz-pop-row${isSelected ? ' active' : ''}`;
      rowBtn.setAttribute('role', 'button');
      rowBtn.tabIndex = 0;

      const left = doc.createElement('span');
      left.className = 'tz-pop-row-label';
      left.textContent = r.label;

      const right = doc.createElement('span');
      right.className = 'tz-pop-row-right';

      const timePreview = doc.createElement('span');
      timePreview.className = 'tz-pop-row-time';
      timePreview.dataset.tzPreview = r.value;
      timePreview.textContent = formatClockTime(nowMs, deps.resolveZone(r.value), false);
      right.appendChild(timePreview);

      if (r.removable) {
        const rmBtn = doc.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'tz-pop-row-del';
        rmBtn.title = 'Remove saved custom timezone';
        rmBtn.textContent = '×';
        rmBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          deps.onRemoveCustom(r.value);
          renderList();
        });
        right.appendChild(rmBtn);
      }

      if (isSelected) {
        const chk = doc.createElement('span');
        chk.className = 'tz-pop-row-check';
        chk.textContent = '✓';
        right.appendChild(chk);
      }

      rowBtn.append(left, right);
      const selectRow = () => {
        deps.onSelect(r.value, { saveCustom: Boolean(r.saveCustom) });
        close();
      };
      rowBtn.addEventListener('click', selectRow);
      rowBtn.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          selectRow();
        }
      });

      listEl.appendChild(rowBtn);
    }
  }

  function positionPopover() {
    const rect = deps.pickerBtn.getBoundingClientRect();
    const popW = Math.min(360, window.innerWidth - 16);
    const maxH = Math.min(480, window.innerHeight - 64);
    popover.style.width = `${popW}px`;
    popover.style.maxHeight = `${maxH}px`;

    const left = Math.max(8, Math.min(rect.right - popW, window.innerWidth - popW - 8));
    popover.style.left = `${left}px`;
    popover.style.bottom = `${Math.max(8, window.innerHeight - rect.top + 6)}px`;
  }

  function open(focusMode: 'search' | 'custom' = 'search') {
    isOpen = true;
    searchInput.value = '';
    showCustomError(null);
    const curChoice = deps.getChoice();
    const resolved = deps.resolveZone(curChoice);
    const mins = getZoneOffsetMinutesAt(resolved, clockCorrection.now());
    customOffsetInput.value = mins === 0 ? '+00:00' : minutesToOffsetZone(mins);
    customTimeInput.value = formatClockTime(clockCorrection.now(), resolved, false);

    popover.classList.remove('hidden');
    deps.pickerBtn.setAttribute('aria-expanded', 'true');
    renderClockAndButton();
    renderList();
    positionPopover();
    if (focusMode === 'custom') {
      if (customMode === 'offset') {
        customOffsetInput.focus();
        customOffsetInput.select();
      } else {
        customTimeInput.focus();
        customTimeInput.select();
      }
    } else {
      searchInput.focus();
    }
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    popover.classList.add('hidden');
    deps.pickerBtn.setAttribute('aria-expanded', 'false');
    deps.chart.renderer.focus();
  }

  function toggle() {
    if (isOpen) close();
    else open('search');
  }

  function refresh() {
    renderQuickChips();
    renderClockAndButton();
    if (isOpen) renderList();
  }

  function startClock() {
    const tick = () => {
      renderClockAndButton();
      const now = clockCorrection.now();
      const delay = 1005 - (((now % 1000) + 1000) % 1000);
      clockTimer = window.setTimeout(tick, Math.max(120, Math.min(1050, delay)));
    };
    tick();
  }

  deps.pickerBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggle();
  });

  closeBtn.addEventListener('click', close);
  searchInput.addEventListener('input', renderList);
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    } else if (e.key === 'Enter') {
      const firstRow = listEl.querySelector<HTMLElement>('.tz-pop-row');
      firstRow?.click();
    }
  });

  for (const btn of modeBtns) {
    btn.addEventListener('click', () => {
      setCustomMode(btn.dataset.mode === 'clock' ? 'clock' : 'offset');
    });
  }

  for (const nudgeBtn of popover.querySelectorAll<HTMLButtonElement>('.tz-nudge-btn')) {
    nudgeBtn.addEventListener('click', () => {
      const delta = Number(nudgeBtn.dataset.delta || 0);
      if (Number.isFinite(delta) && delta !== 0) nudgeOffsetInput(delta);
    });
  }

  customOffsetInput.addEventListener('input', () => {
    showCustomError(null);
    updateCustomPreview();
  });
  customOffsetInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      applyCustomOffset();
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
  });

  customTimeInput.addEventListener('input', () => {
    showCustomError(null);
    updateCustomPreview();
  });
  customTimeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      applyCustomClockTime();
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
  });

  customApplyBtn.addEventListener('click', applyCustomOffset);
  customTimeApplyBtn.addEventListener('click', applyCustomClockTime);

  const onPointerDown = (e: PointerEvent) => {
    if (!isOpen) return;
    const target = e.target as Node;
    if (!popover.contains(target) && !deps.pickerBtn.contains(target)) {
      close();
    }
  };
  const onResize = () => {
    if (isOpen) positionPopover();
  };

  doc.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('resize', onResize);

  refresh();
  startClock();

  return {
    open,
    close,
    toggle,
    refresh,
    destroy: () => {
      if (clockTimer !== null) {
        clearTimeout(clockTimer);
        clockTimer = null;
      }
      doc.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('resize', onResize);
      popover.remove();
    },
  };
}
