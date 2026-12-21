// SIP 通知器的无状态辅助函数：超时、Expires 解析、失败描述、本机地址探测、
// TLS 客户端选项与手动 CANCEL。这里不持有任何会话状态。

import dgram from 'node:dgram';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── 超时与计时 ──────────────────────────────────────────────────
export function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

// ── 注册/呼叫响应解析 ───────────────────────────────────────────
export function parseExpires(response, fallback) {
  const rawExpires = response?.headers?.expires;
  const topLevel = Number(Array.isArray(rawExpires) ? rawExpires[0] : rawExpires);
  if (Number.isFinite(topLevel) && topLevel > 0) {
    return Math.floor(topLevel);
  }
  const contacts = response?.headers?.contact;
  if (Array.isArray(contacts)) {
    for (const contact of contacts) {
      const value = Number(contact?.params?.expires);
      if (Number.isFinite(value) && value > 0) {
        return Math.floor(value);
      }
    }
  }
  return fallback;
}

// 把底层栈的英文失败信息（Call rejected: 403 Forbidden 等）转换为
// 面向用户的中文说明；未知状态码保留数字与原因短语。
export function describeSipFailure(error) {
  const message = String(error?.message || error);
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
    if (status === 486) {
      return '对方忙线（486 Busy Here）。';
    }
    if (status === 487) {
      return '呼叫已被取消（487 Request Terminated）。';
    }
    if (status === 488) {
      return '对方不接受当前媒体协商要求（488 Not Acceptable Here），请检查 SRTP 与音频编解码支持。';
    }
    if (status === 603) {
      return '对方拒接（603 Decline）。';
    }
    if (status === 408) {
      return 'SIP 呼叫超时（408 Request Timeout）。';
    }
    return `SIP 呼叫失败：${status}${reason ? ` ${reason}` : ''}`;
  }
  return `SIP 呼叫失败：${message}`;
}

// ── 本机用于 SIP 的 IPv4 地址探测 ───────────────────────────────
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

// 询问操作系统「到该 SIP 服务器会走哪个源地址」。在多网卡或 VPN 机器上，
// 这比直接取第一个网卡地址可靠得多。
export function detectLocalAddress(server, port) {
  return new Promise((resolve) => {
    let settled = false;
    let socket;
    let timer;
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
      resolve(value || firstLocalIPv4());
    };
    try {
      socket = dgram.createSocket('udp4');
      socket.once('error', () => finish(''));
      timer = setTimeout(() => finish(''), 2000);
      socket.connect(port, server, () => {
        try {
          finish(socket.address().address);
        } catch {
          finish('');
        }
      });
    } catch {
      finish('');
    }
  });
}

// ── TLS 客户端选项 ──────────────────────────────────────────────
export async function readTlsClientOptions(cfg) {
  const options = {
    rejectUnauthorized: cfg.tlsVerify,
    minVersion: 'TLSv1.2',
  };
  // SIP 传输层会先把主机名解析成 IP 再调用 tls.connect()。若不显式给出
  // SNI，Node 会用 IP 校验证书，导致签发给 SIP 主机名的合法证书被拒绝；
  // 因此这里始终把配置里的主机名保留为 TLS 身份（SNI/主机名校验名）。
  const serverName = cfg.tlsServerName || (net.isIP(cfg.server) ? '' : cfg.server);
  if (serverName) {
    options.servername = serverName;
  }
  if (cfg.tlsCaFile) {
    try {
      options.ca = await fs.readFile(cfg.tlsCaFile);
    } catch (error) {
      throw new Error(`无法读取 TLS CA 文件（${error.code || error.message}）：${cfg.tlsCaFile}`);
    }
  }
  if (cfg.tlsCertFile && cfg.tlsKeyFile) {
    try {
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
export function cancelPendingInvite(stack, dialog) {
  const invite = dialog?.request;
  if (!invite || dialog.state === 'active' || dialog.state === 'ended') {
    return false;
  }
  const via = invite.headers?.via?.[0];
  const cseq = invite.headers?.cseq;
  if (!via || !cseq || typeof cseq !== 'object') {
    return false;
  }
  const cancel = {
    method: 'CANCEL',
    uri: invite.uri,
    headers: {
      to: invite.headers.to,
      from: invite.headers.from,
      'call-id': invite.headers['call-id'],
      cseq: { method: 'CANCEL', seq: cseq.seq },
      via: [JSON.parse(JSON.stringify(via))],
      'max-forwards': 70,
    },
  };
  if (Array.isArray(invite.headers.route) && invite.headers.route.length > 0) {
    cancel.headers.route = invite.headers.route.slice();
  }
  try {
    stack._instance?.send(cancel);
    return true;
  } catch {
    return false;
  }
}
