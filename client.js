// DSH Web 客户端插件：在 Plugins 页面、原生设置弹层和软电话面板内渲染同一套
// 分类 SIP 设置表单，并在左侧提供 SIP 通话入口。
//
// 功能：读写 Host 侧 `sip-notify` 的根级配置，覆盖 SIP 服务器/账号/传输、
// TLS/SRTP、通知对象白名单，以及语音识别回复、电话确认、任务完成通知、
// 审批电话兜底的开关、默认值、范围与口播模板。SIP 密码只在本机设置页
// 保存，不经过 Agent 对话。左侧 `sidebar.panellist` 的“SIP 通话”入口打开
// `main` 的软电话面板，面板通过 Host 的只读路由读取通话与短信状态；右上角
// 齿轮直接切到面板内嵌的 SIP 设置视图（不依赖插件页导航），原生设置弹层的
// “SIP 设置”分区与插件行配置页也共用同一个表单宿主。根作用域
// `shell.overlay` 除了全局来电接听与未接提示，还会在收到新入站短信时弹出通知；
// 点击通知会切到“SIP 通话”面板并选中对应会话（`smsPanelBridge` + `ctx.layout`）。
// 软电话面板用 `smsReadStore` 在联系人快捷按钮/短信标签/会话列表显示未读角标，
// 未读入站气泡带“未读”高亮；会话可见停留后标已读，存档在 localStorage。
// 左侧 `sidebar.panellist.trailing` 入口角标在存在未接来电或未读入站短信时
// 显示小红点，由全局轮询同步的状态驱动（不依赖软电话面板是否已打开）。
//
// DSH 加载方式：客户端插件以单文件 UMD 工厂形式由 DSH 客户端模块加载器
// 通过 `window.__ModuleLoader__.load` 加载；`factory(require)` 只向 DSH 取
// `react`，不导入 Host 模块，也不能拆成 ESM 或额外源码文件。导出对象用
// `inject: ['slots', 'locale']` 声明依赖，由 `apply(ctx)` 借 `ctx.effect`
// 把表单挂到 `plugins.row.config` / `settings.section` 插槽并注册双语文案
// （locale 命名空间 NS），样式通过组件内联 `<style>` 注入；可选的 `configForms`
// 服务只能经 `ctx.inject(['configForms'])`（或 `ctx.get`）取得，再通过可订阅的
// `configFormsBridge` 交给面板内嵌设置视图。未声明 inject 时直接读 `ctx.configForms`
// 会被 Cordis 拒绝（`cannot get property "configForms" without inject`）。
//
// 数据流：Host（插件行配置页）把表单对象经 props.form 传入；`SipNotifyConfigHost`
// 则从共享 `configForms.get('sip-notify')` 读取快照并订阅变化。`form.state` 是当前配置快照
// （status 为 loading/ready/unavailable，另有 value、revision、writable）；
// 组件只在快照 ready 且有 value 时用 `makeDraft` 生成可编辑草稿，用户输入
// 只改本地 draft，不直接改 form。保存时先用 `validateDraft` 做本地校验，
// 再由 `buildOperations` 生成整份配置的 `{ op: 'set', path: [key], value }`
// 操作列表，连同当前 `snapshot.revision` 交给 `form.mutate(operations,
// revision)` 提交；Host 侧 `normalizeConfig()` 做最终校验，并在 revision
// 过期时拒绝提交，防止覆盖别处（或其他页面）刚保存的修改。
//
// 分区：多语言词典（zh/en）→ 对话功能默认值与校验元数据 → 表单草稿与
// 校验/保存操作生成 → 基础表单控件 → SipNotifyConfigForm 主组件（按 CONFIG_TABS
// 分七个页签）→ SipNotifyConfigHost 共享宿主 → 样式
// STYLE → 客户端入口 apply。`zh` 与 `en` 的键必须一一对应；
// `DIALOGUE_DEFAULTS`、`STRING_FIELDS`、`NUMERIC_LIMITS` 是 Host 配置默认值
// 与数值范围的副本，改动时须同步 Host（客户端校验只是早期提示，不是权威
// 规则；`test/client.test.js` 负责防止两侧漂移）。
//
// 关键不变量：草稿是控件的唯一数据源；用户有未保存改动（dirty）时，外部
// 快照的自动同步绝不覆盖草稿；`writable !== true` 一律视为只读；保存必须
// 带 revision，被接受后才清除 dirty；所有草稿修改都经 update /
// updateRecipient / addRecipient / removeRecipient，并同步 dirty 与提示。

window.__ModuleLoader__.load({
  id: '@local/dsh-sip-notify',
  /**
   * UMD 工厂：向 DSH 客户端模块加载器提供 React 依赖并构造插件定义。
   * @param {Function} require 加载器注入的 require，只用于获取 `react`。
   * @returns {{ inject: string[], apply: (ctx: object) => void }} 客户端插件模块。
   */
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef } = React;

    // locale 注册命名空间，以及 `plugins.row.config` 插槽键（包名 + 插件行 id）。
    const NS = 'sipNotifyConfig';
    const ROW_KEY = '@local/dsh-sip-notify#sip-notify';
    // Host 配置命名空间 / 设置分区 id；插件页、原生设置弹层和软电话面板共用同一份配置。
    const CONFIG_ENTRY_ID = 'sip-notify';
    // 设置页分类：字段较多，按使用频率拆分；语音合成与识别各自独立成页，避免混在通话配置里。
    const CONFIG_TABS = [
      { id: 'connection', labelKey: 'settingsTabConnection', icon: 'connection' },
      { id: 'recipients', labelKey: 'settingsTabRecipients', icon: 'recipients' },
      { id: 'calls', labelKey: 'settingsTabCalls', icon: 'calls' },
      { id: 'tts', labelKey: 'settingsTabTts', icon: 'tts' },
      { id: 'stt', labelKey: 'settingsTabStt', icon: 'stt' },
      { id: 'dialogue', labelKey: 'settingsTabDialogue', icon: 'dialogue' },
      { id: 'advanced', labelKey: 'settingsTabAdvanced', icon: 'advanced' },
    ];

    // ── 多语言文案（中文 / 英文）────────────────────────────────
    // 中文界面文案同时是缺省词典，也是 Host 未注入翻译函数时的回退来源。
    const zh = {
      summary: '配置 SIP 服务器、通知对象、语音合成/识别、软电话与短信、电话确认、任务完成通知、审批电话与呼叫日志。',
      description: '在这里配置 SIP 服务器、账号、TLS/SRTP 加密、通知对象、语音合成与识别、软电话与短信，以及电话确认/完成通知/权限审查的电话确认。保存后生效。',
      panel: 'SIP 通话',
      callLogTitle: '拨打记录',
      callLogDescription: '显示呼叫与短信记录：包含呼叫元数据、实时通话挂断诊断、短信正文，以及 AI 通话的播报原文和对方回复；不包含原始音频。',
      callLogRefresh: '刷新',
      callLogLoading: '正在读取拨打记录…',
      callLogError: '读取拨打记录失败：',
      callLogDisabled: '呼叫日志已关闭。请在“SIP 设置 → 高级 → 呼叫日志”开启“启用呼叫日志”；callLogFile 可留空使用默认路径。',
      callLogEmpty: '还没有拨打记录。',
      callLogTruncated: '仅显示最近的一部分记录。',
      callLogCompleted: '已完成',
      callLogFailed: '失败',
      callLogMissed: '未接来电',
      callLogDeclined: '已拒接',
      callLogCancelled: '已取消',
      callLogNoAnswer: '无人接听',
      callLogKindNotify: '普通通知',
      callLogKindDecision: '电话确认',
      callLogKindCompletion: '完成通知',
      callLogKindApproval: '审批电话',
      callLogKindDial: '手动外呼',
      callLogKindInbound: '来电',
      callLogKindUnknown: '呼叫',
      callLogFileLabel: '日志文件：',
      callLogRounds: '轮次',
      callLogUnavailable: '当前页面无法访问 Host 接口。',
      callLogInvalid: 'Host 返回了无法识别的呼叫记录。',
      phoneTitle: 'SIP 通话',
      phoneSubtitle: '拨号、接听、短信与通话记录',
      phoneOnline: '就绪',
      phoneUnconfigured: '未配置',
      phoneOffline: '未连接',
      phoneRegistering: '注册中',
      phoneDialTab: '拨号',
      phoneCallsTab: '通话记录',
      phoneMessagesTab: '短信',
      phoneDialPlaceholder: '输入号码或分机号',
      phoneBackspace: '删除最后一位',
      phoneCall: '拨打',
      phoneCalling: '正在呼叫…',
      phoneHangup: '挂断',
      phoneAnswer: '接听',
      phoneDecline: '拒接',
      phoneAiAnswer: 'AI 接听',
      phoneSoftMode: '实时通话',
      phoneAiMode: 'AI 语音播报',
      phoneAiMessagePlaceholder: '输入要朗读的文本…',
      phoneContacts: '联系人',
      phoneNoContacts: '还没有登记联系人',
      phoneIncoming: '来电',
      phoneIncomingTitle: 'SIP 来电',
      phoneIncomingHint: '正在等待接听',
      phoneSettings: 'SIP 设置',
      phoneSettingsUnavailable: '当前无法读取 SIP 配置，请到插件页面打开设置。',
      settingsHeading: 'SIP 设置',
      settingsSubtitle: '配置连接、通知对象、电话与 AI 应答',
      settingsTabLabel: '设置分类',
      settingsTabConnection: '连接与账号',
      settingsTabRecipients: '通知对象',
      settingsTabCalls: '通话与短信',
      settingsTabTts: '语音合成',
      settingsTabStt: '语音识别',
      settingsTabDialogue: 'AI 电话',
      settingsTabAdvanced: '高级',
      settingsBackToPhone: '返回软电话',
      settingsOpenPluginPage: '在插件页面打开',
      settingsUnsaved: '有未保存的更改',
      settingsAllSaved: '所有更改已保存',
      settingsShowPassword: '显示',
      settingsHidePassword: '隐藏',
      settingsShowPasswordAria: '显示密码',
      settingsHidePasswordAria: '隐藏密码',
      settingsGroupTls: '证书与校验',
      settingsGroupIncoming: 'SIP 来电',
      settingsGroupSms: 'SIP 短信（MESSAGE）',
      settingsGroupSpeech: '语音识别回复',
      settingsGroupModel: '判定模型与阈值',
      settingsGroupTemplates: '口播模板',
      settingsGroupCredentials: '密码来源',
      settingsGroupCallLog: '呼叫日志',
      settingsGroupNetwork: '网络与端口',
      settingsGroupTimeouts: '超时与节奏',
      phoneIncomingFrom: '来电来自',
      phoneMissedTitle: '未接来电',
      phoneMissedOthers: '通其他未接来电',
      phoneMissedDismiss: '知道了',
      phoneActive: '通话中',
      phoneAiActive: 'AI 接听中…',
      phoneMuted: '静音',
      phoneUnmute: '取消静音',
      phoneSmsNew: '新短信',
      phoneSmsToPlaceholder: '输入号码或选择联系人',
      phoneSmsPlaceholder: '输入短信内容…',
      phoneSmsSend: '发送',
      phoneSmsSending: '发送中…',
      phoneSmsEmpty: '还没有短信会话',
      phoneSmsSelect: '选择一个会话，或输入号码开始新短信',
      phoneSmsThreadEmpty: '这个会话还没有消息',
      phoneSmsRequired: '请输入收件人和短信内容。',
      phoneSmsNoticeTitle: '新短信',
      phoneSmsNoticeHint: '点击打开会话',
      phoneSmsNoticeDismiss: '关闭短信通知',
      phoneSmsUnread: '条未读',
      phoneSmsUnreadTag: '未读',
      phoneBadgeUnseen: '有未接来电或未读短信',
      phoneDialInvalid: '请输入号码或选择联系人。',
      phoneAiMessageRequired: '请输入要朗读的文本。',
      phoneAiDone: 'AI 语音播报已完成。',
      phoneRecording: '转写',
      phoneBroadcast: '播报内容',
      phoneReply: '对方回复',
      phoneToastClose: '关闭提示',
      phoneActionError: '操作失败：',
      phoneMicError: '无法使用麦克风：',
      phoneAudioError: '实时音频连接失败：',
      phoneAudioConnecting: '正在连接音频…',
      phoneSoftHint: '实时模式使用浏览器麦克风与扬声器。',
      phoneAiHint: 'AI 模式会播报文本，并在对方回复后显示转写。',
      phoneUnavailable: '当前页面无法访问 Host 接口。',
      loading: '正在读取配置…',
      unavailable: '配置暂不可用：插件尚未加载，或没有可编辑的配置 schema。',
      readOnly: '当前部署的设置为只读。',
      serverSection: 'SIP 服务器与账号',
      server: 'SIP 服务器',
      serverHint: 'IP 或主机名，不要带 sip:、端口或路径。',
      port: '端口',
      portHint: '留空则 TLS 使用 5061，UDP/TCP 使用 5060。',
      transport: '传输方式',
      transportUdp: 'UDP',
      transportTcp: 'TCP',
      transportTls: 'TLS',
      username: '账号用户名',
      usernameHint: 'SIP 账号的用户名部分。',
      password: 'SIP 密码',
      passwordHint: '直接填写的密码会保存在本机 DSH 配置中；留空则使用凭据引用或密码文件。',
      register: '向 SIP 服务器注册',
      registerHint: '只有服务器接受免注册的直接 INVITE 认证时才取消勾选。',
      tlsSection: 'TLS 与加密媒体',
      srtp: '启用 SRTP 媒体加密',
      srtpHint: '需要同时使用 TLS；采用 SDES AES_CM_128_HMAC_SHA1_80。',
      tlsVerify: '校验服务器证书',
      tlsVerifyHint: '默认开启；只在排障时关闭。',
      tlsCaFile: 'CA 证书文件',
      tlsCaFileHint: '可选，私有或自签 CA 的 PEM 文件路径。',
      tlsServerName: 'TLS 服务器名称',
      tlsServerNameHint: '可选，SNI 与证书主机名校验名；服务器地址是 IP 时尤其有用。',
      tlsCertFile: '客户端证书文件',
      tlsCertFileHint: '可选，用于双向 TLS。',
      tlsKeyFile: '客户端私钥文件',
      tlsKeyFileHint: '必须与客户端证书一起配置。',
      recipientsSection: '通知对象',
      recipientsHint: 'AI 只能使用这里登记的别名，不能直接填写电话号码。',
      alias: '别名',
      number: '号码或分机号',
      addRecipient: '添加通知对象',
      remove: '移除',
      defaultRecipient: '默认通知对象',
      defaultRecipientAuto: '自动（仅一个对象时）',
      defaultRecipientHint: 'AI 省略 recipient 时使用。',
      advanced: '高级选项',
      passwordRef: '凭据或环境变量名称',
      passwordRefHint: 'password 为空且未配置密码文件时使用。',
      passwordFile: '密码文件',
      passwordFileHint: '可选，绝对路径；文件只放密码。',
      localPort: '本地 SIP 端口',
      publicAddress: '对外公布的本机地址',
      ringTimeoutMs: '无人接听超时（毫秒）',
      maxTextChars: '通知文本最大字数',
      registerExpiresSeconds: 'REGISTER 有效期（秒）',
      registerTimeoutMs: 'REGISTER 超时（毫秒）',
      ttsTimeoutMs: '语音合成超时（毫秒）',
      ttsProvider: '语音合成引擎',
      ttsProviderHint: '默认使用 DSH 的语音合成；选择小米 MiMo TTS 后，播报改走小米接口，语音识别仍使用 DSH。',
      ttsProviderDsh: 'DSH 内置语音合成',
      ttsProviderXiaomi: '小米 MiMo TTS（填写 API Key）',
      settingsGroupTts: '语音合成',
      xiaomiTtsApiKey: '小米 API Key',
      xiaomiTtsApiKeyHint: '在小米 MiMo 平台获取并填入；会明文保存在 DSH 配置中，请勿提交到仓库。',
      xiaomiTtsModel: '小米 TTS 模型',
      xiaomiTtsModelPreset: 'MiMo-V2.5-TTS（预置音色）',
      xiaomiTtsModelVoiceDesign: 'MiMo-V2.5-TTS-voicedesign（文本设计音色）',
      xiaomiTtsModelVoiceClone: 'MiMo-V2.5-TTS-voiceclone（音频复刻音色）',
      xiaomiTtsVoice: '预置音色',
      xiaomiTtsVoiceHint: '仅预置音色模型使用；mimo_default 的默认音色因部署集群而异。',
      xiaomiTtsInstruction: '发音风格指令（可选）',
      xiaomiTtsInstructionHint: '用自然语言描述语速、情绪或场景，例如“温柔、语速略慢，像在讲故事”。',
      xiaomiTtsVoiceDesign: '音色设计描述',
      xiaomiTtsVoiceDesignHint: '1–4 句描述年龄、音色、情绪与语速；文本设计音色模型必填。',
      xiaomiTtsVoiceSampleFile: '音色复刻样本文件',
      xiaomiTtsVoiceSampleFileHint: '绝对路径，仅支持 .mp3 / .wav，Base64 后不能超过 10 MB；音频复刻音色模型必填。',
      xiaomiTtsPricingHint: '小米 MiMo TTS 当前限时免费（以小米官方计费为准），可降低语音合成费用。',
      invalidTtsProvider: '语音合成引擎只能是 DSH 或小米 MiMo TTS。',
      invalidXiaomiTtsModel: '不支持的小米 TTS 模型。',
      invalidXiaomiTtsVoice: '请选择受支持的小米预置音色。',
      invalidXiaomiTtsInstruction: '发音风格指令最长 1000 字。',
      invalidXiaomiTtsVoiceDesign: '音色设计描述最长 1000 字。',
      invalidXiaomiTtsVoiceSampleFile: '音色复刻样本必须是 .mp3 或 .wav 文件的绝对路径。',
      xiaomiTtsKeyRequired: '使用小米 MiMo TTS 前请填写 API Key。',
      xiaomiTtsVoiceDesignRequired: '使用文本设计音色模型前请填写音色设计描述。',
      xiaomiTtsVoiceSampleRequired: '使用音频复刻音色模型前请填写样本文件路径。',
      speakDelayMs: '开始播报前等待（毫秒）',
      hangupDelayMs: '播报后挂断前等待（毫秒）',
      hangupWaitMs: '挂断确认等待（毫秒）',
      callLogEnabled: '启用呼叫日志',
      callLogEnabledHint: '默认开启；关闭后不再写入任何呼叫记录。',
      inboundEnabled: '接听 SIP 来电',
      inboundEnabledHint: '默认开启；关闭后来电会收到忙线/拒绝响应。',
      inboundGreeting: 'AI 接听问候语',
      inboundGreetingHint: 'AI 接听时先朗读这句话，再采集对方回复并转写（最多 300 字）。',
      smsEnabled: '启用 SIP 短信',
      smsEnabledHint: '默认开启；通过 SIP MESSAGE 收发短信，需要 SIP 服务器支持。',
      smsMaxChars: '短信最大字数',
      smsTimeoutMs: '短信发送超时（毫秒）',
      invalidInboundGreeting: 'AI 接听问候语最长 300 字。',
      callLogFile: '呼叫记录日志文件',
      callLogFileHint: '可选，绝对路径；留空使用默认路径（DSH 数据目录下 logs/sip-notify-calls.jsonl，通常为 ~/.dsh/logs/sip-notify-calls.jsonl）。追加 JSONL 呼叫记录（实时通话含挂断诊断）、短信记录（含正文）与 AI 通话的播报原文/转写；普通通知/确认/审批不写入口播正文或转写，不记录原始音频。',
      speechSection: '语音识别回复',
      recognizeSpeech: '播报后识别对方语音',
      recognizeSpeechHint: '播报结束后继续接听，读取对方语音并通过 DSH 语音识别转成文字。',
      listenTimeoutMs: '等待回复最长时间（毫秒）',
      silenceTimeoutMs: '说完后的静音等待（毫秒）',
      rtpPortMin: 'RTP 端口范围起点',
      rtpPortMax: 'RTP 端口范围终点',
      save: '保存配置',
      saving: '保存中…',
      saved: '已保存。',
      saveFailed: '保存未被接受。请检查取值；如果配置已在别处修改，请重新载入后再试。',
      reload: '重新载入',
      invalidPort: '端口必须是 0 到 65535 的整数（0 表示自动）。',
      invalidNumber: '请填写允许范围内的整数',
      invalidRtpRange: 'RTP 起始端口必须小于结束端口。',
      srtpNeedsTls: '启用 SRTP 前请把传输方式设为 TLS。',
      tlsPair: 'TLS 客户端证书和私钥必须同时填写。',
      invalidCallLogFile: '呼叫日志文件必须是绝对路径，或留空使用默认路径。',
      recipientAliasRequired: '每个通知对象行都需要填写别名。',
      recipientNumberRequired: '每个通知对象行都需要填写号码或分机号。',
      duplicateRecipient: '通知对象别名不能重复。',
      defaultRecipientMissing: '默认通知对象必须是已填写的别名。',
      dialogueSection: '电话确认、任务完成通知与自动审查',
      dialogueHint: '三个功能互相独立。关闭时不会拨号；开启后才允许对应工具或审批电话工作。',
      decisionEnabled: '启用电话确认（带选项的人工判断）',
      decisionEnabledHint: '任务循环需要客户做带选项的判断且客户不在电脑前时，允许 Agent 调用 sip_ask_decision。',
      completionNotifyEnabled: '启用任务完成通知',
      completionNotifyEnabledHint: '整个任务真正完成后，允许 Agent 调用 sip_notify_completion 简短告知客户关键结果。',
      approvalPhoneEnabled: '启用权限审查电话确认',
      approvalPhoneEnabledHint: '权限审批（包括 Auto review 的待用户授权请求）在桌面宽限期内无人处理时，拨打电话让客户确认；不会覆盖审查器的拒绝。',
      decisionMaxTurns: '确认电话最多轮数',
      decisionMaxTurnsHint: '同一通电话最多两轮；第二轮只在回答不明确时追问。',
      decisionModelProvider: '电话判定模型 Provider',
      decisionModel: '电话判定模型 Model',
      decisionModelHint: '两项都留空时使用当前会话/DSH 默认模型；不能只填一项。',
      decisionMinConfidence: '判定置信度阈值',
      decisionMinConfidenceHint: '低于此值按“不明确”处理，默认 0.6。',
      shortSpeechMaxChars: '短语音最大字数',
      shortSpeechMaxCharsHint: '确认、完成通知、审批三类电话的最终口播稿上限；超长会在拨号前拒绝。',
      decisionPromptTemplate: '确认问题口播模板',
      decisionPromptTemplateHint: '支持 {{question}}、{{options}}。',
      decisionRetryPrompt: '第二轮澄清模板',
      decisionRetryPromptHint: '支持 {{question}}、{{options}}。',
      completionMessageTemplate: '完成通知口播模板',
      completionMessageTemplateHint: '支持 {{recipient}}、{{result}}。',
      approvalPhoneDelayMs: '审批电话等待宽限期（毫秒）',
      approvalPhoneDelayMsHint: '先等电脑端处理；超时无人回答再拨电话。0 表示立即。',
      approvalRecipient: '审批电话收件人',
      approvalRecipientDefault: '使用默认通知对象',
      approvalRecipientHint: '为空时使用默认通知对象；填写时必须是已登记别名。',
      approvalPromptTemplate: '审批电话口播模板',
      approvalPromptTemplateHint: '支持 {{toolName}}、{{reason}}；原因过长时退回简短通用授权问句。',
      invalidConfidence: '判定置信度必须是 0 到 1 之间的数字。',
      modelPair: '电话判定模型 Provider 和 Model 必须同时填写，或同时留空。',
      approvalRecipientMissing: '审批电话收件人必须是已填写的别名。',
      templateRequired: '口播模板不能为空：',
      templateUnknown: '模板使用了不支持的变量：',
    };

    // 英文界面文案；key 与 zh 必须一一对应。
    const en = {
      summary: 'Configure SIP, recipients, speech synthesis/recognition, softphone and SMS, phone confirmation, task-completion notices, approval calls, and call logging.',
      description: 'Set the SIP server, account, TLS/SRTP encryption, recipients, speech synthesis/recognition, softphone and SMS, and phone confirmation/completion/approval settings here. Changes take effect when saved.',
      panel: 'SIP calls',
      callLogTitle: 'Call records',
      callLogDescription: 'Call and SMS records: call metadata, hangup diagnostics for live calls, SMS message text, and AI call broadcast text/replies; raw audio is not included.',
      callLogRefresh: 'Refresh',
      callLogLoading: 'Loading call records…',
      callLogError: 'Failed to load call records: ',
      callLogDisabled: 'Call logging is off. Turn on "Enable call logging" in "SIP settings → Advanced → Call logging"; callLogFile can stay empty to use the default path.',
      callLogEmpty: 'No call records yet.',
      callLogTruncated: 'Showing only the most recent records.',
      callLogCompleted: 'Completed',
      callLogFailed: 'Failed',
      callLogMissed: 'Missed',
      callLogDeclined: 'Declined',
      callLogCancelled: 'Cancelled',
      callLogNoAnswer: 'No answer',
      callLogKindNotify: 'Notification',
      callLogKindDecision: 'Phone confirmation',
      callLogKindCompletion: 'Completion notice',
      callLogKindApproval: 'Approval call',
      callLogKindDial: 'Manual dial',
      callLogKindInbound: 'Incoming call',
      callLogKindUnknown: 'Call',
      callLogFileLabel: 'Log file: ',
      callLogRounds: 'rounds',
      callLogUnavailable: 'This page cannot reach the Host endpoint.',
      callLogInvalid: 'The Host returned an unrecognized call record response.',
      phoneTitle: 'SIP phone',
      phoneSubtitle: 'Dial, answer, messages, and call history',
      phoneOnline: 'Ready',
      phoneUnconfigured: 'Not configured',
      phoneOffline: 'Offline',
      phoneRegistering: 'Registering',
      phoneDialTab: 'Dial',
      phoneCallsTab: 'History',
      phoneMessagesTab: 'Messages',
      phoneDialPlaceholder: 'Enter a number or extension',
      phoneBackspace: 'Delete last digit',
      phoneCall: 'Call',
      phoneCalling: 'Calling…',
      phoneHangup: 'Hang up',
      phoneAnswer: 'Answer',
      phoneDecline: 'Decline',
      phoneAiAnswer: 'AI answer',
      phoneSoftMode: 'Live audio',
      phoneAiMode: 'AI voice',
      phoneAiMessagePlaceholder: 'Text to read aloud…',
      phoneContacts: 'Contacts',
      phoneNoContacts: 'No contacts configured yet',
      phoneIncoming: 'Incoming call',
      phoneIncomingTitle: 'Incoming SIP call',
      phoneIncomingHint: 'Waiting for you to answer',
      phoneSettings: 'SIP settings',
      phoneSettingsUnavailable: 'SIP settings cannot be loaded here; open them from the Plugins page.',
      settingsHeading: 'SIP settings',
      settingsSubtitle: 'Configure your connection, recipients, calls, and AI answering',
      settingsTabLabel: 'Settings sections',
      settingsTabConnection: 'Connection',
      settingsTabRecipients: 'Recipients',
      settingsTabCalls: 'Calls & SMS',
      settingsTabTts: 'Speech synthesis',
      settingsTabStt: 'Speech recognition',
      settingsTabDialogue: 'AI calls',
      settingsTabAdvanced: 'Advanced',
      settingsBackToPhone: 'Back to phone',
      settingsOpenPluginPage: 'Open in the Plugins page',
      settingsUnsaved: 'Unsaved changes',
      settingsAllSaved: 'All changes saved',
      settingsShowPassword: 'Show',
      settingsHidePassword: 'Hide',
      settingsShowPasswordAria: 'Show password',
      settingsHidePasswordAria: 'Hide password',
      settingsGroupTls: 'Certificates and verification',
      settingsGroupIncoming: 'Incoming calls',
      settingsGroupSms: 'SIP messages (MESSAGE)',
      settingsGroupSpeech: 'Speech reply recognition',
      settingsGroupModel: 'Decision model and threshold',
      settingsGroupTemplates: 'Voice prompt templates',
      settingsGroupCredentials: 'Password source',
      settingsGroupCallLog: 'Call logging',
      settingsGroupNetwork: 'Network and ports',
      settingsGroupTimeouts: 'Timeouts and pacing',
      phoneIncomingFrom: 'Call from',
      phoneMissedTitle: 'Missed call',
      phoneMissedOthers: 'more missed calls',
      phoneMissedDismiss: 'Dismiss',
      phoneActive: 'In call',
      phoneAiActive: 'AI answering…',
      phoneMuted: 'Mute',
      phoneUnmute: 'Unmute',
      phoneSmsNew: 'New message',
      phoneSmsToPlaceholder: 'Enter a number or pick a contact',
      phoneSmsPlaceholder: 'Write a message…',
      phoneSmsSend: 'Send',
      phoneSmsSending: 'Sending…',
      phoneSmsEmpty: 'No message threads yet',
      phoneSmsSelect: 'Select a thread or enter a number to start a new message',
      phoneSmsThreadEmpty: 'No messages in this thread yet',
      phoneSmsRequired: 'Enter a recipient and message text.',
      phoneSmsNoticeTitle: 'New message',
      phoneSmsNoticeHint: 'Click to open the conversation',
      phoneSmsNoticeDismiss: 'Dismiss message notification',
      phoneSmsUnread: 'unread',
      phoneSmsUnreadTag: 'Unread',
      phoneBadgeUnseen: 'Missed calls or unread messages',
      phoneDialInvalid: 'Enter a number or pick a contact.',
      phoneAiMessageRequired: 'Enter the text to read aloud.',
      phoneAiDone: 'AI voice call completed.',
      phoneRecording: 'Transcript',
      phoneBroadcast: 'Broadcast',
      phoneReply: 'Reply',
      phoneToastClose: 'Dismiss',
      phoneActionError: 'Action failed: ',
      phoneMicError: 'Microphone unavailable: ',
      phoneAudioError: 'Live audio connection failed: ',
      phoneAudioConnecting: 'Connecting audio…',
      phoneSoftHint: 'Live mode uses your browser microphone and speakers.',
      phoneAiHint: 'AI mode reads the text aloud and shows a transcript of the reply.',
      phoneUnavailable: 'This page cannot reach the Host endpoint.',
      loading: 'Loading configuration…',
      unavailable: 'Configuration is unavailable: the plugin is not loaded or has no editable configuration schema.',
      readOnly: 'This deployment stores settings read-only.',
      serverSection: 'SIP server and account',
      server: 'SIP server',
      serverHint: 'IP address or hostname, without sip:, a port, or a path.',
      port: 'Port',
      portHint: 'Leave empty to use 5061 for TLS or 5060 for UDP/TCP.',
      transport: 'Transport',
      transportUdp: 'UDP',
      transportTcp: 'TCP',
      transportTls: 'TLS',
      username: 'Username',
      usernameHint: 'The SIP account username.',
      password: 'SIP password',
      passwordHint: 'Typed here, the password is stored in the DSH profile config. Leave empty to use the credential reference or password file.',
      register: 'Register with the SIP server',
      registerHint: 'Uncheck only when the server accepts direct INVITE authentication without registration.',
      tlsSection: 'TLS and encrypted media',
      srtp: 'Enable SRTP media encryption',
      srtpHint: 'Requires TLS; uses SDES AES_CM_128_HMAC_SHA1_80.',
      tlsVerify: 'Verify the server certificate',
      tlsVerifyHint: 'Enabled by default; disable only for troubleshooting.',
      tlsCaFile: 'CA certificate file',
      tlsCaFileHint: 'Optional PEM file for a private or self-signed CA.',
      tlsServerName: 'TLS server name',
      tlsServerNameHint: 'Optional SNI and certificate hostname, useful when the server address is an IP.',
      tlsCertFile: 'Client certificate file',
      tlsCertFileHint: 'Optional, for mutual TLS.',
      tlsKeyFile: 'Client private key file',
      tlsKeyFileHint: 'Must be provided with the client certificate.',
      recipientsSection: 'Notification recipients',
      recipientsHint: 'The AI can only call aliases listed here, never a raw phone number.',
      alias: 'Alias',
      number: 'Number or extension',
      addRecipient: 'Add recipient',
      remove: 'Remove',
      defaultRecipient: 'Default recipient',
      defaultRecipientAuto: 'Auto (when exactly one recipient exists)',
      defaultRecipientHint: 'Used when the AI omits recipient.',
      advanced: 'Advanced options',
      passwordRef: 'Credential or environment name',
      passwordRefHint: 'Used when password is empty and no password file is set.',
      passwordFile: 'Password file',
      passwordFileHint: 'Optional absolute path. The file contains only the password.',
      localPort: 'Local SIP port',
      publicAddress: 'Local address advertised to SIP',
      ringTimeoutMs: 'Ring timeout (ms)',
      maxTextChars: 'Maximum notification characters',
      registerExpiresSeconds: 'REGISTER expiry (seconds)',
      registerTimeoutMs: 'REGISTER timeout (ms)',
      ttsTimeoutMs: 'Speech synthesis timeout (ms)',
      ttsProvider: 'Speech synthesis engine',
      ttsProviderHint: 'Defaults to DSH speech synthesis. Choosing Xiaomi MiMo TTS routes playback through Xiaomi while speech recognition stays on DSH.',
      ttsProviderDsh: 'DSH built-in speech synthesis',
      ttsProviderXiaomi: 'Xiaomi MiMo TTS (enter API key)',
      settingsGroupTts: 'Speech synthesis',
      xiaomiTtsApiKey: 'Xiaomi API key',
      xiaomiTtsApiKeyHint: 'Get one from the Xiaomi MiMo platform. It is stored in plain text in the DSH configuration; never commit it.',
      xiaomiTtsModel: 'Xiaomi TTS model',
      xiaomiTtsModelPreset: 'MiMo-V2.5-TTS (preset voices)',
      xiaomiTtsModelVoiceDesign: 'MiMo-V2.5-TTS-voicedesign (text voice design)',
      xiaomiTtsModelVoiceClone: 'MiMo-V2.5-TTS-voiceclone (audio voice clone)',
      xiaomiTtsVoice: 'Preset voice',
      xiaomiTtsVoiceHint: 'Only used by the preset-voice model; the default voice for mimo_default depends on the deployment cluster.',
      xiaomiTtsInstruction: 'Speaking style instruction (optional)',
      xiaomiTtsInstructionHint: 'Describe pace, emotion, or scene in natural language, e.g. “gentle and slightly slow, like telling a story”.',
      xiaomiTtsVoiceDesign: 'Voice design description',
      xiaomiTtsVoiceDesignHint: '1–4 sentences describing age, timbre, emotion, and pace; required by the text voice design model.',
      xiaomiTtsVoiceSampleFile: 'Voice clone sample file',
      xiaomiTtsVoiceSampleFileHint: 'Absolute path to a .mp3 or .wav file whose Base64 form is at most 10 MB; required by the audio voice clone model.',
      xiaomiTtsPricingHint: 'Xiaomi MiMo TTS is currently free for a limited time (subject to Xiaomi official billing), which can reduce speech synthesis costs.',
      invalidTtsProvider: 'The speech synthesis engine must be DSH or Xiaomi MiMo TTS.',
      invalidXiaomiTtsModel: 'Unsupported Xiaomi TTS model.',
      invalidXiaomiTtsVoice: 'Choose a supported Xiaomi preset voice.',
      invalidXiaomiTtsInstruction: 'The speaking style instruction can be at most 1000 characters.',
      invalidXiaomiTtsVoiceDesign: 'The voice design description can be at most 1000 characters.',
      invalidXiaomiTtsVoiceSampleFile: 'The voice clone sample must be an absolute path to a .mp3 or .wav file.',
      xiaomiTtsKeyRequired: 'Enter the Xiaomi API key before using Xiaomi MiMo TTS.',
      xiaomiTtsVoiceDesignRequired: 'Enter a voice design description before using the text voice design model.',
      xiaomiTtsVoiceSampleRequired: 'Enter a sample file path before using the audio voice clone model.',
      speakDelayMs: 'Delay before speech (ms)',
      hangupDelayMs: 'Delay before hangup (ms)',
      hangupWaitMs: 'Hangup wait (ms)',
      callLogEnabled: 'Enable call logging',
      callLogEnabledHint: 'On by default; turn off to stop writing call records.',
      inboundEnabled: 'Answer SIP incoming calls',
      inboundEnabledHint: 'On by default; turn off to reject incoming calls with a busy/decline response.',
      inboundGreeting: 'AI answer greeting',
      inboundGreetingHint: 'Read aloud when AI answers, then capture and transcribe the reply (up to 300 characters).',
      smsEnabled: 'Enable SIP messaging',
      smsEnabledHint: 'On by default; send and receive SMS over SIP MESSAGE when your SIP server supports it.',
      smsMaxChars: 'Maximum SMS characters',
      smsTimeoutMs: 'SMS send timeout (ms)',
      invalidInboundGreeting: 'The AI answer greeting can be at most 300 characters.',
      callLogFile: 'Call record log file',
      callLogFileHint: 'Optional absolute path. Leave empty for the default (logs/sip-notify-calls.jsonl under the DSH data directory, usually ~/.dsh/logs/sip-notify-calls.jsonl). Appends JSONL call records (including hangup diagnostics for live calls), SMS records (including message text), and AI call broadcast text/transcripts. Regular notifications, confirmations, and approval calls do not log spoken text or transcripts, and raw audio is never recorded.',
      speechSection: 'Speech recognition reply',
      recognizeSpeech: "Recognize the recipient's reply after playback",
      recognizeSpeechHint: 'Keep the call open after playback, capture the reply, and transcribe it with DSH speech recognition.',
      listenTimeoutMs: 'Maximum wait for a reply (ms)',
      silenceTimeoutMs: 'Trailing silence after speech (ms)',
      rtpPortMin: 'RTP port range start',
      rtpPortMax: 'RTP port range end',
      save: 'Save configuration',
      saving: 'Saving…',
      saved: 'Saved.',
      saveFailed: 'The configuration was not accepted. Check the values, or reload and try again if it changed elsewhere.',
      reload: 'Reload',
      invalidPort: 'Port must be an integer from 0 to 65535 (0 means auto).',
      invalidNumber: 'Enter an integer within the allowed range',
      invalidRtpRange: 'The RTP start port must be lower than the end port.',
      srtpNeedsTls: 'Set the transport to TLS before enabling SRTP.',
      tlsPair: 'Provide both the TLS client certificate and its private key.',
      invalidCallLogFile: 'The call log file must be an absolute path, or empty to use the default.',
      recipientAliasRequired: 'Every recipient row needs an alias.',
      recipientNumberRequired: 'Every recipient row needs a number or extension.',
      duplicateRecipient: 'Recipient aliases must be unique.',
      defaultRecipientMissing: 'The default recipient must match a configured alias.',
      dialogueSection: 'Phone confirmation, completion notices, and approval calls',
      dialogueHint: 'The three features are independent. When a switch is off, no call is placed; turn it on to use the corresponding tool or approval phone fallback.',
      decisionEnabled: 'Enable phone confirmation (human judgment with options)',
      decisionEnabledHint: 'Lets the agent call sip_ask_decision when a loop needs the customer to choose an option while away from the computer.',
      completionNotifyEnabled: 'Enable task-completion notices',
      completionNotifyEnabledHint: 'Lets the agent call sip_notify_completion after the whole task is genuinely done, with a short result summary.',
      approvalPhoneEnabled: 'Enable approval-review phone confirmation',
      approvalPhoneEnabledHint: 'Calls the customer when an approval request (including an Auto review pending-authorization request) goes unanswered on the desktop; never overrides a reviewer denial.',
      decisionMaxTurns: 'Maximum confirmation-call rounds',
      decisionMaxTurnsHint: 'At most two rounds in one call; the second only follows an unclear answer.',
      decisionModelProvider: 'Phone decision LLM provider',
      decisionModel: 'Phone decision LLM model',
      decisionModelHint: 'Leave both empty to use the current session/DSH default model; never set only one.',
      decisionMinConfidence: 'Decision confidence threshold',
      decisionMinConfidenceHint: 'Below this value is treated as unclear; default 0.6.',
      shortSpeechMaxChars: 'Maximum short-speech characters',
      shortSpeechMaxCharsHint: 'Final spoken text limit for confirmation, completion, and approval calls; too-long text is rejected before dialing.',
      decisionPromptTemplate: 'Confirmation prompt template',
      decisionPromptTemplateHint: 'Supports {{question}} and {{options}}.',
      decisionRetryPrompt: 'Second-round clarification template',
      decisionRetryPromptHint: 'Supports {{question}} and {{options}}.',
      completionMessageTemplate: 'Completion notice template',
      completionMessageTemplateHint: 'Supports {{recipient}} and {{result}}.',
      approvalPhoneDelayMs: 'Approval phone grace period (ms)',
      approvalPhoneDelayMsHint: 'Wait for desktop responders first; call the phone if nobody answers. 0 means immediately.',
      approvalRecipient: 'Approval phone recipient',
      approvalRecipientDefault: 'Use the default recipient',
      approvalRecipientHint: 'Empty uses the default recipient; otherwise it must be a listed alias.',
      approvalPromptTemplate: 'Approval prompt template',
      approvalPromptTemplateHint: 'Supports {{toolName}} and {{reason}}; an overlong reason falls back to a short generic authorization prompt.',
      invalidConfidence: 'Decision confidence must be a number from 0 to 1.',
      modelPair: 'Phone decision provider and model must both be filled or both be empty.',
      approvalRecipientMissing: 'The approval phone recipient must match a configured alias.',
      templateRequired: 'Spoken template cannot be empty: ',
      templateUnknown: 'Template uses unsupported variables: ',
    };

    // ── 对话功能默认值与表单校验元数据 ──────────────────────────
    // 默认值必须与 Host 侧 lib/dialogue/templates.js 的 DIALOGUE_DEFAULTS 一致。
    const DIALOGUE_DEFAULTS = Object.freeze({
      decisionMaxTurns: 2,
      decisionModelProvider: '',
      decisionModel: '',
      decisionMinConfidence: 0.6,
      decisionPromptTemplate: '{{question}} 请回答：{{options}}。',
      decisionRetryPrompt: '没有听清。{{question}} 请回答：{{options}}。',
      shortSpeechMaxChars: 120,
      completionMessageTemplate: '{{recipient}}，任务已完成。{{result}}',
      approvalPhoneDelayMs: 15000,
      approvalRecipient: '',
      approvalPromptTemplate: '有一项操作需要您确认：{{reason}}。同意请说同意，不同意请说不同意。',
    });
    // 各口播模板允许的占位符白名单（与 Host 模板校验一致），用于拦截未知变量。
    const TEMPLATE_FIELDS = {
      decisionPromptTemplate: ['question', 'options'],
      decisionRetryPrompt: ['question', 'options'],
      completionMessageTemplate: ['recipient', 'result'],
      approvalPromptTemplate: ['toolName', 'reason'],
    };
    // 提取 `{{name}}` / `{{ name }}` 占位符；每次 matchAll 自行复制匹配状态。
    const PLACEHOLDER = /\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g;

    // 原样保存为字符串的字段，以及前后端一致的数值字段范围。
    const STRING_FIELDS = [
      'server', 'username', 'tlsCaFile', 'tlsServerName', 'tlsCertFile', 'tlsKeyFile',
      'passwordRef', 'passwordFile', 'publicAddress', 'callLogFile', 'inboundGreeting',
      'xiaomiTtsApiKey', 'xiaomiTtsModel', 'xiaomiTtsVoice', 'xiaomiTtsInstruction',
      'xiaomiTtsVoiceDesign', 'xiaomiTtsVoiceSampleFile',
    ];
    // 与 Host lib/speech/xiaomi-tts.js 保持一致的模型与预置音色白名单。
    const XIAOMI_TTS_MODELS = [
      'mimo-v2.5-tts',
      'mimo-v2.5-tts-voicedesign',
      'mimo-v2.5-tts-voiceclone',
    ];
    const XIAOMI_TTS_VOICES = [
      'mimo_default',
      '冰糖',
      '茉莉',
      '苏打',
      '白桦',
      'Mia',
      'Chloe',
      'Milo',
      'Dean',
    ];
    const NUMERIC_LIMITS = {
      localPort: [1, 65535],
      registerExpiresSeconds: [30, 3600],
      registerTimeoutMs: [1000, 60000],
      ringTimeoutMs: [2000, 120000],
      ttsTimeoutMs: [1000, 120000],
      speakDelayMs: [0, 5000],
      hangupDelayMs: [0, 5000],
      hangupWaitMs: [100, 5000],
      listenTimeoutMs: [1000, 60000],
      silenceTimeoutMs: [300, 10000],
      rtpPortMin: [1024, 65535],
      rtpPortMax: [1024, 65535],
      maxTextChars: [1, 1000],
      smsMaxChars: [1, 2000],
      smsTimeoutMs: [1000, 60000],
      decisionMaxTurns: [1, 2],
      shortSpeechMaxChars: [40, 500],
      approvalPhoneDelayMs: [0, 120000],
    };

    // ── 表单草稿：Host 配置 → 可编辑状态 ───────────────────────
    // 把 null/undefined 归一化为空串，其余转成字符串，避免受控组件在空值上失去受控状态。
    function text(value) {
      return value === undefined || value === null ? '' : String(value);
    }

    // 全局来电响铃：用 Web Audio 合成双音（440+480 Hz）循环，避免依赖外部音频文件。
    // 浏览器若因自动播放策略挂起 AudioContext，则在用户首次点击/按键时解锁。
    function createRingtone() {
      if (typeof window === 'undefined') {
        return { start() {}, stop() {} };
      }
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        return { start() {}, stop() {} };
      }
      let context = null;
      let timer = null;
      let started = false;
      let stopped = false;
      let unlock = null;
      const nodes = new Set();

      const unlockContext = () => {
        if (!context || context.state !== 'suspended') {
          return;
        }
        try {
          const resumed = context.resume?.();
          if (resumed && typeof resumed.catch === 'function') {
            resumed.catch(() => {});
          }
        } catch {
          // 无法解锁时保留视觉来电界面，等待下一次用户手势。
        }
      };

      const burst = () => {
        if (stopped || !context || context.state === 'closed') {
          return;
        }
        unlockContext();
        try {
          const now = context.currentTime;
          const gain = context.createGain();
          gain.gain.setValueAtTime(0.0001, now);
          gain.gain.linearRampToValueAtTime(0.05, now + 0.015);
          gain.gain.setValueAtTime(0.05, now + 0.32);
          gain.gain.linearRampToValueAtTime(0.0001, now + 0.36);
          gain.connect(context.destination);
          let ended = 0;
          for (const frequency of [440, 480]) {
            const oscillator = context.createOscillator();
            oscillator.type = 'sine';
            oscillator.frequency.setValueAtTime(frequency, now);
            oscillator.connect(gain);
            oscillator.start(now);
            oscillator.stop(now + 0.38);
            nodes.add(oscillator);
            oscillator.onended = () => {
              nodes.delete(oscillator);
              ended += 1;
              if (ended === 2) {
                try {
                  gain.disconnect();
                } catch {
                  // 音频上下文可能已关闭。
                }
              }
            };
          }
        } catch {
          // 响铃失败不影响来电弹窗。
        }
      };

      const cycle = () => {
        if (stopped) {
          return;
        }
        burst();
        timer = setTimeout(() => {
          if (stopped) {
            return;
          }
          burst();
          timer = setTimeout(() => {
            if (stopped) {
              return;
            }
            timer = setTimeout(cycle, 1200);
          }, 700);
        }, 250);
      };

      return {
        start() {
          if (started || stopped) {
            return;
          }
          started = true;
          try {
            context = new AudioCtx();
            if (context.state === 'suspended') {
              unlock = () => unlockContext();
              window.addEventListener('pointerdown', unlock, true);
              window.addEventListener('keydown', unlock, true);
              unlockContext();
            }
            cycle();
          } catch {
            stopped = true;
          }
        },
        stop() {
          stopped = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (unlock) {
            window.removeEventListener('pointerdown', unlock, true);
            window.removeEventListener('keydown', unlock, true);
            unlock = null;
          }
          for (const node of nodes) {
            try {
              node.stop();
            } catch {
              // 振荡器可能已自然结束。
            }
          }
          nodes.clear();
          if (context) {
            try {
              const closed = context.close();
              if (closed && typeof closed.catch === 'function') {
                closed.catch(() => {});
              }
            } catch {
              // 音频上下文可能已关闭。
            }
            context = null;
          }
        },
      };
    }

    /**
     * 把 Host 的 recipients（别名 → 号码对象）转成可编辑的行数组。
     * 类型非法、为空或没有条目时保留一行空记录，保证表单始终有可填写的位置。
     * @param {unknown} value Host 配置中的 recipients。
     * @returns {{ alias: string, number: string }[]} 通知对象行。
     */
    function recipientRows(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return [{ alias: '', number: '' }];
      }
      const rows = Object.entries(value).map(([alias, number]) => ({
        alias,
        number: text(number),
      }));
      return rows.length > 0 ? rows : [{ alias: '', number: '' }];
    }

    /**
     * 把 Host 配置转换为表单草稿，始终产出完整、可编辑的字段集合。
     * 端口为空/非正时按传输方式显示默认端口（TLS 5061，UDP/TCP 5060）；
     * 其余数值与对话字段用表单默认值补齐，布尔字段按 Host 语义取默认值。
     * @param {object | null | undefined} value Host 配置快照。
     * @returns {object} 表单草稿。
     */
    function makeDraft(value) {
      const config = value && typeof value === 'object' ? value : {};
      const transport = ['udp', 'tcp', 'tls'].includes(config.transport) ? config.transport : 'udp';
      // 端口缺失或非正数时按传输方式显示默认端口，方便用户直接看到可编辑值。
      const effectivePort = Number(config.port) > 0
        ? text(config.port)
        : (transport === 'tls' ? '5061' : '5060');
      return {
        server: text(config.server),
        port: effectivePort,
        transport,
        srtp: config.srtp === true,
        username: text(config.username),
        password: text(config.password),
        // register/tlsVerify/recognizeSpeech 默认开启，只有明确为 false 才关闭。
        register: config.register !== false,
        tlsVerify: config.tlsVerify !== false,
        tlsCaFile: text(config.tlsCaFile),
        tlsServerName: text(config.tlsServerName),
        tlsCertFile: text(config.tlsCertFile),
        tlsKeyFile: text(config.tlsKeyFile),
        recipients: recipientRows(config.recipients),
        defaultRecipient: text(config.defaultRecipient),
        passwordRef: text(config.passwordRef),
        passwordFile: text(config.passwordFile),
        localPort: text(config.localPort ?? 5070),
        publicAddress: text(config.publicAddress),
        ringTimeoutMs: text(config.ringTimeoutMs ?? 30000),
        maxTextChars: text(config.maxTextChars ?? 300),
        registerExpiresSeconds: text(config.registerExpiresSeconds ?? 300),
        registerTimeoutMs: text(config.registerTimeoutMs ?? 10000),
        ttsTimeoutMs: text(config.ttsTimeoutMs ?? 45000),
        ttsProvider: ['dsh', 'xiaomi'].includes(config.ttsProvider) ? config.ttsProvider : 'dsh',
        xiaomiTtsApiKey: text(config.xiaomiTtsApiKey),
        xiaomiTtsModel: XIAOMI_TTS_MODELS.includes(config.xiaomiTtsModel)
          ? config.xiaomiTtsModel
          : 'mimo-v2.5-tts',
        xiaomiTtsVoice: XIAOMI_TTS_VOICES.includes(config.xiaomiTtsVoice)
          ? config.xiaomiTtsVoice
          : 'mimo_default',
        xiaomiTtsInstruction: text(config.xiaomiTtsInstruction),
        xiaomiTtsVoiceDesign: text(config.xiaomiTtsVoiceDesign),
        xiaomiTtsVoiceSampleFile: text(config.xiaomiTtsVoiceSampleFile),
        speakDelayMs: text(config.speakDelayMs ?? 250),
        hangupDelayMs: text(config.hangupDelayMs ?? 250),
        hangupWaitMs: text(config.hangupWaitMs ?? 1500),
        callLogEnabled: config.callLogEnabled !== false,
        callLogFile: text(config.callLogFile),
        inboundEnabled: config.inboundEnabled !== false,
        inboundGreeting: text(config.inboundGreeting ?? '您好，这里是 DeepSeek 语音助理，请讲。'),
        smsEnabled: config.smsEnabled !== false,
        smsMaxChars: text(config.smsMaxChars ?? 1000),
        smsTimeoutMs: text(config.smsTimeoutMs ?? 10000),
        recognizeSpeech: config.recognizeSpeech !== false,
        listenTimeoutMs: text(config.listenTimeoutMs ?? 10000),
        silenceTimeoutMs: text(config.silenceTimeoutMs ?? 1500),
        rtpPortMin: text(config.rtpPortMin ?? 16000),
        rtpPortMax: text(config.rtpPortMax ?? 16100),
        // 三个电话功能默认关闭，只有明确为 true 才开启；对话字段缺失时回退共享默认值。
        decisionEnabled: config.decisionEnabled === true,
        completionNotifyEnabled: config.completionNotifyEnabled === true,
        approvalPhoneEnabled: config.approvalPhoneEnabled === true,
        decisionMaxTurns: text(config.decisionMaxTurns ?? DIALOGUE_DEFAULTS.decisionMaxTurns),
        decisionModelProvider: text(config.decisionModelProvider ?? DIALOGUE_DEFAULTS.decisionModelProvider),
        decisionModel: text(config.decisionModel ?? DIALOGUE_DEFAULTS.decisionModel),
        decisionMinConfidence: text(config.decisionMinConfidence ?? DIALOGUE_DEFAULTS.decisionMinConfidence),
        decisionPromptTemplate: text(config.decisionPromptTemplate ?? DIALOGUE_DEFAULTS.decisionPromptTemplate),
        decisionRetryPrompt: text(config.decisionRetryPrompt ?? DIALOGUE_DEFAULTS.decisionRetryPrompt),
        shortSpeechMaxChars: text(config.shortSpeechMaxChars ?? DIALOGUE_DEFAULTS.shortSpeechMaxChars),
        completionMessageTemplate: text(config.completionMessageTemplate ?? DIALOGUE_DEFAULTS.completionMessageTemplate),
        approvalPhoneDelayMs: text(config.approvalPhoneDelayMs ?? DIALOGUE_DEFAULTS.approvalPhoneDelayMs),
        approvalRecipient: text(config.approvalRecipient ?? DIALOGUE_DEFAULTS.approvalRecipient),
        approvalPromptTemplate: text(config.approvalPromptTemplate ?? DIALOGUE_DEFAULTS.approvalPromptTemplate),
      };
    }

    // ── 草稿校验与保存操作生成 ──────────────────────────────────
    /**
     * 解析数字输入框的文本。空串在 allowEmptyZero 为真时按 0 处理（端口留空
     * 表示自动），否则返回 NaN；非数字文本同样返回 NaN，交给范围校验拦截。
     * @param {unknown} raw 输入框原始值。
     * @param {boolean} allowEmptyZero 空值是否按 0 处理。
     * @returns {number} 解析后的数字，或 NaN。
     */
    function parsedNumber(raw, allowEmptyZero) {
      const value = text(raw).trim();
      if (value === '') {
        return allowEmptyZero ? 0 : Number.NaN;
      }
      return Number(value);
    }

    /**
     * 忽略完全空白的通知对象行，其余按「别名 → 号码」收集成对象。
     * 保存前 validateDraft 已保证非空行的别名和号码都存在且不重复。
     * @param {{ alias: string, number: string }[]} rows 通知对象行。
     * @returns {Record<string, string>} Host 侧的 recipients 对象。
     */
    function collectRecipients(rows) {
      const result = {};
      for (const row of rows) {
        const alias = text(row.alias).trim();
        const number = text(row.number).trim();
        if (!alias && !number) {
          continue;
        }
        result[alias] = number;
      }
      return result;
    }

    /**
     * 校验整份草稿并返回第一条错误文案（按界面语言）；全部通过返回 null。保存前调用。
     * 规则：端口与数值范围、RTP 起止顺序、SRTP 依赖 TLS、TLS 证书/私钥配对、
     * 通知对象必填且别名唯一、默认/审批收件人必须是现有别名、置信度区间、
     * Provider/Model 成对填写，以及口播模板非空且只使用受支持的占位符。
     * 这里只是 Host `normalizeConfig()` 之前的早期提示，不是最终规则。
     * @param {object} draft 表单草稿。
     * @param {(key: string) => string} t 文案查询函数。
     * @returns {string | null} 第一条错误文案；无错误时为 null。
     */
    function validateDraft(draft, t) {
      // 端口允许空值（按 0/自动处理），边界为 0..65535；其他数值字段必须显式填写。
      const port = parsedNumber(draft.port, true);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        return t('invalidPort');
      }
      // 所有数值字段统一要求整数且在 NUMERIC_LIMITS 范围内，错误文案带上字段名。
      for (const [key, [min, max]] of Object.entries(NUMERIC_LIMITS)) {
        const value = parsedNumber(draft[key], false);
        if (!Number.isInteger(value) || value < min || value > max) {
          return `${t('invalidNumber')}：${t(key)}`;
        }
      }
      // 两端已由上面的范围校验确认是整数，这里只检查起始端口必须小于结束端口。
      if (Number(draft.rtpPortMin) >= Number(draft.rtpPortMax)) {
        return t('invalidRtpRange');
      }
      if (!['udp', 'tcp', 'tls'].includes(draft.transport)) {
        return t('invalidNumber');
      }
      // SRTP 只支持 SDES + TLS，传输不是 TLS 时禁止开启，避免保存出无效组合。
      if (draft.srtp && draft.transport !== 'tls') {
        return t('srtpNeedsTls');
      }
      // 双向 TLS 要求客户端证书与私钥成对出现，只填一半时直接拦截。
      if (Boolean(text(draft.tlsCertFile).trim()) !== Boolean(text(draft.tlsKeyFile).trim())) {
        return t('tlsPair');
      }
      // 呼叫日志只接受绝对路径；留空由 Host 回退到默认路径，避免相对路径写到进程当前目录。
      const callLogFile = text(draft.callLogFile).trim();
      if (callLogFile && !/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(callLogFile)) {
        return t('invalidCallLogFile');
      }
      // 语音合成引擎的早期校验；关键规则与 Host normalizeConfig 保持一致。
      if (!['dsh', 'xiaomi'].includes(draft.ttsProvider)) {
        return t('invalidTtsProvider');
      }
      if (draft.ttsProvider === 'xiaomi') {
        if (!text(draft.xiaomiTtsApiKey).trim()) {
          return t('xiaomiTtsKeyRequired');
        }
        if (!XIAOMI_TTS_MODELS.includes(draft.xiaomiTtsModel)) {
          return t('invalidXiaomiTtsModel');
        }
        const instruction = text(draft.xiaomiTtsInstruction);
        if (Array.from(instruction.trim()).length > 1000) {
          return t('invalidXiaomiTtsInstruction');
        }
        if (draft.xiaomiTtsModel === 'mimo-v2.5-tts') {
          if (!XIAOMI_TTS_VOICES.includes(draft.xiaomiTtsVoice)) {
            return t('invalidXiaomiTtsVoice');
          }
        } else if (draft.xiaomiTtsModel === 'mimo-v2.5-tts-voicedesign') {
          const voiceDesign = text(draft.xiaomiTtsVoiceDesign).trim();
          if (!voiceDesign) {
            return t('xiaomiTtsVoiceDesignRequired');
          }
          if (Array.from(voiceDesign).length > 1000) {
            return t('invalidXiaomiTtsVoiceDesign');
          }
        } else if (draft.xiaomiTtsModel === 'mimo-v2.5-tts-voiceclone') {
          const sampleFile = text(draft.xiaomiTtsVoiceSampleFile).trim();
          if (!sampleFile) {
            return t('xiaomiTtsVoiceSampleRequired');
          }
          if (!/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(sampleFile) || !/\.(?:mp3|wav)$/i.test(sampleFile)) {
            return t('invalidXiaomiTtsVoiceSampleFile');
          }
        }
      }
      if (Array.from(text(draft.inboundGreeting).trim()).length > 300) {
        return t('invalidInboundGreeting');
      }
      const aliases = new Set();
      // 完全空白的行在保存时会被丢弃；其余行必须同时有别名与号码，且别名唯一。
      for (const row of draft.recipients) {
        const alias = text(row.alias).trim();
        const number = text(row.number).trim();
        if (!alias && !number) {
          continue;
        }
        if (!alias) {
          return t('recipientAliasRequired');
        }
        if (!number) {
          return t('recipientNumberRequired');
        }
        if (aliases.has(alias)) {
          return t('duplicateRecipient');
        }
        aliases.add(alias);
      }
      // 默认收件人与审批收件人都必须指向已填写的别名；空值表示自动/使用默认。
      const defaultRecipient = text(draft.defaultRecipient).trim();
      if (defaultRecipient && !aliases.has(defaultRecipient)) {
        return t('defaultRecipientMissing');
      }
      const approvalRecipient = text(draft.approvalRecipient).trim();
      if (approvalRecipient && !aliases.has(approvalRecipient)) {
        return t('approvalRecipientMissing');
      }
      const confidence = parsedNumber(draft.decisionMinConfidence, false);
      if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
        return t('invalidConfidence');
      }
      const provider = text(draft.decisionModelProvider).trim();
      const model = text(draft.decisionModel).trim();
      if (Boolean(provider) !== Boolean(model)) {
        return t('modelPair');
      }
      // 模板必须非空，且只能引用本模板白名单中的变量，避免口播时留下未替换的占位符。
      for (const [key, allowed] of Object.entries(TEMPLATE_FIELDS)) {
        const template = text(draft[key]);
        if (!template.trim()) {
          return `${t('templateRequired')}${t(key)}`;
        }
        const unknown = [];
        for (const match of template.matchAll(PLACEHOLDER)) {
          if (!allowed.includes(match[1]) && !unknown.includes(match[1])) {
            unknown.push(match[1]);
          }
        }
        if (unknown.length > 0) {
          return `${t('templateUnknown')}${unknown.map((name) => `{{${name}}}`).join('、')}`;
        }
      }
      return null;
    }

    /**
     * 把草稿转换为 Host settings 服务的 operations（op: 'set', path, value）。
     * 只提交完整配置集合：每个表单字段都生成一条 set，使缺省值也被显式写回，
     * 再由 Host 侧再次做规范化校验。
     * @param {object} draft 已通过 validateDraft 的草稿。
     * @returns {{ op: 'set', path: string[], value: unknown }[]} 字段操作列表。
     */
    function buildOperations(draft) {
      const operations = [];
      // 收集单字段 set 操作，统一 path 形状与字段顺序；重复 key 会被 Host 按顺序覆盖。
      const set = (key, value) => {
        operations.push({ op: 'set', path: [key], value });
      };
      // 主机、账号与路径类字段去掉首尾空白；password 保持原样，避免改动用户输入的密码。
      set('server', text(draft.server).trim());
      // 端口空串按 0（自动）提交；其余端口合法性已由 validateDraft 提前拦截。
      set('port', parsedNumber(draft.port, true));
      set('transport', draft.transport);
      set('srtp', draft.srtp === true);
      set('username', text(draft.username).trim());
      set('password', text(draft.password));
      set('register', draft.register !== false);
      set('recognizeSpeech', draft.recognizeSpeech !== false);
      set('decisionEnabled', draft.decisionEnabled === true);
      set('completionNotifyEnabled', draft.completionNotifyEnabled === true);
      set('approvalPhoneEnabled', draft.approvalPhoneEnabled === true);
      set('tlsVerify', draft.tlsVerify !== false);
      set('tlsCaFile', text(draft.tlsCaFile).trim());
      set('tlsServerName', text(draft.tlsServerName).trim());
      set('tlsCertFile', text(draft.tlsCertFile).trim());
      set('tlsKeyFile', text(draft.tlsKeyFile).trim());
      set('ttsProvider', draft.ttsProvider === 'xiaomi' ? 'xiaomi' : 'dsh');
      set('xiaomiTtsApiKey', text(draft.xiaomiTtsApiKey).trim());
      set('xiaomiTtsModel', draft.xiaomiTtsModel);
      set('xiaomiTtsVoice', draft.xiaomiTtsVoice);
      set('xiaomiTtsInstruction', text(draft.xiaomiTtsInstruction).trim());
      set('xiaomiTtsVoiceDesign', text(draft.xiaomiTtsVoiceDesign).trim());
      set('xiaomiTtsVoiceSampleFile', text(draft.xiaomiTtsVoiceSampleFile).trim());
      set('recipients', collectRecipients(draft.recipients));
      set('defaultRecipient', text(draft.defaultRecipient).trim());
      set('passwordRef', text(draft.passwordRef).trim());
      set('passwordFile', text(draft.passwordFile).trim());
      set('callLogEnabled', draft.callLogEnabled !== false);
      set('callLogFile', text(draft.callLogFile).trim());
      set('inboundEnabled', draft.inboundEnabled !== false);
      set('inboundGreeting', text(draft.inboundGreeting).trim());
      set('smsEnabled', draft.smsEnabled !== false);
      // 所有数值字段统一转成 number 提交；空值/非法值在本地校验阶段已被拦截。
      for (const key of Object.keys(NUMERIC_LIMITS)) {
        set(key, parsedNumber(draft[key], false));
      }
      set('decisionModelProvider', text(draft.decisionModelProvider).trim());
      set('decisionModel', text(draft.decisionModel).trim());
      set('decisionMinConfidence', parsedNumber(draft.decisionMinConfidence, false));
      set('decisionPromptTemplate', text(draft.decisionPromptTemplate).trim());
      set('decisionRetryPrompt', text(draft.decisionRetryPrompt).trim());
      set('completionMessageTemplate', text(draft.completionMessageTemplate).trim());
      set('approvalRecipient', text(draft.approvalRecipient).trim());
      set('approvalPromptTemplate', text(draft.approvalPromptTemplate).trim());
      set('publicAddress', text(draft.publicAddress).trim());
      return operations;
    }

    // ── 基础表单控件 ────────────────────────────────────────────
    // 表单字段外壳：label 通过 htmlFor 关联同 id 的控件，可选提示显示在控件下方。
    function Field(props) {
      return h('div', { className: 'sip-field' },
        h('label', { htmlFor: props.id }, props.label),
        props.children,
        props.hint ? h('p', { className: 'sip-hint' }, props.hint) : null);
    }

    // 受控文本输入：默认 type=text、关闭自动完成与拼写检查，变化时只回传字符串值。
    function TextInput(props) {
      return h('input', {
        id: props.id,
        type: props.type || 'text',
        inputMode: props.inputMode,
        autoComplete: props.autoComplete || 'off',
        spellCheck: false,
        value: props.value,
        placeholder: props.placeholder,
        disabled: props.disabled,
        onChange: (event) => props.onChange(event.target.value),
      });
    }

    // 受控多行文本输入（用于口播模板），关闭拼写检查，变化时只回传字符串值。
    function TextArea(props) {
      return h('textarea', {
        id: props.id,
        rows: props.rows || 2,
        spellCheck: false,
        value: props.value,
        disabled: props.disabled,
        onChange: (event) => props.onChange(event.target.value),
      });
    }

    // 受控复选行：label 同时包住 checkbox、标题与可选提示，点击整行即可切换。
    function Check(props) {
      return h('label', { className: 'sip-check', htmlFor: props.id },
        h('input', {
          id: props.id,
          type: 'checkbox',
          checked: props.checked,
          disabled: props.disabled,
          onChange: (event) => props.onChange(event.target.checked),
        }),
        h('span', null,
          h('span', { className: 'sip-check-label' }, props.label),
          props.hint ? h('span', { className: 'sip-hint' }, props.hint) : null));
    }

    // 卡片分区外壳：标题 + 可选说明 + 子内容，保持各配置分区的视觉结构一致。
    function Section(props) {
      return h('section', { className: 'sip-card' },
        h('h4', null, props.title),
        props.description ? h('p', { className: 'sip-section-desc' }, props.description) : null,
        props.children);
    }

    // 卡片内的小分组：把同一标签页里语义不同的字段分开，例如「证书与校验」「超时与节奏」。
    function SubSection(props) {
      return h('div', { className: 'sip-subsection' },
        h('h5', { className: 'sip-subhead' }, props.title),
        props.description ? h('p', { className: 'sip-section-desc' }, props.description) : null,
        props.children);
    }

    // 设置分类图标：与软电话面板的 1.8 描边风格保持一致，全部使用 currentColor 跟随主题。
    function SettingsTabIcon(props) {
      const paths = {
        connection: [
          ['rect', { x: 3, y: 4, width: 18, height: 7, rx: 2 }],
          ['rect', { x: 3, y: 13, width: 18, height: 7, rx: 2 }],
          ['path', { d: 'M7 7.5h.01M7 16.5h.01' }],
        ],
        recipients: [
          ['path', { d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2' }],
          ['circle', { cx: 9, cy: 7, r: 4 }],
          ['path', { d: 'M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75' }],
        ],
        calls: [
          ['path', { d: 'M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.9.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z' }],
        ],
        tts: [
          ['path', { d: 'M11 5 6 9H3v6h3l5 4z' }],
          ['path', { d: 'M15.54 8.46a5 5 0 0 1 0 7.07M18.36 5.64a9 9 0 0 1 0 12.72' }],
        ],
        stt: [
          ['rect', { x: 9, y: 2, width: 6, height: 12, rx: 3 }],
          ['path', { d: 'M5 10a7 7 0 0 0 14 0M12 17v5M8 22h8' }],
        ],
        dialogue: [
          ['path', { d: 'M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }],
          ['path', { d: 'M8 9h8M8 13h5' }],
        ],
        advanced: [
          ['path', { d: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6' }],
        ],
      };
      const shapes = paths[props.name] || [];
      return h('svg', {
        className: 'sip-settings-nav-icon',
        width: 16,
        height: 16,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      }, shapes.map(([tag, attrs], index) => h(tag, { key: index, ...attrs })));
    }

    // ── 配置表单主组件 ──────────────────────────────────────────
    /**
     * SIP 通知插件配置页主组件。
     * @param {object} props 组件属性。
     * @param {'page' | 'summary'} [props.view] 页面视图或插件行摘要视图。
     * @param {object} [props.form] Host 表单对象：`state` 快照 + `mutate(operations, revision)`。
     * @param {(key: string) => string} [props.t] 文案查询函数，缺省回退到中文词典。
     * @returns {object} React 元素。
     */
    function SipNotifyConfigForm(props) {
      // 优先使用 Host 注入的翻译函数；未提供时退回内置中文词典，再退回键名本身。
      const t = typeof props.t === 'function'
        ? props.t
        : (key) => zh[key] || key;
      const form = props.form;
      const snapshot = form?.state;
      // 仅在表单首次就绪时生成草稿；若首次渲染仍在 loading，则保持 null，
      // 等下方的 effect 在快照就绪后生成，避免用空配置建草稿。
      const [draft, setDraft] = useState(() => (
        snapshot?.status === 'ready' && snapshot.value ? makeDraft(snapshot.value) : null
      ));
      // dirty 标记本地有未保存改动；busy 控制保存期间禁用控件与防重入；
      // message 保存本地校验/提交结果提示。
      const [dirty, setDirty] = useState(false);
      const [busy, setBusy] = useState(false);
      const [message, setMessage] = useState(null);
      // 当前设置分类；插件页、设置弹层与软电话面板共用这一个表单组件。
      const [activeTab, setActiveTab] = useState(() => (
        CONFIG_TABS.some((tab) => tab.id === props.initialTab) ? props.initialTab : 'connection'
      ));
      // 密码框默认隐藏，允许用户临时查看；不改变草稿与提交内容。
      const [showPassword, setShowPassword] = useState(false);
      // 小米 API Key 与 SIP 密码分开控制显隐，避免在一个页签切换影响另一个页签。
      const [showTtsKey, setShowTtsKey] = useState(false);
      // 记录已同步到 draft 的快照 revision，用来区分「外部真的更新了」与同一
      // revision 的重渲染，并作为 effect 跳过重复初始化的依据。
      const initializedRevision = useRef(
        snapshot?.status === 'ready' ? snapshot.revision : undefined,
      );

      // 外部快照同步：仅在没有本地未保存改动（!dirty）且 revision 变化时重建草稿。
      // 依赖项覆盖 status/revision/value，快照对象更新或加载状态变化都能触发；
      // 用户正在编辑时跳过同步，防止尚未保存的输入被后台刷新覆盖。makeDraft、
      // text 等是模块级稳定引用，无需列入依赖。
      useEffect(() => {
        if (!snapshot || snapshot.status !== 'ready' || !snapshot.value) {
          return;
        }
        if (initializedRevision.current === snapshot.revision || dirty) {
          return;
        }
        setDraft(makeDraft(snapshot.value));
        initializedRevision.current = snapshot.revision;
      }, [snapshot?.status, snapshot?.revision, snapshot?.value, dirty]);

      // 插件行摘要视图只输出一句话说明，不依赖 form，可在配置尚未加载时渲染。
      if (props.view === 'summary') {
        return h('span', null, t('summary'));
      }
      // 没有表单对象时提示不可用，避免在缺少 Host 绑定时渲染不可操作的控件。
      if (!form) {
        return h('div', { className: 'sip-notify-config' },
          h('p', { className: 'sip-hint' }, t('unavailable')));
      }
      // 首次加载快照期间显示状态提示，不把 loading 误当成不可用或空配置。
      if (snapshot?.status === 'loading') {
        return h('div', { className: 'sip-notify-config' },
          h('p', { className: 'sip-hint', role: 'status' }, t('loading')));
      }
      // 快照不是 ready、缺少 value 或草稿尚未初始化时统一按不可用处理。
      if (!snapshot || snapshot.status !== 'ready' || !snapshot.value || !draft) {
        return h('div', { className: 'sip-notify-config' },
          h('p', { className: 'sip-hint' }, t('unavailable')));
      }

      // 只读判定：只有 Host 明确给出 writable: true 才允许编辑，缺省/未知一律按只读。
      const readOnly = snapshot.writable !== true;
      // 只读或保存中时统一禁用输入与按钮，用户无法在提交期间继续改动草稿。
      const disabled = readOnly || busy;
      // 字段变更统一走 update：在函数式更新里基于最新草稿计算，标记 dirty、
      // 清除旧提示，并处理传输方式切换时的默认端口与 SRTP 联动。
      const update = (key, value) => {
        setDraft((previous) => {
          if (!previous) {
            return previous;
          }
          const next = { ...previous, [key]: value };
          if (key === 'transport') {
            // 只有端口仍是原传输方式的默认值时才跟随切换，避免覆盖用户自定义端口；
            // 切离 TLS 时关闭 SRTP，因为 SRTP 依赖 TLS，隐藏的开关不能继续为真。
            const previousDefault = previous.transport === 'tls' ? '5061' : '5060';
            if (text(previous.port) === previousDefault) {
              next.port = value === 'tls' ? '5061' : '5060';
            }
            if (value !== 'tls') {
              next.srtp = false;
            }
          }
          return next;
        });
        setDirty(true);
        setMessage(null);
      };
      // 按行下标更新单个通知对象字段：只替换命中的行对象，行顺序与其余行不变。
      const updateRecipient = (index, field, value) => {
        setDraft((previous) => {
          if (!previous) {
            return previous;
          }
          const rows = previous.recipients.map((row, rowIndex) => (
            rowIndex === index ? { ...row, [field]: value } : row
          ));
          return { ...previous, recipients: rows };
        });
        setDirty(true);
        setMessage(null);
      };
      // 追加一行空白通知对象；保存时完全空白的行会被忽略，一旦填写则必须同时有别名与号码。
      const addRecipient = () => {
        setDraft((previous) => previous
          ? { ...previous, recipients: [...previous.recipients, { alias: '', number: '' }] }
          : previous);
        setDirty(true);
        setMessage(null);
      };
      // 删除指定行并至少保留一行空记录；若被删别名是默认通知对象或审批收件人，
      // 同步清空为「自动」，避免留下指向已不存在别名的选择（校验也会拦截）。
      const removeRecipient = (index) => {
        setDraft((previous) => {
          if (!previous) {
            return previous;
          }
          const rows = previous.recipients.filter((_, rowIndex) => rowIndex !== index);
          const recipients = rows.length > 0 ? rows : [{ alias: '', number: '' }];
          // 删除对象后，默认通知对象 / 审批收件人若已不存在则清空为「自动」。
          const aliases = new Set(recipients.map((row) => text(row.alias).trim()).filter(Boolean));
          return {
            ...previous,
            recipients,
            defaultRecipient: aliases.has(previous.defaultRecipient) ? previous.defaultRecipient : '',
            approvalRecipient: aliases.has(previous.approvalRecipient) ? previous.approvalRecipient : '',
          };
        });
        setDirty(true);
        setMessage(null);
      };
      // 放弃本地草稿：从当前 Host 快照重建字段并清除 dirty/提示，同时把已同步
      // revision 对齐到当前快照，防止 effect 把刚载入的草稿当成外部更新。
      const reload = () => {
        setDraft(makeDraft(snapshot.value));
        setDirty(false);
        setMessage(null);
        initializedRevision.current = snapshot.revision;
      };
      // 保存：先本地校验 → 生成 operations → 带当前 snapshot.revision 提交。
      // revision 让 Host 能检测提交期间别处的并发修改并拒绝；busy 期间直接返回，
      // 防止重入造成重复提交和提示错乱。只有被接受才清除 dirty。
      const save = async () => {
        if (!draft || busy) {
          return;
        }
        const invalid = validateDraft(draft, t);
        // 本地校验失败时不调用 form.mutate，直接把错误显示在表单底部。
        if (invalid) {
          setMessage({ kind: 'error', text: invalid });
          return;
        }
        setBusy(true);
        setMessage(null);
        try {
          // 提交由整份配置生成的 operations 与创建草稿时的 revision，冲突时 Host 返回 false。
          const accepted = await form.mutate(buildOperations(draft), snapshot.revision);
          if (accepted) {
            setDirty(false);
            setMessage({ kind: 'success', text: t('saved') });
          } else {
            // 未被接受（如 revision 过期或取值被 Host 拒绝）时保留 dirty，方便重试或重新载入。
            setMessage({ kind: 'error', text: t('saveFailed') });
          }
        } catch (error) {
          // 异常同样视为保存失败并带上错误信息；finally 保证 busy 被释放。
          setMessage({ kind: 'error', text: `${t('saveFailed')} ${error?.message || ''}`.trim() });
        } finally {
          setBusy(false);
        }
      };

      // 默认/审批收件人下拉的候选：按当前草稿别名去重；草稿里的当前值即使暂时
      // 匹配不到现有别名也保留为选项，避免编辑过程中受控 select 的值丢失。
      const recipients = draft.recipients.map((row) => text(row.alias).trim()).filter(Boolean);
      const defaultOptions = [...new Set(recipients)];
      if (draft.defaultRecipient && !defaultOptions.includes(draft.defaultRecipient)) {
        defaultOptions.push(draft.defaultRecipient);
      }
      // 生成数字输入字段：label/hint 按文案 key 获取，inputMode=numeric 只提示
      // 移动端数字键盘；真正的范围校验在 validateDraft，extra 可覆盖 placeholder 等属性。
      const numberField = (key, labelKey, hintKey, extra = {}) => h(Field, {
        id: `sip-notify-${key}`,
        label: t(labelKey),
        hint: hintKey ? t(hintKey) : undefined,
      }, h(TextInput, {
        id: `sip-notify-${key}`,
        value: draft[key],
        disabled,
        inputMode: 'numeric',
        onChange: (value) => update(key, value),
        ...extra,
      }));
      // 生成口播模板多行字段：label 直接取模板字段 key，hint 取对应说明 key。
      const templateField = (key, hintKey) => h(Field, {
        id: `sip-notify-${key}`,
        label: t(key),
        hint: t(hintKey),
      }, h(TextArea, {
        id: `sip-notify-${key}`,
        value: draft[key],
        disabled,
        rows: 2,
        onChange: (value) => update(key, value),
      }));

      // 分类导航键盘支持：上下/左右键在分类间循环，符合 tablist 的交互习惯。
      const handleTabKeyDown = (event) => {
        if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
          return;
        }
        event.preventDefault();
        const current = CONFIG_TABS.findIndex((tab) => tab.id === activeTab);
        const delta = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1;
        const next = CONFIG_TABS[(current + delta + CONFIG_TABS.length) % CONFIG_TABS.length];
        setActiveTab(next.id);
        if (typeof document !== 'undefined' && typeof document.getElementById === 'function') {
          const node = document.getElementById(`sip-settings-tab-${next.id}`);
          if (node && typeof node.focus === 'function') {
            node.focus();
          }
        }
      };
      const paneAttrs = (id) => ({
        className: 'sip-settings-pane',
        id: `sip-settings-panel-${id}`,
        role: 'tabpanel',
        'aria-labelledby': `sip-settings-tab-${id}`,
      });

      // ── 连接与账号：服务器、账号、密码以及 TLS/SRTP ─────────────
      const renderConnectionTab = () => h('div', paneAttrs('connection'),
        h(Section, { title: t('serverSection') },
          h('div', { className: 'sip-grid' },
            h(Field, { id: 'sip-notify-server', label: t('server'), hint: t('serverHint') },
              h(TextInput, {
                id: 'sip-notify-server',
                value: draft.server,
                disabled,
                placeholder: '192.168.3.20',
                onChange: (value) => update('server', value),
              })),
            numberField('port', 'port', 'portHint', { placeholder: '5061' }),
            h(Field, { id: 'sip-notify-transport', label: t('transport') },
              h('select', {
                id: 'sip-notify-transport',
                value: draft.transport,
                disabled,
                onChange: (event) => update('transport', event.target.value),
              },
                h('option', { value: 'udp' }, t('transportUdp')),
                h('option', { value: 'tcp' }, t('transportTcp')),
                h('option', { value: 'tls' }, t('transportTls')))),
            h(Field, { id: 'sip-notify-username', label: t('username'), hint: t('usernameHint') },
              h(TextInput, {
                id: 'sip-notify-username',
                value: draft.username,
                disabled,
                onChange: (value) => update('username', value),
              })),
            h(Field, { id: 'sip-notify-password', label: t('password'), hint: t('passwordHint') },
              h('div', { className: 'sip-input-with-action' },
                h(TextInput, {
                  id: 'sip-notify-password',
                  type: showPassword ? 'text' : 'password',
                  autoComplete: 'new-password',
                  value: draft.password,
                  disabled,
                  onChange: (value) => update('password', value),
                }),
                h('button', {
                  type: 'button',
                  className: 'sip-btn sip-quiet sip-input-action',
                  disabled,
                  'aria-label': showPassword ? t('settingsHidePasswordAria') : t('settingsShowPasswordAria'),
                  'aria-pressed': showPassword,
                  onClick: () => setShowPassword((value) => !value),
                }, showPassword ? t('settingsHidePassword') : t('settingsShowPassword')))),
            h(Check, {
              id: 'sip-notify-register',
              label: t('register'),
              hint: t('registerHint'),
              checked: draft.register,
              disabled,
              onChange: (value) => update('register', value),
            }),
          )),
        // TLS 专属配置随传输方式显隐；切离 TLS 时 update 已关闭 SRTP，不会留下隐藏的冲突状态。
        draft.transport === 'tls'
          ? h(Section, { title: t('tlsSection') },
            h(Check, {
              id: 'sip-notify-srtp',
              label: t('srtp'),
              hint: t('srtpHint'),
              checked: draft.srtp,
              disabled,
              onChange: (value) => update('srtp', value),
            }),
            h(SubSection, { title: t('settingsGroupTls') },
              h('div', { className: 'sip-grid' },
                h(Check, {
                  id: 'sip-notify-tlsVerify',
                  label: t('tlsVerify'),
                  hint: t('tlsVerifyHint'),
                  checked: draft.tlsVerify,
                  disabled,
                  onChange: (value) => update('tlsVerify', value),
                }),
                h(Field, { id: 'sip-notify-tlsCaFile', label: t('tlsCaFile'), hint: t('tlsCaFileHint') },
                  h(TextInput, {
                    id: 'sip-notify-tlsCaFile',
                    value: draft.tlsCaFile,
                    disabled,
                    onChange: (value) => update('tlsCaFile', value),
                  })),
                h(Field, { id: 'sip-notify-tlsServerName', label: t('tlsServerName'), hint: t('tlsServerNameHint') },
                  h(TextInput, {
                    id: 'sip-notify-tlsServerName',
                    value: draft.tlsServerName,
                    disabled,
                    onChange: (value) => update('tlsServerName', value),
                  })),
                h(Field, { id: 'sip-notify-tlsCertFile', label: t('tlsCertFile'), hint: t('tlsCertFileHint') },
                  h(TextInput, {
                    id: 'sip-notify-tlsCertFile',
                    value: draft.tlsCertFile,
                    disabled,
                    onChange: (value) => update('tlsCertFile', value),
                  })),
                h(Field, { id: 'sip-notify-tlsKeyFile', label: t('tlsKeyFile'), hint: t('tlsKeyFileHint') },
                  h(TextInput, {
                    id: 'sip-notify-tlsKeyFile',
                    value: draft.tlsKeyFile,
                    disabled,
                    onChange: (value) => update('tlsKeyFile', value),
                  })))))
          : null);

      // ── 通知对象：别名白名单与默认收件人 ─────────────────────────
      const renderRecipientsTab = () => h('div', paneAttrs('recipients'),
        h(Section, { title: t('recipientsSection'), description: t('recipientsHint') },
          // 行只整体增删、顺序稳定，因此用下标作 key；所有输入受控，切换时不会丢值。
          h('div', { className: 'sip-recipient-list' },
            draft.recipients.map((row, index) => h('div', { className: 'sip-recipient-row', key: index },
              h('div', { className: 'sip-field' },
                h('label', { htmlFor: `sip-notify-recipient-alias-${index}` }, `${t('alias')} ${index + 1}`),
                h(TextInput, {
                  id: `sip-notify-recipient-alias-${index}`,
                  value: row.alias,
                  disabled,
                  placeholder: '店长',
                  onChange: (value) => updateRecipient(index, 'alias', value),
                })),
              h('div', { className: 'sip-field' },
                h('label', { htmlFor: `sip-notify-recipient-number-${index}` }, `${t('number')} ${index + 1}`),
                h(TextInput, {
                  id: `sip-notify-recipient-number-${index}`,
                  value: row.number,
                  disabled,
                  placeholder: '1001',
                  onChange: (value) => updateRecipient(index, 'number', value),
                })),
              h('button', {
                type: 'button',
                className: 'sip-btn sip-quiet sip-remove',
                disabled,
                title: t('remove'),
                'aria-label': `${t('remove')} ${index + 1}`,
                onClick: () => removeRecipient(index),
              }, t('remove'))))),
          h('div', { className: 'sip-actions' },
            h('button', {
              type: 'button',
              className: 'sip-btn sip-add-btn',
              disabled,
              onClick: addRecipient,
            }, `+ ${t('addRecipient')}`)),
          h('div', { className: 'sip-grid', style: { marginTop: 14 } },
            h(Field, { id: 'sip-notify-defaultRecipient', label: t('defaultRecipient'), hint: t('defaultRecipientHint') },
              h('select', {
                id: 'sip-notify-defaultRecipient',
                value: draft.defaultRecipient,
                disabled,
                onChange: (event) => update('defaultRecipient', event.target.value),
              },
                h('option', { value: '' }, t('defaultRecipientAuto')),
                defaultOptions.map((alias) => h('option', { key: alias, value: alias }, alias)))))));

      // ── 通话与短信：只保留来电与短信，语音合成/识别各自独立成页 ────
      const renderCallsTab = () => h('div', paneAttrs('calls'),
        h(Section, { title: t('settingsGroupIncoming') },
          h(Check, {
            id: 'sip-notify-inboundEnabled',
            label: t('inboundEnabled'),
            hint: t('inboundEnabledHint'),
            checked: draft.inboundEnabled,
            disabled,
            onChange: (value) => update('inboundEnabled', value),
          }),
          h('div', { className: 'sip-grid', style: { marginTop: 12 } },
            h(Field, { id: 'sip-notify-inboundGreeting', label: t('inboundGreeting'), hint: t('inboundGreetingHint') },
              h(TextInput, {
                id: 'sip-notify-inboundGreeting',
                value: draft.inboundGreeting,
                disabled,
                onChange: (value) => update('inboundGreeting', value),
              })))),
        h(Section, { title: t('settingsGroupSms') },
          h(Check, {
            id: 'sip-notify-smsEnabled',
            label: t('smsEnabled'),
            hint: t('smsEnabledHint'),
            checked: draft.smsEnabled,
            disabled,
            onChange: (value) => update('smsEnabled', value),
          }),
          h('div', { className: 'sip-grid', style: { marginTop: 12 } },
            numberField('smsMaxChars', 'smsMaxChars'),
            numberField('smsTimeoutMs', 'smsTimeoutMs'))));

      // ── 语音合成：引擎、小米 MiMo 参数与合成超时 ───────────────────
      const renderTtsTab = () => h('div', paneAttrs('tts'),
        h(Section, { title: t('settingsGroupTts') },
          h('div', { className: 'sip-grid' },
            h(Field, {
              id: 'sip-notify-ttsProvider',
              label: t('ttsProvider'),
              hint: t('ttsProviderHint'),
            }, h('select', {
              id: 'sip-notify-ttsProvider',
              value: draft.ttsProvider,
              disabled,
              onChange: (event) => update('ttsProvider', event.target.value),
            },
              h('option', { value: 'dsh' }, t('ttsProviderDsh')),
              h('option', { value: 'xiaomi' }, t('ttsProviderXiaomi')))),
            numberField('ttsTimeoutMs', 'ttsTimeoutMs')),
          draft.ttsProvider === 'xiaomi'
            ? h('div', null,
              h('p', { className: 'sip-hint' }, t('xiaomiTtsPricingHint')),
              h('div', { className: 'sip-grid', style: { marginTop: 12 } },
                h(Field, {
                  id: 'sip-notify-xiaomiTtsApiKey',
                  label: t('xiaomiTtsApiKey'),
                  hint: t('xiaomiTtsApiKeyHint'),
                }, h('div', { className: 'sip-input-with-action' },
                  h(TextInput, {
                    id: 'sip-notify-xiaomiTtsApiKey',
                    type: showTtsKey ? 'text' : 'password',
                    autoComplete: 'new-password',
                    value: draft.xiaomiTtsApiKey,
                    disabled,
                    onChange: (value) => update('xiaomiTtsApiKey', value),
                  }),
                  h('button', {
                    type: 'button',
                    className: 'sip-btn sip-quiet sip-input-action',
                    disabled,
                    'aria-label': showTtsKey ? t('settingsHidePasswordAria') : t('settingsShowPasswordAria'),
                    'aria-pressed': showTtsKey,
                    onClick: () => setShowTtsKey((value) => !value),
                  }, showTtsKey ? t('settingsHidePassword') : t('settingsShowPassword')))),
                h(Field, { id: 'sip-notify-xiaomiTtsModel', label: t('xiaomiTtsModel') },
                  h('select', {
                    id: 'sip-notify-xiaomiTtsModel',
                    value: draft.xiaomiTtsModel,
                    disabled,
                    onChange: (event) => update('xiaomiTtsModel', event.target.value),
                  },
                    h('option', { value: 'mimo-v2.5-tts' }, t('xiaomiTtsModelPreset')),
                    h('option', { value: 'mimo-v2.5-tts-voicedesign' }, t('xiaomiTtsModelVoiceDesign')),
                    h('option', { value: 'mimo-v2.5-tts-voiceclone' }, t('xiaomiTtsModelVoiceClone')))),
                draft.xiaomiTtsModel === 'mimo-v2.5-tts'
                  ? h(Field, {
                    id: 'sip-notify-xiaomiTtsVoice',
                    label: t('xiaomiTtsVoice'),
                    hint: t('xiaomiTtsVoiceHint'),
                  }, h('select', {
                    id: 'sip-notify-xiaomiTtsVoice',
                    value: draft.xiaomiTtsVoice,
                    disabled,
                    onChange: (event) => update('xiaomiTtsVoice', event.target.value),
                  }, XIAOMI_TTS_VOICES.map((voice) => h('option', { key: voice, value: voice }, voice))))
                  : null,
                draft.xiaomiTtsModel === 'mimo-v2.5-tts-voicedesign'
                  ? h(Field, {
                    id: 'sip-notify-xiaomiTtsVoiceDesign',
                    label: t('xiaomiTtsVoiceDesign'),
                    hint: t('xiaomiTtsVoiceDesignHint'),
                  }, h(TextArea, {
                    id: 'sip-notify-xiaomiTtsVoiceDesign',
                    value: draft.xiaomiTtsVoiceDesign,
                    disabled,
                    rows: 2,
                    onChange: (value) => update('xiaomiTtsVoiceDesign', value),
                  }))
                  : null,
                draft.xiaomiTtsModel === 'mimo-v2.5-tts-voiceclone'
                  ? h(Field, {
                    id: 'sip-notify-xiaomiTtsVoiceSampleFile',
                    label: t('xiaomiTtsVoiceSampleFile'),
                    hint: t('xiaomiTtsVoiceSampleFileHint'),
                  }, h(TextInput, {
                    id: 'sip-notify-xiaomiTtsVoiceSampleFile',
                    value: draft.xiaomiTtsVoiceSampleFile,
                    disabled,
                    onChange: (value) => update('xiaomiTtsVoiceSampleFile', value),
                  }))
                  : null,
                draft.xiaomiTtsModel !== 'mimo-v2.5-tts-voicedesign'
                  ? h(Field, {
                    id: 'sip-notify-xiaomiTtsInstruction',
                    label: t('xiaomiTtsInstruction'),
                    hint: t('xiaomiTtsInstructionHint'),
                  }, h(TextArea, {
                    id: 'sip-notify-xiaomiTtsInstruction',
                    value: draft.xiaomiTtsInstruction,
                    disabled,
                    rows: 2,
                    onChange: (value) => update('xiaomiTtsInstruction', value),
                  }))
                  : null))
            : null));

      // ── 语音识别：回复识别开关与收尾超时，与语音合成引擎互不影响 ────
      const renderSttTab = () => h('div', paneAttrs('stt'),
        h(Section, { title: t('settingsGroupSpeech') },
          h(Check, {
            id: 'sip-notify-recognizeSpeech',
            label: t('recognizeSpeech'),
            hint: t('recognizeSpeechHint'),
            checked: draft.recognizeSpeech,
            disabled,
            onChange: (value) => update('recognizeSpeech', value),
          }),
          h('div', { className: 'sip-grid', style: { marginTop: 12 } },
            numberField('listenTimeoutMs', 'listenTimeoutMs'),
            numberField('silenceTimeoutMs', 'silenceTimeoutMs'))));

      // ── AI 电话：三个独立开关、判定模型、收件人与口播模板 ─────────
      const renderDialogueTab = () => h('div', paneAttrs('dialogue'),
        h(Section, { title: t('dialogueSection'), description: t('dialogueHint') },
          h('div', { className: 'sip-grid sip-check-grid' },
            h(Check, {
              id: 'sip-notify-decisionEnabled',
              label: t('decisionEnabled'),
              hint: t('decisionEnabledHint'),
              checked: draft.decisionEnabled,
              disabled,
              onChange: (value) => update('decisionEnabled', value),
            }),
            h(Check, {
              id: 'sip-notify-completionNotifyEnabled',
              label: t('completionNotifyEnabled'),
              hint: t('completionNotifyEnabledHint'),
              checked: draft.completionNotifyEnabled,
              disabled,
              onChange: (value) => update('completionNotifyEnabled', value),
            }),
            h(Check, {
              id: 'sip-notify-approvalPhoneEnabled',
              label: t('approvalPhoneEnabled'),
              hint: t('approvalPhoneEnabledHint'),
              checked: draft.approvalPhoneEnabled,
              disabled,
              onChange: (value) => update('approvalPhoneEnabled', value),
            }))),
        h(Section, { title: t('settingsGroupModel') },
          h('div', { className: 'sip-grid' },
            numberField('decisionMaxTurns', 'decisionMaxTurns', 'decisionMaxTurnsHint'),
            numberField('decisionMinConfidence', 'decisionMinConfidence', 'decisionMinConfidenceHint', { placeholder: '0.6' }),
            numberField('shortSpeechMaxChars', 'shortSpeechMaxChars', 'shortSpeechMaxCharsHint'),
            numberField('approvalPhoneDelayMs', 'approvalPhoneDelayMs', 'approvalPhoneDelayMsHint', { placeholder: '15000' }),
            h(Field, {
              id: 'sip-notify-decisionModelProvider',
              label: t('decisionModelProvider'),
              hint: t('decisionModelHint'),
            }, h(TextInput, {
              id: 'sip-notify-decisionModelProvider',
              value: draft.decisionModelProvider,
              disabled,
              placeholder: 'deepseek',
              onChange: (value) => update('decisionModelProvider', value),
            })),
            h(Field, { id: 'sip-notify-decisionModel', label: t('decisionModel') },
              h(TextInput, {
                id: 'sip-notify-decisionModel',
                value: draft.decisionModel,
                disabled,
                placeholder: 'deepseek-chat',
                onChange: (value) => update('decisionModel', value),
              })),
            h(Field, {
              id: 'sip-notify-approvalRecipient',
              label: t('approvalRecipient'),
              hint: t('approvalRecipientHint'),
            }, h('select', {
              id: 'sip-notify-approvalRecipient',
              value: draft.approvalRecipient,
              disabled,
              onChange: (event) => update('approvalRecipient', event.target.value),
            },
              h('option', { value: '' }, t('approvalRecipientDefault')),
              defaultOptions.map((alias) => h('option', { key: alias, value: alias }, alias)))))),
        h(Section, { title: t('settingsGroupTemplates') },
          h('div', { className: 'sip-grid sip-grid-single' },
            templateField('decisionPromptTemplate', 'decisionPromptTemplateHint'),
            templateField('decisionRetryPrompt', 'decisionRetryPromptHint'),
            templateField('completionMessageTemplate', 'completionMessageTemplateHint'),
            templateField('approvalPromptTemplate', 'approvalPromptTemplateHint'))));

      // ── 高级：密码来源、呼叫日志、网络端口、超时与节奏 ───────────
      const renderAdvancedTab = () => h('div', paneAttrs('advanced'),
        h(Section, { title: t('settingsGroupCredentials') },
          h('div', { className: 'sip-grid' },
            h(Field, { id: 'sip-notify-passwordRef', label: t('passwordRef'), hint: t('passwordRefHint') },
              h(TextInput, {
                id: 'sip-notify-passwordRef',
                value: draft.passwordRef,
                disabled,
                onChange: (value) => update('passwordRef', value),
              })),
            h(Field, { id: 'sip-notify-passwordFile', label: t('passwordFile'), hint: t('passwordFileHint') },
              h(TextInput, {
                id: 'sip-notify-passwordFile',
                value: draft.passwordFile,
                disabled,
                onChange: (value) => update('passwordFile', value),
              })))),
        h(Section, { title: t('settingsGroupCallLog') },
          h('div', { className: 'sip-grid' },
            h(Check, {
              id: 'sip-notify-callLogEnabled',
              label: t('callLogEnabled'),
              hint: t('callLogEnabledHint'),
              checked: draft.callLogEnabled,
              disabled,
              onChange: (value) => update('callLogEnabled', value),
            })),
          h('div', { className: 'sip-grid sip-grid-single', style: { marginTop: 12 } },
            h(Field, { id: 'sip-notify-callLogFile', label: t('callLogFile'), hint: t('callLogFileHint') },
              h(TextInput, {
                id: 'sip-notify-callLogFile',
                value: draft.callLogFile,
                disabled: disabled || !draft.callLogEnabled,
                onChange: (value) => update('callLogFile', value),
              })))),
        h(Section, { title: t('settingsGroupNetwork') },
          h('div', { className: 'sip-grid' },
            numberField('localPort', 'localPort'),
            h(Field, { id: 'sip-notify-publicAddress', label: t('publicAddress') },
              h(TextInput, {
                id: 'sip-notify-publicAddress',
                value: draft.publicAddress,
                disabled,
                onChange: (value) => update('publicAddress', value),
              })),
            numberField('rtpPortMin', 'rtpPortMin'),
            numberField('rtpPortMax', 'rtpPortMax'))),
        h(Section, { title: t('settingsGroupTimeouts') },
          h('div', { className: 'sip-grid' },
            numberField('ringTimeoutMs', 'ringTimeoutMs'),
            numberField('maxTextChars', 'maxTextChars'),
            numberField('registerExpiresSeconds', 'registerExpiresSeconds'),
            numberField('registerTimeoutMs', 'registerTimeoutMs'),
            numberField('speakDelayMs', 'speakDelayMs'),
            numberField('hangupDelayMs', 'hangupDelayMs'),
            numberField('hangupWaitMs', 'hangupWaitMs'))));

      const activePane = activeTab === 'recipients'
        ? renderRecipientsTab()
        : activeTab === 'calls'
          ? renderCallsTab()
          : activeTab === 'tts'
            ? renderTtsTab()
            : activeTab === 'stt'
              ? renderSttTab()
              : activeTab === 'dialogue'
                ? renderDialogueTab()
                : activeTab === 'advanced'
                  ? renderAdvancedTab()
                  : renderConnectionTab();

      // 表单外壳：左侧分类导航 + 当前分类内容 + 表单末尾的保存栏。
      // 保存栏不再 sticky：它只占自身文档流高度，滚动时不会盖住下面的设置项。
      return h('div', { className: 'sip-notify-config sip-settings-form' },
        h('style', null, STYLE),
        // 只读部署仍展示当前配置，但明确提示不可编辑（disabled 已禁用全部控件）。
        readOnly ? h('p', { className: 'sip-settings-banner', role: 'status' }, t('readOnly')) : null,
        h('div', { className: 'sip-settings-shell' },
          h('nav', {
            className: 'sip-settings-nav',
            role: 'tablist',
            'aria-label': t('settingsTabLabel'),
            'aria-orientation': 'vertical',
          }, CONFIG_TABS.map((tab) => h('button', {
            key: tab.id,
            id: `sip-settings-tab-${tab.id}`,
            type: 'button',
            role: 'tab',
            'aria-selected': activeTab === tab.id,
            'aria-controls': `sip-settings-panel-${tab.id}`,
            tabIndex: activeTab === tab.id ? 0 : -1,
            className: `sip-settings-nav-item${activeTab === tab.id ? ' active' : ''}`,
            onClick: () => setActiveTab(tab.id),
            onKeyDown: handleTabKeyDown,
          }, h(SettingsTabIcon, { name: tab.icon }), h('span', null, t(tab.labelKey))))),
          h('div', { className: 'sip-settings-main' },
            h('p', { className: 'sip-settings-intro' }, t('description')),
            activePane,
            // 底部操作栏：错误用 alert、成功用 status；无消息时显示草稿是否已保存。
            h('div', { className: 'sip-settings-footer' },
              h('div', { className: 'sip-settings-status' },
                message
                  ? h('p', {
                    className: message.kind === 'error' ? 'sip-hint sip-message sip-error' : 'sip-hint sip-message sip-success',
                    role: message.kind === 'error' ? 'alert' : 'status',
                  }, message.text)
                  : h('p', { className: 'sip-hint sip-settings-state', role: 'status' },
                    h('span', {
                      className: `sip-settings-state-dot${dirty ? ' dirty' : ''}`,
                      'aria-hidden': 'true',
                    }),
                    dirty ? t('settingsUnsaved') : t('settingsAllSaved'))),
              h('div', { className: 'sip-settings-footer-actions' },
                h('button', {
                  type: 'button',
                  className: 'sip-btn',
                  disabled: busy || !dirty,
                  onClick: reload,
                }, t('reload')),
                // 保存按钮在只读或保存中禁用；重新载入仅在存在未保存改动且非 busy 时可用。
                h('button', {
                  type: 'button',
                  className: 'sip-btn sip-primary',
                  disabled: disabled,
                  onClick: save,
        }, busy ? t('saving') : t('save')))))));
    }

    /**
     * 共享配置表单的独立宿主：从 DSH 的 configForms 服务读取本插件行配置，
     * 并订阅快照变化。软电话面板与原生设置分区都用它，因此不依赖插件页导航；
     * 与插件页的配置表单读写同一个控制器，任一处保存后其他视图自动同步。
     * @param {object} props 组件属性：bridge（配置服务桥）、t、onOpenPluginPage。
     * @returns {object} React 元素。
     */
    function SipNotifyConfigHost(props) {
      const t = typeof props.t === 'function'
        ? props.t
        : (key) => zh[key] || key;
      const [, setTick] = useState(0);
      const refresh = () => setTick((value) => value + 1);
      useEffect(() => {
        if (!props.bridge || typeof props.bridge.subscribe !== 'function') {
          return undefined;
        }
        return props.bridge.subscribe(refresh);
      }, []);
      const service = props.bridge && typeof props.bridge.get === 'function'
        ? props.bridge.get()
        : null;
      const controller = service && typeof service.get === 'function'
        ? service.get(CONFIG_ENTRY_ID)
        : null;
      useEffect(() => {
        if (!controller || typeof controller.subscribe !== 'function') {
          return undefined;
        }
        return controller.subscribe(refresh);
      }, [controller]);
      // 配置服务尚未就绪或暂不可用时，明确提示并保留回到插件页面的入口。
      if (!controller) {
        return h('div', { className: 'sip-notify-config sip-settings-fallback' },
          h('style', null, STYLE),
          h('p', { className: 'sip-hint', role: 'status' }, t('unavailable')),
          typeof props.onOpenPluginPage === 'function'
            ? h('div', { className: 'sip-actions' },
              h('button', {
                type: 'button',
                className: 'sip-btn',
                onClick: () => { props.onOpenPluginPage(); },
              }, t('settingsOpenPluginPage')))
            : null);
      }
      const form = {
        state: controller.getSnapshot(),
        mutate: (operations, revision) => controller.mutate(operations, revision),
      };
      return h(SipNotifyConfigForm, { t, form, initialTab: props.initialTab });
    }

    // 内联样式：全部使用 DSH 主题 CSS 变量，自动适配明暗主题。
    const STYLE = `
      .sip-notify-config {
        --sip-cfg-line: var(--dsw-alias-border-l1);
        --sip-cfg-line-strong: var(--dsw-alias-border-l2);
        --sip-cfg-brand: var(--dsw-alias-brand-primary);
        --sip-cfg-soft: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent);
        display: flex;
        flex-direction: column;
        gap: 14px;
        box-sizing: border-box;
        width: 100%;
        max-width: none;
        min-width: 0;
        color: var(--dsw-alias-label-primary);
        font-size: 13px;
        line-height: 1.5;
      }
      /* 设置表单自身是滚动容器：宿主页面若限制高度并隐藏溢出，内容仍可滚动到达；
         软电话主面板不带 sip-settings-form，不受这条规则影响。 */
      .sip-notify-config.sip-settings-form {
        flex: 1 1 auto;
        min-height: 0;
        max-height: 100%;
        overflow-x: hidden;
        overflow-y: auto;
        overscroll-behavior: contain;
        scrollbar-gutter: stable;
        scrollbar-width: thin;
        scrollbar-color: color-mix(in srgb, var(--dsw-alias-label-secondary) 48%, transparent) transparent;
        padding-right: 4px;
      }
      .sip-notify-config.sip-settings-form::-webkit-scrollbar {
        width: 10px;
      }
      .sip-notify-config.sip-settings-form::-webkit-scrollbar-track {
        background: transparent;
      }
      .sip-notify-config.sip-settings-form::-webkit-scrollbar-thumb {
        border: 3px solid transparent;
        border-radius: 999px;
        background-color: color-mix(in srgb, var(--dsw-alias-label-secondary) 48%, transparent);
        background-clip: padding-box;
      }
      .sip-notify-config.sip-settings-form::-webkit-scrollbar-thumb:hover {
        background-color: color-mix(in srgb, var(--dsw-alias-label-secondary) 68%, transparent);
      }
      .sip-notify-config .sip-settings-banner {
        margin: 0;
        padding: 9px 12px;
        border: 1px solid var(--dsw-alias-border-l2);
        border-radius: 10px;
        background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent);
        color: var(--dsw-alias-label-secondary);
        font-size: 12px;
      }
      .sip-notify-config .sip-settings-shell {
        display: grid;
        grid-template-columns: 188px minmax(0, 1fr);
        gap: 18px;
        align-items: start;
        width: 100%;
        max-width: 1180px;
        margin: 0 auto;
      }
      .sip-notify-config .sip-settings-nav {
        position: sticky;
        top: 8px;
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 6px;
        border: 1px solid var(--sip-cfg-line);
        border-radius: 14px;
        background: var(--dsw-alias-bg-layer-1);
      }
      .sip-notify-config .sip-settings-nav-item {
        display: flex;
        align-items: center;
        gap: 9px;
        width: 100%;
        padding: 9px 10px;
        border: 0;
        border-radius: 9px;
        background: transparent;
        color: var(--dsw-alias-label-secondary);
        font: inherit;
        font-size: 13px;
        font-weight: 500;
        text-align: left;
        white-space: nowrap;
        cursor: pointer;
        transition: background 0.15s ease, color 0.15s ease;
      }
      .sip-notify-config .sip-settings-nav-item:hover {
        background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent);
        color: var(--dsw-alias-label-primary);
      }
      .sip-notify-config .sip-settings-nav-item.active {
        background: var(--sip-cfg-soft);
        color: var(--sip-cfg-brand);
        font-weight: 600;
      }
      .sip-notify-config .sip-settings-nav-item:focus-visible {
        outline: 2px solid var(--sip-cfg-brand);
        outline-offset: -2px;
      }
      .sip-notify-config .sip-settings-nav-icon {
        flex: 0 0 auto;
        display: inline-block;
      }
      .sip-notify-config .sip-settings-main {
        display: flex;
        flex-direction: column;
        gap: 14px;
        min-width: 0;
      }
      .sip-notify-config .sip-settings-intro {
        margin: 0;
        color: var(--dsw-alias-label-secondary);
        font-size: 12px;
        line-height: 1.6;
      }
      .sip-notify-config .sip-settings-pane {
        display: flex;
        flex-direction: column;
        gap: 14px;
        min-width: 0;
      }
      .sip-notify-config .sip-card {
        border: 1px solid var(--sip-cfg-line);
        border-radius: 14px;
        padding: 16px 18px;
        background: var(--dsw-alias-bg-layer-1);
      }
      .sip-notify-config h4 {
        margin: 0 0 12px;
        font-size: 14px;
        font-weight: 650;
        letter-spacing: -0.005em;
        color: var(--dsw-alias-label-primary);
      }
      .sip-notify-config .sip-subsection {
        margin-top: 14px;
        padding-top: 14px;
        border-top: 1px dashed var(--sip-cfg-line);
      }
      .sip-notify-config .sip-subhead {
        margin: 0 0 10px;
        font-size: 12px;
        font-weight: 600;
        color: var(--dsw-alias-label-secondary);
      }
      .sip-notify-config .sip-section-desc {
        margin: 0 0 12px;
        color: var(--dsw-alias-label-secondary);
        font-size: 12px;
        line-height: 1.6;
      }
      .sip-notify-config .sip-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
        gap: 12px;
        align-items: start;
      }
      .sip-notify-config .sip-grid-single {
        grid-template-columns: minmax(0, 1fr);
      }
      .sip-notify-config .sip-field {
        display: flex;
        flex-direction: column;
        gap: 5px;
        min-width: 0;
      }
      .sip-notify-config label {
        color: var(--dsw-alias-label-primary);
        font-weight: 550;
        font-size: 12px;
      }
      .sip-notify-config input[type="text"],
      .sip-notify-config input[type="password"],
      .sip-notify-config select,
      .sip-notify-config textarea {
        box-sizing: border-box;
        width: 100%;
        min-width: 0;
        border: 1px solid var(--dsw-alias-border-l2);
        border-radius: 8px;
        padding: 8px 10px;
        background: var(--dsw-alias-bg-base);
        color: var(--dsw-alias-label-primary);
        font: inherit;
        font-size: 13px;
        outline: none;
        resize: vertical;
        transition: border-color 0.15s ease, box-shadow 0.15s ease;
      }
      .sip-notify-config input:hover:not(:disabled),
      .sip-notify-config select:hover:not(:disabled),
      .sip-notify-config textarea:hover:not(:disabled) {
        border-color: color-mix(in srgb, var(--sip-cfg-brand) 45%, var(--dsw-alias-border-l2));
      }
      .sip-notify-config input:focus,
      .sip-notify-config select:focus,
      .sip-notify-config textarea:focus {
        border-color: var(--sip-cfg-brand);
        box-shadow: 0 0 0 3px var(--sip-cfg-soft);
      }
      .sip-notify-config input:disabled,
      .sip-notify-config select:disabled,
      .sip-notify-config textarea:disabled {
        opacity: 0.55;
        cursor: not-allowed;
      }
      .sip-notify-config .sip-input-with-action {
        display: flex;
        align-items: stretch;
        gap: 6px;
      }
      .sip-notify-config .sip-input-with-action input {
        flex: 1 1 auto;
      }
      .sip-notify-config .sip-input-action {
        flex: 0 0 auto;
        padding-left: 9px;
        padding-right: 9px;
      }
      .sip-notify-config .sip-hint {
        margin: 0;
        color: var(--dsw-alias-label-secondary);
        font-size: 11.5px;
        line-height: 1.5;
      }
      .sip-notify-config .sip-check {
        display: flex;
        align-items: flex-start;
        gap: 9px;
        padding: 10px 12px;
        border: 1px solid var(--sip-cfg-line);
        border-radius: 10px;
        background: color-mix(in srgb, var(--dsw-alias-label-primary) 2.5%, transparent);
        cursor: pointer;
        transition: border-color 0.15s ease, background 0.15s ease;
      }
      .sip-notify-config .sip-check:hover {
        border-color: var(--sip-cfg-line-strong);
      }
      .sip-notify-config .sip-check:has(input:checked) {
        border-color: color-mix(in srgb, var(--sip-cfg-brand) 45%, var(--sip-cfg-line));
        background: color-mix(in srgb, var(--sip-cfg-brand) 6%, transparent);
      }
      .sip-notify-config .sip-check input {
        flex: 0 0 auto;
        width: 15px;
        height: 15px;
        margin: 2px 0 0;
        accent-color: var(--sip-cfg-brand);
      }
      .sip-notify-config .sip-check-label {
        display: block;
        font-weight: 600;
        font-size: 12.5px;
        color: var(--dsw-alias-label-primary);
      }
      .sip-notify-config .sip-check .sip-hint {
        display: block;
        margin-top: 3px;
      }
      .sip-notify-config .sip-recipient-list {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .sip-notify-config .sip-recipient-row {
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
        gap: 10px;
        align-items: end;
        padding: 10px 12px;
        border: 1px solid var(--sip-cfg-line);
        border-radius: 10px;
        background: color-mix(in srgb, var(--dsw-alias-label-primary) 2%, transparent);
      }
      .sip-notify-config .sip-btn {
        appearance: none;
        cursor: pointer;
        border: 1px solid var(--dsw-alias-border-l2);
        border-radius: 8px;
        padding: 7px 12px;
        background: transparent;
        color: var(--dsw-alias-label-primary);
        font: inherit;
        font-size: 12px;
        white-space: nowrap;
        transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
      }
      .sip-notify-config .sip-btn:hover:not(:disabled) {
        border-color: var(--sip-cfg-brand);
        background: var(--sip-cfg-soft);
        color: var(--sip-cfg-brand);
      }
      .sip-notify-config .sip-btn:focus-visible {
        outline: 2px solid var(--sip-cfg-brand);
        outline-offset: 2px;
      }
      .sip-notify-config .sip-btn:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
      .sip-notify-config .sip-primary {
        border-color: var(--sip-cfg-brand);
        background: var(--sip-cfg-soft);
        color: var(--sip-cfg-brand);
        font-weight: 600;
        padding: 8px 18px;
      }
      .sip-notify-config .sip-primary:hover:not(:disabled) {
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, transparent);
      }
      .sip-notify-config .sip-quiet {
        border-color: transparent;
        color: var(--dsw-alias-label-secondary);
      }
      .sip-notify-config .sip-add-btn {
        border-style: dashed;
        color: var(--dsw-alias-label-secondary);
      }
      .sip-notify-config .sip-remove {
        align-self: end;
        color: var(--dsw-alias-state-error-primary);
      }
      .sip-notify-config .sip-remove:hover:not(:disabled) {
        border-color: var(--dsw-alias-state-error-primary);
        background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
        color: var(--dsw-alias-state-error-primary);
      }
      .sip-notify-config .sip-actions {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
        margin-top: 10px;
      }
      .sip-notify-config .sip-settings-footer {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 10px 14px;
        padding: 11px 14px;
        border: 1px solid var(--sip-cfg-line);
        border-radius: 14px;
        background: var(--dsw-alias-bg-layer-1);
      }
      .sip-notify-config .sip-settings-status {
        display: flex;
        flex: 1 1 180px;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }
      .sip-notify-config .sip-settings-status .sip-message,
      .sip-notify-config .sip-settings-status .sip-settings-state {
        margin: 0;
      }
      .sip-notify-config .sip-settings-state {
        display: inline-flex;
        align-items: center;
        gap: 7px;
      }
      .sip-notify-config .sip-settings-state-dot {
        flex: 0 0 auto;
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: var(--dsw-alias-label-secondary);
        opacity: 0.55;
      }
      .sip-notify-config .sip-settings-state-dot.dirty {
        background: var(--dsw-alias-state-warning-primary, #d97706);
        opacity: 1;
      }
      .sip-notify-config .sip-settings-footer-actions {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-left: auto;
      }
      .sip-notify-config .sip-message {
        margin: 0;
        font-size: 12px;
        line-height: 1.45;
      }
      .sip-notify-config .sip-error {
        color: var(--dsw-alias-state-error-primary);
      }
      .sip-notify-config .sip-success {
        color: var(--dsw-alias-state-success-primary);
      }
      /* 软电话面板里的设置视图复用同一套表单样式；覆盖手机消息气泡的边框/内边距。 */
      .sip-phone .sip-notify-config .sip-settings-footer .sip-message {
        margin: 0;
        padding: 0;
        border: 0;
        border-radius: 0;
        background: transparent;
      }
      .sip-phone .sip-notify-config .sip-settings-footer .sip-message.sip-error {
        color: var(--dsw-alias-state-error-primary);
      }
      .sip-phone .sip-notify-config .sip-settings-footer .sip-message.sip-success {
        color: var(--dsw-alias-state-success-primary);
      }
      .sip-phone .sip-notify-config .sip-card .sip-section-desc {
        font-size: 12px;
      }
      @media (max-width: 760px) {
        .sip-notify-config .sip-settings-shell {
          grid-template-columns: minmax(0, 1fr);
          gap: 12px;
        }
        .sip-notify-config .sip-settings-nav {
          position: static;
          flex-direction: row;
          overflow-x: auto;
          padding: 5px;
        }
        .sip-notify-config .sip-settings-nav-item {
          width: auto;
          padding: 8px 10px;
        }
      }
      @media (max-width: 560px) {
        .sip-notify-config .sip-recipient-row {
          grid-template-columns: minmax(0, 1fr);
        }
        .sip-notify-config .sip-remove {
          justify-self: start;
        }
        .sip-notify-config .sip-settings-footer {
          align-items: stretch;
        }
        .sip-notify-config .sip-settings-footer-actions {
          width: 100%;
        }
        .sip-notify-config .sip-settings-footer-actions .sip-btn {
          flex: 1 1 0;
        }
      }
      .sip-call-log {
        max-width: 1080px;
      }
      .sip-call-log-head {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 12px;
      }
      .sip-call-log-title {
        margin: 0 0 4px;
        font-size: 16px;
        font-weight: 600;
      }
      .sip-call-log-list {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .sip-call-log-row {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 10px 12px;
        border: 1px solid var(--dsw-alias-border-l1);
        border-radius: 10px;
        background: var(--dsw-alias-bg-layer-1);
      }
      .sip-call-log-row-head {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
      }
      .sip-call-log-kind {
        color: var(--dsw-alias-label-secondary);
        font-size: 12px;
      }
      .sip-call-log-badge {
        padding: 1px 8px;
        border: 1px solid currentColor;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 600;
      }
      .sip-call-log-ok {
        color: var(--dsw-alias-state-success-primary);
      }
      .sip-call-log-fail {
        color: var(--dsw-alias-state-error-primary);
      }
      .sip-call-log-missed {
        color: var(--dsw-alias-state-warning-primary, #d97706);
      }
      .sip-call-log-meta {
        display: flex;
        flex-wrap: wrap;
        gap: 6px 14px;
        color: var(--dsw-alias-label-secondary);
        font-size: 12px;
      }
      .sip-call-log-error {
        margin: 0;
        color: var(--dsw-alias-state-error-primary);
        font-size: 12px;
        word-break: break-word;
      }
      .sip-call-log-file {
        margin-top: 2px;
        word-break: break-all;
      }
      .sip-call-log .sip-empty {
        margin: 0;
      }

      /* ── SIP 软电话：跟随 DSH 主题铺满主区域 ─────────────────── */
      .sip-phone {
        --sip-ink: var(--dsw-alias-bg-base);
        --sip-surface: var(--dsw-alias-bg-layer-1);
        --sip-surface-2: var(--dsw-alias-bg-layer-1);
        --sip-line: var(--dsw-alias-border-l1);
        --sip-line-strong: var(--dsw-alias-border-l2);
        --sip-text: var(--dsw-alias-label-primary);
        --sip-muted: var(--dsw-alias-label-secondary);
        --sip-amber: var(--dsw-alias-brand-primary);
        --sip-amber-soft: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
        --sip-green: var(--dsw-alias-state-success-primary);
        --sip-red: var(--dsw-alias-state-error-primary);
        display: flex;
        box-sizing: border-box;
        flex: 1 1 auto;
        flex-direction: column;
        align-self: stretch;
        gap: 18px;
        width: 100%;
        max-width: 100%;
        min-width: 0;
        min-height: 100%;
        margin: 0;
        padding: 24px 28px 32px;
        border: 0;
        border-radius: 0;
        background: var(--sip-ink);
        color: var(--sip-text);
        box-shadow: none;
        font-variant-numeric: tabular-nums;
      }
      .sip-phone * {
        box-sizing: border-box;
      }
      .sip-phone > * {
        min-width: 0;
      }
      .sip-phone .sip-phone-hero {
        display: flex;
        flex-wrap: wrap;
        flex: 0 0 auto;
        align-items: flex-end;
        justify-content: space-between;
        gap: 16px;
        padding: 0 0 18px;
        border: 0;
        border-bottom: 1px solid var(--sip-line);
        border-radius: 0;
        background: transparent;
        box-shadow: none;
      }
      .sip-phone .sip-phone-eyebrow {
        color: var(--sip-amber);
        font-size: 12px;
        font-weight: 600;
        letter-spacing: 0;
        text-transform: none;
      }
      .sip-phone .sip-phone-title {
        margin: 6px 0 4px;
        color: var(--sip-text);
        font-size: 24px;
        font-weight: 650;
        letter-spacing: -0.01em;
        line-height: 1.2;
      }
      .sip-phone .sip-section-desc {
        color: var(--sip-muted);
        font-size: 13px;
      }
      .sip-phone-hero-actions {
        display: flex;
        align-items: center;
        flex: 0 1 auto;
        flex-wrap: wrap;
        justify-content: flex-end;
        gap: 12px;
        max-width: 100%;
        min-width: 0;
      }
      .sip-phone .sip-phone-icon-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        width: 36px;
        height: 36px;
        padding: 0;
        border: 1px solid var(--sip-line);
        border-radius: 10px;
        background: transparent;
        color: var(--sip-text);
        cursor: pointer;
        transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
      }
      .sip-phone .sip-phone-icon-btn:hover {
        border-color: var(--sip-line-strong);
        background: var(--sip-amber-soft);
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-icon-btn:focus-visible {
        outline: 2px solid var(--sip-amber);
        outline-offset: 2px;
      }
      .sip-phone-status-dot {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        color: var(--sip-green);
        font-size: 12px;
        font-weight: 600;
      }
      .sip-phone-status-dot::before {
        content: '';
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: currentColor;
        box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 18%, transparent);
      }
      .sip-phone-status-dot.pending {
        color: var(--sip-amber);
      }
      .sip-phone-status-dot.offline {
        color: var(--sip-red);
      }
      .sip-phone-tabs {
        display: flex;
        flex: 0 0 auto;
        position: sticky;
        top: 0;
        z-index: 3;
        gap: 26px;
        width: auto;
        max-width: 100%;
        overflow: auto;
        padding: 0 2px;
        border: 0;
        border-bottom: 1px solid var(--sip-line);
        border-radius: 0;
        background: var(--sip-ink);
      }
      .sip-phone-tab {
        position: relative;
        padding: 8px 0 10px;
        border: 0;
        border-radius: 0;
        background: transparent;
        color: var(--sip-muted);
        cursor: pointer;
        font-size: 13px;
        font-weight: 600;
        white-space: nowrap;
      }
      .sip-phone-tab:hover {
        color: var(--sip-text);
      }
      .sip-phone-tab.active {
        background: transparent;
        color: var(--sip-amber);
        box-shadow: none;
      }
      .sip-phone-tab.active::after {
        content: '';
        position: absolute;
        left: 0;
        right: 0;
        bottom: -1px;
        height: 2px;
        border-radius: 2px;
        background: var(--sip-amber);
      }
      .sip-phone .sip-phone-secondary-btn {
        border: 1px solid var(--sip-line-strong);
        border-radius: 10px;
        background: var(--sip-surface);
        color: var(--sip-text);
        cursor: pointer;
        padding: 8px 12px;
        font-size: 12px;
        font-weight: 600;
      }
      .sip-phone .sip-phone-secondary-btn:hover:not(:disabled) {
        border-color: var(--sip-amber);
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-secondary-btn:disabled,
      .sip-phone .sip-phone-call-btn:disabled,
      .sip-phone .sip-phone-key:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      .sip-phone .sip-phone-grid {
        display: grid;
        flex: 0 0 auto;
        grid-template-columns: minmax(0, 0.85fr) minmax(0, 1.15fr);
        gap: 32px;
        align-items: start;
        width: 100%;
      }
      .sip-phone .sip-phone-card {
        min-width: 0;
        min-height: 0;
        max-width: 100%;
        padding: 0;
        border: 0;
        border-radius: 0;
        background: transparent;
      }
      .sip-phone .sip-phone-card h4 {
        margin: 0 0 12px;
        color: var(--sip-muted);
        font-size: 12px;
        font-weight: 600;
        letter-spacing: 0;
      }
      .sip-phone .sip-phone-number {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
        margin-bottom: 18px;
      }
      .sip-phone .sip-phone-number input {
        flex: 1;
        min-width: 0;
        padding: 12px 14px;
        border: 1px solid var(--sip-line-strong);
        border-radius: 14px;
        background: var(--sip-surface);
        color: var(--sip-text);
        font: inherit;
        font-size: 24px;
        font-weight: 600;
        letter-spacing: 0.08em;
      }
      .sip-phone .sip-phone-backspace {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex: 0 0 auto;
        align-self: stretch;
        width: 52px;
        min-height: 48px;
        padding: 0;
        border: 1px solid var(--sip-line-strong);
        border-radius: 14px;
        background: var(--sip-surface);
        color: var(--sip-text);
        cursor: pointer;
        transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease, transform 0.12s ease;
      }
      .sip-phone .sip-phone-backspace:hover:not(:disabled) {
        border-color: var(--sip-amber);
        background: var(--sip-amber-soft);
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-backspace:active:not(:disabled) {
        transform: scale(0.96);
      }
      .sip-phone .sip-phone-backspace:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      .sip-phone .sip-phone-keypad {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 14px;
        justify-items: center;
        width: 100%;
        max-width: 360px;
        margin: 0 auto;
      }
      .sip-phone .sip-phone-key {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 2px;
        width: 64px;
        height: 64px;
        min-height: 0;
        margin: 0 auto;
        padding: 0;
        border: 1px solid var(--sip-line-strong);
        border-radius: 50%;
        background: var(--sip-surface);
        color: var(--sip-text);
        cursor: pointer;
        transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
      }
      .sip-phone .sip-phone-key strong {
        font-size: 22px;
        font-weight: 500;
        line-height: 1;
      }
      .sip-phone .sip-phone-key span {
        color: var(--sip-muted);
        font-size: 9px;
        letter-spacing: 0.14em;
      }
      .sip-phone .sip-phone-key:hover:not(:disabled) {
        border-color: var(--sip-amber);
        background: var(--sip-amber-soft);
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-key:active:not(:disabled) {
        transform: scale(0.96);
      }
      .sip-phone .sip-phone-dial-actions {
        display: flex;
        gap: 10px;
        margin-top: 20px;
      }
      .sip-phone .sip-phone-call-btn {
        flex: 1;
        min-width: 0;
        max-width: 100%;
        padding: 12px 16px;
        border: 0;
        border-radius: 12px;
        background: var(--sip-amber);
        color: var(--sip-ink);
        cursor: pointer;
        font: inherit;
        font-size: 14px;
        font-weight: 700;
        box-shadow: none;
      }
      .sip-phone .sip-phone-call-btn:hover:not(:disabled) {
        opacity: 0.88;
      }
      .sip-phone .sip-phone-call-btn.danger {
        background: var(--sip-red);
        color: var(--sip-ink);
      }
      .sip-phone .sip-phone-segment {
        display: flex;
        gap: 3px;
        margin-bottom: 12px;
        padding: 3px;
        border: 1px solid var(--sip-line);
        border-radius: 12px;
        background: var(--sip-surface);
      }
      .sip-phone .sip-phone-segment button {
        flex: 1;
        padding: 8px 10px;
        border: 0;
        border-radius: 9px;
        background: transparent;
        color: var(--sip-muted);
        cursor: pointer;
        font: inherit;
        font-size: 12px;
        font-weight: 600;
      }
      .sip-phone .sip-phone-segment button.active {
        background: var(--sip-amber-soft);
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-contacts {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin-top: 8px;
        max-height: 110px;
        overflow-y: auto;
        padding-right: 2px;
        overscroll-behavior: contain;
      }
      .sip-phone .sip-phone-chip {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 5px 10px;
        border: 1px solid var(--sip-line-strong);
        border-radius: 999px;
        background: transparent;
        color: var(--sip-text);
        cursor: pointer;
        font: inherit;
        font-size: 12px;
      }
      .sip-phone .sip-phone-chip:hover {
        border-color: var(--sip-amber);
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-textarea,
      .sip-phone .sip-phone-input {
        width: 100%;
        border: 1px solid var(--sip-line-strong);
        border-radius: 12px;
        background: var(--sip-surface);
        color: var(--sip-text);
        font: inherit;
        font-size: 13px;
        padding: 10px 12px;
      }
      .sip-phone .sip-phone-textarea {
        min-height: 74px;
        resize: vertical;
      }
      .sip-phone .sip-phone-number input::placeholder,
      .sip-phone .sip-phone-textarea::placeholder,
      .sip-phone .sip-phone-input::placeholder {
        color: var(--sip-muted);
      }
      .sip-phone .sip-phone-number input:focus-visible,
      .sip-phone .sip-phone-textarea:focus-visible,
      .sip-phone .sip-phone-input:focus-visible,
      .sip-phone .sip-phone-key:focus-visible,
      .sip-phone .sip-phone-backspace:focus-visible,
      .sip-phone .sip-phone-tab:focus-visible,
      .sip-phone .sip-phone-secondary-btn:focus-visible,
      .sip-phone .sip-phone-call-btn:focus-visible,
      .sip-phone .sip-phone-chip:focus-visible,
      .sip-phone .sip-phone-segment button:focus-visible,
      .sip-phone .sip-phone-thread:focus-visible {
        outline: 2px solid var(--sip-amber);
        outline-offset: 2px;
      }
      .sip-phone .sip-phone-ringing {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 16px;
        padding: 16px 18px;
        border: 1px solid color-mix(in srgb, var(--sip-amber) 42%, transparent);
        border-radius: 14px;
        background: var(--sip-amber-soft);
        animation: sip-ring 1.6s ease-in-out infinite;
      }
      @keyframes sip-ring {
        0%, 100% {
          box-shadow: 0 0 0 0 color-mix(in srgb, var(--sip-amber) 22%, transparent);
        }
        50% {
          box-shadow: 0 0 0 6px transparent;
        }
      }
      .sip-phone .sip-phone-ringing h4 {
        margin: 0 0 2px;
        color: var(--sip-text);
        font-size: 18px;
      }
      .sip-phone-ringing-actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
      }
      .sip-phone .sip-phone-active {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 12px;
        padding: 12px 16px;
        border: 1px solid var(--sip-line);
        border-left: 3px solid var(--sip-green);
        border-radius: 12px;
        background: var(--sip-surface);
      }
      .sip-phone-active-main {
        display: flex;
        align-items: center;
        gap: 10px;
      }
      .sip-phone-live-dot {
        width: 9px;
        height: 9px;
        border-radius: 50%;
        background: var(--sip-green);
        box-shadow: 0 0 0 4px color-mix(in srgb, var(--sip-green) 18%, transparent);
      }
      .sip-phone .sip-phone-call-list {
        display: flex;
        flex-direction: column;
        flex: 1 1 auto;
        min-height: 0;
        gap: 8px;
        max-height: 62vh;
        overflow-y: auto;
        padding-right: 2px;
      }
      .sip-phone .sip-phone-call-row {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 12px 14px;
        border: 1px solid var(--sip-line);
        border-radius: 12px;
        background: var(--sip-surface);
      }
      .sip-phone .sip-phone-call-row:hover {
        border-color: color-mix(in srgb, var(--sip-amber) 45%, var(--sip-line));
      }
      .sip-phone .sip-phone-call-head {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
      }
      .sip-phone .sip-call-log-kind,
      .sip-phone .sip-call-log-meta {
        color: var(--sip-muted);
        font-size: 12px;
      }
      .sip-phone .sip-call-log-meta {
        display: flex;
        flex-wrap: wrap;
        gap: 6px 14px;
      }
      .sip-phone .sip-call-log-badge {
        padding: 1px 8px;
        border: 1px solid currentColor;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 600;
      }
      .sip-phone .sip-call-log-badge.sip-call-log-ok {
        color: var(--sip-green);
      }
      .sip-phone .sip-call-log-badge.sip-call-log-fail {
        color: var(--sip-red);
      }
      .sip-phone .sip-call-log-badge.sip-call-log-missed {
        color: #d97706;
      }
      .sip-phone .sip-call-log-error {
        margin: 0;
        color: var(--sip-red);
        font-size: 12px;
        word-break: break-word;
      }
      .sip-phone .sip-phone-msg-layout {
        display: grid;
        flex: 0 0 auto;
        grid-template-columns: minmax(0, 0.36fr) minmax(0, 1fr);
        gap: 32px;
        align-items: start;
        width: 100%;
      }
      .sip-phone .sip-phone-thread-list {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        max-height: 60vh;
        overflow: auto;
        overscroll-behavior: contain;
        padding-right: 2px;
      }
      .sip-phone .sip-phone-thread {
        display: flex;
        flex-direction: column;
        gap: 3px;
        width: 100%;
        min-width: 0;
        max-width: 100%;
        padding: 10px;
        border: 0;
        border-left: 2px solid transparent;
        border-radius: 4px 8px 8px 4px;
        background: transparent;
        color: var(--sip-text);
        cursor: pointer;
        text-align: left;
      }
      .sip-phone .sip-phone-thread:hover {
        background: var(--sip-surface);
      }
      .sip-phone .sip-phone-thread.active {
        border-left-color: var(--sip-amber);
        background: var(--sip-surface);
      }
      .sip-phone .sip-phone-thread.unread {
        background: color-mix(in srgb, var(--sip-amber) 6%, transparent);
      }
      .sip-phone .sip-phone-thread.unread:hover,
      .sip-phone .sip-phone-thread.unread.active {
        background: var(--sip-surface);
      }
      .sip-phone-thread-top {
        display: flex;
        justify-content: space-between;
        gap: 8px;
        min-width: 0;
        font-size: 13px;
        font-weight: 650;
      }
      .sip-phone-thread-top > span:first-child {
        overflow: hidden;
        min-width: 0;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sip-phone-thread-top > span:last-child {
        flex-shrink: 0;
      }
      .sip-phone-thread-name {
        font-weight: 650;
      }
      .sip-phone .sip-phone-thread.unread .sip-phone-thread-name {
        font-weight: 750;
      }
      .sip-phone-thread-meta {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .sip-phone-thread-time {
        color: var(--sip-muted);
        font-size: 10px;
        font-weight: 400;
        white-space: nowrap;
      }
      .sip-phone-thread-snippet {
        overflow: hidden;
        color: var(--sip-muted);
        font-size: 11px;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sip-phone .sip-phone-thread.unread .sip-phone-thread-snippet {
        color: var(--sip-text);
        font-weight: 600;
      }
      .sip-phone-unread-badge,
      .sip-phone-tab-badge,
      .sip-phone-contact-badge {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        box-sizing: border-box;
        min-width: 18px;
        height: 18px;
        padding: 0 5px;
        border-radius: 999px;
        background: var(--sip-amber);
        color: var(--sip-ink);
        font-size: 10px;
        font-weight: 700;
        line-height: 1;
        white-space: nowrap;
      }
      .sip-phone-tab-badge {
        min-width: 16px;
        height: 16px;
        margin-left: 5px;
        padding: 0 4px;
        vertical-align: middle;
      }
      .sip-phone-contact-badge {
        min-width: 16px;
        height: 16px;
        padding: 0 4px;
      }
      .sip-phone .sip-phone-conversation {
        display: flex;
        flex-direction: column;
        gap: 10px;
        min-width: 0;
        min-height: 300px;
      }
      .sip-phone .sip-phone-bubbles {
        display: flex;
        flex-direction: column;
        gap: 10px;
        min-width: 0;
        max-height: 52vh;
        overflow: auto;
        overflow-x: hidden;
        overscroll-behavior: contain;
        padding: 4px 0;
      }
      .sip-phone .sip-phone-bubble {
        max-width: 78%;
        min-width: 0;
        padding: 9px 13px;
        border-radius: 16px;
        font-size: 13px;
        line-height: 1.5;
        overflow-wrap: anywhere;
        white-space: pre-wrap;
      }
      .sip-phone .sip-phone-bubble.in {
        align-self: flex-start;
        border: 1px solid var(--sip-line);
        border-bottom-left-radius: 4px;
        background: var(--sip-surface);
        color: var(--sip-text);
      }
      .sip-phone .sip-phone-bubble.in.unread {
        border-color: color-mix(in srgb, var(--sip-amber) 55%, var(--sip-line));
        border-left: 3px solid var(--sip-amber);
        background: color-mix(in srgb, var(--sip-amber) 10%, var(--sip-surface));
        font-weight: 600;
      }
      .sip-phone-bubble-unread {
        display: block;
        width: fit-content;
        margin-bottom: 4px;
        padding: 1px 6px;
        border-radius: 999px;
        background: var(--sip-amber);
        color: var(--sip-ink);
        font-size: 9px;
        font-weight: 700;
        line-height: 1.5;
      }
      .sip-phone .sip-phone-bubble.out {
        align-self: flex-end;
        border: 1px solid color-mix(in srgb, var(--sip-amber) 35%, var(--sip-line));
        border-bottom-right-radius: 4px;
        background: var(--sip-amber-soft);
        color: var(--sip-text);
      }
      .sip-phone .sip-phone-bubble-time {
        display: block;
        margin-top: 3px;
        color: var(--sip-muted);
        font-size: 10px;
      }
      .sip-phone .sip-phone-composer {
        display: flex;
        flex-direction: column;
        gap: 8px;
        min-width: 0;
        padding-top: 10px;
        border-top: 1px solid var(--sip-line);
      }
      .sip-phone .sip-phone-composer-row {
        display: flex;
        flex-wrap: wrap;
        align-items: flex-end;
        gap: 8px;
        min-width: 0;
      }
      .sip-phone .sip-phone-composer-row textarea {
        flex: 1 1 180px;
        min-width: 0;
        min-height: 54px;
      }
      .sip-phone .sip-phone-composer-row .sip-phone-call-btn {
        flex: 0 0 auto;
        max-width: 100%;
      }
      .sip-phone .sip-message {
        margin: 0;
        padding: 10px 12px;
        border: 1px solid var(--sip-line);
        border-radius: 12px;
        background: var(--sip-surface);
        color: var(--sip-text);
      }
      .sip-phone .sip-message.sip-error {
        border-color: color-mix(in srgb, var(--sip-red) 40%, transparent);
        color: var(--sip-red);
      }
      .sip-phone .sip-hint,
      .sip-phone .sip-empty {
        color: var(--sip-muted);
      }
      .sip-phone .sip-call-log-text {
        margin: 0;
        color: var(--sip-text);
        font-size: 12px;
        line-height: 1.5;
        overflow-wrap: anywhere;
      }
      .sip-phone .sip-call-log-label {
        color: var(--sip-muted);
        font-weight: 600;
      }
      .sip-phone .sip-phone-toasts {
        position: fixed;
        right: 24px;
        bottom: 24px;
        z-index: 1000;
        display: flex;
        flex-direction: column;
        gap: 8px;
        width: min(420px, calc(100vw - 32px));
        max-width: calc(100vw - 32px);
        pointer-events: none;
      }
      .sip-phone .sip-phone-toast {
        display: flex;
        align-items: flex-start;
        gap: 10px;
        pointer-events: auto;
        padding: 12px 14px;
        border: 1px solid var(--sip-line-strong);
        border-left: 3px solid var(--sip-amber);
        border-radius: 12px;
        background: var(--dsw-alias-bg-layer-1);
        color: var(--sip-text);
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.18);
        font-size: 13px;
        line-height: 1.45;
        animation: sip-toast-in 0.18s ease-out;
      }
      .sip-phone .sip-phone-toast.error {
        border-left-color: var(--sip-red);
      }
      .sip-phone .sip-phone-toast.success {
        border-left-color: var(--sip-green);
      }
      .sip-phone .sip-phone-toast-text {
        flex: 1;
        min-width: 0;
        overflow-wrap: anywhere;
      }
      .sip-phone .sip-phone-toast-close {
        flex-shrink: 0;
        padding: 0 2px;
        border: 0;
        background: transparent;
        color: var(--sip-muted);
        cursor: pointer;
        font-size: 16px;
        line-height: 1;
      }
      .sip-phone .sip-phone-toast-close:hover {
        color: var(--sip-text);
      }
      @keyframes sip-toast-in {
        from {
          opacity: 0;
          transform: translateY(6px);
        }
        to {
          opacity: 1;
          transform: none;
        }
      }
      @media (max-width: 760px) {
        .sip-phone .sip-phone-grid,
        .sip-phone .sip-phone-msg-layout {
          grid-template-columns: 1fr;
        }
        .sip-phone .sip-phone-hero {
          align-items: flex-start;
          flex-direction: column;
        }
      }
      @media (max-width: 480px) {
        .sip-phone {
          padding: 16px;
        }
        .sip-phone .sip-phone-key {
          width: 58px;
          height: 58px;
        }
        .sip-phone .sip-phone-toasts {
          right: 12px;
          bottom: 12px;
          width: calc(100vw - 24px);
          max-width: calc(100vw - 24px);
        }
      }
      @media (prefers-reduced-motion: reduce) {
        .sip-phone .sip-phone-ringing {
          animation: none;
        }
        .sip-phone .sip-phone-toast {
          animation: none;
        }
        .sip-phone .sip-phone-key {
          transition: none;
        }
      }
      @media (max-width: 620px) {
        .sip-notify-config .sip-recipient-row {
          grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
        }
        .sip-notify-config .sip-remove {
          grid-column: 1 / -1;
          justify-self: start;
        }
      }
    `;

    // ── 左侧入口与拨打记录面板 ──────────────────────────────────
    // 面板只通过 Host 的精确 Fetch 路由读取日志，不直接访问文件系统；
    // 这样浏览器端无需 Node 权限，也复用 DSH 的 owner Peer 鉴权。
    function callLogKindLabel(t, kind) {
      const keys = {
        notify: 'callLogKindNotify',
        decision: 'callLogKindDecision',
        completion: 'callLogKindCompletion',
        approval: 'callLogKindApproval',
        dial: 'callLogKindDial',
        inbound: 'callLogKindInbound',
      };
      return t(keys[kind] || 'callLogKindUnknown');
    }

    function callLogOutcomeLabel(t, record) {
      const outcome = typeof record?.outcome === 'string' && record.outcome
        ? record.outcome
        : (record?.ok === false ? 'failed' : 'completed');
      const keys = {
        completed: 'callLogCompleted',
        failed: 'callLogFailed',
        missed: 'callLogMissed',
        declined: 'callLogDeclined',
        cancelled: 'callLogCancelled',
        'no-answer': 'callLogNoAnswer',
      };
      return t(keys[outcome] || (record?.ok === false ? 'callLogFailed' : 'callLogCompleted'));
    }

    function formatCallTime(value) {
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
    }

    function formatCallDuration(ms) {
      const value = Number(ms);
      if (!Number.isFinite(value) || value < 0) {
        return '—';
      }
      return value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(1)} s`;
    }

    // ── 短信通知 → 面板会话选择桥 ────────────────────────────────
    // shell.overlay 的全局短信通知与 main 软电话面板位于两棵组件树：点击通知
    // 先把待选会话写到模块级桥，再经 ctx.layout 切到 SIP 面板。面板未挂载时
    // 挂载后读取待选会话；已挂载时由订阅者立即切到“短信”标签并选中该对端。
    const smsPanelBridge = (() => {
      let pending = null;
      let seq = 0;
      const listeners = new Set();
      return {
        request(peer) {
          const value = String(peer || '').trim();
          if (!value) {
            return;
          }
          pending = { peer: value, seq: ++seq };
          for (const listener of [...listeners]) {
            try {
              listener();
            } catch {
              // 单个订阅者异常不应阻断其他订阅者或后续面板切换。
            }
          }
        },
        peek() {
          return pending;
        },
        consume() {
          const value = pending;
          pending = null;
          return value;
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      };
    })();

    // 短信记录同时来自实时事件与 JSONL 日志：优先用稳定 id 去重，旧记录没有
    // id 时退回内容指纹，避免同一轮询快照里重复通知。
    function smsMessageKey(message) {
      if (!message || typeof message !== 'object') {
        return '';
      }
      if (message.id) {
        return `id:${message.id}`;
      }
      // 旧记录没有 id 时用 FNV-1a 指纹，避免把短信正文或号码明文写进已读存档。
      const raw = `${message.timestamp || ''}|${message.direction || ''}|${message.peer || ''}|${message.text || ''}`;
      let hash = 0x811c9dc5;
      for (let index = 0; index < raw.length; index += 1) {
        hash ^= raw.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
      return `raw:${hash.toString(36)}:${raw.length}`;
    }

    // ── 短信已读状态 ─────────────────────────────────────────────
    // 以消息键记录“已读”，保存在 localStorage 让刷新后未读角标不丢；首次使用
    // （没有存档）时把当前快照里的历史短信全部视为已读建立基线，避免第一次打开
    // 面板就满屏未读。只有入站短信参与未读判断，发件箱不产生角标。
    const SMS_READ_STORAGE_KEY = 'dsh.sip-notify.sms-read.v1';
    const SMS_READ_MAX_KEYS = 2000;
    // 打开会话后停留一小会儿再落“已读”：既让未读气泡的高亮/标签能被看到，
    // 也避免切页时一闪而过；页面在后台标签时不计时，回到前台再开始。
    const SMS_READ_DELAY_MS = 1200;
    const smsReadStore = (() => {
      const read = new Set();
      let initialized = false;
      const listeners = new Set();
      let storage = null;
      try {
        storage = typeof localStorage !== 'undefined' ? localStorage : null;
      } catch {
        // 隐私模式或禁用存储时退回内存态已读。
        storage = null;
      }
      if (storage) {
        try {
          const parsed = JSON.parse(storage.getItem(SMS_READ_STORAGE_KEY) || 'null');
          if (parsed && typeof parsed === 'object' && Array.isArray(parsed.read)) {
            for (const key of parsed.read) {
              if (typeof key === 'string' && key) {
                read.add(key);
              }
            }
          }
          initialized = parsed?.baseline === true;
        } catch {
          // 损坏的存档按首次使用处理，重新建立基线。
        }
      }
      const trim = () => {
        while (read.size > SMS_READ_MAX_KEYS) {
          const oldest = read.values().next().value;
          if (oldest === undefined) {
            break;
          }
          read.delete(oldest);
        }
      };
      const persist = () => {
        if (!storage) {
          return;
        }
        try {
          storage.setItem(SMS_READ_STORAGE_KEY, JSON.stringify({
            baseline: initialized,
            read: [...read],
          }));
        } catch {
          // 存储配额/权限失败不影响本次会话内的未读状态。
        }
      };
      const emit = () => {
        for (const listener of [...listeners]) {
          try {
            listener();
          } catch {
            // 单个订阅者异常不影响其他视图刷新。
          }
        }
      };
      return {
        ensureBaseline(messages) {
          if (initialized) {
            return;
          }
          initialized = true;
          for (const message of Array.isArray(messages) ? messages : []) {
            const key = smsMessageKey(message);
            if (key) {
              read.add(key);
            }
          }
          trim();
          persist();
          emit();
        },
        isUnread(message) {
          if (!initialized || !message || message.direction !== 'in') {
            return false;
          }
          const key = smsMessageKey(message);
          return Boolean(key) && !read.has(key);
        },
        markRead(messages) {
          let changed = false;
          for (const message of Array.isArray(messages) ? messages : []) {
            if (!message || message.direction !== 'in') {
              continue;
            }
            const key = smsMessageKey(message);
            if (key && !read.has(key)) {
              read.add(key);
              changed = true;
            }
          }
          if (changed) {
            trim();
            persist();
            emit();
          }
          return changed;
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      };
    })();

    // ── 侧栏入口提醒角标 ────────────────────────────────────────
    // 左侧 SIP 通话入口位于根作用域侧栏，与主面板/全局来电层不在同一组件
    // 树里：轮询方每次拿到有效 /state 快照后把未接来电与短信列表同步到这里，
    // 角标结合 smsReadStore 的未读集合判断是否显示红点。快照对象只在红点
    // 状态变化时替换，React 的 useState 据此跳过无变化的重渲染。
    const sidebarBadgeStore = (() => {
      let missed = false;
      let messages = [];
      let snapshot = { missed: false, unread: false };
      const listeners = new Set();
      const compute = () => {
        const unread = messages.some((message) => smsReadStore.isUnread(message));
        if (snapshot.missed !== missed || snapshot.unread !== unread) {
          snapshot = { missed, unread };
        }
        return snapshot;
      };
      const emit = () => {
        for (const listener of [...listeners]) {
          try {
            listener();
          } catch {
            // 单个订阅者异常不能中断其他视图刷新。
          }
        }
      };
      return {
        setPhoneState(state) {
          const nextMissed = Array.isArray(state?.missed) && state.missed.length > 0;
          const nextMessages = Array.isArray(state?.messages) ? state.messages : [];
          const previous = snapshot;
          missed = nextMissed;
          messages = nextMessages;
          compute();
          if (snapshot !== previous) {
            emit();
          }
        },
        getSnapshot() {
          return compute();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      };
    })();

    /**
     * 左侧导航的 SIP 通话入口图标；使用内联 SVG，不依赖 DSH 内部 primitives。
     * @param {{ size?: number }} props 侧栏请求的图标边长。
     * @returns {object} React 元素。
     */
    function SipCallPanelIcon({ size }) {
      const edge = size || 16;
      return h('svg', {
        width: edge,
        height: edge,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        h('path', { d: 'M6.6 3.5h3l1.5 4-2 1.5a12 12 0 0 0 6 6l1.5-2 4 1.5v3a2 2 0 0 1-2.2 2A17 17 0 0 1 4.5 5.7 2 2 0 0 1 6.6 3.5Z' }),
        h('path', { d: 'M14.5 3.5a6 6 0 0 1 6 6' }),
        h('path', { d: 'M14.5 7a2.5 2.5 0 0 1 2.5 2.5' }));
    }

    /**
     * 左侧 SIP 通话入口的行尾提醒角标：存在未接来电或未读入站短信时显示
     * 小红点。挂到 `sidebar.panellist.trailing` 后，展开态排在行尾，收起态
     * 叠在图标右上角；内容不可交互，视觉隐藏文字供读屏器朗读。
     * @param {{ t?: (key: string) => string }} props 插槽注入的翻译函数。
     * @returns {object|null} React 元素；没有提醒时为 null。
     */
    function SipSidebarBadge(props) {
      const t = typeof props.t === 'function'
        ? props.t
        : (key) => zh[key] || key;
      const [badge, setBadge] = useState(() => sidebarBadgeStore.getSnapshot());
      useEffect(() => {
        const sync = () => setBadge(sidebarBadgeStore.getSnapshot());
        // 挂载时同步一次，覆盖轮询先于角标挂载写入状态的时序；随后同时订阅
        // 轮询快照与已读集合，查看短信后红点无需等下一次轮询即可消失。
        sync();
        const offBadge = sidebarBadgeStore.subscribe(sync);
        const offSmsRead = smsReadStore.subscribe(sync);
        return () => {
          offBadge();
          offSmsRead();
        };
      }, []);
      if (!badge.missed && !badge.unread) {
        return null;
      }
      return h('span', { className: 'sip-sidebar-badge' },
        h('span', {
          className: 'sip-sidebar-badge-dot',
          style: {
            display: 'block',
            width: 8,
            height: 8,
            borderRadius: '999px',
            background: 'var(--dsw-alias-state-error-primary, #ef4444)',
          },
          'aria-hidden': 'true',
        }),
        h('span', {
          className: 'sip-sidebar-badge-label',
          style: {
            position: 'absolute',
            width: 1,
            height: 1,
            padding: 0,
            margin: -1,
            overflow: 'hidden',
            clip: 'rect(0 0 0 0)',
            whiteSpace: 'nowrap',
            border: 0,
          },
        }, t('phoneBadgeUnseen')));
    }

    /**
     * 拨号盘“删除末位”图标：统一用 SVG 描边，避免系统字体把 ⌫ 渲染成
     * 粗细、大小和基线都不一致的字符；路径与设置图标的 1.8 描边保持一致。
     * @returns {object} React 元素。
     */
    function PhoneBackspaceIcon() {
      return h('svg', {
        width: 20,
        height: 20,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        h('path', { d: 'M9.5 5.5H19a2.5 2.5 0 0 1 2.5 2.5v8a2.5 2.5 0 0 1-2.5 2.5H9.5L3 12l6.5-6.5Z' }),
        h('path', { d: 'm13 9.5 5 5' }),
        h('path', { d: 'm18 9.5-5 5' }));
    }

    // ── 浏览器实时音频桥 ─────────────────────────────────────────
    // 浏览器采集麦克风 → 降采样为 8 kHz s16le PCM → HTTP POST → Host 编码 PCMU
    // 发到 RTP；Host 解码的 RTP PCM 经 HTTP 长轮询返回，浏览器用 Web Audio 播放。
    // 只在用户点击“拨打/接听”后创建，通话结束或组件卸载时 stop() 释放麦克风。
    function bytesToBase64(bytes) {
      let binary = '';
      const chunk = 0x8000;
      for (let index = 0; index < bytes.length; index += chunk) {
        binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
      }
      return btoa(binary);
    }

    function base64ToInt16(base64) {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
      }
      return new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
    }

    async function createSoftphoneAudio(callId, handlers = {}) {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        throw new Error('浏览器不支持麦克风采集。');
      }
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        throw new Error('浏览器不支持 Web Audio。');
      }
      const audioContext = new AudioCtx();
      let stream = null;
      let source = null;
      let processor = null;
      let sink = null;
      let stopped = false;
      let muted = false;
      let failed = false;
      let sending = false;
      let receiveController = null;
      const pendingSamples = [];
      const sendQueue = [];
      const playbackQueue = [];
      const ratio = audioContext.sampleRate / 8000;
      let scheduledUntil = 0;
      let playbackStarted = false;
      let prebufferTimer = null;
      const sendUrl = new URL('api/sip-notify/audio/send', document.baseURI).href;
      const receiveUrl = new URL(
        `api/sip-notify/audio/recv?callId=${encodeURIComponent(callId)}`,
        document.baseURI,
      ).href;

      const cleanup = () => {
        if (stopped) {
          return;
        }
        stopped = true;
        if (prebufferTimer) {
          clearTimeout(prebufferTimer);
          prebufferTimer = null;
        }
        try {
          receiveController?.abort();
        } catch {
          // 取流请求可能已经结束。
        }
        try {
          if (processor) {
            processor.onaudioprocess = null;
          }
          source?.disconnect();
          processor?.disconnect();
          sink?.disconnect();
        } catch {
          // 节点可能已随音频上下文关闭。
        }
        try {
          stream?.getTracks().forEach((track) => track.stop());
        } catch {
          // 忽略释放麦克风时的异常。
        }
        try {
          void audioContext.close();
        } catch {
          // 忽略关闭音频上下文时的异常。
        }
      };

      const schedulePlayback = () => {
        if (stopped || playbackQueue.length === 0) {
          return;
        }
        const now = audioContext.currentTime;
        if (scheduledUntil < now) {
          // 欠载后先留 40 ms 重新建立缓冲，避免紧贴当前时间播放造成爆音/毛刺。
          scheduledUntil = now + 0.04;
        }
        while (playbackQueue.length > 0) {
          const float = playbackQueue.shift();
          const buffer = audioContext.createBuffer(1, float.length, 8000);
          buffer.copyToChannel(float, 0);
          const player = audioContext.createBufferSource();
          player.buffer = buffer;
          player.connect(audioContext.destination);
          player.start(scheduledUntil);
          scheduledUntil += buffer.duration;
        }
      };

      const enqueuePlayback = (base64) => {
        const samples = base64ToInt16(base64);
        if (samples.length === 0) {
          return;
        }
        const float = new Float32Array(samples.length);
        for (let index = 0; index < samples.length; index += 1) {
          float[index] = samples[index] / 32768;
        }
        playbackQueue.push(float);
        if (playbackStarted) {
          schedulePlayback();
          return;
        }
        // 先攒约 80 ms 再开播，吸收 HTTP 长轮询与主线程调度的抖动。
        if (playbackQueue.length >= 4) {
          playbackStarted = true;
          schedulePlayback();
        } else if (!prebufferTimer) {
          prebufferTimer = setTimeout(() => {
            prebufferTimer = null;
            if (!stopped && !playbackStarted && playbackQueue.length > 0) {
              playbackStarted = true;
              schedulePlayback();
            }
          }, 80);
        }
      };

      const flushSend = async () => {
        if (sending || stopped || failed) {
          return;
        }
        sending = true;
        try {
          while (!stopped && !failed && sendQueue.length > 0) {
            const pcm = sendQueue.shift();
            let response;
            try {
              response = await fetch(sendUrl, {
                method: 'POST',
                credentials: 'same-origin',
                cache: 'no-store',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ callId, pcm }),
              });
            } catch (error) {
              throw new Error(`音频上传失败：${String(error?.message || error)}`);
            }
            if (!response.ok) {
              let message = `HTTP ${response.status}`;
              try {
                const body = await response.json();
                if (body?.error) {
                  message = String(body.error);
                }
              } catch {
                // 非 JSON 错误响应保留 HTTP 状态码。
              }
              throw new Error(message);
            }
          }
        } catch (error) {
          failed = true;
          const message = String(error?.message || error);
          // 对方强制挂断后浏览器可能还会发出最后一帧，按正常结束处理，不弹错误。
          if (!/通话不存在或已结束/.test(message)) {
            handlers.onError?.(error);
          }
        } finally {
          sending = false;
          if (!stopped && !failed && sendQueue.length > 0) {
            void flushSend();
          }
        }
      };

      const receiveLoop = async () => {
        while (!stopped) {
          const controller = new AbortController();
          receiveController = controller;
          try {
            const response = await fetch(receiveUrl, {
              method: 'GET',
              credentials: 'same-origin',
              cache: 'no-store',
              signal: controller.signal,
            });
            if (!response.ok) {
              let message = `HTTP ${response.status}`;
              try {
                const body = await response.json();
                if (body?.error) {
                  message = String(body.error);
                }
              } catch {
                // 非 JSON 错误响应保留 HTTP 状态码。
              }
              throw new Error(message);
            }
            const message = await response.json();
            if (stopped) {
              return;
            }
            if (message?.ended) {
              // 对端已挂断：立即释放麦克风和播放资源，等待状态轮询清理通话条。
              cleanup();
              return;
            }
            const chunks = Array.isArray(message?.chunks)
              ? message.chunks
              : (typeof message?.pcm === 'string' && message.pcm ? [message.pcm] : []);
            for (const chunk of chunks) {
              if (typeof chunk === 'string' && chunk) {
                enqueuePlayback(chunk);
              }
            }
          } catch (error) {
            if (stopped || error?.name === 'AbortError') {
              return;
            }
            if (/通话不存在或已结束/.test(String(error?.message || error))) {
              cleanup();
              return;
            }
            handlers.onError?.(error);
            return;
          }
        }
      };

      try {
        await audioContext.resume?.();
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        source = audioContext.createMediaStreamSource(stream);
        processor = audioContext.createScriptProcessor(1024, 1, 1);
        sink = audioContext.createGain();
        sink.gain.value = 0;
        source.connect(processor);
        processor.connect(sink);
        sink.connect(audioContext.destination);
        let accumulator = 0;
        let count = 0;
        processor.onaudioprocess = (event) => {
          if (stopped || muted) {
            return;
          }
          const input = event.inputBuffer.getChannelData(0);
          for (let index = 0; index < input.length; index += 1) {
            accumulator += input[index];
            count += 1;
            if (count >= ratio) {
              const sample = accumulator / count;
              accumulator = 0;
              count = 0;
              const clamped = Math.max(-1, Math.min(1, sample));
              pendingSamples.push(clamped < 0 ? clamped * 32768 : clamped * 32767);
            }
          }
          // 每 160 样本（20 ms）发送一帧，保持与 RTP 20 ms 节拍一致，避免成对突发帧。
          while (pendingSamples.length >= 160) {
            const chunk = pendingSamples.splice(0, 160);
            const pcm = new Int16Array(chunk);
            sendQueue.push(bytesToBase64(new Uint8Array(pcm.buffer)));
            if (sendQueue.length > 150) {
              sendQueue.shift();
            }
          }
          if (sendQueue.length > 0) {
            void flushSend();
          }
        };
        void receiveLoop();
        return {
          callId,
          stop: cleanup,
          setMuted: (value) => {
            muted = value === true;
          },
        };
      } catch (error) {
        cleanup();
        throw error;
      }
    }

    const PHONE_KEYS = [
      ['1', ''], ['2', 'ABC'], ['3', 'DEF'],
      ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'],
      ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'],
      ['*', ''], ['0', '+'], ['#', ''],
    ];

    // 标准 DTMF 双音频率（低音组 + 高音组）。点击拨号键时用 Web Audio
    // 直接合成约 160 ms 的短音，作为本机按键反馈；不依赖麦克风权限，也不写入日志。
    const DIAL_TONE_FREQUENCIES = {
      '1': [697, 1209],
      '2': [697, 1336],
      '3': [697, 1477],
      '4': [770, 1209],
      '5': [770, 1336],
      '6': [770, 1477],
      '7': [852, 1209],
      '8': [852, 1336],
      '9': [852, 1477],
      '*': [941, 1209],
      '0': [941, 1336],
      '#': [941, 1477],
    };
    let dialToneContext = null;

    function playDialTone(key) {
      const frequencies = DIAL_TONE_FREQUENCIES[key];
      if (!frequencies || typeof window === 'undefined') {
        return;
      }
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        return;
      }
      try {
        if (!dialToneContext || dialToneContext.state === 'closed') {
          dialToneContext = new AudioCtx();
        }
        const context = dialToneContext;
        if (context.state === 'suspended') {
          const resumed = context.resume?.();
          if (resumed && typeof resumed.catch === 'function') {
            resumed.catch(() => {});
          }
        }
        const now = context.currentTime;
        const gain = context.createGain();
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.linearRampToValueAtTime(0.08, now + 0.008);
        gain.gain.setValueAtTime(0.08, now + 0.11);
        gain.gain.linearRampToValueAtTime(0.0001, now + 0.16);
        gain.connect(context.destination);
        let ended = 0;
        for (const frequency of frequencies) {
          const oscillator = context.createOscillator();
          oscillator.type = 'sine';
          oscillator.frequency.setValueAtTime(frequency, now);
          oscillator.connect(gain);
          oscillator.start(now);
          oscillator.stop(now + 0.17);
          oscillator.onended = () => {
            ended += 1;
            if (ended === frequencies.length) {
              try {
                gain.disconnect();
              } catch {
                // 音频上下文可能已关闭。
              }
            }
          };
        }
      } catch {
        // 浏览器不支持或拒绝创建 AudioContext 时静默跳过，不影响拨号。
      }
    }

    /**
     * 左侧入口打开的 SIP 软电话面板：拨号盘、来电接听、实时/AI 通话、
     * 通话记录与 SIP MESSAGE 短信。状态每秒从 Host 轮询，实时音频走 HTTP 上行/长轮询。
     * @param {{ t?: (key: string) => string }} props 插槽注入的翻译函数。
     * @returns {object} React 元素。
     */
    function CallLogPanel(props) {
      const t = typeof props.t === 'function'
        ? props.t
        : (key) => zh[key] || key;
      const [data, setData] = useState(null);
      const [error, setError] = useState('');
      const [toasts, setToasts] = useState([]);
      // 若用户从全局短信通知进入，挂载前桥里已有待选会话：首屏直接落在“短信”
      // 标签，避免先闪一下拨号盘再跳转。
      const [tab, setTab] = useState(() => (smsPanelBridge.peek() ? 'messages' : 'dial'));
      // 设置视图直接内嵌在软电话面板里：点击齿轮立即切换，不再依赖插件页导航。
      const [settingsOpen, setSettingsOpen] = useState(false);
      const [dialNumber, setDialNumber] = useState('');
      const [dialMode, setDialMode] = useState('softphone');
      const [dialMessage, setDialMessage] = useState('');
      const [smsTo, setSmsTo] = useState(() => smsPanelBridge.peek()?.peer || '');
      const [smsText, setSmsText] = useState('');
      const [busyAction, setBusyAction] = useState('');
      const [muted, setMuted] = useState(false);
      const [, setSmsReadVersion] = useState(0);
      const [visibilityTick, setVisibilityTick] = useState(0);
      const audioRef = useRef(null);
      const bubblesRef = useRef(null);
      const requestSeq = useRef(0);
      const toastSeq = useRef(0);
      const toastTimers = useRef(new Set());
      const lastLoadErrorRef = useRef('');

      const stopAudio = () => {
        if (audioRef.current) {
          try {
            audioRef.current.stop();
          } catch {
            // 已经关闭的音频会话忽略。
          }
          audioRef.current = null;
        }
        setMuted(false);
      };

      const dismissToast = (id) => {
        setToasts((list) => list.filter((item) => item.id !== id));
      };

      const pushToast = (text, kind = 'info') => {
        const id = toastSeq.current + 1;
        toastSeq.current = id;
        setToasts((list) => [...list.slice(-3), { id, text: String(text), kind }]);
        const timer = setTimeout(() => {
          toastTimers.current.delete(timer);
          setToasts((list) => list.filter((item) => item.id !== id));
        }, kind === 'error' ? 7000 : 5000);
        toastTimers.current.add(timer);
      };

      const load = async () => {
        const seq = requestSeq.current + 1;
        requestSeq.current = seq;
        try {
          if (typeof fetch !== 'function' || typeof document === 'undefined') {
            throw new Error(t('phoneUnavailable'));
          }
          const response = await fetch(new URL('api/sip-notify/state', document.baseURI).href, {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
          });
          if (!response.ok) {
            let message = `HTTP ${response.status}`;
            try {
              const body = await response.json();
              if (body?.error) {
                message = String(body.error);
              }
            } catch {
              // 非 JSON 错误响应保留 HTTP 状态码。
            }
            throw new Error(message);
          }
          const next = await response.json();
          if (seq !== requestSeq.current) {
            return;
          }
          if (!next || typeof next !== 'object' || !Array.isArray(next.live)) {
            throw new Error(t('callLogInvalid'));
          }
          // 首次拿到快照时建立已读基线；之后到达的新入站短信才算未读。
          smsReadStore.ensureBaseline(Array.isArray(next.messages) ? next.messages : []);
          sidebarBadgeStore.setPhoneState(next);
          setData(next);
          setError('');
          lastLoadErrorRef.current = '';
        } catch (err) {
          if (seq !== requestSeq.current) {
            return;
          }
          const message = String(err?.message || err);
          setError(message);
          if (message !== lastLoadErrorRef.current) {
            lastLoadErrorRef.current = message;
            pushToast(`${t('callLogError')}${message}`, 'error');
          }
        }
      };

      const postAction = async (body) => {
        setBusyAction(body.action);
        try {
          const response = await fetch(new URL('api/sip-notify/action', document.baseURI).href, {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          let payload = null;
          try {
            payload = await response.json();
          } catch {
            // 非 JSON 响应使用 HTTP 状态码。
          }
          if (!response.ok || payload?.ok === false) {
            throw new Error(payload?.error || `HTTP ${response.status}`);
          }
          await load();
          return payload;
        } catch (err) {
          pushToast(`${t('phoneActionError')}${String(err?.message || err)}`, 'error');
          throw err;
        } finally {
          setBusyAction('');
        }
      };

      const startAudio = async (callId) => {
        stopAudio();
        try {
          const session = await createSoftphoneAudio(callId, {
            onError: (err) => pushToast(`${t('phoneAudioError')}${String(err?.message || err)}`, 'error'),
          });
          audioRef.current = session;
          setMuted(false);
        } catch (err) {
          pushToast(`${t('phoneMicError')}${String(err?.message || err)}`, 'error');
        }
      };

      useEffect(() => {
        void load();
        const timer = setInterval(() => {
          void load();
        }, 1000);
        return () => {
          clearInterval(timer);
          requestSeq.current += 1;
          for (const toastTimer of toastTimers.current) {
            clearTimeout(toastTimer);
          }
          toastTimers.current.clear();
          stopAudio();
        };
      }, []);

      // 订阅通知点击：面板已挂载时立即切到“短信”并选中对端；挂载前写入的
      // 待选会话已由上面的初始状态消费，这里只清掉桥里残留的待选标记。
      useEffect(() => {
        const applyPendingSmsThread = () => {
          const pending = smsPanelBridge.consume();
          if (!pending) {
            return;
          }
          setSettingsOpen(false);
          setTab('messages');
          setSmsTo(pending.peer);
        };
        if (smsPanelBridge.peek()) {
          applyPendingSmsThread();
        }
        return smsPanelBridge.subscribe(applyPendingSmsThread);
      }, []);

      // 已读集合变化时让面板重渲染：角标、未读行样式与气泡高亮一起更新。
      useEffect(() => smsReadStore.subscribe(() => {
        setSmsReadVersion((value) => value + 1);
      }), []);

      // 页面从后台回到前台时重新开始“停留后标已读”的计时。
      useEffect(() => {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
          return undefined;
        }
        const handleVisibility = () => {
          if (document.visibilityState !== 'hidden') {
            setVisibilityTick((value) => value + 1);
          }
        };
        document.addEventListener('visibilitychange', handleVisibility);
        return () => document.removeEventListener('visibilitychange', handleVisibility);
      }, []);

      const liveCalls = Array.isArray(data?.live) ? data.live : [];
      const activeCall = liveCalls.find((call) => call.state === 'active' || call.state === 'answering') || null;
      const incoming = Array.isArray(data?.incoming) ? data.incoming[0] : null;
      // 面板状态点必须反映真实 SIP 状态：只有栈已启动且（需要注册时）注册仍在
      // 有效期内才算“就绪”；未配置、未连接与注册中分别提示，避免固定显示就绪。
      const registration = data?.registration || null;
      let phoneStatusLabel = t('phoneOnline');
      let phoneStatusClass = 'sip-phone-status-dot';
      if (data && registration) {
        if (registration.configured === false) {
          phoneStatusLabel = t('phoneUnconfigured');
          phoneStatusClass += ' offline';
        } else if (!registration.stackActive) {
          phoneStatusLabel = t('phoneOffline');
          phoneStatusClass += ' offline';
        } else if (registration.registerRequired !== false && !registration.registered) {
          phoneStatusLabel = t('phoneRegistering');
          phoneStatusClass += ' pending';
        }
      }

      useEffect(() => {
        if (audioRef.current && (!activeCall || activeCall.callId !== audioRef.current.callId)) {
          stopAudio();
        }
      }, [activeCall?.callId]);

      const contacts = Array.isArray(data?.contacts) ? data.contacts : [];
      const contactByAlias = new Map(contacts.map((contact) => [contact.alias, contact.number]));
      const peerAlias = (peer) => contacts.find((contact) => contact.number === peer)?.alias || '';
      const displayPeer = (peer) => (peerAlias(peer) ? `${peerAlias(peer)} · ${peer}` : peer || '—');

      const messages = Array.isArray(data?.messages) ? data.messages : [];
      const threadMap = new Map();
      for (const message of messages) {
        if (!message?.peer) {
          continue;
        }
        if (!threadMap.has(message.peer)) {
          threadMap.set(message.peer, []);
        }
        threadMap.get(message.peer).push(message);
      }
      const threads = [...threadMap.entries()].map(([peer, items]) => {
        const sorted = items.slice().sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
        return { peer, items: sorted, last: sorted[sorted.length - 1] };
      }).sort((a, b) => String(b.last?.timestamp || '').localeCompare(String(a.last?.timestamp || '')));
      const activeThread = threads.find((thread) => thread.peer === smsTo.trim()) || null;
      const unreadCount = (items) => (Array.isArray(items) ? items : [])
        .filter((message) => smsReadStore.isUnread(message)).length;
      const unreadByPeer = new Map();
      let totalUnread = 0;
      for (const thread of threads) {
        const count = unreadCount(thread.items);
        unreadByPeer.set(thread.peer, count);
        totalUnread += count;
      }
      const unreadBadge = (count, className) => (count > 0
        ? h('span', {
          className,
          title: `${count} ${t('phoneSmsUnread')}`,
          'aria-label': `${count} ${t('phoneSmsUnread')}`,
        }, count > 99 ? '99+' : String(count))
        : null);
      const activeThreadUnreadKey = activeThread
        ? activeThread.items.filter((message) => smsReadStore.isUnread(message))
          .map(smsMessageKey).join('|')
        : '';
      const activeThreadLastKey = activeThread && activeThread.items.length > 0
        ? smsMessageKey(activeThread.items[activeThread.items.length - 1])
        : '';

      // 打开会话或收到新消息时把气泡列表滚到最新一条；旧内容保持在上方可回看。
      useEffect(() => {
        const node = bubblesRef.current;
        if (!node || tab !== 'messages' || !activeThread) {
          return;
        }
        const top = node.scrollHeight;
        if (typeof node.scrollTo === 'function') {
          node.scrollTo({ top });
        } else {
          node.scrollTop = top;
        }
      }, [tab, activeThread?.peer, activeThreadLastKey]);

      // 会话处于当前“短信”标签且页面可见时，停留 SMS_READ_DELAY_MS 后把这些
      // 未读入站消息标为已读；切走标签/会话或页面隐藏都会取消计时。
      useEffect(() => {
        if (tab !== 'messages' || !activeThread || !activeThreadUnreadKey) {
          return undefined;
        }
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          return undefined;
        }
        const items = activeThread.items;
        const timer = setTimeout(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            return;
          }
          smsReadStore.markRead(items);
        }, SMS_READ_DELAY_MS);
        return () => clearTimeout(timer);
      }, [tab, activeThread?.peer, activeThreadUnreadKey, visibilityTick]);

      const handleDial = async () => {
        if (busyAction || activeCall) {
          return;
        }
        const number = dialNumber.trim();
        if (!number) {
          pushToast(t('phoneDialInvalid'), 'error');
          return;
        }
        if (dialMode === 'ai' && !dialMessage.trim()) {
          pushToast(t('phoneAiMessageRequired'), 'error');
          return;
        }
        try {
          const result = await postAction({
            action: 'dial',
            number,
            mode: dialMode,
            message: dialMode === 'ai' ? dialMessage : undefined,
          });
          if (dialMode === 'ai') {
            setDialMessage('');
            pushToast(result?.transcript ? `${t('phoneReply')}：${result.transcript}` : t('phoneAiDone'), 'success');
          } else if (result?.call?.callId) {
            await startAudio(result.call.callId);
          }
        } catch {
          // postAction 已显示错误提示。
        }
      };

      const handleAnswer = async (call, mode) => {
        try {
          const result = await postAction({ action: 'answer', callId: call.callId, mode });
          if (mode === 'softphone' && result?.call?.callId) {
            await startAudio(result.call.callId);
          }
        } catch {
          // postAction 已显示错误提示。
        }
      };

      const handleDecline = async (call) => {
        try {
          await postAction({ action: 'decline', callId: call.callId });
        } catch {
          // postAction 已显示错误提示。
        }
      };

      const handleHangup = async (call) => {
        try {
          await postAction({ action: 'hangup', callId: call.callId });
          // 只有 Host 确认挂断后才停止本地音频；失败时保留通话条与声音，
          // 让用户能看到错误并重试，而不是出现“界面没了但线路还在”的假挂断。
          stopAudio();
        } catch {
          // postAction 已显示错误提示。
        }
      };

      const handleSendSms = async () => {
        const to = smsTo.trim();
        const text = smsText.trim();
        if (!to || !text) {
          pushToast(t('phoneSmsRequired'), 'error');
          return;
        }
        try {
          await postAction({ action: 'sms', to, text });
          setSmsText('');
        } catch {
          // postAction 已显示错误提示。
        }
      };

      const renderDial = () => h('div', { className: 'sip-phone-grid' },
        h('section', { className: 'sip-phone-card' },
          h('h4', null, t('phoneDialTab')),
          h('div', { className: 'sip-phone-number' },
            h('input', {
              value: dialNumber,
              placeholder: t('phoneDialPlaceholder'),
              'aria-label': t('phoneDialPlaceholder'),
              disabled: Boolean(busyAction) || Boolean(activeCall),
              onChange: (event) => setDialNumber(event.target.value.replace(/[^0-9A-Za-z_.+*#-]/g, '').slice(0, 64)),
            }),
            h('button', {
              type: 'button',
              className: 'sip-phone-backspace',
              title: t('phoneBackspace'),
              'aria-label': t('phoneBackspace'),
              disabled: Boolean(busyAction) || !dialNumber,
              onClick: () => setDialNumber((value) => value.slice(0, -1)),
            }, h(PhoneBackspaceIcon))),
          h('div', { className: 'sip-phone-keypad' },
            PHONE_KEYS.map(([key, letters]) => h('button', {
              key,
              type: 'button',
              className: 'sip-phone-key',
              disabled: Boolean(busyAction) || Boolean(activeCall),
              onClick: () => {
                playDialTone(key);
                setDialNumber((value) => (value.length < 64 ? value + key : value));
              },
            },
              h('strong', null, key),
              letters ? h('span', null, letters) : null))),
          h('div', { className: 'sip-phone-dial-actions' },
            h('button', {
              type: 'button',
              className: 'sip-phone-call-btn',
              disabled: Boolean(busyAction) || Boolean(activeCall),
              onClick: () => { void handleDial(); },
            }, busyAction === 'dial' ? t('phoneCalling') : t('phoneCall')))),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
          h('section', { className: 'sip-phone-card' },
            h('h4', null, `${t('phoneSoftMode')} / ${t('phoneAiMode')}`),
            h('div', { className: 'sip-phone-segment' },
              h('button', {
                type: 'button',
                className: dialMode === 'softphone' ? 'active' : '',
                onClick: () => setDialMode('softphone'),
              }, t('phoneSoftMode')),
              h('button', {
                type: 'button',
                className: dialMode === 'ai' ? 'active' : '',
                onClick: () => setDialMode('ai'),
              }, t('phoneAiMode'))),
            h('p', { className: 'sip-hint', style: { margin: '0 0 10px' } },
              dialMode === 'ai' ? t('phoneAiHint') : t('phoneSoftHint')),
            dialMode === 'ai'
              ? h('textarea', {
                className: 'sip-phone-textarea',
                value: dialMessage,
                placeholder: t('phoneAiMessagePlaceholder'),
                disabled: Boolean(busyAction),
                onChange: (event) => setDialMessage(event.target.value),
              })
              : null),
          h('section', { className: 'sip-phone-card' },
            h('h4', null, t('phoneContacts')),
            contacts.length > 0
              ? h('div', { className: 'sip-phone-contacts' },
                contacts.map((contact) => h('button', {
                  key: contact.alias,
                  type: 'button',
                  className: 'sip-phone-chip',
                  title: contact.number,
                  onClick: () => setDialNumber(contact.number),
                },
                  `${contact.alias} · ${contact.number}`,
                  unreadBadge(unreadByPeer.get(contact.number) || 0, 'sip-phone-contact-badge'))))
              : h('p', { className: 'sip-hint' }, t('phoneNoContacts')))));

      const renderIncoming = (call) => h('div', { className: 'sip-phone-ringing', role: 'alert' },
        h('div', null,
          h('div', { className: 'sip-phone-eyebrow' }, t('phoneIncoming')),
          h('h4', null, call.peerAlias || call.peer),
          h('p', { className: 'sip-hint', style: { margin: 0 } }, `${t('phoneIncomingFrom')} ${call.peer}`)),
        h('div', { className: 'sip-phone-ringing-actions' },
          h('button', {
            type: 'button',
            className: 'sip-phone-call-btn',
            style: { flex: '0 0 auto' },
            disabled: Boolean(busyAction),
            onClick: () => { void handleAnswer(call, 'softphone'); },
          }, t('phoneAnswer')),
          h('button', {
            type: 'button',
            className: 'sip-phone-secondary-btn',
            disabled: Boolean(busyAction),
            onClick: () => { void handleAnswer(call, 'ai'); },
          }, t('phoneAiAnswer')),
          h('button', {
            type: 'button',
            className: 'sip-phone-secondary-btn',
            disabled: Boolean(busyAction),
            onClick: () => { void handleDecline(call); },
          }, t('phoneDecline'))));

      const renderActive = (call) => h('div', { className: 'sip-phone-active' },
        h('div', { className: 'sip-phone-active-main' },
          h('span', { className: 'sip-phone-live-dot' }),
          h('div', null,
            h('strong', null, call.peerAlias || call.peer),
            h('div', { className: 'sip-hint', style: { margin: 0 } },
              call.ai
                ? t('phoneAiActive')
                : `${t('phoneActive')}${call.direction === 'inbound' ? ` · ${t('callLogKindInbound')}` : ''}`))),
        h('div', { className: 'sip-phone-ringing-actions' },
          !call.ai
            ? h('button', {
              type: 'button',
              className: 'sip-phone-secondary-btn',
              onClick: () => {
                setMuted((value) => {
                  const next = !value;
                  audioRef.current?.setMuted?.(next);
                  return next;
                });
              },
            }, muted ? t('phoneUnmute') : t('phoneMuted'))
            : null,
          h('button', {
            type: 'button',
            className: 'sip-phone-call-btn danger',
            style: { flex: '0 0 auto' },
            disabled: Boolean(busyAction),
            onClick: () => { void handleHangup(call); },
          }, t('phoneHangup'))));

      const renderCalls = () => {
        const calls = Array.isArray(data?.calls) ? data.calls : [];
        if (calls.length === 0) {
          return h('p', { className: 'sip-message sip-empty' }, t('callLogEmpty'));
        }
        return h('div', { className: 'sip-phone-call-list' },
          calls.map((record, index) => {
            const outcome = typeof record.outcome === 'string' && record.outcome
              ? record.outcome
              : (record.ok === false ? 'failed' : 'completed');
            const badgeClass = outcome === 'completed'
              ? 'sip-call-log-ok'
              : (outcome === 'missed' ? 'sip-call-log-missed' : 'sip-call-log-fail');
            const alias = record.recipient || '—';
            const number = contactByAlias.get(alias);
            return h('article', {
              key: record.callId || `${record.endedAt || record.startedAt || 'record'}-${index}`,
              className: 'sip-phone-call-row',
            },
              h('div', { className: 'sip-phone-call-head' },
                h('span', {
                  className: `sip-call-log-badge ${badgeClass}`,
                }, callLogOutcomeLabel(t, record)),
                h('strong', null, alias),
                h('span', { className: 'sip-call-log-kind' }, callLogKindLabel(t, record.kind)),
                number
                  ? h('button', {
                    type: 'button',
                    className: 'sip-phone-secondary-btn',
                    style: { marginLeft: 'auto' },
                    onClick: () => {
                      setDialNumber(number);
                      setTab('dial');
                    },
                  }, t('phoneCall'))
                  : null),
              h('div', { className: 'sip-call-log-meta' },
                h('span', null, formatCallTime(record.endedAt || record.startedAt)),
                h('span', null, formatCallDuration(record.durationMs)),
                record.audioCodec ? h('span', null, record.audioCodec) : null,
                Number(record.rounds) > 0
                  ? h('span', null, `${t('callLogRounds')} ${record.rounds}`)
                  : null),
              record.error
                ? h('p', { className: 'sip-call-log-error' }, record.error)
                : null,
              record.broadcastText
                ? h('p', { className: 'sip-call-log-text' },
                  h('span', { className: 'sip-call-log-label' }, `${t('phoneBroadcast')}：`),
                  record.broadcastText)
                : null,
              record.transcript
                ? h('p', { className: 'sip-call-log-text' },
                  h('span', { className: 'sip-call-log-label' }, `${t('phoneReply')}：`),
                  record.transcript)
                : null);
          }));
      };

      const renderMessages = () => h('div', { className: 'sip-phone-msg-layout' },
        h('section', { className: 'sip-phone-card' },
          h('h4', null, t('phoneMessagesTab')),
          h('button', {
            type: 'button',
            className: 'sip-phone-secondary-btn',
            style: { marginBottom: '10px', width: '100%' },
            onClick: () => {
              setSmsTo('');
              setSmsText('');
            },
          }, `+ ${t('phoneSmsNew')}`),
          threads.length > 0
            ? h('div', { className: 'sip-phone-thread-list' },
              threads.map((thread) => {
                const unread = unreadByPeer.get(thread.peer) || 0;
                return h('button', {
                  key: thread.peer,
                  type: 'button',
                  className: `sip-phone-thread${thread.peer === smsTo.trim() ? ' active' : ''}${unread > 0 ? ' unread' : ''}`,
                  onClick: () => setSmsTo(thread.peer),
                },
                  h('span', { className: 'sip-phone-thread-top' },
                    h('span', { className: 'sip-phone-thread-name' }, peerAlias(thread.peer) || thread.peer),
                    h('span', { className: 'sip-phone-thread-meta' },
                      unreadBadge(unread, 'sip-phone-unread-badge'),
                      h('span', { className: 'sip-phone-thread-time' },
                        formatCallTime(thread.last?.timestamp)))),
                  h('span', { className: 'sip-phone-thread-snippet' }, thread.last?.text || ''));
              }))
            : h('p', { className: 'sip-hint' }, t('phoneSmsEmpty'))),
        h('section', { className: 'sip-phone-card sip-phone-conversation' },
          h('h4', null, smsTo.trim() ? displayPeer(smsTo.trim()) : t('phoneSmsNew')),
          h('input', {
            className: 'sip-phone-input',
            value: smsTo,
            placeholder: t('phoneSmsToPlaceholder'),
            'aria-label': t('phoneSmsToPlaceholder'),
            onChange: (event) => setSmsTo(event.target.value.replace(/[^0-9A-Za-z_.+*-]/g, '').slice(0, 64)),
          }),
          contacts.length > 0
            ? h('div', { className: 'sip-phone-contacts' },
              contacts.map((contact) => h('button', {
                key: contact.alias,
                type: 'button',
                className: 'sip-phone-chip',
                onClick: () => setSmsTo(contact.number),
              },
                contact.alias,
                unreadBadge(unreadByPeer.get(contact.number) || 0, 'sip-phone-contact-badge'))))
            : null,
          activeThread
            ? h('div', { className: 'sip-phone-bubbles', ref: bubblesRef },
              activeThread.items.map((message) => {
                const unread = smsReadStore.isUnread(message);
                return h('div', {
                  key: message.id || `${message.timestamp}-${message.direction}`,
                  className: `sip-phone-bubble ${message.direction === 'out' ? 'out' : 'in'}${unread ? ' unread' : ''}`,
                },
                  unread
                    ? h('span', { className: 'sip-phone-bubble-unread' }, t('phoneSmsUnreadTag'))
                    : null,
                  message.text,
                  h('span', { className: 'sip-phone-bubble-time' }, formatCallTime(message.timestamp)));
              }))
            : h('p', { className: 'sip-hint' }, smsTo.trim() ? t('phoneSmsThreadEmpty') : t('phoneSmsSelect')),
          h('div', { className: 'sip-phone-composer' },
            h('div', { className: 'sip-phone-composer-row' },
              h('textarea', {
                className: 'sip-phone-textarea',
                value: smsText,
                placeholder: t('phoneSmsPlaceholder'),
                disabled: Boolean(busyAction),
                onChange: (event) => setSmsText(event.target.value),
                onKeyDown: (event) => {
                  // Enter 发送、Shift+Enter 换行；输入法组合中的 Enter 不发送。
                  if (event.key !== 'Enter' || event.shiftKey
                    || event.isComposing || event.nativeEvent?.isComposing) {
                    return;
                  }
                  event.preventDefault();
                  if (!busyAction) {
                    void handleSendSms();
                  }
                },
              }),
              h('button', {
                type: 'button',
                className: 'sip-phone-call-btn',
                style: { flex: '0 0 auto', padding: '12px 18px' },
                disabled: Boolean(busyAction),
                onClick: () => { void handleSendSms(); },
              }, busyAction === 'sms' ? t('phoneSmsSending') : t('phoneSmsSend'))))));

      const tabButton = (id, label, badge = 0) => h('button', {
        key: id,
        type: 'button',
        className: `sip-phone-tab${tab === id ? ' active' : ''}`,
        onClick: () => setTab(id),
      }, label, unreadBadge(badge, 'sip-phone-tab-badge'));

      return h('div', { className: 'sip-notify-config sip-phone' },
        h('style', null, STYLE),
        h('div', { className: 'sip-phone-hero' },
          h('div', null,
            h('div', { className: 'sip-phone-eyebrow' }, settingsOpen ? t('phoneSettings') : t('panel')),
            h('h3', { className: 'sip-phone-title' }, settingsOpen ? t('settingsHeading') : t('phoneTitle')),
            h('p', { className: 'sip-section-desc', style: { margin: 0 } }, settingsOpen ? t('settingsSubtitle') : t('phoneSubtitle'))),
          h('div', { className: 'sip-phone-hero-actions' },
            settingsOpen
              ? h('button', {
                type: 'button',
                className: 'sip-phone-secondary-btn sip-settings-back-btn',
                onClick: () => setSettingsOpen(false),
              }, `← ${t('settingsBackToPhone')}`)
              : h(React.Fragment, null,
                h('span', { className: phoneStatusClass }, phoneStatusLabel),
                h('button', {
                  type: 'button',
                  className: 'sip-phone-secondary-btn',
                  onClick: () => { void load(); },
                }, t('callLogRefresh')),
                h('button', {
                  type: 'button',
                  className: 'sip-phone-icon-btn',
                  title: t('phoneSettings'),
                  'aria-label': t('phoneSettings'),
                  // 齿轮直接切到面板内的设置视图，不再依赖插件页导航是否可用。
                  onClick: () => setSettingsOpen(true),
                }, h('svg', {
                  width: 18,
                  height: 18,
                  viewBox: '0 0 24 24',
                  fill: 'none',
                  stroke: 'currentColor',
                  strokeWidth: 1.8,
                  strokeLinecap: 'round',
                  strokeLinejoin: 'round',
                  'aria-hidden': 'true',
                },
                  h('circle', { cx: 12, cy: 12, r: 3 }),
                  h('path', {
                    d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
                  })))))),
        settingsOpen
          ? null
          : h('div', { className: 'sip-phone-tabs' },
            tabButton('dial', t('phoneDialTab')),
            tabButton('calls', t('phoneCallsTab')),
            tabButton('messages', t('phoneMessagesTab'), totalUnread)),
        incoming ? renderIncoming(incoming) : null,
        activeCall ? renderActive(activeCall) : null,
        settingsOpen
          ? h(SipNotifyConfigHost, {
            t,
            bridge: props.configFormsBridge,
            onOpenPluginPage: props.openSettings,
          })
          : tab === 'dial' ? renderDial() : tab === 'calls' ? renderCalls() : renderMessages(),
        !settingsOpen && !data && !error ? h('p', { className: 'sip-hint' }, t('callLogLoading')) : null,
        h('div', { className: 'sip-phone-toasts', 'aria-live': 'polite' },
          toasts.map((toast) => h('div', {
            key: toast.id,
            className: `sip-phone-toast ${toast.kind}`,
            role: toast.kind === 'error' ? 'alert' : 'status',
          },
            h('span', { className: 'sip-phone-toast-text' }, toast.text),
            h('button', {
              type: 'button',
              className: 'sip-phone-toast-close',
              'aria-label': t('phoneToastClose'),
              onClick: () => dismissToast(toast.id),
            }, '×')))));
    }

    const GLOBAL_CALL_STYLE = `
      .sip-global-layer {
        position: fixed;
        inset: 0;
        z-index: 2147483000;
        pointer-events: none;
        font-family: inherit;
      }
      .sip-global-backdrop {
        position: absolute;
        inset: 0;
        display: flex;
        align-items: flex-start;
        justify-content: center;
        padding: max(72px, calc(var(--dsh-frame-overlay-top, 20px) + 44px)) 16px 24px;
        background: rgba(0, 0, 0, 0.46);
        backdrop-filter: blur(3px);
        pointer-events: auto;
      }
      .sip-global-ring {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 10px;
        width: min(420px, 100%);
        padding: 26px 24px 22px;
        border: 1px solid var(--dsw-alias-border-l2, #3a3a3a);
        border-radius: 22px;
        background: var(--dsw-alias-bg-layer-1, #1f1f1f);
        color: var(--dsw-alias-label-primary, #f5f5f5);
        box-shadow: 0 24px 80px rgba(0, 0, 0, 0.45);
        text-align: center;
        animation: sip-global-pop 0.2s ease-out;
      }
      .sip-global-ring-icon {
        position: relative;
        display: grid;
        place-items: center;
        width: 64px;
        height: 64px;
        margin-bottom: 4px;
        border-radius: 50%;
        background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4f8cff) 16%, transparent);
        color: var(--dsw-alias-brand-primary, #4f8cff);
      }
      .sip-global-ring-icon::after {
        content: '';
        position: absolute;
        inset: -8px;
        border: 2px solid var(--dsw-alias-brand-primary, #4f8cff);
        border-radius: 50%;
        opacity: 0.4;
        animation: sip-global-pulse 1.4s ease-out infinite;
      }
      .sip-global-eyebrow {
        color: var(--dsw-alias-brand-primary, #4f8cff);
        font-size: 12px;
        font-weight: 700;
        letter-spacing: 0.12em;
      }
      .sip-global-caller {
        margin: 0;
        max-width: 100%;
        overflow-wrap: anywhere;
        font-size: 24px;
        line-height: 1.25;
      }
      .sip-global-sub {
        margin: 0;
        color: var(--dsw-alias-label-secondary, #a3a3a3);
        font-size: 13px;
        line-height: 1.5;
        overflow-wrap: anywhere;
      }
      .sip-global-actions {
        display: flex;
        flex-wrap: wrap;
        justify-content: center;
        gap: 10px;
        width: 100%;
        margin-top: 12px;
      }
      .sip-global-btn {
        appearance: none;
        padding: 11px 18px;
        border: 1px solid var(--dsw-alias-border-l2, #3a3a3a);
        border-radius: 999px;
        background: transparent;
        color: var(--dsw-alias-label-primary, #f5f5f5);
        cursor: pointer;
        font: inherit;
        font-size: 14px;
        font-weight: 600;
        white-space: nowrap;
      }
      .sip-global-btn:hover:not(:disabled) {
        border-color: var(--dsw-alias-label-secondary, #a3a3a3);
      }
      .sip-global-btn:disabled {
        opacity: 0.55;
        cursor: default;
      }
      .sip-global-btn.primary {
        border-color: transparent;
        background: var(--dsw-alias-state-success-primary, #16a34a);
        color: #ffffff;
      }
      .sip-global-btn.danger {
        border-color: var(--dsw-alias-state-error-primary, #ef4444);
        color: var(--dsw-alias-state-error-primary, #ef4444);
      }
      .sip-global-btn.small {
        padding: 7px 12px;
        font-size: 12px;
      }
      .sip-global-error {
        margin: 2px 0 0;
        color: var(--dsw-alias-state-error-primary, #ef4444);
        font-size: 12px;
        line-height: 1.4;
        overflow-wrap: anywhere;
      }
      .sip-global-active {
        position: fixed;
        left: 50%;
        bottom: 24px;
        z-index: 2147483001;
        display: flex;
        align-items: center;
        gap: 12px;
        max-width: calc(100vw - 24px);
        padding: 10px 14px;
        border: 1px solid var(--dsw-alias-border-l2, #3a3a3a);
        border-radius: 999px;
        background: var(--dsw-alias-bg-layer-1, #1f1f1f);
        color: var(--dsw-alias-label-primary, #f5f5f5);
        box-shadow: 0 12px 36px rgba(0, 0, 0, 0.28);
        transform: translateX(-50%);
        pointer-events: auto;
      }
      .sip-global-active-dot {
        flex-shrink: 0;
        width: 9px;
        height: 9px;
        border-radius: 50%;
        background: var(--dsw-alias-state-success-primary, #16a34a);
        box-shadow: 0 0 0 4px color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 18%, transparent);
      }
      .sip-global-active-text {
        display: flex;
        flex-direction: column;
        min-width: 0;
        line-height: 1.25;
      }
      .sip-global-active-text strong {
        max-width: 180px;
        overflow: hidden;
        font-size: 13px;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sip-global-active-text span {
        color: var(--dsw-alias-label-secondary, #a3a3a3);
        font-size: 11px;
      }
      .sip-global-error-toast {
        position: fixed;
        left: 50%;
        bottom: 86px;
        z-index: 2147483002;
        max-width: min(420px, calc(100vw - 32px));
        padding: 9px 14px;
        border: 1px solid var(--dsw-alias-border-l2, #3a3a3a);
        border-left: 3px solid var(--dsw-alias-state-error-primary, #ef4444);
        border-radius: 12px;
        background: var(--dsw-alias-bg-layer-1, #1f1f1f);
        color: var(--dsw-alias-label-primary, #f5f5f5);
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.28);
        font-size: 12px;
        line-height: 1.4;
        overflow-wrap: anywhere;
        transform: translateX(-50%);
        pointer-events: auto;
      }
      .sip-global-topstack {
        position: fixed;
        top: 16px;
        right: 16px;
        z-index: 2147483003;
        display: flex;
        flex-direction: column;
        gap: 8px;
        width: min(340px, calc(100vw - 32px));
        pointer-events: none;
      }
      .sip-global-sms-notices {
        display: flex;
        flex-direction: column;
        gap: 8px;
        pointer-events: auto;
      }
      .sip-global-sms-notice {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        padding: 10px 10px 10px 12px;
        border: 1px solid var(--dsw-alias-border-l2, #3a3a3a);
        border-left: 3px solid var(--dsw-alias-brand-primary, #4f8cff);
        border-radius: 12px;
        background: var(--dsw-alias-bg-layer-1, #1f1f1f);
        color: var(--dsw-alias-label-primary, #f5f5f5);
        box-shadow: 0 12px 36px rgba(0, 0, 0, 0.32);
        animation: sip-global-pop 0.2s ease-out;
      }
      .sip-global-sms-notice-open {
        display: flex;
        flex: 1 1 auto;
        flex-direction: column;
        gap: 3px;
        min-width: 0;
        padding: 0;
        border: 0;
        background: transparent;
        color: inherit;
        cursor: pointer;
        font: inherit;
        text-align: left;
      }
      .sip-global-sms-notice-title {
        color: var(--dsw-alias-brand-primary, #4f8cff);
        font-size: 12px;
        font-weight: 700;
        letter-spacing: 0.04em;
        overflow-wrap: anywhere;
      }
      .sip-global-sms-notice-text {
        display: -webkit-box;
        overflow: hidden;
        color: var(--dsw-alias-label-secondary, #a3a3a3);
        font-size: 13px;
        line-height: 1.45;
        overflow-wrap: anywhere;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
      }
      .sip-global-sms-notice-close {
        flex: 0 0 auto;
        width: 24px;
        height: 24px;
        padding: 0;
        border: 0;
        border-radius: 999px;
        background: transparent;
        color: var(--dsw-alias-label-secondary, #a3a3a3);
        cursor: pointer;
        font-size: 16px;
        line-height: 24px;
        text-align: center;
      }
      .sip-global-sms-notice-close:hover {
        background: rgba(127, 127, 127, 0.18);
        color: var(--dsw-alias-label-primary, #f5f5f5);
      }
      .sip-global-missed {
        display: flex;
        flex-direction: column;
        gap: 8px;
        width: 100%;
        padding: 12px 14px;
        border: 1px solid var(--dsw-alias-border-l2, #3a3a3a);
        border-left: 3px solid var(--dsw-alias-state-warning-primary, #d97706);
        border-radius: 12px;
        background: var(--dsw-alias-bg-layer-1, #1f1f1f);
        color: var(--dsw-alias-label-primary, #f5f5f5);
        box-shadow: 0 12px 36px rgba(0, 0, 0, 0.32);
        pointer-events: auto;
      }
      .sip-global-missed-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }
      .sip-global-missed-title {
        color: var(--dsw-alias-state-warning-primary, #d97706);
        font-size: 12px;
        font-weight: 700;
        letter-spacing: 0.08em;
      }
      .sip-global-missed-count {
        color: var(--dsw-alias-label-secondary, #a3a3a3);
        font-size: 11px;
      }
      .sip-global-missed-item {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
      }
      .sip-global-missed-item strong {
        overflow: hidden;
        font-size: 15px;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sip-global-missed-item span {
        color: var(--dsw-alias-label-secondary, #a3a3a3);
        font-size: 12px;
        overflow-wrap: anywhere;
      }
      .sip-global-missed-actions {
        display: flex;
        justify-content: flex-end;
      }
      @keyframes sip-global-pulse {
        from {
          transform: scale(0.9);
          opacity: 0.55;
        }
        to {
          transform: scale(1.25);
          opacity: 0;
        }
      }
      @keyframes sip-global-pop {
        from {
          opacity: 0;
          transform: translateY(-10px) scale(0.98);
        }
        to {
          opacity: 1;
          transform: none;
        }
      }
      @media (max-width: 520px) {
        .sip-global-backdrop {
          padding-top: 56px;
        }
        .sip-global-ring {
          padding: 22px 16px 18px;
        }
      }
      @media (prefers-reduced-motion: reduce) {
        .sip-global-ring,
        .sip-global-sms-notice,
        .sip-global-ring-icon::after {
          animation: none;
        }
      }
    `;

    /**
     * 根作用域的全局来电层：不随当前主面板卸载。任意页面收到 SIP 来电时
     * 显示顶部接听弹窗并循环响铃；从弹窗接听后保留底部通话条以便挂断/静音。
     * @param {{ t?: (key: string) => string }} props 插槽注入的翻译函数。
     * @returns {object|null} React 元素，无来电/无弹窗通话时为 null。
     */
    function IncomingCallOverlay(props) {
      const t = typeof props.t === 'function'
        ? props.t
        : (key) => zh[key] || key;
      const [state, setState] = useState(null);
      const [busy, setBusy] = useState('');
      const [actionError, setActionError] = useState('');
      const [muted, setMuted] = useState(false);
      const [overlayCallId, setOverlayCallId] = useState('');
      const [smsNotices, setSmsNotices] = useState([]);
      const audioRef = useRef(null);
      const ringtoneRef = useRef(null);
      const stateSeqRef = useRef(0);
      const seenSmsRef = useRef(null);
      const smsNoticeSeqRef = useRef(0);
      const smsNoticeTimersRef = useRef(new Map());

      const incoming = Array.isArray(state?.incoming) ? state.incoming[0] : null;
      const active = Array.isArray(state?.live)
        ? state.live.find((call) => call.state === 'active' || call.state === 'answering') || null
        : null;
      const overlayActive = active && overlayCallId === active.callId ? active : null;
      const missed = Array.isArray(state?.missed) ? state.missed : [];
      const latestMissed = missed.length > 0 ? missed[missed.length - 1] : null;
      const showMissed = !incoming && Boolean(latestMissed);
      const contacts = Array.isArray(state?.contacts) ? state.contacts : [];
      const noticePeerLabel = (peer) => {
        const alias = contacts.find((contact) => contact.number === peer)?.alias || '';
        return alias ? `${alias} · ${peer}` : peer;
      };

      const stopAudio = () => {
        if (audioRef.current) {
          try {
            audioRef.current.stop();
          } catch {
            // 已经关闭的音频会话忽略。
          }
          audioRef.current = null;
        }
      };

      const dismissSmsNotice = (id) => {
        const timer = smsNoticeTimersRef.current.get(id);
        if (timer) {
          clearTimeout(timer);
          smsNoticeTimersRef.current.delete(id);
        }
        setSmsNotices((list) => list.filter((item) => item.id !== id));
      };

      const pushSmsNotice = (message) => {
        const peer = String(message?.peer || '').trim();
        const text = String(message?.text || '').trim();
        if (!peer || !text) {
          return;
        }
        const id = smsNoticeSeqRef.current + 1;
        smsNoticeSeqRef.current = id;
        setSmsNotices((list) => [...list.slice(-2), {
          id,
          peer,
          text: text.length > 160 ? `${text.slice(0, 160)}…` : text,
          timestamp: String(message?.timestamp || ''),
        }]);
        const timer = setTimeout(() => {
          smsNoticeTimersRef.current.delete(id);
          setSmsNotices((list) => list.filter((item) => item.id !== id));
        }, 12000);
        smsNoticeTimersRef.current.set(id, timer);
      };

      const loadState = async () => {
        const seq = stateSeqRef.current + 1;
        stateSeqRef.current = seq;
        try {
          if (typeof fetch !== 'function' || typeof document === 'undefined') {
            return;
          }
          const response = await fetch(new URL('api/sip-notify/state', document.baseURI).href, {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
          });
          if (!response.ok) {
            return;
          }
          const next = await response.json();
          if (seq !== stateSeqRef.current) {
            return;
          }
          if (next && typeof next === 'object' && Array.isArray(next.live)) {
            // 首次成功快照只建立已见基线，不把历史短信当作新消息弹窗；之后
            // 才把新出现的入站短信加入通知队列（出站与历史记录只记入基线）。
            const messages = Array.isArray(next.messages) ? next.messages : [];
            // 未读账本与通知共用同一份快照：首次拿到快照时一并建立已读基线，
            // 之后到达的入站短信保持未读，直到用户在面板里查看对应会话。
            smsReadStore.ensureBaseline(messages);
            sidebarBadgeStore.setPhoneState(next);
            const seen = seenSmsRef.current;
            if (seen === null) {
              seenSmsRef.current = new Set(messages.map(smsMessageKey).filter(Boolean));
            } else {
              const freshInbound = [];
              for (const message of messages) {
                const key = smsMessageKey(message);
                if (!key || seen.has(key)) {
                  continue;
                }
                seen.add(key);
                if (message.direction === 'in') {
                  freshInbound.push(message);
                }
              }
              // 长时间运行时集合不能无限增长：超阈值后收敛为当前快照的键。
              if (seen.size > 2000) {
                seenSmsRef.current = new Set(messages.map(smsMessageKey).filter(Boolean));
              }
              for (const message of freshInbound) {
                pushSmsNotice(message);
              }
            }
            setState(next);
          }
        } catch {
          // 全局弹窗静默重试；主面板负责展示加载错误。
        }
      };

      useEffect(() => {
        void loadState();
        const timer = setInterval(() => {
          void loadState();
        }, 1000);
        return () => {
          clearInterval(timer);
          stateSeqRef.current += 1;
          stopAudio();
          for (const noticeTimer of smsNoticeTimersRef.current.values()) {
            clearTimeout(noticeTimer);
          }
          smsNoticeTimersRef.current.clear();
          if (ringtoneRef.current) {
            ringtoneRef.current.stop();
            ringtoneRef.current = null;
          }
        };
      }, []);

      useEffect(() => {
        if (!incoming) {
          return undefined;
        }
        if (!ringtoneRef.current) {
          ringtoneRef.current = createRingtone();
          ringtoneRef.current.start();
        }
        return () => {
          if (ringtoneRef.current) {
            ringtoneRef.current.stop();
            ringtoneRef.current = null;
          }
        };
      }, [incoming?.callId]);

      useEffect(() => {
        if (audioRef.current && (!active || active.callId !== audioRef.current.callId)) {
          stopAudio();
          setMuted(false);
          setOverlayCallId('');
        }
      }, [active?.callId]);

      const postAction = async (body) => {
        setBusy(body.action);
        setActionError('');
        try {
          if (typeof fetch !== 'function' || typeof document === 'undefined') {
            throw new Error(t('phoneUnavailable'));
          }
          const response = await fetch(new URL('api/sip-notify/action', document.baseURI).href, {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          let payload = null;
          try {
            payload = await response.json();
          } catch {
            // 非 JSON 响应使用 HTTP 状态码。
          }
          if (!response.ok || payload?.ok === false) {
            throw new Error(payload?.error || `HTTP ${response.status}`);
          }
          await loadState();
          return payload;
        } catch (err) {
          setActionError(`${t('phoneActionError')}${String(err?.message || err)}`);
          throw err;
        } finally {
          setBusy('');
        }
      };

      const startAudio = async (callId) => {
        stopAudio();
        try {
          const session = await createSoftphoneAudio(callId, {
            onError: (err) => setActionError(`${t('phoneAudioError')}${String(err?.message || err)}`),
          });
          audioRef.current = session;
          setMuted(false);
        } catch (err) {
          setActionError(`${t('phoneMicError')}${String(err?.message || err)}`);
        }
      };

      const handleAnswer = async (mode) => {
        if (!incoming || busy) {
          return;
        }
        try {
          const result = await postAction({ action: 'answer', callId: incoming.callId, mode });
          const callId = result?.call?.callId || incoming.callId;
          setOverlayCallId(callId);
          if (mode === 'softphone') {
            await startAudio(callId);
          }
        } catch {
          // postAction 已在弹窗内显示错误。
        }
      };

      const handleDecline = async () => {
        if (!incoming || busy) {
          return;
        }
        try {
          await postAction({ action: 'decline', callId: incoming.callId });
        } catch {
          // postAction 已在弹窗内显示错误。
        }
      };

      const handleHangup = async () => {
        if (!overlayActive || busy) {
          return;
        }
        try {
          await postAction({ action: 'hangup', callId: overlayActive.callId });
          stopAudio();
          setMuted(false);
          setOverlayCallId('');
        } catch {
          // Host 未确认挂断时保留通话条，等状态轮询确认对端结束或用户重试。
        }
      };

      const handleAckMissed = async () => {
        if (busy) {
          return;
        }
        try {
          await postAction({ action: 'ack-missed' });
        } catch {
          // postAction 已在弹窗内显示错误；保留未接提示等待重试。
        }
      };

      const handleOpenSmsNotice = (notice) => {
        dismissSmsNotice(notice.id);
        if (typeof props.openSmsThread === 'function') {
          props.openSmsThread(notice.peer);
        } else {
          // 没有注入导航句柄时仍写入桥，至少让已经挂载的面板切到该会话。
          smsPanelBridge.request(notice.peer);
        }
      };

      const toggleMute = () => {
        if (!audioRef.current) {
          return;
        }
        const next = !muted;
        audioRef.current.setMuted(next);
        setMuted(next);
      };

      if (!incoming && !overlayActive && !showMissed && smsNotices.length === 0) {
        return null;
      }

      return h('div', { className: 'sip-global-layer' },
        h('style', null, GLOBAL_CALL_STYLE),
        incoming
          ? h('div', { className: 'sip-global-backdrop' },
            h('section', {
              className: 'sip-global-ring',
              role: 'alertdialog',
              'aria-modal': 'true',
              'aria-label': t('phoneIncomingTitle'),
            },
              h('div', { className: 'sip-global-ring-icon', 'aria-hidden': 'true' },
                h('svg', {
                  width: 30,
                  height: 30,
                  viewBox: '0 0 24 24',
                  fill: 'none',
                  stroke: 'currentColor',
                  strokeWidth: 1.8,
                  strokeLinecap: 'round',
                  strokeLinejoin: 'round',
                }, h('path', {
                  d: 'M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.79 19.79 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.12.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.58 2.81.7A2 2 0 0 1 22 16.92z',
                }))),
              h('div', { className: 'sip-global-eyebrow' }, t('phoneIncomingTitle')),
              h('h2', { className: 'sip-global-caller' }, incoming.peerAlias || incoming.peer),
              h('p', { className: 'sip-global-sub' }, `${t('phoneIncomingFrom')} ${incoming.peer} · ${t('phoneIncomingHint')}`),
              actionError
                ? h('p', { className: 'sip-global-error', role: 'alert' }, actionError)
                : null,
              h('div', { className: 'sip-global-actions' },
                h('button', {
                  type: 'button',
                  className: 'sip-global-btn primary',
                  disabled: Boolean(busy),
                  onClick: () => { void handleAnswer('softphone'); },
                }, t('phoneAnswer')),
                h('button', {
                  type: 'button',
                  className: 'sip-global-btn',
                  disabled: Boolean(busy),
                  onClick: () => { void handleAnswer('ai'); },
                }, t('phoneAiAnswer')),
                h('button', {
                  type: 'button',
                  className: 'sip-global-btn danger',
                  disabled: Boolean(busy),
                  onClick: () => { void handleDecline(); },
                }, t('phoneDecline')))))
          : null,
        overlayActive
          ? h('div', { className: 'sip-global-active', role: 'status' },
            h('span', { className: 'sip-global-active-dot' }),
            h('div', { className: 'sip-global-active-text' },
              h('strong', null, overlayActive.peerAlias || overlayActive.peer),
              h('span', null, overlayActive.ai ? t('phoneAiActive') : t('phoneActive'))),
            overlayActive.ai
              ? null
              : h('button', {
                type: 'button',
                className: 'sip-global-btn small',
                onClick: toggleMute,
              }, muted ? t('phoneUnmute') : t('phoneMuted')),
            h('button', {
              type: 'button',
              className: 'sip-global-btn small danger',
              disabled: Boolean(busy),
              onClick: () => { void handleHangup(); },
            }, t('phoneHangup')))
          : null,
        actionError && !incoming
          ? h('div', { className: 'sip-global-error-toast', role: 'alert' }, actionError)
          : null,
        h('div', { className: 'sip-global-topstack' },
          smsNotices.length > 0
            ? h('div', { className: 'sip-global-sms-notices', 'aria-live': 'polite' },
              smsNotices.map((notice) => h('section', {
                key: notice.id,
                className: 'sip-global-sms-notice',
                role: 'status',
                'aria-label': `${t('phoneSmsNoticeTitle')} ${noticePeerLabel(notice.peer)}`,
              },
                h('button', {
                  type: 'button',
                  className: 'sip-global-sms-notice-open',
                  title: t('phoneSmsNoticeHint'),
                  onClick: () => handleOpenSmsNotice(notice),
                },
                  h('span', { className: 'sip-global-sms-notice-title' },
                    `${t('phoneSmsNoticeTitle')} · ${noticePeerLabel(notice.peer)}`),
                  h('span', { className: 'sip-global-sms-notice-text' }, notice.text)),
                h('button', {
                  type: 'button',
                  className: 'sip-global-sms-notice-close',
                  title: t('phoneSmsNoticeDismiss'),
                  'aria-label': t('phoneSmsNoticeDismiss'),
                  onClick: () => dismissSmsNotice(notice.id),
                }, '×'))))
            : null,
          showMissed
            ? h('section', {
              className: 'sip-global-missed',
              role: 'alert',
              'aria-label': t('phoneMissedTitle'),
            },
              h('div', { className: 'sip-global-missed-head' },
                h('strong', { className: 'sip-global-missed-title' }, t('phoneMissedTitle')),
                missed.length > 1
                  ? h('span', { className: 'sip-global-missed-count' },
                    `${missed.length - 1} ${t('phoneMissedOthers')}`)
                  : null),
              h('div', { className: 'sip-global-missed-item' },
                h('strong', null, latestMissed.peerAlias || latestMissed.peer),
                h('span', null, `${latestMissed.peerAlias ? `${latestMissed.peer} · ` : ''}${
                  formatCallTime(latestMissed.endedAt || latestMissed.startedAt)
                }`)),
              h('div', { className: 'sip-global-missed-actions' },
                h('button', {
                  type: 'button',
                  className: 'sip-global-btn small',
                  disabled: Boolean(busy),
                  onClick: () => { void handleAckMissed(); },
                }, t('phoneMissedDismiss'))))
            : null));
    }

    // 客户端插件入口：注册双语文案、配置表单、左侧入口与拨打记录面板。
    return {
      inject: ['slots', 'locale'],
      /**
       * 向 DSH 客户端注册 locale 词典、`plugins.row.config` 表单插槽，
       * 以及 `sidebar.panellist` / `main` 的 SIP 通话入口与记录面板、
       * `sidebar.panellist.trailing` 的未接来电/未读短信红点角标。
       * 所有注册都包在 ctx.effect 中，插件卸载/重载时由 DSH 执行清理。
       * @param {object} ctx DSH 客户端插件上下文（需要 slots、locale、effect）。
       * @returns {void}
       */
      apply(ctx) {
        const t = typeof ctx.locale.bind === 'function'
          ? ctx.locale.bind(NS)
          : (key) => zh[key] || key;
        // 配置表单服务由 dsh-client-ui-settings 提供，可能晚于本插件就绪；
        // 用一个可订阅的桥让内嵌设置视图在服务就绪后自动刷新。
        const configFormsListeners = new Set();
        let configFormsService = null;
        const notifyConfigForms = () => {
          for (const listener of Array.from(configFormsListeners)) {
            try {
              listener();
            } catch {
              // 单个视图刷新失败不影响其他视图。
            }
          }
        };
        const configFormsBridge = {
          get: () => configFormsService,
          subscribe: (listener) => {
            configFormsListeners.add(listener);
            return () => { configFormsListeners.delete(listener); };
          },
        };
        const adoptConfigForms = (service) => {
          if (!service) {
            return;
          }
          configFormsService = service;
          notifyConfigForms();
        };
        // 不直接读 ctx.configForms：它不在本插件的 inject 列表里，Cordis 会抛
        // `cannot get property "configForms" without inject` 并让整页同步失败。
        // 正常路径由下方的 ctx.inject 回调接管；只有上下文缺少 inject 时才退回 ctx.get。
        if (typeof ctx.inject !== 'function' && typeof ctx.get === 'function') {
          adoptConfigForms(ctx.get('configForms') || null);
        }
        // 设置图标通过 DSH 的 pluginNavigation 打开本插件配置页；服务由
        // 插件管理器提供，可能晚于本插件就绪，所以用稳定包装函数延迟解析。
        let openSettingsHandler = null;
        const openSettings = () => {
          if (typeof openSettingsHandler !== 'function') {
            return false;
          }
          openSettingsHandler();
          return true;
        };
        // 短信通知点击后要切到 main 的 sip-notify 面板；layout 服务由
        // dsh-client-ui-layout 提供，可能晚于本插件就绪，因此同样延迟解析。
        let selectSmsPanelHandler = null;
        const openSmsThread = (peer) => {
          smsPanelBridge.request(peer);
          if (typeof selectSmsPanelHandler !== 'function') {
            return false;
          }
          try {
            selectSmsPanelHandler();
            return true;
          } catch {
            return false;
          }
        };
        if (typeof ctx.inject === 'function') {
          ctx.inject(['layout'], (scope) => {
            const layout = scope.layout
              || (typeof scope.get === 'function' ? scope.get('layout') : null);
            if (!layout || typeof layout.selectPanel !== 'function') {
              return;
            }
            selectSmsPanelHandler = () => layout.selectPanel('sip-notify');
          });
          ctx.inject(['pluginNavigation'], (scope) => {
            const navigation = scope.pluginNavigation
              || (typeof scope.get === 'function' ? scope.get('pluginNavigation') : null);
            if (!navigation) {
              return;
            }
            openSettingsHandler = () => {
              if (typeof navigation.openBundle === 'function') {
                navigation.openBundle('@local/dsh-sip-notify');
                return;
              }
              if (typeof navigation.openItem === 'function') {
                navigation.openItem('sip-notify');
              }
            };
          });
          ctx.inject(['configForms'], (scope) => {
            adoptConfigForms(scope.configForms
              || (typeof scope.get === 'function' ? scope.get('configForms') : null));
          });
        }
        // 词典与插槽均通过 ctx.effect 注册，卸载时自动撤销对应注册。
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'sip-notify: locale');
        ctx.effect(() => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_KEY,
          locale: NS,
        }, SipNotifyConfigForm)), 'sip-notify: config page');
        // 原生设置弹层里的「SIP 设置」分区：与软电话面板、插件页共用同一套分类表单。
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: CONFIG_ENTRY_ID,
          order: 60,
          locale: NS,
          label: () => t('phoneSettings'),
          inject: () => ({ bridge: configFormsBridge, onOpenPluginPage: openSettings, t }),
        }, SipNotifyConfigHost)), 'sip-notify: settings section');
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'sip-notify',
          order: 20,
          locale: NS,
          label: () => t('panel'),
        }, SipCallPanelIcon)), 'sip-notify: sidebar entry');
        // 同一 id 的行尾内容：有未接来电或未查看的入站短信时显示小红点，
        // 收起侧栏时由 DSH 叠到图标右上角。
        ctx.effect(() => ctx.slots.inject('sidebar.panellist.trailing', () => ctx.slots.register({
          name: 'sidebar.panellist.trailing',
          id: 'sip-notify',
          locale: NS,
          inject: () => ({ t }),
        }, SipSidebarBadge)), 'sip-notify: sidebar badge');
        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'sip-notify',
          locale: NS,
          inject: () => ({ openSettings, configFormsBridge, t }),
        }, CallLogPanel)), 'sip-notify: call log page');
        // 根作用域来电层：挂到 shell.overlay 后切换任何主面板都不会卸载，
        // 来电时可在当前界面直接接听/拒接并听到响铃。
        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'sip-notify.incoming',
          locale: NS,
          inject: () => ({ openSmsThread }),
        }, IncomingCallOverlay)), 'sip-notify: incoming call overlay');
      },
    };
  },
});
