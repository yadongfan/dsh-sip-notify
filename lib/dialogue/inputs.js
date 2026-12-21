// 电话确认/完成通知工具的参数校验与归一化。

import {
  DEFAULT_OPTIONS,
  normalizeSpeechText,
  speechLength,
} from './templates.js';

const OPTION_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const RESERVED_OPTION_ID = 'unclear';

// ── 问题与结果文本 ──────────────────────────────────────────────
export function normalizeQuestion(rawQuestion) {
  if (typeof rawQuestion !== 'string') {
    throw new Error('question 必须是字符串。');
  }
  const question = normalizeSpeechText(rawQuestion);
  if (!question) {
    throw new Error('question 不能为空。');
  }
  return question;
}

export function normalizeResultText(rawResult) {
  if (typeof rawResult !== 'string') {
    throw new Error('result 必须是字符串。');
  }
  const result = normalizeSpeechText(rawResult);
  if (!result) {
    throw new Error('result 不能为空。');
  }
  return result;
}

// ── 选项归一化 ──────────────────────────────────────────────────
/**
 * 兼容 DSH 提问选项的形状：必填 label；id 可选；description 仅作说明、不朗读。
 * 返回的每个选项都保证有稳定 id，便于分类器与调用方用 id 对齐。
 */
export function normalizeDecisionOptions(rawOptions) {
  if (rawOptions === undefined || rawOptions === null) {
    return DEFAULT_OPTIONS.map((option) => ({ ...option }));
  }
  if (!Array.isArray(rawOptions)) {
    throw new Error('options 必须是数组。');
  }
  if (rawOptions.length < 2 || rawOptions.length > 6) {
    throw new Error('options 必须包含 2 到 6 个选项。');
  }

  const options = rawOptions.map((raw, index) => {
    // 简写字符串会按位置生成 option_1、option_2……
    if (typeof raw === 'string') {
      return {
        id: `option_${index + 1}`,
        label: normalizeSpeechText(raw),
        description: '',
      };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`options[${index}] 必须是包含 label 的对象或字符串。`);
    }
    const label = normalizeSpeechText(raw.label ?? raw.text);
    if (!label) {
      throw new Error(`options[${index}].label 不能为空。`);
    }
    if (speechLength(label) > 60) {
      throw new Error(`options[${index}].label 不能超过 60 个字符。`);
    }
    const id = raw.id === undefined || raw.id === null
      ? `option_${index + 1}`
      : String(raw.id).trim();
    if (!OPTION_ID_RE.test(id)) {
      throw new Error(`options[${index}].id 必须是字母开头、最长 32 个字符的字母数字/下划线/连字符标识。`);
    }
    if (id === RESERVED_OPTION_ID) {
      throw new Error(`options[${index}].id 不能使用保留值 "${RESERVED_OPTION_ID}"。`);
    }
    const description = raw.description === undefined || raw.description === null
      ? ''
      : normalizeSpeechText(String(raw.description));
    return { id, label, description };
  });

  const ids = new Set();
  const labels = new Set();
  // id 与 label 都不能重复，否则模型判定和口播都会产生歧义。
  for (const option of options) {
    if (ids.has(option.id)) {
      throw new Error(`options 中存在重复的 id：${option.id}。`);
    }
    if (labels.has(option.label)) {
      throw new Error(`options 中存在重复的 label：${option.label}。`);
    }
    ids.add(option.id);
    labels.add(option.label);
  }
  return options;
}
