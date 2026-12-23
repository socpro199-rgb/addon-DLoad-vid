(function () {
  if (window.__mobileDlBubbleLoaded) return;
  window.__mobileDlBubbleLoaded = true;

  const ENABLED_KEY = 'floatingBubbleEnabled';
  const POS_KEY = 'floatingBubblePos';
  const BUBBLE_SIZE = 46;
  const EDGE_MARGIN = 6;
  const DRAG_THRESHOLD = 8;

  let isEnabled = true;
  let videoCount = 0;
  let myTabId = -1;
  let posRatio = { rx: 0.98, ry: 0.72 };
  let isPanelOpen = false;

  let hostEl = null;
  let bubbleWrapEl = null;
  let badgeEl = null;
  let buttonEl = null;
  let overlayEl = null;
  let iframeEl = null;

  function clampPosition(left, top) {
    const maxLeft = Math.max(EDGE_MARGIN, window.innerWidth - BUBBLE_SIZE - EDGE_MARGIN);
    const maxTop = Math.max(EDGE_MARGIN, window.innerHeight - BUBBLE_SIZE - EDGE_MARGIN);
    return {
      left: Math.min(maxLeft, Math.max(EDGE_MARGIN, left)),
      top: Math.min(maxTop, Math.max(EDGE_MARGIN, top)),
    };
  }

  function applyRatioPosition() {
    if (!bubbleWrapEl) return;
    const availW = Math.max(0, window.innerWidth - BUBBLE_SIZE - EDGE_MARGIN * 2);
    const availH = Math.max(0, window.innerHeight - BUBBLE_SIZE - EDGE_MARGIN * 2);
    const left = EDGE_MARGIN + availW * Math.min(1, Math.max(0, posRatio.rx));
    const top = EDGE_MARGIN + availH * Math.min(1, Math.max(0, posRatio.ry));
    const clamped = clampPosition(left, top);
    bubbleWrapEl.style.left = `${clamped.left}px`;
    bubbleWrapEl.style.top = `${clamped.top}px`;
  }

  function saveRatioFromPixels(left, top) {
    const availW = Math.max(1, window.innerWidth - BUBBLE_SIZE - EDGE_MARGIN * 2);
    const availH = Math.max(1, window.innerHeight - BUBBLE_SIZE - EDGE_MARGIN * 2);
    posRatio = {
      rx: Math.min(1, Math.max(0, (left - EDGE_MARGIN) / availW)),
      ry: Math.min(1, Math.max(0, (top - EDGE_MARGIN) / availH)),
    };
    try {
      chrome.storage.local.set({ [POS_KEY]: posRatio });
    } catch {
      // ignore
    }
  }

  function updateVisibility() {
    if (!hostEl) return;
    const inFullscreen = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    hostEl.style.display = isEnabled && !inFullscreen ? 'block' : 'none';
    if (inFullscreen && isPanelOpen) {
      closePanel();
    }
  }

  function updateBadge(count) {
    videoCount = Math.max(0, Number(count) || 0);
    if (!badgeEl || !buttonEl) return;
    if (videoCount > 0) {
      badgeEl.textContent = videoCount > 99 ? '99+' : String(videoCount);
      badgeEl.classList.add('show');
      buttonEl.classList.add('has-video');
    } else {
      badgeEl.textContent = '';
      badgeEl.classList.remove('show');
      buttonEl.classList.remove('has-video');
    }
  }

  function openPanel() {
    if (!overlayEl || !iframeEl) return;
    const buildUrl = (tabId) => {
      const qs = new URLSearchParams({ embedded: '1' });
      if (tabId >= 0) qs.set('sourceTab', String(tabId));
      return chrome.runtime.getURL(`popup.html?${qs.toString()}`);
    };

    const nextSrc = buildUrl(myTabId);
    if (iframeEl.src !== nextSrc) {
      iframeEl.src = nextSrc;
    } else {
      try {
        iframeEl.contentWindow?.postMessage({ type: 'MOBILE_DL_REFRESH' }, '*');
      } catch {
        // ignore
      }
    }

    isPanelOpen = true;
    overlayEl.classList.add('open');
  }

  function closePanel() {
    if (!overlayEl) return;
    isPanelOpen = false;
    overlayEl.classList.remove('open');
  }

  function togglePanel() {
    if (isPanelOpen) {
      closePanel();
    } else {
      if (myTabId < 0) {
        try {
          chrome.runtime.sendMessage({ type: 'GET_MY_TAB_ID' }, (res) => {
            if (!chrome.runtime.lastError && res?.ok) {
              myTabId = res.tabId;
            }
            openPanel();
          });
          return;
        } catch {
          // fall through
        }
      }
      openPanel();
    }
  }

  function createUI() {
    if (hostEl || !document.documentElement) return;

    hostEl = document.createElement('div');
    hostEl.id = '__mobile-dl-bubble-host';
    hostEl.style.cssText = [
      'position: fixed',
      'inset: 0',
      'z-index: 2147483647',
      'pointer-events: none',
      'margin: 0',
      'padding: 0',
      'border: none',
      'background: transparent',
      'display: none',
    ].join(';');

    const shadow = hostEl.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
      }
      .bubble-wrap {
        position: fixed;
        width: ${BUBBLE_SIZE}px;
        height: ${BUBBLE_SIZE}px;
        pointer-events: auto;
        user-select: none;
        -webkit-user-select: none;
        z-index: 2;
      }
      .bubble {
        width: 100%;
        height: 100%;
        border: 2px solid rgba(255, 255, 255, 0.88);
        border-radius: 50%;
        background: linear-gradient(135deg, rgba(37, 99, 235, 0.94), rgba(8, 145, 178, 0.94));
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.45);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 0;
        margin: 0;
        cursor: grab;
        touch-action: none;
        -webkit-tap-highlight-color: transparent;
        transition: transform 0.12s ease, opacity 0.15s ease;
        opacity: 0.88;
      }
      .bubble.has-video {
        background: linear-gradient(135deg, rgba(16, 185, 129, 0.96), rgba(37, 99, 235, 0.96));
        opacity: 0.97;
      }
      .bubble.dragging {
        cursor: grabbing;
        transform: scale(1.08);
        opacity: 1;
      }
      .icon {
        width: 22px;
        height: 22px;
        pointer-events: none;
      }
      .badge {
        position: absolute;
        top: -4px;
        right: -4px;
        min-width: 18px;
        height: 18px;
        padding: 0 4px;
        border-radius: 999px;
        background: #ef4444;
        color: #fff;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 10px;
        font-weight: 800;
        line-height: 18px;
        text-align: center;
        box-shadow: 0 1px 4px rgba(0, 0, 0, 0.45);
        pointer-events: none;
        display: none;
      }
      .badge.show {
        display: block;
      }
      .overlay {
        position: fixed;
        inset: 0;
        z-index: 3;
        background: rgba(2, 6, 23, 0.56);
        backdrop-filter: blur(2px);
        -webkit-backdrop-filter: blur(2px);
        display: none;
        align-items: center;
        justify-content: center;
        padding: 10px;
        pointer-events: auto;
      }
      .overlay.open {
        display: flex;
      }
      .panel {
        width: min(96vw, 430px);
        height: min(82vh, 690px);
        background: #0f172a;
        border: 1px solid #334155;
        border-radius: 14px;
        overflow: hidden;
        box-shadow: 0 14px 40px rgba(0, 0, 0, 0.65);
        display: flex;
        flex-direction: column;
      }
      .popup-frame {
        width: 100%;
        height: 100%;
        border: none;
        display: block;
        background: #0f172a;
      }
    `;

    bubbleWrapEl = document.createElement('div');
    bubbleWrapEl.className = 'bubble-wrap';

    buttonEl = document.createElement('button');
    buttonEl.type = 'button';
    buttonEl.className = 'bubble';
    buttonEl.title = 'Chạm để mở popup tải video (kéo để di chuyển)';
    buttonEl.innerHTML = `
      <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 4v11"></path>
        <path d="M7 11l5 5 5-5"></path>
        <path d="M5 19h14"></path>
      </svg>
    `;

    badgeEl = document.createElement('span');
    badgeEl.className = 'badge';

    bubbleWrapEl.appendChild(buttonEl);
    bubbleWrapEl.appendChild(badgeEl);

    overlayEl = document.createElement('div');
    overlayEl.className = 'overlay';

    const panel = document.createElement('div');
    panel.className = 'panel';

    iframeEl = document.createElement('iframe');
    iframeEl.className = 'popup-frame';
    iframeEl.allow = 'clipboard-write';

    panel.appendChild(iframeEl);
    overlayEl.appendChild(panel);

    overlayEl.addEventListener('click', (e) => {
      if (e.target === overlayEl) {
        closePanel();
      }
    });

    shadow.appendChild(style);
    shadow.appendChild(bubbleWrapEl);
    shadow.appendChild(overlayEl);
    document.documentElement.appendChild(hostEl);

    let pointerId = null;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;
    let moved = false;

    buttonEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      pointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      const rect = bubbleWrapEl.getBoundingClientRect();
      origLeft = rect.left;
      origTop = rect.top;
      moved = false;
      buttonEl.classList.add('dragging');
      try {
        buttonEl.setPointerCapture(pointerId);
      } catch {
        // ignore
      }
    });

    buttonEl.addEventListener('pointermove', (e) => {
      if (pointerId === null || e.pointerId !== pointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!moved && Math.hypot(dx, dy) > DRAG_THRESHOLD) {
        moved = true;
      }
      if (moved) {
        e.preventDefault();
        const clamped = clampPosition(origLeft + dx, origTop + dy);
        bubbleWrapEl.style.left = `${clamped.left}px`;
        bubbleWrapEl.style.top = `${clamped.top}px`;
      }
    });

    const endDrag = (e) => {
      if (pointerId === null || e.pointerId !== pointerId) return;
      const wasMoved = moved;
      const pid = pointerId;
      pointerId = null;
      moved = false;
      buttonEl.classList.remove('dragging');
      try {
        buttonEl.releasePointerCapture(pid);
      } catch {
        // ignore
      }

      if (wasMoved) {
        const rect = bubbleWrapEl.getBoundingClientRect();
        saveRatioFromPixels(rect.left, rect.top);
      } else {
        togglePanel();
      }
    };

    buttonEl.addEventListener('pointerup', endDrag);
    buttonEl.addEventListener('pointercancel', endDrag);

    applyRatioPosition();
    updateBadge(videoCount);
    updateVisibility();
  }

  function initState() {
    try {
      chrome.runtime.sendMessage({ type: 'GET_MY_TAB_ID' }, (res) => {
        if (!chrome.runtime.lastError && res?.ok) {
          myTabId = res.tabId;
        }
      });
      chrome.runtime.sendMessage({ type: 'GET_TAB_MEDIA_COUNT' }, (res) => {
        if (!chrome.runtime.lastError && res?.ok) {
          updateBadge(res.count);
        }
      });
    } catch {
      // ignore
    }
  }

  window.addEventListener('message', (e) => {
    if (iframeEl && e.source === iframeEl.contentWindow) {
      if (e.data?.type === 'MOBILE_DL_CLOSE_POPUP') {
        closePanel();
      }
    }
  });

  chrome.storage.local.get([ENABLED_KEY, POS_KEY], (res) => {
    isEnabled = typeof res[ENABLED_KEY] === 'boolean' ? res[ENABLED_KEY] : true;
    if (
      res[POS_KEY] &&
      typeof res[POS_KEY].rx === 'number' &&
      typeof res[POS_KEY].ry === 'number'
    ) {
      posRatio = res[POS_KEY];
    }
    createUI();
    applyRatioPosition();
    updateVisibility();
    initState();
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (changes[ENABLED_KEY]) {
      isEnabled = Boolean(changes[ENABLED_KEY].newValue);
      if (!isEnabled && isPanelOpen) closePanel();
      updateVisibility();
    }
    if (changes[POS_KEY]?.newValue) {
      const next = changes[POS_KEY].newValue;
      if (typeof next.rx === 'number' && typeof next.ry === 'number') {
        posRatio = next;
        applyRatioPosition();
      }
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'BUBBLE_BADGE_UPDATE') {
      updateBadge(msg.count);
    }
  });

  window.addEventListener('resize', applyRatioPosition);
  document.addEventListener('fullscreenchange', updateVisibility);
  document.addEventListener('webkitfullscreenchange', updateVisibility);
})();