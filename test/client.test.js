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
import {
  XIAOMI_TTS_MODELS,
  XIAOMI_TTS_VOICES,
} from '../lib/speech/xiaomi-tts.js';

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
function makePlugin(options = {}) {
  const registered = [];
  const dictionaries = {};
  const effects = [];
  let currentSlot;
  const layout = options.layout || null;
  const pluginNavigation = options.pluginNavigation || null;
  const configForms = options.configForms || null;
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
    // 模拟 DSH 的可选服务注入：layout（切换主面板）、pluginNavigation 与
    // configForms 都是按需延迟解析的；未提供的服务保持缺席，验证插件可降级运行。
    inject(names, callback) {
      if (names.includes('layout') && layout) {
        callback({ layout });
      }
      if (names.includes('pluginNavigation') && pluginNavigation) {
        callback({ pluginNavigation });
      }
      if (names.includes('configForms') && configForms) {
        callback({ configForms });
      }
    },
  };
  // Cordis 的上下文代理禁止读取未声明 inject 的服务：直接读 ctx.configForms 会抛
  // `cannot get property "configForms" without inject`。用 Proxy 复现这道门禁，
  // 防止测试替身比真实运行期宽松、漏掉整页插件同步失败。
  const strictCtx = new Proxy(ctx, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && !Reflect.has(target, prop)
        && ['configForms', 'layout', 'pluginNavigation'].includes(prop)) {
        throw new Error(`cannot get property "${prop}" without inject`);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  // 用只认识 react 的 require 桩执行 UMD 工厂：若客户端偷偷依赖 Node/Host
  // 模块，这里会立刻抛错，保证单文件浏览器加载边界不被破坏。
  const plugin = capturedLoader.factory((id) => {
    if (id === 'react') {
      return React;
    }
    throw new Error(`unexpected client require: ${id}`);
  });
  // apply 触发插槽与词典注册，注册结果留在上面几个数组里供断言。
  plugin.apply(strictCtx);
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
    ttsProvider: 'dsh',
    xiaomiTtsApiKey: '',
    xiaomiTtsModel: 'mimo-v2.5-tts',
    xiaomiTtsVoice: 'mimo_default',
    xiaomiTtsInstruction: '',
    xiaomiTtsVoiceDesign: '',
    xiaomiTtsVoiceSampleFile: '',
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

// 共享配置表单服务的测试替身：快照、订阅与 mutate 的接口与 DSH configForms 对齐。
// 订阅回调在保存被接受或手动 emit 时触发，用来验证内嵌设置视图的自动刷新。
function makeConfigForms(initialValue = sampleValue(), options = {}) {
  const listeners = new Set();
  let snapshot = {
    status: 'ready',
    value: initialValue,
    base: initialValue,
    user: initialValue,
    writable: options.writable !== false,
    revision: options.revision || 1,
  };
  const mutations = [];
  const controller = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async mutate(operations, revision) {
      mutations.push({ operations, revision });
      if (options.reject) {
        return false;
      }
      snapshot = { ...snapshot, revision: (snapshot.revision || 0) + 1 };
      for (const listener of [...listeners]) {
        listener();
      }
      return true;
    },
  };
  const emit = (next = snapshot) => {
    snapshot = next;
    for (const listener of [...listeners]) {
      listener();
    }
  };
  const service = {
    get(id) {
      assert.equal(id, 'sip-notify');
      return controller;
    },
  };
  return { service, controller, mutations, emit };
}

// 覆盖 UMD 加载器 id、inject 声明、row.config 插槽注册与双语文典完整性：
// 词典必须包含 zh/en 且键数一致，避免新增文案只写一端导致界面回退成 key。
test('client plugin registers the row configuration slot and bilingual dictionaries', () => {
  const { plugin, registered, dictionaries } = makePlugin();
  assert.equal(capturedLoader.id, '@local/dsh-sip-notify');
  assert.deepEqual(plugin.inject, ['slots', 'locale']);
  assert.equal(registered.length, 6);
  const config = registered.find((entry) => entry.slot === 'plugins.row.config');
  assert.equal(config.options.name, 'plugins.row.config');
  assert.equal(config.options.key, '@local/dsh-sip-notify#sip-notify');
  assert.equal(config.options.locale, 'sipNotifyConfig');
  // 原生设置弹层里的 SIP 分区与插件行复用同一个表单宿主，便于从设置入口直达。
  const section = registered.find((entry) => entry.slot === 'settings.section');
  assert.equal(section.options.name, 'settings.section');
  assert.equal(section.options.id, 'sip-notify');
  assert.equal(section.options.locale, 'sipNotifyConfig');
  assert.equal(section.options.label(), 'phoneSettings');
  // 左侧入口与主面板使用同一个 id，点击入口才能打开对应的拨打记录页。
  const sidebar = registered.find((entry) => entry.slot === 'sidebar.panellist');
  assert.equal(sidebar.options.name, 'sidebar.panellist');
  assert.equal(sidebar.options.id, 'sip-notify');
  assert.equal(sidebar.options.order, 20);
  assert.equal(sidebar.options.locale, 'sipNotifyConfig');
  assert.equal(sidebar.options.label(), 'panel');
  // 同一 id 的 trailing 角标在展开态排在行尾、收起态叠在图标右上角。
  const badge = registered.find((entry) => entry.slot === 'sidebar.panellist.trailing');
  assert.equal(badge.options.name, 'sidebar.panellist.trailing');
  assert.equal(badge.options.id, 'sip-notify');
  assert.equal(badge.options.locale, 'sipNotifyConfig');
  assert.equal(typeof badge.options.inject, 'function');
  assert.equal(badge.options.inject().t('phoneBadgeUnseen'), 'phoneBadgeUnseen');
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

// 以 ready 且可写的快照做真实 React SSR 的小工具；initialTab 用来渲染指定分类页。
function renderConfigHtml(component, t, value = sampleValue(), extra = {}) {
  return renderToStaticMarkup(React.createElement(component, {
    view: 'page',
    t,
    initialTab: extra.initialTab,
    form: {
      state: {
        status: 'ready',
        value,
        writable: extra.writable !== false,
        revision: extra.revision || 4,
      },
      // 渲染快照不需要保存：mutate 占位返回 true，满足 form 接口形状。
      mutate: async () => true,
    },
  }));
}

// 以 ready 且可写的快照做真实 React SSR：验证七个分类页签、语音合成/识别独立成页，
// 保存栏位于表单末尾且不悬浮遮挡设置项，设置表单自身可纵向滚动。
test('configuration page renders seven tabs with independent speech, call and advanced fields', () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const component = registered[0].component;

  // 默认落在连接与账号页：分类导航完整，其他分类的字段不挤在同一屏。
  const connection = renderConfigHtml(component, t, sampleValue(), { initialTab: 'connection', revision: 4 });
  for (const label of ['连接与账号', '通知对象', '通话与短信', '语音合成', '语音识别', 'AI 电话', '高级']) {
    assert.ok(connection.includes(label), label);
  }
  assert.match(connection, /role="tablist"/);
  assert.match(connection, /aria-label="设置分类"/);
  assert.match(connection, /sip-settings-nav-item active/);
  assert.match(connection, /sip-settings-footer/);
  // 宿主限制高度时表单必须自己滚动，且显式保留/绘制滚动条，不能让末尾设置项不可达。
  assert.match(connection, /\.sip-notify-config\.sip-settings-form\s*\{[^}]*overflow-y:\s*auto/);
  assert.match(connection, /\.sip-notify-config\.sip-settings-form\s*\{[^}]*max-height:\s*100%/);
  assert.match(connection, /\.sip-notify-config\.sip-settings-form\s*\{[^}]*scrollbar-gutter:\s*stable/);
  assert.match(connection, /sip-notify-config sip-settings-form/);
  // 保存栏必须留在文档流中；sticky 会浮在设置项上方，回归时直接拦住。
  assert.doesNotMatch(
    connection,
    /\.sip-notify-config \.sip-settings-footer\s*\{[^}]*position:\s*sticky/,
  );
  assert.match(connection, /SIP 服务器与账号/);
  assert.match(connection, /SIP 密码/);
  assert.match(connection, /TLS 与加密媒体/);
  assert.match(connection, /启用 SRTP 媒体加密/);
  assert.match(connection, /type="checkbox"/);
  assert.match(connection, /value="192\.168\.3\.20"/);
  assert.match(connection, /type="password"/);
  assert.match(connection, /<option value="tls" selected="">TLS<\/option>/);
  assert.match(connection, /保存配置/);
  assert.doesNotMatch(connection, /id="sip-notify-decisionEnabled"/);
  assert.doesNotMatch(connection, /id="sip-notify-callLogFile"/);

  // 通知对象页：别名与号码输入、默认收件人下拉。
  const recipients = renderConfigHtml(component, t, sampleValue(), { initialTab: 'recipients', revision: 4 });
  assert.match(recipients, /通知对象/);
  assert.match(recipients, /value="店长"/);
  assert.match(recipients, /value="1001"/);
  assert.match(recipients, /id="sip-notify-defaultRecipient"/);
  assert.match(recipients, /添加通知对象/);

  // 通话与短信页只保留来电与短信，不再混入语音合成或语音识别。
  const calls = renderConfigHtml(component, t, sampleValue(), { initialTab: 'calls', revision: 4 });
  assert.match(calls, /SIP 来电/);
  assert.match(calls, /id="sip-notify-inboundEnabled"/);
  assert.match(calls, /id="sip-notify-inboundGreeting"/);
  assert.match(calls, /id="sip-notify-smsEnabled"/);
  assert.match(calls, /id="sip-notify-smsMaxChars"/);
  assert.match(calls, /id="sip-notify-smsTimeoutMs"/);
  assert.doesNotMatch(calls, /id="sip-notify-ttsProvider"/);
  assert.doesNotMatch(calls, /id="sip-notify-ttsTimeoutMs"/);
  assert.doesNotMatch(calls, /id="sip-notify-recognizeSpeech"/);
  assert.doesNotMatch(calls, /id="sip-notify-listenTimeoutMs"/);

  // 语音合成独立页：引擎与合成超时在此页，不出现来电或语音识别控件。
  const tts = renderConfigHtml(component, t, sampleValue(), { initialTab: 'tts', revision: 4 });
  assert.match(tts, /id="sip-notify-ttsProvider"/);
  assert.match(tts, /id="sip-notify-ttsTimeoutMs"/);
  assert.doesNotMatch(tts, /id="sip-notify-inboundEnabled"/);
  assert.doesNotMatch(tts, /id="sip-notify-recognizeSpeech"/);

  // 语音识别独立页：回复识别开关与监听/静音超时，不出现合成引擎控件。
  const stt = renderConfigHtml(component, t, sampleValue(), { initialTab: 'stt', revision: 4 });
  assert.match(stt, /语音识别回复/);
  assert.match(stt, /播报后识别对方语音/);
  assert.match(stt, /id="sip-notify-recognizeSpeech"/);
  assert.match(stt, /id="sip-notify-listenTimeoutMs"/);
  assert.match(stt, /id="sip-notify-silenceTimeoutMs"/);
  assert.doesNotMatch(stt, /id="sip-notify-ttsProvider"/);
  assert.doesNotMatch(stt, /id="sip-notify-inboundEnabled"/);

  // 高级页：密码来源、呼叫日志、网络端口与超时分组。
  const advanced = renderConfigHtml(component, t, sampleValue(), { initialTab: 'advanced', revision: 4 });
  for (const label of ['密码来源', '呼叫日志', '网络与端口', '超时与节奏']) {
    assert.ok(advanced.includes(label), label);
  }
  assert.match(advanced, /id="sip-notify-passwordRef"/);
  assert.match(advanced, /id="sip-notify-callLogFile"/);
  assert.match(advanced, /id="sip-notify-callLogEnabled"/);
  assert.match(advanced, /id="sip-notify-rtpPortMin"/);
  assert.match(advanced, /id="sip-notify-ringTimeoutMs"/);
  assert.doesNotMatch(advanced, /id="sip-notify-ttsTimeoutMs"/);
});

// 语音合成引擎选项：默认 DSH 时不显示小米字段；选择小米后显示 API Key、模型，
// 并按模型条件显示预置音色、音色设计描述、复刻样本路径与可选风格指令。
test('configuration page exposes the Xiaomi TTS engine with model-specific fields', () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const component = registered[0].component;

  const dsh = renderConfigHtml(component, t, sampleValue(), { initialTab: 'tts', revision: 4 });
  assert.match(dsh, /语音合成/);
  assert.match(dsh, /id="sip-notify-ttsProvider"/);
  assert.match(dsh, /<option value="dsh" selected="">DSH 内置语音合成<\/option>/);
  assert.doesNotMatch(dsh, /id="sip-notify-xiaomiTtsApiKey"/);

  const preset = renderConfigHtml(component, t, sampleValue({
    ttsProvider: 'xiaomi',
    xiaomiTtsApiKey: 'mimo-test-key',
    xiaomiTtsModel: 'mimo-v2.5-tts',
    xiaomiTtsVoice: '冰糖',
    xiaomiTtsInstruction: '温柔一点',
  }), { initialTab: 'tts', revision: 4 });
  assert.match(preset, /type="password"[^>]*id="sip-notify-xiaomiTtsApiKey"|id="sip-notify-xiaomiTtsApiKey"[^>]*type="password"/);
  assert.match(preset, /value="mimo-test-key"/);
  assert.match(preset, /<option value="mimo-v2.5-tts" selected="">/);
  assert.match(preset, /id="sip-notify-xiaomiTtsVoice"/);
  assert.match(preset, /<option value="冰糖" selected="">冰糖<\/option>/);
  // 模型与预置音色选项必须覆盖 Host 白名单，防止两端下拉与规范化漂移。
  for (const model of XIAOMI_TTS_MODELS) {
    assert.ok(preset.includes(`value="${model}"`), model);
  }
  for (const voice of XIAOMI_TTS_VOICES) {
    assert.ok(preset.includes(`<option value="${voice}"`), voice);
  }
  assert.match(preset, /id="sip-notify-xiaomiTtsInstruction"/);
  assert.match(preset, />温柔一点<\/textarea>/);
  assert.doesNotMatch(preset, /id="sip-notify-xiaomiTtsVoiceDesign"/);
  assert.doesNotMatch(preset, /id="sip-notify-xiaomiTtsVoiceSampleFile"/);

  const designed = renderConfigHtml(component, t, sampleValue({
    ttsProvider: 'xiaomi',
    xiaomiTtsApiKey: 'mimo-test-key',
    xiaomiTtsModel: 'mimo-v2.5-tts-voicedesign',
    xiaomiTtsVoiceDesign: '沉稳的老先生',
  }), { initialTab: 'tts', revision: 4 });
  assert.match(designed, /id="sip-notify-xiaomiTtsVoiceDesign"/);
  assert.match(designed, />沉稳的老先生<\/textarea>/);
  assert.doesNotMatch(designed, /id="sip-notify-xiaomiTtsVoice"/);
  assert.doesNotMatch(designed, /id="sip-notify-xiaomiTtsInstruction"/);

  const cloned = renderConfigHtml(component, t, sampleValue({
    ttsProvider: 'xiaomi',
    xiaomiTtsApiKey: 'mimo-test-key',
    xiaomiTtsModel: 'mimo-v2.5-tts-voiceclone',
    xiaomiTtsVoiceSampleFile: 'C:\\voices\\sample.wav',
  }), { initialTab: 'tts', revision: 4 });
  assert.match(cloned, /id="sip-notify-xiaomiTtsVoiceSampleFile"/);
  assert.match(cloned, /value="C:\\voices\\sample\.wav"/);
  assert.match(cloned, /id="sip-notify-xiaomiTtsInstruction"/);
  assert.doesNotMatch(cloned, /id="sip-notify-xiaomiTtsVoiceDesign"/);
});

// 交互与保存：切到小米 TTS 但未填 API Key 时在 mutate 前拦截；填上 Key 与模型后
// 保存，operations 包含 ttsProvider 与小米字段，且识别开关保持独立。
test('selecting Xiaomi TTS requires an API key and saves the Xiaomi settings', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const calls = [];
  const form = {
    state: { status: 'ready', value: sampleValue(), writable: true, revision: 5 },
    mutate: async (operations, revision) => {
      calls.push({ operations, revision });
      return true;
    },
  };
  let renderer;
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(React.createElement(registered[0].component, {
      view: 'page',
      t,
      initialTab: 'tts',
      form,
    }));
  });
  const provider = renderer.root.find((node) => (
    node.type === 'select' && node.props.id === 'sip-notify-ttsProvider'
  ));
  await TestRenderer.act(async () => {
    provider.props.onChange({ target: { value: 'xiaomi' } });
  });
  const saveButton = buttonByText(renderer.root, '保存配置');
  await TestRenderer.act(async () => {
    await saveButton.props.onClick();
  });
  assert.equal(calls.length, 0);
  assert.ok(renderer.root.findAllByType('p').some((node) => (
    node.children.join('').includes('使用小米 MiMo TTS 前请填写 API Key')
  )));

  const keyInput = renderer.root.find((node) => (
    node.type === 'input' && node.props.id === 'sip-notify-xiaomiTtsApiKey'
  ));
  await TestRenderer.act(async () => {
    keyInput.props.onChange({ target: { value: '  mimo-form-key  ' } });
  });
  const modelSelect = renderer.root.find((node) => (
    node.type === 'select' && node.props.id === 'sip-notify-xiaomiTtsModel'
  ));
  await TestRenderer.act(async () => {
    modelSelect.props.onChange({ target: { value: 'mimo-v2.5-tts-voicedesign' } });
  });
  // 切到音色设计模型后缺少描述，仍应在 mutate 前拦截。
  const saveButton2 = buttonByText(renderer.root, '保存配置');
  await TestRenderer.act(async () => {
    await saveButton2.props.onClick();
  });
  assert.equal(calls.length, 0);
  const designInput = renderer.root.find((node) => (
    node.type === 'textarea' && node.props.id === 'sip-notify-xiaomiTtsVoiceDesign'
  ));
  await TestRenderer.act(async () => {
    designInput.props.onChange({ target: { value: '沉稳的老先生' } });
  });
  const saveButton3 = buttonByText(renderer.root, '保存配置');
  await TestRenderer.act(async () => {
    await saveButton3.props.onClick();
  });
  assert.equal(calls.length, 1);
  const byPath = new Map(calls[0].operations.map((operation) => [operation.path.join('.'), operation.value]));
  assert.equal(byPath.get('ttsProvider'), 'xiaomi');
  assert.equal(byPath.get('xiaomiTtsApiKey'), 'mimo-form-key');
  assert.equal(byPath.get('xiaomiTtsModel'), 'mimo-v2.5-tts-voicedesign');
  assert.equal(byPath.get('xiaomiTtsVoiceDesign'), '沉稳的老先生');
  assert.equal(byPath.get('recognizeSpeech'), true);
  await TestRenderer.act(async () => {
    renderer.unmount();
  });
});

// 覆盖三个互相独立的电话功能开关与短语音配置区：
// 断言开关、模型、置信度、收件人与四个模板字段的控件 id，模板须渲染为 textarea，
// 审批收件人下拉的当前值应选中快照中的「值班」。
test('configuration page exposes the three independent switches and short-speech settings', () => {
  const { registered, dictionaries } = makePlugin();
  // 同上：用中文词典翻译，缺失 key 时回退到 key。
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const html = renderConfigHtml(registered[0].component, t, sampleValue(), { initialTab: 'dialogue', revision: 6 });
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
  const html = renderConfigHtml(registered[0].component, t, sampleValue(blankDialogue), { initialTab: 'dialogue', revision: 2 });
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
  const udpValue = sampleValue({ transport: 'udp', srtp: false });
  const html = renderConfigHtml(registered[0].component, t, udpValue, { initialTab: 'connection', revision: 5 });
  assert.match(html, /SIP server and account/);
  // 非 TLS 传输时整个 TLS 分区不渲染，避免暴露不适用的 SRTP/证书字段。
  assert.doesNotMatch(html, /TLS and encrypted media/);
  assert.match(html, /Connection/);
  assert.match(html, /Save configuration/);
  // 英文通知对象页与默认保存状态文案也要来自 en 词典。
  const recipients = renderConfigHtml(registered[0].component, t, udpValue, { initialTab: 'recipients', revision: 5 });
  assert.match(recipients, /Notification recipients/);
  assert.match(recipients, /Add recipient/);
  assert.match(recipients, /All changes saved/);
  // summary 插槽只需要一行概览，不接收 form；英文文案必须匹配 en 词典。
  const summary = renderToStaticMarkup(React.createElement(registered[0].component, {
    view: 'summary',
    t,
  }));
  assert.match(summary, /Configure SIP, recipients, speech synthesis\/recognition, softphone and SMS, phone confirmation, task-completion notices, approval calls, and call logging\./);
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
  assert.equal(byPath.get('ttsProvider'), 'dsh');
  assert.equal(byPath.get('xiaomiTtsApiKey'), '');
  assert.equal(byPath.get('xiaomiTtsModel'), 'mimo-v2.5-tts');
  assert.equal(byPath.get('xiaomiTtsVoice'), 'mimo_default');
  assert.equal(byPath.get('xiaomiTtsInstruction'), '');
  assert.equal(byPath.get('xiaomiTtsVoiceDesign'), '');
  assert.equal(byPath.get('xiaomiTtsVoiceSampleFile'), '');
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
    // 删除末位是带无障碍名称的图标按钮，图案用 SVG 而不是系统字体字符。
    const numberInput = () => renderer.root.findByType('input');
    const backspaceButton = () => renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-backspace')
    ));
    assert.ok(backspaceButton());
    assert.equal(backspaceButton().props['aria-label'], '删除最后一位');
    assert.equal(backspaceButton().props.title, '删除最后一位');
    assert.equal(backspaceButton().findAllByType('svg').length, 1);
    assert.equal(
      backspaceButton().children.some((child) => typeof child === 'string' && child.trim()),
      false,
    );
    assert.equal(backspaceButton().props.disabled, true);
    await TestRenderer.act(async () => {
      numberInput().props.onChange({ target: { value: '1001' } });
    });
    assert.equal(numberInput().props.value, '1001');
    assert.equal(backspaceButton().props.disabled, false);
    await TestRenderer.act(async () => {
      backspaceButton().props.onClick();
    });
    assert.equal(numberInput().props.value, '100');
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

// 面板状态点必须反映真实 SIP 注册快照：栈已启动但尚未注册时显示“注册中”，
// 只有注册有效（或无需注册且栈已启动）时才显示“就绪”，栈未启动显示“未连接”。
test('the sidebar panel status follows the real SIP registration snapshot', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  let registration = {
    configured: true,
    registerRequired: true,
    registered: false,
    stackActive: true,
    expiresAt: null,
  };
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    live: [],
    incoming: [],
    contacts: [],
    messages: [],
    calls: [],
    features: { inbound: true, sms: true },
    registration,
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  let renderer;
  const statusNode = () => renderer.root.findAllByType('span').find((node) => (
    String(node.props.className || '').includes('sip-phone-status-dot')
  ));
  const refresh = async () => {
    const button = renderer.root.findAllByType('button').find((node) => node.children.join('') === '刷新');
    await TestRenderer.act(async () => {
      button.props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(statusNode().children.join(''), '注册中');
    assert.match(String(statusNode().props.className), /pending/);

    registration = {
      configured: true,
      registerRequired: true,
      registered: true,
      stackActive: true,
      expiresAt: '2026-12-23T01:00:00.000Z',
    };
    await refresh();
    assert.equal(statusNode().children.join(''), '就绪');
    assert.equal(String(statusNode().props.className).includes('pending'), false);

    registration = {
      configured: true,
      registerRequired: true,
      registered: false,
      stackActive: false,
      expiresAt: null,
    };
    await refresh();
    assert.equal(statusNode().children.join(''), '未连接');
    assert.match(String(statusNode().props.className), /offline/);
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

// 刷新旁边的齿轮直接打开面板内设置视图：读取共享配置表单、可切换分类并保存，
// 不再依赖 pluginNavigation 是否已就绪；返回按钮回到拨号盘。
test('the dial panel opens the SIP settings view directly and saves through configForms', async () => {
  const bridge = makeConfigForms();
  const { registered, dictionaries } = makePlugin({ configForms: bridge.service });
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
    const injected = typeof panel.options.inject === 'function' ? panel.options.inject() : {};
    assert.ok(injected.configFormsBridge);
    assert.equal(injected.configFormsBridge.get(), bridge.service);
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, {
        ...injected,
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
    // 直接进入设置视图：标题切换、分类导航和配置字段立刻可见，没有走插件页导航。
    assert.equal(opened, 0);
    const title = renderer.root.findAllByType('h3').find((node) => (
      String(node.props.className || '').includes('sip-phone-title')
    ));
    assert.equal(title.children.join(''), 'SIP 设置');
    assert.ok(renderer.root.find((node) => node.type === 'nav' && node.props.role === 'tablist'));
    assert.equal(renderer.root.findAll((node) => (
      node.type === 'input' && node.props.id === 'sip-notify-server'
    )).length, 1);
    assert.equal(renderer.root.findAll((node) => (
      node.type === 'input' && node.props.id === 'sip-notify-decisionEnabled'
    )).length, 0);

    // 切换到「AI 电话」分类后渲染对应字段，并在编辑后显示未保存状态。
    const dialogueTab = renderer.root.find((node) => (
      node.type === 'button' && node.props.id === 'sip-settings-tab-dialogue'
    ));
    assert.equal(dialogueTab.props.role, 'tab');
    await TestRenderer.act(async () => {
      dialogueTab.props.onClick();
    });
    const decisionToggle = renderer.root.find((node) => (
      node.type === 'input' && node.props.id === 'sip-notify-decisionEnabled'
    ));
    await TestRenderer.act(async () => {
      decisionToggle.props.onChange({ target: { checked: false } });
    });
    assert.ok(renderer.root.findAllByType('p').some((node) => (
      node.children.join('').includes('有未保存的更改')
    )));

    // 在面板内保存：走共享 configForms 控制器，成功提示出现且字段值随之提交。
    const saveButton = buttonByText(renderer.root, '保存配置');
    assert.ok(saveButton);
    await TestRenderer.act(async () => {
      await saveButton.props.onClick();
    });
    assert.equal(bridge.mutations.length, 1);
    assert.equal(bridge.mutations[0].revision, 1);
    const saved = new Map(bridge.mutations[0].operations.map((operation) => (
      [operation.path.join('.'), operation.value]
    )));
    assert.equal(saved.get('decisionEnabled'), false);
    assert.ok(renderer.root.findAllByType('p').some((node) => (
      node.children.join('').includes('已保存。')
    )));

    // 外部快照更新（例如插件页保存）也会同步到仍打开的面板设置视图。
    const connectionTab = renderer.root.find((node) => (
      node.type === 'button' && node.props.id === 'sip-settings-tab-connection'
    ));
    await TestRenderer.act(async () => {
      connectionTab.props.onClick();
    });
    await TestRenderer.act(async () => {
      bridge.emit({
        ...bridge.controller.getSnapshot(),
        revision: 10,
        value: sampleValue({ server: '10.0.0.8' }),
      });
    });
    const serverInput = renderer.root.find((node) => (
      node.type === 'input' && node.props.id === 'sip-notify-server'
    ));
    assert.equal(serverInput.props.value, '10.0.0.8');

    // 返回软电话：分类导航隐藏，拨号盘与标签栏恢复。
    const backButton = renderer.root.find((node) => (
      node.type === 'button' && String(node.props.className || '').includes('sip-settings-back-btn')
    ));
    await TestRenderer.act(async () => {
      backButton.props.onClick();
    });
    assert.equal(renderer.root.findAllByType('h3').find((node) => (
      String(node.props.className || '').includes('sip-phone-title')
    )).children.join(''), 'SIP 通话');
    assert.ok(renderer.root.findAll((node) => (
      node.type === 'div' && String(node.props.className || '').includes('sip-phone-tabs')
    )).length >= 1);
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

// 配置服务缺席时设置视图给出明确提示，并保留「在插件页面打开」的降级入口。
test('the in-panel settings view falls back to the plugin page when configForms is absent', async () => {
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
    const injected = typeof panel.options.inject === 'function' ? panel.options.inject() : {};
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, {
        ...injected,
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
    await TestRenderer.act(async () => {
      settings.props.onClick();
    });
    assert.ok(renderer.root.findAllByType('p').some((node) => (
      node.children.join('').includes('配置暂不可用')
    )));
    const fallback = buttonByText(renderer.root, '在插件页面打开');
    assert.ok(fallback);
    await TestRenderer.act(async () => {
      fallback.props.onClick();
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

// 只读配置也允许进入设置视图查看，但所有输入和保存按钮必须保持禁用。
test('the settings section renders through the shared form host and stays read-only when locked', () => {
  const bridge = makeConfigForms(sampleValue(), { writable: false });
  const { registered, dictionaries } = makePlugin({ configForms: bridge.service });
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const section = registered.find((entry) => entry.slot === 'settings.section');
  assert.ok(section);
  const html = renderToStaticMarkup(React.createElement(section.component, {
    ...section.options.inject(),
    t,
  }));
  assert.match(html, /SIP 服务器与账号/);
  assert.match(html, /当前部署的设置为只读/);
  assert.match(html, /sip-settings-footer/);
  // 保存按钮在只读时带有 disabled 属性，不能提交。
  const saveTag = /<button[^>]*class="sip-btn sip-primary"[^>]*>/.exec(html)?.[0] || '';
  assert.match(saveTag, /disabled=""/);
});

// 未接通的呼叫也要在通话记录里能分辨：未接来电、已拒接、已取消、无人接听各有文案与样式，
// 不能全部笼统显示成“失败”或“已完成”。
test('the call history labels missed, declined, cancelled and unanswered calls', async () => {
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
    contacts: [{ alias: '店长', number: '1001' }],
    messages: [],
    features: { inbound: true, sms: true },
    calls: [
      { event: 'call', kind: 'inbound', outcome: 'missed', ok: false, recipient: '店长', endedReason: 'ring-timeout', endedAt: '2026-12-23T00:00:05.000Z', durationMs: 5000 },
      { event: 'call', kind: 'inbound', outcome: 'declined', ok: false, recipient: '店长', endedReason: 'declined', endedAt: '2026-12-23T00:00:04.000Z', durationMs: 1000 },
      { event: 'call', kind: 'dial', outcome: 'cancelled', ok: false, recipient: '1001', endedReason: 'cancelled', endedAt: '2026-12-23T00:00:03.000Z', durationMs: 800 },
      { event: 'call', kind: 'dial', outcome: 'no-answer', ok: false, recipient: '1001', endedReason: 'ring-timeout', endedAt: '2026-12-23T00:00:02.000Z', durationMs: 3000 },
    ],
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  let renderer;
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const callsTab = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-tab') && node.children.join('') === '通话记录'
    ));
    await TestRenderer.act(async () => {
      callsTab.props.onClick();
    });
    const spans = renderer.root.findAllByType('span');
    const texts = spans.map((node) => node.children.join(''));
    assert.ok(texts.includes('未接来电'));
    assert.ok(texts.includes('已拒接'));
    assert.ok(texts.includes('已取消'));
    assert.ok(texts.includes('无人接听'));
    const missedBadge = spans.find((node) => node.children.join('') === '未接来电');
    assert.match(String(missedBadge.props.className), /sip-call-log-missed/);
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

// 根作用域弹窗在没有来电时也要显示未接来电提示；点击“知道了”发送 ack-missed 清除提示。
test('the shell overlay shows a missed-call notice until acknowledged', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const overlay = registered.find((entry) => entry.slot === 'shell.overlay');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  const actions = [];
  let missed = [{
    callId: 'missed-overlay',
    peer: '1001',
    peerAlias: '店长',
    startedAt: '2026-12-23T00:00:00.000Z',
    endedAt: '2026-12-23T00:00:05.000Z',
    reason: 'ring-timeout',
  }];
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/api/sip-notify/action')) {
      const body = JSON.parse(init.body);
      actions.push(body);
      if (body.action === 'ack-missed') {
        missed = [];
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({
      ok: true,
      live: [],
      incoming: [],
      contacts: [],
      messages: [],
      features: { inbound: true, sms: true },
      calls: [],
      missed,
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
    const notice = renderer.root.findAllByType('section').find((node) => (
      String(node.props.className || '').includes('sip-global-missed')
    ));
    assert.ok(notice);
    const title = renderer.root.findAllByType('strong').find((node) => (
      String(node.props.className || '').includes('sip-global-missed-title')
    ));
    assert.equal(title?.children.join(''), '未接来电');
    assert.ok(renderer.root.findAllByType('strong').some((node) => node.children.join('') === '店长'));
    assert.ok(renderer.root.findAllByType('span').some((node) => node.children.join('').includes('1001')));
    const ack = buttonByText(renderer.root, '知道了');
    assert.ok(ack);
    await TestRenderer.act(async () => {
      ack.props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.deepEqual(actions, [{ action: 'ack-missed' }]);
    assert.equal(renderer.root.findAllByType('section').length, 0);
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

// 左侧 SIP 通话入口的角标：未接来电被确认前显示小红点，确认后消失；
// 红点是装饰性的，旁边的视觉隐藏文字向读屏器说明原因。
test('the sidebar badge shows a red dot for an unacknowledged missed call', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const overlay = registered.find((entry) => entry.slot === 'shell.overlay');
  const badge = registered.find((entry) => entry.slot === 'sidebar.panellist.trailing');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  let missed = [];
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/api/sip-notify/action')) {
      const body = JSON.parse(init.body);
      if (body.action === 'ack-missed') {
        missed = [];
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({
      ok: true,
      live: [],
      incoming: [],
      contacts: [],
      messages: [],
      features: { inbound: true, sms: true },
      calls: [],
      missed,
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  let renderer;
  const dot = () => renderer.root.findAllByType('span').find((node) => (
    String(node.props.className || '').includes('sip-sidebar-badge-dot')
  ));
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(React.Fragment, null,
        React.createElement(overlay.component, { t }),
        React.createElement(badge.component, { t, wide: true, active: false })));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(dot(), undefined);

    missed = [{
      callId: 'missed-badge',
      peer: '1001',
      peerAlias: '店长',
      startedAt: '2026-12-23T00:00:00.000Z',
      endedAt: '2026-12-23T00:00:05.000Z',
      reason: 'ring-timeout',
    }];
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100));
    });
    assert.ok(dot());
    assert.equal(dot().props['aria-hidden'], 'true');
    const label = renderer.root.findAllByType('span').find((node) => (
      String(node.props.className || '').includes('sip-sidebar-badge-label')
    ));
    assert.equal(label?.children.join(''), '有未接来电或未读短信');
    assert.equal(label?.props.style.position, 'absolute');

    const ack = buttonByText(renderer.root, '知道了');
    assert.ok(ack);
    await TestRenderer.act(async () => {
      ack.props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(dot(), undefined);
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

// 未读入站短信同样点亮侧栏红点；在面板里打开该会话并停留阅读后红点消失。
test('the sidebar badge shows a red dot for unread SMS until the thread is viewed', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const badge = registered.find((entry) => entry.slot === 'sidebar.panellist.trailing');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  let messages = [];
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    live: [],
    incoming: [],
    contacts: [
      { alias: '店长', number: '1001' },
    ],
    messages,
    calls: [],
    missed: [],
    features: { inbound: true, sms: true },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  let renderer;
  const dot = () => renderer.root.findAllByType('span').find((node) => (
    String(node.props.className || '').includes('sip-sidebar-badge-dot')
  ));
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(React.Fragment, null,
        React.createElement(panel.component, { t }),
        React.createElement(badge.component, { t, wide: false, active: false })));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(dot(), undefined);

    messages = [{
      id: 'badge-unread-1',
      direction: 'in',
      peer: '1001',
      text: '侧栏红点测试短信',
      timestamp: '2026-12-23T00:00:10.000Z',
    }];
    const refresh = buttonByText(renderer.root, '刷新');
    assert.ok(refresh);
    await TestRenderer.act(async () => {
      refresh.props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.ok(dot());

    const smsTab = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-tab') && node.children[0] === '短信'
    ));
    assert.ok(smsTab);
    await TestRenderer.act(async () => {
      smsTab.props.onClick();
    });
    const thread = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-thread')
      && node.findAllByType('span').some((span) => span.children.includes('店长'))
    ));
    assert.ok(thread);
    await TestRenderer.act(async () => {
      thread.props.onClick();
    });
    assert.ok(dot());
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1300));
    });
    assert.equal(dot(), undefined);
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

// 收到新的入站短信时，全局弹窗弹出可点击通知；点击后经 ctx.layout 切到 SIP 面板，
// 并选中该对端的短信会话。历史短信与出站短信只进基线，不触发通知。
test('the shell overlay pops an SMS notice and clicking it opens the selected thread', async () => {
  const selectedPanels = [];
  const { registered, dictionaries } = makePlugin({
    layout: {
      selectPanel(panelId) {
        selectedPanels.push(panelId);
      },
    },
  });
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const overlay = registered.find((entry) => entry.slot === 'shell.overlay');
  const panel = registered.find((entry) => entry.slot === 'main');
  assert.equal(typeof overlay.options.inject, 'function');
  const { openSmsThread } = overlay.options.inject();
  assert.equal(typeof openSmsThread, 'function');

  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  let messages = [
    {
      id: 'sms-old',
      direction: 'in',
      peer: '1001',
      text: '之前就收到的消息',
      timestamp: '2026-12-23T00:00:00.000Z',
    },
  ];
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    live: [],
    incoming: [],
    contacts: [
      { alias: '店长', number: '1001' },
      { alias: '值班', number: '1002' },
    ],
    messages,
    calls: [],
    features: { inbound: true, sms: true },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  let overlayRenderer;
  let panelRenderer;
  const smsNotices = (renderer) => renderer.root.findAllByType('section').filter((node) => (
    String(node.props.className || '').includes('sip-global-sms-notice')
  ));
  try {
    await TestRenderer.act(async () => {
      overlayRenderer = TestRenderer.create(React.createElement(overlay.component, {
        t,
        openSmsThread,
      }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // 首次成功快照里的历史入站短信不弹通知。
    assert.equal(smsNotices(overlayRenderer).length, 0);

    messages = [
      ...messages,
      {
        id: 'sms-out',
        direction: 'out',
        peer: '1002',
        text: '这是一条已发送的消息',
        timestamp: '2026-12-23T00:00:05.000Z',
      },
      {
        id: 'sms-new',
        direction: 'in',
        peer: '1002',
        text: '请回电确认明天的安排',
        timestamp: '2026-12-23T00:00:10.000Z',
      },
    ];
    // 全局层每秒轮询一次：等待下一轮拿到新快照。
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1150));
    });
    const notices = smsNotices(overlayRenderer);
    assert.equal(notices.length, 1);
    const noticeText = notices[0].findAllByType('span').map((span) => span.children.join('')).join(' ');
    assert.match(noticeText, /新短信/);
    assert.match(noticeText, /值班/);
    assert.match(noticeText, /请回电确认明天的安排/);
    assert.doesNotMatch(noticeText, /已发送/);
    assert.doesNotMatch(noticeText, /之前就收到/);

    const openNotice = notices[0].findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-global-sms-notice-open')
    ));
    assert.ok(openNotice);
    await TestRenderer.act(async () => {
      openNotice.props.onClick();
    });
    assert.deepEqual(selectedPanels, ['sip-notify']);
    assert.equal(smsNotices(overlayRenderer).length, 0);

    // 面板在点击后才挂载：首屏直接落在“短信”标签并选中对端 1002 的会话。
    await TestRenderer.act(async () => {
      panelRenderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const activeTab = panelRenderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-tab')
      && String(node.props.className || '').includes('active')
    ));
    assert.equal(activeTab.children[0], '短信');
    const activeThread = () => panelRenderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-thread')
      && String(node.props.className || '').includes('active')
    ));
    assert.ok(activeThread());
    assert.ok(activeThread().findAllByType('span').some((span) => span.children.includes('值班')));
    const bubbles = () => panelRenderer.root.findAllByType('div').filter((node) => (
      String(node.props.className || '').includes('sip-phone-bubble')
    ));
    assert.ok(bubbles().some((node) => node.children.includes('请回电确认明天的安排')));

    // 面板已挂载时再次触发同一入口：订阅者立即切到 1001 的会话。
    await TestRenderer.act(async () => {
      openSmsThread('1001');
    });
    assert.ok(activeThread().findAllByType('span').some((span) => span.children.includes('店长')));
    assert.ok(bubbles().some((node) => node.children.includes('之前就收到的消息')));
    assert.equal(bubbles().some((node) => node.children.includes('请回电确认明天的安排')), false);
    assert.deepEqual(selectedPanels, ['sip-notify', 'sip-notify']);
  } finally {
    if (overlayRenderer) {
      await TestRenderer.act(async () => {
        overlayRenderer.unmount();
      });
    }
    if (panelRenderer) {
      await TestRenderer.act(async () => {
        panelRenderer.unmount();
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

// 未读入站短信在联系人快捷按钮、短信标签与会话列表显示角标，未读气泡带“未读”
// 标记与高亮；打开会话停留后自动标为已读，角标、行样式与气泡标记一起消失。
test('unread SMS shows badges and unread bubbles, then clears after the thread is viewed', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  let messages = [
    {
      id: 'old-1002',
      direction: 'in',
      peer: '1002',
      text: '之前已读的短信',
      timestamp: '2026-12-23T00:00:00.000Z',
    },
    {
      id: 'old-1001',
      direction: 'in',
      peer: '1001',
      text: '店长的旧消息',
      timestamp: '2026-12-23T00:00:01.000Z',
    },
  ];
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    live: [],
    incoming: [],
    contacts: [
      { alias: '店长', number: '1001' },
      { alias: '值班', number: '1002' },
    ],
    messages,
    calls: [],
    features: { inbound: true, sms: true },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  let renderer;
  const buttons = () => renderer.root.findAllByType('button');
  const smsTab = () => buttons().find((node) => (
    String(node.props.className || '').includes('sip-phone-tab') && node.children[0] === '短信'
  ));
  const badgeIn = (node, className) => node.findAllByType('span').find((span) => (
    String(span.props.className || '').includes(className)
  ));
  const thread = (alias) => buttons().find((node) => (
    String(node.props.className || '').includes('sip-phone-thread')
    && node.findAllByType('span').some((span) => span.children.includes(alias))
  ));
  const bubbles = () => renderer.root.findAllByType('div').filter((node) => (
    String(node.props.className || '').includes('sip-phone-bubble')
  ));
  const bubble = (text) => bubbles().find((node) => node.children.includes(text));
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // 首屏历史短信只建立已读基线：没有角标。
    assert.equal(badgeIn(smsTab(), 'sip-phone-tab-badge'), undefined);

    messages = [
      ...messages,
      {
        id: 'new-out',
        direction: 'out',
        peer: '1002',
        text: '已回复的值班消息',
        timestamp: '2026-12-23T00:00:05.000Z',
      },
      {
        id: 'new-in',
        direction: 'in',
        peer: '1002',
        text: '收到请回复',
        timestamp: '2026-12-23T00:00:10.000Z',
      },
    ];
    const refresh = buttons().find((node) => node.children.join('') === '刷新');
    assert.ok(refresh);
    await TestRenderer.act(async () => {
      refresh.props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // 短信标签显示总未读 1；拨号页联系人快捷按钮也带角标。
    assert.equal(badgeIn(smsTab(), 'sip-phone-tab-badge').children.join(''), '1');
    const dialChip = buttons().find((node) => (
      String(node.props.className || '') === 'sip-phone-chip'
      && node.children.includes('值班 · 1002')
    ));
    assert.ok(dialChip);
    assert.equal(badgeIn(dialChip, 'sip-phone-contact-badge').children.join(''), '1');

    // 进入短信页：未读会话有 unread 样式与角标，已读会话没有。
    await TestRenderer.act(async () => {
      smsTab().props.onClick();
    });
    assert.match(String(thread('值班').props.className), /sip-phone-thread.*unread/);
    assert.equal(badgeIn(thread('值班'), 'sip-phone-unread-badge').children.join(''), '1');
    assert.doesNotMatch(String(thread('店长').props.className), /unread/);
    assert.equal(badgeIn(thread('店长'), 'sip-phone-unread-badge'), undefined);

    // 打开会话：未读入站气泡有“未读”标签与高亮；已读入站与出站气泡没有。
    await TestRenderer.act(async () => {
      thread('值班').props.onClick();
    });
    const unreadBubble = bubble('收到请回复');
    assert.ok(unreadBubble);
    assert.match(String(unreadBubble.props.className), /sip-phone-bubble.*unread/);
    assert.ok(unreadBubble.findAllByType('span').some((span) => (
      String(span.props.className || '').includes('sip-phone-bubble-unread')
      && span.children.includes('未读')
    )));
    const readBubble = bubble('之前已读的短信');
    assert.ok(readBubble);
    assert.doesNotMatch(String(readBubble.props.className), /unread/);
    assert.equal(readBubble.findAllByType('span').some((span) => (
      String(span.props.className || '').includes('sip-phone-bubble-unread')
    )), false);
    const outBubble = bubble('已回复的值班消息');
    assert.ok(outBubble);
    assert.doesNotMatch(String(outBubble.props.className), /unread/);

    // 停留不足阅读延迟时仍算未读；超过后自动标为已读并同步清掉所有未读 UI。
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    assert.match(String(bubble('收到请回复').props.className), /unread/);
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100));
    });
    assert.equal(badgeIn(smsTab(), 'sip-phone-tab-badge'), undefined);
    assert.doesNotMatch(String(thread('值班').props.className), /unread/);
    assert.equal(badgeIn(thread('值班'), 'sip-phone-unread-badge'), undefined);
    assert.match(String(thread('值班').props.className), /active/);
    assert.doesNotMatch(String(bubble('收到请回复').props.className), /unread/);
    assert.equal(bubble('收到请回复').findAllByType('span').some((span) => (
      String(span.props.className || '').includes('sip-phone-bubble-unread')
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

// 已读存档跨刷新生效：localStorage 里已有基线时不再把新入站短信当历史消息吞掉，
// 已读的旧消息不显示角标，出站消息也不计入未读。
test('persisted SMS read state keeps unread messages across a reload', async () => {
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  const originalLocalStorage = globalThis.localStorage;
  const saved = new Map();
  globalThis.localStorage = {
    getItem: (key) => (saved.has(key) ? saved.get(key) : null),
    setItem: (key, value) => {
      saved.set(key, String(value));
    },
    removeItem: (key) => {
      saved.delete(key);
    },
  };
  saved.set('dsh.sip-notify.sms-read.v1', JSON.stringify({
    baseline: true,
    read: ['id:old-1'],
  }));
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    live: [],
    incoming: [],
    contacts: [
      { alias: '店长', number: '1001' },
      { alias: '值班', number: '1002' },
    ],
    messages: [
      {
        id: 'old-1',
        direction: 'in',
        peer: '1001',
        text: '已经读过的旧消息',
        timestamp: '2026-12-23T00:00:00.000Z',
      },
      {
        id: 'new-2',
        direction: 'in',
        peer: '1002',
        text: '刷新前未读的消息',
        timestamp: '2026-12-23T00:00:10.000Z',
      },
      {
        id: 'out-1',
        direction: 'out',
        peer: '1002',
        text: '我发出的消息',
        timestamp: '2026-12-23T00:00:11.000Z',
      },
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
    const smsTab = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-tab') && node.children[0] === '短信'
    ));
    const badge = smsTab.findAllByType('span').find((span) => (
      String(span.props.className || '').includes('sip-phone-tab-badge')
    ));
    assert.equal(badge?.children.join(''), '1');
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
    if (originalLocalStorage === undefined) {
      delete globalThis.localStorage;
    } else {
      globalThis.localStorage = originalLocalStorage;
    }
  }
});

// 短信输入框按 Enter 直接发送，Shift+Enter 保留换行，输入法组合中的 Enter 不触发发送。
test('Enter sends the SMS composer text while Shift and IME Enter keep editing', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  const actions = [];
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/api/sip-notify/action')) {
      actions.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({
      ok: true,
      live: [],
      incoming: [],
      contacts: [{ alias: '店长', number: '1001' }],
      messages: [{
        id: 'base-1',
        direction: 'in',
        peer: '1001',
        text: '明天几点开会？',
        timestamp: '2026-12-23T00:00:00.000Z',
      }],
      calls: [],
      features: { inbound: true, sms: true },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  let renderer;
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const smsTab = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-tab') && node.children[0] === '短信'
    ));
    await TestRenderer.act(async () => {
      smsTab.props.onClick();
    });
    const thread = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-thread')
      && node.findAllByType('span').some((span) => span.children.includes('店长'))
    ));
    await TestRenderer.act(async () => {
      thread.props.onClick();
    });
    const composer = renderer.root.findAllByType('textarea').find((node) => (
      String(node.props.className || '').includes('sip-phone-textarea')
    ));
    assert.ok(composer);
    await TestRenderer.act(async () => {
      composer.props.onChange({ target: { value: '九点见' } });
    });
    const textarea = () => renderer.root.findAllByType('textarea').find((node) => (
      String(node.props.className || '').includes('sip-phone-textarea')
    ));
    let prevented = 0;
    const shiftEnter = { key: 'Enter', shiftKey: true, preventDefault() { prevented += 1; } };
    await TestRenderer.act(async () => {
      textarea().props.onKeyDown(shiftEnter);
    });
    assert.equal(prevented, 0);
    assert.equal(actions.length, 0);
    const imeEnter = { key: 'Enter', shiftKey: false, isComposing: true, preventDefault() { prevented += 1; } };
    await TestRenderer.act(async () => {
      textarea().props.onKeyDown(imeEnter);
    });
    assert.equal(prevented, 0);
    assert.equal(actions.length, 0);
    await TestRenderer.act(async () => {
      textarea().props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() { prevented += 1; } });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(prevented, 1);
    assert.deepEqual(actions, [{ action: 'sms', to: '1001', text: '九点见' }]);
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
