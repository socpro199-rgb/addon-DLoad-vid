import {
  MIN_MAIN_DURATION_SECONDS,
  formatBytes,
  formatDuration,
  isLikelyAdOrPreviewUrl,
  parseMasterPlaylist,
  parseMediaPlaylist,
  sanitizeFilename,
} from './lib/m3u8-parser.js';

const BUBBLE_ENABLED_KEY = 'floatingBubbleEnabled';

const tabTitleEl = document.getElementById('tabTitle');
const mediaListEl = document.getElementById('mediaList');
const downloadsSectionEl = document.getElementById('downloadsSection');
const statusTextEl = document.getElementById('statusText');
const refreshBtn = document.getElementById('refreshBtn');
const closeBtn = document.getElementById('closeBtn');
const clearBtn = document.getElementById('clearBtn');
const toggleFilteredBtn = document.getElementById('toggleFilteredBtn');
const bubbleToggleBtn = document.getElementById('bubbleToggleBtn');
const threadBtns = [...document.querySelectorAll('.thread-btn')];

const urlParams = new URLSearchParams(location.search);
const isEmbedded = urlParams.get('embedded') === '1';
const rawSourceTab = urlParams.get('sourceTab');
const lockedSourceTabId =
  rawSourceTab !== null && /^\d+$/.test(rawSourceTab) ? Number(rawSourceTab) : null;

if (isEmbedded) {
  closeBtn.classList.remove('hidden');
  closeBtn.addEventListener('click', () => {
    try {
      window.parent.postMessage({ type: 'MOBILE_DL_CLOSE_POPUP' }, '*');
    } catch {
      window.close();
    }
  });
}

let activeTab = null;
let currentParts = 4;
let bubbleEnabled = true;
let currentTabState = null;
let queueState = { activeJob: null, queue: [], recent: [] };
let showFiltered = false;
let loadToken = 0;

let lastDownloadsLayoutKey = '';
let activeJobRefs = null;

const mediaMetaCache = new Map();
let activeThumbProbes = 0;
const thumbQueue = [];

function setStatus(text) {
  statusTextEl.textContent = text;
}

function getMp4ButtonLabel() {
  return currentParts === 1
    ? 'Tải MP4 (1 luồng)'
    : `Tải MP4 (${currentParts} phần)`;
}

function updateBubbleToggleUI() {
  bubbleToggleBtn.classList.toggle('on', bubbleEnabled);
  bubbleToggleBtn.textContent = bubbleEnabled ? 'Đang BẬT' : 'Đang TẮT';
}

function updateThreadUI() {
  for (const btn of threadBtns) {
    btn.classList.toggle('active', Number(btn.dataset.parts) === currentParts);
  }
  for (const btn of mediaListEl.querySelectorAll('.dl-btn-mp4-direct')) {
    btn.textContent = getMp4ButtonLabel();
  }
}

async function initSettings() {
  const res = await chrome.storage.local.get(['downloadParts', BUBBLE_ENABLED_KEY]);
  const saved = Number(res.downloadParts);
  if ([1, 2, 4, 6, 8].includes(saved)) {
    currentParts = saved;
  }
  bubbleEnabled = typeof res[BUBBLE_ENABLED_KEY] === 'boolean' ? res[BUBBLE_ENABLED_KEY] : true;
  updateThreadUI();
  updateBubbleToggleUI();
}

bubbleToggleBtn.addEventListener('click', async () => {
  bubbleEnabled = !bubbleEnabled;
  updateBubbleToggleUI();
  await chrome.storage.local.set({ [BUBBLE_ENABLED_KEY]: bubbleEnabled });
  setStatus(
    bubbleEnabled
      ? 'Đã BẬT bong bóng mở nhanh trên mọi tab'
      : 'Đã TẮT bong bóng mở nhanh trên mọi tab'
  );
});

for (const btn of threadBtns) {
  btn.addEventListener('click', async () => {
    currentParts = Number(btn.dataset.parts);
    updateThreadUI();
    await chrome.storage.local.set({ downloadParts: currentParts });
    setStatus(
      currentParts === 1
        ? 'Đã chọn tải 1 luồng duy nhất'
        : `Đã chọn tải song song ${currentParts} luồng`
    );
  });
}

toggleFilteredBtn.addEventListener('click', () => {
  showFiltered = !showFiltered;
  if (currentTabState) {
    renderItems(currentTabState, ++loadToken);
  }
});

// ---- Unified Background Download & Queue UI (IDM-style segmented bar) ----
function getJobStatsTexts(job) {
  const pct = Math.max(0, Math.min(100, Number(job.percent) || 0)).toFixed(1);
  const sizeStr =
    job.bytesTotal > 0
      ? `${formatBytes(job.bytesDone)} / ${formatBytes(job.bytesTotal)}`
      : formatBytes(job.bytesDone);
  const leftText = `${pct}% • ${sizeStr}`;
  const rightText =
    job.speedBps > 0
      ? `${formatBytes(job.speedBps)}/s • ${job.resolution || job.kind?.toUpperCase() || ''}`
      : `${job.resolution || ''} • ${Number(job.parts) || 1} luồng`;
  return { leftText, rightText };
}

function getSegmentArray(job) {
  if (Array.isArray(job.segmentProgress) && job.segmentProgress.length > 0) {
    return job.segmentProgress;
  }
  return [Number(job.percent) || 0];
}

function buildIdmBar(job) {
  const bar = document.createElement('div');
  bar.className = 'idm-bar';
  if (job.status === 'completed') bar.classList.add('done');
  if (job.status === 'error' || job.status === 'cancelled') bar.classList.add('error');

  const fills = [];
  for (const val of getSegmentArray(job)) {
    const seg = document.createElement('div');
    seg.className = 'idm-seg';
    const fill = document.createElement('div');
    fill.className = 'idm-seg-fill';
    fill.style.width = `${Math.max(0, Math.min(100, Number(val) || 0)).toFixed(1)}%`;
    seg.appendChild(fill);
    bar.appendChild(seg);
    fills.push(fill);
  }

  return { bar, fills };
}

function renderJobCard(job, isActive) {
  const card = document.createElement('div');
  card.className = `dl-panel-card status-${job.status}`;

  const top = document.createElement('div');
  top.className = 'dl-panel-top';

  const title = document.createElement('div');
  title.className = 'dl-panel-title';
  title.textContent = `${job.title || 'video'}.mp4`;

  const pill = document.createElement('span');
  pill.className = 'dl-stage-pill';
  if (job.status === 'completed') pill.classList.add('ok');
  if (job.status === 'error' || job.status === 'cancelled') pill.classList.add('err');
  pill.textContent = job.stageText || job.status;

  top.appendChild(title);
  top.appendChild(pill);
  card.appendChild(top);

  const { bar, fills } = buildIdmBar(job);
  card.appendChild(bar);

  const stats = document.createElement('div');
  stats.className = 'dl-stats-row';
  const { leftText, rightText } = getJobStatsTexts(job);

  const leftSpan = document.createElement('span');
  leftSpan.textContent = leftText;
  const rightSpan = document.createElement('span');
  rightSpan.textContent = rightText;
  stats.appendChild(leftSpan);
  stats.appendChild(rightSpan);
  card.appendChild(stats);

  if (job.error) {
    const errDiv = document.createElement('div');
    errDiv.className = 'dl-error-msg';
    errDiv.textContent = job.error;
    card.appendChild(errDiv);
  }

  const actions = document.createElement('div');
  actions.className = 'dl-actions-row';

  if (
    isActive &&
    ['starting', 'downloading', 'downloading_audio', 'muxing', 'saving'].includes(job.status)
  ) {
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'mini-btn danger';
    cancelBtn.textContent = '✕ Hủy tải';
    cancelBtn.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'CANCEL_ACTIVE_JOB', jobId: job.id });
    });
    actions.appendChild(cancelBtn);
  } else {
    if (job.status === 'error' || job.status === 'cancelled') {
      const retryBtn = document.createElement('button');
      retryBtn.className = 'mini-btn retry';
      retryBtn.textContent = '↻ Thử lại';
      retryBtn.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'RETRY_JOB', jobId: job.id });
      });
      actions.appendChild(retryBtn);
    }
    const delBtn = document.createElement('button');
    delBtn.className = 'mini-btn';
    delBtn.textContent = '🗑 Xóa';
    delBtn.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'REMOVE_RECENT_JOB', jobId: job.id });
    });
    actions.appendChild(delBtn);
  }

  card.appendChild(actions);

  return { card, pill, fills, leftSpan, rightSpan };
}

function computeDownloadsLayoutKey(state) {
  const activeKey = state.activeJob
    ? `${state.activeJob.id}:${state.activeJob.status}:${getSegmentArray(state.activeJob).length}:${state.activeJob.error ? 1 : 0}`
    : 'none';
  const queueKey = (state.queue || []).map((j) => j.id).join(',');
  const recentKey = (state.recent || [])
    .slice(0, 2)
    .map((j) => `${j.id}:${j.status}`)
    .join(',');
  return `${activeKey}|${queueKey}|${recentKey}`;
}

function updateActiveJobInPlace(job) {
  if (!activeJobRefs || !job) return false;
  const segs = getSegmentArray(job);
  if (segs.length !== activeJobRefs.fills.length) return false;

  activeJobRefs.pill.textContent = job.stageText || job.status;
  for (let i = 0; i < segs.length; i++) {
    activeJobRefs.fills[i].style.width = `${Math.max(0, Math.min(100, Number(segs[i]) || 0)).toFixed(1)}%`;
  }
  const { leftText, rightText } = getJobStatsTexts(job);
  activeJobRefs.leftSpan.textContent = leftText;
  activeJobRefs.rightSpan.textContent = rightText;
  return true;
}

function renderDownloadsPanel() {
  const { activeJob, queue, recent } = queueState || {
    activeJob: null,
    queue: [],
    recent: [],
  };

  const hasContent = Boolean(activeJob) || queue.length > 0 || recent.length > 0;
  if (!hasContent) {
    lastDownloadsLayoutKey = '';
    activeJobRefs = null;
    downloadsSectionEl.classList.add('hidden');
    downloadsSectionEl.innerHTML = '';
    return;
  }

  const nextLayoutKey = computeDownloadsLayoutKey({ activeJob, queue, recent });
  if (nextLayoutKey === lastDownloadsLayoutKey && activeJob && updateActiveJobInPlace(activeJob)) {
    return;
  }
  if (nextLayoutKey === lastDownloadsLayoutKey && !activeJob) {
    return;
  }

  lastDownloadsLayoutKey = nextLayoutKey;
  activeJobRefs = null;
  downloadsSectionEl.classList.remove('hidden');
  downloadsSectionEl.innerHTML = '';

  if (activeJob) {
    const rendered = renderJobCard(activeJob, true);
    activeJobRefs = rendered;
    downloadsSectionEl.appendChild(rendered.card);
  }

  if (queue.length > 0) {
    const qBox = document.createElement('div');
    qBox.className = 'queue-box';

    const qHead = document.createElement('div');
    qHead.className = 'queue-heading';
    qHead.textContent = `Hàng đợi chờ tải (${queue.length})`;
    qBox.appendChild(qHead);

    queue.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = 'queue-item';

      const info = document.createElement('div');
      info.className = 'queue-info';

      const t = document.createElement('div');
      t.className = 'queue-title';
      t.textContent = `${idx + 1}. ${item.title || 'video'}.mp4`;

      const sub = document.createElement('div');
      sub.className = 'queue-sub';
      sub.textContent = `${item.resolution || item.kind?.toUpperCase() || ''} • ${
        Number(item.parts) || 1
      } luồng • ${item.videoUrl}`;

      info.appendChild(t);
      info.appendChild(sub);

      const delBtn = document.createElement('button');
      delBtn.className = 'queue-del-btn';
      delBtn.textContent = '✕ Xóa';
      delBtn.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'REMOVE_FROM_QUEUE', jobId: item.id });
      });

      row.appendChild(info);
      row.appendChild(delBtn);
      qBox.appendChild(row);
    });

    downloadsSectionEl.appendChild(qBox);
  }

  for (const job of recent.slice(0, 2)) {
    downloadsSectionEl.appendChild(renderJobCard(job, false).card);
  }
}

async function loadQueueState() {
  chrome.runtime.sendMessage({ type: 'GET_QUEUE_STATE' }, (res) => {
    if (res?.ok && res.state) {
      queueState = res.state;
      renderDownloadsPanel();
    }
  });
}

// ---- Video Detection & Thumbnail Logic ----
async function fetchManifest(url) {
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

function createBadge(text, cls) {
  const span = document.createElement('span');
  span.className = `badge ${cls}`;
  span.textContent = text;
  return span;
}

function startDownload(payload) {
  const title = sanitizeFilename(activeTab?.title || currentTabState?.pageTitle || 'video');
  const candidateAudioUrls = getCandidateAudioUrls();
  chrome.runtime.sendMessage(
    {
      type: 'ENQUEUE_DOWNLOAD',
      job: {
        ...payload,
        title,
        parts: currentParts,
        pageUrl: activeTab?.url || currentTabState?.pageUrl || '',
        tabId: activeTab?.id ?? -1,
        candidateAudioUrls,
      },
    },
    (res) => {
      if (chrome.runtime.lastError || !res?.ok) {
        setStatus('Không thể thêm vào trình tải');
        return;
      }
      setStatus(
        queueState.activeJob
          ? 'Đã thêm vào hàng đợi chờ đến lượt tải!'
          : 'Đang tải ngầm (có thể thu gọn popup hoặc đổi tab)'
      );
      loadQueueState();
    }
  );
}

function getCandidateAudioUrls() {
  if (!currentTabState?.items) return [];
  return currentTabState.items
    .filter((it) => it.type === 'm3u8' && it.isAudioHint)
    .map((it) => it.url);
}

function urlsLikelyMatch(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    if (ua.origin !== ub.origin) return false;
    if (
      ua.pathname === ub.pathname &&
      ua.pathname.length > 14 &&
      !/\/(index|master|playlist)\.(m3u8|mp4)$/i.test(ua.pathname)
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function urlMatchesList(url, list) {
  return Array.isArray(list) && list.some((entry) => urlsLikelyMatch(url, entry));
}

function isCanvasMostlyBlack(canvas) {
  try {
    const sampleW = 48;
    const sampleH = 27;
    const tmp = document.createElement('canvas');
    tmp.width = sampleW;
    tmp.height = sampleH;
    const tctx = tmp.getContext('2d');
    tctx.drawImage(canvas, 0, 0, sampleW, sampleH);
    const { data } = tctx.getImageData(0, 0, sampleW, sampleH);
    let totalLuma = 0;
    let brightPixels = 0;
    const pixels = sampleW * sampleH;
    for (let i = 0; i < data.length; i += 4) {
      const luma = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      totalLuma += luma;
      if (luma > 28) brightPixels++;
    }
    return totalLuma / pixels < 14 && brightPixels / pixels < 0.08;
  } catch {
    return false;
  }
}

function inspectPagePlayers(tabId) {
  const emptyInfo = {
    mainVideoSrcs: [],
    previewVideoSrcs: [],
    posterUrl: '',
    snapshotDataUrl: '',
    mainDuration: 0,
    mainFrameId: -1,
  };
  if (tabId < 0) return Promise.resolve(emptyInfo);
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'INSPECT_PAGE_PLAYERS', tabId }, (res) => {
      if (chrome.runtime.lastError || !res?.ok) {
        resolve(emptyInfo);
        return;
      }
      resolve(res.info || emptyInfo);
    });
  });
}

function enqueueThumbProbe(fn) {
  thumbQueue.push(fn);
  pumpThumbQueue();
}

function pumpThumbQueue() {
  while (activeThumbProbes < 2 && thumbQueue.length > 0) {
    const task = thumbQueue.shift();
    activeThumbProbes++;
    Promise.resolve()
      .then(task)
      .catch(() => {})
      .finally(() => {
        activeThumbProbes--;
        pumpThumbQueue();
      });
  }
}

function waitForEvent(target, eventName, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      target.removeEventListener(eventName, onOk);
      target.removeEventListener('error', onErr);
      resolve(ok);
    };
    const onOk = () => finish(true);
    const onErr = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    target.addEventListener(eventName, onOk, { once: true });
    target.addEventListener('error', onErr, { once: true });
  });
}

function drawFrameFromVideo(video) {
  const width = video.videoWidth || 0;
  const height = video.videoHeight || 0;
  if (width === 0 || height === 0) return { thumb: '', isBlack: true };

  try {
    const canvas = document.createElement('canvas');
    canvas.width = 224;
    canvas.height = Math.max(100, Math.round((height / width) * 224));
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const black = isCanvasMostlyBlack(canvas);
    return {
      thumb: black ? '' : canvas.toDataURL('image/jpeg', 0.78),
      isBlack: black,
    };
  } catch {
    return { thumb: '', isBlack: false, tainted: true };
  }
}

function cleanupVideoEl(video) {
  try {
    video.pause();
    video.removeAttribute('src');
    video.load();
  } catch {
    // ignore
  }
}

async function probeVideoFrame(url, { useCors = true, isSegmentBlob = false } = {}) {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  if (useCors && !isSegmentBlob) {
    video.crossOrigin = 'anonymous';
  }

  try {
    video.src = url;
    const loaded = await waitForEvent(video, 'loadedmetadata', 5500);
    if (!loaded) {
      return { duration: 0, width: 0, height: 0, thumb: '', error: true };
    }

    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    const width = video.videoWidth || 0;
    const height = video.videoHeight || 0;

    if ((!useCors && !isSegmentBlob) || width === 0 || height === 0) {
      return { duration, width, height, thumb: '' };
    }

    let targets = [];
    if (isSegmentBlob) {
      if (video.buffered.length > 0) {
        const start = video.buffered.start(0);
        const end = video.buffered.end(0);
        const span = Math.max(0, end - start);
        targets = [
          start + Math.min(0.6, span * 0.25),
          start + Math.min(1.8, span * 0.55),
          start + Math.min(2.8, span * 0.8),
        ];
      } else {
        targets = [0.2, 1.0, 2.0];
      }
    } else if (duration > 4) {
      targets = [
        Math.min(duration * 0.15, 25),
        Math.min(duration * 0.35, 90),
        Math.min(duration * 0.55, 180),
      ];
    } else {
      targets = [Math.min(0.5, duration * 0.4)];
    }

    for (const targetTime of targets) {
      try {
        video.currentTime = Math.max(0, targetTime);
      } catch {
        // continue
      }

      await Promise.race([
        waitForEvent(video, 'seeked', 3500),
        waitForEvent(video, 'loadeddata', 3500),
      ]);
      await new Promise((r) => setTimeout(r, 90));

      const frame = drawFrameFromVideo(video);
      if (frame.tainted) {
        return { duration, width, height, thumb: '' };
      }
      if (frame.thumb) {
        return { duration, width, height, thumb: frame.thumb };
      }
    }

    try {
      await video.play();
      await new Promise((r) => setTimeout(r, 180));
      video.pause();
      const frame = drawFrameFromVideo(video);
      if (frame.thumb) {
        return { duration, width, height, thumb: frame.thumb };
      }
    } catch {
      // ignore
    }

    return { duration, width, height, thumb: '' };
  } finally {
    cleanupVideoEl(video);
  }
}

async function getMp4MetaWithFallback(url) {
  const key = `mp4:${url}`;
  if (mediaMetaCache.has(key)) return mediaMetaCache.get(key);

  let meta = await probeVideoFrame(url, { useCors: true });
  if (meta.error) {
    meta = await probeVideoFrame(url, { useCors: false });
  }
  mediaMetaCache.set(key, meta);
  return meta;
}

async function extractFmp4ThumbnailFromMedia(media) {
  if (!media?.hasInitMap || !media.initMapUrl || !media.segments?.length) {
    return '';
  }

  let initBuf;
  try {
    const initRes = await fetch(media.initMapUrl, { credentials: 'include' });
    if (!initRes.ok) return '';
    initBuf = new Uint8Array(await initRes.arrayBuffer());
  } catch {
    return '';
  }

  const total = media.segments.length;
  const candidateGroups = [];
  if (total >= 8) {
    candidateGroups.push([Math.floor(total * 0.12)]);
    candidateGroups.push([Math.floor(total * 0.35)]);
    candidateGroups.push([Math.floor(total * 0.6)]);
  }
  if (total >= 2) {
    candidateGroups.push([0, 1]);
  } else {
    candidateGroups.push([0]);
  }

  const seen = new Set();
  for (const group of candidateGroups) {
    const gKey = group.join(',');
    if (seen.has(gKey)) continue;
    seen.add(gKey);

    const segBuffers = [];
    let ok = true;
    for (const idx of group) {
      try {
        const r = await fetch(media.segments[idx], { credentials: 'include' });
        if (!r.ok) {
          ok = false;
          break;
        }
        segBuffers.push(new Uint8Array(await r.arrayBuffer()));
      } catch {
        ok = false;
        break;
      }
    }
    if (!ok || segBuffers.length === 0) continue;

    const blob = new Blob([initBuf, ...segBuffers], { type: 'video/mp4' });
    const blobUrl = URL.createObjectURL(blob);
    try {
      const res = await probeVideoFrame(blobUrl, { useCors: false, isSegmentBlob: true });
      if (res.thumb) return res.thumb;
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
  }

  return '';
}

async function getHlsThumbnail(cacheKey, targetMedia) {
  if (mediaMetaCache.has(cacheKey)) {
    return mediaMetaCache.get(cacheKey);
  }
  const thumb = await extractFmp4ThumbnailFromMedia(targetMedia);
  mediaMetaCache.set(cacheKey, thumb);
  return thumb;
}

function setThumbImage(thumbBox, imgSrc, durationSec, placeholderText) {
  const existingImg = thumbBox.querySelector('.thumb-img');
  const placeholder = thumbBox.querySelector('.thumb-placeholder');
  if (imgSrc) {
    const img = existingImg || document.createElement('img');
    img.className = 'thumb-img';
    img.alt = 'Thumbnail';
    img.src = imgSrc;
    img.onerror = () => {
      img.remove();
      if (placeholder) placeholder.classList.remove('hidden');
    };
    if (!existingImg) thumbBox.prepend(img);
    if (placeholder) placeholder.classList.add('hidden');
  } else if (placeholder && placeholderText) {
    placeholder.textContent = placeholderText;
  }

  let durEl = thumbBox.querySelector('.thumb-dur');
  const formatted = formatDuration(durationSec);
  if (formatted) {
    if (!durEl) {
      durEl = document.createElement('span');
      durEl.className = 'thumb-dur';
      thumbBox.appendChild(durEl);
    }
    durEl.textContent = formatted;
  }
}

function createCardShell(item, playerInfo, isMainPlayer, filterReason) {
  const card = document.createElement('div');
  card.className = 'card';
  if (isMainPlayer) card.classList.add('is-main-player');
  if (filterReason) card.classList.add('is-filtered');

  const mediaRow = document.createElement('div');
  mediaRow.className = 'card-media';

  const thumbBox = document.createElement('div');
  thumbBox.className = 'thumb-box';
  const placeholder = document.createElement('div');
  placeholder.className = 'thumb-placeholder';
  placeholder.textContent = item.isAudioHint ? 'AUDIO' : 'Đang tách\nảnh...';
  thumbBox.appendChild(placeholder);

  if (playerInfo.snapshotDataUrl && isMainPlayer && !item.isAudioHint) {
    setThumbImage(thumbBox, playerInfo.snapshotDataUrl, playerInfo.mainDuration);
  }

  const infoCol = document.createElement('div');
  infoCol.className = 'card-info';

  const top = document.createElement('div');
  top.className = 'card-top';
  if (isMainPlayer) {
    top.appendChild(createBadge('PLAYER CHÍNH', 'badge-main'));
  }
  top.appendChild(
    createBadge(
      item.isAudioHint ? 'AUDIO M3U8' : item.type.toUpperCase(),
      item.isAudioHint ? 'badge-audio' : item.type === 'mp4' ? 'badge-mp4' : 'badge-m3u8'
    )
  );
  if (item.resolution) {
    top.appendChild(createBadge(item.resolution, 'badge-res'));
  }
  if (item.size > 0) {
    top.appendChild(createBadge(formatBytes(item.size), 'badge-res'));
  }
  if (filterReason) {
    top.appendChild(createBadge(filterReason, 'badge-filtered'));
  }

  const urlDiv = document.createElement('div');
  urlDiv.className = 'url-text';
  urlDiv.textContent = item.url;

  infoCol.appendChild(top);
  infoCol.appendChild(urlDiv);
  mediaRow.appendChild(thumbBox);
  mediaRow.appendChild(infoCol);
  card.appendChild(mediaRow);

  return { card, thumbBox, top };
}

function updateFilteredButton(count) {
  if (count <= 0 && !showFiltered) {
    toggleFilteredBtn.classList.add('hidden');
    return;
  }
  toggleFilteredBtn.classList.remove('hidden');
  toggleFilteredBtn.textContent = showFiltered
    ? `Ẩn link ngắn/phụ (${count})`
    : `Hiện link ẩn (${count})`;
}

async function analyzeItem(item, playerInfo) {
  const isMainPlayer =
    urlMatchesList(item.url, playerInfo.mainVideoSrcs) ||
    (playerInfo.mainFrameId > 0 && item.frameId === playerInfo.mainFrameId && !item.isAudioHint);

  let filterReason = '';
  if (!isMainPlayer) {
    if (item.isAdOrPreview || isLikelyAdOrPreviewUrl(item.url)) {
      filterReason = 'Quảng cáo / preview';
    } else if (urlMatchesList(item.url, playerInfo.previewVideoSrcs)) {
      filterReason = 'Video xem trước';
    } else if (item.type === 'mp4' && item.size > 0 && item.size < 400 * 1024) {
      filterReason = 'File quá nhỏ';
    }
  }

  const analysis = {
    item,
    isMainPlayer,
    filterReason,
    duration: 0,
    master: null,
    sampleMedia: null,
    media: null,
    fetchError: '',
  };

  if (item.type === 'm3u8' && (!filterReason || showFiltered)) {
    try {
      const text = await fetchManifest(item.url);
      const master = parseMasterPlaylist(text, item.url);
      if (master.isMaster) {
        analysis.master = master;
        const sampleVariant = master.variants[master.variants.length - 1] || master.variants[0];
        if (sampleVariant) {
          try {
            const subText = await fetchManifest(sampleVariant.url);
            const subMedia = parseMediaPlaylist(subText, sampleVariant.url);
            analysis.duration = subMedia.duration || 0;
            analysis.sampleMedia = subMedia;
            if (
              !isMainPlayer &&
              !item.isAudioHint &&
              subMedia.duration > 0 &&
              subMedia.duration < MIN_MAIN_DURATION_SECONDS
            ) {
              analysis.filterReason = `Ngắn (${formatDuration(subMedia.duration)})`;
            }
          } catch {
            // keep master
          }
        }
      } else {
        const media = parseMediaPlaylist(text, item.url);
        analysis.media = media;
        analysis.duration = media.duration || 0;
        if (
          !isMainPlayer &&
          !item.isAudioHint &&
          media.duration > 0 &&
          media.duration < MIN_MAIN_DURATION_SECONDS
        ) {
          analysis.filterReason = `Ngắn (${formatDuration(media.duration)})`;
        }
      }
    } catch (err) {
      analysis.fetchError = err.message;
    }
  }

  return analysis;
}

async function renderItems(state, token) {
  thumbQueue.length = 0;
  mediaListEl.innerHTML = '';

  const items = state?.items || [];
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent =
      'Chưa phát hiện link MP4 / M3U8 nào trong tab này. Hãy bấm phát video rồi nhấn nút làm mới (↻).';
    mediaListEl.appendChild(empty);
    updateFilteredButton(0);
    setStatus('0 link trong tab');
    return;
  }

  setStatus(`Đang lọc quảng cáo & phân tích ${items.length} link...`);

  const playerInfo = await inspectPagePlayers(activeTab?.id ?? -1);
  if (token !== loadToken) return;

  const analyzed = [];
  for (const item of [...items].reverse()) {
    if (token !== loadToken) return;
    analyzed.push(await analyzeItem(item, playerInfo));
  }
  if (token !== loadToken) return;

  const childVariantUrls = [];
  for (const a of analyzed) {
    if (a.master?.variants) {
      for (const v of a.master.variants) {
        childVariantUrls.push(v.url);
      }
    }
  }
  for (const a of analyzed) {
    if (!a.master && !a.filterReason && urlMatchesList(a.item.url, childVariantUrls)) {
      a.filterReason = 'Đã có trong DS trên';
    }
  }

  analyzed.sort((a, b) => {
    if (a.isMainPlayer !== b.isMainPlayer) return a.isMainPlayer ? -1 : 1;
    if (Boolean(a.master) !== Boolean(b.master)) return a.master ? -1 : 1;
    if (a.duration !== b.duration) return b.duration - a.duration;
    return (b.item.detectedAt || 0) - (a.item.detectedAt || 0);
  });

  const hasMasterWithAudio = analyzed.some(
    (a) => a.master?.variants?.some((v) => v.audioUrl)
  );
  for (const a of analyzed) {
    if (!a.filterReason && a.item.isAudioHint && hasMasterWithAudio) {
      a.filterReason = 'Audio phụ (đã gộp)';
    }
  }

  let hiddenCount = analyzed.filter((a) => Boolean(a.filterReason)).length;
  updateFilteredButton(hiddenCount);

  const toShow = showFiltered ? analyzed : analyzed.filter((a) => !a.filterReason);

  if (toShow.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = `Đã tự động lọc bỏ ${hiddenCount} link quảng cáo / video xem trước ngắn (< ${MIN_MAIN_DURATION_SECONDS} giây).`;
    if (hiddenCount > 0) {
      const btn = document.createElement('button');
      btn.className = 'btn-show-hidden';
      btn.textContent = `Hiện ${hiddenCount} link đã lọc`;
      btn.addEventListener('click', () => {
        showFiltered = true;
        renderItems(state, ++loadToken);
      });
      empty.appendChild(document.createElement('br'));
      empty.appendChild(btn);
    }
    mediaListEl.appendChild(empty);
    setStatus(`Đã lọc bỏ ${hiddenCount} link ngắn/phụ`);
    return;
  }

  for (const a of toShow) {
    const { item, isMainPlayer, filterReason, duration, master, sampleMedia, media, fetchError } = a;
    const { card, thumbBox, top } = createCardShell(item, playerInfo, isMainPlayer, filterReason);

    if (duration > 0) {
      setThumbImage(thumbBox, '', duration);
    }

    if (item.type === 'mp4') {
      const btn = document.createElement('button');
      btn.className = 'dl-btn full dl-btn-mp4-direct';
      btn.textContent = getMp4ButtonLabel();
      btn.addEventListener('click', () => {
        startDownload({
          kind: 'mp4',
          videoUrl: item.url,
          resolution: item.resolution || 'MP4',
        });
      });
      card.appendChild(btn);
      mediaListEl.appendChild(card);

      enqueueThumbProbe(async () => {
        if (token !== loadToken) return;
        const meta = await getMp4MetaWithFallback(item.url);
        if (token !== loadToken) return;

        if (
          !isMainPlayer &&
          !showFiltered &&
          meta.duration > 0 &&
          meta.duration < MIN_MAIN_DURATION_SECONDS
        ) {
          card.remove();
          hiddenCount++;
          updateFilteredButton(hiddenCount);
          setStatus(`Đã lọc bỏ ${hiddenCount} link ngắn/phụ`);
          return;
        }

        const fallbackPoster = playerInfo.snapshotDataUrl || playerInfo.posterUrl || '';
        const chosenThumb = meta.thumb || (isMainPlayer ? fallbackPoster : '');
        const label = meta.height ? `${meta.height}p` : item.resolution || 'MP4';
        setThumbImage(thumbBox, chosenThumb, meta.duration || duration, label);

        if (meta.width && meta.height && !item.resolution) {
          top.appendChild(createBadge(`${meta.height}p`, 'badge-res'));
        }
      });
      continue;
    }

    const infoWrap = document.createElement('div');
    infoWrap.className = 'variants';
    card.appendChild(infoWrap);

    if (master) {
      if (sampleMedia?.encrypted) {
        top.appendChild(createBadge('MÃ HÓA / DRM', 'badge-enc'));
        const warn = document.createElement('div');
        warn.className = 'variant-sub';
        warn.textContent = 'Stream này được mã hóa (#EXT-X-KEY), addon không hỗ trợ tải.';
        infoWrap.appendChild(warn);
      } else {
        for (const v of master.variants) {
          const row = document.createElement('div');
          row.className = 'variant-row';

          const info = document.createElement('div');
          info.className = 'variant-info';
          const resEl = document.createElement('div');
          resEl.className = 'variant-res';
          resEl.textContent = v.resolution ? `${v.label} (${v.resolution})` : v.label;

          const subEl = document.createElement('div');
          subEl.className = 'variant-sub';
          const parts = [];
          if (v.bandwidth) parts.push(`${Math.round(v.bandwidth / 1000)} kbps`);
          parts.push(v.audioUrl ? `Có audio tách rời (${v.audioName})` : 'Gộp sẵn / tự dò audio');
          subEl.textContent = parts.join(' • ');

          info.appendChild(resEl);
          info.appendChild(subEl);

          const dlBtn = document.createElement('button');
          dlBtn.className = 'dl-btn';
          dlBtn.textContent = 'Tải MP4';
          dlBtn.addEventListener('click', () => {
            startDownload({
              kind: 'm3u8',
              videoUrl: v.url,
              audioUrl: v.audioUrl || null,
              resolution: v.resolution || v.label,
            });
          });

          row.appendChild(info);
          row.appendChild(dlBtn);
          infoWrap.appendChild(row);
        }
      }
    } else if (media) {
      if (media.encrypted) {
        top.appendChild(createBadge('MÃ HÓA / DRM', 'badge-enc'));
        const warn = document.createElement('div');
        warn.className = 'variant-sub';
        warn.textContent = 'Stream này được mã hóa (#EXT-X-KEY), addon không hỗ trợ tải.';
        infoWrap.appendChild(warn);
      } else {
        const row = document.createElement('div');
        row.className = 'variant-row';
        const info = document.createElement('div');
        info.className = 'variant-info';
        const resEl = document.createElement('div');
        resEl.className = 'variant-res';
        resEl.textContent = item.isAudioHint
          ? 'Luồng âm thanh M3U8'
          : item.resolution || 'HLS Stream';

        const subEl = document.createElement('div');
        subEl.className = 'variant-sub';
        subEl.textContent = `${media.segments.length} phân đoạn${
          media.duration ? ` • ${formatDuration(media.duration)}` : ''
        }${media.hasInitMap ? ' • fMP4' : ' • TS'}`;

        info.appendChild(resEl);
        info.appendChild(subEl);

        const dlBtn = document.createElement('button');
        dlBtn.className = 'dl-btn';
        dlBtn.textContent = item.isAudioHint ? 'Tải riêng' : 'Tải MP4';
        dlBtn.addEventListener('click', () => {
          startDownload({
            kind: 'm3u8',
            videoUrl: item.url,
            audioUrl: null,
            resolution: item.resolution || 'HLS',
          });
        });

        row.appendChild(info);
        row.appendChild(dlBtn);
        infoWrap.appendChild(row);
      }
    } else {
      const dlBtn = document.createElement('button');
      dlBtn.className = 'dl-btn full';
      dlBtn.textContent = `Tải M3U8 (${fetchError || 'không xem trước được'})`;
      dlBtn.addEventListener('click', () => {
        startDownload({
          kind: 'm3u8',
          videoUrl: item.url,
          audioUrl: null,
          resolution: item.resolution || 'HLS',
        });
      });
      infoWrap.appendChild(dlBtn);
    }

    mediaListEl.appendChild(card);

    const thumbTargetMedia = sampleMedia || media;
    if (!item.isAudioHint && thumbTargetMedia && !thumbTargetMedia.encrypted) {
      enqueueThumbProbe(async () => {
        if (token !== loadToken) return;
        const extracted = await getHlsThumbnail(`hls:${item.url}`, thumbTargetMedia);
        if (token !== loadToken) return;

        const fallback = playerInfo.snapshotDataUrl || playerInfo.posterUrl || '';
        const finalImg = extracted || fallback;
        const label = item.resolution || 'HLS';
        setThumbImage(thumbBox, finalImg, duration, label);
      });
    } else {
      const fallback = playerInfo.snapshotDataUrl || playerInfo.posterUrl || '';
      setThumbImage(
        thumbBox,
        item.isAudioHint ? '' : fallback,
        duration,
        item.isAudioHint ? 'AUDIO' : 'HLS'
      );
    }
  }

  setStatus(
    hiddenCount > 0
      ? `Hiện ${toShow.length} video chính • Đã lọc ${hiddenCount} phụ`
      : `Tìm thấy ${toShow.length} video trong tab`
  );
}

function resolveTargetTab() {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: 'GET_SOURCE_TAB_INFO', tabId: lockedSourceTabId ?? -1 },
      (res) => {
        if (chrome.runtime.lastError || !res?.ok) {
          resolve(null);
          return;
        }
        resolve(res.tab || null);
      }
    );
  });
}

async function loadActiveTab() {
  const token = ++loadToken;
  activeTab = await resolveTargetTab();

  if (!activeTab || !activeTab.url || !/^https?:\/\//i.test(activeTab.url)) {
    tabTitleEl.textContent = activeTab?.title || 'Tab hiện tại không phải trang web';
    currentTabState = { items: [] };
    await renderItems(currentTabState, token);
    return;
  }

  tabTitleEl.textContent = activeTab.title || activeTab.url;

  chrome.runtime.sendMessage({ type: 'GET_TAB_MEDIA', tabId: activeTab.id }, async (res) => {
    if (token !== loadToken) return;
    currentTabState = res?.state || { items: [] };
    await renderItems(currentTabState, token);
  });
}

refreshBtn.addEventListener('click', () => {
  loadQueueState();
  loadActiveTab();
});

clearBtn.addEventListener('click', () => {
  if (!activeTab) return;
  showFiltered = false;
  mediaMetaCache.clear();
  chrome.runtime.sendMessage(
    {
      type: 'CLEAR_TAB_MEDIA',
      tabId: activeTab.id,
      pageUrl: activeTab.url || '',
      pageTitle: activeTab.title || '',
    },
    () => loadActiveTab()
  );
});

window.addEventListener('message', (e) => {
  if (e.data?.type === 'MOBILE_DL_REFRESH') {
    loadQueueState();
    loadActiveTab();
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'QUEUE_STATE_UPDATED' && msg.state) {
    queueState = msg.state;
    renderDownloadsPanel();
  }
  if (msg?.type === 'TAB_MEDIA_UPDATED' && activeTab && msg.tabId === activeTab.id) {
    currentTabState = msg.state;
    renderItems(msg.state, ++loadToken);
  }
});

if (chrome.tabs?.onActivated) {
  chrome.tabs.onActivated.addListener(() => {
    if (lockedSourceTabId !== null) return;
    showFiltered = false;
    loadActiveTab();
  });
}

if (chrome.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (activeTab && tabId === activeTab.id && (changeInfo.url || changeInfo.title)) {
      if (changeInfo.url) showFiltered = false;
      loadActiveTab();
    }
  });
}

(async () => {
  await initSettings();
  loadQueueState();
  await loadActiveTab();
})();