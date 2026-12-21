export const MAX_RUNLAB_TCX_BYTES = 20 * 1024 * 1024;
const DEFAULT_RUNLAB_FILENAME = 'runlab-activity.tcx';
const OPENER_WAIT_TIMEOUT_MS = 4500;

export function resolveRunlabHandoff(searchOrUrl = '') {
  if (!searchOrUrl) return null;
  let params;
  try {
    params = /^https?:\/\//i.test(searchOrUrl)
      ? new URL(searchOrUrl).searchParams
      : new URLSearchParams(searchOrUrl);
  } catch {
    return null;
  }

  const rawUrl = (params.get('runlab_tcx') || '').trim();
  if (!rawUrl) return null;

  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.pathname.startsWith('/api/telemetry/handoff/')) return null;
    return {
      url: parsed.toString(),
      title: (params.get('title') || '').trim(),
      sport: (params.get('sport') || '').trim()
    };
  } catch {
    return null;
  }
}

export function extractDispositionFilename(headerValue, fallback = DEFAULT_RUNLAB_FILENAME) {
  const header = String(headerValue || '');
  const sanitize = (raw) => {
    const cleaned = String(raw || '')
      .replace(/^.*[\\/]/, '')
      .replace(/[\r\n"]/g, '')
      .trim();
    return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : null;
  };

  const utf8Match = /filename\*=UTF-8''([^;\s]+)/i.exec(header);
  if (utf8Match) {
    try {
      const cleaned = sanitize(decodeURIComponent(utf8Match[1]));
      if (cleaned) return cleaned;
    } catch {
      // Fall through to plain filename parameter
    }
  }

  const plainMatch = /filename="([^"]+)"/i.exec(header) || /filename=([^;\s]+)/i.exec(header);
  if (plainMatch) {
    const cleaned = sanitize(plainMatch[1]);
    if (cleaned) return cleaned;
  }

  return fallback;
}

function isValidRunlabXml(xml) {
  return typeof xml === 'string' && xml.trim().length > 0 && xml.length <= MAX_RUNLAB_TCX_BYTES;
}

/**
 * Coordinates RunLab Tracker → Flyover Studio TCX handoff via:
 * 1. Installed-PWA link capturing / URL query token (?runlab_tcx=...)
 * 2. Legacy window.opener postMessage (?source=runlab)
 */
export function createRunlabHandoffController({
  win = typeof window !== 'undefined' ? window : null,
  fetchImpl = globalThis.fetch,
  isReady = () => true,
  onLoadActivity,
  onApplyMetadata = () => {},
  onStatus = () => {},
  onBusy = () => {},
  onError = () => {},
  getLastError = () => '',
  openerTimeoutMs = OPENER_WAIT_TIMEOUT_MS
} = {}) {
  let loaded = false;
  let pendingHandoff = null;
  let pendingMessage = null;
  let resolveOpenerWait = null;
  let openerTimerId = null;
  const consumedUrls = new Set();

  function clearUrlQueryParam(paramPrefix) {
    if (!win?.location?.search || !win?.history?.replaceState) return;
    if (win.location.search.includes(paramPrefix)) {
      win.history.replaceState({}, '', win.location.pathname);
    }
  }

  function finishOpenerWait(ok) {
    if (openerTimerId !== null) {
      clearTimeout(openerTimerId);
      openerTimerId = null;
    }
    if (resolveOpenerWait) {
      const resolve = resolveOpenerWait;
      resolveOpenerWait = null;
      resolve(ok);
    }
  }

  function commitRunlabActivity({ xml, fileName, title, sport, queryParamToStrip }) {
    const ok = onLoadActivity(xml, fileName);
    if (!ok) {
      onStatus('');
      return false;
    }
    loaded = true;
    onApplyMetadata(title, sport);
    onStatus(`Loaded "${fileName}" from RunLab Tracker`);
    if (queryParamToStrip) {
      clearUrlQueryParam(queryParamToStrip);
    }
    return true;
  }

  async function loadUrlHandoff(handoff) {
    if (!handoff?.url || consumedUrls.has(handoff.url)) return false;
    consumedUrls.add(handoff.url);
    onBusy(true);
    onStatus('Loading GPS route from RunLab Tracker…');
    try {
      const res = await fetchImpl(handoff.url, { mode: 'cors', credentials: 'omit', cache: 'no-store' });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `RunLab TCX fetch failed (${res.status})`);
      }
      const xml = await res.text();
      if (!isValidRunlabXml(xml)) {
        throw new Error('Invalid or oversized TCX from RunLab Tracker');
      }
      const fileName = extractDispositionFilename(res.headers?.get?.('Content-Disposition'));
      return commitRunlabActivity({
        xml,
        fileName,
        title: handoff.title,
        sport: handoff.sport,
        queryParamToStrip: 'runlab_tcx='
      });
    } catch (err) {
      onStatus('');
      onError(err?.message || 'Unable to load GPS route from RunLab Tracker');
      return false;
    } finally {
      onBusy(false);
    }
  }

  function replyToOpener(event, payload) {
    try {
      event.source?.postMessage(payload, event.origin);
    } catch {
      // Opener closed or unreachable
    }
  }

  function applyPostMessage(event) {
    const msg = event?.data;
    if (!msg || typeof msg !== 'object' || msg.type !== 'FLYOVER_LOAD_TCX') return false;

    if (!isValidRunlabXml(msg.xml)) {
      replyToOpener(event, { type: 'FLYOVER_LOADED', ok: false, error: 'Invalid TCX payload' });
      return false;
    }

    const fileName =
      typeof msg.filename === 'string' && msg.filename.trim()
        ? msg.filename.trim()
        : DEFAULT_RUNLAB_FILENAME;
    const ok = commitRunlabActivity({
      xml: msg.xml,
      fileName,
      title: msg.title,
      sport: msg.sport,
      queryParamToStrip: 'source=runlab'
    });
    replyToOpener(event, {
      type: 'FLYOVER_LOADED',
      ok,
      error: ok ? null : getLastError() || 'Unable to parse TCX'
    });
    finishOpenerWait(ok);
    return ok;
  }

  function handleMessageEvent(event) {
    if (!win?.opener || event.source !== win.opener) return;
    if (!event.data || event.data.type !== 'FLYOVER_LOAD_TCX') return;
    if (!isReady()) {
      pendingMessage = event;
      return;
    }
    applyPostMessage(event);
  }

  function attachMessageListener() {
    win?.addEventListener?.('message', handleMessageEvent);
    return () => win?.removeEventListener?.('message', handleMessageEvent);
  }

  function handleLaunchUrl(targetUrl) {
    const handoff = resolveRunlabHandoff(targetUrl);
    if (!handoff) return false;
    if (!isReady()) {
      pendingHandoff = handoff;
      return true;
    }
    return loadUrlHandoff(handoff);
  }

  async function processInitialLaunch() {
    const search = win?.location?.search || '';
    const urlHandoff = pendingHandoff || resolveRunlabHandoff(search);
    pendingHandoff = null;

    if (urlHandoff) {
      return loadUrlHandoff(urlHandoff);
    }

    if (pendingMessage) {
      const queued = pendingMessage;
      pendingMessage = null;
      return applyPostMessage(queued);
    }

    const params = new URLSearchParams(search);
    const isOpenerLaunch = params.get('source') === 'runlab' && Boolean(win?.opener);
    if (!isOpenerLaunch || loaded) {
      return loaded;
    }

    onStatus('Receiving GPS route from RunLab Tracker…');
    return new Promise((resolve) => {
      resolveOpenerWait = resolve;
      try {
        win.opener.postMessage({ type: 'FLYOVER_READY' }, '*');
      } catch {
        // Ignore cross-origin opener errors
      }
      openerTimerId = setTimeout(() => finishOpenerWait(false), openerTimeoutMs);
    });
  }

  return {
    wasLoaded: () => loaded,
    attachMessageListener,
    handleMessageEvent,
    handleLaunchUrl,
    loadUrlHandoff,
    applyPostMessage,
    processInitialLaunch
  };
}
