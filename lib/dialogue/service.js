// 电话对话场景的编排层。
//
// 本模块负责「确认/审批/完成通知」三种业务的参数校验、语音合成、ASR/LLM
// 调用与结果整理；SIP 传输与多轮播放/采集由 SipNotifier.converse/notify 完成。

import { resolveTarget } from '../config.js';
import { errorText } from '../error-text.js';
import {
  getSpeechToText,
  synthesizeAudioSource,
  transcribeReply,
} from '../speech/dsh-speech.js';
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
  buildApprovalSpeech,
  buildCompletionSpeech,
  buildDecisionSpeech,
} from './templates.js';

export class DialogueService {
  constructor({ ctx, getConfig, notifier, log = () => {} }) {
    this._ctx = ctx;
    this._getConfig = getConfig;
    this._notifier = notifier;
    this._log = log;
  }

  // ── 内部结果整理 ──────────────────────────────────────────────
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

  _publicTurns(state) {
    return state.rounds.map((round) => ({ ...round }));
  }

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
   * 发起一通 SIP 电话，最多进行 decisionMaxTurns 轮「播放 → 收音」。
   * 参数校验与文案构造在外部完成；这里负责预检、首轮/澄清轮语音合成、
   * 每轮转写与 LLM 归类，以及最终公共结果所需的状态。
   */
  async _runChoice({ config, target, agent, question, options, prompts, signal }) {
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

      if (signal?.aborted) {
        state.failure = new Error('电话确认已取消。');
        state.rounds.push(record);
        return null;
      }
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
        record.classificationError = errorText(error);
        state.failure = error;
        state.rounds.push(record);
        return null;
      }

      record.decisionId = classified.decisionId;
      record.confidence = classified.confidence;
      state.rounds.push(record);
      if (classified.decisionId !== 'unclear') {
        const option = options.find((item) => item.id === classified.decisionId);
        state.final = {
          id: option.id,
          label: option.label,
          confidence: classified.confidence,
        };
        return null;
      }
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

      // 首轮问句；只有允许多轮时才预先合成澄清问句。
      openingSource = await synthesizeAudioSource(this._ctx, config, prompts.prompt, signal);
      if (maxTurns > 1) {
        retrySource = await synthesizeAudioSource(this._ctx, config, prompts.retryPrompt, signal);
      }
      state.call = await this._notifier.converse(target, openingSource, signal, {
        maxRounds: maxTurns,
        onReply,
      });
    } catch (error) {
      state.failure = error;
    }
    return state;
  }

  // ── 公开业务入口：带选项的电话确认 ────────────────────────────
  async askDecision({ recipient, question, options, agent, signal }) {
    const config = this._getConfig();
    if (!config.decisionEnabled) {
      throw new Error('电话确认功能未启用，请先在插件配置中开启 decisionEnabled。');
    }
    const normalizedQuestion = normalizeQuestion(question);
    const normalizedOptions = normalizeDecisionOptions(options);
    const prompts = buildDecisionSpeech(config, normalizedQuestion, normalizedOptions);
    const target = resolveTarget(config, recipient);
    const base = {
      recipient: target.alias,
      question: normalizedQuestion,
      options: normalizedOptions.map(({ id, label }) => ({ id, label })),
    };

    const state = await this._runChoice({
      config,
      target,
      agent,
      question: normalizedQuestion,
      options: normalizedOptions,
      prompts,
      signal,
    });
    if (state.failure) {
      return this._failureResult(base, state);
    }
    return {
      ok: true,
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
   * 把一条 DSH approval/request 映射成一次性的电话确认结果。
   * 只由审批电话桥在宽限期结束后调用；结果只有 allowed-once / rejected /
   * unavailable，绝不读取或改写 Auto review 自己的判定。
   */
  async askApproval(request, signal) {
    let config;
    let target;
    let prompts;
    try {
      config = this._getConfig();
      target = resolveTarget(config, config.approvalRecipient);
      prompts = buildApprovalSpeech(config, request);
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
    });
    if (state.failure || !state.final) {
      if (state.failure) {
        this._log(`审批电话未完成：${errorText(state.failure)}`);
      }
      return 'unavailable';
    }
    return state.final.id === 'allow' ? 'allowed-once' : 'rejected';
  }

  // ── 公开业务入口：任务完成通知 ────────────────────────────────
  async notifyCompletion({ recipient, result, signal }) {
    const config = this._getConfig();
    if (!config.completionNotifyEnabled) {
      throw new Error('任务完成通知未启用，请先在插件配置中开启 completionNotifyEnabled。');
    }
    const resultText = normalizeResultText(result);
    const target = resolveTarget(config, recipient);
    const message = buildCompletionSpeech(config, target.alias, resultText);
    const base = { recipient: target.alias, result: resultText, message };
    try {
      await this._notifier.assertConfigured(target.alias);
      const source = await synthesizeAudioSource(this._ctx, config, message, signal);
      const call = await this._notifier.notify(target, source, signal, { capture: false });
      return {
        ok: true,
        status: 'played',
        ...base,
        ...this._callSummary(call),
      };
    } catch (error) {
      return {
        ok: false,
        status: 'error',
        ...base,
        error: errorText(error),
      };
    }
  }
}
