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
import {
  conditionTelephonyAudio,
  pcm16To8k,
} from '../media/audio.js';
import { captureReply } from '../media/reply-capture.js';
import {
  synthesizeAudioSource,
  transcribeReply,
} from '../speech/dsh-speech.js';
import { CallMediaBridge } from './media-bridge.js';

const SIP_USER_RE = /^[0-9A-Za-z_.+*-]{1,64}$/;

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
  constructor({ ctx, getConfig, notifier, callLogger = null, log = () => {} }) {
    this._ctx = ctx;
    this._getConfig = getConfig;
    this._notifier = notifier;
    this._callLogger = callLogger;
    this._log = log;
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

  _resolveTarget(config, { number, alias }) {
    if (alias !== undefined && alias !== null && String(alias).trim() !== '') {
      return resolveTarget(config, String(alias).trim());
    }
    const raw = String(number ?? '').trim();
    if (!SIP_USER_RE.test(raw)) {
      throw new Error('号码格式无效：只支持 SIP 用户部分字符（最长 64 个字符）。');
    }
    const matched = Object.entries(config.recipients).find(([, value]) => value === raw);
    return { alias: matched ? matched[0] : '', number: raw };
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
    const live = this._notifier.getLiveCalls();
    return {
      ok: true,
      live,
      incoming: live.filter((call) => call.direction === 'inbound' && call.state === 'ringing'),
      contacts: Object.entries(config.recipients).map(([alias, number]) => ({ alias, number })),
      messages: this._mergeMessages(storedMessages),
      calls,
      missed: this._missedCalls.map((item) => ({ ...item })),
      registration: typeof this._notifier.getRegistrationState === 'function'
        ? this._notifier.getRegistrationState()
        : null,
      features: {
        inbound: config.inboundEnabled,
        sms: config.smsEnabled,
      },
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
    const target = this._resolveTarget(config, { number, alias });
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
    const call = await this._notifier.answerIncoming(callId, { ai: mode === 'ai' });
    if (mode === 'ai') {
      void this._runAiInbound(callId);
      return { ok: true, mode: 'ai', call };
    }
    return { ok: true, mode: 'softphone', call };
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
    const target = this._resolveTarget(config, { number: to, alias });
    const message = await this._notifier.sendSms({ target, text });
    return { ok: true, message };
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
    throw new Error('未知的软电话操作。');
  }

  /**
   * 卸载清理：关闭音频桥、解绑监听并挂断仍活动的实时通话。
   * @returns {Promise<void>} 清理尝试结束后 resolve。
   */
  async dispose() {
    this._mediaBridge.close();
    this._notifier.off('sms', this._onSms);
    this._notifier.off('missed-call', this._onMissedCall);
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
