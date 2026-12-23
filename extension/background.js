import {
  extractResolutionFromText,
  isLikelyAdOrPreviewUrl,
  isLikelyAudioPlaylist,
  normalizePageKey,
} from './lib/m3u8-parser.js';

const sessionStore = chrome.storage.session || chrome.storage.local;
const TAB_PREFIX = 'tab_media_';
const QUEUE_STORAGE_KEY = 'dl_queue_state_v2';
const KEEPALIVE_ALARM = 'dl_keepalive_alarm';

const tabMemory = new Map();
const writeQueue = new Map();
const activeDnrRules = new Set();

let queueState = {
  activeJob: null,
  queue: [],
  recent: [],
};
let queueLoadedPromise = null;
let fallbackTabId = null;

function getStorageKey(tabId) {
  return `${TAB_PREFIX}${tabId}`;
}

async function ensureQueueLoaded() {
  if (!queueLoadedPromise) {
    queueLoadedPromise = (async () => {
      const res = await chrome.storage.local.get(QUEUE_STORAGE_KEY);
      if (res[QUEUE_STORAGE_KEY]) {
        queueState = {
          activeJob: res[QUEUE_STORAGE_KEY].activeJob || null,
          queue: Array.isArray(res[QUEUE_STORAGE_KEY].queue) ? res[QUEUE_STORAGE_KEY].queue : [],
          recent: Array.isArray(res[QUEUE_STORAGE_KEY].recent) ? res[QUEUE_STORAGE_KEY].recent : [],
        };
      }
    })();
  }
  return queueLoadedPromise;
}

let lastQueuePersist = 0;
function persistQueue(force = true) {
  const now = Date.now();
  if (!force && now - lastQueuePersist < 1500) return;
  lastQueuePersist = now;
  chrome.storage.local.set({ [QUEUE_STORAGE_KEY]: queueState }).catch(() => {});
}

function broadcastQueueState() {
  chrome.runtime.sendMessage({ type: 'QUEUE_STATE_UPDATED', state: queueState }).catch(() => {});
}

function startKeepAlive() {
  try {
    chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
  } catch {
    // ignore
  }
}

function stopKeepAlive() {
  try {
    chrome.alarms.clear(KEEPALIVE_ALARM);
  } catch {
    // ignore
  }
}

function isJobRunning(job) {
  return Boolean(
    job &&
      ['starting', 'downloading', 'downloading_audio', 'muxing', 'saving'].includes(job.status)
  );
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

async function applyDnrReferer(pageUrl, targetUrls) {
  if (!pageUrl || !/^https?:\/\//i.test(pageUrl)) return null;
  if (!chrome.declarativeNetRequest?.updateSessionRules) return null;

  try {
    const origin = new URL(pageUrl).origin;
    const domains = [
      ...new Set(
        (targetUrls || [])
          .filter(Boolean)
          .map((u) => {
            try {
              return new URL(u).hostname;
            } catch {
              return '';
            }
          })
          .filter(Boolean)
      ),
    ];
    if (domains.length === 0) return null;

    const ruleId = 10000 + Math.floor(Math.random() * 900000);
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [
        {
          id: ruleId,
          priority: 1,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [
              { header: 'Referer', operation: 'set', value: pageUrl },
              { header: 'Origin', operation: 'set', value: origin },
            ],
          },
          condition: {
            initiatorDomains: [chrome.runtime.id],
            requestDomains: domains,
            resourceTypes: ['xmlhttprequest', 'other', 'media'],
          },
        },
      ],
    });
    activeDnrRules.add(ruleId);
    return ruleId;
  } catch {
    return null;
  }
}

async function removeDnrReferer(ruleId) {
  if (ruleId === null || ruleId === undefined) return;
  activeDnrRules.delete(ruleId);
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
  } catch {
    // ignore
  }
}

async function clearAllDnrRules() {
  if (activeDnrRules.size === 0) return;
  const ids = [...activeDnrRules];
  activeDnrRules.clear();
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids });
  } catch {
    // ignore
  }
}

async function ensureOffscreenEngine() {
  if (!chrome.offscreen?.createDocument) {
    return false;
  }
  try {
    if (chrome.offscreen.hasDocument) {
      const exists = await chrome.offscreen.hasDocument();
      if (exists) return true;
    }
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Tải đa luồng, gộp HLS sang MP4 bằng FFmpeg WASM và tạo Blob tải xuống chạy ngầm.',
    });
    return true;
  } catch (err) {
    if (String(err?.message || '').includes('Only a single offscreen')) {
      return true;
    }
    return false;
  }
}

async function dispatchJobToEngine(job) {
  const hasOffscreen = await ensureOffscreenEngine();
  if (hasOffscreen) {
    for (let i = 0; i < 6; i++) {
      const ok = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'OFFSCREEN_PING' }, (res) => {
          resolve(Boolean(!chrome.runtime.lastError && res?.ok));
        });
      });
      if (ok) break;
      await new Promise((r) => setTimeout(r, 120));
    }

    chrome.runtime.sendMessage({ type: 'OFFSCREEN_START_JOB', job }).catch(() => {});
    return;
  }

  const url = chrome.runtime.getURL(`downloader.html?job=${encodeURIComponent(job.id)}`);
  if (fallbackTabId !== null) {
    try {
      await chrome.tabs.update(fallbackTabId, { url, active: false });
      return;
    } catch {
      fallbackTabId = null;
    }
  }
  const tab = await chrome.tabs.create({ url, active: false });
  fallbackTabId = tab.id;
}

async function pushToRecent(job) {
  const summary = {
    ...job,
    finishedAt: Date.now(),
  };
  queueState.recent = [summary, ...queueState.recent.filter((j) => j.id !== job.id)].slice(0, 5);
}

async function startNextFromQueue() {
  await ensureQueueLoaded();
  if (isJobRunning(queueState.activeJob)) return;
  if (queueState.queue.length === 0) {
    stopKeepAlive();
    persistQueue(true);
    broadcastQueueState();
    return;
  }

  const next = queueState.queue.shift();
  next.status = 'starting';
  next.stageText = 'Đang khởi tạo...';
  next.percent = 0;
  next.bytesDone = 0;
  next.bytesTotal = 0;
  next.speedBps = 0;
  next.error = '';
  next.segmentProgress = new Array(Math.max(1, Number(next.parts) || 4)).fill(0);

  queueState.activeJob = next;
  startKeepAlive();
  persistQueue(true);
  broadcastQueueState();

  await dispatchJobToEngine(next);
}

async function cleanupInterruptedJobsOnStartup() {
  await ensureQueueLoaded();
  if (isJobRunning(queueState.activeJob)) {
    queueState.activeJob.status = 'error';
    queueState.activeJob.stageText = 'Bị gián đoạn';
    queueState.activeJob.error = 'Trình duyệt đã đóng/ngắt tiến trình trước đó — đã dọn tạm. Bấm Thử lại để tải lại.';
    queueState.activeJob.speedBps = 0;
    queueState.activeJob.segmentProgress = new Array(
      Math.max(1, Number(queueState.activeJob.parts) || 1)
    ).fill(0);
    await pushToRecent(queueState.activeJob);
    queueState.activeJob = null;
    persistQueue(true);
  }
  await clearAllDnrRules();
  stopKeepAlive();
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  await ensureQueueLoaded();
  if (isJobRunning(queueState.activeJob)) {
    chrome.runtime.getPlatformInfo(() => {});
  } else {
    stopKeepAlive();
  }
});

chrome.runtime.onStartup.addListener(async () => {
  const all = await sessionStore.get(null);
  const staleKeys = Object.keys(all).filter((k) => k.startsWith(TAB_PREFIX));
  if (staleKeys.length > 0) {
    await sessionStore.remove(staleKeys);
  }
  tabMemory.clear();
  await cleanupInterruptedJobsOnStartup();
});

chrome.runtime.onInstalled.addListener(async () => {
  await cleanupInterruptedJobsOnStartup();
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
  if (tabId === fallbackTabId) fallbackTabId = null;
  tabMemory.delete(tabId);
  writeQueue.delete(tabId);
  await sessionStore.remove(getStorageKey(tabId));
});

async function inspectPlayersInTab(tabId) {
  const emptyInfo = {
    mainVideoSrcs: [],
    previewVideoSrcs: [],
    posterUrl: '',
    snapshotDataUrl: '',
    mainDuration: 0,
    mainFrameId: -1,
  };
  if (!chrome.scripting?.executeScript || tabId < 0) return emptyInfo;

  const collector = () => {
    function isBlack(canvas) {
      try {
        const tmp = document.createElement('canvas');
        tmp.width = 48;
        tmp.height = 27;
        const tctx = tmp.getContext('2d');
        tctx.drawImage(canvas, 0, 0, 48, 27);
        const data = tctx.getImageData(0, 0, 48, 27).data;
        let total = 0;
        let bright = 0;
        for (let i = 0; i < data.length; i += 4) {
          const l = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
          total += l;
          if (l > 28) bright++;
        }
        return total / (48 * 27) < 14 && bright / (48 * 27) < 0.08;
      } catch {
        return false;
      }
    }

    const videos = [...document.querySelectorAll('video')];
    const items = [];

    for (const v of videos) {
      const rect = v.getBoundingClientRect();
      const area = Math.max(0, rect.width) * Math.max(0, rect.height);
      const srcs = [];
      if (v.currentSrc && /^https?:\/\//i.test(v.currentSrc)) srcs.push(v.currentSrc);
      if (v.src && /^https?:\/\//i.test(v.src) && !srcs.includes(v.src)) srcs.push(v.src);
      for (const s of v.querySelectorAll('source[src]')) {
        if (s.src && /^https?:\/\//i.test(s.src) && !srcs.includes(s.src)) {
          srcs.push(s.src);
        }
      }

      const dur = Number.isFinite(v.duration) ? v.duration : 0;
      const inAdOrPreview = Boolean(
        v.closest(
          '[class*="preview" i], [id*="preview" i], [class*="thumb" i], [class*="teaser" i], [class*="advert" i], [class*="ad-container" i]'
        )
      );
      const isTinyOrHover =
        (rect.width > 0 && rect.width < 200) ||
        (rect.height > 0 && rect.height < 120) ||
        (v.loop && v.muted && dur > 0 && dur <= 25) ||
        (dur > 0 && dur <= 25 && inAdOrPreview);

      let poster = '';
      if (v.poster && /^https?:\/\//i.test(v.poster)) poster = v.poster;

      let snapshot = '';
      if (!isTinyOrHover && v.readyState >= 2 && v.videoWidth >= 160 && v.videoHeight >= 90) {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = 224;
          canvas.height = Math.max(100, Math.round((v.videoHeight / v.videoWidth) * 224));
          const ctx = canvas.getContext('2d');
          ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
          if (!isBlack(canvas)) {
            snapshot = canvas.toDataURL('image/jpeg', 0.78);
          }
        } catch {
          // CORS-tainted
        }
      }

      items.push({
        area,
        dur,
        paused: v.paused,
        srcs,
        poster,
        snapshot,
        isTinyOrHover,
        inAdOrPreview,
      });
    }

    const ogImg =
      document.querySelector('meta[property="og:image"]')?.content ||
      document.querySelector('meta[name="twitter:image"]')?.content ||
      '';

    return {
      isTop: window === window.top,
      ogImage: /^https?:\/\//i.test(ogImg) ? ogImg : '',
      items,
    };
  };

  let results = [];
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: collector,
    });
  } catch {
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: false },
        func: collector,
      });
    } catch {
      return emptyInfo;
    }
  }

  let bestVideo = null;
  let bestFrameId = -1;
  let topOgImage = '';
  const previewVideoSrcs = new Set();

  for (const r of results || []) {
    const data = r?.result;
    if (!data) continue;
    if (data.isTop && data.ogImage) topOgImage = data.ogImage;

    for (const v of data.items || []) {
      if (v.isTinyOrHover || v.inAdOrPreview) {
        for (const s of v.srcs) previewVideoSrcs.add(s);
        continue;
      }
      const score =
        v.area +
        (v.dur > 25 ? 250000 : 0) +
        (!v.paused ? 150000 : 0) +
        (v.srcs.length > 0 ? 50000 : 0);
      if (!bestVideo || score > bestVideo._score) {
        bestVideo = { ...v, _score: score };
        bestFrameId = typeof r.frameId === 'number' ? r.frameId : -1;
      }
    }
  }

  return {
    mainVideoSrcs: bestVideo ? bestVideo.srcs : [],
    previewVideoSrcs: [...previewVideoSrcs],
    posterUrl: bestVideo?.poster || topOgImage || '',
    snapshotDataUrl: bestVideo?.snapshot || '',
    mainDuration: bestVideo?.dur || 0,
    mainFrameId: bestFrameId,
  };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;

  if (msg.type === 'GET_MY_TAB_ID') {
    sendResponse({ ok: true, tabId: sender.tab?.id ?? -1 });
    return false;
  }

  if (msg.type === 'GET_SOURCE_TAB_INFO') {
    (async () => {
      try {
        const tabId =
          typeof msg.tabId === 'number' && msg.tabId >= 0
            ? msg.tabId
            : (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
        if (typeof tabId !== 'number' || tabId < 0) {
          sendResponse({ ok: true, tab: null });
          return;
        }
        const tab = await chrome.tabs.get(tabId);
        sendResponse({
          ok: true,
          tab: { id: tab.id, url: tab.url || '', title: tab.title || '' },
        });
      } catch {
        sendResponse({ ok: true, tab: null });
      }
    })();
    return true;
  }

  if (msg.type === 'INSPECT_PAGE_PLAYERS') {
    (async () => {
      const info = await inspectPlayersInTab(msg.tabId);
      sendResponse({ ok: true, info });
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

  // ---- Queue & Download Orchestration ----
  if (msg.type === 'GET_QUEUE_STATE') {
    (async () => {
      await ensureQueueLoaded();
      sendResponse({ ok: true, state: queueState });
    })();
    return true;
  }

  if (msg.type === 'ENQUEUE_DOWNLOAD') {
    (async () => {
      await ensureQueueLoaded();
      const job = {
        ...msg.job,
        id: `dl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        status: 'queued',
        stageText: 'Đang chờ đến lượt...',
        percent: 0,
        bytesDone: 0,
        bytesTotal: 0,
        speedBps: 0,
        error: '',
        segmentProgress: new Array(Math.max(1, Number(msg.job?.parts) || 4)).fill(0),
        createdAt: Date.now(),
      };
      queueState.queue.push(job);
      persistQueue(true);
      broadcastQueueState();
      await startNextFromQueue();
      sendResponse({ ok: true, jobId: job.id });
    })();
    return true;
  }

  if (msg.type === 'REMOVE_FROM_QUEUE') {
    (async () => {
      await ensureQueueLoaded();
      queueState.queue = queueState.queue.filter((j) => j.id !== msg.jobId);
      persistQueue(true);
      broadcastQueueState();
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'REMOVE_RECENT_JOB') {
    (async () => {
      await ensureQueueLoaded();
      queueState.recent = queueState.recent.filter((j) => j.id !== msg.jobId);
      if (queueState.activeJob?.id === msg.jobId && !isJobRunning(queueState.activeJob)) {
        queueState.activeJob = null;
      }
      persistQueue(true);
      broadcastQueueState();
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'CANCEL_ACTIVE_JOB') {
    (async () => {
      await ensureQueueLoaded();
      if (queueState.activeJob?.id === msg.jobId) {
        chrome.runtime.sendMessage({ type: 'OFFSCREEN_CANCEL_JOB', jobId: msg.jobId }).catch(() => {});
        queueState.activeJob.status = 'cancelled';
        queueState.activeJob.stageText = 'Đã hủy';
        queueState.activeJob.speedBps = 0;
        queueState.activeJob.error = 'Đã hủy và dọn bộ nhớ tạm.';
        queueState.activeJob.segmentProgress = new Array(
          Math.max(1, Number(queueState.activeJob.parts) || 1)
        ).fill(0);
        await pushToRecent(queueState.activeJob);
        queueState.activeJob = null;
        stopKeepAlive();
        persistQueue(true);
        broadcastQueueState();
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'RETRY_JOB') {
    (async () => {
      await ensureQueueLoaded();
      let target = null;
      if (queueState.activeJob?.id === msg.jobId) {
        target = queueState.activeJob;
        queueState.activeJob = null;
      } else {
        target = queueState.recent.find((j) => j.id === msg.jobId);
        queueState.recent = queueState.recent.filter((j) => j.id !== msg.jobId);
      }

      if (target) {
        const retryCopy = {
          ...target,
          id: `dl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          status: 'queued',
          stageText: 'Đang thử lại...',
          percent: 0,
          bytesDone: 0,
          bytesTotal: 0,
          speedBps: 0,
          error: '',
          segmentProgress: new Array(Math.max(1, Number(target.parts) || 4)).fill(0),
        };
        queueState.queue.unshift(retryCopy);
        persistQueue(true);
        broadcastQueueState();
        await startNextFromQueue();
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  // ---- Engine RPCs ----
  if (msg.type === 'ENGINE_GET_JOB') {
    (async () => {
      await ensureQueueLoaded();
      const job =
        queueState.activeJob?.id === msg.jobId
          ? queueState.activeJob
          : queueState.queue.find((j) => j.id === msg.jobId) || null;
      sendResponse({ ok: true, job });
    })();
    return true;
  }

  if (msg.type === 'ENGINE_APPLY_REFERER') {
    (async () => {
      const ruleId = await applyDnrReferer(msg.pageUrl, msg.targetUrls);
      sendResponse({ ok: true, ruleId });
    })();
    return true;
  }

  if (msg.type === 'ENGINE_REMOVE_REFERER') {
    (async () => {
      await removeDnrReferer(msg.ruleId);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'ENGINE_SAVE_BLOB') {
    (async () => {
      try {
        await chrome.downloads.download({
          url: msg.url,
          filename: msg.filename,
          saveAs: false,
        });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (msg.type === 'ENGINE_JOB_PROGRESS') {
    (async () => {
      await ensureQueueLoaded();
      if (queueState.activeJob?.id === msg.jobId) {
        Object.assign(queueState.activeJob, msg.patch);
        persistQueue(false);
        broadcastQueueState();
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'ENGINE_JOB_DONE') {
    (async () => {
      await ensureQueueLoaded();
      if (queueState.activeJob?.id === msg.jobId) {
        queueState.activeJob.status = 'completed';
        queueState.activeJob.stageText = 'Hoàn tất!';
        queueState.activeJob.percent = 100;
        queueState.activeJob.bytesDone = msg.size || queueState.activeJob.bytesDone;
        queueState.activeJob.bytesTotal = msg.size || queueState.activeJob.bytesTotal;
        queueState.activeJob.speedBps = 0;
        queueState.activeJob.segmentProgress = new Array(
          Math.max(1, queueState.activeJob.segmentProgress?.length || 1)
        ).fill(100);
        await pushToRecent(queueState.activeJob);
        queueState.activeJob = null;
        persistQueue(true);
        broadcastQueueState();
        setTimeout(() => {
          startNextFromQueue();
        }, 400);
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'ENGINE_JOB_ERROR' || msg.type === 'ENGINE_JOB_CANCELLED') {
    (async () => {
      await ensureQueueLoaded();
      if (queueState.activeJob?.id === msg.jobId) {
        queueState.activeJob.status =
          msg.type === 'ENGINE_JOB_CANCELLED' ? 'cancelled' : 'error';
        queueState.activeJob.stageText =
          msg.type === 'ENGINE_JOB_CANCELLED' ? 'Đã hủy' : 'Tải lỗi';
        queueState.activeJob.error = msg.error || 'Lỗi không xác định';
        queueState.activeJob.speedBps = 0;
        queueState.activeJob.segmentProgress = new Array(
          Math.max(1, Number(queueState.activeJob.parts) || 1)
        ).fill(0);
        await pushToRecent(queueState.activeJob);
        queueState.activeJob = null;
        stopKeepAlive();
        persistQueue(true);
        broadcastQueueState();
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  return false;
});