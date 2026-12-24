/**
 * 小米 MiMo-V2.5-TTS 适配层：按 OpenAI 兼容的 chat/completions 协议请求语音，
 * 把返回的 WAV 解码为插件媒体层统一使用的单声道 PCM16LE 与采样率。
 *
 * 与 DSH TTS 的分工：config.ttsProvider 为 'xiaomi' 时由本模块合成，为 'dsh'
 * 时仍走 DSH 的 textToSpeech；语音识别（STT）不受影响。
 *
 * 边界：不读写配置、不记录日志、不重试；音色复刻样本只从用户配置的绝对路径
 * 读取到内存并在请求结束后释放。API Key 只放入请求头，不写入错误信息。
 */

import fs from 'node:fs/promises';
import path from 'node:path';

import { errorText } from '../../core/errors/error-text.js';

export const XIAOMI_TTS_PROVIDER_ID = 'xiaomi';
export const XIAOMI_TTS_DEFAULT_MODEL = 'mimo-v2.5-tts';
export const XIAOMI_TTS_DEFAULT_VOICE = 'mimo_default';
export const XIAOMI_TTS_ENDPOINT = 'https://api.xiaomimimo.com/v1/chat/completions';
export const XIAOMI_TTS_MODELS = Object.freeze([
  'mimo-v2.5-tts',
  'mimo-v2.5-tts-voicedesign',
  'mimo-v2.5-tts-voiceclone',
]);
export const XIAOMI_TTS_VOICES = Object.freeze([
  'mimo_default',
  '冰糖',
  '茉莉',
  '苏打',
  '白桦',
  'Mia',
  'Chloe',
  'Milo',
  'Dean',
]);

// 音色复刻样本经 Base64 编码后的上限（按文档 10 MB 限制，取二进制字节数）。
const MAX_SAMPLE_BYTES = 10 * 1024 * 1024;

/**
 * 读取配置的 API Key；为空时给出可读的配置错误，且不泄露任何密钥片段。
 * @param {string} apiKey 归一化后的配置值。
 * @returns {string} 非空的 API Key。
 * @throws {Error} 未填写 API Key 时抛出。
 */
function requireApiKey(apiKey) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) {
    throw new Error('已选择小米 MiMo 语音合成，但未填写 API Key（xiaomiTtsApiKey）。');
  }
  return key;
}

/**
 * 把本地音色样本转成 API 需要的 data URL；只接受绝对路径的 .mp3 / .wav，
 * 且 Base64 长度不能超过 10 MB。提前检查路径与文件大小，避免读入超大文件。
 * @param {string} file 配置的绝对路径。
 * @returns {Promise<string>} data:audio/...;base64,... 字符串。
 * @throws {Error} 路径非法、文件不可读、格式不支持或超过大小限制时抛出。
 */
async function readVoiceSampleDataUrl(file) {
  const sampleFile = typeof file === 'string' ? file.trim() : '';
  if (!sampleFile) {
    throw new Error('小米 MiMo 音色复刻模型需要在 xiaomiTtsVoiceSampleFile 配置样本文件。');
  }
  if (!path.isAbsolute(sampleFile)) {
    throw new Error('xiaomiTtsVoiceSampleFile 必须是绝对路径。');
  }
  const extension = path.extname(sampleFile).toLowerCase();
  if (extension !== '.mp3' && extension !== '.wav') {
    throw new Error('小米 MiMo 音色复刻样本只支持 .mp3 或 .wav 文件。');
  }
  let stat;
  try {
    stat = await fs.stat(sampleFile);
  } catch (error) {
    throw new Error(`读取小米音色复刻样本失败：${errorText(error)}`);
  }
  if (!stat.isFile()) {
    throw new Error('小米音色复刻样本路径不是文件。');
  }
  // Base64 会把字节数放大约 4/3 并补齐；先按原始大小拦截，避免无谓读入超大文件。
  if (Math.ceil(stat.size / 3) * 4 > MAX_SAMPLE_BYTES) {
    throw new Error('小米音色复刻样本编码后不能超过 10 MB。');
  }
  let buffer;
  try {
    buffer = await fs.readFile(sampleFile);
  } catch (error) {
    throw new Error(`读取小米音色复刻样本失败：${errorText(error)}`);
  }
  const base64 = buffer.toString('base64');
  if (base64.length > MAX_SAMPLE_BYTES) {
    throw new Error('小米音色复刻样本编码后不能超过 10 MB。');
  }
  const mime = extension === '.mp3' ? 'audio/mpeg' : 'audio/wav';
  return `data:${mime};base64,${base64}`;
}

/**
 * 解析 WAV（RIFF/WAVE）为单声道 PCM16LE。支持 fmt 在 data 之前或之后出现，
 * 忽略额外元数据块；立体声按左右声道平均值下混，非 16-bit PCM 拒绝。
 * @param {Buffer} buffer 完整 WAV 字节。
 * @returns {{ rawPcm: Buffer, sampleRate: number }} 单声道 PCM16LE 与采样率。
 * @throws {Error} 不是有效 WAV、编码/位深不受支持或没有音频数据时抛出。
 */
export function parseWavPcm16(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12
    || buffer.toString('ascii', 0, 4) !== 'RIFF'
    || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('小米语音合成返回的音频不是有效的 WAV。');
  }
  let format;
  let data;
  // 逐个 RIFF 子块遍历；块长按偶数对齐，遇到畸形长度时截断到缓冲末尾。
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = Math.min(start + size, buffer.length);
    if (id === 'fmt ') {
      if (end - start < 16) {
        throw new Error('小米语音合成返回的 WAV 缺少有效的格式信息。');
      }
      const audioFormat = buffer.readUInt16LE(start);
      const channels = buffer.readUInt16LE(start + 2);
      const sampleRate = buffer.readUInt32LE(start + 4);
      const bitsPerSample = buffer.readUInt16LE(start + 14);
      if (audioFormat !== 1 || bitsPerSample !== 16) {
        throw new Error('小米语音合成返回的 WAV 不是 16-bit PCM。');
      }
      if (channels !== 1 && channels !== 2) {
        throw new Error(`小米语音合成返回的 WAV 声道数不受支持：${channels}`);
      }
      if (!Number.isInteger(sampleRate) || sampleRate < 8000) {
        throw new Error(`小米语音合成返回的采样率不受支持：${sampleRate}`);
      }
      format = { channels, sampleRate };
    } else if (id === 'data' && !data) {
      data = buffer.subarray(start, end);
    }
    offset = start + size + (size % 2);
  }
  if (!format) {
    throw new Error('小米语音合成返回的 WAV 缺少格式信息。');
  }
  if (!data) {
    throw new Error('小米语音合成返回的 WAV 缺少音频数据。');
  }
  let rawPcm;
  if (format.channels === 1) {
    // PCM16 每个采样 2 字节；丢弃可能的奇数尾字节，交给媒体层时保持对齐。
    rawPcm = Buffer.from(data.subarray(0, data.length - (data.length % 2)));
  } else {
    const frames = Math.floor(data.length / 4);
    rawPcm = Buffer.alloc(frames * 2);
    for (let index = 0; index < frames; index += 1) {
      const left = data.readInt16LE(index * 4);
      const right = data.readInt16LE(index * 4 + 2);
      rawPcm.writeInt16LE(Math.round((left + right) / 2), index * 2);
    }
  }
  if (rawPcm.length === 0) {
    throw new Error('小米语音合成没有返回音频。');
  }
  return { rawPcm, sampleRate: format.sampleRate };
}

/**
 * 从 API 响应 JSON 中提取 audio.data 的 Base64 字符串；兼容 message.audio 与
 * delta.audio 两种形状，非字符串或空值视为无音频。
 * @param {object} payload 已解析的响应 JSON。
 * @returns {string} Base64 音频数据。
 */
function extractAudioBase64(payload) {
  const choice = payload?.choices?.[0];
  const candidates = [
    choice?.message?.audio?.data,
    choice?.message?.audio,
    choice?.delta?.audio?.data,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate;
    }
  }
  return '';
}

/**
 * 从错误响应文本中截取可读的错误摘要，避免把大段 HTML 或敏感信息直接抛给上层。
 * @param {string} body 响应正文。
 * @returns {string} 最多 200 字符的错误摘要。
 */
function errorSummary(body) {
  const text = typeof body === 'string' ? body.trim() : '';
  if (!text) {
    return '';
  }
  let message = text;
  try {
    const parsed = JSON.parse(text);
    const candidate = parsed?.error?.message ?? parsed?.message ?? parsed?.error;
    if (typeof candidate === 'string' && candidate.trim()) {
      message = candidate;
    }
  } catch {
    // 非 JSON 错误正文原样截取。
  }
  return Array.from(message.replace(/\s+/g, ' ').trim()).slice(0, 200).join('');
}

/**
 * 调用小米 MiMo TTS 合成文本。按模型装配 messages 与 audio 参数：
 * - mimo-v2.5-tts：预置音色，user 可选放风格指令，audio.voice 指定预置音色；
 * - mimo-v2.5-tts-voicedesign：user 必须是音色描述，不传 audio.voice；
 * - mimo-v2.5-tts-voiceclone：audio.voice 为样本 data URL，user 可选放风格指令。
 * 非流式请求 wav，解析后返回原始 PCM16LE 与采样率。
 *
 * @param {{ ttsTimeoutMs: number, xiaomiTtsApiKey: string, xiaomiTtsModel: string,
 *   xiaomiTtsVoice: string, xiaomiTtsInstruction: string, xiaomiTtsVoiceDesign: string,
 *   xiaomiTtsVoiceSampleFile: string }} config 归一化配置。
 * @param {string} text 已校验的待合成文本。
 * @param {AbortSignal} [signal] 调用方取消信号。
 * @returns {Promise<{ rawPcm: Buffer, sampleRate: number }>} 单声道 PCM16LE 与采样率。
 * @throws {Error} API Key 缺失、配置不完整、响应失败/超时、音频格式无效时抛出。
 */
export async function synthesizeXiaomiAudio(config, text, signal) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('待合成文本不能为空。');
  }
  const apiKey = requireApiKey(config.xiaomiTtsApiKey);
  const model = config.xiaomiTtsModel || XIAOMI_TTS_DEFAULT_MODEL;
  if (!XIAOMI_TTS_MODELS.includes(model)) {
    throw new Error(`不支持的小米语音合成模型：${model}`);
  }
  const instruction = typeof config.xiaomiTtsInstruction === 'string'
    ? config.xiaomiTtsInstruction.trim()
    : '';
  const messages = [];
  const audio = { format: 'wav' };
  if (model === 'mimo-v2.5-tts-voicedesign') {
    const voiceDesign = typeof config.xiaomiTtsVoiceDesign === 'string'
      ? config.xiaomiTtsVoiceDesign.trim()
      : '';
    if (!voiceDesign) {
      throw new Error('小米 MiMo 音色设计模型需要填写音色描述（xiaomiTtsVoiceDesign）。');
    }
    messages.push({ role: 'user', content: voiceDesign });
  } else {
    if (model === 'mimo-v2.5-tts') {
      const voice = config.xiaomiTtsVoice || XIAOMI_TTS_DEFAULT_VOICE;
      if (!XIAOMI_TTS_VOICES.includes(voice)) {
        throw new Error(`不支持的小米预置音色：${voice}`);
      }
      audio.voice = voice;
    } else {
      audio.voice = await readVoiceSampleDataUrl(config.xiaomiTtsVoiceSampleFile);
    }
    // 预置/复刻模型的 user 消息是可选的风格指令；有内容时才发送，避免空 user 干扰。
    if (instruction) {
      messages.push({ role: 'user', content: instruction });
    }
  }
  // 目标文本必须放在 assistant 消息里，user 消息只承载风格/音色指令。
  messages.push({ role: 'assistant', content: text });

  const timeoutSignal = AbortSignal.timeout(config.ttsTimeoutMs);
  const combinedSignal = signal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
  let response;
  try {
    response = await fetch(XIAOMI_TTS_ENDPOINT, {
      method: 'POST',
      headers: {
        'api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model, messages, audio }),
      signal: combinedSignal,
    });
  } catch (error) {
    if (combinedSignal.aborted) {
      throw new Error('小米语音合成超时或被取消。');
    }
    throw new Error(`小米语音合成请求失败：${errorText(error)}`);
  }
  if (!response.ok) {
    let body = '';
    try {
      body = await response.text();
    } catch {
      // 读取错误正文失败时只报告 HTTP 状态码。
    }
    const summary = errorSummary(body);
    throw new Error(`小米语音合成失败（HTTP ${response.status}）${summary ? `：${summary}` : ''}`);
  }
  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    if (combinedSignal.aborted) {
      throw new Error('小米语音合成超时或被取消。');
    }
    throw new Error(`小米语音合成返回了无法解析的响应：${errorText(error)}`);
  }
  const audioBase64 = extractAudioBase64(payload);
  if (!audioBase64) {
    throw new Error('小米语音合成没有返回音频。');
  }
  let wav;
  try {
    wav = Buffer.from(audioBase64, 'base64');
  } catch (error) {
    throw new Error(`小米语音合成返回的音频无法解码：${errorText(error)}`);
  }
  if (wav.length === 0) {
    throw new Error('小米语音合成没有返回音频。');
  }
  return parseWavPcm16(wav);
}
