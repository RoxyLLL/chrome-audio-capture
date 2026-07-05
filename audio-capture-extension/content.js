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
// 3. Shadow DOM 字幕渲染 —— 块状双语渲染 + 拖拽支持
// ═══════════════════════════════════════════════════════════════════════

const SUBTITLE_IDLE_MS = 5000;
const SUBTITLE_HOST_ID = 'audio-capture-subtitles';
const MAX_SPANS = 5; // 增加显示句数

let subtitleHost = null;
let subtitleShadow = null;
let subtitleWrapper = null;
let subtitleList = null;
let subtitleHeader = null;
let idleSubtitleTimer = null;
let knownTasks = new Map();          // taskId → { block, origDiv, transDiv }
let systemStatus = null;             // "正在连接翻译引擎..." 指示器

// 拖拽相关状态
let isDragging = false;
let dragStartX = 0;
let dragStartY = 0;
let initialLeft = 0;
let initialTop = 0;

function ensureSubtitleContainer() {
  if (subtitleHost && subtitleHost.isConnected) return;
  if (subtitleHost && !subtitleHost.isConnected) {
    subtitleHost = null;
    subtitleShadow = null;
    subtitleWrapper = null;
    subtitleHeader = null;
    subtitleList = null;
    systemStatus = null;
    knownTasks.clear();
  }

  subtitleHost = document.createElement('div');
  subtitleHost.id = SUBTITLE_HOST_ID;
  subtitleHost.style.cssText = [
    'position: fixed;',
    'bottom: 10%;',
    'left: 50%;',
    'transform: translateX(-50%);',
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
      pointer-events: auto;
      display: none;
      flex-direction: column;
      background: rgba(28, 28, 28, 0.85);
      border-radius: 12px;
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      width: 800px;
      max-width: 90vw;
      box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5);
      border: 1px solid rgba(255, 255, 255, 0.1);
      overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
    }
    .wrapper.on {
      display: flex;
    }
    .drag-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 8px 16px;
      background: rgba(0, 0, 0, 0.4);
      border-bottom: 1px solid rgba(255, 255, 255, 0.05);
      cursor: grab;
      user-select: none;
    }
    .drag-header:active {
      cursor: grabbing;
    }
    .header-left, .header-right {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .icon-btn {
      background: none;
      border: none;
      color: rgba(255, 255, 255, 0.7);
      cursor: pointer;
      font-size: 16px;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 4px;
      border-radius: 4px;
      transition: all 0.2s;
    }
    .icon-btn:hover {
      color: white;
      background: rgba(255, 255, 255, 0.1);
    }
    .play-pause-btn {
      background: #d93025;
      color: white;
      border-radius: 50%;
      width: 28px;
      height: 28px;
    }
    .play-pause-btn:hover {
      background: #e53935;
    }
    .lang-select {
      color: rgba(255, 255, 255, 0.9);
      font-size: 14px;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .content-area {
      padding: 16px 24px;
      display: flex;
      flex-direction: column;
      gap: 16px;
      max-height: 400px;
      overflow-y: auto;
    }
    .content-area::-webkit-scrollbar {
      width: 6px;
    }
    .content-area::-webkit-scrollbar-thumb {
      background: rgba(255, 255, 255, 0.2);
      border-radius: 3px;
    }
    .subtitle-block {
      display: flex;
      flex-direction: column;
      gap: 6px;
      transition: opacity 0.3s;
    }
    .original-text {
      color: rgba(255, 255, 255, 0.65);
      font-size: 15px;
      line-height: 1.5;
    }
    .translated-text {
      color: #ffffff;
      font-size: 18px;
      font-weight: 500;
      line-height: 1.5;
      text-shadow: 0 1px 2px rgba(0,0,0,0.5);
    }
    .translated-text.streaming::after {
      content: '|';
      animation: blink 0.6s infinite;
      color: #ffd700;
      font-weight: 300;
      margin-left: 2px;
    }
    .translated-text.finished {
      opacity: 0.9;
    }
    @keyframes blink {
      0%, 100% { opacity: 1; }
      50% { opacity: 0; }
    }
    .system-status {
      color: rgba(255, 255, 255, 0.5);
      font-size: 14px;
      font-style: italic;
      text-align: center;
      padding: 10px;
      animation: status-fade 1.8s ease-in-out infinite;
    }
    @keyframes status-fade {
      0%, 100% { opacity: 0.35; }
      50%      { opacity: 0.85; }
    }
  `;

  subtitleWrapper = document.createElement('div');
  subtitleWrapper.className = 'wrapper';

  subtitleHeader = document.createElement('div');
  subtitleHeader.className = 'drag-header';
  subtitleHeader.innerHTML = \`
    <div class="header-left">
      <button class="icon-btn play-pause-btn">⏸</button>
      <div class="lang-select">英文 ⇄ 中文普通话</div>
    </div>
    <div class="header-right">
      <button class="icon-btn" title="Settings">⚙</button>
      <button class="icon-btn close-btn" title="Close">✕</button>
    </div>
  \`;

  // 绑定拖拽事件
  subtitleHeader.addEventListener('mousedown', onDragStart);
  window.addEventListener('mousemove', onDragMove, true);
  window.addEventListener('mouseup', onDragEnd, true);

  // 绑定关闭按钮事件
  subtitleHeader.querySelector('.close-btn').addEventListener('click', () => {
    hideSubtitle();
  });

  subtitleList = document.createElement('div');
  subtitleList.className = 'content-area';

  subtitleWrapper.appendChild(subtitleHeader);
  subtitleWrapper.appendChild(subtitleList);

  systemStatus = document.createElement('div');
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

// 拖拽逻辑实现
function onDragStart(e) {
  if (e.target.closest('button')) return; // 点击按钮时不拖拽
  isDragging = true;
  dragStartX = e.clientX;
  dragStartY = e.clientY;

  // 切换为绝对定位以支持自由拖拽，移除 bottom 和 transform
  const rect = subtitleHost.getBoundingClientRect();
  subtitleHost.style.transform = 'none';
  subtitleHost.style.bottom = 'auto';
  subtitleHost.style.right = 'auto';
  subtitleHost.style.left = rect.left + 'px';
  subtitleHost.style.top = rect.top + 'px';

  initialLeft = rect.left;
  initialTop = rect.top;

  e.preventDefault();
}

function onDragMove(e) {
  if (!isDragging) return;
  const dx = e.clientX - dragStartX;
  const dy = e.clientY - dragStartY;
  subtitleHost.style.left = (initialLeft + dx) + 'px';
  subtitleHost.style.top = (initialTop + dy) + 'px';
}

function onDragEnd() {
  isDragging = false;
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
  if (knownTasks.size === 0 && subtitleWrapper) {
    subtitleWrapper.classList.remove('on');
  }
}

function handleStreamSubtitle(msg) {
  ensureSubtitleContainer();

  const taskId = msg.taskId || '';
  if (!taskId) return;

  if (msg.text && !msg.isFinal) {
    clearSystemStatus();
  }

  let blockInfo = knownTasks.get(taskId);
  if (!blockInfo) {
    const block = document.createElement('div');
    block.className = 'subtitle-block';

    const origDiv = document.createElement('div');
    origDiv.className = 'original-text';

    const transDiv = document.createElement('div');
    transDiv.className = 'translated-text streaming';

    block.appendChild(origDiv);
    block.appendChild(transDiv);

    const taskNum = Number.parseInt(taskId, 10);
    let insertBefore = null;
    for (const [existingId, info] of knownTasks.entries()) {
      if (Number.parseInt(existingId, 10) > taskNum) {
        insertBefore = info.block;
        break;
      }
    }
    subtitleList.insertBefore(block, insertBefore);
    blockInfo = { block, origDiv, transDiv };
    knownTasks.set(taskId, blockInfo);

    pruneOldSpans();
  }

  if (msg.original) {
    blockInfo.origDiv.textContent = msg.original;
    subtitleWrapper.classList.add('on');
    resetIdleTimer();
  }

  if (msg.text) {
    blockInfo.transDiv.textContent += msg.text;
    subtitleWrapper.classList.add('on');
    resetIdleTimer();
  }

  if (msg.isFinal) {
    blockInfo.transDiv.classList.remove('streaming');
    blockInfo.transDiv.classList.add('finished');
    resetIdleTimer();
  }
  
  // 自动滚动到底部
  if (subtitleList) {
    subtitleList.scrollTop = subtitleList.scrollHeight;
  }
}

function pruneOldSpans() {
  while (knownTasks.size > MAX_SPANS) {
    const [oldestId, info] = knownTasks.entries().next().value;
    info.block.style.opacity = '0';
    setTimeout(() => info.block.remove(), 300);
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
    knownTasks.forEach(info => info.transDiv.classList.remove('streaming'));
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
