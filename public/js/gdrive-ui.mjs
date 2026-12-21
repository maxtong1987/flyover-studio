import { formatBytes } from './studio-state.mjs';

async function defaultFetchJsonApi(url, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(url, { cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function setSelectPlaceholder(selectEl, text) {
  if (!selectEl) return;
  selectEl.innerHTML = '';
  const opt = selectEl.ownerDocument.createElement('option');
  opt.value = '';
  opt.textContent = text;
  selectEl.appendChild(opt);
}

/**
 * Encapsulates Google Drive picker state, DOM updates, and /api/gdrive/* loading.
 */
export function createGdriveController({
  els = {},
  onLoadActivity,
  onError = () => {},
  fetchImpl = globalThis.fetch
} = {}) {
  const gdriveState = {
    folderId: null,
    folderName: '',
    files: [],
    activeFileId: null
  };

  function setStatus(msg = '') {
    if (!els.gdriveStatus) return;
    els.gdriveStatus.textContent = msg;
    els.gdriveStatus.classList.toggle('hidden', !msg);
  }

  function setBusy(busy) {
    if (els.btnGdriveRefresh) els.btnGdriveRefresh.disabled = busy;
    if (els.btnGdriveLoad) els.btnGdriveLoad.disabled = busy;
    if (els.selectGdriveFile) els.selectGdriveFile.disabled = busy;
  }

  function setActiveFile(fileId = null) {
    gdriveState.activeFileId = fileId || null;
    if (els.selectGdriveFile) {
      els.selectGdriveFile.value = gdriveState.activeFileId || '';
    }
  }

  function showUnconfiguredHint() {
    setSelectPlaceholder(els.selectGdriveFile, 'Paste a Drive link or set FLYOVER_GDRIVE_FOLDER_ID…');
  }

  function renderOptions(files, activeFileId = null) {
    if (!els.selectGdriveFile) return;
    if (!files || files.length === 0) {
      setSelectPlaceholder(els.selectGdriveFile, 'No .tcx / .gpx files in folder');
      return;
    }

    const doc = els.selectGdriveFile.ownerDocument;
    els.selectGdriveFile.innerHTML = '';

    const placeholderOpt = doc.createElement('option');
    placeholderOpt.value = '';
    placeholderOpt.textContent = `Choose from ${files.length} Drive file${files.length === 1 ? '' : 's'}…`;
    els.selectGdriveFile.appendChild(placeholderOpt);

    for (const file of files) {
      const opt = doc.createElement('option');
      opt.value = file.id;
      const sizeText = file.size ? ` · ${formatBytes(file.size)}` : '';
      opt.textContent = `${file.name}${sizeText}`;
      els.selectGdriveFile.appendChild(opt);
    }

    els.selectGdriveFile.value = activeFileId || '';
  }

  function applyListing(listing, activeFileId = gdriveState.activeFileId) {
    gdriveState.folderId = listing.folderId;
    gdriveState.folderName = listing.folderName || '';
    gdriveState.files = listing.files || [];
    if (els.gdriveFolderLabel) {
      els.gdriveFolderLabel.textContent =
        gdriveState.folderName && gdriveState.folderName !== 'Google Drive'
          ? `Google Drive — ${gdriveState.folderName}`
          : 'Google Drive';
    }
    renderOptions(gdriveState.files, activeFileId);
  }

  async function loadRef(ref, { refresh = false, silentError = false } = {}) {
    setBusy(true);
    setStatus('Loading TCX from Google Drive…');
    try {
      const params = new URLSearchParams();
      if (ref) params.set('ref', ref);
      if (refresh) params.set('refresh', '1');
      const data = await defaultFetchJsonApi(`/api/gdrive/file?${params.toString()}`, fetchImpl);

      if (data.folderId && Array.isArray(data.files)) {
        applyListing(data, data.id);
      }

      const ok = onLoadActivity(data.xml, data.name, { gdriveFileId: data.id });
      if (ok) {
        const originLabel = data.source === 'cache' ? 'Google Drive (synced)' : 'Google Drive';
        setStatus(`Loaded "${data.name}" from ${originLabel}`);
      } else {
        setStatus('');
      }
      return ok;
    } catch (err) {
      const msg = err?.message || 'Unable to load activity from Google Drive';
      setStatus('');
      if (!silentError) onError(msg);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function loadLatestFromDefault({ refresh = false, silentFallback = false } = {}) {
    setBusy(true);
    setStatus('Checking Google Drive folder…');
    try {
      const params = new URLSearchParams();
      if (gdriveState.folderId) params.set('folder', gdriveState.folderId);
      if (refresh) params.set('refresh', '1');
      const listing = await defaultFetchJsonApi(`/api/gdrive/files?${params.toString()}`, fetchImpl);
      applyListing(listing, null);

      if (!listing.files || listing.files.length === 0) {
        setStatus('No .tcx / .gpx files found in Google Drive folder');
        return false;
      }

      const maxAttempts = Math.min(listing.files.length, 5);
      const skipped = [];
      for (let i = 0; i < maxAttempts; i += 1) {
        const candidate = listing.files[i];
        setStatus(`Loading ${candidate.name} from Google Drive…`);
        const fileParams = new URLSearchParams({ ref: candidate.id });
        if (refresh) fileParams.set('refresh', '1');
        const data = await defaultFetchJsonApi(`/api/gdrive/file?${fileParams.toString()}`, fetchImpl);
        try {
          onLoadActivity(data.xml, data.name, { gdriveFileId: data.id, throwOnError: true });
          const skipNote = skipped.length > 0 ? ` (skipped non-GPS: ${skipped.join(', ')})` : '';
          const cacheHint =
            refresh && data.source === 'cache'
              ? " · synced mirror (run 'gdrive auth login' for live refresh)"
              : '';
          setStatus(`Loaded latest: ${data.name}${skipNote}${cacheHint}`);
          return true;
        } catch (parseErr) {
          skipped.push(candidate.name);
          if (i === maxAttempts - 1) {
            throw parseErr;
          }
        }
      }
      return false;
    } catch (err) {
      const msg = err?.message || 'Google Drive unavailable';
      if (els.selectGdriveFile && gdriveState.files.length === 0) {
        setSelectPlaceholder(els.selectGdriveFile, 'Google Drive unavailable');
      }
      setStatus(silentFallback ? 'Google Drive unavailable — using sample route' : '');
      if (!silentFallback) onError(msg);
      return false;
    } finally {
      setBusy(false);
    }
  }

  return {
    state: gdriveState,
    setStatus,
    setBusy,
    setActiveFile,
    showUnconfiguredHint,
    applyListing,
    loadRef,
    loadLatestFromDefault
  };
}
