// AI 模式编排：客户 AI 接待（多轮简概对话、客户会话/记忆、概要）与机主电话任务会话。
//
// 关键边界：
// - 客户来电只做 LLM 文本对话，没有工具；不同客户线程按 peer 隔离，记忆按预算注入。
// - 机主任务仅在来电人命中 aiOwnerPeers 时进入，通过 OwnerAgentSession 复用 DSH agent；
//   当前只做查询/读取类（提示词约束），不绕过 DSH 权限、审批、沙箱。
// - 通话中接管：先中止 AI 循环，播报接管提示，再把媒体切给浏览器实时音频；接管失败不抛出
//   到通话外，由上层清理线路。

import { errorText } from '../../core/errors/error-text.js';
import {
  conditionTelephonyAudio,
  pcm16To8k,
} from '../../telephony/media/audio.js';
import { captureReply } from '../../telephony/media/reply-capture.js';
import {
  synthesizeAudioSource,
  transcribeReply,
} from '../../speech/providers/dsh-speech.js';
import { SpeechAudioCache } from '../../speech/providers/speech-cache.js';
import {
  getHoldMusicPcm8k,
  HOLD_MUSIC_SLICE_BYTES,
  HOLD_MUSIC_SLICE_MS,
} from '../../telephony/media/hold-audio.js';
import {
  buildCustomerSystemPrompt,
  chatComplete,
  parseReply,
  parseSummary,
  resolveChatRoute,
  speakable,
  textMessage,
  turnsToMessages,
} from './chat.js';
import {
  buildCustomerMemoryBlock,
  canUndoOrganizedMemory,
  CustomerMemoryService,
  describeCustomerMemory,
} from '../memory/customer-memory.js';
import { AI_DEFAULTS } from './defaults.js';
import { isTransferTargetAllowed } from '../../telephony/phone/transfer-target.js';
import { isLikelyIncompleteUtterance, mergeTranscripts } from './endpointing.js';
import {
  buildAiCallNote,
  buildAiSessionTitle,
  ensureAiWorkspace,
  findSessionWorkspace,
  publishAiConversation,
  sessionExists,
  workspaceAccountsSession,
} from './ai-workspace.js';
import { isHangupIntent } from './hangup-intent.js';
import { OwnerAgentSession } from './owner-agent.js';
import { AiSmsService } from './sms.js';
import {
  isOwnerPeer,
  matchesAnswerScope,
  shouldAutoAnswer,
  shouldDelayedAutoAnswer,
} from '../policy/policy.js';
import {
  ensureThread,
  findCall,
  refreshThreadUnread,
  unreadCount,
} from './session-store.js';

const SUMMARY_PROMPT = [
  '你是电话接待记录员。只依据本通电话转写生成一个 JSON 对象，不要 Markdown，不要额外文字。',
  '格式：{"need":true,"callerName":"","organization":"","request":"","details":[],"urgency":"low|normal|high","callback":"","commitments":[]}',
  '规则：对方提出任何请求、问题、留言或希望回电，need=true；明确无需求（打错、寒暄后没事）才 need=false。',
  '含糊、无法判断时一律 need=true；没有依据的字段用空字符串、空数组或 null，不要猜测或编造。',
  'commitments 只记录 AI 在本通电话中实际说过要代为转告或承诺的内容；drop 掉寒暄。',
].join('\n');

const CLOSING_LINE = '好的，我已记录，会转告机主，谢谢来电，再见。';
const GOODBYE_LINE = '好的，再见。';

/** 等待一段可被通话挂断/接管立即取消的延迟。 */
function waitForAbortableDelay(signal, ms) {
  if (!(ms > 0) || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener?.('abort', done, { once: true });
  });
}
const SILENCE_PROMPT = '您还在吗？请讲。';
const RETRY_PROMPT = '抱歉，我没听清，请您再说一遍。';
const FAILURE_LINE = '抱歉，我这边暂时有点问题，已经记录您的来电，稍后会有同事联系您，再见。';
const OWNER_PROGRESS_LINE = '好的，正在为您查询，请稍等。';
// 短任务不插入等待语，避免把本来就很快的回复拖长；超过该时长仍未完成才开始播放等待反馈。
const OWNER_PROGRESS_DELAY_MS = 800;

const OWNER_SHORTEN_PROMPT = [
  '把下面这段助手回答压缩成适合电话口播的 1–3 句自然中文口语，保留关键信息、数字和文件名。',
  '不要 Markdown、列表、代码块或链接；只输出要说的内容。',
].join('\n');

function isoNow() {
  return new Date().toISOString();
}

function truncate(text, max) {
  const chars = Array.from(String(text ?? ''));
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('');
}

function sanitizeFailure(input, fallbackStage = 'unexpected', fallbackMessage = '') {
  const source = input && typeof input === 'object' ? input : {};
  const failure = {
    stage: truncate(String(source.stage || fallbackStage || 'unexpected'), 40) || 'unexpected',
    message: truncate(String(source.message || fallbackMessage || '未知错误'), 500),
    at: typeof source.at === 'string' && source.at ? source.at : isoNow(),
  };
  const elapsedMs = Number(source.elapsedMs);
  if (Number.isFinite(elapsedMs) && elapsedMs >= 0) failure.elapsedMs = Math.round(elapsedMs);
  const timeoutMs = Number(source.timeoutMs);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) failure.timeoutMs = Math.round(timeoutMs);
  const context = Array.isArray(source.context)
    ? source.context
      .map((item) => truncate(String(item ?? '').trim(), 240))
      .filter(Boolean)
      .slice(0, 8)
    : [];
  if (context.length > 0) failure.context = context;
  return failure;
}

function speechCacheKey(config, text, selectedTts) {
  return JSON.stringify({
    provider: config.ttsProvider || 'dsh',
    selected: selectedTts || '',
    text: String(text ?? ''),
    model: config.xiaomiTtsModel || '',
    voice: config.xiaomiTtsVoice || '',
    instruction: config.xiaomiTtsInstruction || '',
    voiceDesign: config.xiaomiTtsVoiceDesign || '',
    sampleFile: config.xiaomiTtsVoiceSampleFile || '',
  });
}

export class AiReceptionService {
  constructor({
    ctx,
    getConfig,
    notifier,
    store,
    contactFor = null,
    phoneBlockedFor = null,
    sendSms = null,
    isAiSmsEnabled = null,
    log = () => {},
  }) {
    this._ctx = ctx;
    this._getConfig = getConfig;
    this._notifier = notifier;
    this._store = store;
    this._contactFor = typeof contactFor === 'function' ? contactFor : () => null;
    // 按号码的「AI 电话」关闭覆盖（联系人页开关），仅 all/contacts 范围生效。
    this._phoneBlockedFor = typeof phoneBlockedFor === 'function' ? phoneBlockedFor : null;
    this._log = log;
    // 客户记忆的预算、提示词注入与整理 action 独立成子服务，避免接待编排继续膨胀。
    this._memory = new CustomerMemoryService({ ctx, getConfig, store, log });
    // AI 短信与电话接待共用同一会话/记忆存储；未装配发送能力时（旧调用方）安全降级为不处理。
    this._sms = new AiSmsService({
      ctx,
      getConfig,
      store,
      contactFor: this._contactFor,
      isAiSmsEnabled,
      sendSms,
      log,
    });
    // 固定问候语/等待语的 PCM 缓存在 Host 内存中，不落盘也不跨进程持久化。
    this._speechCache = new SpeechAudioCache();
    this._runs = new Map();
    // 工作区写入共用一条串行链：启动回填与新通话收尾同时发生时，避免为同一通电话重复建会话。
    this._workspaceChain = Promise.resolve();
    this._disposed = false;
    this._onLiveCall = (call) => {
      if (call?.state !== 'ended' || typeof call.callId !== 'string' || !call.callId) {
        return;
      }
      const run = this._runs.get(call.callId);
      if (run) {
        // 对端/本端真正挂断后，正在等待的 TTS、STT、LLM 或机主 agent 任务都不能
        // 继续占用线路与请求直到各自超时；takeover 另走自己的取消与接管收尾。
        if (!run.takeover) run.endedByCall = true;
        if (!run.controller.signal.aborted) {
          run.controller.abort(new Error('通话已结束。'));
        }
        this._runs.delete(call.callId);
      }
      void this._onLiveCallEnded(call);
    };
    notifier.on('live-call', this._onLiveCall);
  }

  _contactForPeer(peer) {
    try {
      return this._contactFor(String(peer || '')) || null;
    } catch {
      return null;
    }
  }

  _phoneBlocked(peer) {
    if (!this._phoneBlockedFor) return false;
    try {
      return this._phoneBlockedFor(String(peer || '')) === true;
    } catch {
      return false;
    }
  }

  /**
   * 接收 SIP 短信事件并交给 AI 短信编排；是否回复由号码的「AI 接管短信」开关决定。
   * @param {object} message SIP 短信事件。
   * @returns {Promise<void>} 本条处理完成。
   */
  onSms(message) {
    return this._sms.onSms(message);
  }

  // 以下判定委托给纯函数策略模块；方法保留作为既有调用方的稳定门面。
  isOwnerPeer(config, peer) {
    return isOwnerPeer(config, peer);
  }

  matchesAnswerScope(config, call) {
    return matchesAnswerScope(
      config,
      call,
      (peer) => this._contactForPeer(peer),
      (peer) => this._phoneBlocked(peer),
    );
  }

  shouldAutoAnswer(config, call) {
    return shouldAutoAnswer(
      config,
      call,
      (peer) => this._contactForPeer(peer),
      (peer) => this._phoneBlocked(peer),
    );
  }

  shouldDelayedAutoAnswer(config, call) {
    return shouldDelayedAutoAnswer(
      config,
      call,
      (peer) => this._contactForPeer(peer),
      (peer) => this._phoneBlocked(peer),
    );
  }

  /**
   * 开始一通 AI 接听（不等待整通结束）。
   * @param {{ callId: string, call: object }} params answerIncoming 后的公开通话快照。
   */
  startAiCall({ callId, call }) {
    if (this._disposed) return;
    if (this._runs.has(callId)) return;
    const controller = new AbortController();
    const run = {
      callId,
      controller,
      call,
      takeover: false,
      endedByCall: false,
      mode: 'customer',
      done: null,
      dialog: this._notifier.getLiveDialog(callId),
    };
    // 每通只挂一次 end 监听；否则每轮收音超时都会在 Dialog 上残留一个不再使用的监听。
    run.ended = run.dialog ? this._endedPromise(run.dialog) : null;
    this._runs.set(callId, run);
    const work = (async () => {
      let config;
      try {
        config = this._getConfig();
      } catch (error) {
        await this._unexpectedFailure(run, error);
        return;
      }
      run.mode = this.isOwnerPeer(config, call.peer) ? 'owner' : 'customer';
      try {
        if (run.mode === 'owner') await this._runOwner(run, config);
        else await this._runCustomer(run, config);
      } catch (error) {
        if (run.takeover) return;
        await this._unexpectedFailure(run, error);
      } finally {
        if (!run.takeover) this._runs.delete(callId);
      }
    })();
    run.done = work;
    work.catch(() => {});
  }

  _dialogActive(run) {
    return run.dialog?.state === 'active';
  }

  _speechCacheKey(config, text) {
    // DSH 的 TTS 提供方可能被用户在外部切换，把当前选中的提供方 id 带进 key，避免播旧音色。
    let selected = '';
    try {
      selected = String(this._ctx?.get?.('textToSpeech')?.snapshot?.()?.selected || '');
    } catch {
      selected = '';
    }
    return speechCacheKey(config, text, selected);
  }

  async _synthesizePcm8k(config, text, signal) {
    const source = await synthesizeAudioSource(this._ctx, config, text, signal);
    return conditionTelephonyAudio(pcm16To8k(source.rawPcm, source.sampleRate));
  }

  async _cachedPcm8k(config, text, signal) {
    const key = this._speechCacheKey(config, text);
    return await this._speechCache.get(key, () => this._synthesizePcm8k(config, text, signal));
  }

  _warmSpeech(config, text) {
    const key = this._speechCacheKey(config, text);
    // 后台预热失败只放弃缓存，不能影响通话；真正需要时会重新合成或退化为等待音。
    void this._speechCache.get(key, () => this._synthesizePcm8k(config, text, undefined)).catch(() => {});
  }

  async _playPcm(run, text, pcm8k, signal) {
    if (signal?.aborted || !this._dialogActive(run)) return;
    this._notifier.setLiveBroadcastText?.(run.callId, text);
    // 必须等当前句真正播完再返回：接管流程要先让 AI 停止说话，再播接管提示。
    // 走 SipNotifier 的绝对时钟节拍器，避免 vendored sendPcmPaced 的相对定时器把语音拉长。
    await this._notifier.sendLiveAudioPaced(run.callId, pcm8k);
  }

  async _playSpeech(run, text, signal, { cache = false } = {}) {
    // 先看信号和对话状态再合成：对端挂断后不能还发起一轮 TTS（尤其是收尾语）。
    if (signal?.aborted || !this._dialogActive(run)) return;
    const config = this._getConfig();
    const pcm8k = cache
      ? await this._cachedPcm8k(config, text, signal)
      : await this._synthesizePcm8k(config, text, signal);
    if (signal?.aborted || !this._dialogActive(run)) return;
    await this._playPcm(run, text, pcm8k, signal);
  }

  _waitForPending(pending, delayMs, signal) {
    if (pending.settled || signal?.aborted) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = (settled) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        resolve(settled);
      };
      const onAbort = () => finish(true);
      timer = setTimeout(() => finish(false), delayMs);
      if (signal) {
        if (signal.aborted) {
          finish(true);
          return;
        }
        signal.addEventListener?.('abort', onAbort, { once: true });
      }
      pending.done.then(() => finish(true));
    });
  }

  async _playHoldWhilePending(run, pending, signal) {
    const loop = getHoldMusicPcm8k();
    if (!loop?.length) return;
    let offset = 0;
    while (!pending.settled && !signal?.aborted && this._dialogActive(run)) {
      const end = Math.min(loop.length, offset + HOLD_MUSIC_SLICE_BYTES);
      const slice = loop.subarray(offset, end);
      offset = end >= loop.length ? 0 : end;
      const started = Date.now();
      let sent = 0;
      try {
        sent = await this._notifier.sendLiveAudioPaced(run.callId, slice);
      } catch (error) {
        this._log(`机主任务等待音发送失败：${errorText(error)}`);
        return;
      }
      if (!sent) return;
      const remainingMs = HOLD_MUSIC_SLICE_MS - (Date.now() - started);
      if (remainingMs > 0) {
        // 正常 SipNotifier 会按实时时长返回；伪实现/极快返回时也按音频时长等待，
        // 避免忙循环或切到结果语音时叠在等待音上。
        const settled = await this._waitForPending(pending, remainingMs, signal);
        if (settled) return;
      }
    }
  }

  async _playFeedbackWhilePending(run, config, pending, signal) {
    try {
      if (await this._waitForPending(pending, OWNER_PROGRESS_DELAY_MS, signal)) return;
      if (signal?.aborted || pending.settled || !this._dialogActive(run)) return;
      // 等待提示语可能首次合成较慢；与任务完成竞速，任务先完成就直接播结果，
      // 不让等待语合成拖慢本来已经结束的任务。
      const progressPromise = this._cachedPcm8k(config, OWNER_PROGRESS_LINE, signal)
        .catch((error) => {
          this._log(`机主任务等待提示语合成失败，改为播放等待音：${errorText(error)}`);
          return null;
        });
      let waitTimer;
      let progress;
      try {
        progress = await Promise.race([
          progressPromise,
          pending.done.then(() => null),
          // 等待提示语首次合成或 provider 卡住时不能继续让线路静音：短暂等待后直接播等待音。
          new Promise((resolve) => {
            waitTimer = setTimeout(() => resolve(null), 1000);
          }),
        ]);
      } finally {
        if (waitTimer) clearTimeout(waitTimer);
      }
      if (signal?.aborted || pending.settled || !this._dialogActive(run)) return;
      if (progress?.length) {
        this._notifier.setLiveBroadcastText?.(run.callId, OWNER_PROGRESS_LINE);
        try {
          await this._notifier.sendLiveAudioPaced(run.callId, progress);
        } catch (error) {
          this._log(`机主任务等待提示语发送失败：${errorText(error)}`);
        }
      }
      // 无论等待语是否成功，只要任务还没结束就继续播放轻量等待音，保持线路不静音。
      await this._playHoldWhilePending(run, pending, signal);
    } catch (error) {
      this._log(`机主任务等待反馈异常：${errorText(error)}`);
    }
  }

  _endedPromise(dialog) {
    return new Promise((resolve) => {
      if (dialog?.state === 'ended') resolve('ended');
      else dialog?.once?.('end', () => resolve('ended'));
    });
  }

  async _capture(run, config, signal, remainingMs, options = {}) {
    const dialog = run.dialog;
    const liveCall = this._notifier.getLiveCalls().find((item) => item.callId === run.callId);
    const hardSilenceMs = Number(config.aiHardSilenceMs) > 0
      ? Number(config.aiHardSilenceMs)
      : AI_DEFAULTS.aiHardSilenceMs;
    const softSilenceMs = Number(config.aiSoftSilenceMs) > 0
      ? Math.min(Number(config.aiSoftSilenceMs), hardSilenceMs)
      : AI_DEFAULTS.aiSoftSilenceMs;
    const minSpeechMs = Number(config.aiMinSpeechMs) > 0
      ? Number(config.aiMinSpeechMs)
      : AI_DEFAULTS.aiMinSpeechMs;
    const preRollMs = options.preRoll === false
      ? 0
      : Math.max(0, Number(config.aiPreRollMs ?? AI_DEFAULTS.aiPreRollMs));
    const preRollPcm = preRollMs > 0 && typeof this._notifier.getRecentAudio === 'function'
      ? this._notifier.getRecentAudio(run.callId, preRollMs)
      : undefined;
    const onSoftSilence = options.probe === false
      ? undefined
      : async (pcm) => {
        if (!config.recognizeSpeech || !pcm?.length) return { done: false };
        const text = await this._transcribe(config, pcm, signal);
        if (!text) return { done: false };
        return { done: !isLikelyIncompleteUtterance(text), text };
      };
    return await captureReply(dialog, {
      listenTimeoutMs: Math.max(1000, Math.min(config.listenTimeoutMs, remainingMs)),
      silenceTimeoutMs: hardSilenceMs,
      softSilenceMs,
      minSpeechMs,
      firstSpeechTimeoutMs: options.firstSpeechTimeoutMs,
    }, signal, run.ended || this._endedPromise(dialog), {
      payloadType: liveCall?.audioPayloadType ?? 0,
      preRollPcm,
      onSoftSilence,
    });
  }

  // 优先复用软静音探测已经拿到的转写，避免同一段音频重复调用 DSH STT。
  async _replyText(config, reply, signal) {
    if (typeof reply?.transcript === 'string' && reply.transcript) {
      return reply.transcript;
    }
    return await this._transcribe(config, reply?.pcm8k, signal);
  }

  // 短句保护：明显残句不直接进入 LLM/机主 Agent，而是在同一轮内再等一小段时间；
  // 用户续说后合并转写并再次判断，最多续说两次，避免无限等待。
  async _extendShortUtterance(run, config, signal, remainingMs, text) {
    let combined = text;
    const waitMs = Math.max(0, Number(config.aiShortUtteranceWaitMs ?? AI_DEFAULTS.aiShortUtteranceWaitMs));
    if (waitMs <= 0 || !isLikelyIncompleteUtterance(combined)) {
      return combined;
    }
    for (let attempt = 0; attempt < 2 && !signal?.aborted; attempt += 1) {
      if (!isLikelyIncompleteUtterance(combined)) break;
      const remaining = remainingMs();
      if (remaining < 1200) break;
      let extra;
      try {
        extra = await this._capture(run, config, signal, remaining, {
          preRoll: false,
          firstSpeechTimeoutMs: waitMs,
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        break;
      }
      if (signal?.aborted) break;
      if (!extra?.speechDetected || !extra.pcm8k?.length) break;
      let extraText = '';
      try {
        extraText = await this._replyText(config, extra, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        break;
      }
      if (!extraText) break;
      combined = mergeTranscripts(combined, extraText);
    }
    return combined;
  }

  async _transcribe(config, pcm, signal) {
    if (!config.recognizeSpeech || !pcm?.length) return '';
    try {
      return await transcribeReply(this._ctx, pcm, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      this._log(`AI 电话转写失败：${errorText(error)}`);
      return '';
    }
  }

  async _appendTurn(callId, turn) {
    try {
      await this._store.mutate((data) => {
        const found = findCall(data, callId);
        if (found) {
          found.call.turns.push(turn);
          if (turn.role === 'caller') {
            // 实时把 AI 阶段文字挂到 live 快照上，旧的实时通话转写展示仍可用。
            const callerText = found.call.turns.filter((item) => item.role === 'caller').map((item) => item.text).join(' ');
            this._notifier.setLiveTranscript(callId, callerText);
          }
        }
      });
    } catch (error) {
      this._log(`保存 AI 对话轮次失败：${errorText(error)}`);
    }
  }

  _memoryBlock(thread, callId) {
    return buildCustomerMemoryBlock(thread, callId);
  }

  async _runCustomer(run, config) {
    const { callId, call } = run;
    const peer = String(call.peer || 'unknown');
    const contact = this._contactForPeer(peer);
    const displayName = contact?.name || call.peerAlias || peer;
    const greeting = config.inboundGreeting || '您好，请讲。';
    const startedAt = isoNow();
    const initial = {
      id: callId,
      mode: 'customer',
      peer,
      direction: 'inbound',
      startedAt,
      answeredAt: call.answeredAt || startedAt,
      endedAt: null,
      durationMs: 0,
      status: 'talking',
      unread: false,
      takenOver: false,
      takenOverAt: null,
      greeting,
      turns: [{ role: 'system', text: 'AI 已接听，正在接待', at: startedAt }],
      summary: null,
      summaryError: '',
      note: '',
      handledAt: null,
      dshSessionId: '',
      failure: null,
    };
    try {
      await this._store.mutate((data) => {
        const thread = ensureThread(data, { key: peer, displayName, kind: 'customer' });
        if (contact) {
          if (!thread.profile.name && contact.name) thread.profile.name = contact.name;
          if (!thread.profile.organization && contact.organization) thread.profile.organization = contact.organization;
        }
        thread.calls.unshift(initial);
        refreshThreadUnread(thread);
      });
    } catch (error) {
      this._log(`创建客户会话失败：${errorText(error)}`);
    }

    let failedReason = '';
    let failure = null;
    const fail = (stage, error, prefix = '') => {
      failure = sanitizeFailure(error?.failure, stage, errorText(error));
      failedReason = `${prefix}${failure.message}`;
    };
    let completed = false;
    let transferred = false;
    const deadline = Date.now() + Math.max(10000, Number(config.aiMaxDurationMs) || AI_DEFAULTS.aiMaxDurationMs);
    try {
      const greetingDelayMs = Math.max(0, Number(config.aiGreetingDelayMs ?? 0));
      await waitForAbortableDelay(run.controller.signal, greetingDelayMs);
      if (!run.controller.signal.aborted) {
        await this._playSpeech(run, greeting, run.controller.signal, { cache: true });
        await this._appendTurn(callId, { role: 'ai', text: greeting, at: isoNow() });
      }
      let silenceCount = 0;
      let turnCount = 0;
      while (!run.controller.signal.aborted) {
        const remaining = deadline - Date.now();
        if (remaining < 1500 || turnCount >= config.aiMaxTurns) {
          await this._playSpeech(run, CLOSING_LINE, run.controller.signal).catch(() => {});
          completed = true;
          break;
        }
        let reply;
        try {
          reply = await this._capture(run, config, run.controller.signal, remaining);
        } catch (error) {
          if (run.controller.signal.aborted || /取消/.test(String(error?.message))) throw error;
          fail('capture', error, '收音失败：');
          break;
        }
        if (run.controller.signal.aborted) break;
        if (!reply.speechDetected || !reply.pcm8k?.length) {
          if (reply.reason === 'ended') break;
          silenceCount += 1;
          if (silenceCount >= 2) break;
          await this._playSpeech(run, SILENCE_PROMPT, run.controller.signal).catch(() => {});
          await this._appendTurn(callId, { role: 'ai', text: SILENCE_PROMPT, at: isoNow() });
          continue;
        }
        let text = await this._replyText(config, reply, run.controller.signal);
        if (run.controller.signal.aborted) break;
        if (text) {
          text = await this._extendShortUtterance(
            run,
            config,
            run.controller.signal,
            () => deadline - Date.now(),
            text,
          );
        }
        if (run.controller.signal.aborted) break;
        if (!text || isLikelyIncompleteUtterance(text)) {
          silenceCount += 1;
          if (silenceCount >= 2) break;
          await this._playSpeech(run, RETRY_PROMPT, run.controller.signal).catch(() => {});
          await this._appendTurn(callId, { role: 'ai', text: RETRY_PROMPT, at: isoNow() });
          continue;
        }
        silenceCount = 0;
        turnCount += 1;
        await this._appendTurn(callId, { role: 'caller', text, at: isoNow() });
        // 对方已明确道别/要求挂断时不再调用模型，直接收尾并主动发 BYE；
        // 不能只把“再见”当普通轮次继续收音，等对方自己挂机。
        if (isHangupIntent(text)) {
          await this._playSpeech(run, GOODBYE_LINE, run.controller.signal, { cache: true }).catch(() => {});
          await this._appendTurn(callId, { role: 'ai', text: GOODBYE_LINE, at: isoNow() });
          completed = true;
          break;
        }

        let snapshot = null;
        try {
          snapshot = this._store.snapshot();
        } catch {
          snapshot = null;
        }
        const thread = snapshot?.threads?.find((item) => item.key === peer) || null;
        const found = snapshot ? findCall(snapshot, callId) : null;
        const system = buildCustomerSystemPrompt(config, thread ? this._memoryBlock(thread, callId) : '');
        let parsed;
        try {
          const route = resolveChatRoute(this._ctx, config);
          const history = turnsToMessages(found?.call?.turns || [], route);
          const raw = await chatComplete({
            ctx: this._ctx,
            config,
            system,
            messages: history,
            signal: run.controller.signal,
            timeoutMs: 12000,
            temperature: 0.4,
          });
          if (run.controller.signal.aborted) break;
          parsed = parseReply(raw, config.aiReplyMaxChars);
        } catch (error) {
          if (run.controller.signal.aborted) break;
          fail('model', error, '模型回复失败：');
          break;
        }
        await this._appendTurn(callId, { role: 'ai', text: parsed.reply, at: isoNow() });
        try {
          await this._playSpeech(run, parsed.reply, run.controller.signal);
        } catch (error) {
          if (run.controller.signal.aborted) break;
          fail('tts', error, '语音合成失败：');
          break;
        }
        if (parsed.transfer) {
          const target = parsed.transfer;
          if (config.aiTransferEnabled !== false && isTransferTargetAllowed(config, target)) {
            await this._appendTurn(callId, {
              role: 'system',
              text: `客户要求转接分机 ${target}，正在转接`,
              at: isoNow(),
            });
            let outcome;
            try {
              await this._notifier.transferLiveCall(callId, target);
              outcome = await this._notifier.waitTransferOutcome(callId, 45000);
            } catch (error) {
              outcome = { state: 'failed', target, message: `转接失败：${errorText(error)}` };
            }
            if (outcome?.state === 'completed') {
              transferred = true;
              completed = true;
              break;
            }
            if (run.controller.signal.aborted || run.endedByCall) break;
            const failureText = outcome?.message || '转接未成功。';
            await this._appendTurn(callId, {
              role: 'system',
              text: `转接分机 ${target} 失败：${failureText}`,
              at: isoNow(),
            });
            const apology = `抱歉，转接分机 ${target} 没有成功，我可以帮您记录留言。`;
            await this._playSpeech(run, apology, run.controller.signal).catch(() => {});
            await this._appendTurn(callId, { role: 'ai', text: apology, at: isoNow() });
            continue;
          }
          await this._appendTurn(callId, {
            role: 'system',
            text: `客户要求转接分机 ${target}，但当前不允许转接该分机。`,
            at: isoNow(),
          });
          const refusal = '抱歉，暂时无法为您转接这个分机，我可以帮您记录留言。';
          await this._playSpeech(run, refusal, run.controller.signal).catch(() => {});
          await this._appendTurn(callId, { role: 'ai', text: refusal, at: isoNow() });
          continue;
        }
        if (parsed.end) {
          completed = true;
          break;
        }
        if (turnCount >= config.aiMaxTurns) {
          await this._playSpeech(run, CLOSING_LINE, run.controller.signal).catch(() => {});
          completed = true;
          break;
        }
      }
      if (run.controller.signal.aborted && !run.endedByCall) return;
      // 被对端挂断时不再合成失败语/结束语，直接保留已有轮次并进入通话记录收尾。
      if (!run.endedByCall && !transferred) {
        if (failedReason) {
          // 技术失败时尽量给出一句可理解的收尾；即使 TTS 也不可用，下面仍会挂断并记录失败。
          await this._playSpeech(run, FAILURE_LINE, run.controller.signal).catch(() => {});
        } else if (!completed) {
          await this._playSpeech(run, CLOSING_LINE, run.controller.signal).catch(() => {});
        }
      }
    } catch (error) {
      if (run.takeover || (run.controller.signal.aborted && !run.endedByCall)) return;
      if (!run.endedByCall) {
        failure = sanitizeFailure(error?.failure, 'unexpected', errorText(error));
        failedReason = failure.message;
        this._log(`AI 客户接待异常：${failedReason}`);
      }
    }
    if (run.takeover) return;
    if (!run.endedByCall && !transferred) {
      try {
        await this._notifier.hangupLiveCall(callId);
      } catch (error) {
        this._log(`AI 客户通话挂断失败：${errorText(error)}`);
      }
    }
    await this._finalizeCustomer(run, failedReason, failure);
  }

  async _summarize(call) {
    const transcript = (call.turns || [])
      .filter((turn) => turn.role === 'caller' || turn.role === 'ai')
      .map((turn) => `${turn.role === 'caller' ? '对方' : 'AI'}：${turn.text}`)
      .join('\n');
    if (!transcript.trim()) throw new Error('没有可用转写，无法生成概要。');
    const raw = await chatComplete({
      ctx: this._ctx,
      config: this._getConfig(),
      system: SUMMARY_PROMPT,
      messages: [textMessage('user', `通话转写：\n${transcript}`)],
      timeoutMs: 15000,
      temperature: 0,
    });
    return parseSummary(raw);
  }

  async _finalizeCustomer(run, failedReason = '', failure = null) {
    const { callId } = run;
    // 先读出 AI 阶段轮次用于生成概要（不把概要 LLM 调用放在 store.mutate 锁里）。
    await this._store.load();
    const foundBefore = findCall(this._store.snapshot(), callId);
    if (!foundBefore) return;
    let summary = null;
    let summaryError = '';
    const hasCaller = foundBefore.call.turns.some((turn) => turn.role === 'caller' && turn.text);
    if (!hasCaller) {
      summaryError = failedReason || '没有可用转写，未生成概要。';
    } else {
      try {
        summary = await this._summarize(foundBefore.call);
      } catch (error) {
        summaryError = `概要生成失败：${errorText(error)}`;
      }
    }
    let need = summary?.need === true;
    let status;
    if (summary) {
      status = need ? 'need' : (failedReason ? 'failed' : 'no-need');
    } else {
      status = 'failed';
      need = false;
    }
    const unread = status === 'need' || status === 'failed';
    try {
      await this._store.mutate((data) => {
        const found = findCall(data, callId);
        if (!found) return;
        const { thread, call } = found;
        if (call.takenOver) return;
        const endedAt = call.endedAt || isoNow();
        call.endedAt = endedAt;
        call.answeredAt = call.answeredAt || call.startedAt;
        call.durationMs = Math.max(0, (Date.parse(endedAt) || Date.now()) - (Date.parse(call.answeredAt) || Date.now()));
        call.status = status;
        call.unread = unread;
        call.summary = summary;
        call.summaryError = summary ? (failedReason ? `通话中出现技术问题：${failedReason}` : '') : summaryError || (failedReason ? `通话失败：${failedReason}` : '');
        call.failure = failedReason || !summary
          ? sanitizeFailure(failure, failedReason ? 'unexpected' : 'summary', failedReason || summaryError || '通话异常')
          : null;
        if (summaryError && !call.summaryError) call.summaryError = summaryError;
        if (summary) {
          if (summary.callerName && !thread.profile.name) thread.profile.name = summary.callerName;
          if (summary.organization && !thread.profile.organization) thread.profile.organization = summary.organization;
        }
        call.turns.push({
          role: 'system',
          text: status === 'need' ? '客户有需求，已生成待跟进概要' : status === 'failed' ? '通话异常，需要人工查看' : '通话结束',
          at: endedAt,
        });
        refreshThreadUnread(thread);
      });
    } catch (error) {
      this._log(`保存 AI 通话结果失败：${errorText(error)}`);
    }
    await this._publishCallWorkspaceSession(callId);
  }

  /**
   * 把 AI 通话（客户、机主、含接管与无客户语音的通话）同步为配置工作区里的 DSH 会话。
   * 串行执行，避免与启动回填并发时重复创建；失败只记日志，不影响通话记录与后续操作。
   * @param {string} callId AI 通话标识。
   */
  async _publishCallWorkspaceSession(callId) {
    if (typeof callId !== 'string' || !callId) return;
    await this._queueWorkspaceSync(async () => {
      let found;
      try {
        await this._store.load();
        found = findCall(this._store.snapshot(), callId);
      } catch (error) {
        this._log(`读取 AI 会话上下文失败，跳过写入工作区：${errorText(error)}`);
        return;
      }
      if (!found || found.call.status === 'talking') return;
      try {
        const config = this._getConfig();
        const workspace = await ensureAiWorkspace(this._ctx, config.aiWorkspaceDir);
        if (!workspace) {
          this._log('工作区服务暂不可用，稍后由启动回填补齐 AI 对话会话。');
          return;
        }
        await this._reconcileCallWorkspace(workspace, found.thread, found.call);
      } catch (error) {
        this._log(`写入 AI 对话工作区会话失败：${errorText(error)}`);
      }
    });
  }

  _queueWorkspaceSync(task) {
    const run = this._workspaceChain.then(task);
    this._workspaceChain = run.then(() => {}, () => {});
    return run;
  }

  _workspaceTitle(thread, call) {
    const peer = String(call.peer || thread.key || '').trim();
    const contact = this._contactForPeer(peer);
    const threadName = thread.profile?.name
      || (thread.displayName && thread.displayName !== peer ? thread.displayName : '');
    const ownerFallback = thread.kind === 'owner' || call.mode === 'owner' ? '机主' : '';
    const titleName = contact?.name
      || threadName
      || (call.peerAlias && call.peerAlias !== peer ? call.peerAlias : '')
      || ownerFallback;
    return buildAiSessionTitle(titleName, peer);
  }

  /**
   * 让一条通话记录出现在目标工作区：已有会话优先挂接，缺失或损坏时按轮次重建。
   * 已被其它工作区记账的会话不抢占，避免打乱用户手动整理的工作区。
   * @returns {Promise<'created'|'attached'|'skipped'>} 本次处理结果。
   */
  async _reconcileCallWorkspace(workspace, thread, call) {
    const registry = this._ctx?.get?.('workspaceRegistry');
    const existing = String(call.dshSessionId || '').trim();
    if (existing && workspaceAccountsSession(workspace, existing)) return 'skipped';
    if (existing && findSessionWorkspace(registry, existing)) return 'skipped';
    if (existing && await sessionExists(this._ctx, existing)) {
      try {
        await workspace.attachSession(existing);
        return 'attached';
      } catch (error) {
        this._log(`AI 通话会话已存在但加入工作区失败（${existing}）：${errorText(error)}`);
        return 'skipped';
      }
    }
    const sessionId = await publishAiConversation({
      ctx: this._ctx,
      config: this._getConfig(),
      title: this._workspaceTitle(thread, call),
      turns: call.turns || [],
      note: buildAiCallNote(call),
      noteAt: call.startedAt || '',
      log: (message) => this._log(message),
    });
    if (!sessionId) return 'skipped';
    await this._store.mutate((data) => {
      const current = findCall(data, call.id);
      if (current) current.call.dshSessionId = sessionId;
    }).catch((error) => this._log(`保存 AI 会话的工作区会话标识失败：${errorText(error)}`));
    return 'created';
  }

  /**
   * 启动回填：扫描本地全部 AI 通话，补齐从未写入工作区的会话，并挂接历史孤立会话。
   * 幂等、串行执行；DSH 服务尚未就绪时返回 retry=true 由调用方重试。
   * @returns {Promise<{ retry: boolean, created: number, attached: number, skipped: number, failed: number }>}
   */
  async syncWorkspaceSessions() {
    if (this._disposed) {
      return { retry: false, created: 0, attached: 0, skipped: 0, failed: 0 };
    }
    return await this._queueWorkspaceSync(async () => {
      const result = { retry: false, created: 0, attached: 0, skipped: 0, failed: 0 };
      if (this._disposed) return result;
      const registry = this._ctx?.get?.('workspaceRegistry');
      const sessionData = this._ctx?.get?.('sessionData');
      const agents = this._ctx?.get?.('agents');
      if (!registry || typeof registry.create !== 'function'
        || !sessionData || typeof sessionData.create !== 'function'
        || !agents || typeof agents.createFromData !== 'function') {
        result.retry = true;
        return result;
      }
      let workspace;
      try {
        workspace = await ensureAiWorkspace(this._ctx, this._getConfig().aiWorkspaceDir);
      } catch (error) {
        this._log(`准备 AI 对话工作区失败：${errorText(error)}`);
        result.failed += 1;
        return result;
      }
      if (!workspace) {
        result.retry = true;
        return result;
      }
      let snapshot;
      try {
        await this._store.load();
        snapshot = this._store.snapshot();
      } catch (error) {
        this._log(`读取 AI 会话上下文失败，跳过回填工作区：${errorText(error)}`);
        result.failed += 1;
        return result;
      }
      for (const thread of snapshot.threads || []) {
        for (const call of thread.calls || []) {
          if (this._disposed) return result;
          if (!call || call.status === 'talking') continue;
          try {
            const outcome = await this._reconcileCallWorkspace(workspace, thread, call);
            result[outcome] += 1;
          } catch (error) {
            result.failed += 1;
            this._log(`同步 AI 通话到工作区失败（${call.id || '未知通话'}）：${errorText(error)}`);
          }
        }
      }
      return result;
    });
  }

  async _runOwner(run, config) {
    const { callId, call } = run;
    const peer = String(call.peer || 'unknown');
    const greeting = config.inboundGreeting || '您好，请讲。';
    const threadKey = `owner:${peer}`;
    const contact = this._contactForPeer(peer);
    const startedAt = isoNow();
    let agent = null;
    let failedReason = '';
    let failure = null;
    const ownerMaxTurns = Math.max(1, Number(config.aiOwnerMaxTurns) || AI_DEFAULTS.aiOwnerMaxTurns);
    const ownerMaxDuration = Math.max(10000, Number(config.aiOwnerMaxDurationMs) || AI_DEFAULTS.aiOwnerMaxDurationMs);
    const initial = {
      id: callId,
      mode: 'owner',
      peer,
      direction: 'inbound',
      startedAt,
      answeredAt: call.answeredAt || startedAt,
      endedAt: null,
      durationMs: 0,
      status: 'talking',
      unread: false,
      takenOver: false,
      takenOverAt: null,
      greeting,
      turns: [{ role: 'system', text: '机主来电，已按号码识别进入机主任务会话（当前仅查询/读取类）', at: startedAt }],
      summary: null,
      summaryError: '',
      note: '',
      handledAt: null,
      dshSessionId: '',
      failure: null,
    };
    try {
      await this._store.mutate((data) => {
        const thread = ensureThread(data, {
          key: threadKey,
          displayName: contact?.name || call.peerAlias || `机主 · ${peer}`,
          kind: 'owner',
        });
        thread.profile.name = thread.profile.name || '机主';
        thread.calls.unshift(initial);
        refreshThreadUnread(thread);
      });
    } catch (error) {
      this._log(`创建机主任务记录失败：${errorText(error)}`);
    }
    try {
      const greetingDelayMs = Math.max(0, Number(config.aiGreetingDelayMs ?? 0));
      await waitForAbortableDelay(run.controller.signal, greetingDelayMs);
      if (!run.controller.signal.aborted) {
        await this._playSpeech(run, greeting, run.controller.signal, { cache: true });
        await this._appendTurn(callId, { role: 'ai', text: greeting, at: isoNow() });
      }
      // 对方说话/转写期间后台预热等待提示语，任务稍慢时能立刻开口而不是先等 TTS。
      this._warmSpeech(config, OWNER_PROGRESS_LINE);
      agent = new OwnerAgentSession({ ctx: this._ctx, store: this._store, log: this._log });
      const ownerTitleName = contact?.name || call.peerAlias || '机主';
      await agent.open(config, { title: buildAiSessionTitle(ownerTitleName, peer) });
      if (agent.sessionId) {
        await this._store.mutate((data) => {
          const found = findCall(data, callId);
          if (found) found.call.dshSessionId = agent.sessionId;
        }).catch(() => {});
      }
      const deadline = Date.now() + ownerMaxDuration;
      let turnCount = 0;
      let silenceCount = 0;
      while (!run.controller.signal.aborted && turnCount < ownerMaxTurns) {
        const remaining = deadline - Date.now();
        if (remaining < 2000) break;
        let reply;
        try {
          reply = await this._capture(run, config, run.controller.signal, remaining);
        } catch (error) {
          if (run.controller.signal.aborted) throw error;
          failure = sanitizeFailure(error?.failure, 'capture', errorText(error));
          failedReason = `收音失败：${failure.message}`;
          break;
        }
        if (run.controller.signal.aborted) break;
        if (!reply.speechDetected || !reply.pcm8k?.length) {
          if (reply.reason === 'ended') break;
          silenceCount += 1;
          if (silenceCount >= 2) break;
          await this._playSpeech(run, SILENCE_PROMPT, run.controller.signal).catch(() => {});
          continue;
        }
        let text = await this._replyText(config, reply, run.controller.signal);
        if (run.controller.signal.aborted) break;
        if (text) {
          text = await this._extendShortUtterance(
            run,
            config,
            run.controller.signal,
            () => deadline - Date.now(),
            text,
          );
        }
        if (run.controller.signal.aborted) break;
        if (!text || isLikelyIncompleteUtterance(text)) {
          silenceCount += 1;
          if (silenceCount >= 2) break;
          await this._playSpeech(run, RETRY_PROMPT, run.controller.signal).catch(() => {});
          continue;
        }
        silenceCount = 0;
        turnCount += 1;
        await this._appendTurn(callId, { role: 'caller', text, at: isoNow() });
        // 机主任务模式没有逐轮 JSON end 字段；显式道别/挂断由 Host 直接确认并结束，
        // 不再把“好的，再见”交给 agent 当作新任务，也不继续等待下一轮收音。
        if (isHangupIntent(text)) {
          await this._playSpeech(run, GOODBYE_LINE, run.controller.signal, { cache: true }).catch(() => {});
          await this._appendTurn(callId, { role: 'ai', text: GOODBYE_LINE, at: isoNow() });
          break;
        }
        try {
          // 单轮任务超时跟随本通剩余通话时间，不能用固定 90 秒掐断多步桌面查询；
          // 真正的总时长上限仍由 aiOwnerMaxDurationMs 控制。
          const askTimeoutMs = Math.max(2000, deadline - Date.now() - 1500);
          let settle;
          const done = new Promise((resolve) => { settle = resolve; });
          const pending = { settled: false, done };
          const work = (async () => {
            try {
              const raw = await agent.ask(text, run.controller.signal, { timeoutMs: askTimeoutMs });
              let spoken = speakable(raw, Math.max(100, Number(config.aiReplyMaxChars) * 2));
              if (Array.from(String(raw)).length > 160) {
                try {
                  const compressed = await chatComplete({
                    ctx: this._ctx,
                    config,
                    system: OWNER_SHORTEN_PROMPT,
                    messages: [textMessage('user', raw)],
                    signal: run.controller.signal,
                    timeoutMs: 10000,
                    temperature: 0.1,
                  });
                  const candidate = speakable(compressed, Math.max(100, Number(config.aiReplyMaxChars) * 2));
                  if (candidate) spoken = candidate;
                } catch {
                  // 论述压缩失败时沿用截断后的助手原文。
                }
              }
              if (run.controller.signal.aborted) throw new Error('机主任务已取消。');
              // 把最终回答也合成完再停等待音，避免任务完成后又出现一段无声的 TTS 合成空档。
              const pcm8k = await this._synthesizePcm8k(config, spoken, run.controller.signal);
              return { spoken, pcm8k };
            } finally {
              pending.settled = true;
              settle();
            }
          })();
          work.catch(() => {});
          await this._playFeedbackWhilePending(run, config, pending, run.controller.signal);
          const answer = await work;
          if (run.controller.signal.aborted) break;
          await this._appendTurn(callId, { role: 'ai', text: answer.spoken, at: isoNow() });
          await this._playPcm(run, answer.spoken, answer.pcm8k, run.controller.signal);
        } catch (error) {
          if (run.controller.signal.aborted) break;
          failure = sanitizeFailure(error?.failure, 'owner-task', errorText(error));
          failedReason = `机主任务处理失败：${failure.message}`;
          break;
        }
      }
      if (run.controller.signal.aborted && !run.endedByCall) return;
      if (!run.endedByCall) {
        if (failedReason) await this._playSpeech(run, FAILURE_LINE, run.controller.signal).catch(() => {});
        else if (turnCount === 0) await this._playSpeech(run, '没有听到您的请求，再见。', run.controller.signal).catch(() => {});
      }
    } catch (error) {
      if (run.takeover || (run.controller.signal.aborted && !run.endedByCall)) return;
      if (!run.endedByCall) {
        failure = sanitizeFailure(error?.failure, 'unexpected', errorText(error));
        failedReason = failure.message;
        this._log(`机主任务模式异常：${failedReason}`);
        await this._playSpeech(run, FAILURE_LINE, run.controller.signal).catch(() => {});
      }
    } finally {
      await agent?.close?.();
    }
    if (run.takeover) return;
    if (!run.endedByCall) {
      try {
        await this._notifier.hangupLiveCall(callId);
      } catch (error) {
        this._log(`机主任务通话挂断失败：${errorText(error)}`);
      }
    }
    await this._finalizeOwner(run, failedReason, agent?.sessionId || '', failure);
  }

  async _finalizeOwner(run, failedReason, sessionId, failure = null) {
    const { callId } = run;
    try {
      await this._store.mutate((data) => {
        const found = findCall(data, callId);
        if (!found) return;
        const { thread, call } = found;
        if (call.takenOver) return;
        const endedAt = call.endedAt || isoNow();
        call.endedAt = endedAt;
        call.durationMs = Math.max(0, (Date.parse(endedAt) || Date.now()) - (Date.parse(call.answeredAt || call.startedAt) || Date.now()));
        const callers = call.turns.filter((turn) => turn.role === 'caller' && turn.text);
        const ais = call.turns.filter((turn) => turn.role === 'ai' && turn.text);
        if (sessionId) call.dshSessionId = sessionId;
        call.summary = {
          need: false,
          callerName: '机主',
          organization: null,
          request: callers[0]?.text ? truncate(callers[0].text, 300) : '',
          details: ais.slice(-3).map((turn) => truncate(turn.text, 300)),
          urgency: null,
          callback: null,
          commitments: [],
        };
        const ok = !failedReason && callers.length > 0;
        call.status = ok ? 'done' : 'failed';
        call.unread = !ok;
        call.summaryError = ok ? '' : `机主任务异常：${failedReason || '没有取得有效请求'}`;
        call.failure = ok
          ? null
          : sanitizeFailure(
            failure,
            callers.length > 0 ? 'owner-task' : 'no-request',
            failedReason || '没有取得有效请求',
          );
        call.turns.push({ role: 'system', text: ok ? '机主任务结束' : '机主任务失败，需要人工查看', at: endedAt });
        refreshThreadUnread(thread);
      });
    } catch (error) {
      this._log(`保存机主任务结果失败：${errorText(error)}`);
    }
    // 机主任务正常在 open() 时已挂接工作区；这里再对齐一次，补齐未创建会话的失败通话。
    await this._publishCallWorkspaceSession(callId);
  }

  async _unexpectedFailure(run, error) {
    const message = errorText(error);
    this._log(`AI 通话异常：${message}`);
    try {
      await this._playSpeech(run, FAILURE_LINE, undefined).catch(() => {});
    } catch {
      // 兜底播报失败不阻断清理。
    }
    try {
      await this._notifier.hangupLiveCall(run.callId);
    } catch {
      // 挂断失败也继续写失败记录。
    }
    const config = (() => {
      try {
        return this._getConfig();
      } catch {
        return {};
      }
    })();
    const isOwner = this.isOwnerPeer(config, run.call?.peer);
    const contact = this._contactForPeer(run.call?.peer);
    try {
      await this._store.mutate((data) => {
        let found = findCall(data, run.callId);
        if (!found) {
          const thread = ensureThread(data, {
            key: isOwner ? `owner:${run.call.peer}` : String(run.call.peer || 'unknown'),
            displayName: contact?.name || run.call.peerAlias || run.call.peer || '未知来电',
            kind: isOwner ? 'owner' : 'customer',
          });
          thread.calls.unshift({
            id: run.callId,
            mode: isOwner ? 'owner' : 'customer',
            peer: run.call.peer,
            direction: 'inbound',
            startedAt: isoNow(),
            answeredAt: isoNow(),
            endedAt: isoNow(),
            durationMs: 0,
            status: 'talking',
            unread: false,
            takenOver: false,
            greeting: '',
            turns: [],
            summary: null,
            summaryError: '',
            note: '',
            handledAt: null,
            dshSessionId: '',
            failure: null,
          });
          found = findCall(data, run.callId);
        }
        if (!found || found.call.takenOver) return;
        const endedAt = isoNow();
        found.call.endedAt = found.call.endedAt || endedAt;
        found.call.durationMs = Math.max(0, (Date.parse(found.call.endedAt) || Date.now()) - (Date.parse(found.call.answeredAt || found.call.startedAt) || Date.now()));
        found.call.status = 'failed';
        found.call.unread = true;
        found.call.summaryError = `通话异常：${message}`;
        found.call.failure = sanitizeFailure(error?.failure, 'unexpected', message);
        found.call.turns.push({ role: 'system', text: `通话异常：${truncate(message, 200)}`, at: endedAt });
        refreshThreadUnread(found.thread);
      });
    } catch (storeError) {
      this._log(`写入 AI 失败记录失败：${errorText(storeError)}`);
    }
  }

  async _onLiveCallEnded(call) {
    const callId = String(call?.callId || '');
    if (!callId) return;
    try {
      await this._store.mutate((data) => {
        const found = findCall(data, callId);
        if (!found || found.call.endedAt) return;
        const endedAt = call.endedAt || isoNow();
        found.call.endedAt = endedAt;
        found.call.durationMs = Math.max(0, (Date.parse(endedAt) || Date.now()) - (Date.parse(found.call.answeredAt || found.call.startedAt) || Date.now()));
      });
    } catch (error) {
      this._log(`更新 AI 通话结束时间失败：${errorText(error)}`);
    }
  }

  /**
   * 人工接管：中止 AI 循环 → 播报接管提示 → 切到浏览器实时音频并记录接管事件。
   * @param {string} callId 通话标识。
   */
  async takeover(callId) {
    const run = this._runs.get(callId);
    if (!run || run.takeover) {
      const live = this._notifier.getLiveCalls().find((item) => item.callId === callId);
      if (live?.state === 'active' && live.ai === false) return { ok: true, callId, takenOver: true };
      throw new Error('当前没有可接管的 AI 通话。');
    }
    const dialog = this._notifier.getLiveDialog(callId);
    const live = this._notifier.getLiveCalls().find((item) => item.callId === callId);
    if (!dialog || !live || live.state !== 'active') throw new Error('当前没有可接管的 AI 通话。');
    run.takeover = true;
    run.controller.abort(new Error('通话已由机主接管。'));
    try {
      await Promise.race([run.done, new Promise((resolve) => setTimeout(resolve, 4000))]);
    } catch {
      // run.done 自身会吞掉内部错误。
    }
    let config;
    try {
      config = this._getConfig();
    } catch (error) {
      config = {};
      this._log(`接管读取配置失败：${errorText(error)}`);
    }
    const announcement = String(config.aiTakeoverAnnouncement || AI_DEFAULTS.aiTakeoverAnnouncement).trim();
    if (announcement && dialog.state === 'active') {
      try {
        const source = await synthesizeAudioSource(this._ctx, config, announcement, undefined);
        const pcm8k = conditionTelephonyAudio(pcm16To8k(source.rawPcm, source.sampleRate));
        this._notifier.setLiveBroadcastText?.(callId, announcement);
        if (dialog.state === 'active') await this._notifier.sendLiveAudioPaced(callId, pcm8k);
      } catch (error) {
        // 提示语播报失败不阻塞真人接管；随后仍把媒体切给浏览器，避免无声挂住。
        this._log(`接管提示语播报失败：${errorText(error)}`);
      }
    }
    const stillLive = this._notifier.getLiveCalls().find((item) => item.callId === callId);
    if (!stillLive || stillLive.state !== 'active') {
      this._runs.delete(callId);
      throw new Error('通话已结束，无法接管。');
    }
    this._notifier.setLiveAi(callId, false);
    // 旧 AI 循环已中止且媒体已切给真人，此时不再留在运行表里等待对方最终挂断。
    this._runs.delete(callId);
    const takenAt = isoNow();
    // 接管前若已取得客户话语，仍生成一份概要附在记录里；无转写则不伪造概要。
    let summary = null;
    let summaryError = '';
    await this._store.load();
    const before = findCall(this._store.snapshot(), callId);
    if (before?.call.turns.some((turn) => turn.role === 'caller' && turn.text)) {
      try {
        summary = await this._summarize(before.call);
      } catch (error) {
        summaryError = `接管前概要生成失败：${errorText(error)}`;
      }
    }
    try {
      await this._store.mutate((data) => {
        const found = findCall(data, callId);
        if (!found) return;
        const { thread, call } = found;
        call.takenOver = true;
        call.takenOverAt = takenAt;
        call.status = 'handled';
        call.unread = false;
        call.summary = summary || call.summary;
        call.summaryError = summary ? (summaryError || '') : (summaryError || (call.turns.some((turn) => turn.role === 'caller' && turn.text) ? '' : 'AI 阶段没有有效转写，仅记录已接管。'));
        if (summary) {
          if (summary.callerName && !thread.profile.name) thread.profile.name = summary.callerName;
          if (summary.organization && !thread.profile.organization) thread.profile.organization = summary.organization;
        }
        call.turns.push({ role: 'system', text: '已由机主接管，接下来由本人接听', at: takenAt });
        refreshThreadUnread(thread);
      });
    } catch (error) {
      this._log(`保存接管记录失败：${errorText(error)}`);
    }
    await this._publishCallWorkspaceSession(callId);
    return { ok: true, callId, takenOver: true, summary };
  }

  // ── 会话数据的面板动作（供 SipPhoneService.action 调用）──────────────────
  async stateSlice() {
    let data;
    try {
      await this._store.load();
      data = this._store.snapshot();
    } catch {
      data = { threads: [], ownerSessionId: '' };
    }
    // 把「哪些记忆/概要会真正注入提示词」随快照算好，面板据此标出生效/超出预算，避免两边规则漂移。
    const threads = (data.threads || []).map((thread) => {
      const usage = describeCustomerMemory(thread);
      const { memoryArchive, ...publicThread } = thread;
      return {
        ...publicThread,
        memoryUndoAvailable: canUndoOrganizedMemory(thread),
        memoryUsage: {
          manualCount: usage.manual.total,
          manualChars: usage.manual.totalChars,
          manualBudgetChars: usage.manual.budgetChars,
          injectedManualIds: usage.manual.picked.map((item) => item.id).filter(Boolean),
          injectedManualCount: usage.manual.picked.length,
          injectedManualChars: usage.manual.pickedChars,
          summaryLimit: usage.summaries.limit,
          summaryBudgetChars: usage.summaries.budgetChars,
          summaryChars: usage.summaries.pickedChars,
          summaries: usage.summaries.picked,
        },
      };
    });
    return {
      threads,
      unread: unreadCount(data),
    };
  }

  /**
   * 面板分页快照：会话列表只返回摘要，当前会话详情单独返回一页通话，
   * 避免会话/通话变多后每次轮询都克隆并传输整份数据。
   * @param {{ threadOffset?: number, threadLimit?: number, threadKey?: string, callOffset?: number, callLimit?: number }} [options] 分页与选中会话。
   * @returns {Promise<{ threads: object[], threadsPage: object, unread: number, detail: object|null }>} 分页结果。
   */
  async stateView({
    threadOffset = 0,
    threadLimit = 30,
    threadKey = '',
    callOffset = 0,
    callLimit = 10,
  } = {}) {
    await this._store.load();
    return this._store.inspect((data) => {
      const sorted = (Array.isArray(data.threads) ? data.threads : [])
        .slice()
        .sort((a, b) => String(b.lastCallAt || '').localeCompare(String(a.lastCallAt || '')));
      const offset = Math.max(0, Math.trunc(Number(threadOffset) || 0));
      const limit = Math.max(1, Math.min(100, Math.trunc(Number(threadLimit) || 30)));
      const page = sorted.slice(offset, offset + limit);
      const peerOf = (thread) => {
        const key = String(thread?.key || '');
        const callPeer = (Array.isArray(thread?.calls) ? thread.calls : [])
          .find((call) => call?.peer)?.peer;
        if (callPeer) return String(callPeer);
        return key.startsWith('owner:') ? key.slice('owner:'.length) : key;
      };
      const threads = page.map((thread) => {
        const calls = Array.isArray(thread.calls) ? thread.calls : [];
        const smsList = Array.isArray(thread.sms) ? thread.sms : [];
        let latestSmsItem = null;
        for (const item of smsList) {
          if (!latestSmsItem || String(item?.at || '') > String(latestSmsItem.at || '')) {
            latestSmsItem = item;
          }
        }
        let latest = null;
        for (const call of calls) {
          if (!latest || String(call?.startedAt || '') > String(latest.startedAt || '')) {
            latest = call;
          }
        }
        return {
          key: thread.key,
          peer: peerOf(thread),
          displayName: thread.displayName,
          kind: thread.kind,
          profile: thread.profile,
          createdAt: thread.createdAt,
          lastCallAt: thread.lastCallAt,
          unread: thread.unread === true,
          callCount: calls.length,
          unreadCalls: calls.filter((call) => call?.unread === true).length,
          smsCount: smsList.length,
          latestSms: latestSmsItem
            ? {
              at: latestSmsItem.at || '',
              role: latestSmsItem.role || '',
              text: String(latestSmsItem.text || '').slice(0, 80),
            }
            : null,
          latestCall: latest
            ? {
              id: latest.id,
              peer: latest.peer,
              mode: latest.mode,
              status: latest.status,
              startedAt: latest.startedAt,
              unread: latest.unread === true,
              summary: latest.summary?.request
                ? { request: latest.summary.request }
                : null,
            }
            : null,
        };
      });

      let selected = null;
      if (threadKey) {
        selected = sorted.find((thread) => thread.key === threadKey) || null;
      } else {
        selected = sorted[0] || null;
      }
      let detail = null;
      if (selected) {
        const usage = describeCustomerMemory(selected);
        const { memoryArchive, calls: allCalls, sms: allSms, ...publicThread } = selected;
        const smsList = Array.isArray(allSms) ? allSms : [];
        const latestSms = smsList.length > 0
          ? smsList.reduce((latest, item) => (
            !latest || String(item?.at || '') > String(latest.at || '') ? item : latest
          ), null)
          : null;
        const callList = (Array.isArray(allCalls) ? allCalls : [])
          .slice()
          .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
        const cOffset = Math.max(0, Math.trunc(Number(callOffset) || 0));
        const cLimit = Math.max(1, Math.min(50, Math.trunc(Number(callLimit) || 10)));
        detail = {
          thread: {
            ...publicThread,
            peer: peerOf(selected),
            smsCount: smsList.length,
            latestSms: latestSms
              ? {
                at: latestSms.at || '',
                role: latestSms.role || '',
                text: String(latestSms.text || '').slice(0, 80),
              }
              : null,
            memoryUndoAvailable: canUndoOrganizedMemory(selected),
            memoryUsage: {
              manualCount: usage.manual.total,
              manualChars: usage.manual.totalChars,
              manualBudgetChars: usage.manual.budgetChars,
              injectedManualIds: usage.manual.picked.map((item) => item.id).filter(Boolean),
              injectedManualCount: usage.manual.picked.length,
              injectedManualChars: usage.manual.pickedChars,
              summaryLimit: usage.summaries.limit,
              summaryBudgetChars: usage.summaries.budgetChars,
              summaryChars: usage.summaries.pickedChars,
              summaries: usage.summaries.picked,
            },
          },
          calls: callList.slice(cOffset, cOffset + cLimit),
          callsPage: {
            offset: cOffset,
            limit: cLimit,
            total: callList.length,
            hasMore: cOffset + cLimit < callList.length,
          },
        };
      }
      return {
        threads,
        threadsPage: {
          offset,
          limit,
          total: sorted.length,
          hasMore: offset + page.length < sorted.length,
        },
        unread: unreadCount(data),
        detail,
      };
    });
  }

  /** 只统计未读通话数，供状态轮询的轻量分支使用，不构造会话列表或详情。 */
  async unreadCount() {
    await this._store.load();
    return this._store.inspect((data) => unreadCount(data));
  }

  async markThreadRead(threadKey) {
    if (typeof threadKey !== 'string' || !threadKey) throw new Error('缺少客户会话标识。');
    await this._store.mutate((data) => {
      const thread = data.threads.find((item) => item.key === threadKey);
      if (!thread) return;
      for (const call of thread.calls) call.unread = false;
      thread.unread = false;
    });
    return { ok: true };
  }

  async addMemory(threadKey, text) {
    return await this._memory.addMemory(threadKey, text);
  }

  async updateMemory(threadKey, memoryId, text) {
    return await this._memory.updateMemory(threadKey, memoryId, text);
  }

  async deleteMemory(threadKey, memoryId) {
    return await this._memory.deleteMemory(threadKey, memoryId);
  }

  async organizeMemory(threadKey) {
    return await this._memory.organizeMemory(threadKey);
  }

  async applyOrganizedMemory(threadKey, text, signature, notes) {
    return await this._memory.applyOrganizedMemory(threadKey, text, signature, notes);
  }

  async undoOrganizedMemory(threadKey) {
    return await this._memory.undoOrganizedMemory(threadKey);
  }

  async handleCall(callId, handled, note) {
    await this._store.mutate((data) => {
      const found = findCall(data, callId);
      if (!found) throw new Error('通话记录不存在。');
      const { thread, call } = found;
      if (handled === true) {
        call.status = 'handled';
        call.handledAt = isoNow();
      } else if (handled === false) {
        // 撤销已处理：按是否仍有概要恢复为待跟进或无需求。
        call.status = call.summary?.need ? 'need' : 'no-need';
        call.handledAt = null;
      }
      if (typeof note === 'string') call.note = truncate(note.trim(), 1000);
      call.unread = false;
      refreshThreadUnread(thread);
    });
    return { ok: true };
  }

  async noteCall(callId, note) {
    await this._store.mutate((data) => {
      const found = findCall(data, callId);
      if (!found) throw new Error('通话记录不存在。');
      found.call.note = truncate(String(note ?? '').trim(), 1000);
      found.call.unread = false;
      refreshThreadUnread(found.thread);
    });
    return { ok: true };
  }

  async dispose() {
    this._disposed = true;
    this._notifier.off('live-call', this._onLiveCall);
    for (const run of this._runs.values()) {
      try {
        run.controller.abort(new Error('插件卸载。'));
      } catch {
        // 忽略。
      }
    }
    this._runs.clear();
    this._speechCache.clear();
    try {
      await this._sms.dispose();
    } catch {
      // 清理尽力而为。
    }
    await this._store.dispose();
  }
}
