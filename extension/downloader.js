import {
  formatBytes,
  parseMasterPlaylist,
  parseMediaPlaylist,
  sanitizeFilename,
  splitByteRanges,
} from './lib/m3u8-parser.js';

const stageBadge = document.getElementById('stageBadge');
const fileNameEl = document.getElementById('fileName');
const resolutionEl = document.getElementById('resolution');
const partsInfoEl = document.getElementById('partsInfo');
const audioInfoEl = document.getElementById('audioInfo');
const overallBar = document.getElementById('overallBar');
const percentText = document.getElementById('percentText');
const bytesText = document.getElementById('bytesText');
const speedText = document.getElementById('speedText');
const chunksGrid = document.getElementById('chunksGrid');
const cancelBtn = document.getElementById('cancelBtn');
const manualSaveLink = document.getElementById('manualSaveLink');
const logBox = document.getElementById('logBox');

const abortController = new AbortController();
let cancelled = false;
let ffmpegInstance = null;
let dnrRuleId = null;

function log(msg) {
  const time = new Date().toLocaleTimeString('vi-VN');
  logBox.textContent += `[${time}] ${msg}\n`;
  logBox.scrollTop = logBox.scrollHeight;
}

function setStage(text, color = '#2563eb') {
  stageBadge.textContent = text;
  stageBadge.style.background = color;
}

function updateProgress(percent, bytesDone, speedBps) {
  const p = Math.max(0, Math.min(100, percent));
  overallBar.style.width = `${p.toFixed(1)}%`;
  percentText.textContent = `${p.toFixed(1)}%`;
  bytesText.textContent = formatBytes(bytesDone);
  speedText.textContent = `${formatBytes(speedBps)}/s`;
}

function buildChunkBoxes(count) {
  chunksGrid.innerHTML = '';
  const fills = [];
  for (let i = 0; i < count; i++) {
    const box = document.createElement('div');
    box.className = 'chunk-box';
    box.textContent = `Phần #${i + 1}`;
    const bar = document.createElement('div');
    bar.className = 'chunk-mini-bar';
    const fill = document.createElement('div');
    fill.className = 'chunk-mini-fill';
    bar.appendChild(fill);
    box.appendChild(bar);
    chunksGrid.appendChild(box);
    fills.push(fill);
  }
  return fills;
}

async function applyRefererRule(pageUrl, targetUrls) {
  if (!pageUrl || !/^https?:\/\//i.test(pageUrl)) return;
  if (!chrome.declarativeNetRequest?.updateSessionRules) return;

  try {
    const origin = new URL(pageUrl).origin;
    const domains = [
      ...new Set(
        targetUrls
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
    if (domains.length === 0) return;

    dnrRuleId = 10000 + (Math.floor(Math.random() * 900000) % 900000);
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [dnrRuleId],
      addRules: [
        {
          id: dnrRuleId,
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
  } catch (err) {
    dnrRuleId = null;
    log(`Bỏ qua quy tắc Referer: ${err.message}`);
  }
}

async function removeRefererRule() {
  if (dnrRuleId === null) return;
  const id = dnrRuleId;
  dnrRuleId = null;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] });
  } catch {
    // ignore cleanup errors
  }
}

async function fetchWithRetry(url, init = {}, retries = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    if (cancelled) throw new Error('Đã hủy bởi người dùng');
    try {
      const res = await fetch(url, {
        ...init,
        signal: abortController.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res;
    } catch (err) {
      if (cancelled || err.name === 'AbortError') throw new Error('Đã hủy bởi người dùng');
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 400 * attempt));
      }
    }
  }
  throw lastErr;
}

function concatUint8Arrays(arrays) {
  const total = arrays.reduce((sum, a) => sum + a.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.byteLength;
  }
  return out;
}

async function probeMp4Size(url) {
  try {
    const head = await fetch(url, { method: 'HEAD', signal: abortController.signal });
    if (head.ok) {
      const acceptRanges = (head.headers.get('accept-ranges') || '').toLowerCase();
      const len = Number(head.headers.get('content-length')) || 0;
      return { totalSize: len, supportsRange: acceptRanges.includes('bytes') && len > 0 };
    }
  } catch {
    // fallback to GET Range probe
  }

  try {
    const res = await fetch(url, {
      headers: { Range: 'bytes=0-0' },
      signal: abortController.signal,
    });
    if (res.status === 206) {
      const cr = res.headers.get('content-range') || '';
      const m = cr.match(/\/(\d+)$/);
      const total = m ? Number(m[1]) : 0;
      await res.body?.cancel();
      return { totalSize: total, supportsRange: total > 0 };
    }
    const len = Number(res.headers.get('content-length')) || 0;
    await res.body?.cancel();
    return { totalSize: len, supportsRange: false };
  } catch {
    return { totalSize: 0, supportsRange: false };
  }
}

async function downloadMp4MultiPart(url, parts) {
  setStage('Kiểm tra server');
  log(`Đang kiểm tra hỗ trợ chia phần (Range) cho MP4...`);
  const { totalSize, supportsRange } = await probeMp4Size(url);
  const startTime = Date.now();

  if (supportsRange && totalSize > 1024 * 1024 && parts > 1) {
    const ranges = splitByteRanges(totalSize, parts);
    const chunkFills = buildChunkBoxes(ranges.length);
    const chunkDone = new Array(ranges.length).fill(0);
    const buffers = new Array(ranges.length);

    setStage(`Đang tải (${ranges.length} phần)`);
    log(`Server hỗ trợ Range! Tổng dung lượng: ${formatBytes(totalSize)}. Đang tải ${ranges.length} phần song song...`);

    const report = () => {
      const totalDone = chunkDone.reduce((a, b) => a + b, 0);
      const elapsed = Math.max(0.2, (Date.now() - startTime) / 1000);
      updateProgress((totalDone / totalSize) * 100, totalDone, totalDone / elapsed);
    };

    await Promise.all(
      ranges.map(async (r) => {
        const res = await fetchWithRetry(url, {
          headers: { Range: `bytes=${r.start}-${r.end}` },
        });
        if (res.status !== 206) {
          throw new Error(`Server không trả về 206 cho phần #${r.index + 1}`);
        }

        const reader = res.body.getReader();
        const pieces = [];
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          pieces.push(value);
          chunkDone[r.index] += value.byteLength;
          chunkFills[r.index].style.width = `${Math.min(100, (chunkDone[r.index] / r.total) * 100)}%`;
          report();
        }
        buffers[r.index] = concatUint8Arrays(pieces);
      })
    );

    const fullData = concatUint8Arrays(buffers);
    return new Blob([fullData], { type: 'video/mp4' });
  }

  // Graceful single-stream fallback
  log('Server không hỗ trợ Range hoặc file nhỏ -> chuyển sang tải 1 luồng.');
  buildChunkBoxes(1);
  setStage('Đang tải (1 luồng)');
  const res = await fetchWithRetry(url);
  const contentLen = Number(res.headers.get('content-length')) || totalSize || 0;
  const reader = res.body.getReader();
  const pieces = [];
  let doneBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    pieces.push(value);
    doneBytes += value.byteLength;
    const elapsed = Math.max(0.2, (Date.now() - startTime) / 1000);
    const pct = contentLen > 0 ? (doneBytes / contentLen) * 100 : 0;
    updateProgress(pct, doneBytes, doneBytes / elapsed);
  }

  return new Blob(pieces, { type: 'video/mp4' });
}

async function resolveHlsPlaylist(url) {
  const res = await fetchWithRetry(url);
  const text = await res.text();
  const master = parseMasterPlaylist(text, url);
  if (master.isMaster) {
    const best = master.variants[0];
    log(`Playlist tổng -> tự chọn độ phân giải cao nhất: ${best.resolution || best.label}`);
    const mediaRes = await fetchWithRetry(best.url);
    const mediaText = await mediaRes.text();
    const parsed = parseMediaPlaylist(mediaText, best.url);
    return {
      ...parsed,
      detectedAudioUrl: best.audioUrl || null,
      resolvedUrl: best.url,
    };
  }
  const parsed = parseMediaPlaylist(text, url);
  return {
    ...parsed,
    detectedAudioUrl: null,
    resolvedUrl: url,
  };
}

async function downloadHlsStream(playlistUrl, parts, label) {
  const media = await resolveHlsPlaylist(playlistUrl);
  if (media.encrypted) {
    throw new Error(`Luồng ${label} được mã hóa (#EXT-X-KEY / DRM) — không hỗ trợ tải.`);
  }
  if (media.segments.length === 0) {
    throw new Error(`Không tìm thấy phân đoạn nào trong ${label}.`);
  }

  const concurrency = Math.max(1, Math.min(parts, media.segments.length));
  const fills = buildChunkBoxes(concurrency);
  const totalSegments = media.segments.length;
  const buffers = new Array(totalSegments);
  let nextIndex = 0;
  let completed = 0;
  let downloadedBytes = 0;
  const startTime = Date.now();

  let initData = null;
  if (media.hasInitMap && media.initMapUrl) {
    log(`Tải init segment (fMP4) cho ${label}...`);
    const initRes = await fetchWithRetry(media.initMapUrl);
    initData = new Uint8Array(await initRes.arrayBuffer());
    downloadedBytes += initData.byteLength;
  }

  setStage(`Tải ${label} (${concurrency} luồng)`);
  log(`Bắt đầu tải ${totalSegments} phân đoạn ${label} với ${concurrency} luồng song song...`);

  const worker = async (workerId) => {
    while (true) {
      if (cancelled) throw new Error('Đã hủy bởi người dùng');
      const idx = nextIndex++;
      if (idx >= totalSegments) break;

      const segRes = await fetchWithRetry(media.segments[idx]);
      const buf = new Uint8Array(await segRes.arrayBuffer());
      buffers[idx] = buf;

      completed++;
      downloadedBytes += buf.byteLength;
      const elapsed = Math.max(0.2, (Date.now() - startTime) / 1000);
      const pct = (completed / totalSegments) * 100;
      fills[workerId].style.width = `${Math.min(100, pct)}%`;
      updateProgress(pct, downloadedBytes, downloadedBytes / elapsed);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i)));

  const ordered = initData ? [initData, ...buffers] : buffers;
  return {
    data: concatUint8Arrays(ordered),
    isFmp4: media.hasInitMap,
    detectedAudioUrl: media.detectedAudioUrl,
  };
}

async function loadFFmpeg() {
  if (ffmpegInstance) return ffmpegInstance;
  if (!window.FFmpegWASM?.FFmpeg) {
    throw new Error('Không tìm thấy FFmpegWASM (vendor/ffmpeg/ffmpeg.js).');
  }

  const ffmpeg = new window.FFmpegWASM.FFmpeg();
  ffmpeg.on('log', ({ message }) => {
    if (message && /error|warning|muxing|stream|duration/i.test(message)) {
      log(`[FFmpeg] ${message}`);
    }
  });
  ffmpeg.on('progress', ({ progress }) => {
    if (Number.isFinite(progress)) {
      overallBar.style.width = `${Math.min(100, Math.max(0, progress * 100)).toFixed(1)}%`;
      percentText.textContent = `${Math.min(100, Math.max(0, progress * 100)).toFixed(1)}%`;
    }
  });

  log('Đang nạp FFmpeg.wasm chạy offline trên trình duyệt...');
  await ffmpeg.load({
    classWorkerURL: chrome.runtime.getURL('vendor/ffmpeg/814.ffmpeg.js'),
    coreURL: chrome.runtime.getURL('vendor/ffmpeg/ffmpeg-core.js'),
    wasmURL: chrome.runtime.getURL('vendor/ffmpeg/ffmpeg-core.wasm'),
  });

  ffmpegInstance = ffmpeg;
  return ffmpeg;
}

async function muxToMp4(videoResult, audioResult) {
  setStage('Đang gộp sang MP4', '#7c3aed');
  const ffmpeg = await loadFFmpeg();

  const videoExt = videoResult.isFmp4 ? 'mp4' : 'ts';
  const videoName = `in_video.${videoExt}`;
  const outName = 'output.mp4';

  await ffmpeg.writeFile(videoName, videoResult.data);
  // Release JS copy early to save RAM on Android 10
  videoResult.data = null;

  let args;
  let fallbackArgs = null;

  if (audioResult) {
    const audioExt = audioResult.isFmp4 ? 'mp4' : 'ts';
    const audioName = `in_audio.${audioExt}`;
    await ffmpeg.writeFile(audioName, audioResult.data);
    audioResult.data = null;

    const needsBsf = !videoResult.isFmp4 || !audioResult.isFmp4;
    args = [
      '-i', videoName,
      '-i', audioName,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c', 'copy',
      ...(needsBsf ? ['-bsf:a', 'aac_adtstoasc'] : []),
      '-movflags', '+faststart',
      outName,
    ];
    fallbackArgs = [
      '-i', videoName,
      '-i', audioName,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c', 'copy',
      '-movflags', '+faststart',
      outName,
    ];
  } else {
    args = [
      '-i', videoName,
      '-c', 'copy',
      ...(!videoResult.isFmp4 ? ['-bsf:a', 'aac_adtstoasc'] : []),
      '-movflags', '+faststart',
      outName,
    ];
    fallbackArgs = ['-i', videoName, '-c', 'copy', '-movflags', '+faststart', outName];
  }

  log(`Đang gộp/chuyển đổi sang MP4 (${args.join(' ')})...`);
  let exitCode = await ffmpeg.exec(args);
  if (exitCode !== 0 && fallbackArgs) {
    log('Thử lại không dùng bitstream filter aac_adtstoasc...');
    exitCode = await ffmpeg.exec(fallbackArgs);
  }
  if (exitCode !== 0) {
    throw new Error(`FFmpeg thất bại (mã lỗi ${exitCode})`);
  }

  const outputData = await ffmpeg.readFile(outName);
  const blob = new Blob([outputData], { type: 'video/mp4' });

  // Clean up memory immediately for Android devices
  try {
    ffmpeg.terminate();
  } catch {
    // ignore
  }
  ffmpegInstance = null;

  return blob;
}

async function saveBlob(blob, filename) {
  const blobUrl = URL.createObjectURL(blob);
  manualSaveLink.href = blobUrl;
  manualSaveLink.download = filename;
  manualSaveLink.classList.remove('hidden');

  log(`Đã tạo file hoàn chỉnh: ${filename} (${formatBytes(blob.size)})`);

  try {
    if (chrome.downloads?.download) {
      await chrome.downloads.download({
        url: blobUrl,
        filename,
        saveAs: false,
      });
      log('Đã chuyển file sang trình tải xuống của trình duyệt.');
      return;
    }
  } catch (err) {
    log(`chrome.downloads báo lỗi (${err.message}), chuyển sang tải qua thẻ <a>...`);
  }

  // Fallback for Chromium Android forks where chrome.downloads rejects blob URLs
  manualSaveLink.click();
}

async function autoFindSeparateAudio(job, videoResult) {
  if (job.audioUrl) return job.audioUrl;
  if (videoResult.detectedAudioUrl) return videoResult.detectedAudioUrl;

  // Check if same tab captured any standalone audio m3u8 stream
  if (job.tabId >= 0) {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'GET_TAB_MEDIA', tabId: job.tabId });
      const items = res?.state?.items || [];
      const audioCandidate = items.find((it) => it.type === 'm3u8' && it.isAudioHint && it.url !== job.videoUrl);
      if (audioCandidate) return audioCandidate.url;
    } catch {
      // ignore
    }
  }

  if (Array.isArray(job.candidateAudioUrls)) {
    const found = job.candidateAudioUrls.find((u) => u && u !== job.videoUrl);
    if (found) return found;
  }

  return null;
}

cancelBtn.addEventListener('click', () => {
  cancelled = true;
  abortController.abort();
  if (ffmpegInstance) {
    try {
      ffmpegInstance.terminate();
    } catch {
      // ignore
    }
    ffmpegInstance = null;
  }
  setStage('Đã hủy', '#dc2626');
  log('Người dùng đã hủy tiến trình tải.');
  cancelBtn.disabled = true;
});

async function run() {
  const params = new URLSearchParams(location.search);
  const jobId = params.get('job');
  if (!jobId) {
    setStage('Lỗi', '#dc2626');
    log('Thiếu mã tác vụ tải (job ID).');
    return;
  }

  const res = await chrome.runtime.sendMessage({ type: 'GET_DOWNLOAD_JOB', jobId });
  const job = res?.job;
  if (!job) {
    setStage('Lỗi', '#dc2626');
    log('Không tìm thấy thông tin tác vụ tải (có thể session đã bị reset).');
    return;
  }

  const finalFilename = `${sanitizeFilename(job.title)}.mp4`;
  document.title = `Tải: ${finalFilename}`;
  fileNameEl.textContent = finalFilename;
  resolutionEl.textContent = job.resolution || '-';
  partsInfoEl.textContent = `${job.parts || 4} phần bằng nhau`;

  await applyRefererRule(job.pageUrl, [job.videoUrl, job.audioUrl, ...(job.candidateAudioUrls || [])]);

  try {
    let finalBlob;

    if (job.kind === 'mp4') {
      audioInfoEl.textContent = 'Không cần (MP4 gốc)';
      finalBlob = await downloadMp4MultiPart(job.videoUrl, job.parts || 4);
    } else {
      audioInfoEl.textContent = job.audioUrl
        ? 'Đã ghép nối sẵn từ master.m3u8'
        : 'Sẽ tự kiểm tra sau khi tải video';

      const videoResult = await downloadHlsStream(job.videoUrl, job.parts || 4, 'VIDEO');
      log(`Tải xong luồng video (${formatBytes(videoResult.data.byteLength)}).`);

      const audioUrl = await autoFindSeparateAudio(job, videoResult);
      let audioResult = null;

      if (audioUrl) {
        audioInfoEl.textContent = `Đã bắt được audio riêng: ${audioUrl}`;
        log(`Phát hiện luồng âm thanh tách rời -> tự động tải audio: ${audioUrl}`);
        audioResult = await downloadHlsStream(audioUrl, job.parts || 4, 'AUDIO');
        log(`Tải xong luồng audio (${formatBytes(audioResult.data.byteLength)}).`);
      } else {
        audioInfoEl.textContent = 'Không có audio tách rời (chuyển thẳng về MP4)';
        log('Không phát hiện luồng âm thanh M3U8 tách rời, tiến hành đóng gói về MP4.');
      }

      finalBlob = await muxToMp4(videoResult, audioResult);
    }

    await saveBlob(finalBlob, finalFilename);
    setStage('Hoàn tất', '#059669');
    updateProgress(100, finalBlob.size, 0);
    cancelBtn.disabled = true;
  } catch (err) {
    if (!cancelled) {
      setStage('Thất bại', '#dc2626');
      log(`LỖI: ${err.message}`);
    }
  } finally {
    await removeRefererRule();
  }
}

run();