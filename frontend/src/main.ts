import './styles.css';
import {
  Vela,
  clockCorrection,
  DARK_THEME,
  LIGHT_THEME,
  nativeIndicatorDescriptors,
  registerWidgetAction,
  timeframeToMs,
  type IndicatorHandle,
  type VelaTheme,
} from '@luxalgo/vela';
import { ChartContextMenu, normalizeTimezone } from '@luxalgo/vela/widget';
import { ensureUIHost } from '@luxalgo/vela/ui';
import { initAIAssistant, type AIAssistantHandle } from './aiAssistant';
import { flashButtonConfirm, initGlobalButtonFeedback, showAppToast } from './buttonFeedback';
import { initNewsPanel, type NewsPanelHandle } from './newsPanel';
import { initNotesPanel, type NotesPanelHandle } from './notesPanel';
import {
  LEGACY_CHART_NOTE_DRAWING_TYPE,
  createChartNoteOverlay,
  ensureChartNoteCoordLayer,
  type ChartNoteOverlayHandle,
} from './chartNoteOverlay';
import { createOhlcStatusline, type OhlcStatuslineHandle } from './ohlcStatusline';
import { ParallelPineEngine } from './parallelPineEngine';
import { createRawChartingReplayTicks } from './replayTickSource';
import { normalizeBrokerSymbol } from './replayBrokerSpecs';
import { LIVE_DEMO_SIM_STORAGE_KEY, REPLAY_SIM_STORAGE_KEY } from './replaySimulator';
import {
  createMt5TradeHistoryController,
  registerMt5TradeHistoryLayer,
  type Mt5TradeHistoryController,
} from './mt5TradeHistory';
import {
  LIVE_TRADES_LAYER_ID,
  REPLAY_TRADES_LAYER_ID,
  registerReplayTradeOverlayLayer,
} from './replayTradeOverlay';
import { createReplayTradingController, type ReplayTradingController } from './replayTradePanel';
import { initUpdateManager, type UpdateManagerHandle } from './updateManager';
import { initWatchlistPanel, type WatchlistPanelHandle } from './watchlistPanel';
import {
  buildNativeCatalogEntry,
  INDICATOR_CATEGORIES,
  type IndicatorCategory,
  type NativeCatalogEntry,
} from './nativeCatalog';
import {
  api,
  type Mt5Status,
  type Mt5TerminalItem,
  type Mt5TerminalsResponse,
  type NativeIndicatorPref,
  type Preferences,
  type SavedIndicator,
  type SymbolItem,
  type WatchlistTick,
} from './api';
import {
  createRawChartingDataProvider,
  fetchMt5ServerTime,
  RawChartingLiveBridge,
  refineMt5ServerClock,
  resolveMt5ExchangeZone,
  setActiveBrokerName,
  setMt5ServerOffsetMs,
  stripProviderPrefix,
} from './rawChartingProvider';
import {
  EXCHANGE_TIMEZONE_ID,
  createTimezonePicker,
  formatTimestampInZone,
  isValidIanaOrOffsetZone,
  type TimezonePickerHandle,
} from './timezonePicker';
import {
  DEFAULT_TOOLBAR_TIMEFRAMES,
  MT5_STANDARD_TIMEFRAMES,
  createTimeframePicker,
  isDurationSorted,
  normalizeTimeframeId,
  sanitizeCustomTimeframes,
  sanitizeToolbarTimeframes,
  sortTimeframesByDuration,
  type TimeframePickerHandle,
} from './timeframePicker';

const LOCAL_CUSTOM_PREFS_KEY = 'rawcharting.chart.customization.v1';
const LOCAL_RIGHT_PANEL_KEY = 'rawcharting.chart.rightPanel.v1';
const LOCAL_NOTES_TOOLBOX_OPEN_KEY = 'rawcharting.notes.toolboxOpen.v1';
const LOCAL_LIVE_DEMO_ENABLED_KEY = 'rawcharting.liveDemo.enabled.v1';
const LOCAL_TRADE_HISTORY_ENABLED_KEY = 'rawcharting.tradeHistory.enabled.v1';
type RightPanelKind = 'watchlist' | 'news' | 'gemini';

interface LocalCustomPrefs {
  theme?: 'light' | 'dark';
  timezone?: string | null;
  custom_timezones?: string[];
  toolbar_timeframes?: string[];
  custom_timeframes?: string[];
  chart_config?: Record<string, any> | null;
  native_indicators?: NativeIndicatorPref[] | null;
}

function readLocalCustomPrefs(): LocalCustomPrefs {
  try {
    const raw = localStorage.getItem(LOCAL_CUSTOM_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as LocalCustomPrefs) : {};
  } catch {
    return {};
  }
}

function writeLocalCustomPrefs(data: LocalCustomPrefs) {
  try {
    localStorage.setItem(LOCAL_CUSTOM_PREFS_KEY, JSON.stringify(data));
  } catch {
    // ignore storage quota errors
  }
}

function isDarkColor(color?: string | null): boolean {
  if (!color || typeof color !== 'string') return false;
  const m = color.trim().match(/^#?([0-9a-f]{6})$/i);
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.45;
}

const DEFAULT_PINE_SAMPLE = `//@version=5
indicator("EMA 20", overlay=true)
len = input.int(20, "Length", minval=1)
plot(ta.ema(close, len), title="EMA", color=color.orange, linewidth=2)
`;

function byId<T extends Element = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as unknown as T;
}

const el = {
  symbolBtn: byId<HTMLButtonElement>('symbol-picker-btn'),
  activeSymbolLabel: byId<HTMLSpanElement>('active-symbol-label'),
  tfGroup: byId<HTMLDivElement>('timeframe-group'),
  chartStyleBtn: byId<HTMLButtonElement>('chart-style-btn'),
  chartStyleLabel: byId<HTMLSpanElement>('chart-style-label'),
  chartStyleMenu: byId<HTMLDivElement>('chart-style-menu'),
  indicatorsBtn: byId<HTMLButtonElement>('indicators-btn'),
  indicatorsCount: byId<HTMLSpanElement>('indicators-count'),
  replayToggleBtn: byId<HTMLButtonElement>('replay-toggle-btn'),
  undoDrawingBtn: byId<HTMLButtonElement>('undo-drawing-btn'),
  redoDrawingBtn: byId<HTMLButtonElement>('redo-drawing-btn'),
  toggleDrawingsBtn: byId<HTMLButtonElement>('toggle-drawings-btn'),
  clearDrawingsBtn: byId<HTMLButtonElement>('clear-drawings-btn'),
  themeToggleBtn: byId<HTMLButtonElement>('theme-toggle-btn'),
  themeIconSun: byId<SVGElement>('theme-icon-sun'),
  themeIconMoon: byId<SVGElement>('theme-icon-moon'),
  chartSettingsBtn: byId<HTMLButtonElement>('chart-settings-btn'),
  tradeHistoryBtn: byId<HTMLButtonElement>('trade-history-btn'),
  tradeHistoryCount: byId<HTMLSpanElement>('trade-history-count'),
  statusPill: byId<HTMLButtonElement>('status-pill'),
  statusText: byId<HTMLSpanElement>('status-text'),
  terminalMenu: byId<HTMLDivElement>('terminal-menu'),
  tmSubtitle: byId<HTMLSpanElement>('tm-subtitle'),
  tmList: byId<HTMLDivElement>('tm-list'),
  tmRefreshBtn: byId<HTMLButtonElement>('tm-refresh-btn'),
  chartContainer: byId<HTMLDivElement>('chart-container'),
  chartSyncPill: byId<HTMLDivElement>('chart-sync-pill'),
  chartSyncText: byId<HTMLSpanElement>('chart-sync-text'),
  connectionBanner: byId<HTMLDivElement>('connection-banner'),
  connectionBannerText: byId<HTMLSpanElement>('connection-banner-text'),
  retryConnectBtn: byId<HTMLButtonElement>('retry-connect-btn'),

  // Replay & Live Demo bars
  replayBar: byId<HTMLDivElement>('replay-bar'),
  liveQuickTrade: byId<HTMLDivElement>('live-quick-trade'),
  liveDemoBar: byId<HTMLDivElement>('live-demo-bar'),
  liveDemoToggleBtn: byId<HTMLButtonElement>('live-demo-toggle-btn'),
  replayRewindBtn: byId<HTMLButtonElement>('replay-rewind-btn'),
  replayForwardBtn: byId<HTMLButtonElement>('replay-forward-btn'),
  replaySpeedSlider: byId<HTMLInputElement>('replay-speed-slider'),
  replaySpeedValue: byId<HTMLSpanElement>('replay-speed-value'),
  replayPlayBtn: byId<HTMLButtonElement>('replay-play-btn'),
  replayIconPlay: byId<SVGElement>('replay-icon-play'),
  replayIconPause: byId<SVGElement>('replay-icon-pause'),
  replayPlayLabel: byId<HTMLSpanElement>('replay-play-label'),
  replayHint: byId<HTMLSpanElement>('replay-hint'),
  replayHintText: byId<HTMLSpanElement>('replay-hint-text'),
  replayCursorInfo: byId<HTMLSpanElement>('replay-cursor-info'),
  replayExitBtn: byId<HTMLButtonElement>('replay-exit-btn'),

  // Chart nav bar
  navZoomOutBtn: byId<HTMLButtonElement>('nav-zoom-out-btn'),
  navZoomInBtn: byId<HTMLButtonElement>('nav-zoom-in-btn'),
  navPanLeftBtn: byId<HTMLButtonElement>('nav-pan-left-btn'),
  navPanRightBtn: byId<HTMLButtonElement>('nav-pan-right-btn'),
  navResetViewBtn: byId<HTMLButtonElement>('nav-reset-view-btn'),

  // Bottom bar & timezone picker
  chartBottombar: byId<HTMLElement>('chart-bottombar'),
  tzQuickGroup: byId<HTMLDivElement>('tz-quick-group'),
  tzPickerBtn: byId<HTMLButtonElement>('tz-picker-btn'),
  tzClockText: byId<HTMLSpanElement>('tz-clock-text'),
  tzLabelText: byId<HTMLSpanElement>('tz-label-text'),

  // Watchlist & Right Dock Rail
  watchlistPanel: byId<HTMLElement>('watchlist-panel'),
  railWatchlistBtn: byId<HTMLButtonElement>('rail-watchlist-btn'),
  railNewsBtn: byId<HTMLButtonElement>('rail-news-btn'),
  railGeminiBtn: byId<HTMLButtonElement>('rail-gemini-btn'),
  railNotesBtn: byId<HTMLButtonElement>('rail-notes-btn'),

  // Symbol Modal
  symbolModal: byId<HTMLDivElement>('symbol-modal'),
  symbolModalClose: byId<HTMLButtonElement>('symbol-modal-close'),
  symbolSearchInput: byId<HTMLInputElement>('symbol-search-input'),
  symbolSearchMeta: byId<HTMLDivElement>('symbol-search-meta'),
  symbolSearchList: byId<HTMLDivElement>('symbol-search-list'),

  // Indicators Modal
  indicatorsModal: byId<HTMLDivElement>('indicators-modal'),
  indicatorsModalClose: byId<HTMLButtonElement>('indicators-modal-close'),
  indTabBuiltinBtn: byId<HTMLButtonElement>('ind-tab-builtin-btn'),
  indTabPineBtn: byId<HTMLButtonElement>('ind-tab-pine-btn'),
  indBuiltinPane: byId<HTMLDivElement>('ind-builtin-pane'),
  indPinePane: byId<HTMLDivElement>('ind-pine-pane'),
  indBuiltinSearch: byId<HTMLInputElement>('ind-builtin-search'),
  indBuiltinCount: byId<HTMLSpanElement>('ind-builtin-count'),
  indOnchartSection: byId<HTMLDivElement>('ind-onchart-section'),
  indOnchartTotal: byId<HTMLSpanElement>('ind-onchart-total'),
  indOnchartList: byId<HTMLDivElement>('ind-onchart-list'),
  indCatBar: byId<HTMLDivElement>('ind-cat-bar'),
  indBuiltinList: byId<HTMLDivElement>('ind-builtin-list'),
  indNewBtn: byId<HTMLButtonElement>('ind-new-btn'),
  indSavedList: byId<HTMLDivElement>('ind-saved-list'),
  indNameInput: byId<HTMLInputElement>('ind-name-input'),
  indCodeInput: byId<HTMLTextAreaElement>('ind-code-input'),
  indErrorBox: byId<HTMLDivElement>('ind-error-box'),
  indSaveOnlyBtn: byId<HTMLButtonElement>('ind-save-only-btn'),
  indApplyBtn: byId<HTMLButtonElement>('ind-apply-btn'),
};

const MAX_BARS_TARGET = 1_000_000;

function initialBarsForTimeframe(tf: string): number {
  const ms = timeframeToMs(tf);
  if (!Number.isFinite(ms) || ms <= 0) return 1200;
  if (ms < 60_000) return 240;
  if (ms <= 15 * 60_000) return 1500;
  if (ms <= 30 * 60_000) return 1200;
  if (ms <= 2 * 3_600_000) return 1000;
  if (ms <= 12 * 3_600_000) return 600;
  if (ms <= 3 * 86_400_000) return 400;
  if (ms <= 14 * 86_400_000) return 250;
  return 180;
}

function historyStepForTimeframe(tf: string): number {
  const ms = timeframeToMs(tf);
  if (!Number.isFinite(ms) || ms <= 0) return 1000;
  if (ms < 60_000) return 300;
  if (ms <= 15 * 60_000) return 1500;
  if (ms <= 30 * 60_000) return 1200;
  if (ms <= 2 * 3_600_000) return 1000;
  if (ms <= 12 * 3_600_000) return 600;
  if (ms <= 3 * 86_400_000) return 400;
  if (ms <= 14 * 86_400_000) return 150;
  return 120;
}

async function bootstrap() {
  initGlobalButtonFeedback();
  const initialStatusPromise = api.getStatus().catch(
    (): Mt5Status => ({
      connected: false,
      status: 'backend_unreachable',
      message: 'Local MT5 bridge unreachable',
      server: null,
      company: null,
      account_mode: null,
      terminal_name: null,
    }),
  );
  const initialIndicatorsPromise = api.getIndicators().catch(() => null);
  const prefs = await api.getPreferences().catch(
    (): Preferences => ({
      symbol: 'EURUSD',
      timeframe: '1h',
      watchlist_open: true,
      volume_visible: true,
    }),
  );
  // Sync Vela's clock to MT5 UTC time in the background so startup chart paint is never delayed.
  void clockCorrection.setServerTimeSource(fetchMt5ServerTime).catch(() => {});
  const localCustom = readLocalCustomPrefs();
  let activeSymbol = stripProviderPrefix(prefs.symbol || 'EURUSD');
  const initialDrawingsPromise = api.getDrawings(activeSymbol).catch(() => null);
  const initialChartNotesPromise = api.getChartNotes(activeSymbol).catch(() => null);
  let activeTf = normalizeTimeframeId(prefs.timeframe) || '1h';
  let customTimeframes: string[] = sanitizeCustomTimeframes(
    Array.isArray(prefs.custom_timeframes)
      ? prefs.custom_timeframes
      : (localCustom.custom_timeframes ?? []),
  );
  let toolbarTimeframes: string[] = sanitizeToolbarTimeframes(
    Array.isArray(prefs.toolbar_timeframes) && prefs.toolbar_timeframes.length > 0
      ? prefs.toolbar_timeframes
      : (localCustom.toolbar_timeframes ?? DEFAULT_TOOLBAR_TIMEFRAMES),
  );
  let watchlistOpen = prefs.watchlist_open ?? true;
  let volumeVisible = prefs.volume_visible ?? true;
  let tradeHistoryEnabled = (() => {
    if (typeof prefs.trade_history_visible === 'boolean') return prefs.trade_history_visible;
    try {
      return localStorage.getItem(LOCAL_TRADE_HISTORY_ENABLED_KEY) === 'true';
    } catch {
      return false;
    }
  })();

  const hasBackendExtended =
    Object.prototype.hasOwnProperty.call(prefs, 'chart_config') ||
    Object.prototype.hasOwnProperty.call(prefs, 'native_indicators');
  const savedChartConfig =
    prefs.chart_config != null ? prefs.chart_config : (localCustom.chart_config ?? null);
  const savedNativeList: NativeIndicatorPref[] | null =
    prefs.native_indicators != null
      ? prefs.native_indicators
      : (localCustom.native_indicators ?? null);
  let activeTheme: 'light' | 'dark' =
    hasBackendExtended &&
    (prefs.chart_config != null || prefs.native_indicators != null || prefs.theme === 'dark')
      ? prefs.theme === 'dark'
        ? 'dark'
        : 'light'
      : (localCustom.theme ?? (prefs.theme === 'dark' ? 'dark' : 'light'));

  let customTimezones: string[] = (
    Array.isArray(prefs.custom_timezones) && prefs.custom_timezones.length > 0
      ? prefs.custom_timezones
      : (localCustom.custom_timezones ?? [])
  ).filter((z): z is string => typeof z === 'string' && isValidIanaOrOffsetZone(z));

  const rawSavedTimezone =
    prefs.timezone ??
    localCustom.timezone ??
    (savedChartConfig?.timeScale?.timezone as string | undefined) ??
    'Etc/UTC';
  let activeTimezoneChoice =
    rawSavedTimezone === EXCHANGE_TIMEZONE_ID
      ? EXCHANGE_TIMEZONE_ID
      : isValidIanaOrOffsetZone(rawSavedTimezone)
        ? normalizeTimezone(rawSavedTimezone)
        : 'Etc/UTC';

  function resolveDisplayTimezone(choice: string): string {
    if (choice === EXCHANGE_TIMEZONE_ID) {
      return resolveMt5ExchangeZone();
    }
    const norm = normalizeTimezone(choice);
    return isValidIanaOrOffsetZone(norm) ? norm : 'Etc/UTC';
  }

  let restoringConfig = false;
  let nativeInitialized = savedNativeList === null;

  function applyShellTheme(theme: 'light' | 'dark', velaTheme?: VelaTheme | null) {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    document.documentElement.classList.toggle('light', theme !== 'dark');
    el.themeIconSun.classList.toggle('hidden', theme !== 'dark');
    el.themeIconMoon.classList.toggle('hidden', theme === 'dark');
    el.themeToggleBtn.title =
      theme === 'dark' ? 'Switch to Light Theme' : 'Switch to Dark Theme';
    ensureUIHost(el.chartContainer, velaTheme ?? (theme === 'dark' ? DARK_THEME : LIGHT_THEME));
  }

  applyShellTheme(activeTheme);

  const HISTORY_PREFETCH_BARS = 10;
  let currentBarsTarget = initialBarsForTimeframe(activeTf);
  let oldestLoadedTime = Infinity;
  let loadedBarsCount = 0;
  let historyGenesisCooldownUntil = 0;
  let consecutiveEmptyGenesis = 0;
  let genesisRetryTimer: number | null = null;
  let preExtendOldestTime = Infinity;
  let preExtendBarsCount = 0;
  let historySyncPillActive = false;
  let extendingHistory = false;
  let explicitScrollBackPending = false;
  let pendingRangeError = false;
  let switchingMarket = false;
  let switchSeq = 0;
  let syncPillTimer: number | null = null;

  function showChartSyncStatus(symbol: string, message?: string) {
    if (syncPillTimer !== null) {
      clearTimeout(syncPillTimer);
      syncPillTimer = null;
    }
    el.chartSyncText.textContent = message || `Syncing ${stripProviderPrefix(symbol)} history from MT5…`;
    el.chartSyncPill.classList.remove('hidden');
  }

  function scheduleChartSyncStatus(symbol: string, message?: string) {
    if (syncPillTimer !== null) {
      clearTimeout(syncPillTimer);
    }
    syncPillTimer = window.setTimeout(() => {
      syncPillTimer = null;
      if (switchingMarket || extendingHistory) {
        showChartSyncStatus(symbol, message);
      }
    }, 350);
  }

  function hideChartSyncStatus() {
    if (syncPillTimer !== null) {
      clearTimeout(syncPillTimer);
      syncPillTimer = null;
    }
    el.chartSyncPill.classList.add('hidden');
  }

  function resetHistoryPaginationState(nextBars: number) {
    if (genesisRetryTimer !== null) {
      clearTimeout(genesisRetryTimer);
      genesisRetryTimer = null;
    }
    currentBarsTarget = nextBars;
    oldestLoadedTime = Infinity;
    loadedBarsCount = 0;
    historyGenesisCooldownUntil = 0;
    consecutiveEmptyGenesis = 0;
    preExtendOldestTime = Infinity;
    preExtendBarsCount = 0;
    historySyncPillActive = false;
    extendingHistory = false;
    explicitScrollBackPending = false;
    pendingRangeError = false;
  }

  const liveBridge = new RawChartingLiveBridge(activeSymbol, activeTf);
  const provider = createRawChartingDataProvider(liveBridge, {
    onRangeError: () => {
      pendingRangeError = true;
    },
    onColdSyncing: (sym) => {
      showChartSyncStatus(sym, `Downloading ${sym} candles from MT5…`);
    },
    getSupportedTimeframes: () => {
      const merged = [
        ...MT5_STANDARD_TIMEFRAMES.map((t) => t.id),
        ...customTimeframes,
        ...toolbarTimeframes,
      ];
      return sortTimeframesByDuration(Array.from(new Set(merged)));
    },
  });

  registerReplayTradeOverlayLayer(REPLAY_TRADES_LAYER_ID);
  registerReplayTradeOverlayLayer(LIVE_TRADES_LAYER_ID);
  registerMt5TradeHistoryLayer();
  ensureChartNoteCoordLayer();

  const chart = new Vela(el.chartContainer, {
    symbol: activeSymbol,
    timeframe: activeTf,
    bars: initialBarsForTimeframe(activeTf),
    live: true,
    theme: activeTheme,
    volume: savedNativeList === null ? volumeVisible : false,
    currentPriceLine: true,
    drawings: {
      toolbar: true,
      clearOnSymbolChange: true,
    },
  });

  // Ensure the Top-Left TradingView-style Live Demo quick order bar lives inside #chart-container
  // so it inherits --vela-toolbar-gutter and --ohlc-statusline-height directly.
  el.chartContainer.appendChild(el.liveQuickTrade);

  // Remove bottom-left Vela branding mark
  chart.renderer.set('attribution', false);

  if (savedChartConfig && typeof savedChartConfig === 'object') {
    restoringConfig = true;
    try {
      const sanitized = { ...savedChartConfig } as Record<string, any>;
      delete sanitized.attribution;
      delete sanitized.stacking;
      chart.renderer.applyConfig(sanitized);
    } catch {
      // ignore incompatible saved chart config fields
    } finally {
      restoringConfig = false;
    }
  }

  let lastAppliedRendererZone = normalizeTimezone(resolveDisplayTimezone(activeTimezoneChoice));
  restoringConfig = true;
  try {
    chart.renderer.applyConfig({ timeScale: { timezone: lastAppliedRendererZone } } as any);
  } catch {
    // ignore invalid initial timezone fallback
  } finally {
    restoringConfig = false;
  }

  const pineEngine = new ParallelPineEngine();
  chart.registerEngine('pine', pineEngine);
  chart.data.registerProvider('rawcharting', provider);

  // ---------------- Status UI & MT5 Terminal Switcher ----------------
  let latestMt5Status: Mt5Status | null = null;
  let latestTerminalsState: Mt5TerminalsResponse | null = null;
  let terminalSwitchBusy = false;
  let ohlcStatusline: OhlcStatuslineHandle | null = null;
  let tfPicker: TimeframePickerHandle | null = null;
  let tzPicker: TimezonePickerHandle | null = null;
  let newsPanel: NewsPanelHandle | null = null;
  let aiHandle: AIAssistantHandle | null = null;
  let notesPanel: NotesPanelHandle | null = null;
  let chartNoteOverlay: ChartNoteOverlayHandle | null = null;
  let updateManager: UpdateManagerHandle | null = null;
  let replayTrading: ReplayTradingController | null = null;
  let liveTrading: ReplayTradingController | null = null;
  let mt5TradeHistory: Mt5TradeHistoryController | null = null;
  let liveDemoEnabled = (() => {
    try {
      return localStorage.getItem(LOCAL_LIVE_DEMO_ENABLED_KEY) === 'true';
    } catch {
      return false;
    }
  })();

  function activeBrokerLabel(): string {
    return latestMt5Status?.broker_name?.trim() || 'MT5';
  }

  function updateDocumentTitle(): void {
    const broker = activeBrokerLabel();
    document.title = latestMt5Status?.connected ? `${activeSymbol} · ${broker} · RawCharting` : `${activeSymbol} · RawCharting`;
  }

  function renderTerminalMenu(): void {
    const list = latestTerminalsState?.terminals ?? [];
    const runningCount = list.filter((t) => t.running).length;
    el.tmSubtitle.textContent =
      runningCount === 0
        ? 'No running MT5 terminal detected'
        : runningCount === 1
          ? '1 running MT5 terminal detected'
          : `${runningCount} running MT5 terminals detected`;

    el.tmList.innerHTML = '';
    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'tm-empty';
      empty.textContent =
        'Open any MetaTrader 5 terminal and log in, then click ↻ to connect automatically.';
      el.tmList.appendChild(empty);
      return;
    }

    for (const term of list) {
      const card = document.createElement('div');
      card.className = `tm-item${term.running ? ' is-running' : ' is-offline'}${
        term.connected ? ' is-connected' : ''
      }`;
      card.title = term.path;

      const top = document.createElement('div');
      top.className = 'tm-item-top';

      const nameEl = document.createElement('span');
      nameEl.className = 'tm-broker-name';
      nameEl.textContent = term.broker_name || 'MT5 Terminal';

      const badges = document.createElement('div');
      badges.className = 'tm-badges';
      if (term.connected) {
        const b = document.createElement('span');
        b.className = 'tm-badge connected';
        b.textContent = 'Connected';
        badges.appendChild(b);
      }
      if (term.is_default) {
        const b = document.createElement('span');
        b.className = 'tm-badge default';
        b.textContent = 'Default';
        badges.appendChild(b);
      }
      if (!term.running) {
        const b = document.createElement('span');
        b.className = 'tm-badge offline';
        b.textContent = 'Offline';
        badges.appendChild(b);
      }
      top.append(nameEl, badges);

      const metaParts: string[] = [];
      if (term.server) metaParts.push(term.server);
      else if (term.terminal_name) metaParts.push(term.terminal_name);
      if (term.account_mode) metaParts.push(term.account_mode);
      if (term.account_login) metaParts.push(`#${term.account_login}`);
      if (metaParts.length === 0) {
        metaParts.push(term.running ? 'Running MT5 (click Connect to inspect)' : 'Saved default (not running)');
      }

      const metaEl = document.createElement('div');
      metaEl.className = 'tm-meta';
      metaEl.textContent = metaParts.join(' · ');

      const pathEl = document.createElement('div');
      pathEl.className = 'tm-path';
      pathEl.textContent = term.path;

      const actions = document.createElement('div');
      actions.className = 'tm-actions';

      const defBtn = document.createElement('button');
      defBtn.type = 'button';
      defBtn.className = `tm-action-btn${term.is_default ? ' is-default-active' : ''}`;
      defBtn.textContent = term.is_default ? 'Default ★' : 'Set Default';
      defBtn.disabled = term.is_default || terminalSwitchBusy;
      defBtn.title = term.is_default
        ? 'Current startup default MT5 terminal'
        : 'Connect to this terminal automatically on future launches';
      defBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void handleSetDefaultTerminal(term);
      });
      actions.appendChild(defBtn);

      if (term.running) {
        const connBtn = document.createElement('button');
        connBtn.type = 'button';
        connBtn.className = `tm-action-btn${term.connected ? '' : ' primary'}`;
        connBtn.textContent = term.connected ? 'Active' : 'Connect';
        connBtn.disabled = term.connected || terminalSwitchBusy;
        connBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          void handleSwitchTerminal(term);
        });
        actions.appendChild(connBtn);
      }

      card.append(top, metaEl, pathEl, actions);
      if (term.running && !term.connected) {
        card.style.cursor = 'pointer';
        card.addEventListener('click', () => {
          if (!terminalSwitchBusy) {
            void handleSwitchTerminal(term);
          }
        });
      }
      el.tmList.appendChild(card);
    }
  }

  async function refreshTerminalMenuList(): Promise<void> {
    try {
      latestTerminalsState = await api.getTerminals();
      renderTerminalMenu();
    } catch {
      el.tmSubtitle.textContent = 'Unable to query running MT5 terminals';
    }
  }

  function closeTerminalMenu(): void {
    el.terminalMenu.classList.add('hidden');
    el.statusPill.setAttribute('aria-expanded', 'false');
  }

  function openTerminalMenu(): void {
    closeChartStyleMenu();
    tfPicker?.closeAll();
    tzPicker?.close();
    const rect = el.statusPill.getBoundingClientRect();
    el.terminalMenu.classList.remove('hidden');
    el.statusPill.setAttribute('aria-expanded', 'true');
    const menuWidth = el.terminalMenu.offsetWidth || 356;
    const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
    el.terminalMenu.style.left = `${left}px`;
    el.terminalMenu.style.top = `${rect.bottom + 6}px`;
    renderTerminalMenu();
    void refreshTerminalMenuList();
  }

  async function handleSetDefaultTerminal(term: Mt5TerminalItem): Promise<void> {
    if (terminalSwitchBusy) return;
    terminalSwitchBusy = true;
    renderTerminalMenu();
    try {
      const res = await api.setDefaultTerminal(term.path);
      latestTerminalsState = res;
      if (latestMt5Status) {
        latestMt5Status.default_terminal_path = res.default_terminal_path;
      }
      renderTerminalMenu();
      showAppToast(`Default MT5 terminal set to ${term.broker_name}`);
    } catch (err: any) {
      showAppToast(err?.message || 'Failed to update default terminal', 'warn');
    } finally {
      terminalSwitchBusy = false;
      renderTerminalMenu();
    }
  }

  async function handleSwitchTerminal(term: Mt5TerminalItem, makeDefault = false): Promise<void> {
    if (terminalSwitchBusy) return;
    terminalSwitchBusy = true;
    renderTerminalMenu();
    try {
      const res = await api.selectTerminal(term.path, makeDefault);
      latestTerminalsState = {
        terminals: res.terminals,
        active_terminal_path: res.active_terminal_path,
        default_terminal_path: res.default_terminal_path,
      };
      liveBridge.clearAllCaches();
      watchlistTickMap.clear();
      watchlistPanel?.clearTicks();
      applyStatus(res.status);
      renderTerminalMenu();
      closeTerminalMenu();
      void refineMt5ServerClock();
      replayTrading?.refreshBrokerSpecs();
      liveTrading?.refreshBrokerSpecs();

      const mySeq = ++switchSeq;
      resetHistoryPaginationState(initialBarsForTimeframe(activeTf));
      switchingMarket = true;
      try {
        await chart.setMarket({
          symbol: resolveChartSymbol(activeSymbol),
          timeframe: activeTf,
          bars: currentBarsTarget,
          force: true,
        });
      } catch {
        const symRes = await api.getSymbols().catch(() => null);
        const fallbackSym = symRes?.symbols?.[0]?.name;
        if (fallbackSym) {
          await switchMarket(fallbackSym, activeTf);
        }
      } finally {
        if (mySeq === switchSeq) {
          switchingMarket = false;
        }
        hideChartSyncStatus();
      }

      mt5TradeHistory?.onAccountChanged();
      mt5TradeHistory?.onBarsUpdated();
      const label = res.status.broker_name || term.broker_name || 'MT5';
      showAppToast(`Connected to ${label}${res.status.server ? ` (${res.status.server})` : ''}`);
    } catch (err: any) {
      showAppToast(err?.message || 'Could not switch MT5 terminal', 'warn');
    } finally {
      terminalSwitchBusy = false;
      renderTerminalMenu();
    }
  }

  function applyStatus(status: Mt5Status) {
    const hadPriorStatus = latestMt5Status !== null;
    const wasConnected = latestMt5Status?.connected === true;
    const prevBroker = latestMt5Status?.broker_name ?? null;
    const prevActivePath = latestMt5Status?.active_terminal_path ?? null;
    const prevLogin = latestMt5Status?.account_login ?? null;
    const prevServer = latestMt5Status?.server ?? null;
    latestMt5Status = status;

    if (status.connected) {
      const broker = status.broker_name?.trim() || 'MT5';
      setActiveBrokerName(broker);
      setMt5ServerOffsetMs(status.server_offset_ms);
      if (hadPriorStatus && !wasConnected) {
        void refineMt5ServerClock();
        requestAnimationFrame(() => maybeLoadOlderHistory(chart.getVisibleRange()));
      }
      if (activeTimezoneChoice === EXCHANGE_TIMEZONE_ID) {
        const nextExchangeZone = normalizeTimezone(resolveDisplayTimezone(EXCHANGE_TIMEZONE_ID));
        if (nextExchangeZone !== lastAppliedRendererZone) {
          lastAppliedRendererZone = nextExchangeZone;
          restoringConfig = true;
          try {
            chart.renderer.applyConfig({ timeScale: { timezone: nextExchangeZone } } as any);
          } finally {
            restoringConfig = false;
          }
        }
        tzPicker?.refresh();
      } else if (prevBroker !== status.broker_name) {
        tzPicker?.refresh();
      }

      el.statusPill.classList.remove('disconnected');
      el.statusPill.classList.add('connected');
      el.statusText.textContent = `${broker} Connected`;
      const acctInfo = status.account_login ? ` #${status.account_login}` : '';
      el.statusPill.title = `${broker} MT5 · ${status.server ?? 'Server'} (${status.account_mode ?? 'Account'}${acctInfo}) — click to switch terminal`;
      el.connectionBanner.classList.add('hidden');

      if (!wasConnected || prevActivePath !== status.active_terminal_path) {
        if (!el.terminalMenu.classList.contains('hidden')) {
          void refreshTerminalMenuList();
        }
      }
    } else {
      el.statusPill.classList.remove('connected');
      el.statusPill.classList.add('disconnected');
      el.statusText.textContent =
        status.status === 'backend_unreachable' ? 'Bridge Offline' : 'MT5 Disconnected';
      el.statusPill.title = `${status.message || 'MetaTrader 5 is not running'} — click to view terminals`;
      el.connectionBannerText.textContent =
        status.message || 'No MetaTrader 5 terminal is running. Open MetaTrader 5 and log in to stream live prices.';
      el.connectionBanner.classList.remove('hidden');
      if (!el.terminalMenu.classList.contains('hidden')) {
        void refreshTerminalMenuList();
      }
    }
    updateDocumentTitle();
    ohlcStatusline?.refreshStatus();
    liveTrading?.syncUI();
    if (
      wasConnected !== status.connected ||
      prevActivePath !== (status.active_terminal_path ?? null) ||
      prevLogin !== (status.account_login ?? null) ||
      prevServer !== (status.server ?? null)
    ) {
      mt5TradeHistory?.onAccountChanged();
    }
  }

  el.statusPill.addEventListener('click', (e) => {
    e.stopPropagation();
    if (el.terminalMenu.classList.contains('hidden')) {
      openTerminalMenu();
    } else {
      closeTerminalMenu();
    }
  });

  el.tmRefreshBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    void refreshTerminalMenuList();
  });

  document.addEventListener('pointerdown', (e) => {
    if (el.terminalMenu.classList.contains('hidden')) return;
    const target = e.target as Node;
    if (!el.terminalMenu.contains(target) && !el.statusPill.contains(target)) {
      closeTerminalMenu();
    }
  });

  liveBridge.onStatus(applyStatus);
  void initialStatusPromise.then(applyStatus);

  el.retryConnectBtn.addEventListener('click', async () => {
    const status = await api.getStatus(true).catch(() => null);
    if (status) applyStatus(status);
    if (status?.connected) {
      liveBridge.clearAllCaches();
      replayTrading?.refreshBrokerSpecs();
      liveTrading?.refreshBrokerSpecs();
      const mySeq = ++switchSeq;
      resetHistoryPaginationState(initialBarsForTimeframe(activeTf));
      switchingMarket = true;
      try {
        await chart.setMarket({
          symbol: resolveChartSymbol(activeSymbol),
          timeframe: activeTf,
          bars: currentBarsTarget,
          force: true,
        });
      } finally {
        if (mySeq === switchSeq) {
          switchingMarket = false;
        }
        hideChartSyncStatus();
      }
    }
  });

  // ---------------- Watchlist State ----------------
  let watchlistSymbols: string[] = [];
  const watchlistTickMap = new Map<string, WatchlistTick>();
  let watchlistPanel: WatchlistPanelHandle | null = null;

  // ---------------- Market / Symbol / Timeframe ----------------
  function resolveChartSymbol(sym: string): string {
    const clean = stripProviderPrefix(sym);
    return chart.data.resolve(clean) ? clean : `rawcharting:${clean}`;
  }

  function updateMarketUI() {
    el.activeSymbolLabel.textContent = activeSymbol;
    tfPicker?.refresh();
    for (const btn of el.tfGroup.querySelectorAll<HTMLButtonElement>('.tf-btn')) {
      btn.classList.toggle('active', btn.dataset.tf === activeTf);
    }
    updateDocumentTitle();
    watchlistPanel?.setActiveSymbol(activeSymbol);
    ohlcStatusline?.refreshMarket();
    newsPanel?.setSymbol(activeSymbol);
    replayTrading?.syncUI();
    liveTrading?.syncUI();
  }

  ohlcStatusline = createOhlcStatusline({
    container: el.chartContainer,
    chart,
    getMarket: () => ({
      symbol: activeSymbol,
      timeframe: activeTf,
      description: liveBridge.getDescription(activeSymbol),
      digits: liveBridge.hasDigits(activeSymbol) ? liveBridge.getDigits(activeSymbol) : null,
    }),
    getStatus: () => latestMt5Status,
    getLatestRawBar: () => liveBridge.getLatestBar(activeSymbol, activeTf),
    extraShiftEl: el.liveQuickTrade,
  });

  liveBridge.onSymbolMeta((sym) => {
    if (sym === activeSymbol) {
      ohlcStatusline?.refresh();
    }
  });

  // ---------------- Deep History (Auto-Extend on Scroll Left) ----------------
  function maybeLoadOlderHistory(vp: { from: number; to: number } | null) {
    if (!vp || extendingHistory || switchingMarket) return;
    if (Date.now() < historyGenesisCooldownUntil) return;
    if (chart.replay.state.active) return;
    if (latestMt5Status && !latestMt5Status.connected) return;
    if (!Number.isFinite(oldestLoadedTime) || currentBarsTarget >= MAX_BARS_TARGET) return;
    // Vela clamps getVisibleRange().from to rawBars[0].time, so scrolling to/past the
    // oldest candle never yields vp.from < oldestLoadedTime; trigger near or at the left edge.
    const prefetchMs = HISTORY_PREFETCH_BARS * timeframeToMs(activeTf);
    if (vp.from <= oldestLoadedTime + prefetchMs) {
      const nextTarget = Math.min(
        MAX_BARS_TARGET,
        Math.max(currentBarsTarget, loadedBarsCount) + historyStepForTimeframe(activeTf),
      );
      if (nextTarget <= currentBarsTarget) return;
      if (genesisRetryTimer !== null) {
        clearTimeout(genesisRetryTimer);
        genesisRetryTimer = null;
      }
      extendingHistory = true;
      explicitScrollBackPending = true;
      pendingRangeError = false;
      preExtendOldestTime = oldestLoadedTime;
      preExtendBarsCount = loadedBarsCount;
      currentBarsTarget = nextTarget;
      historySyncPillActive = true;
      scheduleChartSyncStatus(
        activeSymbol,
        `Loading older ${stripProviderPrefix(activeSymbol)} history from MT5…`,
      );
      void chart.setMarket({ bars: currentBarsTarget }).catch(() => {
        extendingHistory = false;
        historySyncPillActive = false;
        if (!switchingMarket) hideChartSyncStatus();
      });
    }
  }

  chart.on('history:progress', ({ loaded }) => {
    extendingHistory = true;
    if (loaded > 0) loadedBarsCount = loaded;
  });

  chart.on('history:complete', ({ reason, oldestTime, barsLoaded }) => {
    extendingHistory = false;
    const wasExplicitScroll = explicitScrollBackPending;
    explicitScrollBackPending = false;

    const prevOldest = preExtendOldestTime;
    const prevCount = preExtendBarsCount;
    const madeProgress =
      (barsLoaded > 0 && barsLoaded > prevCount) ||
      (oldestTime > 0 && Number.isFinite(prevOldest) && oldestTime < prevOldest);

    if (barsLoaded > 0) {
      loadedBarsCount = barsLoaded;
      currentBarsTarget = Math.max(currentBarsTarget, barsLoaded);
    }
    if (oldestTime > 0) oldestLoadedTime = oldestTime;

    const rangeErrored = pendingRangeError;
    pendingRangeError = false;

    if (madeProgress) {
      consecutiveEmptyGenesis = 0;
      historyGenesisCooldownUntil = 0;
    }

    if (reason === 'genesis' && !rangeErrored && wasExplicitScroll && !madeProgress) {
      consecutiveEmptyGenesis += 1;
      if (consecutiveEmptyGenesis <= 2) {
        // MT5 may still be downloading older history asynchronously after the first empty response.
        const retryDelayMs = consecutiveEmptyGenesis === 1 ? 1800 : 3200;
        historyGenesisCooldownUntil = Date.now() + retryDelayMs;
        const retrySeq = switchSeq;
        if (genesisRetryTimer !== null) clearTimeout(genesisRetryTimer);
        genesisRetryTimer = window.setTimeout(() => {
          genesisRetryTimer = null;
          if (retrySeq !== switchSeq || switchingMarket || extendingHistory) return;
          maybeLoadOlderHistory(chart.getVisibleRange());
        }, retryDelayMs + 40);
        if (historySyncPillActive && !switchingMarket) {
          showChartSyncStatus(
            activeSymbol,
            `Syncing older ${stripProviderPrefix(activeSymbol)} history from MT5…`,
          );
        }
      } else {
        historyGenesisCooldownUntil =
          Date.now() + Math.min(30_000, 4_000 * (consecutiveEmptyGenesis - 1));
        historySyncPillActive = false;
        if (!switchingMarket) hideChartSyncStatus();
      }
      mt5TradeHistory?.onBarsUpdated();
      return;
    }

    historySyncPillActive = false;
    if (!switchingMarket) {
      hideChartSyncStatus();
    }

    if (reason === 'aborted' || rangeErrored) {
      historyGenesisCooldownUntil = Date.now() + 1500;
    }

    if (reason === 'depth' && !rangeErrored) {
      requestAnimationFrame(() => {
        maybeLoadOlderHistory(chart.getVisibleRange());
      });
    }
    mt5TradeHistory?.onBarsUpdated();
  });

  chart.on('viewport:changed', (vp) => {
    maybeLoadOlderHistory(vp);
    mt5TradeHistory?.onViewportChanged(vp);
  });

  let configSaveTimer: number | null = null;

  function collectNativeIndicatorPrefs(): NativeIndicatorPref[] {
    return chart
      .indicators()
      .filter((h) => Boolean(h.nativeType))
      .map((h) => {
        const entry: NativeIndicatorPref = {
          type: h.nativeType!,
          visible: h.visible,
        };
        const inputs = h.inputValues();
        if (inputs && Object.keys(inputs).length > 0) {
          entry.inputs = inputs;
        }
        return entry;
      });
  }

  function collectChartConfig(): Record<string, any> | null {
    try {
      const cfg = chart.renderer.getConfig() as Record<string, any> | null;
      if (!cfg || typeof cfg !== 'object') return null;
      const clone = { ...cfg };
      delete clone.stacking;
      delete clone.attribution;
      return clone;
    } catch {
      return null;
    }
  }

  function persistPreferences(keepalive = false) {
    const chartConfig = collectChartConfig();
    const nativeIndicators = nativeInitialized ? collectNativeIndicatorPrefs() : savedNativeList;
    writeLocalCustomPrefs({
      theme: activeTheme,
      timezone: activeTimezoneChoice,
      custom_timezones: customTimezones,
      toolbar_timeframes: toolbarTimeframes,
      custom_timeframes: customTimeframes,
      chart_config: chartConfig,
      native_indicators: nativeIndicators,
    });
    void api.savePreferences(
      {
        symbol: activeSymbol,
        timeframe: activeTf,
        toolbar_timeframes: toolbarTimeframes,
        custom_timeframes: customTimeframes,
        watchlist_open: watchlistOpen,
        volume_visible: volumeVisible,
        trade_history_visible: tradeHistoryEnabled,
        theme: activeTheme,
        timezone: activeTimezoneChoice,
        custom_timezones: customTimezones,
        chart_config: chartConfig,
        native_indicators: nativeIndicators,
      },
      keepalive,
    );
  }

  function scheduleConfigPersist() {
    if (configSaveTimer !== null) clearTimeout(configSaveTimer);
    configSaveTimer = window.setTimeout(() => {
      configSaveTimer = null;
      persistPreferences();
    }, 250);
  }

  // ---------------- Chart Customization (Style, Settings, Theme, Context Menu) ----------------
  const STYLE_LABELS: Record<string, string> = {
    candles: 'Candles',
    hollow: 'Hollow Candles',
    bars: 'Bars',
    line: 'Line',
    linemarkers: 'Line Markers',
    stepline: 'Step Line',
    area: 'Area',
    baseline: 'Baseline',
    columns: 'Columns',
    heikinashi: 'Heikin Ashi',
  };

  function currentUiPriceStyle(): string {
    const cfg = chart.renderer.getConfig() as {
      candles?: { bodyVisible?: boolean; borderVisible?: boolean };
      series?: { style?: string };
    } | null;
    const raw =
      (chart.renderer.get('shownPriceStyle') as string | undefined) ||
      cfg?.series?.style ||
      'candles';
    if (
      raw === 'candles' &&
      cfg?.candles &&
      cfg.candles.bodyVisible === false &&
      cfg.candles.borderVisible !== false
    ) {
      return 'hollow';
    }
    return raw;
  }

  function syncChartStyleUI() {
    const activeStyle = currentUiPriceStyle();
    el.chartStyleLabel.textContent = STYLE_LABELS[activeStyle] ?? activeStyle;
    el.chartStyleMenu.querySelectorAll<HTMLButtonElement>('.chart-style-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.style === activeStyle);
    });
  }

  function closeChartStyleMenu() {
    el.chartStyleMenu.classList.add('hidden');
    el.chartStyleBtn.setAttribute('aria-expanded', 'false');
  }

  function openChartStyleMenu() {
    closeTerminalMenu();
    tfPicker?.closeAll();
    tzPicker?.close();
    const rect = el.chartStyleBtn.getBoundingClientRect();
    syncChartStyleUI();
    el.chartStyleMenu.classList.remove('hidden');
    el.chartStyleBtn.setAttribute('aria-expanded', 'true');
    const menuWidth = el.chartStyleMenu.offsetWidth || 196;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8));
    el.chartStyleMenu.style.left = `${left}px`;
    el.chartStyleMenu.style.top = `${rect.bottom + 4}px`;
  }

  function applyChartStyleChoice(choice: string) {
    if (choice === 'hollow') {
      chart.renderer.applyConfig({
        candles: { bodyVisible: false, borderVisible: true },
      });
      chart.renderer.set('priceStyle', 'candles');
    } else if (choice === 'candles') {
      chart.renderer.applyConfig({
        candles: { bodyVisible: true },
      });
      chart.renderer.set('priceStyle', 'candles');
    } else {
      chart.renderer.set('priceStyle', choice);
    }
    syncChartStyleUI();
    scheduleConfigPersist();
    chart.renderer.focus();
  }

  el.chartStyleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (el.chartStyleMenu.classList.contains('hidden')) {
      openChartStyleMenu();
    } else {
      closeChartStyleMenu();
    }
  });

  el.chartStyleMenu.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('.chart-style-item');
    if (!btn) return;
    const styleChoice = btn.dataset.style;
    closeChartStyleMenu();
    if (styleChoice) applyChartStyleChoice(styleChoice);
  });

  document.addEventListener('pointerdown', (e) => {
    if (el.chartStyleMenu.classList.contains('hidden')) return;
    const target = e.target as Node;
    if (!el.chartStyleMenu.contains(target) && !el.chartStyleBtn.contains(target)) {
      closeChartStyleMenu();
    }
  });

  el.themeToggleBtn.addEventListener('click', () => {
    closeChartStyleMenu();
    chart.setTheme(activeTheme === 'dark' ? 'light' : 'dark');
  });

  el.chartSettingsBtn.addEventListener('click', () => {
    closeChartStyleMenu();
    tfPicker?.closeAll();
    tzPicker?.close();
    closeSymbolModal();
    closeIndicatorsModal();
    chart.renderer.openSettings();
  });

  chart.on('theme:changed', (resolvedTheme) => {
    activeTheme = isDarkColor(resolvedTheme?.background) ? 'dark' : 'light';
    applyShellTheme(activeTheme, resolvedTheme);
    syncChartStyleUI();
    scheduleConfigPersist();
  });

  chart.on('priceStyle:change', () => {
    queueMicrotask(() => {
      syncChartStyleUI();
      if (!restoringConfig) scheduleConfigPersist();
    });
  });

  function applyTimezoneChoice(
    choice: string,
    opts?: { saveCustom?: boolean; fromRenderer?: boolean },
  ) {
    const trimmed = String(choice || '').trim();
    let nextChoice: string;
    if (trimmed === EXCHANGE_TIMEZONE_ID) {
      nextChoice = EXCHANGE_TIMEZONE_ID;
    } else if (isValidIanaOrOffsetZone(trimmed)) {
      nextChoice = normalizeTimezone(trimmed);
    } else {
      return;
    }

    activeTimezoneChoice = nextChoice;

    if (
      opts?.saveCustom &&
      nextChoice !== EXCHANGE_TIMEZONE_ID &&
      nextChoice !== 'Etc/UTC'
    ) {
      customTimezones = [
        nextChoice,
        ...customTimezones.filter((z) => normalizeTimezone(z) !== nextChoice),
      ].slice(0, 12);
    }

    const resolvedZone = normalizeTimezone(resolveDisplayTimezone(activeTimezoneChoice));
    lastAppliedRendererZone = resolvedZone;

    if (!opts?.fromRenderer) {
      restoringConfig = true;
      try {
        chart.renderer.applyConfig({ timeScale: { timezone: resolvedZone } } as any);
      } finally {
        restoringConfig = false;
      }
    }

    tzPicker?.refresh();
    syncReplayUI();
    scheduleConfigPersist();
  }

  function removeCustomTimezone(zone: string) {
    const norm = normalizeTimezone(zone);
    customTimezones = customTimezones.filter((z) => normalizeTimezone(z) !== norm);
    tzPicker?.refresh();
    scheduleConfigPersist();
  }

  tzPicker = createTimezonePicker({
    bottombarEl: el.chartBottombar,
    quickGroupEl: el.tzQuickGroup,
    pickerBtn: el.tzPickerBtn,
    clockTextEl: el.tzClockText,
    labelTextEl: el.tzLabelText,
    chart,
    getChoice: () => activeTimezoneChoice,
    getCustomZones: () => customTimezones,
    getBrokerLabel: () => activeBrokerLabel(),
    resolveZone: resolveDisplayTimezone,
    onSelect: (zone, opts) => applyTimezoneChoice(zone, opts),
    onRemoveCustom: (zone) => removeCustomTimezone(zone),
  });

  const unregisterTimeAxisAction = registerWidgetAction({
    id: 'rawcharting.custom-timezone',
    target: 'context:time-axis',
    label: 'Custom time zone…',
    order: -5,
    run: () => {
      tzPicker?.open('custom');
    },
  });

  chart.renderer.onConfigChanged(() => {
    syncChartStyleUI();
    const rendererZone = normalizeTimezone(
      ((chart.renderer.getConfig() as any)?.timeScale?.timezone as string | undefined) || 'Etc/UTC',
    );
    if (!restoringConfig && rendererZone !== lastAppliedRendererZone) {
      applyTimezoneChoice(rendererZone, { fromRenderer: true });
      return;
    }
    if (!restoringConfig) scheduleConfigPersist();
  });

  const contextMenu = new ChartContextMenu(el.chartContainer, {
    resetView: () => resetChartView(),
    timezone: () => activeTimezoneChoice,
    setTimezone: (zone: string) => applyTimezoneChoice(zone),
    getContext: () => ({ chart } as any),
  });
  contextMenu.onChart(chart);
  syncChartStyleUI();

  chart.on('data:unavailable', ({ symbol, timeframe }) => {
    switchingMarket = false;
    hideChartSyncStatus();
    showAppToast(`Unable to load ${stripProviderPrefix(symbol)} (${timeframe}) from MT5`, 'warn');
  });

  async function switchMarket(nextSymbol: string, nextTf: string) {
    const cleanSym = stripProviderPrefix(nextSymbol);
    const cleanTf = normalizeTimeframeId(nextTf) ?? nextTf;
    const symbolChanged = cleanSym !== activeSymbol;
    const tfChanged = cleanTf !== activeTf;
    if (!symbolChanged && !tfChanged) return;

    const mySeq = ++switchSeq;

    if (symbolChanged) {
      flushDrawingsSave(activeSymbol, false);
    }

    activeSymbol = cleanSym;
    activeTf = cleanTf;
    const nextBars = initialBarsForTimeframe(activeTf);
    resetHistoryPaginationState(nextBars);
    switchingMarket = true;
    scheduleChartSyncStatus(activeSymbol);
    updateMarketUI();
    mt5TradeHistory?.onMarketChanged();
    liveBridge.setActiveMarket(activeSymbol, activeTf);
    scheduleConfigPersist();

    try {
      await chart.setMarket({
        symbol: resolveChartSymbol(activeSymbol),
        timeframe: activeTf,
        bars: nextBars,
      });
    } catch (err: any) {
      if (mySeq === switchSeq) {
        showAppToast(err?.message || `Failed to load ${activeSymbol} (${activeTf})`, 'warn');
      }
    } finally {
      if (mySeq === switchSeq) {
        switchingMarket = false;
        hideChartSyncStatus();
        mt5TradeHistory?.onBarsUpdated();
      }
    }
  }

  tfPicker = createTimeframePicker({
    groupEl: el.tfGroup,
    getActiveTimeframe: () => activeTf,
    getToolbarTimeframes: () => toolbarTimeframes,
    getCustomTimeframes: () => customTimeframes,
    onSelectTimeframe: (tf) => {
      void switchMarket(activeSymbol, tf);
    },
    onChangeToolbarTimeframes: (nextToolbar) => {
      toolbarTimeframes = sanitizeToolbarTimeframes(nextToolbar);
      tfPicker?.refresh();
      scheduleConfigPersist();
    },
    onAddCustomTimeframe: (tf, pinToToolbar) => {
      const norm = normalizeTimeframeId(tf) ?? tf;
      if (!MT5_STANDARD_TIMEFRAMES.some((t) => t.id === norm) && !customTimeframes.includes(norm)) {
        customTimeframes = sortTimeframesByDuration([...customTimeframes, norm]).slice(0, 32);
      }
      if (pinToToolbar && !toolbarTimeframes.includes(norm)) {
        const nextList = [...toolbarTimeframes, norm];
        toolbarTimeframes = sanitizeToolbarTimeframes(
          isDurationSorted(toolbarTimeframes) ? sortTimeframesByDuration(nextList) : nextList,
        );
      }
      tfPicker?.refresh();
      scheduleConfigPersist();
    },
    onRemoveCustomTimeframe: (tf) => {
      customTimeframes = customTimeframes.filter((x) => x !== tf);
      if (toolbarTimeframes.includes(tf) && toolbarTimeframes.length > 1) {
        toolbarTimeframes = toolbarTimeframes.filter((x) => x !== tf);
      }
      tfPicker?.refresh();
      scheduleConfigPersist();
    },
    onApplyCustomize: (nextToolbar, nextCustom) => {
      toolbarTimeframes = sanitizeToolbarTimeframes(nextToolbar);
      customTimeframes = sortTimeframesByDuration(sanitizeCustomTimeframes(nextCustom));
      tfPicker?.refresh();
      scheduleConfigPersist();
    },
  });

  updateMarketUI();

  el.tfGroup.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('.tf-btn');
    if (!btn || !btn.dataset.tf) return;
    void switchMarket(activeSymbol, btn.dataset.tf);
  });

  // ---------------- Drawings Persistence & Toggle ----------------
  let drawingsHidden = false;
  let restoringDrawings = false;
  let saveDrawingsTimer: number | null = null;
  let restoringChartNotes = false;
  let saveChartNotesTimer: number | null = null;
  let activeChartNotesSymbol = activeSymbol;
  let symbolLoadSeq = 0;

  function flushChartNotesSave(sym = activeChartNotesSymbol, keepalive = false) {
    if (restoringChartNotes || !chartNoteOverlay) return;
    if (saveChartNotesTimer !== null) {
      clearTimeout(saveChartNotesTimer);
      saveChartNotesTimer = null;
    }
    void api.saveChartNotes(stripProviderPrefix(sym), chartNoteOverlay.getCards(), keepalive);
  }

  function scheduleChartNotesSave() {
    if (restoringChartNotes || !chartNoteOverlay) return;
    const targetSym = stripProviderPrefix(activeChartNotesSymbol || activeSymbol);
    if (saveChartNotesTimer !== null) clearTimeout(saveChartNotesTimer);
    saveChartNotesTimer = window.setTimeout(() => {
      saveChartNotesTimer = null;
      if (!chartNoteOverlay) return;
      void api.saveChartNotes(targetSym, chartNoteOverlay.getCards());
    }, 140);
  }

  async function loadChartNotesAndDrawingsForSymbol(
    sym: string,
    prefetchedDrawings?: Awaited<ReturnType<typeof api.getDrawings>> | null,
    prefetchedChartNotes?: Awaited<ReturnType<typeof api.getChartNotes>> | null,
  ) {
    const clean = stripProviderPrefix(sym);
    const seq = ++symbolLoadSeq;
    activeChartNotesSymbol = clean;
    restoringDrawings = true;
    restoringChartNotes = true;
    try {
      const [drawRes, cardsRes] = await Promise.all([
        prefetchedDrawings !== undefined ? Promise.resolve(prefetchedDrawings) : api.getDrawings(clean),
        prefetchedChartNotes !== undefined ? Promise.resolve(prefetchedChartNotes) : api.getChartNotes(clean).catch(() => null),
      ]);
      if (seq !== symbolLoadSeq) return;

      const rawDrawings = (Array.isArray(drawRes?.drawings) ? drawRes.drawings : []) as Array<Record<string, any>>;
      const legacyNotes = rawDrawings.filter((d) => d && d.type === LEGACY_CHART_NOTE_DRAWING_TYPE);
      const cleanDrawings = legacyNotes.length > 0
        ? rawDrawings.filter((d) => !d || d.type !== LEGACY_CHART_NOTE_DRAWING_TYPE)
        : rawDrawings;

      chart.drawings.fromJSON({
        version: 1,
        drawings: cleanDrawings,
        ...(Array.isArray(drawRes?.groups) && drawRes.groups.length > 0 ? { groups: drawRes.groups } : {}),
      });
      const all = chart.drawings.all();
      drawingsHidden = all.length > 0 && all.every((d) => d.visible === false);
      el.toggleDrawingsBtn.classList.toggle('active', drawingsHidden);

      const loadedCards = Array.isArray(cardsRes?.cards) ? [...cardsRes.cards] : [];
      if (legacyNotes.length > 0) {
        let serverNotesCache: Array<{ id: string; title: string; content_html: string }> | null = null;
        for (const legacy of legacyNotes) {
          const anchor = Array.isArray(legacy.anchors) ? legacy.anchors[0] : null;
          if (!anchor || !Number.isFinite(anchor.time) || !Number.isFinite(anchor.price)) continue;
          const legacyProps = (legacy.props ?? {}) as Record<string, unknown>;
          const noteId = typeof legacyProps.noteId === 'string' ? legacyProps.noteId : '';
          let linkedNote = noteId ? notesPanel?.getNoteContent(noteId) : null;
          if (!linkedNote && noteId) {
            if (!serverNotesCache) {
              serverNotesCache = (await api.getNotes().catch(() => null))?.notes ?? [];
              if (seq !== symbolLoadSeq) return;
            }
            const found = serverNotesCache.find((n) => n.id === noteId);
            if (found) {
              linkedNote = { title: found.title, contentHtml: found.content_html };
            }
          }
          const title = linkedNote?.title ?? (typeof legacyProps.title === 'string' ? legacyProps.title : '');
          let contentHtml = linkedNote?.contentHtml ?? '';
          if (!contentHtml && Array.isArray(legacyProps.lines)) {
            contentHtml = (legacyProps.lines as Array<{ kind?: string; text?: string }>)
              .map((l) => (l?.text ? `<p>${l.text.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>` : ''))
              .join('');
          }
          loadedCards.push({
            id: typeof legacy.id === 'string' ? legacy.id : `mig_${Date.now().toString(36)}`,
            paneId: typeof legacy.paneId === 'string' ? legacy.paneId : 'price',
            time: anchor.time,
            price: anchor.price,
            w: typeof legacyProps.w === 'number' ? Math.max(240, Math.round(legacyProps.w)) : 300,
            h: typeof legacyProps.h === 'number' ? Math.max(190, Math.round(legacyProps.h)) : 240,
            noteId,
            title,
            contentHtml,
            toolbarCollapsed: false,
          });
        }
        void api.saveDrawings(clean, cleanDrawings, Array.isArray(drawRes?.groups) ? drawRes.groups : []);
        void api.saveChartNotes(clean, loadedCards);
      }

      chartNoteOverlay?.setVisible(!drawingsHidden);
      chartNoteOverlay?.loadCards(loadedCards);
    } catch {
      // ignore load failure
    } finally {
      if (seq === symbolLoadSeq) {
        restoringDrawings = false;
        restoringChartNotes = false;
      }
    }
  }

  function flushDrawingsSave(sym = stripProviderPrefix(chart.market.symbol || activeSymbol), keepalive = false) {
    if (restoringDrawings) return;
    if (saveDrawingsTimer !== null) {
      clearTimeout(saveDrawingsTimer);
      saveDrawingsTimer = null;
    }
    const doc = chart.drawings.toJSON();
    void api.saveDrawings(sym, doc.drawings, doc.groups, keepalive);
  }

  function scheduleSaveDrawings() {
    if (restoringDrawings) return;
    const targetSym = stripProviderPrefix(chart.market.symbol || activeSymbol);
    if (saveDrawingsTimer !== null) clearTimeout(saveDrawingsTimer);
    saveDrawingsTimer = window.setTimeout(() => {
      saveDrawingsTimer = null;
      const doc = chart.drawings.toJSON();
      void api.saveDrawings(targetSym, doc.drawings, doc.groups);
    }, 100);
  }

  function syncDrawingHistoryButtons() {
    el.undoDrawingBtn.disabled = !chart.drawings.canUndo();
    el.redoDrawingBtn.disabled = !chart.drawings.canRedo();
    const all = chart.drawings.all();
    drawingsHidden = all.length > 0 && all.every((d) => d.visible === false);
    el.toggleDrawingsBtn.classList.toggle('active', drawingsHidden);
  }

  function undoLastDrawing() {
    if (!chart.drawings.canUndo()) return;
    chart.drawings.undo();
    syncDrawingHistoryButtons();
    flushDrawingsSave();
    flashButtonConfirm(el.undoDrawingBtn);
    showAppToast('Undid drawing');
  }

  function redoLastDrawing() {
    if (!chart.drawings.canRedo()) return;
    chart.drawings.redo();
    syncDrawingHistoryButtons();
    flushDrawingsSave();
    flashButtonConfirm(el.redoDrawingBtn);
    showAppToast('Redid drawing');
  }

  for (const ev of [
    'drawing:created',
    'drawing:edited',
    'drawing:removed',
    'drawing:history',
    'drawing:groups',
  ] as const) {
    chart.on(ev, () => {
      syncDrawingHistoryButtons();
      scheduleSaveDrawings();
    });
  }
  chart.on('drawing:replaced', syncDrawingHistoryButtons);
  chart.on('drawing:tool', ({ type }) => {
    if (type !== null && chartNoteOverlay?.isPlacementArmed()) {
      chartNoteOverlay.cancelPlacement();
    }
  });

  el.undoDrawingBtn.addEventListener('click', undoLastDrawing);
  el.redoDrawingBtn.addEventListener('click', redoLastDrawing);

  chart.on('market:changed', ({ symbol, prev }) => {
    const clean = stripProviderPrefix(symbol);
    const prevClean = stripProviderPrefix(prev.symbol);
    if (clean !== prevClean) {
      flushChartNotesSave(prevClean, false);
      void loadChartNotesAndDrawingsForSymbol(clean);
    }
  });

  el.toggleDrawingsBtn.addEventListener('click', () => {
    const all = chart.drawings.all();
    drawingsHidden = !drawingsHidden;
    el.toggleDrawingsBtn.classList.toggle('active', drawingsHidden);
    chartNoteOverlay?.setVisible(!drawingsHidden);
    if (all.length > 0) {
      chart.drawings.updateMany(
        all.map((d) => ({
          id: d.id,
          patch: { visible: !drawingsHidden },
        })),
      );
      syncDrawingHistoryButtons();
      scheduleSaveDrawings();
    }
    flashButtonConfirm(el.toggleDrawingsBtn);
    showAppToast(drawingsHidden ? 'Drawings hidden' : 'Drawings shown');
  });

  function clearAllDrawings(feedbackBtn: HTMLButtonElement) {
    if (restoringDrawings || restoringChartNotes) {
      showAppToast('Still loading symbol data — try again in a moment');
      return;
    }
    const targetSym = stripProviderPrefix(chart.market.symbol || activeSymbol);
    const hasDrawings = chart.drawings.all().length > 0;
    const hasChartNotes = (chartNoteOverlay?.getCards().length ?? 0) > 0;
    if (!hasDrawings && !hasChartNotes) {
      showAppToast('No drawings or chart notes to clear');
      return;
    }
    if (hasDrawings) {
      chart.drawings.clear();
      flushDrawingsSave(targetSym);
    }
    if (hasChartNotes && chartNoteOverlay) {
      chartNoteOverlay.clearAll();
      flushChartNotesSave(targetSym);
    }
    syncDrawingHistoryButtons();
    chartNoteOverlay?.setVisible(!drawingsHidden);
    flashButtonConfirm(feedbackBtn);
    showAppToast(
      hasDrawings && hasChartNotes
        ? 'All drawings and chart notes cleared'
        : hasDrawings
          ? 'All drawings cleared'
          : 'All chart notes cleared',
      'warn',
    );
  }

  el.clearDrawingsBtn.addEventListener('click', () => {
    clearAllDrawings(el.clearDrawingsBtn);
  });

  let dtbDeleteBtnEl: HTMLButtonElement | null = null;

  function ensureToolsBarDeleteButton() {
    if (dtbDeleteBtnEl?.isConnected) return;
    const dtb = el.chartContainer.querySelector<HTMLElement>('.vela-dtb');
    if (!dtb) return;
    const existing = dtb.querySelector<HTMLButtonElement>('#dtb-delete-all-btn');
    if (existing) {
      dtbDeleteBtnEl = existing;
      return;
    }

    const btn = document.createElement('button');
    btn.id = 'dtb-delete-all-btn';
    btn.type = 'button';
    btn.className = 'vela-dtb-btn vela-custom-clear-btn';
    btn.title = 'Delete all drawings & chart notes';
    btn.setAttribute('aria-label', 'Delete all drawings and chart notes');
    btn.innerHTML = `<span class="vela-dtb-hit"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg></span>`;
    btn.addEventListener('click', () => {
      clearAllDrawings(btn);
    });

    const collapseBtn = dtb.querySelector('.vela-dtb-collapse');
    if (collapseBtn) {
      dtb.insertBefore(btn, collapseBtn);
    } else {
      dtb.appendChild(btn);
    }
    dtbDeleteBtnEl = btn;
  }

  ensureToolsBarDeleteButton();
  const dtbObserver = new MutationObserver(() => ensureToolsBarDeleteButton());
  dtbObserver.observe(el.chartContainer, { childList: true, subtree: true });

  // ---------------- Chart Navigation & Reset View ----------------
  function dispatchChartKey(key: string) {
    chart.renderer.focus();
    const activeEl = document.activeElement;
    if (activeEl && el.chartContainer.contains(activeEl)) {
      activeEl.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    }
  }

  function resetChartView() {
    chart.renderer.set('autoScale', true);
    dispatchChartKey('0');
    flashButtonConfirm(el.navResetViewBtn);
    showAppToast('Chart view reset');
  }

  el.navZoomOutBtn.addEventListener('click', () => dispatchChartKey('-'));
  el.navZoomInBtn.addEventListener('click', () => dispatchChartKey('+'));
  el.navPanLeftBtn.addEventListener('click', () => {
    chart.panBy(-0.2);
  });
  el.navPanRightBtn.addEventListener('click', () => {
    chart.panBy(0.2);
  });
  el.navResetViewBtn.addEventListener('click', resetChartView);

  // ---------------- Watchlist Panel (1-Hz Batched) ----------------
  const watchlistTimeFmtCache = new Map<string, Intl.DateTimeFormat>();
  function getWatchlistTimeFormatter(tz: string): Intl.DateTimeFormat {
    let fmt = watchlistTimeFmtCache.get(tz);
    if (!fmt) {
      fmt = new Intl.DateTimeFormat('en-GB', {
        timeZone: tz,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      });
      if (watchlistTimeFmtCache.size >= 8) {
        const oldest = watchlistTimeFmtCache.keys().next().value;
        if (oldest !== undefined) watchlistTimeFmtCache.delete(oldest);
      }
      watchlistTimeFmtCache.set(tz, fmt);
    }
    return fmt;
  }

  watchlistPanel = initWatchlistPanel({
    getActiveSymbol: () => activeSymbol,
    formatTime: (ms: number) => {
      const tz = resolveDisplayTimezone(activeTimezoneChoice);
      try {
        return getWatchlistTimeFormatter(tz).format(new Date(ms));
      } catch {
        const d = new Date(ms);
        return Number.isNaN(d.getTime()) ? '--' : d.toISOString().slice(11, 19);
      }
    },
    onSelectSymbol: async (sym) => {
      await switchMarket(sym, activeTf);
    },
    onResize: () => requestAnimationFrame(() => chart.resize()),
    onSymbolsChange: (syms) => {
      watchlistSymbols = syms;
    },
  });

  liveBridge.onWatchlist((items) => {
    for (const item of items) {
      watchlistTickMap.set(item.symbol, item);
    }
    watchlistPanel?.onTicks(items);
    liveTrading?.onWatchlistUpdate(items);
  });

  void watchlistPanel.loadFromServer();

  let activeRightPanel: RightPanelKind | null = (() => {
    try {
      const saved = localStorage.getItem(LOCAL_RIGHT_PANEL_KEY);
      if (saved === 'watchlist' || saved === 'news' || saved === 'gemini') return saved;
      if (saved === 'none') return null;
    } catch {
      // ignore storage errors
    }
    return watchlistOpen ? 'watchlist' : null;
  })();

  let notesToolboxOpen = (() => {
    try {
      return localStorage.getItem(LOCAL_NOTES_TOOLBOX_OPEN_KEY) === 'true';
    } catch {
      return false;
    }
  })();

  function syncBackgroundSubscriptions() {
    liveBridge.setWatchlistActive(activeRightPanel === 'watchlist' || liveDemoEnabled);
    liveBridge.setTabVisible(document.visibilityState !== 'hidden');
  }

  function setNotesToolboxOpen(open: boolean, persist = true) {
    notesToolboxOpen = open;
    notesPanel?.setOpen(open);
    el.railNotesBtn.classList.toggle('active', open);
    el.railNotesBtn.setAttribute('aria-pressed', String(open));
    if (persist) {
      try {
        localStorage.setItem(LOCAL_NOTES_TOOLBOX_OPEN_KEY, String(open));
      } catch {
        // ignore storage errors
      }
    }
  }

  function setRightPanel(next: RightPanelKind | null, persist = true) {
    activeRightPanel = next;
    watchlistOpen = next === 'watchlist';
    el.watchlistPanel.classList.toggle('hidden', next !== 'watchlist');
    if (next !== 'watchlist') {
      watchlistPanel?.closePopovers();
    }
    watchlistPanel?.setOpen(next === 'watchlist');
    newsPanel?.setOpen(next === 'news', persist);
    aiHandle?.setOpen(next === 'gemini', persist);
    syncBackgroundSubscriptions();

    const railMap: Array<[HTMLButtonElement, RightPanelKind]> = [
      [el.railWatchlistBtn, 'watchlist'],
      [el.railNewsBtn, 'news'],
      [el.railGeminiBtn, 'gemini'],
    ];
    for (const [btn, kind] of railMap) {
      const isAct = next === kind;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-pressed', String(isAct));
    }

    if (persist) {
      try {
        localStorage.setItem(LOCAL_RIGHT_PANEL_KEY, next ?? 'none');
      } catch {
        // ignore storage errors
      }
      persistPreferences();
    }
    requestAnimationFrame(() => {
      chart.resize();
      notesPanel?.syncBounds();
    });
  }

  setRightPanel(activeRightPanel, false);
  setNotesToolboxOpen(notesToolboxOpen, false);

  el.railWatchlistBtn.addEventListener('click', () => {
    setRightPanel(activeRightPanel === 'watchlist' ? null : 'watchlist', true);
  });
  el.railNewsBtn.addEventListener('click', () => {
    setRightPanel(activeRightPanel === 'news' ? null : 'news', true);
  });
  el.railGeminiBtn.addEventListener('click', () => {
    setRightPanel(activeRightPanel === 'gemini' ? null : 'gemini', true);
  });
  el.railNotesBtn.addEventListener('click', () => {
    setNotesToolboxOpen(!notesToolboxOpen, true);
  });

  // ---------------- Symbol Picker Modal ----------------
  let symSearchTimer: number | null = null;
  let pendingSymbolPick: ((symbol: string) => void) | null = null;

  async function populateSymbolModal(query: string) {
    try {
      const res = await api.getSymbols(query);
      el.symbolSearchMeta.textContent = query
        ? `${activeBrokerLabel()} symbol search (${res.symbols.length} matches)`
        : `Market Watch symbols (${res.symbols.length})`;
      el.symbolSearchList.innerHTML = '';
      for (const s of res.symbols) {
        liveBridge.setDigits(s.name, s.digits);
        liveBridge.setDescription(s.name, s.description);
        const row = document.createElement('div');
        row.className = 'symbol-row';
        const left = document.createElement('div');
        left.className = 'symbol-row-left';
        const nameEl = document.createElement('span');
        nameEl.className = 'symbol-row-name';
        nameEl.textContent = s.name;
        const descEl = document.createElement('span');
        descEl.className = 'symbol-row-desc';
        descEl.textContent = s.description || s.path || '';
        left.append(nameEl, descEl);
        const badgeEl = document.createElement('span');
        badgeEl.className = 'symbol-row-badge';
        badgeEl.textContent = s.visible ? 'Market Watch' : 'Broker';
        row.append(left, badgeEl);
        row.addEventListener('click', () => {
          const onPick = pendingSymbolPick;
          pendingSymbolPick = null;
          closeSymbolModal();
          if (onPick) {
            void api.selectSymbol(s.name).catch(() => null);
            onPick(s.name);
          } else {
            void switchMarket(s.name, activeTf);
          }
        });
        el.symbolSearchList.appendChild(row);
      }
    } catch (err: any) {
      el.symbolSearchMeta.textContent = err?.message || 'Unable to load symbols';
      el.symbolSearchList.innerHTML = '';
    }
  }

  function openSymbolModal(initialQuery = '') {
    closeChartStyleMenu();
    tzPicker?.close();
    el.symbolModal.classList.remove('hidden');
    el.symbolSearchInput.value = initialQuery;
    void populateSymbolModal(initialQuery);
    el.symbolSearchInput.focus();
  }

  function closeSymbolModal() {
    pendingSymbolPick = null;
    el.symbolModal.classList.add('hidden');
  }

  chart.renderer.setSymbolPicker((current, onPick) => {
    pendingSymbolPick = onPick;
    openSymbolModal(current || '');
  });

  el.symbolBtn.addEventListener('click', () => {
    pendingSymbolPick = null;
    openSymbolModal('');
  });
  el.symbolModalClose.addEventListener('click', closeSymbolModal);
  el.symbolModal.addEventListener('click', (e) => {
    if (e.target === el.symbolModal) closeSymbolModal();
  });

  el.symbolSearchInput.addEventListener('input', () => {
    if (symSearchTimer !== null) clearTimeout(symSearchTimer);
    const q = el.symbolSearchInput.value.trim();
    symSearchTimer = window.setTimeout(() => void populateSymbolModal(q), 150);
  });

  // ---------------- Custom Pine Script Indicators ----------------
  let savedIndicators: SavedIndicator[] = [];
  const activeHandles = new Map<string, IndicatorHandle>();
  let editingIndicatorId: string | null = null;

  function showIndicatorError(msg: string | null) {
    if (!msg) {
      el.indErrorBox.classList.add('hidden');
      el.indErrorBox.textContent = '';
    } else {
      el.indErrorBox.classList.remove('hidden');
      el.indErrorBox.textContent = msg;
    }
  }

  function activeNativeHandles(): IndicatorHandle[] {
    return chart.indicators().filter((h) => Boolean(h.nativeType));
  }

  function updateIndicatorsBadge() {
    const count = activeHandles.size + activeNativeHandles().length;
    el.indicatorsCount.textContent = String(count);
    el.indicatorsCount.classList.toggle('hidden', count === 0);
  }

  function loadEditorFor(ind: SavedIndicator | null) {
    editingIndicatorId = ind?.id ?? null;
    el.indNameInput.value = ind?.name ?? '';
    el.indCodeInput.value = ind?.code ?? DEFAULT_PINE_SAMPLE;
    showIndicatorError(null);
    renderSavedIndicators();
  }

  async function applyIndicatorToChart(ind: SavedIndicator, persistActive = true): Promise<boolean> {
    showIndicatorError(null);
    const existing = activeHandles.get(ind.id);
    if (existing) {
      const res = await existing.updateCode(ind.code);
      if (!res.ok) {
        showIndicatorError(res.error?.message || 'Pine Script compilation/runtime failed.');
        return false;
      }
      existing.setVisible(ind.visible);
      ind.active = true;
      if (persistActive) {
        void api.saveIndicator({
          id: ind.id,
          name: ind.name,
          code: ind.code,
          active: true,
          visible: ind.visible,
          inputs: ind.inputs,
          props: ind.props,
        });
      }
      return true;
    }

    const res = await chart.runIndicator(ind.code, {
      id: ind.id,
      inputs: ind.inputs,
      props: ind.props,
    });
    if (!res.ok || !res.handle) {
      showIndicatorError(res.error?.message || 'Pine Script compilation/runtime failed.');
      return false;
    }
    res.handle.on('error', ({ error }) => {
      showIndicatorError(`[${ind.name}] ${error.message}`);
    });
    if (!ind.visible) {
      res.handle.setVisible(false);
    }
    ind.active = true;
    activeHandles.set(ind.id, res.handle);
    updateIndicatorsBadge();
    renderSavedIndicators();
    if (persistActive) {
      void api.saveIndicator({
        id: ind.id,
        name: ind.name,
        code: ind.code,
        active: true,
        visible: ind.visible,
        inputs: res.handle.inputValues(),
        props: res.handle.propValues(),
      });
    }
    return true;
  }

  function removeIndicatorFromChart(id: string, persistState = true) {
    const handle = activeHandles.get(id);
    if (handle) {
      handle.remove();
      activeHandles.delete(id);
      const ind = savedIndicators.find((x) => x.id === id);
      if (ind) {
        ind.active = false;
        if (persistState) {
          void api.saveIndicator({
            id: ind.id,
            name: ind.name,
            code: ind.code,
            active: false,
            visible: ind.visible,
            inputs: ind.inputs,
            props: ind.props,
          });
        }
      }
      updateIndicatorsBadge();
      renderSavedIndicators();
    }
  }

  chart.on('indicator:added', ({ id }) => {
    const hasVol = chart.presentNativeIndicators().includes('volume');
    if (hasVol !== volumeVisible) {
      volumeVisible = hasVol;
    }
    updateIndicatorsBadge();
    renderOnChartIndicators();
    renderBuiltinCatalog();
    if (nativeInitialized && !activeHandles.has(id)) {
      scheduleConfigPersist();
    }
  });

  chart.on('indicator:removed', ({ id }) => {
    if (activeHandles.delete(id)) {
      const ind = savedIndicators.find((x) => x.id === id);
      if (ind) {
        ind.active = false;
        void api.saveIndicator({
          id: ind.id,
          name: ind.name,
          code: ind.code,
          active: false,
          visible: ind.visible,
          inputs: ind.inputs,
          props: ind.props,
        });
      }
      updateIndicatorsBadge();
      renderSavedIndicators();
      renderOnChartIndicators();
    } else {
      const hasVol = chart.presentNativeIndicators().includes('volume');
      if (hasVol !== volumeVisible) {
        volumeVisible = hasVol;
      }
      updateIndicatorsBadge();
      renderOnChartIndicators();
      renderBuiltinCatalog();
      if (nativeInitialized) {
        scheduleConfigPersist();
      }
    }
  });

  chart.on('indicator:visibility', ({ id, visible }) => {
    const ind = savedIndicators.find((x) => x.id === id);
    if (ind && ind.visible !== visible) {
      ind.visible = visible;
      void api.saveIndicator({
        id: ind.id,
        name: ind.name,
        code: ind.code,
        active: activeHandles.has(id),
        visible,
        inputs: ind.inputs,
        props: ind.props,
      });
      renderSavedIndicators();
    } else if (!activeHandles.has(id) && nativeInitialized) {
      scheduleConfigPersist();
    }
    renderOnChartIndicators();
  });

  chart.on('indicator:inputs', ({ id }) => {
    const handle = activeHandles.get(id);
    const ind = savedIndicators.find((x) => x.id === id);
    if (handle && ind) {
      ind.inputs = handle.inputValues();
      ind.props = handle.propValues();
      void api.saveIndicator({
        id: ind.id,
        name: ind.name,
        code: ind.code,
        active: true,
        visible: ind.visible,
        inputs: ind.inputs,
        props: ind.props,
      });
      return;
    }
    if (nativeInitialized) {
      scheduleConfigPersist();
    }
  });

  function renderSavedIndicators() {
    el.indSavedList.innerHTML = '';
    for (const ind of savedIndicators) {
      const onChart = activeHandles.has(ind.id);
      const item = document.createElement('div');
      item.className = `ind-item${editingIndicatorId === ind.id ? ' editing' : ''}`;

      const top = document.createElement('div');
      top.className = 'ind-item-top';

      const nameEl = document.createElement('span');
      nameEl.className = 'ind-item-name';
      nameEl.textContent = ind.name;
      nameEl.addEventListener('click', () => loadEditorFor(ind));
      top.appendChild(nameEl);

      if (onChart) {
        const badge = document.createElement('span');
        badge.className = 'ind-item-status';
        badge.textContent = ind.visible ? 'Active' : 'Hidden';
        top.appendChild(badge);
      }

      const actions = document.createElement('div');
      actions.className = 'ind-item-actions';

      const toggleChartBtn = document.createElement('button');
      toggleChartBtn.className = `ind-mini-btn${onChart ? ' active' : ''}`;
      toggleChartBtn.textContent = onChart ? 'Remove' : 'Add';
      toggleChartBtn.addEventListener('click', () => {
        if (onChart) {
          removeIndicatorFromChart(ind.id, true);
        } else {
          ind.visible = true;
          ind.active = true;
          void applyIndicatorToChart(ind, true);
        }
      });
      actions.appendChild(toggleChartBtn);

      if (onChart) {
        const eyeBtn = document.createElement('button');
        eyeBtn.className = 'ind-mini-btn';
        eyeBtn.textContent = ind.visible ? 'Hide' : 'Show';
        eyeBtn.addEventListener('click', () => {
          const handle = activeHandles.get(ind.id);
          if (!handle) return;
          const next = !handle.visible;
          handle.setVisible(next);
          ind.visible = next;
          void api.saveIndicator({
            id: ind.id,
            name: ind.name,
            code: ind.code,
            active: true,
            visible: next,
            inputs: ind.inputs,
            props: ind.props,
          });
          renderSavedIndicators();
        });
        actions.appendChild(eyeBtn);

        const inputsBtn = document.createElement('button');
        inputsBtn.className = 'ind-mini-btn';
        inputsBtn.textContent = 'Inputs';
        inputsBtn.addEventListener('click', () => {
          closeIndicatorsModal();
          chart.renderer.openIndicatorSettings(ind.id);
        });
        actions.appendChild(inputsBtn);
      }

      const editBtn = document.createElement('button');
      editBtn.className = 'ind-mini-btn';
      editBtn.textContent = 'Edit';
      editBtn.addEventListener('click', () => loadEditorFor(ind));
      actions.appendChild(editBtn);

      const delBtn = document.createElement('button');
      delBtn.className = 'ind-mini-btn danger';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async () => {
        removeIndicatorFromChart(ind.id, false);
        pineEngine.disposeIndicator(ind.id);
        await api.deleteIndicator(ind.id).catch(() => null);
        savedIndicators = savedIndicators.filter((x) => x.id !== ind.id);
        if (editingIndicatorId === ind.id) loadEditorFor(null);
        else renderSavedIndicators();
      });
      actions.appendChild(delBtn);

      item.append(top, actions);
      el.indSavedList.appendChild(item);
    }
  }

  async function saveIndicatorFromEditor(andApply: boolean) {
    const name = el.indNameInput.value.trim() || 'Custom Pine Indicator';
    const code = el.indCodeInput.value;
    if (!code.trim()) {
      showIndicatorError('Please paste Pine Script code before saving.');
      return;
    }

    const existing = editingIndicatorId
      ? savedIndicators.find((x) => x.id === editingIndicatorId)
      : undefined;

    // If applying immediately, validate/compile via Vela before persisting invalid edits if already mounted,
    // or save and test via runIndicator so errors are shown clearly.
    const saved = await api.saveIndicator({
      id: editingIndicatorId ?? undefined,
      name,
      code,
      active: andApply ? true : (existing?.active ?? false),
      visible: andApply ? true : (existing?.visible ?? true),
      inputs: existing?.inputs ?? {},
      props: existing?.props ?? {},
    });

    const idx = savedIndicators.findIndex((x) => x.id === saved.id);
    if (idx >= 0) savedIndicators[idx] = saved;
    else savedIndicators.push(saved);
    editingIndicatorId = saved.id;
    renderSavedIndicators();

    if (andApply) {
      const ok = await applyIndicatorToChart(saved, true);
      if (ok) {
        flashButtonConfirm(el.indApplyBtn);
        showAppToast(`Applied "${saved.name}"`, 'success');
      }
    } else {
      flashButtonConfirm(el.indSaveOnlyBtn);
      showAppToast(`Saved "${saved.name}"`, 'success');
    }
  }

  // Support Tab indentation inside Pine editor
  el.indCodeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const start = el.indCodeInput.selectionStart;
      const end = el.indCodeInput.selectionEnd;
      el.indCodeInput.value =
        el.indCodeInput.value.slice(0, start) + '    ' + el.indCodeInput.value.slice(end);
      el.indCodeInput.selectionStart = el.indCodeInput.selectionEnd = start + 4;
    }
  });

  // ---------------- Built-in Indicators Catalog & Tabs ----------------
  let activeIndicatorTab: 'builtin' | 'pine' = 'builtin';
  let selectedCategory: IndicatorCategory = 'All';
  let nativeCatalog: NativeCatalogEntry[] = [];

  function setIndicatorTab(tab: 'builtin' | 'pine') {
    activeIndicatorTab = tab;
    const isBuiltin = tab === 'builtin';
    el.indTabBuiltinBtn.classList.toggle('active', isBuiltin);
    el.indTabBuiltinBtn.setAttribute('aria-selected', String(isBuiltin));
    el.indTabPineBtn.classList.toggle('active', !isBuiltin);
    el.indTabPineBtn.setAttribute('aria-selected', String(!isBuiltin));
    el.indBuiltinPane.classList.toggle('hidden', !isBuiltin);
    el.indPinePane.classList.toggle('hidden', isBuiltin);
    if (isBuiltin) {
      renderOnChartIndicators();
      renderBuiltinCatalog();
      el.indBuiltinSearch.focus();
    } else {
      renderSavedIndicators();
    }
  }

  function renderCategoryBar() {
    el.indCatBar.innerHTML = '';
    for (const cat of INDICATOR_CATEGORIES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ind-cat-chip${selectedCategory === cat ? ' active' : ''}`;
      btn.textContent = cat;
      btn.addEventListener('click', () => {
        selectedCategory = cat;
        renderCategoryBar();
        renderBuiltinCatalog();
      });
      el.indCatBar.appendChild(btn);
    }
  }

  function renderOnChartIndicators() {
    const allHandles = chart.indicators();
    el.indOnchartList.innerHTML = '';
    el.indOnchartSection.classList.toggle('hidden', allHandles.length === 0);
    el.indOnchartTotal.textContent = `${allHandles.length} active`;
    if (allHandles.length === 0) return;

    for (const handle of allHandles) {
      const isNative = Boolean(handle.nativeType);
      const savedPine = !isNative ? savedIndicators.find((x) => x.id === handle.id) : undefined;
      const chip = document.createElement('div');
      chip.className = `ind-onchart-chip${handle.visible ? '' : ' dimmed'}`;

      const name = document.createElement('span');
      name.className = 'ind-onchart-chip-name';
      name.textContent = savedPine?.name || handle.title || handle.nativeType || 'Indicator';
      chip.appendChild(name);

      const tag = document.createElement('span');
      tag.className = 'ind-onchart-chip-tag';
      tag.textContent = isNative ? 'Built-in' : 'Pine';
      chip.appendChild(tag);

      const eyeBtn = document.createElement('button');
      eyeBtn.type = 'button';
      eyeBtn.className = 'ind-chip-btn';
      eyeBtn.title = handle.visible ? 'Hide Indicator' : 'Show Indicator';
      eyeBtn.textContent = handle.visible ? '👁' : '🚫';
      eyeBtn.addEventListener('click', () => {
        const nextVis = !handle.visible;
        handle.setVisible(nextVis);
        if (savedPine) {
          savedPine.visible = nextVis;
          void api.saveIndicator({
            id: savedPine.id,
            name: savedPine.name,
            code: savedPine.code,
            active: true,
            visible: nextVis,
            inputs: savedPine.inputs,
            props: savedPine.props,
          });
        }
        renderOnChartIndicators();
      });
      chip.appendChild(eyeBtn);

      const settingsBtn = document.createElement('button');
      settingsBtn.type = 'button';
      settingsBtn.className = 'ind-chip-btn';
      settingsBtn.title = 'Indicator Settings & Style';
      settingsBtn.textContent = '⚙';
      settingsBtn.addEventListener('click', () => {
        closeIndicatorsModal();
        chart.renderer.openIndicatorSettings(handle.id);
      });
      chip.appendChild(settingsBtn);

      if (savedPine) {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'ind-chip-btn';
        editBtn.title = 'Edit Pine Script Code';
        editBtn.textContent = '✎';
        editBtn.addEventListener('click', () => {
          setIndicatorTab('pine');
          loadEditorFor(savedPine);
        });
        chip.appendChild(editBtn);
      }

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'ind-chip-btn danger';
      removeBtn.title = 'Remove Indicator';
      removeBtn.textContent = '✕';
      removeBtn.addEventListener('click', () => {
        if (savedPine) {
          removeIndicatorFromChart(savedPine.id, true);
        } else {
          handle.remove();
        }
      });
      chip.appendChild(removeBtn);

      el.indOnchartList.appendChild(chip);
    }
  }

  function renderBuiltinCatalog() {
    const query = el.indBuiltinSearch.value.trim().toLowerCase();
    const activeByType = new Map<string, IndicatorHandle[]>();
    for (const h of activeNativeHandles()) {
      if (!h.nativeType) continue;
      const list = activeByType.get(h.nativeType) ?? [];
      list.push(h);
      activeByType.set(h.nativeType, list);
    }

    const filtered = nativeCatalog.filter((entry) => {
      if (selectedCategory !== 'All' && entry.category !== selectedCategory) return false;
      if (!query) return true;
      const haystack = `${entry.title} ${entry.type} ${entry.category} ${entry.keywords.join(' ')}`.toLowerCase();
      return query.split(/\s+/).every((part) => haystack.includes(part));
    });

    filtered.sort((a, b) => {
      if (!query && selectedCategory === 'All' && a.popularRank !== b.popularRank) {
        return a.popularRank - b.popularRank;
      }
      return a.title.localeCompare(b.title);
    });

    el.indBuiltinCount.textContent = `${filtered.length} indicator${filtered.length === 1 ? '' : 's'}`;
    el.indBuiltinList.innerHTML = '';

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ind-empty';
      empty.textContent = nativeCatalog.length === 0
        ? 'Loading built-in indicators...'
        : 'No matching built-in indicators found.';
      el.indBuiltinList.appendChild(empty);
      return;
    }

    for (const entry of filtered) {
      const activeList = activeByType.get(entry.type) ?? [];
      const activeCount = activeList.length;
      const card = document.createElement('button');
      card.type = 'button';
      card.className = `ind-builtin-card${activeCount > 0 ? ' on-chart' : ''}${entry.supported ? '' : ' unsupported'}`;
      card.disabled = !entry.supported;
      card.title = !entry.supported
        ? `${entry.title} is unavailable for the current market data.`
        : !entry.multiInstance && activeCount > 0
          ? `Click to remove ${entry.title}`
          : `Click to add ${entry.title} to chart`;

      const info = document.createElement('div');
      info.className = 'ind-builtin-card-info';

      const title = document.createElement('div');
      title.className = 'ind-builtin-card-title';
      title.textContent = entry.title;

      const sub = document.createElement('div');
      sub.className = 'ind-builtin-card-sub';
      sub.textContent = `${entry.category} • ${entry.overlay ? 'Overlay' : 'Lower Pane'}`;

      info.append(title, sub);

      const badge = document.createElement('span');
      badge.className = 'ind-builtin-badge';
      if (!entry.supported) {
        badge.textContent = 'Unavailable';
      } else if (activeCount > 0) {
        badge.textContent = entry.multiInstance ? `On Chart (${activeCount})` : 'Active ✓';
      } else {
        badge.textContent = '+ Add';
      }

      card.append(info, badge);
      card.addEventListener('click', () => {
        if (!entry.supported) return;
        if (!entry.multiInstance && activeList.length > 0) {
          activeList.forEach((h) => h.remove());
          return;
        }
        const added = chart.addNativeIndicator(entry.type);
        const values = added.inputValues();
        const needsConfig = added.inputs.some(
          (inp) => inp.confirm && String(values[inp.key] ?? inp.defval ?? '') === '',
        );
        if (needsConfig) {
          const targetId = added.id;
          const off = added.on('ready', () => {
            off();
            closeIndicatorsModal();
            chart.renderer.openIndicatorSettings(targetId);
          });
        }
      });

      el.indBuiltinList.appendChild(card);
    }
  }

  async function loadNativeCatalog() {
    const infos = await chart.availableNativeIndicators();
    const descriptorMap = new Map(nativeIndicatorDescriptors().map((d) => [d.type, d]));
    nativeCatalog = infos.map((info) => {
      const desc = descriptorMap.get(info.type);
      return buildNativeCatalogEntry(info, Boolean(desc?.overlay));
    });
    renderBuiltinCatalog();
  }

  function openIndicatorsModal() {
    closeChartStyleMenu();
    tzPicker?.close();
    el.indicatorsModal.classList.remove('hidden');
    if (!editingIndicatorId && !el.indCodeInput.value.trim()) {
      el.indCodeInput.value = DEFAULT_PINE_SAMPLE;
    }
    renderCategoryBar();
    renderOnChartIndicators();
    renderSavedIndicators();
    void loadNativeCatalog();
    if (activeIndicatorTab === 'builtin') {
      el.indBuiltinSearch.focus();
    }
  }

  function closeIndicatorsModal() {
    el.indicatorsModal.classList.add('hidden');
  }

  el.indicatorsBtn.addEventListener('click', openIndicatorsModal);
  el.indicatorsModalClose.addEventListener('click', closeIndicatorsModal);
  el.indicatorsModal.addEventListener('click', (e) => {
    if (e.target === el.indicatorsModal) closeIndicatorsModal();
  });
  el.indTabBuiltinBtn.addEventListener('click', () => setIndicatorTab('builtin'));
  el.indTabPineBtn.addEventListener('click', () => setIndicatorTab('pine'));
  el.indBuiltinSearch.addEventListener('input', renderBuiltinCatalog);
  el.indNewBtn.addEventListener('click', () => loadEditorFor(null));
  el.indSaveOnlyBtn.addEventListener('click', () => void saveIndicatorFromEditor(false));
  el.indApplyBtn.addEventListener('click', () => void saveIndicatorFromEditor(true));
  renderCategoryBar();

  // ---------------- Candle Replay (Bar Replay) ----------------
  const REPLAY_SPEEDS = [
    { label: '0.5x', intervalMs: 2000 },
    { label: '1x', intervalMs: 1000 },
    { label: '2x', intervalMs: 500 },
    { label: '3x', intervalMs: 333 },
    { label: '5x', intervalMs: 200 },
    { label: '10x', intervalMs: 100 },
    { label: '20x', intervalMs: 50 },
    { label: '50x', intervalMs: 20 },
    { label: '100x', intervalMs: 10 },
  ] as const;

  type ReplayArmMode = 'rewind' | 'forward' | null;
  let replayArmMode: ReplayArmMode = null;
  let replaySuspendedCursorTime: number | null = null;
  let preservingArmOnCut = false;
  let suspendReplayEnd = false;
  let lastReplayStartSeq = 0;
  let replayTickProgress: { cursorTime: number; index: number; count: number } | null = null;
  const replayTickSource = createRawChartingReplayTicks(chart);
  chart.replay.setTicks(replayTickSource);

  function getReplaySpeed() {
    const rawIdx = Number(el.replaySpeedSlider.value);
    const idx = Number.isFinite(rawIdx)
      ? Math.max(0, Math.min(REPLAY_SPEEDS.length - 1, Math.round(rawIdx)))
      : 1;
    return { idx, ...REPLAY_SPEEDS[idx] };
  }

  function syncSpeedSliderUI() {
    const { idx, label } = getReplaySpeed();
    el.replaySpeedValue.textContent = label;
    const pct = (idx / (REPLAY_SPEEDS.length - 1)) * 100;
    el.replaySpeedSlider.style.setProperty('--rp-progress', `${pct}%`);
  }

  function isReplayModeVisible(): boolean {
    return (
      replayArmMode !== null ||
      replaySuspendedCursorTime !== null ||
      chart.replay.state.active ||
      !el.replayBar.classList.contains('hidden')
    );
  }

  function syncLiveDemoToggleUI() {
    el.liveDemoToggleBtn.classList.toggle('active', liveDemoEnabled);
    el.liveDemoToggleBtn.setAttribute('aria-pressed', String(liveDemoEnabled));
    const snap = liveTrading?.getSnapshot();
    if (liveDemoEnabled && snap) {
      const balStr = `$${snap.balance.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`;
      el.liveDemoToggleBtn.title = `Live Demo Trading ON · Balance ${balStr} · Click to hide`;
    } else {
      el.liveDemoToggleBtn.title = 'Toggle Live Market Demo Trading Account';
    }
  }

  function syncReplayUI() {
    const state = chart.replay.state;
    const isPicking = replayArmMode !== null;
    const isForwardOpen = replaySuspendedCursorTime !== null;
    const visible = isPicking || isForwardOpen || state.active;
    el.replayBar.classList.toggle('hidden', !visible);
    el.replayToggleBtn.classList.toggle('active', visible);
    el.replayBar.classList.toggle('is-forward', replayArmMode === 'forward');

    el.replayRewindBtn.classList.toggle('active', replayArmMode === 'rewind');
    el.replayRewindBtn.setAttribute('aria-pressed', String(replayArmMode === 'rewind'));

    const canForward = isForwardOpen || (state.active && state.remaining > 0);
    el.replayForwardBtn.disabled = !canForward;
    el.replayForwardBtn.classList.toggle('active', replayArmMode === 'forward');
    el.replayForwardBtn.setAttribute('aria-pressed', String(replayArmMode === 'forward'));
    syncSpeedSliderUI();

    if (!visible) {
      liveTrading?.syncUI();
      ohlcStatusline?.refreshLayout();
      return;
    }

    const isForming = replayTickProgress !== null;
    const hasMore = state.remaining > 0 || isForming || isForwardOpen;

    if (isPicking || !state.active) {
      el.replayHint.classList.remove('hidden');
      if (replayArmMode === 'forward') {
        el.replayHintText.textContent = 'Click candle towards present';
      } else if (state.active) {
        el.replayHintText.textContent = 'Click visible candle to rewind';
      } else {
        el.replayHintText.textContent = 'Click candle to start replay';
      }
      el.replayCursorInfo.classList.add('hidden');
      const canResumeCurrent = (state.active && hasMore) || isForwardOpen;
      el.replayPlayBtn.disabled = !canResumeCurrent;
      el.replayPlayBtn.classList.remove('playing');
      el.replayIconPlay.classList.remove('hidden');
      el.replayIconPause.classList.add('hidden');
      el.replayPlayLabel.textContent = 'Play';
    } else {
      el.replayHint.classList.add('hidden');
      el.replayCursorInfo.classList.remove('hidden');
      el.replayPlayBtn.disabled = !hasMore;
      el.replayPlayBtn.classList.toggle('playing', state.playing);
      el.replayIconPlay.classList.toggle('hidden', state.playing);
      el.replayIconPause.classList.toggle('hidden', !state.playing);
      el.replayPlayLabel.textContent = state.playing ? 'Pause' : 'Play';
      const dt = state.cursorTime
        ? formatTimestampInZone(state.cursorTime, resolveDisplayTimezone(activeTimezoneChoice))
        : '--';
      const detail = replayTickProgress
        ? `${replayTickProgress.index + 1}/${replayTickProgress.count} · ${state.remaining} left`
        : `${state.remaining} left`;
      el.replayCursorInfo.textContent = `${dt} · ${detail}`;
    }
    replayTrading?.syncUI();
    liveTrading?.syncUI();
    ohlcStatusline?.refreshLayout();
  }

  const lookupWatchlistRate = (cleanPair: string) => {
    const direct = watchlistTickMap.get(cleanPair);
    if (direct && typeof direct.price === 'number' && direct.price > 0) return direct.price;
    for (const [k, item] of watchlistTickMap.entries()) {
      if (normalizeBrokerSymbol(k) === cleanPair && typeof item.price === 'number' && item.price > 0) {
        return item.price;
      }
    }
    return null;
  };

  const getViewportMinLeft = () => {
    const raw = getComputedStyle(el.chartContainer).getPropertyValue('--vela-toolbar-gutter');
    const gutter = parseFloat(raw);
    return Number.isFinite(gutter) && gutter > 0 ? gutter + 8 : 8;
  };

  replayTrading = createReplayTradingController({
    mode: 'replay',
    idPrefix: 'rp',
    barId: 'replay-bar',
    storageKey: REPLAY_SIM_STORAGE_KEY,
    layerId: REPLAY_TRADES_LAYER_ID,
    chart,
    getMarket: () => ({
      symbol: activeSymbol,
      timeframe: activeTf,
      digits: liveBridge.hasDigits(activeSymbol) ? liveBridge.getDigits(activeSymbol) : null,
    }),
    isPanelVisible: () => !el.replayBar.classList.contains('hidden'),
    isPickingReplayCandle: () => replayArmMode !== null,
    getLiveBar: (symbol, tf) => liveBridge.getLatestBar(symbol, tf),
    getBarAtOrBefore: (symbol, tf, timeMs) => liveBridge.getBarAtOrBefore(symbol, tf, timeMs),
    lookupWatchlistRate,
    formatTime: (ms: number) =>
      formatTimestampInZone(ms, resolveDisplayTimezone(activeTimezoneChoice)),
    getMinLeft: getViewportMinLeft,
  });

  liveTrading = createReplayTradingController({
    mode: 'live',
    idPrefix: 'ld',
    barId: 'live-demo-bar',
    quickTradeId: 'live-quick-trade',
    storageKey: LIVE_DEMO_SIM_STORAGE_KEY,
    layerId: LIVE_TRADES_LAYER_ID,
    chart,
    getMarket: () => ({
      symbol: activeSymbol,
      timeframe: activeTf,
      digits: liveBridge.hasDigits(activeSymbol) ? liveBridge.getDigits(activeSymbol) : null,
    }),
    isPanelVisible: () => liveDemoEnabled && !isReplayModeVisible(),
    isTradingReady: () => latestMt5Status?.connected === true,
    getLiveBar: (symbol, tf) => liveBridge.getLatestBar(symbol, tf),
    getLiveTick: (symbol) => liveBridge.getLatestTick(symbol),
    lookupWatchlistRate,
    formatTime: (ms: number) =>
      formatTimestampInZone(ms, resolveDisplayTimezone(activeTimezoneChoice)),
    getMinLeft: getViewportMinLeft,
    onQuickTradeLayoutChange: () => {
      ohlcStatusline?.refreshLayout();
    },
    onAccountChange: () => {
      syncLiveDemoToggleUI();
      ohlcStatusline?.refreshLayout();
    },
  });

  syncLiveDemoToggleUI();
  liveTrading.syncUI();
  ohlcStatusline?.refreshLayout();

  mt5TradeHistory = createMt5TradeHistoryController({
    chart,
    toggleBtn: el.tradeHistoryBtn,
    countBadge: el.tradeHistoryCount,
    getMarket: () => ({ symbol: activeSymbol, timeframe: activeTf }),
    getStatus: () => latestMt5Status,
    getLatestBarTime: (symbol, tf) => liveBridge.getLatestBar(symbol, tf)?.time ?? null,
    isSwitchingMarket: () => switchingMarket,
    formatTime: (ms: number) =>
      formatTimestampInZone(ms, resolveDisplayTimezone(activeTimezoneChoice)),
    onToggleChange: (next) => {
      tradeHistoryEnabled = next;
      try {
        localStorage.setItem(LOCAL_TRADE_HISTORY_ENABLED_KEY, String(next));
      } catch {
        // ignore storage errors
      }
      persistPreferences();
    },
    onError: (msg) => {
      showAppToast(msg, 'warn', 4200);
    },
  });
  mt5TradeHistory.setEnabled(tradeHistoryEnabled, { notify: false });

  el.tradeHistoryBtn.addEventListener('click', () => {
    const next = !(mt5TradeHistory?.isEnabled() ?? false);
    mt5TradeHistory?.setEnabled(next);
    flashButtonConfirm(el.tradeHistoryBtn);
    showAppToast(
      next ? 'MT5 Trade History shown on chart' : 'MT5 Trade History hidden',
      next ? 'success' : 'neutral',
      1500,
    );
  });

  el.liveDemoToggleBtn.addEventListener('click', () => {
    liveDemoEnabled = !liveDemoEnabled;
    try {
      localStorage.setItem(LOCAL_LIVE_DEMO_ENABLED_KEY, String(liveDemoEnabled));
    } catch {
      // ignore storage errors
    }
    syncLiveDemoToggleUI();
    syncBackgroundSubscriptions();
    liveTrading?.syncUI();
    ohlcStatusline?.refreshLayout();
    if (isReplayModeVisible()) {
      showAppToast(
        liveDemoEnabled
          ? 'Live Demo Trading enabled (exit Replay to view)'
          : 'Live Demo Trading disabled',
        'neutral',
        1900,
      );
    } else {
      showAppToast(
        liveDemoEnabled ? 'Live Demo Trading enabled' : 'Live Demo Trading hidden',
        liveDemoEnabled ? 'success' : 'neutral',
        1500,
      );
    }
  });

  chart.on('bar', (bar) => {
    replayTrading?.onBarUpdate(bar);
    if (!isReplayModeVisible()) {
      liveTrading?.onBarUpdate(bar);
    }
  });

  liveBridge.onTick((tick) => {
    if (!isReplayModeVisible()) {
      liveTrading?.onLiveTick(tick);
    }
  });

  chart.on('load:end', () => {
    hideChartSyncStatus();
    replayTrading?.syncUI();
    liveTrading?.syncUI();
    mt5TradeHistory?.onBarsUpdated();
  });

  chart.on('data:unavailable', () => {
    hideChartSyncStatus();
  });

  async function restoreSuspendedReplayCut(nextArmMode: ReplayArmMode, autoPlay = false) {
    const restoreTime = replaySuspendedCursorTime;
    replaySuspendedCursorTime = null;
    if (restoreTime === null) {
      replayArmMode = nextArmMode;
      syncReplayUI();
      return;
    }
    preservingArmOnCut = true;
    try {
      await chart.replay.start({ from: restoreTime });
    } finally {
      preservingArmOnCut = false;
    }
    replayArmMode = chart.replay.state.active ? nextArmMode : 'rewind';
    if (autoPlay && chart.replay.state.active && !replayArmMode) {
      chart.replay.play(getReplaySpeed().intervalMs);
    }
    syncReplayUI();
  }

  el.replayToggleBtn.addEventListener('click', () => {
    if (chart.replay.state.active || replayArmMode !== null || replaySuspendedCursorTime !== null) {
      replayArmMode = null;
      replaySuspendedCursorTime = null;
      replayTickProgress = null;
      if (chart.replay.state.active) {
        chart.replay.stop();
      }
      liveBridge.setReplayActive(false);
    } else {
      replayArmMode = 'rewind';
      liveBridge.setReplayActive(true);
    }
    syncReplayUI();
  });

  el.replayRewindBtn.addEventListener('click', () => {
    const state = chart.replay.state;
    liveBridge.setReplayActive(true);

    // If Forward had temporarily un-cut to real present, re-cut back to the replay cursor first
    // so only candles up to the current replay candle are visible while rewinding further back.
    if (replaySuspendedCursorTime !== null) {
      void restoreSuspendedReplayCut('rewind');
      return;
    }

    if (state.active) {
      if (state.playing) {
        chart.replay.pause();
      }
      replayArmMode = replayArmMode === 'rewind' ? null : 'rewind';
      syncReplayUI();
      return;
    }

    replayArmMode = 'rewind';
    syncReplayUI();
  });

  el.replayForwardBtn.addEventListener('click', () => {
    const state = chart.replay.state;

    // Clicking Forward again cancels Forward pick and restores the paused replay cut.
    if (replayArmMode === 'forward' && replaySuspendedCursorTime !== null) {
      void restoreSuspendedReplayCut(null);
      return;
    }

    if (!state.active || state.remaining <= 0) return;

    const prevRange = chart.getVisibleRange();
    replaySuspendedCursorTime = state.cursorTime;
    replayArmMode = 'forward';
    replayTickProgress = null;
    liveBridge.setReplayActive(true);

    suspendReplayEnd = true;
    chart.replay.stop();
    suspendReplayEnd = false;

    if (prevRange) {
      chart.setVisibleRange(prevRange);
      chart.panBy(0.42);
    }
    syncReplayUI();
  });

  chart.renderer.onClick((click) => {
    if (!replayArmMode) return;
    if (click.time === null || click.paneKind === 'study') return;

    const mode = replayArmMode;
    const beforeSeq = lastReplayStartSeq;
    replayArmMode = null;
    liveBridge.setReplayActive(true);
    syncReplayUI();

    void chart.replay.start({ from: click.time }).then(() => {
      if (lastReplayStartSeq !== beforeSeq) {
        replaySuspendedCursorTime = null;
      } else {
        replayArmMode = mode;
        syncReplayUI();
        if (!el.replayBar.classList.contains('hidden')) {
          el.replayHintText.textContent = 'Select an earlier candle (before latest bar)';
        }
      }
    });
  });

  el.replayPlayBtn.addEventListener('click', () => {
    if (replaySuspendedCursorTime !== null) {
      void restoreSuspendedReplayCut(null, true);
      return;
    }
    const state = chart.replay.state;
    if (!state.active) return;
    replayArmMode = null;
    if (state.playing) {
      chart.replay.pause();
    } else {
      chart.replay.play(getReplaySpeed().intervalMs);
    }
    syncReplayUI();
  });

  el.replaySpeedSlider.addEventListener('input', () => {
    syncSpeedSliderUI();
    if (chart.replay.state.playing) {
      chart.replay.play(getReplaySpeed().intervalMs);
    }
  });

  el.replayExitBtn.addEventListener('click', () => {
    replayArmMode = null;
    replaySuspendedCursorTime = null;
    replayTickProgress = null;
    if (chart.replay.state.active) {
      chart.replay.stop();
    }
    liveBridge.setReplayActive(false);
    syncReplayUI();
  });

  chart.on('replay:start', ({ cursorTime }) => {
    lastReplayStartSeq += 1;
    if (!preservingArmOnCut) {
      replayArmMode = null;
    }
    replayTickProgress = null;
    liveBridge.setReplayActive(true);
    syncReplayUI();
    replayTrading?.onReplayStart(cursorTime ?? null);
    mt5TradeHistory?.onReplayChanged();
  });
  chart.on('replay:tick', ({ cursorTime, index, count }) => {
    replayTickProgress = index + 1 < count ? { cursorTime, index, count } : null;
    syncReplayUI();
    replayTrading?.onReplayTick();
  });
  chart.on('replay:step', () => {
    replayTickProgress = null;
    syncReplayUI();
    replayTrading?.onReplayStep();
    mt5TradeHistory?.onReplayChanged();
  });
  chart.on('replay:play', syncReplayUI);
  chart.on('replay:pause', syncReplayUI);
  chart.on('replay:end', () => {
    if (suspendReplayEnd) return;
    replayArmMode = null;
    replaySuspendedCursorTime = null;
    replayTickProgress = null;
    liveBridge.setReplayActive(false);
    syncReplayUI();
    replayTrading?.onReplayEnd();
    mt5TradeHistory?.onReplayChanged();
  });

  // Escape closes modals; Alt+R resets chart view; Ctrl+Z / Ctrl+Y undo & redo drawings
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeChartStyleMenu();
      tfPicker?.closeAll();
      tzPicker?.close();
      watchlistPanel?.closePopovers();
      notesPanel?.closePopovers();
      if (chartNoteOverlay?.isPlacementArmed()) {
        chartNoteOverlay.cancelPlacement();
      }
      closeSymbolModal();
      closeIndicatorsModal();
      updateManager?.closeModal();
      replayTrading?.closePopovers();
      liveTrading?.closePopovers();
      return;
    }
    if (e.altKey && (e.key === 'r' || e.key === 'R')) {
      e.preventDefault();
      resetChartView();
      return;
    }
    const target = e.target as HTMLElement | null;
    const isEditingField =
      !!target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable);
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !isEditingField && !e.defaultPrevented) {
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) {
        if (chart.drawings.canUndo()) {
          e.preventDefault();
          undoLastDrawing();
        }
      } else if ((k === 'z' && e.shiftKey) || (k === 'y' && !e.shiftKey)) {
        if (chart.drawings.canRedo()) {
          e.preventDefault();
          redoLastDrawing();
        }
      }
    }
  });

  // ---------------- Boot Sequence & Session Flush ----------------
  function flushAllSessionState(keepalive = false) {
    if (configSaveTimer !== null) {
      clearTimeout(configSaveTimer);
      configSaveTimer = null;
    }
    persistPreferences(keepalive);
    notesPanel?.flushUnsaved(keepalive);
    flushDrawingsSave(stripProviderPrefix(chart.market.symbol || activeSymbol), keepalive);
    flushChartNotesSave(stripProviderPrefix(chart.market.symbol || activeSymbol), keepalive);
    for (const [id, handle] of activeHandles.entries()) {
      const ind = savedIndicators.find((x) => x.id === id);
      if (!ind) continue;
      ind.inputs = handle.inputValues();
      ind.props = handle.propValues();
      ind.visible = handle.visible;
      ind.active = true;
      void api.saveIndicator(
        {
          id: ind.id,
          name: ind.name,
          code: ind.code,
          active: true,
          visible: ind.visible,
          inputs: ind.inputs,
          props: ind.props,
        },
        keepalive,
      );
    }
  }

  syncBackgroundSubscriptions();
  liveBridge.connect();
  // Start loading 48h news for the active symbol concurrently with chart bars & indicator compilation.
  newsPanel = initNewsPanel({
    getActiveSymbol: () => activeSymbol,
    onPanelToggle: () => {
      requestAnimationFrame(() => chart.resize());
    },
    onRequestClose: () => setRightPanel(null, true),
    onAskGemini: (payload) => {
      aiHandle?.openAndPrompt({ ...payload, autoSend: true });
    },
  });
  if (activeRightPanel === 'news') {
    newsPanel.setOpen(true, false);
  }
  function captureExactChartSnapshot(): {
    imageDataUrl: string;
    symbol: string;
    timeframe: string;
    capturedAt: number;
  } | null {
    try {
      // Hide indicator-name legend overlays while rasterizing so only indicators/drawings/candles appear
      el.chartContainer.classList.add('notes-snapshot-hide-legends');
      let src: HTMLCanvasElement | null = null;
      try {
        src = chart.renderer.screenshotCanvas();
      } finally {
        el.chartContainer.classList.remove('notes-snapshot-hide-legends');
      }
      if (!src || src.width <= 0 || src.height <= 0) return null;

      const maxWidth = 1920;
      const scale = src.width > maxWidth ? maxWidth / src.width : 1;
      const w = Math.max(1, Math.round(src.width * scale));
      const h = Math.max(1, Math.round(src.height * scale));

      const out = document.createElement('canvas');
      out.width = w;
      out.height = h;
      const ctx = out.getContext('2d');
      if (!ctx) {
        return {
          imageDataUrl: src.toDataURL('image/png'),
          symbol: activeSymbol,
          timeframe: activeTf,
          capturedAt: Date.now(),
        };
      }

      const cfg = chart.renderer.getConfig() as { layout?: { background?: string } } | null;
      const bg = String(cfg?.layout?.background || (document.documentElement.classList.contains('dark') ? '#131722' : '#ffffff'));
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(src, 0, 0, w, h);

      // Stamp top-left market badge (symbol, timeframe, latest close) in sharp coordinates
      const dprScale = Math.max(1, Math.min(2, w / Math.max(1, el.chartContainer.clientWidth || w)));
      const bar = liveBridge.getLatestBar(activeSymbol, activeTf);
      const digits = liveBridge.hasDigits(activeSymbol) ? liveBridge.getDigits(activeSymbol) : 5;
      const priceText = bar && Number.isFinite(bar.close) ? ` · ${bar.close.toFixed(Math.min(8, Math.max(0, digits)))}` : '';
      const now = new Date();
      const timeStr = `${now.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
      const badgeText = `${activeSymbol} · ${activeTf}${priceText} · ${timeStr}`;

      const dark = document.documentElement.classList.contains('dark');
      const padX = Math.round(9 * dprScale);
      const padY = Math.round(5 * dprScale);
      const fontSize = Math.round(11.5 * dprScale);
      ctx.save();
      ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
      const textW = ctx.measureText(badgeText).width;
      const boxX = Math.round(10 * dprScale);
      const boxY = Math.round(8 * dprScale);
      const boxW = Math.round(textW + padX * 2);
      const boxH = Math.round(fontSize + padY * 2);
      ctx.fillStyle = dark ? 'rgba(19, 23, 34, 0.84)' : 'rgba(248, 250, 252, 0.9)';
      ctx.strokeStyle = dark ? 'rgba(148, 163, 184, 0.28)' : 'rgba(148, 163, 184, 0.45)';
      ctx.lineWidth = Math.max(1, dprScale);
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function') {
        ctx.roundRect(boxX, boxY, boxW, boxH, Math.round(5 * dprScale));
      } else {
        ctx.rect(boxX, boxY, boxW, boxH);
      }
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = dark ? '#e2e8f0' : '#0f172a';
      ctx.textBaseline = 'middle';
      ctx.fillText(badgeText, boxX + padX, boxY + boxH / 2 + 0.5);
      ctx.restore();

      return {
        imageDataUrl: out.toDataURL('image/png'),
        symbol: activeSymbol,
        timeframe: activeTf,
        capturedAt: now.getTime(),
      };
    } catch {
      return null;
    }
  }

  chartNoteOverlay = createChartNoteOverlay({
    chartContainer: el.chartContainer,
    onCaptureChartSnapshot: captureExactChartSnapshot,
    onCardsChanged: () => scheduleChartNotesSave(),
    onLinkedNoteEdited: (noteId, title, contentHtml) => {
      notesPanel?.syncNoteFromChartCard(noteId, title, contentHtml);
      chartNoteOverlay?.syncFromSavedNote(noteId, title, contentHtml);
    },
    onPlacementCleared: () => {
      notesPanel?.setDropArmed(false);
    },
  });

  notesPanel = initNotesPanel({
    getBounds: () => el.chartContainer.parentElement,
    getChartDropTarget: () => el.chartContainer,
    getMinLeft: getViewportMinLeft,
    onRequestClose: () => setNotesToolboxOpen(false, true),
    onCaptureChartSnapshot: captureExactChartSnapshot,
    onArmChartNoteDrop: (payload) => {
      chartNoteOverlay?.armPlacement(payload);
      showAppToast('Click anywhere on chart to place note card', 'neutral', 2000);
    },
    onCancelChartNoteDrop: () => {
      chartNoteOverlay?.cancelPlacement();
    },
    onDropChartNoteAtClient: (payload, clientX, clientY) => {
      return Boolean(chartNoteOverlay?.addCardAtClient(payload, clientX, clientY));
    },
    onNoteSaved: (saved) => {
      chartNoteOverlay?.syncFromSavedNote(saved.id, saved.title, saved.content_html);
    },
  });
  if (notesToolboxOpen) {
    setNotesToolboxOpen(true, false);
  }
  await chart.ready();
  await loadChartNotesAndDrawingsForSymbol(
    activeSymbol,
    await initialDrawingsPromise,
    await initialChartNotesPromise,
  );

  if (savedNativeList !== null) {
    for (const item of savedNativeList) {
      try {
        const handle = chart.addNativeIndicator(
          item.type,
          item.inputs ? { inputs: item.inputs } : undefined,
        );
        if (item.visible === false) {
          handle.setVisible(false);
        }
      } catch {
        // ignore unavailable native indicator type
      }
    }
  }
  nativeInitialized = true;
  volumeVisible = chart.presentNativeIndicators().includes('volume');
  updateIndicatorsBadge();
  renderOnChartIndicators();
  syncChartStyleUI();

  try {
    const indRes = (await initialIndicatorsPromise) ?? (await api.getIndicators());
    savedIndicators = indRes.indicators;
    const activeToApply = savedIndicators.filter((ind) => ind.active !== false);
    if (activeToApply.length > 0) {
      await Promise.all(activeToApply.map((ind) => applyIndicatorToChart(ind, false)));
    }
    renderSavedIndicators();
    renderOnChartIndicators();
    updateIndicatorsBadge();
  } catch {
    // ignore initial indicator load errors
  }

  // News panel is already initialized concurrently above; nothing extra needed post-indicators.

  aiHandle = initAIAssistant({
    chart,
    switchMarket,
    resetChartView,
    getActiveMarket: () => ({ symbol: activeSymbol, timeframe: activeTf }),
    getTimezone: () => activeTimezoneChoice,
    getMt5Status: () => latestMt5Status,
    getWatchlist: () => watchlistPanel?.getSymbols() ?? [...watchlistSymbols],
    getWatchlistStructure: () => watchlistPanel?.getStructuredSummary() ?? {
      active_list_name: 'Watchlist',
      lists: [],
      items: watchlistSymbols.map((symbol) => ({ type: 'symbol', symbol })),
      symbols: [...watchlistSymbols],
    },
    addWatchlistSymbol: async (symbol: string, opts) => {
      const clean = stripProviderPrefix(symbol);
      if (!clean) return false;
      if (watchlistPanel) {
        return watchlistPanel.addSymbol(clean, opts);
      }
      return false;
    },
    removeWatchlistSymbol: async (symbol: string) => {
      const clean = stripProviderPrefix(symbol);
      if (watchlistPanel) {
        await watchlistPanel.removeSymbol(clean);
      }
    },
    addWatchlistSection: async (title, opts) =>
      watchlistPanel ? watchlistPanel.addSection(title, opts) : false,
    setWatchlistFlag: async (symbol, flag) =>
      watchlistPanel ? watchlistPanel.setSymbolFlag(stripProviderPrefix(symbol), flag) : false,
    setWatchlistLabel: async (symbol, label) =>
      watchlistPanel ? watchlistPanel.setSymbolLabel(stripProviderPrefix(symbol), label) : false,
    moveWatchlistSymbol: async (symbol, opts) =>
      watchlistPanel ? watchlistPanel.moveSymbol(stripProviderPrefix(symbol), opts) : false,
    getSavedIndicators: () => savedIndicators,
    getActiveHandles: () => activeHandles,
    applyIndicatorByAI: async ({ id, name, code, visible }) => {
      try {
        const existing = id ? savedIndicators.find((x) => x.id === id) : undefined;
        const saved = await api.saveIndicator({
          id: existing?.id,
          name,
          code,
          active: true,
          visible: visible ?? true,
          inputs: existing?.inputs ?? {},
          props: existing?.props ?? {},
        });
        const idx = savedIndicators.findIndex((x) => x.id === saved.id);
        if (idx >= 0) savedIndicators[idx] = saved;
        else savedIndicators.push(saved);
        const ok = await applyIndicatorToChart(saved, true);
        if (!ok) {
          return {
            ok: false,
            error: el.indErrorBox.textContent || 'Pine Script compilation/runtime failed.',
          };
        }
        return { ok: true, id: saved.id };
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) };
      }
    },
    removeIndicatorByAI: async (id: string) => {
      const exists = savedIndicators.some((x) => x.id === id) || activeHandles.has(id);
      if (!exists) return false;
      removeIndicatorFromChart(id, false);
      pineEngine.disposeIndicator(id);
      await api.deleteIndicator(id).catch(() => null);
      savedIndicators = savedIndicators.filter((x) => x.id !== id);
      renderSavedIndicators();
      return true;
    },
    toggleIndicatorVisibilityByAI: async (id: string, visible: boolean) => {
      const ind = savedIndicators.find((x) => x.id === id);
      const handle = activeHandles.get(id);
      if (!ind) return false;
      ind.visible = visible;
      if (handle) {
        handle.setVisible(visible);
      } else if (visible) {
        await applyIndicatorToChart(ind, true);
      }
      await api.saveIndicator({
        id: ind.id,
        name: ind.name,
        code: ind.code,
        active: activeHandles.has(id),
        visible,
        inputs: ind.inputs,
        props: ind.props,
      });
      renderSavedIndicators();
      return true;
    },
    flushDrawingsSave: () => flushDrawingsSave(activeSymbol, false),
    syncReplayUI,
    setReplayArmed: (armed: boolean) => {
      replayArmMode = armed ? 'rewind' : null;
      if (!armed) replaySuspendedCursorTime = null;
      liveBridge.setReplayActive(armed || chart.replay.state.active);
    },
    getLatestBar: () => liveBridge.getLatestBar(activeSymbol, activeTf),
    getNewsContext: () =>
      newsPanel?.getContextSummary() ?? {
        active_sources: ['Economies.com', 'FXStreet', 'ActionForex', 'MarketPulse (OANDA)', 'FX Empire'],
        hours: 48,
        pair_only: true,
        category: 'all',
        item_count: 0,
      },
    onRequestOpen: () => setRightPanel('gemini', true),
    onRequestClose: () => setRightPanel(null, true),
  });

  updateManager = initUpdateManager();

  setRightPanel(activeRightPanel, false);
  syncBackgroundSubscriptions();

  document.addEventListener('visibilitychange', () => {
    syncBackgroundSubscriptions();
    if (document.visibilityState === 'hidden') {
      flushAllSessionState(true);
    }
  });
  window.addEventListener('pagehide', () => {
    flushAllSessionState(true);
  });
  window.addEventListener('beforeunload', () => {
    flushAllSessionState(true);
    dtbObserver.disconnect();
    unregisterTimeAxisAction();
    tfPicker?.destroy();
    tzPicker?.destroy();
    ohlcStatusline?.destroy();
    contextMenu.destroy();
    replayTrading?.destroy();
    liveTrading?.destroy();
    mt5TradeHistory?.destroy();
    chartNoteOverlay?.destroy();
    pineEngine.terminateAll();
    liveBridge.destroy();
  });
}

void bootstrap();
