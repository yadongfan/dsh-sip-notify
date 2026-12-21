import assert from 'node:assert/strict';
import test from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer from 'react-test-renderer';

import { DIALOGUE_DEFAULTS } from '../lib/dialogue/templates.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let capturedLoader;
globalThis.window = {
  __ModuleLoader__: {
    load(definition) {
      capturedLoader = definition;
    },
  },
};
await import('../client.js');

function makePlugin() {
  const registered = [];
  const dictionaries = {};
  const effects = [];
  const ctx = {
    locale: {
      register(namespace, dictionary) {
        dictionaries[namespace] = dictionary;
        return () => {};
      },
      bind() {
        return (key) => key;
      },
    },
    slots: {
      inject(name, callback) {
        assert.equal(name, 'plugins.row.config');
        return callback();
      },
      register(options, component) {
        registered.push({ options, component });
        return () => {};
      },
    },
    effect(callback) {
      const disposer = callback();
      if (typeof disposer === 'function') {
        effects.push(disposer);
      }
      return () => {};
    },
  };
  const plugin = capturedLoader.factory((id) => {
    if (id === 'react') {
      return React;
    }
    throw new Error(`unexpected client require: ${id}`);
  });
  plugin.apply(ctx);
  return { plugin, registered, dictionaries, effects };
}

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

test('client plugin registers the row configuration slot and bilingual dictionaries', () => {
  const { plugin, registered, dictionaries } = makePlugin();
  assert.equal(capturedLoader.id, '@local/dsh-sip-notify');
  assert.deepEqual(plugin.inject, ['slots', 'locale']);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].options.name, 'plugins.row.config');
  assert.equal(registered[0].options.key, '@local/dsh-sip-notify#sip-notify');
  assert.equal(registered[0].options.locale, 'sipNotifyConfig');
  assert.ok(dictionaries.sipNotifyConfig.zh);
  assert.ok(dictionaries.sipNotifyConfig.en);
  assert.equal(
    Object.keys(dictionaries.sipNotifyConfig.zh).length,
    Object.keys(dictionaries.sipNotifyConfig.en).length,
  );
});

test('configuration page renders SIP, password, TLS/SRTP and recipients as a visual form', () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const html = renderToStaticMarkup(React.createElement(registered[0].component, {
    view: 'page',
    t,
    form: {
      state: { status: 'ready', value: sampleValue(), writable: true, revision: 4 },
      mutate: async () => true,
    },
  }));
  assert.match(html, /SIP 服务器与账号/);
  assert.match(html, /SIP 密码/);
  assert.match(html, /TLS 与加密媒体/);
  assert.match(html, /启用 SRTP 媒体加密/);
  assert.match(html, /语音识别回复/);
  assert.match(html, /播报后识别对方语音/);
  assert.match(html, /id="sip-notify-listenTimeoutMs"/);
  assert.match(html, /id="sip-notify-silenceTimeoutMs"/);
  assert.match(html, /通知对象/);
  assert.match(html, /type="checkbox"/);
  assert.match(html, /value="店长"/);
  assert.match(html, /value="1001"/);
  assert.match(html, /value="192\.168\.3\.20"/);
  assert.match(html, /type="password"/);
  assert.match(html, /<option value="tls" selected="">TLS<\/option>/);
  assert.match(html, /保存配置/);
});

test('configuration page exposes the three independent switches and short-speech settings', () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const html = renderToStaticMarkup(React.createElement(registered[0].component, {
    view: 'page',
    t,
    form: {
      state: { status: 'ready', value: sampleValue(), writable: true, revision: 6 },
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
  assert.match(html, /<textarea[^>]*id="sip-notify-decisionPromptTemplate"/);
  assert.match(html, /<option value="值班" selected="">值班<\/option>/);
});

test('client fallback defaults stay in sync with the Host dialogue defaults', () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const blankDialogue = Object.fromEntries(Object.keys(DIALOGUE_DEFAULTS).map((key) => [key, undefined]));
  const html = renderToStaticMarkup(React.createElement(registered[0].component, {
    view: 'page',
    t,
    form: {
      state: { status: 'ready', value: sampleValue(blankDialogue), writable: true, revision: 2 },
      mutate: async () => true,
    },
  }));
  const inputValue = (key) => (
    new RegExp(`id="sip-notify-${key}"[^>]*value="([^"]*)"`).exec(html)?.[1]
  );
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
  for (const key of Object.keys(DIALOGUE_DEFAULTS).filter((name) => name.endsWith('Template') || name.endsWith('Prompt'))) {
    assert.ok(html.includes(`>${DIALOGUE_DEFAULTS[key]}</textarea>`), key);
  }
});

test('configuration page hides TLS-only fields for UDP and renders an English summary', () => {
  const { registered, dictionaries } = makePlugin();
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
      mutate: async () => true,
    },
  }));
  assert.match(html, /SIP server and account/);
  assert.doesNotMatch(html, /TLS and encrypted media/);
  assert.match(html, /Notification recipients/);
  assert.match(html, /Save configuration/);
  const summary = renderToStaticMarkup(React.createElement(registered[0].component, {
    view: 'summary',
    t,
  }));
  assert.match(summary, /Configure SIP, recipients, phone confirmation, task-completion notices, and approval calls\./);
});

test('configuration page shows loading/unavailable and respects read-only state', () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const loading = renderToStaticMarkup(React.createElement(registered[0].component, {
    view: 'page',
    t,
    form: { state: { status: 'loading' }, mutate: async () => true },
  }));
  assert.match(loading, /正在读取配置/);
  const unavailable = renderToStaticMarkup(React.createElement(registered[0].component, {
    view: 'page',
    t,
    form: { state: { status: 'unavailable' }, mutate: async () => true },
  }));
  assert.match(unavailable, /配置暂不可用/);
  const readOnly = renderToStaticMarkup(React.createElement(registered[0].component, {
    view: 'page',
    t,
    form: {
      state: { status: 'ready', value: sampleValue(), writable: false, revision: 1 },
      mutate: async () => false,
    },
  }));
  assert.match(readOnly, /当前部署的设置为只读/);
  assert.match(readOnly, /<button[^>]*disabled=""/);
});

function buttonByText(root, label) {
  return root.findAllByType('button').find((button) => (
    button.children.some((child) => child === label)
  ));
}

test('saving the visual form submits the SIP, password, TLS/SRTP and recipient fields', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const calls = [];
  const form = {
    state: { status: 'ready', value: sampleValue(), writable: true, revision: 9 },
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
      form,
    }));
  });
  const saveButton = buttonByText(renderer.root, '保存配置');
  assert.ok(saveButton);
  await TestRenderer.act(async () => {
    await saveButton.props.onClick();
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].revision, 9);
  const byPath = new Map(calls[0].operations.map((operation) => [operation.path.join('.'), operation.value]));
  assert.equal(byPath.get('server'), '192.168.3.20');
  assert.equal(byPath.get('port'), 5061);
  assert.equal(byPath.get('transport'), 'tls');
  assert.equal(byPath.get('srtp'), true);
  assert.equal(byPath.get('username'), 'notify');
  assert.equal(byPath.get('password'), 'secret-from-form');
  assert.deepEqual(byPath.get('recipients'), { 店长: '1001', 值班: '1002' });
  assert.equal(byPath.get('defaultRecipient'), '店长');
  assert.equal(byPath.get('tlsVerify'), true);
  assert.equal(byPath.get('recognizeSpeech'), true);
  assert.equal(byPath.get('listenTimeoutMs'), 10000);
  assert.equal(byPath.get('silenceTimeoutMs'), 1500);
  assert.equal(byPath.get('decisionEnabled'), true);
  assert.equal(byPath.get('completionNotifyEnabled'), false);
  assert.equal(byPath.get('approvalPhoneEnabled'), true);
  assert.equal(byPath.get('decisionMaxTurns'), 2);
  assert.equal(byPath.get('decisionMinConfidence'), 0.75);
  assert.equal(byPath.get('shortSpeechMaxChars'), 100);
  assert.equal(byPath.get('approvalPhoneDelayMs'), 12000);
  assert.equal(byPath.get('approvalRecipient'), '值班');
  assert.equal(byPath.get('decisionPromptTemplate'), '{{question}} 请回答：{{options}}。');
  const status = renderer.root.findAllByType('p').find((node) => node.children.includes('已保存。'));
  assert.ok(status);
  await TestRenderer.act(async () => {
    renderer.unmount();
  });
});

test('changing transport away from TLS clears SRTP, updates the port, and validation blocks invalid drafts', async () => {
  const { registered, dictionaries } = makePlugin();
  const t = (key) => dictionaries.sipNotifyConfig.zh[key] || key;
  const calls = [];
  const form = {
    state: { status: 'ready', value: sampleValue(), writable: true, revision: 3 },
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
  const select = renderer.root.find((node) => (
    node.type === 'select' && node.props.id === 'sip-notify-transport'
  ));
  await TestRenderer.act(async () => {
    select.props.onChange({ target: { value: 'udp' } });
  });
  const hiddenSrtp = renderer.root.findAll((node) => (
    node.type === 'input' && node.props.id === 'sip-notify-srtp'
  ));
  assert.equal(hiddenSrtp.length, 0);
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
  const srtp = renderer.root.find((node) => (
    node.type === 'input' && node.props.id === 'sip-notify-srtp'
  ));
  assert.equal(srtp.props.checked, false);
  const cert = renderer.root.find((node) => (
    node.type === 'input' && node.props.id === 'sip-notify-tlsCertFile'
  ));
  await TestRenderer.act(async () => {
    cert.props.onChange({ target: { value: 'client.crt' } });
  });
  const saveButton = buttonByText(renderer.root, '保存配置');
  await TestRenderer.act(async () => {
    await saveButton.props.onClick();
  });
  assert.equal(calls.length, 0);
  assert.ok(renderer.root.findAllByType('p').some((node) => (
    node.children.join('').includes('TLS 客户端证书和私钥必须同时填写')
  )));
  await TestRenderer.act(async () => {
    renderer.unmount();
  });
});
