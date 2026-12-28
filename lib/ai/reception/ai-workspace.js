// AI 对话工作区：把 AI 通话转写为 DSH 会话并挂到配置的工作区，
// 同时为机主任务会话提供工作区目录注册与命名辅助。
//
// 边界：
// - 只通过 ctx.get('workspaceRegistry' | 'sessionData' | 'agents' | 'sessionTitle')
//   的公开服务工作；工作区或会话服务不可用时跳过并记日志，不影响通话。
// - 客户来电只生成“导入式”转写会话（与 DSH 聊天导入同形），不挂载预设或工具，
//   不会把来电变成拥有工具权限的 agent。
// - 会话只保存文字：客户称呼/号码、来电转写与 AI 回复；不保存音频、密码或凭据。

import crypto from 'node:crypto';
import fs from 'node:fs/promises';

export const DEFAULT_AI_WORKSPACE_TITLE = 'AI 对话';
// DSH 会话标题默认上限 120 字节；留出余量，保证最长的工作区标题也能被接受。
const TITLE_MAX_BYTES = 110;
const AI_SESSION_MODEL_SOURCE = Object.freeze({ provider: 'sip-notify', model: 'ai-reception' });
const TITLE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\ufeff]/gu;
const NOTE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu;

function cleanTitlePart(value) {
  return String(value ?? '').replace(TITLE_CONTROL_RE, ' ').replace(/\s+/gu, ' ').trim();
}

function cleanNoteText(value) {
  return String(value ?? '')
    .replace(NOTE_CONTROL_RE, ' ')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

function truncateText(value, max) {
  const chars = Array.from(String(value ?? ''));
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function truncateUtf8(text, maxBytes) {
  let result = '';
  let bytes = 0;
  for (const char of Array.from(String(text ?? ''))) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes) break;
    result += char;
    bytes += size;
  }
  return result;
}

/**
 * 生成工作区里显示的 AI 会话标题：“客户名 手机号/号码”。
 * 号码尽量完整保留；名字过长时只裁剪名字。拿不到名字时退回号码本身。
 * @param {string} name 客户名/联系人名，可为空。
 * @param {string} phone 来电号码或 SIP 用户标识。
 * @returns {string} 规范化且非空的会话标题。
 */
export function buildAiSessionTitle(name, phone) {
  let displayName = cleanTitlePart(name);
  const number = cleanTitlePart(phone);
  if (displayName === number) displayName = '';
  if (displayName && number && displayName.includes(number)) {
    return truncateUtf8(displayName, TITLE_MAX_BYTES) || 'AI 会话';
  }
  if (!displayName) return truncateUtf8(number, TITLE_MAX_BYTES) || 'AI 会话';
  if (!number) return truncateUtf8(displayName, TITLE_MAX_BYTES) || 'AI 会话';
  const suffix = ` ${number}`;
  if (Buffer.byteLength(number, 'utf8') + 1 >= TITLE_MAX_BYTES) {
    return truncateUtf8(number, TITLE_MAX_BYTES);
  }
  const allowedNameBytes = TITLE_MAX_BYTES - Buffer.byteLength(suffix, 'utf8');
  return `${truncateUtf8(displayName, allowedNameBytes)}${suffix}`;
}

function eventTime(value, fallback) {
  const parsed = Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : fallback;
}

const CALL_STATUS_LABELS = Object.freeze({
  need: '需要跟进',
  'no-need': '无需求',
  handled: '已处理',
  failed: '失败',
  done: '已完成',
  talking: '通话中',
});

function formatRecordTime(value) {
  const parsed = Date.parse(String(value ?? ''));
  if (!Number.isFinite(parsed)) return '';
  try {
    return new Date(parsed).toLocaleString('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return new Date(parsed).toISOString();
  }
}

/**
 * 生成通话记录头，随会话文本一起保存，便于在工作区里回看通话结果与失败原因。
 * @param {object} call 通话记录。
 * @returns {string} 单段说明文字；缺少通话信息时返回空字符串。
 */
export function buildAiCallNote(call) {
  if (!call || typeof call !== 'object') return '';
  const modeLabel = call.mode === 'owner' ? '机主来电' : '客户来电';
  const parts = [`【通话记录】${modeLabel}`];
  const when = formatRecordTime(call.startedAt);
  if (when) parts.push(when);
  const statusLabel = CALL_STATUS_LABELS[String(call.status || '')] || '';
  if (statusLabel) parts.push(`状态：${statusLabel}`);
  const extras = [];
  if (call.takenOver) extras.push('已由机主接管');
  const reason = cleanNoteText(call.summaryError || call.failure?.message || '');
  if (reason) extras.push(`说明：${truncateText(reason, 300)}`);
  const request = cleanNoteText(call.summary?.request || '');
  if (request) extras.push(`概要：${truncateText(request, 300)}`);
  return cleanNoteText([parts.join(' · '), ...extras].join('\n'));
}

/**
 * 把本次通话的 caller/ai 轮次转换成 DSH 会话种子事件。
 * 结构与 DSH 的聊天导入保持一致：每条有效发言单独成一个 turn，按真实时间顺序保留
 * 开场问候、连续 AI 提示与无客户语音的通话；可选的记录头放在最前面，方便回看与分析。
 * 只有客户话语没有回复时仍保留客户话语并以错误收尾。
 * @param {Array<{ role: string, text?: string, at?: string }>} turns 通话轮次快照。
 * @param {string} title 会话标题。
 * @param {{ now?: number, createId?: () => string, note?: string, noteAt?: string }} [options]
 *   测试可注入时间与 id；note 是通话记录头，noteAt 是它的时间。
 * @returns {Array<object>} 从 seq 0 连续编号的会话事件；没有任何记录或发言时返回空数组。
 */
export function buildAiSessionEvents(turns, title, options = {}) {
  const list = Array.isArray(turns) ? turns : [];
  const items = [];
  const note = cleanNoteText(options.note);
  if (note) items.push({ role: 'note', text: note, at: options.noteAt });
  for (const turn of list) {
    const role = String(turn?.role || '');
    const text = typeof turn?.text === 'string' ? turn.text.trim() : '';
    if (!text) continue;
    if (role === 'caller' || role === 'ai') items.push({ role, text, at: turn.at });
  }
  if (items.length === 0) return [];

  const events = [];
  const createId = typeof options.createId === 'function' ? options.createId : () => crypto.randomUUID();
  const fallbackNow = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  let clock = fallbackNow;
  const push = (event, at) => {
    clock = Math.max(clock, at);
    events.push({ ...event, seq: events.length, time: clock });
  };
  const normalizedTitle = cleanTitlePart(title);
  const last = items[items.length - 1];
  const callerUnanswered = last?.role === 'caller';
  for (const [index, item] of items.entries()) {
    const turn = index + 1;
    const step = 1;
    const at = Math.max(clock, eventTime(item.at, clock));
    push({ type: 'turn/start', data: { turn } }, at);
    push({ type: 'step/start', data: { turn, step } }, at);
    if (turn === 1) {
      // 会话恢复时 DSH 会用真实系统提示替换这个空系统节点；先占住 surface 头节点。
      push({
        type: 'system/message',
        data: {
          turn,
          step,
          message: { id: createId(), role: 'system', content: [], source: { kind: 'system-prompt' } },
        },
        surfaceOp: 'append',
      }, at);
    }
    if (item.role === 'ai') {
      push({
        type: 'assistant/message',
        data: {
          turn,
          step,
          message: {
            id: createId(),
            role: 'assistant',
            content: [{ type: 'text', text: item.text }],
            source: { kind: 'model', ...AI_SESSION_MODEL_SOURCE },
          },
          stream: [],
        },
        surfaceOp: 'append',
      }, at);
    } else {
      push({
        type: 'user/message',
        data: {
          id: createId(),
          role: 'user',
          content: [{ type: 'text', text: item.text }],
          source: { kind: 'user' },
        },
        surfaceOp: 'append',
      }, at);
    }
    push({ type: 'step/end', data: { turn, step } }, at);
    if (callerUnanswered && index === items.length - 1) {
      push({
        type: 'turn/end',
        data: {
          turn,
          reason: {
            kind: 'error',
            error: { code: 'SIP_AI_NO_REPLY', message: '这通电话没有取得 AI 回复。' },
          },
        },
      }, at);
    } else {
      push({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } }, at);
    }
    if (turn === 1 && normalizedTitle) {
      push({
        type: 'session/title',
        data: { title: normalizedTitle, messageSeqs: [], source: { kind: 'user' } },
      }, clock);
    }
  }
  return events;
}

/**
 * 判断会话是否已记在指定工作区名下（兼容只暴露 sessionIds 的旧宿主与测试替身）。
 * @param {object|null} workspace 工作区实体。
 * @param {string} sessionId 会话 id。
 * @returns {boolean} 是否已归属该工作区。
 */
export function workspaceAccountsSession(workspace, sessionId) {
  if (!workspace || !sessionId) return false;
  if (typeof workspace.accounts === 'function') {
    try {
      return workspace.accounts(sessionId) === true;
    } catch {
      // 读取失败时继续用公开的 sessionIds 判断。
    }
  }
  return Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId);
}

/**
 * 查找会话当前归属的工作区；优先用注册表索引方法，旧宿主退回列表扫描。
 * @param {object|null} registry 工作区注册表服务。
 * @param {string} sessionId 会话 id。
 * @returns {object|null} 归属的工作区；不属于任何工作区时返回 null。
 */
export function findSessionWorkspace(registry, sessionId) {
  if (!registry || !sessionId) return null;
  if (typeof registry.resolveBySession === 'function') {
    try {
      return registry.resolveBySession(sessionId) || null;
    } catch {
      // 继续用列表扫描兜底。
    }
  }
  const list = typeof registry.list === 'function' ? registry.list() : [];
  for (const workspace of Array.isArray(list) ? list : []) {
    if (workspaceAccountsSession(workspace, sessionId)) return workspace;
  }
  return null;
}

/**
 * 检查已保存的 DSH 会话是否仍然存在；服务不可用或读取失败时按存在处理，
 * 避免因为暂时拿不到索引而重复创建会话。
 * @param {object} ctx DSH 插件上下文。
 * @param {string} sessionId 会话 id。
 * @returns {Promise<boolean>} 会话是否可用。
 */
export async function sessionExists(ctx, sessionId) {
  if (!sessionId) return false;
  const sessions = ctx?.get?.('sessions');
  if (sessions && typeof sessions.get === 'function') {
    try {
      if (sessions.get(sessionId)) return true;
    } catch {
      // 继续查持久化存储。
    }
  }
  const persistence = ctx?.get?.('sessionPersistence');
  if (persistence && typeof persistence.stat === 'function') {
    try {
      if (await persistence.stat(sessionId)) return true;
      return false;
    } catch {
      return true;
    }
  }
  return true;
}

/**
 * 确保配置的目录存在并注册为 DSH 工作区（已注册时复用）。
 * @param {object} ctx DSH 插件上下文。
 * @param {string} dir 绝对目录。
 * @returns {Promise<object|null>} DSH 工作区实体；服务不可用或目录为空时返回 null。
 */
export async function ensureAiWorkspace(ctx, dir) {
  const target = String(dir || '').trim();
  const registry = ctx?.get?.('workspaceRegistry');
  if (!target || !registry || typeof registry.create !== 'function') return null;
  await fs.mkdir(target, { recursive: true });
  return await registry.create(target, DEFAULT_AI_WORKSPACE_TITLE);
}

/**
 * 把已创建/恢复的 DSH 会话挂到工作区；失败由调用方决定是否记录，不影响通话。
 * @param {object|null} workspace DSH 工作区实体。
 * @param {string} sessionId 会话 id。
 * @returns {Promise<boolean>} 工作区未提供 attachSession 时返回 false。
 */
export async function attachAiSession(workspace, sessionId) {
  if (!workspace || !sessionId || typeof workspace.attachSession !== 'function') return false;
  await workspace.attachSession(sessionId);
  return true;
}

/**
 * 读取工作区的默认主目录。
 * DSH 0.4 起 Workspace 不再直接带 path，目录挂在默认环境的资源里；
 * 旧宿主仍回退读取 workspace.path，避免把“服务形状不同”误判成目录为空。
 * @param {object} ctx DSH 插件上下文。
 * @param {object|null} workspace DSH 工作区实体。
 * @returns {string} 目录；读不到时返回空字符串。
 */
export function workspaceMainDirectory(ctx, workspace) {
  if (!workspace) return '';
  const environments = ctx?.get?.('workspaceRegistry')?.environments;
  const environmentId = workspace.defaultEnvironmentId;
  if (environmentId && typeof environments?.mainDirectory === 'function') {
    try {
      const directory = environments.mainDirectory(environmentId);
      if (typeof directory === 'string' && directory) return directory;
    } catch {
      // 环境记录不可读时按无目录处理，让调用方走既有的跳过/回退路径。
    }
  }
  return typeof workspace.path === 'string' ? workspace.path : '';
}

/**
 * 给一个新创建的 DSH 会话设置用户来源标题并固定下来，避免被自动标题覆盖。
 * 优先使用 sessionTitle 服务；服务缺失时退回直接追加 session/title 事件。
 * @param {object} ctx DSH 插件上下文。
 * @param {object} session 活动的 DSH 会话。
 * @param {string} title 展示标题。
 * @returns {boolean} 是否成功写入标题。
 */
export function renameAiSession(ctx, session, title) {
  const normalized = cleanTitlePart(title);
  if (!session || !normalized) return false;
  const titles = ctx?.get?.('sessionTitle');
  if (titles && typeof titles.rename === 'function') {
    try {
      titles.rename(session, normalized);
      return true;
    } catch {
      // 继续尝试直接写入标题事件，避免服务异常时完全没有标题。
    }
  }
  if (typeof session.append !== 'function') return false;
  try {
    session.append('session/title', {
      title: normalized,
      messageSeqs: [],
      source: { kind: 'user' },
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 把客户 AI 通话写入配置的 DSH 工作区，返回新会话 id。
 * @param {{ ctx: object, config: object, title: string, turns: Array<object>, note?: string, noteAt?: string, log?: (message: string) => void }} params 写入参数。
 * @returns {Promise<string>} 新会话 id；未配置目录、服务缺失或没有任何记录时返回空字符串。
 */
export async function publishAiConversation({ ctx, config, title, turns, note = '', noteAt = '', log = () => {} }) {
  const registry = ctx?.get?.('workspaceRegistry');
  const sessionData = ctx?.get?.('sessionData');
  const agents = ctx?.get?.('agents');
  if (!registry || typeof registry.create !== 'function') return '';
  if (!sessionData || typeof sessionData.create !== 'function') return '';
  if (!agents || typeof agents.createFromData !== 'function') return '';
  const dir = String(config?.aiWorkspaceDir || '').trim();
  if (!dir) return '';
  const events = buildAiSessionEvents(turns, title, { note, noteAt });
  if (events.length === 0) return '';
  const workspace = await ensureAiWorkspace(ctx, dir);
  if (!workspace) return '';
  const workspaceDirectory = workspaceMainDirectory(ctx, workspace);
  if (!workspaceDirectory) return '';
  const sessionId = crypto.randomUUID();
  const data = await sessionData.create(sessionId, { cwd: workspaceDirectory }, { seed: events });
  const handle = await agents.createFromData(data);
  try {
    await handle?.dispose?.();
  } catch (error) {
    log(`释放 AI 对话会话失败：${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    await attachAiSession(workspace, sessionId);
  } catch (error) {
    log(`AI 对话会话已创建，但加入工作区失败：${error instanceof Error ? error.message : String(error)}`);
  }
  return sessionId;
}
