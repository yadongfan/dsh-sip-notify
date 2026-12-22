// 电话确认、完成通知与审批电话的短口播稿模板规则。
//
// 职责：集中维护默认选项与默认配置、模板变量白名单、空白归一化、模板校验与渲染、选项
// 连接措辞，以及确认/澄清/完成/审批各类口播稿的构造和字数校验。与 DSH、SIP 传输解耦，
// 既供 `sip_ask_decision`/`sip_notify_completion` 使用，也供审批电话桥复用。
// 输入：已通过 `normalizeConfig()` 的配置、已归一化的问题/选项/结果/收件人，以及审批请求
// （工具名、显示原因或原因文本）；输出：可直接交给 TTS 的口播稿，以及供分类器复用的
// `question` 文本。
// 边界：不合成、不拨号、不读配置。关键不变量：未声明的模板变量必须拒绝；所有成品口播稿
// 非空且受 `shortSpeechMaxChars` 上限约束，普通确认与完成通知超长直接抛错而不是截断；审批
// 电话是唯一例外——原因缺失、首轮超长或追问超长时回退固定通用文案，保证兜底电话仍能拨出。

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
 * 根据 DSH 审批请求构造简短审批问句、追问稿与供分类器使用的问题文本。
 *
 * 请求里只有工具名与原因，不包含完整工具参数，因此模板不能编造参数细节；原因取
 * `displayReason`（字符串或按语言的映射，优先 zh/en）归一化后的非空文本，否则退回
 * `reason`。原因过长或缺失时退回固定通用问句，避免口播冗长或读出敏感细节；追问稿使用
 * `decisionRetryPrompt`（`question` 为带原因的场景句或通用场景），若仍超上限也回退固定
 * 通用澄清句。原因是空时直接使用通用问句，不再渲染自定义模板。
 *
 * @param {object} config 已归一化配置（含审批/追问模板与 shortSpeechMaxChars）。
 * @param {object|undefined} request DSH 审批请求，可含 toolName、displayReason、reason。
 * @returns {{ prompt: string, retryPrompt: string, question: string }} 首轮审批稿、澄清稿，以及供分类的问题文本。
 * @throws {Error} 模板渲染失败或最终文案为空/超过上限（通用文案本身也受长度校验）。
 */
export function buildApprovalSpeech(config, request) {
  const toolName = normalizeSpeechText(request?.toolName || '') || '某个工具';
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
  // displayReason 全为空时再退回原始 reason；两者都只作为口播文本来源。
  const rawReason = displayText.trim()
    ? displayText
    : (typeof request?.reason === 'string' ? request.reason : '');
  // 去掉原因末尾句读，避免与模板自带的句号叠出「。。」影响朗读节奏。
  const reason = normalizeSpeechText(rawReason).replace(/[。.!！;；]+$/u, '');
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
    // 审批电话是兜底通道：模板成品超长时回退通用问句，而不是像确认工具那样直接拒绝。
    if (speechLength(prompt) > config.shortSpeechMaxChars) {
      prompt = APPROVAL_GENERIC_PROMPT;
    }
  }

  // 分类器需要同样的场景与选项上下文；追问稿也复用 decisionRetryPrompt。
  const question = reason ? `有一项操作需要您确认：${reason}` : '有一项操作需要您确认';
  let retryPrompt = normalizeSpeechText(renderTemplate(config.decisionRetryPrompt, {
    question,
    options: optionsText,
  }));
  // 追问稿同样可能被长原因撑爆，超长时回退固定通用澄清句，保证第二轮仍可播报。
  if (speechLength(retryPrompt) > config.shortSpeechMaxChars) {
    retryPrompt = APPROVAL_GENERIC_RETRY;
  }

  return {
    prompt: assertSpeechLength(prompt, config.shortSpeechMaxChars, '审批确认'),
    retryPrompt: assertSpeechLength(retryPrompt, config.shortSpeechMaxChars, '审批澄清'),
    question,
  };
}
