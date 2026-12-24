// Host 插件入口测试（离线）：用最小 ctx mock 加载 index.js 的 apply/Config，
// 校验插件装配契约而非真实 SIP 拨号。覆盖：
// - 三个独立开关默认关闭，数值/模型默认值符合 schema，显式配置可透传；
// - 工具、技能与审批监听器的注册顺序、名称、schema 形状和 prepend 选项；
// - 关闭电话确认/完成通知时工具仍注册，但 execute 在进入任何呼叫路径前拒绝；
// - 关闭审批电话桥时监听器立即委托 next()，桌面结果原样返回且只调用一次；
// - 通过 ctx.effect 收集注册返回的清理器，为卸载/清理路径保留验证抓手。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { WebSocket } from 'ws';

import { apply, Config } from '../index.js';
import { normalizeConfig } from '../lib/core/config/config.js';
import { CallMediaBridge } from '../lib/telephony/phone/media-bridge.js';
import { SipPhoneService } from '../lib/telephony/phone/service.js';

// 创建最小 Host 上下文并收集注册副作用：
// tools/skills 记录注册定义，approvalListeners 只记录 approval/request 监听器，
// cleanups 通过 effect 收集清理函数；所有 register/on 都返回 no-op 清理器。
function makePluginContext() {
  const tools = [];
  const skills = [];
  const cleanups = [];
  const approvalListeners = [];
  const ctx = {
    // 模拟可选服务未通过 ctx.get 注入；index.js 应回退到 ctx.skills 等直接属性。
    get() {
      return undefined;
    },
    tools: {
      // 收集工具定义并返回清理函数，符合 DSH register 的生命周期约定。
      register(definition) {
        tools.push(definition);
        return () => {};
      },
    },
    skills: {
      // 收集内置技能定义并返回清理函数，供注册顺序断言使用。
      register(skill) {
        skills.push(skill);
        return () => {};
      },
    },
    // 只关心 approval/request；记录第三个参数以便校验 prepend，返回清理函数。
    on(event, handler, options) {
      if (event === 'approval/request') {
        approvalListeners.push({ event, handler, options });
      }
      return () => {};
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
  return { ctx, tools, skills, cleanups, approvalListeners };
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
  assert.equal(defaults.completionNotifyEnabled, false);
  assert.equal(defaults.approvalPhoneEnabled, false);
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
    completionNotifyEnabled: true,
    approvalPhoneEnabled: true,
    decisionMaxTurns: 1,
    decisionMinConfidence: 0.9,
    shortSpeechMaxChars: 80,
  }).get();
  assert.equal(configured.decisionEnabled, true);
  assert.equal(configured.completionNotifyEnabled, true);
  assert.equal(configured.approvalPhoneEnabled, true);
  assert.equal(configured.decisionMaxTurns, 1);
  assert.equal(configured.decisionMinConfidence, 0.9);
  assert.equal(configured.shortSpeechMaxChars, 80);
});

// 覆盖 apply 的装配顺序与注册形状：三个工具按固定顺序注册（即使默认关闭也
// 注册给模型）、输出 schema 属性必须是单个 type 字符串、三个内置技能顺序正确；
// 审批监听器只注册一次，事件为 approval/request，带 prepend:true 且签名为
// (request, next) 两参，确保电话桥能先于桌面应答者并委托 next()。
test('the Host registers all three tools, three skills, and a prepended approval listener', () => {
  const { ctx, tools, skills, approvalListeners } = makePluginContext();
  // 空配置即全默认状态，用来验证关闭开关不影响注册。
  apply(ctx, {});
  // 工具注册顺序与名称是模型可见契约，三个工具必须全部注册。
  assert.deepEqual(tools.map((tool) => tool.name), [
    'sip_notify',
    'sip_ask_decision',
    'sip_notify_completion',
  ]);
  // DSH 输出 schema 的 type 只接受单个字符串；数组写法会让工具注册被拒绝。
  for (const tool of tools) {
    for (const property of Object.values(tool.output?.schema?.properties ?? {})) {
      assert.equal(Array.isArray(property.type), false, 'DSH output schemas need a single type string');
    }
  }
  // 三个内置技能与工具一一对应，顺序稳定以便模型按提示词路由。
  assert.deepEqual(skills.map((skill) => skill.name), [
    'sip-phone-notify',
    'sip-phone-confirm',
    'sip-phone-complete',
  ]);
  // prepend 让电话桥位于 waterfall 最前，既能调用 next() 又能保留电话兜底控制权。
  assert.equal(approvalListeners.length, 1);
  assert.equal(approvalListeners[0].event, 'approval/request');
  assert.deepEqual(approvalListeners[0].options, { prepend: true });
  // waterfall 处理函数必须接收 (request, next) 两个参数，否则无法委托桌面结果。
  assert.equal(approvalListeners[0].handler.length, 2, 'approval waterfall handlers take (request, next)');
});

// 覆盖关闭开关时的执行短路：默认 apply 后 sip_ask_decision 与
// sip_notify_completion 仍可被找到，但 execute 必须直接 reject 出带开关名的
// 错误，在参数校验、服务调用或拨号之前失败。
test('disabled decision and completion tools fail before any call path is entered', async () => {
  const { ctx, tools } = makePluginContext();
  // 默认配置的三个开关均为关闭，验证工具已注册但执行被拒绝。
  apply(ctx, {});
  const decision = tools.find((tool) => tool.name === 'sip_ask_decision');
  const completion = tools.find((tool) => tool.name === 'sip_notify_completion');
  // 拒绝信息应点出对应开关名，方便调用者定位需要开启的配置项。
  await assert.rejects(
    () => decision.execute({ question: '是否同意？' }, {}),
    /decisionEnabled/,
  );
  // 完成通知同样必须在任何语音合成/拨号前 fail-closed。
  await assert.rejects(
    () => completion.execute({ result: '已经处理完成。' }, {}),
    /completionNotifyEnabled/,
  );
});

// 覆盖关闭状态下的审批委托：默认 approvalPhoneEnabled=false，调用记录的
// approval/request 监听器应立刻 next()，不等待宽限期也不拦截；桌面应答者返回的
// 'rejected' 必须原样透传，next 恰好调用一次，不能因为电话桥而拨号或改写结果。
test('disabled approval phone bridge delegates to the next answerer', async () => {
  const { ctx, approvalListeners } = makePluginContext();
  // 默认未开启审批电话，监听器仍应存在并执行委托路径。
  apply(ctx, {});
  // next 计数验证只委托一次；返回 rejected 代表桌面明确拒绝，电话桥不得覆盖。
  let calls = 0;
  const outcome = await approvalListeners[0].handler({}, async () => {
    calls += 1;
    return 'rejected';
  });
  assert.equal(outcome, 'rejected');
  assert.equal(calls, 1);
});

// 有 Web 载体时 Host 在 Connection 的精确 Fetch 路由上注册只读日志接口；
// 该路由只允许 owner Peer 访问（由 Connection 负责），无 connection 服务的测试
// 或非 Web 装配中跳过注册，不影响 SIP 呼叫。
test('the Host registers the call log, phone state, and action routes when connection.fetch is available', async () => {
  const { ctx } = makePluginContext();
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
  try {
    const result = await phone.dial({ number: '121', mode: 'softphone' });
    assert.equal(attempts, 2);
    assert.equal(refreshes, 1);
    assert.equal(result.call.callId, 'c-retry');
  } finally {
    await phone.dispose();
  }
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
