// DSH Web 客户端插件：在 Plugins 页面为 SIP 通知插件渲染可视化配置表单。
//
// 功能：读写 Host 侧 `sip-notify` 的根级配置，覆盖 SIP 服务器/账号/传输、
// TLS/SRTP、通知对象白名单，以及语音识别回复、电话确认、任务完成通知、
// 审批电话兜底的开关、默认值、范围与口播模板。SIP 密码只在本机设置页
// 保存，不经过 Agent 对话。
//
// DSH 加载方式：客户端插件以单文件 UMD 工厂形式由 DSH 客户端模块加载器
// 通过 `window.__ModuleLoader__.load` 加载；`factory(require)` 只向 DSH 取
// `react`，不导入 Host 模块，也不能拆成 ESM 或额外源码文件。导出对象用
// `inject: ['slots', 'locale']` 声明依赖，由 `apply(ctx)` 借 `ctx.effect`
// 把表单挂到 `plugins.row.config` 插槽并注册双语文案（locale 命名空间 NS），
// 样式通过组件内联 `<style>` 注入。
//
// 数据流：Host 把表单对象经 props.form 传入。`form.state` 是当前配置快照
// （status 为 loading/ready/unavailable，另有 value、revision、writable）；
// 组件只在快照 ready 且有 value 时用 `makeDraft` 生成可编辑草稿，用户输入
// 只改本地 draft，不直接改 form。保存时先用 `validateDraft` 做本地校验，
// 再由 `buildOperations` 生成整份配置的 `{ op: 'set', path: [key], value }`
// 操作列表，连同当前 `snapshot.revision` 交给 `form.mutate(operations,
// revision)` 提交；Host 侧 `normalizeConfig()` 做最终校验，并在 revision
// 过期时拒绝提交，防止覆盖别处（或其他页面）刚保存的修改。
//
// 分区：多语言词典（zh/en）→ 对话功能默认值与校验元数据 → 表单草稿与
// 校验/保存操作生成 → 基础表单控件 → SipNotifyConfigForm 主组件 → 样式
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

    // ── 多语言文案（中文 / 英文）────────────────────────────────
    // 中文界面文案同时是缺省词典，也是 Host 未注入翻译函数时的回退来源。
    const zh = {
      summary: '配置 SIP 服务器、通知对象、电话确认、任务完成通知与自动审查。',
      description: '在这里配置 SIP 服务器、账号、TLS/SRTP 加密、通知对象，以及电话确认/完成通知/权限审查的电话确认。保存后生效。',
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
      speakDelayMs: '开始播报前等待（毫秒）',
      hangupDelayMs: '播报后挂断前等待（毫秒）',
      hangupWaitMs: '挂断确认等待（毫秒）',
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
      summary: 'Configure SIP, recipients, phone confirmation, task-completion notices, and approval calls.',
      description: 'Set the SIP server, account, TLS/SRTP encryption, recipients, and phone confirmation/completion/approval settings here. Changes take effect when saved.',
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
      speakDelayMs: 'Delay before speech (ms)',
      hangupDelayMs: 'Delay before hangup (ms)',
      hangupWaitMs: 'Hangup wait (ms)',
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
      'passwordRef', 'passwordFile', 'publicAddress',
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
      decisionMaxTurns: [1, 2],
      shortSpeechMaxChars: [40, 500],
      approvalPhoneDelayMs: [0, 120000],
    };

    // ── 表单草稿：Host 配置 → 可编辑状态 ───────────────────────
    // 把 null/undefined 归一化为空串，其余转成字符串，避免受控组件在空值上失去受控状态。
    function text(value) {
      return value === undefined || value === null ? '' : String(value);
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
        speakDelayMs: text(config.speakDelayMs ?? 250),
        hangupDelayMs: text(config.hangupDelayMs ?? 250),
        hangupWaitMs: text(config.hangupWaitMs ?? 1500),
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
      set('recipients', collectRecipients(draft.recipients));
      set('defaultRecipient', text(draft.defaultRecipient).trim());
      set('passwordRef', text(draft.passwordRef).trim());
      set('passwordFile', text(draft.passwordFile).trim());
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

      // 表单分区：服务器/账号、TLS/SRTP、回复识别、通知对象、电话功能、高级选项。
      return h('div', { className: 'sip-notify-config' },
        h('style', null, STYLE),
        h('p', { className: 'sip-section-desc' }, t('description')),
        // 只读部署仍展示当前配置，但明确提示不可编辑（disabled 已禁用全部控件）。
        readOnly ? h('p', { className: 'sip-hint' }, t('readOnly')) : null,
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
              h(TextInput, {
                id: 'sip-notify-password',
                type: 'password',
                autoComplete: 'new-password',
                value: draft.password,
                disabled,
                onChange: (value) => update('password', value),
              })),
            h(Check, {
              id: 'sip-notify-register',
              label: t('register'),
              hint: t('registerHint'),
              checked: draft.register,
              disabled,
              onChange: (value) => update('register', value),
            })),
        ),
        // TLS 专属配置随传输方式显隐；切离 TLS 时 update 已关闭 SRTP，不会留下隐藏的冲突状态。
        draft.transport === 'tls'
          ? h(Section, { title: t('tlsSection') },
            h('div', { className: 'sip-grid' },
              h(Check, {
                id: 'sip-notify-srtp',
                label: t('srtp'),
                hint: t('srtpHint'),
                checked: draft.srtp,
                disabled,
                onChange: (value) => update('srtp', value),
              }),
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
                }))))
          : null,
        h(Section, { title: t('speechSection') },
          h(Check, {
            id: 'sip-notify-recognizeSpeech',
            label: t('recognizeSpeech'),
            hint: t('recognizeSpeechHint'),
            checked: draft.recognizeSpeech,
            disabled,
            onChange: (value) => update('recognizeSpeech', value),
          }),
          h('div', { className: 'sip-grid' },
            numberField('listenTimeoutMs', 'listenTimeoutMs'),
            numberField('silenceTimeoutMs', 'silenceTimeoutMs'))),
        h(Section, { title: t('recipientsSection'), description: t('recipientsHint') },
          // 行只整体增删、顺序稳定，因此用下标作 key；所有输入受控，切换时不会丢值。
          draft.recipients.map((row, index) => h('div', { className: 'sip-recipient-row', key: index },
            h('div', { className: 'sip-field' },
              h('label', { htmlFor: `sip-notify-recipient-alias-${index}` }, t('alias')),
              h(TextInput, {
                id: `sip-notify-recipient-alias-${index}`,
                value: row.alias,
                disabled,
                placeholder: '店长',
                onChange: (value) => updateRecipient(index, 'alias', value),
              })),
            h('div', { className: 'sip-field' },
              h('label', { htmlFor: `sip-notify-recipient-number-${index}` }, t('number')),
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
              onClick: () => removeRecipient(index),
            }, t('remove')))),
          h('div', { className: 'sip-actions' },
            h('button', {
              type: 'button',
              className: 'sip-btn',
              disabled,
              onClick: addRecipient,
            }, t('addRecipient'))),
          h('div', { className: 'sip-grid', style: { marginTop: 12 } },
            h(Field, { id: 'sip-notify-defaultRecipient', label: t('defaultRecipient'), hint: t('defaultRecipientHint') },
              h('select', {
                id: 'sip-notify-defaultRecipient',
                value: draft.defaultRecipient,
                disabled,
                onChange: (event) => update('defaultRecipient', event.target.value),
              },
                h('option', { value: '' }, t('defaultRecipientAuto')),
                defaultOptions.map((alias) => h('option', { key: alias, value: alias }, alias)))))),
        h(Section, { title: t('dialogueSection'), description: t('dialogueHint') },
          h('div', { className: 'sip-grid' },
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
            })),
          h('div', { className: 'sip-grid', style: { marginTop: 12 } },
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
              }))),
          h('div', { className: 'sip-grid', style: { marginTop: 12 } },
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
              defaultOptions.map((alias) => h('option', { key: alias, value: alias }, alias))))),
          h('div', { className: 'sip-grid', style: { marginTop: 12 } },
            templateField('decisionPromptTemplate', 'decisionPromptTemplateHint'),
            templateField('decisionRetryPrompt', 'decisionRetryPromptHint'),
            templateField('completionMessageTemplate', 'completionMessageTemplateHint'),
            templateField('approvalPromptTemplate', 'approvalPromptTemplateHint'))),
        h('details', { className: 'sip-card sip-details' },
          h('summary', null, t('advanced')),
          h('div', { className: 'sip-grid', style: { marginTop: 12 } },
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
              })),
            numberField('localPort', 'localPort'),
            h(Field, { id: 'sip-notify-publicAddress', label: t('publicAddress') },
              h(TextInput, {
                id: 'sip-notify-publicAddress',
                value: draft.publicAddress,
                disabled,
                onChange: (value) => update('publicAddress', value),
              })),
            numberField('ringTimeoutMs', 'ringTimeoutMs'),
            numberField('maxTextChars', 'maxTextChars'),
            numberField('registerExpiresSeconds', 'registerExpiresSeconds'),
            numberField('registerTimeoutMs', 'registerTimeoutMs'),
            numberField('ttsTimeoutMs', 'ttsTimeoutMs'),
            numberField('speakDelayMs', 'speakDelayMs'),
            numberField('hangupDelayMs', 'hangupDelayMs'),
            numberField('hangupWaitMs', 'hangupWaitMs'),
            numberField('rtpPortMin', 'rtpPortMin'),
            numberField('rtpPortMax', 'rtpPortMax'))),
        // 提示区：错误用 alert 角色、成功用 status 角色，只展示最近一次保存/校验消息。
        message
          ? h('p', {
            className: message.kind === 'error' ? 'sip-message sip-error' : 'sip-message sip-success',
            role: message.kind === 'error' ? 'alert' : 'status',
          }, message.text)
          : null,
        // 页脚：保存按钮在只读或保存中禁用；重新载入仅在存在未保存改动且非 busy 时可用。
        // dirty 圆点提示草稿与 Host 快照不一致，用户可显式重新载入放弃本地改动。
        h('div', { className: 'sip-actions sip-footer' },
          h('button', {
            type: 'button',
            className: 'sip-btn sip-primary',
            disabled: disabled,
            onClick: save,
          }, busy ? t('saving') : t('save')),
          h('button', {
            type: 'button',
            className: 'sip-btn',
            disabled: busy || !dirty,
            onClick: reload,
          }, t('reload')),
          dirty ? h('span', { className: 'sip-hint' }, '●') : null));
    }

    // 内联样式：全部使用 DSH 主题 CSS 变量，自动适配明暗主题。
    const STYLE = `
      .sip-notify-config {
        display: flex;
        flex-direction: column;
        gap: 14px;
        width: 100%;
        max-width: 980px;
        color: var(--dsw-alias-label-primary);
        font-size: 13px;
        line-height: 1.5;
      }
      .sip-notify-config .sip-card {
        border: 1px solid var(--dsw-alias-border-l1);
        border-radius: 10px;
        padding: 14px;
        background: var(--dsw-alias-bg-layer-1);
      }
      .sip-notify-config h4 {
        margin: 0 0 10px;
        font-size: 13px;
        font-weight: 600;
        color: var(--dsw-alias-label-primary);
      }
      .sip-notify-config .sip-section-desc {
        margin: 0 0 12px;
        color: var(--dsw-alias-label-secondary);
        font-size: 12px;
      }
      .sip-notify-config .sip-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
        gap: 12px;
      }
      .sip-notify-config .sip-field {
        display: flex;
        flex-direction: column;
        gap: 4px;
        min-width: 0;
      }
      .sip-notify-config label {
        color: var(--dsw-alias-label-primary);
        font-weight: 500;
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
        border-radius: 6px;
        padding: 7px 9px;
        background: var(--dsw-alias-bg-base);
        color: var(--dsw-alias-label-primary);
        font: inherit;
        outline: none;
        resize: vertical;
      }
      .sip-notify-config input:focus,
      .sip-notify-config select:focus,
      .sip-notify-config textarea:focus,
      .sip-notify-config button:focus-visible,
      .sip-notify-config summary:focus-visible {
        outline: 2px solid var(--dsw-alias-brand-primary);
        outline-offset: 1px;
      }
      .sip-notify-config input:disabled,
      .sip-notify-config select:disabled,
      .sip-notify-config textarea:disabled {
        opacity: .55;
        cursor: not-allowed;
      }
      .sip-notify-config .sip-hint {
        margin: 0;
        color: var(--dsw-alias-label-secondary);
        font-size: 11.5px;
        line-height: 1.45;
      }
      .sip-notify-config .sip-check {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        padding-top: 4px;
        cursor: pointer;
      }
      .sip-notify-config .sip-check input {
        margin: 3px 0 0;
        accent-color: var(--dsw-alias-brand-primary);
      }
      .sip-notify-config .sip-check-label {
        display: block;
        font-weight: 500;
        font-size: 12px;
      }
      .sip-notify-config .sip-check .sip-hint {
        display: block;
        margin-top: 2px;
      }
      .sip-notify-config .sip-recipient-row {
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
        gap: 10px;
        align-items: end;
        margin-bottom: 8px;
      }
      .sip-notify-config .sip-btn {
        appearance: none;
        cursor: pointer;
        border: 1px solid var(--dsw-alias-border-l2);
        border-radius: 6px;
        padding: 6px 10px;
        background: transparent;
        color: var(--dsw-alias-label-primary);
        font: inherit;
        font-size: 12px;
        white-space: nowrap;
      }
      .sip-notify-config .sip-btn:hover:not(:disabled) {
        border-color: var(--dsw-alias-brand-primary);
        color: var(--dsw-alias-brand-primary);
      }
      .sip-notify-config .sip-btn:disabled {
        opacity: .5;
        cursor: not-allowed;
      }
      .sip-notify-config .sip-primary {
        border-color: var(--dsw-alias-brand-primary);
        color: var(--dsw-alias-brand-primary);
        font-weight: 600;
      }
      .sip-notify-config .sip-quiet {
        border-color: transparent;
        color: var(--dsw-alias-label-secondary);
      }
      .sip-notify-config .sip-remove {
        align-self: end;
        padding-left: 6px;
        padding-right: 6px;
      }
      .sip-notify-config .sip-actions {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      .sip-notify-config .sip-footer {
        padding-top: 2px;
      }
      .sip-notify-config .sip-message {
        margin: 0;
        font-size: 12px;
      }
      .sip-notify-config .sip-error {
        color: var(--dsw-alias-state-error-primary);
      }
      .sip-notify-config .sip-success {
        color: var(--dsw-alias-state-success-primary);
      }
      .sip-notify-config .sip-details {
        padding-top: 12px;
        padding-bottom: 12px;
      }
      .sip-notify-config .sip-details summary {
        cursor: pointer;
        font-size: 12px;
        font-weight: 600;
        color: var(--dsw-alias-label-secondary);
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

    // 客户端插件入口：注册双语文案与配置表单插槽。
    return {
      inject: ['slots', 'locale'],
      /**
       * 向 DSH 客户端注册 locale 词典与 `plugins.row.config` 表单插槽。
       * 两项注册都包在 ctx.effect 中，插件卸载/重载时由 DSH 执行清理，避免重复注入。
       * @param {object} ctx DSH 客户端插件上下文（需要 slots、locale、effect）。
       * @returns {void}
       */
      apply(ctx) {
        // 词典与插槽均通过 ctx.effect 注册，卸载时自动撤销对应注册。
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'sip-notify: locale');
        ctx.effect(() => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_KEY,
          locale: NS,
        }, SipNotifyConfigForm)), 'sip-notify: config page');
      },
    };
  },
});
