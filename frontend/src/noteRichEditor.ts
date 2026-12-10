import { api } from './api';
import { flashButtonConfirm, showAppToast } from './buttonFeedback';

export type NoteColor = 'default' | 'blue' | 'green' | 'red' | 'amber';

export interface ChartSnapshotCapture {
  imageDataUrl: string;
  symbol: string;
  timeframe: string;
  capturedAt: number;
}

const ALLOWED_NOTE_COLORS = new Set<string>(['blue', 'green', 'red', 'amber']);
const SNAPSHOT_SERVER_URL_RE = /^\/api\/storage\/notes\/snapshots\/[A-Za-z0-9_-]{4,64}\.(?:png|jpg|jpeg|webp)$/;
const SNAPSHOT_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=\s]+$/i;

export function stripZeroWidth(text: string): string {
  return text.replace(/\u200B/g, '');
}

export function sanitizeSnapshotUrl(raw: string | null | undefined): string | null {
  const src = String(raw || '').trim();
  if (!src) return null;
  if (SNAPSHOT_SERVER_URL_RE.test(src) || SNAPSHOT_DATA_URL_RE.test(src)) {
    return src;
  }
  return null;
}

export function formatSnapshotStamp(tsMs: number): string {
  const ms = Number.isFinite(tsMs) && tsMs > 0 ? (tsMs < 1e12 ? tsMs * 1000 : tsMs) : Date.now();
  const d = new Date(ms);
  return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
}

export function createSnapshotCardElement(
  opts: { src: string; symbol: string; timeframe: string; capturedAt: number },
  doc: Document = document,
): HTMLDivElement {
  const symbol = String(opts.symbol || 'Chart').replace(/\s+/g, ' ').trim().slice(0, 32) || 'Chart';
  const tf = String(opts.timeframe || '').replace(/\s+/g, ' ').trim().slice(0, 16);
  const capturedAt = Number.isFinite(opts.capturedAt) && opts.capturedAt > 0 ? Math.round(opts.capturedAt) : Date.now();

  const card = doc.createElement('div');
  card.className = 'note-snapshot-card';
  card.setAttribute('data-snapshot', 'true');
  card.setAttribute('data-symbol', symbol);
  if (tf) card.setAttribute('data-tf', tf);
  card.setAttribute('data-captured-at', String(capturedAt));
  card.setAttribute('contenteditable', 'false');

  const head = doc.createElement('div');
  head.className = 'note-snapshot-head';

  const metaWrap = doc.createElement('div');
  metaWrap.className = 'note-snapshot-meta-wrap';

  const camGlyph = doc.createElement('span');
  camGlyph.className = 'note-snapshot-icon';
  camGlyph.textContent = '📷';
  metaWrap.appendChild(camGlyph);

  const metaText = doc.createElement('span');
  metaText.className = 'note-snapshot-meta';
  const parts = [symbol];
  if (tf) parts.push(tf);
  parts.push(formatSnapshotStamp(capturedAt));
  metaText.textContent = parts.join(' · ');
  metaWrap.appendChild(metaText);

  const actions = doc.createElement('div');
  actions.className = 'note-snapshot-actions';

  const viewBtn = doc.createElement('button');
  viewBtn.type = 'button';
  viewBtn.className = 'note-snapshot-action';
  viewBtn.setAttribute('data-snap-action', 'view');
  viewBtn.title = 'View full-size snapshot';
  viewBtn.textContent = 'View';

  const removeBtn = doc.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'note-snapshot-action danger';
  removeBtn.setAttribute('data-snap-action', 'remove');
  removeBtn.title = 'Remove snapshot from note';
  removeBtn.setAttribute('aria-label', 'Remove snapshot');
  removeBtn.textContent = '×';

  actions.appendChild(viewBtn);
  actions.appendChild(removeBtn);

  head.appendChild(metaWrap);
  head.appendChild(actions);

  const imgWrap = doc.createElement('div');
  imgWrap.className = 'note-snapshot-img-wrap';

  const img = doc.createElement('img');
  img.className = 'note-snapshot-img';
  img.setAttribute('src', opts.src);
  img.setAttribute('alt', `${symbol}${tf ? ` ${tf}` : ''} chart snapshot`);
  img.setAttribute('loading', 'lazy');
  img.setAttribute('draggable', 'false');
  imgWrap.appendChild(img);

  card.appendChild(head);
  card.appendChild(imgWrap);
  return card;
}

export function createTodoItemElement(checked = false, doc: Document = document): HTMLDivElement {
  const row = doc.createElement('div');
  row.className = 'note-todo-item';
  row.setAttribute('data-todo', 'true');
  row.setAttribute('data-checked', checked ? 'true' : 'false');

  const box = doc.createElement('span');
  box.className = 'note-todo-check';
  box.setAttribute('contenteditable', 'false');
  box.setAttribute('role', 'checkbox');
  box.setAttribute('aria-checked', checked ? 'true' : 'false');
  box.setAttribute('tabindex', '0');

  const text = doc.createElement('span');
  text.className = 'note-todo-text';

  row.appendChild(box);
  row.appendChild(text);
  return row;
}

function appendSanitizedChildren(srcParent: Node, dstParent: Node, doc: Document, inlineOnly: boolean): void {
  for (const child of Array.from(srcParent.childNodes)) {
    const clean = sanitizeNode(child, doc, inlineOnly);
    if (clean) {
      dstParent.appendChild(clean);
    }
  }
}

function sanitizeNode(node: Node, doc: Document, inlineOnly: boolean): Node | null {
  if (node.nodeType === Node.TEXT_NODE) {
    const cleaned = stripZeroWidth(node.textContent || '');
    return cleaned ? doc.createTextNode(cleaned) : null;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return null;
  }

  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();

  if (!inlineOnly && tag === 'div' && el.getAttribute('data-snapshot') === 'true') {
    const imgEl = el.querySelector('img');
    const safeSrc = sanitizeSnapshotUrl(imgEl?.getAttribute('src'));
    if (!safeSrc) return null;
    const symbol = (el.getAttribute('data-symbol') || 'Chart').slice(0, 32);
    const timeframe = (el.getAttribute('data-tf') || '').slice(0, 16);
    const capturedAt = Number(el.getAttribute('data-captured-at')) || Date.now();
    return createSnapshotCardElement({ src: safeSrc, symbol, timeframe, capturedAt }, doc);
  }

  if (!inlineOnly && tag === 'img') {
    const safeSrc = sanitizeSnapshotUrl(el.getAttribute('src'));
    if (!safeSrc) return null;
    return createSnapshotCardElement({ src: safeSrc, symbol: 'Chart', timeframe: '', capturedAt: Date.now() }, doc);
  }

  if (
    tag === 'script' ||
    tag === 'style' ||
    tag === 'iframe' ||
    tag === 'object' ||
    tag === 'embed' ||
    tag === 'link' ||
    tag === 'meta' ||
    tag === 'noscript' ||
    tag === 'svg' ||
    tag === 'img'
  ) {
    return null;
  }

  if (el.classList.contains('note-todo-check')) {
    return null;
  }

  if (!inlineOnly && tag === 'div' && el.getAttribute('data-todo') === 'true') {
    const checked = el.getAttribute('data-checked') === 'true';
    const row = createTodoItemElement(checked, doc);
    const textSpan = row.querySelector('.note-todo-text') as HTMLSpanElement;
    const srcText = el.querySelector('.note-todo-text');
    if (srcText) {
      appendSanitizedChildren(srcText, textSpan, doc, true);
    } else {
      appendSanitizedChildren(el, textSpan, doc, true);
    }
    if (!textSpan.firstChild) {
      textSpan.appendChild(doc.createElement('br'));
    }
    return row;
  }

  if (tag === 'br') {
    return doc.createElement('br');
  }
  if (tag === 'hr') {
    return inlineOnly ? null : doc.createElement('hr');
  }

  const blockTags = new Set(['p', 'div', 'h1', 'h2', 'h3', 'blockquote', 'ul', 'ol', 'li', 'pre']);
  const inlineTagMap: Record<string, string> = {
    strong: 'strong',
    b: 'strong',
    em: 'em',
    i: 'em',
    u: 'u',
    s: 's',
    strike: 's',
    del: 's',
    code: 'code',
    mark: 'mark',
  };

  if (tag in inlineTagMap) {
    const out = doc.createElement(inlineTagMap[tag]);
    appendSanitizedChildren(el, out, doc, true);
    if (!out.firstChild) return null;
    return out;
  }

  if (tag === 'span' || tag === 'font') {
    const frag = doc.createDocumentFragment();
    appendSanitizedChildren(el, frag, doc, inlineOnly);
    if (!frag.firstChild) return null;

    let wrapped: Node = frag;
    const color = el.getAttribute('data-note-color') || '';
    if (ALLOWED_NOTE_COLORS.has(color)) {
      const span = doc.createElement('span');
      span.setAttribute('data-note-color', color);
      span.appendChild(wrapped);
      wrapped = span;
    }

    const fw = el.style?.fontWeight || '';
    if (fw === 'bold' || Number(fw) >= 600) {
      const b = doc.createElement('strong');
      b.appendChild(wrapped);
      wrapped = b;
    }
    if (el.style?.fontStyle === 'italic') {
      const i = doc.createElement('em');
      i.appendChild(wrapped);
      wrapped = i;
    }
    const td = el.style?.textDecorationLine || el.style?.textDecoration || '';
    if (td.includes('underline')) {
      const u = doc.createElement('u');
      u.appendChild(wrapped);
      wrapped = u;
    }
    if (td.includes('line-through')) {
      const s = doc.createElement('s');
      s.appendChild(wrapped);
      wrapped = s;
    }
    return wrapped;
  }

  if (!inlineOnly && blockTags.has(tag)) {
    const mappedTag = tag === 'h3' ? 'h2' : tag;
    const out = doc.createElement(mappedTag);
    appendSanitizedChildren(el, out, doc, mappedTag === 'li');
    return out;
  }

  const frag = doc.createDocumentFragment();
  appendSanitizedChildren(el, frag, doc, inlineOnly);
  return frag.firstChild ? frag : null;
}

export function sanitizeNoteHtml(rawHtml: string): string {
  const trimmed = String(rawHtml || '').trim();
  if (!trimmed) return '';
  const parser = new DOMParser();
  const parsed = parser.parseFromString(trimmed, 'text/html');
  const container = document.createElement('div');
  appendSanitizedChildren(parsed.body, container, document, false);
  return container.innerHTML;
}

export function extractTodoStats(container: ParentNode): { total: number; done: number } {
  const todos = container.querySelectorAll<HTMLElement>('.note-todo-item[data-todo="true"]');
  let done = 0;
  for (const item of todos) {
    if (item.getAttribute('data-checked') === 'true') done += 1;
  }
  return { total: todos.length, done };
}

export function extractNotePreviewText(rawHtml: string): string {
  if (!rawHtml) return '';
  const parser = new DOMParser();
  const parsed = parser.parseFromString(rawHtml, 'text/html');
  const snapCards = Array.from(parsed.body.querySelectorAll<HTMLElement>('.note-snapshot-card[data-snapshot="true"]'));
  let snapLabel = '';
  if (snapCards.length === 1) {
    const sym = (snapCards[0].getAttribute('data-symbol') || '').trim();
    const tf = (snapCards[0].getAttribute('data-tf') || '').trim();
    snapLabel = sym ? `[Snapshot] ${sym}${tf ? ` · ${tf}` : ''}` : '[Snapshot]';
  } else if (snapCards.length > 1) {
    snapLabel = `[${snapCards.length} Snapshots]`;
  }
  for (const card of snapCards) {
    card.remove();
  }
  const text = stripZeroWidth(parsed.body.textContent || '').replace(/\s+/g, ' ').trim();
  if (text) return text.slice(0, 90);
  return snapLabel.slice(0, 90);
}

export function isRichEditorEmpty(editor: HTMLElement): boolean {
  const text = stripZeroWidth(editor.textContent || '').trim();
  if (text.length > 0) return false;
  if (editor.querySelector('.note-todo-item, .note-snapshot-card, hr, li')) return false;
  return true;
}

let activeSnapshotViewerClose: (() => void) | null = null;

export function openSnapshotLightbox(meta: {
  src: string;
  symbol: string;
  timeframe: string;
  capturedAt: number;
  noteTitle?: string;
}): void {
  const safeSrc = sanitizeSnapshotUrl(meta.src);
  if (!safeSrc) return;
  activeSnapshotViewerClose?.();

  const backdrop = document.createElement('div');
  backdrop.id = 'notes-snapshot-viewer';
  backdrop.className = 'notes-snapshot-viewer';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-label', 'Chart snapshot preview');

  const dialog = document.createElement('div');
  dialog.className = 'notes-snapshot-viewer-card';

  const header = document.createElement('div');
  header.className = 'notes-snapshot-viewer-head';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'notes-snapshot-viewer-title-wrap';
  const parts = [meta.symbol || 'Chart'];
  if (meta.timeframe) parts.push(meta.timeframe);
  parts.push(formatSnapshotStamp(meta.capturedAt));
  if (meta.noteTitle?.trim()) parts.unshift(meta.noteTitle.trim());
  const titleSpan = document.createElement('span');
  titleSpan.className = 'notes-snapshot-viewer-title';
  titleSpan.textContent = parts.join(' · ');
  titleWrap.appendChild(titleSpan);

  const actions = document.createElement('div');
  actions.className = 'notes-snapshot-viewer-actions';

  const zoomBtn = document.createElement('button');
  zoomBtn.type = 'button';
  zoomBtn.className = 'notes-action-btn';
  zoomBtn.textContent = '100% Zoom';

  const dlBtn = document.createElement('button');
  dlBtn.type = 'button';
  dlBtn.className = 'notes-action-btn';
  dlBtn.textContent = 'Download PNG';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'notes-action-btn';
  closeBtn.setAttribute('aria-label', 'Close snapshot preview');
  closeBtn.textContent = 'Close ×';

  actions.appendChild(zoomBtn);
  actions.appendChild(dlBtn);
  actions.appendChild(closeBtn);
  header.appendChild(titleWrap);
  header.appendChild(actions);

  const body = document.createElement('div');
  body.className = 'notes-snapshot-viewer-body';

  const img = document.createElement('img');
  img.className = 'notes-snapshot-viewer-img';
  img.src = safeSrc;
  img.alt = `${meta.symbol || 'Chart'} snapshot preview`;
  img.draggable = false;
  body.appendChild(img);

  dialog.appendChild(header);
  dialog.appendChild(body);
  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);

  const toggleZoom = () => {
    const zoomed = body.classList.toggle('is-zoomed');
    zoomBtn.textContent = zoomed ? 'Fit Window' : '100% Zoom';
  };

  const cleanup = () => {
    window.removeEventListener('keydown', onKeyDown, true);
    backdrop.remove();
    if (activeSnapshotViewerClose === cleanup) {
      activeSnapshotViewerClose = null;
    }
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      cleanup();
    }
  };

  zoomBtn.addEventListener('click', toggleZoom);
  img.addEventListener('click', toggleZoom);
  dlBtn.addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = safeSrc;
    const safeSym = (meta.symbol || 'chart').replace(/[^A-Za-z0-9_-]+/g, '_');
    const safeTf = (meta.timeframe || 'tf').replace(/[^A-Za-z0-9_-]+/g, '_');
    a.download = `${safeSym}-${safeTf}-snapshot.png`;
    a.click();
  });
  closeBtn.addEventListener('click', cleanup);
  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop) cleanup();
  });
  window.addEventListener('keydown', onKeyDown, true);
  activeSnapshotViewerClose = cleanup;
}

export function createCompactFormattingToolbar(): {
  toolbar: HTMLDivElement;
  colorBtn: HTMLButtonElement;
  colorBar: HTMLSpanElement;
  colorPop: HTMLDivElement;
  snapshotBtn: HTMLButtonElement;
} {
  const toolbar = document.createElement('div');
  toolbar.className = 'notes-toolbar notes-toolbar-compact';
  toolbar.setAttribute('role', 'toolbar');
  toolbar.setAttribute('aria-label', 'Note formatting');

  toolbar.innerHTML = `
    <button type="button" class="notes-tb-btn" data-fmt="h1" title="Heading 1">H1</button>
    <button type="button" class="notes-tb-btn" data-fmt="h2" title="Heading 2">H2</button>
    <button type="button" class="notes-tb-btn" data-fmt="p" title="Normal Text">P</button>
    <span class="notes-tb-sep" aria-hidden="true"></span>
    <button type="button" class="notes-tb-btn notes-tb-b" data-fmt="bold" title="Bold (Ctrl+B)">B</button>
    <button type="button" class="notes-tb-btn notes-tb-i" data-fmt="italic" title="Italic (Ctrl+I)">I</button>
    <button type="button" class="notes-tb-btn notes-tb-u" data-fmt="underline" title="Underline (Ctrl+U)">U</button>
    <button type="button" class="notes-tb-btn notes-tb-s" data-fmt="strike" title="Strikethrough">S</button>
    <button type="button" class="notes-tb-btn notes-tb-code" data-fmt="code" title="Inline Code">&lt;/&gt;</button>
    <button type="button" class="notes-tb-btn notes-tb-hl" data-fmt="highlight" title="Highlight Text">
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m9 11-6 6v3h9l3-3"></path>
        <path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"></path>
      </svg>
    </button>
    <div class="notes-color-wrap">
      <button type="button" class="notes-tb-btn notes-tb-color" title="Text Color" aria-haspopup="true" aria-expanded="false">
        <span class="notes-color-glyph">A</span>
        <span class="notes-color-bar"></span>
      </button>
      <div class="notes-color-pop hidden" role="menu" aria-label="Text Color">
        <button type="button" class="notes-swatch" data-color="default" title="Default Color"><span class="notes-swatch-dot default"></span></button>
        <button type="button" class="notes-swatch" data-color="blue" title="Blue"><span class="notes-swatch-dot blue"></span></button>
        <button type="button" class="notes-swatch" data-color="green" title="Green"><span class="notes-swatch-dot green"></span></button>
        <button type="button" class="notes-swatch" data-color="red" title="Red"><span class="notes-swatch-dot red"></span></button>
        <button type="button" class="notes-swatch" data-color="amber" title="Amber"><span class="notes-swatch-dot amber"></span></button>
      </div>
    </div>
    <span class="notes-tb-sep" aria-hidden="true"></span>
    <button type="button" class="notes-tb-btn" data-fmt="ul" title="Bullet List">
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <line x1="9" y1="6" x2="20" y2="6"></line>
        <line x1="9" y1="12" x2="20" y2="12"></line>
        <line x1="9" y1="18" x2="20" y2="18"></line>
        <circle cx="4.5" cy="6" r="1.2" fill="currentColor"></circle>
        <circle cx="4.5" cy="12" r="1.2" fill="currentColor"></circle>
        <circle cx="4.5" cy="18" r="1.2" fill="currentColor"></circle>
      </svg>
    </button>
    <button type="button" class="notes-tb-btn" data-fmt="ol" title="Numbered List">
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <line x1="10" y1="6" x2="21" y2="6"></line>
        <line x1="10" y1="12" x2="21" y2="12"></line>
        <line x1="10" y1="18" x2="21" y2="18"></line>
        <path d="M4 6h1v4"></path>
        <path d="M4 10h2"></path>
        <path d="M6 18H4c0-1 2-2 2-3s-1-1.5-2-1"></path>
      </svg>
    </button>
    <button type="button" class="notes-tb-btn" data-fmt="quote" title="Quote Block">❝</button>
    <button type="button" class="notes-tb-btn" data-fmt="hr" title="Insert Divider">—</button>
    <button type="button" class="notes-tb-btn" data-fmt="clear" title="Clear Formatting">Tx</button>
    <span class="notes-tb-sep" aria-hidden="true"></span>
    <button type="button" class="notes-tb-btn notes-tb-todo" data-fmt="todo" title="To-Do Checklist">
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="3" y="5" width="14" height="14" rx="3"></rect>
        <path d="m7 12 2.5 2.5L14 9.5"></path>
      </svg>
      <span>To-Do</span>
    </button>
    <button type="button" class="notes-tb-btn notes-tb-cam" data-snap-trigger="true" title="Take Snapshot of Current Chart &amp; Append">
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"></path>
        <circle cx="12" cy="13" r="3"></circle>
      </svg>
    </button>
  `;

  return {
    toolbar,
    colorBtn: toolbar.querySelector('.notes-tb-color') as HTMLButtonElement,
    colorBar: toolbar.querySelector('.notes-color-bar') as HTMLSpanElement,
    colorPop: toolbar.querySelector('.notes-color-pop') as HTMLDivElement,
    snapshotBtn: toolbar.querySelector('[data-snap-trigger="true"]') as HTMLButtonElement,
  };
}

export interface RichNoteEditorOptions {
  editor: HTMLElement;
  toolbar: HTMLElement;
  colorBtn: HTMLButtonElement;
  colorBar: HTMLElement;
  colorPop: HTMLElement;
  snapshotBtn?: HTMLButtonElement | null;
  getTitle?: () => string;
  isActive?: () => boolean;
  onContentChanged?: (reason: 'input' | 'format' | 'todo' | 'snapshot' | 'paste') => void;
  onSaveShortcut?: () => void;
  onCaptureChartSnapshot?: () => ChartSnapshotCapture | null;
}

export interface RichNoteEditorHandle {
  setHtml: (rawHtml: string) => void;
  getHtml: () => string;
  isEmpty: () => boolean;
  getTodoStats: () => { total: number; done: number };
  normalizeTodos: () => void;
  updateToolbarActiveStates: () => void;
  captureAndAppendSnapshot: () => Promise<void>;
  closeColorPopover: () => void;
  destroy: () => void;
}

export function attachRichNoteEditor(opts: RichNoteEditorOptions): RichNoteEditorHandle {
  const { editor, toolbar, colorBtn, colorBar, colorPop, snapshotBtn } = opts;
  let savedRange: Range | null = null;
  let capturingSnapshot = false;

  function syncEmptyAttr(): void {
    editor.classList.toggle('is-empty', isRichEditorEmpty(editor));
  }

  function emitChange(reason: 'input' | 'format' | 'todo' | 'snapshot' | 'paste'): void {
    syncEmptyAttr();
    opts.onContentChanged?.(reason);
  }

  function getSelectionInEditor(): { sel: Selection; range: Range } | null {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return null;
    const range = sel.getRangeAt(0);
    if (!editor.contains(range.commonAncestorContainer)) return null;
    return { sel, range };
  }

  function saveCurrentSelection(): void {
    const cur = getSelectionInEditor();
    if (cur) {
      savedRange = cur.range.cloneRange();
    }
  }

  function ensureEditorSelection(): { sel: Selection; range: Range } | null {
    const existing = getSelectionInEditor();
    if (existing) return existing;

    editor.focus();
    const sel = window.getSelection();
    if (!sel) return null;
    if (savedRange && editor.contains(savedRange.commonAncestorContainer)) {
      sel.removeAllRanges();
      sel.addRange(savedRange);
      return { sel, range: savedRange };
    }
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
    return { sel, range };
  }

  function findClosestInEditor(node: Node | null, selector: string): HTMLElement | null {
    let cur: Node | null = node;
    while (cur && cur !== editor) {
      if (cur.nodeType === Node.ELEMENT_NODE && (cur as HTMLElement).matches(selector)) {
        return cur as HTMLElement;
      }
      cur = cur.parentNode;
    }
    return null;
  }

  function placeCaretAtStart(target: Node): void {
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    if (target.firstChild && target.firstChild.nodeType === Node.TEXT_NODE) {
      range.setStart(target.firstChild, 0);
    } else {
      range.setStart(target, 0);
    }
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function placeCaretAtEnd(target: Node): void {
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    if (target.lastChild && target.lastChild.nodeName === 'BR' && target.childNodes.length === 1) {
      range.setStart(target, 0);
    } else {
      range.selectNodeContents(target);
    }
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function unwrapElement(el: HTMLElement): void {
    const parent = el.parentNode;
    if (!parent) return;
    while (el.firstChild) {
      parent.insertBefore(el.firstChild, el);
    }
    parent.removeChild(el);
  }

  function normalizeTodos(): void {
    const rows = editor.querySelectorAll<HTMLElement>('.note-todo-item, [data-todo="true"]');
    if (rows.length === 0) return;
    for (const row of rows) {
      if (!row.classList.contains('note-todo-item')) {
        row.classList.add('note-todo-item');
      }
      if (row.getAttribute('data-todo') !== 'true') {
        row.setAttribute('data-todo', 'true');
      }
      const checked = row.getAttribute('data-checked') === 'true';
      const checkedStr = checked ? 'true' : 'false';
      if (row.getAttribute('data-checked') !== checkedStr) {
        row.setAttribute('data-checked', checkedStr);
      }

      let box = row.querySelector<HTMLElement>(':scope > .note-todo-check');
      if (!box) {
        box = document.createElement('span');
        box.className = 'note-todo-check';
        box.setAttribute('contenteditable', 'false');
        box.setAttribute('role', 'checkbox');
        box.setAttribute('tabindex', '0');
        row.insertBefore(box, row.firstChild);
      }
      if (box.getAttribute('aria-checked') !== checkedStr) {
        box.setAttribute('aria-checked', checkedStr);
      }

      let textSpan = row.querySelector<HTMLElement>(':scope > .note-todo-text');
      if (!textSpan) {
        textSpan = document.createElement('span');
        textSpan.className = 'note-todo-text';
        const stray = Array.from(row.childNodes).filter((c) => c !== box);
        for (const node of stray) {
          textSpan.appendChild(node);
        }
        if (!textSpan.firstChild) {
          textSpan.appendChild(document.createElement('br'));
        }
        row.appendChild(textSpan);
      } else if (!textSpan.firstChild) {
        textSpan.appendChild(document.createElement('br'));
      }
    }
  }

  function convertTodoRowToParagraph(todoRow: HTMLElement): HTMLParagraphElement {
    const p = document.createElement('p');
    const textSpan = todoRow.querySelector('.note-todo-text');
    if (textSpan) {
      while (textSpan.firstChild) {
        p.appendChild(textSpan.firstChild);
      }
    }
    if (!p.firstChild) {
      p.appendChild(document.createElement('br'));
    }
    todoRow.replaceWith(p);
    return p;
  }

  function convertElementToTodoRow(block: HTMLElement): HTMLDivElement {
    const row = createTodoItemElement(false);
    const textSpan = row.querySelector('.note-todo-text') as HTMLSpanElement;
    while (block.firstChild) {
      textSpan.appendChild(block.firstChild);
    }
    if (!textSpan.firstChild) {
      textSpan.appendChild(document.createElement('br'));
    }
    if (block.tagName.toLowerCase() === 'li') {
      const parentList = block.parentElement;
      if (parentList && (parentList.tagName === 'UL' || parentList.tagName === 'OL')) {
        if (parentList.children.length === 1) {
          parentList.replaceWith(row);
        } else {
          parentList.parentNode?.insertBefore(row, parentList.nextSibling);
          block.remove();
        }
        return row;
      }
    }
    block.replaceWith(row);
    return row;
  }

  function getTopLevelBlockForNode(node: Node): HTMLElement | null {
    let cur: Node | null = node;
    while (cur && cur.parentNode !== editor) {
      cur = cur.parentNode;
    }
    if (cur && cur.nodeType === Node.ELEMENT_NODE) {
      return cur as HTMLElement;
    }
    return null;
  }

  function toggleTodoAtSelection(): void {
    const info = ensureEditorSelection();
    if (!info) return;
    const { range } = info;

    if (isRichEditorEmpty(editor) && !editor.querySelector('.note-todo-item')) {
      editor.innerHTML = '';
      const row = createTodoItemElement(false);
      const textSpan = row.querySelector('.note-todo-text') as HTMLSpanElement;
      textSpan.appendChild(document.createElement('br'));
      editor.appendChild(row);
      placeCaretAtStart(textSpan);
      emitChange('format');
      return;
    }

    const startTodo = findClosestInEditor(range.startContainer, '.note-todo-item');
    const endTodo = findClosestInEditor(range.endContainer, '.note-todo-item');

    if (startTodo && endTodo && startTodo === endTodo) {
      const p = convertTodoRowToParagraph(startTodo);
      placeCaretAtEnd(p);
      emitChange('format');
      return;
    }

    const startLi = findClosestInEditor(range.startContainer, 'li');
    const endLi = findClosestInEditor(range.endContainer, 'li');
    if (startLi && endLi && startLi === endLi) {
      const row = convertElementToTodoRow(startLi);
      const textSpan = row.querySelector('.note-todo-text')!;
      placeCaretAtEnd(textSpan);
      emitChange('format');
      return;
    }

    const startBlock = getTopLevelBlockForNode(range.startContainer);
    const endBlock = getTopLevelBlockForNode(range.endContainer);

    if (startBlock && endBlock && startBlock !== endBlock) {
      const children = Array.from(editor.children) as HTMLElement[];
      const i0 = children.indexOf(startBlock);
      const i1 = children.indexOf(endBlock);
      if (i0 >= 0 && i1 >= 0) {
        const slice = children.slice(Math.min(i0, i1), Math.max(i0, i1) + 1);
        const allTodos = slice.every((el) => el.classList.contains('note-todo-item'));
        let lastTarget: HTMLElement | null = null;
        for (const el of slice) {
          if (allTodos) {
            lastTarget = convertTodoRowToParagraph(el);
          } else if (!el.classList.contains('note-todo-item') && el.getAttribute('data-snapshot') !== 'true') {
            lastTarget = convertElementToTodoRow(el);
          }
        }
        if (lastTarget) {
          const caretTarget = lastTarget.querySelector('.note-todo-text') || lastTarget;
          placeCaretAtEnd(caretTarget);
        }
        emitChange('format');
        return;
      }
    }

    if (startBlock) {
      if (startBlock.classList.contains('note-todo-item')) {
        const p = convertTodoRowToParagraph(startBlock);
        placeCaretAtEnd(p);
      } else if (startBlock.tagName === 'HR' || startBlock.getAttribute('data-snapshot') === 'true') {
        const row = createTodoItemElement(false);
        const textSpan = row.querySelector('.note-todo-text') as HTMLSpanElement;
        textSpan.appendChild(document.createElement('br'));
        startBlock.insertAdjacentElement('afterend', row);
        placeCaretAtStart(textSpan);
      } else {
        const row = convertElementToTodoRow(startBlock);
        const textSpan = row.querySelector('.note-todo-text')!;
        placeCaretAtEnd(textSpan);
      }
      emitChange('format');
      return;
    }

    const blockTags = new Set(['DIV', 'P', 'H1', 'H2', 'H3', 'BLOCKQUOTE', 'UL', 'OL', 'HR', 'PRE', 'BR']);
    const children = Array.from(editor.childNodes);
    const segments: Node[][] = [];
    let currentSeg: Node[] = [];
    for (const child of children) {
      if (child.nodeType === Node.ELEMENT_NODE && blockTags.has((child as Element).tagName)) {
        if (currentSeg.length > 0) {
          segments.push(currentSeg);
          currentSeg = [];
        }
      } else {
        currentSeg.push(child);
      }
    }
    if (currentSeg.length > 0) segments.push(currentSeg);

    const activeSeg = segments.find((seg) =>
      seg.some((n) => n === range.startContainer || n.contains(range.startContainer)),
    );

    const row = createTodoItemElement(false);
    const textSpan = row.querySelector('.note-todo-text') as HTMLSpanElement;
    if (activeSeg && activeSeg.length > 0) {
      const prevSibling = activeSeg[0].previousSibling;
      editor.insertBefore(row, activeSeg[0]);
      if (prevSibling && prevSibling.nodeName === 'BR') {
        prevSibling.parentNode?.removeChild(prevSibling);
      }
      for (const n of activeSeg) {
        textSpan.appendChild(n);
      }
    } else {
      editor.appendChild(row);
    }
    if (!textSpan.firstChild) textSpan.appendChild(document.createElement('br'));
    placeCaretAtEnd(textSpan);
    emitChange('format');
  }

  function wrapRangeTextSegments(
    range: Range,
    createWrapper: () => HTMLElement,
    stripSelector: string,
  ): HTMLElement | null {
    const startBlock = getTopLevelBlockForNode(range.startContainer);
    const endBlock = getTopLevelBlockForNode(range.endContainer);

    if (startBlock === endBlock) {
      const frag = range.extractContents();
      for (const n of Array.from(frag.querySelectorAll(stripSelector))) {
        unwrapElement(n as HTMLElement);
      }
      const wrapper = createWrapper();
      wrapper.appendChild(frag);
      range.insertNode(wrapper);
      return wrapper;
    }

    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    const hits: Array<{ node: Text; start: number; end: number }> = [];
    let cur = walker.nextNode() as Text | null;
    while (cur) {
      if (range.intersectsNode(cur)) {
        const len = cur.nodeValue?.length ?? 0;
        const start = cur === range.startContainer ? range.startOffset : 0;
        const end = cur === range.endContainer ? range.endOffset : len;
        if (end > start && stripZeroWidth(cur.nodeValue?.slice(start, end) || '').length > 0) {
          hits.push({ node: cur, start, end });
        }
      }
      cur = walker.nextNode() as Text | null;
    }
    let lastWrapper: HTMLElement | null = null;
    for (const hit of hits) {
      const sub = document.createRange();
      sub.setStart(hit.node, hit.start);
      sub.setEnd(hit.node, hit.end);
      const frag = sub.extractContents();
      const wrapper = createWrapper();
      wrapper.appendChild(frag);
      sub.insertNode(wrapper);
      lastWrapper = wrapper;
    }
    return lastWrapper;
  }

  function toggleInlineTag(tagName: 'code' | 'mark'): void {
    const info = ensureEditorSelection();
    if (!info) return;
    const { sel, range } = info;

    const existing = findClosestInEditor(range.commonAncestorContainer, tagName);
    if (existing) {
      const parent = existing.parentNode;
      const firstChild = existing.firstChild;
      unwrapElement(existing);
      if (firstChild && parent) {
        const newRange = document.createRange();
        newRange.setStartBefore(firstChild);
        newRange.collapse(true);
        sel.removeAllRanges();
        sel.addRange(newRange);
      }
      emitChange('format');
      return;
    }

    if (range.collapsed) {
      const el = document.createElement(tagName);
      const marker = document.createTextNode('\u200B');
      el.appendChild(marker);
      range.insertNode(el);
      const nextRange = document.createRange();
      nextRange.setStart(marker, 1);
      nextRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nextRange);
    } else {
      const wrapped = wrapRangeTextSegments(range, () => document.createElement(tagName), tagName);
      if (wrapped) {
        const nextRange = document.createRange();
        nextRange.selectNodeContents(wrapped);
        sel.removeAllRanges();
        sel.addRange(nextRange);
      }
    }
    emitChange('format');
  }

  function applyTextColor(color: NoteColor): void {
    colorBar.setAttribute('data-color', color);
    const info = ensureEditorSelection();
    if (!info) return;
    const { sel, range } = info;

    const existingSpan = findClosestInEditor(range.commonAncestorContainer, '[data-note-color]');
    if (color === 'default') {
      if (existingSpan) {
        unwrapElement(existingSpan);
      } else if (!range.collapsed) {
        const root = range.commonAncestorContainer;
        const scopeEl = root.nodeType === Node.ELEMENT_NODE ? (root as HTMLElement) : editor;
        for (const c of Array.from(scopeEl.querySelectorAll('[data-note-color]'))) {
          if (range.intersectsNode(c)) unwrapElement(c as HTMLElement);
        }
      }
      emitChange('format');
      return;
    }

    if (existingSpan && range.collapsed) {
      existingSpan.setAttribute('data-note-color', color);
      emitChange('format');
      return;
    }

    const makeSpan = () => {
      const span = document.createElement('span');
      span.setAttribute('data-note-color', color);
      return span;
    };

    if (range.collapsed) {
      const span = makeSpan();
      const marker = document.createTextNode('\u200B');
      span.appendChild(marker);
      range.insertNode(span);
      const nextRange = document.createRange();
      nextRange.setStart(marker, 1);
      nextRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nextRange);
    } else {
      const wrapped = wrapRangeTextSegments(range, makeSpan, '[data-note-color]');
      if (wrapped) {
        const nextRange = document.createRange();
        nextRange.selectNodeContents(wrapped);
        sel.removeAllRanges();
        sel.addRange(nextRange);
      }
    }
    emitChange('format');
  }

  function applyBlockFormat(tag: 'h1' | 'h2' | 'p' | 'blockquote'): void {
    const info = ensureEditorSelection();
    if (!info) return;
    const todoRow = findClosestInEditor(info.range.startContainer, '.note-todo-item');
    if (todoRow) {
      const p = convertTodoRowToParagraph(todoRow);
      placeCaretAtEnd(p);
    }
    const fresh = ensureEditorSelection();
    if (!fresh) return;
    const alreadyInBlock = tag !== 'p' && Boolean(findClosestInEditor(fresh.range.startContainer, tag));
    const targetTag = alreadyInBlock ? 'p' : tag;
    document.execCommand('formatBlock', false, targetTag);
    emitChange('format');
  }

  function applyListFormat(cmd: 'insertUnorderedList' | 'insertOrderedList'): void {
    const info = ensureEditorSelection();
    if (!info) return;
    const todoRow = findClosestInEditor(info.range.startContainer, '.note-todo-item');
    if (todoRow) {
      const p = convertTodoRowToParagraph(todoRow);
      placeCaretAtEnd(p);
    }
    document.execCommand(cmd, false);
    emitChange('format');
  }

  function insertDivider(): void {
    const info = ensureEditorSelection();
    if (!info) return;
    const { range } = info;
    const todoRow = findClosestInEditor(range.startContainer, '.note-todo-item');
    const hr = document.createElement('hr');
    const p = document.createElement('p');
    p.appendChild(document.createElement('br'));

    if (todoRow) {
      todoRow.insertAdjacentElement('afterend', p);
      todoRow.insertAdjacentElement('afterend', hr);
      placeCaretAtStart(p);
    } else {
      const block = getTopLevelBlockForNode(range.endContainer);
      if (block) {
        block.insertAdjacentElement('afterend', p);
        block.insertAdjacentElement('afterend', hr);
      } else {
        editor.appendChild(hr);
        editor.appendChild(p);
      }
      placeCaretAtStart(p);
    }
    emitChange('format');
  }

  function clearSelectionFormatting(): void {
    const info = ensureEditorSelection();
    if (!info) return;
    document.execCommand('removeFormat', false);
    const fresh = getSelectionInEditor();
    if (fresh) {
      const { range } = fresh;
      for (const selector of ['code', 'mark', '[data-note-color]']) {
        const ancestor = findClosestInEditor(range.commonAncestorContainer, selector);
        if (ancestor) unwrapElement(ancestor);
      }
      if (!range.collapsed) {
        const container = range.commonAncestorContainer;
        if (container.nodeType === Node.ELEMENT_NODE) {
          for (const el of Array.from((container as HTMLElement).querySelectorAll('code, mark, [data-note-color]'))) {
            if (range.intersectsNode(el)) unwrapElement(el as HTMLElement);
          }
        }
      }
      const block = findClosestInEditor(range.startContainer, 'h1, h2, h3, blockquote');
      if (block) {
        document.execCommand('formatBlock', false, 'p');
      }
    }
    emitChange('format');
  }

  function applyFormatCommand(fmt: string): void {
    switch (fmt) {
      case 'bold':
        ensureEditorSelection();
        document.execCommand('bold', false);
        emitChange('format');
        break;
      case 'italic':
        ensureEditorSelection();
        document.execCommand('italic', false);
        emitChange('format');
        break;
      case 'underline':
        ensureEditorSelection();
        document.execCommand('underline', false);
        emitChange('format');
        break;
      case 'strike':
        ensureEditorSelection();
        document.execCommand('strikeThrough', false);
        emitChange('format');
        break;
      case 'h1':
      case 'h2':
      case 'p':
      case 'blockquote':
      case 'quote':
        applyBlockFormat(fmt === 'quote' ? 'blockquote' : fmt);
        break;
      case 'ul':
        applyListFormat('insertUnorderedList');
        break;
      case 'ol':
        applyListFormat('insertOrderedList');
        break;
      case 'code':
        toggleInlineTag('code');
        break;
      case 'highlight':
        toggleInlineTag('mark');
        break;
      case 'hr':
        insertDivider();
        break;
      case 'clear':
        clearSelectionFormatting();
        break;
      case 'todo':
        toggleTodoAtSelection();
        break;
    }
    updateToolbarActiveStates();
  }

  function updateToolbarActiveStates(): void {
    const cur = getSelectionInEditor();
    const activeMap: Record<string, boolean> = {
      bold: false,
      italic: false,
      underline: false,
      strike: false,
      h1: false,
      h2: false,
      p: false,
      ul: false,
      ol: false,
      quote: false,
      code: false,
      highlight: false,
      todo: false,
    };

    if (cur) {
      try {
        activeMap.bold = document.queryCommandState('bold');
        activeMap.italic = document.queryCommandState('italic');
        activeMap.underline = document.queryCommandState('underline');
        activeMap.strike = document.queryCommandState('strikeThrough');
        activeMap.ul = document.queryCommandState('insertUnorderedList');
        activeMap.ol = document.queryCommandState('insertOrderedList');
      } catch {
        // ignore queryCommandState quirks
      }
      const anchor = cur.range.startContainer;
      activeMap.h1 = Boolean(findClosestInEditor(anchor, 'h1'));
      activeMap.h2 = Boolean(findClosestInEditor(anchor, 'h2'));
      activeMap.quote = Boolean(findClosestInEditor(anchor, 'blockquote'));
      activeMap.code = Boolean(findClosestInEditor(anchor, 'code'));
      activeMap.highlight = Boolean(findClosestInEditor(anchor, 'mark'));
      activeMap.todo = Boolean(findClosestInEditor(anchor, '.note-todo-item'));
      activeMap.p = !activeMap.h1 && !activeMap.h2 && !activeMap.quote && !activeMap.todo && !activeMap.ul && !activeMap.ol;
    }

    const btns = toolbar.querySelectorAll<HTMLButtonElement>('.notes-tb-btn[data-fmt]');
    for (const btn of btns) {
      const fmt = btn.dataset.fmt || '';
      if (fmt in activeMap) {
        btn.classList.toggle('active', activeMap[fmt]);
      }
    }
  }

  function maybeAutoConvertTodoShortcut(): void {
    const cur = getSelectionInEditor();
    if (!cur || !cur.range.collapsed) return;
    const { range } = cur;
    if (findClosestInEditor(range.startContainer, '.note-todo-item, code, pre')) return;

    const block = getTopLevelBlockForNode(range.startContainer);
    if (block && !['P', 'DIV'].includes(block.tagName)) return;

    const textNode = range.startContainer;
    if (textNode.nodeType !== Node.TEXT_NODE) return;
    const txt = textNode.textContent || '';
    const m = txt.match(/^(\[\s?\])\s(.*)$/);
    if (!m) return;
    if (range.startOffset < m[1].length + 1) return;
    if (block && block.firstChild !== textNode) return;

    const remainder = m[2];
    const row = createTodoItemElement(false);
    const textSpan = row.querySelector('.note-todo-text') as HTMLSpanElement;
    if (remainder) {
      textSpan.textContent = remainder;
    } else {
      textSpan.appendChild(document.createElement('br'));
    }
    if (block) {
      block.replaceWith(row);
    } else {
      textNode.parentNode?.replaceChild(row, textNode);
    }
    placeCaretAtStart(textSpan);
  }

  function closeColorPopover(): void {
    colorPop.classList.add('hidden');
    colorBtn.setAttribute('aria-expanded', 'false');
  }

  async function captureAndAppendSnapshot(): Promise<void> {
    if (capturingSnapshot) return;
    if (!opts.onCaptureChartSnapshot) {
      showAppToast('Chart snapshot is not available yet', 'warn');
      return;
    }

    capturingSnapshot = true;
    if (snapshotBtn) {
      snapshotBtn.disabled = true;
      snapshotBtn.classList.add('is-capturing');
    }

    try {
      const captured = opts.onCaptureChartSnapshot();
      if (!captured || !captured.imageDataUrl) {
        showAppToast('Chart is still loading — wait for candles before taking snapshot', 'warn');
        return;
      }

      let storedUrl = captured.imageDataUrl;
      try {
        const uploaded = await api.uploadNoteSnapshot(captured.imageDataUrl);
        if (uploaded?.url && sanitizeSnapshotUrl(uploaded.url)) {
          storedUrl = uploaded.url;
        }
      } catch {
        // Fallback to inline safe data URI when backend is unreachable
      }

      if (isRichEditorEmpty(editor)) {
        editor.innerHTML = '';
      }
      const card = createSnapshotCardElement({
        src: storedUrl,
        symbol: captured.symbol,
        timeframe: captured.timeframe,
        capturedAt: captured.capturedAt,
      });
      editor.appendChild(card);

      const trailingP = document.createElement('p');
      trailingP.appendChild(document.createElement('br'));
      editor.appendChild(trailingP);

      editor.scrollTop = editor.scrollHeight;
      if (snapshotBtn) {
        flashButtonConfirm(snapshotBtn);
      }
      showAppToast(
        `Appended ${captured.symbol}${captured.timeframe ? ` · ${captured.timeframe}` : ''} snapshot`,
        'success',
        1400,
      );
      emitChange('snapshot');
    } finally {
      capturingSnapshot = false;
      if (snapshotBtn) {
        snapshotBtn.disabled = false;
        snapshotBtn.classList.remove('is-capturing');
      }
    }
  }

  function toggleTodoCheckboxElement(box: HTMLElement): void {
    const row = box.closest<HTMLElement>('.note-todo-item');
    if (!row) return;
    const nextChecked = row.getAttribute('data-checked') !== 'true';
    row.setAttribute('data-checked', nextChecked ? 'true' : 'false');
    box.setAttribute('aria-checked', nextChecked ? 'true' : 'false');
    emitChange('todo');
  }

  // Event listeners
  const onToolbarMouseDown = (ev: MouseEvent) => {
    const target = (ev.target as HTMLElement | null)?.closest('button');
    if (target) {
      ev.preventDefault();
      saveCurrentSelection();
    }
  };

  const onToolbarClick = (ev: MouseEvent) => {
    const btn = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>('.notes-tb-btn[data-fmt]');
    if (!btn) return;
    const fmt = btn.dataset.fmt || '';
    if (!fmt) return;
    closeColorPopover();
    applyFormatCommand(fmt);
  };

  const onColorBtnClick = (ev: MouseEvent) => {
    ev.stopPropagation();
    saveCurrentSelection();
    const opening = colorPop.classList.contains('hidden');
    colorPop.classList.toggle('hidden', !opening);
    colorBtn.setAttribute('aria-expanded', String(opening));
  };

  const onColorPopClick = (ev: MouseEvent) => {
    const swatch = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>('.notes-swatch');
    if (!swatch) return;
    const color = (swatch.dataset.color || 'default') as NoteColor;
    closeColorPopover();
    applyTextColor(color);
  };

  const onSnapshotBtnClick = () => {
    closeColorPopover();
    void captureAndAppendSnapshot();
  };

  const onDocClick = (ev: MouseEvent) => {
    const target = ev.target as Node | null;
    if (target && !colorPop.classList.contains('hidden')) {
      if (!colorPop.contains(target) && !colorBtn.contains(target)) {
        closeColorPopover();
      }
    }
  };

  const onEditorMouseDown = (ev: MouseEvent) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    if (target.closest('.note-todo-check, .note-snapshot-action, .note-snapshot-img')) {
      ev.preventDefault();
    }
  };

  const onEditorClick = (ev: MouseEvent) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;

    const snapBtn = target.closest<HTMLElement>('.note-snapshot-action[data-snap-action]');
    const snapImg = target.closest<HTMLElement>('.note-snapshot-img');
    const snapCard = target.closest<HTMLElement>('.note-snapshot-card[data-snapshot="true"]');

    if (snapCard && (snapBtn || snapImg)) {
      const action = snapBtn?.dataset.snapAction || 'view';
      if (action === 'remove') {
        snapCard.remove();
        if (editor.childNodes.length === 0) {
          const p = document.createElement('p');
          p.appendChild(document.createElement('br'));
          editor.appendChild(p);
        }
        emitChange('snapshot');
        showAppToast('Snapshot removed from note', 'neutral', 1200);
        return;
      }

      const img = snapCard.querySelector<HTMLImageElement>('img.note-snapshot-img');
      if (img?.src) {
        openSnapshotLightbox({
          src: img.getAttribute('src') || img.src,
          symbol: snapCard.getAttribute('data-symbol') || 'Chart',
          timeframe: snapCard.getAttribute('data-tf') || '',
          capturedAt: Number(snapCard.getAttribute('data-captured-at')) || Date.now(),
          noteTitle: opts.getTitle?.() || '',
        });
      }
      return;
    }

    const box = target.closest<HTMLElement>('.note-todo-check');
    if (!box) {
      updateToolbarActiveStates();
      return;
    }
    toggleTodoCheckboxElement(box);
  };

  const onEditorKeyDown = (ev: KeyboardEvent) => {
    const focusedBox = (ev.target as HTMLElement | null)?.closest<HTMLElement>('.note-todo-check');
    if (focusedBox && (ev.key === ' ' || ev.key === 'Enter')) {
      ev.preventDefault();
      toggleTodoCheckboxElement(focusedBox);
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') {
      ev.preventDefault();
      opts.onSaveShortcut?.();
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === 'l') {
      ev.preventDefault();
      toggleTodoAtSelection();
      updateToolbarActiveStates();
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
      const k = ev.key.toLowerCase();
      if (k === 'b' || k === 'i' || k === 'u') {
        window.setTimeout(() => {
          emitChange('format');
          updateToolbarActiveStates();
        }, 0);
      }
    }

    const cur = getSelectionInEditor();
    if (!cur) return;
    const { range } = cur;
    const todoRow = findClosestInEditor(range.startContainer, '.note-todo-item');

    if (ev.key === 'Tab') {
      if (findClosestInEditor(range.startContainer, 'ul, ol')) {
        ev.preventDefault();
        document.execCommand(ev.shiftKey ? 'outdent' : 'indent', false);
        emitChange('input');
      }
      return;
    }

    if (todoRow && ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      const textSpan = todoRow.querySelector<HTMLElement>('.note-todo-text');
      const rawText = stripZeroWidth(textSpan?.textContent || '').trim();
      if (!rawText) {
        const p = convertTodoRowToParagraph(todoRow);
        placeCaretAtStart(p);
        emitChange('input');
        updateToolbarActiveStates();
        return;
      }

      const newRow = createTodoItemElement(false);
      const newTextSpan = newRow.querySelector('.note-todo-text') as HTMLSpanElement;

      if (textSpan) {
        const tailRange = document.createRange();
        tailRange.setStart(range.endContainer, range.endOffset);
        tailRange.setEnd(textSpan, textSpan.childNodes.length);
        const tailFrag = tailRange.extractContents();
        newTextSpan.appendChild(tailFrag);
      }
      if (!stripZeroWidth(newTextSpan.textContent || '')) {
        newTextSpan.innerHTML = '';
        newTextSpan.appendChild(document.createElement('br'));
      }
      if (textSpan && !stripZeroWidth(textSpan.textContent || '')) {
        textSpan.innerHTML = '';
        textSpan.appendChild(document.createElement('br'));
      }

      todoRow.insertAdjacentElement('afterend', newRow);
      placeCaretAtStart(newTextSpan);
      emitChange('input');
      updateToolbarActiveStates();
      return;
    }

    if (todoRow && ev.key === 'Backspace' && range.collapsed) {
      const textSpan = todoRow.querySelector<HTMLElement>('.note-todo-text');
      if (textSpan) {
        const probe = document.createRange();
        probe.setStart(textSpan, 0);
        probe.setEnd(range.startContainer, range.startOffset);
        if (stripZeroWidth(probe.toString()).length === 0) {
          ev.preventDefault();
          const p = convertTodoRowToParagraph(todoRow);
          placeCaretAtStart(p);
          emitChange('input');
          updateToolbarActiveStates();
          return;
        }
      }
    }
  };

  const onEditorInput = () => {
    maybeAutoConvertTodoShortcut();
    normalizeTodos();
    emitChange('input');
    updateToolbarActiveStates();
  };

  const onEditorPaste = (ev: ClipboardEvent) => {
    const html = ev.clipboardData?.getData('text/html');
    const plain = ev.clipboardData?.getData('text/plain') || '';
    ev.preventDefault();
    const info = ensureEditorSelection();
    if (!info) return;
    const { sel, range } = info;
    range.deleteContents();

    if (html && html.trim()) {
      const cleanHtml = sanitizeNoteHtml(html);
      const temp = document.createElement('div');
      temp.innerHTML = cleanHtml;
      const frag = document.createDocumentFragment();
      let lastNode: Node | null = null;
      while (temp.firstChild) {
        lastNode = temp.firstChild;
        frag.appendChild(lastNode);
      }
      if (frag.firstChild) {
        range.insertNode(frag);
        if (lastNode) {
          const nextRange = document.createRange();
          nextRange.setStartAfter(lastNode);
          nextRange.collapse(true);
          sel.removeAllRanges();
          sel.addRange(nextRange);
        }
      }
    } else if (plain) {
      const lines = plain.replace(/\r\n/g, '\n').split('\n');
      const frag = document.createDocumentFragment();
      let lastNode: Node | null = null;
      lines.forEach((line, idx) => {
        if (idx > 0) {
          const br = document.createElement('br');
          frag.appendChild(br);
          lastNode = br;
        }
        if (line) {
          const tn = document.createTextNode(line);
          frag.appendChild(tn);
          lastNode = tn;
        }
      });
      range.insertNode(frag);
      if (lastNode) {
        const nextRange = document.createRange();
        nextRange.setStartAfter(lastNode);
        nextRange.collapse(true);
        sel.removeAllRanges();
        sel.addRange(nextRange);
      }
    }
    normalizeTodos();
    emitChange('paste');
    updateToolbarActiveStates();
  };

  const onSelectionChange = () => {
    if (opts.isActive && !opts.isActive()) return;
    if (getSelectionInEditor()) {
      saveCurrentSelection();
      updateToolbarActiveStates();
    }
  };

  toolbar.addEventListener('mousedown', onToolbarMouseDown);
  toolbar.addEventListener('click', onToolbarClick);
  colorBtn.addEventListener('click', onColorBtnClick);
  colorPop.addEventListener('click', onColorPopClick);
  snapshotBtn?.addEventListener('click', onSnapshotBtnClick);
  document.addEventListener('click', onDocClick);
  editor.addEventListener('mousedown', onEditorMouseDown);
  editor.addEventListener('click', onEditorClick);
  editor.addEventListener('keydown', onEditorKeyDown);
  editor.addEventListener('input', onEditorInput);
  editor.addEventListener('paste', onEditorPaste);
  document.addEventListener('selectionchange', onSelectionChange);

  syncEmptyAttr();

  return {
    setHtml(rawHtml: string) {
      editor.innerHTML = sanitizeNoteHtml(rawHtml || '');
      normalizeTodos();
      syncEmptyAttr();
      updateToolbarActiveStates();
    },
    getHtml(): string {
      return sanitizeNoteHtml(editor.innerHTML);
    },
    isEmpty(): boolean {
      return isRichEditorEmpty(editor);
    },
    getTodoStats() {
      return extractTodoStats(editor);
    },
    normalizeTodos,
    updateToolbarActiveStates,
    captureAndAppendSnapshot,
    closeColorPopover,
    destroy() {
      toolbar.removeEventListener('mousedown', onToolbarMouseDown);
      toolbar.removeEventListener('click', onToolbarClick);
      colorBtn.removeEventListener('click', onColorBtnClick);
      colorPop.removeEventListener('click', onColorPopClick);
      snapshotBtn?.removeEventListener('click', onSnapshotBtnClick);
      document.removeEventListener('click', onDocClick);
      editor.removeEventListener('mousedown', onEditorMouseDown);
      editor.removeEventListener('click', onEditorClick);
      editor.removeEventListener('keydown', onEditorKeyDown);
      editor.removeEventListener('input', onEditorInput);
      editor.removeEventListener('paste', onEditorPaste);
      document.removeEventListener('selectionchange', onSelectionChange);
    },
  };
}
