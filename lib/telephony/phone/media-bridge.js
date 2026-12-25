// 浏览器实时软电话的 WebSocket 音频桥。
//
// 协议：客户端与服务端都发送 JSON 文本帧：
//   { type: 'audio', callId, pcm: '<base64 8kHz s16le mono PCM>' }
// 服务端收到客户端音频后交给 SipNotifier.sendCallAudio() 编码为 PCMU 发到
// RTP；SipNotifier 的 call-audio 事件再广播给所有已连接页面。WebSocket 升级
// 路由由 DSH WebServer 的认证策略保护（只放行已登录的 owner Peer）。
// 该模块不保存音频、不写磁盘，连接断开或插件卸载时立即释放。

import { WebSocket, WebSocketServer } from 'ws';

import { errorText } from '../../core/errors/error-text.js';

export const MEDIA_WS_PATH = '/api/sip-notify/media';

export class CallMediaBridge {
  /**
   * @param {{ notifier: object, log?: (message: string) => void }} deps 依赖。
   */
  constructor({ notifier, log = () => {} }) {
    this._notifier = notifier;
    this._log = log;
    this._sockets = new Set();
    // HTTP 长轮询音频队列：按通话保存最多 150 帧（约 3 秒）已解码 PCM，
    // 页面通过 GET /api/sip-notify/audio/recv 取走；不落盘。
    this._queues = new Map();
    this._waiters = new Map();
    this._closed = false;
    // 合法音频帧最多 64 KiB PCM（Base64 后约 87 KiB）；限制单条消息大小，
    // 防止异常或恶意的超大 WebSocket 帧把整个 JSON 留在内存里。
    this._wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 256 * 1024 });
    this._wss.on('connection', (ws) => this._onConnection(ws));
    this._onAudio = ({ callId, pcm }) => {
      this.broadcastAudio(callId, pcm);
      this._pushAudio(callId, pcm);
    };
    // 挂断后不能再保留该通话的排队长轮询音频，也要立刻唤醒挂起请求，
    // 否则每次通话都会在 _queues 留下一个永久 key（AI 接听可能根本不轮询）。
    this._onLiveCall = (call) => {
      if (call?.state === 'ended' && typeof call.callId === 'string' && call.callId) {
        this.dropCall(call.callId);
      }
    };
    this._notifier.on('call-audio', this._onAudio);
    this._notifier.on('live-call', this._onLiveCall);
  }

  _pushAudio(callId, pcm) {
    const chunk = Buffer.from(pcm);
    const waiters = this._waiters.get(callId);
    if (waiters && waiters.length > 0) {
      const resolve = waiters.shift();
      if (waiters.length === 0) {
        this._waiters.delete(callId);
      }
      resolve(chunk);
      return;
    }
    let queue = this._queues.get(callId);
    if (!queue) {
      queue = [];
      this._queues.set(callId, queue);
    }
    queue.push(chunk);
    if (queue.length > 150) {
      queue.shift();
    }
  }

  /**
   * 立即结束某通实时通话的音频排队：丢弃待取 PCM，并让等待中的长轮询返回空。
   * @param {string} callId 通话标识。
   * @returns {void}
   */
  dropCall(callId) {
    this._queues.delete(callId);
    const waiters = this._waiters.get(callId);
    if (!waiters) {
      return;
    }
    // finish() 会自行从原数组移除并清除超时定时器，这里遍历副本避免边删边迭代。
    for (const finish of [...waiters]) {
      finish(null);
    }
  }

  /**
   * 把浏览器通过 HTTP POST 送来的 PCM 交给 notifier；返回是否找到活动通话。
   * @param {string} callId 通话标识。
   * @param {Buffer} pcm 8 kHz 单声道 s16le PCM。
   * @returns {boolean} 通话存在且 active 时为 true。
   */
  sendPcm(callId, pcm) {
    return this._notifier.sendCallAudio(callId, pcm);
  }

  /**
   * 长轮询取下一帧入站 PCM；没有音频时等待 timeoutMs 后返回 null。
   * @param {string} callId 通话标识。
   * @param {number} [timeoutMs=1500] 最长等待时间。
   * @returns {Promise<Buffer|null>} 一帧 8 kHz s16le PCM，或 null。
   */
  async receive(callId, timeoutMs = 1500) {
    const queue = this._queues.get(callId);
    if (queue && queue.length > 0) {
      const chunk = queue.shift();
      if (queue.length === 0) {
        this._queues.delete(callId);
      }
      return chunk;
    }
    return await new Promise((resolve) => {
      let waiters = this._waiters.get(callId);
      if (!waiters) {
        waiters = [];
        this._waiters.set(callId, waiters);
      }
      let settled = false;
      const finish = (chunk) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        const index = waiters.indexOf(finish);
        if (index >= 0) {
          waiters.splice(index, 1);
        }
        if (waiters.length === 0) {
          this._waiters.delete(callId);
        }
        resolve(chunk);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      waiters.push(finish);
    });
  }

  /**
   * 长轮询批量取 PCM：等待首帧（最多 timeoutMs），随后把队列里已有的帧
   * 一并取走（最多 maxChunks 帧），减少 HTTP 往返次数并为浏览器提供预缓冲。
   * @param {string} callId 通话标识。
   * @param {{ maxChunks?: number, timeoutMs?: number }} [options] 批量与等待选项。
   * @returns {Promise<Buffer[]>} 0 到 maxChunks 帧 PCM。
   */
  async receiveBatch(callId, { maxChunks = 5, timeoutMs = 1000 } = {}) {
    const limit = Math.max(1, Math.min(20, Number.isFinite(maxChunks) ? Math.trunc(maxChunks) : 5));
    const first = await this.receive(callId, timeoutMs);
    if (!first) {
      return [];
    }
    const chunks = [first];
    const queue = this._queues.get(callId);
    if (queue) {
      while (chunks.length < limit && queue.length > 0) {
        chunks.push(queue.shift());
      }
      if (queue.length === 0) {
        this._queues.delete(callId);
      }
    }
    return chunks;
  }

  _onConnection(ws) {
    this._sockets.add(ws);
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        return;
      }
      try {
        const message = JSON.parse(data.toString());
        if (
          message?.type === 'audio'
          && typeof message.callId === 'string'
          && typeof message.pcm === 'string'
        ) {
          const pcm = Buffer.from(message.pcm, 'base64');
          if (pcm.length > 0 && pcm.length <= 64 * 1024) {
            this._notifier.sendCallAudio(message.callId, pcm);
          }
        }
      } catch (error) {
        this._log(`实时音频消息无效：${errorText(error)}`);
      }
    });
    const remove = () => this._sockets.delete(ws);
    ws.on('close', remove);
    ws.on('error', remove);
  }

  /**
   * 处理 WebServer 的 upgrade 事件；由 index.js 的精确升级路由调用。
   * @param {import('node:http').IncomingMessage} req 请求。
   * @param {import('node:stream').Duplex} socket 原始套接字。
   * @param {Buffer} head 已读取的头部字节。
   * @returns {void}
   */
  handleUpgrade(req, socket, head) {
    this._wss.handleUpgrade(req, socket, head, (ws) => {
      this._wss.emit('connection', ws, req);
    });
  }

  /**
   * 把 Host 解码出的 8k PCM16 广播给所有已连接页面；背压过大时丢弃旧音频，
   * 避免慢客户端把内存拖垮。
   * @param {string} callId 通话标识。
   * @param {Buffer|Uint8Array} pcm 8 kHz 单声道 s16le PCM。
   * @returns {void}
   */
  broadcastAudio(callId, pcm) {
    if (this._sockets.size === 0) {
      return;
    }
    let payload;
    try {
      payload = JSON.stringify({
        type: 'audio',
        callId,
        pcm: Buffer.from(pcm).toString('base64'),
      });
    } catch {
      return;
    }
    for (const ws of this._sockets) {
      if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 512 * 1024) {
        try {
          ws.send(payload);
        } catch {
          // 连接可能正在关闭；close/error 事件会负责移除。
        }
      }
    }
  }

  /**
   * 广播一个非音频事件（例如状态变化），让面板无需等待轮询。
   * @param {object} event 可 JSON 序列化的事件。
   * @returns {void}
   */
  broadcastEvent(event) {
    if (this._sockets.size === 0) {
      return;
    }
    let payload;
    try {
      payload = JSON.stringify(event);
    } catch {
      return;
    }
    for (const ws of this._sockets) {
      if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 512 * 1024) {
        try {
          ws.send(payload);
        } catch {
          // 同上。
        }
      }
    }
  }

  /**
   * 关闭所有页面连接并解绑 notifier 监听；可重复调用。
   * @returns {void}
   */
  close() {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this._notifier.off('call-audio', this._onAudio);
    this._notifier.off('live-call', this._onLiveCall);
    for (const waiters of [...this._waiters.values()]) {
      // 必须走 finish(null) 而不是直接 resolve：finish 会清掉每个挂起长轮询的超时定时器，
      // 并把自己从等待数组/Map 中移除，避免卸载后定时器仍持有闭包。
      for (const finish of [...waiters]) {
        finish(null);
      }
    }
    this._waiters.clear();
    this._queues.clear();
    for (const ws of this._sockets) {
      try {
        // 卸载插件时立即断开页面连接，不等待浏览器回关闭帧，否则 WebSocketServer 会一直持有套接字。
        ws.terminate();
      } catch {
        // 忽略关闭时的传输错误。
      }
    }
    this._sockets.clear();
    this._wss.close();
  }
}
