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
  let posRatio = { rx: 0.98, ry: 0.72 }; // mặc định: cạnh phải, phía dưới một chút
  let hostEl = null;
  let badgeEl = null;
  let buttonEl = null;

  function clampPosition(left, top) {
    const maxLeft = Math.max(EDGE_MARGIN, window.innerWidth - BUBBLE_SIZE - EDGE_MARGIN);
    const maxTop = Math.max(EDGE_MARGIN, window.innerHeight - BUBBLE_SIZE - EDGE_MARGIN);
    return {
      left: Math.min(maxLeft, Math.max(EDGE_MARGIN, left)),
      top: Math.min(maxTop, Math.max(EDGE_MARGIN, top)),
    };
  }

  function applyRatioPosition() {
    if (!hostEl) return;
    const availW = Math.max(0, window.innerWidth - BUBBLE_SIZE - EDGE_MARGIN * 2);
    const availH = Math.max(0, window.innerHeight - BUBBLE_SIZE - EDGE_MARGIN * 2);
    const left = EDGE_MARGIN + availW * Math.min(1, Math.max(0, posRatio.rx));
    const top = EDGE_MARGIN + availH * Math.min(1, Math.max(0, posRatio.ry));
    const clamped = clampPosition(left, top);
    hostEl.style.left = `${clamped.left}px`;
    hostEl.style.top = `${clamped.top}px`;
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
      // ignore if extension context invalidated
    }
  }

  function updateVisibility() {
    if (!hostEl) return;
    const inFullscreen = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    hostEl.style.display = isEnabled && !inFullscreen ? 'block' : 'none';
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

  function createBubble() {
    if (hostEl || !document.documentElement) return;

    hostEl = document.createElement('div');
    hostEl.id = '__mobile-dl-bubble-host';
    hostEl.style.cssText = [
      'position: fixed',
      'z-index: 2147483647',
      `width: ${BUBBLE_SIZE}px`,
      `height: ${BUBBLE_SIZE}px`,
      'margin: 0',
      'padding: 0',
      'border: none',
      'background: transparent',
      'pointer-events: auto',
      'display: none',
    ].join(';');

    const shadow = hostEl.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
      }
      .wrap {
        position: relative;
        width: ${BUBBLE_SIZE}px;
        height: ${BUBBLE_SIZE}px;
        user-select: none;
        -webkit-user-select: none;
      }
      .bubble {
        width: 100%;
        height: 100%;
        border: 2px solid rgba(255, 255, 255, 0.85);
        border-radius: 50%;
        background: linear-gradient(135deg, rgba(37, 99, 235, 0.92), rgba(8, 145, 178, 0.92));
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.42);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 0;
        margin: 0;
        cursor: grab;
        touch-action: none;
        -webkit-tap-highlight-color: transparent;
        transition: transform 0.12s ease, opacity 0.15s ease;
        opacity: 0.86;
      }
      .bubble.has-video {
        background: linear-gradient(135deg, rgba(16, 185, 129, 0.96), rgba(37, 99, 235, 0.96));
        opacity: 0.96;
      }
      .bubble:active,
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
        color: #ffffff;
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
    `;

    const wrap = document.createElement('div');
    wrap.className = 'wrap';

    buttonEl = document.createElement('button');
    buttonEl.type = 'button';
    buttonEl.className = 'bubble';
    buttonEl.title = 'Mở nhanh trình tải video (kéo để di chuyển)';
    buttonEl.innerHTML = `
      <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 4v11"></path>
        <path d="M7 11l5 5 5-5"></path>
        <path d="M5 19h14"></path>
      </svg>
    `;

    badgeEl = document.createElement('span');
    badgeEl.className = 'badge';

    wrap.appendChild(buttonEl);
    wrap.appendChild(badgeEl);
    shadow.appendChild(style);
    shadow.appendChild(wrap);
    document.documentElement.appendChild(hostEl);

    // Drag & tap handling with Pointer Events (works smoothly for touch & mouse)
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
      const rect = hostEl.getBoundingClientRect();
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
        hostEl.style.left = `${clamped.left}px`;
        hostEl.style.top = `${clamped.top}px`;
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
        const rect = hostEl.getBoundingClientRect();
        saveRatioFromPixels(rect.left, rect.top);
      } else {
        // Short tap -> open addon popup targeting this exact tab
        try {
          chrome.runtime.sendMessage({ type: 'OPEN_POPUP_FOR_TAB' });
        } catch {
          // ignore
        }
      }
    };

    buttonEl.addEventListener('pointerup', endDrag);
    buttonEl.addEventListener('pointercancel', endDrag);

    applyRatioPosition();
    updateBadge(videoCount);
    updateVisibility();
  }

  function requestInitialCount() {
    try {
      chrome.runtime.sendMessage({ type: 'GET_TAB_MEDIA_COUNT' }, (res) => {
        if (chrome.runtime.lastError) return;
        if (res?.ok) {
          updateBadge(res.count);
        }
      });
    } catch {
      // ignore
    }
  }

  // Load saved toggle state & position
  chrome.storage.local.get([ENABLED_KEY, POS_KEY], (res) => {
    if (typeof res[ENABLED_KEY] === 'boolean') {
      isEnabled = res[ENABLED_KEY];
    } else {
      isEnabled = true;
    }
    if (
      res[POS_KEY] &&
      typeof res[POS_KEY].rx === 'number' &&
      typeof res[POS_KEY].ry === 'number'
    ) {
      posRatio = res[POS_KEY];
    }
    createBubble();
    applyRatioPosition();
    updateVisibility();
    requestInitialCount();
  });

  // React immediately when user toggles bubble ON/OFF or drags it in another tab
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (changes[ENABLED_KEY]) {
      isEnabled = Boolean(changes[ENABLED_KEY].newValue);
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

  // Receive live detected video count updates from background.js
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'BUBBLE_BADGE_UPDATE') {
      updateBadge(msg.count);
    }
  });

  // Keep bubble inside screen on orientation change / resize
  window.addEventListener('resize', () => {
    applyRatioPosition();
  });

  // Hide bubble automatically during fullscreen video playback
  document.addEventListener('fullscreenchange', updateVisibility);
  document.addEventListener('webkitfullscreenchange', updateVisibility);
})();
