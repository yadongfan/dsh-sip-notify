// 来电自动接听协调器：只管理「何时接、是否等待、计时器生命周期」，
// 具体接听动作与 AI 接待编排仍由 SipPhoneService / AiReceptionService 负责。
//
// 边界：不读配置、不访问磁盘、不直接碰 SIP 栈；所有 I/O 通过注入依赖完成，
// 因而计时器清理和重复接听保护可以独立测试。
import { autoAnswerDelayMs } from '../../ai/policy/policy.js';
import { errorText } from '../../core/errors/error-text.js';

export class AiAutoAnswerCoordinator {
  constructor({
    getConfig,
    notifier,
    reception,
    isAiMode,
    loadContacts,
    answer,
    log = () => {},
  }) {
    this._getConfig = getConfig;
    this._notifier = notifier;
    this._reception = reception;
    this._isAiMode = isAiMode;
    this._loadContacts = loadContacts;
    this._answer = answer;
    this._log = log;
    this._answering = new Set();
    // 实时通话模式开启「无人接听自动转 AI」时，每通等待中的来电对应一个定时器；
    // 接听/拒接/挂断/结束或切换模式时清除。AI 模式本身始终立即接听，不走延迟。
    this._pending = new Map();
  }

  onIncomingCall(call) {
    void this._maybeAutoAnswer(call);
  }

  onLiveCall(call) {
    if (call?.callId && call.state !== 'ringing') {
      this._clearPending(call.callId);
    }
  }

  dispose() {
    for (const timer of this._pending.values()) {
      clearTimeout(timer);
    }
    this._pending.clear();
  }

  /** 取消指定来电的延迟自动接听（手动接听、拒接、挂断或振铃结束时调用）。 */
  clear(callId) {
    this._clearPending(callId);
  }

  _clearPending(callId) {
    const timer = this._pending.get(callId);
    if (timer) {
      clearTimeout(timer);
      this._pending.delete(callId);
    }
  }

  _effectiveConfig(config) {
    return { ...config, aiModeEnabled: this._isAiMode(config) };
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
    const effective = this._effectiveConfig(config);
    const immediate = this._reception.shouldAutoAnswer(effective, call);
    const delayed = !immediate && this._reception.shouldDelayedAutoAnswer(effective, call);
    if (!immediate && !delayed) return;
    this._clearPending(call.callId);
    if (delayed) {
      const delayMs = autoAnswerDelayMs(effective);
      if (delayMs <= 0) return;
      const timer = setTimeout(() => {
        this._pending.delete(call.callId);
        void this._autoAnswerNow(call.callId, 'delayed');
      }, delayMs);
      this._pending.set(call.callId, timer);
      return;
    }
    await this._autoAnswerNow(call.callId, 'immediate');
  }

  async _autoAnswerNow(callId, trigger = 'immediate') {
    if (this._answering.has(callId)) return;
    this._answering.add(callId);
    try {
      await this._loadContacts();
      let config;
      try {
        config = this._getConfig();
      } catch (error) {
        this._log(`AI 自动接听读取配置失败：${errorText(error)}`);
        return;
      }
      const effective = this._effectiveConfig(config);
      const live = this._notifier.getLiveCalls().find((item) => item.callId === callId);
      if (!live || live.state !== 'ringing') return;
      // 等待期间设置可能被改（切换模式、关闭延迟、调整范围）；到点前按最新配置再判定一次。
      // 立即接听要求当前仍是 AI 模式；延迟转接要求当前已回到实时通话模式且开关仍开启，
      // 避免用户切回实时通话后仍被旧计时接听，或切到 AI 模式后延迟路径重复接听。
      const allowed = trigger === 'delayed'
        ? this._reception.shouldDelayedAutoAnswer(effective, live)
        : this._reception.shouldAutoAnswer(effective, live);
      if (!allowed) return;
      await this._answer({ callId, mode: 'ai' });
    } catch (error) {
      this._log(`AI 自动接听失败：${errorText(error)}`);
    } finally {
      this._answering.delete(callId);
    }
  }
}
