// 通话中对方回复的采集与语音活动检测（VAD）。
//
// 回复最终统一返回 8 kHz 单声道 PCM，供插件剩余部分复用同一条 ASR 链路：
//   - PCMU / Opus：边收边解码，实时检测语音与尾部静音；
//   - G.722：进程内没有实时解码器，先收集 RTP 负载，收听窗口结束后再整段
//     交给 ffmpeg 解码。

import { pcmDurationMs } from './audio.js';

// 计算一段 PCM16 的均方根电平，用于判断当前音频块是否属于语音。
function pcmRms(pcm) {
  const samples = Math.floor(pcm.length / 2);
  if (samples === 0) {
    return 0;
  }
  let sum = 0;
  for (let index = 0; index < samples; index += 1) {
    const value = pcm.readInt16LE(index * 2);
    sum += value * value;
  }
  return Math.sqrt(sum / samples);
}

/**
 * 在一通已接通的 SIP 通话里等待并采集对方回复。
 *
 * @param dialog      SIP 对话对象，通过 audio 事件吐出解码后的 PCM 或负载
 * @param cfg         配置（listenTimeoutMs / silenceTimeoutMs）
 * @param signal      外部取消信号
 * @param endedPromise 对方挂断时 resolve 的 Promise
 * @param capture     编码运行时的采集描述：{ payloadType, raw, decodeTo8k }
 * @returns {Promise<{pcm8k, audioMs, speechDetected, reason}>}
 */
export function captureReply(dialog, cfg, signal, endedPromise, capture = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let finished = false;
    let speechMs = 0;
    let speechDetected = false;
    let listenTimer = null;
    let silenceTimer = null;

    const cleanup = () => {
      clearTimeout(listenTimer);
      clearTimeout(silenceTimer);
      dialog.removeListener('audio', onAudio);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (reason, error) => {
      if (finished) {
        return;
      }
      finished = true;
      cleanup();
      if (error) {
        reject(error);
        return;
      }
      const raw = Buffer.concat(chunks);
      // G.722 路径：原始负载在收听结束后统一解码；检测结果以整段 RMS 为准。
      if (capture.raw && raw.length > 0) {
        if (typeof capture.decodeTo8k !== 'function') {
          reject(new Error('录制音频缺少解码器。'));
          return;
        }
        Promise.resolve()
          .then(() => capture.decodeTo8k(raw))
          .then((decoded) => {
            const pcm8k = Buffer.from(decoded);
            resolve({
              pcm8k,
              audioMs: pcmDurationMs(pcm8k),
              speechDetected: pcmRms(pcm8k) >= 500,
              reason,
            });
          })
          .catch((decodeError) => {
            reject(new Error(`电话录音解码失败：${decodeError.message || decodeError}`));
          });
        return;
      }
      // PCMU / Opus 路径：chunks 已是 8 kHz PCM16。
      const pcm8k = raw;
      resolve({
        pcm8k,
        audioMs: pcmDurationMs(pcm8k),
        speechDetected: capture.raw ? false : speechDetected,
        reason,
      });
    };
    const onAbort = () => finish('aborted', new Error('通知已取消。'));
    const onAudio = (pcm, header) => {
      if (finished) {
        return;
      }
      // 只采集与当前应答一致的 payload type，忽略舒适噪声等其它流。
      if (
        capture.payloadType !== undefined
        && header?.payloadType !== undefined
        && header.payloadType !== capture.payloadType
      ) {
        return;
      }
      if (capture.raw) {
        // 原始编码路径只收 RTP 负载，等待结束后统一解码。
        if (header?.payload?.length) {
          chunks.push(Buffer.from(header.payload));
        }
        return;
      }
      if (!pcm || typeof pcm.length !== 'number' || pcm.length === 0) {
        return;
      }
      const chunk = Buffer.from(pcm);
      chunks.push(chunk);
      // 连续语音累计达到 120 ms 才认定「在说话」；尾部连续静音超过
      // silenceTimeoutMs 就提前结束录音，避免无谓等待整个 listen 窗口。
      if (pcmRms(chunk) >= 500) {
        speechMs += pcmDurationMs(chunk);
        if (speechMs >= 120) {
          speechDetected = true;
          clearTimeout(silenceTimer);
          silenceTimer = setTimeout(() => finish('silence'), cfg.silenceTimeoutMs);
        }
      } else {
        speechMs = 0;
      }
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    dialog.on('audio', onAudio);
    // 最长等待、对方挂断、外部取消三种结束条件共同竞争，先到者生效。
    listenTimer = setTimeout(() => finish('timeout'), cfg.listenTimeoutMs);
    endedPromise.then(() => finish('ended'));
    if (dialog.state === 'ended') {
      finish('ended');
    }
  });
}
