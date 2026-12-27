// SIP 通知器的无状态辅助函数：延时、超时、Expires 解析、失败描述、本机地址
// 探测、TLS 客户端选项读取与手动 CANCEL。这里不持有任何会话/注册状态。
//
// 职责与边界：
// - delay()/withTimeout() 只提供计时包装；withTimeout 只做竞速，不取消底层工作。
// - parseExpires()/describeSipFailure() 是纯解析与文案映射，不修改响应或错误对象。
// - detectLocalAddress() 临时创建 UDP socket 让内核选路，settle 后关闭；失败时
//   回退 firstLocalIPv4() 的网卡枚举，最坏返回空串，不发送任何 SIP 数据包。
// - readTlsClientOptions() 只按配置中的路径读取 CA/客户端证书/私钥到内存，返回
//   Node tls.connect 选项；不缓存结果、不记录文件内容。
// - cancelPendingInvite() 在缺少出向 CANCEL 辅助方法的 vendored 栈上尽力构造并
//   发送 CANCEL，不等待响应；失败由上层随后清理本地 SIP 栈兜底。
//
// 所有函数可被 SipNotifier 在每次操作中直接调用；本模块不主动读取或记录密码/
// 私钥内容，错误文案只拼接字段名、文件路径、错误码、SIP 状态或底层错误消息。

import dgram from 'node:dgram';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';

/**
 * 等待指定毫秒数后 resolve。
 *
 * @param {number} ms 延时毫秒数。
 * @returns {Promise<void>} 计时结束后兑现的 Promise（不可取消）。
 */
export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── 超时与计时 ──────────────────────────────────────────────────
/**
 * 给 Promise 或普通值套一个超时：到点仍未完成则以 Error(message) 拒绝。
 * finally 会清除计时器，避免正常完成后残留定时器；不会取消底层 Promise。
 *
 * @param {Promise<unknown>|unknown} promise 要等待的 Promise 或值。
 * @param {number} ms 超时毫秒数。
 * @param {string} message 超时错误文本。
 * @returns {Promise<unknown>} 与底层 Promise 同结果；超时时以 Error(message) 拒绝。
 */
export function withTimeout(promise, ms, message) {
  let timer;
  // 只有到点才 reject；无论哪边先 settle，.finally 都清掉这个定时器。
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  // Promise.resolve() 统一普通值/Thenable；.finally 在成功或失败路径都清计时器。
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

// ── 注册/呼叫响应解析 ───────────────────────────────────────────
/**
 * 从 SIP 响应中解析有效期（秒）：优先顶层 Expires 头，其次 Contact 头的
 * params.expires；只接受有限的严格正数并向下取整，否则使用 fallback。
 * 不修改响应对象。
 *
 * @param {object} response 含 headers 的 SIP 响应。
 * @param {number} fallback 找不到有效有效期时的默认秒数。
 * @returns {number} 整数秒。
 */
export function parseExpires(response, fallback) {
  const rawExpires = response?.headers?.expires;
  const topLevel = Number(Array.isArray(rawExpires) ? rawExpires[0] : rawExpires);
  if (Number.isFinite(topLevel) && topLevel > 0) {
    return Math.floor(topLevel);
  }
  const contacts = response?.headers?.contact;
  if (Array.isArray(contacts)) {
    for (const contact of contacts) {
      // Contact 可能有多个，取第一个带有效 params.expires 的；0/负数/非数字忽略。
      const value = Number(contact?.params?.expires);
      if (Number.isFinite(value) && value > 0) {
        return Math.floor(value);
      }
    }
  }
  return fallback;
}

/**
 * 把底层栈的英文失败信息（如 `Call rejected: 403 Forbidden`）转换为面向用户的
 * 中文说明；常见 SIP 状态码有专门文案，未知状态码保留数字与原因短语，
 * 非 Call rejected 形态的错误保留原始消息并加上统一前缀。
 *
 * @param {unknown} error 捕获到的错误或错误消息。
 * @returns {string} 面向用户的中文失败说明。
 */
export function describeSipFailure(error) {
  const message = String(error?.message || error);
  // 只识别 vendored 栈固定的 “Call rejected: <code> <reason>” 形态；
  // 其他消息不猜测状态码，原样归入 SIP 呼叫失败。
  const rejected = /Call rejected:\s*(\d+)\s*(.*)/i.exec(message);
  if (rejected) {
    const status = Number(rejected[1]);
    const reason = rejected[2].trim();
    if (status === 401 || status === 407) {
      return 'SIP 呼叫认证失败，请检查账号、密码和 realm。';
    }
    if (status === 404) {
      return 'SIP 服务器返回 404 Not Found，请检查被叫号码或分机号。';
    }
    if (status === 480) {
      return '对方暂时无法接通（480 Temporarily Unavailable）。';
    }
    if (status === 486) {
      return '对方忙线（486 Busy Here）。';
    }
    if (status === 487) {
      return '呼叫被终止（487 Request Terminated）。';
    }
    if (status === 488) {
      return '对方不接受当前媒体协商要求（488 Not Acceptable Here），请检查 SRTP 与音频编解码支持。';
    }
    if (status === 600) {
      return '对方忙线（600 Busy Everywhere）。';
    }
    if (status === 603) {
      return '对方拒接（603 Decline）。';
    }
    if (status === 607) {
      return '对方拒接（607 Unwanted）。';
    }
    if (status === 608) {
      return '对方拒接（608 Rejected）。';
    }
    if (status === 408) {
      return 'SIP 呼叫超时（408 Request Timeout）。';
    }
    return `SIP 呼叫失败：${status}${reason ? ` ${reason}` : ''}`;
  }
  return `SIP 呼叫失败：${message}`;
}

/**
 * 从底层栈的 `Call rejected: <code> <reason>` 错误里提取 SIP 最终响应码；
 * 其他错误不猜测状态码，返回 null。
 *
 * @param {unknown} error 捕获到的错误或错误消息。
 * @returns {number|null} SIP 状态码，或 null。
 */
export function sipRejectionStatus(error) {
  const message = String(error?.message || error);
  const rejected = /Call rejected:\s*(\d+)\s*(.*)/i.exec(message);
  return rejected ? Number(rejected[1]) : null;
}

/**
 * 把对端/线路返回的最终 SIP 响应码归一为呼叫结果分类：对端明确拒接、忙线、
 * 暂时无法接通或请求被终止要与真正的呼叫失败（认证/号码/网络/协商/服务端错误）
 * 区分开，日志与界面据此展示不同标签；未列出的状态码仍归为 failed。
 *
 * @param {number|null|undefined} status SIP 最终响应码。
 * @returns {'rejected'|'busy'|'unavailable'|'terminated'|'failed'} 呼叫结果分类。
 */
export function sipStatusOutcome(status) {
  if (status === 486 || status === 600) {
    return 'busy';
  }
  if (status === 603 || status === 607 || status === 608) {
    return 'rejected';
  }
  if (status === 480) {
    return 'unavailable';
  }
  if (status === 487) {
    return 'terminated';
  }
  return 'failed';
}

// ── 本机用于 SIP 的 IPv4 地址探测 ───────────────────────────────
/**
 * 枚举本机网络接口，返回第一个非回环 IPv4 地址，作为路由探测失败时的兜底。
 * 多网卡/VPN 下顺序不保证最优，因此只用于回退；没有可用地址时返回空串。
 *
 * @returns {string} 非 internal 的 IPv4 地址或空字符串。
 */
function firstLocalIPv4() {
  const interfaces = os.networkInterfaces();
  for (const addresses of Object.values(interfaces)) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) {
        return address.address;
      }
    }
  }
  return '';
}

/**
 * 询问操作系统「到该 SIP 服务器会走哪个源 IPv4 地址」。
 * 多网卡或 VPN 机器上，这比直接取第一个网卡地址可靠得多；UDP connect 只让
 * 内核选定路由/源地址，不实际发送 SIP 数据包。2 秒超时、socket 错误或异常时
 * 回退 firstLocalIPv4()；无论成功失败都会关闭临时 socket。
 *
 * @param {string} server SIP 服务器主机名/IPv4。
 * @param {number} port SIP 服务器端口。
 * @returns {Promise<string>} 路由源 IPv4 地址，或回退得到的地址/空字符串。
 */
export function detectLocalAddress(server, port) {
  // 探测只进行一次：finish 幂等，确保只 resolve 一次、清理定时器并关闭 socket。
  return new Promise((resolve) => {
    let settled = false;
    let socket;
    let timer;
    /**
     * 幂等收尾：清除定时器、关闭探测 socket，并 resolve 探测值或网卡枚举回退。
     *
     * @param {string} value 路由探测得到的地址；空串表示探测失败。
     * @returns {void}
     */
    const finish = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        socket?.close();
      } catch {
        // 探测用的 UDP socket 可能已经关闭。
      }
      // 探测失败/无路由时用第一块非回环 IPv4 兜底；都没有则返回空串。
      resolve(value || firstLocalIPv4());
    };
    try {
      socket = dgram.createSocket('udp4');
      socket.once('error', () => finish(''));
      // 防止不可达网络或系统路由查询长时间挂起：2 秒后放弃并走回退。
      timer = setTimeout(() => finish(''), 2000);
      // connect 回调只表示本地路由/源地址已确定；socket.address() 给出内核选中的源地址。
      socket.connect(port, server, () => {
        try {
          finish(socket.address().address);
        } catch {
          // socket 已关闭或未绑定地址时按探测失败处理，进入网卡枚举回退。
          finish('');
        }
      });
    } catch {
      finish('');
    }
  });
}

// ── TLS 客户端选项 ──────────────────────────────────────────────
/**
 * 读取 TLS 客户端选项，供 SIP 传输层建立出向 TLS 连接。
 * 每次调用按配置路径读取 CA（可选）与客户端证书/私钥（成对可选），返回
 * Node tls.connect 选项；不缓存文件内容，不修改 cfg。
 *
 * @param {object} cfg normalizeConfig() 返回的配置。
 * @param {boolean} cfg.tlsVerify 是否校验证书链与主机名（默认 true）。
 * @param {string} cfg.server SIP 服务器地址，用于推导默认 SNI/校验主机名。
 * @param {string} cfg.tlsServerName 可选显式 SNI/证书主机名校验名。
 * @param {string} cfg.tlsCaFile 可选 CA 文件绝对路径。
 * @param {string} cfg.tlsCertFile 可选客户端证书绝对路径（与 tlsKeyFile 成对）。
 * @param {string} cfg.tlsKeyFile 可选客户端私钥绝对路径（与 tlsCertFile 成对）。
 * @returns {Promise<object>} 传给 Node TLS 的选项对象（可能含 servername/ca/cert/key）。
 * @throws {Error} 读取 CA、客户端证书或私钥失败时抛出，携带错误码或（CA 的）路径。
 */
export async function readTlsClientOptions(cfg) {
  const options = {
    // rejectUnauthorized 直接取 cfg.tlsVerify（规范化后默认 true）；显式 false 会失去
    // 证书链与主机名校验，只应在受控排障时使用。
    rejectUnauthorized: cfg.tlsVerify,
    // 最低 TLS 1.2，避免协商到已不安全的旧协议版本。
    minVersion: 'TLSv1.2',
  };
  // SIP 传输层会先把主机名解析成 IP 再调用 tls.connect()。若不显式给出
  // SNI，Node 会用 IP 校验证书，导致签发给 SIP 主机名的合法证书被拒绝；
  // 因此只要 server 是主机名（或显式配置 tlsServerName），就把该主机名保留为
  // TLS 身份（SNI/主机名校验名）。
  const serverName = cfg.tlsServerName || (net.isIP(cfg.server) ? '' : cfg.server);
  // 显式 tlsServerName 优先；server 是 IP 且没有覆写时无法推导主机名，故不设 SNI。
  if (serverName) {
    options.servername = serverName;
  }
  if (cfg.tlsCaFile) {
    try {
      // 每次调用实时读取文件，不在模块内缓存；错误只带错误码和 CA 路径，不带文件内容。
      options.ca = await fs.readFile(cfg.tlsCaFile);
    } catch (error) {
      throw new Error(`无法读取 TLS CA 文件（${error.code || error.message}）：${cfg.tlsCaFile}`);
    }
  }
  if (cfg.tlsCertFile && cfg.tlsKeyFile) {
    try {
      // 证书与私钥成对读取交给 Node TLS；两者必须同时存在已由 config.js 前置校验。
      options.cert = await fs.readFile(cfg.tlsCertFile);
      options.key = await fs.readFile(cfg.tlsKeyFile);
    } catch (error) {
      throw new Error(`无法读取 TLS 客户端证书或私钥（${error.code || error.message}）。`);
    }
  }
  return options;
}

// ── 无人接听时的手动 CANCEL ─────────────────────────────────────
// @vexyl.ai/sip 1.0.4 没有出向 CANCEL 辅助方法。这里复用原 INVITE 的
// branch、Call-ID、From/To 与 CSeq 发一次尽力而为的 CANCEL；失败不影响
// 上层随后清理本地 SIP 栈。
/**
 * 为仍在等待最终响应的出向 INVITE 手动构造并发送 CANCEL。
 * 复用原 INVITE 的 branch、Call-ID、From/To 与 CSeq 序号，克隆 Via 避免修改
 * 原请求，并在存在 route 头时一并复制；只尽力调用底层 send，不等待响应。
 *
 * @param {object} stack vendored SipStack 包装对象，底层发送器位于 stack._instance.send。
 * @param {object} dialog 含 request（原 INVITE）与 state 的对话。
 * @returns {boolean} 前置条件满足且底层 send 调用未抛错时为 true（_instance 缺失时
 *   可选链会跳过调用但仍返回 true）；前置条件不满足或 send 抛错时为 false。
 */
export function cancelPendingInvite(stack, dialog) {
  const invite = dialog?.request;
  if (!invite || dialog.state === 'active' || dialog.state === 'ended') {
    // 只有尚未接通/未结束的 INVITE 才需要 CANCEL；已 active 应走 BYE，已结束无需再发。
    return false;
  }
  const via = invite.headers?.via?.[0];
  const cseq = invite.headers?.cseq;
  if (!via || !cseq || typeof cseq !== 'object') {
    // 缺少 Via 或 CSeq 就无法构造能匹配原事务的 CANCEL，直接放弃。
    return false;
  }
  const cancel = {
    method: 'CANCEL',
    uri: invite.uri,
    headers: {
      to: invite.headers.to,
      from: invite.headers.from,
      'call-id': invite.headers['call-id'],
      // CANCEL 必须沿用原 INVITE 的 CSeq 序号，但方法名改为 CANCEL，才能命中同一事务。
      cseq: { method: 'CANCEL', seq: cseq.seq },
      // 深拷贝 Via（含 branch 等参数），避免改 cancel 影响原 INVITE 的头部状态。
      via: [JSON.parse(JSON.stringify(via))],
      'max-forwards': 70,
    },
  };
  if (Array.isArray(invite.headers.route) && invite.headers.route.length > 0) {
    // CANCEL 需沿原 INVITE 的 route set 发送，保证经过同一组代理。
    cancel.headers.route = invite.headers.route.slice();
  }
  try {
    // vendored 栈没有公开的 CANCEL 辅助方法，只能使用其内部发送器；失败不抛出。
    stack._instance?.send(cancel);
    return true;
  } catch {
    return false;
  }
}
