// 电话对话场景的编排层（DialogueService）。
//
// 职责：校验业务参数与开关，把收件人解析为已登记别名，准备口播稿（确认问题、完成结果与
// 审批原因过长或为英文时先调 LLM 概述/翻译），在合成前预检 LLM/STT/SIP 配置与密码，合成首轮（以及可选的澄清）
// 音频，驱动 SipNotifier 在同一通 SIP 对话里完成最多 decisionMaxTurns 轮「播放→收音」，
// 把每轮转写交给 LLM 分类器并整理公共结果。
// 输入：`ctx`、每次操作重新读取的 `getConfig()`、`notifier`、日志函数，以及各公开方法的
// 工具参数、`agent`/`signal` 或审批 `request`；输出：确认与完成通知的结构化结果对象，或
// 审批电话桥消费的 `allowed-once`/`rejected`/`unavailable` 字符串。
// 边界：不直接操作 SIP 协议，不实现或替代审查模型，不读写 DSH 审批策略，不持久化状态；
// 主动工具的开关/参数/模板校验失败在合成与拨号前抛出，审批电话的同类准备失败则 fail-closed
// 返回 `unavailable`。关键不变量：只有分类器返回明确选项且达到阈值才是 `confirmed`；识别
// 失败、静音与 `unclear` 可在剩余轮次内用同一通电话追问，而模型/流/解析等技术错误立即结束
// （主动确认返回 error，审批电话映射为 unavailable），绝不降级成 unclear 继续追问；审批结果
// 只有明确 `allow` 才映射为 `allowed-once`（仅本次），`deny` 映射为 `rejected`，其余不明确、
// 失败、忙线、配置错误或未知结果一律 fail-closed 为 `unavailable`；确认电话的失败结果固定
// `decision:null`。

import { resolveTarget } from '../../core/config/config.js';
import { errorText } from '../../core/errors/error-text.js';
import {
  getSpeechToText,
  synthesizeAudioSource,
  transcribeReply,
} from '../../speech/providers/dsh-speech.js';
import {
  assertProviderAvailable,
  classifyChoice,
  getLlmService,
  resolveDecisionRoute,
} from './classifier.js';
import {
  normalizeDecisionOptions,
  normalizeQuestion,
  normalizeResultText,
} from './inputs.js';
import {
  APPROVAL_OPTIONS,
  approvalSummaryPlan,
  buildApprovalSpeech,
  buildCompletionSpeech,
  buildDecisionSpeech,
  completionSpeechPlan,
  decisionSpeechPlan,
} from './templates.js';
import { summarizeApprovalReason } from './approval-summary.js';
import {
  summarizeCompletionResult,
  summarizeDecisionQuestion,
} from './content-summary.js';

export class DialogueService {
  /**
   * 创建对话服务实例。
   *
   * 只保存依赖，不读取配置或发起呼叫；配置通过 `getConfig()` 在每次操作时重新获取，以
   * 支持根级 volatile 配置在下次操作生效。`log` 只用于记录审批电话准备/失败原因，不记录
   * 凭据或转写。
   *
   * @param {{ ctx: object, getConfig: () => object, notifier: object, log?: (message: string) => void }} deps 服务依赖。
   */
  constructor({ ctx, getConfig, notifier, log = () => {} }) {
    this._ctx = ctx;
    this._getConfig = getConfig;
    this._notifier = notifier;
    this._log = log;
  }

  // ── 内部结果整理 ──────────────────────────────────────────────
  /**
   * 提取对外结果需要的通话概要字段。
   *
   * 未接通（`call` 为空）时返回空对象，结果展开后不会出现 callId 等字段。只挑选白名单
   * 字段，避免把内部对象或不需要的媒体细节泄漏到工具输出。
   *
   * @param {object|null|undefined} call SipNotifier 返回的通话结果。
   * @returns {object} 通话概要子集；无通话结果时为空对象。
   */
  _callSummary(call) {
    if (!call) {
      return {};
    }
    return {
      callId: call.callId,
      answeredAt: call.answeredAt,
      audioCodec: call.audioCodec,
      audioCodecId: call.audioCodecId,
      audioMs: call.audioMs,
      rtpPacketsSent: call.rtpPacketsSent,
    };
  }

  /**
   * 复制每轮记录为对外公开的 `turns` 数组。
   *
   * 逐项浅拷贝，避免调用方或渲染层修改内部 `state.rounds` 的记录。
   *
   * @param {{ rounds: object[] }} state 单次调用状态。
   * @returns {object[]} 每轮概要的新数组。
   */
  _publicTurns(state) {
    return state.rounds.map((round) => ({ ...round }));
  }

  /**
   * 把内部失败状态整理成公开的错误结果。
   *
   * 固定 `ok:false`、`status:'error'`、`decision:null`，保证任何失败都不会被误读为同意；
   * 保留最后转写、轮次概要、最近一次识别错误与 `errorText()` 处理后的错误说明（不直接
   * 暴露 Error 对象或堆栈）。
   *
   * @param {object} base recipient/question/options 等公共字段。
   * @param {{ lastTranscript: string, rounds: object[], lastRecognitionError: string|null, failure: unknown }} state 单次调用状态。
   * @returns {object} 对外错误结果。
   */
  _failureResult(base, state) {
    return {
      ok: false,
      status: 'error',
      ...base,
      decision: null,
      transcript: state.lastTranscript,
      turns: this._publicTurns(state),
      ...(state.lastRecognitionError ? { recognitionError: state.lastRecognitionError } : {}),
      error: errorText(state.failure),
    };
  }

  // ── 多轮电话确认核心流程 ──────────────────────────────────────
  /**
   * 执行一通带选项电话的预检、语音合成与多轮归类流程。
   *
   * 参数与口播稿校验已由公开入口完成。这里先在未合成前预检 LLM 服务、判定 route、
   * provider、STT、SIP 配置与密码；再合成首轮稿，`maxTurns > 1` 时一并预合成澄清稿；
   * 最后只调用一次 `converse()`，在同一通 SIP 对话里最多进行 `maxTurns` 轮「播放→收音」，
   * 由 `onReply` 决定是否返回 `nextSource` 继续追问。预检、合成、通话或回调中的异常都
   * 写入 `state.failure` 并在此吞掉，由调用方转成 error/unavailable，不会向外抛出。
   *
   * @param {{ config: object, target: object, agent?: object, question: string, options: object[], prompts: { prompt: string, retryPrompt: string }, signal?: AbortSignal, kind: string }} params 已校验的调用参数。
   * @returns {Promise<{ rounds: object[], transcripts: string[], final: object|null, failure: unknown, lastTranscript: string, lastRecognitionError: string|null, call: object|null }>} 单次调用状态。
   */
  async _runChoice({ config, target, agent, question, options, prompts, signal, kind }) {
    const state = {
      rounds: [],
      transcripts: [],
      final: null,
      failure: null,
      lastTranscript: '',
      lastRecognitionError: null,
      call: null,
    };
    const maxTurns = config.decisionMaxTurns;
    let openingSource;
    let retrySource = null;

    /**
     * 处理一轮「播放→收音」结束后的回调，决定是否在同一通 SIP 对话里继续追问。
     *
     * 先登记公开轮次。未检测到语音/没有录音、识别失败或分类为 unclear 时，只要还有轮次就
     * 返回澄清音源 `nextSource` 继续下一轮，否则返回 null 结束；请求取消时记录 failure 并
     * 立即结束，不追问。分类器抛出的技术错误会记录 `classificationError` 与 `state.failure`
     * 并立即结束，绝不伪装成 unclear 继续追问。命中明确选项时写入 `state.final` 后结束通话。
     *
     * @param {{ index: number, audioMs: number, replyAudioMs: number, speechDetected: boolean, listenEndedReason: string, replyPcm8k?: Uint8Array }} round SipNotifier 提供的本轮结果。
     * @returns {Promise<{ nextSource: object }|null>} 继续下一轮所需的音源，或 null 表示结束。
     */
    const onReply = async (round) => {
      // 每一轮的公开记录：先占位，随后在识别/分类完成后补充字段。
      const record = {
        index: round.index,
        audioMs: round.audioMs,
        replyAudioMs: round.replyAudioMs,
        speechDetected: round.speechDetected,
        listenEndedReason: round.listenEndedReason,
        transcript: '',
        decisionId: null,
        confidence: null,
      };

      // 外部取消优先于识别与分类：记为失败并立即结束，不继续追问，也不当成 unclear。
      if (signal?.aborted) {
        state.failure = new Error('电话确认已取消。');
        state.rounds.push(record);
        return null;
      }
      // 静音或没有录音数据不是技术错误：有剩余轮次时播放澄清稿，否则自然结束为 unclear。
      if (!round.speechDetected || !round.replyPcm8k?.length) {
        state.rounds.push(record);
        return round.index < maxTurns
          ? { nextSource: { ...retrySource } }
          : null;
      }

      let transcript;
      try {
        transcript = await transcribeReply(this._ctx, round.replyPcm8k, signal);
      } catch (error) {
        // 识别失败只记录 recognitionError，仍按不明确的轮次策略追问（受 maxTurns 限制）。
        record.recognitionError = errorText(error);
        state.lastRecognitionError = record.recognitionError;
        state.rounds.push(record);
        return round.index < maxTurns
          ? { nextSource: { ...retrySource } }
          : null;
      }

      record.transcript = transcript;
      state.lastTranscript = transcript;
      state.transcripts.push(transcript);

      let classified;
      try {
        classified = await classifyChoice({
          ctx: this._ctx,
          agent,
          config,
          question,
          options,
          transcripts: state.transcripts,
          signal,
        });
      } catch (error) {
        // 模型、流或解析等技术错误直接作为 failure 结束，不能降级成 unclear 再追问。
        record.classificationError = errorText(error);
        state.failure = error;
        state.rounds.push(record);
        return null;
      }

      record.decisionId = classified.decisionId;
      record.confidence = classified.confidence;
      state.rounds.push(record);
      // 分类器已按选项白名单校验；明确选项即为最终决定，结束通话且不再追问。
      if (classified.decisionId !== 'unclear') {
        const option = options.find((item) => item.id === classified.decisionId);
        state.final = {
          id: option.id,
          label: option.label,
          confidence: classified.confidence,
        };
        return null;
      }
      // 本轮仍不明确：还有轮次则复用同一通电话的澄清音源，否则自然结束为 unclear。
      return round.index < maxTurns
        ? { nextSource: { ...retrySource } }
        : null;
    };

    try {
      // 预检：LLM、STT 和 SIP 配置都通过后才进行语音合成，避免白花 TTS。
      const llm = getLlmService(this._ctx);
      const route = resolveDecisionRoute(this._ctx, agent, config);
      assertProviderAvailable(llm, route);
      getSpeechToText(this._ctx);
      await this._notifier.assertConfigured(target.alias);

      // 首轮问句；只有允许多轮时才预先合成澄清问句，避免第二轮在通话中重新等待 TTS。
      openingSource = await synthesizeAudioSource(this._ctx, config, prompts.prompt, signal);
      if (maxTurns > 1) {
        retrySource = await synthesizeAudioSource(this._ctx, config, prompts.retryPrompt, signal);
      }
      state.call = await this._notifier.converse(target, openingSource, signal, {
        maxRounds: maxTurns,
        onReply,
        kind,
      });
    } catch (error) {
      // 预检、合成或通话错误统一记录为 failure，由公开入口映射为 error/unavailable，不重拨。
      state.failure = error;
    }
    return state;
  }

  // ── 公开业务入口：带选项的电话确认 ────────────────────────────
  /**
   * 执行带选项的电话确认（`sip_ask_decision` 的业务入口）。
   *
   * 每次调用重新读取配置；未启用时直接抛错，不合成、不拨号。参数、选项、收件人与口播稿
   * 在进入通话前校验/构造，失败会抛出；预检、合成、通话、识别或分类阶段失败则返回
   * `ok:false`、`status:'error'`、`decision:null` 的结果。正常结束时只有取得明确选项才返回
   * `status:'confirmed'`，否则返回 `status:'unclear'`（不是同意）。通过校验后会实际合成并
   * 拨打一通电话。
   *
   * @param {{ recipient?: string, question: string, options?: object[], agent?: object, signal?: AbortSignal }} params 工具参数与执行上下文。
   * @returns {Promise<object>} 含 recipient/question/options、decision、transcript、turns 与通话概要的结果。
   * @throws {Error} 开关关闭、参数/选项非法、收件人别名未登记或口播稿构造失败。
   */
  async askDecision({ recipient, question, options, agent, signal }) {
    const config = this._getConfig();
    if (!config.decisionEnabled) {
      throw new Error('电话确认功能未启用，请先在插件配置中开启 decisionEnabled。');
    }
    const normalizedQuestion = normalizeQuestion(question);
    const normalizedOptions = normalizeDecisionOptions(options);
    const target = resolveTarget(config, recipient);
    // 问题过长或为英文时先让模型概述/翻译成短中文；失败则沿用原文，让原有的超长校验报错。
    let spokenQuestion = normalizedQuestion;
    const plan = decisionSpeechPlan(config, normalizedQuestion, normalizedOptions);
    if (plan.needsSummary) {
      try {
        spokenQuestion = await summarizeDecisionQuestion({
          ctx: this._ctx,
          agent,
          config,
          question: normalizedQuestion,
          options: normalizedOptions,
          maxChars: plan.maxQuestionChars,
          signal,
        });
      } catch (error) {
        this._log(`确认问题概述失败，沿用原文：${errorText(error)}`);
      }
    }
    const prompts = buildDecisionSpeech(config, spokenQuestion, normalizedOptions);
    const base = {
      recipient: target.alias,
      question: normalizedQuestion,
      // 对外只暴露选项的 id 与 label；description 只给分类器，不进入结果或口播。
      options: normalizedOptions.map(({ id, label }) => ({ id, label })),
    };

    const state = await this._runChoice({
      config,
      target,
      agent,
      question: spokenQuestion,
      options: normalizedOptions,
      prompts,
      signal,
      kind: 'decision',
    });
    if (state.failure) {
      return this._failureResult(base, state);
    }
    return {
      ok: true,
      // 没有明确 final（两轮不明确、静音或识别失败）一律为 unclear；失败路径已在上方返回。
      status: state.final ? 'confirmed' : 'unclear',
      ...base,
      decision: state.final,
      transcript: state.lastTranscript,
      turns: this._publicTurns(state),
      ...(state.lastRecognitionError ? { recognitionError: state.lastRecognitionError } : {}),
      ...this._callSummary(state.call),
    };
  }

  // ── 公开业务入口：权限审批电话确认 ────────────────────────────
  /**
   * 把一条 DSH `approval/request` 映射成一次性的电话审批结果。
   *
   * 只由审批电话桥在宽限期结束后调用。配置读取、收件人解析或审批文案准备失败时记录日志
   * 并 fail-closed 返回 `unavailable`，不抛错也不拨号；原因过长或为英文时先调 LLM 概述/
   * 翻译成短中文，概述失败则回退原文裁剪，不影响拨号与判定。通话阶段复用 `_runChoice`。分类结果
   * 只有明确 `allow` 映射为 `allowed-once`（仅本次），`deny` 映射为 `rejected`；不明确、识别/
   * 模型/通信失败、配置错误或未知结果一律 `unavailable`（不放行，也不冒充 rejected/
   * cancelled）。本方法不读取或改写 Auto review 的判定，也不产生持久授权。
   *
   * @param {object|undefined} request DSH 审批请求（可含 toolName、displayReason、reason、agent）。
   * @param {AbortSignal} [signal] 审批请求的取消信号。
   * @returns {Promise<'allowed-once'|'rejected'|'unavailable'>} 审批桥可消费的结果。
   */
  async askApproval(request, signal) {
    let config;
    let target;
    let prompts;
    try {
      config = this._getConfig();
      target = resolveTarget(config, config.approvalRecipient);
      // 审批内容过长或以英文为主时，先让模型概述/翻译成能装进口播上限的中文；
      // 概述失败只回退原文裁剪，绝不因此把电话判定变成授权或拒绝。
      const plan = approvalSummaryPlan(config, request);
      let speechRequest = request;
      if (plan.needsSummary) {
        try {
          const summary = await summarizeApprovalReason({
            ctx: this._ctx,
            agent: request?.agent,
            config,
            toolName: plan.toolName,
            reason: plan.reason,
            maxChars: plan.maxReasonChars,
            signal,
          });
          speechRequest = { ...request, displayReason: undefined, reason: summary };
        } catch (error) {
          this._log(`审批内容概述失败，改用原文裁剪：${errorText(error)}`);
        }
      }
      if (signal?.aborted) {
        return 'unavailable';
      }
      prompts = buildApprovalSpeech(config, speechRequest);
    } catch (error) {
      this._log(`审批电话无法准备：${errorText(error)}`);
      return 'unavailable';
    }

    const state = await this._runChoice({
      config,
      target,
      agent: request?.agent,
      question: prompts.question,
      options: APPROVAL_OPTIONS,
      prompts,
      signal,
      kind: 'approval',
    });
    if (state.failure || !state.final) {
      if (state.failure) {
        this._log(`审批电话未完成：${errorText(state.failure)}`);
      }
      return 'unavailable';
    }
    // final.id 来自 APPROVAL_OPTIONS 且已通过分类器白名单：非 allow 即明确 deny；
    // 不明确或失败已在上方 fail-closed 返回 unavailable。
    return state.final.id === 'allow' ? 'allowed-once' : 'rejected';
  }

  // ── 公开业务入口：任务完成通知 ────────────────────────────────
  /**
   * 执行一次单向任务完成通知（`sip_notify_completion` 的业务入口）。
   *
   * 每次调用重新读取配置；未启用时直接抛错。参数、收件人与口播稿在拨号前校验/构造，校验
   * 失败会抛出；`assertConfigured()`、TTS 或 SIP 播放阶段失败则返回 `ok:false`、
   * `status:'error'` 的普通结果。成功返回 `status:'played'` 与最终播报稿；`capture:false`
   * 确保不收音、不转写、不判定，也不会在失败时重拨或自动触发其它电话。
   *
   * @param {{ recipient?: string, result: string, agent?: object, signal?: AbortSignal }} params 收件人别名、真实结果摘要、执行上下文与取消信号。
   * @returns {Promise<object>} 成功/失败结果及 recipient、result、message 或 error；成功时附通话概要。
   * @throws {Error} 开关关闭、参数非法、收件人别名未登记或口播稿构造失败。
   */
  async notifyCompletion({ recipient, result, agent, signal }) {
    const config = this._getConfig();
    if (!config.completionNotifyEnabled) {
      throw new Error('任务完成通知未启用，请先在插件配置中开启 completionNotifyEnabled。');
    }
    const resultText = normalizeResultText(result);
    const target = resolveTarget(config, recipient);
    // 结果摘要过长或为英文时先让模型概述/翻译；失败则沿用原文，由原有超长校验决定是否报错。
    let spokenResult = resultText;
    const plan = completionSpeechPlan(config, target.alias, resultText);
    if (plan.needsSummary) {
      try {
        spokenResult = await summarizeCompletionResult({
          ctx: this._ctx,
          agent,
          config,
          result: resultText,
          maxChars: plan.maxResultChars,
          signal,
        });
      } catch (error) {
        this._log(`任务结果概述失败，沿用原文：${errorText(error)}`);
      }
    }
    const message = buildCompletionSpeech(config, target.alias, spokenResult);
    const base = { recipient: target.alias, result: resultText, message };
    try {
      await this._notifier.assertConfigured(target.alias);
      const source = await synthesizeAudioSource(this._ctx, config, message, signal);
      const call = await this._notifier.notify(target, source, signal, {
        capture: false,
        kind: 'completion',
      });
      return {
        ok: true,
        status: 'played',
        ...base,
        ...this._callSummary(call),
      };
    } catch (error) {
      // 配置预检、合成或拨号失败收敛为 ok:false，保留已校验的 recipient/result/message。
      return {
        ok: false,
        status: 'error',
        ...base,
        error: errorText(error),
      };
    }
  }
}
