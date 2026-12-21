// 电话确认与审批提示的短口播稿模板。
//
// 与 DSH、SIP 传输完全解耦：这里只做措辞与长度规则，既供主动调用
// sip_ask_decision 使用，也供审批电话桥复用，便于单独测试。

// ── 默认选项与默认配置 ──────────────────────────────────────────
export const DEFAULT_OPTIONS = Object.freeze([
  Object.freeze({ id: 'approve', label: '同意' }),
  Object.freeze({ id: 'reject', label: '不同意' }),
]);

export const APPROVAL_OPTIONS = Object.freeze([
  Object.freeze({ id: 'allow', label: '同意' }),
  Object.freeze({ id: 'deny', label: '不同意' }),
]);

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

export const APPROVAL_GENERIC_PROMPT = '有一项操作需要您确认。同意请说同意，不同意请说不同意。';
export const APPROVAL_GENERIC_RETRY = '没有听清。同意请说同意，不同意请说不同意。';

const TEMPLATE_VARIABLE_SETS = Object.freeze({
  decisionPromptTemplate: Object.freeze(['question', 'options']),
  decisionRetryPrompt: Object.freeze(['question', 'options']),
  completionMessageTemplate: Object.freeze(['recipient', 'result']),
  approvalPromptTemplate: Object.freeze(['toolName', 'reason']),
});

// ── 模板校验 ────────────────────────────────────────────────────
const PLACEHOLDER_RE = /\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g;

export function normalizeSpeechText(value) {
  if (typeof value !== 'string') {
    return '';
  }
  return value.replace(/\s+/gu, ' ').trim();
}

export function speechLength(value) {
  return Array.from(value).length;
}

export function templateVariables(template) {
  const names = new Set();
  for (const match of template.matchAll(PLACEHOLDER_RE)) {
    names.add(match[1]);
  }
  return [...names];
}

/**
 * 校验模板：合法返回 null，否则返回中文错误说明。
 * 未知变量必须拒绝，否则占位符会被原样读出来。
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

// 两个选项读成「A，或者 B」，更多选项读成「A、B，或者 C」。
export function formatOptionsForSpeech(options) {
  const labels = options.map((option) => option.label);
  if (labels.length === 2) {
    return `${labels[0]}，或者${labels[1]}`;
  }
  return `${labels.slice(0, -1).join('、')}，或者${labels.at(-1)}`;
}

// ── 口播稿构造与长度限制 ────────────────────────────────────────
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

// 构造确认问题（首轮）与澄清问题（第二轮）的口播稿。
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

// 构造任务完成通知的口播稿。
export function buildCompletionSpeech(config, recipient, result) {
  const message = normalizeSpeechText(renderTemplate(config.completionMessageTemplate, {
    recipient,
    result: normalizeSpeechText(result),
  }));
  return assertSpeechLength(message, config.shortSpeechMaxChars, '任务完成通知');
}

/**
 * 根据 DSH 审批请求构造简短审批问句。
 * 请求里只有工具名与原因，不包含工具参数；原因过长时退回固定通用问句，
 * 避免口播冗长或把敏感细节读出来。
 */
export function buildApprovalSpeech(config, request) {
  const toolName = normalizeSpeechText(request?.toolName || '') || '某个工具';
  const display = request?.displayReason;
  let displayText = '';
  if (typeof display === 'string') {
    displayText = display;
  } else if (display && typeof display === 'object') {
    displayText = ['zh', 'en']
      .map((locale) => display[locale])
      .find((text) => typeof text === 'string' && text.trim())
      || Object.values(display).find((text) => typeof text === 'string' && text.trim())
      || '';
  }
  const rawReason = displayText.trim()
    ? displayText
    : (typeof request?.reason === 'string' ? request.reason : '');
  const reason = normalizeSpeechText(rawReason).replace(/[。.!！;；]+$/u, '');
  const optionsText = formatOptionsForSpeech(APPROVAL_OPTIONS);

  let prompt;
  if (!reason) {
    prompt = APPROVAL_GENERIC_PROMPT;
  } else {
    prompt = normalizeSpeechText(renderTemplate(config.approvalPromptTemplate, {
      toolName,
      reason,
    }));
    if (speechLength(prompt) > config.shortSpeechMaxChars) {
      prompt = APPROVAL_GENERIC_PROMPT;
    }
  }

  const question = reason ? `有一项操作需要您确认：${reason}` : '有一项操作需要您确认';
  let retryPrompt = normalizeSpeechText(renderTemplate(config.decisionRetryPrompt, {
    question,
    options: optionsText,
  }));
  if (speechLength(retryPrompt) > config.shortSpeechMaxChars) {
    retryPrompt = APPROVAL_GENERIC_RETRY;
  }

  return {
    prompt: assertSpeechLength(prompt, config.shortSpeechMaxChars, '审批确认'),
    retryPrompt: assertSpeechLength(retryPrompt, config.shortSpeechMaxChars, '审批澄清'),
    question,
  };
}
