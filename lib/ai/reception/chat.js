// AI 模式使用的轻量 LLM 对话/概要调用与严格输出解析。
// 路由复用电话判定路由（decisionModelProvider/decisionModel，留空跟随 DSH 默认模型）；
// 模型输出一律按不可信文本校验，超长口播稿由代码强制截断。

import crypto from 'node:crypto';

import { errorText } from '../../core/errors/error-text.js';
import { AI_FIXED_CONSTRAINTS, AI_SMS_FIXED_CONSTRAINTS } from './defaults.js';
import { parseTransferTargets } from '../../telephony/phone/transfer-target.js';
import {
  assertProviderAvailable,
  getLlmService,
  readTextStream,
  resolveDecisionRoute,
} from '../../conversation/dialogue/classifier.js';

/**
 * 解析 AI 对话使用的模型路由，与电话判定共用 decisionModelProvider/decisionModel，
 * 留空时跟随 DSH 默认模型。
 * @returns {{ provider: string, model: string }} 路由。
 */
export function resolveChatRoute(ctx, config) {
  return resolveDecisionRoute(ctx, undefined, config);
}

/**
 * 读取一段文本或拼装带超时的 LLM 流式调用；返回完整文本。
 * @param {{ ctx: object, config: object, system: string, messages: Array<object>, signal?: AbortSignal, timeoutMs?: number, temperature?: number }} options 调用参数。
 * @returns {Promise<string>} 模型完整文本。
 */
export async function chatComplete({ ctx, config, system, messages, signal, timeoutMs = 15000, temperature = 0.3 }) {
  const llm = getLlmService(ctx);
  const route = resolveChatRoute(ctx, config);
  assertProviderAvailable(llm, route);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('AI 对话模型调用超时。')), timeoutMs);
  const forward = () => controller.abort(signal?.reason);
  if (signal?.aborted) {
    clearTimeout(timer);
    throw new Error('AI 对话已取消。');
  }
  signal?.addEventListener?.('abort', forward, { once: true });
  let stream;
  try {
    stream = llm.stream({
      provider: route.provider,
      model: route.model,
      system,
      messages,
      temperature,
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', forward);
    throw new Error(`AI 对话模型调用失败：${errorText(error)}`);
  }
  try {
    return await readTextStream(stream);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', forward);
  }
}

/**
 * 从 DSH PersonaMode 的 persona 代码块中提取真正要口播的正文。
 * 电话/短信会话不应依赖聊天人格格式，但工作区预设仍可能注入；这里做兜底，
 * 避免 speakable() 把整个围栏当代码删掉后口播为空。
 */
function personaSpokenText(raw) {
  const parts = [];
  for (const block of String(raw ?? '').matchAll(/```persona[^\S\r\n]*\r?\n([\s\S]*?)```/gi)) {
    let doc;
    try {
      doc = JSON.parse(block[1].trim());
    } catch {
      continue;
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
    if (typeof doc.text === 'string' && doc.text.trim()) parts.push(doc.text.trim());
    const conclusion = doc.conclusion && typeof doc.conclusion === 'object' ? doc.conclusion : null;
    if (conclusion) {
      if (typeof conclusion.lead === 'string' && conclusion.lead.trim()) parts.push(conclusion.lead.trim());
      if (Array.isArray(conclusion.points)) {
        for (const point of conclusion.points) {
          if (typeof point === 'string' && point.trim()) parts.push(point.trim());
        }
      }
    }
    if (doc.table && Array.isArray(doc.table.rows)) {
      for (const row of doc.table.rows) {
        if (!Array.isArray(row)) continue;
        const cells = row.filter((cell) => typeof cell === 'string' && cell.trim()).map((cell) => cell.trim());
        if (cells.length > 0) parts.push(cells.join('，'));
      }
    }
  }
  return parts.join(' ').trim();
}

/** 把一段文本压成适合电话口播的单行短句，并按 Unicode 码点截断。 */
export function speakable(text, maxChars = 120) {
  let value = typeof text === 'string' ? text : '';
  const persona = personaSpokenText(value);
  if (persona) value = persona;
  value = value
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_>#|~]/g, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(value);
  const limit = Math.max(1, Math.trunc(maxChars));
  if (chars.length > limit) {
    value = `${chars.slice(0, Math.max(1, limit - 1)).join('')}…`;
  }
  return value;
}

function extractJson(text) {
  let payload = String(text ?? '').trim();
  const fenced = payload.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) payload = fenced[1].trim();
  const start = payload.indexOf('{');
  const end = payload.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  try {
    const value = JSON.parse(payload.slice(start, end + 1));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * 解析客户对话轮次的 JSON 输出 {reply,end,transfer}；解析失败时把纯文本当作回复、end=false，
 * 空回复抛错让上层走兜底。口播稿始终经过可读化与长度截断。
 * transfer 仅接受 1–10 位纯数字分机号，其余一律视为空串（不转接）。
 */
export function parseReply(text, maxChars) {
  const raw = String(text ?? '').trim();
  if (!raw) throw new Error('AI 没有返回回复。');
  const json = extractJson(raw);
  let reply = json && typeof json.reply === 'string' ? json.reply : raw;
  let end = Boolean(json && json.end === true);
  let transfer = '';
  if (json && (typeof json.transfer === 'string' || typeof json.transfer === 'number')) {
    const candidate = String(json.transfer).trim();
    if (/^\d{1,10}$/.test(candidate)) transfer = candidate;
  }
  reply = speakable(reply, maxChars);
  if (!reply) throw new Error('AI 没有返回有效回复。');
  return { reply, end, transfer };
}

/**
 * 解析通话概要 JSON。need 必须是布尔值；其余字段缺失/类型不符时回退空值，不猜测。
 * @throws {Error} 不是 JSON 对象或 need 非法（调用方据此把通话记为 failed）。
 */
export function parseSummary(text) {
  const data = extractJson(text);
  if (!data) throw new Error('概要输出不是合法 JSON 对象。');
  if (typeof data.need !== 'boolean') throw new Error('概要缺少布尔值 need。');
  const str = (value, max = 500) => (typeof value === 'string' ? Array.from(value.replace(/\s+/g, ' ').trim()).slice(0, max).join('') : '');
  const list = (value, maxItems = 10, max = 300) => (Array.isArray(value)
    ? value.map((item) => str(item, max)).filter(Boolean).slice(0, maxItems)
    : []);
  const urgency = ['low', 'normal', 'high'].includes(data.urgency) ? data.urgency : null;
  return {
    need: data.need,
    callerName: str(data.callerName, 80) || null,
    organization: str(data.organization, 120) || null,
    request: str(data.request, 300),
    details: list(data.details),
    urgency,
    callback: str(data.callback, 160) || null,
    commitments: list(data.commitments),
  };
}

/**
 * 解析 AI 客户记忆整理输出 {memory, notes}。
 * 整理结果会直接进入后续电话接待的 system 提示词，因此必须严格校验：
 * 非空、逐行清理多余空白、不能超过注入预算；超限时明确失败，不悄悄截断丢信息。
 * @param {string} text 模型原始输出。
 * @param {number} maxChars 整理后允许的最大字数（Unicode 码点）。
 * @returns {{ text: string, notes: string[] }} 整理后的记忆正文与简短整理说明。
 */
export function parseOrganizedMemory(text, maxChars) {
  const data = extractJson(text);
  if (!data) throw new Error('整理结果不是合法 JSON 对象。');
  const raw = typeof data.memory === 'string' ? data.memory : '';
  const memory = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  if (!memory) throw new Error('整理结果没有有效内容。');
  const limit = Math.max(1, Math.trunc(Number(maxChars) || 0));
  const chars = Array.from(memory).length;
  if (chars > limit) throw new Error(`整理结果有 ${chars} 字，超过 ${limit} 字上限，请重试。`);
  const notes = Array.isArray(data.notes)
    ? data.notes
      .filter((item) => typeof item === 'string')
      .map((item) => Array.from(item.replace(/\s+/g, ' ').trim()).slice(0, 60).join(''))
      .filter(Boolean)
      .slice(0, 4)
    : [];
  return { text: memory, notes };
}

/** 生成客户来电的上下文与固定规则拼接后的 system 提示词。 */
export function buildCustomerSystemPrompt(config, memoryBlock) {
  let constraints = AI_FIXED_CONSTRAINTS.replace('{maxChars}', String(config.aiReplyMaxChars));
  // 把当前转接开关/白名单告诉模型，避免它对不允许的分机先口头答应再被系统拒绝。
  const allowlist = parseTransferTargets(config.aiTransferTargets);
  if (config.aiTransferEnabled === false) {
    constraints += '\n当前系统不允许转接分机，transfer 必须始终为空字符串 ""。';
  } else if (allowlist.length > 0) {
    constraints += `\n当前只允许转接以下分机：${allowlist.join('、')}；其他分机 transfer 必须为空字符串 ""。`;
  }
  const parts = [
    String(config.aiReceptionPrompt || '').trim(),
    constraints,
  ];
  if (memoryBlock) parts.push(memoryBlock);
  return parts.filter(Boolean).join('\n\n');
}

/**
 * 生成客户短信 AI 回复的 system 提示词：复用同一份助理设定，但改用纯文本约束，
 * 并以 smsMaxChars 兜底，保证模型输出在发送前不会超过短信通道长度上限。
 */
export function buildCustomerSmsSystemPrompt(config, memoryBlock) {
  const replyLimit = Number(config.aiSmsReplyMaxChars) || 300;
  const smsLimit = Number(config.smsMaxChars) || 1000;
  const maxChars = Math.max(1, Math.min(replyLimit, smsLimit));
  const constraints = AI_SMS_FIXED_CONSTRAINTS.replace('{maxChars}', String(maxChars));
  const parts = [
    String(config.aiReceptionPrompt || '').trim(),
    constraints,
  ];
  if (memoryBlock) parts.push(memoryBlock);
  return parts.filter(Boolean).join('\n\n');
}

/** 供 llm.stream 使用的无身份 user 文本消息（RequestUserInput）。 */
export function textMessage(role, text) {
  return { role, content: [{ type: 'text', text: String(text) }] };
}

/**
 * 把本通已有轮次转换为 LLM 对话历史。
 *
 * DSH 的 llm.stream() 会把 assistant 消息当作持久 Message：运行时为过滤跨适配器
 * 回放数据直接读取 message.source.replayState，缺少 source 会抛 TypeError。
 * 因此 AI 助手轮次必须带上 id 与 model 来源（provider/model 取实际使用的路由），
 * 不能像 user 输入那样只给 role/content。
 *
 * @param {Array<{ role: string, text?: string }>} turns 通话轮次。
 * @param {{ provider: string, model: string }} route 生成助手回复时使用的模型路由。
 * @returns {Array<object>} llm.stream() 可接受的 RequestMessage[]。
 */
export function turnsToMessages(turns, route) {
  const messages = [];
  const provider = typeof route?.provider === 'string' ? route.provider : '';
  const model = typeof route?.model === 'string' ? route.model : '';
  for (const turn of Array.isArray(turns) ? turns : []) {
    if (turn?.role === 'caller' && turn.text) messages.push(textMessage('user', turn.text));
    else if (turn?.role === 'ai' && turn.text) {
      if (!provider || !model) throw new Error('AI 对话历史缺少模型路由，无法构造助手消息。');
      messages.push({
        id: crypto.randomUUID(),
        role: 'assistant',
        content: [{ type: 'text', text: String(turn.text) }],
        source: { kind: 'model', provider, model },
      });
    }
  }
  return messages;
}
