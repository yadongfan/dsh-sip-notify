// SIP 音频编解码能力：报价定义、应答选择与编码/解码运行时。
//
// 提供给对方的编码按质量从高到低排列，PCMU 始终作为通用兜底：
//   - Opus：24 kHz 单声道编码，接收端按 8 kHz 解码供现有 ASR 使用；
//   - G.722：16 kHz 编解码，但按 RFC 3551 其 RTP 时钟仍为 8 kHz；
//   - PCMU：G.711 μ-law 8 kHz，复用第三方 RTP 库自带编解码器。

import { createRequire } from 'node:module';
import OpusScript from 'opusscript';

import { conditionTelephonyAudio, resamplePcm } from './audio.js';
import { decodeG722, encodeG722, isG722Available } from './ffmpeg.js';

const require = createRequire(import.meta.url);
const rtp = require('../../vendor/vexyl-sip/rtp.js');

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
export async function getOfferCodecs() {
  const allowG722 = await isG722Available();
  return OFFERED_CODECS.filter((codec) => codec.id !== 'g722' || allowG722);
}

// 按对方 SDP 应答中的 payload type 顺序，选择我们报价过的第一个编码。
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
async function decodeG722To8k(g722) {
  return resamplePcm(await decodeG722(g722), 16000, 8000, 3500);
}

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

// 把任意受支持采样率的 PCM 转为目标编码所需的采样率与电平。
function preparePcmForCodec(def, sourcePcm, sourceRate) {
  const source = Buffer.from(sourcePcm);
  if (def.pcmRate === sourceRate) {
    return conditionTelephonyAudio(source);
  }
  const cutoff = def.pcmRate === 8000
    ? 3500
    : Math.min(sourceRate, def.pcmRate) * 0.45;
  const resampled = resamplePcm(source, sourceRate, def.pcmRate, cutoff);
  return conditionTelephonyAudio(resampled);
}

// G.722 编码包在编码阶段已全部生成，这里只做逐帧切片。
function makeG722Codec(def, encoded, frameCount) {
  const frameBytes = 160;
  let nextFrame = 0;
  return {
    name: def.name,
    frameSize: def.frameSize,
    rtpFrameSize: def.rtpFrameSize,
    frameDuration: def.frameDuration,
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

// Opus 发送包同样预先编码；接收方向保留一个解码器实例实时解码。
function makeOpusCodec(def, packets) {
  let nextPacket = 0;
  const decoder = new OpusScript(8000, 2, OpusScript.Application.VOIP);
  const codec = {
    name: def.name,
    frameSize: def.frameSize,
    rtpFrameSize: def.rtpFrameSize,
    frameDuration: def.frameDuration,
    encode() {
      if (nextPacket >= packets.length) {
        throw new Error('Opus 编码包已全部发送。');
      }
      const packet = packets[nextPacket];
      nextPacket += 1;
      return packet;
    },
    decode(payload) {
      return downmixStereoToMono(decoder.decode(payload));
    },
  };
  return {
    codec,
    close() {
      decoder.delete();
    },
  };
}

// 构造一条音频所使用的编码运行时。返回的 close() 负责释放 Opus 实例，
// 并把临时注册到 vendor rtp.codecs 的编码器摘除。
export async function buildCodecRuntime(def, sourcePcm, sourceRate) {
  const pcm = preparePcmForCodec(def, sourcePcm, sourceRate);
  if (!pcm.length) {
    throw new Error('没有可用于编解码的语音数据。');
  }
  const frameBytes = def.frameSize * 2;
  const frameCount = Math.ceil(pcm.length / frameBytes);
  const padded = Buffer.alloc(frameCount * frameBytes);
  pcm.copy(padded);
  const capture = { payloadType: def.payloadType, raw: false };
  let codec;
  let close = () => {};

  if (def.id === 'opus') {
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
    rtp.codecs[def.payloadType] = codec;
    const unregister = close;
    close = () => {
      unregister();
      if (rtp.codecs[def.payloadType] === codec) {
        delete rtp.codecs[def.payloadType];
      }
    };
  } else if (def.id === 'g722') {
    const encoded = await encodeG722(padded);
    const expectedBytes = frameCount * 160;
    if (encoded.length < expectedBytes) {
      throw new Error(`G.722 编码长度不足：期望 ${expectedBytes} 字节，收到 ${encoded.length} 字节。`);
    }
    codec = makeG722Codec(def, encoded, frameCount);
    capture.raw = true;
    capture.decodeTo8k = async (g722) => decodeG722To8k(g722);
  } else if (def.id === 'pcmu') {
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

  return {
    def,
    pcm,
    codec,
    capture,
    close,
  };
}

// 测试与回放辅助：按稳定 id 取编码定义。
export function getCodecById(id) {
  return OFFERED_CODECS.find((codec) => codec.id === id) ?? null;
}
