// 语音合成音频缓存：只保存已经转成电话可播格式的 PCM，避免每次接听都重新合成
// 固定问候语/等待提示语。缓存只存在 Host 内存中，不写磁盘、不记日志；容量有上限，
// 按最近使用淘汰，配置或文本变化时由调用方通过 cache key 隔离。

export class SpeechAudioCache {
  /**
   * @param {{ maxEntries?: number, maxBytes?: number }} [options] 容量上限。
   */
  constructor({ maxEntries = 16, maxBytes = 12 * 1024 * 1024 } = {}) {
    this._maxEntries = Math.max(1, Math.trunc(Number(maxEntries) || 16));
    this._maxBytes = Math.max(1, Math.trunc(Number(maxBytes) || 12 * 1024 * 1024));
    this._entries = new Map();
    this._inflight = new Map();
    this._bytes = 0;
  }

  /**
   * 命中时直接返回缓存音频；未命中时调用 create 合成一次。同一 key 的并发请求共享
   * 同一个进行中的 Promise，避免一通电话的预取与播放各自发起一次 TTS。
   * @param {string} key 由调用方生成的缓存键（包含文本与音色配置）。
   * @param {() => Promise<Buffer>} create 合成并返回 8 kHz PCM16LE 的回调。
   * @returns {Promise<Buffer>} 可播 PCM。
   */
  async get(key, create) {
    const hit = this._entries.get(key);
    if (hit) {
      // Map 插入顺序即 LRU 顺序：命中后移到末尾。
      this._entries.delete(key);
      this._entries.set(key, hit);
      return hit;
    }
    const pending = this._inflight.get(key);
    if (pending) return await pending;
    const work = (async () => {
      const pcm = await create();
      if (Buffer.isBuffer(pcm) && pcm.length > 0 && pcm.length <= this._maxBytes) {
        this._remember(key, pcm);
      }
      return pcm;
    })();
    this._inflight.set(key, work);
    try {
      return await work;
    } finally {
      if (this._inflight.get(key) === work) this._inflight.delete(key);
    }
  }

  _remember(key, pcm) {
    const previous = this._entries.get(key);
    if (previous) {
      this._entries.delete(key);
      this._bytes -= previous.length;
    }
    this._entries.set(key, pcm);
    this._bytes += pcm.length;
    while (this._entries.size > this._maxEntries || this._bytes > this._maxBytes) {
      const oldest = this._entries.keys().next().value;
      if (oldest === undefined) break;
      const removed = this._entries.get(oldest);
      this._entries.delete(oldest);
      this._bytes -= removed.length;
    }
  }

  clear() {
    this._entries.clear();
    this._bytes = 0;
  }

  get size() {
    return this._entries.size;
  }
}
