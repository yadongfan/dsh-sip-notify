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

export function createPhoneStateHandler(phone) {
  return async (request) => {
    if (request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { allow: 'GET' } });
    }
    try {
      return jsonResponse(await phone.state());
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
