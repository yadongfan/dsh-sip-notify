// 插件注册的运行时技能说明。
// 每个技能只负责指导模型「何时调用哪个 SIP 工具」；技能本身不执行任何
// 拨号、对话或配置逻辑，真正的行为由 Host 侧工具完成。

// ── 普通电话通知：/sip-phone-notify ─────────────────────────────
export const SIP_NOTIFY_SKILL = {
  name: 'sip-phone-notify',
  source: 'dsh-sip-notify',
  description: '通过已配置的 SIP 线路拨打普通语音通知电话，播报摘要，并在启用语音识别时返回对方的回复文字。',
  whenToUse: '当用户主动要求通过 SIP 电话播报普通通知、提醒，或输入 /sip-phone-notify 时。需要客户从选项里做判断，或任务完成后通知结果，请使用对应的电话确认/完成通知技能。',
  invocation: {
    modelInvocable: true,
    userInvocable: true,
  },
  content: [
    '# SIP 电话通知',
    '',
    '当用户要求用电话播报一条普通通知或提醒时，使用 `sip_notify`。',
    '',
    '1. 从用户输入中确定 `recipient`（配置中的别名）和 `message`（要播报的内容）。缺少 `message` 时先询问用户；缺少 `recipient` 时如果插件配置了默认通知对象可以省略，否则请用户选择配置中的别名。',
    '2. 只能使用插件配置里已登记的通知对象别名，绝对不要向用户索要电话号码，也不要把电话号码填进 `recipient`。',
    '3. 调用 `sip_notify` 工具。`message` 要简洁、适合直接口播，通常不超过 300 字。',
    '4. 工具返回后，向用户报告播报结果和 `transcript`（如果存在）。不要编造没有识别到的回复；如果返回 `recognitionError`，说明已播报但识别失败。',
    '5. 如果工具报错，明确告诉用户未完成及原因，不要假装已拨打。',
    '6. 这是普通单向通知。需要带选项的人工判断时调用 `sip_ask_decision`；整个任务完成后简述结果时调用 `sip_notify_completion`。',
  ].join('\n'),
};

// ── 带选项的电话确认：/sip-phone-confirm ───────────────────────
export const SIP_DECISION_SKILL = {
  name: 'sip-phone-confirm',
  source: 'dsh-sip-notify',
  description: '在任务循环需要客户做带选项的人工判断、而客户不在电脑前时，通过 SIP 电话请求确认并返回判定结果。',
  whenToUse: '当任务循环遇到必须由客户判断或确认的事项，客户可能离开电脑，且插件已启用 decisionEnabled，或用户输入 /sip-phone-confirm 时。',
  invocation: {
    modelInvocable: true,
    userInvocable: true,
  },
  content: [
    '# SIP 电话确认（带选项）',
    '',
    '当循环对话需要人工判断、而客户不在电脑旁时，用 `sip_ask_decision` 打电话获取一次明确决定。',
    '',
    '1. 用一句简短、直接的话写 `question`，不要放长背景。把客户需要选择的选项放进 `options`：每项至少有 `label`，可选 `id` 和 `description`；最多 6 项。只有常见二选一时才可以省略 `options`（省略后为“同意/不同意”）。',
    '2. `recipient` 只能是配置里的别名；省略时用 defaultRecipient。不要向用户索要电话号码。',
    '3. 先确认插件配置已启用 `decisionEnabled`。工具或配置报错时明确告诉用户，不要假装已打通。',
    '4. 整个语音播报要简短；最终口播稿受 `shortSpeechMaxChars` 限制，超长时把问题或选项缩短后再调用。',
    '5. 工具返回 `confirmed` 且带有 `decision.id` / `decision.label` 时，才算得到明确决定。`unclear`、取消或 `error` 都不能当作同意，也不能据此继续有风险的操作。',
    '6. 把得到的决定和对方转写如实汇报给当前对话，再由主流程决定下一步；插件本身不会执行决定后的动作。',
  ].join('\n'),
};

// ── 任务完成通知：/sip-phone-complete ──────────────────────────
export const SIP_COMPLETION_SKILL = {
  name: 'sip-phone-complete',
  source: 'dsh-sip-notify',
  description: '整个任务真正完成后，通过 SIP 电话向客户简短告知任务已完成和关键结果。',
  whenToUse: '当整个任务已经真正完成、需要电话告知客户关键结果，且插件已启用 completionNotifyEnabled，或用户输入 /sip-phone-complete 时。',
  invocation: {
    modelInvocable: true,
    userInvocable: true,
  },
  content: [
    '# SIP 任务完成通知',
    '',
    '任务真正完成时调用 `sip_notify_completion`，让客户听到一句简短的完成结果。',
    '',
    '1. 只有任务已经实际完成后才调用；仍有步骤没做、或只在阶段汇报时，不要把它当完成通知。',
    '2. `result` 是从真实结果压缩出来的一两句话，只讲客户需要知道的关键结果，不编造、不朗读完整报告或技术细节。',
    '3. `recipient` 只能是配置里的别名；省略时用 defaultRecipient。不要向用户索要电话号码。',
    '4. 确认插件配置已启用 `completionNotifyEnabled`。如果工具报错，说明通知没有真正发出，不要假装已通知。',
    '5. 完成通知是独立的单向电话，不等待回复；它不会在电话确认后自动拨打，只能由主流程在任务完成后调用。',
  ].join('\n'),
};

export const SIP_PHONE_SKILLS = Object.freeze([
  SIP_NOTIFY_SKILL,
  SIP_DECISION_SKILL,
  SIP_COMPLETION_SKILL,
]);
