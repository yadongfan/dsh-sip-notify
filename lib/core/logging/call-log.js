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
// 只读日志尾部，避免日志长期增长后一次读入整个文件；超过上限时由 UI 提示截断。
const READ_TAIL_BYTES = 512 * 1024;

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
    await this.flush();
    const config = this._getConfig();
    const file = config.callLogFile;
    if (config.callLogEnabled === false || !file) {
      return { enabled: false, records: [], truncated: false };
    }
    let handle;
    try {
      handle = await fs.open(file, 'r');
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new Error('呼叫日志路径不是普通文件。');
      }
      const start = Math.max(0, stat.size - READ_TAIL_BYTES);
      const length = stat.size - start;
      const buffer = Buffer.alloc(length);
      if (length > 0) {
        await handle.read(buffer, 0, length, start);
      }
      let text = buffer.toString('utf8');
      let truncated = start > 0;
      // 从文件中间截取时第一行可能不完整，丢掉它；只有一行且没有换行时说明整段都不完整。
      if (start > 0) {
        const newline = text.indexOf('\n');
        if (newline === -1) {
          text = '';
        } else {
          text = text.slice(newline + 1);
        }
      }
      const records = [];
      for (const line of text.split('\n')) {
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
      records.reverse();
      const max = Number.isInteger(limit) && limit > 0 ? limit : 100;
      if (records.length > max) {
        truncated = true;
        records.length = max;
      }
      return { enabled: true, file, records, truncated };
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { enabled: true, file, records: [], truncated: false };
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
   * @param {{ limit?: number }} [options] 最多返回条数，默认 200。
   * @returns {Promise<{ enabled: boolean, file?: string, records: object[], truncated: boolean }>} 短信记录。
   */
  async readMessages({ limit = 200 } = {}) {
    return await this.readRecent({ limit, event: 'sms' });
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
