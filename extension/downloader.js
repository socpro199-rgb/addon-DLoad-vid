import { runDownloadJob, cleanupAllTempCaches, formatError } from './lib/download-engine.js';

const stageBadge = document.getElementById('stageBadge');
const fileNameEl = document.getElementById('fileName');
const statusText = document.getElementById('statusText');
const overallBar = document.getElementById('overallBar');

const controller = new AbortController();
let currentJobId = null;

function sendBg(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (res) => {
      resolve(chrome.runtime.lastError ? null : res || null);
    });
  });
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'OFFSCREEN_CANCEL_JOB' && msg.jobId === currentJobId) {
    controller.abort();
  }
});

async function run() {
  const jobId = new URLSearchParams(location.search).get('job');
  if (!jobId) return;
  currentJobId = jobId;

  const jobRes = await sendBg({ type: 'ENGINE_GET_JOB', jobId });
  const job = jobRes?.job;
  if (!job) return;

  fileNameEl.textContent = `${job.title || 'video'}.mp4`;
  let dnrRuleId = null;
  let lastSent = 0;

  const emitProgress = (patch, force = false) => {
    if (patch.stageText) {
      stageBadge.textContent = patch.stageText;
      statusText.textContent = patch.stageText;
    }
    if (typeof patch.percent === 'number') {
      overallBar.style.width = `${Math.max(0, Math.min(100, patch.percent)).toFixed(1)}%`;
    }
    const now = Date.now();
    if (!force && now - lastSent < 180) return;
    lastSent = now;
    sendBg({ type: 'ENGINE_JOB_PROGRESS', jobId, patch });
  };

  try {
    const r = await sendBg({
      type: 'ENGINE_APPLY_REFERER',
      pageUrl: job.pageUrl,
      targetUrls: [job.videoUrl, job.audioUrl, ...(job.candidateAudioUrls || [])],
    });
    dnrRuleId = r?.ruleId ?? null;

    const { blob, filename } = await runDownloadJob(job, {
      signal: controller.signal,
      onProgress: emitProgress,
    });

    const blobUrl = URL.createObjectURL(blob);
    const saveRes = await sendBg({
      type: 'ENGINE_SAVE_BLOB',
      jobId,
      url: blobUrl,
      filename,
    });
    if (!saveRes?.ok) {
      throw new Error(saveRes?.error || 'Không thể lưu file MP4');
    }

    await sendBg({ type: 'ENGINE_JOB_DONE', jobId, size: blob.size, filename });
    setTimeout(() => {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // ignore
      }
    }, 90 * 1000);
  } catch (err) {
    const isCancel = controller.signal.aborted || err?.name === 'AbortError';
    await cleanupAllTempCaches();
    await sendBg({
      type: isCancel ? 'ENGINE_JOB_CANCELLED' : 'ENGINE_JOB_ERROR',
      jobId,
      error: isCancel ? 'Đã hủy và dọn bộ nhớ tạm.' : formatError(err),
    });
  } finally {
    if (dnrRuleId !== null) {
      await sendBg({ type: 'ENGINE_REMOVE_REFERER', ruleId: dnrRuleId });
    }
  }
}

run();