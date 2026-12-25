// 联系人本地存储：把「号码 → 姓名/公司/备注」保存为独立 JSON，供软电话面板
// 在拨号快捷入口、通话记录、短信会话、来电弹窗和 AI 会话中统一解析客户信息。
//
// 边界：
// - 联系人资料与 DSH profile 中的通知对象白名单分开保存，不改 recipients 配置，
//   模型仍只能使用已登记别名；已有 recipients 在状态快照中合并展示。
// - 默认落在 $DSH_HOME/logs/sip-notify-contacts.json；只保存用户明确填写的
//   联系信息，不保存通话内容、音频或凭据。
// - 写入按实例串行并采用临时文件原子替换；校验在写盘前完成，非法输入直接拒绝。

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { errorText } from '../../core/errors/error-text.js';

const SIP_USER_RE = /^[0-9A-Za-z_.+*-]{1,64}$/;
const MAX_CONTACTS = 5000;

const CONTACT_LIMITS = Object.freeze({
  number: 64,
  name: 80,
  organization: 120,
  note: 500,
});

function defaultContactFile() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'logs', 'sip-notify-contacts.json');
}

function clone(value) {
  return structuredClone(value);
}

function cleanText(value, max, label) {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value !== 'string') {
    throw new Error(`${label}必须是文本。`);
  }
  const text = value.trim();
  if (Array.from(text).length > max) {
    throw new Error(`${label}最多 ${max} 个字符。`);
  }
  return text;
}

/**
 * 校验并规范化联系人输入；调用方负责唯一性与 id 存在性判断。
 * @param {unknown} raw 用户提交的联系人字段。
 * @returns {{ id?: string, number: string, name: string, organization: string, note: string }} 规范化字段。
 */
export function normalizeContactInput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('联系人资料格式无效。');
  }
  const id = raw.id === undefined || raw.id === null ? '' : raw.id;
  if (id !== '' && (typeof id !== 'string' || id.length > 100)) {
    throw new Error('联系人标识无效。');
  }
  if (raw.number !== undefined && typeof raw.number !== 'string') {
    throw new Error('号码必须是文本。');
  }
  const number = String(raw.number ?? '').trim();
  if (!SIP_USER_RE.test(number)) {
    throw new Error('号码格式无效：只支持 SIP 用户部分字符（最长 64 个字符）。');
  }
  const name = cleanText(raw.name, CONTACT_LIMITS.name, '姓名');
  if (!name) {
    throw new Error('请填写联系人姓名。');
  }
  const organization = cleanText(raw.organization, CONTACT_LIMITS.organization, '公司/单位');
  const note = cleanText(raw.note, CONTACT_LIMITS.note, '备注');
  return { ...(id ? { id } : {}), number, name, organization, note };
}

export class ContactStore {
  /**
   * @param {{ file?: string, log?: (message: string) => void }} [options] 存储文件与诊断日志。
   */
  constructor({ file = '', log = () => {} } = {}) {
    this._file = file || defaultContactFile();
    this._log = log;
    this._data = { version: 1, contacts: [] };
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
          const contacts = Array.isArray(parsed?.contacts)
            ? parsed.contacts.filter((item) => (
              item && typeof item.id === 'string' && item.id
              && typeof item.number === 'string' && SIP_USER_RE.test(item.number)
              && typeof item.name === 'string' && item.name.trim()
            )).map((item) => ({
              id: item.id,
              number: item.number,
              name: item.name.trim(),
              organization: typeof item.organization === 'string' ? item.organization : '',
              note: typeof item.note === 'string' ? item.note : '',
              createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
              updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
            })).slice(0, MAX_CONTACTS)
            : [];
          this._data = { version: 1, contacts };
          this._revision += 1;
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            this._log(`读取联系人存储失败，将使用空数据：${errorText(error)}`);
          }
          this._revision += 1;
        }
        return this._data;
      })();
    }
    return await this._loaded;
  }

  snapshot() {
    return clone(this._data);
  }

  /**
   * 只读访问内存数据（不克隆整份联系人），供状态分页/搜索按需切片。
   * 回调必须是同步的，不能把内部引用保存到调用方长期持有。
   * @param {(data: object) => unknown} visitor 只读访问函数。
   * @returns {Promise<unknown>} visitor 的返回值。
   */
  async inspect(visitor) {
    const data = await this.load();
    return visitor(data);
  }

  /** 内存数据版本号；写入、删除或首次载入后变化，用于避免无意义地重建合并列表。 */
  get revision() {
    return this._revision;
  }

  /**
   * 列出全部联系人副本。
   * @returns {Promise<object[]>} 联系人数组。
   */
  async list() {
    await this.load();
    return clone(this._data.contacts);
  }

  _enqueue(fn) {
    const next = this._tail.then(fn, fn);
    this._tail = next.then(() => {}, () => {});
    return next;
  }

  async _persist() {
    const dir = path.dirname(this._file);
    const tmp = `${this._file}.${process.pid}.tmp`;
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(tmp, JSON.stringify(this._data, null, 2), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmp, this._file);
    } catch (error) {
      try {
        await fs.rm(tmp, { force: true });
      } catch {
        // 临时文件清理失败不覆盖原始错误。
      }
      throw new Error(`保存联系人失败：${errorText(error)}`);
    }
  }

  /**
   * 新增或更新联系人：带 id 表示编辑，不带 id 时号码必须尚未登记。
   * @param {unknown} raw 联系人输入。
   * @returns {Promise<object>} 保存后的联系人副本。
   */
  async save(raw) {
    const input = normalizeContactInput(raw);
    return await this._enqueue(async () => {
      await this.load();
      const contacts = this._data.contacts;
      const indexById = input.id ? contacts.findIndex((item) => item.id === input.id) : -1;
      if (input.id && indexById === -1) {
        throw new Error('要编辑的联系人不存在。');
      }
      const duplicate = contacts.find((item) => item.number === input.number && item.id !== input.id);
      if (duplicate) {
        throw new Error(`号码 ${input.number} 已登记给「${duplicate.name}」。`);
      }
      const now = new Date().toISOString();
      let contact;
      let previous = null;
      if (input.id) {
        const current = contacts[indexById];
        previous = current;
        contact = {
          ...current,
          number: input.number,
          name: input.name,
          organization: input.organization,
          note: input.note,
          createdAt: current.createdAt || now,
          updatedAt: now,
        };
        contacts[indexById] = contact;
      } else {
        if (contacts.length >= MAX_CONTACTS) {
          throw new Error(`联系人数量已达上限（${MAX_CONTACTS}）。`);
        }
        contact = {
          id: crypto.randomUUID(),
          number: input.number,
          name: input.name,
          organization: input.organization,
          note: input.note,
          createdAt: now,
          updatedAt: now,
        };
        contacts.push(contact);
      }
      try {
        await this._persist();
      } catch (error) {
        // 写盘失败时回滚内存改动，保持磁盘与内存一致。
        if (previous) contacts[indexById] = previous;
        else contacts.pop();
        throw error;
      }
      this._revision += 1;
      return clone(contact);
    });
  }

  /**
   * 按 id 删除联系人资料；通知对象白名单由配置单独管理，不在此处修改。
   * @param {string} id 联系人标识。
   * @returns {Promise<{ id: string }>} 被删除的联系人标识。
   */
  async remove(id) {
    if (typeof id !== 'string' || !id) {
      throw new Error('缺少联系人标识。');
    }
    return await this._enqueue(async () => {
      await this.load();
      const index = this._data.contacts.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new Error('要删除的联系人不存在。');
      }
      const [removed] = this._data.contacts.splice(index, 1);
      try {
        await this._persist();
      } catch (error) {
        this._data.contacts.splice(index, 0, removed);
        throw error;
      }
      this._revision += 1;
      return { id };
    });
  }

  async dispose() {
    await this._tail.catch(() => {});
  }
}
