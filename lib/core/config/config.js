// 配置规范化、运行期校验与通知对象白名单。
//
// 职责：把 DSH 传入的根级配置（可能是 volatile 引用，也可能是普通对象）
// 规范化成内部统一结构，补齐默认值并做最终校验；同时提供配置错误类型、
// 收件人别名解析与普通通知正文校验。本模块不做 I/O：密码只保留配置值，
// 密码文件、DSH 凭据、环境变量以及 TLS 证书/私钥文件均由 SipNotifier / SIP
// 层在每次操作时按需读取，密码优先级为 password → passwordFile → DSH
// credentials(passwordRef) → 继承的启动环境变量。
//
// 与 config-schema.js 的关系：schema 声明字段类型、默认值、数值范围并标记
// .volatile()，供 DSH 配置系统与可视化表单使用；这里才是 Host 的最终规则，
// 补充字符串字符集/长度、recipients 别名白名单、跨字段约束（SRTP 必须搭配
// TLS、tlsCertFile/tlsKeyFile 成对、RTP 端口区间至少容纳两个端口、
// decisionModelProvider/decisionModel 同时为空或同时非空）、模板变量校验，
// 并用 integer()/boundedNumber() 再次约束数值范围与 DEFAULTS。
//
// 关键不变量：
// - 调用方应在每次操作时重新调用 normalizeConfig() 读取实时配置，不要在
//   apply() 时缓存快照；raw 带 get() 时只解引用一层，得到当次普通配置对象。
// - recipient 与 defaultRecipient 在 resolveTarget() 中、approvalRecipient 在
//   规范化时都必须命中 recipients 的自有别名；原始电话号码、URI 或原型链键
//   不能进入呼叫路径。
// - 所有校验都应在语音合成与拨号前完成；失败抛 ConfigError，由入口补上
//   “SIP 通知配置无效：”前缀。
//
// 默认值常量：普通通知字段与 Config schema、client.js 的表单校验保持一致；
// 对话/审批字段合并自 DIALOGUE_DEFAULTS，避免 Host 内部多份默认值漂移。

import os from 'node:os';
import path from 'node:path';

import { AI_DEFAULTS } from '../../ai/reception/defaults.js';
import { DIALOGUE_DEFAULTS, templateError } from '../../conversation/dialogue/templates.js';
import {
  XIAOMI_TTS_DEFAULT_MODEL,
  XIAOMI_TTS_DEFAULT_VOICE,
  XIAOMI_TTS_MODELS,
  XIAOMI_TTS_PROVIDER_ID,
  XIAOMI_TTS_VOICES,
} from '../../speech/providers/xiaomi-tts.js';

// ── 错误类型 ────────────────────────────────────────────────────
/**
 * 配置校验错误：携带固定的错误名与 code，便于调用方区分配置问题与运行期故障。
 * 错误文案面向配置者，index.js 的 getConfig() 会再补“SIP 通知配置无效：”前缀。
 */
export class ConfigError extends Error {
  /**
   * @param {string} message 可直接展示的中文配置错误说明。
   */
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
    this.code = 'SIP_NOTIFY_CONFIG';
  }
}

// ── 字段格式约束 ────────────────────────────────────────────────
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const SIP_USER_RE = /^[0-9A-Za-z_.+*-]{1,64}$/;
// 网关分机只接受常见 SIP 用户字符，显式排除空白与控制字符，避免拼进 To URI 时注入头部。
const SMS_GATEWAY_USER_RE = /^[0-9A-Za-z._+-]{1,64}$/;
const SMS_EXTENSION_RE = /^\d+$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 呼叫日志默认文件路径：`$DSH_HOME/logs/sip-notify-calls.jsonl`；未设置
 * DSH_HOME 时回退到 `~/.dsh/logs/sip-notify-calls.jsonl`。放在 DSH 数据目录
 * 而不是仓库或进程当前目录，避免污染源码工作区，也让不同启动方式得到一致路径。
 * @returns {string} 默认日志文件的绝对路径。
 */
export function defaultCallLogFile() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'logs', 'sip-notify-calls.jsonl');
}

/**
 * AI 对话工作区默认目录：`$DSH_HOME/workspaces/ai-conversations`；未设置
 * DSH_HOME 时回退到 `~/.dsh/workspaces/ai-conversations`。AI 通话产生的会话
 * 以该目录为 cwd 写入 DSH 会话存储，从而显示在 DSH 左侧工作区列表。
 * @returns {string} 默认工作区目录的绝对路径。
 */
export function defaultAiWorkspaceDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'workspaces', 'ai-conversations');
}

// ── 默认值（与 Config schema、可视化表单保持一致）────────────────
const DEFAULTS = Object.freeze({
  localPort: 5070,
  transport: 'udp',
  srtp: false,
  register: true,
  registerExpiresSeconds: 300,
  registerTimeoutMs: 10000,
  ringTimeoutMs: 30000,
  ttsTimeoutMs: 45000,
  speakDelayMs: 250,
  hangupDelayMs: 250,
  liveHangupTailMs: 500,
  hangupWaitMs: 1500,
  rtpPortMin: 16000,
  rtpPortMax: 16100,
  maxTextChars: 300,
  ttsProvider: 'dsh',
  smsMaxChars: 1000,
  smsTimeoutMs: 10000,
  smsGatewayUser: '',
  smsSipExtensions: '',
  recognizeSpeech: true,
  listenTimeoutMs: 10000,
  silenceTimeoutMs: 1500,
  passwordRef: 'DSH_SIP_NOTIFY_PASSWORD',
  ...DIALOGUE_DEFAULTS,
});

// ── 基础校验工具 ────────────────────────────────────────────────
/**
 * 将可选配置值规范化为闭区间 [min, max] 内的整数；空值回退默认值。
 *
 * @param {unknown} value 原始值；undefined、null 或空字符串视为未配置。
 * @param {number} fallback 默认值。
 * @param {string} label 出错时显示的配置字段名。
 * @param {number} min 允许的最小整数。
 * @param {number} max 允许的最大整数。
 * @returns {number} 校验后的整数。
 * @throws {ConfigError} 不是整数或超出范围时抛出。
 */
function integer(value, fallback, label, min, max) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new ConfigError(`${label} 必须是 ${min} 到 ${max} 之间的整数。`);
  }
  return number;
}

/**
 * 将可选配置值规范化为闭区间 [min, max] 内的有限数字（允许小数）。
 * 用于 decisionMinConfidence 等比例字段；非有限值（NaN/Infinity）会被拒绝。
 *
 * @param {unknown} value 原始值；undefined、null 或空字符串视为未配置。
 * @param {number} fallback 默认值。
 * @param {string} label 出错时显示的配置字段名。
 * @param {number} min 允许的最小值。
 * @param {number} max 允许的最大值。
 * @returns {number} 校验后的有限数字。
 * @throws {ConfigError} 不是有限数字或超出范围时抛出。
 */
function boundedNumber(value, fallback, label, min, max) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) {
    throw new ConfigError(`${label} 必须是 ${min} 到 ${max} 之间的数字。`);
  }
  return number;
}

// ── 通知对象别名表 ──────────────────────────────────────────────
/**
 * 把原始 recipients 规范化为“别名 → 号码/分机号”的普通对象。
 * 支持对象形式（键为别名）或数组形式（entry.alias/name 与 entry.number/target），
 * 每一端都会 trim；别名非空且不超过 60 字符，号码只能含 SIP 用户部分字符且
 * 不超过 64 字符，避免号码里夹带 URI、主机或头部内容。返回的新对象就是后续
 * resolveTarget() 的唯一号码来源；未配置时返回空对象。
 *
 * @param {unknown} raw 原始 recipients 配置。
 * @returns {Record<string, string>} 别名到号码的映射。
 * @throws {ConfigError} 结构、别名或号码格式无效时抛出。
 */
function normalizeRecipients(raw) {
  const result = {};
  if (raw === undefined || raw === null) {
    return result;
  }
  let entries;
  if (Array.isArray(raw)) {
    // 数组形式兼容可视化表单/旧配置：同时接受 alias/name 与 number/target 两种字段名。
    entries = raw.map((entry) => [entry?.alias ?? entry?.name, entry?.number ?? entry?.target]);
  } else if (typeof raw === 'object') {
    entries = Object.entries(raw);
  } else {
    throw new ConfigError('recipients 必须是“别名: 号码”的对象，或包含 alias/number 的数组。');
  }
  for (const [rawAlias, rawNumber] of entries) {
    const alias = typeof rawAlias === 'string' ? rawAlias.trim() : '';
    const number = typeof rawNumber === 'string' ? rawNumber.trim() : String(rawNumber ?? '').trim();
    if (!alias) {
      throw new ConfigError('recipients 中存在空的通知对象别名。');
    }
    if (alias.length > 60) {
      throw new ConfigError(`通知对象别名过长：${alias}`);
    }
    if (!SIP_USER_RE.test(number)) {
      throw new ConfigError(`通知对象「${alias}」的号码/分机号格式无效，只支持 SIP 用户部分字符且长度不超过 64。`);
    }
    result[alias] = number;
  }
  return result;
}

// ── 小工具 ──────────────────────────────────────────────────────
/**
 * 将可选字符串配置规范化为去除首尾空白的字符串；undefined/null 变为空串。
 *
 * @param {unknown} value 原始配置值。
 * @returns {string} 规范化后的字符串（可能为空串，表示未配置）。
 */
function optionalString(value) {
  if (value === undefined || value === null) {
    return '';
  }
  return String(value).trim();
}

/**
 * 把逗号分隔的 SIP 直发分机列表规范化为去重后的逗号字符串。
 * 只接受纯数字分机；空项（如末尾多余逗号）直接忽略，非法字符提前报错，
 * 让配置错误在保存/读取阶段暴露，而不是发送时才拼出非法号码。
 *
 * @param {unknown} value 原始配置值。
 * @returns {string} 规范化后的逗号分隔分机列表，未配置时为空串。
 * @throws {ConfigError} 存在非数字分机时抛出。
 */
function normalizeSmsSipExtensions(value) {
  const tokens = optionalString(value)
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter(Boolean);
  for (const token of tokens) {
    if (!SMS_EXTENSION_RE.test(token)) {
      throw new ConfigError('smsSipExtensions 只能填写数字分机号，多个用逗号分隔。');
    }
  }
  return [...new Set(tokens)].join(',');
}

// ── 配置规范化主入口 ────────────────────────────────────────────
/**
 * 解引用 volatile 配置并规范化、校验所有字段，生成内部配置对象。
 *
 * @param {object|{get: () => object}} [raw] DSH 传入的原始配置或根级 volatile 引用；
 *   引用只解一层，undefined/null 按空对象处理。
 * @returns {object} 字段齐全、类型统一的当次配置快照（新对象，不复用 raw 引用）。
 * @throws {ConfigError} 配置无效时抛出；raw.get() 自身抛出的异常会原样透出。
 * @sideeffect 仅调用 volatile 引用的 get() 与纯计算；不读取文件、凭据或环境变量。
 */
export function normalizeConfig(raw) {
  // DSH 的根级 volatile 配置通过 get() 暴露实时值；可视化设置页写入同一
  // 引用，因此调用方每次都重新规范化，而不是缓存 apply 时的快照。
  if (raw && typeof raw === 'object' && typeof raw.get === 'function') {
    raw = raw.get();
  }
  if (raw === undefined || raw === null) {
    raw = {};
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('插件配置必须是一个对象。');
  }

  const server = optionalString(raw.server);
  if (server && (!HOST_RE.test(server) || server.length > 253)) {
    // 字符集不允许冒号、斜杠、空格，因此 sip: URI、端口、路径和 IPv6 字面量都在这里拒绝。
    throw new ConfigError('server 必须是 SIP 服务器的 IP 地址或主机名，不能带 sip:、端口或路径。');
  }
  const username = optionalString(raw.username);
  if (username && !SIP_USER_RE.test(username)) {
    throw new ConfigError('username 必须是有效的 SIP 用户名（最长 64 个字符）。');
  }
  const publicAddress = optionalString(raw.publicAddress);
  if (publicAddress && !HOST_RE.test(publicAddress)) {
    throw new ConfigError('publicAddress 必须是本机可被 SIP 服务器访问的 IPv4 地址或主机名。');
  }
  const passwordRef = optionalString(raw.passwordRef) || DEFAULTS.passwordRef;
  if (!ENV_NAME_RE.test(passwordRef)) {
    throw new ConfigError('passwordRef 必须是合法的环境变量/DSH 凭据名称。');
  }
  const passwordFile = optionalString(raw.passwordFile);
  if (raw.password !== undefined && raw.password !== null && typeof raw.password !== 'string') {
    throw new ConfigError('password 必须是字符串。');
  }
  // 直填密码不做 trim，保留用户输入的原始字符；空字符串表示「未配置」，
  // 由 SipNotifier 继续按 passwordFile → DSH 凭据 → 环境变量回退。
  const password = typeof raw.password === 'string' ? raw.password : '';

  const transport = optionalString(raw.transport).toLowerCase() || DEFAULTS.transport;
  if (!['udp', 'tcp', 'tls'].includes(transport)) {
    throw new ConfigError('transport 只支持 udp、tcp 或 tls。');
  }
  const srtp = raw.srtp === true;
  if (srtp && transport !== 'tls') {
    // SDES 密钥在 SIP 信令中交换，必须由 TLS 保护；拒绝明文 UDP/TCP 上的 SRTP。
    throw new ConfigError('SRTP（SDES）需要先启用 TLS：请同时设置 transport: tls 和 srtp: true。');
  }
  const tlsVerify = raw.tlsVerify !== false;
  const tlsCaFile = optionalString(raw.tlsCaFile);
  const tlsCertFile = optionalString(raw.tlsCertFile);
  const tlsKeyFile = optionalString(raw.tlsKeyFile);
  const tlsServerName = optionalString(raw.tlsServerName);
  if (tlsServerName && (!HOST_RE.test(tlsServerName) || tlsServerName.length > 253)) {
    throw new ConfigError('tlsServerName 必须是主机名或 IP 地址。');
  }
  const callLogFile = optionalString(raw.callLogFile);
  if (callLogFile && !path.isAbsolute(callLogFile)) {
    throw new ConfigError('callLogFile 必须是绝对路径，或留空使用默认路径。');
  }
  // 呼叫日志默认开启；callLogFile 留空时落到 DSH 数据目录下的默认文件，
  // 只有显式关闭 callLogEnabled 才完全不写日志。
  const callLogEnabled = raw.callLogEnabled !== false;
  const resolvedCallLogFile = callLogEnabled ? (callLogFile || defaultCallLogFile()) : '';
  const inboundEnabled = raw.inboundEnabled !== false;
  const inboundGreeting = optionalString(raw.inboundGreeting) || '您好，这里是 DeepSeek 语音助理，请讲。';
  if (Array.from(inboundGreeting).length > 300) {
    throw new ConfigError('inboundGreeting 最长 300 字。');
  }
  const smsEnabled = raw.smsEnabled !== false;
  const smsMaxChars = integer(raw.smsMaxChars, DEFAULTS.smsMaxChars, 'smsMaxChars', 1, 2000);
  const smsTimeoutMs = integer(raw.smsTimeoutMs, DEFAULTS.smsTimeoutMs, 'smsTimeoutMs', 1000, 60000);
  const smsGatewayUser = optionalString(raw.smsGatewayUser);
  if (smsGatewayUser && !SMS_GATEWAY_USER_RE.test(smsGatewayUser)) {
    throw new ConfigError('smsGatewayUser 必须是有效的 SIP 用户名（仅字母、数字及 . _ - +，最长 64 个字符）。');
  }
  const smsSipExtensions = normalizeSmsSipExtensions(raw.smsSipExtensions);
  // 语音合成提供方：默认 dsh 保持旧配置行为；只有显式选择 xiaomi 时才会把文本发给
  // 小米 MiMo 接口。API Key 允许暂空（保存配置后再补），合成前由适配层拒绝并提示。
  const ttsProvider = optionalString(raw.ttsProvider).toLowerCase() || DEFAULTS.ttsProvider;
  if (ttsProvider !== 'dsh' && ttsProvider !== XIAOMI_TTS_PROVIDER_ID) {
    throw new ConfigError('ttsProvider 只支持 dsh 或 xiaomi。');
  }
  if (raw.xiaomiTtsApiKey !== undefined && raw.xiaomiTtsApiKey !== null
    && typeof raw.xiaomiTtsApiKey !== 'string') {
    throw new ConfigError('xiaomiTtsApiKey 必须是字符串。');
  }
  const xiaomiTtsApiKey = optionalString(raw.xiaomiTtsApiKey);
  const xiaomiTtsModel = optionalString(raw.xiaomiTtsModel) || XIAOMI_TTS_DEFAULT_MODEL;
  if (!XIAOMI_TTS_MODELS.includes(xiaomiTtsModel)) {
    throw new ConfigError(`xiaomiTtsModel 只支持：${XIAOMI_TTS_MODELS.join('、')}。`);
  }
  const xiaomiTtsVoice = optionalString(raw.xiaomiTtsVoice) || XIAOMI_TTS_DEFAULT_VOICE;
  if (!XIAOMI_TTS_VOICES.includes(xiaomiTtsVoice)) {
    throw new ConfigError(`xiaomiTtsVoice 只支持预置音色：${XIAOMI_TTS_VOICES.join('、')}。`);
  }
  const xiaomiTtsInstruction = optionalString(raw.xiaomiTtsInstruction);
  if (Array.from(xiaomiTtsInstruction).length > 1000) {
    throw new ConfigError('xiaomiTtsInstruction 最长 1000 字。');
  }
  const xiaomiTtsVoiceDesign = optionalString(raw.xiaomiTtsVoiceDesign);
  if (Array.from(xiaomiTtsVoiceDesign).length > 1000) {
    throw new ConfigError('xiaomiTtsVoiceDesign 最长 1000 字。');
  }
  const xiaomiTtsVoiceSampleFile = optionalString(raw.xiaomiTtsVoiceSampleFile);
  if (xiaomiTtsVoiceSampleFile) {
    if (!path.isAbsolute(xiaomiTtsVoiceSampleFile)) {
      throw new ConfigError('xiaomiTtsVoiceSampleFile 必须是绝对路径。');
    }
    if (!/\.(?:mp3|wav)$/i.test(xiaomiTtsVoiceSampleFile)) {
      throw new ConfigError('xiaomiTtsVoiceSampleFile 只支持 .mp3 或 .wav 文件。');
    }
  }
  // 客户端证书与私钥必须成对出现，避免建栈时才在 TLS 握手阶段失败。
  if (Boolean(tlsCertFile) !== Boolean(tlsKeyFile)) {
    throw new ConfigError('tlsCertFile 与 tlsKeyFile 必须同时配置，或同时留空。');
  }

  // Config schema 用 0 表示「自动」：端口省略时按传输方式选择默认值
  // （TLS 5061，UDP/TCP 5060）。
  const portInput = raw.port === 0 ? undefined : raw.port;
  const rtpPortMin = integer(raw.rtpPortMin, DEFAULTS.rtpPortMin, 'rtpPortMin', 1024, 65535);
  const rtpPortMax = integer(raw.rtpPortMax, DEFAULTS.rtpPortMax, 'rtpPortMax', 1024, 65535);
  // 端口区间是闭区间；至少要有两个端口可用（max - min >= 1）供 RTP 会话使用。
  if (rtpPortMin > rtpPortMax || rtpPortMax - rtpPortMin < 1) {
    throw new ConfigError('rtpPortMin 必须小于 rtpPortMax，且至少提供两个 RTP 端口。');
  }

  const recipients = normalizeRecipients(raw.recipients);
  const aliases = Object.keys(recipients);
  // 未显式指定默认对象时，只有一个别名才自动作为默认；多个别名时留空，
  // 让调用方必须显式传 recipient，避免误拨给错误的人。
  const defaultRecipient = optionalString(raw.defaultRecipient)
    || (aliases.length === 1 ? aliases[0] : '');
  const approvalRecipient = optionalString(raw.approvalRecipient);
  // 审批电话收件人必须在规范化时就命中白名单自有属性，防止原始号码或原型链键。
  if (approvalRecipient && !Object.hasOwn(recipients, approvalRecipient)) {
    throw new ConfigError(
      `approvalRecipient「${approvalRecipient}」未登记。可用对象：${aliases.join('、') || '无'}；只能填配置中的别名。`,
    );
  }

  const decisionModelProvider = optionalString(raw.decisionModelProvider);
  const decisionModel = optionalString(raw.decisionModel);
  // 显式模型路由必须成对给出，避免只覆盖 provider 或只覆盖 model 造成歧义。
  if (Boolean(decisionModelProvider) !== Boolean(decisionModel)) {
    throw new ConfigError('decisionModelProvider 与 decisionModel 必须同时配置，或同时留空。');
  }

  const templates = {
    decisionPromptTemplate: optionalString(raw.decisionPromptTemplate) || DIALOGUE_DEFAULTS.decisionPromptTemplate,
    decisionRetryPrompt: optionalString(raw.decisionRetryPrompt) || DIALOGUE_DEFAULTS.decisionRetryPrompt,
    completionMessageTemplate: optionalString(raw.completionMessageTemplate) || DIALOGUE_DEFAULTS.completionMessageTemplate,
    approvalPromptTemplate: optionalString(raw.approvalPromptTemplate) || DIALOGUE_DEFAULTS.approvalPromptTemplate,
  };
  // 空模板在构造 templates 时已回退默认值；非空模板在这里提前校验变量名与语法，
  // 让配置错误在保存/下次操作读取时暴露，而不是等到合成或拨号阶段。
  for (const [field, template] of Object.entries(templates)) {
    const error = templateError(template, field);
    if (error) {
      throw new ConfigError(error);
    }
  }

  // ── AI 模式字段：空值回落默认；枚举/长度/路径非法在配置读取时提前报错 ──
  const aiAnswerScope = optionalString(raw.aiAnswerScope) || AI_DEFAULTS.aiAnswerScope;
  if (!['all', 'contacts', 'allowlist'].includes(aiAnswerScope)) {
    throw new ConfigError('aiAnswerScope 只支持 all、contacts 或 allowlist。');
  }
  const aiOwnerSessionMode = optionalString(raw.aiOwnerSessionMode) || AI_DEFAULTS.aiOwnerSessionMode;
  if (!['new', 'single'].includes(aiOwnerSessionMode)) {
    throw new ConfigError('aiOwnerSessionMode 只支持 new 或 single。');
  }
  const peerListText = (value, label) => {
    const tokens = optionalString(value).split(/[\s,，;；]+/).map((item) => item.trim()).filter(Boolean);
    for (const token of tokens) {
      if (!SIP_USER_RE.test(token)) {
        throw new ConfigError(`${label} 只能填写 SIP 用户/号码（数字、字母及 _ . + * -），多个用逗号或换行分隔。`);
      }
    }
    return [...new Set(tokens)].join(',');
  };
  const aiReceptionPrompt = optionalString(raw.aiReceptionPrompt) || AI_DEFAULTS.aiReceptionPrompt;
  if (Array.from(aiReceptionPrompt).length > 4000) {
    throw new ConfigError('aiReceptionPrompt 最长 4000 字。');
  }
  const aiTakeoverAnnouncement = optionalString(raw.aiTakeoverAnnouncement) || AI_DEFAULTS.aiTakeoverAnnouncement;
  if (Array.from(aiTakeoverAnnouncement).length > 120) {
    throw new ConfigError('aiTakeoverAnnouncement 最长 120 字。');
  }
  const aiOwnerPreset = optionalString(raw.aiOwnerPreset);
  if (Array.from(aiOwnerPreset).length > 120) {
    throw new ConfigError('aiOwnerPreset 最长 120 个字符。');
  }
  const aiOwnerCwd = optionalString(raw.aiOwnerCwd);
  if (aiOwnerCwd && !path.isAbsolute(aiOwnerCwd)) {
    throw new ConfigError('aiOwnerCwd 必须是绝对路径，或留空使用 DSH 默认工作目录。');
  }
  const aiWorkspaceDirInput = optionalString(raw.aiWorkspaceDir);
  if (aiWorkspaceDirInput && !path.isAbsolute(aiWorkspaceDirInput)) {
    throw new ConfigError('aiWorkspaceDir 必须是绝对路径，或留空使用默认 AI 对话工作区目录。');
  }
  const aiWorkspaceDir = aiWorkspaceDirInput || defaultAiWorkspaceDir();
  const aiOwnerPasscode = optionalString(raw.aiOwnerPasscode);
  if (Array.from(aiOwnerPasscode).length > 100) {
    throw new ConfigError('aiOwnerPasscode 最长 100 个字符。');
  }
  const aiSoftSilenceMs = integer(raw.aiSoftSilenceMs, AI_DEFAULTS.aiSoftSilenceMs, 'aiSoftSilenceMs', 200, 5000);
  const aiHardSilenceMs = integer(raw.aiHardSilenceMs, AI_DEFAULTS.aiHardSilenceMs, 'aiHardSilenceMs', 500, 10000);
  if (aiHardSilenceMs < aiSoftSilenceMs) {
    throw new ConfigError('aiHardSilenceMs 不能小于 aiSoftSilenceMs。');
  }
  // 分机号白名单只接受 1–10 位数字分机；留空表示 AI 转接不限制数字分机。
  const aiTransferTargetsTokens = optionalString(raw.aiTransferTargets)
    .split(/[\s,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  for (const token of aiTransferTargetsTokens) {
    if (!/^\d{1,10}$/.test(token)) {
      throw new ConfigError('aiTransferTargets 只能填写 1–10 位数字分机号，多个用逗号或换行分隔。');
    }
  }
  const aiTransferTargets = [...new Set(aiTransferTargetsTokens)].join(',');

  // 以下集中构造最终配置：布尔开关均只在显式给出目标值时改变默认行为，
  // 其余字段的范围与默认值必须与 config-schema.js / DEFAULTS 保持一致。
  return {
    server,
    port: integer(portInput, transport === 'tls' ? 5061 : 5060, 'port', 1, 65535),
    transport,
    srtp,
    localPort: integer(raw.localPort, DEFAULTS.localPort, 'localPort', 1, 65535),
    username,
    publicAddress,
    password,
    passwordRef,
    passwordFile,
    tlsVerify,
    tlsCaFile,
    tlsCertFile,
    tlsKeyFile,
    tlsServerName,
    recipients,
    defaultRecipient,
    register: raw.register !== false,
    registerExpiresSeconds: integer(raw.registerExpiresSeconds, DEFAULTS.registerExpiresSeconds, 'registerExpiresSeconds', 30, 3600),
    registerTimeoutMs: integer(raw.registerTimeoutMs, DEFAULTS.registerTimeoutMs, 'registerTimeoutMs', 1000, 60000),
    ringTimeoutMs: integer(raw.ringTimeoutMs, DEFAULTS.ringTimeoutMs, 'ringTimeoutMs', 2000, 120000),
    ttsTimeoutMs: integer(raw.ttsTimeoutMs, DEFAULTS.ttsTimeoutMs, 'ttsTimeoutMs', 1000, 120000),
    ttsProvider,
    xiaomiTtsApiKey,
    xiaomiTtsModel,
    xiaomiTtsVoice,
    xiaomiTtsInstruction,
    xiaomiTtsVoiceDesign,
    xiaomiTtsVoiceSampleFile,
    speakDelayMs: integer(raw.speakDelayMs, DEFAULTS.speakDelayMs, 'speakDelayMs', 0, 5000),
    hangupDelayMs: integer(raw.hangupDelayMs, DEFAULTS.hangupDelayMs, 'hangupDelayMs', 0, 5000),
    liveHangupTailMs: integer(raw.liveHangupTailMs, DEFAULTS.liveHangupTailMs, 'liveHangupTailMs', 0, 2000),
    hangupWaitMs: integer(raw.hangupWaitMs, DEFAULTS.hangupWaitMs, 'hangupWaitMs', 100, 5000),
    callLogEnabled,
    callLogFile: resolvedCallLogFile,
    inboundEnabled,
    inboundGreeting,
    smsEnabled,
    smsMaxChars,
    smsTimeoutMs,
    smsGatewayUser,
    smsSipExtensions,
    rtpPortMin,
    rtpPortMax,
    maxTextChars: integer(raw.maxTextChars, DEFAULTS.maxTextChars, 'maxTextChars', 1, 1000),
    recognizeSpeech: raw.recognizeSpeech !== false,
    listenTimeoutMs: integer(raw.listenTimeoutMs, DEFAULTS.listenTimeoutMs, 'listenTimeoutMs', 1000, 60000),
    silenceTimeoutMs: integer(raw.silenceTimeoutMs, DEFAULTS.silenceTimeoutMs, 'silenceTimeoutMs', 300, 10000),
    decisionEnabled: raw.decisionEnabled === true,
    decisionRingOnly: raw.decisionRingOnly === true,
    completionNotifyEnabled: raw.completionNotifyEnabled === true,
    completionRingOnly: raw.completionRingOnly === true,
    decisionMaxTurns: integer(raw.decisionMaxTurns, DEFAULTS.decisionMaxTurns, 'decisionMaxTurns', 1, 2),
    decisionModelProvider,
    decisionModel,
    decisionMinConfidence: boundedNumber(
      raw.decisionMinConfidence,
      DEFAULTS.decisionMinConfidence,
      'decisionMinConfidence',
      0,
      1,
    ),
    decisionPromptTemplate: templates.decisionPromptTemplate,
    decisionRetryPrompt: templates.decisionRetryPrompt,
    decisionPhoneDelayMs: integer(raw.decisionPhoneDelayMs, DEFAULTS.decisionPhoneDelayMs, 'decisionPhoneDelayMs', 0, 120000),
    shortSpeechMaxChars: integer(raw.shortSpeechMaxChars, DEFAULTS.shortSpeechMaxChars, 'shortSpeechMaxChars', 40, 500),
    completionMessageTemplate: templates.completionMessageTemplate,
    approvalPhoneEnabled: raw.approvalPhoneEnabled === true,
    approvalRingOnly: raw.approvalRingOnly === true,
    approvalPhoneDelayMs: integer(raw.approvalPhoneDelayMs, DEFAULTS.approvalPhoneDelayMs, 'approvalPhoneDelayMs', 0, 120000),
    approvalRecipient,
    approvalPromptTemplate: templates.approvalPromptTemplate,
    aiModeEnabled: raw.aiModeEnabled === true,
    aiAnswerScope,
    aiAnswerAllowlist: peerListText(raw.aiAnswerAllowlist, 'aiAnswerAllowlist'),
    aiDelayedAnswerEnabled: raw.aiDelayedAnswerEnabled === true,
    aiDelayedAnswerSec: integer(raw.aiDelayedAnswerSec, AI_DEFAULTS.aiDelayedAnswerSec, 'aiDelayedAnswerSec', 3, 120),
    aiReceptionPrompt,
    aiReplyMaxChars: integer(raw.aiReplyMaxChars, AI_DEFAULTS.aiReplyMaxChars, 'aiReplyMaxChars', 20, 200),
    aiSmsReplyMaxChars: integer(raw.aiSmsReplyMaxChars, AI_DEFAULTS.aiSmsReplyMaxChars, 'aiSmsReplyMaxChars', 20, 1000),
    aiMaxTurns: integer(raw.aiMaxTurns, AI_DEFAULTS.aiMaxTurns, 'aiMaxTurns', 1, 12),
    aiMaxDurationMs: integer(raw.aiMaxDurationMs, AI_DEFAULTS.aiMaxDurationMs, 'aiMaxDurationMs', 30000, 600000),
    aiGreetingDelayMs: integer(raw.aiGreetingDelayMs, AI_DEFAULTS.aiGreetingDelayMs, 'aiGreetingDelayMs', 0, 5000),
    aiSoftSilenceMs,
    aiHardSilenceMs,
    aiMinSpeechMs: integer(raw.aiMinSpeechMs, AI_DEFAULTS.aiMinSpeechMs, 'aiMinSpeechMs', 80, 1000),
    aiPreRollMs: integer(raw.aiPreRollMs, AI_DEFAULTS.aiPreRollMs, 'aiPreRollMs', 0, 1500),
    aiShortUtteranceWaitMs: integer(
      raw.aiShortUtteranceWaitMs,
      AI_DEFAULTS.aiShortUtteranceWaitMs,
      'aiShortUtteranceWaitMs',
      0,
      5000,
    ),
    aiTakeoverAnnouncement,
    aiWorkspaceDir,
    aiOwnerPeers: peerListText(raw.aiOwnerPeers, 'aiOwnerPeers'),
    aiOwnerPasscode,
    aiOwnerSessionMode,
    aiOwnerPreset,
    aiOwnerCwd,
    aiOwnerMaxTurns: integer(raw.aiOwnerMaxTurns, AI_DEFAULTS.aiOwnerMaxTurns, 'aiOwnerMaxTurns', 1, 30),
    aiOwnerMaxDurationMs: integer(raw.aiOwnerMaxDurationMs, AI_DEFAULTS.aiOwnerMaxDurationMs, 'aiOwnerMaxDurationMs', 30000, 1800000),
    aiSessionRetentionDays: integer(raw.aiSessionRetentionDays, AI_DEFAULTS.aiSessionRetentionDays, 'aiSessionRetentionDays', 1, 365),
    aiSessionMaxRecords: integer(raw.aiSessionMaxRecords, AI_DEFAULTS.aiSessionMaxRecords, 'aiSessionMaxRecords', 20, 1000),
    aiTransferEnabled: raw.aiTransferEnabled !== false,
    aiTransferTargets,
  };
}

// ── 通知对象解析 ────────────────────────────────────────────────
/**
 * 检查 SIP 必要字段，并把请求别名解析为配置白名单中的收件号码。
 * 省略或空白别名回退 defaultRecipient；只查 recipients 自有属性，因此模型
 * 直接传入原始电话号码、URI 或原型链键都会被拒绝。校验失败应在语音合成与
 * 拨号前暴露为 ConfigError。
 *
 * @param {object} config normalizeConfig() 返回的当次配置。
 * @param {string|undefined} requestedAlias 调用方/模型传入的通知对象别名。
 * @returns {{alias: string, number: string}} 白名单中的别名及其 SIP 用户号码。
 * @throws {ConfigError} 缺少 server/username/recipients、未指定别名或别名未登记时抛出。
 */
export function resolveTarget(config, requestedAlias) {
  const missing = [];
  if (!config.server) {
    missing.push('server');
  }
  if (!config.username) {
    missing.push('username');
  }
  const aliases = Object.keys(config.recipients);
  if (aliases.length === 0) {
    missing.push('recipients');
  }
  if (missing.length > 0) {
    throw new ConfigError(
      `SIP 通知尚未配置完整，缺少：${missing.join('、')}。请在 DSH 插件配置中填写这些字段。`,
    );
  }

  const alias = typeof requestedAlias === 'string' && requestedAlias.trim()
    ? requestedAlias.trim()
    : config.defaultRecipient;
  if (!alias) {
    throw new ConfigError(
      `未指定通知对象，且未配置 defaultRecipient。可用对象：${aliases.join('、')}`,
    );
  }
  // 使用 Object.hasOwn 而不是 in/直接下标，避免 toString、__proto__ 等原型键
  // 被当作已登记别名；最终号码只可能来自 normalizeRecipients() 构建的白名单表。
  if (!Object.hasOwn(config.recipients, alias)) {
    throw new ConfigError(
      `通知对象「${alias}」未登记。可用对象：${aliases.join('、')}；recipient 只能填配置中的别名，不能填电话号码。`,
    );
  }
  return { alias, number: config.recipients[alias] };
}

// ── 普通通知正文校验 ────────────────────────────────────────────
/**
 * 校验并规范化普通通知正文：必须是字符串、不能为空白，并把连续空白折叠为
 * 单个空格后 trim。长度按 Unicode 码点（Array.from）计数并与 maxTextChars
 * 比较，在 TTS 合成前拦截空文本或超长文本。
 *
 * @param {unknown} rawMessage 调用方传入的 message。
 * @param {number} maxTextChars 当前配置允许的最大字符数。
 * @returns {string} 折叠空白后的正文。
 * @throws {ConfigError} 不是字符串、为空或超长时抛出。
 */
export function normalizeMessage(rawMessage, maxTextChars) {
  if (typeof rawMessage !== 'string') {
    throw new ConfigError('message 必须是字符串。');
  }
  // 折叠所有空白（含换行/制表符），既避免“看起来非空”的空白文本进入 TTS，
  // 也让长度上限与实际口播文本一致。
  const message = rawMessage.replace(/\s+/g, ' ').trim();
  if (!message) {
    throw new ConfigError('message 不能为空。');
  }
  // 用码点而非 UTF-16 代码单元计数，避免 emoji 等增补平面字符被算成两倍长度。
  const length = Array.from(message).length;
  if (length > maxTextChars) {
    throw new ConfigError(`message 太长（${length} 字），最多 ${maxTextChars} 字。`);
  }
  return message;
}
