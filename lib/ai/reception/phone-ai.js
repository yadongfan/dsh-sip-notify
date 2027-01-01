// AI 电话组件：把 AI 接待、会话存储、自动接听、机主/短信开关与联系人 AI 开关
// 从基础软电话服务中分离出来。
//
// 边界：本模块可以依赖 AI 接待、语音适配与基础电话原语；基础 SIP 层（telephony/sip、
// telephony/media、telephony/phone 的 service.js）不反向 import 本模块。组合根创建
// 本适配器并注入 SipPhoneService，通过 phone.setAi(adapter) 挂接。
//
// 组件启停：适配器只由 AI 功能行在基础运行时存活时创建；行停用或基础行停用时适配器被
// 摘除并 dispose，因此本模块存在即表示 AI 功能组件处于启用状态。

import { errorText } from '../../core/errors/error-text.js';
import { AiReceptionService } from './reception.js';
import { AiSessionStore } from './session-store.js';
import {
  addPeerText,
  autoAnswerDelayMs,
  isOwnerPeer,
  peerList,
  removePeerText,
} from '../policy/policy.js';
import { conditionTelephonyAudio, pcm16To8k } from '../../telephony/media/audio.js';
import { captureReply } from '../../telephony/media/reply-capture.js';
import { synthesizeAudioSource, transcribeReply } from '../../speech/providers/dsh-speech.js';
import { AiAutoAnswerCoordinator } from './auto-answer.js';

const SIP_USER_RE = /^[0-9A-Za-z_.+*-]{1,64}$/;
const AI_ACTIONS = new Set([
  'set-ai-mode',
  'set-ai-sms',
  'set-ai-owner',
  'set-ai-phone',
  'takeover',
  'ai-thread-read',
  'ai-memory-add',
  'ai-memory-update',
  'ai-memory-delete',
  'ai-memory-organize',
  'ai-memory-organize-apply',
  'ai-memory-organize-undo',
  'ai-call-handle',
  'ai-call-note',
  'ai-workspace-sync',
]);

export class AiPhoneAdapter {
  /**
   * @param {{ ctx: object, getConfig: () => object, notifier: object, phone: object, log?: (message: string) => void }} deps
   */
  constructor({ ctx, getConfig, notifier, phone, log = () => {} }) {
    this._ctx = ctx;
    this._getConfig = getConfig;
    this._notifier = notifier;
    this._phone = phone;
    this._log = log;
    this._disposed = false;
    // 模式切换优先写回配置；写回失败或宿主未即时反映时用内存覆盖保证本次运行生效。
    this._modeOverride = null;
    this._onSms = (message) => {
      if (typeof this._reception?.onSms !== 'function') return;
      try {
        Promise.resolve(this._reception.onSms(message)).catch((error) => {
          this._log(`处理 AI 短信失败：${errorText(error)}`);
        });
      } catch (error) {
        this._log(`处理 AI 短信失败：${errorText(error)}`);
      }
    };
    this._store = new AiSessionStore({ getConfig: () => this._effectiveConfig(), log });
    this._reception = new AiReceptionService({
      ctx,
      getConfig: () => this._effectiveConfig(),
      notifier,
      store: this._store,
      log,
      contactFor: (peer) => this._phone._contactForPeer(peer),
      phoneBlockedFor: (peer) => this._phoneBlocked(peer),
      sendSms: (params) => this._notifier.sendSms(params),
      isAiSmsEnabled: (peer) => this.isAiSmsEnabled(peer),
    });
    this._autoAnswer = new AiAutoAnswerCoordinator({
      getConfig: () => this._effectiveConfig(),
      notifier,
      reception: this._reception,
      isAiMode: (config) => this._aiModeEnabled(config),
      loadContacts: () => this._phone._loadContacts(),
      answer: (options) => this.answer(options),
      log,
    });
    this._onIncomingCall = (call) => {
      this._autoAnswer.onIncomingCall(call);
    };
    this._onLiveCall = (call) => this._autoAnswer.onLiveCall(call);
    notifier.on('sms', this._onSms);
    notifier.on('incoming-call', this._onIncomingCall);
    notifier.on('live-call', this._onLiveCall);
  }

  /** 供状态快照与兼容访问的内部对象。 */
  get store() { return this._store; }
  set store(value) { this._store = value; }
  get reception() { return this._reception; }
  get autoAnswer() { return this._autoAnswer; }
  get revision() { return this._store.revision; }

  /** 适配器存活且未销毁时即视为启用（行开关由组合包控制加载/卸载）。 */
  _enabled() {
    return !this._disposed;
  }

  /** 合并运行期配置覆盖并应用 AI 模式内存覆盖后的有效配置。 */
  _effectiveConfig() {
    const config = this._phone._effectiveConfig();
    return { ...config, aiModeEnabled: this._aiModeEnabled(config) };
  }

  /** AI 模式是否开启。 */
  _aiModeEnabled(config) {
    return this._modeOverride === null ? config.aiModeEnabled === true : this._modeOverride === true;
  }

  /** 号码是否被联系人页的「AI 电话」开关单独关闭。 */
  _phoneBlocked(peer) {
    try {
      return this._phone._contacts.phoneBlocked(String(peer || '').trim());
    } catch {
      return false;
    }
  }

  /** 为合并后的联系人补上三个 AI 开关；组件关闭时全部为 false。 */
  decorateContacts(list, config) {
    let aiSmsPeers = {};
    let aiPhonePeers = {};
    try {
      const snapshot = this._phone._contacts.snapshot();
      aiSmsPeers = snapshot.aiSmsPeers || {};
      aiPhonePeers = snapshot.aiPhonePeers || {};
    } catch {
      // 联系人尚未加载时按未开启处理。
    }
    const scope = config?.aiAnswerScope || 'all';
    const allowlist = peerList(config?.aiAnswerAllowlist);
    return (Array.isArray(list) ? list : []).map((contact) => {
      const number = contact.number;
      const owner = isOwnerPeer(config, number);
      const blocked = aiPhonePeers?.[number]?.enabled === false;
      const phone = owner
        || allowlist.includes(number)
        || (scope === 'allowlist' ? false : !blocked);
      const sms = owner || aiSmsPeers?.[number]?.enabled === true || aiSmsPeers?.[number] === true;
      return { ...contact, aiOwnerEnabled: owner, aiPhoneEnabled: phone, aiSmsEnabled: sms };
    });
  }

  /** 联系人缓存签名：AI 配置变化会改变联系人卡片上的开关显示。 */
  contactsSignature(config) {
    let aiSmsPeers = {};
    let aiPhonePeers = {};
    try {
      const snapshot = this._phone._contacts.snapshot();
      aiSmsPeers = snapshot.aiSmsPeers || {};
      aiPhonePeers = snapshot.aiPhonePeers || {};
    } catch {
      // 忽略尚未加载的快照。
    }
    return JSON.stringify([
      config?.aiOwnerPeers || '',
      config?.aiAnswerScope || '',
      config?.aiAnswerAllowlist || '',
      aiSmsPeers,
      aiPhonePeers,
    ]);
  }

  /** 给振铃中的来电补上 AI 自动接听/延迟转接标记；组件关闭时不标记。 */
  decorateLiveCalls(live, config) {
    const effectiveConfig = { ...config, aiModeEnabled: this._aiModeEnabled(config) };
    return live.map((call) => {
      if (call?.direction !== 'inbound' || call?.state !== 'ringing') return call;
      if (this._reception.shouldAutoAnswer(effectiveConfig, call)) {
        return { ...call, aiAutoAnswer: true, aiAutoAnswerDelayMs: 0 };
      }
      if (this._reception.shouldDelayedAutoAnswer(effectiveConfig, call)) {
        const delayMs = autoAnswerDelayMs(effectiveConfig);
        if (delayMs > 0) {
          return { ...call, aiAutoAnswer: true, aiAutoAnswerDelayMs: delayMs };
        }
      }
      return call;
    });
  }

  /** 生成状态快照中的 AI 字段；组件关闭时返回空会话与 false 开关。 */
  async stateContribution({ section, threadOffset, threadLimit, threadKey, callOffset, callLimit }) {
    let config;
    try {
      config = this._effectiveConfig();
    } catch {
      config = {};
    }
    const enabled = !this._disposed;
    const aiModeEnabled = enabled && this._aiModeEnabled(config);
    const base = {
      aiModeEnabled,
      aiAnswerScope: config?.aiAnswerScope || 'all',
      aiAnswerAllowlist: config?.aiAnswerAllowlist || '',
      aiOwnerPeers: config?.aiOwnerPeers || '',
      aiPhonePeers: enabled ? this._phone._contacts.aiPhonePeers() : {},
      aiSmsPeers: enabled ? this._phone._contacts.aiSmsPeers() : {},
      aiUnread: 0,
      aiThreads: [],
      aiThreadsPage: { offset: 0, limit: threadLimit, total: 0, hasMore: false },
      aiThreadDetail: null,
      aiRevision: enabled ? this._store.revision : 0,
    };
    if (!enabled) return base;
    let aiView = null;
    let aiUnread = 0;
    try {
      if (section === 'overview' || section === 'aiThreads' || section === 'aiThread') {
        aiView = await this._reception.stateView({
          threadOffset: section === 'aiThread' ? 0 : threadOffset,
          threadLimit: section === 'aiThread' ? 1 : threadLimit,
          threadKey,
          callOffset,
          callLimit,
        });
        aiUnread = Number(aiView?.unread) || 0;
      } else {
        aiUnread = await this._reception.unreadCount();
      }
    } catch (error) {
      this._log(`读取 AI 会话失败：${errorText(error)}`);
    }
    return {
      ...base,
      aiUnread,
      aiThreads: aiView?.threads || [],
      aiThreadsPage: aiView?.threadsPage || base.aiThreadsPage,
      aiThreadDetail: aiView?.detail || null,
      aiRevision: this._store.revision,
    };
  }

  /** 取消指定来电的延迟自动接听（手动接听/拒接/挂断时由基础服务调用）。 */
  clearAutoAnswer(callId) {
    this._autoAnswer.clear(callId);
  }

  /** AI 外呼：TTS 播报文本并采集回复转写。 */
  async dial({ number, alias, message } = {}) {
    const config = this._phone._effectiveConfig();
    const target = await this._phone._resolveTarget(config, { number, alias });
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

  /** AI 接听：Host 侧播报问候语、录音转写，完成后自动挂断。 */
  async answer({ callId } = {}) {
    if (typeof callId !== 'string' || !callId) {
      throw new Error('缺少来电标识。');
    }
    this._autoAnswer.clear(callId);
    const call = await this._notifier.answerIncoming(callId, { ai: true });
    await this._phone._loadContacts();
    this._reception.startAiCall({ callId, call });
    return { ok: true, mode: 'ai', call };
  }

  /** 切换 AI 模式（是否自动接听），写回插件配置 aiModeEnabled。 */
  async setMode(enabled) {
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
      this._autoAnswer.dispose();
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
            this._autoAnswer.onIncomingCall(call);
          }
        }
      } catch (error) {
        this._log(`切换 AI 模式后处理来电失败：${errorText(error)}`);
      }
    }
    return { ok: true, aiModeEnabled: value, persisted, ...(warning ? { warning } : {}) };
  }

  /** 联系人改号后迁移机主与 AI 电话白名单配置。 */
  async _rewriteContactAiConfig(fromNumber, toNumber) {
    const config = this._effectiveConfig();
    const currentOwner = config.aiOwnerPeers || '';
    const currentAllow = config.aiAnswerAllowlist || '';
    const ownerMembers = peerList(currentOwner);
    const allowMembers = peerList(currentAllow);
    const hadOwner = ownerMembers.includes(fromNumber);
    const hadAllow = allowMembers.includes(fromNumber);
    let nextOwner = currentOwner;
    let nextAllow = currentAllow;
    if (toNumber) {
      if (hadOwner) {
        nextOwner = addPeerText(removePeerText(currentOwner, fromNumber), toNumber);
      } else if (ownerMembers.includes(toNumber)) {
        nextOwner = removePeerText(currentOwner, toNumber);
      }
      if (hadAllow) {
        nextAllow = addPeerText(removePeerText(currentAllow, fromNumber), toNumber);
      } else if (allowMembers.includes(toNumber)) {
        nextAllow = removePeerText(currentAllow, toNumber);
      }
    } else {
      if (hadOwner) nextOwner = removePeerText(currentOwner, fromNumber);
      if (hadAllow) nextAllow = removePeerText(currentAllow, fromNumber);
    }
    const patch = {};
    if (nextOwner !== currentOwner) patch.aiOwnerPeers = nextOwner;
    if (nextAllow !== currentAllow) patch.aiAnswerAllowlist = nextAllow;
    if (Object.keys(patch).length === 0) return { persisted: true };
    return await this._phone._persistConfigFields(patch);
  }

  /** 联系人改号/删除时同步 AI 接管配置；组件关闭时不做任何写回。 */
  async onContactRenamed(fromNumber, toNumber) {
    return await this._rewriteContactAiConfig(fromNumber, toNumber);
  }

  /** 联系人删除时清除机主与 AI 电话白名单配置。 */
  async onContactDeleted(number) {
    return await this._rewriteContactAiConfig(number, '');
  }

  /** 查询号码是否开启 AI 接管短信；组件关闭时恒为 false。 */
  async isAiSmsEnabled(peer) {
    await this._phone._loadContacts();
    const number = String(peer || '').trim();
    if (!number) return false;
    try {
      if (isOwnerPeer(this._effectiveConfig(), number)) return true;
    } catch {
      // 配置暂时不可读时退回按号码存储的开关。
    }
    return this._phone._contacts.aiSmsEnabled(number);
  }

  /** 单独切换号码的 AI 接管短信开关。 */
  async setAiSms(number, enabled) {
    if (typeof enabled !== 'boolean') {
      throw new Error('AI 接管短信开关必须是布尔值。');
    }
    const numberText = typeof number === 'string' ? number.trim() : '';
    if (!enabled && numberText && SIP_USER_RE.test(numberText)) {
      let owner = false;
      try {
        owner = isOwnerPeer(this._effectiveConfig(), numberText);
      } catch {
        owner = false;
      }
      if (owner) {
        throw new Error('机主号码始终由 AI 接管短信；如需关闭，请先关闭该号码的「机主」开关。');
      }
    }
    const result = await this._phone._contacts.setAiSms(number, enabled);
    return { ok: true, ...result };
  }

  /** 切换号码的「机主」开关。 */
  async setAiOwner(number, enabled) {
    const peer = String(number ?? '').trim();
    if (!SIP_USER_RE.test(peer)) {
      throw new Error('号码格式无效：只支持 SIP 用户部分字符（最长 64 个字符）。');
    }
    if (typeof enabled !== 'boolean') {
      throw new Error('机主开关必须是布尔值。');
    }
    await this._phone._loadContacts();
    const config = this._effectiveConfig();
    const current = config.aiOwnerPeers || '';
    const next = enabled ? addPeerText(current, peer) : removePeerText(current, peer);
    const result = next === current
      ? { persisted: true }
      : await this._phone._persistConfigFields({ aiOwnerPeers: next });
    if (enabled) {
      // 成为机主后不受按号码的「AI 电话」关闭覆盖。
      try {
        await this._phone._contacts.setPhoneBlocked(peer, false);
      } catch (error) {
        this._log(`清除 AI 电话覆盖失败：${errorText(error)}`);
      }
    }
    return { ok: true, number: peer, enabled, ...result };
  }

  /** 切换号码的「AI 电话」开关。 */
  async setAiPhone(number, enabled) {
    const peer = String(number ?? '').trim();
    if (!SIP_USER_RE.test(peer)) {
      throw new Error('号码格式无效：只支持 SIP 用户部分字符（最长 64 个字符）。');
    }
    if (typeof enabled !== 'boolean') {
      throw new Error('AI 电话开关必须是布尔值。');
    }
    await this._phone._loadContacts();
    const config = this._effectiveConfig();
    if (isOwnerPeer(config, peer)) {
      throw new Error('机主号码始终由 AI 接听电话；如需关闭，请先关闭该号码的「机主」开关。');
    }
    const scope = config.aiAnswerScope || 'all';
    const current = config.aiAnswerAllowlist || '';
    const next = enabled ? addPeerText(current, peer) : removePeerText(current, peer);
    const patch = {};
    if (next !== current || scope === 'allowlist') {
      patch.aiAnswerAllowlist = next;
    }
    const result = Object.keys(patch).length > 0
      ? await this._phone._persistConfigFields(patch)
      : { persisted: true };
    try {
      await this._phone._contacts.setPhoneBlocked(peer, enabled !== true);
    } catch (error) {
      this._log(`保存 AI 电话覆盖失败：${errorText(error)}`);
    }
    return { ok: true, number: peer, enabled, scope, ...result };
  }

  /** 启动/手动回填 AI 通话到配置的 DSH 工作区。 */
  async syncWorkspace() {
    await this._phone._loadContacts();
    return await this._reception.syncWorkspaceSessions();
  }

  /** 统一处理 AI 专属动作；非 AI 动作返回 null 交回基础服务。 */
  async action(body) {
    const action = body?.action;
    if (!AI_ACTIONS.has(action)) return null;
    if (action === 'set-ai-mode') {
      return await this.setMode(body?.enabled === true);
    }
    if (action === 'set-ai-sms') {
      return await this.setAiSms(body?.number, body?.enabled);
    }
    if (action === 'set-ai-owner') {
      return await this.setAiOwner(body?.number, body?.enabled);
    }
    if (action === 'set-ai-phone') {
      return await this.setAiPhone(body?.number, body?.enabled);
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
    if (action === 'ai-workspace-sync') {
      return await this._reception.syncWorkspaceSessions();
    }
    return null;
  }

  /** 卸载清理：解绑监听、取消计时器并释放 AI 接待运行。 */
  async dispose() {
    this._disposed = true;
    this._autoAnswer.dispose();
    this._notifier.off('sms', this._onSms);
    this._notifier.off('incoming-call', this._onIncomingCall);
    this._notifier.off('live-call', this._onLiveCall);
    try {
      await this._reception.dispose();
    } catch {
      // 清理尽力而为。
    }
  }
}

/** 创建并挂接 AI 电话适配器；测试与组合根都通过这里接入，基础服务无需 import AI 实现。 */
export function attachAiPhone(phone, { ctx, getConfig, notifier, log = () => {} }) {
  const ai = new AiPhoneAdapter({ ctx, getConfig, notifier, phone, log });
  phone.setAi(ai);
  return ai;
}

/** 测试便捷入口：复用 SipPhoneService 已保存的依赖挂接 AI 适配器。 */
export function attachAiPhoneToPhone(phone) {
  return attachAiPhone(phone, {
    ctx: phone._ctx,
    getConfig: phone._getConfig,
    notifier: phone._notifier,
    log: phone._log,
  });
}
