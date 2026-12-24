// SIP 软电话服务：连接 SipNotifier 的实时通话/SMS 能力与浏览器面板。
//
// 职责：
// - 向客户端提供状态快照（实时通话、联系人、短信、最近呼叫记录、运行期未接来电、真实注册快照）；
// - 处理拨号/接听/拒接/挂断/发短信/ack-missed 动作；
// - 为“AI 接听”在 Host 侧合成问候语、播放、采集并转写；
// - 通过 CallMediaBridge 的 HTTP 上行/长轮询下行（并保留可选 WebSocket 通道）
//   把浏览器麦克风 PCM 送入 RTP，并把 RTP 音频送回页面。
//
// 不变量：不保存音频文件；未接来电只保存在内存、不依赖日志开关、不跨重启恢复；
// 实时通话与现有通知共用 SipNotifier 的单通忙闸门；
// 浏览器动作只接受已登记别名或合法 SIP 用户部分号码；HTTP/WS 路由由 DSH
// Connection/WebServer 的 owner Peer 认证保护。

import { resolveTarget } from '../config.js';
import { errorText } from '../error-text.js';
import { AiReceptionService } from '../ai/reception.js';
import { AiSessionStore } from '../ai/session-store.js';
import {
  conditionTelephonyAudio,
  pcm16To8k,
} from '../media/audio.js';
import { captureReply } from '../media/reply-capture.js';
import {
  synthesizeAudioSource,
  transcribeReply,
} from '../speech/dsh-speech.js';
import { ContactStore } from './contact-store.js';
import { CallMediaBridge } from './media-bridge.js';

const SIP_USER_RE = /^[0-9A-Za-z_.+*-]{1,64}$/;

// 把独立联系人资料与配置中的通知对象按号码合并：通知对象保留 alias 供模型
// 白名单继续使用，联系人资料补充姓名/公司/备注；只保存了资料的新号码也会
// 出现在面板的拨号、短信和通话记录中。
export function mergeContacts(recipients = {}, savedContacts = []) {
  const savedByNumber = new Map();
  for (const item of Array.isArray(savedContacts) ? savedContacts : []) {
    if (item && typeof item.number === 'string') savedByNumber.set(item.number, item);
  }
  const seen = new Set();
  const contacts = [];
  for (const [alias, number] of Object.entries(recipients || {})) {
    const saved = savedByNumber.get(number) || null;
    contacts.push({
      id: saved?.id || '',
      alias,
      number,
      name: saved?.name || alias,
      organization: saved?.organization || '',
      note: saved?.note || '',
      source: saved ? 'both' : 'recipient',
      createdAt: saved?.createdAt || '',
      updatedAt: saved?.updatedAt || '',
    });
    seen.add(number);
  }
  const extra = (Array.isArray(savedContacts) ? savedContacts : [])
    .filter((item) => item && typeof item.number === 'string' && !seen.has(item.number))
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN'));
  for (const saved of extra) {
    contacts.push({
      id: saved.id,
      alias: '',
      number: saved.number,
      name: saved.name,
      organization: saved.organization || '',
      note: saved.note || '',
      source: 'book',
      createdAt: saved.createdAt || '',
      updatedAt: saved.updatedAt || '',
    });
  }
  return contacts;
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

export class SipPhoneService {
  /**
   * @param {{ ctx: object, getConfig: () => object, notifier: object, callLogger?: object, log?: (message: string) => void }} deps 依赖。
   */
  constructor({
    ctx,
    getConfig,
    notifier,
    callLogger = null,
    log = () => {},
    contactStore = null,
    contactFile = '',
  }) {
    this._ctx = ctx;
    this._getConfig = getConfig;
    this._notifier = notifier;
    this._callLogger = callLogger;
    this._log = log;
    this._contacts = contactStore || new ContactStore({ file: contactFile, log });
    this._messages = [];
    // 未接来电只保存在本次运行内存里：即使呼叫日志关闭，也要能在页面给出提示；
    // 由用户确认后清除，不跨重启恢复。
    this._missedCalls = [];
    this._onSms = (message) => {
      if (!message || typeof message !== 'object') {
        return;
      }
      if (this._messages.some((item) => item.id && item.id === message.id)) {
        return;
      }
      this._messages.push(message);
      if (this._messages.length > 500) {
        this._messages.splice(0, this._messages.length - 500);
      }
    };
    this._onMissedCall = (entry) => {
      if (!entry || typeof entry !== 'object') {
        return;
      }
      const callId = String(entry.callId || '');
      if (callId && this._missedCalls.some((item) => item.callId === callId)) {
        return;
      }
      this._missedCalls.push({
        callId,
        peer: String(entry.peer || ''),
        peerAlias: String(entry.peerAlias || ''),
        startedAt: String(entry.startedAt || ''),
        endedAt: String(entry.endedAt || ''),
        reason: String(entry.reason || ''),
      });
      if (this._missedCalls.length > 50) {
        this._missedCalls.splice(0, this._missedCalls.length - 50);
      }
    };
    this._notifier.on('sms', this._onSms);
    this._notifier.on('missed-call', this._onMissedCall);
    this._mediaBridge = new CallMediaBridge({ notifier, log });
    // AI 模式：会话/记忆存储与接待编排。模式开关由拨号页切换，优先持久化到插件配置；
    // 配置写回不可用（旧宿主/测试）时退化为本实例内存状态，仍可完成当前通话。
    this._modeOverride = null;
    this._autoAnswering = new Set();
    // 实时通话模式开启「无人接听自动转 AI」时，每通等待中的来电对应一个定时器；
    // 接听/拒接/挂断/结束或切换模式时清除。AI 模式本身始终立即接听，不走延迟。
    this._pendingAutoAnswers = new Map();
    this._aiStore = new AiSessionStore({ getConfig, log });
    this._reception = new AiReceptionService({
      ctx,
      getConfig,
      notifier,
      store: this._aiStore,
      log,
      contactFor: (peer) => this._contactForPeer(peer),
    });
    this._onIncomingCall = (call) => {
      void this._maybeAutoAnswer(call);
    };
    this._onLiveCall = (call) => {
      if (call?.callId && call.state !== 'ringing') {
        this._clearPendingAutoAnswer(call.callId);
      }
    };
    this._notifier.on('incoming-call', this._onIncomingCall);
    this._notifier.on('live-call', this._onLiveCall);
  }

  _aiModeEnabled(config) {
    return this._modeOverride === null ? config.aiModeEnabled === true : this._modeOverride === true;
  }

  _clearPendingAutoAnswer(callId) {
    const timer = this._pendingAutoAnswers.get(callId);
    if (timer) {
      clearTimeout(timer);
      this._pendingAutoAnswers.delete(callId);
    }
  }

  _autoAnswerDelayMs(config) {
    if (config.aiDelayedAnswerEnabled !== true) return 0;
    const seconds = Number(config.aiDelayedAnswerSec);
    if (!Number.isFinite(seconds) || seconds <= 0) return 0;
    const delayMs = seconds * 1000;
    const ringTimeoutMs = Number(config.ringTimeoutMs);
    if (!Number.isFinite(ringTimeoutMs) || ringTimeoutMs <= 0) return delayMs;
    // 设定等待超过来电超时不会生效：留 1 秒余量，在超时前先转给 AI，避免直接变成未接。
    return Math.max(0, Math.min(delayMs, ringTimeoutMs - 1000));
  }

  async _maybeAutoAnswer(call) {
    if (!call?.callId || call.state !== 'ringing') return;
    let config;
    try {
      config = this._getConfig();
    } catch (error) {
      this._log(`AI 自动接听读取配置失败：${errorText(error)}`);
      return;
    }
    // 仅「联系人」范围需要读取联系人档案；其余范围同步登记延迟计时器，
    // 保证振铃事件返回时等待状态已可观察（不因磁盘读取多出一个异步间隙）。
    if ((config.aiAnswerScope || 'all') === 'contacts') {
      await this._loadContacts();
    }
    const effective = { ...config, aiModeEnabled: this._aiModeEnabled(config) };
    const immediate = this._reception.shouldAutoAnswer(effective, call);
    const delayed = !immediate && this._reception.shouldDelayedAutoAnswer(effective, call);
    if (!immediate && !delayed) return;
    this._clearPendingAutoAnswer(call.callId);
    if (delayed) {
      const delayMs = this._autoAnswerDelayMs(effective);
      if (delayMs <= 0) return;
      const timer = setTimeout(() => {
        this._pendingAutoAnswers.delete(call.callId);
        void this._autoAnswerNow(call.callId, 'delayed');
      }, delayMs);
      this._pendingAutoAnswers.set(call.callId, timer);
      return;
    }
    await this._autoAnswerNow(call.callId, 'immediate');
  }

  async _autoAnswerNow(callId, trigger = 'immediate') {
    if (this._autoAnswering.has(callId)) return;
    this._autoAnswering.add(callId);
    try {
      await this._loadContacts();
      let config;
      try {
        config = this._getConfig();
      } catch (error) {
        this._log(`AI 自动接听读取配置失败：${errorText(error)}`);
        return;
      }
      const effective = { ...config, aiModeEnabled: this._aiModeEnabled(config) };
      const live = this._notifier.getLiveCalls().find((item) => item.callId === callId);
      if (!live || live.state !== 'ringing') return;
      // 等待期间设置可能被改（切换模式、关闭延迟、调整范围）；到点前按最新配置再判定一次。
      // 立即接听要求当前仍是 AI 模式；延迟转接要求当前已回到实时通话模式且开关仍开启，
      // 避免用户切回实时通话后仍被旧计时接听，或切到 AI 模式后延迟路径重复接听。
      const allowed = trigger === 'delayed'
        ? this._reception.shouldDelayedAutoAnswer(effective, live)
        : this._reception.shouldAutoAnswer(effective, live);
      if (!allowed) return;
      await this.answer({ callId, mode: 'ai' });
    } catch (error) {
      this._log(`AI 自动接听失败：${errorText(error)}`);
    } finally {
      this._autoAnswering.delete(callId);
    }
  }

  /**
   * WebServer 升级路由的处理函数（只由 index.js 注册到受认证的精确路径）。
   * @param {import('node:http').IncomingMessage} req 请求。
   * @param {import('node:stream').Duplex} socket 套接字。
   * @param {Buffer} head 头部字节。
   * @returns {void}
   */
  handleMediaUpgrade(req, socket, head) {
    this._mediaBridge.handleUpgrade(req, socket, head);
  }

  async _loadContacts() {
    try {
      await this._contacts.load();
    } catch (error) {
      this._log(`读取联系人失败：${errorText(error)}`);
    }
  }

  _contactsForConfig(config) {
    let saved = [];
    try {
      saved = this._contacts.snapshot().contacts || [];
    } catch {
      saved = [];
    }
    return mergeContacts(config?.recipients || {}, saved);
  }

  _contactForPeer(peer) {
    let config;
    try {
      config = this._getConfig();
    } catch {
      return null;
    }
    const number = String(peer || '').trim();
    if (!number) return null;
    return this._contactsForConfig(config).find((contact) => contact.number === number) || null;
  }

  async _resolveTarget(config, { number, alias }) {
    if (alias !== undefined && alias !== null && String(alias).trim() !== '') {
      return resolveTarget(config, String(alias).trim());
    }
    const raw = String(number ?? '').trim();
    if (!SIP_USER_RE.test(raw)) {
      throw new Error('号码格式无效：只支持 SIP 用户部分字符（最长 64 个字符）。');
    }
    const matched = Object.entries(config.recipients).find(([, value]) => value === raw);
    if (matched) {
      return { alias: matched[0], number: raw };
    }
    // 联系人模块登记的号码不进入模型通知白名单，但面板外呼/AI 播报/短信需要
    // 一个非空 alias 作为日志标识；优先用联系人姓名，找不到时退回号码本身。
    await this._loadContacts();
    const saved = this._contacts.snapshot().contacts.find((contact) => contact.number === raw);
    return { alias: saved?.name || raw, number: raw };
  }

  _mergeMessages(stored) {
    const byId = new Map();
    for (const message of [...(Array.isArray(stored) ? stored : []), ...this._messages]) {
      if (!message || typeof message !== 'object') {
        continue;
      }
      const key = message.id || `${message.timestamp}-${message.direction}-${message.peer}-${message.text}`;
      byId.set(key, message);
    }
    return [...byId.values()].sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
  }

  /**
   * 生成面板轮询所需的完整状态快照。日志读取先 flush 队列，确保刚结束的呼叫/
   * 短信立刻出现在面板中；任何日志读取失败都不影响实时通话状态。
   * @returns {Promise<object>} 状态快照。
   */
  async state() {
    let config;
    try {
      config = this._getConfig();
    } catch (error) {
      return {
        ok: false,
        error: errorText(error),
        live: [],
        incoming: [],
        contacts: [],
        messages: [],
        calls: [],
        missed: [],
      };
    }
    await this._loadContacts();
    const contacts = this._contactsForConfig(config);
    let calls = [];
    let storedMessages = [];
    if (this._callLogger) {
      try {
        calls = (await this._callLogger.readRecent({ limit: 100 })).records || [];
      } catch (error) {
        this._log(`读取呼叫记录失败：${errorText(error)}`);
      }
      try {
        storedMessages = (await this._callLogger.readMessages({ limit: 200 })).records || [];
      } catch (error) {
        this._log(`读取短信记录失败：${errorText(error)}`);
      }
    }
    // 自动接听标记：AI 模式命中范围的来电由 Host 立即接听（delay=0）；
    // 实时通话模式开启延迟转接时，命中范围的来电等待 delay 毫秒后由 AI 接听。
    // 面板/全局层据此隐藏立即接听时的手动选项、展示延迟等待倒计时，
    // 而延迟等待与普通实时来电仍保留手动接听 / “AI 接听” / 拒接按钮。
    const effectiveConfig = { ...config, aiModeEnabled: this._aiModeEnabled(config) };
    const live = this._notifier.getLiveCalls().map((call) => {
      if (call?.direction !== 'inbound' || call?.state !== 'ringing') return call;
      if (this._reception.shouldAutoAnswer(effectiveConfig, call)) {
        return { ...call, aiAutoAnswer: true, aiAutoAnswerDelayMs: 0 };
      }
      if (this._reception.shouldDelayedAutoAnswer(effectiveConfig, call)) {
        const delayMs = this._autoAnswerDelayMs(effectiveConfig);
        if (delayMs > 0) {
          return { ...call, aiAutoAnswer: true, aiAutoAnswerDelayMs: delayMs };
        }
      }
      return call;
    });
    let ai = { threads: [], unread: 0 };
    try {
      ai = await this._reception.stateSlice();
    } catch (error) {
      this._log(`读取 AI 会话失败：${errorText(error)}`);
    }
    return {
      ok: true,
      live,
      incoming: live.filter((call) => call.direction === 'inbound' && call.state === 'ringing'),
      contacts,
      messages: this._mergeMessages(storedMessages),
      calls,
      missed: this._missedCalls.map((item) => ({ ...item })),
      registration: typeof this._notifier.getRegistrationState === 'function'
        ? this._notifier.getRegistrationState()
        : null,
      features: {
        inbound: config.inboundEnabled,
        sms: config.smsEnabled,
        aiMode: this._aiModeEnabled(config),
        aiScope: config.aiAnswerScope || 'all',
      },
      aiModeEnabled: this._aiModeEnabled(config),
      aiAnswerScope: config.aiAnswerScope || 'all',
      aiThreads: ai.threads,
      aiUnread: ai.unread,
      defaultRecipient: config.defaultRecipient,
    };
  }

  /**
   * 执行一次实时软电话外呼；遇到 403 时重新 REGISTER 后只重试一次。
   * 普通/AI 外呼的同类重试已在 SipNotifier._runCall() 内处理，避免双层重试。
   * @param {() => Promise<object>} operation 真正发起呼叫的函数。
   * @returns {Promise<object>} 动作结果。
   */
  async _withForbiddenRetry(operation) {
    try {
      return await operation();
    } catch (error) {
      const message = String(error?.message || error);
      // 403 常出现在服务器侧注册绑定失效/Contact 过期时；重新 REGISTER 后
      // 只重试一次，避免目标号码被限呼或风控时形成重试风暴。
      if (!/403|Forbidden/i.test(message)) {
        throw error;
      }
      let config;
      try {
        config = this._getConfig();
      } catch {
        throw error;
      }
      if (!config.register || typeof this._notifier.refreshRegistration !== 'function') {
        throw error;
      }
      this._log('SIP 呼叫被 403 拒绝，重新注册后重试一次。');
      await this._notifier.refreshRegistration();
      try {
        return await operation();
      } catch (retryError) {
        if (/403|Forbidden/i.test(String(retryError?.message || retryError))) {
          throw new Error('SIP 服务器拒绝呼叫（403 Forbidden）：可能是注册绑定失效、目标号码未授权，或服务器限呼/风控；已重新注册并重试仍失败。');
        }
        throw retryError;
      }
    }
  }

  /**
   * 发起外呼：softphone 走浏览器实时音频，ai 用 TTS 播报文本并采集回复转写。
   * @param {{ number?: string, alias?: string, mode?: string, message?: string }} params 拨号参数。
   * @returns {Promise<object>} 动作结果。
   */
  async dial({ number, alias, mode = 'softphone', message } = {}) {
    const config = this._getConfig();
    const target = await this._resolveTarget(config, { number, alias });
    if (mode === 'ai') {
      const text = String(message ?? '').trim();
      if (!text) {
        throw new Error('AI 播报需要填写要朗读的文本。');
      }
      if (Array.from(text).length > config.maxTextChars) {
        throw new Error(`播报文本过长，最多 ${config.maxTextChars} 字。`);
      }
      const source = await synthesizeAudioSource(this._ctx, config, text, undefined);
      // 通知类外呼的 403 重注册重试由 SipNotifier._runCall() 统一负责。
      const result = await this._notifier.notify(target, source, undefined, {
        kind: 'dial',
        capture: config.recognizeSpeech,
        ai: true,
        broadcastText: text,
        // 在 _runCall 写日志前完成转写，让播报原文与对方回复落在同一条记录里。
        onComplete: async (callResult) => {
          if (!config.recognizeSpeech || !callResult?.replyPcm8k?.length || !callResult.speechDetected) {
            return;
          }
          try {
            callResult.transcript = await transcribeReply(this._ctx, callResult.replyPcm8k, undefined);
          } catch (error) {
            this._log(`AI 外呼转写失败：${errorText(error)}`);
          }
        },
      });
      const transcript = typeof result.transcript === 'string' ? result.transcript : '';
      const { replyPcm8k, ...summary } = result;
      return { ok: true, mode: 'ai', callId: result.callId, transcript, result: summary };
    }
    const call = await this._withForbiddenRetry(() => this._notifier.startLiveCall({ target }));
    return { ok: true, mode: 'softphone', call };
  }

  /**
   * 接听来电：softphone 返回后由页面建立音频 WebSocket；ai 在 Host 侧播报问候语
   * 并录音转写，完成后自动挂断。
   * @param {{ callId?: string, mode?: string }} params 接听参数。
   * @returns {Promise<object>} 动作结果。
   */
  async answer({ callId, mode = 'softphone' } = {}) {
    if (typeof callId !== 'string' || !callId) {
      throw new Error('缺少来电标识。');
    }
    // 手动接听（实时或 AI）优先于等待中的自动转 AI，取消本次延迟计时。
    this._clearPendingAutoAnswer(callId);
    const call = await this._notifier.answerIncoming(callId, { ai: mode === 'ai' });
    if (mode === 'ai') {
      await this._loadContacts();
      this._reception.startAiCall({ callId, call });
      return { ok: true, mode: 'ai', call };
    }
    return { ok: true, mode: 'softphone', call };
  }

  /**
   * 切换 AI 模式（是否自动接听）。写回插件配置 aiModeEnabled 以跨重启保持；写回失败时
   * 仍在本实例内生效并返回 warning，由面板提示用户去设置页保存。
   */
  async setAiMode(enabled) {
    const value = enabled === true;
    let previousMode = null;
    try {
      previousMode = this._aiModeEnabled(this._getConfig());
    } catch {
      // 配置暂时不可读时无法判断是否真的切换了模式，保守清理待处理计时。
    }
    this._modeOverride = value;
    // 切换模式时撤销旧模式下的等待计时：进入 AI 模式应立即接听，回到实时通话则退回手动振铃。
    // 重复写入同一模式（幂等调用）不清掉实时通话模式正在进行的延迟转接计时。
    if (previousMode !== value) {
      for (const timer of this._pendingAutoAnswers.values()) {
        clearTimeout(timer);
      }
      this._pendingAutoAnswers.clear();
    }
    let persisted = false;
    let warning = '';
    try {
      const editor = typeof this._ctx?.get === 'function' ? this._ctx.get('configEditor') : undefined;
      if (editor && typeof editor.entries === 'function' && typeof editor.edit === 'function') {
        const entries = editor.entries() || [];
        const entry = entries.find((item) => {
          const names = [item?.id, item?.name, item?.moduleName, item?.options?.name, item?.options?.id]
            .filter((v) => typeof v === 'string');
          return names.some((nameValue) => nameValue === 'sip-notify'
            || nameValue === '@local/dsh-sip-notify'
            || nameValue.endsWith('/dsh-sip-notify'))
            || item?.config?.inboundEnabled !== undefined;
        });
        if (entry) {
          await editor.edit(entry, (current) => ({ ...(current || {}), aiModeEnabled: value }));
          persisted = true;
        } else {
          warning = '未找到插件配置行，AI 模式仅本次运行生效；请在设置页保存 aiModeEnabled。';
        }
      } else {
        warning = '当前宿主不支持写回配置，AI 模式仅本次运行生效；请在设置页保存 aiModeEnabled。';
      }
    } catch (error) {
      warning = `保存 AI 模式失败，本次运行仍生效：${errorText(error)}`;
      this._log(warning);
    }
    if (persisted) {
      try {
        if (this._getConfig().aiModeEnabled === value) this._modeOverride = null;
      } catch {
        // 配置读取失败时保留内存覆盖值。
      }
    }
    if (value && typeof this._notifier.getLiveCalls === 'function') {
      // 振铃期间切到 AI 模式：命中范围的来电立即走自动接听，不再停留在实时振铃。
      try {
        for (const call of this._notifier.getLiveCalls()) {
          if (call?.callId && call.direction === 'inbound' && call.state === 'ringing') {
            void this._maybeAutoAnswer(call);
          }
        }
      } catch (error) {
        this._log(`切换 AI 模式后处理来电失败：${errorText(error)}`);
      }
    }
    return { ok: true, aiModeEnabled: value, persisted, ...(warning ? { warning } : {}) };
  }

  async _runAiInbound(callId) {
    const dialog = this._notifier.getLiveDialog(callId);
    if (!dialog) {
      return;
    }
    let config;
    try {
      config = this._getConfig();
    } catch (error) {
      this._log(`AI 接听读取配置失败：${errorText(error)}`);
      await this._notifier.hangupLiveCall(callId).catch(() => {});
      return;
    }
    this._notifier.setLiveBroadcastText?.(callId, config.inboundGreeting);
    try {
      const source = await synthesizeAudioSource(this._ctx, config, config.inboundGreeting, undefined);
      const pcm8k = conditionTelephonyAudio(pcm16To8k(source.rawPcm, source.sampleRate));
      if (dialog.state !== 'active') {
        return;
      }
      await dialog.sendAudioPaced(pcm8k);
      if (dialog.state !== 'active') {
        return;
      }
      const endedPromise = new Promise((resolve) => {
        if (dialog.state === 'ended') {
          resolve('ended');
        } else {
          dialog.once('end', resolve);
        }
      });
      const liveCall = this._notifier.getLiveCalls().find((item) => item.callId === callId);
      const payloadType = liveCall?.audioPayloadType ?? 0;
      const reply = await captureReply(dialog, {
        listenTimeoutMs: config.listenTimeoutMs,
        silenceTimeoutMs: config.silenceTimeoutMs,
      }, undefined, endedPromise, { payloadType });
      let transcript = '';
      if (reply.pcm8k?.length) {
        try {
          transcript = await transcribeReply(this._ctx, reply.pcm8k, undefined);
        } catch (error) {
          this._log(`AI 接听转写失败：${errorText(error)}`);
        }
      }
      this._notifier.setLiveTranscript(callId, transcript);
    } catch (error) {
      this._log(`AI 接听失败：${errorText(error)}`);
    } finally {
      try {
        await this._notifier.hangupLiveCall(callId);
      } catch (error) {
        this._log(`AI 接听挂断失败：${errorText(error)}`);
      }
    }
  }

  /**
   * 通过 SIP MESSAGE 发送短信。
   * @param {{ to?: string, alias?: string, text?: string }} params 收件人与正文。
   * @returns {Promise<object>} 动作结果。
   */
  async sms({ to, alias, text } = {}) {
    const config = this._getConfig();
    const target = await this._resolveTarget(config, { number: to, alias });
    const message = await this._notifier.sendSms({ target, text });
    return { ok: true, message };
  }

  /**
   * 保存联系人资料（新增或按 id 编辑）；不修改配置里的通知对象别名表。
   * @param {object} contact 联系人字段 { id?, number, name, organization, note }。
   * @returns {Promise<{ ok: boolean, contact: object }>} 保存结果。
   */
  async saveContact(contact) {
    const saved = await this._contacts.save(contact);
    return { ok: true, contact: saved };
  }

  /**
   * 删除独立保存的联系人资料；配置里的通知对象仍保留在白名单中。
   * @param {string} id 联系人标识。
   * @returns {Promise<{ ok: boolean }>} 删除结果。
   */
  async deleteContact(id) {
    await this._contacts.remove(id);
    return { ok: true };
  }

  /**
   * HTTP 音频上行：浏览器把 8 kHz PCM16 分片 POST 到这里，交给当前实时通话。
   * @param {{ callId?: string, pcm?: string }} body 通话标识与 base64 PCM。
   * @returns {Promise<object>} 成功时 { ok: true }。
   */
  async sendAudio({ callId, pcm } = {}) {
    if (typeof callId !== 'string' || !callId) {
      throw new Error('缺少通话标识。');
    }
    if (typeof pcm !== 'string' || !pcm) {
      throw new Error('缺少音频数据。');
    }
    const buffer = Buffer.from(pcm, 'base64');
    if (buffer.length === 0 || buffer.length > 64 * 1024) {
      throw new Error('音频分片大小无效。');
    }
    if (!this._isLiveCall(callId)) {
      // 对方挂断后浏览器可能还会发出最后一两帧；返回正常结束而不是 400，
      // 避免在面板上弹出“通话不存在或已结束”的伪错误提示。
      return { ok: true, ended: true };
    }
    if (!this._mediaBridge.sendPcm(callId, buffer)) {
      return { ok: true, ended: true };
    }
    return { ok: true };
  }

  /**
   * HTTP 音频下行：长轮询取下一帧入站 PCM；没有新音频时返回 null。
   * @param {string} callId 通话标识。
   * @returns {Promise<object>} { ok: true, pcm: base64|null }。
   */
  async receiveAudio(callId) {
    if (typeof callId !== 'string' || !callId) {
      throw new Error('缺少通话标识。');
    }
    if (!this._isLiveCall(callId)) {
      return { ok: true, ended: true, pcm: null, chunks: [] };
    }
    const chunks = await this._mediaBridge.receiveBatch(callId, { maxChunks: 5, timeoutMs: 1000 });
    if (!this._isLiveCall(callId)) {
      return { ok: true, ended: true, pcm: null, chunks: [] };
    }
    const encoded = chunks.map((chunk) => chunk.toString('base64'));
    return { ok: true, pcm: encoded[0] || null, chunks: encoded };
  }

  _isLiveCall(callId) {
    return this._notifier.getLiveCalls().some((call) => (
      call.callId === callId && (call.state === 'active' || call.state === 'answering')
    ));
  }

  /**
   * 统一动作入口；HTTP 路由与测试都调用这里。
   * @param {object} body 动作载荷。
   * @returns {Promise<object>} 动作结果。
   */
  async action(body) {
    const action = body?.action;
    if (action === 'dial') {
      return await this.dial(body);
    }
    if (action === 'answer') {
      return await this.answer(body);
    }
    if (action === 'decline' || action === 'hangup') {
      if (typeof body?.callId !== 'string' || !body.callId) {
        throw new Error('缺少通话标识。');
      }
      this._clearPendingAutoAnswer(body.callId);
      const handled = await this._notifier.hangupLiveCall(body.callId);
      if (!handled) {
        throw new Error('通话不存在或已结束。');
      }
      return { ok: true };
    }
    if (action === 'ack-missed') {
      const callId = body?.callId;
      if (callId !== undefined && (typeof callId !== 'string' || !callId)) {
        throw new Error('通话标识无效。');
      }
      if (typeof callId === 'string') {
        this._missedCalls = this._missedCalls.filter((item) => item.callId !== callId);
      } else {
        this._missedCalls = [];
      }
      return { ok: true, missed: this._missedCalls.length };
    }
    if (action === 'sms') {
      return await this.sms(body);
    }
    if (action === 'set-ai-mode') {
      return await this.setAiMode(body?.enabled === true);
    }
    if (action === 'contact-save') {
      return await this.saveContact(body?.contact);
    }
    if (action === 'contact-delete') {
      return await this.deleteContact(body?.id);
    }
    if (action === 'takeover') {
      if (typeof body?.callId !== 'string' || !body.callId) {
        throw new Error('缺少通话标识。');
      }
      return await this._reception.takeover(body.callId);
    }
    if (action === 'ai-thread-read') {
      return await this._reception.markThreadRead(body?.threadKey);
    }
    if (action === 'ai-memory-add') {
      return await this._reception.addMemory(body?.threadKey, body?.text);
    }
    if (action === 'ai-memory-update') {
      return await this._reception.updateMemory(body?.threadKey, body?.memoryId, body?.text);
    }
    if (action === 'ai-memory-delete') {
      return await this._reception.deleteMemory(body?.threadKey, body?.memoryId);
    }
    if (action === 'ai-memory-organize') {
      return await this._reception.organizeMemory(body?.threadKey);
    }
    if (action === 'ai-memory-organize-apply') {
      return await this._reception.applyOrganizedMemory(
        body?.threadKey,
        body?.text,
        body?.signature,
        body?.notes,
      );
    }
    if (action === 'ai-memory-organize-undo') {
      return await this._reception.undoOrganizedMemory(body?.threadKey);
    }
    if (action === 'ai-call-handle') {
      return await this._reception.handleCall(body?.callId, body?.handled === true, body?.note);
    }
    if (action === 'ai-call-note') {
      return await this._reception.noteCall(body?.callId, body?.note);
    }
    throw new Error('未知的软电话操作。');
  }

  /**
   * 卸载清理：关闭音频桥、解绑监听并挂断仍活动的实时通话。
   * @returns {Promise<void>} 清理尝试结束后 resolve。
   */
  async dispose() {
    this._mediaBridge.close();
    for (const timer of this._pendingAutoAnswers.values()) {
      clearTimeout(timer);
    }
    this._pendingAutoAnswers.clear();
    this._notifier.off('sms', this._onSms);
    this._notifier.off('missed-call', this._onMissedCall);
    this._notifier.off('incoming-call', this._onIncomingCall);
    this._notifier.off('live-call', this._onLiveCall);
    try {
      await this._reception.dispose();
    } catch {
      // 清理尽力而为。
    }
    try {
      await this._contacts.dispose();
    } catch {
      // 清理尽力而为。
    }
    for (const call of this._notifier.getLiveCalls()) {
      try {
        await this._notifier.hangupLiveCall(call.callId);
      } catch {
        // 卸载路径尽力而为。
      }
    }
  }
}

export function createPhoneStateHandler(phone) {
  return async (request) => {
    if (request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { allow: 'GET' } });
    }
    try {
      return jsonResponse(await phone.state());
    } catch (error) {
      return jsonResponse({ ok: false, error: errorText(error) }, 500);
    }
  };
}

export function createPhoneActionHandler(phone) {
  return async (request) => {
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { allow: 'POST' } });
    }
    try {
      const body = await request.json();
      return jsonResponse(await phone.action(body));
    } catch (error) {
      return jsonResponse({ ok: false, error: errorText(error) }, 400);
    }
  };
}

export function createPhoneAudioSendHandler(phone) {
  return async (request) => {
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { allow: 'POST' } });
    }
    try {
      return jsonResponse(await phone.sendAudio(await request.json()));
    } catch (error) {
      return jsonResponse({ ok: false, error: errorText(error) }, 400);
    }
  };
}

export function createPhoneAudioReceiveHandler(phone) {
  return async (request) => {
    if (request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { allow: 'GET' } });
    }
    try {
      const url = new URL(request.url);
      return jsonResponse(await phone.receiveAudio(url.searchParams.get('callId') || ''));
    } catch (error) {
      return jsonResponse({ ok: false, error: errorText(error) }, 400);
    }
  };
}
