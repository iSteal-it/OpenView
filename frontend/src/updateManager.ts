import { api, type UpdateStatus } from './api';
import { showAppToast } from './buttonFeedback';

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

function safeHttpsUrl(raw: string | undefined | null): string | null {
  const trimmed = String(raw || '').trim();
  return /^https:\/\//i.test(trimmed) ? trimmed : null;
}

export interface UpdateManagerHandle {
  closeModal: () => void;
}

export function initUpdateManager(): UpdateManagerHandle {
  const ui = {
    railBtn: byId<HTMLButtonElement>('rail-update-btn'),
    badge: byId<HTMLSpanElement>('update-rail-badge'),
    modal: byId<HTMLDivElement>('update-modal'),
    modalClose: byId<HTMLButtonElement>('update-modal-close'),
    currentVer: byId<HTMLSpanElement>('update-current-ver'),
    latestVer: byId<HTMLSpanElement>('update-latest-ver'),
    statusMsg: byId<HTMLDivElement>('update-status-msg'),
    notesBox: byId<HTMLDivElement>('update-notes-box'),
    releaseLink: byId<HTMLAnchorElement>('update-release-link'),
    laterBtn: byId<HTMLButtonElement>('update-later-btn'),
    retryBtn: byId<HTMLButtonElement>('update-retry-btn'),
    restartBtn: byId<HTMLButtonElement>('update-restart-btn'),
  };

  let currentStatus: UpdateStatus | null = null;
  let pollTimer: number | null = null;
  let notifiedReadyVersion: string | null = null;
  let restarting = false;
  let transientFailures = 0;
  let checkStartedAt = Date.now();

  const MAX_TRANSIENT_FAILURES = 6;
  const MAX_CHECK_WAIT_MS = 30_000;

  function setButtonTooltip(text: string): void {
    ui.railBtn.dataset.tooltip = text;
    ui.railBtn.title = text;
  }

  function stopPolling(): void {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function render(st: UpdateStatus): void {
    currentStatus = st;
    const isClickable = Boolean(st.clickable);
    ui.railBtn.disabled = !isClickable;

    const isDownloading = st.status === 'downloading';
    const isReady = st.status === 'ready' && st.restart_required;
    const isAvailError = st.update_available && st.status === 'error';

    ui.railBtn.classList.toggle('is-downloading', isDownloading);
    ui.railBtn.classList.toggle('is-update-ready', isReady);
    ui.railBtn.classList.toggle('is-update-error', isAvailError);
    ui.badge.classList.toggle('hidden', !(isReady || isDownloading));

    let tooltip = `RawCharting v${st.current_version} — Up to date`;
    if (st.status === 'not_configured') {
      tooltip = `RawCharting v${st.current_version} — Up to date`;
    } else if (st.status === 'checking' || st.status === 'idle') {
      tooltip = `RawCharting v${st.current_version} — Checking for updates...`;
    } else if (st.status === 'error' && !st.update_available) {
      tooltip = `RawCharting v${st.current_version} — Could not check GitHub updates`;
    } else if (isDownloading) {
      const pct = st.download_progress > 0 ? ` (${st.download_progress}%)` : '';
      tooltip = `Downloading update v${st.latest_version}${pct}...`;
    } else if (isReady) {
      tooltip = `Update v${st.latest_version} ready — Click to apply or restart next launch`;
    } else if (isAvailError) {
      tooltip = `Update v${st.latest_version} available — Click to retry download`;
    }
    setButtonTooltip(tooltip);

    ui.currentVer.textContent = `Current: v${st.current_version}`;
    ui.latestVer.textContent = `New: v${st.latest_version}`;

    if (restarting) {
      ui.statusMsg.textContent = 'Applying update and restarting RawCharting...';
      ui.laterBtn.disabled = true;
      ui.restartBtn.disabled = true;
      ui.retryBtn.classList.add('hidden');
      return;
    }

    if (isDownloading) {
      const pct = st.download_progress > 0 ? ` (${st.download_progress}%)` : '';
      ui.statusMsg.textContent = `Downloading RawCharting v${st.latest_version}${pct}...`;
      ui.laterBtn.textContent = 'Close';
      ui.laterBtn.classList.remove('hidden');
      ui.restartBtn.classList.add('hidden');
      ui.retryBtn.classList.add('hidden');
    } else if (isReady) {
      ui.statusMsg.textContent =
        `RawCharting v${st.latest_version} has been downloaded and will apply automatically on your next launch, or you can restart now.`;
      ui.laterBtn.textContent = 'Apply on Next Launch';
      ui.laterBtn.classList.remove('hidden');
      ui.laterBtn.disabled = false;
      ui.restartBtn.classList.remove('hidden');
      ui.restartBtn.disabled = false;
      ui.retryBtn.classList.add('hidden');

      if (notifiedReadyVersion !== st.latest_version) {
        notifiedReadyVersion = st.latest_version;
        showAppToast(`RawCharting v${st.latest_version} downloaded — ready for next launch`, 'success', 3200);
      }
    } else if (isAvailError) {
      ui.statusMsg.textContent = st.error || `Could not download RawCharting v${st.latest_version}.`;
      ui.laterBtn.textContent = 'Close';
      ui.laterBtn.classList.remove('hidden');
      ui.laterBtn.disabled = false;
      ui.restartBtn.classList.add('hidden');
      ui.retryBtn.classList.remove('hidden');
      ui.retryBtn.disabled = false;
    } else {
      ui.statusMsg.textContent = `RawCharting v${st.current_version} is up to date.`;
      ui.laterBtn.textContent = 'Close';
      ui.restartBtn.classList.add('hidden');
      ui.retryBtn.classList.add('hidden');
    }

    const notes = String(st.release_notes || '').trim();
    if (notes) {
      ui.notesBox.textContent = notes;
      ui.notesBox.classList.remove('hidden');
    } else {
      ui.notesBox.textContent = '';
      ui.notesBox.classList.add('hidden');
    }

    const safeHref = safeHttpsUrl(st.release_url);
    if (safeHref) {
      ui.releaseLink.href = safeHref;
      ui.releaseLink.classList.remove('hidden');
    } else {
      ui.releaseLink.removeAttribute('href');
      ui.releaseLink.classList.add('hidden');
    }
  }

  async function refreshStatusOnce(): Promise<void> {
    try {
      const st = await api.getUpdateStatus();
      transientFailures = 0;

      if (
        (st.status === 'idle' || st.status === 'checking') &&
        Date.now() - checkStartedAt > MAX_CHECK_WAIT_MS
      ) {
        stopPolling();
        ui.railBtn.disabled = true;
        ui.railBtn.classList.remove('is-downloading', 'is-update-ready', 'is-update-error');
        ui.badge.classList.add('hidden');
        setButtonTooltip(`RawCharting v${st.current_version} — Update check timed out`);
        return;
      }

      render(st);
      if (st.status === 'idle' || st.status === 'checking' || st.status === 'downloading') {
        stopPolling();
        pollTimer = window.setTimeout(() => void refreshStatusOnce(), st.status === 'downloading' ? 800 : 1200);
      } else {
        stopPolling();
      }
    } catch (err: any) {
      const msg = String(err?.message || '');
      const isMissingRoute = /\b404\b/i.test(msg);
      transientFailures += 1;

      if (!isMissingRoute && transientFailures < MAX_TRANSIENT_FAILURES) {
        stopPolling();
        pollTimer = window.setTimeout(() => void refreshStatusOnce(), 1500);
        return;
      }

      stopPolling();
      ui.railBtn.disabled = true;
      ui.railBtn.classList.remove('is-downloading', 'is-update-ready', 'is-update-error');
      ui.badge.classList.add('hidden');
      setButtonTooltip(
        isMissingRoute
          ? 'RawCharting — Restart app to activate update checker'
          : 'RawCharting — Update check unavailable',
      );
    }
  }

  function openModal(): void {
    if (!currentStatus || !currentStatus.clickable) return;
    render(currentStatus);
    ui.modal.classList.remove('hidden');
  }

  function closeModal(): void {
    if (restarting) return;
    ui.modal.classList.add('hidden');
  }

  ui.railBtn.addEventListener('click', () => {
    if (ui.railBtn.disabled || !currentStatus?.clickable) return;
    openModal();
  });

  ui.modalClose.addEventListener('click', closeModal);
  ui.laterBtn.addEventListener('click', closeModal);
  ui.modal.addEventListener('click', (e) => {
    if (e.target === ui.modal) closeModal();
  });

  ui.retryBtn.addEventListener('click', async () => {
    ui.retryBtn.disabled = true;
    checkStartedAt = Date.now();
    transientFailures = 0;
    try {
      const st = await api.retryUpdateDownload();
      render(st);
      if (st.status === 'downloading' || st.status === 'checking') {
        void refreshStatusOnce();
      }
    } catch (err: any) {
      ui.statusMsg.textContent = err?.message || 'Retry failed.';
      ui.retryBtn.disabled = false;
    }
  });

  ui.restartBtn.addEventListener('click', async () => {
    if (restarting) return;
    restarting = true;
    if (currentStatus) render(currentStatus);
    try {
      await api.applyUpdateAndRestart();
      const deadline = Date.now() + 45_000;
      const waitReload = async () => {
        await new Promise((r) => window.setTimeout(r, 900));
        while (Date.now() < deadline) {
          try {
            await api.getStatus();
            window.location.reload();
            return;
          } catch {
            await new Promise((r) => window.setTimeout(r, 700));
          }
        }
        restarting = false;
        ui.statusMsg.textContent = 'Update is staged — please relaunch RawCharting manually if it did not reopen.';
        ui.laterBtn.disabled = false;
      };
      void waitReload();
    } catch (err: any) {
      restarting = false;
      if (currentStatus) render(currentStatus);
      showAppToast(err?.message || 'Could not restart for update', 'warn');
    }
  });

  void refreshStatusOnce();
  return { closeModal };
}
