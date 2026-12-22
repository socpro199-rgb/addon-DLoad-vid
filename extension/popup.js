import {
  MIN_MAIN_DURATION_SECONDS,
  formatBytes,
  formatDuration,
  isLikelyAdOrPreviewUrl,
  parseMasterPlaylist,
  parseMediaPlaylist,
  sanitizeFilename,
} from './lib/m3u8-parser.js';

const tabTitleEl = document.getElementById('tabTitle');
const mediaListEl = document.getElementById('mediaList');
const statusTextEl = document.getElementById('statusText');
const refreshBtn = document.getElementById('refreshBtn');
const clearBtn = document.getElementById('clearBtn');
const toggleFilteredBtn = document.getElementById('toggleFilteredBtn');
const threadBtns = [...document.querySelectorAll('.thread-btn')];

let activeTab = null;
let currentParts = 4;
let currentTabState = null;
let showFiltered = false;
let loadToken = 0;

const mp4MetaCache = new Map();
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

function updateThreadUI() {
  for (const btn of threadBtns) {
    btn.classList.toggle('active', Number(btn.dataset.parts) === currentParts);
  }
  for (const btn of mediaListEl.querySelectorAll('.dl-btn-mp4-direct')) {
    btn.textContent = getMp4ButtonLabel();
  }
}

async function initSettings() {
  const res = await chrome.storage.local.get('downloadParts');
  const saved = Number(res.downloadParts);
  if ([1, 2, 4, 6, 8].includes(saved)) {
    currentParts = saved;
  }
  updateThreadUI();
}

for (const btn of threadBtns) {
  btn.addEventListener('click', async () => {
    currentParts = Number(btn.dataset.parts);
    updateThreadUI();
    await chrome.storage.local.set({ downloadParts: currentParts });
    setStatus(
      currentParts === 1
        ? 'Đã chọn tải 1 luồng duy nhất (không chia nhỏ)'
        : `Đã chọn tải song song ${currentParts} phần`
    );
  });
}

toggleFilteredBtn.addEventListener('click', () => {
  showFiltered = !showFiltered;
  if (currentTabState) {
    renderItems(currentTabState, ++loadToken);
  }
});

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
  chrome.runtime.sendMessage(
    {
      type: 'START_DOWNLOAD_JOB',
      job: {
        ...payload,
        title,
        parts: currentParts,
        pageUrl: activeTab?.url || currentTabState?.pageUrl || '',
        tabId: activeTab?.id ?? -1,
        candidateAudioUrls: getCandidateAudioUrls(),
      },
    },
    (res) => {
      if (chrome.runtime.lastError || !res?.ok) {
        setStatus('Không thể mở trang tải về');
        return;
      }
      setStatus('Đã mở trình tải nền');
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

async function inspectPagePlayers(tabId) {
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
          canvas.width = 192;
          canvas.height = Math.max(90, Math.round((v.videoHeight / v.videoWidth) * 192));
          const ctx = canvas.getContext('2d');
          ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
          snapshot = canvas.toDataURL('image/jpeg', 0.72);
        } catch {
          // CORS-tainted canvas, fallback to poster/og:image
        }
      }

      items.push({
        area,
        width: rect.width,
        height: rect.height,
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

function probeMp4VideoMeta(url, useCors = true) {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    if (useCors) video.crossOrigin = 'anonymous';

    let settled = false;
    const finish = (meta) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.onloadedmetadata = null;
      video.onseeked = null;
      video.onerror = null;
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {
        // ignore
      }
      resolve(meta);
    };

    const timer = setTimeout(() => finish({ duration: 0, width: 0, height: 0, thumb: '' }), 5000);

    video.onloadedmetadata = () => {
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      const width = video.videoWidth || 0;
      const height = video.videoHeight || 0;
      if (!useCors || width === 0 || height === 0) {
        finish({ duration, width, height, thumb: '' });
        return;
      }
      const targetTime = duration > 2 ? Math.min(2, duration * 0.2) : 0.1;
      try {
        video.currentTime = targetTime;
      } catch {
        finish({ duration, width, height, thumb: '' });
      }
    };

    video.onseeked = () => {
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      const width = video.videoWidth || 0;
      const height = video.videoHeight || 0;
      let thumb = '';
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 192;
        canvas.height = Math.max(108, Math.round((height / width) * 192));
        const ctx = canvas.getContext('2d');
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        thumb = canvas.toDataURL('image/jpeg', 0.72);
      } catch {
        thumb = '';
      }
      finish({ duration, width, height, thumb });
    };

    video.onerror = () => {
      finish({ duration: 0, width: 0, height: 0, thumb: '', error: true });
    };

    video.src = url;
  });
}

async function getMp4MetaWithFallback(url) {
  if (mp4MetaCache.has(url)) return mp4MetaCache.get(url);
  let meta = await probeMp4VideoMeta(url, true);
  if (meta.error) {
    meta = await probeMp4VideoMeta(url, false);
  }
  mp4MetaCache.set(url, meta);
  return meta;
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
  placeholder.textContent = item.isAudioHint
    ? 'AUDIO'
    : item.resolution || item.type.toUpperCase();
  thumbBox.appendChild(placeholder);

  const initialPoster = playerInfo.snapshotDataUrl || playerInfo.posterUrl || '';
  if (initialPoster && (isMainPlayer || item.type === 'm3u8') && !item.isAudioHint) {
    setThumbImage(thumbBox, initialPoster, isMainPlayer ? playerInfo.mainDuration : 0);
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
            // Keep master even if sub-playlist preview failed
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

  const playerInfo =
    activeTab?.id >= 0
      ? await inspectPagePlayers(activeTab.id)
      : {
          mainVideoSrcs: [],
          previewVideoSrcs: [],
          posterUrl: '',
          snapshotDataUrl: '',
          mainDuration: 0,
          mainFrameId: -1,
        };
  if (token !== loadToken) return;

  const analyzed = [];
  for (const item of [...items].reverse()) {
    if (token !== loadToken) return;
    analyzed.push(await analyzeItem(item, playerInfo));
  }
  if (token !== loadToken) return;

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
  }

  setStatus(
    hiddenCount > 0
      ? `Hiện ${toShow.length} video chính • Đã lọc ${hiddenCount} phụ`
      : `Tìm thấy ${toShow.length} video trong tab`
  );
}

async function loadActiveTab() {
  const token = ++loadToken;
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tabs[0] || null;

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
  loadActiveTab();
});

clearBtn.addEventListener('click', () => {
  if (!activeTab) return;
  showFiltered = false;
  mp4MetaCache.clear();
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

chrome.tabs.onActivated.addListener(() => {
  showFiltered = false;
  loadActiveTab();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (activeTab && tabId === activeTab.id && (changeInfo.url || changeInfo.title)) {
    if (changeInfo.url) showFiltered = false;
    loadActiveTab();
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'TAB_MEDIA_UPDATED' && activeTab && msg.tabId === activeTab.id) {
    currentTabState = msg.state;
    renderItems(msg.state, ++loadToken);
  }
});

(async () => {
  await initSettings();
  await loadActiveTab();
})();
