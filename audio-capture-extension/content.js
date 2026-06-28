// content.js — 视频发现 + 字幕渲染（音频捕获已迁移至 offscreen.js）

console.log('[AudioCapture] Content script 成功注入当前页面!');

// ═══════════════════════════════════════════════════════════════════════
// 1. 视频发现（仅日志 + 状态查询，不做音频捕获）
// ═══════════════════════════════════════════════════════════════════════

const knownVideos = new WeakSet();

function findAllVideos() {
  const results = [];
  function collect(root) {
    root.querySelectorAll('video').forEach(v => results.push(v));
    const iframes = root.querySelectorAll('iframe');
    for (const iframe of iframes) {
      try {
        const doc = iframe.contentDocument || iframe.contentWindow?.document;
        if (doc) collect(doc);
      } catch (e) { /* cross-origin */ }
    }
  }
  collect(document);
  return results;
}

function videoTag(video) {
  const src = video.src || video.currentSrc;
  return src ? '"' + src.substring(0, 80) + '"' : '<无 src>';
}

function onVideoDetected(video) {
  if (knownVideos.has(video)) return;
  knownVideos.add(video);
  console.log('[AudioCapture] ✔ 检测到 <video>:', videoTag(video));
}

function scanExisting(root = document, depth = 0) {
  root.querySelectorAll('video').forEach(v => onVideoDetected(v));
  const iframes = root.querySelectorAll('iframe');
  for (const iframe of iframes) {
    try {
      const doc = iframe.contentDocument || iframe.contentWindow?.document;
      if (doc) scanExisting(doc, depth + 1);
    } catch (e) { /* cross-origin */ }
  }
}

// MutationObserver：监控 video 的增删
const domObserver = new MutationObserver((mutations) => {
  for (const m of mutations) {
    for (const node of m.addedNodes) {
      if (node.nodeName === 'VIDEO') onVideoDetected(node);
      if (node.querySelectorAll) {
        node.querySelectorAll('video').forEach(v => onVideoDetected(v));
      }
    }
  }
});

function startObserving() {
  const root = document.body || document.documentElement;
  if (!root) { setTimeout(startObserving, 100); return; }
  domObserver.observe(root, { childList: true, subtree: true });
  console.log('[AudioCapture] MutationObserver 已启动');
  scanExisting();
}

// ═══════════════════════════════════════════════════════════════════════
// 2. 消息处理
// ═══════════════════════════════════════════════════════════════════════

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  switch (message.action || message.type) {
    case 'get-status':
      sendResponse({
        sessionCount: 0,
        videos: findAllVideos().map(v => v.src || v.currentSrc || '<无 src>')
      });
      break;

    case 'capture_started':
      showSystemStatus();
      break;

    case 'capture_stopped':
      clearSystemStatus();
      knownTasks.clear();
      break;

    case 'stream_subtitle':
    case 'show_subtitle':  // 兼容旧消息
      handleStreamSubtitle(message);
      break;
  }
});

// ═══════════════════════════════════════════════════════════════════════
// 3. Shadow DOM 字幕渲染 —— Span 独立挂载架构，绝不 innerHTML 清屏
// ═══════════════════════════════════════════════════════════════════════

const SUBTITLE_IDLE_MS = 5000;
const SUBTITLE_HOST_ID = 'audio-capture-subtitles';
const MAX_SPANS = 3;

let subtitleHost = null;
let subtitleShadow = null;
let subtitleWrapper = null;
let subtitleOriginal = null;
let subtitleList = null;
let idleSubtitleTimer = null;
let knownTasks = new Map();          // taskId → span 元素映射
let systemStatus = null;             // "正在连接翻译引擎..." 指示器

function ensureSubtitleContainer() {
  if (subtitleHost && subtitleHost.isConnected) return;
  if (subtitleHost && !subtitleHost.isConnected) {
    subtitleHost = null;
    subtitleShadow = null;
    subtitleWrapper = null;
    subtitleOriginal = null;
    subtitleList = null;
    systemStatus = null;
    knownTasks.clear();
  }

  subtitleHost = document.createElement('div');
  subtitleHost.id = SUBTITLE_HOST_ID;
  subtitleHost.style.cssText = [
    'position: fixed;',
    'bottom: 10%;',
    'left: 0;',
    'width: 100%;',
    'z-index: 2147483647;',
    'pointer-events: none;',
    'display: flex;',
    'justify-content: center;',
    'align-items: flex-end;'
  ].join('');

  subtitleShadow = subtitleHost.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = `
    .wrapper {
      display: none;
      flex-direction: column;
      align-items: center;
      gap: 8px;
      padding: 14px 28px;
      background: rgba(0, 0, 0, 0.72);
      border-radius: 10px;
      backdrop-filter: blur(4px);
      -webkit-backdrop-filter: blur(4px);
      max-width: 90vw;
    }
    .wrapper.on {
      display: flex;
    }
    .original-row {
      color: #ffffff;
      font-size: 17px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-weight: 400;
      text-shadow:
        0 1px 3px rgba(0, 0, 0, 0.85),
        0 0 8px rgba(0, 0, 0, 0.6);
      text-align: center;
      line-height: 1.45;
    }
    .subtitle-list {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 6px;
    }
    .subtitle-span {
      color: #ffd700;
      font-size: 22px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei",
                   "PingFang SC", "Noto Sans SC", sans-serif;
      font-weight: 600;
      text-shadow:
        0 2px 4px rgba(0, 0, 0, 0.9),
        0 0 10px rgba(0, 0, 0, 0.7);
      text-align: center;
      line-height: 1.45;
      transition: opacity 0.3s;
    }
    .subtitle-span.streaming::after {
      content: '|';
      animation: blink 0.6s infinite;
      color: #ffd700;
      font-weight: 300;
    }
    .subtitle-span.finished {
      opacity: 0.75;
    }
    @keyframes blink {
      0%, 100% { opacity: 1; }
      50% { opacity: 0; }
    }
    .system-status {
      color: rgba(255, 255, 255, 0.5);
      font-size: 14px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei",
                   "PingFang SC", "Noto Sans SC", sans-serif;
      font-style: italic;
      text-align: center;
      animation: status-fade 1.8s ease-in-out infinite;
    }
    @keyframes status-fade {
      0%, 100% { opacity: 0.35; }
      50%      { opacity: 0.85; }
    }
  `;

  subtitleWrapper = document.createElement('div');
  subtitleWrapper.className = 'wrapper';

  subtitleOriginal = document.createElement('div');
  subtitleOriginal.className = 'original-row';

  subtitleList = document.createElement('div');
  subtitleList.className = 'subtitle-list';

  subtitleWrapper.appendChild(subtitleOriginal);
  subtitleWrapper.appendChild(subtitleList);

  systemStatus = document.createElement('span');
  systemStatus.className = 'system-status';
  systemStatus.textContent = '正在连接翻译引擎...';
  systemStatus.style.display = 'none';
  subtitleWrapper.appendChild(systemStatus);

  subtitleShadow.appendChild(style);
  subtitleShadow.appendChild(subtitleWrapper);

  const mount = document.body || document.documentElement;
  if (mount) {
    mount.appendChild(subtitleHost);
    console.log('[AudioCapture] 字幕容器已挂载到', mount.nodeName);
  } else {
    setTimeout(ensureSubtitleContainer, 200);
  }
}

function showSystemStatus() {
  ensureSubtitleContainer();
  if (systemStatus) {
    systemStatus.style.display = '';
    subtitleWrapper.classList.add('on');
  }
}

function clearSystemStatus() {
  if (systemStatus) {
    systemStatus.style.display = 'none';
  }
  // 如果没有活跃的字幕 span，关闭 wrapper
  if (knownTasks.size === 0 && subtitleWrapper) {
    subtitleWrapper.classList.remove('on');
  }
}

function handleStreamSubtitle(msg) {
  ensureSubtitleContainer();

  const taskId = msg.taskId || '';
  if (!taskId) return;

  // ── 更新原文行 ────────────────────────────────────────────────────
  if (msg.original) {
    subtitleOriginal.textContent = msg.original;
  }

  // ── 首 token 到达：清除"正在连接"指示器 ────────────────────────
  if (msg.text && !msg.isFinal) {
    clearSystemStatus();
  }

  // ── 查找或创建 span ──────────────────────────────────────────────
  let span = knownTasks.get(taskId);
  if (!span) {
    span = document.createElement('span');
    span.id = 'subtitle-' + taskId;
    span.className = 'subtitle-span streaming';

    const taskNum = Number.parseInt(taskId, 10);
    let insertBefore = null;
    for (const [existingId, existingSpan] of knownTasks.entries()) {
      if (Number.parseInt(existingId, 10) > taskNum) {
        insertBefore = existingSpan;
        break;
      }
    }
    subtitleList.insertBefore(span, insertBefore);
    knownTasks.set(taskId, span);

    // 清理过期 span（超过 MAX_SPANS 句）
    pruneOldSpans();
  }

  // ── 追加文本 ──────────────────────────────────────────────────────
  if (msg.text) {
    span.textContent += msg.text;
    subtitleWrapper.classList.add('on');
    resetIdleTimer();
  }

  // ── 结束标记 ─────────────────────────────────────────────────────
  if (msg.isFinal) {
    span.classList.remove('streaming');
    span.classList.add('finished');
    resetIdleTimer();
  }
}

function pruneOldSpans() {
  while (knownTasks.size > MAX_SPANS) {
    // 移除最早创建的 span（Map 保持插入顺序）
    const [oldestId, oldestSpan] = knownTasks.entries().next().value;
    oldestSpan.style.opacity = '0';
    setTimeout(() => oldestSpan.remove(), 300);
    knownTasks.delete(oldestId);
  }
}

function resetIdleTimer() {
  clearTimeout(idleSubtitleTimer);
  idleSubtitleTimer = setTimeout(hideSubtitle, SUBTITLE_IDLE_MS);
}

function hideSubtitle() {
  if (subtitleWrapper) {
    subtitleWrapper.classList.remove('on');
    // 清除所有 span 的 streaming 状态
    knownTasks.forEach(span => span.classList.remove('streaming'));
  }
}

// ═══════════════════════════════════════════════════════════════════════
// 4. 启动入口
// ═══════════════════════════════════════════════════════════════════════

console.log('[AudioCapture] content.js 已加载，等待 DOM...');
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', startObserving);
} else {
  startObserving();
}
