// Host 插件入口测试（离线）：用最小 ctx mock 加载 index.js 的 apply/Config，
// 校验插件装配契约而非真实 SIP 拨号。覆盖：
// - 三个独立开关默认关闭，数值/模型默认值符合 schema，显式配置可透传；
// - 工具、技能与审批监听器的注册顺序、名称、schema 形状和 prepend 选项；
// - 关闭电话确认/完成通知时工具仍注册，但 execute 在进入任何呼叫路径前拒绝；
// - 关闭审批电话桥时监听器立即委托 next()，桌面结果原样返回且只调用一次；
// - 通过 ctx.effect 收集注册返回的清理器，为卸载/清理路径保留验证抓手。
import assert from 'node:assert/strict';
import test from 'node:test';

import { apply, Config } from '../index.js';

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
