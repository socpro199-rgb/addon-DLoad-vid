import {
  formatBytes,
  parseMasterPlaylist,
  parseMediaPlaylist,
  sanitizeFilename,
} from './lib/m3u8-parser.js';

const tabTitleEl = document.getElementById('tabTitle');
const mediaListEl = document.getElementById('mediaList');
const statusTextEl = document.getElementById('statusText');
const refreshBtn = document.getElementById('refreshBtn');
const clearBtn = document.getElementById('clearBtn');
const threadBtns = [...document.querySelectorAll('.thread-btn')];

let activeTab = null;
let currentParts = 4;
let currentTabState = null;
let loadToken = 0;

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
  // Cập nhật luôn chữ trên các nút tải MP4 đang hiển thị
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

async function renderItems(state, token) {
  mediaListEl.innerHTML = '';

  const items = state?.items || [];
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent =
      'Chưa phát hiện link MP4 / M3U8 nào trong tab này. Hãy bấm phát video rồi nhấn nút làm mới (↻).';
    mediaListEl.appendChild(empty);
    setStatus('0 link trong tab');
    return;
  }

  setStatus(`Đang phân tích ${items.length} link...`);

  const ordered = [...items].reverse();

  for (const item of ordered) {
    if (token !== loadToken) return;

    const card = document.createElement('div');
    card.className = 'card';

    const top = document.createElement('div');
    top.className = 'card-top';
    const badges = document.createElement('div');
    badges.style.display = 'flex';
    badges.style.flexWrap = 'wrap';
    badges.style.gap = '4px';

    badges.appendChild(
      createBadge(
        item.isAudioHint ? 'AUDIO M3U8' : item.type.toUpperCase(),
        item.isAudioHint ? 'badge-audio' : item.type === 'mp4' ? 'badge-mp4' : 'badge-m3u8'
      )
    );
    if (item.resolution) {
      badges.appendChild(createBadge(item.resolution, 'badge-res'));
    }
    if (item.size > 0) {
      badges.appendChild(createBadge(formatBytes(item.size), 'badge-res'));
    }
    top.appendChild(badges);
    card.appendChild(top);

    const urlDiv = document.createElement('div');
    urlDiv.className = 'url-text';
    urlDiv.textContent = item.url;
    card.appendChild(urlDiv);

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
    } else {
      const infoWrap = document.createElement('div');
      infoWrap.className = 'variants';
      card.appendChild(infoWrap);
      mediaListEl.appendChild(card);

      try {
        const text = await fetchManifest(item.url);
        if (token !== loadToken) return;

        const master = parseMasterPlaylist(text, item.url);
        if (master.isMaster) {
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
          continue;
        }

        const media = parseMediaPlaylist(text, item.url);
        if (media.encrypted) {
          badges.appendChild(createBadge('MÃ HÓA / DRM', 'badge-enc'));
          const warn = document.createElement('div');
          warn.className = 'variant-sub';
          warn.textContent = 'Stream này được mã hóa (#EXT-X-KEY), addon không hỗ trợ tải.';
          infoWrap.appendChild(warn);
          continue;
        }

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
          media.duration ? ` • ~${Math.round(media.duration)}s` : ''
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
      } catch (err) {
        const dlBtn = document.createElement('button');
        dlBtn.className = 'dl-btn full';
        dlBtn.textContent = `Tải M3U8 (không xem trước được: ${err.message})`;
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
      continue;
    }

    mediaListEl.appendChild(card);
  }

  setStatus(`Tìm thấy ${items.length} link trong tab hiện tại`);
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
  loadActiveTab();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (activeTab && tabId === activeTab.id && (changeInfo.url || changeInfo.title)) {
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
