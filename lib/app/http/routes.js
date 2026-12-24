// Web 接口注册适配：把 Host 的 connection.fetch / webServer 能力接到运行时。
//
// 这里只负责“在正确的生命周期里注册哪些路由”，具体处理函数分别在
// lib/telephony/phone/http.js（面板/音频）与 lib/core/logging/call-log.js（只读呼叫日志）中。
// DSH 可选服务可能晚于插件 apply 就绪，因此优先走 ctx.inject；旧宿主或测试
// 不支持 inject 时退回直接检查 scope 上的连接对象。

import { CALL_LOG_ROUTE, createCallLogHandler } from '../../core/logging/call-log.js';
import { MEDIA_WS_PATH } from '../../telephony/phone/media-bridge.js';
import {
  createPhoneActionHandler,
  createPhoneAudioReceiveHandler,
  createPhoneAudioSendHandler,
  createPhoneStateHandler,
} from '../../telephony/phone/http.js';

/** 返回面板/音频/日志的 Fetch 路由表（顺序是既有对外契约的一部分）。 */
function createFetchRoutes({ callLogger, phone }) {
  return [
    {
      path: CALL_LOG_ROUTE,
      methods: ['GET'],
      fetch: createCallLogHandler(callLogger),
      effect: 'sip-notify: call log route',
    },
    {
      path: '/api/sip-notify/state',
      methods: ['GET'],
      fetch: createPhoneStateHandler(phone),
      effect: 'sip-notify: phone state route',
    },
    {
      path: '/api/sip-notify/action',
      methods: ['POST'],
      fetch: createPhoneActionHandler(phone),
      effect: 'sip-notify: phone action route',
    },
    {
      path: '/api/sip-notify/audio/send',
      methods: ['POST'],
      fetch: createPhoneAudioSendHandler(phone),
      effect: 'sip-notify: phone audio send route',
    },
    {
      path: '/api/sip-notify/audio/recv',
      methods: ['GET'],
      fetch: createPhoneAudioReceiveHandler(phone),
      effect: 'sip-notify: phone audio receive route',
    },
  ];
}

/** 在 connection 服务可用时注册全部精确 Fetch 路由。 */
function registerHttpRoutes(scope, deps) {
  const connection = (typeof scope.get === 'function' ? scope.get('connection') : undefined)
    ?? scope.connection;
  if (!connection?.fetch || typeof connection.fetch.register !== 'function') {
    return;
  }
  for (const route of createFetchRoutes(deps)) {
    scope.effect(() => connection.fetch.register({
      path: route.path,
      methods: route.methods,
      requestBody: 'buffered',
      fetch: route.fetch,
    }), route.effect);
  }
}

/** 在 webServer 支持 upgrade 时注册可选实时媒体 WebSocket 路由。 */
function registerMediaUpgrade(scope, { phone }) {
  const webServer = (typeof scope.get === 'function' ? scope.get('webServer') : undefined)
    ?? scope.webServer;
  if (!webServer || typeof webServer.registerUpgrade !== 'function') {
    return;
  }
  scope.effect(() => webServer.registerUpgrade({
    path: MEDIA_WS_PATH,
    handler: (req, socket, head) => phone.handleMediaUpgrade(req, socket, head),
  }), 'sip-notify: media websocket route');
}

/** 按宿主能力注册全部 Web 入口；返回清理函数由调用方交给 ctx.effect。 */
export function registerWebSurfaces(ctx, deps) {
  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection'], (scope) => registerHttpRoutes(scope, deps));
    ctx.inject(['webServer'], (scope) => registerMediaUpgrade(scope, deps));
  } else {
    registerHttpRoutes(ctx, deps);
    registerMediaUpgrade(ctx, deps);
  }
}
