// audio-processor.js — AudioWorklet 处理器
// 在独立音频线程中运行，替代废弃的 ScriptProcessorNode
// 负责：PCM 采样累积、动态切片阈值、VAD 静音检测

const DEFAULT_SAMPLE_RATE = 16000;
const FIRST_CHUNK_SECONDS = 1.0;
const REGULAR_CHUNK_SECONDS = 1.0;
const VAD_RMS_THRESHOLD = 0.005;

class AudioCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();

    const sr = options?.processorOptions?.sampleRate || DEFAULT_SAMPLE_RATE;
    this._sampleRate = sr;
    this._firstChunkSamples = Math.floor(sr * FIRST_CHUNK_SECONDS);
    this._regularChunkSamples = Math.floor(sr * REGULAR_CHUNK_SECONDS);
    this._threshold = this._firstChunkSamples;  // 首件加速
    this._isFirstChunk = true;
    this._stopped = false;

    // 预分配最大可能的缓冲区（取两者较大值）
    const maxSamples = Math.max(this._firstChunkSamples, this._regularChunkSamples);
    this._buffer = new Float32Array(maxSamples);
    this._offset = 0;

    // 接收主线程控制消息
    this.port.onmessage = (event) => {
      if (event.data?.type === 'stop') {
        this._stopped = true;
      }
    };
  }

  process(inputs) {
    if (this._stopped) return false;  // 返回 false 销毁 processor

    const input = inputs[0];         // 第一个输入源
    if (!input || input.length === 0) return true;

    const channelData = input[0];    // 只取 mono（第一个通道）
    if (!channelData || channelData.length === 0) return true;

    for (let i = 0; i < channelData.length; i++) {
      this._buffer[this._offset] = channelData[i];
      this._offset++;

      if (this._offset >= this._threshold) {
        this._flushChunk();
      }
    }

    return true;
  }

  _flushChunk() {
    const samples = this._buffer.slice(0, this._offset);
    this._offset = 0;

    // VAD：计算 RMS，静音则标记但仍发送（让主线程决定是否跳过）
    const rms = this._calculateRMS(samples);
    const isSilent = rms < VAD_RMS_THRESHOLD;

    // 通过 port 发送给主线程
    this.port.postMessage({
      type: 'chunk',
      samples: samples,
      rms: rms,
      isSilent: isSilent,
      isFirstChunk: this._isFirstChunk
    }, [samples.buffer]);  // Transferable，零拷贝传输

    // 首件发出后切换到常规阈值
    if (this._isFirstChunk) {
      this._isFirstChunk = false;
      this._threshold = this._regularChunkSamples;
    }
  }

  _calculateRMS(samples) {
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
      sum += samples[i] * samples[i];
    }
    return Math.sqrt(sum / samples.length);
  }
}

registerProcessor('audio-capture-processor', AudioCaptureProcessor);
