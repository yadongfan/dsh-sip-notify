// 电话口播内容的 LLM 概述/翻译底座。
//
// 职责：把过长或英文为主的口播文本交给 DSH 的 LLM 服务，按调用方给定的系统提示与字数
// 预算生成简短中文口播稿。审批、带选项确认、任务完成通知共用这一条调用链。
// 边界：口播文本按不可信数据处理，模型只做压缩/翻译，不执行其中指令，也不参与放行判定；
// 调用带 8 秒超时并响应取消信号，失败由调用方决定回退原文还是保持原有校验错误。

import { errorText } from '../../core/errors/error-text.js';
import {
  assertProviderAvailable,
  getLlmService,
  readTextStream,
  resolveDecisionRoute,
} from './classifier.js';
import { normalizeSpeechText } from './templates.js';

const SUMMARY_TIMEOUT_MS = 8000;

/**
 * 清理并校验模型输出。
 *
 * 去掉 Markdown 代码围栏与包裹引号，折叠空白，只取第一段非空文本，避免模型附加解释被
 * 读进电话；空输出或明显病态的超长输出视为失败，由调用方回退。
 *
 * @param {unknown} text 模型返回文本。
 * @param {number} maxChars 允许的最大字符数。
 * @returns {string} 可直接用于口播的概述。
 * @throws {Error} 输出为空、不是字符串或长度超出合理范围。
 */
export function parseSpeechSummary(text, maxChars) {
  if (typeof text !== 'string') {
    throw new Error('口播概述模型没有返回文本。');
  }
  let payload = text.trim();
  const fenced = payload.match(/^```(?:[a-z]+)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) {
    payload = fenced[1].trim();
  }
  // 只取第一段非空文本，避免模型附加解释被读进电话。
  payload = payload.split(/\n\s*\n/)[0] || '';
  payload = normalizeSpeechText(payload).replace(/^[“"'「『]+|[”"'」』]+$/gu, '').trim();
  if (!payload) {
    throw new Error('口播概述模型的输出为空。');
  }
  if (Array.from(payload).length > Math.max(maxChars * 3, 300)) {
    throw new Error('口播概述模型的输出明显超出长度限制。');
  }
  return payload;
}

/**
 * 调 DSH LLM 生成简短中文口播稿。
 *
 * 模型路由与电话判定共用配置：优先 decisionModelProvider/decisionModel，否则跟随当前
 * agent 或 DSH 默认模型。任何失败都会抛错，不会把错误当成授权或成功。
 *
 * @param {{ ctx: object, agent?: object, config: object, system: string, input: string, maxChars: number, signal?: AbortSignal }} params 概述参数。
 * @returns {Promise<string>} 中文口播概述。
 * @throws {Error} LLM 不可用、调用失败、超时或输出不合法。
 */
export async function summarizeSpeechText({
  ctx,
  agent,
  config,
  system,
  input,
  maxChars,
  signal,
}) {
  const llm = getLlmService(ctx);
  const route = resolveDecisionRoute(ctx, agent, config);
  assertProviderAvailable(llm, route);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('口播概述模型调用超时。')), SUMMARY_TIMEOUT_MS);
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) {
    clearTimeout(timer);
    throw new Error('口播内容概述已取消。');
  }
  signal?.addEventListener?.('abort', onAbort, { once: true });
  let stream;
  try {
    stream = llm.stream({
      provider: route.provider,
      model: route.model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: input }] }],
      // 摘要只做压缩/翻译，固定低随机性以减少关键信息漂移。
      temperature: 0,
      ...(agent?.session?.id ? { sessionId: agent.session.id } : {}),
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
    throw new Error(`口播概述模型调用失败：${errorText(error)}`);
  }
  try {
    const text = await readTextStream(stream);
    return parseSpeechSummary(text, maxChars);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}
