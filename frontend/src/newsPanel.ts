import {
  api,
  type NewsArticleDetail,
  type NewsChartImage,
  type NewsItem,
  type NewsSettings,
} from './api';
import { flashButtonConfirm, showAppToast } from './buttonFeedback';

export interface NewsPanelDeps {
  getActiveSymbol: () => string;
  onPanelToggle?: () => void;
  onRequestClose?: () => void;
  onAskGemini?: (payload: {
    prompt: string;
    imageDataUrl?: string | null;
  }) => void;
}

export interface NewsContextSummary {
  active_sources: string[];
  hours: number;
  pair_only: boolean;
  category: string;
  item_count: number;
}

export interface NewsPanelHandle {
  setSymbol: (symbol: string) => void;
  setOpen: (open: boolean, persist?: boolean) => void;
  refresh: (force?: boolean) => void;
  getContextSummary: () => NewsContextSummary;
}

function safeExternalUrl(raw: string | undefined | null): string {
  const trimmed = String(raw || '').trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : '#';
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

function formatRelativeTime(tsSec: number | null, dateOnly?: boolean): string {
  if (typeof tsSec !== 'number' || !Number.isFinite(tsSec)) return '';
  if (dateOnly) {
    const dt = new Date(tsSec * 1000);
    const today = new Date();
    if (
      dt.getUTCFullYear() === today.getUTCFullYear() &&
      dt.getUTCMonth() === today.getUTCMonth() &&
      dt.getUTCDate() === today.getUTCDate()
    ) {
      return 'Today';
    }
    return dt.toISOString().slice(0, 10);
  }
  const diffSec = Math.max(0, Math.floor(Date.now() / 1000 - tsSec));
  if (diffSec < 60) return 'Just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(tsSec * 1000).toISOString().slice(0, 10);
}

async function fetchProxyImageAsDataUrl(url: string, fallbackUrl?: string): Promise<string | null> {
  try {
    const res = await fetch(api.getNewsImageUrl(url, fallbackUrl));
    if (!res.ok) return null;
    const blob = await res.blob();
    return await new Promise<string | null>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

export function initNewsPanel(deps: NewsPanelDeps): NewsPanelHandle {
  const ui = {
    countBadge: byId<HTMLSpanElement>('news-count-badge'),
    panel: byId<HTMLElement>('news-panel'),
    pairBadge: byId<HTMLSpanElement>('news-pair-badge'),
    sourcesBtn: byId<HTMLButtonElement>('news-sources-btn'),
    refreshBtn: byId<HTMLButtonElement>('news-refresh-btn'),
    closeBtn: byId<HTMLButtonElement>('news-close-btn'),

    catTabs: document.querySelectorAll<HTMLButtonElement>('.news-cat-btn'),
    hoursSelect: byId<HTMLSelectElement>('news-hours-select'),
    searchInput: byId<HTMLInputElement>('news-search-input'),
    pairScopeBtn: byId<HTMLButtonElement>('news-pair-scope-btn'),
    sourcesSummary: byId<HTMLSpanElement>('news-sources-summary'),
    addSourceQuick: byId<HTMLButtonElement>('news-add-source-quick'),
    statusBanner: byId<HTMLDivElement>('news-status-banner'),
    list: byId<HTMLDivElement>('news-list'),

    // Article & Chart Modal
    articleModal: byId<HTMLDivElement>('news-article-modal'),
    articleClose: byId<HTMLButtonElement>('news-article-close'),
    artCategory: byId<HTMLSpanElement>('news-art-category'),
    artSource: byId<HTMLSpanElement>('news-art-source'),
    artTime: byId<HTMLSpanElement>('news-art-time'),
    articleBody: byId<HTMLDivElement>('news-article-body'),
    artAskGemini: byId<HTMLButtonElement>('news-art-ask-gemini'),
    artExternalLink: byId<HTMLAnchorElement>('news-art-external-link'),

    // Sources Modal
    sourcesModal: byId<HTMLDivElement>('news-sources-modal'),
    sourcesClose: byId<HTMLButtonElement>('news-sources-close'),
    builtinsList: byId<HTMLDivElement>('news-builtins-list'),
    customList: byId<HTMLDivElement>('news-custom-list'),
    addSourceForm: byId<HTMLFormElement>('news-add-source-form'),
    srcUrlInput: byId<HTMLInputElement>('news-src-url-input'),
    srcNameInput: byId<HTMLInputElement>('news-src-name-input'),
    srcCatSelect: byId<HTMLSelectElement>('news-src-cat-select'),
    srcSubmitBtn: byId<HTMLButtonElement>('news-src-submit-btn'),
    srcFeedback: byId<HTMLDivElement>('news-src-feedback'),

    // Lightbox
    lightbox: byId<HTMLDivElement>('news-chart-lightbox'),
    lightboxCaption: byId<HTMLSpanElement>('news-lightbox-caption'),
    lightboxPrev: byId<HTMLButtonElement>('news-lightbox-prev'),
    lightboxNext: byId<HTMLButtonElement>('news-lightbox-next'),
    lightboxZoom: byId<HTMLButtonElement>('news-lightbox-zoom'),
    lightboxClose: byId<HTMLButtonElement>('news-lightbox-close'),
    lightboxStage: byId<HTMLDivElement>('news-lightbox-stage'),
    lightboxImg: byId<HTMLImageElement>('news-lightbox-img'),
  };

  let currentSymbol = deps.getActiveSymbol() || 'EURUSD';
  let settings: NewsSettings | null = null;
  let activeHours = 48;
  let activeCategory: string = 'all';
  let pairOnly = true;
  let searchQuery = '';
  let items: NewsItem[] = [];
  let loading = false;
  let loadFailed = false;
  let fetchAbort: AbortController | null = null;
  let fetchSeq = 0;
  let inFlightLoadKey = '';
  let symbolPreloadTimer: number | null = null;
  let isOpen = !ui.panel.classList.contains('hidden');
  let hydrated = false;
  let hydratePromise: Promise<void> | null = null;
  let dirty = true;

  let activeDetail: NewsArticleDetail | null = null;
  let lightboxCharts: NewsChartImage[] = [];
  let lightboxIndex = 0;
  let lightboxZoomed = false;

  function activeSourceNames(): string[] {
    if (!settings) return ['Economies.com', 'FXStreet', 'ActionForex', 'MarketPulse (OANDA)', 'FX Empire'];
    const names = [
      ...settings.builtins.filter((b) => b.enabled).map((b) => b.name),
      ...settings.custom_sources.filter((c) => c.enabled).map((c) => c.name),
    ];
    return names;
  }

  function syncToolbarUI(): void {
    ui.pairBadge.textContent = pairOnly ? currentSymbol : 'ALL';
    ui.pairScopeBtn.textContent = pairOnly ? `${currentSymbol} only` : 'All Markets';
    ui.pairScopeBtn.classList.toggle('active', pairOnly);

    ui.hoursSelect.value = String(activeHours);
    ui.catTabs.forEach((btn) => {
      const isAct = (btn.dataset.cat || 'all') === activeCategory;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-selected', String(isAct));
    });

    const names = activeSourceNames();
    ui.sourcesSummary.textContent =
      names.length > 0 ? `Sources: ${names.join(', ')}` : 'No sources enabled';
  }

  function updateCountBadge(count: number): void {
    ui.countBadge.textContent = count > 99 ? '99+' : String(count);
    ui.countBadge.classList.toggle('hidden', count <= 0);
  }

  function buildLoadKey(): string {
    return `${currentSymbol}|${activeHours}|${activeCategory}|${pairOnly ? 1 : 0}|${searchQuery}`;
  }

  async function ensureHydratedAndLoad(forceRefresh = false): Promise<void> {
    if (!hydrated) {
      if (!hydratePromise) {
        hydratePromise = api
          .getNewsSources()
          .then((loaded) => {
            settings = loaded;
            activeHours = loaded.default_hours || 48;
            pairOnly = loaded.pair_only !== false;
            activeCategory = loaded.category || 'all';
            hydrated = true;
            syncToolbarUI();
          })
          .catch(() => {
            hydrated = true;
          })
          .finally(() => {
            hydratePromise = null;
          });
      }
      await hydratePromise;
    }

    if (!forceRefresh && loading && symbolPreloadTimer === null && inFlightLoadKey === buildLoadKey()) {
      if (isOpen) renderNewsList();
      return;
    }
    if (forceRefresh || dirty) {
      await loadNews(forceRefresh);
      return;
    }
    if (isOpen) {
      renderNewsList();
    }
  }

  function setOpen(open: boolean, persist = true): void {
    isOpen = open;
    ui.panel.classList.toggle('hidden', !open);
    if (persist && settings) {
      settings.panel_open = open;
      void api.saveNewsSettings({ panel_open: open }).catch(() => null);
    }
    if (open) {
      if (symbolPreloadTimer !== null) {
        clearTimeout(symbolPreloadTimer);
        symbolPreloadTimer = null;
      }
      void ensureHydratedAndLoad(false);
    }
    deps.onPanelToggle?.();
  }

  function showStatusBanner(msg: string | null, isError = false): void {
    if (!msg) {
      ui.statusBanner.classList.add('hidden');
      ui.statusBanner.textContent = '';
      ui.statusBanner.classList.remove('error');
      return;
    }
    ui.statusBanner.textContent = msg;
    ui.statusBanner.classList.toggle('error', isError);
    ui.statusBanner.classList.remove('hidden');
  }

  // ---------------- Lightbox ----------------
  function renderLightbox(): void {
    const ch = lightboxCharts[lightboxIndex];
    if (!ch) return;
    ui.lightboxImg.src = api.getNewsImageUrl(ch.url, ch.fallback_url);
    ui.lightboxCaption.textContent =
      ch.caption || `Analysis Chart (${lightboxIndex + 1}/${lightboxCharts.length})`;
    const multi = lightboxCharts.length > 1;
    ui.lightboxPrev.classList.toggle('hidden', !multi);
    ui.lightboxNext.classList.toggle('hidden', !multi);
    ui.lightboxImg.classList.toggle('zoomed', lightboxZoomed);
    ui.lightboxZoom.textContent = lightboxZoomed ? 'Fit' : 'Zoom';
  }

  function openLightbox(charts: NewsChartImage[], startIdx = 0): void {
    if (!charts.length) return;
    lightboxCharts = charts;
    lightboxIndex = Math.max(0, Math.min(startIdx, charts.length - 1));
    lightboxZoomed = false;
    renderLightbox();
    ui.lightbox.classList.remove('hidden');
  }

  function closeLightbox(): void {
    ui.lightbox.classList.add('hidden');
    ui.lightboxImg.src = '';
    lightboxCharts = [];
  }

  ui.lightboxClose.addEventListener('click', closeLightbox);
  ui.lightboxZoom.addEventListener('click', () => {
    lightboxZoomed = !lightboxZoomed;
    renderLightbox();
  });
  ui.lightboxPrev.addEventListener('click', () => {
    if (lightboxCharts.length <= 1) return;
    lightboxIndex = (lightboxIndex - 1 + lightboxCharts.length) % lightboxCharts.length;
    lightboxZoomed = false;
    renderLightbox();
  });
  ui.lightboxNext.addEventListener('click', () => {
    if (lightboxCharts.length <= 1) return;
    lightboxIndex = (lightboxIndex + 1) % lightboxCharts.length;
    lightboxZoomed = false;
    renderLightbox();
  });
  ui.lightboxStage.addEventListener('click', (e) => {
    if (e.target === ui.lightboxStage) closeLightbox();
  });

  // ---------------- Ask Gemini Integration ----------------
  async function sendItemToGemini(item: {
    title: string;
    source: string;
    category: string;
    url: string;
    published_utc?: string;
    summary?: string;
    paragraphs?: string[];
    charts?: NewsChartImage[];
  }): Promise<void> {
    if (!deps.onAskGemini) return;
    const primaryChart = item.charts?.[0];
    const imageDataUrl = primaryChart
      ? await fetchProxyImageAsDataUrl(primaryChart.url, primaryChart.fallback_url)
      : null;

    const bodySnippet =
      item.paragraphs && item.paragraphs.length > 0
        ? item.paragraphs.slice(0, 4).join('\n\n')
        : item.summary || '';

    const promptLines = [
      `Analyze this ${item.category} from ${item.source} for ${currentSymbol}:`,
      `Title: ${item.title}`,
      ...(item.published_utc ? [`Published: ${item.published_utc}`] : []),
      `URL: ${item.url}`,
      ...(bodySnippet ? [`\nContent:\n${bodySnippet}`] : []),
      ...(primaryChart
        ? ['\nI attached the analyst chart image from this article. Compare it with our live MT5 chart and share key levels & takeaways.']
        : ['\nCompare this outlook with our live MT5 chart and summarize key takeaways & levels.']),
    ];

    closeArticleModal();
    deps.onAskGemini({
      prompt: promptLines.join('\n'),
      imageDataUrl,
    });
  }

  // ---------------- Article & Chart Modal ----------------
  function closeArticleModal(): void {
    ui.articleModal.classList.add('hidden');
    activeDetail = null;
  }

  async function openArticleModal(item: NewsItem): Promise<void> {
    ui.artCategory.textContent = item.category === 'analysis' ? 'Analysis' : 'News';
    ui.artCategory.className = `news-type-pill ${item.category === 'analysis' ? 'analysis' : 'news'}`;
    ui.artSource.textContent = item.source;
    ui.artTime.textContent = item.published_utc || formatRelativeTime(item.published_ts, item.date_only);
    ui.artExternalLink.href = safeExternalUrl(item.url);
    ui.articleBody.innerHTML = '';

    const titleEl = document.createElement('h2');
    titleEl.className = 'news-modal-title';
    titleEl.textContent = item.title;
    ui.articleBody.appendChild(titleEl);

    const loadingNote = document.createElement('div');
    loadingNote.className = 'news-modal-loading';
    loadingNote.textContent = 'Loading full article & attached charts...';
    ui.articleBody.appendChild(loadingNote);

    activeDetail = {
      id: item.id,
      url: item.url,
      title: item.title,
      source: item.source,
      category: item.category,
      published_utc: item.published_utc,
      summary: item.summary,
      paragraphs: item.summary ? [item.summary] : [],
      charts: item.charts || [],
      thumbnail_url: item.thumbnail_url,
      has_charts: item.has_charts,
    };

    ui.articleModal.classList.remove('hidden');

    try {
      const detail = await api.getNewsArticle({ url: item.url, id: item.id });
      activeDetail = detail;
      loadingNote.remove();

      if (detail.published_utc) {
        ui.artTime.textContent = detail.published_utc;
      }

      // Render attached technical charts prominently
      const charts = detail.charts || [];
      if (charts.length > 0) {
        const chartsWrap = document.createElement('div');
        chartsWrap.className = 'news-modal-charts';

        charts.forEach((ch, idx) => {
          const fig = document.createElement('figure');
          fig.className = 'news-modal-chart-fig';

          const img = document.createElement('img');
          img.src = api.getNewsImageUrl(ch.url, ch.fallback_url);
          img.alt = ch.caption || 'Analysis Chart';
          img.loading = 'eager';
          img.title = 'Click to view full-screen chart';
          img.addEventListener('click', () => openLightbox(charts, idx));
          fig.appendChild(img);

          const capRow = document.createElement('figcaption');
          capRow.className = 'news-modal-chart-cap';
          const capText = document.createElement('span');
          capText.textContent = ch.caption || 'Technical Analysis Chart';
          const zoomBtn = document.createElement('button');
          zoomBtn.type = 'button';
          zoomBtn.className = 'sm-btn';
          zoomBtn.textContent = '🔍 Enlarge Chart';
          zoomBtn.addEventListener('click', () => openLightbox(charts, idx));
          capRow.append(capText, zoomBtn);
          fig.appendChild(capRow);

          chartsWrap.appendChild(fig);
        });

        ui.articleBody.appendChild(chartsWrap);
      } else if (detail.thumbnail_url) {
        const thumbWrap = document.createElement('div');
        thumbWrap.className = 'news-modal-thumb';
        const img = document.createElement('img');
        img.src = api.getNewsImageUrl(detail.thumbnail_url);
        img.alt = detail.title;
        img.addEventListener('click', () =>
          openLightbox([{ url: detail.thumbnail_url!, caption: detail.title }], 0),
        );
        thumbWrap.appendChild(img);
        ui.articleBody.appendChild(thumbWrap);
      }

      const paragraphs = detail.paragraphs?.length
        ? detail.paragraphs
        : detail.summary
          ? [detail.summary]
          : [];
      if (paragraphs.length > 0) {
        const textWrap = document.createElement('div');
        textWrap.className = 'news-modal-paragraphs';
        for (const p of paragraphs) {
          const pEl = document.createElement('p');
          pEl.textContent = p;
          textWrap.appendChild(pEl);
        }
        ui.articleBody.appendChild(textWrap);
      }

      if (detail.external_note) {
        const note = document.createElement('div');
        note.className = 'news-modal-note';
        note.textContent = detail.external_note;
        ui.articleBody.appendChild(note);
      }
    } catch {
      loadingNote.textContent = item.summary || 'Open original link to read the full article.';
    }
  }

  ui.articleClose.addEventListener('click', closeArticleModal);
  ui.articleModal.addEventListener('click', (e) => {
    if (e.target === ui.articleModal) closeArticleModal();
  });
  ui.artAskGemini.addEventListener('click', () => {
    if (!activeDetail) return;
    void sendItemToGemini(activeDetail);
  });

  // ---------------- Sources Manager Modal ----------------
  function showSourceFeedback(msg: string | null, isError = false): void {
    if (!msg) {
      ui.srcFeedback.classList.add('hidden');
      ui.srcFeedback.textContent = '';
      ui.srcFeedback.classList.remove('error');
      return;
    }
    ui.srcFeedback.textContent = msg;
    ui.srcFeedback.classList.toggle('error', isError);
    ui.srcFeedback.classList.remove('hidden');
  }

  function renderSourcesModal(): void {
    if (!settings) return;
    ui.builtinsList.innerHTML = '';
    for (const b of settings.builtins) {
      const row = document.createElement('div');
      row.className = 'news-src-row';

      const info = document.createElement('div');
      info.className = 'news-src-info';
      const title = document.createElement('div');
      title.className = 'news-src-name';
      title.textContent = `${b.name} (${b.url.replace(/^https?:\/\/(www\.)?/i, '')})`;
      const desc = document.createElement('div');
      desc.className = 'news-src-desc';
      desc.textContent = b.description;
      info.append(title, desc);

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = `ind-mini-btn${b.enabled ? ' active' : ''}`;
      toggle.textContent = b.enabled ? 'Enabled ✓' : 'Disabled';
      toggle.addEventListener('click', async () => {
        settings = await api.saveNewsSettings({
          builtin_enabled: { [b.id]: !b.enabled },
        });
        renderSourcesModal();
        syncToolbarUI();
        void loadNews(true);
      });

      row.append(info, toggle);
      ui.builtinsList.appendChild(row);
    }

    ui.customList.innerHTML = '';
    if (settings.custom_sources.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'news-src-empty';
      empty.textContent = 'No custom sources added yet. Add any RSS/Atom feed or news site below.';
      ui.customList.appendChild(empty);
    } else {
      for (const c of settings.custom_sources) {
        const row = document.createElement('div');
        row.className = 'news-src-row';

        const info = document.createElement('div');
        info.className = 'news-src-info';
        const title = document.createElement('div');
        title.className = 'news-src-name';
        title.textContent = c.name;
        const desc = document.createElement('div');
        desc.className = 'news-src-desc';
        desc.textContent = `${c.url} · ${c.category}`;
        info.append(title, desc);

        const actions = document.createElement('div');
        actions.className = 'news-src-actions';

        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = `ind-mini-btn${c.enabled ? ' active' : ''}`;
        toggle.textContent = c.enabled ? 'Enabled ✓' : 'Disabled';
        toggle.addEventListener('click', async () => {
          settings = await api.toggleCustomNewsSource(c.id, !c.enabled);
          renderSourcesModal();
          syncToolbarUI();
          void loadNews(true);
        });

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'ind-mini-btn danger';
        delBtn.textContent = 'Remove';
        delBtn.addEventListener('click', async () => {
          settings = await api.deleteCustomNewsSource(c.id);
          renderSourcesModal();
          syncToolbarUI();
          void loadNews(true);
        });

        actions.append(toggle, delBtn);
        row.append(info, actions);
        ui.customList.appendChild(row);
      }
    }
  }

  function openSourcesModal(): void {
    showSourceFeedback(null);
    renderSourcesModal();
    ui.sourcesModal.classList.remove('hidden');
    ui.srcUrlInput.focus();
  }

  function closeSourcesModal(): void {
    ui.sourcesModal.classList.add('hidden');
  }

  ui.sourcesBtn.addEventListener('click', openSourcesModal);
  ui.addSourceQuick.addEventListener('click', openSourcesModal);
  ui.sourcesClose.addEventListener('click', closeSourcesModal);
  ui.sourcesModal.addEventListener('click', (e) => {
    if (e.target === ui.sourcesModal) closeSourcesModal();
  });

  ui.addSourceForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = ui.srcUrlInput.value.trim();
    const name = ui.srcNameInput.value.trim();
    const category = ui.srcCatSelect.value || 'all';
    if (!url) return;

    ui.srcSubmitBtn.disabled = true;
    ui.srcSubmitBtn.textContent = 'Testing...';
    showSourceFeedback('Checking feed / webpage...');
    try {
      const res = await api.addCustomNewsSource({ name, url, category, enabled: true });
      settings = res.settings;
      ui.srcUrlInput.value = '';
      ui.srcNameInput.value = '';
      renderSourcesModal();
      syncToolbarUI();
      if (res.probe.ok) {
        showSourceFeedback(`Added "${res.source.name}" — found ${res.probe.count} articles.`);
      } else {
        showSourceFeedback(
          `Added "${res.source.name}", but feed returned 0 articles (${res.probe.error || 'empty'}).`,
          true,
        );
      }
      void loadNews(true);
    } catch (err: any) {
      showSourceFeedback(err?.message || 'Failed to add source.', true);
    } finally {
      ui.srcSubmitBtn.disabled = false;
      ui.srcSubmitBtn.textContent = 'Test & Add';
    }
  });

  // ---------------- News List Rendering & Fetching ----------------
  function renderNewsList(): void {
    ui.list.innerHTML = '';

    if (loading && items.length === 0) {
      const skel = document.createElement('div');
      skel.className = 'news-empty';
      skel.textContent = `Loading ${pairOnly ? currentSymbol + ' ' : ''}news & analysis...`;
      ui.list.appendChild(skel);
      return;
    }

    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'news-empty';
      const names = activeSourceNames();
      if (names.length === 0) {
        empty.textContent = 'All news sources are disabled. Click "Sources" to enable a news source.';
      } else if (loadFailed) {
        const strong = document.createElement('strong');
        strong.textContent = 'Unable to load news feed';
        const line1 = document.createTextNode('Check your connection or backend status and try refreshing.');
        empty.append(strong, document.createElement('br'), line1);
      } else {
        const hrsText = ui.hoursSelect.selectedOptions[0]?.textContent || `Last ${activeHours}h`;
        const catLabel =
          activeCategory === 'analysis'
            ? 'analysis'
            : activeCategory === 'news'
              ? 'news'
              : 'news';
        const scopeLabel = pairOnly ? currentSymbol : 'all markets';
        const strong = document.createElement('strong');
        strong.textContent = `No ${catLabel} found for ${scopeLabel} in ${hrsText}`;
        const line1 = document.createTextNode(`Checked: ${names.join(', ')}`);

        const quickActions = document.createElement('div');
        quickActions.style.marginTop = '10px';
        quickActions.style.display = 'flex';
        quickActions.style.justifyContent = 'center';
        quickActions.style.gap = '6px';
        quickActions.style.flexWrap = 'wrap';

        const addQuickAction = (label: string, onClick: () => void) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'ind-mini-btn';
          btn.textContent = label;
          btn.addEventListener('click', onClick);
          quickActions.appendChild(btn);
        };

        if (activeHours < 168 || activeHours < 720) {
          const nextHours = activeHours < 168 ? 168 : 720;
          addQuickAction(activeHours < 168 ? 'Try Last 1 week' : 'Try Last 1 month', () => {
            activeHours = nextHours;
            syncToolbarUI();
            if (settings) {
              settings.default_hours = activeHours;
              void api.saveNewsSettings({ default_hours: activeHours }).catch(() => null);
            }
            void loadNews(false);
          });
        }

        if (pairOnly) {
          addQuickAction('Show All Markets', () => {
            pairOnly = false;
            syncToolbarUI();
            if (settings) {
              settings.pair_only = false;
              void api.saveNewsSettings({ pair_only: false }).catch(() => null);
            }
            void loadNews(false);
          });
        }

        empty.append(
          strong,
          document.createElement('br'),
          line1,
          ...(quickActions.children.length > 0 ? [quickActions] : []),
        );
      }
      ui.list.appendChild(empty);
      return;
    }

    for (const item of items) {
      const card = document.createElement('article');
      card.className = 'news-card';

      const meta = document.createElement('div');
      meta.className = 'news-card-meta';

      const typePill = document.createElement('span');
      typePill.className = `news-type-pill ${item.category === 'analysis' ? 'analysis' : 'news'}`;
      typePill.textContent = item.category === 'analysis' ? 'Analysis' : 'News';
      meta.appendChild(typePill);

      const srcPill = document.createElement('span');
      srcPill.className = 'news-source-pill';
      srcPill.textContent = item.source;
      meta.appendChild(srcPill);

      if (item.match_label) {
        const matchPill = document.createElement('span');
        matchPill.className = 'news-match-pill';
        matchPill.textContent = item.match_label;
        meta.appendChild(matchPill);
      }

      const timeEl = document.createElement('span');
      timeEl.className = 'news-time';
      timeEl.textContent = formatRelativeTime(item.published_ts, item.date_only) || item.published_utc;
      timeEl.title = item.published_utc || '';
      meta.appendChild(timeEl);

      const titleEl = document.createElement('h3');
      titleEl.className = 'news-card-title';
      titleEl.textContent = item.title;

      card.append(meta, titleEl);

      if (item.summary) {
        const sumEl = document.createElement('p');
        sumEl.className = 'news-card-summary';
        sumEl.textContent = item.summary;
        card.appendChild(sumEl);
      }

      if (item.charts && item.charts.length > 0) {
        const ch = item.charts[0];
        const chartPreview = document.createElement('div');
        chartPreview.className = 'news-card-chart';
        chartPreview.title = 'Click to view full technical analysis chart';

        const img = document.createElement('img');
        img.src = api.getNewsImageUrl(ch.url, ch.fallback_url);
        img.alt = ch.caption || 'Attached analysis chart';
        img.loading = 'lazy';
        img.addEventListener('error', () => {
          chartPreview.classList.add('hidden');
        });

        const badge = document.createElement('span');
        badge.className = 'news-chart-badge';
        badge.textContent =
          item.charts.length > 1
            ? `📊 ${item.charts.length} Charts attached · Click to zoom`
            : '📊 Analysis Chart · Click to zoom';

        chartPreview.append(img, badge);
        chartPreview.addEventListener('click', (ev) => {
          ev.stopPropagation();
          openLightbox(item.charts, 0);
        });
        card.appendChild(chartPreview);
      }

      const footer = document.createElement('div');
      footer.className = 'news-card-actions';

      const readBtn = document.createElement('button');
      readBtn.type = 'button';
      readBtn.className = 'ind-mini-btn';
      readBtn.textContent = item.has_charts ? 'Open & Chart' : 'Read';
      readBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void openArticleModal(item);
      });

      const geminiBtn = document.createElement('button');
      geminiBtn.type = 'button';
      geminiBtn.className = 'ind-mini-btn news-ask-btn';
      geminiBtn.textContent = '✨ Ask Gemini';
      geminiBtn.title = 'Send this article and any attached chart to Gemini';
      geminiBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void sendItemToGemini(item);
      });

      const extLink = document.createElement('a');
      extLink.className = 'ind-mini-btn news-ext-link';
      extLink.href = safeExternalUrl(item.url);
      extLink.target = '_blank';
      extLink.rel = 'noopener noreferrer';
      extLink.textContent = '↗';
      extLink.title = 'Open original article in browser';
      extLink.addEventListener('click', (ev) => ev.stopPropagation());

      footer.append(readBtn, geminiBtn, extLink);
      card.appendChild(footer);

      card.addEventListener('click', () => void openArticleModal(item));
      ui.list.appendChild(card);
    }
  }

  async function loadNews(forceRefresh = false): Promise<boolean> {
    const reqKey = buildLoadKey();
    const reqSymbol = currentSymbol;
    const reqPairOnly = pairOnly;
    fetchAbort?.abort();
    const controller = new AbortController();
    fetchAbort = controller;
    const mySeq = ++fetchSeq;
    inFlightLoadKey = reqKey;

    loading = true;
    loadFailed = false;
    ui.refreshBtn.classList.add('spinning');
    showStatusBanner(null);
    if (items.length === 0) renderNewsList();

    try {
      const res = await api.getNews(
        {
          symbol: reqSymbol,
          hours: activeHours,
          category: activeCategory,
          pair_only: reqPairOnly,
          q: searchQuery,
          limit: 50,
          refresh: forceRefresh,
        },
        controller.signal,
      );
      if (mySeq !== fetchSeq || controller.signal.aborted) return false;
      if (reqPairOnly && reqSymbol !== currentSymbol) return false;

      inFlightLoadKey = '';
      items = res.items || [];
      dirty = false;
      loading = false;
      ui.refreshBtn.classList.remove('spinning');
      updateCountBadge(items.length);

      const enabledCount = activeSourceNames().length;
      if (res.errors && res.errors.length > 0 && items.length === 0 && res.errors.length >= Math.max(1, enabledCount)) {
        loadFailed = true;
        showStatusBanner(
          res.errors.map((e) => `${e.source}: ${e.error}`).join(' | '),
          true,
        );
      }
      renderNewsList();
      return true;
    } catch (err: any) {
      if (err?.name === 'AbortError' || mySeq !== fetchSeq || controller.signal.aborted) {
        return false;
      }
      loading = false;
      loadFailed = true;
      ui.refreshBtn.classList.remove('spinning');
      showStatusBanner(err?.message || 'Unable to load market news.', true);
      renderNewsList();
      return false;
    } finally {
      if (mySeq === fetchSeq) {
        loading = false;
        inFlightLoadKey = '';
        ui.refreshBtn.classList.remove('spinning');
      }
    }
  }

  // ---------------- Event Wiring ----------------
  ui.closeBtn.addEventListener('click', () => {
    if (deps.onRequestClose) {
      deps.onRequestClose();
    } else {
      setOpen(false, true);
    }
  });
  ui.refreshBtn.addEventListener('click', () => {
    void loadNews(true).then((ok) => {
      if (!ok) return;
      flashButtonConfirm(ui.refreshBtn);
      showAppToast(`News updated (${items.length})`, 'success');
    });
  });

  ui.catTabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      activeCategory = btn.dataset.cat || 'all';
      syncToolbarUI();
      if (settings) {
        settings.category = activeCategory;
        void api.saveNewsSettings({ category: activeCategory }).catch(() => null);
      }
      void loadNews(false);
    });
  });

  ui.hoursSelect.addEventListener('change', () => {
    activeHours = Number(ui.hoursSelect.value) || 48;
    if (settings) {
      settings.default_hours = activeHours;
      void api.saveNewsSettings({ default_hours: activeHours }).catch(() => null);
    }
    void loadNews(false);
  });

  ui.pairScopeBtn.addEventListener('click', () => {
    pairOnly = !pairOnly;
    syncToolbarUI();
    if (settings) {
      settings.pair_only = pairOnly;
      void api.saveNewsSettings({ pair_only: pairOnly }).catch(() => null);
    }
    void loadNews(false);
  });

  let searchTimer: number | null = null;
  ui.searchInput.addEventListener('input', () => {
    if (searchTimer !== null) clearTimeout(searchTimer);
    searchQuery = ui.searchInput.value.trim();
    searchTimer = window.setTimeout(() => void loadNews(false), 220);
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!ui.lightbox.classList.contains('hidden')) {
        closeLightbox();
      } else if (!ui.articleModal.classList.contains('hidden')) {
        closeArticleModal();
      } else if (!ui.sourcesModal.classList.contains('hidden')) {
        closeSourcesModal();
      }
    } else if (!ui.lightbox.classList.contains('hidden')) {
      if (e.key === 'ArrowLeft') ui.lightboxPrev.click();
      else if (e.key === 'ArrowRight') ui.lightboxNext.click();
    }
  });

  // Automatically hydrate settings and preload current symbol news on startup.
  syncToolbarUI();
  void ensureHydratedAndLoad(false);

  return {
    setSymbol: (symbol: string) => {
      const clean = symbol.replace(/^rawcharting:/i, '').trim();
      if (!clean || clean === currentSymbol) return;
      currentSymbol = clean;
      if (pairOnly) {
        items = [];
        dirty = true;
        updateCountBadge(0);
      }
      syncToolbarUI();
      if (symbolPreloadTimer !== null) {
        clearTimeout(symbolPreloadTimer);
        symbolPreloadTimer = null;
      }
      if (!pairOnly && hydrated && !dirty) {
        return;
      }
      if (isOpen) {
        void ensureHydratedAndLoad(false);
      } else {
        symbolPreloadTimer = window.setTimeout(() => {
          symbolPreloadTimer = null;
          void ensureHydratedAndLoad(false);
        }, 120);
      }
    },
    setOpen,
    refresh: (force = false) => void ensureHydratedAndLoad(force),
    getContextSummary: () => ({
      active_sources: activeSourceNames(),
      hours: activeHours,
      pair_only: pairOnly,
      category: activeCategory,
      item_count: items.length,
    }),
  };
}
