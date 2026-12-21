const SHORTCUT_SAMPLES = Object.freeze({
  marin: 'samples/marin-headlands-trail-run.tcx',
  alpe: 'samples/alpe-dhuez-climb.tcx',
  'central-park': 'samples/central-park-tempo.tcx'
});

export function resolveShortcutSample(search = '') {
  const params = new URLSearchParams(search);
  const key = (params.get('sample') || '').trim().toLowerCase();
  return SHORTCUT_SAMPLES[key] || null;
}

export function resolveRunlabHandoff(searchOrUrl = '') {
  if (!searchOrUrl) return null;
  let params;
  try {
    if (/^https?:\/\//i.test(searchOrUrl)) {
      params = new URL(searchOrUrl).searchParams;
    } else {
      params = new URLSearchParams(searchOrUrl);
    }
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

export function isStandalonePwa(win = window) {
  try {
    return (
      Boolean(win.matchMedia?.('(display-mode: standalone)')?.matches) ||
      Boolean(win.matchMedia?.('(display-mode: window-controls-overlay)')?.matches) ||
      Boolean(win.navigator?.standalone)
    );
  } catch {
    return false;
  }
}

export function initPwa({
  installBtn = null,
  updateBtn = null,
  offlinePill = null,
  onOpenFile = null,
  onLaunchUrl = null,
  onOnline = null
} = {}) {
  let deferredInstallPrompt = null;
  let waitingWorker = null;
  let refreshing = false;

  // 1. Online / offline status pill
  const syncConnectivity = () => {
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (offlinePill) {
      offlinePill.classList.toggle('hidden', !offline);
    }
    if (!offline && typeof onOnline === 'function') {
      onOnline();
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('online', syncConnectivity);
    window.addEventListener('offline', syncConnectivity);
    if (offlinePill) {
      offlinePill.classList.toggle('hidden', navigator.onLine !== false);
    }
  }

  // 2. Install prompt handling
  const updateInstallVisibility = () => {
    if (!installBtn) return;
    const canShow = Boolean(deferredInstallPrompt) && !isStandalonePwa();
    installBtn.classList.toggle('hidden', !canShow);
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      deferredInstallPrompt = event;
      updateInstallVisibility();
    });

    window.addEventListener('appinstalled', () => {
      deferredInstallPrompt = null;
      updateInstallVisibility();
    });
  }

  installBtn?.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    installBtn.disabled = true;
    try {
      await deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
    } catch {
      // Prompt canceled or unavailable
    } finally {
      deferredInstallPrompt = null;
      installBtn.disabled = false;
      updateInstallVisibility();
    }
  });

  // 3. Service Worker registration & clean update flow
  const revealUpdate = (worker) => {
    waitingWorker = worker;
    if (updateBtn && worker) {
      updateBtn.classList.remove('hidden');
    }
  };

  updateBtn?.addEventListener('click', () => {
    if (!waitingWorker) return;
    updateBtn.disabled = true;
    waitingWorker.postMessage({ type: 'SKIP_WAITING' });
  });

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || refreshing) return;
      refreshing = true;
      window.location.reload();
    });

    const registerSw = async () => {
      try {
        const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
        if (reg.waiting && navigator.serviceWorker.controller) {
          revealUpdate(reg.waiting);
        }
        reg.addEventListener('updatefound', () => {
          const installing = reg.installing;
          if (!installing) return;
          installing.addEventListener('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              revealUpdate(installing);
            }
          });
        });
      } catch {
        // Non-secure origin or SW registration blocked; app still functions normally
      }
    };

    if (document.readyState === 'complete') {
      registerSw();
    } else {
      window.addEventListener('load', registerSw, { once: true });
    }
  }

  // 4. Web App File Handling & Link Capturing API (open .tcx/.gpx or RunLab URLs directly in installed PWA)
  let launchFileHandled = false;
  if (typeof window !== 'undefined' && 'launchQueue' in window && typeof window.launchQueue?.setConsumer === 'function') {
    window.launchQueue.setConsumer(async (launchParams) => {
      if (launchParams?.files?.length && typeof onOpenFile === 'function') {
        for (const handle of launchParams.files) {
          try {
            const file = await handle.getFile();
            if (file) {
              launchFileHandled = true;
              onOpenFile(file);
              return;
            }
          } catch {
            // Ignore unreadable handle
          }
        }
      }
      if (launchParams?.targetURL && typeof onLaunchUrl === 'function') {
        const handled = await onLaunchUrl(launchParams.targetURL);
        if (handled) launchFileHandled = true;
      }
    });
  }

  return {
    wasLaunchFileHandled: () => launchFileHandled
  };
}
