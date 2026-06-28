// service-worker.js — 纯编排器：offscreen 生命周期 + streamId 获取
// 不做任何音频处理、WAV 编码或 API 调用 —— 全部下沉到 offscreen.js

let isCapturing = false;        // 防重入锁：确保 start/stop 操作幂等
let capturingTabId = null;
let connectedTabs = new Set();
let offscreenReady = false;
const CAPTURE_STATE_KEY = 'captureState';

// ═══════════════════════════════════════════════════════════════════════════
// 消息路由
// ═══════════════════════════════════════════════════════════════════════════

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.action || message.type) {

    // ── 离屏文档 → service worker → content script 字幕中转 ──
    case 'stream_subtitle':
    case 'show_subtitle':  // 兼容旧消息格式
      if (capturingTabId) {
        chrome.tabs.sendMessage(capturingTabId, {
          action: 'stream_subtitle',
          taskId: message.taskId || message.sentenceId || '',
          text: message.text || '',
          original: message.original || '',
          isFinal: message.isFinal !== undefined ? !!message.isFinal : !!message.done
        }).catch(() => {});
      }
      break;

    case 'start_capture':
      handleStartCapture().then(sendResponse);
      return true;

    case 'stop_capture':
      handleStopCapture().then(() => sendResponse({ ok: true }));
      return true;

    case 'get-status':
      getStatus().then(sendResponse);
      return true;
  }
});

async function getStatus() {
  const data = await chrome.storage.local.get(['siliconApiKey', 'groqApiKey', CAPTURE_STATE_KEY]);
  await restoreCaptureState(data[CAPTURE_STATE_KEY]);

  return {
    apiKeySet: !!data.siliconApiKey,
    groqApiKeySet: !!data.groqApiKey,
    capturing: isCapturing,
    activeTabId: capturingTabId,
    tabs: connectedTabs.size
  };
}

async function restoreCaptureState(savedState) {
  if (isCapturing) {
    await validateCaptureTab();
    return;
  }

  if (!savedState?.capturing || !savedState.tabId) return;

  const hasOffscreen = await chrome.offscreen.hasDocument().catch(() => false);
  if (!hasOffscreen) {
    await setCaptureState(false, null);
    return;
  }

  const tabExists = await tabStillExists(savedState.tabId);
  if (!tabExists) {
    await setCaptureState(false, null);
    return;
  }

  isCapturing = true;
  capturingTabId = savedState.tabId;
  connectedTabs = new Set([savedState.tabId]);
  offscreenReady = true;
}

async function validateCaptureTab() {
  if (!capturingTabId) return;
  if (await tabStillExists(capturingTabId)) return;
  await handleStopCapture();
}

async function tabStillExists(tabId) {
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch (_) {
    return false;
  }
}

async function setCaptureState(capturing, tabId) {
  if (!capturing || !tabId) {
    await chrome.storage.local.remove(CAPTURE_STATE_KEY);
    return;
  }

  await chrome.storage.local.set({
    [CAPTURE_STATE_KEY]: {
      capturing: true,
      tabId,
      startedAt: Date.now()
    }
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// 开始捕获 —— 唯一真理来源读 storage，防重入保护
// ═══════════════════════════════════════════════════════════════════════════

async function handleStartCapture() {
  // ── 防重入：多次点击静默忽略 ──────────────────────────────────────
  if (isCapturing) {
    console.warn('[AudioCapture SW] 已在捕获中，忽略重复 start 请求');
    return { ok: false, error: 'ALREADY_CAPTURING' };
  }

  try {
    // ── 唯一真理来源：service worker 独立读 storage ─────────────────
    const data = await chrome.storage.local.get(['siliconApiKey', 'groqApiKey', 'sourceLang']);
    const apiKey = data.siliconApiKey;
    const groqApiKey = data.groqApiKey || '';
    const sourceLang = data.sourceLang || 'auto';
    console.log('[AudioCapture SW] SiliconFlow Key 前5位:', apiKey ? apiKey.substring(0, 5) : 'UNDEFINED');
    console.log('[AudioCapture SW] Groq Key 已配置:', !!groqApiKey);
    console.log('[AudioCapture SW] 源语言:', sourceLang);

    if (!apiKey) {
      return { ok: false, error: 'MISSING_API_KEY' };
    }

    // ── 确定目标标签页 ──────────────────────────────────────────────
    let targetTabId = capturingTabId;
    if (!targetTabId) {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) {
        return { ok: false, error: 'NO_ACTIVE_TAB' };
      }
      targetTabId = tab.id;
    }

    // ── 停止旧捕获（如果存在） ──────────────────────────────────────
    if (capturingTabId && offscreenReady) {
      await stopOffscreenCapture();
    }

    // ── 确保 offscreen document 存在（已存在则复用，绝不重复创建） ─
    const hasOffscreen = await chrome.offscreen.hasDocument();
    if (!hasOffscreen) {
      try {
        await chrome.offscreen.createDocument({
          url: 'offscreen/offscreen.html',
          reasons: ['USER_MEDIA'],
          justification: 'Audio capture via tabCapture for real-time translation'
        });
        console.log('[AudioCapture SW] offscreen document 已创建');
      } catch (err) {
        console.error('[AudioCapture SW] 创建 offscreen 失败:', err.message);
        return { ok: false, error: 'OFFSCREEN_CREATE_FAILED' };
      }
    } else {
      console.log('[AudioCapture SW] 复用已有 offscreen document');
    }

    // ── 获取 streamId ────────────────────────────────────────────────
    let streamId;
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId });
      console.log('[AudioCapture SW] streamId 已获取, tab=%s', targetTabId);
    } catch (err) {
      console.error('[AudioCapture SW] getMediaStreamId 失败:', err.message);
      return { ok: false, error: 'TAB_CAPTURE_FAILED' };
    }

    // ── 发给 offscreen ──────────────────────────────────────────────
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'start-capture',
        streamId: streamId,
        targetTabId: targetTabId,
        apiKey: apiKey,
        groqApiKey: groqApiKey,
        sourceLang: sourceLang
      });
      if (!res || !res.ok) {
        return { ok: false, error: res?.error || 'OFFSCREEN_START_FAILED' };
      }
    } catch (e) {
      return { ok: false, error: 'OFFSCREEN_COMM_FAILED' };
    }

    // ── 状态锁定 ────────────────────────────────────────────────────
    isCapturing = true;
    capturingTabId = targetTabId;
    connectedTabs.add(targetTabId);
    offscreenReady = true;
    await setCaptureState(true, targetTabId);
    console.log('[AudioCapture SW] 捕获已开始, tab=%s', targetTabId);

    // 通知 content.js 显示"正在连接翻译引擎..."指示器
    chrome.tabs.sendMessage(targetTabId, {
      action: 'capture_started'
    }).catch(() => {});

    return { ok: true };
  } catch (err) {
    console.error('[AudioCapture SW] handleStartCapture 异常:', err.message);
    return { ok: false, error: 'UNKNOWN_ERROR' };
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 停止捕获
// ═══════════════════════════════════════════════════════════════════════════

async function handleStopCapture() {
  const stoppedTabId = capturingTabId;
  if (capturingTabId) {
    await stopOffscreenCapture();
    chrome.tabs.sendMessage(capturingTabId, {
      action: 'capture_stopped'
    }).catch(() => {});
    capturingTabId = null;
  }
  if (stoppedTabId) {
    connectedTabs.delete(stoppedTabId);
  }
  isCapturing = false;
  await setCaptureState(false, null);
}

async function stopOffscreenCapture() {
  try {
    await chrome.runtime.sendMessage({ type: 'stop-capture' });
  } catch (_) {}
  offscreenReady = false;
}

// ═══════════════════════════════════════════════════════════════════════════
// 清理
// ═══════════════════════════════════════════════════════════════════════════

chrome.tabs.onRemoved.addListener(async (tabId) => {
  connectedTabs.delete(tabId);
  if (tabId === capturingTabId) {
    await handleStopCapture();
  }
});
