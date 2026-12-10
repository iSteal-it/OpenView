import { api, type SavedNote } from './api';
import { flashButtonConfirm, showAppToast } from './buttonFeedback';
import type { ChartNoteDropPayload } from './chartNoteOverlay';
import { attachDraggablePanel } from './draggablePanel';
import {
  attachRichNoteEditor,
  extractNotePreviewText,
  extractTodoStats,
  sanitizeNoteHtml,
  type ChartSnapshotCapture,
  type RichNoteEditorHandle,
} from './noteRichEditor';

export type { ChartSnapshotCapture };

export interface NotesPanelDeps {
  getBounds: () => HTMLElement | null;
  getChartDropTarget: () => HTMLElement | null;
  getMinLeft?: () => number;
  onRequestClose?: () => void;
  onArmChartNoteDrop?: (payload: ChartNoteDropPayload) => void;
  onCancelChartNoteDrop?: () => void;
  onDropChartNoteAtClient?: (payload: ChartNoteDropPayload, clientX: number, clientY: number) => boolean;
  onNoteSaved?: (note: SavedNote) => void;
  onCaptureChartSnapshot?: () => ChartSnapshotCapture | null;
}

export interface NotesPanelHandle {
  setOpen: (open: boolean) => void;
  isOpen: () => boolean;
  getNoteContent: (noteId: string) => { title: string; contentHtml: string } | null;
  syncNoteFromChartCard: (noteId: string, title: string, contentHtml: string) => void;
  setDropArmed: (armed: boolean) => void;
  syncBounds: () => void;
  flushUnsaved: (keepalive?: boolean) => void;
  closePopovers: () => void;
}

type ResizeDir = 'w' | 'e' | 's' | 'sw' | 'se';

interface LocalNotesMirror {
  activeNoteId: string | null;
  listOpen: boolean;
  notes: SavedNote[];
  dirtyIds: string[];
  deletedIds: string[];
}

const LOCAL_NOTES_STORAGE_KEY = 'rawcharting.notes.v1';
const NOTES_POS_STORAGE_KEY = 'rawcharting.notes.toolboxPos.v1';
const NOTES_SIZE_STORAGE_KEY = 'rawcharting.notes.toolboxSize.v1';
const DEFAULT_PANEL_WIDTH = 340;
const DEFAULT_PANEL_HEIGHT = 460;
const MIN_PANEL_WIDTH = 270;
const MIN_PANEL_HEIGHT = 250;

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

function generateLocalNoteId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  }
  return `n_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function formatNoteTime(tsMs: number | undefined): string {
  if (!tsMs || !Number.isFinite(tsMs)) return '';
  const ms = tsMs < 1e12 ? tsMs * 1000 : tsMs;
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 45) return 'Just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const dt = new Date(ms);
  const now = new Date();
  if (dt.getFullYear() === now.getFullYear()) {
    return dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }
  return dt.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function loadLocalMirror(): LocalNotesMirror {
  try {
    const raw = localStorage.getItem(LOCAL_NOTES_STORAGE_KEY);
    if (!raw) {
      return { activeNoteId: null, listOpen: true, notes: [], dirtyIds: [], deletedIds: [] };
    }
    const parsed = JSON.parse(raw) as Partial<LocalNotesMirror>;
    const notes = Array.isArray(parsed.notes)
      ? parsed.notes
          .filter((n): n is SavedNote => Boolean(n && typeof n === 'object' && typeof n.id === 'string'))
          .map((n) => ({
            id: n.id,
            title: String(n.title || ''),
            content_html: sanitizeNoteHtml(String(n.content_html || '')),
            todos_total: Number(n.todos_total || 0),
            todos_done: Number(n.todos_done || 0),
            created_at: Number(n.created_at || 0),
            updated_at: Number(n.updated_at || 0),
          }))
      : [];
    notes.sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0));
    return {
      activeNoteId: typeof parsed.activeNoteId === 'string' ? parsed.activeNoteId : null,
      listOpen: parsed.listOpen !== false,
      notes,
      dirtyIds: Array.isArray(parsed.dirtyIds) ? parsed.dirtyIds.filter((x): x is string => typeof x === 'string') : [],
      deletedIds: Array.isArray(parsed.deletedIds) ? parsed.deletedIds.filter((x): x is string => typeof x === 'string') : [],
    };
  } catch {
    return { activeNoteId: null, listOpen: true, notes: [], dirtyIds: [], deletedIds: [] };
  }
}

function saveLocalMirror(mirror: LocalNotesMirror): void {
  try {
    localStorage.setItem(LOCAL_NOTES_STORAGE_KEY, JSON.stringify(mirror));
  } catch {
    // ignore storage quota errors
  }
}

export function initNotesPanel(deps: NotesPanelDeps): NotesPanelHandle {
  const ui = {
    panel: byId<HTMLElement>('notes-panel'),
    dragHeader: byId<HTMLDivElement>('notes-drag-header'),
    countBadge: byId<HTMLSpanElement>('notes-count-badge'),
    listToggleBtn: byId<HTMLButtonElement>('notes-list-toggle-btn'),
    newBtn: byId<HTMLButtonElement>('notes-new-btn'),
    collapseBtn: byId<HTMLButtonElement>('notes-collapse-btn'),
    closeBtn: byId<HTMLButtonElement>('notes-close-btn'),
    dropBanner: byId<HTMLDivElement>('notes-drop-banner'),
    dropCancelBtn: byId<HTMLButtonElement>('notes-drop-cancel-btn'),
    chartDropHint: byId<HTMLDivElement>('chart-note-drop-hint'),
    listDrawer: byId<HTMLDivElement>('notes-list-drawer'),
    searchInput: byId<HTMLInputElement>('notes-search-input'),
    list: byId<HTMLDivElement>('notes-list'),
    titleInput: byId<HTMLInputElement>('notes-title-input'),
    statusText: byId<HTMLSpanElement>('notes-status-text'),
    todoSummary: byId<HTMLSpanElement>('notes-todo-summary'),
    dropBtn: byId<HTMLButtonElement>('notes-drop-btn'),
    saveBtn: byId<HTMLButtonElement>('notes-save-btn'),
    deleteBtn: byId<HTMLButtonElement>('notes-delete-btn'),
    deleteConfirm: byId<HTMLDivElement>('notes-delete-confirm'),
    deleteConfirmText: byId<HTMLSpanElement>('notes-delete-confirm-text'),
    deleteConfirmYes: byId<HTMLButtonElement>('notes-delete-confirm-yes'),
    deleteConfirmNo: byId<HTMLButtonElement>('notes-delete-confirm-no'),
    toolbar: byId<HTMLDivElement>('notes-toolbar'),
    colorBtn: byId<HTMLButtonElement>('notes-color-btn'),
    colorBar: byId<HTMLSpanElement>('notes-color-bar'),
    colorPop: byId<HTMLDivElement>('notes-color-pop'),
    todoBtn: byId<HTMLButtonElement>('notes-todo-btn'),
    snapshotBtn: byId<HTMLButtonElement>('notes-snapshot-btn'),
    editor: byId<HTMLDivElement>('notes-editor'),
  };

  const mirror = loadLocalMirror();
  let notes: SavedNote[] = mirror.notes;
  let activeNoteId: string | null = mirror.activeNoteId;
  let listOpen = mirror.listOpen;
  let dirtyIds = new Set<string>(mirror.dirtyIds);
  let deletedIds = new Set<string>(mirror.deletedIds);
  let searchQuery = '';
  let isDirty = false;
  let pendingDeleteId: string | null = null;
  let isPanelOpen = !ui.panel.classList.contains('hidden');
  let isCollapsed = false;
  let dropArmed = false;
  let armedPreviewPayload: ChartNoteDropPayload | null = null;
  let dragGhostEl: HTMLDivElement | null = null;
  let activeChartDragCleanup: (() => void) | null = null;
  let suppressClickUntil = 0;
  let hydrating = false;

  const GHOST_OFFSET_X = 20;
  const GHOST_OFFSET_Y = 14;

  // ---------------- Floating Toolbox Drag & Multi-Direction Resize ----------------
  const draggable = attachDraggablePanel({
    element: ui.panel,
    handle: ui.dragHeader,
    resetHandle: ui.dragHeader,
    getBounds: deps.getBounds,
    getMinLeft: deps.getMinLeft,
    allowSurfaceDrag: false,
    storageKey: NOTES_POS_STORAGE_KEY,
    edgePadding: 8,
  });

  function getMaxToolboxBounds(): { maxW: number; maxH: number } {
    const bounds = deps.getBounds();
    const bw = bounds?.clientWidth || window.innerWidth;
    const bh = bounds?.clientHeight || window.innerHeight;
    return {
      maxW: Math.max(MIN_PANEL_WIDTH, bw - 20),
      maxH: Math.max(MIN_PANEL_HEIGHT, bh - 20),
    };
  }

  function applyToolboxSize(width: number, height: number): { width: number; height: number } {
    const { maxW, maxH } = getMaxToolboxBounds();
    const w = Math.round(Math.max(MIN_PANEL_WIDTH, Math.min(maxW, width)));
    const h = Math.round(Math.max(MIN_PANEL_HEIGHT, Math.min(maxH, height)));
    ui.panel.style.width = `${w}px`;
    ui.panel.style.height = `${h}px`;
    return { width: w, height: h };
  }

  function saveToolboxSize(width: number, height: number): void {
    try {
      localStorage.setItem(NOTES_SIZE_STORAGE_KEY, JSON.stringify({ width, height }));
    } catch {
      // ignore storage errors
    }
  }

  try {
    const rawSize = localStorage.getItem(NOTES_SIZE_STORAGE_KEY);
    if (rawSize) {
      const parsed = JSON.parse(rawSize) as { width?: number; height?: number };
      if (typeof parsed?.width === 'number' && typeof parsed?.height === 'number') {
        applyToolboxSize(parsed.width, parsed.height);
      }
    }
  } catch {
    // ignore storage errors
  }

  function setToolboxCollapsed(collapsed: boolean): void {
    isCollapsed = collapsed;
    ui.panel.classList.toggle('is-collapsed', collapsed);
    ui.collapseBtn.textContent = collapsed ? '+' : '−';
    ui.collapseBtn.setAttribute('aria-expanded', String(!collapsed));
    ui.collapseBtn.title = collapsed ? 'Expand Notes Toolbox' : 'Collapse Notes Toolbox';
    draggable.syncPosition();
  }

  ui.collapseBtn.addEventListener('click', () => {
    setToolboxCollapsed(!isCollapsed);
  });

  const resizeHandles = ui.panel.querySelectorAll<HTMLElement>('.notes-resize-handle[data-resize]');
  for (const handle of resizeHandles) {
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || isCollapsed) return;
      ev.preventDefault();
      ev.stopPropagation();

      const activePointerId = ev.pointerId;
      const dir = (handle.dataset.resize || 'se') as ResizeDir;
      const boundsEl = deps.getBounds();
      const boundsRect = boundsEl?.getBoundingClientRect();
      const panelRect = ui.panel.getBoundingClientRect();

      const startX = ev.clientX;
      const startY = ev.clientY;
      const startW = panelRect.width || DEFAULT_PANEL_WIDTH;
      const startH = panelRect.height || DEFAULT_PANEL_HEIGHT;
      const startLeft = boundsRect ? panelRect.left - boundsRect.left : 0;
      const startTop = boundsRect ? panelRect.top - boundsRect.top : 0;
      const rightEdge = startLeft + startW;
      const minLeft = Math.max(8, deps.getMinLeft?.() ?? 8);
      const hasCustomPos = draggable.isMoved();

      draggable.setSyncSuspended(true);
      document.body.classList.add('notes-resizing-toolbox');
      try {
        handle.setPointerCapture(activePointerId);
      } catch {
        // ignore pointer capture failures
      }

      const onMove = (moveEv: PointerEvent) => {
        if (moveEv.pointerId !== activePointerId) return;
        const dx = moveEv.clientX - startX;
        const dy = moveEv.clientY - startY;
        const { maxW, maxH } = getMaxToolboxBounds();

        let nextW = startW;
        let nextH = startH;

        if (dir === 'e' || dir === 'se') {
          const availW = boundsRect ? Math.max(MIN_PANEL_WIDTH, boundsRect.width - startLeft - 8) : maxW;
          nextW = Math.round(Math.max(MIN_PANEL_WIDTH, Math.min(availW, startW + dx)));
        } else if (dir === 'w' || dir === 'sw') {
          const maxLeftW = Math.max(MIN_PANEL_WIDTH, rightEdge - minLeft);
          nextW = Math.round(Math.max(MIN_PANEL_WIDTH, Math.min(maxLeftW, startW - dx)));
        }

        if (dir === 's' || dir === 'se' || dir === 'sw') {
          const availH = boundsRect ? Math.max(MIN_PANEL_HEIGHT, boundsRect.height - startTop - 8) : maxH;
          nextH = Math.round(Math.max(MIN_PANEL_HEIGHT, Math.min(availH, startH + dy)));
        }

        ui.panel.style.width = `${nextW}px`;
        ui.panel.style.height = `${nextH}px`;

        if ((dir === 'w' || dir === 'sw') && hasCustomPos && boundsRect) {
          draggable.setPosition(Math.round(rightEdge - nextW), Math.round(startTop), { persist: false });
        }
      };

      const finishResize = (endEv: PointerEvent) => {
        if (endEv.pointerId !== activePointerId) return;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finishResize);
        window.removeEventListener('pointercancel', finishResize);
        try {
          if (handle.hasPointerCapture(activePointerId)) {
            handle.releasePointerCapture(activePointerId);
          }
        } catch {
          // ignore capture release errors
        }
        document.body.classList.remove('notes-resizing-toolbox');

        const finalRect = ui.panel.getBoundingClientRect();
        const saved = applyToolboxSize(finalRect.width, finalRect.height);
        saveToolboxSize(saved.width, saved.height);
        draggable.setSyncSuspended(false);
        if (hasCustomPos && boundsRect && (dir === 'w' || dir === 'sw')) {
          draggable.setPosition(
            Math.round(finalRect.left - boundsRect.left),
            Math.round(finalRect.top - boundsRect.top),
            { persist: true },
          );
        } else {
          draggable.syncPosition();
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', finishResize);
      window.addEventListener('pointercancel', finishResize);
    });

    handle.addEventListener('dblclick', (ev) => {
      ev.stopPropagation();
      const reset = applyToolboxSize(DEFAULT_PANEL_WIDTH, DEFAULT_PANEL_HEIGHT);
      try {
        localStorage.removeItem(NOTES_SIZE_STORAGE_KEY);
      } catch {
        // ignore storage errors
      }
      saveToolboxSize(reset.width, reset.height);
      draggable.syncPosition();
    });
  }

  // ---------------- Mirror & Status Helpers ----------------
  function persistMirror(): void {
    saveLocalMirror({
      activeNoteId,
      listOpen,
      notes,
      dirtyIds: Array.from(dirtyIds),
      deletedIds: Array.from(deletedIds),
    });
  }

  function hasActiveContent(): boolean {
    if (ui.titleInput.value.trim().length > 0) return true;
    return !richEditor.isEmpty();
  }

  function syncTodoAndStatusUI(): void {
    const stats = richEditor.getTodoStats();
    if (stats.total > 0) {
      ui.todoSummary.textContent = `✓ ${stats.done}/${stats.total}`;
      ui.todoSummary.classList.remove('hidden');
      ui.todoSummary.classList.toggle('all-done', stats.done === stats.total);
    } else {
      ui.todoSummary.classList.add('hidden');
      ui.todoSummary.textContent = '';
    }

    const activeNote = activeNoteId ? notes.find((n) => n.id === activeNoteId) : undefined;
    if (isDirty) {
      ui.statusText.textContent = 'Unsaved changes';
      ui.statusText.classList.add('is-dirty');
    } else if (activeNote) {
      const rel = formatNoteTime(activeNote.updated_at);
      ui.statusText.textContent = rel ? `Saved · ${rel}` : 'Saved';
      ui.statusText.classList.remove('is-dirty');
    } else {
      ui.statusText.textContent = 'New note';
      ui.statusText.classList.remove('is-dirty');
    }

    ui.saveBtn.classList.toggle('is-dirty', isDirty);
    ui.deleteBtn.disabled = !activeNoteId && !hasActiveContent();
    ui.dropBtn.disabled = !activeNoteId && !hasActiveContent();
  }

  function syncListDrawerUI(): void {
    ui.listDrawer.classList.toggle('collapsed', !listOpen);
    ui.listToggleBtn.setAttribute('aria-expanded', String(listOpen));
    ui.listToggleBtn.textContent = listOpen ? 'List ▾' : 'List ▸';
  }

  function renderNotesList(): void {
    ui.countBadge.textContent = String(notes.length);
    const q = searchQuery.trim().toLowerCase();
    const filtered = q
      ? notes.filter((n) => {
          const title = (n.title || '').toLowerCase();
          const preview = extractNotePreviewText(n.content_html).toLowerCase();
          return title.includes(q) || preview.includes(q);
        })
      : notes;

    ui.list.innerHTML = '';
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'notes-list-empty';
      empty.textContent = notes.length === 0
        ? 'No saved notes yet. Write below and click Save.'
        : 'No notes match your filter.';
      ui.list.appendChild(empty);
      return;
    }

    for (const note of filtered) {
      const row = document.createElement('div');
      row.className = 'notes-list-item';
      row.setAttribute('role', 'option');
      const isActive = note.id === activeNoteId;
      row.classList.toggle('active', isActive);
      row.setAttribute('aria-selected', String(isActive));

      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'notes-item-main';

      const topLine = document.createElement('div');
      topLine.className = 'notes-item-top';

      const titleSpan = document.createElement('span');
      titleSpan.className = 'notes-item-title';
      const displayTitle = note.title.trim() || 'Untitled Note';
      titleSpan.textContent = displayTitle;
      if (!note.title.trim()) titleSpan.classList.add('untitled');

      const metaRight = document.createElement('span');
      metaRight.className = 'notes-item-meta';
      const total = Number(note.todos_total || 0);
      const done = Number(note.todos_done || 0);
      if (total > 0) {
        const todoBadge = document.createElement('span');
        todoBadge.className = 'notes-item-todo';
        if (done === total) todoBadge.classList.add('all-done');
        todoBadge.textContent = `${done}/${total}`;
        metaRight.appendChild(todoBadge);
      }
      const timeSpan = document.createElement('span');
      timeSpan.className = 'notes-item-time';
      timeSpan.textContent = formatNoteTime(note.updated_at);
      metaRight.appendChild(timeSpan);

      topLine.appendChild(titleSpan);
      topLine.appendChild(metaRight);
      mainBtn.appendChild(topLine);

      const preview = extractNotePreviewText(note.content_html);
      if (preview) {
        const subLine = document.createElement('div');
        subLine.className = 'notes-item-preview';
        subLine.textContent = preview;
        mainBtn.appendChild(subLine);
      }

      mainBtn.addEventListener('click', () => {
        if (performance.now() < suppressClickUntil) return;
        void selectNote(note.id);
      });

      attachNotePointerDrag(row, {
        shouldIgnoreStart: (ev) => Boolean((ev.target as HTMLElement | null)?.closest('.notes-item-pin, .notes-item-del')),
        getPayload: () => {
          if (note.id === activeNoteId) {
            return {
              noteId: note.id,
              title: ui.titleInput.value.trim(),
              contentHtml: richEditor.getHtml(),
            };
          }
          const latest = notes.find((n) => n.id === note.id) || note;
          return {
            noteId: latest.id,
            title: latest.title,
            contentHtml: sanitizeNoteHtml(latest.content_html),
          };
        },
        commitDrop: (payload, dropX, dropY) => {
          deps.onDropChartNoteAtClient?.(payload, dropX, dropY);
          if (note.id === activeNoteId && isDirty && hasActiveContent()) {
            void saveActiveNote({ explicit: false });
          }
        },
      });

      const actionsWrap = document.createElement('div');
      actionsWrap.className = 'notes-item-actions';

      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'notes-item-pin';
      pinBtn.title = `Drop "${displayTitle}" onto chart`;
      pinBtn.setAttribute('aria-label', `Drop ${displayTitle} onto chart`);
      pinBtn.innerHTML =
        '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';
      pinBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void armDropForSavedNote(note);
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'notes-item-del';
      delBtn.title = `Delete "${displayTitle}"`;
      delBtn.setAttribute('aria-label', `Delete ${displayTitle}`);
      delBtn.textContent = '×';
      delBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        requestDeleteNote(note.id);
      });

      actionsWrap.appendChild(pinBtn);
      actionsWrap.appendChild(delBtn);

      row.appendChild(mainBtn);
      row.appendChild(actionsWrap);
      ui.list.appendChild(row);
    }
  }

  function hideDeleteConfirm(): void {
    pendingDeleteId = null;
    ui.deleteConfirm.classList.add('hidden');
  }

  function loadNoteIntoEditor(note: SavedNote | null): void {
    hideDeleteConfirm();
    if (!note) {
      activeNoteId = null;
      ui.titleInput.value = '';
      richEditor.setHtml('');
      isDirty = false;
      syncTodoAndStatusUI();
      renderNotesList();
      return;
    }
    activeNoteId = note.id;
    ui.titleInput.value = note.title || '';
    richEditor.setHtml(note.content_html || '');
    isDirty = false;
    syncTodoAndStatusUI();
    renderNotesList();
  }

  // ---------------- Save / Delete / CRUD ----------------
  async function persistNotePayload(
    noteData: { id?: string; title: string; content_html: string; todos_total: number; todos_done: number },
    keepalive = false,
  ): Promise<SavedNote> {
    const now = Date.now();
    const localId = noteData.id || generateLocalNoteId();
    const existingIdx = notes.findIndex((n) => n.id === localId);
    const localSaved: SavedNote = {
      id: localId,
      title: noteData.title,
      content_html: noteData.content_html,
      todos_total: noteData.todos_total,
      todos_done: noteData.todos_done,
      created_at: existingIdx >= 0 ? notes[existingIdx].created_at || now : now,
      updated_at: now,
    };

    try {
      const serverNote = await api.saveNote(
        {
          id: localId,
          title: noteData.title,
          content_html: noteData.content_html,
          todos_total: noteData.todos_total,
          todos_done: noteData.todos_done,
        },
        keepalive,
      );
      dirtyIds.delete(serverNote.id);
      deletedIds.delete(serverNote.id);
      return serverNote;
    } catch {
      dirtyIds.add(localId);
      deletedIds.delete(localId);
      return localSaved;
    }
  }

  async function saveActiveNote(opts: { explicit?: boolean; keepalive?: boolean } = {}): Promise<boolean> {
    const explicit = Boolean(opts.explicit);
    const keepalive = Boolean(opts.keepalive);

    if (!hasActiveContent() && !activeNoteId) {
      if (explicit) {
        showAppToast('Add a title or note text before saving', 'warn');
        ui.titleInput.focus();
      }
      return false;
    }
    if (!hasActiveContent() && explicit) {
      showAppToast('Add a title or note text before saving', 'warn');
      ui.titleInput.focus();
      return false;
    }

    const cleanHtml = richEditor.getHtml();
    const title = ui.titleInput.value.trim();
    const stats = richEditor.getTodoStats();
    const prevId = activeNoteId;

    const saved = await persistNotePayload(
      {
        id: prevId || undefined,
        title,
        content_html: cleanHtml,
        todos_total: stats.total,
        todos_done: stats.done,
      },
      keepalive,
    );

    const idx = notes.findIndex((n) => n.id === saved.id);
    if (idx >= 0) {
      notes[idx] = saved;
    } else {
      notes.unshift(saved);
    }
    notes.sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0));

    if (activeNoteId === prevId) {
      activeNoteId = saved.id;
      isDirty = false;
    }
    persistMirror();
    renderNotesList();
    syncTodoAndStatusUI();
    deps.onNoteSaved?.(saved);

    if (explicit) {
      flashButtonConfirm(ui.saveBtn);
      showAppToast('Note saved', 'success', 1300);
    }
    return true;
  }

  async function buildActiveDropPayload(): Promise<ChartNoteDropPayload | null> {
    if (!hasActiveContent()) {
      showAppToast('Write a title or note before dropping on chart', 'warn');
      ui.titleInput.focus();
      return null;
    }
    if (isDirty) {
      await saveActiveNote({ explicit: false });
    }
    return {
      noteId: activeNoteId || '',
      title: ui.titleInput.value.trim(),
      contentHtml: richEditor.getHtml(),
    };
  }

  const chartDropTarget = deps.getChartDropTarget();

  function isPointInsideRect(x: number, y: number, r: DOMRect): boolean {
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  }

  function isPointOverChart(clientX: number, clientY: number): boolean {
    if (!chartDropTarget) return false;
    const chartRect = chartDropTarget.getBoundingClientRect();
    if (chartRect.width <= 0 || chartRect.height <= 0) return false;
    if (!isPointInsideRect(clientX, clientY, chartRect)) return false;
    if (!ui.panel.classList.contains('hidden')) {
      const panelRect = ui.panel.getBoundingClientRect();
      if (isPointInsideRect(clientX, clientY, panelRect)) return false;
    }
    const topEl = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
    if (topEl && topEl.closest('.notes-panel, .floating-toolbox')) return false;
    return true;
  }

  function renderDragGhost(
    payload: ChartNoteDropPayload,
    clientX: number,
    clientY: number,
    mode: 'drag' | 'armed',
    overChart: boolean,
  ): void {
    if (!dragGhostEl) {
      dragGhostEl = document.createElement('div');
      dragGhostEl.className = 'notes-drag-ghost';
      dragGhostEl.setAttribute('aria-hidden', 'true');
      document.body.appendChild(dragGhostEl);
    }

    const pKey = `${payload.noteId}|${payload.title}|${payload.contentHtml.length}|${mode}`;
    if (dragGhostEl.dataset.payloadKey !== pKey) {
      dragGhostEl.dataset.payloadKey = pKey;
      dragGhostEl.innerHTML = '';

      const head = document.createElement('div');
      head.className = 'notes-drag-ghost-head';
      const accent = document.createElement('span');
      accent.className = 'notes-drag-ghost-accent';
      const titleEl = document.createElement('span');
      titleEl.className = 'notes-drag-ghost-title';
      titleEl.textContent = payload.title || 'Note';
      head.appendChild(accent);
      head.appendChild(titleEl);
      dragGhostEl.appendChild(head);

      const previewWrap = document.createElement('div');
      previewWrap.className = 'notes-drag-ghost-lines';
      const preview = extractNotePreviewText(payload.contentHtml);
      const hasSnap = payload.contentHtml.includes('data-snapshot="true"');
      if (hasSnap) {
        const snapEl = document.createElement('div');
        snapEl.className = 'notes-drag-ghost-line';
        snapEl.textContent = '📷 Includes chart snapshot image';
        previewWrap.appendChild(snapEl);
      }
      if (preview && (!hasSnap || !preview.startsWith('[Snapshot'))) {
        const lineEl = document.createElement('div');
        lineEl.className = 'notes-drag-ghost-line';
        lineEl.textContent = preview;
        previewWrap.appendChild(lineEl);
      } else if (!hasSnap) {
        const empty = document.createElement('div');
        empty.className = 'notes-drag-ghost-line muted';
        empty.textContent = 'Editable chart note card';
        previewWrap.appendChild(empty);
      }
      dragGhostEl.appendChild(previewWrap);

      const statusEl = document.createElement('div');
      statusEl.className = 'notes-drag-ghost-status';
      dragGhostEl.appendChild(statusEl);
    }

    const statusNode = dragGhostEl.querySelector<HTMLElement>('.notes-drag-ghost-status');
    if (statusNode) {
      statusNode.textContent =
        mode === 'armed'
          ? 'Click to place note card here'
          : overChart
            ? 'Release to drop on chart'
            : 'Drag onto chart';
    }

    dragGhostEl.classList.toggle('is-over-chart', overChart);
    dragGhostEl.classList.toggle('is-armed', mode === 'armed');
    const ox = mode === 'armed' ? 0 : GHOST_OFFSET_X;
    const oy = mode === 'armed' ? 0 : GHOST_OFFSET_Y;
    dragGhostEl.style.transform = `translate3d(${Math.round(clientX - ox)}px, ${Math.round(clientY - oy)}px, 0)`;
  }

  function hideDragGhost(): void {
    if (dragGhostEl) {
      dragGhostEl.remove();
      dragGhostEl = null;
    }
    ui.chartDropHint.classList.add('hidden');
  }

  const onArmedPointerMove = (ev: PointerEvent) => {
    if (!dropArmed || !armedPreviewPayload) return;
    const over = isPointOverChart(ev.clientX, ev.clientY);
    if (over) {
      renderDragGhost(armedPreviewPayload, ev.clientX, ev.clientY, 'armed', true);
    } else if (dragGhostEl) {
      dragGhostEl.remove();
      dragGhostEl = null;
    }
  };

  function setDropArmedUI(armed: boolean, previewPayload?: ChartNoteDropPayload | null): void {
    dropArmed = armed;
    armedPreviewPayload = armed ? (previewPayload ?? armedPreviewPayload) : null;
    ui.dropBanner.classList.toggle('hidden', !armed);
    ui.dropBtn.classList.toggle('is-armed', armed);
    if (armed) {
      window.addEventListener('pointermove', onArmedPointerMove, { passive: true });
    } else {
      window.removeEventListener('pointermove', onArmedPointerMove);
      if (!activeChartDragCleanup) hideDragGhost();
    }
  }

  function attachNotePointerDrag(
    sourceEl: HTMLElement,
    options: {
      getPayload: () => ChartNoteDropPayload | null;
      shouldIgnoreStart?: (ev: PointerEvent) => boolean;
      commitDrop: (payload: ChartNoteDropPayload, dropX: number, dropY: number) => void;
    },
  ): void {
    sourceEl.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || options.shouldIgnoreStart?.(ev)) return;

      const pointerId = ev.pointerId;
      const startX = ev.clientX;
      const startY = ev.clientY;
      let started = false;
      let payload: ChartNoteDropPayload | null = null;

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('blur', onCancel);
        window.removeEventListener('keydown', onKeyDown, true);
        if (activeChartDragCleanup === cleanup) {
          activeChartDragCleanup = null;
        }
        if (started) {
          suppressClickUntil = performance.now() + 280;
          document.body.classList.remove('notes-dragging-to-chart');
          hideDragGhost();
        }
      };

      const onMove = (moveEv: PointerEvent) => {
        if (moveEv.pointerId !== pointerId) return;
        if (!started) {
          if (Math.hypot(moveEv.clientX - startX, moveEv.clientY - startY) < 6) return;
          payload = options.getPayload();
          if (!payload) {
            cleanup();
            return;
          }
          started = true;
          if (dropArmed) {
            setDropArmedUI(false);
            deps.onCancelChartNoteDrop?.();
          }
          window.getSelection()?.removeAllRanges();
          document.body.classList.add('notes-dragging-to-chart');
          activeChartDragCleanup = cleanup;
        }
        if (!payload) return;
        const over = isPointOverChart(moveEv.clientX, moveEv.clientY);
        renderDragGhost(payload, moveEv.clientX, moveEv.clientY, 'drag', over);
        ui.chartDropHint.classList.toggle('hidden', !over);
      };

      const onUp = (upEv: PointerEvent) => {
        if (upEv.pointerId !== pointerId) return;
        const shouldCommit = started && payload && isPointOverChart(upEv.clientX, upEv.clientY);
        const dropPayload = payload;
        const dropX = Math.round(upEv.clientX - GHOST_OFFSET_X);
        const dropY = Math.round(upEv.clientY - GHOST_OFFSET_Y);
        cleanup();
        if (shouldCommit && dropPayload) {
          options.commitDrop(dropPayload, dropX, dropY);
        }
      };

      const onCancel = () => {
        cleanup();
      };

      const onKeyDown = (keyEv: KeyboardEvent) => {
        if (keyEv.key === 'Escape' && started) {
          keyEv.preventDefault();
          keyEv.stopPropagation();
          cleanup();
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('blur', onCancel);
      window.addEventListener('keydown', onKeyDown, true);
    });
  }

  async function armDropForActiveNote(): Promise<void> {
    if (dropArmed) {
      setDropArmedUI(false);
      deps.onCancelChartNoteDrop?.();
      return;
    }
    const payload = await buildActiveDropPayload();
    if (!payload) return;
    setDropArmedUI(true, payload);
    deps.onArmChartNoteDrop?.(payload);
  }

  async function armDropForSavedNote(note: SavedNote): Promise<void> {
    if (note.id === activeNoteId && isDirty) {
      await saveActiveNote({ explicit: false });
    }
    const latest = notes.find((n) => n.id === note.id) || note;
    const payload: ChartNoteDropPayload = {
      noteId: latest.id,
      title: latest.title,
      contentHtml: sanitizeNoteHtml(latest.content_html),
    };
    setDropArmedUI(true, payload);
    deps.onArmChartNoteDrop?.(payload);
  }

  async function selectNote(noteId: string): Promise<void> {
    if (noteId === activeNoteId) return;
    if (isDirty && hasActiveContent()) {
      await saveActiveNote({ explicit: false });
    }
    const target = notes.find((n) => n.id === noteId) || null;
    loadNoteIntoEditor(target);
    persistMirror();
  }

  async function startNewNote(): Promise<void> {
    if (isDirty && hasActiveContent()) {
      await saveActiveNote({ explicit: false });
    }
    loadNoteIntoEditor(null);
    persistMirror();
    ui.titleInput.focus();
  }

  function requestDeleteNote(noteId?: string): void {
    const targetId = noteId ?? activeNoteId;
    if (!targetId) {
      // Unsaved draft
      if (!hasActiveContent()) {
        loadNoteIntoEditor(null);
        return;
      }
      pendingDeleteId = '__draft__';
      ui.deleteConfirmText.textContent = 'Discard this unsaved note?';
      ui.deleteConfirm.classList.remove('hidden');
      return;
    }

    const note = notes.find((n) => n.id === targetId);
    if (!note) return;

    const isNoteEmpty = !note.title.trim() && !extractNotePreviewText(note.content_html) && Number(note.todos_total || 0) === 0;
    if (isNoteEmpty) {
      void executeDeleteNote(targetId);
      return;
    }

    pendingDeleteId = targetId;
    const label = note.title.trim() || 'Untitled Note';
    const shortLabel = label.length > 26 ? `${label.slice(0, 26)}…` : label;
    ui.deleteConfirmText.textContent = `Delete "${shortLabel}"?`;
    ui.deleteConfirm.classList.remove('hidden');
  }

  async function executeDeleteNote(targetId: string): Promise<void> {
    hideDeleteConfirm();
    if (targetId === '__draft__') {
      loadNoteIntoEditor(null);
      showAppToast('Draft discarded', 'neutral', 1300);
      return;
    }

    notes = notes.filter((n) => n.id !== targetId);
    dirtyIds.delete(targetId);

    try {
      await api.deleteNote(targetId);
      deletedIds.delete(targetId);
    } catch (err: any) {
      if (err?.status !== 404) {
        deletedIds.add(targetId);
      } else {
        deletedIds.delete(targetId);
      }
    }

    if (activeNoteId === targetId) {
      const next = notes[0] || null;
      loadNoteIntoEditor(next);
    } else {
      renderNotesList();
    }
    persistMirror();
    showAppToast('Note deleted', 'neutral', 1300);
  }

  function markDirty(): void {
    if (hydrating) return;
    isDirty = true;
    hideDeleteConfirm();
    syncTodoAndStatusUI();
  }

  const richEditor: RichNoteEditorHandle = attachRichNoteEditor({
    editor: ui.editor,
    toolbar: ui.toolbar,
    colorBtn: ui.colorBtn,
    colorBar: ui.colorBar,
    colorPop: ui.colorPop,
    snapshotBtn: ui.snapshotBtn,
    getTitle: () => ui.titleInput.value.trim(),
    isActive: () => isPanelOpen,
    onCaptureChartSnapshot: deps.onCaptureChartSnapshot,
    onSaveShortcut: () => {
      void saveActiveNote({ explicit: true });
    },
    onContentChanged: (reason) => {
      markDirty();
      if ((reason === 'snapshot' || reason === 'todo') && (activeNoteId || hasActiveContent())) {
        void saveActiveNote({ explicit: false });
      }
    },
  });

  // ---------------- Event Wiring ----------------
  ui.listToggleBtn.addEventListener('click', () => {
    listOpen = !listOpen;
    syncListDrawerUI();
    persistMirror();
  });

  ui.newBtn.addEventListener('click', () => {
    void startNewNote();
  });

  ui.closeBtn.addEventListener('click', () => {
    deps.onRequestClose?.();
  });

  ui.searchInput.addEventListener('input', () => {
    searchQuery = ui.searchInput.value;
    renderNotesList();
  });

  ui.titleInput.addEventListener('input', () => {
    markDirty();
  });

  ui.titleInput.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') {
      ev.preventDefault();
      void saveActiveNote({ explicit: true });
      return;
    }
    if (ev.key === 'Enter') {
      ev.preventDefault();
      ui.editor.focus();
    }
  });

  ui.saveBtn.addEventListener('click', () => {
    void saveActiveNote({ explicit: true });
  });

  ui.deleteBtn.addEventListener('click', () => {
    requestDeleteNote();
  });

  ui.deleteConfirmYes.addEventListener('click', () => {
    if (pendingDeleteId) {
      void executeDeleteNote(pendingDeleteId);
    }
  });

  ui.deleteConfirmNo.addEventListener('click', () => {
    hideDeleteConfirm();
  });

  ui.dropBtn.addEventListener('click', () => {
    if (performance.now() < suppressClickUntil) return;
    void armDropForActiveNote();
  });

  ui.dropCancelBtn.addEventListener('click', () => {
    setDropArmedUI(false);
    deps.onCancelChartNoteDrop?.();
  });

  attachNotePointerDrag(ui.dropBtn, {
    getPayload: () => {
      if (!hasActiveContent()) {
        showAppToast('Write a title or note before dragging onto chart', 'warn');
        return null;
      }
      return {
        noteId: activeNoteId || '',
        title: ui.titleInput.value.trim(),
        contentHtml: richEditor.getHtml(),
      };
    },
    commitDrop: (payload, dropX, dropY) => {
      if (isDirty && hasActiveContent()) {
        if (activeNoteId) {
          deps.onDropChartNoteAtClient?.(payload, dropX, dropY);
          void saveActiveNote({ explicit: false });
        } else {
          void saveActiveNote({ explicit: false }).then(() => {
            const updatedPayload: ChartNoteDropPayload = activeNoteId
              ? {
                  noteId: activeNoteId,
                  title: ui.titleInput.value.trim(),
                  contentHtml: richEditor.getHtml(),
                }
              : payload;
            deps.onDropChartNoteAtClient?.(updatedPayload, dropX, dropY);
          });
        }
      } else {
        deps.onDropChartNoteAtClient?.(payload, dropX, dropY);
      }
    },
  });

  ui.panel.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') {
      ev.preventDefault();
      void saveActiveNote({ explicit: true });
    }
  });

  // ---------------- Backend Hydration & Sync ----------------
  async function syncFromServer(): Promise<void> {
    try {
      // Push any offline/pre-restart local changes first if backend is now reachable
      for (const delId of Array.from(deletedIds)) {
        try {
          await api.deleteNote(delId);
          deletedIds.delete(delId);
        } catch (err: any) {
          if (err?.status === 404) {
            deletedIds.delete(delId);
          }
        }
      }
      for (const dirtyId of Array.from(dirtyIds)) {
        const localNote = notes.find((n) => n.id === dirtyId);
        if (!localNote) {
          dirtyIds.delete(dirtyId);
          continue;
        }
        try {
          const synced = await api.saveNote({
            id: localNote.id,
            title: localNote.title,
            content_html: localNote.content_html,
            todos_total: localNote.todos_total,
            todos_done: localNote.todos_done,
          });
          const idx = notes.findIndex((n) => n.id === synced.id);
          if (idx >= 0) notes[idx] = synced;
          dirtyIds.delete(dirtyId);
        } catch {
          // keep dirty for next sync
        }
      }

      const res = await api.getNotes();
      const serverNotes = (res.notes || []).map((n) => ({
        ...n,
        content_html: sanitizeNoteHtml(n.content_html || ''),
      }));
      serverNotes.sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0));

      // Preserve any still-unsynced local notes
      const mergedMap = new Map<string, SavedNote>();
      for (const sn of serverNotes) {
        if (!deletedIds.has(sn.id)) mergedMap.set(sn.id, sn);
      }
      for (const did of dirtyIds) {
        const local = notes.find((n) => n.id === did);
        if (local) mergedMap.set(local.id, local);
      }

      notes = Array.from(mergedMap.values()).sort(
        (a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0),
      );
      persistMirror();

      if (!isDirty) {
        const current = activeNoteId ? notes.find((n) => n.id === activeNoteId) : notes[0] || null;
        hydrating = true;
        loadNoteIntoEditor(current || null);
        hydrating = false;
      } else {
        renderNotesList();
      }
    } catch {
      // Backend unavailable or older instance without /api/storage/notes — local mirror stays active
    }
  }

  // Initial render from local mirror
  syncListDrawerUI();
  const initialNote = activeNoteId
    ? notes.find((n) => n.id === activeNoteId) || notes[0] || null
    : notes[0] || null;
  hydrating = true;
  loadNoteIntoEditor(initialNote);
  hydrating = false;
  void syncFromServer();

  function setOpenState(open: boolean): void {
    isPanelOpen = open;
    ui.panel.classList.toggle('hidden', !open);
    if (!open) {
      richEditor.closeColorPopover();
      if (dropArmed) {
        setDropArmedUI(false);
        deps.onCancelChartNoteDrop?.();
      }
      if (isDirty && hasActiveContent()) {
        void saveActiveNote({ explicit: false });
      }
    } else {
      syncTodoAndStatusUI();
      draggable.syncPosition();
      void syncFromServer();
    }
  }

  return {
    setOpen: setOpenState,
    isOpen: () => isPanelOpen,
    getNoteContent: (noteId: string) => {
      const n = notes.find((x) => x.id === noteId);
      if (!n) return null;
      return { title: n.title, contentHtml: sanitizeNoteHtml(n.content_html) };
    },
    syncNoteFromChartCard: (noteId: string, title: string, contentHtml: string) => {
      const target = notes.find((n) => n.id === noteId);
      if (!target) return;
      const cleanHtml = sanitizeNoteHtml(contentHtml || '');
      const parser = new DOMParser();
      const doc = parser.parseFromString(cleanHtml, 'text/html');
      const stats = extractTodoStats(doc.body);
      target.title = title;
      target.content_html = cleanHtml;
      target.todos_total = stats.total;
      target.todos_done = stats.done;
      target.updated_at = Date.now();

      const editingInToolbox =
        activeNoteId === target.id &&
        ui.panel.contains(document.activeElement) &&
        (document.activeElement === ui.editor || document.activeElement === ui.titleInput);

      if (activeNoteId === target.id && !editingInToolbox) {
        hydrating = true;
        loadNoteIntoEditor(target);
        hydrating = false;
      } else {
        renderNotesList();
        if (activeNoteId === target.id) {
          syncTodoAndStatusUI();
        }
      }
      persistMirror();

      void persistNotePayload({
        id: target.id,
        title: target.title,
        content_html: cleanHtml,
        todos_total: stats.total,
        todos_done: stats.done,
      }).then((saved) => {
        const idx = notes.findIndex((n) => n.id === saved.id);
        if (idx >= 0) notes[idx] = saved;
        persistMirror();
        renderNotesList();
      });
    },
    setDropArmed: (armed: boolean) => setDropArmedUI(armed),
    syncBounds: () => {
      if (isPanelOpen) draggable.syncPosition();
    },
    flushUnsaved: (keepalive = false) => {
      if (isDirty && hasActiveContent()) {
        void saveActiveNote({ explicit: false, keepalive });
      } else {
        persistMirror();
      }
    },
    closePopovers: () => {
      richEditor.closeColorPopover();
      hideDeleteConfirm();
    },
  };
}
