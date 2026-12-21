// RTP 音频发送节拍器。
//
// Windows/Node 的 setTimeout 常被 15.6 ms 系统时钟粒度取整，相对的
// setTimeout(20) 实际可能每 31 ms 才发一帧；但 RTP 时间戳每帧只前进 20 ms，
// 这会把语音拉长并耗尽接收端抖动缓冲区。这里改为按单调时钟的绝对时间点
// 排程，末尾几毫秒用自旋补足精度，使发包节奏与时间戳严格对齐。

const PACING_MARGIN_MS = 12;

// 等待到指定的 performance.now() 时间点；离截止还有余量时用定时器睡眠，
// 最后 12 ms 自旋，避免定时器粒度造成抖动。
function waitUntil(target) {
  return new Promise((resolve) => {
    const tick = () => {
      const remaining = target - performance.now();
      if (remaining <= 0) {
        resolve();
        return;
      }
      if (remaining > PACING_MARGIN_MS) {
        setTimeout(tick, remaining - PACING_MARGIN_MS);
        return;
      }
      while (performance.now() < target) {
        // 只在每帧最后几毫秒自旋等待。
      }
      resolve();
    };
    tick();
  });
}

/**
 * 按 20 ms 帧时长绝对排程地发送整段 PCM。
 * 每帧携带 RTP marker 仅首帧置 1；不足一帧的尾部用 0 填充。
 * @returns {number} 实际发送的帧数（通话中途结束时可能少于总帧数）
 */
export async function sendPacedAudio(rtp, pcm) {
  if (!rtp?.codec || typeof rtp.sendPcm !== 'function') {
    throw new Error('RTP 会话不可用于发送音频。');
  }
  const frameBytes = rtp.codec.frameSize * 2;
  const frameDuration = rtp.codec.frameDuration || 20;
  const started = performance.now();
  let offset = 0;
  let index = 0;
  while (offset < pcm.length) {
    await waitUntil(started + index * frameDuration);
    if (!rtp.active) {
      return index;
    }
    const end = Math.min(offset + frameBytes, pcm.length);
    let frame = pcm.subarray(offset, end);
    if (frame.length < frameBytes) {
      const padded = Buffer.alloc(frameBytes);
      frame.copy(padded);
      frame = padded;
    }
    rtp.sendPcm(frame, { marker: index === 0 ? 1 : 0 });
    offset += frameBytes;
    index += 1;
  }
  // 末尾仍等待最后一个帧时长，保持与实时播放一致的呼叫保持时间。
  await waitUntil(started + index * frameDuration);
  return index;
}
