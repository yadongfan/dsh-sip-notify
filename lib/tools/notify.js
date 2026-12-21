// `sip_notify` 工具：普通单向电话通知。
//
// 职责边界：
//   1. 读取并校验参数（通知对象别名、文本长度）；
//   2. 调用 DSH 语音合成与 SipNotifier 完成播报；
//   3. 可选的播报后回复识别；
//   4. 把结果整理成工具返回值与可读文本。
// SIP 协议、音频处理、配置解析分别由 lib/sip、lib/media、lib/config 负责。

import {
  normalizeMessage,
  resolveTarget,
} from '../config.js';
import { errorText } from '../error-text.js';
import {
  getSpeechToText,
  synthesizeAudioSource,
  transcribeReply,
} from '../speech/dsh-speech.js';

/** 将 sip_notify 的结构化结果渲染为对话中的简短中文提示。 */
function renderNotifyResult(_args, value) {
  const seconds = value?.audioMs ? (value.audioMs / 1000).toFixed(1) : '0';
  let text = `SIP 通知已播放给「${value?.recipient ?? ''}」，语音时长约 ${seconds} 秒。`;
  if (value?.transcript) {
    text += ` 对方回复：${value.transcript}`;
  } else if (value?.recognitionError) {
    text += ` 语音识别失败：${value.recognitionError}`;
  } else if (value?.recognized === false && value?.speechDetected === false) {
    text += ' 未检测到对方语音回复。';
  }
  return [{ type: 'text', text }];
}

/** 创建 sip_notify 工具定义。调用方提供 Host 上下文、配置读取器与 SipNotifier。 */
export function createNotifyTool({ ctx, getConfig, notifier }) {
  return {
    name: 'sip_notify',
    description:
      '通过 SIP 电话向插件配置的通知对象朗读一条普通通知，并在启用语音识别时读取对方的语音回复、使用 DSH 的语音识别转成文字返回。它复用 DSH 的语音合成，不保存记录。需要客户从带选项的问题中做人工判断时，请使用 sip_ask_decision；任务全部完成后简述结果时，请使用 sip_notify_completion。recipient 必须是配置中登记的别名，不能填电话号码。',
    parameters: {
      type: 'object',
      properties: {
        recipient: {
          type: 'string',
          description: '配置中已登记的通知对象别名；省略时使用 defaultRecipient。不要填写电话号码。',
        },
        message: {
          type: 'string',
          minLength: 1,
          description: '要朗读的通知正文，应简洁、适合直接口播，只包含确需通过电话告知的内容。长度上限由当前插件配置的 maxTextChars 决定。',
        },
      },
      required: ['message'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          status: { type: 'string' },
          recipient: { type: 'string' },
          audioMs: { type: 'number' },
          audioCodec: { type: 'string' },
          replyAudioMs: { type: 'number' },
          callId: { type: 'string' },
          answeredAt: { type: 'string' },
          speechDetected: { type: 'boolean' },
          recognized: { type: 'boolean' },
          transcript: { type: 'string' },
          recognitionError: { type: 'string' },
          listenEndedReason: { type: 'string' },
        },
        required: ['ok', 'status', 'recipient'],
        additionalProperties: true,
      },
      render: renderNotifyResult,
    },
    // SipNotifier 内部只有一个「忙」标志和一份共享 SIP 栈，不能并发拨号。
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const config = getConfig();

      // 先校验参数与配置，再决定是否进行语音合成。
      const message = normalizeMessage(args?.message, config.maxTextChars);
      if (args?.recipient !== undefined && typeof args.recipient !== 'string') {
        throw new Error('recipient 必须是配置中的别名。');
      }
      const target = resolveTarget(config, args?.recipient);
      if (config.recognizeSpeech) {
        getSpeechToText(ctx);
      }

      // 配置、密码与 SIP 栈预检放在 TTS 之前，避免白白消耗一次合成请求。
      await notifier.assertConfigured(args?.recipient);
      if (exec?.signal?.aborted) {
        throw new Error('通知已取消。');
      }

      // 播报：DSH 文本转语音 → SIP 播放（可选采集对方回复）。
      const source = await synthesizeAudioSource(ctx, config, message, exec?.signal);
      const result = await notifier.notify(target, source, exec?.signal);
      const { replyPcm8k, ...call } = result;

      // 播报成功后的回复识别是「尽力而为」：识别失败仍保留已播报的成功结果。
      let transcript = '';
      let recognitionError;
      if (config.recognizeSpeech && replyPcm8k?.length && result.speechDetected) {
        try {
          transcript = await transcribeReply(ctx, replyPcm8k, exec?.signal);
        } catch (error) {
          recognitionError = errorText(error);
        }
      }

      return {
        ok: true,
        status: 'played',
        recipient: target.alias,
        ...call,
        recognized: Boolean(transcript),
        transcript,
        ...(recognitionError ? { recognitionError } : {}),
      };
    },
  };
}
