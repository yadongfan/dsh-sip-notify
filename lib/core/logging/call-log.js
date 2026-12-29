// 呼叫/短信记录日志模块：把呼叫元数据、短信记录与 AI 通话内容追加为 JSON Lines 文件。
//
// 职责与边界：
// - 呼叫记录包含类型、结果、时间、时长、收件人别名、codec/RTP 统计、错误文本；
//   实时通话另含挂断诊断（endedReason/byeStatus/byeVia/byeError/byeTarget/byeRouteCount）；
//   AI 通话附带播报原文 broadcastText 与对方回复转写 transcript。短信记录包含方向、
//   对端 SIP 用户、正文与状态。普通通知、确认与审批电话不记录口播正文或转写；
//   任何模式都不记录原始音频、密码或完整号码。
// - 默认开启；目标文件来自 normalizeConfig() 解析后的 callLogFile（用户留空时
//   已回退为 DSH 数据目录下的默认绝对路径）。每次 record() 都重新读取 volatile
//   配置，不缓存 apply() 时的路径；callLogEnabled=false 或路径为空时跳过。
// - 写入按实例串行排队，避免并发行交错；写入失败只通过 log 警告，绝不向
//   呼叫主流程抛出，也不改变通话结果。
// - dispose() 先等待已入队记录写完，再拒绝后续写入；运行状态仍然只在内存中，
//   日志文件只是用户显式配置的追加记录。

import fs from 'node:fs/promises';
import path from 'node:path';

import { errorText } from '../errors/error-text.js';

// Host 侧精确 Fetch 路由：客户端面板用相对路径 `api/sip-notify/calls` 读取最近记录。
export const CALL_LOG_ROUTE = '/api/sip-notify/calls';
// 只读日志尾部，避免日志长期增长后一次读入整个文件；分页时按块向前扫描，
// 翻到更早记录也不会把整个 JSONL 文件读进内存。
const READ_TAIL_BYTES = 512 * 1024;
const READ_PAGE_MAX_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

/**
 * 合并同一短信 id 的多条日志记录。入参是日志尾部反向读取的结果（最新在前）：
 * 首次见到的记录视为最新状态/原因，后续旧记录只补全缺失或空字符串字段
 * （回执更新记录通常 text 为空、可能没有 peer），并保留更早的原始消息时间，
 * 避免已发送气泡因回执到达而跳位。返回结果按原消息时间倒序（最新在前），
 * 与 readRecent/readMessages 既有顺序保持一致。
 * @param {object[]} records 最新在前的短信记录。
 * @returns {object[]} 合并后的短信记录。
 */
export function mergeSmsRecords(records) {
  const merged = [];
  const byId = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || typeof record !== 'object') {
      continue;
    }
    const id = typeof record.id === 'string' ? record.id : '';
    if (!id) {
      // 没有 id 的旧记录无法可靠关联，原样保留。
      merged.push({ ...record });
      continue;
    }
    const existing = byId.get(id);
    if (!existing) {
      const copy = { ...record };
      byId.set(id, copy);
      merged.push(copy);
      continue;
    }
    for (const [key, value] of Object.entries(record)) {
      if (key === 'status') {
        // 状态以最新记录为准；最新记录缺失状态字段时才从旧记录补全。
        if (existing.status === undefined || existing.status === null || existing.status === '') {
          if (value !== undefined && value !== null && value !== '') {
            existing.status = value;
          }
        }
        continue;
      }
      if (key === 'reason') {
        // 最新记录若未带 reason 字段才回退旧记录；显式空串代表最新状态没有原因。
        if (!Object.hasOwn(existing, 'reason') && value !== undefined) {
          existing.reason = value;
        }
        continue;
      }
      if (existing[key] === undefined || existing[key] === null || existing[key] === '') {
        if (value !== undefined && value !== null && value !== '') {
          existing[key] = value;
        }
      }
    }
    // 原始消息时间取更早的一条，回执时间不会让消息在列表中移位。
    if (record.timestamp && (!existing.timestamp
      || String(record.timestamp) < String(existing.timestamp))) {
      existing.timestamp = record.timestamp;
    }
  }
  return merged.sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
}

export class CallLogger {
  /**
   * 创建呼叫日志器；不读取配置、不创建目录或文件。
   * @param {object} options 构造选项。
   * @param {() => object} options.getConfig 每次写入前读取并规范化当前配置。
   * @param {(message: string) => void} [options.log] 诊断日志回调，默认丢弃。
   */
  constructor({ getConfig, log = () => {} }) {
    this._getConfig = getConfig;
    this._log = log;
    // 所有写入串到同一个 Promise 链上，保证同一实例的记录顺序与整行写入。
    this._queue = Promise.resolve();
    this._disposed = false;
  }

  /**
   * 追加一条呼叫记录。立即返回 Promise，调用方可以不等待；Promise 永不 reject。
   * @param {object} entry 已由调用方挑选并脱敏的呼叫元数据。
   * @returns {Promise<void>} 本条记录处理完成（写入、跳过或失败）后 resolve。
   * @sideEffect 可能创建父目录并追加文件；失败只记日志。
   */
  record(entry) {
    // 即使前面的写入异常也不阻断后续记录；回调内部再次兜底，确保队列不进入 rejected 状态。
    const task = this._queue.then(async () => {
      if (this._disposed) {
        return;
      }
      try {
        const config = this._getConfig();
        const file = config.callLogFile;
        if (config.callLogEnabled === false || !file) {
          return;
        }
        await fs.mkdir(path.dirname(file), { recursive: true });
        // 每条记录单独一行，便于 grep、jq 或按行读取；mode 只在创建新文件时生效。
        const line = `${JSON.stringify(entry)}\n`;
        await fs.appendFile(file, line, { encoding: 'utf8', mode: 0o600 });
      } catch (error) {
        this._log(`呼叫日志写入失败：${errorText(error)}`);
      }
    });
    this._queue = task;
    return task;
  }

  /**
   * 等待已入队的全部写入完成。
   * @returns {Promise<void>} 队列清空后 resolve；写入错误已在 record() 内吞掉。
   */
  async flush() {
    await this._queue;
  }

  /**
   * 读取最近的呼叫记录供左侧面板展示。先等待已入队的写入完成，再从文件尾部
   * 读取有限字节，按行解析并返回最新在前的记录；日志文件很大时只读最近一段。
   * @param {{ limit?: number, event?: string }} [options] 最多返回的记录条数（默认 100）与事件类型（默认 call）。
   * @returns {Promise<{ enabled: boolean, file?: string, records: object[], truncated: boolean }>} 面板数据。
   * @throws {Error} 配置无效或日志文件不可读时抛出；文件不存在视为空记录。
   * @sideEffect 读取配置与日志文件，不修改文件。
   */
  async readRecent({ limit = 100, event = 'call' } = {}) {
    const page = await this.readPage({ limit, event, scanBytes: READ_TAIL_BYTES });
    if (!page.enabled) {
      return { enabled: false, records: [], truncated: false };
    }
    if (!page.file) {
      return { enabled: true, records: [], truncated: false };
    }
    return {
      enabled: true,
      file: page.file,
      records: page.records,
      truncated: page.truncated,
    };
  }

  /**
   * 按最新在前的顺序读取一页日志：从文件末尾按块向前扫描，避免长日志整文件载入。
   * offset 用于“加载更多”，offset=0 等价于原来的最近记录读取。
   * @param {{ limit?: number, offset?: number, event?: string, scanBytes?: number }} [options] 分页参数。
   * @returns {Promise<{ enabled: boolean, file?: string, records: object[], truncated: boolean, offset: number, limit: number, hasMore: boolean }>} 分页结果。
   */
  async readPage({
    limit = 100,
    offset = 0,
    event = 'call',
    scanBytes = READ_PAGE_MAX_BYTES,
  } = {}) {
    await this.flush();
    const config = this._getConfig();
    const file = config.callLogFile;
    const max = Number.isInteger(limit) && limit > 0 ? limit : 100;
    const startOffset = Number.isInteger(offset) && offset > 0 ? offset : 0;
    if (config.callLogEnabled === false || !file) {
      return { enabled: false, records: [], truncated: false, offset: startOffset, limit: max, hasMore: false };
    }
    let handle;
    try {
      handle = await fs.open(file, 'r');
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new Error('呼叫日志路径不是普通文件。');
      }
      const wanted = startOffset + max + 1;
      const budget = Math.min(
        READ_PAGE_MAX_BYTES,
        Number.isFinite(scanBytes) && scanBytes > 0 ? Math.trunc(scanBytes) : READ_TAIL_BYTES,
      );
      const records = [];
      let position = stat.size;
      let scanned = 0;
      let prefix = Buffer.alloc(0);
      let reachedStart = stat.size === 0;
      const collect = (text) => {
        // 每个块里完整行仍按从旧到新排列；反向遍历才能保持全局“最新在前”。
        for (const line of text.split('\n').reverse()) {
          if (records.length >= wanted) {
            return;
          }
          const trimmed = line.trim();
          if (!trimmed) {
            continue;
          }
          try {
            const record = JSON.parse(trimmed);
            if (record && typeof record === 'object' && record.event === event) {
              records.push(record);
            }
          } catch {
            // 忽略损坏或非 JSON 的行，不让单行损坏阻断整个面板。
          }
        }
      };
      while (position > 0 && records.length < wanted) {
        const remainingBudget = budget - scanned;
        if (remainingBudget <= 0) {
          break;
        }
        const length = Math.min(READ_CHUNK_BYTES, remainingBudget, position);
        const start = position - length;
        // FileHandle.read 允许短读（返回的 bytesRead 小于请求长度）；循环补齐本次块，
        // 避免把未读取的缓冲区字节当日志解析或悄悄丢掉跨块的行。
        const buffer = Buffer.allocUnsafe(length);
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await handle.read(buffer, filled, length - filled, start + filled);
          if (bytesRead <= 0) {
            break;
          }
          filled += bytesRead;
        }
        if (filled === 0) {
          position = 0;
          break;
        }
        const shortRead = filled < length;
        const chunk = shortRead ? buffer.subarray(0, filled) : buffer;
        scanned += filled;
        // 短读表示无法再顺序补齐这一块，保守停止继续向前扫描，防止漏掉中间字节后拼错行。
        position = shortRead ? 0 : start;
        const combined = prefix.length > 0 ? Buffer.concat([chunk, prefix]) : chunk;
        if (start === 0) {
          reachedStart = true;
          collect(combined.toString('utf8'));
          break;
        }
        const newline = combined.indexOf(0x0a);
        if (newline === -1) {
          // 整块都在同一行里，留到读前一块时再拼接；限制单行大小，避免坏了的长行占满内存。
          if (combined.length > 1024 * 1024) {
            prefix = Buffer.alloc(0);
          } else {
            prefix = combined;
          }
          continue;
        }
        collect(combined.subarray(newline + 1).toString('utf8'));
        prefix = combined.subarray(0, newline);
      }
      // 预算耗尽且连本页起始 offset 都没扫到时不报告 hasMore，避免客户端反复请求同一空页。
      const reachedOffset = records.length > startOffset;
      const hasMore = reachedOffset && (
        records.length > startOffset + max || (position > 0 && !reachedStart)
      );
      const pageRecords = records.slice(startOffset, startOffset + max);
      return {
        enabled: true,
        file,
        records: pageRecords,
        truncated: hasMore || (position > 0 && !reachedStart),
        offset: startOffset,
        limit: max,
        hasMore,
      };
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return {
          enabled: true,
          file,
          records: [],
          truncated: false,
          offset: startOffset,
          limit: max,
          hasMore: false,
        };
      }
      throw new Error(`读取呼叫日志失败：${errorText(error)}`);
    } finally {
      if (handle) {
        await handle.close().catch(() => {});
      }
    }
  }

  /**
   * 读取最近的短信记录（event: 'sms'），供通话/短信面板使用。
   * 同一 id 的发送记录与回执更新记录会合并成一条：保留最新状态/原因，并从旧记录
   * 补全正文、对端与原始时间戳。日志中一条短信可能对应多次状态更新，因此先按
   * 放大后的窗口读取原始记录再合并，避免状态更新挤掉其他会话的短信。
   * @param {{ limit?: number }} [options] 最多返回条数，默认 200。
   * @returns {Promise<{ enabled: boolean, file?: string, records: object[], truncated: boolean }>} 短信记录。
   */
  async readMessages({ limit = 200 } = {}) {
    const max = Number.isInteger(limit) && limit > 0 ? limit : 200;
    const raw = await this.readRecent({ limit: max * 4, event: 'sms' });
    if (!raw.enabled || raw.records.length === 0) {
      return { ...raw, records: [] };
    }
    const records = mergeSmsRecords(raw.records);
    const page = records.slice(0, max);
    return {
      ...raw,
      records: page,
      truncated: raw.truncated || records.length > page.length,
    };
  }

  /**
   * 当前日志文件修订标识（大小 + 修改时间），供状态接口判断是否需要刷新列表，
   * 不需要读取日志正文。关闭日志或文件不存在时返回空串。
   * @returns {Promise<string>} 修订标识。
   */
  async revision() {
    let config;
    try {
      config = this._getConfig();
    } catch {
      return '';
    }
    const file = config?.callLogFile;
    if (config?.callLogEnabled === false || !file) {
      return '';
    }
    try {
      const stat = await fs.stat(file);
      return stat.isFile() ? `${stat.size}:${stat.mtimeMs}` : '';
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return '';
      }
      return '';
    }
  }

  /**
   * 卸载清理：先等待已入队记录写完，再阻止后续写入；可重复调用。
   * @returns {Promise<void>} 清理完成（或超时前由调用方控制）后 resolve。
   */
  async dispose() {
    if (this._disposed) {
      await this.flush();
      return;
    }
    await this.flush();
    this._disposed = true;
  }
}

/**
 * 创建 Host 精确 Fetch 路由处理函数：GET /api/sip-notify/calls?limit=100。
 * 只返回元数据记录；错误以 JSON 返回，绝不让面板异常影响 Host。
 * @param {CallLogger} callLogger 共享的呼叫日志器。
 * @returns {(request: Request) => Promise<Response>} Fetch 风格处理函数。
 */
export function createCallLogHandler(callLogger) {
  return async (request) => {
    if (request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { allow: 'GET' } });
    }
    try {
      const url = new URL(request.url);
      const requested = Number.parseInt(url.searchParams.get('limit') ?? '100', 10);
      const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, 500) : 100;
      const payload = await callLogger.readRecent({ limit });
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        },
      });
    } catch (error) {
      return new Response(JSON.stringify({
        enabled: true,
        records: [],
        error: errorText(error),
      }), {
        status: 500,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        },
      });
    }
  };
}
