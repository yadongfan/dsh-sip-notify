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

import { DIALOGUE_DEFAULTS } from '../lib/conversation/dialogue/templates.js';
import { DEFAULT_AI_RECEPTION_PROMPT } from '../lib/ai/reception/defaults.js';
import {
  XIAOMI_TTS_MODELS,
  XIAOMI_TTS_VOICES,
} from '../lib/speech/providers/xiaomi-tts.js';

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
    liveHangupTailMs: 500,
    hangupWaitMs: 1500,
    recognizeSpeech: true,
    listenTimeoutMs: 10000,
    silenceTimeoutMs: 1500,
    rtpPortMin: 16000,
    rtpPortMax: 16100,
    decisionEnabled: true,
    decisionRingOnly: true,
    completionNotifyEnabled: false,
    completionRingOnly: false,
    approvalPhoneEnabled: true,
    approvalRingOnly: false,
    decisionMaxTurns: 2,
    decisionPhoneDelayMs: 12000,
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
    aiDelayedAnswerEnabled: true,
    aiDelayedAnswerSec: 20,
    aiGreetingDelayMs: 1800,
    aiSoftSilenceMs: 650,
    aiHardSilenceMs: 2600,
    aiMinSpeechMs: 220,
    aiPreRollMs: 350,
    aiShortUtteranceWaitMs: 1100,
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
  // 同一 id 的 trailing 角标在展开态紧跟标题文字、收起态叠在图标右上角。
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
    initialDialogueSection: extra.initialDialogueSection,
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
  assert.match(calls, /id="sip-notify-aiDelayedAnswerEnabled"/);
  assert.match(calls, /id="sip-notify-aiDelayedAnswerSec"/);
  assert.match(calls, /未接自动转 AI 接听/);
  assert.match(calls, /id="sip-notify-smsEnabled"/);
  assert.match(calls, /id="sip-notify-smsMaxChars"/);
  assert.match(calls, /id="sip-notify-smsTimeoutMs"/);
  // 手机网关分机已改为自动识别，设置页不再展示手动填写控件。
  assert.doesNotMatch(calls, /id="sip-notify-smsGatewayUser"/);
  assert.doesNotMatch(calls, /手机网关分机/);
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
  assert.match(advanced, /id="sip-notify-liveHangupTailMs"/);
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

// 「AI 电话」页签内分基本/高级：基本放开关、仅响铃模式、收件人与 AI 接听常用项；
// 高级收拢判定模型、口播模板、对话节奏与机主任务参数，并断言两边互不混排。
test('configuration page splits AI call settings into basic and advanced sub-tabs', () => {
  const { registered, dictionaries } = makePlugin();
  // 同上：用中文词典翻译，缺失 key 时回退到 key。
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const basic = renderConfigHtml(registered[0].component, t, sampleValue(), { initialTab: 'dialogue', revision: 6 });
  assert.match(basic, /class="sip-subtabs"/);
  assert.match(basic, /id="sip-dialogue-tab-basic"/);
  assert.match(basic, /id="sip-dialogue-tab-advanced"/);
  assert.match(basic, /id="sip-dialogue-tab-basic"[^>]*aria-selected="true"/);
  // 开关子选项统一放进 feature-options，保证与复选框标题左对齐；
  // 设置页同时按容器宽度做响应式排版，嵌入窄面板时不依赖浏览器视口宽度。
  assert.equal((basic.match(/class="sip-feature-options"/g) || []).length, 4);
  assert.match(basic, /\.sip-notify-config\.sip-settings-form\s*\{[^}]*container-type:\s*inline-size/);
  assert.match(basic, /@container sip-settings \(max-width: 760px\)/);
  assert.match(basic, /@container sip-settings \(max-width: 560px\)/);
  // 窄面板保留左侧导航并收成图标轨，不把分类挪到内容上方。
  assert.match(basic, /@media \(max-width: 760px\)[\s\S]*?grid-template-columns: 52px minmax\(0, 1fr\)/);
  assert.match(basic, /@container sip-settings \(max-width: 760px\)[\s\S]*?grid-template-columns: 52px minmax\(0, 1fr\)/);
  assert.match(basic, /@container sip-settings \(max-width: 560px\)[\s\S]*?grid-template-columns: 46px minmax\(0, 1fr\)/);
  assert.match(basic, /\.sip-settings-nav-label\s*\{\s*display:\s*none;/);
  assert.match(basic, /title="连接与账号"[^>]*aria-label="连接与账号"/);
  assert.match(basic, /电话功能/);
  for (const id of [
    'decisionEnabled',
    'decisionRingOnly',
    'completionNotifyEnabled',
    'completionRingOnly',
    'approvalPhoneEnabled',
    'approvalRingOnly',
    'approvalRecipient',
    'aiModeEnabled',
    'aiAnswerScope',
    'aiAnswerAllowlist',
    'aiOwnerPeers',
    'aiReceptionPrompt',
    'aiTransferEnabled',
  ]) {
    assert.match(basic, new RegExp(`id="sip-notify-${id}"`), id);
  }
  // 基本设置不出现高级参数，避免一打开就是一堆模型/模板/毫秒数值。
  for (const id of [
    'decisionModelProvider',
    'decisionModel',
    'decisionMinConfidence',
    'decisionPromptTemplate',
    'aiGreetingDelayMs',
    'aiSoftSilenceMs',
    'aiOwnerSessionMode',
    'aiWorkspaceDir',
  ]) {
    assert.doesNotMatch(basic, new RegExp(`id="sip-notify-${id}"`), id);
  }
  // 受控 select 的选中项应来自表单快照的 approvalRecipient。
  assert.match(basic, /<option value="值班" selected="">值班<\/option>/);
  // 完成通知开关未开启时，其方式下拉禁用；审批电话已开启，方式下拉可编辑。
  assert.match(basic, /<option value="ring" selected="">仅响铃提醒（不语音确认）<\/option>/);
  assert.doesNotMatch(basic, /id="sip-notify-decisionRingOnly"[^>]*disabled=""/);
  assert.match(basic, /id="sip-notify-completionRingOnly"[^>]*disabled=""/);
  assert.doesNotMatch(basic, /id="sip-notify-approvalRingOnly"[^>]*disabled=""/);

  const advanced = renderConfigHtml(registered[0].component, t, sampleValue(), {
    initialTab: 'dialogue',
    initialDialogueSection: 'advanced',
    revision: 6,
  });
  assert.match(advanced, /id="sip-dialogue-tab-advanced"[^>]*aria-selected="true"/);
  assert.match(advanced, /判定模型与阈值/);
  assert.match(advanced, /自然对话节奏/);
  assert.match(advanced, /class="sip-field-span"/);
  for (const id of ['aiGreetingDelayMs', 'aiSoftSilenceMs', 'aiHardSilenceMs', 'aiMinSpeechMs', 'aiPreRollMs', 'aiShortUtteranceWaitMs']) {
    assert.match(advanced, new RegExp(`id="sip-notify-${id}"`), id);
  }
  for (const id of [
    'decisionModelProvider',
    'decisionModel',
    'decisionMinConfidence',
    'decisionMaxTurns',
    'shortSpeechMaxChars',
    'decisionPhoneDelayMs',
    'approvalPhoneDelayMs',
    'decisionPromptTemplate',
    'decisionRetryPrompt',
    'completionMessageTemplate',
    'approvalPromptTemplate',
    'aiReplyMaxChars',
    'aiSmsReplyMaxChars',
    'aiMaxTurns',
    'aiMaxDurationMs',
    'aiSessionRetentionDays',
    'aiSessionMaxRecords',
    'aiTakeoverAnnouncement',
    'aiWorkspaceDir',
    'aiOwnerSessionMode',
    'aiOwnerPreset',
    'aiOwnerCwd',
    'aiOwnerMaxTurns',
    'aiOwnerMaxDurationMs',
    'aiOwnerPasscode',
  ]) {
    assert.match(advanced, new RegExp(`id="sip-notify-${id}"`), id);
  }
  // 模板是多行文本，必须用 textarea 渲染而不是单行 input。
  assert.match(advanced, /<textarea[^>]*id="sip-notify-decisionPromptTemplate"/);
  // 高级设置不重复渲染基本设置的开关与常用对象。
  for (const id of [
    'decisionEnabled',
    'decisionRingOnly',
    'completionNotifyEnabled',
    'completionRingOnly',
    'approvalPhoneEnabled',
    'approvalRingOnly',
    'approvalRecipient',
    'aiModeEnabled',
    'aiAnswerScope',
    'aiAnswerAllowlist',
    'aiOwnerPeers',
    'aiReceptionPrompt',
    'aiTransferEnabled',
  ]) {
    assert.doesNotMatch(advanced, new RegExp(`id="sip-notify-${id}"`), id);
  }
});

// 防止客户端副本与 Host 漂移：把快照里的对话默认字段全部置为 undefined，
// 迫使 makeDraft 使用客户端 DIALOGUE_DEFAULTS 回填，再断言渲染出的数值与
// 文本域内容逐项等于 Host lib/conversation/dialogue/templates.js 的 DIALOGUE_DEFAULTS。
test('client fallback defaults stay in sync with the Host dialogue defaults', () => {
  const { registered, dictionaries } = makePlugin();
  // 同上：用中文词典翻译，缺失 key 时回退到 key。
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  // 用 undefined 覆盖所有对话默认字段，触发客户端 makeDraft 中的 ?? 回退。
  const blankDialogue = Object.fromEntries(Object.keys(DIALOGUE_DEFAULTS).map((key) => [key, undefined]));
  const html = renderConfigHtml(registered[0].component, t, sampleValue(blankDialogue), {
    initialTab: 'dialogue',
    initialDialogueSection: 'advanced',
    revision: 2,
  });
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
    'decisionPhoneDelayMs',
    'approvalPhoneDelayMs',
  ]) {
    assert.equal(inputValue(key), String(DIALOGUE_DEFAULTS[key]), key);
  }
  // 模板字段按 textarea 文本内容比对，确保完整口播稿默认值与 Host 一致。
  for (const key of Object.keys(DIALOGUE_DEFAULTS).filter((name) => name.endsWith('Template') || name.endsWith('Prompt'))) {
    assert.ok(html.includes(`>${DIALOGUE_DEFAULTS[key]}</textarea>`), key);
  }
});

// AI 助理设定的默认文案在 Host 与客户端各存一份：用缺省快照强制走客户端回退，
// 再比对渲染出的文本域内容与 Host 默认值，防止只改一端导致设置页显示旧文案。
test('client fallback AI reception prompt stays in sync with the Host default', () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const html = renderConfigHtml(registered[0].component, t, sampleValue({ aiReceptionPrompt: undefined }), { initialTab: 'dialogue', revision: 2 });
  assert.ok(html.includes(`>${DEFAULT_AI_RECEPTION_PROMPT}</textarea>`));
});

// 手机网关分机由 Host 自动识别并写回配置，设置页不再提供手动字段；
// 出站状态文案仍需在中英文词典中保持完整。
test('client SMS gateway field is hidden while status copy stays in zh/en', () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const html = renderConfigHtml(registered[0].component, t, sampleValue({
    smsGatewayUser: '1602',
  }), { initialTab: 'calls', revision: 2 });
  assert.doesNotMatch(html, /id="sip-notify-smsGatewayUser"/);
  assert.doesNotMatch(html, /手机网关分机/);
  for (const key of [
    'smsStatusAccepted',
    'smsStatusSubmitted',
    'smsStatusSent',
    'smsStatusDelivered',
    'smsStatusFailed',
  ]) {
    assert.equal(typeof dictionaries.sipNotifyConfig.zh[key], 'string', `zh ${key}`);
    assert.equal(typeof dictionaries.sipNotifyConfig.en[key], 'string', `en ${key}`);
  }
  for (const key of ['smsGatewayUser', 'smsGatewayUserHint', 'invalidSmsGatewayUser']) {
    assert.equal(dictionaries.sipNotifyConfig.zh[key], undefined, `zh ${key}`);
    assert.equal(dictionaries.sipNotifyConfig.en[key], undefined, `en ${key}`);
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
  // 设置页不再提交网关分机，保存其他字段时不会覆盖 Host 自动识别并写回的值。
  assert.equal(byPath.has('smsGatewayUser'), false);
  assert.deepEqual(byPath.get('recipients'), { 店长: '1001', 值班: '1002' });
  assert.equal(byPath.get('defaultRecipient'), '店长');
  assert.equal(byPath.get('tlsVerify'), true);
  assert.equal(byPath.get('recognizeSpeech'), true);
  assert.equal(byPath.get('listenTimeoutMs'), 10000);
  assert.equal(byPath.get('silenceTimeoutMs'), 1500);
  assert.equal(byPath.get('liveHangupTailMs'), 500);
  assert.equal(byPath.get('ttsProvider'), 'dsh');
  assert.equal(byPath.get('xiaomiTtsApiKey'), '');
  assert.equal(byPath.get('xiaomiTtsModel'), 'mimo-v2.5-tts');
  assert.equal(byPath.get('xiaomiTtsVoice'), 'mimo_default');
  assert.equal(byPath.get('xiaomiTtsInstruction'), '');
  assert.equal(byPath.get('xiaomiTtsVoiceDesign'), '');
  assert.equal(byPath.get('xiaomiTtsVoiceSampleFile'), '');
  assert.equal(byPath.get('decisionEnabled'), true);
  assert.equal(byPath.get('decisionRingOnly'), true);
  assert.equal(byPath.get('completionNotifyEnabled'), false);
  assert.equal(byPath.get('completionRingOnly'), false);
  assert.equal(byPath.get('approvalPhoneEnabled'), true);
  assert.equal(byPath.get('approvalRingOnly'), false);
  // 对话默认数值、审批收件人与模板也要提交，确保没有遗漏字段。
  assert.equal(byPath.get('decisionMaxTurns'), 2);
  assert.equal(byPath.get('decisionMinConfidence'), 0.75);
  assert.equal(byPath.get('shortSpeechMaxChars'), 100);
  assert.equal(byPath.get('decisionPhoneDelayMs'), 12000);
  assert.equal(byPath.get('approvalPhoneDelayMs'), 12000);
  assert.equal(byPath.get('approvalRecipient'), '值班');
  assert.equal(byPath.get('aiDelayedAnswerEnabled'), true);
  assert.equal(byPath.get('aiDelayedAnswerSec'), 20);
  assert.equal(byPath.get('aiGreetingDelayMs'), 1800);
  assert.equal(byPath.get('aiSoftSilenceMs'), 650);
  assert.equal(byPath.get('aiHardSilenceMs'), 2600);
  assert.equal(byPath.get('aiMinSpeechMs'), 220);
  assert.equal(byPath.get('aiPreRollMs'), 350);
  assert.equal(byPath.get('aiShortUtteranceWaitMs'), 1100);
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

test('the active call bar submits a blind transfer to an extension and shows transfer status', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  const call = {
    callId: 'panel-transfer',
    direction: 'inbound',
    state: 'active',
    peer: '1001',
    peerAlias: '店长',
    startedAt: '2026-12-23T00:00:00.000Z',
    answeredAt: '2026-12-23T00:00:01.000Z',
    endedAt: null,
    transcript: '',
    ai: false,
    transfer: null,
  };
  const actions = [];
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/api/sip-notify/action')) {
      const body = JSON.parse(init.body);
      actions.push(body);
      if (body.action === 'transfer') {
        call.transfer = {
          target: body.target,
          state: 'accepted',
          code: 202,
          message: `服务器已受理转接至分机 ${body.target}。`,
        };
        return Response.json({ ok: true, callId: body.callId, target: body.target, state: 'accepted' });
      }
      return Response.json({ ok: true });
    }
    return Response.json({
      ok: true,
      live: [call],
      incoming: [],
      contacts: [],
      messages: [],
      calls: [],
      missed: [],
      features: { inbound: true, sms: true },
      aiModeEnabled: false,
      aiThreads: [],
      aiUnread: 0,
    });
  };
  const textOf = (node) => (node.children || []).map((child) => (
    typeof child === 'string' ? child : (child?.children ? textOf(child) : '')
  )).join('');
  let renderer;
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const input = renderer.root.findAllByType('input')
      .find((node) => node.props.placeholder === '分机号（如 801）');
    assert.ok(input, 'active call bar should render a transfer target input');
    await TestRenderer.act(async () => {
      input.props.onChange({ target: { value: '801' } });
    });
    const transferButton = buttonByText(renderer.root, '转接');
    assert.ok(transferButton, 'active call bar should render a transfer button');
    await TestRenderer.act(async () => {
      transferButton.props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(actions, [{ action: 'transfer', callId: 'panel-transfer', target: '801' }]);
    const active = renderer.root.findAllByType('div')
      .find((node) => String(node.props.className || '').includes('sip-phone-active'));
    assert.ok(active);
    assert.match(textOf(active), /服务器已受理转接至分机 801/);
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

// 联系人模块：表单通过 Host 动作保存/编辑/删除，状态轮询后同步列表与错误提示。
test('the contact manager creates, edits, and deletes contacts through Host actions', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  let state = {
    ok: true,
    live: [],
    incoming: [],
    contacts: [{
      id: '',
      alias: '店长',
      number: '1001',
      name: '店长',
      organization: '',
      note: '',
      source: 'recipient',
    }],
    messages: [],
    calls: [],
    missed: [],
    features: { inbound: true, sms: true },
  };
  const actions = [];
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/api/sip-notify/action')) {
      const body = JSON.parse(init.body);
      actions.push(body);
      if (body.action === 'contact-save') {
        const input = body.contact;
        const existing = input.id
          ? state.contacts.find((item) => item.id === input.id) || null
          : null;
        if (input.id && !existing) {
          return Response.json({ ok: false, error: '要编辑的联系人不存在。' });
        }
        const duplicate = state.contacts.find((item) => (
          item.number === input.number && item.id !== existing?.id
        ));
        if (duplicate) {
          return Response.json({ ok: false, error: `号码 ${input.number} 已登记给「${duplicate.name}」。` });
        }
        const record = {
          id: input.id || existing?.id || `c-${input.number}`,
          alias: existing?.alias || '',
          number: input.number,
          name: input.name,
          organization: input.organization || '',
          note: input.note || '',
          source: existing?.alias ? 'both' : 'book',
        };
        if (existing && existing.number !== input.number) {
          // 与 Host 一样：改号时三开关状态整体跟随联系人，新号码原有状态被替换。
          const oldNumber = existing.number;
          const owners = splitList(state.aiOwnerPeers);
          const allow = splitList(state.aiAnswerAllowlist);
          state.aiOwnerPeers = (owners.includes(oldNumber)
            ? [...new Set([...owners.filter((value) => value !== oldNumber), input.number])]
            : owners.filter((value) => value !== input.number)).join(',');
          state.aiAnswerAllowlist = (allow.includes(oldNumber)
            ? [...new Set([...allow.filter((value) => value !== oldNumber), input.number])]
            : allow.filter((value) => value !== input.number)).join(',');
          const smsPeers = { ...state.aiSmsPeers };
          const smsOn = smsPeers[oldNumber]?.enabled === true;
          delete smsPeers[oldNumber];
          if (smsOn) smsPeers[input.number] = { enabled: true };
          else delete smsPeers[input.number];
          state.aiSmsPeers = smsPeers;
          const phonePeers = { ...state.aiPhonePeers };
          const blocked = phonePeers[oldNumber]?.enabled === false;
          delete phonePeers[oldNumber];
          if (blocked) phonePeers[input.number] = { enabled: false };
          else delete phonePeers[input.number];
          state.aiPhonePeers = phonePeers;
        }
        state = {
          ...state,
          contacts: existing
            ? state.contacts.map((item) => (item === existing ? record : item))
            : [...state.contacts, record],
        };
        return Response.json({ ok: true, contact: record });
      }
      if (body.action === 'contact-delete') {
        state = { ...state, contacts: state.contacts.filter((item) => item.id !== body.id) };
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    }
    return Response.json(state);
  };
  const fullText = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (!node || !Array.isArray(node.children)) return '';
    return node.children.map(fullText).join(' ');
  };
  let renderer;
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const contactsTab = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-tab')
      && node.children.join('') === '联系人'
    ));
    assert.ok(contactsTab);
    await TestRenderer.act(async () => {
      contactsTab.props.onClick();
    });
    assert.ok(renderer.root.findAllByType('h4').some((node) => node.children.join('') === '新增联系人'));

    const inputByPlaceholder = (placeholder) => renderer.root.findAllByType('input')
      .find((node) => node.props.placeholder === placeholder);
    const noteInput = () => renderer.root.findByType('textarea');
    await TestRenderer.act(async () => {
      inputByPlaceholder('输入 SIP 号码或分机号').props.onChange({ target: { value: '2002' } });
      inputByPlaceholder('例如：王经理').props.onChange({ target: { value: '李工' } });
      inputByPlaceholder('例如：星河科技').props.onChange({ target: { value: '研发部' } });
      noteInput().props.onChange({ target: { value: '负责售后' } });
    });
    const saveButton = () => buttonByText(renderer.root, '保存联系人');
    await TestRenderer.act(async () => {
      saveButton().props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(actions[0].action, 'contact-save');
    assert.deepEqual(actions[0].contact, {
      number: '2002',
      name: '李工',
      organization: '研发部',
      note: '负责售后',
    });
    const cards = () => renderer.root.findAllByType('article')
      .filter((node) => String(node.props.className || '').includes('sip-phone-contact-card'));
    const liCard = () => cards().find((node) => fullText(node).includes('李工'));
    assert.ok(liCard());
    assert.match(fullText(liCard()), /研发部/);
    assert.match(fullText(liCard()), /2002/);
    assert.match(fullText(liCard()), /负责售后/);

    const editButton = liCard().findAllByType('button').find((node) => fullText(node) === '编辑');
    await TestRenderer.act(async () => {
      editButton.props.onClick();
    });
    assert.ok(renderer.root.findAllByType('h4').some((node) => node.children.join('') === '编辑联系人'));
    await TestRenderer.act(async () => {
      inputByPlaceholder('例如：王经理').props.onChange({ target: { value: '李工改' } });
      inputByPlaceholder('例如：星河科技').props.onChange({ target: { value: '运营部' } });
    });
    await TestRenderer.act(async () => {
      saveButton().props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(actions[1].contact.id, 'c-2002');
    assert.equal(actions[1].contact.name, '李工改');
    assert.equal(actions[1].contact.organization, '运营部');
    const updatedCard = cards().find((node) => fullText(node).includes('李工改'));
    assert.ok(updatedCard);
    assert.match(fullText(updatedCard), /运营部/);

    const deleteButton = updatedCard.findAllByType('button').find((node) => fullText(node) === '删除');
    await TestRenderer.act(async () => {
      deleteButton.props.onClick();
    });
    const confirmButton = buttonByText(renderer.root, '确认删除该联系人？');
    assert.ok(confirmButton);
    await TestRenderer.act(async () => {
      confirmButton.props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(actions[2].action, 'contact-delete');
    assert.equal(actions[2].id, 'c-2002');
    assert.equal(renderer.root.findAllByType('article')
      .some((node) => fullText(node).includes('李工改')), false);
  } finally {
    if (renderer) {
      await TestRenderer.act(async () => {
        renderer.unmount();
      });
    }
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    if (originalFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = originalFetch;
  }
});

// 联系人卡片三开关（机主 / AI 短信 / AI 电话）：收在操作栏删除按钮后做成小状态开关，
// 短信会话头部只保留跳转联系人设置的姓名/号码链接；机主开启时电话与短信锁定为开。
test('contact cards keep compact AI switches after delete and SMS headers link to contact settings', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  const splitList = (raw) => String(raw || '')
    .split(/[\s,，;；]+/)
    .map((value) => value.trim())
    .filter(Boolean);
  let state = {
    ok: true,
    live: [],
    incoming: [],
    contacts: [{
      id: 'c-1001',
      alias: '店长',
      number: '1001',
      name: '店长',
      organization: '',
      note: '',
      source: 'recipient',
      aiOwnerEnabled: false,
      aiPhoneEnabled: true,
      aiSmsEnabled: false,
    }],
    messages: [],
    calls: [],
    missed: [],
    features: { inbound: true, sms: true },
    aiModeEnabled: false,
    aiAnswerScope: 'all',
    aiAnswerAllowlist: '',
    aiOwnerPeers: '',
    aiPhonePeers: {},
    aiSmsPeers: {},
  };
  // 模拟 Host：机主写 aiOwnerPeers 并隐含电话与短信（且清除屏蔽）；AI 电话联动白名单与
  // 按号码屏蔽表；AI 短信写 aiSmsPeers。联系人的三个展示字段随状态重新推导。
  const applySwitches = () => {
    const owners = splitList(state.aiOwnerPeers);
    const allow = splitList(state.aiAnswerAllowlist);
    state.contacts = state.contacts.map((item) => {
      const owner = owners.includes(item.number);
      const blocked = state.aiPhonePeers[item.number]?.enabled === false;
      const phone = owner
        || allow.includes(item.number)
        || (state.aiAnswerScope === 'allowlist' ? false : !blocked);
      return {
        ...item,
        aiOwnerEnabled: owner,
        aiPhoneEnabled: phone,
        aiSmsEnabled: owner || state.aiSmsPeers[item.number]?.enabled === true,
      };
    });
  };
  const actions = [];
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/api/sip-notify/action')) {
      const body = JSON.parse(init.body);
      actions.push(body);
      if (body.action === 'contact-save') {
        const input = body.contact;
        const existing = input.id
          ? state.contacts.find((item) => item.id === input.id) || null
          : null;
        if (input.id && !existing) {
          return Response.json({ ok: false, error: '要编辑的联系人不存在。' });
        }
        const duplicate = state.contacts.find((item) => (
          item.number === input.number && item.id !== existing?.id
        ));
        if (duplicate) {
          return Response.json({ ok: false, error: `号码 ${input.number} 已登记给「${duplicate.name}」。` });
        }
        const record = {
          id: input.id || existing?.id || `c-${input.number}`,
          alias: existing?.alias || '',
          number: input.number,
          name: input.name,
          organization: input.organization || '',
          note: input.note || '',
          source: existing?.alias ? 'both' : 'book',
        };
        if (existing && existing.number !== input.number) {
          // 与 Host 一样：改号时三开关状态整体跟随联系人，新号码原有状态被替换。
          const oldNumber = existing.number;
          const owners = splitList(state.aiOwnerPeers);
          const allow = splitList(state.aiAnswerAllowlist);
          state.aiOwnerPeers = (owners.includes(oldNumber)
            ? [...new Set([...owners.filter((value) => value !== oldNumber), input.number])]
            : owners.filter((value) => value !== input.number)).join(',');
          state.aiAnswerAllowlist = (allow.includes(oldNumber)
            ? [...new Set([...allow.filter((value) => value !== oldNumber), input.number])]
            : allow.filter((value) => value !== input.number)).join(',');
          const smsPeers = { ...state.aiSmsPeers };
          const smsOn = smsPeers[oldNumber]?.enabled === true;
          delete smsPeers[oldNumber];
          if (smsOn) smsPeers[input.number] = { enabled: true };
          else delete smsPeers[input.number];
          state.aiSmsPeers = smsPeers;
          const phonePeers = { ...state.aiPhonePeers };
          const blocked = phonePeers[oldNumber]?.enabled === false;
          delete phonePeers[oldNumber];
          if (blocked) phonePeers[input.number] = { enabled: false };
          else delete phonePeers[input.number];
          state.aiPhonePeers = phonePeers;
        }
        state = {
          ...state,
          contacts: existing
            ? state.contacts.map((item) => (item === existing ? { ...item, ...record } : item))
            : [...state.contacts, record],
        };
        applySwitches();
        return Response.json({ ok: true, contact: record });
      }
      if (body.action === 'contact-delete') {
        const removed = state.contacts.find((item) => item.id === body.id);
        if (!removed) return Response.json({ ok: false, error: '要删除的联系人不存在。' });
        const smsPeers = { ...state.aiSmsPeers };
        const phonePeers = { ...state.aiPhonePeers };
        delete smsPeers[removed.number];
        delete phonePeers[removed.number];
        state = {
          ...state,
          contacts: state.contacts.filter((item) => item.id !== body.id),
          aiSmsPeers: smsPeers,
          aiPhonePeers: phonePeers,
          aiOwnerPeers: splitList(state.aiOwnerPeers).filter((value) => value !== removed.number).join(','),
          aiAnswerAllowlist: splitList(state.aiAnswerAllowlist).filter((value) => value !== removed.number).join(','),
        };
        applySwitches();
        return Response.json({ ok: true });
      }
      if (body.action === 'set-ai-owner') {
        const list = splitList(state.aiOwnerPeers);
        state.aiOwnerPeers = body.enabled
          ? [...new Set([...list, body.number])].join(',')
          : list.filter((value) => value !== body.number).join(',');
        if (body.enabled) {
          const peers = { ...state.aiPhonePeers };
          delete peers[body.number];
          state.aiPhonePeers = peers;
        }
        applySwitches();
        return Response.json({ ok: true, number: body.number, enabled: body.enabled, persisted: true });
      }
      if (body.action === 'set-ai-phone') {
        const allow = splitList(state.aiAnswerAllowlist);
        state.aiAnswerAllowlist = body.enabled
          ? [...new Set([...allow, body.number])].join(',')
          : allow.filter((value) => value !== body.number).join(',');
        const peers = { ...state.aiPhonePeers };
        if (body.enabled) delete peers[body.number];
        else peers[body.number] = { enabled: false };
        state.aiPhonePeers = peers;
        applySwitches();
        return Response.json({ ok: true, number: body.number, enabled: body.enabled, persisted: true });
      }
      if (body.action === 'set-ai-sms') {
        const peers = { ...state.aiSmsPeers };
        if (body.enabled) peers[body.number] = { enabled: true };
        else delete peers[body.number];
        state.aiSmsPeers = peers;
        applySwitches();
        return Response.json({ ok: true, number: body.number, enabled: body.enabled });
      }
      return Response.json({ ok: true });
    }
    return Response.json(state);
  };
  const fullText = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (!node || !Array.isArray(node.children)) return '';
    return node.children.map(fullText).join(' ');
  };
  let renderer;
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const tabButton = (label) => renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-tab') && node.children.join('') === label
    ));
    const cards = () => renderer.root.findAllByType('article')
      .filter((node) => String(node.props.className || '').includes('sip-phone-contact-card'));
    const cardByText = (text) => cards().find((node) => fullText(node).includes(text));
    const switchesIn = (scope) => scope.findAll((node) => (
      node.type === 'button' && String(node.props.className || '').includes('sip-phone-ai-switch')
    ));
    const switchNamed = (scope, label) => switchesIn(scope).find((node) => (
      node.props['aria-label'] === label
    ));
    const settle = async () => {
      await TestRenderer.act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    const inputByPlaceholder = (placeholder) => renderer.root.findAllByType('input')
      .find((node) => node.props.placeholder === placeholder);
    const clickButton = async (node) => {
      await TestRenderer.act(async () => {
        node.props.onClick();
      });
      await settle();
    };

    // 联系人卡片自带三个状态开关；表单不再有勾选框，改为「AI接管设置」三开关。
    await TestRenderer.act(async () => {
      tabButton('联系人').props.onClick();
    });
    assert.equal(renderer.root.findAllByType('input').some((node) => node.props.type === 'checkbox'), false);
    const formSection = () => renderer.root.findAllByType('section')[0];
    assert.match(fullText(formSection()), /AI接管设置/);
    assert.doesNotMatch(fullText(formSection()), /保存后可在右侧/);
    assert.deepEqual(switchesIn(formSection()).map((node) => node.props['aria-label']), ['机主', 'AI 短信', 'AI 电话']);
    assert.equal(switchesIn(formSection()).every((node) => node.props.disabled === false), true);
    const shopCard = () => cardByText('店长');
    const actionButtons = (card) => card.findAllByType('button');
    const shopActions = actionButtons(shopCard());
    assert.deepEqual(switchesIn(shopCard()).map((node) => node.props['aria-label']), ['机主', 'AI 短信', 'AI 电话']);
    // 三个开关直接排在删除按钮后面，不再占一块独立的 AI 接管面板。
    assert.equal(shopActions[3].children.join(''), '删除');
    assert.equal(shopActions.slice(-3).every((node) => String(node.props.className).includes('sip-phone-ai-switch')), true);
    assert.equal(renderer.root.findAll((node) => String(node.props?.className || '').includes('sip-phone-ai-panel')).length, 0);
    assert.equal(switchNamed(shopCard(), '机主').props['aria-checked'], false);
    assert.equal(switchNamed(shopCard(), 'AI 短信').props['aria-checked'], false);
    assert.equal(switchNamed(shopCard(), 'AI 电话').props['aria-checked'], true);
    assert.equal(switchNamed(shopCard(), 'AI 短信').props.disabled, false);
    assert.doesNotMatch(fullText(shopCard()), /来电由 AI 接听，来信由人工处理/);

    // 保存新联系人只提交资料，不再顺带改写 AI 开关。
    await TestRenderer.act(async () => {
      inputByPlaceholder('输入 SIP 号码或分机号').props.onChange({ target: { value: '2002' } });
      inputByPlaceholder('例如：王经理').props.onChange({ target: { value: '李工' } });
    });
    await clickButton(buttonByText(renderer.root, '保存联系人'));
    assert.equal(actions.length, 1);
    assert.equal(actions[0].action, 'contact-save');
    assert.equal(Object.prototype.hasOwnProperty.call(actions[0], 'aiSms'), false);
    assert.deepEqual(actions[0].contact, {
      number: '2002',
      name: '李工',
      organization: '',
      note: '',
    });
    const liCard = () => cardByText('李工');
    assert.ok(liCard());
    // 默认接听范围「全部来电」：新联系人 AI 电话默认开，AI 短信默认关。
    assert.equal(switchNamed(liCard(), '机主').props['aria-checked'], false);
    assert.equal(switchNamed(liCard(), 'AI 短信').props['aria-checked'], false);
    assert.equal(switchNamed(liCard(), 'AI 电话').props['aria-checked'], true);

    // 卡片上打开 AI 短信：直接发 set-ai-sms，状态随之变化。
    await clickButton(switchNamed(liCard(), 'AI 短信'));
    assert.equal(actions[1].action, 'set-ai-sms');
    assert.equal(actions[1].number, '2002');
    assert.equal(actions[1].enabled, true);
    assert.equal(switchNamed(liCard(), 'AI 短信').props['aria-checked'], true);

    // 卡片上关闭 AI 电话：发 set-ai-phone，写入按号码屏蔽。
    await clickButton(switchNamed(liCard(), 'AI 电话'));
    assert.equal(actions[2].action, 'set-ai-phone');
    assert.equal(actions[2].number, '2002');
    assert.equal(actions[2].enabled, false);
    assert.deepEqual(state.aiPhonePeers['2002'], { enabled: false });
    assert.equal(switchNamed(liCard(), 'AI 电话').props['aria-checked'], false);

    // 打开机主：写回 aiOwnerPeers，电话与短信两个开关锁定为开，点击不再发动作。
    await clickButton(switchNamed(liCard(), '机主'));
    assert.equal(actions[3].action, 'set-ai-owner');
    assert.equal(actions[3].number, '2002');
    assert.equal(actions[3].enabled, true);
    assert.equal(state.aiOwnerPeers, '2002');
    assert.equal(state.aiPhonePeers['2002'], undefined);
    assert.equal(switchNamed(liCard(), '机主').props['aria-checked'], true);
    assert.equal(switchNamed(liCard(), 'AI 短信').props['aria-checked'], true);
    assert.equal(switchNamed(liCard(), 'AI 电话').props['aria-checked'], true);
    assert.equal(switchNamed(liCard(), 'AI 短信').props.disabled, true);
    assert.equal(switchNamed(liCard(), 'AI 电话').props.disabled, true);
    await TestRenderer.act(async () => {
      switchNamed(liCard(), 'AI 电话').props.onClick();
    });
    await settle();
    assert.equal(actions.length, 4);

    // 取消机主后恢复按号码/默认范围状态：之前打开的 AI 短信仍然保留，两个开关恢复可单独调整。
    await clickButton(switchNamed(liCard(), '机主'));
    assert.equal(actions[4].action, 'set-ai-owner');
    assert.equal(actions[4].number, '2002');
    assert.equal(actions[4].enabled, false);
    assert.equal(state.aiOwnerPeers, '');
    assert.equal(switchNamed(liCard(), '机主').props['aria-checked'], false);
    assert.equal(switchNamed(liCard(), 'AI 短信').props['aria-checked'], true);
    assert.equal(switchNamed(liCard(), 'AI 电话').props['aria-checked'], true);
    assert.equal(switchNamed(liCard(), 'AI 短信').props.disabled, false);
    assert.equal(switchNamed(liCard(), 'AI 电话').props.disabled, false);

    // 编辑联系人表单同样显示「AI接管设置」三开关，并与右侧卡片联动。
    await clickButton(buttonByText(shopCard(), '编辑'));
    assert.match(fullText(formSection()), /编辑联系人/);
    assert.deepEqual(switchesIn(formSection()).map((node) => node.props['aria-label']), ['机主', 'AI 短信', 'AI 电话']);
    assert.equal(switchNamed(formSection(), 'AI 电话').props.disabled, false);
    assert.equal(switchNamed(formSection(), 'AI 电话').props['aria-checked'], true);
    await clickButton(switchNamed(formSection(), 'AI 短信'));
    assert.equal(actions[5].action, 'set-ai-sms');
    assert.equal(actions[5].number, '1001');
    assert.equal(actions[5].enabled, true);
    assert.equal(switchNamed(formSection(), 'AI 短信').props['aria-checked'], true);
    assert.equal(switchNamed(shopCard(), 'AI 短信').props['aria-checked'], true);

    // 短信界面不再重复放三开关，头部姓名/号码改成打开联系人设置的链接。
    await TestRenderer.act(async () => {
      tabButton('短信').props.onClick();
    });
    const smsNumberInput = () => renderer.root.findAllByType('input')
      .find((node) => node.props.placeholder === '输入号码或选择联系人');
    await TestRenderer.act(async () => {
      smsNumberInput().props.onChange({ target: { value: '2002' } });
    });
    assert.equal(switchesIn(renderer.root).length, 0);
    const conversationLink = () => renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-conversation-link')
    ));
    assert.match(fullText(conversationLink()), /李工/);
    assert.equal(conversationLink().props.title, '打开联系人设置');
    await clickButton(conversationLink());
    // 已有联系人：跳到联系人页并直接打开编辑表单。
    assert.equal(inputByPlaceholder('输入 SIP 号码或分机号').props.value, '2002');
    assert.equal(inputByPlaceholder('例如：王经理').props.value, '李工');
    assert.match(fullText(renderer.root.findAllByType('section')[0]), /编辑联系人/);

    // 陌生号码：跳到联系人页，把号码预填到新增表单。
    await TestRenderer.act(async () => {
      tabButton('短信').props.onClick();
    });
    await TestRenderer.act(async () => {
      smsNumberInput().props.onChange({ target: { value: '3003' } });
    });
    assert.match(fullText(conversationLink()), /3003/);
    await clickButton(conversationLink());
    assert.equal(inputByPlaceholder('输入 SIP 号码或分机号').props.value, '3003');
    assert.equal(inputByPlaceholder('例如：王经理').props.value, '');
    assert.match(fullText(renderer.root.findAllByType('section')[0]), /新增联系人/);

    // 新增表单的三开关无需先保存即可点击：先暂存在表单，保存联系人后再写入 Host。
    assert.equal(switchesIn(formSection()).every((node) => node.props.disabled === false), true);
    await clickButton(switchNamed(formSection(), 'AI 电话'));
    await clickButton(switchNamed(formSection(), 'AI 短信'));
    assert.equal(actions.length, 6);
    assert.equal(switchNamed(formSection(), 'AI 电话').props['aria-checked'], false);
    assert.equal(switchNamed(formSection(), 'AI 短信').props['aria-checked'], true);
    await TestRenderer.act(async () => {
      inputByPlaceholder('例如：王经理').props.onChange({ target: { value: '赵工' } });
    });
    await clickButton(buttonByText(renderer.root, '保存联系人'));
    assert.equal(actions[6].action, 'contact-save');
    assert.equal(actions[7].action, 'set-ai-phone');
    assert.equal(actions[7].number, '3003');
    assert.equal(actions[7].enabled, false);
    assert.equal(actions[8].action, 'set-ai-sms');
    assert.equal(actions[8].number, '3003');
    assert.equal(actions[8].enabled, true);
    const zhaoCard = () => cardByText('赵工');
    assert.ok(zhaoCard());
    assert.equal(switchNamed(zhaoCard(), 'AI 电话').props['aria-checked'], false);
    assert.equal(switchNamed(zhaoCard(), 'AI 短信').props['aria-checked'], true);

    // 新增表单也能先打开机主：机主隐含电话与短信，保存后只写 set-ai-owner。
    await clickButton(switchNamed(formSection(), '机主'));
    assert.equal(switchNamed(formSection(), '机主').props['aria-checked'], true);
    assert.equal(switchNamed(formSection(), 'AI 短信').props.disabled, true);
    assert.equal(switchNamed(formSection(), 'AI 电话').props.disabled, true);
    await TestRenderer.act(async () => {
      inputByPlaceholder('输入 SIP 号码或分机号').props.onChange({ target: { value: '3004' } });
      inputByPlaceholder('例如：王经理').props.onChange({ target: { value: '钱工' } });
    });
    await clickButton(buttonByText(renderer.root, '保存联系人'));
    assert.equal(actions[9].action, 'contact-save');
    assert.equal(actions[10].action, 'set-ai-owner');
    assert.equal(actions[10].number, '3004');
    assert.equal(actions[10].enabled, true);
    const qianCard = () => cardByText('钱工');
    assert.ok(qianCard());
    assert.equal(switchNamed(qianCard(), '机主').props['aria-checked'], true);
    assert.equal(switchNamed(qianCard(), 'AI 短信').props['aria-checked'], true);
    assert.equal(switchNamed(qianCard(), 'AI 电话').props['aria-checked'], true);

    // 边界：编辑联系人改号时，三开关仍跟随联系人原号码；保存后全部迁移到新号码。
    const liCardAfter = () => cardByText('李工');
    await clickButton(buttonByText(liCardAfter(), '编辑'));
    assert.match(fullText(formSection()), /编辑联系人/);
    assert.deepEqual(
      ['机主', 'AI 短信', 'AI 电话'].map((label) => switchNamed(formSection(), label).props['aria-checked']),
      [false, true, true],
    );
    await TestRenderer.act(async () => {
      inputByPlaceholder('输入 SIP 号码或分机号').props.onChange({ target: { value: '2005' } });
    });
    assert.equal(inputByPlaceholder('输入 SIP 号码或分机号').props.value, '2005');
    // 输入新号码但尚未保存：开关仍显示并操作原联系人 2002，不提前读取 2005。
    assert.deepEqual(
      ['机主', 'AI 短信', 'AI 电话'].map((label) => switchNamed(formSection(), label).props['aria-checked']),
      [false, true, true],
    );
    await clickButton(switchNamed(formSection(), 'AI 短信'));
    assert.equal(actions[11].action, 'set-ai-sms');
    assert.equal(actions[11].number, '2002');
    assert.equal(actions[11].enabled, false);
    await clickButton(switchNamed(formSection(), 'AI 电话'));
    assert.equal(actions[12].action, 'set-ai-phone');
    assert.equal(actions[12].number, '2002');
    assert.equal(actions[12].enabled, false);
    await clickButton(buttonByText(renderer.root, '保存联系人'));
    assert.equal(actions[13].action, 'contact-save');
    assert.equal(actions[13].contact.id, 'c-2002');
    assert.equal(actions[13].contact.number, '2005');
    const renamedCard = () => cardByText('李工');
    assert.ok(renamedCard());
    assert.match(fullText(renamedCard()), /2005/);
    assert.doesNotMatch(fullText(renamedCard()), /2002/);
    assert.equal(state.contacts.some((item) => item.number === '2002'), false);
    assert.deepEqual(
      ['机主', 'AI 短信', 'AI 电话'].map((label) => switchNamed(renamedCard(), label).props['aria-checked']),
      [false, false, false],
    );
    assert.equal(state.aiSmsPeers['2002'], undefined);
    assert.equal(state.aiSmsPeers['2005'], undefined);
    assert.equal(state.aiPhonePeers['2002'], undefined);
    assert.deepEqual(state.aiPhonePeers['2005'], { enabled: false });

    // 删除前把三个开关都打开，确认删除会清理本地覆盖与配置项。
    await clickButton(switchNamed(renamedCard(), 'AI 短信'));
    assert.equal(actions[14].action, 'set-ai-sms');
    assert.equal(actions[14].number, '2005');
    assert.equal(actions[14].enabled, true);
    await clickButton(switchNamed(renamedCard(), 'AI 电话'));
    assert.equal(actions[15].action, 'set-ai-phone');
    assert.equal(actions[15].number, '2005');
    assert.equal(actions[15].enabled, true);
    await clickButton(switchNamed(renamedCard(), '机主'));
    assert.equal(actions[16].action, 'set-ai-owner');
    assert.equal(actions[16].number, '2005');
    assert.equal(actions[16].enabled, true);
    assert.equal(splitList(state.aiOwnerPeers).includes('2005'), true);
    assert.equal(splitList(state.aiAnswerAllowlist).includes('2005'), true);
    assert.equal(state.aiSmsPeers['2005'].enabled, true);
    // 打开编辑表单后从卡片删除同一联系人：确认删除应同时重置表单。
    await clickButton(buttonByText(renamedCard(), '编辑'));
    assert.equal(inputByPlaceholder('输入 SIP 号码或分机号').props.value, '2005');
    await clickButton(buttonByText(renamedCard(), '删除'));
    const deleteConfirm = buttonByText(renamedCard(), '确认删除该联系人？');
    assert.ok(deleteConfirm);
    await clickButton(deleteConfirm);
    assert.equal(actions[17].action, 'contact-delete');
    assert.equal(actions[17].id, 'c-2002');
    assert.equal(cardByText('李工'), undefined);
    assert.equal(state.contacts.some((item) => item.number === '2005'), false);
    assert.equal(state.aiOwnerPeers, '3004');
    assert.equal(state.aiAnswerAllowlist, '');
    assert.equal(state.aiSmsPeers['2005'], undefined);
    assert.equal(state.aiPhonePeers['2005'], undefined);
    assert.match(fullText(formSection()), /新增联系人/);
    assert.equal(inputByPlaceholder('输入 SIP 号码或分机号').props.value, '');

    // 删除确认可取消；编辑改号撞到已有联系人时，客户端保留编辑内容与错误提示，不丢原联系人。
    const zhaoBoundaryCard = () => cardByText('赵工');
    await clickButton(buttonByText(zhaoBoundaryCard(), '删除'));
    assert.ok(buttonByText(zhaoBoundaryCard(), '确认删除该联系人？'));
    await clickButton(buttonByText(zhaoBoundaryCard(), '取消'));
    assert.equal(buttonByText(zhaoBoundaryCard(), '确认删除该联系人？'), undefined);
    assert.ok(cardByText('赵工'));
    const beforeDuplicate = actions.length;
    await clickButton(buttonByText(zhaoBoundaryCard(), '编辑'));
    await TestRenderer.act(async () => {
      inputByPlaceholder('输入 SIP 号码或分机号').props.onChange({ target: { value: '3004' } });
    });
    // 改号尚未保存时，表单仍显示原联系人 3003 的开关状态（AI 短信开、AI 电话关）。
    assert.deepEqual(
      ['机主', 'AI 短信', 'AI 电话'].map((label) => switchNamed(formSection(), label).props['aria-checked']),
      [false, true, false],
    );
    await clickButton(buttonByText(renderer.root, '保存联系人'));
    assert.equal(actions.length, beforeDuplicate + 1);
    assert.equal(actions.at(-1).action, 'contact-save');
    assert.equal(actions.at(-1).contact.id, 'c-3003');
    assert.equal(actions.at(-1).contact.number, '3004');
    assert.match(fullText(formSection()), /已登记给/);
    assert.match(fullText(formSection()), /编辑联系人/);
    assert.ok(cardByText('赵工'));
    assert.ok(cardByText('钱工'));
    assert.equal(state.contacts.find((item) => item.id === 'c-3003').number, '3003');
    assert.equal(state.aiSmsPeers['3003'].enabled, true);
    assert.deepEqual(state.aiPhonePeers['3003'], { enabled: false });
  } finally {
    if (renderer) {
      await TestRenderer.act(async () => {
        renderer.unmount();
      });
    }
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    if (originalFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = originalFetch;
  }
});


// 所有展示号码的位置都带上客户姓名/公司：拨号快捷联系人、通话记录、短信会话与 AI 会话。
test('contact profiles appear next to phone numbers across dial, history, SMS, and AI chats', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  const contacts = [
    {
      id: 'c-1001',
      alias: '店长',
      number: '1001',
      name: '王强',
      organization: '星河科技',
      note: '老客户',
      source: 'both',
    },
    {
      id: 'c-2002',
      alias: '',
      number: '2002',
      name: '李工',
      organization: '研发部',
      note: '',
      source: 'book',
    },
  ];
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  globalThis.fetch = async () => Response.json({
    ok: true,
    live: [],
    incoming: [],
    contacts,
    messages: [
      { id: 'm1', direction: 'in', peer: '1001', text: '明天几点开会？', timestamp: '2026-12-23T00:00:00.000Z' },
    ],
    calls: [
      {
        kind: 'dial',
        outcome: 'completed',
        ok: true,
        recipient: '店长',
        durationMs: 1200,
        endedAt: '2026-12-23T00:00:01.000Z',
      },
      {
        kind: 'inbound',
        outcome: 'missed',
        ok: false,
        recipient: '2002',
        durationMs: 0,
        endedAt: '2026-12-23T00:01:00.000Z',
      },
    ],
    missed: [],
    aiThreads: [{
      key: '1001',
      displayName: '店长',
      kind: 'customer',
      unread: false,
      lastCallAt: '2026-12-23T00:02:00.000Z',
      profile: { name: '', organization: '' },
      calls: [{
        id: 'ai-1',
        peer: '1001',
        startedAt: '2026-12-23T00:02:00.000Z',
        status: 'done',
        unread: false,
        turns: [],
        summary: { request: '咨询订单' },
      }],
    }],
    features: { inbound: true, sms: true },
  });
  const fullText = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (!node || !Array.isArray(node.children)) return '';
    return node.children.map(fullText).join(' ');
  };
  const clickTab = async (label) => {
    const tab = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-tab')
      && node.children.join('') === label
    ));
    assert.ok(tab, `missing tab ${label}`);
    await TestRenderer.act(async () => {
      tab.props.onClick();
    });
  };
  let renderer;
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const chips = () => renderer.root.findAllByType('button')
      .filter((node) => String(node.props.className || '').includes('sip-phone-chip'));
    assert.ok(chips().some((node) => {
      const text = fullText(node);
      return text.includes('王强') && text.includes('星河科技') && text.includes('1001');
    }));
    assert.ok(chips().some((node) => {
      const text = fullText(node);
      return text.includes('李工') && text.includes('研发部') && text.includes('2002');
    }));

    await clickTab('通话记录');
    const callRows = renderer.root.findAllByType('article')
      .filter((node) => String(node.props.className || '').includes('sip-phone-call-row'));
    assert.equal(callRows.length, 2);
    assert.ok(callRows.some((node) => {
      const text = fullText(node);
      return text.includes('王强') && text.includes('星河科技') && text.includes('店长') && text.includes('1001');
    }));
    assert.ok(callRows.some((node) => {
      const text = fullText(node);
      return text.includes('李工') && text.includes('研发部') && text.includes('2002');
    }));

    await clickTab('短信');
    const threads = renderer.root.findAllByType('button')
      .filter((node) => String(node.props.className || '').includes('sip-phone-thread'));
    assert.ok(threads.some((node) => fullText(node).includes('王强')));
    const conversation = renderer.root.findAllByType('section')
      .find((node) => String(node.props.className || '').includes('sip-phone-conversation'));
    assert.ok(conversation);
    assert.match(fullText(conversation), /王强/);
    assert.match(fullText(conversation), /星河科技/);
    assert.match(fullText(conversation), /1001/);

    await clickTab('AI 会话');
    const aiThreads = renderer.root.findAllByType('button')
      .filter((node) => String(node.props.className || '').includes('sip-phone-thread'));
    assert.ok(aiThreads.some((node) => fullText(node).includes('王强')));
    const detail = renderer.root.findAllByType('section')
      .find((node) => String(node.props.className || '').includes('sip-phone-ai-detail'));
    assert.ok(detail);
    assert.match(fullText(detail), /王强/);
    assert.match(fullText(detail), /星河科技/);
    assert.match(fullText(detail), /1001/);
  } finally {
    if (renderer) {
      await TestRenderer.act(async () => {
        renderer.unmount();
      });
    }
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    if (originalFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = originalFetch;
  }
});

// 全局来电弹窗也使用同一份联系人资料，号码旁带出姓名与公司。
test('the global incoming call overlay includes the customer contact profile', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const overlay = registered.find((entry) => entry.slot === 'shell.overlay');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  globalThis.fetch = async () => Response.json({
    ok: true,
    live: [{
      callId: 'in-1',
      direction: 'inbound',
      state: 'ringing',
      peer: '1001',
      peerAlias: '店长',
    }],
    incoming: [{
      callId: 'in-1',
      direction: 'inbound',
      state: 'ringing',
      peer: '1001',
      peerAlias: '店长',
    }],
    contacts: [{
      id: 'c-1001',
      alias: '店长',
      number: '1001',
      name: '王强',
      organization: '星河科技',
      note: '老客户',
      source: 'both',
    }],
    messages: [],
    calls: [],
    missed: [],
    features: { inbound: true, sms: true },
  });
  const fullText = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (!node || !Array.isArray(node.children)) return '';
    return node.children.map(fullText).join(' ');
  };
  let renderer;
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(overlay.component, {
        t,
        openSmsThread: () => {},
      }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const heading = renderer.root.findAllByType('h2')
      .find((node) => String(node.props.className || '').includes('sip-global-caller'));
    assert.ok(heading);
    assert.equal(fullText(heading).trim(), '王强');
    const sub = renderer.root.findAllByType('p')
      .find((node) => String(node.props.className || '').includes('sip-global-sub'));
    assert.ok(sub);
    assert.match(fullText(sub), /星河科技/);
    assert.match(fullText(sub), /店长/);
    assert.match(fullText(sub), /1001/);
  } finally {
    if (renderer) {
      await TestRenderer.act(async () => {
        renderer.unmount();
      });
    }
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    if (originalFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = originalFetch;
  }
});

// 面板状态药丸必须反映真实 SIP 注册快照：栈已启动但尚未注册时显示“注册中”，
// 只有注册有效（或无需注册且栈已启动）时才显示“就绪”，栈未启动显示“未连接”；
// 模式与连接状态合并为一枚药丸（模式在前、状态在后），颜色随状态切换。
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
    String(node.props.className || '').includes('sip-phone-state-pill')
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
    assert.equal(statusNode().children.join(''), '实时通话 · 注册中');
    assert.match(String(statusNode().props.className), /pending/);

    registration = {
      configured: true,
      registerRequired: true,
      registered: true,
      stackActive: true,
      expiresAt: '2026-12-23T01:00:00.000Z',
    };
    await refresh();
    assert.equal(statusNode().children.join(''), '实时通话 · 就绪');
    assert.equal(String(statusNode().props.className).includes('pending'), false);
    assert.equal(String(statusNode().props.className).includes('offline'), false);

    registration = {
      configured: true,
      registerRequired: true,
      registered: false,
      stackActive: false,
      expiresAt: null,
    };
    await refresh();
    assert.equal(statusNode().children.join(''), '实时通话 · 未连接');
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

// AI 模式立即自动接听的来电不应弹出“接听 / AI 接听 / 拒接”振铃对话框：
// 立即接听阶段只显示正在自动接听状态，接通后弹出“来电已由 AI 接听”通知；
// 实时通话模式下（含无人接听延迟等待中）仍保留手动接听 / AI 接听 / 拒接按钮。
test('the shell overlay reports AI auto-answered calls without manual ring buttons', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const overlay = registered.find((entry) => entry.slot === 'shell.overlay');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  let phase = 'auto-answering';
  const baseCall = {
    callId: 'call-ai-auto',
    direction: 'inbound',
    peer: '1001',
    peerAlias: '店长',
    startedAt: '2026-12-23T00:00:00.000Z',
    answeredAt: null,
    endedAt: null,
    transcript: '',
    ai: false,
  };
  const snapshot = () => {
    if (phase === 'auto-answering') {
      const call = { ...baseCall, state: 'ringing', aiAutoAnswer: true, aiAutoAnswerDelayMs: 0 };
      return { live: [call], incoming: [call] };
    }
    if (phase === 'ai-active') {
      return {
        live: [{ ...baseCall, state: 'active', ai: true, answeredAt: '2026-12-23T00:00:01.000Z' }],
        incoming: [],
      };
    }
    const call = {
      ...baseCall,
      callId: 'call-ai-delayed',
      state: 'ringing',
      aiAutoAnswer: true,
      aiAutoAnswerDelayMs: 15000,
    };
    return { live: [call], incoming: [call] };
  };
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    ...snapshot(),
    contacts: [],
    messages: [],
    features: { inbound: true, sms: true, aiMode: phase === 'auto-answering' },
    calls: [],
    missed: [],
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  let renderer;
  const textOf = (node) => node.children.map((child) => (
    typeof child === 'string' ? child : textOf(child)
  )).join('');
  const sectionsWith = (className) => renderer.root.findAllByType('section')
    .filter((node) => String(node.props.className || '').includes(className));
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(overlay.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(sectionsWith('sip-global-ring').length, 0);
    assert.equal(buttonByText(renderer.root, '接听'), undefined);
    assert.equal(buttonByText(renderer.root, 'AI 接听'), undefined);
    const pending = sectionsWith('sip-global-ai-notice').find((node) => (
      String(node.props.className || '').includes('pending')
    ));
    assert.ok(pending);
    assert.match(textOf(pending), /AI 正在自动接听来电/);
    assert.match(textOf(pending), /店长/);

    phase = 'ai-active';
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100));
    });
    assert.equal(sectionsWith('sip-global-ring').length, 0);
    const answered = sectionsWith('sip-global-ai-notice').find((node) => (
      textOf(node).includes('来电已由 AI 接听')
    ));
    assert.ok(answered);
    assert.match(textOf(answered), /店长/);

    phase = 'delayed';
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100));
    });
    const rings = sectionsWith('sip-global-ring');
    assert.equal(rings.length, 1);
    assert.match(textOf(rings[0]), /约 15 秒后若无人接听/);
    assert.ok(buttonByText(renderer.root, '接听'));
    assert.ok(buttonByText(renderer.root, '拒接'));
    assert.ok(buttonByText(renderer.root, 'AI 接听'));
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

// 主面板与全局弹窗保持一致：AI 立即自动接听时只显示状态卡，不要求用户手动点接听或AI接听。
test('the phone panel shows AI auto-answering status without manual answer buttons', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  const call = {
    callId: 'panel-ai-auto',
    direction: 'inbound',
    state: 'ringing',
    peer: '1001',
    peerAlias: '店长',
    startedAt: '2026-12-23T00:00:00.000Z',
    answeredAt: null,
    endedAt: null,
    transcript: '',
    ai: false,
    aiAutoAnswer: true,
    aiAutoAnswerDelayMs: 0,
  };
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    live: [call],
    incoming: [call],
    contacts: [],
    messages: [],
    features: { inbound: true, sms: true, aiMode: true },
    calls: [],
    missed: [],
    aiModeEnabled: true,
    aiThreads: [],
    aiUnread: 0,
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  let renderer;
  const textOf = (node) => node.children.map((child) => (
    typeof child === 'string' ? child : (child?.children ? textOf(child) : '')
  )).join('');
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const autoCard = renderer.root.findAllByType('div').find((node) => (
      String(node.props.className || '').includes('sip-phone-ai-auto')
    ));
    assert.ok(autoCard);
    assert.equal(autoCard.findAllByType('button').length, 0);
    assert.match(textOf(autoCard), /AI 正在自动接听来电/);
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

// 实时通话模式的无人接听延迟等待仍按普通来电展示：显示倒计时，并保留“AI 接听”按钮，
// 用户可提前手动接听、转 AI 或拒接。
test('the phone panel keeps manual answer and AI buttons during a live-mode delayed transfer', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  const call = {
    callId: 'panel-live-delay',
    direction: 'inbound',
    state: 'ringing',
    peer: '1001',
    peerAlias: '店长',
    startedAt: '2026-12-23T00:00:00.000Z',
    answeredAt: null,
    endedAt: null,
    transcript: '',
    ai: false,
    aiAutoAnswer: true,
    aiAutoAnswerDelayMs: 15000,
  };
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    live: [call],
    incoming: [call],
    contacts: [],
    messages: [],
    features: { inbound: true, sms: true, aiMode: false },
    calls: [],
    missed: [],
    aiModeEnabled: false,
    aiThreads: [],
    aiUnread: 0,
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  let renderer;
  const textOf = (node) => node.children.map((child) => (
    typeof child === 'string' ? child : (child?.children ? textOf(child) : '')
  )).join('');
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const ringing = renderer.root.findAllByType('div').find((node) => (
      String(node.props.className || '').includes('sip-phone-ringing')
    ));
    assert.ok(ringing);
    assert.match(textOf(ringing), /约 15 秒后若无人接听/);
    assert.ok(buttonByText(renderer.root, '接听'));
    assert.ok(buttonByText(renderer.root, 'AI 接听'));
    assert.ok(buttonByText(renderer.root, '拒接'));
    assert.equal(renderer.root.findAllByType('div').some((node) => (
      String(node.props.className || '').includes('sip-phone-ai-auto')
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
    // 白名单是号码级明确允许：默认范围「全部来电」下也应保持可编辑。
    const allowlistInputs = renderer.root.findAll((node) => (
      node.type === 'input' && node.props.id === 'sip-notify-aiAnswerAllowlist'
    ));
    assert.equal(allowlistInputs.length, 1);
    assert.equal(Boolean(allowlistInputs[0].props.disabled), false);
    const decisionToggle = renderer.root.find((node) => (
      node.type === 'input' && node.props.id === 'sip-notify-decisionEnabled'
    ));
    await TestRenderer.act(async () => {
      decisionToggle.props.onChange({ target: { checked: false } });
    });
    assert.ok(renderer.root.findAllByType('p').some((node) => (
      node.children.join('').includes('有未保存的更改')
    )));
    // 切到高级设置后出现模型/模板参数，切回基本后草稿仍保留。
    const advancedTab = renderer.root.find((node) => (
      node.type === 'button' && node.props.id === 'sip-dialogue-tab-advanced'
    ));
    await TestRenderer.act(async () => {
      advancedTab.props.onClick();
    });
    assert.equal(renderer.root.findAll((node) => (
      node.type === 'input' && node.props.id === 'sip-notify-decisionModelProvider'
    )).length, 1);
    assert.equal(renderer.root.findAll((node) => (
      node.type === 'input' && node.props.id === 'sip-notify-decisionEnabled'
    )).length, 0);
    const basicTab = renderer.root.find((node) => (
      node.type === 'button' && node.props.id === 'sip-dialogue-tab-basic'
    ));
    await TestRenderer.act(async () => {
      basicTab.props.onClick();
    });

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
test('the call history labels missed, declined, cancelled, unanswered and callee-rejected calls', async () => {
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
      { event: 'call', kind: 'dial', outcome: 'rejected', ok: false, recipient: '1001', endedReason: 'rejected-603', endedAt: '2026-12-23T00:00:01.000Z', durationMs: 900, error: '对方拒接（603 Decline）。' },
      { event: 'call', kind: 'dial', outcome: 'busy', ok: false, recipient: '1001', endedReason: 'rejected-486', endedAt: '2026-12-23T00:00:00.500Z', durationMs: 700, error: '对方忙线（486 Busy Here）。' },
      { event: 'call', kind: 'dial', outcome: 'unavailable', ok: false, recipient: '1001', endedReason: 'rejected-480', endedAt: '2026-12-23T00:00:00.400Z', durationMs: 600, error: '对方暂时无法接通（480 Temporarily Unavailable）。' },
      { event: 'call', kind: 'dial', outcome: 'terminated', ok: false, recipient: '1001', endedReason: 'rejected-487', endedAt: '2026-12-23T00:00:00.300Z', durationMs: 500, error: '呼叫被终止（487 Request Terminated）。' },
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
    assert.ok(texts.includes('对方拒接'));
    assert.ok(texts.includes('对方忙线'));
    assert.ok(texts.includes('对方暂时无法接通'));
    assert.ok(texts.includes('呼叫被终止'));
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

// 拨号被对端拒接时动作接口返回失败，但日志里已经多了一条 rejected 记录；
// 面板必须在动作失败后也刷新快照，让用户切到“通话记录”时能看到刚结束的呼叫。
test('a failed dial action refreshes call history so the rejected call is visible', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  let dialed = false;
  const rejectedCall = {
    event: 'call',
    kind: 'dial',
    outcome: 'rejected',
    ok: false,
    recipient: '1001',
    endedReason: 'rejected-603',
    endedAt: '2026-12-23T00:00:02.000Z',
    durationMs: 900,
    error: '对方拒接（603 Decline）。',
  };
  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/sip-notify/action')) {
      dialed = true;
      return Response.json({ ok: false, error: '对方拒接（603 Decline）。' });
    }
    const section = new URL(String(url)).searchParams.get('section') || 'overview';
    const base = {
      ok: true,
      live: [],
      incoming: [],
      contacts: [],
      messages: [],
      features: { inbound: true, sms: true },
      revisions: { contacts: 'c1', calls: dialed ? 'k2' : 'k1', messages: 'm1', ai: 'a1' },
      revision: dialed ? 'r2' : 'r1',
    };
    if (section === 'shell') {
      return Response.json({ ...base, section, missed: [], contactHints: [] });
    }
    return Response.json({
      ...base,
      section: 'overview',
      calls: dialed ? [rejectedCall] : [],
      callsPage: { offset: 0, limit: 30, hasMore: false },
      aiThreads: [],
      aiThreadsPage: { offset: 0, limit: 30, total: 0, hasMore: false },
      aiThreadDetail: null,
      contactHints: [],
    });
  };
  let renderer;
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const numberInput = renderer.root.findByType('input');
    await TestRenderer.act(async () => {
      numberInput.props.onChange({ target: { value: '1001' } });
    });
    const dialButton = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-call-btn')
    ));
    assert.ok(dialButton);
    await TestRenderer.act(async () => {
      dialButton.props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(dialed, true);
    assert.ok(renderer.root.findAllByType('div').some((node) => (
      String(node.props.className || '').includes('sip-phone-toast')
      && node.findAllByType('span').some((span) => span.children.join('').includes('对方拒接'))
    )));
    const callsTab = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-tab') && node.children.join('') === '通话记录'
    ));
    assert.ok(callsTab);
    await TestRenderer.act(async () => {
      callsTab.props.onClick();
    });
    const spans = renderer.root.findAllByType('span').map((node) => node.children.join(''));
    assert.ok(spans.includes('对方拒接'));
    assert.ok(renderer.root.findAllByType('p').some((node) => (
      node.children.join('').includes('对方拒接（603 Decline）。')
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

// 左侧 SIP 通话入口的角标：未接来电被确认前状态点变红，确认后恢复/消失；
// 状态点是装饰性的，旁边的视觉隐藏文字向读屏器说明原因。
test('the sidebar status dot turns red for an unacknowledged missed call', async () => {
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

// 未读入站短信同样让侧栏状态点变红；在面板里打开该会话并停留阅读后恢复/消失。
test('the sidebar status dot turns red for unread SMS until the thread is viewed', async () => {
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

// 侧栏入口必须能一眼看出当前接听模式：实时通话是“听筒 + 声波”，AI 模式换成
// “听筒 + 星芒”；展开态在标题文字后紧跟弱化的小号模式状态（无底色药丸、不再
// 靠右），收起态把同一枚状态点叠在图标右上角并把模式交给图标表达。只有一枚
// 状态点：常态用模式色，存在未接来电/未读短信/待处理 AI 会话时变红，不叠加红点。
test('the sidebar icon and mode pill follow the current AI or live mode', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const overlay = registered.find((entry) => entry.slot === 'shell.overlay');
  const badge = registered.find((entry) => entry.slot === 'sidebar.panellist.trailing');
  const icon = registered.find((entry) => entry.slot === 'sidebar.panellist');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  let state = {
    ok: true,
    live: [],
    incoming: [],
    contacts: [],
    messages: [],
    calls: [],
    missed: [],
    aiModeEnabled: false,
    features: { inbound: true, sms: true },
  };
  globalThis.fetch = async () => new Response(JSON.stringify(state), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  let renderer;
  const iconNode = () => renderer.root.findAllByType('svg').find((node) => (
    String(node.props.className || '').includes('sip-sidebar-icon')
  ));
  const badgeNodes = () => renderer.root.findAllByType('span').filter((node) => (
    String(node.props.className || '').includes('sip-sidebar-badge')
    && !String(node.props.className || '').includes('sip-sidebar-badge-dot')
    && !String(node.props.className || '').includes('sip-sidebar-badge-label')
  ));
  const textOf = (node) => node.children.map((child) => (
    typeof child === 'string' ? child : textOf(child)
  )).join('');
  const pillText = (node) => node.findAllByType('span')
    .filter((span) => String(span.props.className || '').includes('sip-sidebar-mode-pill'))
    .map(textOf);
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(React.Fragment, null,
        React.createElement(overlay.component, { t }),
        React.createElement(icon.component, { size: 16 }),
        React.createElement(badge.component, { t, wide: true, active: false }),
        React.createElement(badge.component, { t, wide: false, active: false })));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.ok(iconNode());
    assert.equal(String(iconNode().props.className).includes('sip-sidebar-icon-ai'), false);
    // 展开态与收起态各渲染一枚状态点；收起态没有文字，模式由图标表达。
    assert.equal(badgeNodes().length, 2);
    const wideBadge = badgeNodes().find((node) => String(node.props.className).includes('sip-sidebar-badge-wide'));
    const collapsedBadge = badgeNodes().find((node) => !String(node.props.className).includes('sip-sidebar-badge-wide'));
    assert.ok(wideBadge);
    assert.ok(collapsedBadge);
    // 展开态角标通过稳定 data-slot 锚点收回标题后的文档流，不再被宿主 margin-left:auto
    // 推到行尾，也不在悬停让位时整体消失；收起态不带该标记，样式不会命中。
    assert.ok(String(wideBadge.props.className).includes('sip-sidebar-badge-wide'));
    const badgeStyle = wideBadge.findAllByType('style')
      .map((node) => node.children.join(''))
      .join('\n');
    assert.match(badgeStyle, /\[data-slot="sidebar\.panellist\.trailing"\]/);
    assert.match(badgeStyle, /margin-left:\s*0/);
    assert.match(badgeStyle, /min-width:\s*0/);
    assert.match(badgeStyle, /justify-content:\s*flex-start/);
    assert.match(badgeStyle, /opacity:\s*1/);
    const firstPill = wideBadge.findAllByType('span')
      .find((span) => String(span.props.className || '').includes('sip-sidebar-mode-pill'));
    assert.ok(firstPill);
    // 模式状态缩小存在感：去掉底色药丸与粗体，只留小圆点 + 小号弱化文字。
    assert.equal(firstPill.props.style.padding, 0);
    assert.equal(firstPill.props.style.background, 'transparent');
    assert.equal(firstPill.props.style.fontSize, 10);
    assert.equal(firstPill.props.style.fontWeight, 500);
    assert.equal(firstPill.props.style.lineHeight, '14px');
    assert.deepEqual(pillText(wideBadge), ['实时']);
    assert.deepEqual(pillText(collapsedBadge), []);
    const dotsOf = (node) => node.findAllByType('span').filter((span) => (
      String(span.props.className || '').includes('sip-sidebar-badge-dot')
    ));
    // 每枚角标只有一枚状态点；常态跟随模式色（实时=绿、AI=蓝）。
    assert.equal(dotsOf(wideBadge).length, 1);
    assert.equal(dotsOf(collapsedBadge).length, 1);
    assert.equal(dotsOf(wideBadge)[0].props.style.width, 5);
    assert.equal(dotsOf(collapsedBadge)[0].props.style.width, 6);
    assert.ok(String(dotsOf(wideBadge)[0].props.style.background).includes('state-success-primary'));
    assert.ok(String(dotsOf(collapsedBadge)[0].props.style.background).includes('state-success-primary'));
    assert.equal(String(wideBadge.props.className).includes(' alert'), false);
    const modeLabel = (node) => node.findAllByType('span')
      .find((span) => String(span.props.className || '').includes('sip-sidebar-badge-label'));
    assert.equal(modeLabel(wideBadge)?.children.join(''), '当前模式：实时通话');
    assert.equal(modeLabel(collapsedBadge)?.children.join(''), '当前模式：实时通话');

    state = { ...state, aiModeEnabled: true };
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100));
    });
    assert.ok(String(iconNode().props.className).includes('sip-sidebar-icon-ai'));
    // AI 模式图标里应当有一颗实心星芒，而不只是原听筒。
    const sparkle = iconNode().findAllByType('path').find((node) => node.props.stroke === 'none');
    assert.ok(sparkle);
    assert.ok(String(sparkle.props.fill).startsWith('var(--dsw-alias-brand-primary'));
    const aiWide = badgeNodes().find((node) => String(node.props.className).includes('sip-sidebar-badge-wide'));
    const aiCollapsed = badgeNodes().find((node) => !String(node.props.className).includes('sip-sidebar-badge-wide'));
    assert.deepEqual(pillText(aiWide), ['AI']);
    assert.equal(modeLabel(aiWide)?.children.join(''), '当前模式：AI 模式');
    assert.ok(String(dotsOf(aiWide)[0].props.style.background).includes('brand-primary'));
    assert.ok(String(dotsOf(aiCollapsed)[0].props.style.background).includes('brand-primary'));

    state = {
      ...state,
      missed: [{
        callId: 'missed-mode',
        peer: '1001',
        startedAt: '2026-12-23T00:00:00.000Z',
        endedAt: '2026-12-23T00:00:05.000Z',
        reason: 'ring-timeout',
      }],
    };
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100));
    });
    assert.equal(badgeNodes().length, 2);
    const alertBadges = badgeNodes();
    const expandedBadge = alertBadges.find((node) => pillText(node).length > 0);
    const collapsedAlertBadge = alertBadges.find((node) => pillText(node).length === 0);
    assert.ok(expandedBadge && collapsedAlertBadge);
    assert.deepEqual(pillText(expandedBadge), ['AI']);
    assert.ok(String(expandedBadge.props.className).includes('sip-sidebar-badge-wide'));
    assert.equal(String(collapsedAlertBadge.props.className).includes('sip-sidebar-badge-wide'), false);
    // 不叠加第二枚红点：展开态只有模式圆点这一枚状态点，只是它变成红色。
    assert.equal(dotsOf(expandedBadge).length, 1);
    const expandedDot = dotsOf(expandedBadge)[0];
    assert.equal(expandedDot.props.style.width, 5);
    assert.equal(expandedDot.props.style.height, 5);
    assert.ok(String(expandedDot.props.style.background).includes('state-error-primary'));
    assert.ok(String(expandedBadge.props.className).includes(' alert'));
    assert.equal(dotsOf(collapsedAlertBadge).length, 1);
    assert.equal(dotsOf(collapsedAlertBadge)[0].props.style.width, 6);
    assert.ok(String(dotsOf(collapsedAlertBadge)[0].props.style.background).includes('state-error-primary'));
    assert.equal(
      modeLabel(expandedBadge)?.children.join(''),
      '有未接来电或未读短信；当前模式：AI 模式',
    );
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

// 面板标题区只保留一枚状态药丸（模式 · 连接状态），拨号页不再重复摆“当前模式”
// 药丸；切换分段按钮后药丸文案、选中态一起变化，并提示切换结果。
test('the phone panel shows the active mode and updates it after switching', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  let aiMode = false;
  const actions = [];
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/api/sip-notify/action')) {
      const body = JSON.parse(init.body);
      actions.push(body);
      if (body.action === 'set-ai-mode') {
        aiMode = body.enabled === true;
        return new Response(JSON.stringify({ ok: true, aiModeEnabled: aiMode }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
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
      calls: [],
      missed: [],
      aiModeEnabled: aiMode,
      aiAnswerScope: 'all',
      aiThreads: [],
      aiUnread: 0,
      features: { inbound: true, sms: true, aiMode },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  let renderer;
  const textOf = (node) => node.children.map((child) => (
    typeof child === 'string' ? child : textOf(child)
  )).join('');
  const pills = () => renderer.root.findAllByType('span').filter((node) => (
    String(node.props.className || '').includes('sip-phone-state-pill')
  ));
  const segmentButton = (label) => renderer.root.findAllByType('button').find((node) => (
    String(node.props.className || '').includes('sip-phone-segment')
    || (node.children.length === 1 && node.children[0] === label
      && node.props['aria-pressed'] !== undefined)
  ));
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(pills().length, 1);
    assert.ok(pills().every((node) => String(node.props.className).includes('softphone')));
    assert.ok(pills().every((node) => textOf(node).includes('实时通话')));
    assert.ok(pills().every((node) => textOf(node).includes('就绪')));
    // 拨号页模式卡不再重复显示“当前模式”药丸，只在分段按钮上体现选中态。
    assert.equal(renderer.root.findAllByType('span').filter((node) => (
      textOf(node).includes('当前模式')
    )).length, 0);
    assert.equal(segmentButton('实时通话').props['aria-pressed'], true);
    assert.equal(segmentButton('AI 模式').props['aria-pressed'], false);

    await TestRenderer.act(async () => {
      segmentButton('AI 模式').props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.deepEqual(actions, [{ action: 'set-ai-mode', enabled: true }]);
    assert.equal(pills().length, 1);
    assert.ok(pills().every((node) => String(node.props.className).includes('ai')));
    assert.ok(pills().every((node) => textOf(node).includes('AI 模式')));
    assert.ok(pills().every((node) => textOf(node).includes('就绪')));
    assert.equal(segmentButton('AI 模式').props['aria-pressed'], true);
    assert.equal(segmentButton('实时通话').props['aria-pressed'], false);
    assert.ok(renderer.root.findAllByType('div').some((node) => (
      String(node.props.className || '').includes('sip-phone-toast')
      && node.findAllByType('span').some((span) => span.children.includes('已切换到 AI 模式：来电由 AI 自动接听。'))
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
  let incoming = [];
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    live: [],
    incoming,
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
    // 通知栈固定在顶部居中，避开右上角的宿主窗口关闭按钮。
    const globalStyle = overlayRenderer.root.findAllByType('style').map((node) => node.children.join('')).join('\n');
    assert.match(globalStyle, /\.sip-global-topstack\s*\{[^}]*left:\s*50%[^}]*transform:\s*translateX\(-50%\)/);
    assert.doesNotMatch(globalStyle, /\.sip-global-topstack\s*\{[^}]*right:\s*16px/);
    assert.match(globalStyle, /\.sip-global-backdrop\s*\{[^}]*flex-direction:\s*column/);
    assert.match(globalStyle, /\.sip-global-backdrop \.sip-global-topstack\s*\{[^}]*position:\s*static/);

    // 振铃弹窗出现时，顶部通知栈并入遮罩列排在弹窗下方，避免盖住接听弹窗。
    incoming = [{
      callId: 'in-ringing',
      direction: 'inbound',
      state: 'ringing',
      peer: '1003',
      peerAlias: '前台',
    }];
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1150));
    });
    const backdrop = overlayRenderer.root.findAllByType('div').find((node) => (
      String(node.props.className || '').includes('sip-global-backdrop')
    ));
    assert.ok(backdrop);
    const noticeStacks = overlayRenderer.root.findAllByType('div').filter((node) => (
      String(node.props.className || '').includes('sip-global-topstack')
    ));
    assert.equal(noticeStacks.length, 1);
    assert.equal(backdrop.findAllByType('div').filter((node) => (
      String(node.props.className || '').includes('sip-global-topstack')
    )).length, 1);
    const noticesInRing = smsNotices(overlayRenderer);
    assert.equal(noticesInRing.length, 1);
    const noticeText = noticesInRing[0].findAllByType('span').map((span) => span.children.join('')).join(' ');
    assert.match(noticeText, /新短信/);
    assert.match(noticeText, /值班/);
    assert.match(noticeText, /请回电确认明天的安排/);
    assert.doesNotMatch(noticeText, /已发送/);
    assert.doesNotMatch(noticeText, /之前就收到/);

    const openNotice = noticesInRing[0].findAllByType('button').find((node) => (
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

// AI 会话页：宿主裁掉主区域溢出时，面板自身收口、内容区独立滚动；
// 短信页：短信很多时外层内容区不再滚动，只有气泡列表在列内滚动，
// 发送输入区固定在底部，不会随消息增多被挤到页面下方。
test('SMS threads keep the composer pinned while only the bubble list scrolls', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  const messages = Array.from({ length: 40 }, (_, index) => ({
    id: `m-${index}`,
    direction: index % 2 === 0 ? 'in' : 'out',
    peer: '1001',
    text: `第 ${index + 1} 条短信`,
    timestamp: new Date(Date.UTC(2026, 11, 23, 0, index)).toISOString(),
  }));
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    live: [],
    incoming: [],
    contacts: [{ alias: '店长', number: '1001' }],
    messages,
    calls: [],
    features: { inbound: true, sms: true },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  let renderer;
  const textOf = (node) => node.children.map((child) => (
    typeof child === 'string' ? child : (child?.children ? textOf(child) : '')
  )).join('');
  const byClass = (className) => renderer.root.findAll((node) => (
    String(node.props?.className || '').split(/\s+/).includes(className)
  ));
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const smsTab = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-tab') && textOf(node).includes('短信')
    ));
    assert.ok(smsTab);
    await TestRenderer.act(async () => {
      smsTab.props.onClick();
    });
    const thread = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-thread')
    ));
    assert.ok(thread);
    await TestRenderer.act(async () => {
      thread.props.onClick();
    });
    const styleText = renderer.root.findAllByType('style').map((node) => node.children.join('')).join('\n');
    // 外层内容区不滚动，避免与气泡列表形成双重滚动条。
    assert.match(styleText, /\.sip-phone \.sip-phone-body-messages\s*\{[^}]*overflow:\s*hidden/);
    assert.match(styleText, /\.sip-phone \.sip-phone-body-messages \.sip-phone-msg-layout\s*\{[^}]*min-height:\s*0/);
    // 气泡列表吃掉剩余高度并在列内滚动，不再用固定 max-height。
    assert.match(styleText, /\.sip-phone \.sip-phone-body-messages \.sip-phone-bubbles\s*\{[^}]*flex:\s*1 1 auto[^}]*min-height:\s*0[^}]*max-height:\s*none[^}]*overflow-y:\s*auto/);
    // 输入区固定在会话列底部。
    assert.match(styleText, /\.sip-phone \.sip-phone-body-messages \.sip-phone-composer\s*\{[^}]*flex:\s*0 0 auto/);
    assert.ok(byClass('sip-phone-body-messages').length > 0);
    assert.equal(byClass('sip-phone-bubble').length, 40);
    assert.ok(byClass('sip-phone-bubbles').length > 0);
    assert.ok(byClass('sip-phone-composer').length > 0);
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

// 左列表与右详情各自滚动，超长概要/对话记录必须完整换行并可展开滚动；
// 客户记忆收进独立弹窗，从详情头部打开，可新增/编辑/删除且不挤压对话区。
test('AI chats use independently scrollable list and detail panes for long content', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  const longText = '客户需要确认下周的送货安排并补充发票抬头信息。'.repeat(40);
  const aiThreads = [
    {
      key: '1001',
      // 旧会话的 displayName 可能还是来电号码；联系人改名/后补资料后，
      // 列表、详情与记忆弹窗都应按当前联系人资料显示姓名。
      displayName: '1001',
      kind: 'customer',
      unread: true,
      lastCallAt: '2026-12-23T10:00:00.000Z',
      profile: { organization: '测试公司' },
      memories: [{ id: 'm1', source: 'manual', text: longText }],
      memoryUsage: {
        manualCount: 1,
        manualChars: Array.from(longText).length,
        manualBudgetChars: 800,
        injectedManualIds: [],
        injectedManualCount: 0,
        injectedManualChars: 0,
        summaryLimit: 3,
        summaryBudgetChars: 800,
        summaryChars: 0,
        summaries: [],
      },
      calls: [{
        id: 'c1',
        status: 'need',
        startedAt: '2026-12-23T10:00:00.000Z',
        durationMs: 65000,
        summary: {
          request: longText,
          details: [longText, longText],
          urgency: 'high',
          callback: '1001',
          commitments: [longText],
        },
        turns: [
          { role: 'caller', text: longText },
          { role: 'ai', text: '好的，已记录。' },
          { role: 'system', text: '通话结束' },
        ],
        note: longText,
      }],
    },
    {
      key: '1002',
      displayName: '值班',
      kind: 'customer',
      unread: false,
      lastCallAt: '2026-12-22T10:00:00.000Z',
      memories: [],
      memoryUsage: {
        manualCount: 0,
        manualChars: 0,
        manualBudgetChars: 800,
        injectedManualIds: [],
        injectedManualCount: 0,
        injectedManualChars: 0,
        summaryLimit: 3,
        summaryBudgetChars: 800,
        summaryChars: 0,
        summaries: [],
      },
      calls: [],
    },
  ];
  const snapshot = {
    ok: true,
    live: [],
    incoming: [],
    contacts: [{
      id: 'contact-1',
      alias: '',
      number: '1001',
      name: '店长',
      organization: '测试公司',
      note: '',
      source: 'book',
    }],
    messages: [],
    calls: [],
    missed: [],
    aiModeEnabled: true,
    aiThreads,
    aiUnread: 1,
    features: { inbound: true, sms: true, aiMode: true },
  };
  const actions = [];
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href.includes('/action')) {
      actions.push(JSON.parse(init?.body || '{}'));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  let renderer;
  const textOf = (node) => node.children.map((child) => (
    typeof child === 'string' ? child : (child?.children ? textOf(child) : '')
  )).join('');
  const byClass = (className) => renderer.root.findAll((node) => (
    String(node.props?.className || '').split(/\s+/).includes(className)
  ));
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const aiTab = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-tab') && textOf(node).includes('AI 会话')
    ));
    assert.ok(aiTab);
    await TestRenderer.act(async () => {
      aiTab.props.onClick();
    });

    // 面板根与内容区：根收口，内容区滚动；AI 页由两栏各自滚动。
    const styleText = renderer.root.findAllByType('style').map((node) => node.children.join('')).join('\n');
    assert.match(styleText, /\.sip-phone\s*\{[^}]*height:\s*100%[^}]*overflow:\s*hidden/);
    assert.match(styleText, /\.sip-phone \.sip-phone-body\s*\{[^}]*overflow-y:\s*auto/);
    assert.match(styleText, /\.sip-phone \.sip-phone-ai-scroll\s*\{[^}]*overflow-y:\s*auto/);
    assert.match(styleText, /\.sip-phone \.sip-phone-ai-thread-list\s*\{[^}]*overflow-y:\s*auto/);
    assert.match(styleText, /\.sip-phone \.sip-phone-ai-turns\s*\{[^}]*overflow-y:\s*auto/);
    assert.match(styleText, /\.sip-phone \.sip-phone-ai-field\s*\{[^}]*overflow-wrap:\s*anywhere/);
    assert.match(styleText, /\.sip-phone \.sip-phone-body-ai\s*\{[^}]*overflow-y:\s*auto/);
    assert.ok(byClass('sip-phone-body-ai').length > 0);
    assert.ok(byClass('sip-phone-ai-layout').length > 0);
    assert.ok(byClass('sip-phone-ai-list-pane').length > 0);
    assert.ok(byClass('sip-phone-ai-detail').length > 0);

    // 未手动选择时默认展示最近会话，避免有会话却显示空详情。
    const threadButtons = byClass('sip-phone-thread');
    assert.equal(threadButtons.length, 2);
    assert.ok(String(threadButtons[0].props.className).includes('active'));
    const detail = byClass('sip-phone-ai-detail')[0];
    assert.match(textOf(detail), /店长/);
    assert.match(textOf(detail), /测试公司/);
    const scroll = byClass('sip-phone-ai-scroll')[0];
    assert.equal(scroll.props['data-ai-thread'], '1001');
    // 超长概要、备注与通话卡片完整渲染，由滚动区承载而不是被截断；
    // 记忆不再内联在滚动区里占位。
    assert.ok(textOf(scroll).includes(longText));
    assert.ok(byClass('sip-phone-ai-call').length > 0);
    assert.equal(scroll.findAll((node) => String(node.props?.className || '').includes('sip-phone-ai-memory')).length, 0);
    assert.equal(byClass('sip-phone-ai-memory-dialog').length, 0);

    // 详情头部有「客户记忆」入口（带手动记忆条数），点击打开独立弹窗。
    const memoryButton = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-ai-memory-open')
    ));
    assert.ok(memoryButton);
    assert.match(textOf(memoryButton), /客户记忆/);
    assert.match(textOf(memoryButton), /1/);
    await TestRenderer.act(async () => {
      memoryButton.props.onClick();
    });
    const dialog = byClass('sip-phone-ai-memory-dialog')[0];
    assert.ok(dialog);
    assert.equal(dialog.props.role, 'dialog');
    assert.equal(dialog.props['aria-modal'], 'true');
    assert.match(textOf(dialog), /客户记忆 · 店长/);
    // 超长手动记忆超过 800 字预算：标为未生效并给出提示，不再挤压对话列表。
    const memoryItem = byClass('sip-phone-ai-memory-item')[0];
    assert.ok(memoryItem);
    assert.match(String(memoryItem.props.className), /is-inactive/);
    assert.ok(textOf(memoryItem).includes(longText));
    assert.match(textOf(memoryItem), /超出预算/);
    assert.match(textOf(dialog), /已生效 0\/1 条 · 0\/800 字/);
    assert.match(textOf(dialog), /自动参考/);
    assert.equal(scroll.findAllByProps({ className: 'sip-phone-ai-memory-dialog' }).length, 0);

    // 新增记忆：默认选中的最近会话也要把正确的 threadKey 发给 Host。
    const composer = dialog.findAllByType('textarea').find((node) => (
      node.props.placeholder === '补充这个客户的信息、偏好或背景…'
    ));
    assert.ok(composer);
    const addButton = () => dialog.findAllByType('button').find((node) => textOf(node) === '添加记忆');
    assert.equal(addButton().props.disabled, true);
    await TestRenderer.act(async () => {
      composer.props.onChange({ target: { value: '称呼王总，偏好周末联系' } });
    });
    assert.equal(addButton().props.disabled, false);
    await TestRenderer.act(async () => {
      addButton().props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(actions.find((body) => body.action === 'ai-memory-add'), {
      action: 'ai-memory-add',
      threadKey: '1001',
      text: '称呼王总，偏好周末联系',
    });
    assert.equal(dialog.findAllByType('textarea').find((node) => (
      node.props.placeholder === '补充这个客户的信息、偏好或背景…'
    )).props.value, '');

    // 编辑记忆：行内编辑并有字数计数，保存带 memoryId。
    const editButton = dialog.findAllByType('button').find((node) => textOf(node) === '编辑');
    assert.ok(editButton);
    await TestRenderer.act(async () => {
      editButton.props.onClick();
    });
    const editArea = dialog.findAllByType('textarea').find((node) => node.props.value === longText);
    assert.ok(editArea);
    await TestRenderer.act(async () => {
      editArea.props.onChange({ target: { value: '称呼王老师' } });
    });
    const saveButton = dialog.findAllByType('button').find((node) => textOf(node) === '保存');
    assert.ok(saveButton);
    await TestRenderer.act(async () => {
      saveButton.props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(actions.find((body) => body.action === 'ai-memory-update'), {
      action: 'ai-memory-update',
      threadKey: '1001',
      memoryId: 'm1',
      text: '称呼王老师',
    });

    // 删除记忆：先点「删除」出现二次确认，再点「确认删除」才提交。
    const deleteButton = () => dialog.findAllByType('button').find((node) => textOf(node) === '删除');
    await TestRenderer.act(async () => {
      deleteButton().props.onClick();
    });
    assert.equal(actions.some((body) => body.action === 'ai-memory-delete'), false);
    const confirmButton = dialog.findAllByType('button').find((node) => textOf(node) === '确认删除');
    assert.ok(confirmButton);
    await TestRenderer.act(async () => {
      confirmButton.props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(actions.find((body) => body.action === 'ai-memory-delete'), {
      action: 'ai-memory-delete',
      threadKey: '1001',
      memoryId: 'm1',
    });

    // 关闭弹窗后回到会话详情，仍可展开对话记录。
    const closeButton = dialog.findAllByType('button').find((node) => node.props['aria-label'] === '关闭');
    assert.ok(closeButton);
    await TestRenderer.act(async () => {
      closeButton.props.onClick();
    });
    assert.equal(byClass('sip-phone-ai-memory-dialog').length, 0);

    // 展开对话记录：每条发言独立成气泡，长文本完整保留。
    const transcriptButton = renderer.root.findAllByType('button').find((node) => (
      textOf(node).includes('对话记录')
    ));
    assert.ok(transcriptButton);
    await TestRenderer.act(async () => {
      transcriptButton.props.onClick();
    });
    const turns = byClass('sip-phone-ai-turns')[0];
    assert.ok(turns);
    assert.equal(byClass('sip-phone-ai-turn').length, 3);
    assert.ok(textOf(turns).includes(longText));
    assert.match(textOf(turns), /对方/);
    assert.match(textOf(turns), /AI/);

    // 切换会话后详情滚动区重建（回到顶部），并展示新会话内容。
    await TestRenderer.act(async () => {
      threadButtons[1].props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const nextScroll = byClass('sip-phone-ai-scroll')[0];
    assert.equal(nextScroll.props['data-ai-thread'], '1002');
    assert.match(textOf(byClass('sip-phone-ai-detail')[0]), /值班/);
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

// 客户记忆工作台：容量可感知、AI 整理先预览可编辑、应用后生效并可撤销，超预算新增会自动触发整理。
test('AI memory dialog previews and applies an editable AI consolidation, supports undo, and auto-organizes on overflow', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  const previewText = '【称呼与身份】王总\n【沟通偏好】周末联系';
  const previewNotes = ['合并重复的称呼与公司信息', '删去重复表述'];
  const initialThread = {
    key: '1001',
    displayName: '店长',
    kind: 'customer',
    unread: false,
    lastCallAt: '2026-12-23T10:00:00.000Z',
    profile: { organization: '某公司' },
    memoryUndoAvailable: false,
    memories: [
      { id: 'm1', source: 'manual', text: '旧'.repeat(500), createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
      { id: 'm2', source: 'manual', text: '中'.repeat(600), createdAt: '2026-12-02T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z' },
      { id: 'm3', source: 'manual', text: '新'.repeat(400), createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T00:00:00.000Z' },
    ],
    memoryUsage: {
      manualCount: 3,
      manualChars: 1500,
      manualBudgetChars: 1200,
      injectedManualIds: ['m2', 'm3'],
      injectedManualCount: 2,
      injectedManualChars: 1000,
      summaryLimit: 3,
      summaryBudgetChars: 800,
      summaryChars: 18,
      summaries: [{ callId: 'c1', time: '2026-12-22 10:00', request: '确认报价单', details: ['周日下午方便'] }],
    },
    calls: [],
  };
  const snapshot = {
    ok: true,
    live: [],
    incoming: [],
    contacts: [],
    messages: [],
    calls: [],
    missed: [],
    aiModeEnabled: true,
    aiThreads: [initialThread],
    aiUnread: 0,
    features: { inbound: true, sms: true, aiMode: true },
  };
  const actions = [];
  const jsonResponse = (value) => new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href.includes('/action')) {
      const body = JSON.parse(init?.body || '{}');
      actions.push(body);
      if (body.action === 'ai-memory-organize') {
        return jsonResponse({
          ok: true,
          preview: {
            text: previewText,
            notes: previewNotes,
            chars: Array.from(previewText).length,
            maxChars: 800,
            signature: 'sig-1',
            sourceCount: 3,
            sourceChars: 1500,
            summaryCount: 1,
          },
        });
      }
      if (body.action === 'ai-memory-organize-apply') {
        const chars = Array.from(previewText).length;
        snapshot.aiThreads[0] = {
          ...initialThread,
          memoryUndoAvailable: true,
          memories: [{
            id: 'ai1',
            source: 'ai',
            text: body.text,
            createdAt: '2026-12-23T12:00:00.000Z',
            updatedAt: '2026-12-23T12:00:00.000Z',
            organizedFrom: { count: 3, chars: 1500 },
          }],
          memoryUsage: {
            ...initialThread.memoryUsage,
            manualCount: 1,
            manualChars: chars,
            injectedManualIds: ['ai1'],
            injectedManualCount: 1,
            injectedManualChars: chars,
          },
        };
        return jsonResponse({ ok: true, memoryId: 'ai1' });
      }
      if (body.action === 'ai-memory-organize-undo') {
        snapshot.aiThreads[0] = initialThread;
        return jsonResponse({ ok: true });
      }
      if (body.action === 'ai-memory-add') {
        return jsonResponse({ ok: true, overBudget: true });
      }
      return jsonResponse({ ok: true });
    }
    return jsonResponse(snapshot);
  };
  let renderer;
  const textOf = (node) => node.children.map((child) => (
    typeof child === 'string' ? child : (child?.children ? textOf(child) : '')
  )).join('');
  const byClass = (className) => renderer.root.findAll((node) => (
    String(node.props?.className || '').split(/\s+/).includes(className)
  ));
  const flush = async (ms = 20) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  };
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await flush(0);
    });
    const aiTab = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-tab') && textOf(node).includes('AI 会话')
    ));
    await TestRenderer.act(async () => {
      aiTab.props.onClick();
    });
    const memoryOpen = byClass('sip-phone-ai-memory-open')[0];
    await TestRenderer.act(async () => {
      memoryOpen.props.onClick();
    });
    const dialog = () => byClass('sip-phone-ai-memory-dialog')[0];
    assert.ok(dialog());
    // 容量卡一眼说明已生效/未带入字数，并给出 AI 整理入口。
    assert.match(textOf(dialog()), /已生效 2\/3 条 · 1000\/1200 字/);
    assert.match(textOf(dialog()), /还有 500 字未带入/);
    assert.match(textOf(dialog()), /有 1 条暂未带入 AI/);
    const meter = byClass('sip-phone-ai-memory-meter')[0];
    assert.equal(meter.props['aria-valuenow'], 1000);
    assert.equal(meter.props['aria-valuemax'], 1200);
    const aiButton = () => byClass('sip-phone-ai-memory-ai-btn')[0];
    assert.match(textOf(aiButton()), /AI 整理/);
    assert.equal(aiButton().props.disabled, false);
    await TestRenderer.act(async () => {
      aiButton().props.onClick();
      await flush();
    });
    assert.ok(actions.some((body) => body.action === 'ai-memory-organize' && body.threadKey === '1001'));
    // 预览先展示压缩前后与 AI 整理说明，且不提前改动记忆。
    assert.match(textOf(dialog()), /AI 整理好了/);
    assert.match(textOf(dialog()), /3 条 · 1500 字/);
    assert.match(textOf(dialog()), new RegExp(`1 份 · ${Array.from(previewText).length} 字`));
    assert.ok(textOf(dialog()).includes('合并重复的称呼与公司信息'));
    const previewArea = () => byClass('sip-phone-ai-memory-preview-input')[0];
    assert.equal(previewArea().props.value, previewText);
    assert.equal(dialog().findAllByType('textarea').some((node) => node.props.placeholder === '补充这个客户的信息、偏好或背景…'), false);
    // 可以直接改 AI 草稿，应用时带上编辑后的正文、预览签名与整理说明。
    const editedText = `${previewText}\n【注意事项】先预约`;
    await TestRenderer.act(async () => {
      previewArea().props.onChange({ target: { value: editedText } });
    });
    assert.equal(previewArea().props.value, editedText);
    const applyButton = () => dialog().findAllByType('button').find((node) => textOf(node) === '应用整理');
    assert.equal(applyButton().props.disabled, false);
    await TestRenderer.act(async () => {
      applyButton().props.onClick();
      await flush();
    });
    const applyBody = actions.find((body) => body.action === 'ai-memory-organize-apply');
    assert.deepEqual(applyBody, {
      action: 'ai-memory-organize-apply',
      threadKey: '1001',
      text: editedText,
      signature: 'sig-1',
      notes: previewNotes,
    });
    // 应用后展示 AI 档案、压缩元信息与撤销入口。
    assert.equal(dialog().findAll((node) => String(node.props?.className || '').includes('sip-phone-ai-memory-preview')).length, 0);
    const aiItem = byClass('sip-phone-ai-memory-item')[0];
    assert.match(String(aiItem.props.className), /is-ai/);
    assert.ok(textOf(aiItem).includes(editedText));
    assert.match(textOf(aiItem), /AI 整理/);
    assert.match(textOf(aiItem), /3 条合并为 1 份 · 1500 → \d+ 字/);
    const undoButton = () => dialog().findAllByType('button').find((node) => textOf(node) === '撤销整理');
    assert.ok(undoButton());
    await TestRenderer.act(async () => {
      undoButton().props.onClick();
      await flush();
    });
    assert.ok(actions.some((body) => body.action === 'ai-memory-organize-undo' && body.threadKey === '1001'));
    assert.equal(byClass('sip-phone-ai-memory-item').some((node) => String(node.props.className).includes('is-ai')), false);
    assert.ok(textOf(dialog()).includes('旧'.repeat(500)));
    // 新增导致超预算时会自动发起 AI 整理，并标明是自动触发；取消预览仍保留原记忆。
    const composer = dialog().findAllByType('textarea').find((node) => (
      node.props.placeholder === '补充这个客户的信息、偏好或背景…'
    ));
    await TestRenderer.act(async () => {
      composer.props.onChange({ target: { value: '新增备注：对账走邮箱' } });
    });
    const addButton = () => dialog().findAllByType('button').find((node) => textOf(node) === '添加记忆');
    await TestRenderer.act(async () => {
      addButton().props.onClick();
      await flush(30);
    });
    assert.ok(actions.some((body) => body.action === 'ai-memory-add' && body.text === '新增备注：对账走邮箱'));
    assert.equal(actions.filter((body) => body.action === 'ai-memory-organize').length, 2);
    assert.match(textOf(dialog()), /添加后记忆超出预算，AI 已自动帮你整理/);
    const cancelButton = dialog().findAllByType('button').find((node) => textOf(node) === '保留原样');
    await TestRenderer.act(async () => {
      cancelButton.props.onClick();
    });
    assert.match(textOf(dialog()), /记忆内容/);
    assert.equal(dialog().findAllByType('textarea').some((node) => node.props.className.includes('preview-input')), false);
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

// 失败任务卡片必须可以直接点击展开原因与上下文，而不是只显示一句不可操作的提示。
test('failed AI task cards reveal failure stage, reason, context and session id on click', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  const failure = {
    stage: 'owner-task',
    message: '机主任务处理超时（已等待 90 秒，上限 90 秒）。',
    at: '2026-12-24T14:56:00.000Z',
    elapsedMs: 90000,
    timeoutMs: 90000,
    context: ['已调用工具：pwsh、Get-ChildItem', '最近进展：正在计算 11 月总额'],
  };
  const snapshot = {
    ok: true,
    live: [],
    incoming: [],
    contacts: [],
    messages: [],
    calls: [],
    missed: [],
    aiModeEnabled: true,
    aiThreads: [{
      key: 'owner:1001',
      displayName: '机主',
      kind: 'owner',
      unread: true,
      lastCallAt: '2026-12-24T14:54:03.071Z',
      profile: { name: '机主', organization: '' },
      memories: [],
      calls: [{
        id: 'owner-call-1',
        mode: 'owner',
        peer: '1001',
        startedAt: '2026-12-24T14:54:03.071Z',
        endedAt: '2026-12-24T14:57:01.985Z',
        durationMs: 178914,
        status: 'failed',
        unread: true,
        summaryError: '机主任务异常：机主任务处理失败：机主任务处理超时（已等待 90 秒，上限 90 秒）。',
        failure,
        dshSessionId: 'd9551c1a-fadf-4ee2-92da-8bd094411afb',
        summary: { need: false, request: '看一下整个 11 月的进出口总额是多少' },
        turns: [
          { role: 'caller', text: '看一下整个 11 月的进出口总额是多少' },
          { role: 'system', text: '机主任务失败，需要人工查看' },
        ],
        note: '',
      }],
    }],
    aiUnread: 1,
    features: { inbound: true, sms: true, aiMode: true },
  };
  globalThis.fetch = async () => new Response(JSON.stringify(snapshot), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  let renderer;
  const textOf = (node) => node.children.map((child) => (
    typeof child === 'string' ? child : (child?.children ? textOf(child) : '')
  )).join('');
  const byClass = (className) => renderer.root.findAll((node) => (
    String(node.props?.className || '').split(/\s+/).includes(className)
  ));
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const aiTab = renderer.root.findAllByType('button').find((node) => (
      String(node.props.className || '').includes('sip-phone-tab') && textOf(node).includes('AI 会话')
    ));
    assert.ok(aiTab);
    await TestRenderer.act(async () => {
      aiTab.props.onClick();
    });
    assert.match(textOf(byClass('sip-phone-ai-call')[0]), /查看失败详情/);
    assert.equal(byClass('sip-phone-ai-failure').length, 0, '失败详情默认收起');
    const toggle = byClass('sip-phone-ai-failure-toggle')[0];
    assert.ok(toggle);
    assert.equal(toggle.type, 'button');
    assert.equal(toggle.props['aria-expanded'], false);
    await TestRenderer.act(async () => {
      toggle.props.onClick();
    });
    const details = byClass('sip-phone-ai-failure')[0];
    assert.ok(details, '点击后应展开失败详情');
    assert.equal(details.props.role, 'region');
    const detailsText = textOf(details);
    assert.match(detailsText, /失败阶段：机主任务执行/);
    assert.match(detailsText, /失败原因：机主任务处理超时（已等待 90 秒，上限 90 秒）/);
    assert.match(detailsText, /已耗时：/);
    assert.match(detailsText, /执行上下文：/);
    assert.match(detailsText, /已调用工具：pwsh、Get-ChildItem/);
    assert.match(detailsText, /最近进展：正在计算 11 月总额/);
    assert.match(detailsText, /请求内容：看一下整个 11 月的进出口总额是多少/);
    assert.match(detailsText, /DSH 会话：d9551c1a-fadf-4ee2-92da-8bd094411afb/);
    assert.equal(byClass('sip-phone-ai-failure-toggle')[0].props['aria-expanded'], true);
    assert.match(textOf(byClass('sip-phone-ai-failure-toggle')[0]), /收起/);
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

// 大数据量分页：首屏只渲染有限条数据；联系人搜索走 Host 分页，通话记录与 AI 会话/
// 当前会话通话可继续加载；未加载的联系人通过 contactHints 仍能显示姓名，横向长文本不撑破布局。
test('thousands of contacts, calls, and AI chats load in bounded pages with search and load-more', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  const contacts = Array.from({ length: 5000 }, (_, index) => ({
    id: `contact-${index}`,
    alias: '',
    number: `n${index}`,
    name: `客户${index}`,
    organization: index % 2 === 0 ? '测试公司' : '另一家公司',
    note: index % 500 === 0 ? '重点客户备注' : '',
    source: 'book',
  }));
  const compact = (contact) => ({
    id: contact.id,
    alias: contact.alias,
    number: contact.number,
    name: contact.name,
    organization: contact.organization,
    source: contact.source,
  });
  const hintsFor = (identifiers) => {
    const keys = new Set(identifiers.filter(Boolean));
    return contacts.filter((contact) => (
      keys.has(contact.number) || keys.has(contact.name) || keys.has(contact.alias) || keys.has(contact.id)
    )).map(compact);
  };
  const allCalls = Array.from({ length: 120 }, (_, index) => ({
    event: 'call',
    callId: `call-${index}`,
    kind: 'notify',
    outcome: 'completed',
    ok: true,
    recipient: index === 0 ? 'n4999' : `n${index}`,
    durationMs: 1000 + index,
    endedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 130 - index)).toISOString(),
  }));
  const allThreads = Array.from({ length: 75 }, (_, index) => {
    const key = index === 0 ? 'n4999' : `n${index}`;
    const lastCallAt = new Date(Date.UTC(2026, 1, 1) - index * 60000).toISOString();
    return {
      key,
      peer: key,
      displayName: index === 0 ? '旧显示名' : `AI会话${index}`,
      kind: 'customer',
      profile: { name: '', organization: index === 0 ? '测试公司' : '' },
      createdAt: lastCallAt,
      lastCallAt,
      unread: false,
      callCount: 30,
      unreadCalls: 0,
      latestCall: {
        id: `ai-${key}-0`,
        peer: key,
        mode: 'customer',
        status: 'need',
        startedAt: lastCallAt,
        summary: { request: `AI 请求 ${index}` },
      },
    };
  });
  const detailFor = (key, callOffset = 0, callLimit = 10) => {
    const thread = allThreads.find((item) => item.key === key);
    if (!thread) {
      return null;
    }
    const start = Date.parse(thread.lastCallAt);
    const calls = Array.from({ length: 30 }, (_, index) => ({
      id: `ai-${key}-${index}`,
      mode: 'customer',
      peer: key,
      direction: 'inbound',
      startedAt: new Date(start - index * 60000).toISOString(),
      durationMs: 60000,
      status: 'need',
      unread: false,
      summary: { request: `AI 请求 ${key}-${index}`, details: [] },
      turns: [{ role: 'caller', text: '请帮忙确认发票抬头并尽快回电。' }],
      summaryError: '',
      note: '',
      failure: null,
    }));
    return {
      thread: {
        key,
        peer: key,
        displayName: thread.displayName,
        kind: 'customer',
        profile: { name: '', organization: '测试公司' },
        createdAt: thread.lastCallAt,
        lastCallAt: thread.lastCallAt,
        unread: false,
        memories: [],
        memoryUndoAvailable: false,
        memoryUsage: {
          manualCount: 0,
          manualChars: 0,
          manualBudgetChars: 1200,
          injectedManualIds: [],
          injectedManualCount: 0,
          injectedManualChars: 0,
          summaryLimit: 3,
          summaryBudgetChars: 800,
          summaryChars: 0,
          summaries: [],
        },
      },
      calls: calls.slice(callOffset, callOffset + callLimit),
      callsPage: {
        offset: callOffset,
        limit: callLimit,
        total: 30,
        hasMore: callOffset + callLimit < 30,
      },
    };
  };
  const pageMessage = {
    id: 'sms-4999',
    direction: 'in',
    peer: 'n4999',
    text: '来自未加载联系人的短信',
    timestamp: '2026-02-01T00:00:00.000Z',
  };
  const requests = [];
  const actions = [];
  const stateFor = (params) => {
    const section = params.get('section') || 'overview';
    const base = {
      ok: true,
      live: [],
      incoming: [],
      missed: [],
      features: { inbound: true, sms: true },
      registration: null,
      aiModeEnabled: false,
      aiAnswerScope: 'all',
      defaultRecipient: '',
      aiUnread: 0,
      section,
      revision: 'rev-pages',
    };
    if (section === 'shell') {
      return {
        ...base,
        messages: [],
        contactHints: hintsFor(['n4999']),
      };
    }
    if (section === 'contacts') {
      const offset = Number(params.get('contactsOffset')) || 0;
      const limit = Number(params.get('contactsLimit')) || 50;
      const query = String(params.get('contactsQuery') || '').trim();
      const keyword = query.toLowerCase();
      const filtered = keyword ? contacts.filter((contact) => [
        contact.name, contact.alias, contact.number, contact.organization, contact.note,
      ].filter(Boolean).some((value) => String(value).toLowerCase().includes(keyword))) : contacts;
      const rows = filtered.slice(offset, offset + limit);
      return {
        ...base,
        contacts: rows,
        contactsPage: {
          offset,
          limit,
          total: filtered.length,
          hasMore: offset + rows.length < filtered.length,
          query,
        },
        contactHints: [],
      };
    }
    if (section === 'calls') {
      const offset = Number(params.get('callsOffset')) || 0;
      const limit = Number(params.get('callsLimit')) || 30;
      const rows = allCalls.slice(offset, offset + limit);
      return {
        ...base,
        calls: rows,
        callsPage: { offset, limit, hasMore: offset + rows.length < allCalls.length },
        contactHints: hintsFor(rows.map((record) => record.recipient)),
      };
    }
    if (section === 'aiThreads') {
      const offset = Number(params.get('threadOffset')) || 0;
      const limit = Number(params.get('threadLimit')) || 30;
      const rows = allThreads.slice(offset, offset + limit);
      return {
        ...base,
        aiThreads: rows,
        aiThreadsPage: { offset, limit, total: allThreads.length, hasMore: offset + rows.length < allThreads.length },
        contactHints: hintsFor(rows.map((thread) => thread.key)),
      };
    }
    if (section === 'aiThread') {
      const key = params.get('threadKey') || '';
      const offset = Number(params.get('callOffset')) || 0;
      const limit = Number(params.get('callLimit')) || 10;
      return {
        ...base,
        aiThreadDetail: detailFor(key, offset, limit),
        contactHints: hintsFor([key]),
      };
    }
    if (section === 'messages') {
      return { ...base, messages: [pageMessage], contactHints: hintsFor(['n4999']) };
    }
    const threadKey = params.get('threadKey') || 'n4999';
    return {
      ...base,
      contacts: contacts.slice(0, 50),
      contactsPage: { offset: 0, limit: 50, total: contacts.length, hasMore: true, query: '' },
      calls: allCalls.slice(0, 30),
      callsPage: { offset: 0, limit: 30, hasMore: true },
      messages: [pageMessage],
      aiThreads: allThreads.slice(0, 30),
      aiThreadsPage: { offset: 0, limit: 30, total: allThreads.length, hasMore: true },
      aiThreadDetail: detailFor(threadKey, 0, 10),
      contactHints: hintsFor([
        'n4999',
        ...allCalls.slice(0, 30).map((record) => record.recipient),
        ...allThreads.slice(0, 30).map((thread) => thread.key),
      ]),
    };
  };
  globalThis.fetch = async (url, init) => {
    const parsed = new URL(String(url));
    if (parsed.pathname.endsWith('/action')) {
      actions.push(JSON.parse(init?.body || '{}'));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    requests.push(parsed);
    return new Response(JSON.stringify(stateFor(parsed.searchParams)), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  let renderer;
  const textOf = (node) => node.children.map((child) => (
    typeof child === 'string' ? child : (child?.children ? textOf(child) : '')
  )).join('');
  const byClass = (className) => renderer.root.findAll((node) => (
    String(node.props?.className || '').split(/\s+/).includes(className)
  ));
  const buttonWithText = (label) => renderer.root.findAllByType('button').find((node) => (
    textOf(node).includes(label)
  ));
  const click = async (node, delay = 0) => {
    await TestRenderer.act(async () => {
      node.props.onClick();
      await new Promise((resolve) => setTimeout(resolve, delay));
    });
  };
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(requests[0].href, 'http://127.0.0.1:1679/api/sip-notify/state');

    // 拨号页联系人快捷按钮有上限，不会一次渲染 5000 个按钮。
    const dialChips = byClass('sip-phone-chip');
    assert.equal(dialChips.length, 25);
    assert.ok(dialChips.some((chip) => textOf(chip).includes('查看全部联系人（5000）')));
    const styleText = renderer.root.findAllByType('style').map((node) => node.children.join('')).join('\n');
    assert.match(styleText, /\.sip-phone \.sip-phone-list-foot\s*\{[^}]*display:\s*flex/);
    assert.match(styleText, /\.sip-phone \.sip-phone-call-head strong\s*\{[^}]*overflow-wrap:\s*anywhere/);
    assert.match(styleText, /\.sip-phone \.sip-phone-contact-card\s*\{[^}]*max-width:\s*100%/);

    await click(buttonWithText('联系人'));
    assert.equal(byClass('sip-phone-contact-card').length, 50);
    assert.match(textOf(byClass('sip-phone-contact-list-head')[0]), /联系人 · 5000/);
    await click(buttonWithText('加载更多联系人'));
    assert.equal(byClass('sip-phone-contact-card').length, 100);
    const contactsMore = requests.findLast((url) => url.searchParams.get('section') === 'contacts' && url.searchParams.get('contactsOffset') === '50');
    assert.ok(contactsMore, '加载更多联系人必须带 offset 请求 Host');

    const searchInput = renderer.root.findAllByType('input').find((node) => (
      node.props['aria-label'] === '搜索姓名、号码、公司或备注'
    ));
    assert.ok(searchInput);
    await TestRenderer.act(async () => {
      searchInput.props.onChange({ target: { value: '客户4999' } });
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 260));
    });
    assert.equal(byClass('sip-phone-contact-card').length, 1);
    assert.match(textOf(byClass('sip-phone-contact-card')[0]), /客户4999/);
    const searchRequest = requests.find((url) => (
      url.searchParams.get('section') === 'contacts'
      && url.searchParams.get('contactsQuery') === '客户4999'
    ));
    assert.ok(searchRequest, '搜索必须走 Host 分页接口');

    await click(buttonWithText('通话记录'));
    assert.equal(byClass('sip-phone-call-row').length, 30);
    assert.match(textOf(byClass('sip-phone-call-row')[0]), /客户4999/);
    await click(buttonWithText('加载更多通话记录'));
    assert.equal(byClass('sip-phone-call-row').length, 60);
    assert.ok(requests.some((url) => (
      url.searchParams.get('section') === 'calls'
      && url.searchParams.get('callsOffset') === '30'
    )));

    await click(buttonWithText('AI 会话'));
    assert.equal(byClass('sip-phone-thread').length, 30);
    assert.match(textOf(byClass('sip-phone-thread')[0]), /客户4999/);
    assert.equal(byClass('sip-phone-ai-call').length, 10);
    assert.equal(textOf(byClass('sip-phone-ai-count')[0]), '75');
    await click(buttonWithText('加载更多 AI 会话'));
    assert.equal(byClass('sip-phone-thread').length, 60);
    assert.ok(requests.some((url) => (
      url.searchParams.get('section') === 'aiThreads'
      && url.searchParams.get('threadOffset') === '30'
    )));

    // 切换会话时按 key 拉取详情；加载更多 AI 通话只追加当前会话的下一页。
    const threadButtons = byClass('sip-phone-thread');
    await click(threadButtons[1], 20);
    assert.ok(requests.some((url) => (
      url.searchParams.get('section') === 'aiThread'
      && url.searchParams.get('threadKey') === 'n1'
    )));
    assert.equal(byClass('sip-phone-ai-scroll')[0].props['data-ai-thread'], 'n1');
    assert.equal(byClass('sip-phone-ai-call').length, 10);
    await click(buttonWithText('加载更多 AI 通话'));
    assert.equal(byClass('sip-phone-ai-call').length, 20);
    assert.ok(requests.some((url) => (
      url.searchParams.get('section') === 'aiThread'
      && url.searchParams.get('threadKey') === 'n1'
      && url.searchParams.get('callOffset') === '10'
    )));
    assert.equal(actions.length, 0, '查看未读数为零的会话不应触发额外写操作');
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

// 轻量轮询与分页去重：每秒只请求 section=shell 并合并新增短信，不能清空已加载列表；
// 翻页期间若因新记录导致 offset 漂移、上一页末条重复出现，客户端必须去重不重复展示。
test('the phone panel polls a lightweight shell and deduplicates overlapping pages', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  const baseContact = {
    id: 'c1', alias: '', number: 'n1', name: '已加载客户', organization: '', note: '', source: 'book',
  };
  const hiddenContact = {
    id: 'c2', alias: '', number: 'n2', name: '未加载客户', organization: '远程公司', note: '秘密备注', source: 'book',
  };
  const hiddenHint = {
    id: 'c2', alias: '', number: 'n2', name: '未加载客户', organization: '远程公司', source: 'book',
  };
  const baseCalls = [
    {
      event: 'call', callId: 'call-a', kind: 'notify', outcome: 'completed', ok: true,
      recipient: 'n1', durationMs: 1000, endedAt: '2026-12-23T00:00:03.000Z',
    },
    {
      event: 'call', callId: 'call-b', kind: 'notify', outcome: 'completed', ok: true,
      recipient: 'n2', durationMs: 1200, endedAt: '2026-12-23T00:00:02.000Z',
    },
  ];
  const extraCall = {
    event: 'call', callId: 'call-c', kind: 'notify', outcome: 'failed', ok: false,
    recipient: 'n1', durationMs: 1300, error: '边界测试失败', endedAt: '2026-12-23T00:00:01.000Z',
  };
  const initialMessage = {
    id: 'm-old', direction: 'in', peer: 'n1', text: '历史短信', timestamp: '2026-12-23T00:00:00.000Z',
  };
  const freshMessage = {
    id: 'm-new', direction: 'in', peer: 'n2', text: '轮询新增短信', timestamp: '2026-12-23T00:00:05.000Z',
  };
  const requests = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url));
    requests.push(parsed);
    const section = parsed.searchParams.get('section') || 'overview';
    const base = {
      ok: true,
      live: [],
      incoming: [],
      missed: [],
      features: { inbound: true, sms: true },
      registration: null,
      aiModeEnabled: false,
      aiAnswerScope: 'all',
      aiUnread: 0,
      defaultRecipient: '',
      section,
      revision: 'rev-1',
    };
    if (section === 'shell') {
      return new Response(JSON.stringify({
        ...base,
        messages: [freshMessage],
        contactHints: [hiddenHint],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (section === 'calls') {
      const offset = Number(parsed.searchParams.get('callsOffset')) || 0;
      // 模拟新通话写入导致 offset 漂移：第二页开头重复上一页最后一条，再追加新记录。
      return new Response(JSON.stringify({
        ...base,
        calls: offset === 0 ? baseCalls : [baseCalls[1], extraCall],
        callsPage: { offset, limit: 30, hasMore: false },
        contactHints: [hiddenHint],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      ...base,
      section: 'overview',
      contacts: [baseContact],
      contactsPage: { offset: 0, limit: 50, total: 2, hasMore: true, query: '' },
      calls: baseCalls,
      callsPage: { offset: 0, limit: 30, hasMore: true },
      messages: [initialMessage],
      aiThreads: [],
      aiThreadsPage: { offset: 0, limit: 30, total: 0, hasMore: false },
      aiThreadDetail: null,
      contactHints: [hiddenHint],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  let renderer;
  const textOf = (node) => node.children.map((child) => (
    typeof child === 'string' ? child : (child?.children ? textOf(child) : '')
  )).join('');
  const byClass = (className) => renderer.root.findAll((node) => (
    String(node.props?.className || '').split(/\s+/).includes(className)
  ));
  const buttonWithText = (label) => renderer.root.findAllByType('button').find((node) => (
    textOf(node).includes(label)
  ));
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(requests[0].href, 'http://127.0.0.1:1679/api/sip-notify/state');
    assert.equal(byClass('sip-phone-chip').some((chip) => textOf(chip).includes('已加载客户')), true);

    // 等待一秒轮询：只走 shell，不回传列表字段也必须保留已加载联系人/通话。
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100));
    });
    const shellRequests = requests.filter((url) => url.searchParams.get('section') === 'shell');
    assert.ok(shellRequests.length >= 1, '轮询必须使用轻量 shell 分段');
    assert.equal(byClass('sip-phone-chip').some((chip) => textOf(chip).includes('已加载客户')), true);

    // 新短信合并进短信会话，并且未加载联系人 n2 仍能解析成姓名。
    await TestRenderer.act(async () => {
      buttonWithText('短信').props.onClick();
    });
    assert.equal(byClass('sip-phone-thread').length, 2);
    assert.ok(byClass('sip-phone-thread').some((thread) => textOf(thread).includes('未加载客户')));
    assert.ok(byClass('sip-phone-thread').some((thread) => textOf(thread).includes('轮询新增短信')));

    await TestRenderer.act(async () => {
      buttonWithText('通话记录').props.onClick();
    });
    assert.equal(byClass('sip-phone-call-row').length, 2);
    assert.match(textOf(byClass('sip-phone-call-row')[1]), /未加载客户/);
    await TestRenderer.act(async () => {
      buttonWithText('加载更多通话记录').props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(byClass('sip-phone-call-row').length, 3, '重叠的 call-b 必须去重');
    assert.equal(byClass('sip-phone-call-row').some((row) => textOf(row).includes('边界测试失败')), true);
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

// 分域修订号：AI 会话变化时停留在拨号/联系人页不能额外拉取联系人；只有当前页签
// 对应的分域修订变化才刷新该页签第一页，切到 AI 页后则跟随 AI 分域。
test('the phone panel refreshes only the active tab when its section revision changes', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  const requests = [];
  let revisions = { contacts: 'c1', calls: 'k1', messages: 'm1', ai: 'a1' };
  const contact = {
    id: 'c1', alias: '', number: 'n1', name: '分域客户', organization: '', note: '', source: 'book',
  };
  const call = {
    event: 'call', callId: 'call-1', kind: 'notify', outcome: 'completed', ok: true,
    recipient: 'n1', durationMs: 1000, endedAt: '2026-12-23T00:00:03.000Z',
  };
  const jsonResponse = (payload) => new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url));
    requests.push(parsed);
    const section = parsed.searchParams.get('section') || 'overview';
    const base = {
      ok: true,
      live: [],
      incoming: [],
      missed: [],
      features: { inbound: true, sms: true },
      registration: null,
      aiModeEnabled: false,
      aiAnswerScope: 'all',
      aiUnread: 0,
      defaultRecipient: '',
      section,
      revision: Object.values(revisions).join('|'),
      revisions: { ...revisions },
    };
    if (section === 'shell') {
      return jsonResponse({ ...base, messages: [], contactHints: [] });
    }
    if (section === 'contacts') {
      return jsonResponse({
        ...base,
        contacts: [contact],
        contactsPage: { offset: 0, limit: 50, total: 1, hasMore: false, query: '' },
        contactHints: [],
      });
    }
    if (section === 'aiThreads') {
      return jsonResponse({
        ...base,
        aiThreads: [],
        aiThreadsPage: { offset: 0, limit: 30, total: 0, hasMore: false },
        contactHints: [],
      });
    }
    return jsonResponse({
      ...base,
      section: 'overview',
      contacts: [contact],
      contactsPage: { offset: 0, limit: 50, total: 1, hasMore: false, query: '' },
      calls: [call],
      callsPage: { offset: 0, limit: 30, hasMore: false },
      messages: [],
      aiThreads: [],
      aiThreadsPage: { offset: 0, limit: 30, total: 0, hasMore: false },
      aiThreadDetail: null,
      contactHints: [],
    });
  };
  let renderer;
  const waitFor = async (predicate, timeout = 3000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (predicate()) {
        return true;
      }
      await TestRenderer.act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
    }
    return predicate();
  };
  const sectionRequests = (section) => requests.filter((url) => (
    (url.searchParams.get('section') || 'overview') === section
  ));
  try {
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(panel.component, { t }));
    });
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(requests.length, 1, '首屏只请求一次 overview');
    assert.equal(requests[0].searchParams.get('section'), null);

    // 只变化 AI 分域：当前在拨号页（contacts），不应触发任何 section 列表请求。
    revisions = { ...revisions, ai: 'a2' };
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1150));
    });
    assert.ok(sectionRequests('shell').length >= 1);
    assert.equal(requests.length, 1 + sectionRequests('shell').length, '无关分域变化不应触发额外列表请求');

    // 联系人分域变化：当前页签立即刷新第一页，且只刷新一次。
    revisions = { ...revisions, contacts: 'c2' };
    assert.equal(await waitFor(() => sectionRequests('contacts').length >= 1), true);
    assert.equal(sectionRequests('contacts').length, 1);
    assert.equal(sectionRequests('calls').length, 0);
    assert.equal(sectionRequests('aiThreads').length, 0);

    // 切到 AI 会话页后，AI 分域变化才触发 aiThreads 首屏刷新。
    const buttonWithText = (label) => renderer.root.findAllByType('button').find((node) => {
      const textOf = (item) => item.children.map((child) => (
        typeof child === 'string' ? child : (child?.children ? textOf(child) : '')
      )).join('');
      return textOf(node).includes(label);
    });
    await TestRenderer.act(async () => {
      buttonWithText(t('phoneAiSessionTab')).props.onClick();
    });
    revisions = { ...revisions, ai: 'a3' };
    assert.equal(await waitFor(() => sectionRequests('aiThreads').length >= 1), true);
    assert.equal(sectionRequests('aiThreads').length, 1);
    assert.equal(sectionRequests('contacts').length, 1, '切到 AI 页后联系人分域未变，不应再次刷新联系人');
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

// 页面隐藏时面板不再每秒请求 shell（避免后台标签页长期空转），回到前台时
// 不等下一个 1 秒节拍立即补拉一次；卸载时必须移除 visibilitychange 监听。
test('the phone panel pauses shell polling while hidden and refreshes immediately when visible again', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const panel = registered.find((entry) => entry.slot === 'main');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  const listeners = {};
  globalThis.document = {
    baseURI: 'http://127.0.0.1:1679/',
    visibilityState: 'hidden',
    addEventListener(name, listener) {
      listeners[name] = listener;
    },
    removeEventListener(name, listener) {
      if (listeners[name] === listener) {
        delete listeners[name];
      }
    },
  };
  const requests = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url));
    requests.push(parsed);
    const section = parsed.searchParams.get('section') || 'overview';
    const base = {
      ok: true,
      live: [],
      incoming: [],
      missed: [],
      features: { inbound: true, sms: true },
      registration: null,
      aiModeEnabled: false,
      aiAnswerScope: 'all',
      aiUnread: 0,
      defaultRecipient: '',
      section,
      revision: 'hidden-rev',
    };
    return new Response(JSON.stringify({
      ...base,
      ...(section === 'overview' ? {
        contacts: [],
        contactsPage: { offset: 0, limit: 50, total: 0, hasMore: false, query: '' },
        calls: [],
        callsPage: { offset: 0, limit: 30, hasMore: false },
        messages: [],
        aiThreads: [],
        aiThreadsPage: { offset: 0, limit: 30, total: 0, hasMore: false },
        aiThreadDetail: null,
      } : {}),
      messages: [],
      contactHints: [],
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
    assert.equal(requests.length, 1, '首屏仍应完成一次总览加载');
    assert.equal(typeof listeners.visibilitychange, 'function');
    // 保持隐藏超过一个轮询周期：只允许存在首屏 overview 请求。
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1150));
    });
    assert.equal(requests.filter((url) => url.searchParams.get('section') === 'shell').length, 0);

    // 恢复可见：visibilitychange 监听应立即触发一次 shell 请求，不必再等 1 秒。
    globalThis.document.visibilityState = 'visible';
    await TestRenderer.act(async () => {
      listeners.visibilitychange();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(requests.filter((url) => url.searchParams.get('section') === 'shell').length, 1);

    await TestRenderer.act(async () => {
      renderer.unmount();
      renderer = null;
    });
    assert.equal(listeners.visibilitychange, undefined, '卸载面板必须移除 visibilitychange 监听');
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

// 全局来电层同样改为首屏完整快照 + 每秒轻量 shell：后续 shell 不带联系人字段时，
// 新短信提示仍能用首屏保留的 contactHints 解析出客户姓名，不会退回裸号码。
test('the global overlay polls shell state and keeps contact hints for SMS notices', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const overlay = registered.find((entry) => entry.slot === 'shell.overlay');
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { baseURI: 'http://127.0.0.1:1679/' };
  const requests = [];
  const hint = {
    id: 'c-overlay', alias: '', number: '1001', name: '王经理', organization: '星河科技', source: 'book',
  };
  const freshSms = {
    id: 'overlay-sms-1',
    direction: 'in',
    peer: '1001',
    text: '来自 shell 轮询的新短信',
    timestamp: '2026-12-23T01:00:00.000Z',
  };
  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url));
    requests.push(parsed);
    const section = parsed.searchParams.get('section') || 'overview';
    const base = {
      ok: true,
      live: [],
      incoming: [],
      missed: [],
      features: { inbound: true, sms: true },
      registration: null,
      aiModeEnabled: false,
      aiUnread: 0,
      section,
      revision: 'overlay-rev',
    };
    if (section === 'shell') {
      return new Response(JSON.stringify({
        ...base,
        messages: [freshSms],
        contactHints: [hint],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      ...base,
      section: 'overview',
      messages: [],
      contacts: [],
      calls: [],
      contactHints: [hint],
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
    assert.equal(requests[0].href, 'http://127.0.0.1:1679/api/sip-notify/state');
    assert.equal(renderer.root.findAllByType('section').length, 0);

    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1150));
    });
    assert.ok(requests.some((url) => url.searchParams.get('section') === 'shell'));
    const text = renderer.toJSON();
    const flatten = (node) => {
      if (!node) return '';
      if (typeof node === 'string') return node;
      if (Array.isArray(node)) return node.map(flatten).join('');
      return flatten(node.children);
    };
    const pageText = flatten(text);
    assert.match(pageText, /来自 shell 轮询的新短信/);
    assert.match(pageText, /王经理/);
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
