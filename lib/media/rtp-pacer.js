/**
 * RTP 音频发送节拍器：按单调时钟的绝对时间表每帧发送 20 ms 的单声道 PCM16LE。
 *
 * 输入 pcm 是编码前的 s16le 数据（每样本 2 字节），按 rtp.codec.frameSize 切成帧，
 * 每帧通过 rtp.sendPcm(frame, { marker }) 交给编码器；首帧 marker=1 标记本次
 * talkspurt 开始，其余为 0。每帧时长取 codec.frameDuration（缺省 20 ms），最后
 * 不足一帧的尾部补零到整帧再发送。第 0 帧在起始时刻立即发送，第 n 帧排在
 * started + n * frameDuration；最后一个已发帧之后仍等到 started + 实际帧数 *
 * frameDuration 才返回，使返回时刻与实时播放完成一致，结果为实际发送帧数。
 *
 * 为什么不用相对 setTimeout(20)：Windows/Node 的定时器常被约 15.6 ms 的系统粒度
 * 取整，相对等待可能每帧拖到约 31 ms；而 RTP 时间戳每帧只前进固定步数，这会把
 * 语音拉长并耗尽接收端抖动缓冲区。这里用 performance.now() 绝对时间表排程，
 * 距目标超过 12 ms 时睡眠、最后 12 ms 自旋补齐精度；短时自旋占用事件循环是换取
 * 节拍精度的有意取舍。若等待期间 rtp.active 变为 false，则停止发送并返回已发帧数；
 * rtp 缺少 codec 或 sendPcm 时抛出错误。本文件只负责节拍和传帧，不直接编码或
 * 构造 RTP 包，也不接触 DSH 服务、SIP 信令、配置或磁盘。
 */

const PACING_MARGIN_MS = 12;

/**
 * 等待到指定的 performance.now() 单调时间点。
 * 距目标超过 PACING_MARGIN_MS 时用 setTimeout 睡到只剩该余量（提前醒来会重新排程），
 * 最后 12 ms 自旋到点，避免定时器粒度造成抖动；目标已过则立即 resolve，不响应取消。
 *
 * @param {number} target 基于 performance.now() 的绝对时间点（毫秒）。
 * @returns {Promise<void>} 到达或越过 target 时 resolve。
 */
function waitUntil(target) {
  return new Promise((resolve) => {
    // 每次定时器唤醒都重算剩余时间：若被提前唤醒且余量仍大于阈值就继续睡眠，
    // 进入最后 12 ms 窗口后改为忙等，确保 resolve 时已到绝对时间点。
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
 * 按编码帧时长绝对排程地发送整段单声道 PCM16LE，按节奏等待实时时长。
 * 每帧调用 rtp.sendPcm(frame, { marker })：仅首帧 marker=1；最后不足一帧的尾部
 * 补零到 frameBytes 再发送。发送期间若 rtp.active 变为 false，则不再发送后续帧。
 *
 * @param {{ active: boolean, codec: { frameSize: number, frameDuration?: number }, sendPcm: Function }} rtp
 *   已绑定 codec 与发送方法的 RTP 会话；sendPcm 接收整帧 PCM 和 { marker } 选项。
 * @param {Uint8Array} pcm 任意长度的单声道 s16le PCM；尾部不足一帧会被补零。
 * @returns {Promise<number>} 实际发送的帧数；rtp 中途失效时可能少于总帧数。
 * @throws {Error} rtp 缺少 codec 或 sendPcm 时抛出。
 */
export async function sendPacedAudio(rtp, pcm) {
  if (!rtp?.codec || typeof rtp.sendPcm !== 'function') {
    throw new Error('RTP 会话不可用于发送音频。');
  }
  // PCM16LE 每样本 2 字节；frameSize 是单帧样本数，两者相乘得到要交给 sendPcm 的字节数。
  const frameBytes = rtp.codec.frameSize * 2;
  // 编码定义未声明帧时长时按 RTP 音频默认的 20 ms 排程，避免除零或 NaN 时间点。
  const frameDuration = rtp.codec.frameDuration || 20;
  // 固定本次发送的单调起点；后续每帧都按 index 计算目标时刻，不把调度延迟累加到下一帧。
  const started = performance.now();
  let offset = 0;
  let index = 0;
  while (offset < pcm.length) {
    // 第 0 帧目标就是 started，会立即发送；后续帧按绝对时间点等待，追赶时不移动起点。
    await waitUntil(started + index * frameDuration);
    if (!rtp.active) {
      // 等帧期间通话结束或 RTP 已停用时直接退出，不再调用 sendPcm；返回值只计已发帧。
      return index;
    }
    const end = Math.min(offset + frameBytes, pcm.length);
    let frame = pcm.subarray(offset, end);
    if (frame.length < frameBytes) {
      // 尾帧不足时用静音 0 补满整帧：编解码器按固定帧长工作，丢弃尾帧会截断尾音，
      // 不补齐还会让预编码包/时间戳步进与发送次数错位。
      const padded = Buffer.alloc(frameBytes);
      frame.copy(padded);
      frame = padded;
    }
    // 仅本次连续播放的首帧设置 RTP marker=1，提示接收端一个新 talkspurt 的开始。
    rtp.sendPcm(frame, { marker: index === 0 ? 1 : 0 });
    offset += frameBytes;
    index += 1;
  }
  // 最后一帧已发出，但接收端还要播放完这一帧；等到整段播放结束时刻再返回，
  // 保持与实时播放一致的呼叫保持/收音开始时间。
  await waitUntil(started + index * frameDuration);
  return index;
}
