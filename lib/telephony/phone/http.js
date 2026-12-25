// HTTP 接口适配层：把 Web 请求转成电话服务/日志器调用，并统一错误响应形状。
//
// 这是对外传输边界：请求体解析、方法校验和 HTTP 状态码都只在这里处理；
// 业务错误通过 errorText() 转成用户可读文本返回。路由由 DSH Connection 的
// owner Peer 认证保护，本文件不负责鉴权。

import { errorText } from '../../core/errors/error-text.js';

export function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

const STATE_SECTIONS = new Set(['overview', 'shell', 'contacts', 'calls', 'messages', 'aiThreads', 'aiThread']);

function queryInt(params, name) {
  const raw = params.get(name);
  if (raw === null || raw.trim() === '') {
    return undefined;
  }
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
}

/**
 * 解析状态接口查询参数并做边界收敛；未知 section 返回错误，其余非法数字回退默认值。
 * @param {string} search URL 查询串（可带前导 ?）。
 * @returns {{ options?: object, error?: string }} 规范化结果。
 */
export function parsePhoneStateQuery(search = '') {
  const params = new URLSearchParams(search);
  const rawSection = params.get('section');
  const section = rawSection === null || rawSection === '' ? 'overview' : rawSection;
  if (!STATE_SECTIONS.has(section)) {
    return { error: '不支持的状态分段。' };
  }
  const options = {
    section,
  };
  const intFields = [
    'contactsOffset',
    'contactsLimit',
    'callsOffset',
    'callsLimit',
    'messagesLimit',
    'threadOffset',
    'threadLimit',
    'callOffset',
    'callLimit',
  ];
  for (const field of intFields) {
    const value = queryInt(params, field);
    if (value !== undefined) {
      options[field] = value;
    }
  }
  const query = params.get('contactsQuery');
  if (query !== null) {
    options.contactsQuery = query.slice(0, 100);
  }
  const threadKey = params.get('threadKey');
  if (threadKey !== null) {
    options.threadKey = threadKey.trim().slice(0, 256);
  }
  return { options };
}

export function createPhoneStateHandler(phone) {
  return async (request) => {
    if (request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { allow: 'GET' } });
    }
    try {
      const parsed = parsePhoneStateQuery(new URL(request.url).search);
      if (parsed.error) {
        return jsonResponse({ ok: false, error: parsed.error }, 400);
      }
      return jsonResponse(await phone.state(parsed.options));
    } catch (error) {
      return jsonResponse({ ok: false, error: errorText(error) }, 500);
    }
  };
}

export function createPhoneActionHandler(phone) {
  return async (request) => {
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { allow: 'POST' } });
    }
    try {
      const body = await request.json();
      return jsonResponse(await phone.action(body));
    } catch (error) {
      return jsonResponse({ ok: false, error: errorText(error) }, 400);
    }
  };
}

export function createPhoneAudioSendHandler(phone) {
  return async (request) => {
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { allow: 'POST' } });
    }
    try {
      return jsonResponse(await phone.sendAudio(await request.json()));
    } catch (error) {
      return jsonResponse({ ok: false, error: errorText(error) }, 400);
    }
  };
}

export function createPhoneAudioReceiveHandler(phone) {
  return async (request) => {
    if (request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { allow: 'GET' } });
    }
    try {
      const url = new URL(request.url);
      return jsonResponse(await phone.receiveAudio(url.searchParams.get('callId') || ''));
    } catch (error) {
      return jsonResponse({ ok: false, error: errorText(error) }, 400);
    }
  };
}
