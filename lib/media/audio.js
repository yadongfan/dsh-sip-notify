// 电话音频基础处理：重采样、抗混叠滤波、音量整形与 WAV 封装。
//
// DSH 语音合成输出有符号 16 位小端 PCM；SIP 媒体层最终需要 8 kHz 单声道
// PCM（或按协商结果转为 16/24 kHz），再编码为 G.711 / G.722 / Opus。

// ── 参数常量 ────────────────────────────────────────────────────
const TELEPHONY_RATE = 8000;
const LOWPASS_CUTOFF_HZ = 3500;
const KAISER_BETA = 7.0;
const TARGET_RMS = 4000;
const PEAK_LIMIT = 27853;
const SILENCE_LEVEL = 160;
const KERNEL_CACHE = new Map();

// ── 抗混叠低通 FIR（Kaiser 窗 sinc）──────────────────────────────
function besselI0(value) {
  let sum = 1;
  let term = 1;
  const half = value / 2;
  for (let index = 1; index < 32; index += 1) {
    const factor = (half / index) * (half / index);
    term *= factor;
    sum += term;
  }
  return sum;
}

// 在 24/16/48 kHz 降到 8 kHz 之前使用的抗混叠 FIR。简单的滑动平均会把
// 大量 4–12 kHz 能量折叠进语音频段，听感刺耳且影响语音识别；Kaiser 窗
// sinc 约 60–70 dB 阻带，开销仍小到可以每条通知实时计算。
function lowpassKernel(sampleRate, cutoffHz = LOWPASS_CUTOFF_HZ) {
  const cutoff = Math.min(cutoffHz, sampleRate * 0.45);
  const cacheKey = `${sampleRate}:${cutoff}`;
  const cached = KERNEL_CACHE.get(cacheKey);
  if (cached) {
    return cached;
  }
  const radius = Math.max(24, Math.ceil(sampleRate / 180));
  const normalized = (2 * cutoff) / sampleRate;
  const kernel = new Float64Array(radius * 2 + 1);
  const scale = 1 / besselI0(KAISER_BETA);
  let sum = 0;
  for (let offset = -radius; offset <= radius; offset += 1) {
    const relative = offset / radius;
    const window = besselI0(KAISER_BETA * Math.sqrt(Math.max(0, 1 - relative * relative))) * scale;
    const angle = Math.PI * normalized * offset;
    const sinc = offset === 0 ? 1 : Math.sin(angle) / angle;
    const value = normalized * sinc * window;
    kernel[offset + radius] = value;
    sum += value;
  }
  for (let index = 0; index < kernel.length; index += 1) {
    kernel[index] /= sum;
  }
  const result = { kernel, radius };
  KERNEL_CACHE.set(cacheKey, result);
  return result;
}

function filteredSample(source, inputSamples, center, kernel, radius) {
  const first = Math.max(0, center - radius);
  const last = Math.min(inputSamples - 1, center + radius);
  let sum = 0;
  for (let index = first; index <= last; index += 1) {
    sum += source.readInt16LE(index * 2) * kernel[index - center + radius];
  }
  return sum;
}

// ── 重采样 ──────────────────────────────────────────────────────
export function resamplePcm(input, sampleRate, outputRate, cutoffHz) {
  if (!(input instanceof Uint8Array)) {
    throw new TypeError('WAV 音频必须是 Uint8Array。');
  }
  if (!Number.isInteger(sampleRate) || sampleRate < TELEPHONY_RATE) {
    throw new Error(`不支持的输入采样率：${sampleRate}。`);
  }
  if (!Number.isInteger(outputRate) || outputRate < TELEPHONY_RATE) {
    throw new Error(`不支持的输出采样率：${outputRate}。`);
  }
  const source = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const inputSamples = Math.floor(source.length / 2);
  if (inputSamples === 0) {
    return Buffer.alloc(0);
  }
  if (sampleRate === outputRate) {
    return Buffer.from(source.subarray(0, inputSamples * 2));
  }

  const ratio = sampleRate / outputRate;
  const cutoff = Math.min(
    cutoffHz ?? Math.min(sampleRate, outputRate) * 0.45,
    Math.min(sampleRate, outputRate) * 0.45,
  );
  const { kernel, radius } = lowpassKernel(sampleRate, cutoff);
  const outputSamples = Math.max(1, Math.floor(inputSamples / ratio));
  const output = Buffer.alloc(outputSamples * 2);
  if (Number.isInteger(ratio)) {
    for (let index = 0; index < outputSamples; index += 1) {
      const value = Math.max(-32768, Math.min(32767, Math.round(
        filteredSample(source, inputSamples, index * ratio, kernel, radius),
      )));
      output.writeInt16LE(value, index * 2);
    }
    return output;
  }

  // 非整数倍率（例如 44.1 kHz）先在输入采样率上低通，再对带限结果线性插值。
  const filtered = new Float64Array(inputSamples);
  for (let index = 0; index < inputSamples; index += 1) {
    filtered[index] = filteredSample(source, inputSamples, index, kernel, radius);
  }
  for (let index = 0; index < outputSamples; index += 1) {
    const position = index * ratio;
    const before = Math.floor(position);
    const after = Math.min(inputSamples - 1, before + 1);
    const fraction = position - before;
    const value = filtered[before] + (filtered[after] - filtered[before]) * fraction;
    output.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(value))), index * 2);
  }
  return output;
}

// 把 DSH TTS 的任意受支持采样率统一转为 8 kHz 电话采样率。
export function pcm16To8k(input, sampleRate) {
  if (!(input instanceof Uint8Array)) {
    throw new TypeError('TTS 输出必须是 Uint8Array。');
  }
  if (!Number.isInteger(sampleRate) || sampleRate < TELEPHONY_RATE) {
    throw new Error(`不支持的 TTS 采样率：${sampleRate}。`);
  }
  return resamplePcm(input, sampleRate, TELEPHONY_RATE, LOWPASS_CUTOFF_HZ);
}

// ── 电话响度整形 ────────────────────────────────────────────────
// 去除直流分量，把有效语音电平拉到适合听筒的 RMS，并把峰值限制在满量程
// 的约 85% 以下。每条语音只计算一次静态增益（不会忽大忽小），既保持自然
// 听感，又避免响亮的音节让 G.711 过载。
export function conditionTelephonyAudio(pcm) {
  if (!(pcm instanceof Uint8Array)) {
    throw new TypeError('电话音频必须是 Uint8Array。');
  }
  const source = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const samples = Math.floor(source.length / 2);
  if (samples === 0) {
    return Buffer.alloc(0);
  }
  let mean = 0;
  for (let index = 0; index < samples; index += 1) {
    mean += source.readInt16LE(index * 2);
  }
  mean /= samples;
  const centered = new Float64Array(samples);
  let totalEnergy = 0;
  let activeEnergy = 0;
  let activeCount = 0;
  for (let index = 0; index < samples; index += 1) {
    const value = source.readInt16LE(index * 2) - mean;
    centered[index] = value;
    totalEnergy += value * value;
    if (Math.abs(value) >= SILENCE_LEVEL) {
      activeEnergy += value * value;
      activeCount += 1;
    }
  }
  const rms = Math.sqrt(
    (activeCount > samples * 0.02 ? activeEnergy / activeCount : totalEnergy / samples),
  );
  if (rms < 1) {
    return Buffer.alloc(samples * 2);
  }
  let gain = Math.min(4, TARGET_RMS / rms);
  let peak = 0;
  for (let index = 0; index < samples; index += 1) {
    const value = Math.abs(centered[index] * gain);
    if (value > peak) {
      peak = value;
    }
  }
  if (peak > PEAK_LIMIT) {
    gain *= PEAK_LIMIT / peak;
  }
  const output = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    const value = Math.max(-32768, Math.min(32767, Math.round(centered[index] * gain)));
    output.writeInt16LE(value, index * 2);
  }
  return output;
}

// ── 时长与 WAV 封装 ─────────────────────────────────────────────
export function pcmDurationMs(pcm, sampleRate = 8000) {
  return Math.round((pcm.length / 2 / sampleRate) * 1000);
}

// 把 PCM16 单声道数据封装成带标准 44 字节头的 WAV。
export function pcmToWav(pcm, sampleRate) {
  if (!(pcm instanceof Uint8Array)) {
    throw new TypeError('WAV 音频必须是 Uint8Array。');
  }
  if (!Number.isInteger(sampleRate) || sampleRate < 8000) {
    throw new Error(`不支持的 WAV 采样率：${sampleRate}。`);
  }
  const source = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const dataBytes = Math.floor(source.length / 2) * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(dataBytes, 40);
  source.copy(wav, 44, 0, dataBytes);
  return wav;
}

// DSH 语音识别要求标准的 16 kHz 单声道 PCM16 WAV。SIP 收到的回复是
// 8 kHz PCM，因此这里用线性插值上采样两倍，再包上 DSH 校验的 WAV 头。
export function pcm8kToWav16k(pcm8k) {
  if (!(pcm8k instanceof Uint8Array)) {
    throw new TypeError('通话录音必须是 Uint8Array。');
  }
  const inputSamples = Math.floor(pcm8k.length / 2);
  if (inputSamples === 0) {
    throw new Error('没有可识别的通话录音。');
  }
  const source = Buffer.from(pcm8k.buffer, pcm8k.byteOffset, pcm8k.byteLength);
  const data = Buffer.alloc(inputSamples * 4);
  for (let index = 0; index < inputSamples; index += 1) {
    const current = source.readInt16LE(index * 2);
    const next = index + 1 < inputSamples ? source.readInt16LE((index + 1) * 2) : current;
    data.writeInt16LE(current, index * 4);
    data.writeInt16LE(Math.round((current + next) / 2), index * 4 + 2);
  }
  return pcmToWav(data, 16000);
}
