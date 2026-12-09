import type {
  DrawingTypeKey,
  IndicatorHandle,
  LineStyle,
  OHLCV,
  SerializedDrawing,
  Vela,
  VisibleRangePreset,
} from '@luxalgo/vela';
import {
  api,
  type AIActionLog,
  type AISettings,
  type AIToolCall,
  type AIToolResultItem,
  type Mt5Status,
  type SavedIndicator,
  type SavedSkill,
  type WatchlistFlagColor,
  type WatchlistItem,
} from './api';
import { flashButtonConfirm, showAppToast } from './buttonFeedback';
import { normalizeTimeframeId } from './timeframePicker';

export interface AIAssistantDeps {
  chart: Vela;
  switchMarket: (symbol: string, timeframe: string) => Promise<void>;
  resetChartView: () => void;
  getActiveMarket: () => { symbol: string; timeframe: string };
  getTimezone?: () => string;
  getMt5Status: () => Mt5Status | null;
  getWatchlist: () => string[];
  getWatchlistStructure?: () => {
    active_list_name: string;
    lists: Array<{ id: string; name: string; count: number }>;
    items: WatchlistItem[];
    symbols: string[];
  };
  addWatchlistSymbol: (
    symbol: string,
    opts?: { section?: string; flag?: WatchlistFlagColor | null; label?: string },
  ) => Promise<boolean>;
  removeWatchlistSymbol: (symbol: string) => Promise<void>;
  addWatchlistSection?: (title: string, opts?: { beforeSymbol?: string }) => Promise<boolean>;
  setWatchlistFlag?: (symbol: string, flag: WatchlistFlagColor | null) => Promise<boolean>;
  setWatchlistLabel?: (symbol: string, label: string) => Promise<boolean>;
  moveWatchlistSymbol?: (
    symbol: string,
    opts: { section?: string; beforeSymbol?: string },
  ) => Promise<boolean>;
  getSavedIndicators: () => SavedIndicator[];
  getActiveHandles: () => Map<string, IndicatorHandle>;
  applyIndicatorByAI: (payload: {
    id?: string;
    name: string;
    code: string;
    visible?: boolean;
  }) => Promise<{ ok: boolean; id?: string; error?: string }>;
  removeIndicatorByAI: (id: string) => Promise<boolean>;
  toggleIndicatorVisibilityByAI: (id: string, visible: boolean) => Promise<boolean>;
  flushDrawingsSave: () => void;
  syncReplayUI: () => void;
  setReplayArmed: (armed: boolean) => void;
  getLatestBar: () => OHLCV | null;
  getNewsContext?: () => {
    active_sources: string[];
    hours: number;
    pair_only: boolean;
    category: string;
    item_count: number;
  };
  onRequestOpen?: () => void;
  onRequestClose?: () => void;
}

export interface AIAssistantHandle {
  setOpen: (open: boolean, persist?: boolean) => void;
  openAndPrompt: (payload: {
    prompt: string;
    imageDataUrl?: string | null;
    autoSend?: boolean;
  }) => void;
}

function byId<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderSimpleMarkdown(md: string): string {
  const codeBlocks: string[] = [];
  let work = md.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_m, _lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre><code>${escapeHtml(code.trimEnd())}</code></pre>`);
    return `\u0000CODE${idx}\u0000`;
  });

  work = escapeHtml(work);
  work = work.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  work = work.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

  const lines = work.split('\n');
  const out: string[] = [];
  let inList = false;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const listMatch = /^[-*]\s+(.+)$/.exec(line.trim());
    if (listMatch) {
      if (!inList) {
        out.push('<ul>');
        inList = true;
      }
      out.push(`<li>${listMatch[1]}</li>`);
      continue;
    }
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
    if (!line.trim()) {
      out.push('<br>');
    } else if (/^###\s+(.+)$/.test(line.trim())) {
      out.push(`<div><strong>${line.trim().replace(/^###\s+/, '')}</strong></div>`);
    } else if (/^##\s+(.+)$/.test(line.trim())) {
      out.push(`<div><strong>${line.trim().replace(/^##\s+/, '')}</strong></div>`);
    } else {
      out.push(`<div>${line}</div>`);
    }
  }
  if (inList) out.push('</ul>');

  let html = out.join('');
  html = html.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => codeBlocks[Number(i)] ?? '');
  return html;
}

function formatUtc(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
}

function waitAnimationFrames(count = 2): Promise<void> {
  return new Promise((resolve) => {
    let rem = count;
    const step = () => {
      rem -= 1;
      if (rem <= 0) resolve();
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

const SNAPSHOT_MAX_WIDTH = 1280;
const SNAPSHOT_JPEG_QUALITY = 0.82;

function captureChartSnapshotDataUrl(chart: Vela): string | null {
  try {
    const canvas = chart.renderer.screenshotCanvas();
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) return null;

    const scale = canvas.width > SNAPSHOT_MAX_WIDTH ? SNAPSHOT_MAX_WIDTH / canvas.width : 1;
    const targetWidth = Math.max(1, Math.round(canvas.width * scale));
    const targetHeight = Math.max(1, Math.round(canvas.height * scale));

    const offscreen = document.createElement('canvas');
    offscreen.width = targetWidth;
    offscreen.height = targetHeight;
    const ctx = offscreen.getContext('2d');
    if (!ctx) {
      return canvas.toDataURL('image/jpeg', SNAPSHOT_JPEG_QUALITY);
    }
    const cfg = chart.renderer.getConfig() as { layout?: { background?: string } } | null;
    ctx.fillStyle = cfg?.layout?.background || '#ffffff';
    ctx.fillRect(0, 0, targetWidth, targetHeight);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(canvas, 0, 0, targetWidth, targetHeight);
    return offscreen.toDataURL('image/jpeg', SNAPSHOT_JPEG_QUALITY);
  } catch {
    return null;
  }
}

function roundPrice(val: number, digits?: number): number {
  if (typeof digits === 'number' && Number.isInteger(digits) && digits >= 0 && digits <= 10) {
    return Number(val.toFixed(digits));
  }
  return val;
}

function formatCompactBarsPayload(
  res: { symbol: string; tf: string; digits: number; bars: Array<{ time: number; open: number; high: number; low: number; close: number; volume?: number }> },
  includeVolume: boolean,
): Record<string, any> {
  const bars = Array.isArray(res.bars) ? res.bars : [];
  if (bars.length === 0) {
    return {
      symbol: res.symbol,
      timeframe: res.tf,
      digits: res.digits,
      count: 0,
      columns: [],
      rows: [],
    };
  }

  let highBar = bars[0];
  let lowBar = bars[0];
  const columns = includeVolume ? ['time_ms', 'o', 'h', 'l', 'c', 'v'] : ['time_ms', 'o', 'h', 'l', 'c'];
  const rows: Array<number[]> = [];

  for (const b of bars) {
    if (b.high > highBar.high) highBar = b;
    if (b.low < lowBar.low) lowBar = b;
    const row = [
      b.time,
      roundPrice(b.open, res.digits),
      roundPrice(b.high, res.digits),
      roundPrice(b.low, res.digits),
      roundPrice(b.close, res.digits),
    ];
    if (includeVolume) {
      row.push(b.volume ?? 0);
    }
    rows.push(row);
  }

  return {
    symbol: res.symbol,
    timeframe: res.tf,
    digits: res.digits,
    count: rows.length,
    oldest_ms: bars[0].time,
    oldest_utc: formatUtc(bars[0].time),
    newest_ms: bars[bars.length - 1].time,
    newest_utc: formatUtc(bars[bars.length - 1].time),
    period_high: roundPrice(highBar.high, res.digits),
    period_high_ms: highBar.time,
    period_high_utc: formatUtc(highBar.time),
    period_low: roundPrice(lowBar.low, res.digits),
    period_low_ms: lowBar.time,
    period_low_utc: formatUtc(lowBar.time),
    latest_close: roundPrice(bars[bars.length - 1].close, res.digits),
    columns,
    rows,
  };
}

export function initAIAssistant(deps: AIAssistantDeps): AIAssistantHandle {
  const ui = {
    panel: byId<HTMLElement>('ai-panel'),
    closeBtn: byId<HTMLButtonElement>('ai-close-btn'),
    newChatBtn: byId<HTMLButtonElement>('ai-new-chat-btn'),
    skillsBtn: byId<HTMLButtonElement>('ai-skills-btn'),
    keyToggleBtn: byId<HTMLButtonElement>('ai-key-toggle-btn'),

    modelSelect: byId<HTMLSelectElement>('ai-model-select'),
    thinkingSelect: byId<HTMLSelectElement>('ai-thinking-select'),
    customModelRow: byId<HTMLDivElement>('ai-custom-model-row'),
    customModelInput: byId<HTMLInputElement>('ai-custom-model-input'),
    customModelSaveBtn: byId<HTMLButtonElement>('ai-custom-model-save'),

    keyBox: byId<HTMLDivElement>('ai-key-box'),
    keyStatus: byId<HTMLSpanElement>('ai-key-status'),
    keyInput: byId<HTMLInputElement>('ai-key-input'),
    keySaveBtn: byId<HTMLButtonElement>('ai-key-save-btn'),
    keyClearBtn: byId<HTMLButtonElement>('ai-key-clear-btn'),

    skillsStrip: byId<HTMLDivElement>('ai-skills-strip'),
    messages: byId<HTMLDivElement>('ai-messages'),

    snapshotPreview: byId<HTMLDivElement>('ai-snapshot-preview'),
    snapshotImg: byId<HTMLImageElement>('ai-snapshot-img'),
    snapshotRemoveBtn: byId<HTMLButtonElement>('ai-snapshot-remove-btn'),
    snapshotBtn: byId<HTMLButtonElement>('ai-snapshot-btn'),
    newsBtn: byId<HTMLButtonElement>('ai-news-btn'),
    busyLabel: byId<HTMLSpanElement>('ai-busy-label'),
    promptInput: byId<HTMLTextAreaElement>('ai-prompt-input'),
    sendBtn: byId<HTMLButtonElement>('ai-send-btn'),

    // Skills Modal
    skillsModal: byId<HTMLDivElement>('skills-modal'),
    skillsModalClose: byId<HTMLButtonElement>('skills-modal-close'),
    skillNewBtn: byId<HTMLButtonElement>('skill-new-btn'),
    skillSavedList: byId<HTMLDivElement>('skill-saved-list'),
    skillNameInput: byId<HTMLInputElement>('skill-name-input'),
    skillDescInput: byId<HTMLInputElement>('skill-desc-input'),
    skillInstructionsInput: byId<HTMLTextAreaElement>('skill-instructions-input'),
    skillErrorBox: byId<HTMLDivElement>('skill-error-box'),
    skillSaveBtn: byId<HTMLButtonElement>('skill-save-btn'),
  };

  let settings: AISettings | null = null;
  let savedSkills: SavedSkill[] = [];
  let editingSkillId: string | null = null;
  let sessionId: string | null = null;
  let pendingSnapshotDataUrl: string | null = null;
  let busy = false;
  let activeAbort: AbortController | null = null;
  let hydrated = false;
  let hydratePromise: Promise<void> | null = null;

  function ensureHydrated(): Promise<void> {
    if (hydrated) return Promise.resolve();
    if (!hydratePromise) {
      hydratePromise = Promise.all([api.getAISettings(), api.getSkills()])
        .then(([loadedSettings, loadedSkills]) => {
          settings = loadedSettings;
          savedSkills = loadedSkills.skills;
          hydrated = true;
          syncSettingsUI();
          renderSkillsStrip();
          if (!ui.skillsModal.classList.contains('hidden')) {
            renderSavedSkillsList();
          }
        })
        .catch(() => {
          hydrated = true;
        })
        .finally(() => {
          hydratePromise = null;
        });
    }
    return hydratePromise;
  }

  function selectedModelId(): string {
    if (ui.modelSelect.value === '__custom__') {
      return ui.customModelInput.value.trim() || 'gemini-4-hydrogen';
    }
    return ui.modelSelect.value || 'gemini-4-hydrogen';
  }

  function selectedThinkingLevel(): string {
    return ui.thinkingSelect.value || 'XHIGH';
  }

  function setPanelOpen(open: boolean, persist = true): void {
    ui.panel.classList.toggle('hidden', !open);
    if (open) {
      void ensureHydrated();
    }
    if (persist && settings) {
      settings.panel_open = open;
      void api.saveAISettings({ panel_open: open }).catch(() => null);
    }
    requestAnimationFrame(() => deps.chart.resize());
  }

  function syncSettingsUI(): void {
    if (!settings) return;

    // Populate model selector
    ui.modelSelect.innerHTML = '';
    const presetIds = new Set<string>();
    for (const m of settings.available_models) {
      presetIds.add(m.id);
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = `${m.label} (${m.tier})`;
      ui.modelSelect.appendChild(opt);
    }
    const customOpt = document.createElement('option');
    customOpt.value = '__custom__';
    customOpt.textContent = 'Custom Model ID...';
    ui.modelSelect.appendChild(customOpt);

    if (presetIds.has(settings.model)) {
      ui.modelSelect.value = settings.model;
      ui.customModelRow.classList.add('hidden');
    } else {
      ui.modelSelect.value = '__custom__';
      ui.customModelInput.value = settings.model;
      ui.customModelRow.classList.remove('hidden');
    }

    ui.thinkingSelect.value = settings.thinking_level || 'XHIGH';

    if (settings.has_api_key) {
      ui.keyStatus.textContent = `Key saved locally (${settings.api_key_masked})`;
      ui.keyClearBtn.classList.remove('hidden');
      ui.keyToggleBtn.classList.remove('active');
    } else {
      ui.keyStatus.textContent = 'Paste your Google AI Studio API key (free tier works with Hydrogen)';
      ui.keyClearBtn.classList.add('hidden');
      ui.keyBox.classList.remove('hidden');
      ui.keyToggleBtn.classList.add('active');
    }
  }

  function renderSkillsStrip(): void {
    ui.skillsStrip.innerHTML = '';
    const activeSet = new Set(settings?.active_skill_ids ?? []);

    if (savedSkills.length === 0) {
      const hint = document.createElement('span');
      hint.style.cssText = 'font-size:11px;color:var(--text-secondary);';
      hint.textContent = 'No skills yet';
      const addBtn = document.createElement('button');
      addBtn.className = 'ai-skill-chip';
      addBtn.textContent = '+ Add Skill';
      addBtn.addEventListener('click', () => openSkillsModal(null));
      ui.skillsStrip.append(hint, addBtn);
      return;
    }

    for (const sk of savedSkills) {
      const chip = document.createElement('button');
      chip.type = 'button';
      const isActive = activeSet.has(sk.id);
      chip.className = `ai-skill-chip${isActive ? ' active' : ''}`;
      chip.title = sk.description || sk.name;
      chip.textContent = `${isActive ? '✓ ' : ''}${sk.name}`;
      chip.addEventListener('click', async () => {
        if (!settings) return;
        const next = new Set(settings.active_skill_ids);
        if (next.has(sk.id)) next.delete(sk.id);
        else next.add(sk.id);
        settings = await api.saveAISettings({ active_skill_ids: Array.from(next) });
        renderSkillsStrip();
      });
      ui.skillsStrip.appendChild(chip);
    }
  }

  function renderEmptyStateIfNeeded(): void {
    if (ui.messages.children.length > 0) return;
    const empty = document.createElement('div');
    empty.className = 'ai-empty';
    empty.innerHTML = `
      <strong>RawCharting Gemini Copilot</strong><br>
      Default: <code>gemini-4-hydrogen</code> at <code>XHIGH</code> thinking.<br><br>
      Try asking:<br>
      • <em>"Switch to GBPJPY 1h, take a snapshot and mark key SNR levels"</em><br>
      • <em>"Analyze the current chart and draw a trendline or supply box"</em><br>
      • <em>"Write and add an EMA 20/50 Pine v5 indicator"</em><br>
      • <em>"Use @YourSkillName on XAUUSD 4h"</em>
    `;
    ui.messages.appendChild(empty);
  }

  function appendUserMessage(text: string, snapshotUrl?: string | null): void {
    ui.messages.querySelector('.ai-empty')?.remove();
    const msg = document.createElement('div');
    msg.className = 'ai-msg user';
    if (snapshotUrl) {
      const img = document.createElement('img');
      img.className = 'ai-msg-img';
      img.src = snapshotUrl;
      img.alt = 'Chart snapshot';
      msg.appendChild(img);
    }
    const body = document.createElement('div');
    body.textContent = text;
    msg.appendChild(body);
    ui.messages.appendChild(msg);
    ui.messages.scrollTop = ui.messages.scrollHeight;
  }

  function appendAssistantMessage(payload: {
    text: string;
    thoughts?: string;
    actions?: AIActionLog[];
    notice?: string;
    isError?: boolean;
  }): void {
    ui.messages.querySelector('.ai-empty')?.remove();
    const msg = document.createElement('div');
    msg.className = `ai-msg ${payload.isError ? 'error' : 'assistant'}`;

    if (payload.notice && payload.notice.trim()) {
      const noticeChip = document.createElement('div');
      noticeChip.className = 'ai-action-chip';
      noticeChip.textContent = payload.notice.trim();
      msg.appendChild(noticeChip);
    }

    if (payload.actions && payload.actions.length > 0) {
      const trace = document.createElement('div');
      trace.className = 'ai-actions-trace';
      for (const a of payload.actions) {
        const chip = document.createElement('span');
        chip.className = `ai-action-chip${a.ok ? '' : ' fail'}`;
        const labelArg =
          a.args?.symbol ||
          a.args?.timeframe ||
          a.args?.query ||
          a.args?.type ||
          a.args?.action ||
          (Array.isArray(a.args?.drawings) ? `${a.args.drawings.length}` : '');
        chip.textContent = `${a.ok ? '✓' : '✕'} ${a.name}${labelArg ? `(${labelArg})` : ''}`;
        trace.appendChild(chip);
      }
      msg.appendChild(trace);
    }

    if (payload.thoughts && payload.thoughts.trim()) {
      const details = document.createElement('details');
      details.className = 'ai-thought-box';
      const summary = document.createElement('summary');
      summary.textContent = 'Model Thinking';
      const thoughtBody = document.createElement('div');
      thoughtBody.className = 'ai-thought-body';
      thoughtBody.textContent = payload.thoughts.trim();
      details.append(summary, thoughtBody);
      msg.appendChild(details);
    }

    const body = document.createElement('div');
    body.className = 'ai-msg-body';
    if (payload.isError) {
      body.textContent = payload.text;
    } else {
      body.innerHTML = renderSimpleMarkdown(payload.text);
    }
    msg.appendChild(body);

    ui.messages.appendChild(msg);
    ui.messages.scrollTop = ui.messages.scrollHeight;
  }

  function buildChartContext(): Record<string, any> {
    const mkt = deps.getActiveMarket();
    const vr = deps.chart.getVisibleRange();
    const mt5 = deps.getMt5Status();
    const latest = deps.getLatestBar();
    const activeHandles = deps.getActiveHandles();
    const indicators: string[] = [];
    for (const h of activeHandles.values()) {
      indicators.push(`${h.title}${h.visible ? '' : ' (hidden)'}`);
    }
    for (const nativeId of deps.chart.presentNativeIndicators()) {
      indicators.push(nativeId);
    }

    return {
      symbol: mkt.symbol,
      timeframe: mkt.timeframe,
      timezone: deps.getTimezone?.() || (deps.chart.renderer.getConfig() as any)?.timeScale?.timezone || 'Etc/UTC',
      mt5_status: mt5?.connected
        ? `Connected (${mt5.broker_name ?? mt5.company ?? 'MT5'} · ${mt5.server ?? 'Server'})`
        : (mt5?.message ?? 'Disconnected'),
      visible_from_ms: vr?.from ?? null,
      visible_to_ms: vr?.to ?? null,
      visible_from_utc: formatUtc(vr?.from),
      visible_to_utc: formatUtc(vr?.to),
      latest_bar: latest,
      indicators,
      drawing_count: deps.chart.drawings.all().length,
      watchlist: deps.getWatchlist(),
      replay: deps.chart.replay.state,
      ...(deps.getNewsContext ? { news: deps.getNewsContext() } : {}),
    };
  }

  function createChartDrawingFromArgs(
    spec: Record<string, any>,
    fallbackTime: number,
  ):
    | { ok: true; drawing: { id: string; type: string; anchors: Array<{ time: number; price: number }>; text?: string } }
    | { ok: false; error: string } {
    if (!spec || typeof spec !== 'object') {
      return { ok: false, error: 'Drawing entry must be an object.' };
    }
    const dtype = String(spec.type || '').trim() as DrawingTypeKey;
    const rawPoints = Array.isArray(spec.points) ? spec.points : [];
    if (!dtype || rawPoints.length === 0) {
      return { ok: false, error: 'Drawing type and at least one anchor point are required.' };
    }

    const anchors: Array<{ time: number; price: number }> = [];
    for (const pt of rawPoints) {
      if (!pt || typeof pt !== 'object' || pt.price === null || pt.price === undefined || pt.price === '') {
        return { ok: false, error: 'Every drawing anchor must have a valid numeric price.' };
      }
      const price = Number(pt.price);
      if (!Number.isFinite(price)) {
        return { ok: false, error: 'Every drawing anchor must have a valid numeric price.' };
      }
      const time =
        typeof pt.time_ms === 'number' && Number.isFinite(pt.time_ms) ? pt.time_ms : fallbackTime;
      anchors.push({ time, price });
    }

    const color = typeof spec.color === 'string' && spec.color.trim() ? spec.color.trim() : '#2962ff';
    const style: Record<string, any> = {
      lineColor: color,
      lineWidth: typeof spec.line_width === 'number' ? spec.line_width : 2,
      lineStyle: (spec.line_style || (dtype === 'hline' ? 'dashed' : 'solid')) as LineStyle,
    };
    if (typeof spec.fill_color === 'string' && spec.fill_color.trim()) {
      style.fillColor = spec.fill_color.trim();
    } else if (dtype === 'box') {
      style.fillColor = color;
      style.fillOpacity = typeof spec.fill_opacity === 'number' ? spec.fill_opacity : 0.18;
    }
    if (typeof spec.fill_opacity === 'number') {
      style.fillOpacity = spec.fill_opacity;
    }
    if (typeof spec.extend_left === 'boolean') style.extendLeft = spec.extend_left;
    if (typeof spec.extend_right === 'boolean') style.extendRight = spec.extend_right;

    const textObj =
      typeof spec.text === 'string' && spec.text.trim()
        ? {
            value: spec.text.trim(),
            color,
            size: 'small' as const,
            hAlign: 'left' as const,
            vAlign: 'bottom' as const,
          }
        : undefined;

    const created = deps.chart.drawings.add(dtype, {
      anchors,
      style,
      ...(textObj ? { text: textObj } : {}),
    });
    if (!created) {
      return { ok: false, error: `Unsupported drawing type "${dtype}".` };
    }
    return {
      ok: true,
      drawing: {
        id: created.id,
        type: created.type,
        anchors: created.anchors,
        ...(textObj ? { text: textObj.value } : {}),
      },
    };
  }

  async function switchAndWaitForChartAndIndicators(targetSym: string, targetTf: string): Promise<void> {
    const cur = deps.getActiveMarket();
    const cleanSym = targetSym.replace(/^rawcharting:/i, '').trim() || cur.symbol;
    const marketChanged = cleanSym !== cur.symbol || targetTf !== cur.timeframe;

    if (!marketChanged) {
      await waitAnimationFrames(2);
      return;
    }

    const pendingScriptIds = new Set<string>();
    const unsubs: Array<() => void> = [];
    let settleScripts: (() => void) | null = null;
    let scriptsDone = false;

    const finishScripts = () => {
      if (scriptsDone) return;
      scriptsDone = true;
      for (const unsub of unsubs) unsub();
      unsubs.length = 0;
      settleScripts?.();
    };

    for (const [id, handle] of deps.getActiveHandles().entries()) {
      if (handle.visible && !handle.nativeType) {
        pendingScriptIds.add(id);
        unsubs.push(
          handle.on('error', () => {
            pendingScriptIds.delete(id);
            if (pendingScriptIds.size === 0) finishScripts();
          }),
        );
      }
    }

    if (pendingScriptIds.size > 0) {
      unsubs.push(
        deps.chart.on('script:run', (run) => {
          if (run.complete !== false && pendingScriptIds.has(run.id)) {
            pendingScriptIds.delete(run.id);
            if (pendingScriptIds.size === 0) finishScripts();
          }
        }),
      );
    }

    const scriptsReadyPromise =
      pendingScriptIds.size === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            settleScripts = resolve;
          });

    try {
      await deps.switchMarket(cleanSym, targetTf);
      await Promise.race([
        deps.chart.historyComplete(),
        new Promise((resolve) => window.setTimeout(resolve, 4000)),
      ]);
      if (pendingScriptIds.size > 0) {
        await Promise.race([
          scriptsReadyPromise,
          new Promise((resolve) => window.setTimeout(resolve, 3500)),
        ]);
      }
      await waitAnimationFrames(3);
    } finally {
      finishScripts();
    }
  }

  async function executeFrontendTool(call: AIToolCall): Promise<AIToolResultItem> {
    const args = call.args || {};
    const wrapOk = (response: Record<string, any>, imageBase64?: string | null): AIToolResultItem => ({
      id: call.id,
      name: call.name,
      response: { ok: true, ...response },
      ...(imageBase64 ? { image_base64: imageBase64 } : {}),
    });
    const wrapErr = (error: string): AIToolResultItem => ({
      id: call.id,
      name: call.name,
      response: { ok: false, error },
    });

    try {
      switch (call.name) {
        case 'get_chart_state': {
          return wrapOk(buildChartContext());
        }

        case 'switch_market': {
          const cur = deps.getActiveMarket();
          const targetSym = String(args.symbol || cur.symbol).trim() || cur.symbol;
          const rawTf = String(args.timeframe || cur.timeframe).trim() || cur.timeframe;
          const targetTf = normalizeTimeframeId(rawTf) ?? rawTf;
          await switchAndWaitForChartAndIndicators(targetSym, targetTf);
          return wrapOk({
            symbol: deps.getActiveMarket().symbol,
            timeframe: deps.getActiveMarket().timeframe,
            visible_range: deps.chart.getVisibleRange(),
          });
        }

        case 'inspect_timeframe': {
          const cur = deps.getActiveMarket();
          const targetSym = String(args.symbol || cur.symbol).trim() || cur.symbol;
          const rawTf = String(args.timeframe || cur.timeframe).trim() || cur.timeframe;
          const targetTf = normalizeTimeframeId(rawTf) ?? rawTf;
          const rawCount = Number(args.count ?? 150);
          const count = Number.isFinite(rawCount) ? Math.max(10, Math.min(Math.floor(rawCount), 500)) : 150;
          const includeSnapshot = args.include_snapshot !== undefined ? Boolean(args.include_snapshot) : true;
          const includeVolume = Boolean(args.include_volume);

          await switchAndWaitForChartAndIndicators(targetSym, targetTf);
          const active = deps.getActiveMarket();
          const barsRes = await api.getBars(active.symbol, active.timeframe, count);
          const candlePayload = formatCompactBarsPayload(barsRes, includeVolume);
          const dataUrl = includeSnapshot ? captureChartSnapshotDataUrl(deps.chart) : null;

          return wrapOk(
            {
              ...candlePayload,
              visible_range: deps.chart.getVisibleRange(),
              ...(includeSnapshot ? { captured: Boolean(dataUrl) } : {}),
            },
            dataUrl,
          );
        }

        case 'take_chart_snapshot': {
          await waitAnimationFrames(2);
          const dataUrl = captureChartSnapshotDataUrl(deps.chart);
          if (!dataUrl) {
            return wrapErr('Unable to capture chart canvas right now.');
          }
          return wrapOk(
            {
              captured: true,
              symbol: deps.getActiveMarket().symbol,
              timeframe: deps.getActiveMarket().timeframe,
              visible_range: deps.chart.getVisibleRange(),
            },
            dataUrl,
          );
        }

        case 'set_chart_viewport': {
          if (args.reset_view) {
            deps.resetChartView();
          } else if (typeof args.preset === 'string') {
            deps.chart.setVisibleRangePreset(args.preset as VisibleRangePreset);
          } else if (typeof args.from_ms === 'number' && typeof args.to_ms === 'number') {
            deps.chart.setVisibleRange({ from: args.from_ms, to: args.to_ms });
          } else {
            return wrapErr('Provide preset, reset_view=true, or both from_ms and to_ms.');
          }
          await waitAnimationFrames(2);
          return wrapOk({ visible_range: deps.chart.getVisibleRange() });
        }

        case 'list_drawings': {
          const all = deps.chart.drawings.all();
          return wrapOk({
            count: all.length,
            drawings: all.map((d) => ({
              id: d.id,
              type: d.type,
              anchors: d.anchors.map((a) => ({
                time_ms: a.time,
                utc: formatUtc(a.time),
                price: a.price,
              })),
              text: d.text?.value,
              color: d.style?.lineColor,
              visible: d.visible,
              locked: d.locked,
            })),
          });
        }

        case 'add_drawing': {
          const latestBar = deps.getLatestBar();
          const vr = deps.chart.getVisibleRange();
          const fallbackTime = latestBar?.time ?? (vr ? Math.floor((vr.from + vr.to) / 2) : Date.now());

          const result = createChartDrawingFromArgs(args, fallbackTime);
          if (!result.ok) {
            return wrapErr(result.error);
          }
          deps.flushDrawingsSave();
          await waitAnimationFrames(1);
          return wrapOk({
            id: result.drawing.id,
            type: result.drawing.type,
            anchors: result.drawing.anchors,
          });
        }

        case 'add_drawings': {
          const items = Array.isArray(args.drawings) ? args.drawings : [];
          if (items.length === 0) {
            return wrapErr('drawings array with at least one drawing specification is required.');
          }
          const latestBar = deps.getLatestBar();
          const vr = deps.chart.getVisibleRange();
          const fallbackTime = latestBar?.time ?? (vr ? Math.floor((vr.from + vr.to) / 2) : Date.now());

          const created: Array<{ index: number; id: string; type: string; text?: string }> = [];
          const errors: Array<{ index: number; error: string }> = [];
          for (let i = 0; i < items.length; i += 1) {
            const result = createChartDrawingFromArgs(items[i], fallbackTime);
            if (result.ok) {
              created.push({
                index: i,
                id: result.drawing.id,
                type: result.drawing.type,
                ...(result.drawing.text ? { text: result.drawing.text } : {}),
              });
            } else {
              errors.push({ index: i, error: result.error });
            }
          }
          if (created.length > 0) {
            deps.flushDrawingsSave();
            await waitAnimationFrames(1);
          } else {
            return wrapErr(errors.map((e) => `#${e.index}: ${e.error}`).join('; '));
          }
          return wrapOk({
            created_count: created.length,
            failed_count: errors.length,
            created,
            ...(errors.length > 0 ? { errors } : {}),
          });
        }

        case 'update_drawing': {
          const id = String(args.id || '').trim();
          const existing = deps.chart.drawings.all().find((d) => d.id === id);
          if (!existing) {
            return wrapErr(`Drawing "${id}" not found on current chart.`);
          }
          const patch: Partial<SerializedDrawing> = {};
          if (typeof args.visible === 'boolean') patch.visible = args.visible;
          if (typeof args.locked === 'boolean') patch.locked = args.locked;
          if (Array.isArray(args.points) && args.points.length > 0) {
            patch.anchors = args.points.map((pt: any) => ({
              time: Number(pt.time_ms),
              price: Number(pt.price),
            }));
          }
          if (args.color || args.line_width || args.line_style) {
            patch.style = {
              ...existing.style,
              ...(args.color ? { lineColor: String(args.color) } : {}),
              ...(typeof args.line_width === 'number' ? { lineWidth: args.line_width } : {}),
              ...(args.line_style ? { lineStyle: args.line_style as LineStyle } : {}),
            };
          }
          if (typeof args.text === 'string') {
            patch.text = {
              value: args.text,
              size: existing.text?.size ?? 'small',
              hAlign: existing.text?.hAlign ?? 'left',
              vAlign: existing.text?.vAlign ?? 'bottom',
              ...(existing.text ?? {}),
            };
            patch.text.value = args.text;
          }
          deps.chart.drawings.update(id, patch);
          deps.flushDrawingsSave();
          return wrapOk({ updated: id });
        }

        case 'remove_drawings': {
          if (args.clear_all) {
            const count = deps.chart.drawings.all().length;
            deps.chart.drawings.clear();
            deps.flushDrawingsSave();
            return wrapOk({ cleared: count });
          }
          const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
          if (ids.length === 0) {
            return wrapErr('Provide ids array or clear_all=true.');
          }
          deps.chart.drawings.removeMany(ids);
          deps.flushDrawingsSave();
          return wrapOk({ removed: ids });
        }

        case 'manage_watchlist': {
          const action = String(args.action || 'list');
          const sym = typeof args.symbol === 'string' ? args.symbol.trim() : '';
          const section = typeof args.section === 'string' ? args.section.trim() : undefined;
          const beforeSymbol =
            typeof args.before_symbol === 'string' ? args.before_symbol.trim() : undefined;
          const rawFlag = typeof args.flag === 'string' ? args.flag.trim().toLowerCase() : undefined;
          const parsedFlag: WatchlistFlagColor | null | undefined =
            rawFlag === undefined
              ? undefined
              : rawFlag === 'none' || rawFlag === ''
                ? null
                : (rawFlag as WatchlistFlagColor);
          const label = typeof args.label === 'string' ? args.label.trim() : undefined;

          if (action === 'list') {
            const structured = deps.getWatchlistStructure?.();
            return wrapOk(
              structured ?? { symbols: deps.getWatchlist() },
            );
          }
          if (action === 'add_section') {
            const title =
              (typeof args.title === 'string' ? args.title.trim() : '') || section || 'New Section';
            if (!deps.addWatchlistSection) {
              return wrapErr('Watchlist sections are not available.');
            }
            const added = await deps.addWatchlistSection(title, { beforeSymbol });
            return wrapOk({ added, ...(deps.getWatchlistStructure?.() ?? { symbols: deps.getWatchlist() }) });
          }
          if (!sym) return wrapErr(`Symbol is required for watchlist action "${action}".`);
          if (action === 'add') {
            const added = await deps.addWatchlistSymbol(sym, {
              section,
              flag: parsedFlag,
              label,
            });
            return wrapOk({ added, symbols: deps.getWatchlist() });
          }
          if (action === 'remove') {
            await deps.removeWatchlistSymbol(sym);
            return wrapOk({ removed: sym, symbols: deps.getWatchlist() });
          }
          if (action === 'open') {
            await deps.addWatchlistSymbol(sym);
            await deps.switchMarket(sym, deps.getActiveMarket().timeframe);
            return wrapOk({ opened: sym, timeframe: deps.getActiveMarket().timeframe });
          }
          if (action === 'set_flag') {
            if (!deps.setWatchlistFlag) return wrapErr('Watchlist flags are not available.');
            const ok = await deps.setWatchlistFlag(sym, parsedFlag ?? null);
            if (!ok) return wrapErr(`Symbol "${sym}" is not in the active watchlist.`);
            return wrapOk({ symbol: sym, flag: parsedFlag ?? null });
          }
          if (action === 'set_label') {
            if (!deps.setWatchlistLabel) return wrapErr('Watchlist labels are not available.');
            const ok = await deps.setWatchlistLabel(sym, label ?? '');
            if (!ok) return wrapErr(`Symbol "${sym}" is not in the active watchlist.`);
            return wrapOk({ symbol: sym, label: label ?? '' });
          }
          if (action === 'move') {
            if (!deps.moveWatchlistSymbol) return wrapErr('Watchlist move is not available.');
            const ok = await deps.moveWatchlistSymbol(sym, { section, beforeSymbol });
            if (!ok) return wrapErr(`Could not move "${sym}" (check symbol and target section).`);
            return wrapOk({ moved: sym, ...(deps.getWatchlistStructure?.() ?? { symbols: deps.getWatchlist() }) });
          }
          return wrapErr(`Unsupported watchlist action "${action}".`);
        }

        case 'list_indicators': {
          const saved = deps.getSavedIndicators().map((s) => ({
            id: s.id,
            name: s.name,
            active: s.active !== false,
            visible: s.visible,
            inputs: s.inputs,
          }));
          const activeNative = deps.chart
            .indicators()
            .filter((h) => h.nativeType)
            .map((h) => ({
              id: h.id,
              type: h.nativeType,
              title: h.title,
              visible: h.visible,
              inputs: h.inputValues(),
            }));
          return wrapOk({
            saved_pine_indicators: saved,
            native_indicators: deps.chart.presentNativeIndicators(),
            active_native_indicators: activeNative,
          });
        }

        case 'get_indicator_data': {
          const targetId = typeof args.indicator_id === 'string' ? args.indicator_id.trim() : '';
          const handles = deps.getActiveHandles();
          const out: Record<string, any> = {};
          for (const [id, handle] of handles.entries()) {
            if (targetId && id !== targetId) continue;
            const ctx = await handle.context(['plots', 'variables']).catch(() => null);
            const plotsSummary: Record<string, any> = {};
            if (ctx?.plots) {
              for (const [k, pts] of Object.entries(ctx.plots)) {
                const lastPts = Array.isArray(pts) ? pts.slice(-8) : [];
                plotsSummary[k] = lastPts;
              }
            }
            out[id] = {
              title: handle.title,
              visible: handle.visible,
              inputs: handle.inputValues(),
              latest_plots: plotsSummary,
              variables: ctx?.variables ?? {},
            };
          }
          return wrapOk({ indicators: out });
        }

        case 'manage_indicator': {
          const action = String(args.action || '');
          if (action === 'add' || action === 'update') {
            const code = String(args.code || '').trim();
            const name = String(args.name || 'AI Pine Indicator').trim();
            if (!code) return wrapErr('Pine Script code is required for add/update.');
            const res = await deps.applyIndicatorByAI({
              id: typeof args.id === 'string' ? args.id : undefined,
              name,
              code,
              visible: typeof args.visible === 'boolean' ? args.visible : true,
            });
            if (!res.ok) return wrapErr(res.error || 'Pine compilation/runtime failed.');
            return wrapOk({ id: res.id, name });
          }
          const id = String(args.id || '').trim();
          if (!id) return wrapErr('Indicator id is required.');
          if (action === 'toggle_visibility') {
            const visible = Boolean(args.visible);
            const ok = await deps.toggleIndicatorVisibilityByAI(id, visible);
            return ok ? wrapOk({ id, visible }) : wrapErr(`Indicator "${id}" not found.`);
          }
          if (action === 'remove') {
            const ok = await deps.removeIndicatorByAI(id);
            return ok ? wrapOk({ removed: id }) : wrapErr(`Indicator "${id}" not found.`);
          }
          return wrapErr(`Unsupported indicator action "${action}".`);
        }

        case 'control_replay': {
          const action = String(args.action || '');
          if (action === 'start') {
            const fromMs = Number(args.from_time_ms);
            if (!Number.isFinite(fromMs)) {
              return wrapErr('from_time_ms is required to start replay.');
            }
            deps.setReplayArmed(false);
            await deps.chart.replay.start({ from: fromMs });
            deps.syncReplayUI();
            return wrapOk({ state: deps.chart.replay.state });
          }
          if (action === 'play') {
            deps.chart.replay.play(typeof args.speed_ms === 'number' ? args.speed_ms : 1000);
            deps.syncReplayUI();
            return wrapOk({ state: deps.chart.replay.state });
          }
          if (action === 'pause') {
            deps.chart.replay.pause();
            deps.syncReplayUI();
            return wrapOk({ state: deps.chart.replay.state });
          }
          if (action === 'step') {
            const steps = Math.max(1, Math.min(Number(args.step_count || 1), 50));
            for (let i = 0; i < steps; i += 1) {
              if (!deps.chart.replay.step()) break;
            }
            deps.syncReplayUI();
            return wrapOk({ state: deps.chart.replay.state });
          }
          if (action === 'stop') {
            deps.setReplayArmed(false);
            deps.chart.replay.stop();
            deps.syncReplayUI();
            return wrapOk({ state: deps.chart.replay.state });
          }
          return wrapErr(`Unsupported replay action "${action}".`);
        }

        default:
          return wrapErr(`Unknown frontend tool "${call.name}".`);
      }
    } catch (err: any) {
      return wrapErr(err?.message || String(err));
    }
  }

  function setBusy(nextBusy: boolean, label = 'Thinking...'): void {
    busy = nextBusy;
    ui.sendBtn.textContent = nextBusy ? 'Stop' : 'Send';
    ui.busyLabel.textContent = label;
    ui.busyLabel.classList.toggle('hidden', !nextBusy);
  }

  async function handleSendOrStop(): Promise<void> {
    if (busy) {
      activeAbort?.abort();
      activeAbort = null;
      setBusy(false);
      return;
    }

    const prompt = ui.promptInput.value.trim();
    if (!prompt && !pendingSnapshotDataUrl) return;
    if (!settings?.has_api_key) {
      ui.keyBox.classList.remove('hidden');
      ui.keyInput.focus();
      appendAssistantMessage({
        text: 'Please save your Google AI Studio API key in the Key box above first.',
        isError: true,
      });
      return;
    }

    const messageText = prompt || 'Please analyze this chart snapshot.';
    const attachedSnapshot = pendingSnapshotDataUrl;
    ui.promptInput.value = '';
    pendingSnapshotDataUrl = null;
    ui.snapshotPreview.classList.add('hidden');
    ui.snapshotImg.src = '';

    appendUserMessage(messageText, attachedSnapshot);

    const controller = new AbortController();
    activeAbort = controller;
    setBusy(true, `${selectedThinkingLevel()} thinking...`);

    const allActions: AIActionLog[] = [];
    const allThoughts: string[] = [];
    const requestedModel = selectedModelId();

    try {
      let res = await api.aiChat(
        {
          session_id: sessionId,
          message: messageText,
          model: requestedModel,
          thinking_level: selectedThinkingLevel(),
          active_skill_ids: settings.active_skill_ids,
          chart_context: buildChartContext(),
          snapshot_base64: attachedSnapshot,
        },
        controller.signal,
        (statusNotice) => {
          if (!controller.signal.aborted) {
            setBusy(true, statusNotice);
          }
        },
      );
      sessionId = res.session_id;
      if (res.thoughts) allThoughts.push(res.thoughts);
      if (res.actions) allActions.push(...res.actions);

      while (res.status === 'tool_calls' && res.pending_tool_calls && res.pending_tool_calls.length > 0) {
        if (controller.signal.aborted) break;
        const toolResults: AIToolResultItem[] = [];
        for (const call of res.pending_tool_calls) {
          setBusy(true, `Running ${call.name}...`);
          const result = await executeFrontendTool(call);
          toolResults.push(result);
          allActions.push({
            name: call.name,
            args: call.args,
            ok: Boolean(result.response?.ok),
          });
        }
        if (controller.signal.aborted) break;
        setBusy(true, `${selectedThinkingLevel()} thinking...`);
        res = await api.aiSubmitToolResults(
          {
            session_id: sessionId,
            results: toolResults,
            model: requestedModel,
            thinking_level: selectedThinkingLevel(),
            active_skill_ids: settings.active_skill_ids,
            chart_context: buildChartContext(),
          },
          controller.signal,
          (statusNotice) => {
            if (!controller.signal.aborted) {
              setBusy(true, statusNotice);
            }
          },
        );
        if (res.thoughts) allThoughts.push(res.thoughts);
        if (res.actions) allActions.push(...res.actions);
      }

      if (!controller.signal.aborted) {
        const notice =
          res.notice ||
          (res.model && res.model !== requestedModel
            ? `Handled by fallback model: ${res.model}`
            : undefined);
        appendAssistantMessage({
          text: res.text || '(Done)',
          thoughts: allThoughts.join('\n\n'),
          actions: allActions,
          notice,
        });
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        const msgText = err?.message || 'Gemini request failed.';
        if (msgText.toLowerCase().includes('session expired')) {
          sessionId = null;
        }
        appendAssistantMessage({
          text: msgText,
          actions: allActions,
          isError: true,
        });
      }
    } finally {
      if (activeAbort === controller) {
        activeAbort = null;
      }
      setBusy(false);
    }
  }

  // ---------------- Skills Modal ----------------
  function showSkillError(msg: string | null): void {
    if (!msg) {
      ui.skillErrorBox.classList.add('hidden');
      ui.skillErrorBox.textContent = '';
    } else {
      ui.skillErrorBox.classList.remove('hidden');
      ui.skillErrorBox.textContent = msg;
    }
  }

  function loadSkillEditor(skill: SavedSkill | null): void {
    editingSkillId = skill?.id ?? null;
    ui.skillNameInput.value = skill?.name ?? '';
    ui.skillDescInput.value = skill?.description ?? '';
    ui.skillInstructionsInput.value = skill?.instructions ?? '';
    showSkillError(null);
    renderSavedSkillsList();
  }

  function renderSavedSkillsList(): void {
    ui.skillSavedList.innerHTML = '';
    const activeSet = new Set(settings?.active_skill_ids ?? []);
    for (const sk of savedSkills) {
      const item = document.createElement('div');
      item.className = `ind-item${editingSkillId === sk.id ? ' editing' : ''}`;

      const top = document.createElement('div');
      top.className = 'ind-item-top';

      const nameEl = document.createElement('span');
      nameEl.className = 'ind-item-name';
      nameEl.textContent = sk.name;
      nameEl.addEventListener('click', () => loadSkillEditor(sk));
      top.appendChild(nameEl);

      if (activeSet.has(sk.id)) {
        const badge = document.createElement('span');
        badge.className = 'ind-item-status';
        badge.textContent = 'Enabled';
        top.appendChild(badge);
      }

      const actions = document.createElement('div');
      actions.className = 'ind-item-actions';

      const toggleBtn = document.createElement('button');
      toggleBtn.className = `ind-mini-btn${activeSet.has(sk.id) ? ' active' : ''}`;
      toggleBtn.textContent = activeSet.has(sk.id) ? 'Disable' : 'Enable';
      toggleBtn.addEventListener('click', async () => {
        if (!settings) return;
        const next = new Set(settings.active_skill_ids);
        if (next.has(sk.id)) next.delete(sk.id);
        else next.add(sk.id);
        settings = await api.saveAISettings({ active_skill_ids: Array.from(next) });
        renderSavedSkillsList();
        renderSkillsStrip();
      });

      const editBtn = document.createElement('button');
      editBtn.className = 'ind-mini-btn';
      editBtn.textContent = 'Edit';
      editBtn.addEventListener('click', () => loadSkillEditor(sk));

      const delBtn = document.createElement('button');
      delBtn.className = 'ind-mini-btn danger';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async () => {
        await api.deleteSkill(sk.id).catch(() => null);
        savedSkills = savedSkills.filter((x) => x.id !== sk.id);
        settings = await api.getAISettings().catch(() => settings);
        if (editingSkillId === sk.id) loadSkillEditor(null);
        else renderSavedSkillsList();
        renderSkillsStrip();
      });

      actions.append(toggleBtn, editBtn, delBtn);
      item.append(top, actions);
      ui.skillSavedList.appendChild(item);
    }
  }

  function openSkillsModal(skillToEdit: SavedSkill | null = null): void {
    void ensureHydrated();
    ui.skillsModal.classList.remove('hidden');
    loadSkillEditor(skillToEdit);
  }

  function closeSkillsModal(): void {
    ui.skillsModal.classList.add('hidden');
  }

  ui.skillsBtn.addEventListener('click', () => openSkillsModal(null));
  ui.skillsModalClose.addEventListener('click', closeSkillsModal);
  ui.skillsModal.addEventListener('click', (e) => {
    if (e.target === ui.skillsModal) closeSkillsModal();
  });
  ui.skillNewBtn.addEventListener('click', () => loadSkillEditor(null));

  ui.skillSaveBtn.addEventListener('click', async () => {
    const name = ui.skillNameInput.value.trim();
    const description = ui.skillDescInput.value.trim();
    const instructions = ui.skillInstructionsInput.value.trim();
    if (!name || !instructions) {
      showSkillError('Skill name and instructions are required.');
      return;
    }
    showSkillError(null);
    const saved = await api.saveSkill({
      id: editingSkillId ?? undefined,
      name,
      description,
      instructions,
      enabled: true,
    });
    const idx = savedSkills.findIndex((x) => x.id === saved.id);
    if (idx >= 0) savedSkills[idx] = saved;
    else savedSkills.push(saved);
    editingSkillId = saved.id;
    settings = await api.getAISettings().catch(() => settings);
    renderSavedSkillsList();
    renderSkillsStrip();
    flashButtonConfirm(ui.skillSaveBtn);
    showAppToast(`Skill "${saved.name}" saved`, 'success');
  });

  // ---------------- Controls & Events ----------------
  ui.closeBtn.addEventListener('click', () => {
    if (deps.onRequestClose) {
      deps.onRequestClose();
    } else {
      setPanelOpen(false, true);
    }
  });

  ui.newChatBtn.addEventListener('click', () => {
    const prev = sessionId;
    sessionId = null;
    ui.messages.innerHTML = '';
    renderEmptyStateIfNeeded();
    if (prev) void api.aiReset(prev).catch(() => null);
    flashButtonConfirm(ui.newChatBtn);
    showAppToast('New Gemini conversation started');
  });

  ui.keyToggleBtn.addEventListener('click', () => {
    const hidden = ui.keyBox.classList.toggle('hidden');
    ui.keyToggleBtn.classList.toggle('active', !hidden);
    if (!hidden) ui.keyInput.focus();
  });

  ui.keySaveBtn.addEventListener('click', async () => {
    const rawKey = ui.keyInput.value.trim();
    if (!rawKey) return;
    settings = await api.saveAISettings({ api_key: rawKey });
    ui.keyInput.value = '';
    ui.keyBox.classList.add('hidden');
    syncSettingsUI();
    flashButtonConfirm(ui.keySaveBtn);
    showAppToast('API key saved', 'success');
  });

  ui.keyClearBtn.addEventListener('click', async () => {
    settings = await api.saveAISettings({ clear_api_key: true });
    syncSettingsUI();
  });

  ui.modelSelect.addEventListener('change', async () => {
    const val = ui.modelSelect.value;
    if (val === '__custom__') {
      ui.customModelRow.classList.remove('hidden');
      ui.customModelInput.focus();
      return;
    }
    ui.customModelRow.classList.add('hidden');
    if (settings) {
      settings = await api.saveAISettings({ model: val });
      syncSettingsUI();
    }
  });

  ui.customModelSaveBtn.addEventListener('click', async () => {
    const custom = ui.customModelInput.value.trim();
    if (!custom) return;
    settings = await api.saveAISettings({ model: custom });
    syncSettingsUI();
  });

  ui.thinkingSelect.addEventListener('change', async () => {
    const lvl = ui.thinkingSelect.value;
    settings = await api.saveAISettings({ thinking_level: lvl });
  });

  ui.snapshotBtn.addEventListener('click', () => {
    const dataUrl = captureChartSnapshotDataUrl(deps.chart);
    if (!dataUrl) return;
    pendingSnapshotDataUrl = dataUrl;
    ui.snapshotImg.src = dataUrl;
    ui.snapshotPreview.classList.remove('hidden');
    ui.promptInput.focus();
    flashButtonConfirm(ui.snapshotBtn);
    showAppToast('Chart snapshot attached', 'success');
  });

  async function openAndPrompt(payload: {
    prompt: string;
    imageDataUrl?: string | null;
    autoSend?: boolean;
  }): Promise<void> {
    if (deps.onRequestOpen) {
      deps.onRequestOpen();
    } else {
      setPanelOpen(true, true);
    }
    if (payload.imageDataUrl) {
      pendingSnapshotDataUrl = payload.imageDataUrl;
      ui.snapshotImg.src = payload.imageDataUrl;
      ui.snapshotPreview.classList.remove('hidden');
    }
    ui.promptInput.value = payload.prompt;
    await ensureHydrated();
    if (payload.autoSend !== false && !busy && settings?.has_api_key) {
      void handleSendOrStop();
    } else {
      ui.promptInput.focus();
    }
  }

  ui.newsBtn.addEventListener('click', () => {
    const mkt = deps.getActiveMarket();
    const newsCtx = deps.getNewsContext?.();
    const hours = newsCtx?.hours ?? 24;
    openAndPrompt({
      prompt: `Fetch the latest ${hours}h news and technical analysis for ${mkt.symbol} from our News & Analysis section (inspect any attached analysis charts using read_news_article), and summarize key bias, macro drivers, and technical levels alongside our ${mkt.timeframe} chart.`,
      autoSend: true,
    });
  });

  ui.snapshotRemoveBtn.addEventListener('click', () => {
    pendingSnapshotDataUrl = null;
    ui.snapshotImg.src = '';
    ui.snapshotPreview.classList.add('hidden');
  });

  ui.sendBtn.addEventListener('click', () => void handleSendOrStop());
  ui.promptInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSendOrStop();
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSkillsModal();
  });

  // Defer AI settings + skills hydration until Gemini panel or Skills modal is opened.
  renderEmptyStateIfNeeded();
  if (!ui.panel.classList.contains('hidden')) {
    void ensureHydrated();
  }

  return { setOpen: setPanelOpen, openAndPrompt };
}
