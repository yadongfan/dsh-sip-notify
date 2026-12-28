// 对话与审批电话的单元/集成测试（不启动真实 SIP 栈）：
// - 配置默认值、短口播限制与选项归一化；模板变量/长度校验及审批文案的通用问句回退。
// - LLM 分类器：JSON 解析、置信度阈值、非法输出拒绝、模型路由与 provider 预检。
// - DialogueService：首轮明确即确认、首轮不明确时在同一通电话内澄清一轮、多轮转写累积；
//   不明确/静音/识别失败/模型失败均不得授权，超长文案在合成和拨号前拒绝；完成通知为单向播放。
// - 审批电话：allow/deny 到 allowed-once/rejected 的映射，以及审批电话桥的关闭旁路、桌面优先、
//   宽限期、取消、忙线和电话失败后继续等待桌面等竞态分支。

import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeConfig } from '../lib/core/config/config.js';
import { createApprovalPhoneHandler } from '../lib/conversation/approval/phone-bridge.js';
import { createQuestionPhoneHandler } from '../lib/conversation/dialogue/question-bridge.js';
import {
  assertProviderAvailable,
  classifyChoice,
  parseDecisionText,
  resolveDecisionRoute,
} from '../lib/conversation/dialogue/classifier.js';
import { normalizeDecisionOptions } from '../lib/conversation/dialogue/inputs.js';
import { DialogueService } from '../lib/conversation/dialogue/service.js';
import { createDecisionTool } from '../lib/conversation/dialogue/tools.js';
import { registerQuestionBridge } from '../lib/app/host/runtime.js';
import {
  approvalReasonText,
  approvalSummaryPlan,
  buildApprovalSpeech,
  buildCompletionSpeech,
  buildDecisionSpeech,
  templateError,
} from '../lib/conversation/dialogue/templates.js';
import {
  buildApprovalSummaryInput,
  parseApprovalSummary,
} from '../lib/conversation/dialogue/approval-summary.js';

// 构造一份最小合法配置，默认打开三个电话开关；overrides 用于逐项覆盖待校验字段。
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

// 伪造 DSH TTS 服务：snapshot 报告 provider 就绪，resolve 记录待播文本，synthesize 返回最小 PCM 流。
function makeTts() {
  const texts = [];
  return {
    texts,
    // 让 synthesizeAudioSource 的预检看到 fake provider 已就绪。
    snapshot() {
      return { selected: 'fake', providers: [{ id: 'fake', availability: { phase: 'ready' } }] };
    },
    // 记录每次合成的口播文本，供断言首轮/澄清/审批/完成通知的文案。
    resolve({ text }) {
      texts.push(text);
      return {
        text,
        provider: {
          info: { audio: { encoding: 'pcm-s16le', sampleRate: 16000 } },
        },
      };
    },
    // 只产出固定长度的 PCM 分片，测试关注编排与调用次数而非音频内容。
    async *synthesize() {
      yield Buffer.alloc(320);
    },
  };
}

// 伪造 DSH STT 服务：resolve 原样返回音频，transcribe 按顺序消费预设转写或用 Error 模拟识别失败。
function makeStt(texts) {
  const calls = [];
  return {
    calls,
    // 记录 resolve 调用并原样带回 audio，模拟 DSH 语音识别服务的输入协议。
    resolve(request) {
      calls.push({ kind: 'resolve', request });
      return { audio: request.audio };
    },
    // 记录一次识别调用并弹出下一项预设结果；Error 用于模拟该轮 ASR 失败，空队列返回空串。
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

// 伪造 DSH LLM 服务：listProviders 固定提供 test，stream 按顺序消费对象/字符串/Error/函数响应。
function makeLlm(responses) {
  const calls = [];
  return {
    calls,
    // 固定只注册 test provider，供 assertProviderAvailable 的通过与缺失分支使用。
    listProviders() {
      return [{ id: 'test', name: 'Test' }];
    },
    // 记录完整请求参数，并把下一项响应包装成 DSH 的 text-delta + finish(stop) 流式分片。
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
        // 正常 stop 结束标记让 readTextStream 接受这段模型输出。
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
}

// 进程内替代 SipNotifier：按插件的 converse 协议模拟最多 maxRounds 轮播放/收音回调，
// 并记录预检、对话与单向通知的调用参数，供 DialogueService 测试断言。
class FakeNotifier {
  // roundReplies 描述每轮收音结果（默认检测到 100 ms 语音）；failConverse 用于注入电话技术失败。
  constructor(roundReplies = []) {
    this.busy = false;
    this.assertCalls = [];
    this.converseCalls = [];
    this.notifyCalls = [];
    this.ringCalls = [];
    this.roundReplies = roundReplies;
    this.failConverse = null;
    this.ringResult = { answered: true };
  }

  // 记录拨号前预检的收件人别名，测试通过 assertCalls 确认预检发生过。
  async assertConfigured(alias) {
    this.assertCalls.push(alias);
  }

  // 模拟同一通电话内“播放→收音→onReply”循环：只有回调返回 nextSource 才继续下一轮，
  // 最后汇总各轮统计与应答元数据；failConverse 在进入循环前抛出以模拟拨号失败。
  async converse(target, source, signal, options) {
    const { maxRounds, onReply, kind } = options;
    this.converseCalls.push({ target, source, signal, maxRounds, kind });
    if (this.failConverse) {
      throw this.failConverse;
    }
    const rounds = [];
    for (let index = 1; index <= maxRounds; index += 1) {
      const spec = this.roundReplies[index - 1] ?? {};
      // 未显式指定时按检测到语音处理；speechDetected: false 用于模拟整轮静音。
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
      // 业务回调不再请求下一轮语音时立即结束，验证首轮明确后不会继续追问。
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

  // 记录单向通知参数并返回固定的已播放结果；用于确认完成通知走 notify 而非 converse。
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

  // 记录仅响铃调用参数并返回固定的提醒结果；ringResult 用于模拟接听或超时。
  async ring(target, signal, options) {
    this.ringCalls.push({ target, signal, options });
    return {
      callId: 'fake-ring',
      answeredAt: this.ringResult.answered ? '2026-12-19T00:00:00.000Z' : null,
      answered: this.ringResult.answered,
      ringOnly: true,
      audioCodec: null,
      audioCodecId: null,
      audioMs: 0,
      rtpPacketsSent: 0,
      replyPcm8k: null,
      replyAudioMs: 0,
      speechDetected: false,
      listenEndedReason: null,
      rounds: [],
    };
  }
}

// 把最小配置、假 TTS/STT/LLM/Notifier 与 DSH ctx 组装成真实 DialogueService 的测试装置。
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
    // 模拟 DSH 的服务查找：返回注入的 TTS/STT/LLM 与默认模型选择，其余服务为 undefined。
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
        return {
          // 模拟 DSH 默认模型选择：路由配置留空时分类器会回退到这里。
          currentSelection: () => ({ provider: 'test', model: 'test-model' })
        };
      }
      return undefined;
    },
  };
  const service = new DialogueService({
    ctx,
    // 每次调用返回同一个已合并 overrides 的测试配置对象。
    getConfig: () => config,
    notifier,
    // 单元测试不需要日志输出，注入空函数避免依赖真实日志通道。
    log: () => {},
  });
  return { tts, stt, llm, notifier, config, service };
}

const AGENT = { session: { id: 'session-1' } };

// 等待一小段时间，用来观察审批电话桥在宽限期或电话返回后是否已提前 resolve。
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 构造一条普通 ask_user_question 请求；overrides 用于覆盖单题字段或整题结构。
function makeQuestionRequest(overrides = {}) {
  return {
    questions: [{
      id: 'q1',
      question: '请选择测试选项',
      options: [
        { label: 'A', description: '第一个选项' },
        { label: 'B', description: '第二个选项' },
      ],
      ...overrides,
    }],
  };
}

// 三个电话开关可显式关闭；两轮上限、置信度阈值、短口播字数与审批宽限期使用默认值；
// 模型只配一半、未知模板变量、越界数值和未登记审批收件人都要被 normalizeConfig 拒绝。
test('config defaults and validation cover the three switches and short-speech limits', () => {
  const config = minimalConfig({
    decisionEnabled: false,
    completionNotifyEnabled: false,
    approvalPhoneEnabled: false,
  });
  assert.equal(config.decisionEnabled, false);
  assert.equal(config.completionNotifyEnabled, false);
  assert.equal(config.approvalPhoneEnabled, false);
  assert.equal(config.decisionRingOnly, false);
  assert.equal(config.completionRingOnly, false);
  assert.equal(config.approvalRingOnly, false);
  const ringOnly = minimalConfig({ decisionRingOnly: true, completionRingOnly: true, approvalRingOnly: true });
  assert.equal(ringOnly.decisionRingOnly, true);
  assert.equal(ringOnly.completionRingOnly, true);
  assert.equal(ringOnly.approvalRingOnly, true);
  assert.equal(config.decisionMaxTurns, 2);
  assert.equal(config.decisionMinConfidence, 0.6);
  assert.equal(config.shortSpeechMaxChars, 120);
  assert.equal(config.decisionPhoneDelayMs, 15000);
  assert.equal(config.approvalPhoneDelayMs, 15000);

  assert.throws(() => minimalConfig({ decisionModelProvider: '', decisionModel: 'x' }), /同时配置/);
  assert.throws(() => minimalConfig({ decisionPromptTemplate: '{{nope}}' }), /不支持的变量/);
  assert.throws(() => minimalConfig({ decisionMaxTurns: 3 }), /1 到 2/);
  assert.throws(() => minimalConfig({ decisionMinConfidence: 1.2 }), /0 到 1/);
  assert.throws(() => minimalConfig({ shortSpeechMaxChars: 39 }), /40 到 500/);
  assert.throws(() => minimalConfig({ decisionPhoneDelayMs: 120001 }), /0 到 120000/);
  assert.throws(() => minimalConfig({ approvalRecipient: '不存在' }), /未登记/);
});

// 选项兼容 DSH 形状：缺省 id 按位置生成稳定的 option_N、保留 description、未传时回退默认两项，
// 并拒绝数量不符、保留 id、重复 label 与非对象项。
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

// 模板渲染与校验必须在拨号前完成：问题/完成通知拼装正确、未知变量报错、超长拒绝；
// 审批原因优先采用本地化 displayReason，过长时裁剪原因但保留审批内容，缺失时才退回通用问句。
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
  const longReasonText = 'Auto review denied tool "plugin_manager": ' + '很长的原因'.repeat(60);
  const longReason = buildApprovalSpeech(config, { toolName: 'plugin_manager', reason: longReasonText });
  assert.ok(Array.from(longReason.prompt).length <= config.shortSpeechMaxChars);
  assert.match(longReason.prompt, /^有一项操作需要您确认：Auto review denied tool "plugin_manager"/);
  assert.match(longReason.prompt, /…。同意请说同意，不同意请说不同意。$/);
  assert.ok(Array.from(longReason.retryPrompt).length <= config.shortSpeechMaxChars);
  assert.match(longReason.retryPrompt, /Auto review denied tool/);
  assert.match(longReason.retryPrompt, /…/);
  const noReason = buildApprovalSpeech(config, { toolName: 'bash' });
  assert.equal(noReason.prompt, '有一项操作需要您确认。同意请说同意，不同意请说不同意。');
  const noReasonTemplate = buildApprovalSpeech({ ...config, approvalPromptTemplate: '请确认是否授权。'.repeat(20) }, { toolName: 'bash', reason: '删除临时文件' });
  assert.equal(noReasonTemplate.prompt, '有一项操作需要您确认。同意请说同意，不同意请说不同意。');
});

// 分类器解析带代码围栏的 JSON，低置信度明确选项降级为 unclear，非 JSON/非法 id/越界置信度抛错；
// 路由优先配置的 provider/model、缺省时回退会话模型，并在调用前检查 provider 已注册；
// classifyChoice 把配置路由、sessionId 和按轮编号的转写传给 LLM。
test('LLM classifier parses JSON, enforces option ids and confidence, and resolves a route', async () => {
  assert.deepEqual(
    parseDecisionText('```json\n{"decisionId":"approve","confidence":0.94}\n```', ['approve', 'reject'], 0.6),
    { decisionId: 'approve', confidence: 0.94 },
  );
  // 低于阈值不能算选中：即便 id 合法也降级为 unclear 并带 lowConfidence 标记。
  assert.deepEqual(
    parseDecisionText('{"decisionId":"approve","confidence":0.2}', ['approve', 'reject'], 0.6),
    { decisionId: 'unclear', confidence: 0.2, lowConfidence: true },
  );
  assert.throws(() => parseDecisionText('not json', ['approve'], 0.6), /不是 JSON/);
  assert.throws(() => parseDecisionText('{"decisionId":"other","confidence":0.9}', ['approve'], 0.6), /非法选项/);
  assert.throws(() => parseDecisionText('{"decisionId":"approve","confidence":2}', ['approve'], 0.6), /confidence/);

  const config = minimalConfig();
  const llm = makeLlm([{ decisionId: 'reject', confidence: 0.88 }]);
  // 只注入 LLM 服务的 ctx；路由由显式配置决定，不依赖其它 DSH 服务。
  const ctx = {
    // 只暴露 llm，确保路由解析不会意外依赖 TTS/STT 等其它服务。
    get(name) { return name === 'llm' ? llm : undefined; },
    llm
  };
  const agent = {
    session: { id: 'session-1' },
    model: {
      // 模拟当前 Agent 覆盖的模型路由；它优先于 agentDefaultModel。
      current: () => ({ provider: 'agent-provider', model: 'agent-model' })
    }
  };
  // 显式配置的判定模型优先于 agent 当前会话模型。
  assert.deepEqual(resolveDecisionRoute(ctx, agent, config), { provider: 'test', model: 'test-model' });
  // 未配置判定模型时跟随 agent 选择的 provider/model。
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

// 首轮清晰回答即确认：返回 confirmed 与选中选项、只产生 1 轮记录，但仍以 maxRounds: 2
// 发起唯一一次 converse，并预先合成首轮问题和澄清问句。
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
  // 最多两轮由业务层通过 maxRounds 传入；整个流程只复用这一个 converse 调用。
  assert.equal(harness.notifier.converseCalls[0].maxRounds, 2);
  assert.equal(harness.notifier.converseCalls[0].kind, 'decision');
  // 首轮与澄清问句都在拨号前合成，因此即使首轮即确认也有两条 TTS 文本。
  assert.equal(harness.tts.texts.length, 2);
  assert.match(harness.tts.texts[0], /请回答：同意，或者不同意/);
});

// 首轮不明确时触发一次澄清轮并在同一通电话里继续：第二轮明确同意得到 confirmed、
// 共 2 轮记录，且第二次分类输入包含按时间顺序累积的两轮转写。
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
  // 澄清轮把两轮转写一起交给分类器，便于它结合上下文判断，而不是只看最后一句。
  assert.match(harness.llm.calls[1].messages[0].content[0].text, /1\. 不太确定/);
  assert.match(harness.llm.calls[1].messages[0].content[0].text, /2\. 同意/);
});

// 多题同一通电话逐题确认：第一题明确后继续播报第二题，全程只调用一次 converse；
// 每道题各预合成首轮与澄清稿，且第二题的分类输入不包含第一题的转写。
test('DialogueService asks multiple questions in one call and isolates each question context', async () => {
  const harness = makeHarness({
    sttTexts: ['方案 B', '大号'],
    llmResponses: [
      { decisionId: 'option_2', confidence: 0.95 },
      { decisionId: 'option_3', confidence: 0.9 },
    ],
  });
  const result = await harness.service.askDecisions({
    recipient: '客户',
    agent: AGENT,
    questions: [
      { question: '第一题选哪个方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] },
      { question: '第二题选哪个尺码？', options: [{ label: '小号' }, { label: '中号' }, { label: '大号' }] },
    ],
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'confirmed');
  assert.deepEqual(result.decisions.map((decision) => decision.label), ['方案 B', '大号']);
  assert.deepEqual(result.questions.map((question) => question.status), ['confirmed', 'confirmed']);
  assert.deepEqual(result.turns.map((turn) => turn.questionIndex), [1, 2]);
  assert.equal(harness.notifier.converseCalls.length, 1, 'all questions must share one phone call');
  assert.equal(harness.notifier.converseCalls[0].maxRounds, 4, 'two questions each allow two rounds');
  assert.equal(harness.tts.texts.length, 4, 'each question pre-synthesizes its prompt and retry');
  assert.match(harness.tts.texts[0], /第一题选哪个方案/);
  assert.match(harness.tts.texts[1], /没有听清/);
  assert.match(harness.tts.texts[2], /第二题选哪个尺码/);
  assert.match(harness.tts.texts[3], /没有听清/);
  assert.equal(harness.llm.calls.length, 2);
  assert.match(harness.llm.calls[0].messages[0].content[0].text, /第一题选哪个方案/);
  assert.match(harness.llm.calls[1].messages[0].content[0].text, /第二题选哪个尺码/);
  assert.doesNotMatch(
    harness.llm.calls[1].messages[0].content[0].text,
    /方案 B/,
    'second question must not classify against the first answer',
  );
});

// 当前题第一轮不明确时只重问当前题，取得明确选项后才进入下一题；每题的轮次独立计数。
test('DialogueService retries only the current question before moving to the next', async () => {
  const harness = makeHarness({
    sttTexts: ['不太确定', '方案 A', '大号'],
    llmResponses: [
      { decisionId: 'unclear', confidence: 0.2 },
      { decisionId: 'option_1', confidence: 0.9 },
      { decisionId: 'option_3', confidence: 0.9 },
    ],
  });
  const result = await harness.service.askDecisions({
    recipient: '客户',
    agent: AGENT,
    questions: [
      { question: '第一题选哪个方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] },
      { question: '第二题选哪个尺码？', options: [{ label: '小号' }, { label: '中号' }, { label: '大号' }] },
    ],
  });
  assert.equal(result.status, 'confirmed');
  assert.deepEqual(result.decisions.map((decision) => decision.label), ['方案 A', '大号']);
  assert.deepEqual(result.turns.map((turn) => turn.questionIndex), [1, 1, 2]);
  assert.deepEqual(result.turns.map((turn) => turn.decisionId), ['unclear', 'option_1', 'option_3']);
  assert.equal(harness.notifier.converseCalls.length, 1);
  assert.equal(harness.notifier.converseCalls[0].maxRounds, 4);
});

// fail-closed：前一题已明确、后一题两轮仍不明确时，整体只能是 unclear；不得跳过该题，
// 也不得把前序答案包装成整份确认；后续题保持未询问。
test('DialogueService stops on an unresolved question and never reports partial answers as confirmed', async () => {
  const harness = makeHarness({
    sttTexts: ['方案 A', '不太确定', '还是不太确定'],
    llmResponses: [
      { decisionId: 'option_1', confidence: 0.9 },
      { decisionId: 'unclear', confidence: 0.2 },
      { decisionId: 'unclear', confidence: 0.1 },
    ],
  });
  const result = await harness.service.askDecisions({
    recipient: '客户',
    agent: AGENT,
    questions: [
      { question: '第一题选哪个方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] },
      { question: '第二题选哪个尺码？', options: [{ label: '小号' }, { label: '中号' }, { label: '大号' }] },
      { question: '第三题是否需要发票？', options: [{ label: '需要' }, { label: '不需要' }] },
    ],
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'unclear');
  assert.deepEqual(result.decisions.map((decision) => decision?.label ?? null), ['方案 A', null, null]);
  assert.deepEqual(result.questions.map((question) => question.status), ['confirmed', 'unclear', 'not-asked']);
  assert.deepEqual(result.turns.map((turn) => turn.questionIndex), [1, 2, 2]);
  assert.equal(harness.notifier.converseCalls[0].maxRounds, 6);
});

// 后续题发生模型技术错误时立即结束通话并返回 ok:false / status:'error'；前序题答案保留在
// 逐题结果中供诊断，但整体不得被当作全部确认。
test('DialogueService reports a technical failure on a later question without approving the batch', async () => {
  const harness = makeHarness({
    sttTexts: ['方案 A', '大号'],
    llmResponses: [
      { decisionId: 'option_1', confidence: 0.9 },
      'not json',
    ],
  });
  const result = await harness.service.askDecisions({
    recipient: '客户',
    agent: AGENT,
    questions: [
      { question: '第一题选哪个方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] },
      { question: '第二题选哪个尺码？', options: [{ label: '小号' }, { label: '中号' }, { label: '大号' }] },
    ],
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'error');
  assert.match(result.error, /电话判定/);
  assert.deepEqual(result.questions.map((question) => question.status), ['confirmed', 'error']);
  assert.equal(result.decisions[0].label, '方案 A');
  assert.equal(result.decisions[1], null);
  assert.equal(result.turns.length, 2);
  assert.equal(harness.notifier.converseCalls.length, 1);
});

// decisionMaxTurns=1 时每道题只有一次机会：不预合成澄清稿，整通电话轮次上限等于题数。
test('DialogueService allows one attempt per question when decisionMaxTurns is 1', async () => {
  const harness = makeHarness({
    configOverrides: { decisionMaxTurns: 1 },
    sttTexts: ['方案 B', '大号'],
    llmResponses: [
      { decisionId: 'option_2', confidence: 0.95 },
      { decisionId: 'option_3', confidence: 0.9 },
    ],
  });
  const result = await harness.service.askDecisions({
    recipient: '客户',
    agent: AGENT,
    questions: [
      { question: '第一题选哪个方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] },
      { question: '第二题选哪个尺码？', options: [{ label: '小号' }, { label: '中号' }, { label: '大号' }] },
    ],
  });
  assert.equal(result.status, 'confirmed');
  assert.deepEqual(result.decisions.map((decision) => decision.label), ['方案 B', '大号']);
  assert.deepEqual(result.turns.map((turn) => turn.questionIndex), [1, 2]);
  assert.equal(harness.notifier.converseCalls[0].maxRounds, 2);
  assert.equal(harness.tts.texts.length, 2, 'no clarifying prompts are synthesized when only one attempt is allowed');
});

// 任一题校验失败（包括后面的题）都必须在任何 TTS 合成或 SIP 拨号前拒绝，不能先拨号再报错。
test('DialogueService validates every question before synthesizing or dialing', async () => {
  const harness = makeHarness({});
  await assert.rejects(harness.service.askDecisions({
    recipient: '客户',
    agent: AGENT,
    questions: [
      { question: '第一题选哪个方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] },
      { question: '第二题选哪个尺码？', options: [{ label: '中号' }, { label: '中号' }] },
    ],
  }), /重复|选项/);
  assert.equal(harness.tts.texts.length, 0);
  assert.equal(harness.notifier.converseCalls.length, 0);
  await assert.rejects(
    harness.service.askDecisions({ recipient: '客户', agent: AGENT, questions: [] }),
    /至少需要一道问题/,
  );
});

// fail-closed：两轮都不明确或两轮静音时，结果只能是 status: 'unclear' 且 decision 为 null；
// 不明确会逐轮调用分类器，而静音不产生任何 STT/LLM 调用，也不能升级为同意。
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

  // 两轮都没有检测到语音：不应调用识别或分类服务，但轮次记录仍完整保留。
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

// 识别失败只记录 recognitionError 并仍允许第二轮，最终 unclear、不调用 LLM、不授权；
// 模型输出非法属于技术错误，直接返回 ok: false / status: 'error'，不能当成 unclear 继续追问。
test('DialogueService reports recognition and model failures without approving', async () => {
  // ASR 失败不能当作“没听清”的同意：只按不明确处理并保留错误文本供上层展示。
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

  // 模型技术错误立即中止流程，不把错误输出包装成可重试的澄清轮。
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

// 超长问题必须在任何 TTS 合成或 SIP 拨号前被拒绝，且不能留下已调用服务的痕迹。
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

// 完成通知是单向播报：只调用 notify 且 capture: false，不进入 converse，
// 返回拼接后的短结果文案与 played 状态。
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
  assert.equal(harness.notifier.notifyCalls[0].options.kind, 'completion');
  assert.match(harness.tts.texts[0], /任务已完成/);
});

// 仅响铃：不概述、不合成、不校验口播长度；接听或响铃超时都算提醒已送达。
test('completionRingOnly rings without synthesis, LLM or speech validation', async () => {
  const harness = makeHarness({
    configOverrides: { completionRingOnly: true, shortSpeechMaxChars: 40 },
  });
  const longResult = 'Completed all four tasks successfully and verified every result.';
  const answered = await harness.service.notifyCompletion({
    recipient: '客户',
    result: longResult,
  });
  assert.equal(answered.ok, true);
  assert.equal(answered.status, 'rung');
  assert.equal(answered.ringOnly, true);
  assert.equal(answered.answered, true);
  assert.equal(answered.message, '');
  assert.equal(answered.result, longResult);
  // 仅响铃没有音频编解码器，输出里不能出现 null（工具 schema 只接受 string 或缺省）。
  assert.equal('audioCodec' in answered, false);
  assert.equal('audioCodecId' in answered, false);
  assert.equal(answered.audioMs, 0);
  assert.equal(harness.tts.texts.length, 0);
  assert.equal(harness.llm.calls.length, 0);
  assert.equal(harness.notifier.notifyCalls.length, 0);
  assert.equal(harness.notifier.converseCalls.length, 0);
  assert.equal(harness.notifier.ringCalls.length, 1);
  assert.equal(harness.notifier.ringCalls[0].options.kind, 'completion');

  // 振铃到超时未接听：仍返回 ok/status:'rung'，但 answered:false。
  harness.notifier.ringResult = { answered: false };
  const timedOut = await harness.service.notifyCompletion({
    recipient: '客户',
    result: '已完成。',
  });
  assert.equal(timedOut.ok, true);
  assert.equal(timedOut.status, 'rung');
  assert.equal(timedOut.answered, false);
  assert.equal(harness.tts.texts.length, 0);
});

// 电话确认仅响铃：只提醒回桌面处理，不概述/合成/收音/判定，结果不得当作确认。
test('decisionRingOnly rings without synthesis, LLM, speech validation or a decision', async () => {
  const harness = makeHarness({
    configOverrides: { decisionRingOnly: true, shortSpeechMaxChars: 40 },
    sttTexts: ['同意'],
    llmResponses: [{ decisionId: 'approve', confidence: 0.99 }],
  });
  const longQuestion = 'This is a deliberately long English confirmation question that exceeds the speech limit.';
  const single = await harness.service.askDecision({
    recipient: '客户',
    question: longQuestion,
    agent: AGENT,
  });
  assert.equal(single.ok, true);
  assert.equal(single.status, 'rung');
  assert.equal(single.ringOnly, true);
  assert.equal(single.answered, true);
  assert.equal(single.decision, null);
  assert.equal(single.transcript, '');
  assert.equal('audioCodec' in single, false);
  assert.equal(single.question, longQuestion);
  assert.equal(harness.tts.texts.length, 0);
  assert.equal(harness.stt.calls.length, 0);
  assert.equal(harness.llm.calls.length, 0);
  assert.equal(harness.notifier.converseCalls.length, 0);
  assert.equal(harness.notifier.ringCalls.length, 1);
  assert.equal(harness.notifier.ringCalls[0].options.kind, 'decision');
  const tool = createDecisionTool({ getConfig: () => harness.config, dialogue: harness.service });
  assert.match(tool.description, /decisionRingOnly/);
  assert.match(tool.output.render([], single)[0].text, /仅通过响铃提醒/);
  assert.match(tool.output.render([], single)[0].text, /不能当作同意/);

  // 多题同样只拨一次电话，不生成选择结果；振铃超时仍返回 rung 且 answered:false。
  harness.notifier.ringResult = { answered: false };
  const multiple = await harness.service.askDecisions({
    recipient: '客户',
    questions: [
      { question: '第一题？', options: [{ label: '同意' }, { label: '不同意' }] },
      { question: '第二题？', options: [{ label: '方案 A' }, { label: '方案 B' }] },
    ],
    agent: AGENT,
  });
  assert.equal(multiple.ok, true);
  assert.equal(multiple.status, 'rung');
  assert.equal(multiple.ringOnly, true);
  assert.equal(multiple.answered, false);
  assert.equal(multiple.transcript, '');
  assert.equal(multiple.questions.every((item) => item.transcript === ''), true);
  assert.deepEqual(multiple.decisions, [null, null]);
  assert.equal(multiple.questions.every((item) => item.status === 'not-asked' && item.decision === null), true);
  assert.equal(harness.notifier.ringCalls.length, 2);
  assert.equal(harness.tts.texts.length, 0);
  assert.equal(harness.stt.calls.length, 0);
  assert.equal(harness.llm.calls.length, 0);
  assert.equal(harness.notifier.converseCalls.length, 0);
});

// 审批电话仅响铃：只提醒回电脑处理，不收音、不判定，始终 fail-closed 为 unavailable。
test('approvalRingOnly only rings and never grants or denies', async () => {
  const harness = makeHarness({
    configOverrides: { approvalRingOnly: true },
    sttTexts: ['同意'],
    llmResponses: [{ decisionId: 'allow', confidence: 0.99 }],
  });
  const outcome = await harness.service.askApproval({
    agent: AGENT,
    toolName: 'bash',
    reason: '删除临时文件',
  });
  assert.equal(outcome, 'unavailable');
  assert.equal(harness.notifier.ringCalls.length, 1);
  assert.equal(harness.notifier.ringCalls[0].options.kind, 'approval');
  assert.equal(harness.notifier.converseCalls.length, 0);
  assert.equal(harness.tts.texts.length, 0);
  assert.equal(harness.stt.calls.length, 0);
  assert.equal(harness.llm.calls.length, 0);
});

// 确认问题与完成结果同样在过长或英文为主时先调模型概述/翻译；返回对象保留原始参数，
// 只有口播稿使用概述文本；模型失败时长文案仍按原约定在合成/拨号前报错。
test('decision and completion speech summarize or translate long or English content', async () => {
  const longQuestion = '这是一个需要客户确认并说明关键条件的很长的问题，'.repeat(6);
  const decision = makeHarness({
    sttTexts: ['同意'],
    llmResponses: [
      '确认是否发布新版本？',
      { decisionId: 'approve', confidence: 0.95 },
    ],
  });
  const confirmed = await decision.service.askDecision({
    recipient: '客户',
    question: longQuestion,
    agent: AGENT,
  });
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.question, longQuestion);
  assert.equal(decision.llm.calls.length, 2);
  assert.match(decision.llm.calls[0].system, /简短中文问句/);
  assert.match(decision.llm.calls[0].messages[0].content[0].text, /原始问题/);
  assert.match(decision.tts.texts[0], /确认是否发布新版本/);
  assert.doesNotMatch(decision.tts.texts[0], /这是一个需要客户确认/);

  const completion = makeHarness({
    llmResponses: ['已完成全部四项任务。'],
  });
  const played = await completion.service.notifyCompletion({
    recipient: '客户',
    result: 'Completed all four tasks successfully.',
  });
  assert.equal(played.ok, true);
  assert.equal(played.result, 'Completed all four tasks successfully.');
  assert.match(played.message, /已完成全部四项任务/);
  assert.doesNotMatch(played.message, /Completed all four tasks/);
  assert.equal(completion.llm.calls.length, 1);
  assert.match(completion.llm.calls[0].system, /简短中文说明/);
  assert.equal(completion.notifier.notifyCalls.length, 1);

  const failedSummary = makeHarness({ llmResponses: [new Error('summary down')] });
  await assert.rejects(
    () => failedSummary.service.notifyCompletion({
      recipient: '客户',
      result: '很长的任务结果。'.repeat(30),
    }),
    /太长/,
  );
  assert.equal(failedSummary.notifier.notifyCalls.length, 0);
});

// 审批电话只有明确 allow 映射为 allowed-once、明确 deny 映射为 rejected；
// 两轮静音等无明确结果返回 unavailable，绝不默许。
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
  assert.equal(allow.notifier.converseCalls[0].kind, 'approval');
  assert.match(allow.tts.texts[0], /删除临时文件/);

  const reject = makeHarness({
    sttTexts: ['不同意'],
    llmResponses: [{ decisionId: 'deny', confidence: 0.95 }],
  });
  assert.equal(
    await reject.service.askApproval({ agent: AGENT, toolName: 'bash', reason: '执行操作' }),
    'rejected',
  );

  // 静音没有可分类文本，也不能转换成 allow，最终 fail-closed 为 unavailable。
  const unclear = makeHarness({
    roundReplies: [{ speechDetected: false }, { speechDetected: false }],
  });
  assert.equal(
    await unclear.service.askApproval({ agent: AGENT, toolName: 'bash', reason: '执行操作' }),
    'unavailable',
  );
});

// 过长的中文审批原因先调模型概述成短中文，英文原因先翻译再概述；口播只读概述，
// 模型失败时回退原文裁剪且不影响审批结果映射（仍只认明确同意）。
test('approval phone summarizes or translates long reasons with the DSH model', async () => {
  const longReason = '当前用户指令只要求排查拨号音质问题，未明确授权重新加载插件 include:sip-notify；该操作会改变整个配置文件的插件启用状态并影响所有会话，且会立即对所有正在运行的会话生效，可能中断当前任务。';
  assert.equal(approvalSummaryPlan(minimalConfig(), { toolName: 'plugin_manager', reason: longReason }).needsSummary, true);
  assert.equal(approvalSummaryPlan(minimalConfig(), { toolName: 'bash', reason: '删除临时文件' }).needsSummary, false);
  assert.equal(approvalSummaryPlan(minimalConfig(), { toolName: 'bash', reason: 'Delete temporary files in the workspace' }).needsSummary, true);
  assert.equal(approvalReasonText({ displayReason: { en: 'Delete file' } }), 'Delete file');
  assert.equal(parseApprovalSummary('```\n“重新加载插件。”\n```', 20), '重新加载插件。');
  assert.match(buildApprovalSummaryInput({ toolName: 'bash', reason: 'rm -rf tmp', maxChars: 30 }), /不超过 30 个字符/);

  const summarized = makeHarness({
    sttTexts: ['同意'],
    llmResponses: [
      '重新加载电话插件，会影响所有会话。',
      { decisionId: 'allow', confidence: 0.95 },
    ],
  });
  assert.equal(
    await summarized.service.askApproval({ agent: AGENT, toolName: 'plugin_manager', reason: longReason }),
    'allowed-once',
  );
  assert.equal(summarized.llm.calls.length, 2);
  assert.match(summarized.llm.calls[0].system, /概述|摘要/);
  assert.match(summarized.llm.calls[0].messages[0].content[0].text, /当前用户指令只要求排查/);
  assert.match(summarized.tts.texts[0], /重新加载电话插件，会影响所有会话/);
  assert.doesNotMatch(summarized.tts.texts[0], /当前用户指令只要求/);

  const translated = makeHarness({
    sttTexts: ['同意'],
    llmResponses: [
      '删除工作区里的临时文件',
      { decisionId: 'allow', confidence: 0.95 },
    ],
  });
  assert.equal(
    await translated.service.askApproval({
      agent: AGENT,
      toolName: 'bash',
      reason: 'Delete temporary files in the workspace',
    }),
    'allowed-once',
  );
  assert.equal(translated.llm.calls.length, 2);
  assert.match(translated.tts.texts[0], /删除工作区里的临时文件/);
  assert.doesNotMatch(translated.tts.texts[0], /Delete temporary files/);

  const fallback = makeHarness({
    sttTexts: ['同意'],
    llmResponses: [
      new Error('summary model down'),
      { decisionId: 'allow', confidence: 0.95 },
    ],
  });
  assert.equal(
    await fallback.service.askApproval({ agent: AGENT, toolName: 'plugin_manager', reason: longReason }),
    'allowed-once',
  );
  assert.equal(fallback.llm.calls.length, 2);
  assert.match(fallback.tts.texts[0], /当前用户指令只要求排查/);
  assert.match(fallback.tts.texts[0], /…/);
});

// 审批电话桥在关闭时立即 next() 委托桌面；开启但桌面在宽限期内给出终态时，
// 桌面结果直接胜出且不会调用 askApproval。
test('approval phone bridge stays out of the way when disabled or answered on desktop', async () => {
  let nextCalls = 0;
  let askCalls = 0;
  const disabled = createApprovalPhoneHandler({
    // 关闭审批电话：即使宽限期为 0 也只会委托 next()，不应进入电话路径。
    getConfig: () => ({ approvalPhoneEnabled: false, approvalPhoneDelayMs: 0 }),
    // 若逻辑错误地调用电话路径会累加计数并返回允许，供后续断言未调用。
    askApproval: async () => {
      askCalls += 1;
      return 'allowed-once';
    },
    // 当前没有其它外呼，忙标志不影响本用例的关闭分支。
    isBusy: () => false,
  });
  // 关闭时完全不介入，桌面结果原样返回。
  assert.equal(await disabled({}, async () => {
    nextCalls += 1;
    return 'rejected';
  }), 'rejected');
  assert.equal(nextCalls, 1);
  assert.equal(askCalls, 0);

  nextCalls = 0;
  // 宽限期 100 ms 足够桌面先返回，电话路径必须保持未触发。
  const desktopWins = createApprovalPhoneHandler({
    // 开启审批电话并留出较长宽限期，让桌面应答先完成并成为终态。
    getConfig: () => ({ approvalPhoneEnabled: true, approvalPhoneDelayMs: 100 }),
    // 电话路径若被触发就计数并返回允许；测试断言它完全没有执行。
    askApproval: async () => {
      askCalls += 1;
      return 'allowed-once';
    },
    // 无并发外呼，排除忙线分支干扰桌面优先断言。
    isBusy: () => false,
  });
  assert.equal(await desktopWins({}, async () => {
    nextCalls += 1;
    return 'allowed-once';
  }), 'allowed-once');
  assert.equal(nextCalls, 1);
  assert.equal(askCalls, 0);
});

// 电话仅在宽限期结束且桌面返回 unavailable 后拨出一次；电话的 allowed-once 原样映射，
// 请求结束后通过 signal 中止电话侧后续工作。
test('approval phone bridge calls only after the grace period and maps one-shot outcomes', async () => {
  let askCalls = 0;
  let askSignal;
  const handler = createApprovalPhoneHandler({
    // 开启电话并设很短的宽限期，让测试观察到宽限期后才调用 askApproval。
    getConfig: () => ({ approvalPhoneEnabled: true, approvalPhoneDelayMs: 5 }),
    // 记录电话调用次数与内部 signal，用于断言一次拨号及结束后中止信号。
    askApproval: async (request, signal) => {
      askCalls += 1;
      askSignal = signal;
      return 'allowed-once';
    },
    // 无其它外呼，允许宽限期结束后走电话分支。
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

// 电话返回 unavailable（失败）时不能抢先把 Promise 解析掉；宽限期后仍要等待桌面答案，
// 桌面迟到返回 rejected 才是最终结果。
test('approval phone bridge waits through a failed phone call for a desktop answer', async () => {
  let resolveDesktop;
  const desktop = new Promise((resolve) => {
    resolveDesktop = resolve;
  });
  let askCalls = 0;
  const handler = createApprovalPhoneHandler({
    // 开启电话且宽限期极短，电话会很快返回 unavailable，但不应提前结束请求。
    getConfig: () => ({ approvalPhoneEnabled: true, approvalPhoneDelayMs: 1 }),
    // 模拟电话失败：返回 unavailable，用于验证仍需等待桌面最终答案。
    askApproval: async () => {
      askCalls += 1;
      return 'unavailable';
    },
    // 当前没有其它外呼，确保等待源于电话失败而非忙线让位。
    isBusy: () => false,
  });
  const promise = handler({}, () => desktop);
  let settled = false;
  promise.then(() => { settled = true; });
  // 留出宽限期与电话返回的时间，观察电话失败不能提前结束等待。
  await wait(20);
  assert.equal(askCalls, 1);
  assert.equal(settled, false, 'a failed phone answer must not steal a still-pending desktop decision');
  // 桌面随后明确拒绝：失败的电话不得把最终结果改写成放行或 unavailable。
  resolveDesktop('rejected');
  assert.equal(await promise, 'rejected');
});

// 外部信号中止时立即返回 cancelled 且不拨电话；电话忙时 fail-closed 为 unavailable，
// 即使电话实现会返回放行也不能被调用。
test('approval phone bridge returns cancelled on abort and fails closed when the phone is busy', async () => {
  const abortController = new AbortController();
  let askCalls = 0;
  const aborted = createApprovalPhoneHandler({
    // 开启电话但给足宽限期，确保测试在中止发生时电话尚未被触发。
    getConfig: () => ({ approvalPhoneEnabled: true, approvalPhoneDelayMs: 100 }),
    // 记录误触发次数并返回允许，断言取消时不拨号。
    askApproval: async () => {
      askCalls += 1;
      return 'allowed-once';
    },
    // 取消路径与忙标志无关，设为空闲以避免混淆。
    isBusy: () => false,
  });
  const abortPromise = aborted({ signal: abortController.signal }, () => new Promise(() => {}));
  // 宽限期内中止请求应立即取消，不能等定时器到期再尝试拨号。
  abortController.abort();
  assert.equal(await abortPromise, 'cancelled');
  assert.equal(askCalls, 0);

  // 并发闸门忙时放弃电话兜底：既不并发拨号，也不把忙线当成同意。
  const busy = createApprovalPhoneHandler({
    // 开启电话且宽限期极短；核心是下面的 isBusy 为 true。
    getConfig: () => ({ approvalPhoneEnabled: true, approvalPhoneDelayMs: 1 }),
    // 若忙线时仍拨号会返回 allowed-once，用来证明忙线时绝不调用。
    askApproval: async () => {
      askCalls += 1;
      return 'allowed-once';
    },
    // 模拟已有其它外呼占用 SIP 栈，此时电话桥必须 fail-closed 为 unavailable。
    isBusy: () => true,
  });
  assert.equal(await busy({}, async () => 'unavailable'), 'unavailable');
  assert.equal(askCalls, 0);
});

// 电话给出终态后，交给下游（DSH 转发到浏览器审批 UI）的请求 signal 必须被中止，
// 桌面待审批提示才会自动消失；原始执行 signal 不能被中止（工具调用还要继续）。
// 电话未定论（unavailable）时不得撤回桌面提示，继续等桌面回答。
test('approval phone bridge withdraws a pending desktop prompt after a phone decision', async () => {
  const external = new AbortController();
  const handler = createApprovalPhoneHandler({
    // 开启审批电话并设极短宽限期，桌面一直无人回答，最终由电话给出终态。
    getConfig: () => ({ approvalPhoneEnabled: true, approvalPhoneDelayMs: 1 }),
    // 模拟电话明确同意：这是终态，应结束请求并撤回桌面提示。
    askApproval: async () => 'allowed-once',
    // 无其它外呼，排除忙线分支干扰。
    isBusy: () => false,
  });
  const request = { signal: external.signal };
  let forwardedSignal;
  let desktopWithdrawn = false;
  // 模拟 DSH 的远端转发监听器：它捕获 request.signal 并一直等它中止，
  // 相当于浏览器上的审批弹窗尚未被用户点击。
  const pendingDesktop = () => new Promise((_resolve, reject) => {
    forwardedSignal = request.signal;
    const withdraw = () => {
      desktopWithdrawn = true;
      reject(new Error('desktop approval withdrawn'));
    };
    if (forwardedSignal.aborted) {
      withdraw();
      return;
    }
    forwardedSignal.addEventListener('abort', withdraw, { once: true });
  });
  const outcome = await handler(request, pendingDesktop);
  assert.equal(outcome, 'allowed-once');
  assert.ok(forwardedSignal, 'downstream listener must receive request.signal');
  assert.notEqual(forwardedSignal, external.signal, 'downstream gets a bridge-controlled derived signal');
  assert.equal(forwardedSignal.aborted, true, 'pending desktop approval is withdrawn after the phone decides');
  assert.equal(desktopWithdrawn, true);
  assert.equal(external.signal.aborted, false, 'the tool execution signal must stay live');

  // 电话未取得明确结果时不能关闭桌面提示：继续等桌面作答，桌面拒绝后终止。
  const external2 = new AbortController();
  let releaseDesktop;
  const desktopAnswer = new Promise((resolve) => { releaseDesktop = resolve; });
  let forwarded2;
  const handler2 = createApprovalPhoneHandler({
    // 开启审批电话并设极短宽限期，让电话先返回 unavailable。
    getConfig: () => ({ approvalPhoneEnabled: true, approvalPhoneDelayMs: 1 }),
    // 模拟电话不明确/失败：不是终态，不能抢先用 unavailable 结束请求。
    askApproval: async () => 'unavailable',
    // 无其它外呼，排除忙线分支干扰。
    isBusy: () => false,
  });
  const request2 = { signal: external2.signal };
  const pending = handler2(request2, () => {
    forwarded2 = request2.signal;
    return desktopAnswer;
  });
  await wait(20);
  assert.equal(forwarded2.aborted, false, 'an unclear phone attempt must leave the desktop prompt open');
  releaseDesktop('rejected');
  assert.equal(await pending, 'rejected');
  assert.equal(forwarded2.aborted, true);
  assert.equal(external2.signal.aborted, false, 'desktop rejection must not abort the tool execution signal');

  // 关闭审批电话时完全不改写请求：下游拿到原始 signal。
  const original = new AbortController();
  const disabledRequest = { signal: original.signal };
  const disabled = createApprovalPhoneHandler({
    // 关闭审批电话：直接委托 next()，不参与撤回逻辑。
    getConfig: () => ({ approvalPhoneEnabled: false, approvalPhoneDelayMs: 0 }),
    // 若逻辑错误地调用电话路径会返回允许，用于证明关闭时不拨号。
    askApproval: async () => 'allowed-once',
    // 关闭分支与忙标志无关。
    isBusy: () => false,
  });
  let forwarded;
  assert.equal(await disabled(disabledRequest, async () => {
    forwarded = disabledRequest.signal;
    return 'rejected';
  }), 'rejected');
  assert.equal(forwarded, original.signal, 'disabled bridge must not replace request.signal');
});

// 提问电话桥：关闭、配置无效、任一题多选/无选项/超限选项/intent/非法选项（包括多题
// 请求中只有一题不合法），整份请求都必须原样委托 next()，不得改写 signal 或拨号。
test('question phone bridge stays out of the way when disabled or not phone-answerable', async () => {
  let askCalls = 0;
  const desktopAnswer = { answers: [{ id: 'q1', selected: ['A'] }] };
  const disabled = createQuestionPhoneHandler({
    getConfig: () => ({ decisionEnabled: false, decisionPhoneDelayMs: 0 }),
    askDecision: async () => {
      askCalls += 1;
      return { status: 'confirmed', decision: { id: 'option_1', label: 'A' } };
    },
    isBusy: () => false,
  });
  const original = new AbortController();
  const disabledRequest = { ...makeQuestionRequest(), signal: original.signal };
  let forwarded;
  assert.equal(await disabled(disabledRequest, async () => {
    forwarded = disabledRequest.signal;
    return desktopAnswer;
  }), desktopAnswer);
  assert.equal(forwarded, original.signal);
  assert.equal(askCalls, 0);

  const badConfig = createQuestionPhoneHandler({
    getConfig: () => {
      throw new Error('bad config');
    },
    askDecision: async () => {
      askCalls += 1;
    },
  });
  assert.equal(await badConfig(makeQuestionRequest(), async () => desktopAnswer), desktopAnswer);
  assert.equal(askCalls, 0);

  const variants = [
    {
      questions: [
        { id: 'q1', question: '第一题', options: [{ label: 'A' }, { label: 'B' }] },
        { id: 'q2', question: '第二题', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true },
      ],
    },
    {
      questions: [
        { id: 'q1', question: '第一题', options: [{ label: 'A' }, { label: 'B' }] },
        { id: 'q1', question: '第二题', options: [{ label: 'A' }, { label: 'B' }] },
      ],
    },
    makeQuestionRequest({ multiSelect: true }),
    makeQuestionRequest({ options: undefined }),
    makeQuestionRequest({ options: [{ label: '只有一项' }] }),
    makeQuestionRequest({ options: Array.from({ length: 7 }, (_, index) => ({ label: `选项${index + 1}` })) }),
    makeQuestionRequest({ intent: { kind: 'plan-review', approve: 'A', detail: 'plan' } }),
    makeQuestionRequest({ options: [{ label: 'A' }, { label: 'A' }] }),
    makeQuestionRequest({ options: [{ label: 'A'.repeat(61) }, { label: 'B' }] }),
  ];
  const enabled = createQuestionPhoneHandler({
    getConfig: () => ({ decisionEnabled: true, decisionPhoneDelayMs: 0 }),
    askDecision: async () => {
      askCalls += 1;
      return { status: 'confirmed', decision: { id: 'option_1', label: 'A' } };
    },
    isBusy: () => false,
  });
  for (const variant of variants) {
    const controller = new AbortController();
    const current = { ...variant, signal: controller.signal };
    let seen;
    assert.equal(await enabled(current, async () => {
      seen = current.signal;
      return desktopAnswer;
    }), desktopAnswer);
    assert.equal(seen, controller.signal, 'non-phone request must not have its signal replaced');
  }
  assert.equal(askCalls, 0);
});

// 提问电话桥：宽限期内桌面作答时直接采用桌面答案，定时器清理后不拨号。
test('question phone bridge lets a desktop answer win before the grace period', async () => {
  let askCalls = 0;
  const external = new AbortController();
  const request = { ...makeQuestionRequest(), signal: external.signal };
  const desktopAnswer = { answers: [{ id: 'q1', selected: ['A'] }] };
  const handler = createQuestionPhoneHandler({
    getConfig: () => ({ decisionEnabled: true, decisionPhoneDelayMs: 40 }),
    askDecision: async () => {
      askCalls += 1;
      return { status: 'confirmed', decision: { id: 'option_1', label: 'A' } };
    },
    isBusy: () => false,
  });
  let forwarded;
  const result = await handler(request, async () => {
    forwarded = request.signal;
    return desktopAnswer;
  });
  assert.equal(result, desktopAnswer);
  assert.notEqual(forwarded, external.signal);
  assert.equal(forwarded.aborted, true);
  assert.equal(request.signal, external.signal, 'request signal is restored after settlement');
  assert.equal(external.signal.aborted, false);
  await wait(60);
  assert.equal(askCalls, 0);
});

// 提问电话桥：宽限期后拨号，明确选中的选项必须精确回填为 DSH 原始 label，
// 同时中止交给下游的派生 signal 以撤回桌面提问卡，原始执行 signal 不中止。
test('question phone bridge calls after grace and feeds the chosen option back to DSH', async () => {
  const external = new AbortController();
  const request = {
    ...makeQuestionRequest({ options: [{ label: '方案 A' }, { label: '方案 B' }] }),
    signal: external.signal,
    agent: AGENT,
  };
  const calls = [];
  let forwarded;
  let withdrawn = false;
  const handler = createQuestionPhoneHandler({
    getConfig: () => ({ decisionEnabled: true, decisionPhoneDelayMs: 5 }),
    askDecision: async (input) => {
      calls.push(input);
      return {
        ok: true,
        status: 'confirmed',
        decision: { id: 'option_2', label: '方案 B', confidence: 0.9 },
      };
    },
    isBusy: () => false,
  });
  const answer = await handler(request, () => {
    forwarded = request.signal;
    return new Promise((resolve, reject) => {
      const withdraw = () => {
        withdrawn = true;
        reject(new Error('desktop question withdrawn'));
      };
      if (forwarded.aborted) {
        withdraw();
      } else {
        forwarded.addEventListener('abort', withdraw, { once: true });
      }
    });
  });
  assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['方案 B'] }] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].question, '请选择测试选项');
  assert.equal(calls[0].agent, AGENT);
  assert.deepEqual(calls[0].options.map((option) => ({ id: option.id, label: option.label })), [
    { id: 'option_1', label: '方案 A' },
    { id: 'option_2', label: '方案 B' },
  ]);
  assert.equal(calls[0].signal.aborted, true, 'phone signal is aborted on settlement');
  assert.equal(forwarded.aborted, true);
  assert.equal(request.signal, external.signal, 'request signal is restored after settlement');
  assert.equal(withdrawn, true);
  assert.equal(external.signal.aborted, false);
});

// 提问电话桥：仅响铃只负责提醒，不能代替桌面作答，也不能撤回仍在等待的桌面提问卡；
// 桌面之后作答仍正常返回，桌面无应答者时则按桌面错误收尾，不能永久悬挂。
test('question phone bridge ring-only keeps the desktop question pending', async () => {
  const external = new AbortController();
  const request = { ...makeQuestionRequest(), signal: external.signal };
  let ringCalls = 0;
  let forwarded;
  let releaseDesktop;
  const desktopPromise = new Promise((resolve) => {
    releaseDesktop = resolve;
  });
  const handler = createQuestionPhoneHandler({
    getConfig: () => ({ decisionEnabled: true, decisionPhoneDelayMs: 1 }),
    askDecision: async () => {
      ringCalls += 1;
      return { ok: true, status: 'rung', ringOnly: true, answered: true, decision: null };
    },
    isBusy: () => false,
  });
  const pending = handler(request, () => {
    forwarded = request.signal;
    return desktopPromise;
  });
  await wait(30);
  assert.equal(ringCalls, 1);
  assert.equal(forwarded.aborted, false, 'ring-only must not withdraw the desktop prompt');
  assert.notEqual(request.signal, external.signal, 'request keeps the bridge signal while pending');
  releaseDesktop({ answers: [{ id: 'q1', selected: ['A'] }] });
  const answer = await pending;
  assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['A'] }] });
  assert.equal(forwarded.aborted, true);
  assert.equal(request.signal, external.signal, 'request signal is restored after desktop answers');
  assert.equal(external.signal.aborted, false);

  // 桌面此前已报错（无可用应答者）：响铃后按桌面错误收尾，不悬挂也不伪造答案。
  let ringCalls2 = 0;
  const handler2 = createQuestionPhoneHandler({
    getConfig: () => ({ decisionEnabled: true, decisionPhoneDelayMs: 1 }),
    askDecision: async () => {
      ringCalls2 += 1;
      return { ok: true, status: 'rung', ringOnly: true, answered: false, decision: null };
    },
    isBusy: () => false,
  });
  await assert.rejects(
    handler2(makeQuestionRequest(), async () => {
      throw new Error('no user-questions answerer');
    }),
    /no user-questions answerer/,
  );
  assert.equal(ringCalls2, 1);
});

// 提问电话桥：一次请求包含多道单选时只调用一次 askDecisions()，在同一通电话里逐题
// 询问后按原题顺序回填各自的原始选项 label；桌面派生 signal 被中止以撤回提问卡。
test('question phone bridge asks multiple questions in one call and returns all original labels', async () => {
  const external = new AbortController();
  const request = {
    questions: [
      { id: 'q1', question: '第一题选哪个方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] },
      { id: 'q2', question: '第二题选哪个尺码？', options: [{ label: '小号' }, { label: '中号' }, { label: '大号' }] },
    ],
    signal: external.signal,
    agent: AGENT,
  };
  const batchCalls = [];
  let singleCalls = 0;
  let forwarded;
  let withdrawn = false;
  const handler = createQuestionPhoneHandler({
    getConfig: () => ({ decisionEnabled: true, decisionPhoneDelayMs: 5 }),
    askDecision: async () => {
      singleCalls += 1;
      throw new Error('single-question path must not be used for a multi-question request');
    },
    askDecisions: async (input) => {
      batchCalls.push(input);
      return {
        ok: true,
        status: 'confirmed',
        decisions: [
          { id: 'option_2', label: '方案 B', confidence: 0.9 },
          { id: 'option_3', label: '大号', confidence: 0.9 },
        ],
      };
    },
    isBusy: () => false,
  });
  const answer = await handler(request, () => {
    forwarded = request.signal;
    return new Promise((resolve, reject) => {
      const withdraw = () => {
        withdrawn = true;
        reject(new Error('desktop question withdrawn'));
      };
      if (forwarded.aborted) {
        withdraw();
      } else {
        forwarded.addEventListener('abort', withdraw, { once: true });
      }
    });
  });
  assert.deepEqual(answer, {
    answers: [
      { id: 'q1', selected: ['方案 B'] },
      { id: 'q2', selected: ['大号'] },
    ],
  });
  assert.equal(singleCalls, 0);
  assert.equal(batchCalls.length, 1, 'multi-question request must dial exactly once');
  assert.equal(batchCalls[0].agent, AGENT);
  assert.deepEqual(batchCalls[0].questions.map((question) => question.question), [
    '第一题选哪个方案？',
    '第二题选哪个尺码？',
  ]);
  assert.deepEqual(batchCalls[0].questions[0].options.map(({ id, label }) => ({ id, label })), [
    { id: 'option_1', label: '方案 A' },
    { id: 'option_2', label: '方案 B' },
  ]);
  assert.deepEqual(batchCalls[0].questions[1].options.map(({ id, label }) => ({ id, label })), [
    { id: 'option_1', label: '小号' },
    { id: 'option_2', label: '中号' },
    { id: 'option_3', label: '大号' },
  ]);
  assert.equal(batchCalls[0].signal.aborted, true, 'phone signal is aborted on settlement');
  assert.equal(forwarded.aborted, true);
  assert.equal(withdrawn, true);
  assert.equal(request.signal, external.signal, 'request signal is restored after settlement');
  assert.equal(external.signal.aborted, false);
});

// Host 装配：registerQuestionBridge 必须把多题请求接到 DialogueService.askDecisions()，
// 而不是回退到单题 askDecision() 或按题多次拨号。
test('registerQuestionBridge wires multi-question requests to askDecisions', async () => {
  const listeners = [];
  const ctx = {
    on(event, handler, options) {
      listeners.push({ event, handler, options });
      return () => {};
    },
    effect(callback) {
      callback();
    },
  };
  let batchCalls = 0;
  const dialogue = {
    askDecision: async () => {
      throw new Error('single-question path must not be used for a multi-question request');
    },
    askDecisions: async (input) => {
      batchCalls += 1;
      assert.deepEqual(input.questions.map((question) => question.question), [
        '第一题选哪个方案？',
        '第二题选哪个尺码？',
      ]);
      return {
        ok: true,
        status: 'confirmed',
        decisions: [
          { id: 'option_1', label: '方案 A' },
          { id: 'option_2', label: '中号' },
        ],
      };
    },
  };
  registerQuestionBridge(ctx, {
    getConfig: () => ({ decisionEnabled: true, decisionPhoneDelayMs: 1 }),
    dialogue,
    notifier: { busy: false },
    log: () => {},
  });
  assert.equal(listeners.length, 1);
  assert.equal(listeners[0].event, 'user-questions/request');
  const answer = await listeners[0].handler({
    questions: [
      { id: 'q1', question: '第一题选哪个方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] },
      { id: 'q2', question: '第二题选哪个尺码？', options: [{ label: '小号' }, { label: '中号' }, { label: '大号' }] },
    ],
  }, async () => {
    throw new Error('no desktop answerer accepted the request');
  });
  assert.deepEqual(answer, {
    answers: [
      { id: 'q1', selected: ['方案 A'] },
      { id: 'q2', selected: ['中号'] },
    ],
  });
  assert.equal(batchCalls, 1);
});

// 多题结果不完整、选项对不上或抛错时整份请求以错误结束，不返回部分答案、不猜测选项；
// 失败后同样撤回桌面提问卡并恢复原始执行 signal。
test('question phone bridge rejects partial or mismatched multi-question phone results', async () => {
  const cases = [
    {
      result: {
        ok: true,
        status: 'unclear',
        decisions: [{ id: 'option_1', label: '方案 A' }, null],
      },
      pattern: /未得到全部问题的明确选项/,
    },
    {
      result: {
        ok: false,
        status: 'error',
        error: '第二题线路失败',
        decisions: [{ id: 'option_1', label: '方案 A' }, null],
      },
      pattern: /电话确认失败：第二题线路失败/,
    },
    {
      result: {
        ok: true,
        status: 'confirmed',
        decisions: [{ id: 'option_1', label: '方案 A' }],
      },
      pattern: /无法对应/,
    },
    {
      result: {
        ok: true,
        status: 'confirmed',
        decisions: [
          { id: 'option_1', label: '方案 A' },
          { id: 'option_1', label: '错误标签' },
        ],
      },
      pattern: /无法对应/,
    },
    { error: new Error('multi exploded'), pattern: /multi exploded/ },
  ];
  for (const item of cases) {
    const external = new AbortController();
    const request = {
      questions: [
        { id: 'q1', question: '第一题选哪个方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] },
        { id: 'q2', question: '第二题选哪个尺码？', options: [{ label: '小号' }, { label: '中号' }, { label: '大号' }] },
      ],
      signal: external.signal,
    };
    let forwarded;
    let withdrawn = false;
    const handler = createQuestionPhoneHandler({
      getConfig: () => ({ decisionEnabled: true, decisionPhoneDelayMs: 1 }),
      askDecision: async () => {
        throw new Error('single-question path must not be used for a multi-question request');
      },
      askDecisions: async () => {
        if (item.error) {
          throw item.error;
        }
        return item.result;
      },
      isBusy: () => false,
    });
    await assert.rejects(handler(request, () => {
      forwarded = request.signal;
      return new Promise((resolve, reject) => {
        const withdraw = () => {
          withdrawn = true;
          reject(new Error('desktop question withdrawn'));
        };
        if (forwarded.aborted) {
          withdraw();
        } else {
          forwarded.addEventListener('abort', withdraw, { once: true });
        }
      });
    }), item.pattern);
    assert.equal(forwarded.aborted, true);
    assert.equal(withdrawn, true);
    assert.equal(request.signal, external.signal, 'request signal is restored even on failure');
    assert.equal(external.signal.aborted, false, 'failure must not look like user cancellation');
  }
});

// 提问电话桥：unclear、电话错误、异常和无法对应的选项都只能以错误结束，
// 不得伪造答案；结束后同样撤回桌面提问卡且不中止原始执行 signal。
test('question phone bridge never fabricates an answer from unclear or failed calls', async () => {
  const cases = [
    { result: { ok: true, status: 'unclear', decision: null }, pattern: /未得到明确选项/ },
    { result: { ok: false, status: 'error', error: '线路失败', decision: null }, pattern: /电话确认失败：线路失败/ },
    {
      result: { ok: true, status: 'confirmed', decision: { id: 'option_2', label: '错误标签' } },
      pattern: /无法对应/,
    },
    { error: new Error('call exploded'), pattern: /call exploded/ },
  ];
  for (const item of cases) {
    const external = new AbortController();
    const request = { ...makeQuestionRequest(), signal: external.signal };
    let forwarded;
    let withdrawn = false;
    const handler = createQuestionPhoneHandler({
      getConfig: () => ({ decisionEnabled: true, decisionPhoneDelayMs: 1 }),
      askDecision: async () => {
        if (item.error) {
          throw item.error;
        }
        return item.result;
      },
      isBusy: () => false,
    });
    await assert.rejects(handler(request, () => {
      forwarded = request.signal;
      return new Promise((resolve, reject) => {
        const withdraw = () => {
          withdrawn = true;
          reject(new Error('desktop question withdrawn'));
        };
        if (forwarded.aborted) {
          withdraw();
        } else {
          forwarded.addEventListener('abort', withdraw, { once: true });
        }
      });
    }), item.pattern);
    assert.equal(forwarded.aborted, true);
    assert.equal(request.signal, external.signal, 'request signal is restored even on failure');
    assert.equal(external.signal.aborted, false, 'failure must not look like user cancellation');
    assert.equal(withdrawn, true);
    assert.equal(external.signal.aborted, false);
  }
});

// 提问电话桥：电话进行中桌面先作答时取消电话并采用桌面答案，迟到电话结果不得覆盖。
test('question phone bridge cancels the call when desktop answers during the call', async () => {
  const external = new AbortController();
  const request = { ...makeQuestionRequest(), signal: external.signal };
  let phoneSignal;
  let phoneAborted = false;
  let started;
  const startedPromise = new Promise((resolve) => {
    started = resolve;
  });
  let releaseDesktop;
  const desktopPromise = new Promise((resolve) => {
    releaseDesktop = resolve;
  });
  let forwarded;
  const handler = createQuestionPhoneHandler({
    getConfig: () => ({ decisionEnabled: true, decisionPhoneDelayMs: 1 }),
    askDecision: async (input) => {
      phoneSignal = input.signal;
      started();
      return new Promise((resolve) => {
        const onAbort = () => {
          phoneAborted = true;
          resolve({ ok: false, status: 'error', error: 'cancelled' });
        };
        if (input.signal.aborted) {
          onAbort();
        } else {
          input.signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    },
    isBusy: () => false,
  });
  const pending = handler(request, () => {
    forwarded = request.signal;
    return desktopPromise;
  });
  await startedPromise;
  releaseDesktop({ answers: [{ id: 'q1', selected: ['A'] }] });
  const answer = await pending;
  assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['A'] }] });
  assert.equal(phoneSignal.aborted, true);
  assert.equal(phoneAborted, true);
  assert.equal(forwarded.aborted, true);
  assert.equal(request.signal, external.signal, 'request signal is restored after desktop wins');
  assert.equal(external.signal.aborted, false);
});

// 提问电话桥：桌面没有应答者（next 立即拒绝）时仍按宽限期尝试电话；
// 外部取消则在宽限期内直接结束且不拨号。
test('question phone bridge still calls without a desktop answerer and aborts cleanly', async () => {
  let askCalls = 0;
  const handler = createQuestionPhoneHandler({
    getConfig: () => ({ decisionEnabled: true, decisionPhoneDelayMs: 1 }),
    askDecision: async () => {
      askCalls += 1;
      return { ok: true, status: 'confirmed', decision: { id: 'option_1', label: 'A', confidence: 0.9 } };
    },
    isBusy: () => false,
  });
  const answer = await handler(makeQuestionRequest(), async () => {
    throw new Error('no user-questions answerer accepted the request');
  });
  assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['A'] }] });
  assert.equal(askCalls, 1);

  const external = new AbortController();
  const cancelled = { ...makeQuestionRequest(), signal: external.signal };
  let forwarded;
  let askCalls2 = 0;
  const handler2 = createQuestionPhoneHandler({
    getConfig: () => ({ decisionEnabled: true, decisionPhoneDelayMs: 100 }),
    askDecision: async () => {
      askCalls2 += 1;
      return { ok: true, status: 'confirmed', decision: { id: 'option_1', label: 'A' } };
    },
    isBusy: () => false,
  });
  const pending = handler2(cancelled, () => {
    forwarded = cancelled.signal;
    return new Promise((resolve, reject) => {
      const withdraw = () => reject(new Error('desktop question withdrawn'));
      if (forwarded.aborted) {
        withdraw();
      } else {
        forwarded.addEventListener('abort', withdraw, { once: true });
      }
    });
  });
  await wait(5);
  external.abort(new Error('tool cancelled'));
  await assert.rejects(pending, /tool cancelled/);
  assert.equal(askCalls2, 0);
  assert.equal(forwarded.aborted, true);
});

// 提问电话桥：宽限期到期时线路忙则不拨号、不排队，把决定权交还桌面；
// 桌面已有错误（例如无应答者）时以该错误收尾，不能让问题永久悬挂。
test('question phone bridge yields to desktop when the phone line is busy', async () => {
  let askCalls = 0;
  const external = new AbortController();
  const request = { ...makeQuestionRequest(), signal: external.signal };
  let forwarded;
  let releaseDesktop;
  const desktopPromise = new Promise((resolve) => {
    releaseDesktop = resolve;
  });
  const handler = createQuestionPhoneHandler({
    getConfig: () => ({ decisionEnabled: true, decisionPhoneDelayMs: 1 }),
    askDecision: async () => {
      askCalls += 1;
      return { ok: true, status: 'confirmed', decision: { id: 'option_1', label: 'A' } };
    },
    isBusy: () => true,
  });
  const pending = handler(request, () => {
    forwarded = request.signal;
    return desktopPromise;
  });
  await wait(20);
  assert.equal(askCalls, 0);
  assert.equal(forwarded.aborted, false, 'busy line must leave the desktop question open');
  releaseDesktop({ answers: [{ id: 'q1', selected: ['B'] }] });
  assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['B'] }] });
  assert.equal(forwarded.aborted, true);
  assert.equal(request.signal, external.signal, 'request signal is restored after busy fallback');
  assert.equal(external.signal.aborted, false);

  const handler2 = createQuestionPhoneHandler({
    getConfig: () => ({ decisionEnabled: true, decisionPhoneDelayMs: 1 }),
    askDecision: async () => {
      askCalls += 1;
      return { ok: true, status: 'confirmed', decision: { id: 'option_1', label: 'A' } };
    },
    isBusy: () => true,
  });
  await assert.rejects(handler2(makeQuestionRequest(), async () => {
    throw new Error('no user-questions answerer accepted the request');
  }), /no user-questions answerer accepted the request/);
  assert.equal(askCalls, 0);
});
