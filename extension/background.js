import {
  extractResolutionFromText,
  isLikelyAdOrPreviewUrl,
  isLikelyAudioPlaylist,
  normalizePageKey,
} from './lib/m3u8-parser.js';

const sessionStore = chrome.storage.session || chrome.storage.local;
const TAB_PREFIX = 'tab_media_';
const JOB_PREFIX = 'dl_job_';

const tabMemory = new Map();
const writeQueue = new Map();

function getStorageKey(tabId) {
  return `${TAB_PREFIX}${tabId}`;
}

async function getTabState(tabId) {
  if (tabMemory.has(tabId)) {
    return tabMemory.get(tabId);
  }
  const key = getStorageKey(tabId);
  const res = await sessionStore.get(key);
  const state = res[key] || {
    pageKey: '',
    pageUrl: '',
    pageTitle: '',
    items: [],
  };
  tabMemory.set(tabId, state);
  return state;
}

function persistTabState(tabId, state) {
  tabMemory.set(tabId, state);
  const prev = writeQueue.get(tabId) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() => sessionStore.set({ [getStorageKey(tabId)]: state }));
  writeQueue.set(tabId, next);
  return next;
}

async function clearTabState(tabId, pageUrl = '', pageTitle = '') {
  const state = {
    pageKey: normalizePageKey(pageUrl),
    pageUrl,
    pageTitle,
    items: [],
  };
  await persistTabState(tabId, state);
  updateBadge(tabId, 0);
  notifyPopup(tabId, state);
}

function updateBadge(tabId, count) {
  if (tabId < 0) return;
  const text = count > 0 ? String(Math.min(count, 99)) : '';
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#2563eb' }).catch(() => {});
  // Sync badge number directly onto the floating bubble inside that tab
  chrome.tabs.sendMessage(tabId, { type: 'BUBBLE_BADGE_UPDATE', count }).catch(() => {});
}

function notifyPopup(tabId, state) {
  chrome.runtime.sendMessage({ type: 'TAB_MEDIA_UPDATED', tabId, state }).catch(() => {});
}

function getHeader(headers, name) {
  if (!Array.isArray(headers)) return '';
  const target = name.toLowerCase();
  const found = headers.find((h) => h.name && h.name.toLowerCase() === target);
  return found ? found.value || '' : '';
}

function detectMediaType(url, contentType) {
  if (!/^https?:\/\//i.test(url)) return null;
  if (/^chrome-extension:\/\//i.test(url)) return null;

  const ct = (contentType || '').toLowerCase();
  const cleanUrl = url.split('?')[0].split('#')[0].toLowerCase();

  if (cleanUrl.endsWith('.ts') || cleanUrl.endsWith('.m4s')) return null;

  if (
    cleanUrl.endsWith('.m3u8') ||
    ct.includes('application/vnd.apple.mpegurl') ||
    ct.includes('application/x-mpegurl')
  ) {
    return 'm3u8';
  }

  if (cleanUrl.endsWith('.mp4') || ct.includes('video/mp4')) {
    if (/\/init[^/]*\.mp4$/i.test(cleanUrl)) return null;
    return 'mp4';
  }

  return null;
}

chrome.runtime.onStartup.addListener(async () => {
  const all = await sessionStore.get(null);
  const staleKeys = Object.keys(all).filter(
    (k) => k.startsWith(TAB_PREFIX) || k.startsWith(JOB_PREFIX)
  );
  if (staleKeys.length > 0) {
    await sessionStore.remove(staleKeys);
  }
  tabMemory.clear();
});

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    const { tabId, url, responseHeaders, frameId } = details;
    if (tabId < 0) return;
    if (url.startsWith(chrome.runtime.getURL(''))) return;

    const contentType = getHeader(responseHeaders, 'content-type');
    const type = detectMediaType(url, contentType);
    if (!type) return;

    const contentLength = Number(getHeader(responseHeaders, 'content-length')) || 0;
    const isAudioHint = type === 'm3u8' && isLikelyAudioPlaylist(url);
    const isAdOrPreview = !isAudioHint && isLikelyAdOrPreviewUrl(url);

    if (type === 'mp4' && contentLength > 0 && contentLength < 250 * 1024) return;

    if (
      isAdOrPreview &&
      /doubleclick|googlesyndication|googleadservices|exoclick|trafficjunky|juicyads|tsyndicate|popads|adserver/i.test(
        url
      )
    ) {
      return;
    }

    (async () => {
      let tabInfo = null;
      try {
        tabInfo = await chrome.tabs.get(tabId);
      } catch {
        return;
      }

      if (tabInfo.url && tabInfo.url.startsWith(chrome.runtime.getURL(''))) return;

      const state = await getTabState(tabId);
      const currentKey = normalizePageKey(tabInfo.url || '');
      if (currentKey && state.pageKey && currentKey !== state.pageKey) {
        state.items = [];
        state.pageKey = currentKey;
      }
      state.pageUrl = tabInfo.url || state.pageUrl;
      state.pageTitle = tabInfo.title || state.pageTitle;
      if (!state.pageKey) state.pageKey = currentKey;

      const existing = state.items.find((it) => it.url === url);
      if (existing) {
        if (contentLength && !existing.size) {
          existing.size = contentLength;
          await persistTabState(tabId, state);
        }
        return;
      }

      state.items.push({
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        url,
        type,
        size: contentLength,
        resolution: extractResolutionFromText(url),
        isAudioHint,
        isAdOrPreview,
        frameId: typeof frameId === 'number' ? frameId : -1,
        detectedAt: Date.now(),
      });

      if (state.items.length > 60) {
        state.items = state.items.slice(-60);
      }

      await persistTabState(tabId, state);
      const visibleCount = state.items.filter((it) => !it.isAdOrPreview).length;
      updateBadge(tabId, visibleCount);
      notifyPopup(tabId, state);
    })();
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (tab.url && tab.url.startsWith(chrome.runtime.getURL(''))) return;

  (async () => {
    const state = await getTabState(tabId);

    if (changeInfo.url) {
      const nextKey = normalizePageKey(changeInfo.url);
      if (state.pageKey && nextKey !== state.pageKey) {
        await clearTabState(tabId, changeInfo.url, tab.title || '');
        return;
      }
      state.pageKey = nextKey;
      state.pageUrl = changeInfo.url;
    }

    if (changeInfo.title) {
      state.pageTitle = changeInfo.title;
      await persistTabState(tabId, state);
      notifyPopup(tabId, state);
    }
  })();
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const state = await getTabState(tabId);
  const visibleCount = state.items.filter((it) => !it.isAdOrPreview).length;
  updateBadge(tabId, visibleCount);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  tabMemory.delete(tabId);
  writeQueue.delete(tabId);
  await sessionStore.remove(getStorageKey(tabId));
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;

  if (msg.type === 'OPEN_POPUP_FOR_TAB') {
    (async () => {
      const sourceTabId = sender.tab?.id;
      const targetUrl =
        typeof sourceTabId === 'number' && sourceTabId >= 0
          ? chrome.runtime.getURL(`popup.html?sourceTab=${sourceTabId}`)
          : chrome.runtime.getURL('popup.html');
      await chrome.tabs.create({ url: targetUrl });
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'GET_TAB_MEDIA_COUNT') {
    (async () => {
      const tabId = typeof msg.tabId === 'number' ? msg.tabId : sender.tab?.id ?? -1;
      if (tabId < 0) {
        sendResponse({ ok: true, count: 0 });
        return;
      }
      const state = await getTabState(tabId);
      const count = state.items.filter((it) => !it.isAdOrPreview).length;
      sendResponse({ ok: true, count });
    })();
    return true;
  }

  if (msg.type === 'GET_TAB_MEDIA') {
    (async () => {
      const state = await getTabState(msg.tabId);
      sendResponse({ ok: true, state });
    })();
    return true;
  }

  if (msg.type === 'CLEAR_TAB_MEDIA') {
    (async () => {
      await clearTabState(msg.tabId, msg.pageUrl || '', msg.pageTitle || '');
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'START_DOWNLOAD_JOB') {
    (async () => {
      const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      await sessionStore.set({ [`${JOB_PREFIX}${jobId}`]: msg.job });
      const url = chrome.runtime.getURL(`downloader.html?job=${encodeURIComponent(jobId)}`);
      await chrome.tabs.create({ url });
      sendResponse({ ok: true, jobId });
    })();
    return true;
  }

  if (msg.type === 'GET_DOWNLOAD_JOB') {
    (async () => {
      const key = `${JOB_PREFIX}${msg.jobId}`;
      const res = await sessionStore.get(key);
      sendResponse({ ok: true, job: res[key] || null });
    })();
    return true;
  }

  return false;
});
