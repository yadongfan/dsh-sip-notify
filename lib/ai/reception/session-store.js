// AI 会话本地存储：客户会话（线程，含通话与短信往来 sms）、每次通话（含逐轮文字/概要）、长期记忆（手记与 AI 整理档案）与机主任务记录。
// 仅保存文字；不保存音频、口令或完整号码。写入串行化，失败只记日志，不回滚已发生的通话或短信。

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { errorText } from '../../core/errors/error-text.js';

function defaultAiSessionFile() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'logs', 'sip-notify-ai-sessions.json');
}

function emptyData() {
  return { version: 1, threads: [], ownerSessionId: '' };
}

function clone(value) {
  return structuredClone(value);
}

const SMS_ROLES = new Set(['caller', 'ai', 'system']);

// 短信记录只保留轻量文字字段；旧文件没有 sms 字段时补空数组，损坏条目直接丢弃。
function normalizeSmsList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item) => (
    item && typeof item.id === 'string' && item.id
    && typeof item.text === 'string' && item.text.trim()
    && SMS_ROLES.has(item.role)
  )).map((item) => ({
    id: item.id,
    role: item.role,
    text: item.text.trim(),
    at: typeof item.at === 'string' ? item.at : '',
    source: typeof item.source === 'string' ? item.source : '',
  }));
}

export class AiSessionStore {
  constructor({ getConfig = () => ({}), log = () => {}, file = '' } = {}) {
    this._getConfig = getConfig;
    this._log = log;
    this._file = file || defaultAiSessionFile();
    this._data = emptyData();
    this._loaded = null;
    this._revision = 0;
    this._tail = Promise.resolve();
  }

  async load() {
    if (!this._loaded) {
      this._loaded = (async () => {
        try {
          const raw = await fs.readFile(this._file, 'utf8');
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && Array.isArray(parsed.threads)) {
            this._data = {
              version: 1,
              threads: parsed.threads
                .filter((item) => item && typeof item.key === 'string'
                  && (Array.isArray(item.calls) || Array.isArray(item.sms)))
                .map((item) => ({
                  ...item,
                  calls: Array.isArray(item.calls) ? item.calls : [],
                  memories: Array.isArray(item.memories) ? item.memories : [],
                  sms: normalizeSmsList(item.sms),
                })),
              ownerSessionId: typeof parsed.ownerSessionId === 'string' ? parsed.ownerSessionId : '',
            };
          }
        } catch (error) {
          if (error?.code !== 'ENOENT') this._log(`读取 AI 会话存储失败，将使用空数据：${errorText(error)}`);
        }
        this._revision += 1;
        return this._data;
      })();
    }
    return this._loaded;
  }

  /** 返回可安全序列化的快照（不暴露内部引用）。 */
  snapshot() {
    return clone(this._data);
  }

  /**
   * 只读访问内存会话数据；面板分页只取需要的线程和通话，不整份 structuredClone。
   * @param {(data: object) => unknown} visitor 同步只读访问函数。
   * @returns {Promise<unknown>} visitor 的返回值。
   */
  async inspect(visitor) {
    const data = await this.load();
    return visitor(data);
  }

  /** 会话数据版本号；载入或任一变更落盘后递增。 */
  get revision() {
    return this._revision;
  }

  /**
   * 串行执行一次读改写并落盘；fn 返回的 Promise 会先等待完成。fn 的错误向上抛出。
   * @param {(data: object, config: object) => (unknown|Promise<unknown>)} fn 修改函数。
   */
  mutate(fn) {
    const run = async () => {
      await this.load();
      let config = {};
      try {
        config = this._getConfig() || {};
      } catch {
        config = {};
      }
      const result = await fn(this._data, config);
      this._prune(config);
      await this._persist();
      this._revision += 1;
      return result;
    };
    const next = this._tail.then(run, run);
    this._tail = next.then(() => {}, () => {});
    return next;
  }

  _prune(config) {
    const days = Number.isFinite(Number(config.aiSessionRetentionDays))
      ? Math.max(1, Math.trunc(Number(config.aiSessionRetentionDays)))
      : 30;
    const maxRecords = Number.isFinite(Number(config.aiSessionMaxRecords))
      ? Math.max(20, Math.trunc(Number(config.aiSessionMaxRecords)))
      : 200;
    const cutoff = Date.now() - days * 24 * 3600 * 1000;
    const all = [];
    for (const thread of this._data.threads) {
      for (const call of thread.calls) all.push({ thread, call });
    }
    all.sort((a, b) => String(b.call.startedAt || '').localeCompare(String(a.call.startedAt || '')));
    const kept = new Set();
    for (let index = 0; index < all.length; index += 1) {
      const { call } = all[index];
      const active = call.status === 'talking';
      const time = Date.parse(call.startedAt || '') || 0;
      if (active || (index < maxRecords && time >= cutoff)) kept.add(call);
    }
    for (const thread of this._data.threads) {
      thread.calls = thread.calls.filter((call) => kept.has(call));
      // 短信按同一保留天数清理，并限制每个会话最多保留 100 条，避免文件无界增长。
      const sms = Array.isArray(thread.sms) ? thread.sms : [];
      const keptSms = sms.filter((item) => (Date.parse(item.at || '') || 0) >= cutoff);
      thread.sms = keptSms.length > 100 ? keptSms.slice(keptSms.length - 100) : keptSms;
    }
    this._data.threads = this._data.threads.filter((thread) => (
      thread.calls.length > 0 || thread.memories.length > 0 || thread.sms.length > 0
    ));
  }

  async _persist() {
    const dir = path.dirname(this._file);
    const tmp = `${this._file}.${process.pid}.tmp`;
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(tmp, JSON.stringify(this._data), 'utf8');
      await fs.rename(tmp, this._file);
    } catch (error) {
      this._log(`写入 AI 会话存储失败：${errorText(error)}`);
      try {
        await fs.rm(tmp, { force: true });
      } catch {
        // 临时文件清理失败不影响通话。
      }
    }
  }

  async dispose() {
    try {
      await this._tail;
    } catch {
      // 串行队列自身已吞掉错误。
    }
  }
}

/** 找线程，不存在时创建。线程 key 只由调用方传入经规范化的对端标识。 */
export function ensureThread(data, { key, displayName = '', kind = 'customer' }) {
  let thread = data.threads.find((item) => item.key === key);
  const now = new Date().toISOString();
  if (!thread) {
    thread = {
      key,
      displayName: String(displayName || key),
      kind,
      profile: { name: '', organization: '' },
      createdAt: now,
      lastCallAt: now,
      unread: false,
      memories: [],
      calls: [],
      sms: [],
    };
    data.threads.push(thread);
  } else if (displayName && (thread.displayName === thread.key || !thread.displayName)) {
    thread.displayName = String(displayName);
  }
  return thread;
}

export function findCall(data, callId) {
  for (const thread of data.threads) {
    const call = thread.calls.find((item) => item.id === callId);
    if (call) return { thread, call };
  }
  return null;
}

export function unreadCount(data) {
  let count = 0;
  for (const thread of data.threads) {
    for (const call of thread.calls) {
      if (call.unread) count += 1;
    }
  }
  return count;
}

export function refreshThreadUnread(thread) {
  thread.unread = thread.calls.some((call) => call.unread === true);
  let last = thread.calls.reduce((max, call) => {
    const time = String(call.startedAt || '');
    return time > max ? time : max;
  }, '');
  for (const sms of Array.isArray(thread.sms) ? thread.sms : []) {
    const time = String(sms?.at || '');
    if (time > last) last = time;
  }
  if (last) thread.lastCallAt = last;
}

export function newId() {
  return crypto.randomUUID();
}
