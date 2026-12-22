/**
 * 电话音频基础处理：PCM16LE 重采样、Kaiser 窗 FIR 抗混叠、听筒响度整形、
 * 时长计算、WAV 封装，以及回复转写前的 8 kHz → 16 kHz 转换。
 *
 * 数据约定：所有 PCM 均为有符号 16 位小端（s16le）单声道、首尾相接的样本流，
 * 每样本 2 字节；奇数尾字节在重采样、响度处理和 WAV 封装时会被丢弃。输入只读，
 * 返回新分配的 Buffer，不持有调用方缓冲区。
 *
 * 采样率边界：重采样输入、输出与电话基准采样率均要求为整数且不低于 8 kHz；
 * pcm16To8k 固定输出 8 kHz，低通截止默认取较低采样率的 0.45 倍（电话路径为
 * 3.5 kHz），防止降采样混叠。
 *
 * 本文件属于纯媒体处理层：不访问 DSH 服务、SIP 会话、网络或磁盘，也不做编解码，
 * 因此可被 TTS 下行路径、RTP 接收路径和离线测试共同复用。
 */

// ── 参数常量 ────────────────────────────────────────────────────
// 8 kHz 是窄带电话基准；3.5 kHz 截止给过渡带留余量，并保住语音可懂度所需的频段。
const TELEPHONY_RATE = 8000;
const LOWPASS_CUTOFF_HZ = 3500;
const KAISER_BETA = 7.0;
// 目标 RMS 约 -18 dBFS；峰值上限约为满量程的 85%（-1.4 dBFS），避免编码过载。
// 绝对值低于 SILENCE_LEVEL 的样本不计入有效语音能量估计。
const TARGET_RMS = 4000;
const PEAK_LIMIT = 27853;
const SILENCE_LEVEL = 160;
// FIR 核只由采样率和截止频率决定，按这两个键缓存以避免每段音频重复计算。
const KERNEL_CACHE = new Map();

// ── 抗混叠低通 FIR（Kaiser 窗 sinc）──────────────────────────────
/**
 * 计算第一类零阶修正贝塞尔函数 I0，用于构造 Kaiser 窗。
 * 采用 32 项截断幂级数；在 β=7 的窗参数下精度足够，且无需额外依赖。
 *
 * @param {number} value I0 的自变量。
 * @returns {number} I0(value) 的近似值。
 */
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

/**
 * 生成 Kaiser 窗 sinc 低通 FIR 核，并缓存归一化后的系数。
 * 简单滑动平均会把高频能量折叠进语音频段，听感刺耳且影响语音识别；Kaiser 窗
 * sinc 约有 60–70 dB 阻带，半径随采样率增大但仍足以实时计算。
 *
 * 截止频率被夹到 sampleRate * 0.45 以下，避免核在 Nyquist 附近退化；系数除以
 * 总和以保持直流增益为 1。缓存键使用夹紧后的截止频率，返回的核由调用方只读共享。
 *
 * @param {number} sampleRate 输入 PCM 的采样率（Hz）。
 * @param {number} [cutoffHz=3500] 期望的低通截止频率（Hz）。
 * @returns {{ kernel: Float64Array, radius: number }} 长度为 2*radius+1 的核及半宽。
 */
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

/**
 * 用 FIR 核计算输入 PCM 上某个中心位置附近的加权和（尚未裁剪为 int16）。
 * 越界的抽头按 0 处理，只累加实际存在的样本，因此首尾不需要额外补零缓冲区。
 *
 * @param {Buffer} source s16le PCM 的 Buffer 视图。
 * @param {number} inputSamples 完整样本数。
 * @param {number} center 中心样本下标。
 * @param {Float64Array} kernel 归一化 FIR 系数。
 * @param {number} radius FIR 半宽。
 * @returns {number} 加权和，由调用方取整并夹紧到 int16。
 */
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
/**
 * 将单声道 PCM16LE 从 sampleRate 重采样到 outputRate。
 * 相同采样率返回去掉奇数尾字节后的副本；不同采样率先做 Kaiser 窗 FIR 带限，
 * 整数倍率直接在输出对应的输入样本点取滤波值，非整数倍率则先滤波整段再对相邻
 * 样本线性插值。输出时长按完整输出样本取整，不足以构成一个输出样本的尾部被舍弃。
 *
 * @param {Uint8Array} input 原始 s16le PCM 字节，可以是带 byteOffset 的视图。
 * @param {number} sampleRate 输入采样率（Hz），整数且不低于 8000。
 * @param {number} outputRate 输出采样率（Hz），整数且不低于 8000。
 * @param {number} [cutoffHz] 可选的 FIR 截止频率（Hz），上限为较低采样率的 0.45 倍。
 * @returns {Buffer} 新分配的 s16le 单声道输出；空输入返回空 Buffer。
 * @throws {TypeError} input 不是 Uint8Array。
 * @throws {Error} 输入或输出采样率不是不低于 8000 的整数。
 */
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
  // 建视图而不是拷贝，既避免额外分配，也能正确尊重 subarray 的偏移和长度。
  const source = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const inputSamples = Math.floor(source.length / 2);
  if (inputSamples === 0) {
    return Buffer.alloc(0);
  }
  if (sampleRate === outputRate) {
    // 返回副本，避免调用方随后修改输出时反向污染输入的共享内存。
    return Buffer.from(source.subarray(0, inputSamples * 2));
  }

  const ratio = sampleRate / outputRate;
  // 两个采样率可能都高于 8 kHz，截止必须跟随较低的一方，避免高于其 Nyquist。
  const cutoff = Math.min(
    cutoffHz ?? Math.min(sampleRate, outputRate) * 0.45,
    Math.min(sampleRate, outputRate) * 0.45,
  );
  const { kernel, radius } = lowpassKernel(sampleRate, cutoff);
  const outputSamples = Math.max(1, Math.floor(inputSamples / ratio));
  const output = Buffer.alloc(outputSamples * 2);
  // 整数倍率时输出点恰好落在输入样本上；直接在该点求 FIR 可省掉整段 filtered
  // 临时数组，结果与先整段滤波再按倍率抽点一致，且更省内存和计算。
  if (Number.isInteger(ratio)) {
    for (let index = 0; index < outputSamples; index += 1) {
      const value = Math.max(-32768, Math.min(32767, Math.round(
        filteredSample(source, inputSamples, index * ratio, kernel, radius),
      )));
      output.writeInt16LE(value, index * 2);
    }
    return output;
  }

  // 非整数倍率（例如 44.1 kHz）的输出点落在样本之间，无法直接取点；先在输入
  // 采样率上低通，再对带限结果线性插值，既抑制混叠又保持时间位置对齐。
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

/**
 * 把 DSH TTS 的任意受支持采样率统一转为 8 kHz 电话采样率。
 * 固定使用 3.5 kHz 截止作为抗混叠低通，不在这里做响度整形。
 *
 * @param {Uint8Array} input TTS 输出的单声道 s16le PCM。
 * @param {number} sampleRate TTS 采样率（Hz），整数且不低于 8000。
 * @returns {Buffer} 8 kHz 单声道 PCM16LE；空输入返回空 Buffer。
 * @throws {TypeError} input 不是 Uint8Array。
 * @throws {Error} sampleRate 不受支持。
 */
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
/**
 * 对单声道 PCM16LE 做静态响度整形：去直流、把有效语音拉到目标 RMS，并把峰值
 * 限制在约 85% 满量程以内；不改变采样率与样本数（奇数尾字节丢弃）。
 *
 * 先求整段均值；有效样本（去直流后绝对值 >= SILENCE_LEVEL）超过 2% 时只用这些
 * 样本估计 RMS，否则退回整段 RMS。RMS < 1 视为静音并返回全零。整段只应用一个
 * 静态增益（最大放大 4 倍，峰值超限时整体回退），避免音节间忽大忽小或过载。
 *
 * @param {Uint8Array} pcm 待整形的单声道 s16le PCM。
 * @returns {Buffer} 新分配的整形后 PCM；空输入或近似静音返回空/全零 Buffer。
 * @throws {TypeError} pcm 不是 Uint8Array。
 */
export function conditionTelephonyAudio(pcm) {
  if (!(pcm instanceof Uint8Array)) {
    throw new TypeError('电话音频必须是 Uint8Array。');
  }
  const source = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const samples = Math.floor(source.length / 2);
  if (samples === 0) {
    return Buffer.alloc(0);
  }
  // 先减直流，避免固定偏置占用峰值余量，并让静音判断不被偏置污染。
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
  // 短促提示音或轻语音可能几乎没有达到阈值的样本；有效样本不超过 2% 时
  // 退回整段 RMS，避免用极少的样本估计电平而失真。
  const rms = Math.sqrt(
    (activeCount > samples * 0.02 ? activeEnergy / activeCount : totalEnergy / samples),
  );
  if (rms < 1) {
    return Buffer.alloc(samples * 2);
  }
  // 增益封顶 4 倍，防止把低电平底噪直接吹满；若放大后峰值越界，再整体回退，
  // 保持整段只有一个静态增益，不引入逐样本限幅失真。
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
/**
 * 按单声道 PCM16LE 计算时长（毫秒，四舍五入）。
 * 不校验输入类型和采样率，奇数尾字节不计入完整样本。
 *
 * @param {Uint8Array} pcm s16le PCM。
 * @param {number} [sampleRate=8000] 采样率（Hz）。
 * @returns {number} 四舍五入后的毫秒数。
 */
export function pcmDurationMs(pcm, sampleRate = 8000) {
  return Math.round((pcm.length / 2 / sampleRate) * 1000);
}

/**
 * 把单声道 PCM16LE 封装为带标准 44 字节 RIFF/WAVE 头的 WAV。
 * fmt 块声明 PCM format=1、单声道、16 位小端：blockAlign=2、byteRate=
 * sampleRate*2；RIFF 块长为 36+dataBytes，data 块只写入完整的偶数字节。
 *
 * @param {Uint8Array} pcm 单声道 s16le PCM。
 * @param {number} sampleRate WAV 采样率（Hz），整数且不低于 8000。
 * @returns {Buffer} 新分配的完整 WAV 字节。
 * @throws {TypeError} pcm 不是 Uint8Array。
 * @throws {Error} sampleRate 不是不低于 8000 的整数。
 */
export function pcmToWav(pcm, sampleRate) {
  if (!(pcm instanceof Uint8Array)) {
    throw new TypeError('WAV 音频必须是 Uint8Array。');
  }
  if (!Number.isInteger(sampleRate) || sampleRate < 8000) {
    throw new Error(`不支持的 WAV 采样率：${sampleRate}。`);
  }
  const source = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  // 不复制奇数尾字节，让 data 块大小、样本数和 blockAlign 保持一致。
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

/**
 * 将 8 kHz 单声道 PCM16LE 回复转为 DSH 语音识别要求的 16 kHz 单声道 PCM16 WAV。
 * 每个输入样本输出当前样本及它与下一样本的中点（末样本无下一样本时复制自身），
 * 即两倍线性插值上采样，时长不变，再封装标准 44 字节 WAV 头。
 *
 * @param {Uint8Array} pcm8k 8 kHz 单声道 s16le 通话录音。
 * @returns {Buffer} 16 kHz 单声道 PCM16 WAV。
 * @throws {TypeError} pcm8k 不是 Uint8Array。
 * @throws {Error} 没有完整的输入样本（空或仅 1 字节）。
 */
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
  // 8→16 kHz 只需补出中点样本，无需额外抗混叠；末样本复制自身，避免尾音下坠。
  for (let index = 0; index < inputSamples; index += 1) {
    const current = source.readInt16LE(index * 2);
    const next = index + 1 < inputSamples ? source.readInt16LE((index + 1) * 2) : current;
    data.writeInt16LE(current, index * 4);
    data.writeInt16LE(Math.round((current + next) / 2), index * 4 + 2);
  }
  return pcmToWav(data, 16000);
}
