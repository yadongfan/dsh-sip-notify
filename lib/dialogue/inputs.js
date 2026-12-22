// 电话确认/完成通知工具的参数校验与归一化。
//
// 职责：把外部传入的 `question`、`result` 与 `options` 收敛成可直接用于口播模板和分类器
// 的形状：文本折叠空白并去掉首尾，选项补齐稳定 id，校验 id 格式、保留值、重复与长度。
// 输入：工具参数原值（类型未知，必须视为不可信外部输入）；输出：归一化后的非空字符串或
// `{ id, label, description }[]`，省略选项时返回默认选项的副本。
// 边界：只做输入校验与归一化，不读配置、不合成语音、不拨号。关键不变量：空白文本、非法或
// 重复的 id、重复的 label、超过 60 字的 label 与非法选项数量都在合成/拨号前抛错；`unclear`
// 是分类器的保留哨兵值，不允许被用户选项占用，否则“不明确”会与真实选项混淆。

import {
  DEFAULT_OPTIONS,
  normalizeSpeechText,
  speechLength,
} from './templates.js';

// 选项 id 会被拼进分类提示、模型输出白名单和结果对象，限制为字母开头的有限字符集，
// 避免空白、标点或过长的值破坏提示格式、白名单对齐与错误提示。
const OPTION_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const RESERVED_OPTION_ID = 'unclear';

// ── 问题与结果文本 ──────────────────────────────────────────────
/**
 * 归一化并校验确认电话的问题文本。
 *
 * 折叠连续空白并去首尾，确保模板长度校验、TTS 朗读与分类器看到的是同一段问题；
 * 非字符串或空白内容在合成/拨号前拒绝。
 *
 * @param {unknown} rawQuestion 工具传入的原始 question。
 * @returns {string} 归一化后的非空问题。
 * @throws {Error} 不是字符串或归一化后为空。
 */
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

/**
 * 归一化并校验任务完成通知的结果摘要。
 *
 * 与问题文本共用空白归一化规则；result 是最终口播稿的一部分，空白或非字符串会让通知
 * 失去意义，因此直接拒绝而不是静默兜底。
 *
 * @param {unknown} rawResult 工具传入的原始 result。
 * @returns {string} 归一化后的非空结果摘要。
 * @throws {Error} 不是字符串或归一化后为空。
 */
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
 * 归一化并校验带选项判断的 `options`。
 *
 * 兼容 DSH 提问选项的形状：必填 `label`（也接受内部归一化时的 `text`）；`id` 可选，省略
 * 时按位置生成 `option_1`、`option_2`……；`description` 仅作模型说明、不朗读。同时兼容
 * 纯字符串简写。返回的每个选项都有稳定 id 与已归一化的 label，便于分类器与调用方按 id
 * 对齐，且彼此不重复。
 *
 * @param {unknown} rawOptions 原始选项；undefined/null 表示使用默认“同意/不同意”。
 * @returns {Array<{ id: string, label: string, description: string }>} 归一化后的 2–6 个选项。
 * @throws {Error} 不是数组、数量不在 2–6 之间、label 为空或超长、id 格式非法/保留/重复、label 重复。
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
    // label 要进入口播稿并占用有限的收听注意力，60 字上限也防止选项本身拖成长句。
    if (speechLength(label) > 60) {
      throw new Error(`options[${index}].label 不能超过 60 个字符。`);
    }
    const id = raw.id === undefined || raw.id === null
      ? `option_${index + 1}`
      : String(raw.id).trim();
    if (!OPTION_ID_RE.test(id)) {
      throw new Error(`options[${index}].id 必须是字母开头、最长 32 个字符的字母数字/下划线/连字符标识。`);
    }
    // unclear 是分类器表示“未明确选择”的保留哨兵，不能作为真实选项 id。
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
  // id 与 label 都不能重复，否则模型判定、结果对齐和口播都会产生歧义。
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
