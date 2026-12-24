/**
 * DSH 语音服务适配层：把 Host 的 textToSpeech / speechToText 服务转换为插件
 * 内部的音频源与文本转写接口，供普通通知、电话确认、完成通知与审批电话共用。
 *
 * TTS 契约：synthesizeAudioSource 先看 config.ttsProvider：
 * - 'xiaomi'：委托 lib/speech/providers/xiaomi-tts.js 调小米 MiMo TTS，返回 WAV 解码后的
 *   单声道 PCM16LE 与采样率，不依赖 DSH textToSpeech；
 * - 其余（默认 'dsh'）：通过 ctx.get('textToSpeech')（或 ctx.textToSpeech）
 * 找到服务；若存在 snapshot() 则预检所选 provider 及其可用阶段，随后 resolve({ text })
 * 读取 provider.info.audio，只接受 encoding === 'pcm-s16le' 且 sampleRate 为不低于
 * 8000 的整数。synthesize 返回的块被拼接为原始单声道 PCM16LE Buffer（每样本 2 字节，
 * 采样率保持原始值），以 { rawPcm, sampleRate } 返回，不在本层重采样或做响度处理；
 * 整段交由媒体层按协商 codec 转换。本层只检查总长度非空，不校验块对齐/声道字段。
 *
 * STT 契约：getSpeechToText 仅检查 speechToText 的 resolve/transcribe 接口形状；
 * transcribeReply 把 8 kHz 单声道 PCM16LE 回复包成 16 kHz 单声道 PCM16 WAV，
 * resolve({ audio }) 后调用 transcribe(spec, signal)，只接受字符串 text 并 trim，
 * 非字符串或空/全空白文本视为失败。单次识别内置 60 秒超时；TTS 超时取
 * config.ttsTimeoutMs。外部取消信号在支持 AbortSignal.any 的运行时与超时合并，
 * 旧运行时退回仅超时信号（此时外部取消不会传给服务）。
 *
 * 边界：这是语音层与 DSH 服务的适配边界，不直接操作 SIP、RTP 或 codec 运行时；
 * 不记录日志、不做重试；除经 xiaomi-tts.js 按用户配置的绝对路径读取音色复刻样本外
 * 不读写磁盘或配置。配置/文本/媒体输入由调用方先行校验，
 * 错误统一抛给上层，由上层按 fail-closed 流程决定是否放弃合成、识别或拨号。
 */

import { pcm8kToWav16k } from '../../telephony/media/audio.js';
import { errorText } from '../../core/errors/error-text.js';
import {
  synthesizeXiaomiAudio,
  XIAOMI_TTS_PROVIDER_ID,
} from './xiaomi-tts.js';

// ── 语音合成（TTS）─────────────────────────────────────────────
/**
 * 调用 DSH textToSpeech 合成一段文本，并收集原始 PCM16LE 音频。
 * 这里不调用任何厂商专有接口，只按 pcm-s16le 约定收集原始 PCM，再交给 SIP
 * 媒体层按 SDP 协商出的编码重采样。
 *
 * 副作用：取得 Host 的 textToSpeech 服务，可选调用 snapshot()，调用 resolve({ text })
 * 并异步迭代 synthesize(spec, combinedSignal) 直到流结束；不修改 config/text。
 *
 * @param {object} ctx Host 上下文，可取得 textToSpeech 服务。
 * @param {{ ttsTimeoutMs: number }} config 归一化配置，仅使用 TTS 超时。
 * @param {string} text 已校验的待合成文本。
 * @param {AbortSignal} [signal] 调用方取消信号。
 * @returns {Promise<{ rawPcm: Buffer, sampleRate: number }>} 原始单声道 s16le PCM 及其采样率。
 * @throws {Error} 服务不可用、provider 未配置或阶段非 ready、resolve 失败、输出编码或
 *   采样率不受支持、合成超时/取消、合成失败或未返回任何音频时抛出；无 AbortSignal.any
 *   时外部取消不参与合并，只有超时能中止合成。
 */
export async function synthesizeAudioSource(ctx, config, text, signal) {
  // 选择小米 MiMo TTS 时完全绕过 DSH 的 textToSpeech，以用户填写的 API Key 合成；
  // 识别（STT）仍走 DSH。默认保持 dsh，确保既有配置行为不变。
  if (config?.ttsProvider === XIAOMI_TTS_PROVIDER_ID) {
    return synthesizeXiaomiAudio(config, text, signal);
  }
  // 优先取 Host 服务注册表，回退到直接挂在上下文上的服务属性以兼容不同装配方式。
  const tts = ctx.get('textToSpeech') ?? ctx.textToSpeech;
  if (!tts || typeof tts.resolve !== 'function' || typeof tts.synthesize !== 'function') {
    throw new Error('DSH 的语音合成服务不可用。');
  }

  let snapshot;
  try {
    snapshot = tts.snapshot?.();
  } catch {
    // snapshot 只是提前诊断的辅助信息，不可用时不能阻断真正的合成流程。
    snapshot = undefined;
  }
  if (snapshot?.providers) {
    // 先看 provider 的当前选择与可用阶段，在调用 resolve/拨号前给出可定位的配置错误。
    const selected = snapshot.providers.find((provider) => provider.id === snapshot.selected);
    if (!selected) {
      throw new Error('DSH 尚未配置可用的语音合成提供方，请先在 DSH 中启用并登录朗读语音功能。');
    }
    const phase = selected.availability?.phase;
    if (phase && phase !== 'ready') {
      // 有明确阶段且不是 ready 时立即失败，避免拖到后面变成含糊的流错误。
      const detail = selected.availability?.message
        || selected.availability?.reason
        || phase;
      throw new Error(`DSH 语音合成当前不可用：${detail}`);
    }
  }

  let spec;
  try {
    // resolve 为同步契约：配置/参数错误在这里包装成“无法准备”，而不是当作流失败。
    spec = tts.resolve({ text });
  } catch (error) {
    throw new Error(`DSH 语音合成无法准备：${errorText(error)}`);
  }
  const audio = spec?.provider?.info?.audio;
  // 只接受本插件能处理的裸 PCM 格式；在读取音频流前完成格式与采样率校验。
  // 按 DSH 的 pcm-s16le 约定视为单声道，不另查声道字段；奇数尾字节由媒体层处理。
  if (!audio || audio.encoding !== 'pcm-s16le') {
    throw new Error('当前语音合成提供方的输出格式不是插件支持的 pcm-s16le。');
  }
  const sampleRate = Number(audio.sampleRate);
  if (!Number.isInteger(sampleRate) || sampleRate < 8000) {
    throw new Error(`当前语音合成提供方的采样率不受支持：${audio.sampleRate}`);
  }

  const timeoutSignal = AbortSignal.timeout(config.ttsTimeoutMs);
  // 合并外部取消与 TTS 超时，使任一条件都能中止异步迭代；旧运行时没有
  // AbortSignal.any 时只能退化为仅超时信号，外部取消在该分支下无法传给 provider。
  const combinedSignal = signal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
  const chunks = [];
  try {
    // synthesize 返回异步迭代器；逐块复制为 Buffer 收集，直到流结束或合并信号中止。
    for await (const chunk of tts.synthesize(spec, combinedSignal)) {
      chunks.push(Buffer.from(chunk));
    }
  } catch (error) {
    if (combinedSignal.aborted) {
      // 信号已触发时，无论异常来自超时还是外部取消，都归一为同一类中止错误。
      throw new Error('DSH 语音合成超时或被取消。');
    }
    // 非中止错误保留上游细节，便于定位未登录、额度或 provider 服务故障。
    throw new Error(`DSH 语音合成失败：${errorText(error)}`);
  }
  const rawPcm = Buffer.concat(chunks);
  // 空流意味着没有可播放音频，必须在进入媒体层/拨号前失败。
  if (rawPcm.length === 0) {
    throw new Error('DSH 语音合成没有返回音频。');
  }
  return { rawPcm, sampleRate };
}

// ── 语音识别（STT）─────────────────────────────────────────────
/**
 * 取得并校验 DSH speechToText 服务引用；仅检查 resolve/transcribe 两个方法存在，
 * 不在此处调用它们或发起识别请求。优先走 ctx.get('speechToText')，服务缺失或
 * ctx.get 不可用时回退到 ctx.speechToText。
 *
 * @param {object} ctx Host 上下文。
 * @returns {object} 满足接口形状的 speechToText 服务。
 * @throws {Error} 服务缺失或缺少 resolve/transcribe 方法时抛出。
 */
export function getSpeechToText(ctx) {
  const service = typeof ctx.get === 'function' ? ctx.get('speechToText') : undefined;
  const stt = service ?? ctx.speechToText;
  if (!stt || typeof stt.resolve !== 'function' || typeof stt.transcribe !== 'function') {
    throw new Error('已启用语音识别，但 DSH 的 speechToText 服务不可用。请先在 DSH 中启用语音输入/语音识别。');
  }
  return stt;
}

/**
 * 把 8 kHz 单声道 PCM16LE 回复转成 16 kHz PCM16 WAV，调用 DSH 语音识别并返回
 * 去掉首尾空白后的非空文本。转换在进入 provider 前完成，兼容只接受标准 WAV 的服务。
 *
 * 副作用：取得 speechToText 服务，调用 resolve({ audio }) 与 await transcribe(spec, signal)；
 * 不修改输入 PCM。单次调用内置 60 秒超时，不做重试。
 *
 * @param {object} ctx Host 上下文。
 * @param {Uint8Array} pcm8k 8 kHz 单声道 PCM16LE 通话回复。
 * @param {AbortSignal} [signal] 调用方取消信号。
 * @returns {Promise<string>} 校验并 trim 后的非空识别文本。
 * @throws {Error} 服务不可用、WAV 转换/resolve 失败、识别超时或取消、上游识别失败，
 *   或结果 text 不是非空字符串时抛出；无 AbortSignal.any 时外部取消不参与合并。
 */
export async function transcribeReply(ctx, pcm8k, signal) {
  const stt = getSpeechToText(ctx);
  let spec;
  try {
    // 先把回复封装成 DSH 要求的 16 kHz 单声道 PCM16 WAV，再让 provider 解析；
    // WAV 转换或 resolve 参数错误统一包装为“无法准备”。
    spec = stt.resolve({ audio: pcm8kToWav16k(pcm8k) });
  } catch (error) {
    throw new Error(`DSH 语音识别无法准备：${errorText(error)}`);
  }
  // 固定 60 秒上限兜底挂起的识别请求，避免无限占住等待回复/取消的流程。
  const timeoutSignal = AbortSignal.timeout(60000);
  // 与 TTS 相同，合并调用方取消和超时；旧运行时不支持 AbortSignal.any 时仅保留超时信号。
  const combinedSignal = signal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
  let result;
  try {
    result = await stt.transcribe(spec, combinedSignal);
  } catch (error) {
    if (combinedSignal.aborted) {
      // 合并信号已触发时统一报告超时或取消，避免把主动取消误报成 provider 故障。
      throw new Error('DSH 语音识别超时或被取消。');
    }
    // 保留非中止错误的上游细节，供上层记录/映射到识别失败。
    throw new Error(`DSH 语音识别失败：${errorText(error)}`);
  }
  const text = typeof result?.text === 'string' ? result.text.trim() : '';
  // 只接受字符串并 trim；非字符串、空字符串或全空白文本都不能算有效转写，
  // 否则上层可能把失败误当成“识别成功但没有听清”继续对话流程。
  if (!text) {
    throw new Error('DSH 语音识别没有返回文字。');
  }
  return text;
}
