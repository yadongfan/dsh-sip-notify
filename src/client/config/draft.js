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
        liveHangupTailMs: text(config.liveHangupTailMs ?? 500),
        hangupWaitMs: text(config.hangupWaitMs ?? 1500),
        callLogEnabled: config.callLogEnabled !== false,
        callLogFile: text(config.callLogFile),
        inboundEnabled: config.inboundEnabled !== false,
        inboundGreeting: text(config.inboundGreeting ?? '您好，这里是 DeepSeek 语音助理，请讲。'),
        smsEnabled: config.smsEnabled !== false,
        smsMaxChars: text(config.smsMaxChars ?? 1000),
        smsTimeoutMs: text(config.smsTimeoutMs ?? 10000),
        smsGatewayUser: text(config.smsGatewayUser),
        smsSipExtensions: text(config.smsSipExtensions),
        recognizeSpeech: config.recognizeSpeech !== false,
        listenTimeoutMs: text(config.listenTimeoutMs ?? 10000),
        silenceTimeoutMs: text(config.silenceTimeoutMs ?? 1500),
        rtpPortMin: text(config.rtpPortMin ?? 16000),
        rtpPortMax: text(config.rtpPortMax ?? 16100),
        // 三个电话功能默认关闭，只有明确为 true 才开启；对话字段缺失时回退共享默认值。
        decisionEnabled: config.decisionEnabled === true,
        decisionRingOnly: config.decisionRingOnly === true,
        completionNotifyEnabled: config.completionNotifyEnabled === true,
        completionRingOnly: config.completionRingOnly === true,
        approvalPhoneEnabled: config.approvalPhoneEnabled === true,
        approvalRingOnly: config.approvalRingOnly === true,
        decisionMaxTurns: text(config.decisionMaxTurns ?? DIALOGUE_DEFAULTS.decisionMaxTurns),
        decisionModelProvider: text(config.decisionModelProvider ?? DIALOGUE_DEFAULTS.decisionModelProvider),
        decisionModel: text(config.decisionModel ?? DIALOGUE_DEFAULTS.decisionModel),
        decisionMinConfidence: text(config.decisionMinConfidence ?? DIALOGUE_DEFAULTS.decisionMinConfidence),
        decisionPromptTemplate: text(config.decisionPromptTemplate ?? DIALOGUE_DEFAULTS.decisionPromptTemplate),
        decisionRetryPrompt: text(config.decisionRetryPrompt ?? DIALOGUE_DEFAULTS.decisionRetryPrompt),
        decisionPhoneDelayMs: text(config.decisionPhoneDelayMs ?? DIALOGUE_DEFAULTS.decisionPhoneDelayMs),
        shortSpeechMaxChars: text(config.shortSpeechMaxChars ?? DIALOGUE_DEFAULTS.shortSpeechMaxChars),
        completionMessageTemplate: text(config.completionMessageTemplate ?? DIALOGUE_DEFAULTS.completionMessageTemplate),
        approvalPhoneDelayMs: text(config.approvalPhoneDelayMs ?? DIALOGUE_DEFAULTS.approvalPhoneDelayMs),
        approvalRecipient: text(config.approvalRecipient ?? DIALOGUE_DEFAULTS.approvalRecipient),
        approvalPromptTemplate: text(config.approvalPromptTemplate ?? DIALOGUE_DEFAULTS.approvalPromptTemplate),
        aiModeEnabled: config.aiModeEnabled === true,
        aiAnswerScope: ['all', 'contacts', 'allowlist'].includes(config.aiAnswerScope) ? config.aiAnswerScope : AI_DEFAULTS.aiAnswerScope,
        aiAnswerAllowlist: text(config.aiAnswerAllowlist ?? AI_DEFAULTS.aiAnswerAllowlist),
        aiDelayedAnswerEnabled: config.aiDelayedAnswerEnabled === true,
        aiDelayedAnswerSec: text(config.aiDelayedAnswerSec ?? AI_DEFAULTS.aiDelayedAnswerSec),
        aiReceptionPrompt: text(config.aiReceptionPrompt ?? AI_DEFAULTS.aiReceptionPrompt),
        aiReplyMaxChars: text(config.aiReplyMaxChars ?? AI_DEFAULTS.aiReplyMaxChars),
        aiSmsReplyMaxChars: text(config.aiSmsReplyMaxChars ?? AI_DEFAULTS.aiSmsReplyMaxChars),
        aiMaxTurns: text(config.aiMaxTurns ?? AI_DEFAULTS.aiMaxTurns),
        aiMaxDurationMs: text(config.aiMaxDurationMs ?? AI_DEFAULTS.aiMaxDurationMs),
        aiGreetingDelayMs: text(config.aiGreetingDelayMs ?? AI_DEFAULTS.aiGreetingDelayMs),
        aiSoftSilenceMs: text(config.aiSoftSilenceMs ?? AI_DEFAULTS.aiSoftSilenceMs),
        aiHardSilenceMs: text(config.aiHardSilenceMs ?? AI_DEFAULTS.aiHardSilenceMs),
        aiMinSpeechMs: text(config.aiMinSpeechMs ?? AI_DEFAULTS.aiMinSpeechMs),
        aiPreRollMs: text(config.aiPreRollMs ?? AI_DEFAULTS.aiPreRollMs),
        aiShortUtteranceWaitMs: text(config.aiShortUtteranceWaitMs ?? AI_DEFAULTS.aiShortUtteranceWaitMs),
        aiTakeoverAnnouncement: text(config.aiTakeoverAnnouncement ?? AI_DEFAULTS.aiTakeoverAnnouncement),
        aiWorkspaceDir: text(config.aiWorkspaceDir ?? AI_DEFAULTS.aiWorkspaceDir),
        aiOwnerPeers: text(config.aiOwnerPeers ?? AI_DEFAULTS.aiOwnerPeers),
        aiOwnerPasscode: text(config.aiOwnerPasscode ?? AI_DEFAULTS.aiOwnerPasscode),
        aiOwnerSessionMode: ['new', 'single'].includes(config.aiOwnerSessionMode) ? config.aiOwnerSessionMode : AI_DEFAULTS.aiOwnerSessionMode,
        aiOwnerPreset: text(config.aiOwnerPreset ?? AI_DEFAULTS.aiOwnerPreset),
        aiOwnerCwd: text(config.aiOwnerCwd ?? AI_DEFAULTS.aiOwnerCwd),
        aiOwnerMaxTurns: text(config.aiOwnerMaxTurns ?? AI_DEFAULTS.aiOwnerMaxTurns),
        aiOwnerMaxDurationMs: text(config.aiOwnerMaxDurationMs ?? AI_DEFAULTS.aiOwnerMaxDurationMs),
        aiSessionRetentionDays: text(config.aiSessionRetentionDays ?? AI_DEFAULTS.aiSessionRetentionDays),
        aiSessionMaxRecords: text(config.aiSessionMaxRecords ?? AI_DEFAULTS.aiSessionMaxRecords),
        aiTransferEnabled: config.aiTransferEnabled !== false,
        aiTransferTargets: text(config.aiTransferTargets ?? AI_DEFAULTS.aiTransferTargets),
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
      if (Number(draft.aiHardSilenceMs) < Number(draft.aiSoftSilenceMs)) {
        return t('invalidAiSilenceRange');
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
      // 网关分机与 SIP 直发白名单的早期校验；最终规则由 Host normalizeConfig() 兜底。
      const smsGatewayUser = text(draft.smsGatewayUser).trim();
      if (smsGatewayUser && !/^[0-9A-Za-z._+-]{1,64}$/.test(smsGatewayUser)) {
        return t('invalidSmsGatewayUser');
      }
      const smsSipExtensions = text(draft.smsSipExtensions).trim();
      if (smsSipExtensions) {
        const tokens = smsSipExtensions.split(/[,，]/).map((item) => item.trim()).filter(Boolean);
        if (tokens.some((token) => !/^\d+$/.test(token))) {
          return t('invalidSmsSipExtensions');
        }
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
      if (!['all', 'contacts', 'allowlist'].includes(draft.aiAnswerScope)) {
        return t('invalidNumber');
      }
      if (!['new', 'single'].includes(draft.aiOwnerSessionMode)) {
        return t('invalidNumber');
      }
      if (Array.from(text(draft.aiReceptionPrompt).trim()).length > 4000) {
        return `${t('invalidNumber')}：${t('aiReceptionPrompt')}`;
      }
      if (Array.from(text(draft.aiTakeoverAnnouncement).trim()).length > 120) {
        return `${t('invalidNumber')}：${t('aiTakeoverAnnouncement')}`;
      }
      // 分机号白名单只接受 1–10 位数字分机；留空表示不限制。
      const transferTargets = text(draft.aiTransferTargets)
        .split(/[\s,，;；]+/)
        .map((item) => item.trim())
        .filter(Boolean);
      if (transferTargets.some((token) => !/^\d{1,10}$/.test(token))) {
        return `${t('invalidNumber')}：${t('aiTransferTargets')}`;
      }
      const cwd = text(draft.aiOwnerCwd).trim();
      if (cwd && !/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(cwd)) {
        return `${t('invalidNumber')}：${t('aiOwnerCwd')}`;
      }
      const workspaceDir = text(draft.aiWorkspaceDir).trim();
      if (workspaceDir && !/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(workspaceDir)) {
        return `${t('invalidNumber')}：${t('aiWorkspaceDir')}`;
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
      set('decisionRingOnly', draft.decisionRingOnly === true);
      set('completionNotifyEnabled', draft.completionNotifyEnabled === true);
      set('completionRingOnly', draft.completionRingOnly === true);
      set('approvalPhoneEnabled', draft.approvalPhoneEnabled === true);
      set('approvalRingOnly', draft.approvalRingOnly === true);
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
      set('smsGatewayUser', text(draft.smsGatewayUser).trim());
      set('smsSipExtensions', text(draft.smsSipExtensions).trim());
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
      set('aiModeEnabled', draft.aiModeEnabled === true);
      set('aiAnswerScope', draft.aiAnswerScope);
      set('aiAnswerAllowlist', text(draft.aiAnswerAllowlist).trim());
      set('aiDelayedAnswerEnabled', draft.aiDelayedAnswerEnabled === true);
      set('aiReceptionPrompt', text(draft.aiReceptionPrompt).trim());
      set('aiTakeoverAnnouncement', text(draft.aiTakeoverAnnouncement).trim());
      set('aiWorkspaceDir', text(draft.aiWorkspaceDir).trim());
      set('aiOwnerPeers', text(draft.aiOwnerPeers).trim());
      set('aiOwnerPasscode', text(draft.aiOwnerPasscode));
      set('aiOwnerSessionMode', draft.aiOwnerSessionMode);
      set('aiOwnerPreset', text(draft.aiOwnerPreset).trim());
      set('aiOwnerCwd', text(draft.aiOwnerCwd).trim());
      set('aiTransferEnabled', draft.aiTransferEnabled !== false);
      set('aiTransferTargets', text(draft.aiTransferTargets).trim());
      set('aiAnswerScope', draft.aiAnswerScope);
      return operations;
    }
