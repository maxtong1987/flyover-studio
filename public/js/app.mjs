import { parseTcx } from './tcx-parser.mjs';
import {
  buildFlyoverTimeline,
  evaluateFrameAt,
  formatDistance,
  formatDuration,
  formatElevation
} from './flyover-math.mjs';
import { FlyoverMapScene } from './map-scene.mjs';
import { renderHud } from './hud-renderer.mjs';
import { exportInstagramVideo } from './exporter.mjs';
import {
  DEFAULT_TIMELINE_SAMPLES,
  applyActivityToState,
  createStudioState,
  getTargetDimensions,
  buildRenderSettings,
  formatBytes
} from './studio-state.mjs';
import {
  collectStudioElements,
  syncStudioControlsFromState,
  bindStudioControls
} from './dom-bindings.mjs';
import { initPwa, resolveRunlabHandoff, resolveShortcutSample } from './pwa.mjs';

const state = createStudioState();
const els = collectStudioElements(document);
const hudCtx = els.hudCanvas.getContext('2d');

let mapScene = null;
let rafId = null;
let lastFrameTs = null;
let activeExportAbort = null;
let runlabLoaded = false;
let pendingRunlabMessage = null;
let pendingRunlabHandoff = null;
let resolveRunlabWait = null;
const consumedRunlabUrls = new Set();
const gdriveState = {
  folderId: null,
  folderName: '',
  files: [],
  activeFileId: null
};

function showError(msg) {
  els.errorBanner.textContent = msg;
  els.errorBanner.classList.remove('hidden');
}

function clearError() {
  els.errorBanner.textContent = '';
  els.errorBanner.classList.add('hidden');
}

function updateStageLayout() {
  const { preset, width, height } = getTargetDimensions(state);
  const vpRect = els.stageViewport.getBoundingClientRect();
  const availW = Math.max(200, vpRect.width - 16);
  const availH = Math.max(200, vpRect.height - 16);
  const fitScale = Math.min(availW / width, availH / height, 1);

  els.stageWrapper.style.width = `${Math.round(width * fitScale)}px`;
  els.stageWrapper.style.height = `${Math.round(height * fitScale)}px`;

  els.captureStage.style.width = `${width}px`;
  els.captureStage.style.height = `${height}px`;
  els.captureStage.style.transform = `scale(${fitScale})`;

  if (els.hudCanvas.width !== width || els.hudCanvas.height !== height) {
    els.hudCanvas.width = width;
    els.hudCanvas.height = height;
  }

  if (mapScene) {
    mapScene.resizeStage(width, height);
  }

  els.stageSpecBadge.textContent = `${preset.badge} • ${preset.ratioLabel} • ${width}×${height} • H.264 MP4`;
  els.exportTargetDim.textContent = `${width} × ${height} · ${state.fps} fps`;
}

function updateSummaryStrip() {
  if (!state.timeline) return;
  const distFmt = formatDistance(state.timeline.totalDistanceM, state.units);
  const gainFmt = formatElevation(state.timeline.totalElevationGainM, state.units);
  els.summaryDist.textContent = `${distFmt.value} ${distFmt.unit}`;
  els.summaryGain.textContent = `+${gainFmt.value} ${gainFmt.unit}`;
  els.summaryTime.textContent = formatDuration(state.timeline.movingTimeSec);
}

function updateTransportUi() {
  els.scrubber.value = String(Math.round(state.videoProgress * 1000));
  const curSec = state.videoProgress * state.durationSec;
  els.timeReadout.textContent = `${formatDuration(curSec)} / ${formatDuration(state.durationSec)}`;
  els.iconPlay.classList.toggle('hidden', state.isPlaying);
  els.iconPause.classList.toggle('hidden', !state.isPlaying);
}

function drawHudForCurrentState(frameStateOverride = null) {
  if (!state.timeline || state.isExporting) return;
  const settings = buildRenderSettings(state);
  const frameState = frameStateOverride || evaluateFrameAt(state.timeline, state.videoProgress, settings);
  const motionFlow =
    state.isPlaying && mapScene
      ? mapScene.computeCameraMotionFlow(state.timeline, state.videoProgress, settings, evaluateFrameAt)
      : null;

  renderHud(hudCtx, {
    width: settings.stageWidth,
    height: settings.stageHeight,
    timeline: state.timeline,
    frameState,
    settings,
    projectPoint: mapScene
      ? (lon, lat, ele) =>
          mapScene.project3DPoint(
            lon,
            lat,
            ele,
            frameState.camera,
            frameState.telemetry.ele,
            settings.stageWidth,
            settings.stageHeight
          )
      : null,
    mapCanvas: mapScene ? mapScene.getCanvas() : null,
    motionFlow,
    isExporting: false,
    clear: true
  });
}

function renderCurrentFrame() {
  if (!state.timeline) return;
  const settings = buildRenderSettings(state);
  const frameState = evaluateFrameAt(state.timeline, state.videoProgress, settings);

  if (mapScene) {
    mapScene.applyFrame(frameState, state.timeline, settings);
  }

  drawHudForCurrentState(frameState);
  updateTransportUi();
}

function rebuildTimeline({ resetProgress = false } = {}) {
  if (!state.activity) return;
  state.timeline = buildFlyoverTimeline(state.activity, {
    trimStart: state.trimStart,
    trimEnd: state.trimEnd,
    numSamples: DEFAULT_TIMELINE_SAMPLES,
    trackSmoothness: state.trackSmoothness
  });
  if (resetProgress) {
    state.videoProgress = 0.28;
  }
  updateSummaryStrip();
  renderCurrentFrame();
}

function loadActivityXml(xmlText, fileName, { samplePath = null, gdriveFileId = null, throwOnError = false } = {}) {
  try {
    clearError();
    const parsed = parseTcx(xmlText, fileName);
    applyActivityToState(state, parsed);
    state.trimStart = 0;
    state.trimEnd = 1;
    state.isPlaying = false;

    els.inputTitle.value = state.title;
    const hasSportOption = [...els.selectSport.options].some((o) => o.value === state.sport);
    els.selectSport.value = hasSportOption ? state.sport : 'Running';

    els.rangeTrimStart.value = '0';
    els.rangeTrimEnd.value = '100';
    els.valTrimStart.textContent = '0%';
    els.valTrimEnd.textContent = '100%';

    els.sampleBtns.forEach((btn) => {
      btn.classList.toggle('active', Boolean(samplePath && btn.dataset.sample === samplePath));
    });

    gdriveState.activeFileId = gdriveFileId || null;
    if (els.selectGdriveFile) {
      els.selectGdriveFile.value = gdriveFileId || '';
    }

    els.chkHudHr.disabled = !parsed.hasHeartRate;
    els.hrDataBadge.classList.toggle('hidden', parsed.hasHeartRate);
    if (!parsed.hasHeartRate) {
      els.chkHudHr.checked = false;
    }

    rebuildTimeline({ resetProgress: true });
    return true;
  } catch (err) {
    if (throwOnError) throw err;
    showError(err?.message || 'Unable to parse TCX file');
    return false;
  }
}

function setGdriveStatus(msg = '') {
  if (!els.gdriveStatus) return;
  els.gdriveStatus.textContent = msg;
  els.gdriveStatus.classList.toggle('hidden', !msg);
}

function setGdriveBusy(busy) {
  if (els.btnGdriveRefresh) els.btnGdriveRefresh.disabled = busy;
  if (els.btnGdriveLoad) els.btnGdriveLoad.disabled = busy;
  if (els.selectGdriveFile) els.selectGdriveFile.disabled = busy;
}

function renderGdriveFileOptions(files, activeFileId = null) {
  if (!els.selectGdriveFile) return;
  els.selectGdriveFile.innerHTML = '';

  if (!files || files.length === 0) {
    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = 'No .tcx / .gpx files in folder';
    els.selectGdriveFile.appendChild(emptyOpt);
    return;
  }

  const placeholderOpt = document.createElement('option');
  placeholderOpt.value = '';
  placeholderOpt.textContent = `Choose from ${files.length} Drive file${files.length === 1 ? '' : 's'}…`;
  els.selectGdriveFile.appendChild(placeholderOpt);

  for (const file of files) {
    const opt = document.createElement('option');
    opt.value = file.id;
    const sizeText = file.size ? ` · ${formatBytes(file.size)}` : '';
    opt.textContent = `${file.name}${sizeText}`;
    els.selectGdriveFile.appendChild(opt);
  }

  els.selectGdriveFile.value = activeFileId || '';
}

function applyGdriveListing(listing, activeFileId = gdriveState.activeFileId) {
  gdriveState.folderId = listing.folderId;
  gdriveState.folderName = listing.folderName || '';
  gdriveState.files = listing.files || [];
  if (els.gdriveFolderLabel) {
    els.gdriveFolderLabel.textContent =
      gdriveState.folderName && gdriveState.folderName !== 'Google Drive'
        ? `Google Drive — ${gdriveState.folderName}`
        : 'Google Drive';
  }
  renderGdriveFileOptions(gdriveState.files, activeFileId);
}

async function fetchJsonApi(url) {
  const res = await fetch(url, { cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

async function loadGdriveRef(ref, { refresh = false, silentError = false } = {}) {
  setGdriveBusy(true);
  setGdriveStatus('Loading TCX from Google Drive…');
  try {
    const params = new URLSearchParams();
    if (ref) params.set('ref', ref);
    if (refresh) params.set('refresh', '1');
    const data = await fetchJsonApi(`/api/gdrive/file?${params.toString()}`);

    if (data.folderId && Array.isArray(data.files)) {
      applyGdriveListing(data, data.id);
    }

    const ok = loadActivityXml(data.xml, data.name, { gdriveFileId: data.id });
    if (ok) {
      const originLabel = data.source === 'cache' ? 'Google Drive (synced)' : 'Google Drive';
      setGdriveStatus(`Loaded "${data.name}" from ${originLabel}`);
    } else {
      setGdriveStatus('');
    }
    return ok;
  } catch (err) {
    const msg = err?.message || 'Unable to load activity from Google Drive';
    setGdriveStatus('');
    if (!silentError) showError(msg);
    return false;
  } finally {
    setGdriveBusy(false);
  }
}

async function loadLatestFromDefaultDrive({ refresh = false, silentFallback = false } = {}) {
  setGdriveBusy(true);
  setGdriveStatus('Checking Google Drive folder…');
  try {
    const params = new URLSearchParams();
    if (gdriveState.folderId) params.set('folder', gdriveState.folderId);
    if (refresh) params.set('refresh', '1');
    const listing = await fetchJsonApi(`/api/gdrive/files?${params.toString()}`);
    applyGdriveListing(listing, null);

    if (!listing.files || listing.files.length === 0) {
      setGdriveStatus('No .tcx / .gpx files found in Google Drive folder');
      return false;
    }

    const maxAttempts = Math.min(listing.files.length, 5);
    const skipped = [];
    for (let i = 0; i < maxAttempts; i += 1) {
      const candidate = listing.files[i];
      setGdriveStatus(`Loading ${candidate.name} from Google Drive…`);
      const fileParams = new URLSearchParams({ ref: candidate.id });
      if (refresh) fileParams.set('refresh', '1');
      const data = await fetchJsonApi(`/api/gdrive/file?${fileParams.toString()}`);
      try {
        loadActivityXml(data.xml, data.name, { gdriveFileId: data.id, throwOnError: true });
        const skipNote = skipped.length > 0 ? ` (skipped non-GPS: ${skipped.join(', ')})` : '';
        const cacheHint =
          refresh && data.source === 'cache'
            ? " · synced mirror (run 'gdrive auth login' for live refresh)"
            : '';
        setGdriveStatus(`Loaded latest: ${data.name}${skipNote}${cacheHint}`);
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
      els.selectGdriveFile.innerHTML = '<option value="">Google Drive unavailable</option>';
    }
    setGdriveStatus(silentFallback ? 'Google Drive unavailable — using sample route' : '');
    if (!silentFallback) showError(msg);
    return false;
  } finally {
    setGdriveBusy(false);
  }
}

async function loadSampleFile(samplePath) {
  try {
    const res = await fetch(samplePath);
    if (!res.ok) throw new Error(`Failed to fetch sample (${res.status})`);
    const text = await res.text();
    loadActivityXml(text, samplePath.split('/').pop(), { samplePath });
  } catch (err) {
    showError(err?.message || 'Unable to load sample TCX file');
  }
}

function handleFileObject(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    if (typeof reader.result === 'string') {
      loadActivityXml(reader.result, file.name);
    }
  };
  reader.onerror = () => showError(`Could not read file "${file.name}"`);
  reader.readAsText(file);
}

function startPlaybackLoop() {
  if (rafId !== null) return;
  lastFrameTs = performance.now();

  const tick = (now) => {
    if (!state.isPlaying || state.isExporting) {
      rafId = null;
      return;
    }
    const dtSec = Math.min(0.1, (now - lastFrameTs) / 1000);
    lastFrameTs = now;

    state.videoProgress += (dtSec * state.playbackRate) / state.durationSec;
    if (state.videoProgress >= 1) {
      state.videoProgress = 1;
      state.isPlaying = false;
      renderCurrentFrame();
      rafId = null;
      return;
    }

    renderCurrentFrame();
    rafId = requestAnimationFrame(tick);
  };

  rafId = requestAnimationFrame(tick);
}

function togglePlayPause() {
  if (state.isExporting || !state.timeline) return;
  if (state.isPlaying) {
    state.isPlaying = false;
    updateTransportUi();
    return;
  }
  if (state.videoProgress >= 0.995) {
    state.videoProgress = 0;
  }
  state.isPlaying = true;
  updateTransportUi();
  startPlaybackLoop();
}

function restartPlayback() {
  state.videoProgress = 0;
  state.isPlaying = true;
  updateTransportUi();
  renderCurrentFrame();
  startPlaybackLoop();
}

async function runExport() {
  if (state.isExporting || !state.timeline || !mapScene) return;

  state.isPlaying = false;
  state.isExporting = true;
  updateTransportUi();
  clearError();

  els.btnExportMp4.disabled = true;
  els.exportOverlay.classList.remove('hidden');
  els.exportProgressFill.style.width = '1%';
  els.exportProgressPct.textContent = '1%';
  els.exportProgressMsg.textContent = 'Preparing 3D stage…';

  activeExportAbort = new AbortController();

  try {
    const result = await exportInstagramVideo({
      timeline: state.timeline,
      settings: buildRenderSettings(state),
      mapScene,
      evaluateFrameFn: evaluateFrameAt,
      renderHudFn: renderHud,
      abortSignal: activeExportAbort.signal,
      onProgress: ({ percent, message }) => {
        const pct = Math.max(0, Math.min(100, Math.round(percent)));
        els.exportProgressFill.style.width = `${pct}%`;
        els.exportProgressPct.textContent = `${pct}%`;
        els.exportProgressMsg.textContent = message;
      }
    });

    if (state.lastExportResult?.videoUrl?.startsWith('blob:')) {
      URL.revokeObjectURL(state.lastExportResult.videoUrl);
    }
    state.lastExportResult = result;
    els.exportPreviewVideo.src = result.videoUrl;
    els.exportPreviewVideo.load();
    els.downloadMp4Btn.href = result.downloadUrl;
    els.downloadMp4Btn.setAttribute('download', result.filename);
    if (els.modalEngine) {
      els.modalEngine.textContent =
        result.engine === 'webcodecs-gpu'
          ? 'Direct GPU WebCodecs (H.264 + AAC)'
          : result.engine === 'webcodecs-mp4'
            ? 'WebCodecs (H.264 + AAC)'
            : `FFmpeg (${result.encoder})`;
    }
    els.modalRes.textContent = `${result.width}×${result.height} · ${result.fps}fps · ${result.durationSec}s`;
    els.modalSize.textContent = formatBytes(result.sizeBytes);
    els.btnWebShare.classList.toggle('hidden', typeof navigator.canShare !== 'function');
    els.exportModal.classList.remove('hidden');
  } catch (err) {
    if (err?.name !== 'AbortError') {
      showError(err?.message || 'Video export failed');
    }
  } finally {
    state.isExporting = false;
    activeExportAbort = null;
    els.btnExportMp4.disabled = false;
    els.exportOverlay.classList.add('hidden');
    renderCurrentFrame();
  }
}

async function shareLastExport() {
  if (!state.lastExportResult) return;
  try {
    const res = await fetch(state.lastExportResult.videoUrl);
    const blob = await res.blob();
    const file = new File([blob], state.lastExportResult.filename, { type: 'video/mp4' });
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: state.title || '3D Flyover Video' });
    }
  } catch {
    // User dismissed share sheet
  }
}

async function checkBackendHealth() {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (!res.ok) throw new Error('offline');
    const data = await res.json();
    const accelLabel = data.hardwareAccelerated ? ' · GPU' : '';
    els.encoderPill.textContent = `H.264 MP4 Ready (${data.encoder}${accelLabel})`;
    els.encoderPill.classList.add('ready');
    return data;
  } catch {
    els.encoderPill.textContent = 'Browser WebCodecs Mode';
    return null;
  }
}

function applyRunlabMetadata(title, sport) {
  if (typeof title === 'string' && title.trim()) {
    state.title = title.trim();
    els.inputTitle.value = state.title;
  }
  if (typeof sport === 'string' && [...els.selectSport.options].some((o) => o.value === sport)) {
    state.sport = sport;
    els.selectSport.value = sport;
  }
}

async function loadRunlabHandoff(handoff) {
  if (!handoff?.url || consumedRunlabUrls.has(handoff.url)) return false;
  consumedRunlabUrls.add(handoff.url);
  setGdriveBusy(true);
  setGdriveStatus('Loading GPS route from RunLab Tracker…');
  try {
    const res = await fetch(handoff.url, { mode: 'cors', credentials: 'omit', cache: 'no-store' });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `RunLab TCX fetch failed (${res.status})`);
    }
    const xml = await res.text();
    if (!xml.trim() || xml.length > 20 * 1024 * 1024) {
      throw new Error('Invalid or oversized TCX from RunLab Tracker');
    }
    const disp = res.headers.get('Content-Disposition') || '';
    const fnMatch = disp.match(/filename="([^"]+)"/i);
    const fileName = fnMatch ? fnMatch[1] : 'runlab-activity.tcx';
    const ok = loadActivityXml(xml, fileName);
    if (ok) {
      runlabLoaded = true;
      applyRunlabMetadata(handoff.title, handoff.sport);
      renderCurrentFrame();
      setGdriveStatus(`Loaded "${fileName}" from RunLab Tracker`);
      if (window.location.search.includes('runlab_tcx=')) {
        window.history.replaceState({}, '', window.location.pathname);
      }
      return true;
    }
    setGdriveStatus('');
    return false;
  } catch (err) {
    setGdriveStatus('');
    showError(err?.message || 'Unable to load GPS route from RunLab Tracker');
    return false;
  } finally {
    setGdriveBusy(false);
  }
}

function applyRunlabMessage(event) {
  const msg = event?.data;
  if (!msg || typeof msg !== 'object' || msg.type !== 'FLYOVER_LOAD_TCX') return;
  if (runlabLoaded) {
    try {
      event.source?.postMessage({ type: 'FLYOVER_LOADED', ok: true }, event.origin);
    } catch {}
    return;
  }
  const xml = msg.xml;
  if (typeof xml !== 'string' || !xml.trim() || xml.length > 20 * 1024 * 1024) {
    try {
      event.source?.postMessage({ type: 'FLYOVER_LOADED', ok: false, error: 'Invalid TCX payload' }, event.origin);
    } catch {}
    return;
  }

  const fileName = typeof msg.filename === 'string' && msg.filename.trim() ? msg.filename.trim() : 'runlab-activity.tcx';
  const ok = loadActivityXml(xml, fileName);
  if (ok) {
    runlabLoaded = true;
    applyRunlabMetadata(msg.title, msg.sport);
    renderCurrentFrame();
    setGdriveStatus(`Loaded "${fileName}" from RunLab Tracker`);
    if (window.location.search.includes('source=runlab')) {
      window.history.replaceState({}, '', window.location.pathname);
    }
  }
  try {
    event.source?.postMessage(
      { type: 'FLYOVER_LOADED', ok, error: ok ? null : (els.errorBanner?.textContent || 'Unable to parse TCX') },
      event.origin
    );
  } catch {}
  if (resolveRunlabWait) {
    resolveRunlabWait(ok);
    resolveRunlabWait = null;
  }
}

window.addEventListener('message', (event) => {
  if (!window.opener || event.source !== window.opener) return;
  if (!event.data || event.data.type !== 'FLYOVER_LOAD_TCX') return;
  if (!mapScene) {
    pendingRunlabMessage = event;
    return;
  }
  applyRunlabMessage(event);
});

async function bootstrap() {
  syncStudioControlsFromState(els, state);
  bindStudioControls(els, state, {
    onFileSelected: handleFileObject,
    onSelectGdriveFile: (fileId) => loadGdriveRef(fileId),
    onLoadGdriveRef: (ref) => loadGdriveRef(ref),
    onRefreshGdrive: () => loadLatestFromDefaultDrive({ refresh: true, silentFallback: false }),
    onLoadSample: loadSampleFile,
    renderCurrentFrame,
    updateSummaryStrip,
    updateStageLayout,
    updateTransportUi,
    rebuildTimeline,
    updateMapStyle: (patch) => (mapScene ? mapScene.updateMapStyle(patch) : Promise.resolve()),
    togglePlayPause,
    restartPlayback,
    runExport,
    cancelExport: () => activeExportAbort?.abort(),
    shareLastExport
  });

  const pwa = initPwa({
    installBtn: els.btnInstallPwa,
    updateBtn: els.btnPwaUpdate,
    offlinePill: els.offlinePill,
    onOpenFile: handleFileObject,
    onLaunchUrl: async (targetUrl) => {
      const handoff = resolveRunlabHandoff(targetUrl);
      if (handoff) {
        if (!mapScene) {
          pendingRunlabHandoff = handoff;
          return true;
        }
        return loadRunlabHandoff(handoff);
      }
      const sample = resolveShortcutSample(new URL(targetUrl).search);
      if (sample && mapScene) {
        await loadSampleFile(sample);
        return true;
      }
      return false;
    },
    onOnline: () => {
      checkBackendHealth();
    }
  });

  const healthPromise = checkBackendHealth();
  updateStageLayout();

  try {
    mapScene = new FlyoverMapScene(els.mapCanvasWrap, {
      mapStyle: state.mapStyle,
      showLabels: state.showLabels,
      exaggeration: state.exaggeration
    });
    mapScene.setRenderListener(() => drawHudForCurrentState());
    updateStageLayout();
    const health = await healthPromise;

    const searchParams = new URLSearchParams(window.location.search);
    const urlHandoff = pendingRunlabHandoff || resolveRunlabHandoff(window.location.search);
    pendingRunlabHandoff = null;
    const isRunlabLaunch = searchParams.get('source') === 'runlab' && Boolean(window.opener);
    if (urlHandoff) {
      await loadRunlabHandoff(urlHandoff);
    } else if (pendingRunlabMessage) {
      const queued = pendingRunlabMessage;
      pendingRunlabMessage = null;
      applyRunlabMessage(queued);
    } else if (isRunlabLaunch && !runlabLoaded) {
      setGdriveStatus('Receiving GPS route from RunLab Tracker…');
      await new Promise((resolve) => {
        resolveRunlabWait = resolve;
        try {
          window.opener.postMessage({ type: 'FLYOVER_READY' }, '*');
        } catch {}
        setTimeout(() => {
          if (resolveRunlabWait) {
            resolveRunlabWait(false);
            resolveRunlabWait = null;
          }
        }, 4500);
      });
    }

    const shortcutSample = resolveShortcutSample(window.location.search);
    if (!runlabLoaded && !pwa.wasLaunchFileHandled()) {
      if (shortcutSample) {
        await loadSampleFile(shortcutSample);
      } else {
        let loadedFromDrive = false;
        if (health?.defaultGdriveConfigured) {
          loadedFromDrive = await loadLatestFromDefaultDrive({ refresh: false, silentFallback: true });
        } else if (els.selectGdriveFile) {
          els.selectGdriveFile.innerHTML = '<option value="">Paste a Drive link or set FLYOVER_GDRIVE_FOLDER_ID…</option>';
        }
        if (!runlabLoaded && !loadedFromDrive && !pwa.wasLaunchFileHandled()) {
          await loadSampleFile('samples/marin-headlands-trail-run.tcx');
        }
      }
    }
    await mapScene.waitUntilLoaded();
    renderCurrentFrame();
  } catch (err) {
    showError(err?.message || 'Failed to initialize 3D map engine');
  }
}

bootstrap();
