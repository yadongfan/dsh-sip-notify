// `sip_notify` 工具：普通单向电话通知的声明、校验、执行与结果渲染。
//
// 职责与边界：
// - 输入：工具参数 { recipient?, message } 与 exec（可带 AbortSignal），配置由
//   getConfig() 每次执行重新读取；本模块不解析 SIP 协议、不处理音频编解码，
//   这些分别由 lib/sip、lib/media 负责，配置规则由 lib/config 负责。
// - 执行顺序（先校验再合成/拨号）：配置 → normalizeMessage（maxTextChars）→
//   recipient 类型检查与 resolveTarget 别名白名单 → 开启识别时预检 STT →
//   notifier.assertConfigured() 预检 SIP/密码 → 取消检查 → TTS 合成 →
//   notifier.notify()（共享并发闸门）→ 有语音且启用识别时尽力转写。
// - 输出：成功返回 { ok: true, status: 'played', recipient, ...通话概要,
//   recognized, transcript, recognitionError? }；内部 replyPcm8k 原始 PCM 被剥离，
//   不进入工具返回值。参数/配置/预检/TTS/SIP 失败直接抛错；播报成功后的回复
//   识别失败只记录 recognitionError，不推翻已播报结果，也不伪造 transcript。
// - 本工具没有独立开关，始终注册；依赖 SipNotifier 的全局忙标志与共享 SIP 栈，
//   通过 isConcurrencySafe() 返回 false 告知调度层不要并发调用；不排队、不重试，
//   不持久化通知正文或转写；默认仅由呼叫日志模块记录本类呼叫的元数据（可关闭，
//   日志不写入口播正文或转写）。

import {
  normalizeMessage,
  resolveTarget,
} from '../../core/config/config.js';
import { errorText } from '../../core/errors/error-text.js';
import {
  getSpeechToText,
  synthesizeAudioSource,
  transcribeReply,
} from '../../speech/providers/dsh-speech.js';

/**
 * 将 sip_notify 的结构化结果渲染为对话中的简短中文提示。
 *
 * @param {object} _args 原始工具参数（此渲染器不需要）。
 * @param {object} [value] execute() 返回的通知结果。
 * @returns {{type: 'text', text: string}[]} 工具框架展示用的文本内容数组。
 */
function renderNotifyResult(_args, value) {
  const seconds = value?.audioMs ? (value.audioMs / 1000).toFixed(1) : '0';
  let text = `SIP 通知已播放给「${value?.recipient ?? ''}」，语音时长约 ${seconds} 秒。`;
  if (value?.transcript) {
    // 有转写时优先展示对方真实回复；不编造未识别到的内容。
    text += ` 对方回复：${value.transcript}`;
  } else if (value?.recognitionError) {
    // 识别失败仍保留“已播放”的前提，只补充失败原因。
    text += ` 语音识别失败：${value.recognitionError}`;
  } else if (value?.recognized === false && value?.speechDetected === false) {
    // 仅在 recognized 为 false 且 speechDetected 为 false 时提示未检测到语音；
    // 有 recognitionError 时走上面的分支，不会落入这里。
    text += ' 未检测到对方语音回复。';
  }
  return [{ type: 'text', text }];
}

/**
 * 创建 `sip_notify` 工具定义。
 *
 * @param {object} deps 依赖注入。
 * @param {object} deps.ctx DSH Host 上下文，用于访问 textToSpeech/speechToText。
 * @param {() => object} deps.getConfig 每次执行读取并规范化当前配置。
 * @param {object} deps.notifier 共享的 SipNotifier 实例。
 * @returns {object} 工具定义，含 name/description/parameters/output/isConcurrencySafe/execute。
 */
export function createNotifyTool({ ctx, getConfig, notifier }) {
  return {
    name: 'sip_notify',
    description:
      '通过 SIP 电话向插件配置的通知对象朗读一条普通通知，并在启用语音识别时读取对方的语音回复、使用 DSH 的语音识别转成文字返回。它使用插件配置的语音合成引擎（默认 DSH，也可为小米 MiMo TTS）；默认会向呼叫日志追加本类呼叫的元数据（可用 callLogEnabled 关闭，不记录口播正文或转写）。需要客户从带选项的问题中做人工判断时，请使用 sip_ask_decision；任务全部完成后简述结果时，请使用 sip_notify_completion。recipient 必须是配置中登记的别名，不能填电话号码。',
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
      // 渲染钩子复用顶层 renderNotifyResult()，只影响展示文本，不改变结构化结果。
      render: renderNotifyResult,
    },
    // SipNotifier 内部只有一个「忙」标志和一份共享 SIP 栈，不能并发拨号。
    // 返回 false 让 DSH 调度层也不把本工具视为并发安全。
    isConcurrencySafe: () => false,
    /**
     * 执行普通通知：校验参数与配置、预检、TTS 合成、SIP 播放，并尽力识别回复。
     *
     * @param {object} args 工具参数 { recipient?, message }。
     * @param {object} [exec] 工具执行上下文，可含用于取消的 AbortSignal。
     * @returns {Promise<object>} 已播报结果：{ ok: true, status: 'played', recipient,
     *   ...通话概要, recognized, transcript, recognitionError? }。
     * @throws {ConfigError|Error} 参数/配置无效、SIP 未配置/忙/密码不可读、TTS 或
     *   SIP 呼叫失败时抛出；播报后的回复识别失败被捕获，不抛出。
     * @sideeffect 触发 DSH TTS、经共享闸门发起一次 SIP 外呼，并在启用识别时调用 STT。
     */
    async execute(args, exec) {
      const config = getConfig();

      // 先校验参数与配置，再决定是否进行语音合成。
      const message = normalizeMessage(args?.message, config.maxTextChars);
      if (args?.recipient !== undefined && typeof args.recipient !== 'string') {
        // 显式传入非字符串 recipient 属于畸形参数，直接拒绝，不回退默认对象。
        throw new Error('recipient 必须是配置中的别名。');
      }
      // resolveTarget() 只按白名单别名查号码，原始电话号码/URI 会在此被拒绝。
      const target = resolveTarget(config, args?.recipient);
      if (config.recognizeSpeech) {
        // 识别开启时先确认 STT 服务可用，避免播报完成后才发现无法识别；
        // 关闭识别时完全不接触 STT 服务。
        getSpeechToText(ctx);
      }

      // 配置、密码与 SIP 栈预检放在 TTS 之前，避免白白消耗一次合成请求。
      // 同时检查未卸载、不忙、目标有效与密码可读；任何失败都不进入合成/拨号。
      await notifier.assertConfigured(args?.recipient);
      if (exec?.signal?.aborted) {
        // 预检期间收到取消信号时不再继续合成或拨打，避免产生无意义的外呼。
        throw new Error('通知已取消。');
      }

      // 播报：DSH 文本转语音 → SIP 播放（可选采集对方回复）。
      const source = await synthesizeAudioSource(ctx, config, message, exec?.signal);
      const result = await notifier.notify(target, source, exec?.signal, { kind: 'notify' });
      // replyPcm8k 是内部采集的回复音频，只供下面的识别步骤使用；
      // 解构剥离后其余通话概要才进入工具返回值，不把原始音频暴露给模型。
      const { replyPcm8k, ...call } = result;

      // 播报成功后的回复识别是「尽力而为」：识别失败仍保留已播报的成功结果。
      let transcript = '';
      let recognitionError;
      if (config.recognizeSpeech && replyPcm8k?.length && result.speechDetected) {
        // 仅在启用识别、确有回复音频且检测到语音时调用 STT；
        // 识别异常只记录错误，不能让已完成的播报被误报为失败。
        try {
          transcript = await transcribeReply(ctx, replyPcm8k, exec?.signal);
        } catch (error) {
          // 捕获文本仅写入 recognitionError；不保存音频、不改写 transcript。
          recognitionError = errorText(error);
        }
      }

      // 识别失败时 transcript 保持空串、recognitionError 存在；
      // recognized 只反映是否真的得到转写，调用方不应把失败当作“未拨打”。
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
