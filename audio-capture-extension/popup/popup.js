// popup.js — 控制面板逻辑 (Serverless v0.3.0)
// popup 只负责 UI 交互和发送命令，绝不读取或携带 API Key

const btnStart  = document.getElementById('btn-start');
const btnStop   = document.getElementById('btn-stop');
const btnSave   = document.getElementById('btn-save-key');
const btnSaveGroq = document.getElementById('btn-save-groq-key');
const keyInput  = document.getElementById('apikey-input');
const groqKeyInput = document.getElementById('groq-apikey-input');
const keyHint   = document.getElementById('apikey-saved-hint');
const groqKeyHint = document.getElementById('groq-apikey-saved-hint');
const langSelect = document.getElementById('source-lang');
const apikeyStatusEl = document.getElementById('apikey-status');
const captureStatusEl = document.getElementById('capture-status');
const sessionCountEl = document.getElementById('session-count');
const apiKeyDot = document.getElementById('apikey-dot');
const captureDot = document.getElementById('capture-dot');

const STORAGE_KEY      = 'siliconApiKey';
const STORAGE_GROQ_KEY = 'groqApiKey';
const STORAGE_LANG_KEY = 'sourceLang';

function setStatusDot(dot, active) {
  if (!dot) return;
  dot.classList.toggle('on', !!active);
  dot.classList.toggle('off', !active);
}

// ═══════════════════════════════════════════════════════════════════════
// 加载已保存的 API Key → 自动回填输入框
// ═══════════════════════════════════════════════════════════════════════

async function loadSavedSettings() {
  try {
    const data = await chrome.storage.local.get([STORAGE_KEY, STORAGE_GROQ_KEY, STORAGE_LANG_KEY]);
    if (data[STORAGE_KEY]) {
      keyInput.value = data[STORAGE_KEY];
      apikeyStatusEl.textContent = '已配置';
      apikeyStatusEl.style.color = '#22c55e';
      setStatusDot(apiKeyDot, true);
    } else {
      apikeyStatusEl.textContent = '未设置';
      apikeyStatusEl.style.color = '#ef4444';
      setStatusDot(apiKeyDot, false);
    }
    // Groq Key 回显
    if (data[STORAGE_GROQ_KEY]) {
      groqKeyInput.value = '***';
    }
    // 回显语言选择
    if (data[STORAGE_LANG_KEY]) {
      langSelect.value = data[STORAGE_LANG_KEY];
    }
  } catch (_) {
    apikeyStatusEl.textContent = '读取失败';
    apikeyStatusEl.style.color = '#ef4444';
    setStatusDot(apiKeyDot, false);
  }
}

// ═══════════════════════════════════════════════════════════════════════
// 保存 API Key
// ═══════════════════════════════════════════════════════════════════════

btnSave.addEventListener('click', async () => {
  const raw = keyInput.value.trim();

  if (raw === '***') {
    keyHint.textContent = '如需更换 Key 请直接输入新值';
    keyHint.style.color = '#f59e0b';
    setTimeout(() => { keyHint.textContent = ''; }, 2000);
    return;
  }

  if (!raw) {
    keyHint.textContent = 'API Key 不能为空';
    keyHint.style.color = '#ef4444';
    return;
  }
  if (!raw.startsWith('sk-')) {
    keyHint.textContent = 'Key 格式有误，应以 sk- 开头';
    keyHint.style.color = '#ef4444';
    return;
  }

  try {
    const sourceLang = langSelect.value;
    await chrome.storage.local.set({
      [STORAGE_KEY]: raw,
      [STORAGE_LANG_KEY]: sourceLang
    });

    // 二次读取验证写入成功
    const verify = await chrome.storage.local.get(STORAGE_KEY);
    if (verify[STORAGE_KEY] !== raw) {
      throw new Error('存储验证失败');
    }

    keyHint.textContent = '保存成功！';
    keyHint.style.color = '#22c55e';
    keyInput.value = '***';
    apikeyStatusEl.textContent = '已配置';
    apikeyStatusEl.style.color = '#22c55e';
    setStatusDot(apiKeyDot, true);

    setTimeout(() => { keyHint.textContent = ''; }, 3000);
  } catch (e) {
    keyHint.textContent = '保存失败: ' + (e.message || '未知错误');
    keyHint.style.color = '#ef4444';
  }
});

// Groq API Key 保存
btnSaveGroq.addEventListener('click', async () => {
  const raw = groqKeyInput.value.trim();

  if (raw === '***') {
    groqKeyHint.textContent = '如需更换 Key 请直接输入新值';
    groqKeyHint.style.color = '#f59e0b';
    setTimeout(() => { groqKeyHint.textContent = ''; }, 2000);
    return;
  }

  if (!raw) {
    // 允许清空：删除 Groq Key 后仅使用 SenseVoiceSmall
    await chrome.storage.local.remove(STORAGE_GROQ_KEY);
    groqKeyInput.value = '';
    groqKeyHint.textContent = '已清除，将仅使用 SenseVoiceSmall';
    groqKeyHint.style.color = '#f59e0b';
    setTimeout(() => { groqKeyHint.textContent = ''; }, 3000);
    return;
  }
  if (!raw.startsWith('gsk_')) {
    groqKeyHint.textContent = 'Groq Key 格式有误，应以 gsk_ 开头';
    groqKeyHint.style.color = '#ef4444';
    return;
  }

  try {
    await chrome.storage.local.set({ [STORAGE_GROQ_KEY]: raw });
    const verify = await chrome.storage.local.get(STORAGE_GROQ_KEY);
    if (verify[STORAGE_GROQ_KEY] !== raw) {
      throw new Error('存储验证失败');
    }

    groqKeyHint.textContent = '保存成功！';
    groqKeyHint.style.color = '#22c55e';
    groqKeyInput.value = '***';

    setTimeout(() => { groqKeyHint.textContent = ''; }, 3000);
  } catch (e) {
    groqKeyHint.textContent = '保存失败: ' + (e.message || '未知错误');
    groqKeyHint.style.color = '#ef4444';
  }
});

// 点击输入框时，如果当前是掩码状态则清空
keyInput.addEventListener('focus', () => {
  if (keyInput.value === '***') {
    keyInput.value = '';
  }
});

groqKeyInput.addEventListener('focus', () => {
  if (groqKeyInput.value === '***') {
    groqKeyInput.value = '';
  }
});

langSelect.addEventListener('change', async () => {
  try {
    await chrome.storage.local.set({ [STORAGE_LANG_KEY]: langSelect.value });
  } catch (e) {
    console.warn('[Popup] Failed to save source language:', e.message);
  }
});

// ═══════════════════════════════════════════════════════════════════════
// 查询 service worker 状态
// ═══════════════════════════════════════════════════════════════════════

async function refreshStatus() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'get-status' });
    apikeyStatusEl.textContent = res.apiKeySet ? '已配置' : '未设置';
    apikeyStatusEl.style.color = res.apiKeySet ? '#22c55e' : '#ef4444';
    setStatusDot(apiKeyDot, res.apiKeySet);

    captureStatusEl.textContent = res.capturing ? '捕获中' : '空闲';
    captureStatusEl.style.color = res.capturing ? '#22c55e' : '#9ca3af';
    setStatusDot(captureDot, res.capturing);

    sessionCountEl.textContent = res.tabs ?? 0;

    // 根据捕获状态禁用/启用按钮
    btnStart.disabled = res.capturing;
    btnStop.disabled = !res.capturing;
  } catch {
    apikeyStatusEl.textContent = '无法获取';
    apikeyStatusEl.style.color = '#ef4444';
    captureStatusEl.textContent = '—';
    sessionCountEl.textContent = '—';
    setStatusDot(apiKeyDot, false);
    setStatusDot(captureDot, false);
  }
}

// ═══════════════════════════════════════════════════════════════════════
// 控制指令 —— popup 不读 Key、不传 Key，只发命令
// ═══════════════════════════════════════════════════════════════════════

const ERROR_MESSAGES = {
  'MISSING_API_KEY':      '请先在弹窗中设置 SiliconFlow API Key',
  'NO_ACTIVE_TAB':        '无法获取当前标签页，请刷新页面后重试',
  'TAB_CAPTURE_FAILED':   '音频捕获权限获取失败，请确认已打开包含视频的标签页',
  'OFFSCREEN_START_FAILED':'离屏音频处理启动失败',
  'OFFSCREEN_CREATE_FAILED':'离屏文档创建失败，请重新加载扩展',
  'OFFSCREEN_COMM_FAILED': '无法连接到离屏音频处理器',
  'ALREADY_CAPTURING':    null,   // 静默忽略重复点击
  'UNKNOWN_ERROR':        '未知错误，请重试'
};

async function sendCommand(action) {
  const res = await chrome.runtime.sendMessage({ action });
  if (res && res.ok) {
    await refreshStatus();
  } else if (res && res.error === 'ALREADY_CAPTURING') {
    // 重复点击：静默忽略，只刷新状态
    await refreshStatus();
  } else {
    const code = res?.error || 'UNKNOWN_ERROR';
    const msg = ERROR_MESSAGES[code] || '操作失败';
    console.warn('[Popup] %s 失败 (%s)', action, code);
    alert(msg);
  }
}

btnStart.addEventListener('click', () => sendCommand('start_capture'));
btnStop.addEventListener('click',  () => sendCommand('stop_capture'));

// ═══════════════════════════════════════════════════════════════════════
// 启动
// ═══════════════════════════════════════════════════════════════════════

document.addEventListener('DOMContentLoaded', () => {
  loadSavedSettings();
  refreshStatus();
});
