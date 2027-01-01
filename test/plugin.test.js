// Host 插件入口测试（离线）：用最小 ctx mock 加载 index.js 的 apply/Config，
// 校验插件装配契约而非真实 SIP 拨号。覆盖：
// - 三个独立开关默认关闭，数值/模型默认值符合 schema，显式配置可透传；
// - 工具、技能与审批监听器的注册顺序、名称、schema 形状和 prepend 选项；
// - 关闭电话确认/完成通知时工具仍注册，但 execute 在进入任何呼叫路径前拒绝；
// - 关闭审批电话桥时监听器立即委托 next()，桌面结果原样返回且只调用一次；
// - 通过 ctx.effect 收集注册返回的清理器，为卸载/清理路径保留验证抓手。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { attachAiPhoneToPhone } from '../lib/ai/reception/phone-ai.js';

import { apply, Config } from '../index.js';
import { apply as applyAi } from '../lib/app/host/ai-component.js';
import { apply as applyApproval } from '../lib/app/host/approval-component.js';
import { AiSessionStore } from '../lib/ai/reception/session-store.js';
import { normalizeConfig } from '../lib/core/config/config.js';
import { CallLogger } from '../lib/core/logging/call-log.js';
import { createPhoneStateHandler } from '../lib/telephony/phone/http.js';
import { CallMediaBridge } from '../lib/telephony/phone/media-bridge.js';
import { SipPhoneService } from '../lib/telephony/phone/service.js';
import { createTransferTool } from '../lib/conversation/tools/transfer.js';

// 创建最小 Host 上下文并收集注册副作用：
// tools/skills 记录注册定义，events 记录所有事件监听器，approvalListeners/questionListeners
// 分别记录 approval/request 与 user-questions/request 监听器，
// cleanups 通过 effect 收集清理函数；所有 register/on 都返回 no-op 清理器。
function makePluginContext() {
  const tools = [];
  const skills = [];
  const cleanups = [];
  const events = [];
  const approvalListeners = [];
  const questionListeners = [];
  const ctx = {
    // 模拟可选服务未通过 ctx.get 注入；index.js 应回退到 ctx.skills 等直接属性。
    get() {
      return undefined;
    },
    tools: {
      // 收集工具定义并返回清理函数，符合 DSH register 的生命周期约定。
      register(definition) {
        tools.push(definition);
        return () => {
          const index = tools.indexOf(definition);
          if (index >= 0) tools.splice(index, 1);
        };
      },
    },
    skills: {
      // 收集内置技能定义并返回清理函数，供注册顺序断言使用。
      register(skill) {
        skills.push(skill);
        return () => {
          const index = skills.indexOf(skill);
          if (index >= 0) skills.splice(index, 1);
        };
      },
    },
    // 记录全部事件，校验审批电话桥与 ask_user_question 电话兜底桥都只注册一次。
    on(event, handler, options) {
      const entry = { event, handler, options };
      events.push(entry);
      if (event === 'approval/request') {
        approvalListeners.push(entry);
      }
      if (event === 'user-questions/request') {
        questionListeners.push(entry);
      }
      return () => {
        for (const list of [events, approvalListeners, questionListeners]) {
          const index = list.indexOf(entry);
          if (index >= 0) list.splice(index, 1);
        }
      };
    },
    // 立即执行回调并收集其返回的清理函数，模拟插件卸载时的 effect 清理。
    // 这里不需要返回 disposer：测试只验证 apply 侧的清理注册会被收集。
    effect(callback) {
      const disposer = callback();
      if (typeof disposer === 'function') {
        cleanups.push(disposer);
      }
    },
  };
  return { ctx, tools, skills, cleanups, events, approvalListeners, questionListeners };
}

// 模拟组合包三行同时启用；opts 可关闭某行以测试依赖。
function applyRows(ctx, config, { ai = true, approval = true } = {}) {
  apply(ctx, config);
  if (ai) applyAi(ctx);
  if (approval) applyApproval(ctx);
}

// 逆序执行 ctx.effect 收集到的清理器，模拟行停用/重载时的卸载。
async function disposeAll(cleanups) {
  for (const cleanup of [...cleanups].reverse()) {
    try { await cleanup(); } catch { /* 测试清理尽力而为 */ }
  }
}

// 覆盖 Host 配置 schema：根级 volatile 标记必须为 true，三个电话功能开关
// 默认全部关闭，对话数值/模型默认值来自 Config({}).get()；
// 同时验证显式开启开关与覆盖数值不会在 schema 层被丢弃或改写。
test('the Host schema exposes the new switches and defaults them off', () => {
  // volatile 根引用让每次操作重新读取配置，保存后的开关/模板下次调用即生效。
  assert.equal(Config.meta.volatile, true);
  const defaults = Config({}).get();
  // 默认全部关闭，确保未显式开启时工具拒绝、审批桥委托、不会拨号。
  assert.equal(defaults.decisionEnabled, false);
  assert.equal(defaults.decisionRingOnly, false);
  assert.equal(defaults.completionNotifyEnabled, false);
  // 缺省数值与空模型字段也应与 Host 侧 DIALOGUE_DEFAULTS 一致。
  assert.equal(defaults.decisionMaxTurns, 2);
  assert.equal(defaults.decisionMinConfidence, 0.6);
  assert.equal(defaults.shortSpeechMaxChars, 120);
  assert.equal(defaults.approvalPhoneDelayMs, 15000);
  assert.equal(defaults.decisionModelProvider, '');
  assert.equal(defaults.decisionModel, '');
  assert.equal(defaults.callLogEnabled, true);

  // 显式开启与覆盖值应原样读出，避免 schema 把开关锁死或钳制到错误范围。
  const configured = Config({
    decisionEnabled: true,
    decisionRingOnly: true,
    completionNotifyEnabled: true,
    decisionMaxTurns: 1,
    decisionMinConfidence: 0.9,
    shortSpeechMaxChars: 80,
  }).get();
  assert.equal(configured.decisionEnabled, true);
  assert.equal(configured.decisionRingOnly, true);
  assert.equal(configured.completionNotifyEnabled, true);
  assert.equal(configured.decisionMaxTurns, 1);
  assert.equal(configured.decisionMinConfidence, 0.9);
  assert.equal(configured.shortSpeechMaxChars, 80);
});

// 手机网关分机：默认空串；trim、校验 SIP 用户名；不再接受分机白名单配置。
test('normalizeConfig validates the mobile SMS gateway extension', () => {
  const defaults = Config({}).get();
  assert.equal(defaults.smsGatewayUser, '');
  assert.equal(defaults.smsSipExtensions, undefined);
  assert.equal(normalizeConfig({}).smsGatewayUser, '');
  assert.equal(normalizeConfig({}).smsSipExtensions, undefined);

  const config = normalizeConfig({ smsGatewayUser: ' 1602 ' });
  assert.equal(config.smsGatewayUser, '1602');
  // 允许字母、数字及 . _ - + 组成的 SIP 用户名。
  assert.equal(normalizeConfig({ smsGatewayUser: 'gw-1.2_3+4' }).smsGatewayUser, 'gw-1.2_3+4');
  // 空白/控制字符与过长的网关分机都要给出明确配置错误。
  assert.throws(() => normalizeConfig({ smsGatewayUser: 'bad user' }), /smsGatewayUser/);
  assert.throws(() => normalizeConfig({ smsGatewayUser: 'gw\n1602' }), /smsGatewayUser/);
  assert.throws(() => normalizeConfig({ smsGatewayUser: 'a'.repeat(65) }), /smsGatewayUser/);
});

// 覆盖 apply 的装配顺序与注册形状：四个工具按固定顺序注册（即使默认关闭也
// 注册给模型）、输出 schema 属性必须是单个 type 字符串、四个内置技能顺序正确；
// 审批监听器与提问电话兜底监听器各注册一次，都带 prepend:true 且签名为
// (request, next) 两参，确保电话桥能先于桌面应答者并委托 next()。
test('the Host registers all four tools, four skills, and prepended phone bridge listeners', async () => {
  const { ctx, tools, skills, approvalListeners, questionListeners, cleanups } = makePluginContext();
  // 三行同时启用：基础行建运行时，AI 行注册工具/技能/提问桥，审批行注册审批桥。
  applyRows(ctx, {});
  try {
    assert.deepEqual(tools.map((tool) => tool.name), [
      'sip_notify',
      'sip_ask_decision',
      'sip_notify_completion',
      'sip_transfer',
    ]);
    for (const tool of tools) {
      for (const property of Object.values(tool.output?.schema?.properties ?? {})) {
        assert.equal(Array.isArray(property.type), false, 'DSH output schemas need a single type string');
      }
    }
    assert.deepEqual(skills.map((skill) => skill.name), [
      'sip-phone-notify',
      'sip-phone-confirm',
      'sip-phone-complete',
      'sip-phone-transfer',
    ]);
    assert.equal(approvalListeners.length, 1);
    assert.equal(approvalListeners[0].event, 'approval/request');
    assert.equal(questionListeners.length, 1);
    assert.equal(questionListeners[0].event, 'user-questions/request');
    assert.deepEqual(questionListeners[0].options, { prepend: true });
    assert.equal(questionListeners[0].handler.length, 2, 'question waterfall handlers take (request, next)');
    assert.deepEqual(approvalListeners[0].options, { prepend: true });
    assert.equal(approvalListeners[0].handler.length, 2, 'approval waterfall handlers take (request, next)');
  } finally {
    await disposeAll(cleanups);
  }
});

// 覆盖关闭开关时的执行短路：默认 apply 后 sip_ask_decision 与
// sip_notify_completion 仍可被找到，但 execute 必须直接 reject 出带开关名的
// 错误，在参数校验、服务调用或拨号之前失败。
test('disabled decision and completion tools fail before any call path is entered', async () => {
  const { ctx, tools, cleanups } = makePluginContext();
  applyRows(ctx, {}, { approval: false });
  try {
    const decision = tools.find((tool) => tool.name === 'sip_ask_decision');
    const completion = tools.find((tool) => tool.name === 'sip_notify_completion');
    await assert.rejects(() => decision.execute({ question: '是否同意？' }, {}), /decisionEnabled/);
    await assert.rejects(() => completion.execute({ result: '已经处理完成。' }, {}), /completionNotifyEnabled/);
  } finally {
    await disposeAll(cleanups);
  }
});

// 覆盖审批行启用/停用：未启用审批行时不注册审批监听器，启用后桌面结果原样返回；调用记录的
// approval/request 监听器应立刻 next()，不等待宽限期也不拦截；桌面应答者返回的
// 'rejected' 必须原样透传，next 恰好调用一次，不能因为电话桥而拨号或改写结果。
test('approval phone component registers its bridge only when enabled and dependencies are present', async () => {
  // 未启用审批行：基础 + AI 行没有 approval/request 监听器，但提问桥存在。
  const off = makePluginContext();
  applyRows(off.ctx, {}, { approval: false });
  try {
    assert.equal(off.approvalListeners.length, 0);
    assert.equal(off.questionListeners.length, 1);
  } finally {
    await disposeAll(off.cleanups);
  }
  // 启用审批行：监听器存在；桌面在宽限期内明确拒绝时直接返回桌面结果。
  const on = makePluginContext();
  applyRows(on.ctx, {});
  try {
    assert.equal(on.approvalListeners.length, 1);
    let calls = 0;
    const outcome = await on.approvalListeners[0].handler({}, async () => {
      calls += 1;
      return 'rejected';
    });
    assert.equal(outcome, 'rejected');
    assert.equal(calls, 1);
  } finally {
    await disposeAll(on.cleanups);
  }
});

// 有 Web 载体时 Host 在 Connection 的精确 Fetch 路由上注册只读日志接口；
// 该路由只允许 owner Peer 访问（由 Connection 负责），无 connection 服务的测试
// 或非 Web 装配中跳过注册，不影响 SIP 呼叫。
test('the Host registers the call log, phone state, and action routes when connection.fetch is available', async () => {
  const { ctx, cleanups } = makePluginContext();
  const routes = [];
  const upgrades = [];
  ctx.get = (name) => {
    if (name === 'connection') {
      return {
        fetch: {
          register(route) {
            routes.push(route);
            return () => {};
          },
        },
      };
    }
    if (name === 'webServer') {
      return {
        registerUpgrade(route) {
          upgrades.push(route);
          return () => {};
        },
      };
    }
    return undefined;
  };
  // 关闭日志以便路由测试返回确定的 enabled:false，不读取真实默认日志文件。
  apply(ctx, { callLogEnabled: false });
  assert.equal(routes.length, 5);
  assert.equal(routes[0].path, '/api/sip-notify/calls');
  assert.deepEqual(routes[0].methods, ['GET']);
  assert.equal(routes[0].requestBody, 'buffered');
  const response = await routes[0].fetch(new Request('http://localhost/api/sip-notify/calls'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { enabled: false, records: [], truncated: false });
  assert.equal(routes[1].path, '/api/sip-notify/state');
  assert.deepEqual(routes[1].methods, ['GET']);
  const stateResponse = await routes[1].fetch(new Request('http://localhost/api/sip-notify/state'));
  assert.equal(stateResponse.status, 200);
  const state = await stateResponse.json();
  assert.equal(state.ok, true);
  assert.deepEqual(state.live, []);
  assert.deepEqual(state.messages, []);
  assert.equal(state.features.inbound, true);
  assert.equal(state.features.sms, true);
  // 状态接口同时给出真实注册快照，供面板区分就绪/未连接/注册中；
  // 该用例为未配置服务器，所以应明确报告未配置而非假“就绪”。
  assert.equal(state.registration.configured, false);
  assert.equal(state.registration.registered, false);
  assert.equal(state.registration.stackActive, false);
  assert.equal(routes[2].path, '/api/sip-notify/action');
  assert.deepEqual(routes[2].methods, ['POST']);
  assert.equal(routes[3].path, '/api/sip-notify/audio/send');
  assert.deepEqual(routes[3].methods, ['POST']);
  assert.equal(routes[4].path, '/api/sip-notify/audio/recv');
  assert.deepEqual(routes[4].methods, ['GET']);
  assert.equal(upgrades.length, 1);
  assert.equal(upgrades[0].path, '/api/sip-notify/media');
  assert.equal(typeof upgrades[0].handler, 'function');
  await disposeAll(cleanups);
});

// 状态接口的分段与分页参数边界：未知分段返回 400 且不调用服务；非法数字忽略，
// 文本参数裁剪到固定上限，避免超长查询串穿透到 Host 服务层。
test('the phone state handler validates sections and bounds pagination query parameters', async () => {
  const received = [];
  const phone = {
    async state(options) {
      received.push(options);
      return { ok: true, live: [], section: options.section };
    },
  };
  const handler = createPhoneStateHandler(phone);
  const ok = await handler(new Request(
    `http://localhost/api/sip-notify/state?section=calls&callsOffset=30&callsLimit=9999&callsOffset2=1&messagesLimit=abc&callOffset=-5&contactsQuery=${'客'.repeat(160)}&threadKey=${'k'.repeat(360)}`,
  ));
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.section, 'calls');
  assert.equal(received.length, 1);
  assert.equal(received[0].section, 'calls');
  assert.equal(received[0].callsOffset, 30);
  assert.equal(received[0].callsLimit, 9999);
  assert.equal(received[0].messagesLimit, undefined);
  assert.equal(received[0].callOffset, undefined);
  assert.equal(received[0].contactsQuery.length, 100);
  assert.equal(received[0].threadKey.length, 256);

  const defaults = await handler(new Request('http://localhost/api/sip-notify/state?section=&callsOffset=8'));
  assert.equal(defaults.status, 200);
  assert.equal(received[1].section, 'overview');
  assert.equal(received[1].callsOffset, 8);

  const invalid = await handler(new Request('http://localhost/api/sip-notify/state?section=unknown'));
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { ok: false, error: '不支持的状态分段。' });
  assert.equal(received.length, 2);

  const post = await handler(new Request('http://localhost/api/sip-notify/state', { method: 'POST' }));
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET');

  const failing = createPhoneStateHandler({
    async state() {
      throw new Error('状态读取失败');
    },
  });
  const error = await failing(new Request('http://localhost/api/sip-notify/state'));
  assert.equal(error.status, 500);
  assert.match((await error.json()).error, /状态读取失败/);
});

// 服务状态分页集成：总览只返回各列表第一页；section 请求不带其他重列表；
// 未加载联系人通过不含备注的 contactHints 解析；shell 不带历史/列表但包含运行期新短信。
test('SipPhoneService state pages contacts/calls/AI and keeps shell polling lightweight', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sip-phone-pages-'));
  try {
    const logFile = path.join(dir, 'calls.jsonl');
    const lines = [];
    for (let index = 0; index < 70; index += 1) {
      lines.push(JSON.stringify({
        event: 'call',
        callId: `c${index}`,
        kind: 'notify',
        outcome: 'completed',
        ok: true,
        recipient: `8${String(index).padStart(4, '0')}`,
        durationMs: 1000,
        startedAt: '2026-05-01T00:00:00.000Z',
        endedAt: `2026-05-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
      }));
    }
    for (let index = 0; index < 3; index += 1) {
      lines.push(JSON.stringify({
        event: 'sms',
        id: `m${index}`,
        direction: 'in',
        peer: `8${String(index).padStart(4, '0')}`,
        text: `历史短信${index}`,
        timestamp: `2026-05-01T00:01:0${index}.000Z`,
        status: 'received',
      }));
    }
    await fs.writeFile(logFile, `${lines.join('\n')}\n`, 'utf8');
    const contactFile = path.join(dir, 'contacts.json');
    const contacts = Array.from({ length: 60 }, (_, index) => ({
      id: `contact-${index}`,
      number: `8${String(index).padStart(4, '0')}`,
      name: `客户${index}`,
      organization: '分页测试公司',
      note: `联系人备注${index}`,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }));
    await fs.writeFile(contactFile, JSON.stringify({ version: 1, contacts }), 'utf8');
    const config = normalizeConfig({
      server: '127.0.0.1',
      username: 'notify',
      password: 'test-password',
      recipients: { 店长: '1001' },
      callLogFile: logFile,
    });
    const notifier = new EventEmitter();
    notifier.getLiveCalls = () => [];
    notifier.getRegistrationState = () => ({ configured: true, registered: true, stackActive: true });
    const callLogger = new CallLogger({ getConfig: () => config, log: () => {} });
    const aiStore = new AiSessionStore({ getConfig: () => config, file: path.join(dir, 'ai.json') });
    const phone = new SipPhoneService({
      ctx: {},
      getConfig: () => config,
      notifier,
      callLogger,
      contactFile,
      log: () => {},
    });
  const ai = attachAiPhoneToPhone(phone);
    ai.store = aiStore;
    ai.reception._store = aiStore;
    try {
      const overview = await phone.state();
      assert.equal(overview.contacts.length, 50);
      assert.equal(overview.contactsPage.total, 61);
      assert.equal(overview.contactsPage.hasMore, true);
      assert.equal(overview.calls.length, 30);
      assert.equal(overview.calls[0].callId, 'c69');
      assert.equal(overview.callsPage.hasMore, true);
      assert.equal(overview.messages.length, 3);
      assert.ok(overview.contactHints.length > 0);
      assert.ok(overview.contactHints.every((contact) => !('note' in contact)));

      const secondCalls = await phone.state({ section: 'calls', callsOffset: 30, callsLimit: 10 });
      assert.equal(secondCalls.calls.length, 10);
      assert.equal(secondCalls.calls[0].callId, 'c39');
      assert.equal(secondCalls.callsPage.offset, 30);
      assert.equal(secondCalls.callsPage.hasMore, true);
      assert.equal('contacts' in secondCalls, false);
      assert.equal('aiThreads' in secondCalls, false);
      assert.equal('aiThreadDetail' in secondCalls, false);

      const beyond = await phone.state({ section: 'calls', callsOffset: 10000, callsLimit: 10 });
      assert.deepEqual(beyond.calls, []);
      assert.equal(beyond.callsPage.hasMore, false);

      const found = await phone.state({ section: 'contacts', contactsQuery: '客户59', contactsLimit: 5 });
      assert.equal(found.contactsPage.total, 1);
      assert.equal(found.contacts[0].name, '客户59');

      const shell = await phone.state({ section: 'shell' });
      assert.equal('calls' in shell, false);
      assert.equal('contacts' in shell, false);
      assert.equal('aiThreads' in shell, false);
      assert.equal('aiThreadDetail' in shell, false);
      assert.deepEqual(shell.messages, []);
      assert.deepEqual(Object.keys(shell.revisions).sort(), ['ai', 'calls', 'contacts', 'messages']);
      assert.equal(shell.revisions.contacts, overview.revisions.contacts);
      assert.equal(shell.revisions.ai, overview.revisions.ai);

      notifier.emit('sms', {
        id: 'live-sms-1',
        direction: 'in',
        peer: '80059',
        text: '运行期新短信',
        timestamp: '2026-05-01T00:02:00.000Z',
        status: 'received',
      });
      const shellNext = await phone.state({ section: 'shell' });
      assert.deepEqual(shellNext.messages.map((message) => message.id), ['live-sms-1']);
      assert.ok(shellNext.contactHints.some((contact) => contact.number === '80059' && contact.name === '客户59'));
      assert.equal(shellNext.contactHints.some((contact) => 'note' in contact), false);
      // 新增运行期短信只应改变 messages 分域修订号，联系人/AI 页签不需要跟着重生请求。
      assert.equal(shellNext.revisions.contacts, shell.revisions.contacts);
      assert.equal(shellNext.revisions.ai, shell.revisions.ai);
      assert.notEqual(shellNext.revisions.messages, shell.revisions.messages);
    } finally {
      await phone.dispose();
      await callLogger.dispose();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// WebSocket 音频桥：浏览器 PCM 转交 notifier.sendCallAudio；notifier 的 call-audio
// 事件再广播回页面；只传 PCM 数据，不落盘。
test('the media bridge forwards PCM audio in both directions and clears call audio on hangup', async () => {
  const notifier = new EventEmitter();
  const sent = [];
  notifier.sendCallAudio = (callId, pcm) => {
    sent.push({ callId, pcm });
    return true;
  };
  const bridge = new CallMediaBridge({ notifier, log: () => {} });
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket, head) => bridge.handleUpgrade(req, socket, head));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/sip-notify/media`);
  try {
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const outgoing = Buffer.from([1, 2, 3, 4]);
    ws.send(JSON.stringify({ type: 'audio', callId: 'c1', pcm: outgoing.toString('base64') }));
    for (let index = 0; index < 20 && sent.length === 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(sent.length, 1);
    assert.equal(sent[0].callId, 'c1');
    assert.deepEqual(sent[0].pcm, outgoing);
    const incoming = new Promise((resolve) => {
      ws.once('message', (data) => resolve(JSON.parse(data.toString())));
    });
    bridge.broadcastAudio('c1', Buffer.from([5, 6, 7, 8]));
    const message = await incoming;
    assert.equal(message.type, 'audio');
    assert.equal(message.callId, 'c1');
    assert.deepEqual(Buffer.from(message.pcm, 'base64'), Buffer.from([5, 6, 7, 8]));
    // HTTP 长轮询队列同样拿到 call-audio 事件；sendPcm 则转交 notifier。
    notifier.emit('call-audio', { callId: 'c2', pcm: Buffer.from([9, 8, 7, 6]) });
    assert.deepEqual(await bridge.receive('c2', 100), Buffer.from([9, 8, 7, 6]));
    assert.equal(bridge.sendPcm('c1', Buffer.from([1, 2])), true);
    assert.equal(sent.length, 2);
    // 挂断后按 callId 排队的入向 PCM 必须立即释放，不能随历史通话数持续增长。
    const queuedCall = 'c-ended-queue';
    notifier.emit('call-audio', { callId: queuedCall, pcm: Buffer.from([1]) });
    assert.equal(bridge._queues.has(queuedCall), true);
    notifier.emit('live-call', { callId: queuedCall, state: 'ended' });
    assert.equal(bridge._queues.has(queuedCall), false);
    // 尚未取到音频的长轮询也要被挂断事件唤醒，而不是继续等到超时定时器。
    const waitingCall = 'c-ended-wait';
    const startedAt = Date.now();
    const waiting = bridge.receive(waitingCall, 5000);
    assert.equal(bridge._waiters.has(waitingCall), true);
    notifier.emit('live-call', { callId: waitingCall, state: 'ended' });
    assert.equal(await waiting, null);
    assert.ok(Date.now() - startedAt < 500, '挂断应立即唤醒长轮询');
    assert.equal(bridge._waiters.has(waitingCall), false);
    // 关闭桥时所有挂起的长轮询都要立即 resolve(null)，并清掉各自的超时定时器/数组。
    const closing = bridge.receive('c-close', 5000);
    assert.equal(bridge._waiters.has('c-close'), true);
    bridge.close();
    assert.equal(await closing, null);
    assert.equal(bridge._waiters.size, 0);
  } finally {
    ws.close();
    await new Promise((resolve) => server.close(resolve));
    bridge.close();
  }
});

// 403 常由服务器侧注册绑定失效引起：软电话服务应重新 REGISTER 并只重试一次。
test('phone service re-registers once and retries a 403 call rejection', async () => {
  const notifier = new EventEmitter();
  let attempts = 0;
  let refreshes = 0;
  notifier.getLiveCalls = () => [];
  notifier.getLiveDialog = () => null;
  notifier.startLiveCall = async () => {
    attempts += 1;
    if (attempts === 1) {
      throw new Error('拨号失败：SIP 呼叫失败：403 Forbidden');
    }
    return { callId: 'c-retry', state: 'active', peer: '121', direction: 'outbound' };
  };
  notifier.refreshRegistration = async () => {
    refreshes += 1;
  };
  const config = normalizeConfig({
    server: '127.0.0.1',
    username: 'notify',
    password: 'test-password',
    register: true,
    recipients: { 测试员: '121' },
  });
  const phone = new SipPhoneService({
    ctx: {},
    getConfig: () => config,
    notifier,
    log: () => {},
  });
  const ai = attachAiPhoneToPhone(phone);
  try {
    const result = await phone.dial({ number: '121', mode: 'softphone' });
    assert.equal(attempts, 2);
    assert.equal(refreshes, 1);
    assert.equal(result.call.callId, 'c-retry');
  } finally {
    await phone.dispose();
  }
});

test('phone service transfer action validates target, alias and whitelist', async () => {
  const notifier = new EventEmitter();
  const transfers = [];
  notifier.getLiveCalls = () => [];
  notifier.transferLiveCall = async (callId, target) => {
    transfers.push({ callId, target });
    return { ok: true, callId, target, state: 'accepted' };
  };
  const config = normalizeConfig({
    server: '127.0.0.1',
    username: 'notify',
    recipients: { 值班: '801' },
    aiTransferTargets: '801, 802',
  });
  const phone = new SipPhoneService({
    ctx: {},
    getConfig: () => config,
    notifier,
    log: () => {},
  });
  const ai = attachAiPhoneToPhone(phone);
  try {
    const byNumber = await phone.action({ action: 'transfer', callId: 'c1', target: '801' });
    assert.equal(byNumber.ok, true);
    assert.equal(byNumber.target, '801');
    const byAlias = await phone.action({ action: 'transfer', callId: 'c1', target: '值班' });
    assert.equal(byAlias.target, '801');
    assert.deepEqual(transfers, [
      { callId: 'c1', target: '801' },
      { callId: 'c1', target: '801' },
    ]);
    await assert.rejects(
      () => phone.action({ action: 'transfer', callId: 'c1', target: '803' }),
      /不在转接白名单内/,
    );
    await assert.rejects(
      () => phone.action({ action: 'transfer', callId: 'c1', target: 'sales' }),
      /转接目标无效/,
    );
    await assert.rejects(
      () => phone.action({ action: 'transfer', target: '801' }),
      /缺少通话标识/,
    );
    await assert.rejects(
      () => phone.action({ action: 'transfer', callId: 'c1', target: '' }),
      /请填写转接分机号/,
    );
  } finally {
    await phone.dispose();
  }
});

// sip_transfer 工具（DSH 助手/机主任务主动转接）：复用软电话服务校验与 REFER 发送，
// 只转接当前 active 的实时通话，并以 waitTransferOutcome() 的 NOTIFY 终态判定成功；
// 开关关闭、没有活跃通话或参数畸形时必须在调用电话动作前拒绝。
test('sip_transfer tool validates switch, active call and target before transferring', async () => {
  const makeTool = ({ config = {}, calls = [], transferImpl } = {}) => {
    const transfers = [];
    const waits = [];
    const phone = {
      transfer: transferImpl || (async ({ callId, target }) => {
        transfers.push({ callId, target });
        return { ok: true, callId, target, state: 'accepted' };
      }),
    };
    const notifier = {
      getLiveCalls: () => calls,
      waitTransferOutcome: async (callId, timeoutMs) => {
        waits.push({ callId, timeoutMs });
        return { state: 'completed', target: '801', code: 200, message: '已转接至分机 801。' };
      },
    };
    const tool = createTransferTool({
      getConfig: () => ({ aiTransferEnabled: true, ...config }),
      phone,
      notifier,
    });
    return { tool, transfers, waits };
  };
  const activeCall = [{ callId: 'active-1', state: 'active' }];

  // aiTransferEnabled=false 时即使有活跃通话也必须在任何电话动作前拒绝。
  const disabled = makeTool({ config: { aiTransferEnabled: false }, calls: activeCall });
  await assert.rejects(() => disabled.tool.execute({ target: '801' }, {}), /aiTransferEnabled/);
  assert.deepEqual(disabled.transfers, []);
  assert.deepEqual(disabled.waits, []);

  // 只有振铃中的来电而没有 active 通话时不能转接。
  const noActive = makeTool({ calls: [{ callId: 'ringing-1', state: 'ringing' }] });
  await assert.rejects(() => noActive.tool.execute({ target: '801' }, {}), /当前没有可转接的通话/);
  assert.deepEqual(noActive.transfers, []);

  // 畸形参数（非字符串或空白）在查找通话前拒绝。
  const invalid = makeTool({ calls: activeCall });
  await assert.rejects(() => invalid.tool.execute({ target: 801 }, {}), /target 必须是/);
  await assert.rejects(() => invalid.tool.execute({ target: '   ' }, {}), /target 必须是/);
  await assert.rejects(() => invalid.tool.execute({}, {}), /target 必须是/);
  assert.deepEqual(invalid.transfers, []);

  // 正常路径：只在唯一的 active 通话上调用 phone.transfer，并等待 45 秒内的 NOTIFY 终态。
  const ok = makeTool({
    calls: [
      { callId: 'ringing-1', state: 'ringing' },
      { callId: 'active-1', state: 'active' },
    ],
  });
  const result = await ok.tool.execute({ target: '801' }, {});
  assert.deepEqual(ok.transfers, [{ callId: 'active-1', target: '801' }]);
  assert.deepEqual(ok.waits, [{ callId: 'active-1', timeoutMs: 45000 }]);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.callId, 'active-1');
  assert.equal(result.target, '801');
  assert.equal(result.state, 'completed');
  assert.equal(result.code, 200);
  assert.match(ok.tool.output.render([], result)[0].text, /通话已成功转接到分机 801/);

  // 目标/白名单校验由 phone.transfer() 统一负责，工具层必须原样传播其拒绝。
  const denied = makeTool({
    calls: activeCall,
    transferImpl: async () => {
      throw new Error('目标分机 803 不在转接白名单内。');
    },
  });
  await assert.rejects(() => denied.tool.execute({ target: '803' }, {}), /不在转接白名单内/);
  assert.deepEqual(denied.waits, []);
});

test('sip_transfer tool reports failed NOTIFY outcome without claiming success', async () => {
  const phone = {
    transfer: async ({ callId, target }) => ({ ok: true, callId, target: '801', state: 'accepted' }),
  };
  const notifier = {
    getLiveCalls: () => [{ callId: 'active-1', state: 'active' }],
    waitTransferOutcome: async () => ({
      state: 'failed',
      target: '801',
      code: 486,
      message: '转接中（486 Busy Here）。',
    }),
  };
  const tool = createTransferTool({
    getConfig: () => ({ aiTransferEnabled: true }),
    phone,
    notifier,
  });
  const result = await tool.execute({ target: '值班' }, {});
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.target, '801');
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 486);
  assert.equal(result.message, '转接中（486 Busy Here）。');
  assert.match(tool.output.render([], result)[0].text, /转接分机 801 未成功/);
  assert.doesNotMatch(tool.output.render([], result)[0].text, /已成功转接/);
});

// 未接来电提示只保存在运行期内存：state 暴露未确认列表，ack-missed 可逐条或全部清除，
// 同一通 callId 重复事件不会重复提示；即使日志关闭也要能提示。
test('phone service exposes and acknowledges runtime missed calls', async () => {
  const notifier = new EventEmitter();
  notifier.getLiveCalls = () => [];
  notifier.getRegistrationState = () => ({
    configured: true,
    registerRequired: true,
    registered: true,
    stackActive: true,
    expiresAt: null,
  });
  const config = normalizeConfig({
    server: '127.0.0.1',
    username: 'notify',
    password: 'test-password',
    recipients: { 店长: '1001', 值班: '1002' },
  });
  const phone = new SipPhoneService({
    ctx: {},
    getConfig: () => config,
    notifier,
    log: () => {},
  });
  const ai = attachAiPhoneToPhone(phone);
  try {
    assert.deepEqual((await phone.state()).missed, []);
    notifier.emit('missed-call', {
      callId: 'missed-1',
      peer: '1001',
      peerAlias: '店长',
      startedAt: '2026-12-23T00:00:00.000Z',
      endedAt: '2026-12-23T00:00:05.000Z',
      reason: 'ring-timeout',
    });
    notifier.emit('missed-call', {
      callId: 'missed-1',
      peer: '1001',
      peerAlias: '店长',
      startedAt: '2026-12-23T00:00:00.000Z',
      endedAt: '2026-12-23T00:00:05.000Z',
      reason: 'ring-timeout',
    });
    notifier.emit('missed-call', {
      callId: 'missed-2',
      peer: '1002',
      peerAlias: '值班',
      startedAt: '2026-12-23T00:01:00.000Z',
      endedAt: '2026-12-23T00:01:04.000Z',
      reason: 'cancelled',
    });
    const state = await phone.state();
    assert.equal(state.missed.length, 2);
    assert.deepEqual(state.missed.map((item) => item.callId), ['missed-1', 'missed-2']);
    assert.equal(state.missed[0].peerAlias, '店长');
    assert.equal(state.missed[1].reason, 'cancelled');

    assert.deepEqual(await phone.action({ action: 'ack-missed', callId: 'missed-1' }), {
      ok: true,
      missed: 1,
    });
    assert.deepEqual((await phone.state()).missed.map((item) => item.callId), ['missed-2']);
    assert.deepEqual(await phone.action({ action: 'ack-missed' }), { ok: true, missed: 0 });
    assert.deepEqual((await phone.state()).missed, []);
    await assert.rejects(
      () => phone.action({ action: 'ack-missed', callId: 42 }),
      /通话标识无效/,
    );
  } finally {
    await phone.dispose();
  }
});

// 组件行：基础 SIP 行建运行时；AI 行与审批行在基础运行时存活时挂接，停用时自动摘除。
test('component rows attach and detach independently with dependency order', async () => {
  // 先启用 AI 与审批行、后启用基础行：基础行出现前不注册任何工具/监听器。
  const order = makePluginContext();
  applyAi(order.ctx);
  applyApproval(order.ctx);
  try {
    assert.equal(order.tools.length, 0);
    assert.equal(order.skills.length, 0);
    assert.equal(order.approvalListeners.length, 0);
    assert.equal(order.questionListeners.length, 0);
    apply(order.ctx, {});
    assert.equal(order.tools.length, 4);
    assert.equal(order.skills.length, 4);
    assert.equal(order.approvalListeners.length, 1);
    assert.equal(order.questionListeners.length, 1);
  } finally {
    await disposeAll(order.cleanups);
  }

  // 只启用基础 + AI 行：没有审批监听器；停用 AI 行后工具/技能/提问桥全部摘除。
  const aiOnly = makePluginContext();
  applyRows(aiOnly.ctx, {}, { approval: false });
  try {
    assert.equal(aiOnly.tools.length, 4);
    assert.equal(aiOnly.approvalListeners.length, 0);
    assert.equal(aiOnly.questionListeners.length, 1);
    // cleanups 顺序：0 基础运行时 dispose，1 摘除基础注册，2 AI 行清理。
    await aiOnly.cleanups[2]();
    assert.equal(aiOnly.tools.length, 0);
    assert.equal(aiOnly.skills.length, 0);
    assert.equal(aiOnly.questionListeners.length, 0);
  } finally {
    await disposeAll(aiOnly.cleanups);
  }

  // 停用审批行只摘除审批监听器，AI 工具与提问桥保留。
  const approvalOnly = makePluginContext();
  applyRows(approvalOnly.ctx, {});
  try {
    assert.equal(approvalOnly.approvalListeners.length, 1);
    // cleanups 顺序：0/1 基础行，2 AI 行，3 审批行。
    await approvalOnly.cleanups[3]();
    assert.equal(approvalOnly.approvalListeners.length, 0);
    assert.equal(approvalOnly.tools.length, 4);
    assert.equal(approvalOnly.questionListeners.length, 1);
  } finally {
    await disposeAll(approvalOnly.cleanups);
  }
});

test('phone state reports component attachments and AI actions require the AI adapter', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-sip-components-'));
  const notifier = new EventEmitter();
  notifier.getLiveCalls = () => [];
  notifier.getLiveDialog = () => null;
  notifier.getRegistrationState = () => ({ configured: true, registerRequired: true, registered: false, stackActive: false, expiresAt: null });
  const config = normalizeConfig({
    server: '127.0.0.1',
    username: 'notify',
    password: 'p',
    recipients: { 店长: '1001' },
    aiModeEnabled: true,
  });
  const phone = new SipPhoneService({
    ctx: {},
    getConfig: () => config,
    notifier,
    contactFile: path.join(dir, 'contacts.json'),
    log: () => {},
  });
  try {
    // 未挂接 AI 适配器：基础 SIP 存在，AI 与审批均未挂接。
    let state = await phone.state();
    assert.deepEqual(state.components, { sip: true, ai: false, approval: false });
    assert.equal(state.aiModeEnabled, false);
    assert.equal(state.aiThreads.length, 0);
    await assert.rejects(() => phone.action({ action: 'set-ai-mode', enabled: true }), /未知的软电话操作/);
    // 挂接 AI 适配器后 AI 组件变为启用；审批仍等待审批行挂接。
    attachAiPhoneToPhone(phone);
    state = await phone.state();
    assert.deepEqual(state.components, { sip: true, ai: true, approval: false });
    assert.equal(state.aiModeEnabled, true);
    phone.setApprovalAttached(true);
    state = await phone.state();
    assert.deepEqual(state.components, { sip: true, ai: true, approval: true });
  } finally {
    await phone.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
