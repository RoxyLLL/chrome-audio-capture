// offscreen.js — 音频捕获 + WAV 封装 + SiliconFlow API 直连 + content script 字幕推送
// 此处拥有完整的 AudioContext / getUserMedia / chrome.* API 权限
// apiKey 由 service worker 在 start-capture 消息中传入，不再独立读 storage

const SAMPLE_RATE = 16000;
const FIRST_CHUNK_SECONDS = 1.0;    // 首件加速：1.0s 快速触发第一句
const REGULAR_CHUNK_SECONDS = 1.0;  // 常规切片：1.0s
const CHUNK_SAMPLES = SAMPLE_RATE * REGULAR_CHUNK_SECONDS;  // 最大缓冲
const PROCESSOR_BUFFER = 4096;
const VAD_RMS_THRESHOLD = 0.005;    // RMS 低于此值视为静音，跳过 ASR

const SILICONFLOW_BASE = 'https://api.siliconflow.cn/v1';
const ASR_MODEL = 'FunAudioLLM/SenseVoiceSmall';
const LLM_MODEL = 'deepseek-ai/DeepSeek-V3';

const GROQ_BASE = 'https://api.groq.com/openai/v1';
const GROQ_ASR_MODEL = 'whisper-large-v3';

function buildSystemPrompt(sourceLang) {
  const langName = sourceLang === 'auto' ? '任意语言' : sourceLang;
  return `你是一个高级同声传译员。请将输入的${langName}语音转写文本翻译成流畅的中文。绝对服从以下纪律：\n1. 如果输入的片段是毫无意义的碎词、语气词（如"あの"、"えーと"、"um"、"uh"），或者你无法理解的乱码/噪音文本，请直接返回空字符串（""），绝对不要强行脑补或胡编乱造！\n2. 绝对禁止在输出中包含任何日文原文、罗马音、假名或英文单词。\n3. 只输出最终的中文翻译结果，宁可翻译得短一点，也绝对不说废话或解释。`;
}

function buildMessages(textToTranslate) {
  const messages = [
    { role: 'system', content: buildSystemPrompt(sourceLang) }
  ];
  // 注入最近 3 轮翻译历史作为上下文记忆
  for (const pair of translationHistory) {
    messages.push({ role: 'user', content: pair.en });
    messages.push({ role: 'assistant', content: pair.zh });
  }
  messages.push({ role: 'user', content: textToTranslate });
  return messages;
}

// ── 音频资源 ────────────────────────────────────────────────────────────
let audioContext = null;
let stream = null;
let source = null;
let processor = null;
let silentGain = null;
let chunkBuffer = null;
let chunkOffset = 0;

// ── 会话状态 ────────────────────────────────────────────────────────────
let globalApiKey = '';          // SiliconFlow API Key (LLM + ASR fallback)
let globalGroqApiKey = '';      // Groq API Key (Whisper ASR primary)
let targetTabId = null;
let processingChain = Promise.resolve();  // 串行化 API 调用，防止字幕乱序
let englishBuffer = '';         // 文本缓冲池：积累 ASR 碎片直到形成完整意群
// isTranslating 锁已废除！前端通过 taskId 独立渲染 span，LLM 请求全并发运行
let sourceLang = 'auto';        // 源语言：传给 ASR 提升准确率 + 动态 LLM prompt
let translationHistory = [];   // 滑动记忆窗口：存储最近 3 轮 {en, zh} 对，注入 LLM 上下文
let groqCooldownUntil = 0;     // Groq 429 熔断冷却期时间戳，冷却期内跳过 Groq 直连 SenseVoice
let dynamicChunkThreshold = SAMPLE_RATE * FIRST_CHUNK_SECONDS;  // 动态切片阈值
let isFirstChunk = true;       // 首件标记：首件用 1.5s，后续恢复 3.0s

// ═══════════════════════════════════════════════════════════════════════════
// encodeWAV — Float32 PCM → WAV Blob（内存中手写 RIFF/WAV 头，零依赖）
// ═══════════════════════════════════════════════════════════════════════════

function encodeWAV(samples, sampleRate) {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = samples.length * bytesPerSample;
  const headerSize = 44;
  const buffer = new ArrayBuffer(headerSize + dataSize);
  const view = new DataView(buffer);

  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(view, 8, 'WAVE');
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeString(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

function writeString(view, offset, str) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

function calculateRMS(samples) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    sum += samples[i] * samples[i];
  }
  return Math.sqrt(sum / samples.length);
}

// ═══════════════════════════════════════════════════════════════════════════
// 消息处理（来自 service worker 的捕获指令）
// ═══════════════════════════════════════════════════════════════════════════

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.type) {
    case 'start-capture':
      globalApiKey = message.apiKey;
      globalGroqApiKey = message.groqApiKey || '';
      sourceLang = message.sourceLang || 'auto';
      startCapture(message.streamId, message.targetTabId, message.apiKey, sourceLang).then(sendResponse);
      return true;

    case 'stop-capture':
      stopCapture();
      sendResponse({ ok: true });
      break;
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 开始捕获：获取音频流 → 构建 AudioContext 图 → 启动切片处理
// ═══════════════════════════════════════════════════════════════════════════

async function startCapture(streamId, tabId, key, lang) {
  if (!key) {
    return { ok: false, error: 'API Key 未设置，请在弹窗中配置 SiliconFlow API Key' };
  }

  // 防重入：先彻底清理上一次的 AudioContext
  const savedGroqKey = globalGroqApiKey;
  await stopCapture();

  // stopCapture 会清 globalApiKey/globalGroqApiKey，在清理完成后立刻重新赋值
  globalApiKey = key;
  globalGroqApiKey = savedGroqKey;
  sourceLang = lang || 'auto';
  // 重置动态切片：首件用 1.5s 快速出字
  isFirstChunk = true;
  dynamicChunkThreshold = SAMPLE_RATE * FIRST_CHUNK_SECONDS;
  console.log('[Offscreen] Key 前5位: %s  源语言: %s  首件加速: %.1fs',
    globalApiKey ? globalApiKey.substring(0, 5) : 'UNDEFINED', sourceLang, FIRST_CHUNK_SECONDS);

  // ── 并发连接预热：强制浏览器提前完成 DNS / TLS / OPTIONS 预检 ──
  fetch(`${SILICONFLOW_BASE}/chat/completions`, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + globalApiKey,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: LLM_MODEL,
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 1,
      stream: false
    })
  }).catch(() => {});
  console.log('[Offscreen] 连接预热已触发 (fire-and-forget)');

  try {
    // 通过 streamId 获取 MediaStream
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId
        }
      },
      video: false
    });
    console.log('[Offscreen] getUserMedia 成功, audioTracks=%s', stream.getAudioTracks().length);

    // 创建 AudioContext
    audioContext = new AudioContext({ sampleRate: SAMPLE_RATE });
    console.log('[Offscreen] AudioContext 已创建, state=%s', audioContext.state);
    if (audioContext.state === 'suspended') {
      await audioContext.resume();
      console.log('[Offscreen] AudioContext resumed, state=%s', audioContext.state);
    }

    // MediaStreamAudioSourceNode
    source = audioContext.createMediaStreamSource(stream);

    // 静音黑洞：gain=0，仅用于保持 audio graph 活跃，不产生回声
    silentGain = audioContext.createGain();
    silentGain.gain.value = 0;
    silentGain.connect(audioContext.destination);

    // ScriptProcessorNode：音频切片
    processor = audioContext.createScriptProcessor(PROCESSOR_BUFFER, 2, 1);
    chunkBuffer = new Float32Array(CHUNK_SAMPLES);  // 按最大尺寸分配
    chunkOffset = 0;

    processor.onaudioprocess = (event) => {
      const leftChannel = event.inputBuffer.getChannelData(0);
      const rightChannel = event.inputBuffer.numberOfChannels > 1
        ? event.inputBuffer.getChannelData(1)
        : null;

      for (let i = 0; i < leftChannel.length; i++) {
        if (chunkOffset >= dynamicChunkThreshold) {
          flushChunk();
          chunkOffset = 0;
        }
        chunkBuffer[chunkOffset] = rightChannel
          ? (leftChannel[i] + rightChannel[i]) * 0.5
          : leftChannel[i];
        chunkOffset++;
      }

      const outLeft = event.outputBuffer.getChannelData(0);
      outLeft.set(leftChannel);
    };

    // 连接音频图
    //  处理路径: source → processor → silentGain(0) → destination (静音，维持 onaudioprocess)
    //  听觉路径: source → destination (恢复被 tabCapture 静音的原声)
    source.connect(processor);
    processor.connect(silentGain);
    source.connect(audioContext.destination);

    console.log('[Offscreen] 音频图已连接 (处理路径 + 听觉路径)');
    return { ok: true };
  } catch (err) {
    console.error('[Offscreen] startCapture 失败:', err.message);
    await stopCapture();
    return { ok: false, error: err.message };
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 音频切片 → 异步处理（不阻塞 audio process 回调）
// ═══════════════════════════════════════════════════════════════════════════

function flushChunk() {
  // 使用当前实际长度的样本（动态阈值决定），而非固定 CHUNK_SAMPLES
  const actualLen = chunkOffset;
  const float32Copy = chunkBuffer.slice(0, actualLen);

  if (isFirstChunk) {
    isFirstChunk = false;
    dynamicChunkThreshold = SAMPLE_RATE * REGULAR_CHUNK_SECONDS;
    console.log('[Offscreen] 首件已触发 (%.1fs 样本) → 后续切片恢复 %.1fs',
      FIRST_CHUNK_SECONDS, REGULAR_CHUNK_SECONDS);
  }

  processingChain = processingChain.then(() => processChunk(float32Copy));
}

async function processChunk(float32Data) {
  // Step 1: VAD 静音过滤 —— 纯底噪直接丢弃，不浪费 API 额度
  const rms = calculateRMS(float32Data);
  if (rms < VAD_RMS_THRESHOLD) {
    console.log('[Offscreen] 静音片段跳过 (RMS=%.5f < %.3f)', rms, VAD_RMS_THRESHOLD);
    return;
  }

  // Step 2: Float32 PCM → WAV Blob（只编码一次，复用）
  const wavBlob = encodeWAV(float32Data, SAMPLE_RATE);

  // Step 3: ASR — Groq Whisper 优先（熔断器保护），失败则降级到 SenseVoiceSmall
  let text = '';
  if (globalGroqApiKey && Date.now() >= groqCooldownUntil) {
    text = await tryGroqASR(wavBlob);
  } else if (globalGroqApiKey && Date.now() < groqCooldownUntil) {
    const remaining = Math.ceil((groqCooldownUntil - Date.now()) / 1000);
    console.log('[Offscreen] Groq 冷却中 (%ds 剩余) → 直连 SenseVoiceSmall', remaining);
  }
  if (!text) {
    text = await trySiliconFlowASR(wavBlob);
  }

  if (!text) return;

  // Step 4: 追加到文本缓冲池
  englishBuffer += (englishBuffer ? ' ' : '') + text;
  console.log('[Offscreen] 英文缓冲池 (%d 词): %s',
    englishBuffer.trim().split(/\s+/).filter(Boolean).length,
    englishBuffer);

  // Step 5: 尝试触发翻译
  tryTriggerTranslation();
}

async function tryGroqASR(wavBlob) {
  try {
    const formData = new FormData();
    formData.append('file', wavBlob, 'audio.wav');
    formData.append('model', GROQ_ASR_MODEL);
    if (sourceLang !== 'auto') {
      formData.append('language', sourceLang);
    }

    console.log('[Offscreen] Groq Whisper 尝试识别...');
    const resp = await fetch(`${GROQ_BASE}/audio/transcriptions`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + globalGroqApiKey },
      body: formData
    });
    if (!resp.ok) {
      if (resp.status === 429) {
        groqCooldownUntil = Date.now() + 60000;
        console.warn('[Offscreen] 触发 Groq 429 限速，进入 60 秒冷却期，暂时直连 SenseVoice...');
      } else {
        console.warn('[Offscreen] Groq ASR HTTP %s → 降级到 SenseVoiceSmall', resp.status);
      }
      return '';
    }
    const json = await resp.json();
    const text = (json.text || '').trim();
    if (text) {
      console.log('[Offscreen] Groq Whisper 识别成功: %s', text);
    }
    return text;
  } catch (err) {
    console.warn('[Offscreen] Groq ASR 网络异常 → 降级到 SenseVoiceSmall: %s', err.message);
    return '';
  }
}

async function trySiliconFlowASR(wavBlob) {
  try {
    const formData = new FormData();
    formData.append('file', wavBlob, 'audio.wav');
    formData.append('model', ASR_MODEL);
    if (sourceLang !== 'auto') {
      formData.append('language', sourceLang);
    }

    console.log('[Offscreen] SenseVoiceSmall 尝试识别...');
    const resp = await fetch(`${SILICONFLOW_BASE}/audio/transcriptions`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + globalApiKey },
      body: formData
    });
    if (!resp.ok) {
      console.error('[Offscreen] SenseVoiceSmall ASR HTTP %s: %s', resp.status, await resp.text());
      return '';
    }
    const json = await resp.json();
    const text = (json.text || '').trim();
    if (text) {
      console.log('[Offscreen] SenseVoiceSmall 识别成功: %s', text);
    }
    return text;
  } catch (err) {
    console.error('[Offscreen] SenseVoiceSmall ASR 网络异常: %s', err.message);
    return '';
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 触发翻译：同步清空缓冲池 → 异步火后不管（绝不阻塞 ASR 切片循环）
// ═══════════════════════════════════════════════════════════════════════════

function tryTriggerTranslation() {
  if (!shouldTranslateNow(englishBuffer)) {
    console.log('[Offscreen] 缓冲池未满，继续积累...');
    return;
  }

  // 同步提取 + 清空缓冲池，绝不阻塞 ASR 切片循环
  const textToTranslate = englishBuffer.trim();
  englishBuffer = '';
  console.log('[Offscreen] 触发翻译! taskId=%s 缓冲池已清空 → LLM (fire-and-forget)', textToTranslate.slice(0, 20));

  // 全并发：不等待上一句，每个翻译独立飞行
  runTranslation(textToTranslate);
}

async function runTranslation(textToTranslate) {
  const taskId = String(Date.now());
  let fullTranslation = '';

  try {
    const llmResp = await fetch(`${SILICONFLOW_BASE}/chat/completions`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + globalApiKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: LLM_MODEL,
        messages: buildMessages(textToTranslate),
        temperature: 0,
        max_tokens: 100,
        stream: true
      })
    });

    if (!llmResp.ok) {
      console.error('[Offscreen] LLM HTTP %s: %s', llmResp.status, await llmResp.text());
      sendStreamChunk(taskId, textToTranslate, '', true);
    } else {
      const reader = llmResp.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let streamBuffer = '';

      // 告知 content.js 新翻译任务开始（携带原文）
      sendStreamChunk(taskId, textToTranslate, '', false);

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        streamBuffer += decoder.decode(value, { stream: true });
        const lines = streamBuffer.split('\n');
        streamBuffer = lines.pop() || '';

        for (let i = 0; i < lines.length; i++) {
          const trimmed = lines[i].trim();
          if (!trimmed || !trimmed.startsWith('data: ')) continue;

          const payload = trimmed.slice(6);
          if (payload === '[DONE]') {
            // stream done — 发送最终帧关闭前端 span
            sendStreamChunk(taskId, textToTranslate, '', true);
            console.log('[Offscreen] 流式翻译完成 (%s), 全长 %d 字: %s', taskId, fullTranslation.length, fullTranslation);

            // 推入滑动记忆窗口
            if (fullTranslation) {
              translationHistory.push({ en: textToTranslate, zh: fullTranslation });
              if (translationHistory.length > 3) {
                translationHistory.shift();
              }
            }

            // 检查是否有新的积压文本等待翻译
            tryTriggerTranslation();
            return;
          }

          try {
            const json = JSON.parse(payload);
            const delta = json.choices?.[0]?.delta?.content;
            if (delta) {
              // 真·流式发射：每一个 token 立刻、直接推送给 content.js
              console.log('[Offscreen] Δ token (%s): "%s"', taskId, delta);
              sendStreamChunk(taskId, textToTranslate, delta, false);
              fullTranslation += delta;
            }
          } catch (_) {
            // JSON 被网络截断 → 放回缓冲区，等下一个 chunk 拼好再解析
            streamBuffer = lines.slice(i).join('\n') +
              (streamBuffer ? '\n' + streamBuffer : '');
            break;
          }
        }
      }

      // 如果走到这里（reader done 但没有 [DONE]），手动收尾
      sendStreamChunk(taskId, textToTranslate, '', true);
      console.log('[Offscreen] 流式翻译完成 (%s, 无[DONE]标记), 全长 %d 字: %s', taskId, fullTranslation.length, fullTranslation);

      if (fullTranslation) {
        translationHistory.push({ en: textToTranslate, zh: fullTranslation });
        if (translationHistory.length > 3) {
          translationHistory.shift();
        }
      }

      tryTriggerTranslation();
    }
  } catch (err) {
    console.error('[Offscreen] LLM 请求失败:', err.message);
    sendStreamChunk(taskId, textToTranslate, '', true);
    tryTriggerTranslation();
  }
}

function shouldTranslateNow(buffer) {
  if (!buffer || !buffer.trim()) return false;
  // 条件 A：包含自然停顿标点（中/英/日/韩标点 + 换行）
  if (/[.,?!;:。，？！；：、…\n]/.test(buffer)) return true;
  // 条件 B：字符数超过 20（兼容中日韩无空格语言，不再按空格分词）
  if (buffer.trim().length > 20) return true;
  return false;
}

function sendStreamChunk(taskId, original, text, isFinal) {
  chrome.runtime.sendMessage({
    action: 'stream_subtitle',
    taskId: taskId,
    text: text,
    original: original,
    isFinal: isFinal
  }).catch(() => {});
}

// ═══════════════════════════════════════════════════════════════════════════
// 停止捕获：清理所有音频资源
// ═══════════════════════════════════════════════════════════════════════════

async function stopCapture() {
  if (processor) {
    processor.disconnect();
    processor.onaudioprocess = null;
    processor = null;
  }
  if (silentGain) {
    silentGain.disconnect();
    silentGain = null;
  }
  if (source) {
    source.disconnect();
    source = null;
  }
  if (stream) {
    stream.getTracks().forEach(t => t.stop());
    stream = null;
  }
  if (audioContext && audioContext.state !== 'closed') {
    try {
      await audioContext.close();
    } catch (_) {}
    audioContext = null;
  }

  targetTabId = null;
  globalApiKey = '';
  globalGroqApiKey = '';
  englishBuffer = '';
  translationHistory = [];
  groqCooldownUntil = 0;
  isFirstChunk = true;
  dynamicChunkThreshold = SAMPLE_RATE * FIRST_CHUNK_SECONDS;
  processingChain = Promise.resolve();
}
