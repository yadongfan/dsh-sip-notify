// 客户端插件测试（离线）：用 Node 内置测试运行器加载单文件 UMD 的 client.js，
// 并通过 mock 的 locale/slots/effect 与真实 React 渲染校验配置表单。
// 覆盖四类契约：
// - Host/Client 一致性：中英词典键数对齐，空白配置下的对话默认值与
//   Host 的 DIALOGUE_DEFAULTS 一致，防止客户端副本随 Host 演进发生漂移。
// - 表单渲染：真实 SSR/TestRenderer 输出中文与英文分区标题、字段控件、
//   密码框、复选框、下拉选项、模板文本域和 summary 文案。
// - 加载、只读与不可用状态：ready 之外的状态提示、只读部署提示与按钮禁用。
// - 保存与校验：按按钮文字点击保存后 form.mutate 收到完整字段和 revision；
//   传输方式联动端口/SRTP/TLS 字段，客户端校验在 mutate 之前拦截非法草稿。
import assert from 'node:assert/strict';
import test from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer from 'react-test-renderer';

import { DIALOGUE_DEFAULTS } from '../lib/dialogue/templates.js';

// react-test-renderer 在非浏览器环境要求显式声明 act 环境，否则交互更新会告警。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// client.js 通过 window.__ModuleLoader__.load 注册 UMD 定义而不是导出模块；
// 先放好加载器桩，把 factory 捕获下来，才能在测试里注入 mock ctx 并调用 apply。
let capturedLoader;
globalThis.window = {
  __ModuleLoader__: {
    // 捕获 UMD 定义供 makePlugin 调用 factory 与 apply；真实加载器也走同一入口。
    load(definition) {
      capturedLoader = definition;
    },
  },
};
// 桩就绪后再动态导入 client.js，避免它在导入时访问不存在的 window。
await import('../client.js');

// 构造最小 DSH 客户端插件上下文并执行 apply：
// 记录注册到 plugins.row.config 的组件、locale 词典和 effect 清理器；
// 供各测试读取注册结果，同时在 slots.inject 中断言请求的插槽名。
function makePlugin() {
  const registered = [];
  const dictionaries = {};
  const effects = [];
  let currentSlot;
  const ctx = {
    locale: {
      // 记录命名空间词典，并返回真实 locale 注册约定所需的清理函数。
      register(namespace, dictionary) {
        dictionaries[namespace] = dictionary;
        return () => {};
      },
      // 测试只验证键名与文案，翻译函数直接返回 key 即可。
      bind() {
        return (key) => key;
      },
    },
    slots: {
      // 记录当前请求的插槽名，立即执行回调模拟插槽就绪；配置表单、左侧入口和
      // 主面板都由同一个客户端插件注册，因此这里不再只允许一个插槽名。
      inject(name, callback) {
        currentSlot = name;
        return callback();
      },
      // 捕获表单组件与元数据，返回 no-op 清理器以符合 DSH 注册契约。
      register(options, component) {
        registered.push({ slot: currentSlot, options, component });
        return () => {};
      },
    },
    // 立即执行回调并收集其返回的清理函数，模拟插件卸载时的 effect 生命周期。
    effect(callback) {
      const disposer = callback();
      if (typeof disposer === 'function') {
        effects.push(disposer);
      }
      return () => {};
    },
  };
  // 用只认识 react 的 require 桩执行 UMD 工厂：若客户端偷偷依赖 Node/Host
  // 模块，这里会立刻抛错，保证单文件浏览器加载边界不被破坏。
  const plugin = capturedLoader.factory((id) => {
    if (id === 'react') {
      return React;
    }
    throw new Error(`unexpected client require: ${id}`);
  });
  // apply 触发插槽与词典注册，注册结果留在上面几个数组里供断言。
  plugin.apply(ctx);
  return { plugin, registered, dictionaries, effects };
}

// 返回一份字段齐全、可直接通过客户端校验的表单样本。
// 部分值刻意不同于默认值（如 TLS 端口、置信度阈值），用来确认保存与渲染
// 读取的是 Host 快照而不是组件内硬编码默认值；overrides 用于构造空值/传输变体。
function sampleValue(overrides = {}) {
  return {
    server: '192.168.3.20',
    port: 5061,
    transport: 'tls',
    srtp: true,
    username: 'notify',
    password: 'secret-from-form',
    passwordRef: 'DSH_SIP_NOTIFY_PASSWORD',
    passwordFile: '',
    callLogEnabled: true,
    callLogFile: 'C:\\sip-logs\\calls.jsonl',
    inboundEnabled: true,
    inboundGreeting: '您好，这里是测试语音助理。',
    smsEnabled: true,
    smsMaxChars: 1000,
    smsTimeoutMs: 10000,
    recipients: { 店长: '1001', 值班: '1002' },
    defaultRecipient: '店长',
    register: true,
    tlsVerify: true,
    tlsCaFile: '',
    tlsServerName: '',
    tlsCertFile: '',
    tlsKeyFile: '',
    localPort: 5070,
    publicAddress: '',
    ringTimeoutMs: 30000,
    maxTextChars: 300,
    registerExpiresSeconds: 300,
    registerTimeoutMs: 10000,
    ttsTimeoutMs: 45000,
    speakDelayMs: 250,
    hangupDelayMs: 250,
    hangupWaitMs: 1500,
    recognizeSpeech: true,
    listenTimeoutMs: 10000,
    silenceTimeoutMs: 1500,
    rtpPortMin: 16000,
    rtpPortMax: 16100,
    decisionEnabled: true,
    completionNotifyEnabled: false,
    approvalPhoneEnabled: true,
    decisionMaxTurns: 2,
    decisionModelProvider: '',
    decisionModel: '',
    decisionMinConfidence: 0.75,
    decisionPromptTemplate: '{{question}} 请回答：{{options}}。',
    decisionRetryPrompt: '没有听清。{{question}} 请回答：{{options}}。',
    shortSpeechMaxChars: 100,
    completionMessageTemplate: '{{recipient}}，任务已完成。{{result}}',
    approvalPhoneDelayMs: 12000,
    approvalRecipient: '值班',
    approvalPromptTemplate: '有一项操作需要您确认：{{reason}}。同意请说同意，不同意请说不同意。',
    ...overrides,
  };
}

// 覆盖 UMD 加载器 id、inject 声明、row.config 插槽注册与双语文典完整性：
// 词典必须包含 zh/en 且键数一致，避免新增文案只写一端导致界面回退成 key。
test('client plugin registers the row configuration slot and bilingual dictionaries', () => {
  const { plugin, registered, dictionaries } = makePlugin();
  assert.equal(capturedLoader.id, '@local/dsh-sip-notify');
  assert.deepEqual(plugin.inject, ['slots', 'locale']);
  assert.equal(registered.length, 4);
  const config = registered.find((entry) => entry.slot === 'plugins.row.config');
  assert.equal(config.options.name, 'plugins.row.config');
  assert.equal(config.options.key, '@local/dsh-sip-notify#sip-notify');
  assert.equal(config.options.locale, 'sipNotifyConfig');
  // 左侧入口与主面板使用同一个 id，点击入口才能打开对应的拨打记录页。
  const sidebar = registered.find((entry) => entry.slot === 'sidebar.panellist');
  assert.equal(sidebar.options.name, 'sidebar.panellist');
  assert.equal(sidebar.options.id, 'sip-notify');
  assert.equal(sidebar.options.order, 20);
  assert.equal(sidebar.options.locale, 'sipNotifyConfig');
  assert.equal(sidebar.options.label(), 'panel');
  const main = registered.find((entry) => entry.slot === 'main');
  assert.equal(main.options.name, 'main');
  assert.equal(main.options.key, 'sip-notify');
  assert.equal(main.options.locale, 'sipNotifyConfig');
  const overlay = registered.find((entry) => entry.slot === 'shell.overlay');
  assert.equal(overlay.options.name, 'shell.overlay');
  assert.equal(overlay.options.id, 'sip-notify.incoming');
  assert.equal(overlay.options.locale, 'sipNotifyConfig');
  // 侧栏图标必须渲染成 SVG，不能依赖 DSH 内部 primitives。
  assert.match(
    renderToStaticMarkup(React.createElement(sidebar.component, { size: 16 })),
    /^<svg[^>]*width="16"/,
  );
  assert.ok(dictionaries.sipNotifyConfig.zh);
  assert.ok(dictionaries.sipNotifyConfig.en);
  // 中英文键数必须对齐；新增文案若只补一端，这里会立刻暴露漏译。
  assert.equal(
    Object.keys(dictionaries.sipNotifyConfig.zh).length,
    Object.keys(dictionaries.sipNotifyConfig.en).length,
  );
});

// 以 ready 且可写的快照做真实 React SSR，断言可视化表单而不是 mock 组件：
// 分区标题、密码框、TLS/SRTP 复选、语音识别超时字段、通知对象表单项与保存按钮。
// 通过渲染后的 HTML 断言，能同时发现条件渲染、受控 value 与词典映射回归。
test('configuration page renders SIP, password, TLS/SRTP and recipients as a visual form', () => {
  const { registered, dictionaries } = makePlugin();
  // 用中文词典翻译；缺失 key 时回退到 key 本身，便于断言直接看到漏译名。
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const html = renderToStaticMarkup(React.createElement(registered[0].component, {
    view: 'page',
    t,
    form: {
      state: { status: 'ready', value: sampleValue(), writable: true, revision: 4 },
      // 渲染快照不需要保存：mutate 占位返回 true，满足 form 接口形状。
      mutate: async () => true,
    },
  }));
  // 分区标题与核心标签来自 zh 词典，先确认真实渲染出可见表单结构。
  assert.match(html, /SIP 服务器与账号/);
  assert.match(html, /SIP 密码/);
  assert.match(html, /TLS 与加密媒体/);
  assert.match(html, /启用 SRTP 媒体加密/);
  assert.match(html, /语音识别回复/);
  assert.match(html, /播报后识别对方语音/);
  // 语音识别超时输入用稳定 id 定位，并复用与 Host 字段同名的 key。
  assert.match(html, /id="sip-notify-listenTimeoutMs"/);
  assert.match(html, /id="sip-notify-silenceTimeoutMs"/);
  assert.match(html, /通知对象/);
  // 复选/密码/下拉控件必须保留真实 input 类型与受控值，而非只显示文本。
  assert.match(html, /type="checkbox"/);
  assert.match(html, /value="店长"/);
  assert.match(html, /value="1001"/);
  assert.match(html, /value="192\.168\.3\.20"/);
  assert.match(html, /type="password"/);
    assert.match(html, /id="sip-notify-callLogFile"/);
    assert.match(html, /id="sip-notify-callLogEnabled"/);
    assert.match(html, /id="sip-notify-inboundEnabled"/);
    assert.match(html, /id="sip-notify-inboundGreeting"/);
    assert.match(html, /id="sip-notify-smsEnabled"/);
    assert.match(html, /id="sip-notify-smsMaxChars"/);
    assert.match(html, /id="sip-notify-smsTimeoutMs"/);
  assert.match(html, /<option value="tls" selected="">TLS<\/option>/);
  // 表单底部提供保存按钮，证明页面不是只读摘要。
  assert.match(html, /保存配置/);
});

// 覆盖三个互相独立的电话功能开关与短语音配置区：
// 断言开关、模型、置信度、收件人与四个模板字段的控件 id，模板须渲染为 textarea，
// 审批收件人下拉的当前值应选中快照中的「值班」。
test('configuration page exposes the three independent switches and short-speech settings', () => {
  const { registered, dictionaries } = makePlugin();
  // 同上：用中文词典翻译，缺失 key 时回退到 key。
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const html = renderToStaticMarkup(React.createElement(registered[0].component, {
    view: 'page',
    t,
    form: {
      state: { status: 'ready', value: sampleValue(), writable: true, revision: 6 },
      // 本用例只关心渲染，mutate 占位返回 true 即可。
      mutate: async () => true,
    },
  }));
  assert.match(html, /电话确认、任务完成通知与自动审查/);
  assert.match(html, /id="sip-notify-decisionEnabled"/);
  assert.match(html, /id="sip-notify-completionNotifyEnabled"/);
  assert.match(html, /id="sip-notify-approvalPhoneEnabled"/);
  assert.match(html, /id="sip-notify-decisionModelProvider"/);
  assert.match(html, /id="sip-notify-decisionModel"/);
  assert.match(html, /id="sip-notify-decisionMinConfidence"/);
  assert.match(html, /id="sip-notify-approvalRecipient"/);
  assert.match(html, /id="sip-notify-decisionPromptTemplate"/);
  // 模板是多行文本，必须用 textarea 渲染而不是单行 input。
  assert.match(html, /<textarea[^>]*id="sip-notify-decisionPromptTemplate"/);
  // 受控 select 的选中项应来自表单快照的 approvalRecipient。
  assert.match(html, /<option value="值班" selected="">值班<\/option>/);
});

// 防止客户端副本与 Host 漂移：把快照里的对话默认字段全部置为 undefined，
// 迫使 makeDraft 使用客户端 DIALOGUE_DEFAULTS 回填，再断言渲染出的数值与
// 文本域内容逐项等于 Host lib/dialogue/templates.js 的 DIALOGUE_DEFAULTS。
test('client fallback defaults stay in sync with the Host dialogue defaults', () => {
  const { registered, dictionaries } = makePlugin();
  // 同上：用中文词典翻译，缺失 key 时回退到 key。
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  // 用 undefined 覆盖所有对话默认字段，触发客户端 makeDraft 中的 ?? 回退。
  const blankDialogue = Object.fromEntries(Object.keys(DIALOGUE_DEFAULTS).map((key) => [key, undefined]));
  const html = renderToStaticMarkup(React.createElement(registered[0].component, {
    view: 'page',
    t,
    form: {
      state: { status: 'ready', value: sampleValue(blankDialogue), writable: true, revision: 2 },
      // 此用例只渲染默认值，不触发保存；mutate 占位即可。
      mutate: async () => true,
    },
  }));
  // 从静态 HTML 中按 id 提取受控 input 的 value 属性，作为渲染结果断言。
  const inputValue = (key) => (
    new RegExp(`id="sip-notify-${key}"[^>]*value="([^"]*)"`).exec(html)?.[1]
  );
  // 数值/字符串字段的渲染值必须等于 Host 默认值，任何一端修改都会让测试失败。
  for (const key of [
    'decisionMaxTurns',
    'decisionModelProvider',
    'decisionModel',
    'decisionMinConfidence',
    'shortSpeechMaxChars',
    'approvalPhoneDelayMs',
  ]) {
    assert.equal(inputValue(key), String(DIALOGUE_DEFAULTS[key]), key);
  }
  // 模板字段按 textarea 文本内容比对，确保完整口播稿默认值与 Host 一致。
  for (const key of Object.keys(DIALOGUE_DEFAULTS).filter((name) => name.endsWith('Template') || name.endsWith('Prompt'))) {
    assert.ok(html.includes(`>${DIALOGUE_DEFAULTS[key]}</textarea>`), key);
  }
});

// 覆盖传输方式条件渲染与英文界面：UDP 快照下不应出现仅 TLS 使用的字段，
// 英文词典应输出对应分区与保存按钮；summary 视图返回英文简介。
test('configuration page hides TLS-only fields for UDP and renders an English summary', () => {
  const { registered, dictionaries } = makePlugin();
  // 使用英文词典翻译，验证 en 文案与控件映射完整。
  const t = (key) => dictionaries.sipNotifyConfig.en[key] || key;
  const html = renderToStaticMarkup(React.createElement(registered[0].component, {
    view: 'page',
    t,
    form: {
      state: {
        status: 'ready',
        value: sampleValue({ transport: 'udp', srtp: false }),
        writable: true,
        revision: 5,
      },
      // 英文渲染用例不涉及保存，保留占位 mutate。
      mutate: async () => true,
    },
  }));
  assert.match(html, /SIP server and account/);
  // 非 TLS 传输时整个 TLS 分区不渲染，避免暴露不适用的 SRTP/证书字段。
  assert.doesNotMatch(html, /TLS and encrypted media/);
  assert.match(html, /Notification recipients/);
  assert.match(html, /Save configuration/);
  // summary 插槽只需要一行概览，不接收 form；英文文案必须匹配 en 词典。
  const summary = renderToStaticMarkup(React.createElement(registered[0].component, {
    view: 'summary',
    t,
  }));
  assert.match(summary, /Configure SIP, recipients, phone confirmation, task-completion notices, and approval calls\./);
});

// 覆盖配置页的三种非正常交互状态：loading 显示读取提示，unavailable 显示
// 不可用提示，ready 但 writable=false 时显示只读提示并禁用保存按钮。
test('configuration page shows loading/unavailable and respects read-only state', () => {
  const { registered, dictionaries } = makePlugin();
  // 同上：用中文词典翻译，缺失 key 时回退到 key。
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  // loading 快照尚无 value，不应生成草稿，只渲染状态提示。
  const loading = renderToStaticMarkup(React.createElement(registered[0].component, {
    view: 'page',
    t,
    // 加载态只验证提示文案，mutate 不会被触发。
    form: {
      state: { status: 'loading' },
      // 加载态没有可保存的配置，占位 mutate 只用于满足表单接口形状。
      mutate: async () => true
    },
  }));
  assert.match(loading, /正在读取配置/);
  // 缺少可编辑 schema/表单时就地提示不可用，而不是抛错白屏。
  const unavailable = renderToStaticMarkup(React.createElement(registered[0].component, {
    view: 'page',
    t,
    // 不可用态同样不会触发保存，保留占位 mutate。
    form: {
      state: { status: 'unavailable' },
      // 不可用态不会调用保存，占位 mutate 不会影响断言。
      mutate: async () => true
    },
  }));
  assert.match(unavailable, /配置暂不可用/);
  // 只读部署仍展示当前值，但所有输入与保存按钮都应禁用。
  const readOnly = renderToStaticMarkup(React.createElement(registered[0].component, {
    view: 'page',
    t,
    form: {
      state: { status: 'ready', value: sampleValue(), writable: false, revision: 1 },
      // 只读态 mutate 应永不调用，返回 false 表明 Host 也会拒绝写入。
      mutate: async () => false,
    },
  }));
  assert.match(readOnly, /当前部署的设置为只读/);
  // 只读时保存按钮必须 disabled，保证客户端无法提交修改。
  assert.match(readOnly, /<button[^>]*disabled=""/);
});

// 按按钮的可见文案（而不是 CSS 类或组件位置）查找按钮，模拟用户视角定位；
// TestRenderer 中文本节点位于 button.children 里，因此直接按子节点比对。
function buttonByText(root, label) {
  return root.findAllByType('button').find((button) => (
    button.children.some((child) => child === label)
  ));
}

// 覆盖保存主流程：用 TestRenderer 挂载真实组件，按可见文案点击「保存配置」，
// 断言 form.mutate 恰好调用一次、携带原始 revision 与完整的 set operations，
// 并核对 SIP/密码/TLS/SRTP/通知对象/三个开关/短语音字段的值，以及成功提示。
test('saving the visual form submits the SIP, password, TLS/SRTP and recipient fields', async () => {
  const { registered, dictionaries } = makePlugin();
  // 同上：用中文词典翻译，缺失 key 时回退到 key。
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  // 记录 mutate 的调用参数，验证保存只提交一次且带完整字段操作。
  const calls = [];
  const form = {
    state: { status: 'ready', value: sampleValue(), writable: true, revision: 9 },
    // 记录调用参数并返回接受结果，用于同时断言调用次数、revision 与字段操作。
    mutate: async (operations, revision) => {
      calls.push({ operations, revision });
      return true;
    },
  };
  let renderer;
  // 用 act 包住挂载与交互，确保 React 状态更新和 effect 在断言前完成刷新。
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(React.createElement(registered[0].component, {
      view: 'page',
      t,
      form,
    }));
  });
  // 通过可见文字定位保存按钮，避免测试依赖内部类名或 DOM 顺序。
  const saveButton = buttonByText(renderer.root, '保存配置');
  assert.ok(saveButton);
  // 直接调用按钮的 onClick 并 await 异步 save，让提交后的 setMessage 进入状态。
  await TestRenderer.act(async () => {
    await saveButton.props.onClick();
  });
  assert.equal(calls.length, 1);
  // revision 必须原样回传，Host 才能用乐观锁拒绝并发覆盖。
  assert.equal(calls[0].revision, 9);
  // 把 path 数组拍平成 key → value，便于逐字段核对 operations 内容而不依赖顺序。
  const byPath = new Map(calls[0].operations.map((operation) => [operation.path.join('.'), operation.value]));
  // SIP 连接、密码、TLS/SRTP、通知对象、语音识别与三个开关都必须随表单一起保存。
  assert.equal(byPath.get('server'), '192.168.3.20');
  assert.equal(byPath.get('port'), 5061);
  assert.equal(byPath.get('transport'), 'tls');
  assert.equal(byPath.get('srtp'), true);
  assert.equal(byPath.get('username'), 'notify');
  assert.equal(byPath.get('password'), 'secret-from-form');
  assert.equal(byPath.get('callLogFile'), 'C:\\sip-logs\\calls.jsonl');
  assert.equal(byPath.get('callLogEnabled'), true);
  assert.equal(byPath.get('inboundEnabled'), true);
  assert.equal(byPath.get('inboundGreeting'), '您好，这里是测试语音助理。');
  assert.equal(byPath.get('smsEnabled'), true);
  assert.equal(byPath.get('smsMaxChars'), 1000);
  assert.equal(byPath.get('smsTimeoutMs'), 10000);
  assert.deepEqual(byPath.get('recipients'), { 店长: '1001', 值班: '1002' });
  assert.equal(byPath.get('defaultRecipient'), '店长');
  assert.equal(byPath.get('tlsVerify'), true);
  assert.equal(byPath.get('recognizeSpeech'), true);
  assert.equal(byPath.get('listenTimeoutMs'), 10000);
  assert.equal(byPath.get('silenceTimeoutMs'), 1500);
  assert.equal(byPath.get('decisionEnabled'), true);
  assert.equal(byPath.get('completionNotifyEnabled'), false);
  assert.equal(byPath.get('approvalPhoneEnabled'), true);
  // 对话默认数值、审批收件人与模板也要提交，确保没有遗漏字段。
  assert.equal(byPath.get('decisionMaxTurns'), 2);
  assert.equal(byPath.get('decisionMinConfidence'), 0.75);
  assert.equal(byPath.get('shortSpeechMaxChars'), 100);
  assert.equal(byPath.get('approvalPhoneDelayMs'), 12000);
  assert.equal(byPath.get('approvalRecipient'), '值班');
  assert.equal(byPath.get('decisionPromptTemplate'), '{{question}} 请回答：{{options}}。');
  // mutate 返回 true 后应显示成功提示，让用户知道保存已被接受。
  const status = renderer.root.findAllByType('p').find((node) => node.children.includes('已保存。'));
  assert.ok(status);
  // 测试结束卸载树，避免残留组件状态影响后续用例。
  await TestRenderer.act(async () => {
    renderer.unmount();
  });
});

// 覆盖传输方式联动与客户端校验：切到 UDP 后 SRTP 输入消失、端口默认值从
// 5061 跟随为 5060；切回 TLS 不会自动恢复 SRTP；只填客户端证书时点击保存，
// 应在 form.mutate 之前被 tlsPair 校验拦截并显示错误，calls 保持为 0。
test('changing transport away from TLS clears SRTP, updates the port, and validation blocks invalid drafts', async () => {
  const { registered, dictionaries } = makePlugin();
  // 同上：用中文词典翻译，缺失 key 时回退到 key。
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  // 记录 mutate 是否被调用；本用例的非法草稿必须在客户端校验阶段被拦下。
  const calls = [];
  const form = {
    state: { status: 'ready', value: sampleValue(), writable: true, revision: 3 },
    // 只记录提交，不返回额外结果；验证不通过时这里不应被执行。
    mutate: async (operations) => {
      calls.push(operations);
      return true;
    },
  };
  let renderer;
  // 挂载可写表单，后续通过受控元素触发与用户输入等价的状态变更。
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(React.createElement(registered[0].component, {
      view: 'page',
      t,
      form,
    }));
  });
  // 按 type + 稳定 id 定位传输方式 select，避免依赖标签文本或渲染顺序。
  const select = renderer.root.find((node) => (
    node.type === 'select' && node.props.id === 'sip-notify-transport'
  ));
  // 触发受控 select 的 onChange，模拟用户把传输方式切到 UDP。
  await TestRenderer.act(async () => {
    select.props.onChange({ target: { value: 'udp' } });
  });
  // TLS 分区条件卸载后，SRTP 复选框不应留在 DOM 中。
  const hiddenSrtp = renderer.root.findAll((node) => (
    node.type === 'input' && node.props.id === 'sip-notify-srtp'
  ));
  assert.equal(hiddenSrtp.length, 0);
  // 端口原先仍是 TLS 默认值时，应随传输方式切换为 UDP 默认端口 5060。
  const port = renderer.root.find((node) => (
    node.type === 'input' && node.props.id === 'sip-notify-port'
  ));
  assert.equal(port.props.value, '5060');

  // 切回 TLS 后把客户端证书/私钥改成只填一半，验证配对校验。
  const tlsSelect = renderer.root.find((node) => (
    node.type === 'select' && node.props.id === 'sip-notify-transport'
  ));
  await TestRenderer.act(async () => {
    tlsSelect.props.onChange({ target: { value: 'tls' } });
  });
  // 切回 TLS 后 SRTP 仍保持关闭：联动只清除，不自动重新启用加密。
  const srtp = renderer.root.find((node) => (
    node.type === 'input' && node.props.id === 'sip-notify-srtp'
  ));
  assert.equal(srtp.props.checked, false);
  // 仅填写客户端证书而私钥留空，构造必须失败的 TLS 配对草稿。
  const cert = renderer.root.find((node) => (
    node.type === 'input' && node.props.id === 'sip-notify-tlsCertFile'
  ));
  await TestRenderer.act(async () => {
    cert.props.onChange({ target: { value: 'client.crt' } });
  });
  const saveButton = buttonByText(renderer.root, '保存配置');
  // 保存应先跑本地 validateDraft；配对错误会阻止 form.mutate 调用。
  await TestRenderer.act(async () => {
    await saveButton.props.onClick();
  });
  assert.equal(calls.length, 0);
  // 错误提示直接展示在表单内，说明校验失败原因而不是静默丢弃草稿。
  assert.ok(renderer.root.findAllByType('p').some((node) => (
    node.children.join('').includes('TLS 客户端证书和私钥必须同时填写')
  )));
  // 卸载交互测试的渲染树，释放挂载状态。
  await TestRenderer.act(async () => {
    renderer.unmount();
  });
});

// 呼叫日志路径的客户端早期校验：相对路径必须在 form.mutate 之前被拦下，
// 并显示可读错误；绝对路径或留空由 Host 再按平台规则最终校验。
test('the call log path must be absolute before the form is saved', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const calls = [];
  const form = {
    state: {
      status: 'ready',
      value: sampleValue({ callLogFile: 'logs/calls.jsonl' }),
      writable: true,
      revision: 2,
    },
    mutate: async (operations) => {
      calls.push(operations);
      return true;
    },
  };
  let renderer;
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(React.createElement(registered[0].component, {
      view: 'page',
      t,
      form,
    }));
  });
  const saveButton = buttonByText(renderer.root, '保存配置');
  await TestRenderer.act(async () => {
    await saveButton.props.onClick();
  });
  assert.equal(calls.length, 0);
  assert.ok(renderer.root.findAllByType('p').some((node) => (
    node.children.join('').includes('呼叫日志文件必须是绝对路径')
  )));
  await TestRenderer.act(async () => {
    renderer.unmount();
  });
});

// 左侧入口打开的主面板：默认显示拨号盘，从 Host 的 state 路由读取通话记录，
// 切到“通话记录”后展示成功/失败、类型、收件人、时长与错误；请求带同源凭据并绕过缓存。
test('the sidebar panel renders the dial pad and call records from the Host state route', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init });
    return new Response(JSON.stringify({
      ok: true,
      live: [],
      incoming: [],
      contacts: [{ alias: '店长', number: '1001' }],
      messages: [],
      features: { inbound: true, sms: true },
      calls: [
        {
          event: 'call',
          kind: 'notify',
          outcome: 'completed',
          ok: true,
          recipient: '店长',
          durationMs: 1500,
          audioCodec: 'Opus',
          rounds: 0,
          endedAt: '2026-12-23T00:00:01.500Z',
        },
        {
          event: 'call',
          kind: 'approval',
          outcome: 'failed',
          ok: false,
          recipient: '值班',
          durationMs: 800,
          error: 'SIP 注册认证失败',
          endedAt: '2026-12-23T00:00:00.000Z',
        },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  let renderer;
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    // 等待 effect 中的 fetch 与 setState 完成。
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'http://127.0.0.1:1679/api/sip-notify/state');
    assert.equal(requests[0].init.credentials, 'same-origin');
    assert.equal(requests[0].init.cache, 'no-store');
    const keys = renderer.root.findAllByType('button').filter((node) => (
      String(node.props.className || '').includes('sip-phone-key')
    ));
    assert.equal(keys.length, 12);
    const callsTab = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-tab') && node.children.join('') === '通话记录'
    ));
    assert.ok(callsTab);
    await TestRenderer.act(async () => {
      callsTab.props.onClick();
    });
    assert.equal(renderer.root.findAllByType('article').length, 2);
    assert.ok(renderer.root.findAllByType('strong').some((node) => node.children.includes('店长')));
    assert.ok(renderer.root.findAllByType('strong').some((node) => node.children.includes('值班')));
    assert.ok(renderer.root.findAllByType('p').some((node) => node.children.join('').includes('SIP 注册认证失败')));
    const spans = renderer.root.findAllByType('span').map((node) => node.children.join(''));
    assert.ok(spans.includes('已完成'));
    assert.ok(spans.includes('失败'));
    assert.ok(spans.includes('审批电话'));
  } finally {
    if (renderer) {
      await TestRenderer.act(async () => {
        renderer.unmount();
      });
    }
    if (originalDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = originalDocument;
    }
    if (originalFetch === undefined) {
      delete globalThis.fetch;
    } else {
      globalThis.fetch = originalFetch;
    }
  }
});

// 来电时面板显示振铃条与接听/拒接入口；短信标签展示会话列表与消息气泡。
test('the sidebar panel shows incoming call controls and SMS threads', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    live: [{
      callId: 'in-1',
      direction: 'inbound',
      state: 'ringing',
      peer: '1001',
      peerAlias: '店长',
      startedAt: '2026-12-23T00:00:00.000Z',
      answeredAt: null,
      endedAt: null,
      transcript: '',
      ai: false,
    }],
    incoming: [{
      callId: 'in-1',
      direction: 'inbound',
      state: 'ringing',
      peer: '1001',
      peerAlias: '店长',
    }],
    contacts: [{ alias: '店长', number: '1001' }],
    messages: [
      { id: 'm1', direction: 'in', peer: '1001', text: '明天几点开会？', timestamp: '2026-12-23T00:00:00.000Z' },
      { id: 'm2', direction: 'out', peer: '1001', text: '上午九点。', timestamp: '2026-12-23T00:00:10.000Z' },
    ],
    calls: [],
    features: { inbound: true, sms: true },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  let renderer;
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.ok(renderer.root.findAllByType('p').some((node) => (
      node.children.join('').includes('来电来自 1001')
    )));
    const buttons = renderer.root.findAllByType('button');
    assert.ok(buttons.some((node) => node.children.join('') === '接听'));
    assert.ok(buttons.some((node) => node.children.join('') === 'AI 接听'));
    assert.ok(buttons.some((node) => node.children.join('') === '拒接'));
    const messagesTab = buttons.find((node) => (
      String(node.props.className || '').includes('sip-phone-tab') && node.children.join('') === '短信'
    ));
    assert.ok(messagesTab);
    await TestRenderer.act(async () => {
      messagesTab.props.onClick();
    });
    const thread = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-thread')
      && node.findAllByType('span').some((span) => span.children.includes('店长'))
    ));
    assert.ok(thread);
    await TestRenderer.act(async () => {
      thread.props.onClick();
    });
    assert.ok(renderer.root.findAllByType('div').some((node) => (
      String(node.props.className || '').includes('sip-phone-bubble') && node.children.includes('明天几点开会？')
    )));
    assert.ok(renderer.root.findAllByType('div').some((node) => (
      String(node.props.className || '').includes('sip-phone-bubble') && node.children.includes('上午九点。')
    )));
  } finally {
    if (renderer) {
      await TestRenderer.act(async () => {
        renderer.unmount();
      });
    }
    if (originalDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = originalDocument;
    }
    if (originalFetch === undefined) {
      delete globalThis.fetch;
    } else {
      globalThis.fetch = originalFetch;
    }
  }
});

// 操作失败改为弹出 toast；AI 呼叫记录同时展示播报原文与对方回复。
test('the sidebar panel shows popup toasts and AI broadcast/reply details', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    live: [],
    incoming: [],
    contacts: [],
    messages: [],
    features: { inbound: true, sms: true },
    calls: [{
      event: 'call',
      kind: 'dial',
      outcome: 'completed',
      ok: true,
      recipient: '121',
      durationMs: 3200,
      audioCodec: 'PCMU',
      rounds: 0,
      ai: true,
      broadcastText: '请播报今天天气。',
      transcript: '今天晴，气温二十度。',
      endedAt: '2026-12-23T00:00:03.200Z',
    }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  let renderer;
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const dialButton = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-call-btn') && node.children.join('') === '拨打'
    ));
    assert.ok(dialButton);
    await TestRenderer.act(async () => {
      dialButton.props.onClick();
    });
    assert.ok(renderer.root.findAllByType('div').some((node) => (
      String(node.props.className || '').includes('sip-phone-toast')
      && node.findAllByType('span').some((span) => span.children.join('').includes('请输入号码'))
    )));
    const callsTab = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-tab') && node.children.join('') === '通话记录'
    ));
    await TestRenderer.act(async () => {
      callsTab.props.onClick();
    });
    const textOf = (node) => node.children.map((child) => (
      typeof child === 'string' ? child : (child?.children?.join('') || '')
    )).join('');
    assert.ok(renderer.root.findAllByType('p').some((node) => (
      textOf(node).includes('播报内容：请播报今天天气。')
    )));
    assert.ok(renderer.root.findAllByType('p').some((node) => (
      textOf(node).includes('对方回复：今天晴，气温二十度。')
    )));
  } finally {
    if (renderer) {
      await TestRenderer.act(async () => {
        renderer.unmount();
      });
    }
    if (originalDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = originalDocument;
    }
    if (originalFetch === undefined) {
      delete globalThis.fetch;
    } else {
      globalThis.fetch = originalFetch;
    }
  }
});

// shell.overlay 是根作用域插槽：不依赖当前主面板，收到来电即弹出接听界面，
// 拒接后随状态轮询自动收起。
test('the shell overlay renders a global incoming call dialog and declines it', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const overlay = registered.find((entry) => entry.slot === 'shell.overlay');
  assert.ok(overlay);
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  let ringing = true;
  const actions = [];
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/api/sip-notify/action')) {
      actions.push(JSON.parse(init.body));
      ringing = false;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({
      ok: true,
      live: ringing ? [{
        callId: 'in-overlay',
        direction: 'inbound',
        state: 'ringing',
        peer: '1001',
        peerAlias: '店长',
        startedAt: '2026-12-23T00:00:00.000Z',
        answeredAt: null,
        endedAt: null,
        transcript: '',
        ai: false,
      }] : [],
      incoming: ringing ? [{
        callId: 'in-overlay',
        direction: 'inbound',
        state: 'ringing',
        peer: '1001',
        peerAlias: '店长',
      }] : [],
      contacts: [],
      messages: [],
      features: { inbound: true, sms: true },
      calls: [],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  let renderer;
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(overlay.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.ok(renderer.root.findAllByType('section').some((node) => (
      String(node.props.className || '').includes('sip-global-ring')
    )));
    assert.ok(renderer.root.findAllByType('h2').some((node) => node.children.join('').includes('店长')));
    const decline = buttonByText(renderer.root, '拒接');
    assert.ok(decline);
    await TestRenderer.act(async () => {
      decline.props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(renderer.root.findAllByType('section').length, 0);
    assert.deepEqual(actions, [{ action: 'decline', callId: 'in-overlay' }]);
  } finally {
    if (renderer) {
      await TestRenderer.act(async () => {
        renderer.unmount();
      });
    }
    if (originalDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = originalDocument;
    }
    if (originalFetch === undefined) {
      delete globalThis.fetch;
    } else {
      globalThis.fetch = originalFetch;
    }
  }
});

// 从全局弹窗接听后出现底部通话条；点击挂断必须向 Host 发送 hangup，并等状态确认后才收起。
test('the shell overlay answers a call and sends hangup from the active bar', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const overlay = registered.find((entry) => entry.slot === 'shell.overlay');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  let phase = 'ringing';
  const actions = [];
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/api/sip-notify/action')) {
      const body = JSON.parse(init.body);
      actions.push(body);
      if (body.action === 'answer') {
        phase = 'active';
        return new Response(JSON.stringify({
          ok: true,
          mode: 'softphone',
          call: { callId: 'in-answer', state: 'active', peer: '1001', peerAlias: '店长', direction: 'inbound' },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (body.action === 'hangup') {
        phase = 'ended';
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    const live = phase === 'ringing'
      ? [{ callId: 'in-answer', direction: 'inbound', state: 'ringing', peer: '1001', peerAlias: '店长' }]
      : (phase === 'active'
        ? [{ callId: 'in-answer', direction: 'inbound', state: 'active', peer: '1001', peerAlias: '店长' }]
        : []);
    return new Response(JSON.stringify({
      ok: true,
      live,
      incoming: phase === 'ringing'
        ? [{ callId: 'in-answer', direction: 'inbound', state: 'ringing', peer: '1001', peerAlias: '店长' }]
        : [],
      contacts: [],
      messages: [],
      features: { inbound: true, sms: true },
      calls: [],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  let renderer;
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(overlay.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const answer = buttonByText(renderer.root, '接听');
    assert.ok(answer);
    await TestRenderer.act(async () => {
      answer.props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.ok(renderer.root.findAllByType('div').some((node) => (
      String(node.props.className || '').includes('sip-global-active')
    )));
    const hangup = buttonByText(renderer.root, '挂断');
    assert.ok(hangup);
    await TestRenderer.act(async () => {
      hangup.props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(actions[0].action, 'answer');
    assert.equal(actions[1].action, 'hangup');
    assert.equal(actions[1].callId, 'in-answer');
    assert.equal(renderer.root.findAllByType('div').some((node) => (
      String(node.props.className || '').includes('sip-global-active')
    )), false);
  } finally {
    if (renderer) {
      await TestRenderer.act(async () => {
        renderer.unmount();
      });
    }
    if (originalDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = originalDocument;
    }
    if (originalFetch === undefined) {
      delete globalThis.fetch;
    } else {
      globalThis.fetch = originalFetch;
    }
  }
});

// 刷新旁边提供设置图标：点击调用注入的导航入口；入口不可用时用 Toast 提示。
test('the dial panel exposes a settings icon that opens plugin settings', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    live: [],
    incoming: [],
    contacts: [],
    messages: [],
    features: { inbound: true, sms: true },
    calls: [],
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  let opened = 0;
  let renderer;
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, {
        t,
        openSettings: () => {
          opened += 1;
          return true;
        },
      }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const settings = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-icon-btn')
    ));
    assert.ok(settings);
    assert.equal(settings.props['aria-label'], 'SIP 设置');
    assert.equal(settings.props.title, 'SIP 设置');
    await TestRenderer.act(async () => {
      settings.props.onClick();
    });
    assert.equal(opened, 1);
  } finally {
    if (renderer) {
      await TestRenderer.act(async () => {
        renderer.unmount();
      });
    }
    if (originalDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = originalDocument;
    }
    if (originalFetch === undefined) {
      delete globalThis.fetch;
    } else {
      globalThis.fetch = originalFetch;
    }
  }
});
