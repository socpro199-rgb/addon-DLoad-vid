import {
  parseMasterPlaylist,
  parseMediaPlaylist,
  sanitizeFilename,
  splitByteRanges,
} from './m3u8-parser.js';

export const TEMP_CACHE_NAME = 'mobile-dl-temp-v2';

export function formatError(err) {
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

export async function cleanupAllTempCaches() {
  try {
    if (typeof caches !== 'undefined' && caches.delete) {
      await caches.delete(TEMP_CACHE_NAME);
    }
  } catch {
    // ignore
  }
}

function concatUint8Arrays(arrays) {
  const total = arrays.reduce((sum, a) => sum + (a ? a.byteLength : 0), 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < arrays.length; i++) {
    if (arrays[i]) {
      out.set(arrays[i], offset);
      offset += arrays[i].byteLength;
      arrays[i] = null;
    }
  }
  return out;
}

async function fetchWithRetry(url, init, signal, retries = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    if (signal.aborted) {
      const e = new Error('Đã hủy');
      e.name = 'AbortError';
      throw e;
    }
    try {
      const res = await fetch(url, { ...init, signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res;
    } catch (err) {
      if (signal.aborted || err?.name === 'AbortError') {
        const e = new Error('Đã hủy');
        e.name = 'AbortError';
        throw e;
      }
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 450 * attempt));
      }
    }
  }
  throw lastErr;
}

async function probeMp4Size(url, signal) {
  try {
    const head = await fetch(url, { method: 'HEAD', signal });
    if (head.ok) {
      const acceptRanges = (head.headers.get('accept-ranges') || '').toLowerCase();
      const len = Number(head.headers.get('content-length')) || 0;
      return { totalSize: len, supportsRange: acceptRanges.includes('bytes') && len > 0 };
    }
  } catch {
    // fallback to GET Range probe
  }

  try {
    const res = await fetch(url, { headers: { Range: 'bytes=0-0' }, signal });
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

async function downloadMp4(url, parts, signal, onProgress) {
  const startTime = Date.now();
  const useSingle = parts <= 1;

  onProgress(
    {
      status: 'downloading',
      stageText: 'Đang kiểm tra server...',
      segmentProgress: new Array(Math.max(1, parts)).fill(0),
    },
    true
  );

  const { totalSize, supportsRange } = await probeMp4Size(url, signal);

  if (!useSingle && supportsRange && totalSize > 1024 * 1024) {
    const ranges = splitByteRanges(totalSize, parts);
    const segmentProgress = new Array(ranges.length).fill(0);
    const chunkDone = new Array(ranges.length).fill(0);
    const buffers = new Array(ranges.length);

    onProgress(
      {
        status: 'downloading',
        stageText: `Đang tải (${ranges.length} luồng)`,
        bytesTotal: totalSize,
        segmentProgress: [...segmentProgress],
      },
      true
    );

    const report = (force = false) => {
      const totalDone = chunkDone.reduce((a, b) => a + b, 0);
      const elapsed = Math.max(0.2, (Date.now() - startTime) / 1000);
      onProgress(
        {
          status: 'downloading',
          stageText: `Đang tải (${ranges.length} luồng)`,
          percent: Math.min(100, (totalDone / totalSize) * 100),
          bytesDone: totalDone,
          bytesTotal: totalSize,
          speedBps: totalDone / elapsed,
          segmentProgress: [...segmentProgress],
        },
        force
      );
    };

    try {
      await Promise.all(
        ranges.map(async (r) => {
          const res = await fetchWithRetry(
            url,
            { headers: { Range: `bytes=${r.start}-${r.end}` } },
            signal
          );
          if (res.status !== 206) {
            throw new Error(`Server không hỗ trợ chia đoạn 206 (phần #${r.index + 1})`);
          }

          const reader = res.body.getReader();
          const pieces = [];
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            pieces.push(value);
            chunkDone[r.index] += value.byteLength;
            segmentProgress[r.index] = Math.min(100, (chunkDone[r.index] / r.total) * 100);
            report(false);
          }
          segmentProgress[r.index] = 100;
          buffers[r.index] = concatUint8Arrays(pieces);
          report(true);
        })
      );

      const fullData = concatUint8Arrays(buffers);
      return new Blob([fullData], { type: 'video/mp4' });
    } catch (err) {
      buffers.length = 0;
      throw err;
    }
  }

  onProgress(
    {
      status: 'downloading',
      stageText: 'Đang tải (1 luồng)',
      bytesTotal: totalSize,
      segmentProgress: [0],
    },
    true
  );

  const res = await fetchWithRetry(url, {}, signal);
  const contentLen = Number(res.headers.get('content-length')) || totalSize || 0;
  const reader = res.body.getReader();
  const pieces = [];
  let doneBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      pieces.push(value);
      doneBytes += value.byteLength;
      const elapsed = Math.max(0.2, (Date.now() - startTime) / 1000);
      const pct = contentLen > 0 ? Math.min(100, (doneBytes / contentLen) * 100) : 0;
      onProgress(
        {
          status: 'downloading',
          stageText: 'Đang tải (1 luồng)',
          percent: pct,
          bytesDone: doneBytes,
          bytesTotal: contentLen,
          speedBps: doneBytes / elapsed,
          segmentProgress: [pct],
        },
        false
      );
    }
    const fullData = concatUint8Arrays(pieces);
    return new Blob([fullData], { type: 'video/mp4' });
  } catch (err) {
    pieces.length = 0;
    throw err;
  }
}

async function resolveHlsPlaylist(url, signal) {
  const res = await fetchWithRetry(url, {}, signal);
  const text = await res.text();
  const master = parseMasterPlaylist(text, url);
  if (master.isMaster) {
    const best = master.variants[0];
    const mediaRes = await fetchWithRetry(best.url, {}, signal);
    const mediaText = await mediaRes.text();
    const parsed = parseMediaPlaylist(mediaText, best.url);
    return {
      ...parsed,
      detectedAudioUrl: best.audioUrl || null,
    };
  }
  const parsed = parseMediaPlaylist(text, url);
  return {
    ...parsed,
    detectedAudioUrl: null,
  };
}

async function downloadHlsStream(playlistUrl, parts, label, statusKey, signal, onProgress) {
  const media = await resolveHlsPlaylist(playlistUrl, signal);
  if (media.encrypted) {
    throw new Error(`Luồng ${label} được mã hóa (#EXT-X-KEY / DRM) — không hỗ trợ tải.`);
  }
  if (media.segments.length === 0) {
    throw new Error(`Không tìm thấy phân đoạn nào trong ${label}.`);
  }

  const concurrency = Math.max(1, Math.min(parts, media.segments.length));
  const totalSegments = media.segments.length;
  const buffers = new Array(totalSegments);
  const segmentProgress = new Array(concurrency).fill(0);

  const chunkSize = Math.ceil(totalSegments / concurrency);
  const workerRanges = Array.from({ length: concurrency }, (_, i) => {
    const start = i * chunkSize;
    const end = Math.min(totalSegments, start + chunkSize);
    return { start, end, total: Math.max(1, end - start), done: 0 };
  });

  let completed = 0;
  let downloadedBytes = 0;
  const startTime = Date.now();

  let initData = null;
  if (media.hasInitMap && media.initMapUrl) {
    onProgress(
      {
        status: statusKey,
        stageText: `Đang tải init ${label}...`,
        segmentProgress: [...segmentProgress],
      },
      true
    );
    const initRes = await fetchWithRetry(media.initMapUrl, {}, signal);
    initData = new Uint8Array(await initRes.arrayBuffer());
    downloadedBytes += initData.byteLength;
  }

  onProgress(
    {
      status: statusKey,
      stageText: `Tải ${label} (${concurrency} luồng)`,
      percent: 0,
      bytesDone: downloadedBytes,
      bytesTotal: 0,
      segmentProgress: [...segmentProgress],
    },
    true
  );

  try {
    await Promise.all(
      workerRanges.map(async (wr, workerId) => {
        for (let idx = wr.start; idx < wr.end; idx++) {
          if (signal.aborted) {
            const e = new Error('Đã hủy');
            e.name = 'AbortError';
            throw e;
          }
          const segRes = await fetchWithRetry(media.segments[idx], {}, signal);
          const buf = new Uint8Array(await segRes.arrayBuffer());
          buffers[idx] = buf;

          wr.done++;
          completed++;
          downloadedBytes += buf.byteLength;
          segmentProgress[workerId] = Math.min(100, (wr.done / wr.total) * 100);

          const elapsed = Math.max(0.2, (Date.now() - startTime) / 1000);
          onProgress(
            {
              status: statusKey,
              stageText: `Tải ${label} (${completed}/${totalSegments})`,
              percent: Math.min(100, (completed / totalSegments) * 100),
              bytesDone: downloadedBytes,
              bytesTotal: 0,
              speedBps: downloadedBytes / elapsed,
              segmentProgress: [...segmentProgress],
            },
            false
          );
        }
        segmentProgress[workerId] = 100;
      })
    );

    const ordered = initData ? [initData, ...buffers] : buffers;
    const data = concatUint8Arrays(ordered);
    onProgress(
      {
        status: statusKey,
        stageText: `Xong ${label}`,
        percent: 100,
        bytesDone: data.byteLength,
        bytesTotal: data.byteLength,
        segmentProgress: new Array(concurrency).fill(100),
      },
      true
    );
    return {
      data,
      isFmp4: media.hasInitMap,
      detectedAudioUrl: media.detectedAudioUrl,
    };
  } catch (err) {
    buffers.length = 0;
    initData = null;
    throw err;
  }
}

async function loadFFmpegCore() {
  if (typeof window.createFFmpegCore !== 'function') {
    throw new Error('Không tìm thấy window.createFFmpegCore (vendor/ffmpeg/ffmpeg-core.js).');
  }
  const wasmUrl = chrome.runtime.getURL('vendor/ffmpeg/ffmpeg-core.wasm');
  const wasmRes = await fetch(wasmUrl);
  if (!wasmRes.ok) {
    throw new Error(`Không đọc được ffmpeg-core.wasm (HTTP ${wasmRes.status})`);
  }
  const wasmBinary = new Uint8Array(await wasmRes.arrayBuffer());
  return window.createFFmpegCore({
    wasmBinary,
    locateFile: (p) => (p.endsWith('.wasm') ? wasmUrl : p),
  });
}

function safeUnlink(core, fileName) {
  try {
    core.FS.unlink(fileName);
  } catch {
    // ignore
  }
}

async function muxToMp4(videoResult, audioResult, onProgress) {
  onProgress(
    {
      status: 'muxing',
      stageText: audioResult ? 'Đang gộp hình + âm thanh sang MP4...' : 'Đang đóng gói sang MP4...',
      percent: 98,
    },
    true
  );

  await new Promise((r) => setTimeout(r, 25));

  let core = null;
  try {
    core = await loadFFmpegCore();
  } catch (err) {
    if (!audioResult && videoResult.isFmp4) {
      const data = videoResult.data;
      videoResult.data = null;
      return new Blob([data], { type: 'video/mp4' });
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

    core.exec(...args);
    let ret = core.ret;
    if (typeof core.reset === 'function') core.reset();

    if (ret !== 0 && fallbackArgs) {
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
      return new Blob([rawVideoBackup], { type: 'video/mp4' });
    }
    throw err;
  } finally {
    if (core) {
      safeUnlink(core, videoName);
      if (audioName) safeUnlink(core, audioName);
      safeUnlink(core, outName);
    }
    core = null;
  }
}

export async function runDownloadJob(job, { signal, onProgress }) {
  const parts = Math.max(1, Number(job.parts) || 4);
  const filename = `${sanitizeFilename(job.title)}.mp4`;

  let blob;
  if (job.kind === 'mp4') {
    blob = await downloadMp4(job.videoUrl, parts, signal, onProgress);
  } else {
    const videoResult = await downloadHlsStream(
      job.videoUrl,
      parts,
      'VIDEO',
      'downloading',
      signal,
      onProgress
    );

    const audioUrl =
      job.audioUrl ||
      videoResult.detectedAudioUrl ||
      (Array.isArray(job.candidateAudioUrls)
        ? job.candidateAudioUrls.find((u) => u && u !== job.videoUrl)
        : null);

    let audioResult = null;
    if (audioUrl) {
      audioResult = await downloadHlsStream(
        audioUrl,
        parts,
        'AUDIO',
        'downloading_audio',
        signal,
        onProgress
      );
    }

    if (signal.aborted) {
      videoResult.data = null;
      if (audioResult) audioResult.data = null;
      const e = new Error('Đã hủy');
      e.name = 'AbortError';
      throw e;
    }

    blob = await muxToMp4(videoResult, audioResult, onProgress);
  }

  return { blob, filename };
}