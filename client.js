// DSH Web 客户端插件：在 Plugins 页面为 SIP 通知插件渲染可视化配置表单。
//
// 通过 `plugins.row.config` 插槽挂载到插件条目下，读写走页面持有的配置表单
// （form.state 提供当前快照，form.mutate 提交字段操作），SIP 密码只在本机
// 设置页保存，不经过 Agent 对话。
// 说明：客户端插件以单文件 UMD 工厂形式由 DSH 加载，因此保持单文件结构，
// 通过分节注释区分文案、校验、表单组件与样式。

window.__ModuleLoader__.load({
  id: '@local/dsh-sip-notify',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef } = React;

    const NS = 'sipNotifyConfig';
    const ROW_KEY = '@local/dsh-sip-notify#sip-notify';

    // ── 多语言文案（中文 / 英文）────────────────────────────────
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
    const TEMPLATE_FIELDS = {
      decisionPromptTemplate: ['question', 'options'],
      decisionRetryPrompt: ['question', 'options'],
      completionMessageTemplate: ['recipient', 'result'],
      approvalPromptTemplate: ['toolName', 'reason'],
    };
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
    function text(value) {
      return value === undefined || value === null ? '' : String(value);
    }

    // 配置为空或没有通知对象时，表单保留一行可填写的空记录。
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

    // 把 Host 配置转换为表单草稿：端口为空时按传输方式显示默认端口，
    // 其余字段补齐默认值，保证表单始终可编辑。
    function makeDraft(value) {
      const config = value && typeof value === 'object' ? value : {};
      const transport = ['udp', 'tcp', 'tls'].includes(config.transport) ? config.transport : 'udp';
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
    function parsedNumber(raw, allowEmptyZero) {
      const value = text(raw).trim();
      if (value === '') {
        return allowEmptyZero ? 0 : Number.NaN;
      }
      return Number(value);
    }

    // 忽略完全空白的通知对象行，其余按「别名 → 号码」收集成对象。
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

    // 返回第一条错误文案（按界面语言）；全部通过返回 null。保存前调用。
    function validateDraft(draft, t) {
      const port = parsedNumber(draft.port, true);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        return t('invalidPort');
      }
      for (const [key, [min, max]] of Object.entries(NUMERIC_LIMITS)) {
        const value = parsedNumber(draft[key], false);
        if (!Number.isInteger(value) || value < min || value > max) {
          return `${t('invalidNumber')}：${t(key)}`;
        }
      }
      if (Number(draft.rtpPortMin) >= Number(draft.rtpPortMax)) {
        return t('invalidRtpRange');
      }
      if (!['udp', 'tcp', 'tls'].includes(draft.transport)) {
        return t('invalidNumber');
      }
      if (draft.srtp && draft.transport !== 'tls') {
        return t('srtpNeedsTls');
      }
      if (Boolean(text(draft.tlsCertFile).trim()) !== Boolean(text(draft.tlsKeyFile).trim())) {
        return t('tlsPair');
      }
      const aliases = new Set();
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

    // 把草稿转换为 Host settings 服务的 operations（op: 'set', path, value）。
    // 只提交完整配置集合，由 Host 侧再次做规范化校验。
    function buildOperations(draft) {
      const operations = [];
      const set = (key, value) => {
        operations.push({ op: 'set', path: [key], value });
      };
      set('server', text(draft.server).trim());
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
    function Field(props) {
      return h('div', { className: 'sip-field' },
        h('label', { htmlFor: props.id }, props.label),
        props.children,
        props.hint ? h('p', { className: 'sip-hint' }, props.hint) : null);
    }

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

    function Section(props) {
      return h('section', { className: 'sip-card' },
        h('h4', null, props.title),
        props.description ? h('p', { className: 'sip-section-desc' }, props.description) : null,
        props.children);
    }

    // ── 配置表单主组件 ──────────────────────────────────────────
    function SipNotifyConfigForm(props) {
      const t = typeof props.t === 'function'
        ? props.t
        : (key) => zh[key] || key;
      const form = props.form;
      const snapshot = form?.state;
      // 仅在表单首次就绪时生成草稿；后续快照 revision 变化且用户未修改时同步。
      const [draft, setDraft] = useState(() => (
        snapshot?.status === 'ready' && snapshot.value ? makeDraft(snapshot.value) : null
      ));
      const [dirty, setDirty] = useState(false);
      const [busy, setBusy] = useState(false);
      const [message, setMessage] = useState(null);
      const initializedRevision = useRef(
        snapshot?.status === 'ready' ? snapshot.revision : undefined,
      );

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

      if (props.view === 'summary') {
        return h('span', null, t('summary'));
      }
      if (!form) {
        return h('div', { className: 'sip-notify-config' },
          h('p', { className: 'sip-hint' }, t('unavailable')));
      }
      if (snapshot?.status === 'loading') {
        return h('div', { className: 'sip-notify-config' },
          h('p', { className: 'sip-hint', role: 'status' }, t('loading')));
      }
      if (!snapshot || snapshot.status !== 'ready' || !snapshot.value || !draft) {
        return h('div', { className: 'sip-notify-config' },
          h('p', { className: 'sip-hint' }, t('unavailable')));
      }

      const readOnly = snapshot.writable !== true;
      const disabled = readOnly || busy;
      // 字段变更统一走 update：标记 dirty、清除旧提示，并处理传输方式的联动。
      const update = (key, value) => {
        setDraft((previous) => {
          if (!previous) {
            return previous;
          }
          const next = { ...previous, [key]: value };
          if (key === 'transport') {
            // 端口仍为原传输方式的默认值时跟随切换；切离 TLS 时关闭 SRTP。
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
      const addRecipient = () => {
        setDraft((previous) => previous
          ? { ...previous, recipients: [...previous.recipients, { alias: '', number: '' }] }
          : previous);
        setDirty(true);
        setMessage(null);
      };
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
      const reload = () => {
        setDraft(makeDraft(snapshot.value));
        setDirty(false);
        setMessage(null);
        initializedRevision.current = snapshot.revision;
      };
      // 保存：先本地校验 → 生成 operations → 带 revision 提交（防并发覆盖）。
      const save = async () => {
        if (!draft || busy) {
          return;
        }
        const invalid = validateDraft(draft, t);
        if (invalid) {
          setMessage({ kind: 'error', text: invalid });
          return;
        }
        setBusy(true);
        setMessage(null);
        try {
          const accepted = await form.mutate(buildOperations(draft), snapshot.revision);
          if (accepted) {
            setDirty(false);
            setMessage({ kind: 'success', text: t('saved') });
          } else {
            setMessage({ kind: 'error', text: t('saveFailed') });
          }
        } catch (error) {
          setMessage({ kind: 'error', text: `${t('saveFailed')} ${error?.message || ''}`.trim() });
        } finally {
          setBusy(false);
        }
      };

      const recipients = draft.recipients.map((row) => text(row.alias).trim()).filter(Boolean);
      const defaultOptions = [...new Set(recipients)];
      if (draft.defaultRecipient && !defaultOptions.includes(draft.defaultRecipient)) {
        defaultOptions.push(draft.defaultRecipient);
      }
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
        message
          ? h('p', {
            className: message.kind === 'error' ? 'sip-message sip-error' : 'sip-message sip-success',
            role: message.kind === 'error' ? 'alert' : 'status',
          }, message.text)
          : null,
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
      apply(ctx) {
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
