// 插件内置的四个运行时技能（纯数据，无函数、无 I/O）：sip-phone-notify、
// sip-phone-confirm、sip-phone-complete、sip-phone-transfer。
//
// 职责与边界：定义每个技能的 name、source、description、whenToUse、
// invocation（modelInvocable/userInvocable）与 content 提示词正文；index.js
// 在 skills 服务可用时逐个注册，缺失也不影响工具注册。技能只指导模型
// 「何时调用哪个 SIP 工具、如何如实汇报结果」，自身不执行拨号、合成、识别
// 或配置校验。真正的开关检查、参数/字数/模板/别名白名单校验以及 fail-closed
// 语义都在工具、DialogueService 与审批桥中执行，提示词不能替代这些边界。
//
// 提示词结构：每个 content 都是逐行字符串数组用 '\n' 拼接成的 Markdown 文本。
// 开头说明适用工具，随后用编号条目约束参数来源与结果解读。技能共同要求
// 只使用插件已登记的收件人别名、绝不向用户索要或填写电话号码；普通通知要如实
// 汇报 transcript 与 recognitionError（已播报但识别失败不等同于未拨打）；
// 确认电话只有返回 confirmed 且带 decision.id/label 才算明确决定，unclear、
// 取消或 error 都不得当作同意；完成通知只在任务真正完成后调用，且不会自动
// 触发其它电话；转接只作用于当前正在进行的实时通话，只有 NOTIFY 终态 completed
// 才算成功。SIP_PHONE_SKILLS 按固定顺序浅冻结导出数组，供 index.js 注册。

// ── 普通电话通知：/sip-phone-notify ─────────────────────────────
/**
 * 普通通知技能 `/sip-phone-notify` 的元数据与提示词。
 * 引导模型在用户要求普通播报/提醒时调用 `sip_notify`，并把它与带选项确认、
 * 完成通知区分开；强调只填登记别名、未识别到回复时不要编造。
 */
const SIP_NOTIFY_SKILL = {
  name: 'sip-phone-notify',
  source: 'dsh-sip-notify',
  description: '通过已配置的 SIP 线路拨打普通语音通知电话，播报摘要，并在启用语音识别时返回对方的回复文字。',
  whenToUse: '当用户主动要求通过 SIP 电话播报普通通知、提醒，或输入 /sip-phone-notify 时。需要客户从选项里做判断，或任务完成后通知结果，请使用对应的电话确认/完成通知技能。',
  invocation: {
    modelInvocable: true,
    userInvocable: true,
  },
  // 模型可读提示词正文：逐行拼接为 Markdown；结果解读必须保留 recognitionError。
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
    '6. 这是普通单向通知。需要带选项的人工判断时，优先用普通 `ask_user_question`（每题单选 2–6 个选项；一题或多题都可以，多题时同一通电话逐题询问。开启 `decisionEnabled` 后桌面宽限期无人回答会自动电话确认），也可显式调用 `sip_ask_decision`；整个任务完成后简述结果时调用 `sip_notify_completion`。',
  ].join('\n'),
};

// ── 带选项的电话确认：/sip-phone-confirm ───────────────────────
/**
 * 带选项电话确认技能 `/sip-phone-confirm` 的元数据与提示词。
 * 引导模型在需要客户做人工判断时调用 `sip_ask_decision`、先确认开关并缩短文案，
 * 且只有 `confirmed` 才代表明确决定；插件只返回决定，不执行业务动作。
 */
const SIP_DECISION_SKILL = {
  name: 'sip-phone-confirm',
  source: 'dsh-sip-notify',
  description: '在任务循环需要客户做带选项的人工判断、而客户不在电脑前时，通过普通 ask_user_question 的自动电话兜底或 sip_ask_decision 请求确认并返回判定结果；仅响铃模式只提醒回桌面处理。',
  whenToUse: '当任务循环遇到必须由客户判断或确认的事项（优先使用普通 ask_user_question 的每题单选 2–6 选项，一题或多题均可；开启 decisionEnabled 后桌面宽限期无人回答会自动电话确认，多题在同一通电话里逐题询问），或需要显式拨打选择电话、用户输入 /sip-phone-confirm 时。',
  invocation: {
    modelInvocable: true,
    userInvocable: true,
  },
  // 模型可读提示词正文：逐行拼接为 Markdown；强调 unclear/error 不得视为同意。
  content: [
    '# SIP 电话确认（带选项）',
    '',
    '当循环对话需要人工判断、而客户不在电脑旁时，优先使用普通 `ask_user_question` 提一道或多道每题单选、2–6 个合法选项的问题：开启 `decisionEnabled` 后，桌面宽限期 `decisionPhoneDelayMs` 内无人回答会自动拨打电话确认，并把明确选中的选项写回原问题；多题会在同一通电话里按顺序逐题询问，每题各自最多两轮澄清。也可以直接调用 `sip_ask_decision` 打电话获取一次明确决定。若配置了 `decisionRingOnly`，电话只响铃提醒回桌面处理，不播报也不收集选择，桌面提问卡继续等待。',
    '',
    '1. 用一句简短、直接的话写 `question`，不要放长背景。普通 `ask_user_question` 要自动电话兜底时，每一题都必须是单选、2–6 个合法选项且不带 plan-review/approval intent；可以一次提多题（同一通电话逐题询问），但任一题多选、自由文本或带特殊 intent 时整份请求只在桌面显示。`sip_ask_decision` 的 `options` 每项至少有 `label`，可选 `id` 和 `description`；最多 6 项，只有常见二选一时才可以省略（省略后为“同意/不同意”）。',
    '2. `recipient` 只能是配置里的别名；省略时用 defaultRecipient。不要向用户索要电话号码。',
    '3. 先确认插件配置已启用 `decisionEnabled`。普通 `ask_user_question` 若返回错误（例如电话未取得明确选项、线路失败或无人应答），不得当作已确认；工具或配置报错时明确告诉用户，不要假装已打通。',
    '4. 整个语音播报要简短；最终口播稿受 `shortSpeechMaxChars` 限制，超长时把问题或选项缩短后再调用。',
    '5. 工具返回 `confirmed` 且带有 `decision.id` / `decision.label` 时，才算得到明确决定。`rung`（仅响铃提醒）、`unclear`、取消或 `error` 都不能当作同意，也不能据此继续有风险的操作；仅响铃后请让用户在桌面确认。',
    '6. 把得到的决定和对方转写如实汇报给当前对话，再由主流程决定下一步；插件本身不会执行决定后的动作。',
  ].join('\n'),
};

// ── 任务完成通知：/sip-phone-complete ──────────────────────────
/**
 * 任务完成通知技能 `/sip-phone-complete` 的元数据与提示词。
 * 引导模型只在任务真正完成后调用 `sip_notify_completion`，用真实结果压缩出
 * 一两句关键结果；强调它是一次独立单向电话，不会由确认电话自动触发。
 */
const SIP_COMPLETION_SKILL = {
  name: 'sip-phone-complete',
  source: 'dsh-sip-notify',
  description: '整个任务真正完成后，通过 SIP 电话向客户简短告知任务已完成和关键结果。',
  whenToUse: '当整个任务已经真正完成、需要电话告知客户关键结果，且插件已启用 completionNotifyEnabled，或用户输入 /sip-phone-complete 时。',
  invocation: {
    modelInvocable: true,
    userInvocable: true,
  },
  // 模型可读提示词正文：逐行拼接为 Markdown；要求不编造结果、不假装已通知。
  content: [
    '# SIP 任务完成通知',
    '',
    '任务真正完成时调用 `sip_notify_completion`，让客户听到一句简短的完成结果；插件开启 `completionRingOnly` 时只响铃提醒、不播报内容。',
    '',
    '1. 只有任务已经实际完成后才调用；仍有步骤没做、或只在阶段汇报时，不要把它当完成通知。',
    '2. `result` 是从真实结果压缩出来的一两句话，只讲客户需要知道的关键结果，不编造、不朗读完整报告或技术细节。',
    '3. `recipient` 只能是配置里的别名；省略时用 defaultRecipient。不要向用户索要电话号码。',
    '4. 确认插件配置已启用 `completionNotifyEnabled`。如果工具报错，说明通知没有真正发出，不要假装已通知。',
    '5. 完成通知是独立的单向电话，不等待回复；它不会在电话确认后自动拨打，只能由主流程在任务完成后调用。',
    '6. 仅响铃模式下仍要提供真实的 `result` 摘要，但对方只会听到铃声；如实汇报结果即可，不要声称已经播报内容。',
  ].join('\n'),
};

// ── 通话转接：/sip-phone-transfer ──────────────────────────────
/**
 * 通话转接技能 `/sip-phone-transfer` 的元数据与提示词。
 * 引导模型在用户明确要求把当前这通电话转接到某个分机时调用 `sip_transfer`，
 * 目标只能来自用户明确给出的分机号或已登记别名，并如实汇报 NOTIFY 终态。
 */
const SIP_TRANSFER_SKILL = {
  name: 'sip-phone-transfer',
  source: 'dsh-sip-notify',
  description: '把当前正在进行的 SIP 实时通话盲转到指定分机（REFER），并返回转接最终结果。',
  whenToUse: '当用户明确要求把当前这通电话转接到某个分机，或输入 /sip-phone-transfer 时。',
  invocation: {
    modelInvocable: true,
    userInvocable: true,
  },
  // 模型可读提示词正文：强调只能转接当前活跃通话、目标必须明确给出、不得把受理当成功。
  content: [
    '# SIP 通话转接',
    '',
    '当用户明确要求把当前正在进行的 SIP 通话转接到某个分机时，使用 `sip_transfer`。',
    '',
    '1. 只能转接当前正在进行的实时通话，不能转接已结束的通话，也不能凭空拨打电话。',
    '2. `target` 只填用户明确给出的 1–10 位数字分机号，或配置中已登记的通知对象别名；用户没有给出目标时先询问，不要猜测或编造分机号。',
    '3. 先确认插件配置已启用 `aiTransferEnabled`；配置了 `aiTransferTargets` 白名单时目标必须命中白名单。',
    '4. 调用 `sip_transfer` 工具并等待最终结果：只有返回 `ok: true` 且 `status: "completed"` 才表示转接成功；`accepted`/`ringing` 只是过程状态，失败、超时或工具报错时如实告诉用户未完成及原因，不要声称已转接。',
    '5. 转接成功后服务器会结束原被叫腿，不要再次调用挂断或重复转接。',
  ].join('\n'),
};

// 固定注册顺序（普通通知、确认、完成通知、通话转接）；Object.freeze 为浅冻结，防止数组被意外改写。
export const SIP_PHONE_SKILLS = Object.freeze([
  SIP_NOTIFY_SKILL,
  SIP_DECISION_SKILL,
  SIP_COMPLETION_SKILL,
  SIP_TRANSFER_SKILL,
]);
