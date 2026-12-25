// AI 短信编排：按号码的「AI 接管短信」开关，把入站短信交给客户接待 LLM 或机主 DSH 会话，
// 并把往来记录写入同一个会话线程，让电话、短信与机主任务共享记忆。
//
// 边界：
// - 开关由联系人存储持有（联系人表单 / 短信面板设置）；未开启的号码只记呼叫日志，不进入 AI 线程。
// - 同一号码的入站短信串行处理，轮到本条时才写入线程，避免并发回复乱序或后续短信提前进入模型历史。
// - 模型失败/超时时发送固定兜底短信（source=system），它不进入后续模型历史，避免污染对话。
// - 机主短信复用 OwnerAgentSession，与机主电话共用 aiOwnerSessionMode 与 DSH 权限边界。

import { errorText } from '../../core/errors/error-text.js';
import { isOwnerPeer } from '../policy/policy.js';
import { buildCustomerMemoryBlock } from '../memory/customer-memory.js';
import {
  buildCustomerSmsSystemPrompt,
  chatComplete,
  parseReply,
  resolveChatRoute,
  speakable,
  turnsToMessages,
} from './chat.js';
import {
  AI_DEFAULTS,
  AI_SMS_FALLBACK_TEXT,
  AI_SMS_OWNER_FALLBACK_TEXT,
} from './defaults.js';
import { buildAiSessionTitle } from './ai-workspace.js';
import { OwnerAgentSession } from './owner-agent.js';
import { ensureThread, newId, refreshThreadUnread } from './session-store.js';

const SMS_THREAD_LIMIT = 100;
const SMS_HISTORY_LIMIT = 12;
const SMS_CONTEXT_CHARS = 1200;
const CUSTOMER_REPLY_TIMEOUT_MS = 30000;
const OWNER_REPLY_TIMEOUT_MS = 60000;

function cleanMessage(message) {
  if (!message || typeof message !== 'object') return null;
  const id = typeof message.id === 'string' ? message.id.trim() : '';
  const peer = typeof message.peer === 'string' ? message.peer.trim() : '';
  const text = typeof message.text === 'string' ? message.text.trim() : '';
  if (!id || !peer || !text) return null;
  const direction = message.direction === 'out' ? 'out' : 'in';
  const at = typeof message.timestamp === 'string' && message.timestamp
    ? message.timestamp
    : new Date().toISOString();
  return { id, peer, text, direction, at };
}

/** 短信回复长度上限：AI 字数设置与短信通道 smsMaxChars 取较小值，发送前就截断。 */
export function smsReplyLimit(config) {
  const configured = Number(config?.aiSmsReplyMaxChars);
  const replyLimit = Number.isFinite(configured) && configured > 0
    ? Math.trunc(configured)
    : AI_DEFAULTS.aiSmsReplyMaxChars;
  const channel = Number(config?.smsMaxChars);
  const channelLimit = Number.isFinite(channel) && channel > 0 ? Math.trunc(channel) : 1000;
  return Math.max(1, Math.min(replyLimit, channelLimit));
}

// 机主新会话首条短信附带近期往来摘要，让新 DSH 会话也知道之前短信里聊过什么。
function buildOwnerSmsContext(sms, excludeId) {
  const rows = [];
  for (const item of Array.isArray(sms) ? sms : []) {
    if (!item || !item.text || item.id === excludeId || item.source === 'system') continue;
    const who = item.role === 'caller' ? '机主' : 'AI';
    rows.push(`${who}：${item.text}`);
  }
  const picked = [];
  let total = 0;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (picked.length > 0 && total + row.length > SMS_CONTEXT_CHARS) break;
    picked.unshift(row);
    total += row.length + 1;
  }
  return picked.join('\n');
}

export class AiSmsService {
  /**
   * @param {{ ctx: object, getConfig: () => object, store: object, contactFor?: Function,
   *   isAiSmsEnabled?: (peer: string) => Promise<boolean>|boolean,
   *   sendSms?: (params: { target: { number: string }, text: string }) => Promise<object>,
   *   log?: (message: string) => void }} deps 依赖；未装配 sendSms/isAiSmsEnabled 时安全降级为不处理。
   */
  constructor({
    ctx,
    getConfig,
    store,
    contactFor = null,
    isAiSmsEnabled = null,
    sendSms = null,
    log = () => {},
  }) {
    this._ctx = ctx;
    this._getConfig = getConfig;
    this._store = store;
    this._contactFor = typeof contactFor === 'function' ? contactFor : () => null;
    this._isAiSmsEnabled = typeof isAiSmsEnabled === 'function' ? isAiSmsEnabled : null;
    this._sendSms = typeof sendSms === 'function' ? sendSms : null;
    this._log = log;
    this._queues = new Map();
    this._ownerSessions = new Map();
    // 记录本服务正在发送的回复（peer → [{ text, source }]），使 sendSms 同步 emit 的
    // outbound 事件能被识别为 AI 或兜底回复，而不是误记为人工短信。
    this._pendingOut = new Map();
    this._disposed = false;
  }

  _config() {
    try {
      return this._getConfig() || {};
    } catch {
      return {};
    }
  }

  _contactForPeer(peer) {
    try {
      return this._contactFor(String(peer || '')) || null;
    } catch {
      return null;
    }
  }

  /**
   * 接收 SIP MESSAGE 事件。返回的 Promise 在本条入站短信的 AI 处理（含回复发送）结束后 resolve；
   * 上层事件监听不 await 它，因此不会阻塞 SIP 栈。
   * @param {object} message SIP 短信事件。
   * @returns {Promise<void>} 处理完成。
   */
  onSms(message) {
    const msg = cleanMessage(message);
    if (!msg || this._disposed) return Promise.resolve();
    return this._accept(msg).catch((error) => {
      this._log(`处理 AI 短信失败：${errorText(error)}`);
    });
  }

  async _accept(msg) {
    // 同步消费 pending：sendSms 会在内部同步 emit('sms')，必须先于任何 await 识别出站来源。
    const source = msg.direction === 'out'
      ? (this._consumePendingOut(msg.peer, msg.text) || 'manual')
      : 'inbound';
    if (!this._sendSms || !this._isAiSmsEnabled) return;
    let enabled = false;
    try {
      enabled = (await this._isAiSmsEnabled(msg.peer)) === true;
    } catch (error) {
      this._log(`读取 AI 接管短信开关失败：${errorText(error)}`);
      return;
    }
    if (!enabled) return;
    const config = this._config();
    const owner = isOwnerPeer(config, msg.peer);
    if (msg.direction === 'out') {
      await this._record(msg, source, owner, config);
      return;
    }
    // 入站短信按号码串行排队；轮到本条时才写入线程并生成回复。
    const previous = this._queues.get(msg.peer) || Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      if (this._disposed) return;
      const currentConfig = this._config();
      const isOwner = isOwnerPeer(currentConfig, msg.peer);
      const inserted = await this._record(msg, 'inbound', isOwner, currentConfig);
      if (!inserted) return;
      await this._reply(msg, isOwner);
    });
    const tracked = task.catch((error) => {
      this._log(`AI 短信回复失败：${errorText(error)}`);
    });
    this._queues.set(msg.peer, tracked);
    try {
      await tracked;
    } finally {
      if (this._queues.get(msg.peer) === tracked) this._queues.delete(msg.peer);
    }
  }

  _consumePendingOut(peer, text) {
    const list = this._pendingOut.get(peer);
    if (!Array.isArray(list) || list.length === 0) return '';
    const index = list.findIndex((item) => item.text === text);
    if (index < 0) return '';
    const [item] = list.splice(index, 1);
    if (list.length === 0) this._pendingOut.delete(peer);
    return item.source || 'ai';
  }

  _dropPendingOut(peer, text) {
    const list = this._pendingOut.get(peer);
    if (!Array.isArray(list)) return;
    const index = list.findIndex((item) => item.text === text);
    if (index >= 0) list.splice(index, 1);
    if (list.length === 0) this._pendingOut.delete(peer);
  }

  async _record(msg, source, owner, config) {
    let inserted = false;
    const contact = this._contactForPeer(msg.peer);
    const key = owner ? `owner:${msg.peer}` : msg.peer;
    const displayName = contact?.name || (owner ? `机主 · ${msg.peer}` : msg.peer);
    await this._store.mutate((data) => {
      const thread = ensureThread(data, { key, displayName, kind: owner ? 'owner' : 'customer' });
      if (contact) {
        if (!thread.profile.name && contact.name) thread.profile.name = contact.name;
        if (!thread.profile.organization && contact.organization) thread.profile.organization = contact.organization;
      }
      if (owner && !thread.profile.name) thread.profile.name = '机主';
      thread.sms = Array.isArray(thread.sms) ? thread.sms : [];
      if (thread.sms.some((item) => item.id === msg.id)) return;
      thread.sms.push({
        id: msg.id,
        role: msg.direction === 'in' ? 'caller' : 'ai',
        text: msg.text,
        at: msg.at,
        source,
      });
      if (thread.sms.length > SMS_THREAD_LIMIT) {
        thread.sms.splice(0, thread.sms.length - SMS_THREAD_LIMIT);
      }
      refreshThreadUnread(thread);
      inserted = true;
    });
    return inserted;
  }

  async _reply(msg, owner) {
    const config = this._config();
    try {
      if (owner) await this._replyAsOwner(msg, config);
      else await this._replyAsCustomer(msg, config);
    } catch (error) {
      if (this._disposed) return;
      this._log(`AI 短信回复失败（${owner ? '机主' : '客户'} ${msg.peer}）：${errorText(error)}`);
      await this._sendReply(
        msg.peer,
        owner ? AI_SMS_OWNER_FALLBACK_TEXT : AI_SMS_FALLBACK_TEXT,
        config,
        'system',
      ).catch((sendError) => {
        this._log(`发送 AI 短信兜底回复失败：${errorText(sendError)}`);
      });
    }
  }

  async _replyAsCustomer(msg, config) {
    await this._store.load();
    const snapshot = this._store.snapshot();
    const thread = snapshot.threads.find((item) => item.key === msg.peer) || null;
    if (!thread) throw new Error('客户会话不存在。');
    const route = resolveChatRoute(this._ctx, config);
    const history = (Array.isArray(thread.sms) ? thread.sms : [])
      .filter((item) => item && item.text && item.source !== 'system'
        && (item.role === 'caller' || item.role === 'ai'))
      .slice(-SMS_HISTORY_LIMIT)
      .map((item) => ({ role: item.role, text: item.text }));
    if (!history.some((item) => item.role === 'caller' && item.text === msg.text)) {
      history.push({ role: 'caller', text: msg.text });
    }
    const messages = turnsToMessages(history, route);
    // 长期记忆与通话概要注入系统提示；短信往来本身由 messages 历史带入，不重复写入。
    const memoryBlock = buildCustomerMemoryBlock(thread, '', { includeSms: false });
    const system = buildCustomerSmsSystemPrompt(config, memoryBlock);
    const raw = await chatComplete({
      ctx: this._ctx,
      config,
      system,
      messages,
      timeoutMs: CUSTOMER_REPLY_TIMEOUT_MS,
      temperature: 0.4,
    });
    const reply = parseReply(raw, smsReplyLimit(config)).reply;
    await this._sendReply(msg.peer, reply, config, 'ai');
  }

  async _replyAsOwner(msg, config) {
    const peer = msg.peer;
    const contact = this._contactForPeer(peer);
    const titleName = contact?.name || `机主 · ${peer}`;
    let entry = this._ownerSessions.get(peer);
    if (!entry) {
      const agent = new OwnerAgentSession({ ctx: this._ctx, store: this._store, log: this._log });
      await agent.open(config, { title: buildAiSessionTitle(titleName, peer) });
      entry = { agent, contextSent: false };
      this._ownerSessions.set(peer, entry);
    }
    let context = '';
    // 新建的 DSH 会话（含 new 模式与 single 模式首次建立）附带近期短信摘要；续用会话不需要。
    if (!entry.agent.resumed && !entry.contextSent) {
      await this._store.load();
      const snapshot = this._store.snapshot();
      const thread = snapshot.threads.find((item) => item.key === `owner:${peer}`);
      context = buildOwnerSmsContext(thread?.sms, msg.id);
    }
    try {
      const raw = await entry.agent.ask(msg.text, undefined, {
        channel: 'sms',
        timeoutMs: OWNER_REPLY_TIMEOUT_MS,
        maxChars: smsReplyLimit(config),
        context,
      });
      const reply = speakable(raw, smsReplyLimit(config));
      if (!reply) throw new Error('机主任务没有返回有效回复。');
      entry.contextSent = true;
      await this._sendReply(peer, reply, config, 'ai');
    } catch (error) {
      // 机主会话异常/超时后关闭并丢弃，下一条短信重新建立会话，避免一直复用坏掉的 agent。
      this._ownerSessions.delete(peer);
      await entry.agent.close().catch(() => {});
      throw error;
    }
  }

  async _sendReply(peer, text, config, source = 'ai') {
    const clean = String(text ?? '').trim();
    if (!clean) throw new Error('AI 短信回复为空。');
    const list = this._pendingOut.get(peer) || [];
    list.push({ text: clean, source });
    this._pendingOut.set(peer, list);
    let sent = null;
    try {
      sent = await this._sendSms({ target: { number: peer }, text: clean });
    } finally {
      this._dropPendingOut(peer, clean);
    }
    const id = sent && typeof sent.id === 'string' && sent.id ? sent.id : newId();
    const at = sent && typeof sent.timestamp === 'string' && sent.timestamp
      ? sent.timestamp
      : new Date().toISOString();
    await this._record({ id, peer, text: clean, direction: 'out', at }, source, isOwnerPeer(config, peer), config);
  }

  async dispose() {
    this._disposed = true;
    const entries = [...this._ownerSessions.values()];
    this._ownerSessions.clear();
    for (const entry of entries) {
      try {
        await entry.agent.close();
      } catch (error) {
        this._log(`关闭机主短信会话失败：${errorText(error)}`);
      }
    }
  }
}
