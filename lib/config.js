// 配置解析与通知对象白名单。
//
// 这里不做 I/O，只把 DSH 传入的原始配置规范化成内部统一结构；密码可以是
// 直填值、DSH 凭据、环境变量或本地密码文件，均由 SipNotifier 在调用时读取。

import { DIALOGUE_DEFAULTS, templateError } from './dialogue/templates.js';

// ── 错误类型 ────────────────────────────────────────────────────
export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
    this.code = 'SIP_NOTIFY_CONFIG';
  }
}

// ── 字段格式约束 ────────────────────────────────────────────────
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const SIP_USER_RE = /^[0-9A-Za-z_.+*-]{1,64}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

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
  hangupWaitMs: 1500,
  rtpPortMin: 16000,
  rtpPortMax: 16100,
  maxTextChars: 300,
  recognizeSpeech: true,
  listenTimeoutMs: 10000,
  silenceTimeoutMs: 1500,
  passwordRef: 'DSH_SIP_NOTIFY_PASSWORD',
  ...DIALOGUE_DEFAULTS,
});

// ── 基础校验工具 ────────────────────────────────────────────────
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
function normalizeRecipients(raw) {
  const result = {};
  if (raw === undefined || raw === null) {
    return result;
  }
  let entries;
  if (Array.isArray(raw)) {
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
function optionalString(value) {
  if (value === undefined || value === null) {
    return '';
  }
  return String(value).trim();
}

// ── 配置规范化主入口 ────────────────────────────────────────────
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
  // 直填密码是最直接的配置方式；空字符串表示「未配置」，继续走凭据/密码文件回退。
  const password = typeof raw.password === 'string' ? raw.password : '';

  const transport = optionalString(raw.transport).toLowerCase() || DEFAULTS.transport;
  if (!['udp', 'tcp', 'tls'].includes(transport)) {
    throw new ConfigError('transport 只支持 udp、tcp 或 tls。');
  }
  const srtp = raw.srtp === true;
  if (srtp && transport !== 'tls') {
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
  if (Boolean(tlsCertFile) !== Boolean(tlsKeyFile)) {
    throw new ConfigError('tlsCertFile 与 tlsKeyFile 必须同时配置，或同时留空。');
  }

  // Config schema 用 0 表示「自动」：端口省略时按传输方式选择默认值
  // （TLS 5061，UDP/TCP 5060）。
  const portInput = raw.port === 0 ? undefined : raw.port;
  const rtpPortMin = integer(raw.rtpPortMin, DEFAULTS.rtpPortMin, 'rtpPortMin', 1024, 65535);
  const rtpPortMax = integer(raw.rtpPortMax, DEFAULTS.rtpPortMax, 'rtpPortMax', 1024, 65535);
  if (rtpPortMin > rtpPortMax || rtpPortMax - rtpPortMin < 1) {
    throw new ConfigError('rtpPortMin 必须小于 rtpPortMax，且至少提供两个 RTP 端口。');
  }

  const recipients = normalizeRecipients(raw.recipients);
  const aliases = Object.keys(recipients);
  const defaultRecipient = optionalString(raw.defaultRecipient)
    || (aliases.length === 1 ? aliases[0] : '');
  const approvalRecipient = optionalString(raw.approvalRecipient);
  if (approvalRecipient && !Object.hasOwn(recipients, approvalRecipient)) {
    throw new ConfigError(
      `approvalRecipient「${approvalRecipient}」未登记。可用对象：${aliases.join('、') || '无'}；只能填配置中的别名。`,
    );
  }

  const decisionModelProvider = optionalString(raw.decisionModelProvider);
  const decisionModel = optionalString(raw.decisionModel);
  if (Boolean(decisionModelProvider) !== Boolean(decisionModel)) {
    throw new ConfigError('decisionModelProvider 与 decisionModel 必须同时配置，或同时留空。');
  }

  const templates = {
    decisionPromptTemplate: optionalString(raw.decisionPromptTemplate) || DIALOGUE_DEFAULTS.decisionPromptTemplate,
    decisionRetryPrompt: optionalString(raw.decisionRetryPrompt) || DIALOGUE_DEFAULTS.decisionRetryPrompt,
    completionMessageTemplate: optionalString(raw.completionMessageTemplate) || DIALOGUE_DEFAULTS.completionMessageTemplate,
    approvalPromptTemplate: optionalString(raw.approvalPromptTemplate) || DIALOGUE_DEFAULTS.approvalPromptTemplate,
  };
  for (const [field, template] of Object.entries(templates)) {
    const error = templateError(template, field);
    if (error) {
      throw new ConfigError(error);
    }
  }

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
    speakDelayMs: integer(raw.speakDelayMs, DEFAULTS.speakDelayMs, 'speakDelayMs', 0, 5000),
    hangupDelayMs: integer(raw.hangupDelayMs, DEFAULTS.hangupDelayMs, 'hangupDelayMs', 0, 5000),
    hangupWaitMs: integer(raw.hangupWaitMs, DEFAULTS.hangupWaitMs, 'hangupWaitMs', 100, 5000),
    rtpPortMin,
    rtpPortMax,
    maxTextChars: integer(raw.maxTextChars, DEFAULTS.maxTextChars, 'maxTextChars', 1, 1000),
    recognizeSpeech: raw.recognizeSpeech !== false,
    listenTimeoutMs: integer(raw.listenTimeoutMs, DEFAULTS.listenTimeoutMs, 'listenTimeoutMs', 1000, 60000),
    silenceTimeoutMs: integer(raw.silenceTimeoutMs, DEFAULTS.silenceTimeoutMs, 'silenceTimeoutMs', 300, 10000),
    decisionEnabled: raw.decisionEnabled === true,
    completionNotifyEnabled: raw.completionNotifyEnabled === true,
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
    shortSpeechMaxChars: integer(raw.shortSpeechMaxChars, DEFAULTS.shortSpeechMaxChars, 'shortSpeechMaxChars', 40, 500),
    completionMessageTemplate: templates.completionMessageTemplate,
    approvalPhoneEnabled: raw.approvalPhoneEnabled === true,
    approvalPhoneDelayMs: integer(raw.approvalPhoneDelayMs, DEFAULTS.approvalPhoneDelayMs, 'approvalPhoneDelayMs', 0, 120000),
    approvalRecipient,
    approvalPromptTemplate: templates.approvalPromptTemplate,
  };
}

// ── 通知对象解析 ────────────────────────────────────────────────
// 只接受配置白名单中的别名；模型直接传入原始电话号码会被拒绝。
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
  if (!Object.hasOwn(config.recipients, alias)) {
    throw new ConfigError(
      `通知对象「${alias}」未登记。可用对象：${aliases.join('、')}；recipient 只能填配置中的别名，不能填电话号码。`,
    );
  }
  return { alias, number: config.recipients[alias] };
}

// ── 普通通知正文校验 ────────────────────────────────────────────
export function normalizeMessage(rawMessage, maxTextChars) {
  if (typeof rawMessage !== 'string') {
    throw new ConfigError('message 必须是字符串。');
  }
  const message = rawMessage.replace(/\s+/g, ' ').trim();
  if (!message) {
    throw new ConfigError('message 不能为空。');
  }
  const length = Array.from(message).length;
  if (length > maxTextChars) {
    throw new ConfigError(`message 太长（${length} 字），最多 ${maxTextChars} 字。`);
  }
  return message;
}
