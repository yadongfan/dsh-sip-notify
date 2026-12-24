/**
 * SIP 音频编解码能力：静态编码定义、能力探测后的报价、按应答选择编码，以及
 * 每次播放/收音使用的编码运行时。
 *
 * 编码定义与帧布局（PCM 均为单声道 s16le，每帧 20 ms）：
 * - Opus：PT 111，SDP 声明 48 kHz RTP 时钟、双声道与 24 kHz 回放上限；发送端实际
 *   用 OpusScript 以 24 kHz 单声道编码，480 个 PCM 样本（960 字节）为一帧，RTP
 *   时间戳按 48 kHz 步进 960（rtpFrameSize）。接收端以 8 kHz 双声道解码后混为
 *   单声道，供后续按 8 kHz 处理。
 * - G.722：PT 9，SDP 声明 8 kHz 时钟、单声道，但 PCM 为 16 kHz；20 ms 是 320 个
 *   PCM 样本（640 字节），ffmpeg 压成 160 字节 G.722 负载，RTP 时间戳步进 160。
 * - PCMU：PT 0，8 kHz 单声道；20 ms 是 160 个 PCM 样本（320 字节），经 G.711
 *   μ-law 压成 160 字节负载，直接复用 vendor/vexyl-sip/rtp.js 的编解码器。
 *
 * 报价顺序是质量优先级 Opus → G.722 → PCMU；实际选择完全跟随对方 answer 中
 * payload type 的先后顺序。输入先按目标 pcmRate 重采样（若需要），再统一经过
 * conditionTelephonyAudio 做电平与峰值整形。Opus/G.722 在准备阶段把整段 PCM
 * 补零到整帧并预编码，运行时 encode() 只按顺序取出预编码包；PCMU 由 vendor
 * 编码器逐帧编码。尾部不足一帧时，仅内部预编码使用补零缓冲，返回的 pcm 保留
 * 原始真实长度，发送节拍器会按同样帧数补齐尾帧。
 *
 * 边界与不变量：G.722 依赖系统 ffmpeg，探测不可用时不会出现在报价中。Opus
 * 运行时临时占用 vendor 的 rtp.codecs[111] 供入向解码，close() 必须释放
 * OpusScript 实例，且只在槽位仍指向本运行时的对象时摘除，避免误删后来者；
 * G.722 的原始 RTP 负载由 reply-capture 在收听结束后整段解码。本文件属于纯
 * 媒体层，不访问 DSH 服务、配置或日志，也不发起 SIP 信令。
 */

import { createRequire } from 'node:module';
import OpusScript from 'opusscript';

import { conditionTelephonyAudio, resamplePcm } from './audio.js';
import { decodeG722, encodeG722, isG722Available } from './ffmpeg.js';

const require = createRequire(import.meta.url);
const rtp = require('../../../vendor/vexyl-sip/rtp.js');

// ── 可选编码定义（顺序即报价优先级）─────────────────────────────
const OFFERED_CODECS = Object.freeze([
  Object.freeze({
    id: 'opus',
    payloadType: 111,
    name: 'opus',
    displayName: 'Opus',
    clockRate: 48000,
    channels: 2,
    pcmRate: 24000,
    frameSize: 480,
    rtpFrameSize: 960,
    frameDuration: 20,
    fmtp: 'minptime=10;maxplaybackrate=24000;maxaveragebitrate=32000',
  }),
  Object.freeze({
    id: 'g722',
    payloadType: 9,
    name: 'G722',
    displayName: 'G.722',
    clockRate: 8000,
    channels: 1,
    pcmRate: 16000,
    frameSize: 320,
    rtpFrameSize: 160,
    frameDuration: 20,
  }),
  Object.freeze({
    id: 'pcmu',
    payloadType: 0,
    name: 'PCMU',
    displayName: 'G.711 μ-law',
    clockRate: 8000,
    channels: 1,
    pcmRate: 8000,
    frameSize: 160,
    rtpFrameSize: 160,
    frameDuration: 20,
  }),
]);

// ── 报价与应答选择 ──────────────────────────────────────────────
/**
 * 返回本轮 INVITE 可报价的编码定义，顺序固定为 Opus、G.722、PCMU。
 * 每次调用都会等待 G.722 能力探测（结果在 ffmpeg 模块内缓存）；不可用时过滤掉
 * G.722，仅保留其余编码。
 *
 * @returns {Promise<ReadonlyArray<object>>} 新的编码定义数组，元素本身为冻结对象。
 */
export async function getOfferCodecs() {
  const allowG722 = await isG722Available();
  return OFFERED_CODECS.filter((codec) => codec.id !== 'g722' || allowG722);
}

/**
 * 按对方 SDP 音频 answer 的 payload type 顺序，选择我们报价过且匹配的第一个编码。
 * answer 的排列代表对方的偏好顺序，因此不能按我方 OFFERED_CODECS 的质量顺序重排。
 *
 * @param {{ fmt?: Array<string|number> } | null | undefined} audioMedia 远端音频媒体段。
 * @param {ReadonlyArray<object>} offeredCodecs 本轮已报价的编码定义列表。
 * @returns {object|null} 匹配的编码定义；fmt 缺失或没有匹配项时返回 null。
 */
export function selectCodecFromAnswer(audioMedia, offeredCodecs) {
  const formats = Array.isArray(audioMedia?.fmt) ? audioMedia.fmt : [];
  for (const value of formats) {
    const payloadType = Number(value);
    const codec = offeredCodecs.find((item) => item.payloadType === payloadType);
    if (codec) {
      return codec;
    }
  }
  return null;
}

// ── 编码运行时构造 ──────────────────────────────────────────────
/**
 * 将原始 G.722 字节整段解码为 16 kHz PCM，再降到统一的 8 kHz 回复采样率。
 * 3.5 kHz 低通与其它回复路径的语音带宽保持一致。
 *
 * @param {Uint8Array} g722 累积的原始 G.722 负载。
 * @returns {Promise<Buffer>} 8 kHz 单声道 PCM16LE。
 * @throws {Error} ffmpeg 解码失败、无输出或降采样入参非法时传播错误。
 */
async function decodeG722To8k(g722) {
  return resamplePcm(await decodeG722(g722), 16000, 8000, 3500);
}

/**
 * 把 s16le 交错双声道 PCM 混为单声道：每 4 字节为一对 L/R 样本，取四舍五入均值。
 * 末尾不足一对的残字节被忽略；不修改输入。
 *
 * @param {Buffer} pcm s16le 交错双声道 PCM。
 * @returns {Buffer} 新的单声道 PCM16LE。
 */
function downmixStereoToMono(pcm) {
  const pairs = Math.floor(pcm.length / 4);
  const mono = Buffer.alloc(pairs * 2);
  for (let index = 0; index < pairs; index += 1) {
    const left = pcm.readInt16LE(index * 4);
    const right = pcm.readInt16LE(index * 4 + 2);
    mono.writeInt16LE(Math.round((left + right) / 2), index * 2);
  }
  return mono;
}

/**
 * 把任意受支持采样率的单声道 PCM16LE 转为目标编码采样率并做听筒响度整形。
 * 同采样率时直接整形；不同采样率先按目标带宽重采样（8 kHz 用 3.5 kHz 截止，
 * 其它目标用 min(输入, 目标) * 0.45 截止）再整形，避免先放大再重采样浪费动态范围。
 *
 * @param {{ id: string, pcmRate: number }} def 目标编码定义。
 * @param {Uint8Array} sourcePcm 源单声道 s16le PCM。
 * @param {number} sourceRate 源采样率（Hz）。
 * @returns {Buffer} 目标采样率、已整形的 PCM16LE（未补齐到整帧）。
 * @throws {TypeError|Error} 入参或采样率不受支持时由重采样/整形函数抛出。
 */
function preparePcmForCodec(def, sourcePcm, sourceRate) {
  const source = Buffer.from(sourcePcm);
  if (def.pcmRate === sourceRate) {
    return conditionTelephonyAudio(source);
  }
  const cutoff = def.pcmRate === 8000
    ? 3500
    : Math.min(sourceRate, def.pcmRate) * 0.45;
  // 先带限到目标编码带宽，再做响度整形，避免高频混叠也被一并放大。
  const resampled = resamplePcm(source, sourceRate, def.pcmRate, cutoff);
  return conditionTelephonyAudio(resampled);
}

/**
 * 为 G.722 构造只取预编码帧的 codec 对象。
 * ffmpeg 已在编码阶段生成连续 G.722 字节流，这里仅按 160 字节/20 ms 逐帧切片；
 * encode() 不读取传入的 PCM（调用方仍按帧节拍传入补零后的 PCM 以保持帧数一致）。
 *
 * @param {object} def 编码定义。
 * @param {Buffer} encoded ffmpeg 输出的连续 G.722 负载。
 * @param {number} frameCount 应发送的 20 ms 帧数。
 * @returns {{ name: string, frameSize: number, rtpFrameSize: number, frameDuration: number, encode: Function }}
 *   codec 运行时；游标与 encoded 缓冲区由该实例持有，close 无需额外清理。
 */
function makeG722Codec(def, encoded, frameCount) {
  const frameBytes = 160;
  let nextFrame = 0;
  return {
    name: def.name,
    frameSize: def.frameSize,
    rtpFrameSize: def.rtpFrameSize,
    frameDuration: def.frameDuration,
    /**
     * 返回下一帧预编码的 G.722 负载视图。
     * @returns {Buffer} 160 字节的原始 G.722 负载。
     * @throws {Error} 预编码帧已全部取完时抛出。
     */
    encode() {
      if (nextFrame >= frameCount) {
        throw new Error('G.722 编码帧已全部发送。');
      }
      const packet = encoded.subarray(nextFrame * frameBytes, (nextFrame + 1) * frameBytes);
      nextFrame += 1;
      return packet;
    },
  };
}

/**
 * 构造 Opus 发送/接收运行时：发送包在准备阶段已全部预编码，接收方向保留一个
 * 8 kHz 双声道 OpusScript 解码器并输出 8 kHz 单声道 PCM。
 *
 * @param {object} def 编码定义。
 * @param {Buffer[]} packets 已编码的 Opus RTP 负载列表，按发送顺序排列。
 * @returns {{ codec: object, close: Function }} codec 及释放解码器原生内存的 close()。
 * @throws {Error} OpusScript 解码器初始化失败时抛出。
 */
function makeOpusCodec(def, packets) {
  let nextPacket = 0;
  const decoder = new OpusScript(8000, 2, OpusScript.Application.VOIP);
  const codec = {
    name: def.name,
    frameSize: def.frameSize,
    rtpFrameSize: def.rtpFrameSize,
    frameDuration: def.frameDuration,
    /**
     * 取出下一包已编码的 Opus RTP 负载。
     * @returns {Buffer} 预编码的 Opus 负载。
     * @throws {Error} 所有预编码包已取完时抛出。
     */
    encode() {
      if (nextPacket >= packets.length) {
        throw new Error('Opus 编码包已全部发送。');
      }
      const packet = packets[nextPacket];
      nextPacket += 1;
      return packet;
    },
    /**
     * 将一个 Opus RTP 负载解码为 8 kHz 单声道 PCM16LE。
     * @param {Buffer} payload 远端发来的 Opus 负载。
     * @returns {Buffer} 混为单声道后的 8 kHz PCM。
     * @throws {Error} 负载损坏或解码失败时由 OpusScript 抛出。
     */
    decode(payload) {
      return downmixStereoToMono(decoder.decode(payload));
    },
  };
  return {
    codec,
    /**
     * 释放 OpusScript 解码器的原生实例；全局 codec 槽位的摘除在 buildCodecRuntime 包装中处理。
     * @returns {void}
     */
    close() {
      decoder.delete();
    },
  };
}

/**
 * 为一段音频构造对应编码的运行时：先转采样率/整形，再把整段 PCM 补零到整帧并
 * 预编码 Opus 或 G.722，或者复用 vendor 的 PCMU 编解码器。
 *
 * 返回的 pcm 保留未补零的真实长度（用于时长统计和发送节拍），codec.encode() 内部
 * 按帧游标返回预编码包。Opus 分支会临时把 codec 挂到 vendor 的 rtp.codecs[payloadType]，
 * close() 先释放 OpusScript 实例，并且只在全局槽位仍是本运行时对象时摘除。
 *
 * @param {object} def getOfferCodecs/getCodecById 返回的编码定义。
 * @param {Uint8Array} sourcePcm 源 TTS 单声道 s16le PCM。
 * @param {number} sourceRate 源采样率（Hz）。
 * @returns {Promise<{ def: object, pcm: Buffer, codec: object, capture: object, close: Function }>}
 *   编码运行时；G.722 的 capture 带 raw 标志和 decodeTo8k 收尾解码回调。
 * @throws {Error} PCM 为空、编码不受支持、OpusScript 编码失败、G.722 编码失败或
 *   编码结果长度不足时抛出；重采样/整形的入参错误也会传播。
 */
export async function buildCodecRuntime(def, sourcePcm, sourceRate) {
  const pcm = preparePcmForCodec(def, sourcePcm, sourceRate);
  if (!pcm.length) {
    throw new Error('没有可用于编解码的语音数据。');
  }
  // frameSize 是单帧 PCM 样本数，s16le 每样本 2 字节，故每帧字节数需乘 2；
  // 向上取整让不足一帧的尾部也占用一个预编码帧，与发送节拍器的尾帧补齐对齐。
  const frameBytes = def.frameSize * 2;
  const frameCount = Math.ceil(pcm.length / frameBytes);
  const padded = Buffer.alloc(frameCount * frameBytes);
  // 预编码需要整帧对齐的输入，尾帧补零；padded 只供下面的编码分支使用，
  // 返回的 pcm 仍是真实长度，发送节拍器会按 ceil(pcm.length / frameBytes) 补齐尾帧。
  pcm.copy(padded);
  // capture 交给 reply-capture：PCMU/Opus 的入向事件已实时解码为 8 kHz PCM；
  // 仅 G.722 需要收集原始负载并在收听结束后调用 decodeTo8k。
  const capture = { payloadType: def.payloadType, raw: false };
  let codec;
  // PCMU 与 G.722 没有需要释放的原生句柄，默认提供一个空清理函数给统一调用方。
  let close = () => {};

  if (def.id === 'opus') {
    // 发送端用 24 kHz 单声道编码以匹配 SDP 声明的回放上限；编码器只在这一段
    // 预编码期间存活，finally 保证逐帧编码抛错时也释放原生内存。
    const encoder = new OpusScript(def.pcmRate, 1, OpusScript.Application.VOIP);
    encoder.setBitrate(32000);
    const packets = [];
    try {
      for (let offset = 0; offset < padded.length; offset += frameBytes) {
        packets.push(Buffer.from(encoder.encode(
          padded.subarray(offset, offset + frameBytes),
          def.frameSize,
        )));
      }
    } finally {
      encoder.delete();
    }
    const opus = makeOpusCodec(def, packets);
    codec = opus.codec;
    close = opus.close;
    // vendor 的 RTP 层按 payload type 查全局表来解入向包；播放期间必须把本运行时的
    // codec 注册到 111，否则收到的 Opus 负载不会被解码成 PCM。
    rtp.codecs[def.payloadType] = codec;
    const unregister = close;
    // 先把释放解码器的原 close 保存下来；包装后先释放资源，再在全局槽位仍属于
    // 本运行时对象时摘除，避免旧运行时关闭时误删后来者已注册的 codec。
    close = () => {
      unregister();
      if (rtp.codecs[def.payloadType] === codec) {
        delete rtp.codecs[def.payloadType];
      }
    };
  } else if (def.id === 'g722') {
    const encoded = await encodeG722(padded);
    const expectedBytes = frameCount * 160;
    // 每 20 ms 帧必须输出 160 个 G.722 字节；不足说明编码结果与整帧输入不匹配，
    // 立即失败以免发送半帧或让后续帧错位。
    if (encoded.length < expectedBytes) {
      throw new Error(`G.722 编码长度不足：期望 ${expectedBytes} 字节，收到 ${encoded.length} 字节。`);
    }
    codec = makeG722Codec(def, encoded, frameCount);
    capture.raw = true;
    // 收听结束时由 reply-capture 把累积的原始 G.722 负载整段解码并降到 8 kHz。
    capture.decodeTo8k = async (g722) => decodeG722To8k(g722);
  } else if (def.id === 'pcmu') {
    // 复用 vendor 的 G.711 μ-law 编解码函数，只覆盖帧元数据以匹配本插件的 20 ms 定义。
    codec = {
      ...rtp.codecs[0],
      name: def.name,
      frameSize: def.frameSize,
      rtpFrameSize: def.rtpFrameSize,
      frameDuration: def.frameDuration,
    };
  } else {
    throw new Error(`不支持的音频编解码器：${def.id || def.name || '未知'}。`);
  }

  // pcm 为未补零的整形 PCM；codec.encode 依靠内部预编码游标按帧发送，close 由调用方
  // 在每轮播放/收音结束后调用。
  return {
    def,
    pcm,
    codec,
    capture,
    close,
  };
}

/**
 * 按稳定 id 查找编码定义，供测试与回放辅助构造对应编码。
 * 不做 G.722 可用性探测，因此 g722 是否实际可报价仍取决于 getOfferCodecs()。
 *
 * @param {string} id 编码 id（opus/g722/pcmu）。
 * @returns {object|null} 匹配的冻结编码定义；不存在时为 null。
 */
export function getCodecById(id) {
  return OFFERED_CODECS.find((codec) => codec.id === id) ?? null;
}

/**
 * 为入站实时通话构造可收发的 codec 运行时（目前支持 PCMU 与 Opus）。
 * 与 buildCodecRuntime 不同，它不预编码 TTS，而是保留一个常驻 Opus 编解码器：
 * 入向 decode 输出 8 kHz 单声道 PCM；出向 encode 接收 20 ms 的 8 kHz PCM，
 * 升采样到 24 kHz 后编码。这样浏览器软电话与 AI 接听都能使用同一条路径。
 * @param {{ id: string, payloadType: number }} def 协商出的编码定义。
 * @returns {{ codec: object, close: Function }} codec 与清理函数。
 * @throws {Error} 编码不在支持范围时抛出。
 */
export function createInboundCodec(def) {
  if (!def || (def.id !== 'pcmu' && def.id !== 'pcma' && def.id !== 'opus')) {
    throw new Error(`不支持的入站音频编码：${def?.id || '未知'}。`);
  }
  if (def.id === 'pcmu' || def.id === 'pcma') {
    const basePt = def.id === 'pcma' ? 8 : 0;
    const base = rtp.codecs[basePt];
    if (!base) {
      throw new Error(`${def.id === 'pcma' ? 'PCMA' : 'PCMU'} 编解码器不可用。`);
    }
    const codec = { ...base };
    if (def.payloadType !== basePt) {
      rtp.codecs[def.payloadType] = codec;
    }
    return {
      codec,
      close() {
        if (def.payloadType !== basePt && rtp.codecs[def.payloadType] === codec) {
          delete rtp.codecs[def.payloadType];
        }
      },
    };
  }
  const decoder = new OpusScript(8000, 2, OpusScript.Application.VOIP);
  const encoder = new OpusScript(24000, 1, OpusScript.Application.VOIP);
  encoder.setBitrate(32000);
  const codec = {
    name: 'opus',
    // sendPcmPaced 以 frameSize*2 切片 8 kHz PCM；每 20 ms 160 样本。
    frameSize: 160,
    // Opus RTP 时钟是 48 kHz，20 ms 对应 960。
    rtpFrameSize: 960,
    frameDuration: 20,
    decode(payload) {
      return downmixStereoToMono(decoder.decode(payload));
    },
    encode(pcm8k) {
      const resampled = resamplePcm(Buffer.from(pcm8k), 8000, 24000, 3600);
      const frame = Buffer.alloc(960);
      resampled.copy(frame, 0, 0, Math.min(resampled.length, 960));
      return Buffer.from(encoder.encode(frame, 480));
    },
  };
  rtp.codecs[def.payloadType] = codec;
  let closed = false;
  return {
    codec,
    close() {
      if (closed) {
        return;
      }
      closed = true;
      try {
        decoder.delete();
      } catch {
        // 原生解码器可能已释放。
      }
      try {
        encoder.delete();
      } catch {
        // 原生编码器可能已释放。
      }
      if (rtp.codecs[def.payloadType] === codec) {
        delete rtp.codecs[def.payloadType];
      }
    },
  };
}
