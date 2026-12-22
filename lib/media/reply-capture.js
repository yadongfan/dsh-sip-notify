/**
 * 通话中对方回复的采集与语音活动检测（VAD）。
 *
 * 输出统一为 8 kHz 单声道 PCM16LE Buffer（每样本 2 字节），附带整段时长、
 * 是否检测到语音与结束原因，供上层复用同一条 ASR 链路。收流方式分两类：
 * - PCMU / Opus：vendor RTP 层已把入向负载实时解码成 8 kHz PCM，audio 事件的
 *   pcm 即 s16le 数据；逐块复制收集，块 RMS >= 500 才累计语音时长，连续累计满
 *   120 ms 判定为语音，之后尾部静音达到 silenceTimeoutMs 可提前结束。
 * - G.722：进程内没有实时解码器，audio 事件的 header.payload 是原始 G.722 帧
 *   （正常 160 字节/20 ms）；先只复制收集负载，收听窗口结束后整段交给 ffmpeg
 *   解码成 16 kHz 再降到 8 kHz，并以整段 PCM 的 RMS 判定是否检测到语音。
 *
 * 结束条件：最长收听超时、检测到语音后的尾部静音、对方挂断、外部取消，或 G.722
 * 收尾解码失败。超时、静音、挂断与取消都经 finish 只结算一次，并清理两个定时器、
 * dialog 的 audio 监听与 abort 监听；finished 标志还会屏蔽已排队回调与无法摘除的
 * endedPromise 回调。G.722 收尾解码的同步/异步失败直接 reject 为技术错误。
 * 只采集与当前 capture.payloadType 一致的音频事件（任一侧缺少 payloadType 时保留
 * 兼容），忽略空或长度无效的已解码块；不修改传入的 PCM、header 或配置对象。
 *
 * 本文件属于媒体层：不访问 DSH 服务、不读写磁盘，也不发起或修改 SIP 信令。
 */

import { pcmDurationMs } from './audio.js';

/**
 * 计算一段单声道 PCM16LE 的均方根（RMS）电平，用于逐块 VAD 或整段语音判定。
 * 仅统计完整的 2 字节样本，奇数尾字节忽略；空输入返回 0。
 *
 * @param {Buffer} pcm s16le 单声道 PCM。
 * @returns {number} 非负 RMS 电平（未归一化）。
 */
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
 * 在一通已接通的 SIP 通话里等待并采集对方回复，直到超时、尾部静音、挂断或取消。
 *
 * 副作用：在 dialog 上注册/移除 audio 监听，注册/移除 AbortSignal 监听，并创建/
 * 清除最长收听与尾部静音定时器。超时、静音、挂断、取消四条路径通过 finish 竞争，先到者生效。
 *
 * @param {object} dialog SIP 对话对象，支持 on/removeListener('audio')，audio 事件为 (pcm, header)，并带 state 属性。
 * @param {{ listenTimeoutMs: number, silenceTimeoutMs: number }} cfg 收听配置。
 * @param {AbortSignal|undefined} signal 外部取消信号。
 * @param {Promise<unknown>} endedPromise 对方挂断时 resolve 的 Promise。
 * @param {{ payloadType?: number, raw?: boolean, decodeTo8k?: (g722: Buffer) => Promise<Uint8Array> }} [capture]
 *   编码运行时的采集描述；raw 为 true 时从 header.payload 收集原始编码负载。
 * @returns {Promise<{ pcm8k: Buffer, audioMs: number, speechDetected: boolean, reason: 'timeout'|'silence'|'ended' }>}
 *   8 kHz 单声道 PCM16LE 及整段时长/语音标记/结束原因。
 * @throws {Error} 外部取消时 reject('通知已取消。')；G.722 有数据但缺少解码器，或收尾
 *   解码失败时 reject；解码回调同步或异步抛错都会被转换为拒绝原因。
 */
export function captureReply(dialog, cfg, signal, endedPromise, capture = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let finished = false;
    let speechMs = 0;
    let speechDetected = false;
    let listenTimer = null;
    let silenceTimer = null;

    // 结算时一次性解绑：清除两个定时器、audio 监听和 abort 监听，防止迟到事件继续写入。
    const cleanup = () => {
      clearTimeout(listenTimer);
      clearTimeout(silenceTimer);
      dialog.removeListener('audio', onAudio);
      signal?.removeEventListener('abort', onAbort);
    };
    // 超时、静音、挂断、取消共用的结算入口：先置 finished 再清理资源，保证竞争时
    // 只有先到者能 resolve 或 reject；finished 也会屏蔽已排队回调与迟到的挂断回调。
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
      // G.722 路径：压缩字节不能逐块当 PCM 做 VAD，先收齐原始负载，结束后整段解码；
      // 语音判定改为对解码后的整段 PCM 求 RMS，与逐块阈值保持同一量级。
      if (capture.raw && raw.length > 0) {
        if (typeof capture.decodeTo8k !== 'function') {
          // 已收到原始负载却没有解码器，不能静默当作无语音成功返回。
          reject(new Error('录制音频缺少解码器。'));
          return;
        }
        // 放进微任务链统一捕获同步抛错与异步拒绝，同时确保 finish 已完成清理再开始解码。
        Promise.resolve()
          .then(() => capture.decodeTo8k(raw))
          .then((decoded) => {
            const pcm8k = Buffer.from(decoded);
            // decoded 可能是共享视图，复制为独立 Buffer；整段 RMS 达到逐块语音阈值 500 即认为有语音。
            resolve({
              pcm8k,
              audioMs: pcmDurationMs(pcm8k),
              speechDetected: pcmRms(pcm8k) >= 500,
              reason,
            });
          })
          .catch((decodeError) => {
            // 收尾解码失败属于技术错误，必须 reject，不能伪装成无语音结束。
            reject(new Error(`电话录音解码失败：${decodeError.message || decodeError}`));
          });
        return;
      }
      // PCMU / Opus 路径：chunks 已逐块复制为 8 kHz PCM16，直接拼接返回。
      const pcm8k = raw;
      resolve({
        pcm8k,
        audioMs: pcmDurationMs(pcm8k),
        speechDetected: capture.raw ? false : speechDetected,
        reason,
      });
    };
    // 外部取消映射为明确拒绝，不能按静音/无语音成功返回，否则上层可能误以为可以继续。
    const onAbort = () => finish('aborted', new Error('通知已取消。'));
    // 处理单个 audio 事件：按 payload type 过滤，raw 路径收集原始编码负载，其余路径
    // 收集已解码 PCM 并累计语音时长、维护尾部静音定时器。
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
        // 原始编码路径只复制 RTP 负载，不能用其字节长度推 PCM 时长或做实时 VAD。
        if (header?.payload?.length) {
          chunks.push(Buffer.from(header.payload));
        }
        return;
      }
      // 已解码路径丢弃空块或形状不对的数据，复制为独立 Buffer 避免后续被复用缓冲覆盖。
      if (!pcm || typeof pcm.length !== 'number' || pcm.length === 0) {
        return;
      }
      const chunk = Buffer.from(pcm);
      chunks.push(chunk);
      // 逐块 RMS >= 500 才计入语音累计，任何一块低于阈值都会清零 speechMs；
      // 连续累计满 120 ms 才认定「在说话」，避免单次脉冲或噪声误触发。
      // 认定语音后，每个后续语音块都重置 silenceTimer，使尾部静音超过
      // silenceTimeoutMs 时提前收尾，避免无谓等待整个 listen 窗口。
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

    // 已取消的信号无需挂监听或启动定时器，直接走统一结算清理。
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    dialog.on('audio', onAudio);
    // 最长等待、对方挂断、外部取消共同竞争，先到者经 finish 结算；挂断回调无法从
    // endedPromise 解绑，但 finished 会忽略其迟到调用。
    listenTimer = setTimeout(() => finish('timeout'), cfg.listenTimeoutMs);
    endedPromise.then(() => finish('ended'));
    // 若挂断事件早于本函数注册，dialog 可能已处于 ended 而不再发事件，需要立即结算。
    if (dialog.state === 'ended') {
      finish('ended');
    }
  });
}
