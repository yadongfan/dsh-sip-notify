// 独立 SIP 事务：REGISTER 与 MESSAGE 的请求构造、Digest 重试、总超时和响应解析。
//
// 边界：只操作传入的栈实例与配置快照，不读写 SipNotifier 内部状态，也不负责
// 注册续期、忙闸门或消息事件。把这些“收发一包并结算”的事务从核心类拆出后，
// SipNotifier 只保留生命周期与状态编排，事务本身可独立阅读和验证。
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

import { errorText } from '../../core/errors/error-text.js';
import { USER_AGENT } from './constants.js';
import { parseExpires } from './utils.js';

const require = createRequire(import.meta.url);
// vendor 的 SIP 模块是修改过的 CommonJS 副本，只能经 createRequire 加载。
const digest = require('../../../vendor/vexyl-sip/digest.js');
// MESSAGE 事务核心头：自定义头合并时禁止覆盖，避免破坏请求匹配、认证与正文长度。
const CORE_MESSAGE_HEADERS = new Set([
  'to',
  'from',
  'call-id',
  'cseq',
  'contact',
  'max-forwards',
  'content-type',
  'content-length',
  'user-agent',
]);

/**
 * 发出一次 REGISTER 交换（含最多两次 Digest 认证重试），返回服务器授予的有效期秒数。
 * 同一次交换内 Call-ID 与 From tag 固定，认证重试只递增 CSeq。
 * @param {{ instance: object, cfg: object, localAddress: string, password: string }} params
 * @returns {Promise<number>} 服务器授予的正有效期（秒）。
 */
export function registerTransaction({ instance, cfg, localAddress, password }) {
  const creds = { user: cfg.username, password };
  const transportSuffix = `;transport=${cfg.transport}`;
  const authority = `${cfg.server}:${cfg.port}${transportSuffix}`;
  const callId = `${crypto.randomUUID()}@${localAddress}`;
  const tag = crypto.randomBytes(6).toString('hex');
  const aor = `sip:${cfg.username}@${cfg.server}`;
  const contact = `sip:${cfg.username}@${localAddress}:${cfg.localPort}`
    + (cfg.transport === 'udp' ? '' : transportSuffix);

  // 初始请求与所有认证重试共用同一个总超时器；resolve 值是解析出的有效期（秒）。
  return new Promise((resolve, reject) => {
    let settled = false;
    let cseq = 1;
    let authAttempts = 0;
    const authContext = {};
    let timer;
    // finish：用 settled 保证 Promise 只结算一次并清理总超时器，迟到的响应/异常会被忽略。
    const finish = (error, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };
    // buildRequest：每次发送都生成全新的 REGISTER（含递增后的 CSeq），
    // 不携带上次签出的 Authorization，避免重试时复用过期的头。
    const buildRequest = () => ({
      method: 'REGISTER',
      uri: `sip:${authority}`,
      headers: {
        to: { uri: aor },
        from: { uri: aor, params: { tag } },
        'call-id': callId,
        cseq: { method: 'REGISTER', seq: cseq },
        contact: [{ uri: contact }],
        expires: cfg.registerExpiresSeconds,
        'max-forwards': 70,
        'user-agent': USER_AGENT,
      },
    });
    // send：把 instance.send 的同步异常收口到 finish；否则发送失败只能干等超时。
    const send = (request) => {
      try {
        instance.send(request, onResponse);
      } catch (error) {
        finish(new Error(`SIP 注册发送失败：${error.message || error}`));
      }
    };
    // onResponse：处理 401/407 质询、2xx 成功与 >=300 失败；已结算后的响应全部忽略。
    const onResponse = (response) => {
      if (settled) {
        return;
      }
      if (response.status === 401 || response.status === 407) {
        // 401 对应 WWW-Authenticate、407 对应 Proxy-Authenticate；
        // signRequest 依据质询把凭据写入新请求。最多两次重试：每次递增
        // CSeq，同一 authContext 上递增 nonce-count；超过后报认证失败，
        // 避免错误凭据导致无限 401 循环。
        if (authAttempts >= 2) {
          finish(new Error(`SIP 注册认证失败（${response.status}），请检查账号、密码和 realm。`));
          return;
        }
        authAttempts += 1;
        cseq += 1;
        const request = buildRequest();
        try {
          digest.signRequest(authContext, request, response, creds);
        } catch (error) {
          finish(new Error(`SIP 注册认证签名失败：${error.message || error}`));
          return;
        }
        send(request);
        return;
      }
      if (response.status >= 200 && response.status < 300) {
        // 2xx 才算注册成功；从响应头/Contact 参数解析授予的 Expires，缺失或非正数
        // 时回退请求值，解析结果 <=0 视为拒绝。
        const granted = parseExpires(response, cfg.registerExpiresSeconds);
        if (granted <= 0) {
          finish(new Error('SIP 服务器拒绝了注册有效期（Expires=0）。'));
          return;
        }
        finish(null, granted);
        return;
      }
      // 其余 >=300 是最终失败；1xx 暂不处理，继续等最终响应或总超时。
      if (response.status >= 300) {
        finish(new Error(`SIP 注册失败：${response.status} ${response.reason || ''}`.trim()));
      }
    };
    // 总超时覆盖初始请求与所有认证重试，防止网络静默时一直挂起注册调用。
    timer = setTimeout(
      // 到点仍未结算即判总超时；finish 会清理计时器并保证只结算一次。
      () => finish(new Error(
        `SIP 注册超时（${cfg.registerTimeoutMs}ms）：请检查 ${cfg.server}:${cfg.port} 的 ${cfg.transport.toUpperCase()} 可达性和账号。`,
      )),
      cfg.registerTimeoutMs,
    );
    send(buildRequest());
  });
}

/**
 * 发出带二进制安全 UTF-8 正文的 SIP MESSAGE（含最多两次 Digest 认证重试）。
 * 默认把 To 指向目标号码；网关路由时由 toUser 覆盖 To 用户部分（Request-URI 仍保持
 * 服务器地址写法，交给 PBX 按分机转发），并合并调用方传入的自定义头（如 X-VSA-*）。
 * @param {{ instance: object, cfg: object, localAddress: string, password: string, number: string, text: string, toUser?: string, headers?: Record<string, string> }} params
 * @returns {Promise<void>} 收到 2xx 后 resolve。
 */
export function messageTransaction({ instance, cfg, localAddress, password, number, text, toUser = '', headers = {} }) {
  const creds = { user: cfg.username, password };
  const transportSuffix = `;transport=${cfg.transport}`;
  const authority = `${cfg.server}:${cfg.port}${transportSuffix}`;
  const callId = `${crypto.randomUUID()}@${localAddress}`;
  const tag = crypto.randomBytes(6).toString('hex');
  const fromUri = `sip:${cfg.username}@${cfg.server}`;
  // 网关路由时 To 指向网关分机；直发路径保持目标号码，Request-URI 不变。
  const toUri = `sip:${toUser || number}@${cfg.server}`;
  const contact = `sip:${cfg.username}@${localAddress}:${cfg.localPort}`
    + (cfg.transport === 'udp' ? '' : transportSuffix);
  return new Promise((resolve, reject) => {
    let settled = false;
    let cseq = 1;
    let authAttempts = 0;
    const authContext = {};
    let timer;
    const finish = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };
    const buildRequest = () => {
      const mergedHeaders = {
        to: { uri: toUri },
        from: { uri: fromUri, params: { tag } },
        'call-id': callId,
        cseq: { method: 'MESSAGE', seq: cseq },
        contact: [{ uri: contact }],
        'max-forwards': 70,
        'content-type': 'text/plain; charset=utf-8',
        'user-agent': USER_AGENT,
      };
      // 自定义头只接受字符串/数字；核心头（To/From/Call-ID/CSeq 等）不可被覆盖，
      // 否则会破坏事务匹配、Digest 认证或 Content-Length 计算。头名沿用传入的键，
      // 调用方传小写即可与 vendor 解析后的 headers 键保持一致。
      for (const [name, value] of Object.entries(headers || {})) {
        if (!name || CORE_MESSAGE_HEADERS.has(String(name).toLowerCase())) {
          continue;
        }
        if (typeof value === 'string' || typeof value === 'number') {
          mergedHeaders[name] = String(value);
        }
      }
      return {
        method: 'MESSAGE',
        uri: `sip:${authority}`,
        headers: mergedHeaders,
        // vendor 传输层以 binary 写套接字且按字符数计算 Content-Length，
        // 因此正文先转成 UTF-8 字节对应的 binary 字符串，长度才与字节数一致。
        content: Buffer.from(text, 'utf8').toString('binary'),
      };
    };
    const send = (request) => {
      try {
        instance.send(request, onResponse);
      } catch (error) {
        finish(new Error(`短信发送失败：${errorText(error)}`));
      }
    };
    const onResponse = (response) => {
      if (settled) {
        return;
      }
      if (response.status === 401 || response.status === 407) {
        if (authAttempts >= 2) {
          finish(new Error(`短信认证失败（${response.status}），请检查账号、密码和 realm。`));
          return;
        }
        authAttempts += 1;
        cseq += 1;
        const request = buildRequest();
        try {
          digest.signRequest(authContext, request, response, creds);
        } catch (error) {
          finish(new Error(`短信认证签名失败：${errorText(error)}`));
          return;
        }
        send(request);
        return;
      }
      if (response.status >= 200 && response.status < 300) {
        finish(null);
        return;
      }
      if (response.status >= 300) {
        finish(new Error(`短信发送失败：${response.status} ${response.reason || ''}`.trim()));
      }
    };
    timer = setTimeout(() => finish(new Error(
      `短信发送超时（${cfg.smsTimeoutMs}ms）：请检查 ${cfg.server}:${cfg.port} 的 ${cfg.transport.toUpperCase()} 可达性和账号。`,
    )), cfg.smsTimeoutMs);
    send(buildRequest());
  });
}
