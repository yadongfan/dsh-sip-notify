// DSH 插件配置的 schemastery schema（Host 侧导出，DSH 配置系统与可视化
// 表单据此渲染/识别字段）。
//
// 职责与边界：
// - 这里只声明字段名、类型、默认值、数值步进/范围、枚举与布尔开关，并在
//   末尾用 .volatile() 声明整个配置是根级 volatile 引用；它不执行跨字段
//   校验或运行期规范化，也不读取密码/TLS 文件、不做网络 I/O。
// - 真正的最终规则在 lib/core/config/config.js 的 normalizeConfig()：空值回退、字符串
//   字符集与长度、recipients 别名表与 approvalRecipient 白名单
//   （defaultRecipient 由 resolveTarget() 在实际选择收件人时再校验）、
//   SRTP 必须搭配 TLS、tlsCertFile/tlsKeyFile 必须成对、RTP 端口区间至少
//   容纳两个端口、decisionModelProvider 与 decisionModel 同时为空或同时
//   非空、模板变量白名单等，都在每次操作读取配置时由它校验并抛
//   ConfigError。schema 的数值范围/默认值与 config.js 的 DEFAULTS 以及
//   客户端 client.js 的早期表单校验保持一致，但 Host 的 normalizeConfig()
//   才是权威，客户端校验只是提前提示。
// - 对话/短语音字段默认值统一来自 DIALOGUE_DEFAULTS，其余字段与
//   lib/core/config/config.js 的 DEFAULTS 手工对齐；test/client.test.js 等测试会防止
//   两端默认值漂移。
// - .volatile() 让 DSH 配置页保存后同一引用通过 get() 暴露实时值，调用方
//   每次操作重新规范化；连接类参数变化由 SipNotifier 在下次操作前重建栈。
// - port 的默认值 0 只是“自动”占位，normalizeConfig() 会按 transport 解析
//   为 TLS 5061 或 UDP/TCP 5060。三个电话功能开关默认全部关闭：关闭时工具
//   仍注册但会在执行/拨号前拒绝，审批电话桥直接委托 next()。

import Schema from '@deepseek-ai/schemastery';

import { AI_DEFAULTS } from '../../ai/reception/defaults.js';
import { DIALOGUE_DEFAULTS } from '../../conversation/dialogue/templates.js';
import {
  XIAOMI_TTS_DEFAULT_MODEL,
  XIAOMI_TTS_DEFAULT_VOICE,
  XIAOMI_TTS_MODELS,
  XIAOMI_TTS_PROVIDER_ID,
  XIAOMI_TTS_VOICES,
} from '../../speech/providers/xiaomi-tts.js';

export const Config = Schema.object({
  // ── SIP 服务器与账号 ──────────────────────────────────────────
  server: Schema.string().default(''),
  // 0 表示自动选择端口；运行期 normalizeConfig() 按 transport 解析为 5061 或 5060。
  port: Schema.number().step(1).min(0).max(65535).default(0),
  transport: Schema.union(['udp', 'tcp', 'tls']).default('udp'),
  // 仅为布尔声明；运行期还要求 srtp=true 时 transport 必须为 tls（SDES 依赖 TLS 信令）。
  srtp: Schema.boolean().default(false),
  username: Schema.string().default(''),
  // 直填密码会明文保存在 profile；留空时由 SipNotifier 按 passwordFile → DSH 凭据(passwordRef) → 环境变量回退读取。
  password: Schema.string().default(''),
  passwordRef: Schema.string().default('DSH_SIP_NOTIFY_PASSWORD'),
  passwordFile: Schema.string().default(''),
  // recipients 只是别名字典；别名长度、号码字符集与白名单校验在 normalizeConfig() 中完成。
  recipients: Schema.dict(Schema.string()).default({}),
  defaultRecipient: Schema.string().default(''),
  register: Schema.boolean().default(true),

  // ── 注册、呼叫与挂断时长 ──────────────────────────────────────
  registerExpiresSeconds: Schema.number().step(1).min(30).max(3600).default(300),
  registerTimeoutMs: Schema.number().step(1).min(1000).max(60000).default(10000),
  ringTimeoutMs: Schema.number().step(1).min(2000).max(120000).default(30000),
  ttsTimeoutMs: Schema.number().step(1).min(1000).max(120000).default(45000),
  // 语音合成提供方：默认沿用 DSH 的 textToSpeech；选 xiaomi 后使用小米 MiMo TTS
  // 与用户填写的 API Key，STT 不受影响。模型/音色白名单与 lib/core/config/config.js 一致。
  ttsProvider: Schema.union(['dsh', XIAOMI_TTS_PROVIDER_ID]).default('dsh'),
  xiaomiTtsApiKey: Schema.string().default(''),
  xiaomiTtsModel: Schema.union([...XIAOMI_TTS_MODELS]).default(XIAOMI_TTS_DEFAULT_MODEL),
  xiaomiTtsVoice: Schema.union([...XIAOMI_TTS_VOICES]).default(XIAOMI_TTS_DEFAULT_VOICE),
  xiaomiTtsInstruction: Schema.string().default(''),
  xiaomiTtsVoiceDesign: Schema.string().default(''),
  xiaomiTtsVoiceSampleFile: Schema.string().default(''),
  speakDelayMs: Schema.number().step(1).min(0).max(5000).default(250),
  hangupDelayMs: Schema.number().step(1).min(0).max(5000).default(250),
  // 实时通话挂断前总尾音缓冲：先发静音 RTP，再等待剩余时间，让网关抖动缓冲与播放缓冲把最后一句播完。
  liveHangupTailMs: Schema.number().step(1).min(0).max(2000).default(500),
  hangupWaitMs: Schema.number().step(1).min(100).max(5000).default(1500),
  // 呼叫记录日志默认开启；callLogFile 留空使用 DSH 数据目录下的默认路径，非空时必须是绝对路径。
  callLogEnabled: Schema.boolean().default(true),
  callLogFile: Schema.string().default(''),
  // SIP 来电与 SIP MESSAGE 短信默认启用；greeting 用于 AI 接听时的首句播报。
  inboundEnabled: Schema.boolean().default(true),
  inboundGreeting: Schema.string().default('您好，这里是 DeepSeek 语音助理，请讲。'),
  smsEnabled: Schema.boolean().default(true),
  smsMaxChars: Schema.number().step(1).min(1).max(2000).default(1000),
  smsTimeoutMs: Schema.number().step(1).min(1000).max(60000).default(10000),
  // 蜂窝短信网关：网关作为 SIP 分机注册在 PBX 上；配置后除白名单分机外，
  // 出站短信经网关由手机蜂窝发送。白名单与分机号合法性由 normalizeConfig() 校验。
  smsGatewayUser: Schema.string().default(''),
  smsSipExtensions: Schema.string().default(''),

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
  // tlsVerify 默认开启证书链与主机名校验；仅显式 false 才关闭，供受控排障使用。
  tlsVerify: Schema.boolean().default(true),
  tlsCaFile: Schema.string().default(''),
  tlsCertFile: Schema.string().default(''),
  tlsKeyFile: Schema.string().default(''),
  tlsServerName: Schema.string().default(''),

  // ── 电话确认、完成通知、审批电话（三个独立开关，默认全关）────
  decisionEnabled: Schema.boolean().default(false),
  completionNotifyEnabled: Schema.boolean().default(false),
  approvalPhoneEnabled: Schema.boolean().default(false),
  // 仅响铃模式：电话确认/完成通知/审批电话只拨号提醒，不合成也不播放语音；
  // 电话确认不产生选择结果，审批电话仍 fail-closed。
  decisionRingOnly: Schema.boolean().default(false),
  completionRingOnly: Schema.boolean().default(false),
  approvalRingOnly: Schema.boolean().default(false),

  // ── 电话确认的轮数、判定模型与口播模板 ────────────────────────
  decisionMaxTurns: Schema.number().step(1).min(1).max(2).default(DIALOGUE_DEFAULTS.decisionMaxTurns),
  decisionModelProvider: Schema.string().default(DIALOGUE_DEFAULTS.decisionModelProvider),
  decisionModel: Schema.string().default(DIALOGUE_DEFAULTS.decisionModel),
  decisionMinConfidence: Schema.number().min(0).max(1).default(DIALOGUE_DEFAULTS.decisionMinConfidence),
  // 普通 ask_user_question 等待桌面回答的宽限期；到期无人处理再自动拨打确认电话。
  decisionPhoneDelayMs: Schema.number().step(1).min(0).max(120000).default(DIALOGUE_DEFAULTS.decisionPhoneDelayMs),
  // 模板只在此声明默认值；空值回退、未知变量与成品长度上限由 normalizeConfig()/DialogueService 校验。
  decisionPromptTemplate: Schema.string().default(DIALOGUE_DEFAULTS.decisionPromptTemplate),
  decisionRetryPrompt: Schema.string().default(DIALOGUE_DEFAULTS.decisionRetryPrompt),

  // ── 短语音长度上限与完成通知模板 ──────────────────────────────
  shortSpeechMaxChars: Schema.number().step(1).min(40).max(500).default(DIALOGUE_DEFAULTS.shortSpeechMaxChars),
  completionMessageTemplate: Schema.string().default(DIALOGUE_DEFAULTS.completionMessageTemplate),

  // ── 权限审批电话桥 ────────────────────────────────────────────
  approvalPhoneDelayMs: Schema.number().step(1).min(0).max(120000).default(DIALOGUE_DEFAULTS.approvalPhoneDelayMs),
  approvalRecipient: Schema.string().default(DIALOGUE_DEFAULTS.approvalRecipient),
  approvalPromptTemplate: Schema.string().default(DIALOGUE_DEFAULTS.approvalPromptTemplate),

  // ── AI 模式：自动接听、客户会话/记忆、机主电话任务、接管 ──────────
  aiModeEnabled: Schema.boolean().default(AI_DEFAULTS.aiModeEnabled),
  aiAnswerScope: Schema.union(['all', 'contacts', 'allowlist']).default(AI_DEFAULTS.aiAnswerScope),
  aiAnswerAllowlist: Schema.string().default(AI_DEFAULTS.aiAnswerAllowlist),
  aiDelayedAnswerEnabled: Schema.boolean().default(AI_DEFAULTS.aiDelayedAnswerEnabled),
  aiDelayedAnswerSec: Schema.number().step(1).min(3).max(120).default(AI_DEFAULTS.aiDelayedAnswerSec),
  aiReceptionPrompt: Schema.string().default(AI_DEFAULTS.aiReceptionPrompt),
  aiReplyMaxChars: Schema.number().step(1).min(20).max(200).default(AI_DEFAULTS.aiReplyMaxChars),
  aiSmsReplyMaxChars: Schema.number().step(1).min(20).max(1000).default(AI_DEFAULTS.aiSmsReplyMaxChars),
  aiMaxTurns: Schema.number().step(1).min(1).max(12).default(AI_DEFAULTS.aiMaxTurns),
  aiMaxDurationMs: Schema.number().step(1).min(30000).max(600000).default(AI_DEFAULTS.aiMaxDurationMs),
  aiGreetingDelayMs: Schema.number().step(1).min(0).max(5000).default(AI_DEFAULTS.aiGreetingDelayMs),
  aiSoftSilenceMs: Schema.number().step(1).min(200).max(5000).default(AI_DEFAULTS.aiSoftSilenceMs),
  aiHardSilenceMs: Schema.number().step(1).min(500).max(10000).default(AI_DEFAULTS.aiHardSilenceMs),
  aiMinSpeechMs: Schema.number().step(1).min(80).max(1000).default(AI_DEFAULTS.aiMinSpeechMs),
  aiPreRollMs: Schema.number().step(1).min(0).max(1500).default(AI_DEFAULTS.aiPreRollMs),
  aiShortUtteranceWaitMs: Schema.number().step(1).min(0).max(5000).default(AI_DEFAULTS.aiShortUtteranceWaitMs),
  aiTakeoverAnnouncement: Schema.string().default(AI_DEFAULTS.aiTakeoverAnnouncement),
  aiWorkspaceDir: Schema.string().default(AI_DEFAULTS.aiWorkspaceDir),
  aiOwnerPeers: Schema.string().default(AI_DEFAULTS.aiOwnerPeers),
  aiOwnerPasscode: Schema.string().default(AI_DEFAULTS.aiOwnerPasscode),
  aiOwnerSessionMode: Schema.union(['new', 'single']).default(AI_DEFAULTS.aiOwnerSessionMode),
  aiOwnerPreset: Schema.string().default(AI_DEFAULTS.aiOwnerPreset),
  aiOwnerCwd: Schema.string().default(AI_DEFAULTS.aiOwnerCwd),
  aiOwnerMaxTurns: Schema.number().step(1).min(1).max(30).default(AI_DEFAULTS.aiOwnerMaxTurns),
  aiOwnerMaxDurationMs: Schema.number().step(1).min(30000).max(1800000).default(AI_DEFAULTS.aiOwnerMaxDurationMs),
  aiSessionRetentionDays: Schema.number().step(1).min(1).max(365).default(AI_DEFAULTS.aiSessionRetentionDays),
  aiSessionMaxRecords: Schema.number().step(1).min(20).max(1000).default(AI_DEFAULTS.aiSessionMaxRecords),
  aiTransferEnabled: Schema.boolean().default(AI_DEFAULTS.aiTransferEnabled),
  aiTransferTargets: Schema.string().default(AI_DEFAULTS.aiTransferTargets),
  // 根级 volatile：DSH 保存配置页后通过 .get() 提供实时值，调用方每次操作重新读取并规范化。
}).volatile();
