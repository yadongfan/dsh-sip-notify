// 电话确认、完成通知与审批电话的短口播稿模板规则。
//
// 职责：集中维护默认选项与默认配置、模板变量白名单、空白归一化、模板校验与渲染、选项
// 连接措辞，以及确认/澄清/完成/审批各类口播稿的构造和字数校验。与 DSH、SIP 传输解耦，
// 既供 `sip_ask_decision`/`sip_notify_completion` 使用，也供审批电话桥复用。
// 输入：已通过 `normalizeConfig()` 的配置、已归一化的问题/选项/结果/收件人，以及审批请求
// （工具名、显示原因或原因文本）；输出：可直接交给 TTS 的口播稿，以及供分类器复用的
// `question` 文本。
// 边界：不合成、不拨号、不读配置、不调用模型。关键不变量：未声明的模板变量必须拒绝；所有
// 成品口播稿非空且受 `shortSpeechMaxChars` 上限约束。调用方会先用模型概述/翻译过长的
// 确认问题、完成结果与审批原因；若概述不可用，普通确认与完成通知超长仍直接抛错而不是
// 截断，审批电话则先裁剪原因、保留操作信息，只有原因缺失或模板本身放不下时才回退通用文案。

// ── 默认选项与默认配置 ──────────────────────────────────────────
// 冻结默认值，防止调用方或配置归一化意外改动共享常量；ID 与标签成对供分类器白名单使用。
export const DEFAULT_OPTIONS = Object.freeze([
  Object.freeze({ id: 'approve', label: '同意' }),
  Object.freeze({ id: 'reject', label: '不同意' }),
]);

// 审批电话使用独立的 allow/deny 选项，与服务层的结果映射一一对应。
export const APPROVAL_OPTIONS = Object.freeze([
  Object.freeze({ id: 'allow', label: '同意' }),
  Object.freeze({ id: 'deny', label: '不同意' }),
]);

// 对话相关配置的 Host 默认值；`client.js` 持有相同副本并由测试防止漂移。
export const DIALOGUE_DEFAULTS = Object.freeze({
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

// 审批电话的固定兜底文案：不包含请求细节，长度固定且必然满足最小上限。
export const APPROVAL_GENERIC_PROMPT = '有一项操作需要您确认。同意请说同意，不同意请说不同意。';
export const APPROVAL_GENERIC_RETRY = '没有听清。同意请说同意，不同意请说不同意。';

// 每个模板字段只允许引用对应业务确实提供的变量，渲染值与分类输入保持一致。
const TEMPLATE_VARIABLE_SETS = Object.freeze({
  decisionPromptTemplate: Object.freeze(['question', 'options']),
  decisionRetryPrompt: Object.freeze(['question', 'options']),
  completionMessageTemplate: Object.freeze(['recipient', 'result']),
  approvalPromptTemplate: Object.freeze(['toolName', 'reason']),
});

// ── 模板校验 ────────────────────────────────────────────────────
// 只识别 {{ name }} 形式的占位符，且变量名以字母开头，避免把普通花括号文本误判为变量。
const PLACEHOLDER_RE = /\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g;

/**
 * 把文本折叠为适合口播与比较的单行文本。
 *
 * 非字符串一律回退为空串（具体字段随后由调用方校验必填）；连续空白（含换行等 `\s`
 * 匹配的字符）折叠为一个空格并去掉首尾。模板渲染结果和外部输入共用该规则，保证长度
 * 校验与实际朗读文本一致。
 *
 * @param {unknown} value 原始值。
 * @returns {string} 归一化文本；输入不是字符串时为空串。
 */
export function normalizeSpeechText(value) {
  if (typeof value !== 'string') {
    return '';
  }
  return value.replace(/\s+/gu, ' ').trim();
}

/**
 * 计算口播文本的字数。
 *
 * 用 `Array.from` 按 Unicode 码点计数，避免代理对（如 emoji）被算成两个 UTF-16 单元，
 * 使长度上限、错误提示中的数字和实际朗读字符数保持一致。
 *
 * @param {string} value 已归一化文本。
 * @returns {number} Unicode 码点数量。
 */
export function speechLength(value) {
  return Array.from(value).length;
}

/**
 * 提取模板中出现的变量名。
 *
 * 去重并保留首次出现顺序；只识别符合 `PLACEHOLDER_RE` 的占位符，用于未知变量校验与渲染。
 *
 * @param {string} template 模板文本。
 * @returns {string[]} 变量名列表。
 */
export function templateVariables(template) {
  const names = new Set();
  for (const match of template.matchAll(PLACEHOLDER_RE)) {
    names.add(match[1]);
  }
  return [...names];
}

/**
 * 校验模板是否属于指定字段并只引用允许的变量。
 *
 * 未知变量必须拒绝，否则占位符会被原样读给用户，或在渲染时因缺值失败。字段本身未知属于
 * 编程错误，直接抛错；模板为空返回中文说明，由配置归一化回退默认模板。
 *
 * @param {unknown} template 待校验模板。
 * @param {string} field 模板字段名。
 * @returns {string|null} 合法返回 null，否则返回可直接展示的中文错误说明。
 * @throws {Error} field 不属于已知模板字段。
 */
export function templateError(template, field) {
  const allowed = TEMPLATE_VARIABLE_SETS[field];
  if (!allowed) {
    throw new Error(`未知模板字段：${field}`);
  }
  if (typeof template !== 'string' || !template.trim()) {
    return `${field} 不能为空。`;
  }
  const unknown = templateVariables(template).filter((name) => !allowed.includes(name));
  if (unknown.length > 0) {
    return `${field} 使用了不支持的变量：${unknown.map((name) => `{{${name}}}`).join('、')}。支持：${allowed.map((name) => `{{${name}}}`).join('、')}。`;
  }
  return null;
}

// ── 模板渲染 ────────────────────────────────────────────────────
/**
 * 用给定变量替换模板里的 `{{name}}` 占位符。
 *
 * 模板引用了调用方未提供的变量时直接抛错，不把 `{{...}}` 原样交给 TTS；值按 `String()`
 * 转换，`null`/`undefined` 渲染为空串。调用前假设模板已通过 `templateError()` 的变量白名单。
 *
 * @param {unknown} template 模板文本。
 * @param {Record<string, unknown>} variables 变量值。
 * @returns {string} 渲染后的文本（调用方还需归一化并校验长度）。
 * @throws {Error} 模板不是字符串，或某个变量没有对应值。
 */
export function renderTemplate(template, variables) {
  if (typeof template !== 'string') {
    throw new Error('模板必须是字符串。');
  }
  return template.replace(PLACEHOLDER_RE, (_match, name) => {
    if (!Object.hasOwn(variables, name)) {
      throw new Error(`模板变量 {{${name}}} 没有值。`);
    }
    return String(variables[name] ?? '');
  });
}

/**
 * 把选项标签拼成适合口播的并列措辞。
 *
 * 两个选项读作「A，或者 B」，三个及以上读作「A、B，或者 C」；只使用 label，不朗读选项
 * id 或说明。调用前选项已被归一化并保证至少两项、label 不重复。
 *
 * @param {Array<{ label: string }>} options 已归一化的选项。
 * @returns {string} 用于 `{{options}}` 的口播文本。
 */
export function formatOptionsForSpeech(options) {
  const labels = options.map((option) => option.label);
  if (labels.length === 2) {
    return `${labels[0]}，或者${labels[1]}`;
  }
  return `${labels.slice(0, -1).join('、')}，或者${labels.at(-1)}`;
}

// ── 口播稿构造与长度限制 ────────────────────────────────────────
/**
 * 校验口播稿非空且不超过字数上限。
 *
 * 超长时抛出带实际字数、上限和“先缩短文案”提示的错误，让上层在合成/拨号前失败，绝不
 * 静默截断；空稿同样拒绝，避免 TTS 收到空文本。
 *
 * @param {string} text 已归一化的口播稿。
 * @param {number} maxChars 允许的最大码点数（shortSpeechMaxChars）。
 * @param {string} label 用于错误提示的场景名。
 * @returns {string} 原样返回 text，便于在构造表达式中直接使用。
 * @throws {Error} 文本为空或超过上限。
 */
export function assertSpeechLength(text, maxChars, label) {
  const length = speechLength(text);
  if (length > maxChars) {
    throw new Error(`${label}口播稿太长（${length} 字），最多 ${maxChars} 字，请先缩短文案。`);
  }
  if (length === 0) {
    throw new Error(`${label}口播稿不能为空。`);
  }
  return text;
}

/**
 * 构造确认电话的首轮问句与澄清问句。
 *
 * 两个模板都用同一组 `question` 与口播化 `options` 渲染、折叠空白并分别做长度校验；校验
 * 发生在合成与拨号前，因此任一超长都会直接失败。即使 `decisionMaxTurns` 为 1、调用方只
 * 合成首轮，这里仍校验澄清稿，以便尽早暴露模板配置问题。
 *
 * @param {object} config 已归一化配置（含两个模板与 shortSpeechMaxChars）。
 * @param {string} question 已归一化的问题。
 * @param {Array<{ id: string, label: string }>} options 已归一化的选项。
 * @returns {{ prompt: string, retryPrompt: string }} 首轮与第二轮口播稿。
 * @throws {Error} 模板渲染失败、结果为空或超过上限。
 */
export function buildDecisionSpeech(config, question, options) {
  const optionsText = formatOptionsForSpeech(options);
  const prompt = normalizeSpeechText(renderTemplate(config.decisionPromptTemplate, {
    question,
    options: optionsText,
  }));
  const retryPrompt = normalizeSpeechText(renderTemplate(config.decisionRetryPrompt, {
    question,
    options: optionsText,
  }));
  return {
    prompt: assertSpeechLength(prompt, config.shortSpeechMaxChars, '确认问题'),
    retryPrompt: assertSpeechLength(retryPrompt, config.shortSpeechMaxChars, '确认澄清'),
  };
}

// 判断文本是否以拉丁字母为主（英语等），用于决定是否需要先让模型翻成中文再播报。
// 只要文本里出现中文就不算“纯英文”，但英文显著多于中文（>2 倍）仍按英文处理。
function isMostlyLatin(text) {
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length;
  return latin > 0 && (cjk === 0 || latin > cjk * 2);
}

/**
 * 评估确认电话的问题是否需要先用模型概述/翻译，并给出问题部分的字数预算。
 *
 * 首轮或追问模板引用问题时，预算取两个模板固定文字（含选项口播）占用后的较小剩余；
 * 原因同审批：超出上限或问题以英文为主时需要概述，剩余不足 8 个字符或模板未引用问题
 * 时不做概述，保留原有“超长直接报错/短英文原样播报”的行为。
 *
 * @param {object} config 已归一化配置。
 * @param {string} question 已归一化的问题。
 * @param {Array<{ id: string, label: string }>} options 已归一化的选项。
 * @returns {{ question: string, maxQuestionChars: number, needsSummary: boolean }} 概述计划。
 */
export function decisionSpeechPlan(config, question, options) {
  const optionsText = formatOptionsForSpeech(options);
  const promptOverhead = speechLength(normalizeSpeechText(renderTemplate(config.decisionPromptTemplate, {
    question: '',
    options: optionsText,
  })));
  const retryOverhead = speechLength(normalizeSpeechText(renderTemplate(config.decisionRetryPrompt, {
    question: '',
    options: optionsText,
  })));
  const maxQuestionChars = config.shortSpeechMaxChars - Math.max(promptOverhead, retryOverhead);
  const templateUsesQuestion = templateVariables(config.decisionPromptTemplate).includes('question')
    || templateVariables(config.decisionRetryPrompt).includes('question');
  if (!templateUsesQuestion || maxQuestionChars < 8) {
    return { question, maxQuestionChars: Math.max(0, maxQuestionChars), needsSummary: false };
  }
  const rawPrompt = normalizeSpeechText(renderTemplate(config.decisionPromptTemplate, {
    question,
    options: optionsText,
  }));
  const rawRetry = normalizeSpeechText(renderTemplate(config.decisionRetryPrompt, {
    question,
    options: optionsText,
  }));
  const needsSummary = speechLength(rawPrompt) > config.shortSpeechMaxChars
    || speechLength(rawRetry) > config.shortSpeechMaxChars
    || isMostlyLatin(question);
  return { question, maxQuestionChars, needsSummary };
}

/**
 * 评估任务完成通知的结果是否需要先用模型概述/翻译，并给出结果部分的字数预算。
 *
 * 模板引用 result 时按固定文字占用计算剩余预算；成品超长或结果以英文为主才触发概述，
 * 剩余不足 8 个字符或模板未引用结果时不做概述。
 *
 * @param {object} config 已归一化配置。
 * @param {string} recipient 收件人别名。
 * @param {string} result 已归一化的任务结果摘要。
 * @returns {{ result: string, maxResultChars: number, needsSummary: boolean }} 概述计划。
 */
export function completionSpeechPlan(config, recipient, result) {
  const overhead = speechLength(normalizeSpeechText(renderTemplate(config.completionMessageTemplate, {
    recipient,
    result: '',
  })));
  const maxResultChars = config.shortSpeechMaxChars - overhead;
  const templateUsesResult = templateVariables(config.completionMessageTemplate).includes('result');
  if (!templateUsesResult || maxResultChars < 8) {
    return { result, maxResultChars: Math.max(0, maxResultChars), needsSummary: false };
  }
  const rawMessage = normalizeSpeechText(renderTemplate(config.completionMessageTemplate, {
    recipient,
    result,
  }));
  const needsSummary = speechLength(rawMessage) > config.shortSpeechMaxChars
    || isMostlyLatin(result);
  return { result, maxResultChars, needsSummary };
}

/**
 * 构造任务完成通知的单向口播稿。
 *
 * 用 `completionMessageTemplate` 渲染收件人别名与已归一化结果，再做空白折叠和长度校验；
 * 超长直接抛错、不截断，因为完成通知需要完整保留“任务已完成+关键结果”。
 *
 * @param {object} config 已归一化配置。
 * @param {string} recipient 解析后的收件人别名（不是原始号码）。
 * @param {string} result 真实任务结果摘要。
 * @returns {string} 可直接交给 TTS 的口播稿。
 * @throws {Error} 模板渲染失败、结果为空或超过上限。
 */
export function buildCompletionSpeech(config, recipient, result) {
  const message = normalizeSpeechText(renderTemplate(config.completionMessageTemplate, {
    recipient,
    result: normalizeSpeechText(result),
  }));
  return assertSpeechLength(message, config.shortSpeechMaxChars, '任务完成通知');
}

/**
 * 从审批请求里取出适合口播与摘要的原因文本。
 *
 * 优先使用本地化 `displayReason`（字符串或映射，优先 zh/en，再退任意非空语言），
 * 其次才用原始 `reason`；统一折叠空白并去掉末尾句读，避免与模板自带句号叠出「。。」。
 *
 * @param {object|undefined} request DSH 审批请求，可含 displayReason、reason。
 * @returns {string} 归一化后的原因；没有可用原因时为空串。
 */
export function approvalReasonText(request) {
  const display = request?.displayReason;
  let displayText = '';
  if (typeof display === 'string') {
    displayText = display;
  } else if (display && typeof display === 'object') {
    // DSH 的 displayReason 可能是多语言映射：优先 zh/en，仍为空时取任意非空语言。
    displayText = ['zh', 'en']
      .map((locale) => display[locale])
      .find((text) => typeof text === 'string' && text.trim())
      || Object.values(display).find((text) => typeof text === 'string' && text.trim())
      || '';
  }
  const rawReason = displayText.trim()
    ? displayText
    : (typeof request?.reason === 'string' ? request.reason : '');
  return normalizeSpeechText(rawReason).replace(/[。.!！;；]+$/u, '');
}

/**
 * 评估审批原因是否需要先用模型概述/翻译，并给出模型应遵守的字数预算。
 *
 * 触发条件：原因本身按模板已经超出 `shortSpeechMaxChars`（含追问模板），或以拉丁字母为主
 * （英语等需翻成中文再播报）。预算取首轮模板与追问模板固定文字占用的较大值，保证概述
 * 后的原因尽量同时适用于两轮口播；剩余不足 8 个字符或模板未引用原因时不做概述。
 *
 * @param {object} config 已归一化配置。
 * @param {object|undefined} request DSH 审批请求。
 * @returns {{ toolName: string, reason: string, maxReasonChars: number, needsSummary: boolean }} 概述计划。
 */
export function approvalSummaryPlan(config, request) {
  const toolName = normalizeSpeechText(request?.toolName || '') || '某个工具';
  const reason = approvalReasonText(request);
  const optionsText = formatOptionsForSpeech(APPROVAL_OPTIONS);
  const promptTemplate = config.approvalPromptTemplate;
  const retryTemplate = config.decisionRetryPrompt;
  const promptOverhead = speechLength(normalizeSpeechText(renderTemplate(promptTemplate, {
    toolName,
    reason: '',
  })));
  const retryOverhead = speechLength(normalizeSpeechText(renderTemplate(retryTemplate, {
    question: '有一项操作需要您确认：',
    options: optionsText,
  })));
  const maxReasonChars = config.shortSpeechMaxChars - Math.max(promptOverhead, retryOverhead);
  const templateUsesReason = templateVariables(promptTemplate).includes('reason')
    || templateVariables(retryTemplate).includes('question');
  if (!reason || !templateUsesReason || maxReasonChars < 8) {
    return { toolName, reason, maxReasonChars: Math.max(0, maxReasonChars), needsSummary: false };
  }
  const rawPrompt = normalizeSpeechText(renderTemplate(promptTemplate, { toolName, reason }));
  const rawRetry = normalizeSpeechText(renderTemplate(retryTemplate, {
    question: `有一项操作需要您确认：${reason}`,
    options: optionsText,
  }));
  // 以拉丁字母为主的英文原因即使未超长也要先翻译成中文并概述；短中文原因保持原样零延迟。
  const needsSummary = speechLength(rawPrompt) > config.shortSpeechMaxChars
    || speechLength(rawRetry) > config.shortSpeechMaxChars
    || isMostlyLatin(reason);
  return { toolName, reason, maxReasonChars, needsSummary };
}

// 按字数上限收缩审批原因：优先保留原因开头（通常就是被审批的操作与工具），末尾加省略号。
// 模板可能引用原因不止一次，所以直接按渲染后的成品长度做二分，而不是估算单次变量长度；
// 剩余给原因的空间不足 8 个字符时返回 null，交给调用方回退通用文案，避免读出毫无信息的前缀。
function fitApprovalReason(reason, renderWith, maxChars) {
  const chars = Array.from(reason);
  const measure = (clip) => speechLength(normalizeSpeechText(renderWith(clip)));
  if (measure('…') > maxChars) {
    return null;
  }
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (mid < chars.length && measure(`${chars.slice(0, mid).join('')}…`) <= maxChars) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo < 8) {
    return null;
  }
  return normalizeSpeechText(renderWith(`${chars.slice(0, lo).join('')}…`));
}

/**
 * 根据 DSH 审批请求构造简短审批问句、追问稿与供分类器使用的问题文本。
 *
 * 请求里只有工具名与原因，不包含完整工具参数，因此模板不能编造参数细节；原因取
 * `displayReason`（字符串或按语言的映射，优先 zh/en）归一化后的非空文本，否则退回
 * `reason`。原因过长时按成品字数上限裁剪原因前缀并加省略号，保留“在审批什么”；只有原因
 * 缺失、模板本身放不下或剩余空间不足以表达原因时才退回固定通用问句。追问稿使用
 * `decisionRetryPrompt`（`question` 为带原因的场景句或通用场景），同样先裁剪原因再考虑
 * 回退固定通用澄清句。原因是空时直接使用通用问句，不再渲染自定义模板。
 *
 * @param {object} config 已归一化配置（含审批/追问模板与 shortSpeechMaxChars）。
 * @param {object|undefined} request DSH 审批请求，可含 toolName、displayReason、reason。
 * @returns {{ prompt: string, retryPrompt: string, question: string }} 首轮审批稿、澄清稿，以及供分类的问题文本。
 * @throws {Error} 模板渲染失败或最终文案为空/超过上限（通用文案本身也受长度校验）。
 */
export function buildApprovalSpeech(config, request) {
  const toolName = normalizeSpeechText(request?.toolName || '') || '某个工具';
  const reason = approvalReasonText(request);
  const optionsText = formatOptionsForSpeech(APPROVAL_OPTIONS);

  let prompt;
  if (!reason) {
    // 没有可说明的原因时使用不含请求细节的固定通用授权问句。
    prompt = APPROVAL_GENERIC_PROMPT;
  } else {
    prompt = normalizeSpeechText(renderTemplate(config.approvalPromptTemplate, {
      toolName,
      reason,
    }));
    // 审批电话是兜底通道：模板成品超长时先收缩原因、保留审批内容，不直接拒绝也不静默丢内容。
    if (speechLength(prompt) > config.shortSpeechMaxChars) {
      prompt = fitApprovalReason(reason, (clip) => renderTemplate(config.approvalPromptTemplate, {
        toolName,
        reason: clip,
      }), config.shortSpeechMaxChars) ?? APPROVAL_GENERIC_PROMPT;
    }
  }

  // 分类器需要同样的场景与选项上下文；追问稿也复用 decisionRetryPrompt。
  const question = reason ? `有一项操作需要您确认：${reason}` : '有一项操作需要您确认';
  let retryPrompt = normalizeSpeechText(renderTemplate(config.decisionRetryPrompt, {
    question,
    options: optionsText,
  }));
  // 追问稿同样可能被长原因撑爆，先收缩原因；仍放不下才回退固定通用澄清句。
  if (speechLength(retryPrompt) > config.shortSpeechMaxChars) {
    retryPrompt = (reason
      ? fitApprovalReason(reason, (clip) => renderTemplate(config.decisionRetryPrompt, {
        question: `有一项操作需要您确认：${clip}`,
        options: optionsText,
      }), config.shortSpeechMaxChars)
      : null) ?? APPROVAL_GENERIC_RETRY;
  }

  return {
    prompt: assertSpeechLength(prompt, config.shortSpeechMaxChars, '审批确认'),
    retryPrompt: assertSpeechLength(retryPrompt, config.shortSpeechMaxChars, '审批澄清'),
    question,
  };
}
