import assert from 'node:assert/strict';
import test from 'node:test';

import { apply, Config } from '../index.js';

function makePluginContext() {
  const tools = [];
  const skills = [];
  const cleanups = [];
  const approvalListeners = [];
  const ctx = {
    get() {
      return undefined;
    },
    tools: {
      register(definition) {
        tools.push(definition);
        return () => {};
      },
    },
    skills: {
      register(skill) {
        skills.push(skill);
        return () => {};
      },
    },
    on(event, handler, options) {
      if (event === 'approval/request') {
        approvalListeners.push({ event, handler, options });
      }
      return () => {};
    },
    effect(callback) {
      const disposer = callback();
      if (typeof disposer === 'function') {
        cleanups.push(disposer);
      }
    },
  };
  return { ctx, tools, skills, cleanups, approvalListeners };
}

test('the Host schema exposes the new switches and defaults them off', () => {
  assert.equal(Config.meta.volatile, true);
  const defaults = Config({}).get();
  assert.equal(defaults.decisionEnabled, false);
  assert.equal(defaults.completionNotifyEnabled, false);
  assert.equal(defaults.approvalPhoneEnabled, false);
  assert.equal(defaults.decisionMaxTurns, 2);
  assert.equal(defaults.decisionMinConfidence, 0.6);
  assert.equal(defaults.shortSpeechMaxChars, 120);
  assert.equal(defaults.approvalPhoneDelayMs, 15000);
  assert.equal(defaults.decisionModelProvider, '');
  assert.equal(defaults.decisionModel, '');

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

test('the Host registers all three tools, three skills, and a prepended approval listener', () => {
  const { ctx, tools, skills, approvalListeners } = makePluginContext();
  apply(ctx, {});
  assert.deepEqual(tools.map((tool) => tool.name), [
    'sip_notify',
    'sip_ask_decision',
    'sip_notify_completion',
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
  ]);
  assert.equal(approvalListeners.length, 1);
  assert.equal(approvalListeners[0].event, 'approval/request');
  assert.deepEqual(approvalListeners[0].options, { prepend: true });
  assert.equal(approvalListeners[0].handler.length, 2, 'approval waterfall handlers take (request, next)');
});

test('disabled decision and completion tools fail before any call path is entered', async () => {
  const { ctx, tools } = makePluginContext();
  apply(ctx, {});
  const decision = tools.find((tool) => tool.name === 'sip_ask_decision');
  const completion = tools.find((tool) => tool.name === 'sip_notify_completion');
  await assert.rejects(
    () => decision.execute({ question: '是否同意？' }, {}),
    /decisionEnabled/,
  );
  await assert.rejects(
    () => completion.execute({ result: '已经处理完成。' }, {}),
    /completionNotifyEnabled/,
  );
});

test('disabled approval phone bridge delegates to the next answerer', async () => {
  const { ctx, approvalListeners } = makePluginContext();
  apply(ctx, {});
  let calls = 0;
  const outcome = await approvalListeners[0].handler({}, async () => {
    calls += 1;
    return 'rejected';
  });
  assert.equal(outcome, 'rejected');
  assert.equal(calls, 1);
});
