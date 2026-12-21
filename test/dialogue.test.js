import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeConfig } from '../lib/config.js';
import { createApprovalPhoneHandler } from '../lib/approval/phone-bridge.js';
import {
  assertProviderAvailable,
  buildClassificationInput,
  classifyChoice,
  parseDecisionText,
  resolveDecisionRoute,
} from '../lib/dialogue/classifier.js';
import { normalizeDecisionOptions } from '../lib/dialogue/inputs.js';
import { DialogueService } from '../lib/dialogue/service.js';
import {
  buildApprovalSpeech,
  buildCompletionSpeech,
  buildDecisionSpeech,
  templateError,
} from '../lib/dialogue/templates.js';

function minimalConfig(overrides = {}) {
  return normalizeConfig({
    server: '127.0.0.1',
    username: 'notify',
    recipients: { 客户: '1001' },
    defaultRecipient: '客户',
    decisionEnabled: true,
    completionNotifyEnabled: true,
    approvalPhoneEnabled: true,
    decisionModelProvider: 'test',
    decisionModel: 'test-model',
    speakDelayMs: 0,
    hangupDelayMs: 0,
    ...overrides,
  });
}

function makeTts() {
  const texts = [];
  return {
    texts,
    snapshot() {
      return { selected: 'fake', providers: [{ id: 'fake', availability: { phase: 'ready' } }] };
    },
    resolve({ text }) {
      texts.push(text);
      return {
        text,
        provider: {
          info: { audio: { encoding: 'pcm-s16le', sampleRate: 16000 } },
        },
      };
    },
    async *synthesize() {
      yield Buffer.alloc(320);
    },
  };
}

function makeStt(texts) {
  const calls = [];
  return {
    calls,
    resolve(request) {
      calls.push({ kind: 'resolve', request });
      return { audio: request.audio };
    },
    async transcribe() {
      calls.push({ kind: 'transcribe' });
      const next = texts.shift();
      if (next instanceof Error) {
        throw next;
      }
      return { text: next ?? '' };
    },
  };
}

function makeLlm(responses) {
  const calls = [];
  return {
    calls,
    listProviders() {
      return [{ id: 'test', name: 'Test' }];
    },
    stream(options) {
      calls.push(options);
      const next = responses.shift();
      return (async function* () {
        const value = typeof next === 'function' ? next(options) : next;
        if (value instanceof Error) {
          throw value;
        }
        yield {
          type: 'text-delta',
          index: 0,
          text: typeof value === 'string' ? value : JSON.stringify(value),
        };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
}

class FakeNotifier {
  constructor(roundReplies = []) {
    this.busy = false;
    this.assertCalls = [];
    this.converseCalls = [];
    this.notifyCalls = [];
    this.roundReplies = roundReplies;
    this.failConverse = null;
  }

  async assertConfigured(alias) {
    this.assertCalls.push(alias);
  }

  async converse(target, source, signal, { maxRounds, onReply }) {
    this.converseCalls.push({ target, source, signal, maxRounds });
    if (this.failConverse) {
      throw this.failConverse;
    }
    const rounds = [];
    for (let index = 1; index <= maxRounds; index += 1) {
      const spec = this.roundReplies[index - 1] ?? {};
      const speechDetected = spec.speechDetected !== false;
      const round = {
        index,
        audioMs: 100,
        replyPcm8k: speechDetected ? Buffer.alloc(320) : null,
        replyAudioMs: speechDetected ? 100 : 0,
        speechDetected,
        listenEndedReason: speechDetected ? 'silence' : 'timeout',
      };
      const next = await onReply(round);
      rounds.push({
        index,
        audioMs: 100,
        replyAudioMs: round.replyAudioMs,
        speechDetected,
        listenEndedReason: round.listenEndedReason,
      });
      if (!next?.nextSource) {
        break;
      }
    }
    return {
      callId: 'fake-call',
      answeredAt: '2026-12-19T00:00:00.000Z',
      audioCodec: 'PCMU',
      audioCodecId: 'pcmu',
      audioMs: rounds.reduce((sum, round) => sum + round.audioMs, 0),
      rtpPacketsSent: 10,
      replyPcm8k: Buffer.alloc(0),
      replyAudioMs: 0,
      speechDetected: false,
      listenEndedReason: 'silence',
      rounds,
    };
  }

  async notify(target, source, signal, options) {
    this.notifyCalls.push({ target, source, signal, options });
    return {
      callId: 'fake-completion',
      answeredAt: '2026-12-19T00:00:00.000Z',
      audioCodec: 'PCMU',
      audioCodecId: 'pcmu',
      audioMs: 100,
      rtpPacketsSent: 5,
      replyPcm8k: null,
      replyAudioMs: 0,
      speechDetected: false,
      listenEndedReason: null,
      rounds: [],
    };
  }
}

function makeHarness({
  llmResponses = [],
  sttTexts = [],
  configOverrides = {},
  roundReplies = [],
} = {}) {
  const tts = makeTts();
  const stt = makeStt(sttTexts);
  const llm = makeLlm(llmResponses);
  const notifier = new FakeNotifier(roundReplies);
  const config = minimalConfig(configOverrides);
  const ctx = {
    textToSpeech: tts,
    speechToText: stt,
    llm,
    get(name) {
      if (name === 'textToSpeech') {
        return tts;
      }
      if (name === 'speechToText') {
        return stt;
      }
      if (name === 'llm') {
        return llm;
      }
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'test', model: 'test-model' }) };
      }
      return undefined;
    },
  };
  const service = new DialogueService({
    ctx,
    getConfig: () => config,
    notifier,
    log: () => {},
  });
  return { tts, stt, llm, notifier, config, service };
}

const AGENT = { session: { id: 'session-1' } };

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('config defaults and validation cover the three switches and short-speech limits', () => {
  const config = minimalConfig({
    decisionEnabled: false,
    completionNotifyEnabled: false,
    approvalPhoneEnabled: false,
  });
  assert.equal(config.decisionEnabled, false);
  assert.equal(config.completionNotifyEnabled, false);
  assert.equal(config.approvalPhoneEnabled, false);
  assert.equal(config.decisionMaxTurns, 2);
  assert.equal(config.decisionMinConfidence, 0.6);
  assert.equal(config.shortSpeechMaxChars, 120);
  assert.equal(config.approvalPhoneDelayMs, 15000);

  assert.throws(() => minimalConfig({ decisionModelProvider: '', decisionModel: 'x' }), /同时配置/);
  assert.throws(() => minimalConfig({ decisionPromptTemplate: '{{nope}}' }), /不支持的变量/);
  assert.throws(() => minimalConfig({ decisionMaxTurns: 3 }), /1 到 2/);
  assert.throws(() => minimalConfig({ decisionMinConfidence: 1.2 }), /0 到 1/);
  assert.throws(() => minimalConfig({ shortSpeechMaxChars: 39 }), /40 到 500/);
  assert.throws(() => minimalConfig({ approvalRecipient: '不存在' }), /未登记/);
});

test('decision options accept DSH-like labels and generate stable ids when omitted', () => {
  const generated = normalizeDecisionOptions([
    { label: '同意', description: '执行操作' },
    { label: '不同意' },
  ]);
  assert.deepEqual(generated.map(({ id, label }) => ({ id, label })), [
    { id: 'option_1', label: '同意' },
    { id: 'option_2', label: '不同意' },
  ]);
  assert.equal(generated[0].description, '执行操作');
  assert.equal(normalizeDecisionOptions(undefined).length, 2);
  assert.throws(() => normalizeDecisionOptions([{ label: '唯一' }]), /2 到 6/);
  assert.throws(() => normalizeDecisionOptions([{ id: 'unclear', label: '模糊' }, { label: '其他' }]), /保留值/);
  assert.throws(() => normalizeDecisionOptions([{ label: '一样' }, { label: '一样' }]), /重复/);
  assert.throws(() => normalizeDecisionOptions([{ label: 'a' }, { label: 'b' }, null]), /options\[2\]/);
});

test('short-speech templates are validated before dialing and approval falls back safely', () => {
  const config = minimalConfig();
  const decision = buildDecisionSpeech(config, '是否同意？', normalizeDecisionOptions(undefined));
  assert.equal(decision.prompt, '是否同意？ 请回答：同意，或者不同意。');
  assert.match(decision.retryPrompt, /没有听清/);
  assert.equal(buildCompletionSpeech(config, '客户', '预订成功。'), '客户，任务已完成。预订成功。');
  assert.equal(templateError('{{question}} {{options}}', 'decisionPromptTemplate'), null);
  assert.match(templateError('{{secret}}', 'decisionPromptTemplate'), /不支持的变量/);
  assert.throws(() => buildDecisionSpeech({ ...config, shortSpeechMaxChars: 40 }, '非常长的问题'.repeat(20), normalizeDecisionOptions(undefined)), /太长/);

  const approval = buildApprovalSpeech(config, { toolName: 'bash', reason: '删除临时文件' });
  assert.match(approval.prompt, /删除临时文件/);
  const localized = buildApprovalSpeech(config, {
    toolName: 'bash',
    displayReason: { zh: '确认是否删除临时文件', en: 'Confirm deleting a temporary file' },
  });
  assert.match(localized.prompt, /确认是否删除临时文件/);
  const longReason = buildApprovalSpeech(config, { toolName: 'bash', reason: '很长的原因'.repeat(60) });
  assert.equal(longReason.prompt, '有一项操作需要您确认。同意请说同意，不同意请说不同意。');
  const noReason = buildApprovalSpeech(config, { toolName: 'bash' });
  assert.equal(noReason.prompt, '有一项操作需要您确认。同意请说同意，不同意请说不同意。');
});

test('LLM classifier parses JSON, enforces option ids and confidence, and resolves a route', async () => {
  assert.deepEqual(
    parseDecisionText('```json\n{"decisionId":"approve","confidence":0.94}\n```', ['approve', 'reject'], 0.6),
    { decisionId: 'approve', confidence: 0.94 },
  );
  assert.deepEqual(
    parseDecisionText('{"decisionId":"approve","confidence":0.2}', ['approve', 'reject'], 0.6),
    { decisionId: 'unclear', confidence: 0.2, lowConfidence: true },
  );
  assert.throws(() => parseDecisionText('not json', ['approve'], 0.6), /不是 JSON/);
  assert.throws(() => parseDecisionText('{"decisionId":"other","confidence":0.9}', ['approve'], 0.6), /非法选项/);
  assert.throws(() => parseDecisionText('{"decisionId":"approve","confidence":2}', ['approve'], 0.6), /confidence/);

  const config = minimalConfig();
  const llm = makeLlm([{ decisionId: 'reject', confidence: 0.88 }]);
  const ctx = { get(name) { return name === 'llm' ? llm : undefined; }, llm };
  const agent = { session: { id: 'session-1' }, model: { current: () => ({ provider: 'agent-provider', model: 'agent-model' }) } };
  assert.deepEqual(resolveDecisionRoute(ctx, agent, config), { provider: 'test', model: 'test-model' });
  assert.deepEqual(
    resolveDecisionRoute(ctx, agent, minimalConfig({ decisionModelProvider: '', decisionModel: '' })),
    { provider: 'agent-provider', model: 'agent-model' },
  );
  assertProviderAvailable(llm, { provider: 'test' });
  assert.throws(() => assertProviderAvailable(llm, { provider: 'missing' }), /未注册/);

  const result = await classifyChoice({
    ctx,
    agent,
    config,
    question: '是否同意？',
    options: normalizeDecisionOptions(undefined),
    transcripts: ['不同意'],
  });
  assert.equal(result.decisionId, 'reject');
  assert.equal(result.confidence, 0.88);
  assert.equal(llm.calls[0].provider, 'test');
  assert.equal(llm.calls[0].model, 'test-model');
  assert.equal(llm.calls[0].sessionId, 'session-1');
  assert.match(llm.calls[0].messages[0].content[0].text, /1\. 不同意/);
});

test('DialogueService confirms on the first clear answer after one question', async () => {
  const harness = makeHarness({
    sttTexts: ['同意'],
    llmResponses: [{ decisionId: 'approve', confidence: 0.95 }],
  });
  const result = await harness.service.askDecision({
    question: '是否同意执行？',
    recipient: '客户',
    agent: AGENT,
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'confirmed');
  assert.equal(result.decision.id, 'approve');
  assert.equal(result.decision.label, '同意');
  assert.equal(result.turns.length, 1);
  assert.equal(result.transcript, '同意');
  assert.equal(harness.notifier.converseCalls.length, 1);
  assert.equal(harness.notifier.converseCalls[0].maxRounds, 2);
  assert.equal(harness.tts.texts.length, 2);
  assert.match(harness.tts.texts[0], /请回答：同意，或者不同意/);
});

test('DialogueService asks one clarifying round and returns the second-round choice', async () => {
  const harness = makeHarness({
    sttTexts: ['不太确定', '同意'],
    llmResponses: [
      { decisionId: 'unclear', confidence: 0.2 },
      { decisionId: 'approve', confidence: 0.9 },
    ],
  });
  const result = await harness.service.askDecision({
    question: '是否同意执行？',
    recipient: '客户',
    agent: AGENT,
  });
  assert.equal(result.status, 'confirmed');
  assert.equal(result.decision.id, 'approve');
  assert.equal(result.turns.length, 2);
  assert.equal(result.turns[0].decisionId, 'unclear');
  assert.equal(result.turns[1].decisionId, 'approve');
  assert.equal(harness.llm.calls.length, 2);
  assert.match(harness.llm.calls[1].messages[0].content[0].text, /1\. 不太确定/);
  assert.match(harness.llm.calls[1].messages[0].content[0].text, /2\. 同意/);
});

test('DialogueService never treats two unclear answers or silence as approval', async () => {
  const unclear = makeHarness({
    sttTexts: ['不知道', '还是不知道'],
    llmResponses: [
      { decisionId: 'unclear', confidence: 0.1 },
      { decisionId: 'unclear', confidence: 0.1 },
    ],
  });
  const unclearResult = await unclear.service.askDecision({
    question: '是否同意执行？',
    recipient: '客户',
    agent: AGENT,
  });
  assert.equal(unclearResult.ok, true);
  assert.equal(unclearResult.status, 'unclear');
  assert.equal(unclearResult.decision, null);
  assert.equal(unclearResult.turns.length, 2);
  assert.equal(unclear.llm.calls.length, 2);

  const silent = makeHarness({
    roundReplies: [{ speechDetected: false }, { speechDetected: false }],
  });
  const silentResult = await silent.service.askDecision({
    question: '是否同意执行？',
    recipient: '客户',
    agent: AGENT,
  });
  assert.equal(silentResult.status, 'unclear');
  assert.equal(silentResult.decision, null);
  assert.equal(silentResult.turns.length, 2);
  assert.equal(silent.stt.calls.length, 0);
  assert.equal(silent.llm.calls.length, 0);
});

test('DialogueService reports recognition and model failures without approving', async () => {
  const sttFailure = makeHarness({ sttTexts: [new Error('asr down'), new Error('asr down')] });
  const sttResult = await sttFailure.service.askDecision({
    question: '是否同意执行？',
    recipient: '客户',
    agent: AGENT,
  });
  assert.equal(sttResult.status, 'unclear');
  assert.equal(sttResult.decision, null);
  assert.match(sttResult.recognitionError, /asr down/);
  assert.equal(sttResult.turns.length, 2);
  assert.equal(sttFailure.llm.calls.length, 0);

  const modelFailure = makeHarness({ sttTexts: ['同意'], llmResponses: ['not json'] });
  const modelResult = await modelFailure.service.askDecision({
    question: '是否同意执行？',
    recipient: '客户',
    agent: AGENT,
  });
  assert.equal(modelResult.ok, false);
  assert.equal(modelResult.status, 'error');
  assert.equal(modelResult.decision, null);
  assert.match(modelResult.error, /电话判定/);
  assert.equal(modelResult.turns.length, 1);
});

test('DialogueService rejects overlong speech before any synthesis or call', async () => {
  const harness = makeHarness({ configOverrides: { shortSpeechMaxChars: 40 } });
  await assert.rejects(
    () => harness.service.askDecision({
      question: '这是一个明显超过限制的问题，'.repeat(10),
      recipient: '客户',
      agent: AGENT,
    }),
    /太长/,
  );
  assert.equal(harness.tts.texts.length, 0);
  assert.equal(harness.notifier.converseCalls.length, 0);
});

test('DialogueService completion notice is one-way and uses the short result', async () => {
  const harness = makeHarness();
  const result = await harness.service.notifyCompletion({
    recipient: '客户',
    result: '已处理完成，共 4 项。',
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'played');
  assert.equal(result.recipient, '客户');
  assert.equal(result.message, '客户，任务已完成。已处理完成，共 4 项。');
  assert.equal(harness.notifier.notifyCalls.length, 1);
  assert.equal(harness.notifier.notifyCalls[0].options.capture, false);
  assert.match(harness.tts.texts[0], /任务已完成/);
});

test('DialogueService maps approval-phone replies to one-shot allow/reject outcomes', async () => {
  const allow = makeHarness({
    sttTexts: ['同意'],
    llmResponses: [{ decisionId: 'allow', confidence: 0.95 }],
  });
  const outcome = await allow.service.askApproval({
    agent: AGENT,
    toolName: 'bash',
    reason: '删除临时文件',
  });
  assert.equal(outcome, 'allowed-once');
  assert.equal(allow.notifier.converseCalls.length, 1);
  assert.match(allow.tts.texts[0], /删除临时文件/);

  const reject = makeHarness({
    sttTexts: ['不同意'],
    llmResponses: [{ decisionId: 'deny', confidence: 0.95 }],
  });
  assert.equal(
    await reject.service.askApproval({ agent: AGENT, toolName: 'bash', reason: '执行操作' }),
    'rejected',
  );

  const unclear = makeHarness({
    roundReplies: [{ speechDetected: false }, { speechDetected: false }],
  });
  assert.equal(
    await unclear.service.askApproval({ agent: AGENT, toolName: 'bash', reason: '执行操作' }),
    'unavailable',
  );
});

test('approval phone bridge stays out of the way when disabled or answered on desktop', async () => {
  let nextCalls = 0;
  let askCalls = 0;
  const disabled = createApprovalPhoneHandler({
    getConfig: () => ({ approvalPhoneEnabled: false, approvalPhoneDelayMs: 0 }),
    askApproval: async () => {
      askCalls += 1;
      return 'allowed-once';
    },
    isBusy: () => false,
  });
  assert.equal(await disabled({}, async () => {
    nextCalls += 1;
    return 'rejected';
  }), 'rejected');
  assert.equal(nextCalls, 1);
  assert.equal(askCalls, 0);

  nextCalls = 0;
  const desktopWins = createApprovalPhoneHandler({
    getConfig: () => ({ approvalPhoneEnabled: true, approvalPhoneDelayMs: 100 }),
    askApproval: async () => {
      askCalls += 1;
      return 'allowed-once';
    },
    isBusy: () => false,
  });
  assert.equal(await desktopWins({}, async () => {
    nextCalls += 1;
    return 'allowed-once';
  }), 'allowed-once');
  assert.equal(nextCalls, 1);
  assert.equal(askCalls, 0);
});

test('approval phone bridge calls only after the grace period and maps one-shot outcomes', async () => {
  let askCalls = 0;
  let askSignal;
  const handler = createApprovalPhoneHandler({
    getConfig: () => ({ approvalPhoneEnabled: true, approvalPhoneDelayMs: 5 }),
    askApproval: async (request, signal) => {
      askCalls += 1;
      askSignal = signal;
      return 'allowed-once';
    },
    isBusy: () => false,
  });
  let nextCalls = 0;
  const outcome = await handler({}, async () => {
    nextCalls += 1;
    return 'unavailable';
  });
  assert.equal(outcome, 'allowed-once');
  assert.equal(nextCalls, 1);
  assert.equal(askCalls, 1);
  assert.equal(askSignal.aborted, true, 'phone signal is aborted once the request is settled');
});

test('approval phone bridge waits through a failed phone call for a desktop answer', async () => {
  let resolveDesktop;
  const desktop = new Promise((resolve) => {
    resolveDesktop = resolve;
  });
  let askCalls = 0;
  const handler = createApprovalPhoneHandler({
    getConfig: () => ({ approvalPhoneEnabled: true, approvalPhoneDelayMs: 1 }),
    askApproval: async () => {
      askCalls += 1;
      return 'unavailable';
    },
    isBusy: () => false,
  });
  const promise = handler({}, () => desktop);
  let settled = false;
  promise.then(() => { settled = true; });
  await wait(20);
  assert.equal(askCalls, 1);
  assert.equal(settled, false, 'a failed phone answer must not steal a still-pending desktop decision');
  resolveDesktop('rejected');
  assert.equal(await promise, 'rejected');
});

test('approval phone bridge returns cancelled on abort and fails closed when the phone is busy', async () => {
  const abortController = new AbortController();
  let askCalls = 0;
  const aborted = createApprovalPhoneHandler({
    getConfig: () => ({ approvalPhoneEnabled: true, approvalPhoneDelayMs: 100 }),
    askApproval: async () => {
      askCalls += 1;
      return 'allowed-once';
    },
    isBusy: () => false,
  });
  const abortPromise = aborted({ signal: abortController.signal }, () => new Promise(() => {}));
  abortController.abort();
  assert.equal(await abortPromise, 'cancelled');
  assert.equal(askCalls, 0);

  const busy = createApprovalPhoneHandler({
    getConfig: () => ({ approvalPhoneEnabled: true, approvalPhoneDelayMs: 1 }),
    askApproval: async () => {
      askCalls += 1;
      return 'allowed-once';
    },
    isBusy: () => true,
  });
  assert.equal(await busy({}, async () => 'unavailable'), 'unavailable');
  assert.equal(askCalls, 0);
});
