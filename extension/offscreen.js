import { runDownloadJob, cleanupAllTempCaches } from './lib/download-engine.js';

const activeControllers = new Map();
const blobUrls = new Map();

function sendToBackground(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(res || null);
      });
    } catch {
      resolve(null);
    }
  });
}

async function executeJob(job) {
  if (!job?.id) return;
  if (activeControllers.has(job.id)) {
    activeControllers.get(job.id).abort();
    activeControllers.delete(job.id);
  }

  const controller = new AbortController();
  activeControllers.set(job.id, controller);

  let dnrRuleId = null;
  let lastProgressSent = 0;

  const emitProgress = (patch, force = false) => {
    const now = Date.now();
    if (!force && now - lastProgressSent < 180) return;
    lastProgressSent = now;
    sendToBackground({
      type: 'ENGINE_JOB_PROGRESS',
      jobId: job.id,
      patch,
    });
  };

  try {
    const ruleRes = await sendToBackground({
      type: 'ENGINE_APPLY_REFERER',
      pageUrl: job.pageUrl,
      targetUrls: [job.videoUrl, job.audioUrl, ...(job.candidateAudioUrls || [])],
    });
    dnrRuleId = ruleRes?.ruleId ?? null;

    const { blob, filename } = await runDownloadJob(job, {
      signal: controller.signal,
      onProgress: emitProgress,
    });

    const blobUrl = URL.createObjectURL(blob);
    blobUrls.set(job.id, blobUrl);

    emitProgress(
      {
        status: 'saving',
        stageText: 'Đang lưu file MP4...',
        percent: 100,
        bytesDone: blob.size,
        bytesTotal: blob.size,
        speedBps: 0,
      },
      true
    );

    const saveRes = await sendToBackground({
      type: 'ENGINE_SAVE_BLOB',
      jobId: job.id,
      url: blobUrl,
      filename,
    });

    if (!saveRes?.ok) {
      throw new Error(saveRes?.error || 'Không thể chuyển file sang trình tải xuống');
    }

    sendToBackground({
      type: 'ENGINE_JOB_DONE',
      jobId: job.id,
      size: blob.size,
      filename,
    });

    // Giữ blob URL 90 giây để Android Download Manager đọc xong toàn bộ file
    setTimeout(() => {
      const u = blobUrls.get(job.id);
      if (u) {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // ignore
        }
        blobUrls.delete(job.id);
      }
    }, 90 * 1000);
  } catch (err) {
    const isCancel = controller.signal.aborted || err?.name === 'AbortError';
    await cleanupAllTempCaches();
    sendToBackground({
      type: isCancel ? 'ENGINE_JOB_CANCELLED' : 'ENGINE_JOB_ERROR',
      jobId: job.id,
      error: isCancel
        ? 'Đã hủy và dọn bộ nhớ tạm.'
        : err?.message || String(err || 'Lỗi không xác định'),
    });
  } finally {
    activeControllers.delete(job.id);
    if (dnrRuleId !== null) {
      sendToBackground({ type: 'ENGINE_REMOVE_REFERER', ruleId: dnrRuleId });
    }
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;

  if (msg.type === 'OFFSCREEN_PING') {
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'OFFSCREEN_START_JOB') {
    executeJob(msg.job);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'OFFSCREEN_CANCEL_JOB') {
    const controller = activeControllers.get(msg.jobId);
    if (controller) {
      controller.abort();
      activeControllers.delete(msg.jobId);
    }
    const oldUrl = blobUrls.get(msg.jobId);
    if (oldUrl) {
      try {
        URL.revokeObjectURL(oldUrl);
      } catch {
        // ignore
      }
      blobUrls.delete(msg.jobId);
    }
    cleanupAllTempCaches();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'OFFSCREEN_REVOKE_BLOB') {
    const oldUrl = blobUrls.get(msg.jobId);
    if (oldUrl) {
      try {
        URL.revokeObjectURL(oldUrl);
      } catch {
        // ignore
      }
      blobUrls.delete(msg.jobId);
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});