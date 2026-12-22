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
let ffmpegCore = null;
let dnrRuleId = null;

function formatError(err) {
  if (!err) return 'Lỗi không xác định';
  if (typeof err === 'string') return err;
  if (err instanceof Error && err.message) return err.message;
  if (err.message) return String(err.message);
  if (err.type) return `Sự kiện lỗi: ${err.type}`;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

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
    box.textContent = count === 1 ? 'Luồng duy nhất' : `Phần #${i + 1}`;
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
    log(`Bỏ qua quy tắc Referer: ${formatError(err)}`);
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
      if (cancelled || err?.name === 'AbortError') throw new Error('Đã hủy bởi người dùng');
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
  const startTime = Date.now();
  const useSingle = Number(parts) <= 1;

  setStage('Kiểm tra server');
  const { totalSize, supportsRange } = await probeMp4Size(url);

  if (!useSingle && supportsRange && totalSize > 1024 * 1024) {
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
        chunkFills[r.index].style.width = '100%';
        buffers[r.index] = concatUint8Arrays(pieces);
      })
    );

    const fullData = concatUint8Arrays(buffers);
    return new Blob([fullData], { type: 'video/mp4' });
  }

  log(
    useSingle
      ? 'Đang tải 1 luồng duy nhất (không chia nhỏ file)...'
      : 'Server không hỗ trợ Range hoặc file nhỏ -> chuyển sang tải 1 luồng.'
  );
  const fills = buildChunkBoxes(1);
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
    fills[0].style.width = `${Math.min(100, pct)}%`;
    updateProgress(pct, doneBytes, doneBytes / elapsed);
  }
  fills[0].style.width = '100%';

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

  const concurrency = Math.max(1, Math.min(Number(parts) || 1, media.segments.length));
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
  log(
    concurrency === 1
      ? `Bắt đầu tải tuần tự ${totalSegments} phân đoạn ${label} (1 luồng duy nhất)...`
      : `Bắt đầu tải ${totalSegments} phân đoạn ${label} với ${concurrency} luồng song song...`
  );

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
    fills[workerId].style.width = '100%';
  };

  await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i)));

  const ordered = initData ? [initData, ...buffers] : buffers;
  return {
    data: concatUint8Arrays(ordered),
    isFmp4: media.hasInitMap,
    detectedAudioUrl: media.detectedAudioUrl,
  };
}

async function loadFFmpegCore() {
  if (ffmpegCore) return ffmpegCore;
  if (typeof window.createFFmpegCore !== 'function') {
    throw new Error('Không tìm thấy window.createFFmpegCore (vendor/ffmpeg/ffmpeg-core.js).');
  }

  log('Đang nạp trực tiếp FFmpeg core (WASM offline, không dùng Worker)...');
  const wasmUrl = chrome.runtime.getURL('vendor/ffmpeg/ffmpeg-core.wasm');
  const wasmRes = await fetch(wasmUrl);
  if (!wasmRes.ok) {
    throw new Error(`Không đọc được ffmpeg-core.wasm (HTTP ${wasmRes.status})`);
  }
  const wasmBinary = new Uint8Array(await wasmRes.arrayBuffer());

  const core = await window.createFFmpegCore({
    wasmBinary,
    locateFile: (p) => (p.endsWith('.wasm') ? wasmUrl : p),
  });
  if (typeof core.setLogger === 'function') {
    core.setLogger(({ message }) => {
      if (message && /error|invalid|fail|stream|duration|output #/i.test(message)) {
        log(`[FFmpeg] ${message}`);
      }
    });
  }

  ffmpegCore = core;
  log('Nạp FFmpeg core thành công!');
  return core;
}

function safeUnlink(core, fileName) {
  try {
    core.FS.unlink(fileName);
  } catch {
    // ignore missing file
  }
}

async function muxToMp4(videoResult, audioResult) {
  setStage('Đang gộp sang MP4', '#7c3aed');
  await new Promise((r) => setTimeout(r, 30));

  let core;
  try {
    core = await loadFFmpegCore();
  } catch (err) {
    if (!audioResult && videoResult.isFmp4) {
      log(`FFmpeg không nạp được (${formatError(err)}). Video đã là fMP4 -> lưu trực tiếp .mp4!`);
      return new Blob([videoResult.data], { type: 'video/mp4' });
    }
    throw err;
  }

  const videoExt = videoResult.isFmp4 ? 'mp4' : 'ts';
  const videoName = `in_video.${videoExt}`;
  const audioName = audioResult ? `in_audio.${audioResult.isFmp4 ? 'mp4' : 'ts'}` : null;
  const outName = 'output.mp4';

  const rawVideoBackup = !audioResult && videoResult.isFmp4 ? videoResult.data : null;

  try {
    core.FS.writeFile(videoName, videoResult.data);
    if (!rawVideoBackup) videoResult.data = null;

    if (audioResult && audioName) {
      core.FS.writeFile(audioName, audioResult.data);
      audioResult.data = null;
    }

    let args;
    let fallbackArgs;

    if (audioResult && audioName) {
      const needsBsf = !videoResult.isFmp4 || !audioResult.isFmp4;
      args = [
        '-y',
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
        '-y',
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
        '-y',
        '-i', videoName,
        '-c', 'copy',
        ...(!videoResult.isFmp4 ? ['-bsf:a', 'aac_adtstoasc'] : []),
        '-movflags', '+faststart',
        outName,
      ];
      fallbackArgs = ['-y', '-i', videoName, '-c', 'copy', '-movflags', '+faststart', outName];
    }

    log(`Đang đóng gói/gộp sang MP4: ffmpeg ${args.join(' ')}`);
    await new Promise((r) => setTimeout(r, 20));

    core.exec(...args);
    let ret = core.ret;
    if (typeof core.reset === 'function') core.reset();

    if (ret !== 0 && fallbackArgs) {
      log(`Thử lại không dùng bộ lọc aac_adtstoasc (mã trả về trước đó: ${ret})...`);
      safeUnlink(core, outName);
      core.exec(...fallbackArgs);
      ret = core.ret;
      if (typeof core.reset === 'function') core.reset();
    }

    if (ret !== 0) {
      throw new Error(`FFmpeg thất bại (mã lỗi ${ret})`);
    }

    const outView = core.FS.readFile(outName);
    const outCopy = new Uint8Array(outView);
    return new Blob([outCopy], { type: 'video/mp4' });
  } catch (err) {
    if (rawVideoBackup) {
      log(`FFmpeg gặp lỗi (${formatError(err)}). Chuyển sang lưu trực tiếp fMP4 thành .mp4!`);
      return new Blob([rawVideoBackup], { type: 'video/mp4' });
    }
    throw err;
  } finally {
    safeUnlink(core, videoName);
    if (audioName) safeUnlink(core, audioName);
    safeUnlink(core, outName);
    ffmpegCore = null;
  }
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
    log(`chrome.downloads báo lỗi (${formatError(err)}), chuyển sang tải qua thẻ <a>...`);
  }

  manualSaveLink.click();
}

async function autoFindSeparateAudio(job, videoResult) {
  if (job.audioUrl) return job.audioUrl;
  if (videoResult.detectedAudioUrl) return videoResult.detectedAudioUrl;

  if (job.tabId >= 0) {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'GET_TAB_MEDIA', tabId: job.tabId });
      const items = res?.state?.items || [];
      const audioCandidate = items.find(
        (it) => it.type === 'm3u8' && it.isAudioHint && it.url !== job.videoUrl
      );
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
  ffmpegCore = null;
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

  const parts = Number(job.parts) || 4;
  const finalFilename = `${sanitizeFilename(job.title)}.mp4`;
  document.title = `Tải: ${finalFilename}`;
  fileNameEl.textContent = finalFilename;
  resolutionEl.textContent = job.resolution || '-';
  partsInfoEl.textContent =
    parts === 1 ? '1 luồng duy nhất (không chia nhỏ)' : `${parts} phần bằng nhau`;

  await applyRefererRule(job.pageUrl, [
    job.videoUrl,
    job.audioUrl,
    ...(job.candidateAudioUrls || []),
  ]);

  try {
    let finalBlob;

    if (job.kind === 'mp4') {
      audioInfoEl.textContent = 'Không cần (MP4 gốc)';
      finalBlob = await downloadMp4MultiPart(job.videoUrl, parts);
    } else {
      audioInfoEl.textContent = job.audioUrl
        ? 'Đã ghép nối sẵn từ master.m3u8'
        : 'Sẽ tự kiểm tra sau khi tải video';

      const videoResult = await downloadHlsStream(job.videoUrl, parts, 'VIDEO');
      log(`Tải xong luồng video (${formatBytes(videoResult.data.byteLength)}).`);

      const audioUrl = await autoFindSeparateAudio(job, videoResult);
      let audioResult = null;

      if (audioUrl) {
        audioInfoEl.textContent = `Đã bắt được audio riêng: ${audioUrl}`;
        log(`Phát hiện luồng âm thanh tách rời -> tự động tải audio: ${audioUrl}`);
        audioResult = await downloadHlsStream(audioUrl, parts, 'AUDIO');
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
      log(`LỖI: ${formatError(err)}`);
    }
  } finally {
    await removeRefererRule();
  }
}

run();
