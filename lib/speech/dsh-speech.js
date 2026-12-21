// DSH 语音服务适配层：封装 Host 的 textToSpeech / speechToText 服务，
// 供普通通知、电话确认、完成通知与审批电话共用。

import { pcm8kToWav16k } from '../media/audio.js';
import { errorText } from '../error-text.js';

// ── 语音合成（TTS）─────────────────────────────────────────────
// 复用 DSH 朗读功能背后的 Host textToSpeech 注册表：这里不调用任何厂商
// 专有接口，只按 pcm-s16le 约定收集原始 PCM，再交给 SIP 媒体层按 SDP
// 协商出的编码重采样。
export async function synthesizeAudioSource(ctx, config, text, signal) {
  const tts = ctx.get('textToSpeech') ?? ctx.textToSpeech;
  if (!tts || typeof tts.resolve !== 'function' || typeof tts.synthesize !== 'function') {
    throw new Error('DSH 的语音合成服务不可用。');
  }

  let snapshot;
  try {
    snapshot = tts.snapshot?.();
  } catch {
    snapshot = undefined;
  }
  if (snapshot?.providers) {
    // 先看 provider 的当前选择与可用阶段，尽早给出可定位的配置错误。
    const selected = snapshot.providers.find((provider) => provider.id === snapshot.selected);
    if (!selected) {
      throw new Error('DSH 尚未配置可用的语音合成提供方，请先在 DSH 中启用并登录朗读语音功能。');
    }
    const phase = selected.availability?.phase;
    if (phase && phase !== 'ready') {
      const detail = selected.availability?.message
        || selected.availability?.reason
        || phase;
      throw new Error(`DSH 语音合成当前不可用：${detail}`);
    }
  }

  let spec;
  try {
    spec = tts.resolve({ text });
  } catch (error) {
    throw new Error(`DSH 语音合成无法准备：${errorText(error)}`);
  }
  const audio = spec?.provider?.info?.audio;
  if (!audio || audio.encoding !== 'pcm-s16le') {
    throw new Error('当前语音合成提供方的输出格式不是插件支持的 pcm-s16le。');
  }
  const sampleRate = Number(audio.sampleRate);
  if (!Number.isInteger(sampleRate) || sampleRate < 8000) {
    throw new Error(`当前语音合成提供方的采样率不受支持：${audio.sampleRate}`);
  }

  const timeoutSignal = AbortSignal.timeout(config.ttsTimeoutMs);
  const combinedSignal = signal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
  const chunks = [];
  try {
    // synthesize 返回异步迭代器；逐块收集直到流结束或超时/取消。
    for await (const chunk of tts.synthesize(spec, combinedSignal)) {
      chunks.push(Buffer.from(chunk));
    }
  } catch (error) {
    if (combinedSignal.aborted) {
      throw new Error('DSH 语音合成超时或被取消。');
    }
    throw new Error(`DSH 语音合成失败：${errorText(error)}`);
  }
  const rawPcm = Buffer.concat(chunks);
  if (rawPcm.length === 0) {
    throw new Error('DSH 语音合成没有返回音频。');
  }
  return { rawPcm, sampleRate };
}

// ── 语音识别（STT）─────────────────────────────────────────────
// 获取 DSH speechToText 服务引用；仅检查接口形状，不在此处发起识别请求。
export function getSpeechToText(ctx) {
  const service = typeof ctx.get === 'function' ? ctx.get('speechToText') : undefined;
  const stt = service ?? ctx.speechToText;
  if (!stt || typeof stt.resolve !== 'function' || typeof stt.transcribe !== 'function') {
    throw new Error('已启用语音识别，但 DSH 的 speechToText 服务不可用。请先在 DSH 中启用语音输入/语音识别。');
  }
  return stt;
}

// 把一通 8 kHz PCM 回复转成 16 kHz WAV，调用 DSH 语音识别并返回去空白文本。
export async function transcribeReply(ctx, pcm8k, signal) {
  const stt = getSpeechToText(ctx);
  let spec;
  try {
    spec = stt.resolve({ audio: pcm8kToWav16k(pcm8k) });
  } catch (error) {
    throw new Error(`DSH 语音识别无法准备：${errorText(error)}`);
  }
  const timeoutSignal = AbortSignal.timeout(60000);
  const combinedSignal = signal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
  let result;
  try {
    result = await stt.transcribe(spec, combinedSignal);
  } catch (error) {
    if (combinedSignal.aborted) {
      throw new Error('DSH 语音识别超时或被取消。');
    }
    throw new Error(`DSH 语音识别失败：${errorText(error)}`);
  }
  const text = typeof result?.text === 'string' ? result.text.trim() : '';
  if (!text) {
    throw new Error('DSH 语音识别没有返回文字。');
  }
  return text;
}
