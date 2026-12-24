// 机主任务等待音：在本地合成轻柔、可循环的 8 kHz PCM16LE 提示音。
//
// 边界：不依赖 TTS、网络或磁盘；等待提示语合成失败或任务执行很久时，
// 仍能立即播放这段固定音频，避免电话里长时间无声。音频刻意保持较低峰值，
// 不经过 TTS 响度归一化，避免在窄带电话里刺耳。

export const HOLD_AUDIO_SAMPLE_RATE = 8000;
export const HOLD_MUSIC_SLICE_MS = 1000;
// 1 秒单声道 PCM16LE 字节数，用于循环播放时按秒切片，任务结束后最多再播约 1 秒就停。
export const HOLD_MUSIC_SLICE_BYTES = HOLD_AUDIO_SAMPLE_RATE * 2;
const LOOP_SECONDS = 4;
const PEAK = 0.2;

let cachedLoop = null;

function buildLoop() {
  const sampleRate = HOLD_AUDIO_SAMPLE_RATE;
  const total = sampleRate * LOOP_SECONDS;
  const samples = new Float64Array(total);
  // 五声音阶的柔和短音，间隔均匀；每个音带短促起音和指数衰减，听感接近提示铃。
  const notes = [
    { start: 0.0, duration: 1.1, freq: 392.0 },
    { start: 0.55, duration: 1.1, freq: 523.25 },
    { start: 1.1, duration: 1.2, freq: 659.25 },
    { start: 2.0, duration: 1.1, freq: 523.25 },
    { start: 2.55, duration: 1.1, freq: 440.0 },
    { start: 3.1, duration: 0.9, freq: 392.0 },
  ];
  for (const note of notes) {
    const start = Math.round(note.start * sampleRate);
    const count = Math.min(total - start, Math.round(note.duration * sampleRate));
    for (let index = 0; index < count; index += 1) {
      const t = index / sampleRate;
      const attack = Math.min(1, t / 0.025);
      const envelope = attack * Math.exp(-t / 0.28);
      const phase = 2 * Math.PI * note.freq * t;
      // 叠一点二次谐波让音色更像木琴，而不是尖锐的纯正弦。
      samples[start + index] += envelope * (Math.sin(phase) + 0.22 * Math.sin(phase * 2)) * 0.55;
    }
  }
  // 低音持续铺底，刻意为整数周期（196 Hz * 4 s），循环接缝处不会有相位跳变。
  for (let index = 0; index < total; index += 1) {
    const t = index / sampleRate;
    const swell = 0.55 - 0.45 * Math.cos((2 * Math.PI * t) / LOOP_SECONDS);
    samples[index] += Math.sin(2 * Math.PI * 196 * t) * 0.035 * swell;
  }
  let max = 0;
  for (const value of samples) max = Math.max(max, Math.abs(value));
  const scale = max > 0 ? PEAK / max : 0;
  const pcm = Buffer.alloc(total * 2);
  for (let index = 0; index < total; index += 1) {
    const value = Math.max(-1, Math.min(1, samples[index] * scale));
    pcm.writeInt16LE(Math.round(value * 32767), index * 2);
  }
  return pcm;
}

/**
 * 取得固定等待音循环（懒生成并复用同一 Buffer）。
 * @returns {Buffer} 8 kHz 单声道 PCM16LE，长度 4 秒。
 */
export function getHoldMusicPcm8k() {
  if (!cachedLoop) cachedLoop = buildLoop();
  return cachedLoop;
}
