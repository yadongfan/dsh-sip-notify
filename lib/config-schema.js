// DSH 可视化配置 schema（Host 侧）。
//
// 这里只声明「配置长什么样、默认值是什么」，不做运行期校验；
// 真正规范化配置由 lib/config.js 的 normalizeConfig 负责。
// 浏览器端 client.js 通过同一份 schema 渲染配置表单，因此字段默认值
// 必须与 DIALOGUE_DEFAULTS 保持一致。

import Schema from '@deepseek-ai/schemastery';

import { DIALOGUE_DEFAULTS } from './dialogue/templates.js';

export const Config = Schema.object({
  // ── SIP 服务器与账号 ──────────────────────────────────────────
  server: Schema.string().default(''),
  port: Schema.number().step(1).min(0).max(65535).default(0),
  transport: Schema.union(['udp', 'tcp', 'tls']).default('udp'),
  srtp: Schema.boolean().default(false),
  username: Schema.string().default(''),
  password: Schema.string().default(''),
  passwordRef: Schema.string().default('DSH_SIP_NOTIFY_PASSWORD'),
  passwordFile: Schema.string().default(''),
  recipients: Schema.dict(Schema.string()).default({}),
  defaultRecipient: Schema.string().default(''),
  register: Schema.boolean().default(true),

  // ── 注册、呼叫与挂断时长 ──────────────────────────────────────
  registerExpiresSeconds: Schema.number().step(1).min(30).max(3600).default(300),
  registerTimeoutMs: Schema.number().step(1).min(1000).max(60000).default(10000),
  ringTimeoutMs: Schema.number().step(1).min(2000).max(120000).default(30000),
  ttsTimeoutMs: Schema.number().step(1).min(1000).max(120000).default(45000),
  speakDelayMs: Schema.number().step(1).min(0).max(5000).default(250),
  hangupDelayMs: Schema.number().step(1).min(0).max(5000).default(250),
  hangupWaitMs: Schema.number().step(1).min(100).max(5000).default(1500),

  // ── 本地网络与 RTP 端口 ──────────────────────────────────────
  localPort: Schema.number().step(1).min(1).max(65535).default(5070),
  publicAddress: Schema.string().default(''),
  rtpPortMin: Schema.number().step(1).min(1024).max(65535).default(16000),
  rtpPortMax: Schema.number().step(1).min(1024).max(65535).default(16100),

  // ── 普通通知与回复识别 ────────────────────────────────────────
  maxTextChars: Schema.number().step(1).min(1).max(1000).default(300),
  recognizeSpeech: Schema.boolean().default(true),
  listenTimeoutMs: Schema.number().step(1).min(1000).max(60000).default(10000),
  silenceTimeoutMs: Schema.number().step(1).min(300).max(10000).default(1500),

  // ── TLS / SRTP 证书与校验 ─────────────────────────────────────
  tlsVerify: Schema.boolean().default(true),
  tlsCaFile: Schema.string().default(''),
  tlsCertFile: Schema.string().default(''),
  tlsKeyFile: Schema.string().default(''),
  tlsServerName: Schema.string().default(''),

  // ── 电话确认、完成通知、审批电话（三个独立开关，默认全关）────
  decisionEnabled: Schema.boolean().default(false),
  completionNotifyEnabled: Schema.boolean().default(false),
  approvalPhoneEnabled: Schema.boolean().default(false),

  // ── 电话确认的轮数、判定模型与口播模板 ────────────────────────
  decisionMaxTurns: Schema.number().step(1).min(1).max(2).default(DIALOGUE_DEFAULTS.decisionMaxTurns),
  decisionModelProvider: Schema.string().default(DIALOGUE_DEFAULTS.decisionModelProvider),
  decisionModel: Schema.string().default(DIALOGUE_DEFAULTS.decisionModel),
  decisionMinConfidence: Schema.number().min(0).max(1).default(DIALOGUE_DEFAULTS.decisionMinConfidence),
  decisionPromptTemplate: Schema.string().default(DIALOGUE_DEFAULTS.decisionPromptTemplate),
  decisionRetryPrompt: Schema.string().default(DIALOGUE_DEFAULTS.decisionRetryPrompt),

  // ── 短语音长度上限与完成通知模板 ──────────────────────────────
  shortSpeechMaxChars: Schema.number().step(1).min(40).max(500).default(DIALOGUE_DEFAULTS.shortSpeechMaxChars),
  completionMessageTemplate: Schema.string().default(DIALOGUE_DEFAULTS.completionMessageTemplate),

  // ── 权限审批电话桥 ────────────────────────────────────────────
  approvalPhoneDelayMs: Schema.number().step(1).min(0).max(120000).default(DIALOGUE_DEFAULTS.approvalPhoneDelayMs),
  approvalRecipient: Schema.string().default(DIALOGUE_DEFAULTS.approvalRecipient),
  approvalPromptTemplate: Schema.string().default(DIALOGUE_DEFAULTS.approvalPromptTemplate),
}).volatile();
