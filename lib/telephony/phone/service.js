// SIP 软电话服务：连接 SipNotifier 的实时通话/SMS 能力与浏览器面板。
//
// 职责：
// - 向客户端提供状态快照（实时通话、联系人、短信、最近呼叫记录、运行期未接来电、真实注册快照）；
// - 处理拨号/接听/拒接/挂断/发短信/ack-missed 动作；
// - 通过 CallMediaBridge 的 HTTP 上行/长轮询下行（并保留可选 WebSocket 通道）
//   把浏览器麦克风 PCM 送入 RTP，并把 RTP 音频送回页面。
//
// 边界：本模块只负责基础 SIP 软电话（注册/呼叫/媒体/联系人/短信/日志/面板状态）；
// AI 接待、语音对话与机主/短信开关由 ai/reception/phone-ai.js 的适配器负责，
// 组合根通过 setAi() 注入，基础层不 import speech/、conversation/ 或 ai/ 模块。
//
// 不变量：不保存音频文件；未接来电只保存在内存、不依赖日志开关、不跨重启恢复；
// 实时通话与现有通知共用 SipNotifier 的单通忙闸门；
// 浏览器动作只接受已登记别名或合法 SIP 用户部分号码；HTTP/WS 路由由 DSH
// Connection/WebServer 的 owner Peer 认证保护。

import { resolveTarget } from '../../core/config/config.js';
import { peerList } from '../../core/config/peer-list.js';
import { errorText } from '../../core/errors/error-text.js';
import {
  normalizeTransferTarget,
  parseTransferTargets,
} from './transfer-target.js';
import { ContactStore } from './contact-store.js';
import { CallMediaBridge } from './media-bridge.js';

const SIP_USER_RE = /^[0-9A-Za-z_.+*-]{1,64}$/;
// 面板首屏只加载每页一小批数据；更多内容由用户滚动/点击按需加载，避免数千条全量进 DOM。
const PAGE_LIMITS = Object.freeze({
  contacts: { fallback: 50, max: 200 },
  calls: { fallback: 30, max: 100 },
  messages: { fallback: 200, max: 500 },
  aiThreads: { fallback: 30, max: 100 },
  aiCalls: { fallback: 10, max: 50 },
});
const SHELL_MESSAGE_LIMIT = 50;

function pageInt(value, fallback, max) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    return fallback;
  }
  return Math.min(max, Math.trunc(number));
}

function pageLimit(value, fallback, max) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 1) {
    return fallback;
  }
  return Math.min(max, Math.trunc(number));
}

function stableHash(text) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function buildContactIndex(contacts) {
  const index = new Map();
  for (const contact of Array.isArray(contacts) ? contacts : []) {
    if (!contact) continue;
    for (const key of [contact.number, contact.alias, contact.id, contact.name]) {
      if (key && !index.has(key)) {
        index.set(key, contact);
      }
    }
  }
  return index;
}

function compactContact(contact) {
  return {
    id: contact.id || '',
    alias: contact.alias || '',
    number: contact.number || '',
    name: contact.name || '',
    organization: contact.organization || '',
    source: contact.source || '',
    aiOwnerEnabled: contact.aiOwnerEnabled === true,
    aiPhoneEnabled: contact.aiPhoneEnabled === true,
    aiSmsEnabled: contact.aiSmsEnabled === true,
  };
}

function collectContactHints(index, identifiers) {
  const hints = [];
  const seen = new Set();
  for (const raw of identifiers) {
    const key = String(raw ?? '').trim();
    if (!key) continue;
    const contact = index.get(key);
    if (!contact) continue;
    const marker = contact.id || contact.number;
    if (!marker || seen.has(marker)) continue;
    seen.add(marker);
    hints.push(compactContact(contact));
  }
  return hints;
}

// 把独立联系人资料与配置中的通知对象按号码合并：通知对象保留 alias 供模型
// 白名单继续使用，联系人资料补充姓名/公司/备注；只保存了资料的新号码也会
// 出现在面板的拨号、短信和通话记录中。
// 第四参 phoneOptions 描述 AI 电话与机主开关的判定来源：
// isOwner(number)、aiPhoneBlocked（按号码关闭覆盖）、scope（接听范围）、aiAnswerAllowlist。
export function mergeContacts(recipients = {}, savedContacts = [], aiSmsPeers = {}, phoneOptions = {}) {
  const aiSmsOn = (number) => aiSmsPeers?.[number]?.enabled === true || aiSmsPeers?.[number] === true;
  const isOwner = typeof phoneOptions?.isOwner === 'function' ? phoneOptions.isOwner : () => false;
  const blocked = phoneOptions?.aiPhoneBlocked || {};
  const scope = phoneOptions?.scope || 'all';
  const allowlist = peerList(phoneOptions?.aiAnswerAllowlist);
  // 机主号码始终由 AI 接管电话与短信；AI 电话再按白名单（明确允许）、
  // 全局范围与按号码关闭覆盖计算，与 policy.matchesAnswerScope 保持一致。
  const switches = (number) => {
    const owner = isOwner(number) === true;
    const phone = owner
      || allowlist.includes(number)
      || (scope === 'allowlist' ? false : blocked?.[number]?.enabled !== false);
    return {
      aiOwnerEnabled: owner,
      aiPhoneEnabled: phone,
      aiSmsEnabled: owner || aiSmsOn(number),
    };
  };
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
      ...switches(number),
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
      ...switches(saved.number),
      createdAt: saved.createdAt || '',
      updatedAt: saved.updatedAt || '',
    });
  }
  return contacts;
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
    // 开关写回插件配置失败或宿主未即时反映时，用内存覆盖保证本次运行内仍生效并提示用户。
    this._configOverrides = {};
    this._notifier = notifier;
    this._callLogger = callLogger;
    this._log = log;
    this._contacts = contactStore || new ContactStore({ file: contactFile, log });
    this._contactsCache = null;
    this._messages = [];
    // 短信状态修订计数：回执更新只改内存中的 status/reason，不改变消息数量，
    // 单独计数才能让前端轮询在状态变化时刷新快照。
    this._smsRevision = 0;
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
      this._smsRevision += 1;
    };
    this._onSmsStatus = (update) => {
      if (!update || typeof update !== 'object') {
        return;
      }
      const id = typeof update.id === 'string' ? update.id.trim() : '';
      if (!id) {
        return;
      }
      const found = this._messages.find((item) => item && item.id === id);
      // 找不到原消息时不插入空白气泡：历史消息由 callLog 合并读取补全，
      // 运行期未持有的旧消息不凭空出现在会话里。
      if (!found) {
        return;
      }
      if (typeof update.status === 'string' && update.status) {
        found.status = update.status;
      }
      if (typeof update.reason === 'string') {
        found.reason = update.reason;
      }
      if (update.route) {
        found.route = update.route;
      }
      this._smsRevision += 1;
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
    // 未配置 smsGatewayUser 时，SipNotifier 会从手机网关转发的首条运营商短信自动识别
    // 网关分机；这里把它写回插件配置，重启后无需再次等待入站短信才学习。
    this._onSmsGatewayLearned = (gatewayUser) => {
      const value = String(gatewayUser || '').trim();
      if (!value) {
        return;
      }
      Promise.resolve(this._persistConfigFields({ smsGatewayUser: value })).catch((error) => {
        this._log(`保存自动识别的手机网关分机失败：${errorText(error)}`);
      });
    };
    this._notifier.on('sms', this._onSms);
    this._notifier.on('sms-status', this._onSmsStatus);
    this._notifier.on('sms-gateway-learned', this._onSmsGatewayLearned);
    this._notifier.on('missed-call', this._onMissedCall);
    this._mediaBridge = new CallMediaBridge({ notifier, log });
    // AI 组件适配器由组合根注入；未注入时基础软电话仍可独立工作（AI 动作直接报错）。
    this._ai = null;
    this._approvalAttached = false;
  }

  /** 注入 AI 电话适配器（由组合根调用）；传 null 可卸下 AI 能力。 */
  setAi(adapter) {
    this._ai = adapter || null;
  }

  /** 标记审批电话桥是否已挂接（由审批组件行调用），供状态快照与客户端展示。 */
  setApprovalAttached(attached) {
    this._approvalAttached = attached === true;
  }

  /** 合并运行期内存覆盖（仅配置写回不可用时出现）后的有效配置。 */
  _effectiveConfig() {
    const config = this._getConfig();
    const overrides = this._configOverrides;
    if (!overrides || Object.keys(overrides).length === 0) return config;
    return { ...config, ...overrides };
  }

  /**
   * 把改动写回插件配置行：优先使用 ctx.fiber.entry（宿主官方配置写回入口），
   * 否则回退扫描 configEditor.entries() 查找本插件行。
   * @param {(current: object) => object} mutator 基于当前配置行返回新配置行。
   * @returns {Promise<{ persisted: boolean, reason: string }>} 是否成功写回及失败原因。
   */
  async _editPluginConfig(mutator) {
    const editor = typeof this._ctx?.get === 'function' ? this._ctx.get('configEditor') : undefined;
    if (!editor || typeof editor.edit !== 'function') {
      return { persisted: false, reason: '当前宿主不支持写回配置' };
    }
    let entry = this._ctx?.fiber?.entry || null;
    if (!entry && typeof editor.entries === 'function') {
      const entries = editor.entries() || [];
      entry = entries.find((item) => {
        const names = [item?.id, item?.name, item?.moduleName, item?.options?.name, item?.options?.id]
          .filter((v) => typeof v === 'string');
        return names.some((nameValue) => nameValue === 'sip-notify'
          || nameValue === '@local/dsh-sip-notify'
          || nameValue.endsWith('/dsh-sip-notify'))
          || item?.config?.inboundEnabled !== undefined;
      }) || null;
    }
    if (!entry) {
      return { persisted: false, reason: '未找到插件配置行' };
    }
    try {
      await editor.edit(entry, (current) => mutator({ ...(current || {}) }));
      return { persisted: true, reason: '' };
    } catch (error) {
      this._log(`写回插件配置失败：${errorText(error)}`);
      return { persisted: false, reason: errorText(error) };
    }
  }

  /**
   * 写入若干配置字段：写回成功且配置读取已反映新值时不保留内存覆盖；
   * 否则保留内存覆盖，确保本次运行内开关/策略立即生效，并返回 warning 提示用户去设置页确认。
   * @param {Record<string, string>} patch 要写回的配置字段（值为规范化后的号码文本）。
   * @returns {Promise<{ persisted: boolean, warning?: string }>} 写回结果。
   */
  async _persistConfigFields(patch) {
    const result = await this._editPluginConfig((current) => ({ ...current, ...patch }));
    let raw = null;
    try {
      raw = this._getConfig();
    } catch {
      raw = null;
    }
    let persisted = result.persisted;
    for (const [key, value] of Object.entries(patch)) {
      if (persisted && raw && raw[key] === value) {
        delete this._configOverrides[key];
      } else {
        this._configOverrides[key] = value;
        persisted = false;
      }
    }
    const warning = persisted
      ? ''
      : `配置写回未生效（${result.reason || '宿主未即时反映新值'}），开关仅本次运行生效；请在设置页确认保存。`;
    if (warning) this._log(warning);
    return { persisted, ...(warning ? { warning } : {}) };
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

  _contactsCacheKey(config) {
    // AI 配置与开关由适配器提供签名；组件关闭或未注入时签名稳定为 ai-off。
    const ai = typeof this._ai?.contactsSignature === 'function' ? this._ai.contactsSignature(config) : 'ai-off';
    return `${this._contacts.revision}|${stableHash(JSON.stringify(config?.recipients || {}))}|${stableHash(ai)}`;
  }

  async _contactData(config) {
    await this._loadContacts();
    const key = this._contactsCacheKey(config);
    if (this._contactsCache?.key === key) {
      return this._contactsCache;
    }
    // inspect 不做整份快照克隆；合并后的列表按版本/配置签名缓存，分页与展示解析不再重复合并。
    // 基础层只合并联系人资料；三个 AI 开关由注入的适配器补齐。
    let list = await this._contacts.inspect((data) => mergeContacts(
      config?.recipients || {},
      data.contacts,
    ));
    if (typeof this._ai?.decorateContacts === 'function') {
      list = this._ai.decorateContacts(list, config);
    }
    const cache = { key, list, index: buildContactIndex(list) };
    this._contactsCache = cache;
    return cache;
  }

  _contactsForConfig(config) {
    const key = this._contactsCacheKey(config);
    if (this._contactsCache?.key === key) {
      return this._contactsCache.list;
    }
    let saved = [];
    try {
      const snapshot = this._contacts.snapshot();
      saved = snapshot.contacts || [];
    } catch {
      saved = [];
    }
    let list = mergeContacts(config?.recipients || {}, saved);
    if (typeof this._ai?.decorateContacts === 'function') {
      list = this._ai.decorateContacts(list, config);
    }
    this._contactsCache = { key, list, index: buildContactIndex(list) };
    return list;
  }

  _contactForPeer(peer) {
    let config;
    try {
      config = this._effectiveConfig();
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
    // 把 incoming 视为较新的记录：状态/原因取最新值，其余字段缺失或为空串时保留
    // 旧记录内容（回执更新记录通常没有正文），原始消息时间取更早的一条。
    const mergeRecord = (existing, incoming) => {
      const result = { ...existing };
      for (const [key, value] of Object.entries(incoming)) {
        if (value === undefined) {
          continue;
        }
        if (key === 'reason') {
          // 最新回执即使原因为空也覆盖旧原因，避免已送达的消息残留旧失败原因。
          result.reason = value;
          continue;
        }
        if (key === 'status') {
          if (value !== null && value !== '') {
            result.status = value;
          }
          continue;
        }
        if (value !== null && value !== '') {
          result[key] = value;
        }
      }
      if (existing?.timestamp && (!result.timestamp
        || String(existing.timestamp) < String(result.timestamp))) {
        result.timestamp = existing.timestamp;
      }
      return result;
    };
    const add = (message) => {
      if (!message || typeof message !== 'object') {
        return;
      }
      const key = message.id || `${message.timestamp}-${message.direction}-${message.peer}-${message.text}`;
      const existing = byId.get(key);
      byId.set(key, existing ? mergeRecord(existing, message) : { ...message });
    };
    // 运行期消息按到达顺序先入表；日志记录从尾部读取（新→旧），反转后作为更新的
    // 状态覆盖。state() 读取日志前会 flush 写入队列，因此日志状态至少与运行期一样新。
    for (const message of Array.isArray(this._messages) ? this._messages : []) {
      add(message);
    }
    const storedList = Array.isArray(stored) ? stored : [];
    for (let index = storedList.length - 1; index >= 0; index -= 1) {
      add(storedList[index]);
    }
    return [...byId.values()].sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
  }

  /**
   * 生成面板状态快照。默认总览只返回各列表第一页；`section` 可按需取某一段，
   * `shell` 仅返回实时通话/注册/未读数与最近的运行期短信，供每秒轮询使用。
   * 日志读取先 flush 队列，确保刚结束的呼叫/短信立刻出现在面板中；任何日志读取
   * 失败都不影响实时通话状态。
   * @param {{ section?: string, contactsOffset?: number, contactsLimit?: number, contactsQuery?: string, callsOffset?: number, callsLimit?: number, messagesLimit?: number, threadOffset?: number, threadLimit?: number, threadKey?: string, callOffset?: number, callLimit?: number }} [options] 分页参数。
   * @returns {Promise<object>} 状态快照。
   */
  async state(options = {}) {
    let config;
    try {
      config = this._effectiveConfig();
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
    const allowedSections = new Set(['overview', 'shell', 'contacts', 'calls', 'messages', 'aiThreads', 'aiThread']);
    const section = allowedSections.has(options?.section) ? options.section : 'overview';
    const contactsOffset = pageInt(options?.contactsOffset, 0, 100_000_000);
    const contactsLimit = pageLimit(options?.contactsLimit, PAGE_LIMITS.contacts.fallback, PAGE_LIMITS.contacts.max);
    const callsOffset = pageInt(options?.callsOffset, 0, 100_000_000);
    const callsLimit = pageLimit(options?.callsLimit, PAGE_LIMITS.calls.fallback, PAGE_LIMITS.calls.max);
    const messagesLimit = pageLimit(options?.messagesLimit, PAGE_LIMITS.messages.fallback, PAGE_LIMITS.messages.max);
    const threadOffset = pageInt(options?.threadOffset, 0, 100_000_000);
    const threadLimit = pageLimit(options?.threadLimit, PAGE_LIMITS.aiThreads.fallback, PAGE_LIMITS.aiThreads.max);
    const callOffset = pageInt(options?.callOffset, 0, 100_000_000);
    const callLimit = pageLimit(options?.callLimit, PAGE_LIMITS.aiCalls.fallback, PAGE_LIMITS.aiCalls.max);
    const threadKey = typeof options?.threadKey === 'string' ? options.threadKey.trim().slice(0, 256) : '';
    const contactsQuery = String(options?.contactsQuery ?? '').trim().slice(0, 100);
    const contactData = await this._contactData(config);
    const contacts = contactData.list;

    // 自动接听标记由 AI 适配器补充；基础层只取 notifier 的实时通话快照。
    const rawLive = this._notifier.getLiveCalls();
    const live = typeof this._ai?.decorateLiveCalls === 'function'
      ? this._ai.decorateLiveCalls(rawLive, config)
      : rawLive;

    let callsData = { records: [], hasMore: false, offset: callsOffset, limit: callsLimit };
    let storedMessages = [];
    const wantsCalls = section === 'overview' || section === 'calls';
    const wantsMessages = section === 'overview' || section === 'messages';
    if (this._callLogger) {
      if (wantsCalls) {
        try {
          if (typeof this._callLogger.readPage === 'function') {
            callsData = await this._callLogger.readPage({
              limit: callsLimit,
              offset: callsOffset,
              event: 'call',
            });
          } else {
            const legacy = await this._callLogger.readRecent({ limit: callsOffset + callsLimit + 1 });
            const all = Array.isArray(legacy?.records) ? legacy.records : [];
            callsData = {
              records: all.slice(callsOffset, callsOffset + callsLimit),
              hasMore: all.length > callsOffset + callsLimit || legacy?.truncated === true,
              offset: callsOffset,
              limit: callsLimit,
            };
          }
        } catch (error) {
          this._log(`读取呼叫记录失败：${errorText(error)}`);
        }
      }
      if (wantsMessages) {
        try {
          storedMessages = (await this._callLogger.readMessages({ limit: messagesLimit })).records || [];
        } catch (error) {
          this._log(`读取短信记录失败：${errorText(error)}`);
        }
      }
    }
    let messages = [];
    if (wantsMessages) {
      messages = this._mergeMessages(storedMessages);
    } else if (section === 'shell') {
      // 每秒轮询只带运行期最近短信用于新消息提示；历史短信由首屏/完整刷新合并保留。
      messages = this._messages.slice(-SHELL_MESSAGE_LIMIT);
    }

    // AI 会话/未读/模式等字段由 AI 适配器按组件开关计算；关闭或未注入时返回空值。
    const aiContribution = typeof this._ai?.stateContribution === 'function'
      ? await this._ai.stateContribution({
        section,
        threadOffset,
        threadLimit,
        threadKey,
        callOffset,
        callLimit,
      })
      : {
        aiModeEnabled: false,
        aiAnswerScope: config.aiAnswerScope || 'all',
        aiAnswerAllowlist: config.aiAnswerAllowlist || '',
        aiOwnerPeers: config.aiOwnerPeers || '',
        aiPhonePeers: {},
        aiSmsPeers: {},
        aiUnread: 0,
        aiThreads: [],
        aiThreadsPage: { offset: 0, limit: threadLimit, total: 0, hasMore: false },
        aiThreadDetail: null,
        aiRevision: 0,
      };
    const aiUnread = Number(aiContribution.aiUnread) || 0;
    const components = { sip: true, ai: Boolean(this._ai), approval: Boolean(this._approvalAttached && this._ai) };

    let contactPage = null;
    if (section === 'overview' || section === 'contacts') {
      const keyword = contactsQuery.toLowerCase();
      const filtered = keyword
        ? contacts.filter((contact) => [
          contact.name,
          contact.alias,
          contact.number,
          contact.organization,
          contact.note,
        ].filter(Boolean).some((value) => String(value).toLowerCase().includes(keyword)))
        : contacts;
      const page = filtered.slice(contactsOffset, contactsOffset + contactsLimit);
      contactPage = {
        contacts: page,
        contactsPage: {
          offset: contactsOffset,
          limit: contactsLimit,
          total: filtered.length,
          hasMore: contactsOffset + page.length < filtered.length,
          query: contactsQuery,
        },
      };
    }

    const hintIds = [];
    if (section === 'overview' || section === 'shell' || section === 'calls' || section === 'aiThreads' || section === 'aiThread') {
      for (const call of live) {
        hintIds.push(call?.peer, call?.peerAlias);
      }
      for (const missed of this._missedCalls) {
        hintIds.push(missed?.peer, missed?.peerAlias);
      }
    }
    if (wantsCalls) {
      for (const record of callsData.records || []) {
        hintIds.push(record?.recipient, record?.peer);
      }
    }
    if (messages.length > 0) {
      for (const message of messages) {
        hintIds.push(message?.peer);
      }
    }
    if (aiContribution.aiThreads?.length || aiContribution.aiThreadDetail?.thread) {
      for (const thread of aiContribution.aiThreads || []) {
        hintIds.push(thread?.peer, thread?.key, thread?.displayName);
      }
      if (aiContribution.aiThreadDetail?.thread) {
        hintIds.push(aiContribution.aiThreadDetail.thread.peer, aiContribution.aiThreadDetail.thread.key, aiContribution.aiThreadDetail.thread.displayName);
      }
    }
    const contactHints = collectContactHints(contactData.index, hintIds);

    let callsRevision = '';
    if (this._callLogger && typeof this._callLogger.revision === 'function') {
      try {
        callsRevision = await this._callLogger.revision();
      } catch {
        callsRevision = '';
      }
    }

    // 分域修订号让客户端只刷新真正变化的那一个列表；合并 revision 仍保留给旧客户端做兜底。
    // 呼叫/短信共用日志文件的 stat 修订号（shell 轮询只做一次 stat，不再读日志），
    // 因此新短信落地时通话页也可能多刷新一次，这个代价远小于每次轮询都重建两个列表。
    const revisions = {
      contacts: contactData.key,
      calls: callsRevision,
      messages: `${callsRevision}:${this._messages.length}:${this._smsRevision}`,
      ai: String(aiContribution.aiRevision ?? 0),
    };
    const base = {
      ok: true,
      components,
      live,
      incoming: live.filter((call) => call.direction === 'inbound' && call.state === 'ringing'),
      missed: this._missedCalls.map((item) => ({ ...item })),
      registration: typeof this._notifier.getRegistrationState === 'function'
        ? this._notifier.getRegistrationState()
        : null,
      features: {
        inbound: config.inboundEnabled,
        sms: config.smsEnabled,
        aiMode: aiContribution.aiModeEnabled === true,
        aiScope: aiContribution.aiAnswerScope || 'all',
      },
      aiModeEnabled: aiContribution.aiModeEnabled === true,
      aiAnswerScope: aiContribution.aiAnswerScope || 'all',
      aiAnswerAllowlist: aiContribution.aiAnswerAllowlist || '',
      aiOwnerPeers: aiContribution.aiOwnerPeers || '',
      aiPhonePeers: aiContribution.aiPhonePeers || {},
      aiSmsPeers: aiContribution.aiSmsPeers || {},
      aiUnread,
      defaultRecipient: config.defaultRecipient,
      section,
      revision: `${contactData.key}|${callsRevision}|${aiContribution.aiRevision ?? 0}|${this._messages.length}|${this._smsRevision}`,
      revisions,
      contactHints,
    };
    if (section === 'overview' || section === 'contacts') {
      base.contacts = contactPage.contacts;
      base.contactsPage = contactPage.contactsPage;
    }
    if (wantsCalls) {
      base.calls = callsData.records || [];
      base.callsPage = {
        offset: callsOffset,
        limit: callsLimit,
        hasMore: callsData.hasMore === true,
      };
    }
    if (wantsMessages || section === 'shell') {
      base.messages = messages;
    }
    if (section === 'overview' || section === 'aiThreads') {
      base.aiThreads = aiContribution.aiThreads || [];
      base.aiThreadsPage = aiContribution.aiThreadsPage || { offset: 0, limit: threadLimit, total: 0, hasMore: false };
    }
    // 字段名与面板读取保持一致：overview/aiThread 都带当前会话详情；aiThreads 只带列表。
    if (section === 'overview') {
      base.aiThreadDetail = aiContribution.aiThreadDetail || null;
    } else if (section === 'aiThread') {
      base.aiThreadDetail = aiContribution.aiThreadDetail || null;
    }
    return base;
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
    if (mode === 'ai') {
      if (!this._ai) throw new Error('AI 功能组件已关闭。');
      return await this._ai.dial({ number, alias, message });
    }
    const config = this._getConfig();
    const target = await this._resolveTarget(config, { number, alias });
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
    if (mode === 'ai') {
      if (!this._ai) throw new Error('AI 功能组件已关闭。');
      return await this._ai.answer({ callId });
    }
    if (typeof callId !== 'string' || !callId) {
      throw new Error('缺少来电标识。');
    }
    // 手动接听优先于等待中的自动转 AI，取消本次延迟计时。
    this._ai?.clearAutoAnswer?.(callId);
    const call = await this._notifier.answerIncoming(callId, { ai: false });
    return { ok: true, mode: 'softphone', call };
  }

  /**
   * 对当前实时通话发起盲转（REFER）：目标可以是已登记通知对象别名或 1–10 位数字分机。
   * 配置了 aiTransferTargets 白名单时必须命中白名单；返回 REFER 受理结果，最终是否
   * 转接成功由通话 transfer 状态与后续 NOTIFY 决定。
   * @param {{ callId?: string, target?: string }} params 转接参数。
   * @returns {Promise<object>} 动作结果。
   */
  async transfer({ callId, target } = {}) {
    if (typeof callId !== 'string' || !callId) {
      throw new Error('缺少通话标识。');
    }
    const config = this._effectiveConfig();
    const raw = String(target ?? '').trim();
    if (!raw) {
      throw new Error('请填写转接分机号。');
    }
    let number = '';
    if (Object.prototype.hasOwnProperty.call(config.recipients || {}, raw)) {
      number = String(config.recipients[raw]);
    } else {
      number = normalizeTransferTarget(raw);
    }
    if (!number) {
      throw new Error('转接目标无效：请填写 1–10 位数字分机号或已登记的通知对象别名。');
    }
    const allowlist = parseTransferTargets(config.aiTransferTargets);
    if (allowlist.length > 0 && !allowlist.includes(number)) {
      throw new Error(`目标分机 ${number} 不在转接白名单内。`);
    }
    const result = await this._notifier.transferLiveCall(callId, number);
    return { ...result, target: number };
  }

  /**
   * 通过 SIP MESSAGE 发送短信。  /**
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
  async saveContact(contact, options = {}) {
    const before = contact && typeof contact === 'object' && typeof contact.id === 'string' && contact.id
      ? await this._contacts.inspect((data) => {
        const found = data.contacts.find((item) => item.id === contact.id);
        return found ? { number: found.number } : null;
      })
      : null;
    const saved = await this._contacts.save(contact, options);
    let warning = '';
    if (before && before.number !== saved.number && typeof this._ai?.onContactRenamed === 'function') {
      try {
        // 机主与 AI 电话白名单属于插件配置，不在联系人文件里；改号时与本地开关一起迁移。
        const moved = await this._ai.onContactRenamed(before.number, saved.number);
        warning = moved?.warning || '';
      } catch (error) {
        this._log(`同步联系人改号后的 AI 接管配置失败：${errorText(error)}`);
        warning = '联系人已保存，但 AI 接管配置未能同步，请到设置页确认。';
      }
    }
    return { ok: true, contact: saved, ...(warning ? { warning } : {}) };
  }

  /**
   * 删除独立保存的联系人资料；配置里的通知对象仍保留在白名单中。
   * @param {string} id 联系人标识。
   * @returns {Promise<{ ok: boolean }>} 删除结果。
   */
  async deleteContact(id) {
    const target = await this._contacts.inspect((data) => {
      const found = data.contacts.find((item) => item.id === id);
      return found ? { number: found.number } : null;
    });
    await this._contacts.remove(id);
    if (!target) return { ok: true };
    if (typeof this._ai?.onContactDeleted === 'function') {
      try {
        // 联系人删除后三个开关都要熄灭：本地覆盖已由 ContactStore 清除，配置项在这里清理。
        const cleared = await this._ai.onContactDeleted(target.number);
        return { ok: true, ...cleared };
      } catch (error) {
        this._log(`清理已删除联系人的 AI 接管配置失败：${errorText(error)}`);
        return { ok: true, persisted: false, warning: '联系人已删除，但 AI 接管配置未能清理，请到设置页确认。' };
      }
    }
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
   * 统一动作入口  /**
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
    if (action === 'transfer') {
      return await this.transfer(body);
    }
    if (action === 'decline' || action === 'hangup') {
      if (typeof body?.callId !== 'string' || !body.callId) {
        throw new Error('缺少通话标识。');
      }
      this._ai?.clearAutoAnswer?.(body.callId);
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
    if (action === 'contact-save') {
      // aiSms 作为动作顶层字段传递，保持 contact 结构与联系人表单/测试的既有契约一致。
      return await this.saveContact(
        body?.contact,
        body?.aiSms !== undefined ? { aiSms: body.aiSms } : {},
      );
    }
    if (action === 'contact-delete') {
      return await this.deleteContact(body?.id);
    }
    if (this._ai) {
      const result = await this._ai.action(body);
      if (result !== null && result !== undefined) return result;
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
    this._notifier.off('sms-status', this._onSmsStatus);
    this._notifier.off('sms-gateway-learned', this._onSmsGatewayLearned);
    this._notifier.off('missed-call', this._onMissedCall);
    try {
      await this._ai?.dispose?.();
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
