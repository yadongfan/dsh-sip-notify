// AI 客户接待集成单测：用假 SIP Dialog / TTS / STT / LLM 走通“自动接听→多轮→概要→会话落盘与记忆注入”。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { chatComplete, turnsToMessages } from '../lib/ai/reception/chat.js';
import { isHangupIntent } from '../lib/ai/reception/hangup-intent.js';
import { OwnerAgentSession, summarizeAgentEvents } from '../lib/ai/reception/owner-agent.js';
import { AiReceptionService } from '../lib/ai/reception/reception.js';
import { AiSessionStore, findCall } from '../lib/ai/reception/session-store.js';
import { isLikelyIncompleteUtterance, mergeTranscripts } from '../lib/ai/reception/endpointing.js';
import { captureReply } from '../lib/telephony/media/reply-capture.js';
import { getHoldMusicPcm8k, HOLD_MUSIC_SLICE_BYTES } from '../lib/telephony/media/hold-audio.js';

class FakeDialog extends EventEmitter {
  constructor() {
    super();
    this.state = 'active';
    this.sent = [];
  }

  // 回归保护：AI 语音不能走 vendored Dialog.sendAudioPaced（相对 setTimeout 在 Windows
  // 上每帧约 31 ms，会把语音拉长）；必须由 SipNotifier 的绝对时钟节拍器发送。
  async sendAudioPaced() {
    throw new Error('AI 语音不应调用 Dialog.sendAudioPaced。');
  }

  afterFirstSpeech() {
    // 第一次问候语播完后模拟对方说话：连续 8 帧高电平 PCM（约 160 ms）足以触发 VAD。
    if (this.state !== 'active') return;
    for (let i = 0; i < 8; i += 1) {
      const frame = Buffer.alloc(320, 0x40);
      this.emit('audio', frame, { payloadType: 0 });
    }
  }
}

function fakeCtx({ onSystem, sttTexts = null, replyTexts = null } = {}) {
  const pcm = Buffer.alloc(320, 0x01);
  const ttsTexts = [];
  let sttIndex = 0;
  const tts = {
    resolve: (args = {}) => {
      ttsTexts.push(String(args?.text ?? ''));
      return { provider: { info: { audio: { encoding: 'pcm-s16le', sampleRate: 8000 } } } };
    },
    async *synthesize() {
      yield pcm;
    },
  };
  const stt = {
    resolve: () => ({}),
    async transcribe() {
      const defaultText = '我明天下午想请你们来修空调，不急，回这个电话就行。';
      const text = sttTexts ? sttTexts[Math.min(sttIndex, sttTexts.length - 1)] : defaultText;
      sttIndex += 1;
      return { text };
    },
  };
  let calls = 0;
  let replyIndex = 0;
  const requests = [];
  const llm = {
    listProviders: () => [{ id: 'p' }],
    stream(args) {
      if (typeof onSystem === 'function') onSystem(args.system || '');
      calls += 1;
      requests.push(args);
      const memoryOrganize = String(args.system || '').includes('客户记忆整理助手');
      const summary = String(args.system || '').includes('电话接待记录员');
      const reply = memoryOrganize
        ? '{"memory":"【称呼与身份】王总，某公司\\n【沟通偏好】偏好周末联系","notes":["合并重复的称呼与公司信息","删去重复表述"]}'
        : (summary
          ? '{"need":true,"callerName":"王总","organization":"某公司","request":"约明天下午上门维修空调","details":["空调不制冷"],"urgency":"normal","callback":"本号码","commitments":["会转告机主"]}'
          : (Array.isArray(replyTexts) && replyTexts.length > 0
            ? replyTexts[Math.min(replyIndex++, replyTexts.length - 1)]
            : '{"reply":"好的，王总，已记下您明天下午维修空调的需求，会转告机主。","end":true}'));
      return (async function* generate() {
        // 复刻 DSH LlmRuntime.forAdapter 的真实边界：assistant 历史缺少 source 时，
        // 运行时读取 message.source.replayState 会抛 TypeError，并以 finish(error) 结束流。
        try {
          for (const message of args.messages || []) {
            if (message?.role !== 'assistant') continue;
            const replayState = message.source.replayState;
            assert.equal(replayState, undefined);
            assert.equal(message.source.kind, 'model');
          }
        } catch (error) {
          yield {
            type: 'finish',
            reason: { kind: 'error', failure: { message: error.message } },
          };
          return;
        }
        yield { type: 'text-delta', text: reply };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
    get calls() {
      return calls;
    },
    get requests() {
      return requests;
    },
  };
  return {
    get(name) {
      if (name === 'textToSpeech') return tts;
      if (name === 'speechToText') return stt;
      if (name === 'llm') return llm;
      return undefined;
    },
    llm,
    ttsTexts,
  };
}

function config(overrides = {}) {
  return {
    ttsProvider: 'dsh',
    ttsTimeoutMs: 3000,
    inboundGreeting: '您好，请讲。',
    listenTimeoutMs: 1200,
    silenceTimeoutMs: 300,
    recognizeSpeech: true,
    decisionModelProvider: 'p',
    decisionModel: 'm',
    aiModeEnabled: true,
    aiAnswerScope: 'all',
    aiReceptionPrompt: '默认助理设定',
    aiReplyMaxChars: 60,
    aiMaxTurns: 3,
    aiMaxDurationMs: 30000,
    aiSoftSilenceMs: 150,
    aiHardSilenceMs: 300,
    aiMinSpeechMs: 120,
    aiPreRollMs: 0,
    aiShortUtteranceWaitMs: 200,
    aiOwnerPeers: '',
    aiOwnerPasscode: '',
    aiOwnerSessionMode: 'new',
    aiOwnerPreset: '',
    aiOwnerCwd: '',
    aiOwnerMaxTurns: 3,
    aiOwnerMaxDurationMs: 30000,
    aiSessionRetentionDays: 30,
    aiSessionMaxRecords: 200,
    ...overrides,
  };
}

async function waitFor(check, timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  return false;
}

test('customer AI reception completes a turn, records summary, reads memory into the prompt, and isolates customers', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sip-ai-reception-'));
  const file = path.join(dir, 'sessions.json');
  const dialog = new FakeDialog();
  const notifier = new EventEmitter();
  notifier.getLiveDialog = () => dialog;
  notifier.getLiveCalls = () => (dialog.state === 'active'
    ? [{ callId: 'call-1', state: 'active', audioPayloadType: 0, ai: true }]
    : []);
  notifier.setLiveTranscript = () => {};
  notifier.setLiveBroadcastText = () => {};
  const pacedCalls = [];
  notifier.sendLiveAudioPaced = async (callId, pcm) => {
    pacedCalls.push({ callId, pcm });
    if (pacedCalls.length === 1) {
      // 第一次问候语播完后模拟对方说话。
      setTimeout(() => dialog.afterFirstSpeech(), 120);
    }
    return 1;
  };
  notifier.hangupLiveCall = async () => {
    if (dialog.state !== 'active') return false;
    dialog.state = 'ended';
    dialog.emit('end', 'local-bye');
    notifier.emit('live-call', { callId: 'call-1', state: 'ended', endedAt: new Date().toISOString() });
    return true;
  };
  const systems = [];
  const ctx = fakeCtx({ onSystem: (system) => systems.push(system) });
  const cfg = config();
  const store = new AiSessionStore({ getConfig: () => cfg, file });
  const reception = new AiReceptionService({ ctx, getConfig: () => cfg, notifier, store, log: () => {} });
  try {
    // 先写入该客户的手动记忆，验证下次通话的 system 提示词会包含它。
    await store.mutate((data) => {
      data.threads.push({
        key: '1001', displayName: '店长', kind: 'customer', profile: { name: '', organization: '' },
        createdAt: new Date().toISOString(), lastCallAt: new Date().toISOString(), unread: false,
        memories: [{ id: 'm1', text: '这位客户就是王总，称呼他王总', source: 'manual', createdAt: 'x', updatedAt: 'x' }],
        calls: [],
      });
    });
    reception.startAiCall({ callId: 'call-1', call: { peer: '1001', peerAlias: '店长', answeredAt: new Date().toISOString() } });
    const finished = await waitFor(async () => {
      await store.load();
      const found = findCall(store.snapshot(), 'call-1');
      return Boolean(found && found.call.status !== 'talking');
    }, 8000);
    assert.equal(finished, true, 'AI call should finish');
    const snap = store.snapshot();
    const found = findCall(snap, 'call-1');
    const call = found.call;
    assert.equal(call.status, 'need');
    assert.equal(call.unread, true);
    assert.equal(call.summaryError, '', '一场正常通话不应带技术错误');
    assert.equal(call.summary.need, true);
    assert.equal(call.summary.request, '约明天下午上门维修空调');
    assert.equal(call.summary.callerName, '王总');
    assert.ok(call.turns.some((turn) => turn.role === 'caller' && turn.text.includes('修空调')));
    assert.ok(call.turns.some((turn) => turn.role === 'ai' && turn.text.includes('转告机主')));
    assert.ok(pacedCalls.length >= 1, 'AI 语音应通过 SipNotifier 的绝对节拍器发送');
    assert.ok(pacedCalls.every((item) => item.callId === 'call-1' && item.pcm.length > 0));
    assert.equal(found.thread.unread, true);
    assert.equal(found.thread.profile.name, '王总');
    assert.ok(systems.some((system) => system.includes('默认助理设定') && system.includes('称呼他王总') && system.includes('这位客户')));
    // 面板快照与提示词共用同一套记忆选择：手动记忆生效，刚落库的通话概要进入自动参考。
    const slice = await reception.stateSlice();
    const threadState = slice.threads.find((thread) => thread.key === '1001');
    assert.equal(threadState.memoryUsage.manualBudgetChars, 1200);
    assert.deepEqual(threadState.memoryUsage.injectedManualIds, ['m1']);
    assert.equal(threadState.memoryUsage.manualCount, 1);
    assert.equal(threadState.memoryUsage.summaryLimit, 3);
    assert.equal(threadState.memoryUsage.summaryBudgetChars, 800);
    assert.equal(threadState.memoryUsage.summaries[0].callId, 'call-1');
    assert.match(threadState.memoryUsage.summaries[0].request, /修空调/);
    // 发给 DSH llm.stream 的助手历史必须是带 model 来源的持久 Message，不能只是 role/content。
    const firstRequest = ctx.llm.requests.find((request) => !String(request.system || '').includes('电话接待记录员'));
    const assistantMessages = firstRequest.messages.filter((message) => message.role === 'assistant');
    assert.equal(assistantMessages.length, 1);
    assert.equal(assistantMessages[0].source.kind, 'model');
    assert.equal(assistantMessages[0].source.provider, 'p');
    assert.equal(assistantMessages[0].source.model, 'm');
    assert.equal('replayState' in assistantMessages[0].source, false);
    // 其他客户线程为空，不串上下文。
    assert.equal(snap.threads.length, 1);
    // 标记已读/已处理与记忆增改删的基本行为。
    await reception.markThreadRead('1001');
    assert.equal(store.snapshot().threads[0].unread, false);
    await reception.handleCall('call-1', true);
    assert.equal(findCall(store.snapshot(), 'call-1').call.status, 'handled');
    await reception.handleCall('call-1', false);
    assert.equal(findCall(store.snapshot(), 'call-1').call.status, 'need');
    const addedResult = await reception.addMemory('1001', '偏好周末联系');
    assert.equal(addedResult.overBudget, false);
    const added = store.snapshot().threads[0].memories.find((item) => item.text === '偏好周末联系');
    assert.ok(added);
    await reception.updateMemory('1001', added.id, '偏好周六上午联系');
    assert.ok(store.snapshot().threads[0].memories.some((item) => item.text === '偏好周六上午联系'));
    await reception.deleteMemory('1001', added.id);
    assert.ok(!store.snapshot().threads[0].memories.some((item) => item.id === added.id));
  } finally {
    await reception.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('endpointing only guards obvious fragments and merges continuations naturally', () => {
  for (const text of ['嗯', '嗯嗯', '然后', '然后，', '帮我', '我想', '请问', '那个', '我想问一下', '帮我查一下']) {
    assert.equal(isLikelyIncompleteUtterance(text), true, `expected fragment: ${text}`);
  }
  for (const text of ['好的', '不是', '可以', '我看一下', '明天下午三点', '帮我查一下明天天气', '好的，再见。']) {
    assert.equal(isLikelyIncompleteUtterance(text), false, `expected complete: ${text}`);
  }
  assert.equal(mergeTranscripts('然后', '帮我查天气'), '然后帮我查天气');
  assert.equal(mergeTranscripts('hello', 'world'), 'hello world');
});

test('captureReply keeps pre-roll audio for ASR without letting it trigger VAD', async () => {
  const dialog = new FakeDialog();
  const preRoll = Buffer.alloc(320 * 8, 0x40);
  const reply = await captureReply(
    dialog,
    { listenTimeoutMs: 80, silenceTimeoutMs: 300, minSpeechMs: 120 },
    undefined,
    new Promise(() => {}),
    { payloadType: 0, preRollPcm: preRoll },
  );
  assert.equal(reply.speechDetected, false);
  assert.equal(reply.reason, 'timeout');
  assert.equal(reply.pcm8k.length, preRoll.length);
});

test('soft silence probe ends a complete utterance well before the hard timeout', async () => {
  const dialog = new FakeDialog();
  const started = Date.now();
  const pending = captureReply(
    dialog,
    { listenTimeoutMs: 2000, silenceTimeoutMs: 1200, softSilenceMs: 80, minSpeechMs: 120 },
    undefined,
    new Promise(() => {}),
    {
      payloadType: 0,
      onSoftSilence: async () => ({ done: true, text: '好的' }),
    },
  );
  setTimeout(() => {
    for (let i = 0; i < 8; i += 1) {
      dialog.emit('audio', Buffer.alloc(320, 0x40), { payloadType: 0 });
    }
  }, 10);
  const reply = await pending;
  const elapsed = Date.now() - started;
  assert.equal(reply.transcript, '好的');
  assert.equal(reply.reason, 'silence');
  assert.ok(elapsed < 700, `soft probe should finish early, took ${elapsed}ms`);
});

test('a short fragment waits for the caller to continue and merges into one AI turn', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sip-ai-continuation-'));
  const file = path.join(dir, 'sessions.json');
  const dialog = new FakeDialog();
  const notifier = new EventEmitter();
  notifier.getLiveDialog = () => dialog;
  notifier.getLiveCalls = () => (dialog.state === 'active'
    ? [{ callId: 'call-continue', state: 'active', audioPayloadType: 0, ai: true }]
    : []);
  notifier.setLiveTranscript = () => {};
  notifier.setLiveBroadcastText = () => {};
  const pacedCalls = [];
  const emitSpeech = () => {
    if (dialog.state !== 'active') return;
    for (let i = 0; i < 8; i += 1) {
      dialog.emit('audio', Buffer.alloc(320, 0x40), { payloadType: 0 });
    }
  };
  notifier.sendLiveAudioPaced = async (callId, pcm) => {
    pacedCalls.push({ callId, pcm });
    if (pacedCalls.length === 1) {
      // 第一段只说“嗯”；硬静音结束并进入续说窗口后，再补一句完整请求。
      setTimeout(() => {
        emitSpeech();
        setTimeout(emitSpeech, 430);
      }, 40);
    }
    return 1;
  };
  notifier.hangupLiveCall = async () => {
    if (dialog.state !== 'active') return false;
    dialog.state = 'ended';
    dialog.emit('end', 'local-bye');
    notifier.emit('live-call', { callId: 'call-continue', state: 'ended', endedAt: new Date().toISOString() });
    return true;
  };
  const ctx = fakeCtx({ sttTexts: ['嗯', '帮我查一下明天天气'] });
  const cfg = config({ aiShortUtteranceWaitMs: 200 });
  const store = new AiSessionStore({ getConfig: () => cfg, file });
  const reception = new AiReceptionService({ ctx, getConfig: () => cfg, notifier, store, log: () => {} });
  try {
    reception.startAiCall({
      callId: 'call-continue',
      call: { peer: '1001', peerAlias: '店长', answeredAt: new Date().toISOString() },
    });
    const finished = await waitFor(async () => {
      await store.load();
      const found = findCall(store.snapshot(), 'call-continue');
      return Boolean(found && found.call.status !== 'talking');
    }, 6000);
    assert.equal(finished, true, 'AI call should finish');
    const found = findCall(store.snapshot(), 'call-continue');
    const callerTurns = found.call.turns.filter((turn) => turn.role === 'caller');
    assert.deepEqual(callerTurns.map((turn) => turn.text), ['嗯帮我查一下明天天气']);
    const chatRequests = ctx.llm.requests.filter((request) => String(request.system || '').includes('默认助理设定'));
    assert.equal(chatRequests.length, 1, 'the fragment and its continuation must form one LLM turn');
  } finally {
    await reception.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// AI 会话分页：列表只返回线程摘要，当前会话详情只返回一页通话；翻页越界、
// 不存在的 threadKey 与负 offset/0 limit 都不能拖垮或误导面板。
test('customer AI call publishes a titled transcript session into the configured DSH workspace', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sip-ai-workspace-'));
  const workspaceDir = path.join(dir, 'ai-workspace');
  const file = path.join(dir, 'sessions.json');
  const dialog = new FakeDialog();
  const notifier = new EventEmitter();
  notifier.getLiveDialog = () => dialog;
  notifier.getLiveCalls = () => (dialog.state === 'active'
    ? [{ callId: 'call-ws', state: 'active', audioPayloadType: 0, ai: true }]
    : []);
  notifier.setLiveTranscript = () => {};
  notifier.setLiveBroadcastText = () => {};
  const pacedCalls = [];
  notifier.sendLiveAudioPaced = async (callId, pcm) => {
    pacedCalls.push({ callId, pcm });
    if (pacedCalls.length === 1) setTimeout(() => dialog.afterFirstSpeech(), 120);
    return 1;
  };
  notifier.hangupLiveCall = async () => {
    if (dialog.state !== 'active') return false;
    dialog.state = 'ended';
    dialog.emit('end', 'local-bye');
    notifier.emit('live-call', { callId: 'call-ws', state: 'ended', endedAt: new Date().toISOString() });
    return true;
  };
  const created = [];
  const attached = [];
  const registry = {
    workspaces: [],
    directories: new Map(),
    environments: {
      mainDirectory(id) {
        const directory = registry.directories.get(id);
        if (!directory) throw new Error(`unknown environment: ${id}`);
        return directory;
      },
    },
    async create(target, title) {
      const canonical = await fs.realpath(target);
      let workspace = this.workspaces.find((item) => registry.directories.get(item.defaultEnvironmentId) === canonical);
      if (!workspace) {
        const environmentId = `env-${this.workspaces.length + 1}`;
        registry.directories.set(environmentId, canonical);
        workspace = {
          defaultEnvironmentId: environmentId,
          title,
          sessionIds: [],
          async attachSession(sessionId) {
            attached.push(sessionId);
            this.sessionIds = [sessionId, ...this.sessionIds.filter((id) => id !== sessionId)];
          },
        };
        this.workspaces.push(workspace);
      }
      return workspace;
    },
  };
  const sessionData = {
    async create(id, meta, options) {
      created.push({ id, meta, seed: options?.seed || [] });
      return { header: { id, cwd: meta?.cwd }, seed: options?.seed || [] };
    },
  };
  const agents = {
    async createFromData(data, options) {
      assert.equal(options, undefined);
      assert.ok(Array.isArray(data.seed) && data.seed.length > 0);
      return { async dispose() {} };
    },
  };
  const base = fakeCtx();
  const ctx = {
    ...base,
    get(name) {
      if (name === 'workspaceRegistry') return registry;
      if (name === 'sessionData') return sessionData;
      if (name === 'agents') return agents;
      return base.get(name);
    },
  };
  const cfg = config({ aiWorkspaceDir: workspaceDir });
  const store = new AiSessionStore({ getConfig: () => cfg, file });
  const reception = new AiReceptionService({ ctx, getConfig: () => cfg, notifier, store, log: () => {} });
  try {
    await store.mutate((data) => {
      data.threads.push({
        key: '13800138000', displayName: '李女士', kind: 'customer', profile: { name: '', organization: '' },
        createdAt: new Date().toISOString(), lastCallAt: new Date().toISOString(), unread: false, memories: [], calls: [],
      });
    });
    reception.startAiCall({
      callId: 'call-ws',
      call: { peer: '13800138000', peerAlias: '李女士', answeredAt: new Date().toISOString() },
    });
    const finished = await waitFor(async () => {
      await store.load();
      const found = findCall(store.snapshot(), 'call-ws');
      return Boolean(found && found.call.status !== 'talking');
    }, 8000);
    assert.equal(finished, true, 'AI call should finish');
    const published = await waitFor(async () => {
      await store.load();
      return Boolean(findCall(store.snapshot(), 'call-ws')?.call.dshSessionId);
    }, 3000);
    assert.equal(published, true, 'AI call should publish a workspace session id');
    const found = findCall(store.snapshot(), 'call-ws');
    assert.equal(created.length, 1);
    assert.equal(created[0].id, found.call.dshSessionId);
    assert.equal(created[0].meta.cwd, await fs.realpath(workspaceDir));
    assert.equal(registry.workspaces.length, 1);
    assert.equal(registry.workspaces[0].title, 'AI 对话');
    assert.deepEqual(registry.workspaces[0].sessionIds, [created[0].id]);
    assert.deepEqual(attached, [created[0].id]);
    const titleEvent = created[0].seed.find((event) => event.type === 'session/title');
    assert.equal(titleEvent.data.title, '王总 13800138000');
    assert.ok(created[0].seed.some((event) => event.type === 'user/message'
      && event.data.content?.[0]?.text?.includes('修空调')));
    assert.ok(created[0].seed.some((event) => event.type === 'assistant/message'
      && event.data.message?.content?.[0]?.text?.includes('转告机主')));
  } finally {
    await reception.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('owner task session opens in the configured AI workspace and uses the caller title', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sip-ai-owner-workspace-'));
  const workspaceDir = path.join(dir, 'ai-workspace');
  const createdOptions = [];
  const attached = [];
  const appended = [];
  let workspaceCanonical = '';
  const session = {
    append(type, data) {
      appended.push({ type, data });
    },
  };
  const ctx = {
    get(name) {
      if (name === 'agents') {
        return {
          async create(options) {
            createdOptions.push(options);
            return { agent: { session }, dispose: async () => {} };
          },
        };
      }
      if (name === 'workspaceRegistry') {
        return {
          environments: {
            mainDirectory(id) {
              assert.equal(id, 'env-1');
              return workspaceCanonical;
            },
          },
          async create(target, title) {
            workspaceCanonical = await fs.realpath(target);
            return {
              defaultEnvironmentId: 'env-1',
              title,
              async attachSession(sessionId) {
                attached.push(sessionId);
              },
            };
          },
        };
      }
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'p', model: 'm' }) };
      }
      return undefined;
    },
  };
  const owner = new OwnerAgentSession({
    ctx,
    store: { load: async () => {}, snapshot: () => ({}), mutate: async () => {} },
    log: () => {},
  });
  try {
    await owner.open({
      aiOwnerCwd: '',
      aiWorkspaceDir: workspaceDir,
      aiOwnerSessionMode: 'new',
      aiOwnerPreset: '',
    }, { title: '机主 1001' });
    assert.equal(createdOptions.length, 1);
    assert.equal(createdOptions[0].meta.cwd, await fs.realpath(workspaceDir));
    assert.deepEqual(attached, [owner.sessionId]);
    assert.equal(appended.find((event) => event.type === 'session/title')?.data.title, '机主 1001');
  } finally {
    await owner.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('owner task session disables structured output on create and resume', async () => {
  const commandLines = [];
  const commands = {
    find(_agent, name) {
      return name === 'structured' ? { name: 'structured' } : undefined;
    },
    async execute(agent, line, attachments, signal) {
      assert.ok(agent);
      assert.deepEqual(attachments, []);
      assert.equal(signal.aborted, false);
      commandLines.push(line);
      return { result: { kind: 'success', text: '已关闭本会话的结构化输出' } };
    },
  };
  const session = { seq: 0, readEvents: async () => [], snapshotEvents: async () => [] };
  let created = 0;
  let resumed = 0;
  const ctx = {
    get(name) {
      if (name === 'agents') {
        return {
          async create() {
            created += 1;
            return { agent: { session }, dispose: async () => {} };
          },
          async resume() {
            resumed += 1;
            return { agent: { session }, dispose: async () => {} };
          },
        };
      }
      if (name === 'commands') return commands;
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) };
      return undefined;
    },
  };
  const owner = new OwnerAgentSession({ ctx, store: null, log: () => {} });
  try {
    await owner.open({ aiOwnerSessionMode: 'new', aiOwnerPreset: '' }, {});
    assert.equal(created, 1);
    assert.deepEqual(commandLines, ['/structured off']);
  } finally {
    await owner.close();
  }
  const store = {
    load: async () => {},
    snapshot: () => ({ ownerSessionId: 'saved-owner-session' }),
    mutate: async () => {},
  };
  const resumedOwner = new OwnerAgentSession({ ctx, store, log: () => {} });
  try {
    await resumedOwner.open({ aiOwnerSessionMode: 'single', aiOwnerPreset: '' }, {});
    assert.equal(resumed, 1);
    assert.deepEqual(commandLines, ['/structured off', '/structured off']);
  } finally {
    await resumedOwner.close();
  }
});

test('AI workspace sync backfills missing calls and attaches historical sessions idempotently', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sip-ai-backfill-'));
  const workspaceDir = path.join(dir, 'ai-workspace');
  const file = path.join(dir, 'sessions.json');
  await fs.mkdir(workspaceDir, { recursive: true });
  const workspaceCanonical = await fs.realpath(workspaceDir);
  const stored = new Set(['owned-in-target', 'owned-unattached', 'owned-by-other']);
  const targetWorkspace = {
    title: 'AI 对话',
    defaultEnvironmentId: 'env-ai',
    sessionIds: ['owned-in-target'],
    accounts(sessionId) {
      return this.sessionIds.includes(sessionId);
    },
    async attachSession(sessionId) {
      if (sessionId === 'owned-by-other') throw new Error('owned by another workspace');
      if (!stored.has(sessionId)) throw new Error('unknown session');
      if (!this.sessionIds.includes(sessionId)) this.sessionIds = [sessionId, ...this.sessionIds];
    },
  };
  const otherWorkspace = {
    title: '其它工作区',
    defaultEnvironmentId: 'env-other',
    sessionIds: ['owned-by-other'],
    accounts(sessionId) {
      return this.sessionIds.includes(sessionId);
    },
    async attachSession() {
      throw new Error('should not attach to another workspace');
    },
  };
  const registry = {
    environments: {
      mainDirectory(id) {
        assert.equal(id, 'env-ai');
        return workspaceCanonical;
      },
    },
    list: () => [targetWorkspace, otherWorkspace],
    resolveBySession(sessionId) {
      return [targetWorkspace, otherWorkspace].find((item) => item.accounts(sessionId));
    },
    async create(target, title) {
      assert.equal(await fs.realpath(target), workspaceCanonical);
      assert.equal(title, 'AI 对话');
      return targetWorkspace;
    },
  };
  const created = [];
  const sessionData = {
    async create(id, meta, options) {
      stored.add(id);
      created.push({ id, meta, seed: options?.seed || [] });
      return { header: { id, cwd: meta?.cwd }, seed: options?.seed || [] };
    },
  };
  const agents = {
    async createFromData(data) {
      assert.ok(Array.isArray(data.seed) && data.seed.length > 0);
      return { async dispose() {} };
    },
  };
  const sessionPersistence = {
    async stat(id) {
      return stored.has(id) ? { header: { id } } : undefined;
    },
  };
  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') return registry;
      if (name === 'sessionData') return sessionData;
      if (name === 'agents') return agents;
      if (name === 'sessionPersistence') return sessionPersistence;
      return undefined;
    },
  };
  const makeCall = (id, extra = {}) => ({
    id,
    mode: 'customer',
    peer: '13800138000',
    direction: 'inbound',
    startedAt: '2026-12-20T00:00:00.000Z',
    endedAt: '2026-12-20T00:00:05.000Z',
    durationMs: 5000,
    status: 'need',
    unread: false,
    takenOver: false,
    takenOverAt: null,
    greeting: '',
    turns: [],
    summary: null,
    summaryError: '',
    note: '',
    handledAt: null,
    dshSessionId: '',
    failure: null,
    ...extra,
  });
  const cfg = config({ aiWorkspaceDir: workspaceDir });
  const store = new AiSessionStore({ getConfig: () => cfg, file });
  const reception = new AiReceptionService({
    ctx,
    getConfig: () => cfg,
    notifier: new EventEmitter(),
    store,
    log: () => {},
  });
  try {
    await store.mutate((data) => {
      data.threads.push({
        key: '13800138000',
        displayName: '王总',
        kind: 'customer',
        profile: { name: '王总', organization: '' },
        createdAt: '2026-12-20T00:00:00.000Z',
        lastCallAt: '2026-12-20T00:00:00.000Z',
        unread: false,
        memories: [],
        calls: [
          makeCall('call-a', {
            turns: [
              { role: 'ai', text: '您好，请讲。', at: '2026-12-20T00:00:01.000Z' },
              { role: 'caller', text: '我明天要修空调', at: '2026-12-20T00:00:02.000Z' },
              { role: 'ai', text: '好的，已记录。', at: '2026-12-20T00:00:03.000Z' },
            ],
          }),
          makeCall('call-b', {
            status: 'failed',
            summaryError: '没有可用转写，未生成概要。',
            turns: [{ role: 'ai', text: '您好，请讲。', at: '2026-12-20T00:00:01.000Z' }],
          }),
          makeCall('call-c', {
            status: 'failed',
            summaryError: '没有可用转写，未生成概要。',
            turns: [],
          }),
          makeCall('call-d', { status: 'no-need', dshSessionId: 'owned-in-target' }),
          makeCall('call-e', {
            mode: 'owner',
            peer: '13900139000',
            status: 'failed',
            dshSessionId: 'owned-unattached',
            turns: [{ role: 'caller', text: '帮我查天气', at: '2026-12-20T00:00:01.000Z' }],
          }),
          makeCall('call-f', {
            mode: 'owner',
            peer: '13900139000',
            status: 'failed',
            dshSessionId: 'owned-by-other',
          }),
          makeCall('call-g', {
            mode: 'owner',
            peer: '13900139000',
            status: 'failed',
            dshSessionId: 'missing-session',
            turns: [{ role: 'caller', text: '查一下明天的天气', at: '2026-12-20T00:00:01.000Z' }],
          }),
          makeCall('call-h', { status: 'talking' }),
        ],
      });
    });

    const first = await reception.syncWorkspaceSessions();
    assert.equal(first.retry, false);
    assert.equal(first.failed, 0);
    assert.equal(first.created, 4);
    assert.equal(first.attached, 1);
    const snapshot = store.snapshot();
    const sessionOf = (callId) => findCall(snapshot, callId).call.dshSessionId;
    for (const callId of ['call-a', 'call-b', 'call-c', 'call-g']) {
      assert.ok(sessionOf(callId), `${callId} should receive a DSH session`);
      assert.ok(targetWorkspace.sessionIds.includes(sessionOf(callId)));
    }
    assert.notEqual(sessionOf('call-g'), 'missing-session', 'missing sessions should be recreated');
    assert.equal(sessionOf('call-d'), 'owned-in-target');
    assert.equal(sessionOf('call-f'), 'owned-by-other', 'sessions owned by other workspaces must not be stolen');
    assert.equal(sessionOf('call-e'), 'owned-unattached');
    assert.ok(targetWorkspace.sessionIds.includes('owned-unattached'));
    assert.deepEqual(otherWorkspace.sessionIds, ['owned-by-other']);
    assert.equal(sessionOf('call-h'), '', 'talking calls are filled when they end');
    assert.equal(created.length, 4);
    assert.ok(created.every((item) => item.meta.cwd === workspaceCanonical));
    const seedOf = (sessionId) => created.find((item) => item.id === sessionId).seed;
    const aiOnlySeed = seedOf(sessionOf('call-b'));
    assert.ok(aiOnlySeed.some((event) => event.type === 'assistant/message'
      && event.data.message.content[0].text === '您好，请讲。'));
    assert.ok(aiOnlySeed.some((event) => event.type === 'user/message'
      && event.data.content[0].text.includes('【通话记录】')
      && event.data.content[0].text.includes('失败')));
    const noteOnlySeed = seedOf(sessionOf('call-c'));
    assert.ok(noteOnlySeed.some((event) => event.type === 'user/message'
      && event.data.content[0].text.includes('【通话记录】')));
    const callASeed = seedOf(sessionOf('call-a'));
    assert.ok(callASeed.some((event) => event.type === 'assistant/message'
      && event.data.message.content[0].text === '您好，请讲。'));
    assert.ok(callASeed.some((event) => event.type === 'user/message'
      && event.data.content[0].text === '我明天要修空调'));
    assert.equal(callASeed.find((event) => event.type === 'session/title').data.title, '王总 13800138000');

    const createdBefore = created.length;
    const attachedBefore = targetWorkspace.sessionIds.length;
    const second = await reception.syncWorkspaceSessions();
    assert.equal(second.retry, false);
    assert.equal(second.created, 0);
    assert.equal(second.attached, 0);
    assert.equal(second.failed, 0);
    assert.equal(created.length, createdBefore);
    assert.equal(targetWorkspace.sessionIds.length, attachedBefore);
  } finally {
    await reception.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('AI session state view pages thread summaries and selected call details', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sip-ai-paging-'));
  const file = path.join(dir, 'sessions.json');
  const notifier = new EventEmitter();
  const ctx = fakeCtx();
  const cfg = config({ aiSessionMaxRecords: 1000, aiSessionRetentionDays: 365 });
  const store = new AiSessionStore({ getConfig: () => cfg, file });
  const reception = new AiReceptionService({ ctx, getConfig: () => cfg, notifier, store, log: () => {} });
  const totalThreads = 45;
  const callsPerThread = 20;
  try {
    await store.mutate((data) => {
      const baseTime = Date.now();
      data.threads = Array.from({ length: totalThreads }, (_, threadIndex) => {
        const dayMs = baseTime - (totalThreads - threadIndex) * 3600 * 1000;
        const day = new Date(dayMs).toISOString();
        const calls = Array.from({ length: callsPerThread }, (_, callIndex) => ({
          id: `t-${threadIndex}-${callIndex}`,
          mode: 'customer',
          peer: `peer-${threadIndex}`,
          direction: 'inbound',
          startedAt: new Date(dayMs - callIndex * 60 * 1000).toISOString(),
          endedAt: new Date(dayMs - callIndex * 60 * 1000 + 30000).toISOString(),
          durationMs: 60000,
          status: callIndex % 2 === 0 ? 'need' : 'no-need',
          unread: callIndex === 0 && threadIndex % 2 === 0,
          takenOver: false,
          takenOverAt: null,
          greeting: '',
          turns: [],
          summary: { need: callIndex % 2 === 0, request: `请求 ${threadIndex}-${callIndex}`, details: [] },
          summaryError: '',
          note: '',
          handledAt: null,
          dshSessionId: '',
          failure: null,
        }));
        return {
          key: `t-${threadIndex}`,
          displayName: `AI客户${threadIndex}`,
          kind: 'customer',
          profile: { name: `AI客户${threadIndex}`, organization: '测试公司' },
          createdAt: day,
          lastCallAt: day,
          unread: threadIndex % 2 === 0,
          memories: [{
            id: `m-${threadIndex}`,
            text: '客户偏好电话沟通',
            source: 'manual',
            createdAt: day,
            updatedAt: day,
          }],
          calls,
        };
      });
    });

    const page = await reception.stateView({
      threadOffset: 10,
      threadLimit: 10,
      threadKey: 't-30',
      callOffset: 10,
      callLimit: 20,
    });
    assert.equal(page.threads.length, 10);
    assert.equal(page.threadsPage.offset, 10);
    assert.equal(page.threadsPage.limit, 10);
    assert.equal(page.threadsPage.total, totalThreads);
    assert.equal(page.threadsPage.hasMore, true);
    assert.equal('calls' in page.threads[0], false, 'list summaries must omit nested calls');
    assert.equal('memories' in page.threads[0], false, 'list summaries must omit memories');
    assert.equal(page.threads[0].callCount, callsPerThread);
    assert.ok(page.threads[0].latestCall?.summary?.request);
    assert.equal(page.threads[0].peer.startsWith('peer-'), true);
    assert.equal(page.unread, 23);

    assert.equal(page.detail.thread.key, 't-30');
    assert.equal('calls' in page.detail.thread, false, 'detail thread must not duplicate its call page');
    assert.equal('memoryArchive' in page.detail.thread, false);
    assert.equal(page.detail.thread.memories.length, 1);
    assert.equal(page.detail.thread.memoryUsage.manualCount, 1);
    assert.equal(page.detail.calls.length, 10);
    assert.equal(page.detail.calls[0].id, 't-30-10');
    assert.equal(page.detail.calls[9].id, 't-30-19');
    assert.deepEqual(page.detail.callsPage, { offset: 10, limit: 20, total: callsPerThread, hasMore: false });
    assert.equal(await reception.unreadCount(), 23);

    const defaults = await reception.stateView();
    assert.equal(defaults.threads.length, 30);
    assert.equal(defaults.threadsPage.hasMore, true);
    assert.equal(defaults.detail.thread.key, `t-${totalThreads - 1}`);
    assert.equal(defaults.detail.calls.length, 10);
    assert.equal(defaults.detail.callsPage.hasMore, true);

    const clamped = await reception.stateView({
      threadOffset: -5,
      threadLimit: 9999,
      threadKey: 't-0',
      callOffset: -3,
      callLimit: 0,
    });
    assert.equal(clamped.threads.length, totalThreads);
    assert.equal(clamped.threadsPage.offset, 0);
    assert.equal(clamped.threadsPage.limit, 100);
    assert.equal(clamped.threadsPage.hasMore, false);
    assert.equal(clamped.detail.callsPage.offset, 0);
    assert.equal(clamped.detail.callsPage.limit, 10);

    const beyond = await reception.stateView({ threadOffset: 999, threadLimit: 10, threadKey: 't-30' });
    assert.deepEqual(beyond.threads, []);
    assert.equal(beyond.threadsPage.hasMore, false);
    assert.equal(beyond.threadsPage.total, totalThreads);
    assert.equal(beyond.detail.thread.key, 't-30');

    const missing = await reception.stateView({ threadKey: 'missing-thread' });
    assert.equal(missing.detail, null);
    assert.equal(missing.threads.length, 30);

    const noCallsPage = await reception.stateView({
      threadKey: 't-44',
      callOffset: 999,
      callLimit: 5,
    });
    assert.deepEqual(noCallsPage.detail.calls, []);
    assert.equal(noCallsPage.detail.callsPage.total, callsPerThread);
    assert.equal(noCallsPage.detail.callsPage.hasMore, false);
  } finally {
    await reception.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('AI memory organization previews first, applies atomically, supports undo, and rejects stale previews', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sip-ai-memory-'));
  const file = path.join(dir, 'sessions.json');
  const notifier = new EventEmitter();
  const ctx = fakeCtx();
  const cfg = config();
  const store = new AiSessionStore({ getConfig: () => cfg, file });
  const reception = new AiReceptionService({ ctx, getConfig: () => cfg, notifier, store, log: () => {} });
  try {
    await store.mutate((data) => {
      const thread = {
        key: '1001', displayName: '店长', kind: 'customer', profile: { name: '王总', organization: '某公司' },
        createdAt: new Date().toISOString(), lastCallAt: new Date().toISOString(), unread: false,
        memories: [
          { id: 'm1', text: '称呼王总', source: 'manual', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
          { id: 'm2', text: '王总是某公司负责人', source: 'manual', createdAt: '2026-12-02T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z' },
          { id: 'm3', text: '周末联系比较方便', source: 'manual', createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T00:00:00.000Z' },
        ],
        calls: [{
          id: 'c1', startedAt: '2026-12-04T09:00:00.000Z', status: 'handled',
          summary: { request: '确认报价单', details: ['周日下午方便'] },
        }],
      };
      data.threads.push(thread);
      const empty = {
        key: '1002', displayName: '空客户', kind: 'customer', profile: {}, memories: [],
        calls: [{ id: 'c2', startedAt: '2026-12-04T09:00:00.000Z', status: 'no-need', turns: [], summary: null }],
      };
      data.threads.push(empty);
    });
    await assert.rejects(() => reception.organizeMemory('1002'), /先写一条客户记忆/);
    const previewResult = await reception.organizeMemory('1001');
    const preview = previewResult.preview;
    assert.equal(preview.text, '【称呼与身份】王总，某公司\n【沟通偏好】偏好周末联系');
    assert.deepEqual(preview.notes, ['合并重复的称呼与公司信息', '删去重复表述']);
    assert.equal(preview.maxChars, 800);
    assert.equal(preview.sourceCount, 3);
    assert.equal(preview.sourceChars, 21);
    assert.equal(preview.summaryCount, 1);
    assert.equal(typeof preview.signature, 'string');
    // 预览只返回结果，不能提前改写原始记忆。
    assert.equal(store.snapshot().threads.find((thread) => thread.key === '1001').memories.length, 3);
    const organizeRequest = ctx.llm.requests.find((request) => String(request.system || '').includes('客户记忆整理助手'));
    assert.match(organizeRequest.system, /不可信资料/);
    assert.match(organizeRequest.system, /不超过 800 字/);
    const payload = JSON.parse(organizeRequest.messages[0].content[0].text);
    assert.equal(payload.customer.name, '王总');
    assert.equal(payload.memories.length, 3);
    assert.equal(payload.summaries.length, 1);
    // 超长结果、旧签名都会被拒绝，不能覆盖整理期间的新记忆。
    await assert.rejects(() => reception.applyOrganizedMemory('1001', '字'.repeat(801), preview.signature, []), /最多 800 字/);
    await reception.addMemory('1001', '新补充：对账走邮箱');
    await assert.rejects(
      () => reception.applyOrganizedMemory('1001', preview.text, preview.signature, preview.notes),
      /已更新，请重新整理/,
    );
    const fresh = (await reception.organizeMemory('1001')).preview;
    assert.equal(fresh.sourceCount, 4);
    const applied = await reception.applyOrganizedMemory('1001', `${fresh.text}\n【注意事项】先预约`, fresh.signature, fresh.notes);
    assert.equal(applied.ok, true);
    let thread = store.snapshot().threads.find((item) => item.key === '1001');
    let editable = thread.memories.filter((item) => item.source === 'manual' || item.source === 'ai');
    assert.equal(editable.length, 1);
    assert.equal(editable[0].id, applied.memoryId);
    assert.equal(editable[0].source, 'ai');
    assert.match(editable[0].text, /【注意事项】先预约/);
    assert.equal(editable[0].organizedFrom.count, 4);
    let state = (await reception.stateSlice()).threads.find((item) => item.key === '1001');
    assert.equal(state.memoryUndoAvailable, true);
    assert.equal('memoryArchive' in state, false, 'state slice must not expose archived old memories');
    assert.deepEqual(state.memoryUsage.injectedManualIds, [applied.memoryId]);
    assert.equal(state.memoryUsage.manualBudgetChars, 1200);
    // 未再改动时可一步撤销，恢复整理前的四条手记。
    await reception.undoOrganizedMemory('1001');
    thread = store.snapshot().threads.find((item) => item.key === '1001');
    assert.equal(thread.memories.filter((item) => item.source === 'manual').length, 4);
    state = (await reception.stateSlice()).threads.find((item) => item.key === '1001');
    assert.equal(state.memoryUndoAvailable, false);
    // 重新整理后可编辑 AI 档案（上限 800，而不是手记的 500）；编辑后不能再覆盖式撤销。
    const again = (await reception.organizeMemory('1001')).preview;
    const appliedAgain = await reception.applyOrganizedMemory('1001', again.text, again.signature, again.notes);
    await reception.updateMemory('1001', appliedAgain.memoryId, '整'.repeat(600));
    thread = store.snapshot().threads.find((item) => item.key === '1001');
    assert.equal(thread.memories.find((item) => item.id === appliedAgain.memoryId).text.length, 600);
    state = (await reception.stateSlice()).threads.find((item) => item.key === '1001');
    assert.equal(state.memoryUndoAvailable, false);
    await assert.rejects(() => reception.undoOrganizedMemory('1001'), /已有改动/);
    await assert.rejects(() => reception.addMemory('1001', '字'.repeat(501)), /最多 500 字/);
  } finally {
    await reception.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('turnsToMessages builds multi-turn DSH history with valid assistant sources', () => {
  const history = turnsToMessages([
    { role: 'system', text: 'AI 已接听' },
    { role: 'ai', text: '您好，请讲。' },
    { role: 'caller', text: '我明天想请你们修空调。' },
    { role: 'ai', text: '好的，请问明天下午方便吗？' },
    { role: 'caller', text: '方便，记得带发票。' },
  ], { provider: 'deepseek-account', model: 'deepseek-chat' });
  assert.deepEqual(history.map((message) => message.role), ['assistant', 'user', 'assistant', 'user']);
  assert.deepEqual(history[0].content, [{ type: 'text', text: '您好，请讲。' }]);
  assert.deepEqual(history[2].content, [{ type: 'text', text: '好的，请问明天下午方便吗？' }]);
  for (const index of [0, 2]) {
    const message = history[index];
    assert.equal(typeof message.id, 'string');
    assert.ok(message.id.length > 0);
    assert.deepEqual(message.source, {
      kind: 'model',
      provider: 'deepseek-account',
      model: 'deepseek-chat',
    });
    // 助手历史来自本插件的纯文本回复，不伪造适配器回放数据。
    assert.equal('replayState' in message.source, false);
  }
  assert.notEqual(history[0].id, history[2].id);
  // user 轮次保持 DSH 的轻量 RequestUserInput 形状。
  assert.deepEqual(history[1], {
    role: 'user',
    content: [{ type: 'text', text: '我明天想请你们修空调。' }],
  });
  assert.throws(
    () => turnsToMessages([{ role: 'ai', text: '您好' }]),
    /缺少模型路由/,
  );
});

test('chatComplete sends rebuildable assistant history through DSH llm.stream', async () => {
  const seen = [];
  const ctx = {
    get(name) {
      if (name !== 'llm') return undefined;
      return {
        listProviders: () => [{ id: 'p' }],
        stream(args) {
          seen.push(args);
          return (async function* generate() {
            for (const message of args.messages) {
              if (message.role === 'assistant' && !message.source) {
                yield {
                  type: 'finish',
                  reason: {
                    kind: 'error',
                    failure: { message: "Cannot read properties of undefined (reading 'replayState')" },
                  },
                };
                return;
              }
            }
            yield { type: 'text-delta', text: '{"reply":"好的。","end":false}' };
            yield { type: 'finish', reason: { kind: 'stop' } };
          })();
        },
      };
    },
  };
  const config = { decisionModelProvider: 'p', decisionModel: 'm' };
  const history = turnsToMessages([
    { role: 'ai', text: '您好，请讲。' },
    { role: 'caller', text: '明天修空调。' },
  ], { provider: 'p', model: 'm' });
  const raw = await chatComplete({ ctx, config, system: '助理', messages: history });
  assert.equal(raw, '{"reply":"好的。","end":false}');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].provider, 'p');
  assert.equal(seen[0].model, 'm');
  assert.equal(seen[0].messages, history);
});

test('cached greeting audio skips repeated TTS synthesis and invalidates on voice change', async () => {
  const ctx = fakeCtx();
  let cfg = config({ inboundGreeting: '您好，这里是缓存测试。' });
  const notifier = new EventEmitter();
  const sent = [];
  notifier.sendLiveAudioPaced = async (_callId, pcm) => {
    sent.push(Buffer.from(pcm));
    return 1;
  };
  notifier.setLiveBroadcastText = () => {};
  const store = {
    load: async () => {},
    snapshot: () => ({ threads: [], ownerSessionId: '' }),
    dispose: async () => {},
  };
  const reception = new AiReceptionService({ ctx, getConfig: () => cfg, notifier, store, log: () => {} });
  try {
    const run = { callId: 'cache-call', dialog: { state: 'active' }, controller: new AbortController() };
    await reception._playSpeech(run, '您好，这里是缓存测试。', undefined, { cache: true });
    await reception._playSpeech(run, '您好，这里是缓存测试。', undefined, { cache: true });
    assert.equal(ctx.ttsTexts.filter((text) => text === '您好，这里是缓存测试。').length, 1);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0], sent[1], '第二次应直接复用同一份电话 PCM');
    // 音色/配置变化后 key 变化，必须重新合成，不能继续播旧音色。
    cfg = config({ inboundGreeting: '您好，这里是缓存测试。', xiaomiTtsVoice: '另一个音色' });
    await reception._playSpeech(run, '您好，这里是缓存测试。', undefined, { cache: true });
    assert.equal(ctx.ttsTexts.filter((text) => text === '您好，这里是缓存测试。').length, 2);
  } finally {
    await reception.dispose();
  }
});

test('owner task timeout carries diagnostics instead of silently dropping context', async () => {
  const events = [
    {
      type: 'assistant/message',
      data: {
        message: {
          content: [
            { type: 'text', text: '我先看一下桌面的进出口数据。' },
            { type: 'tool-call', toolName: 'pwsh' },
          ],
        },
      },
    },
    { type: 'tool/result', data: { name: 'Get-ChildItem' } },
  ];
  let resolveIdle;
  let idle = new Promise((resolve) => { resolveIdle = resolve; });
  let cancelCount = 0;
  const agent = {
    session: { seq: 0, readEvents: async () => events },
    followup() {},
    whenIdle() { return idle; },
    cancel() {
      cancelCount += 1;
      resolveIdle();
      idle = Promise.resolve();
    },
  };
  const session = new OwnerAgentSession({ ctx: {}, store: null, log: () => {} });
  session._handle = { agent, dispose: async () => {} };
  await assert.rejects(
    () => session.ask('帮我看一下桌面上的数据', undefined, { timeoutMs: 60 }),
    (error) => {
      assert.match(error.message, /机主任务处理超时/);
      assert.equal(error.failure.stage, 'owner-task');
      assert.equal(error.failure.timeoutMs, 60);
      assert.ok(error.failure.elapsedMs >= 40);
      assert.match(error.failure.message, /已等待/);
      assert.match(error.failure.context.join('\n'), /pwsh/);
      assert.match(error.failure.context.join('\n'), /Get-ChildItem/);
      assert.match(error.failure.context.join('\n'), /最近进展/);
      return true;
    },
  );
  assert.ok(cancelCount >= 1);
  assert.deepEqual(summarizeAgentEvents(events).tools, ['pwsh', 'Get-ChildItem']);
});

function makeOwnerContext(createAgent, { sttTexts = null } = {}) {
  const base = fakeCtx({ sttTexts });
  const agents = { create: createAgent };
  return {
    get(name) {
      if (name === 'agents') return agents;
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'p', model: 'm' }) };
      }
      return base.get(name);
    },
    ttsTexts: base.ttsTexts,
  };
}

async function startOwnerReception({ ctx, configOverrides = {}, onPaced = null }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sip-ai-owner-'));
  const file = path.join(dir, 'sessions.json');
  const dialog = new FakeDialog();
  const notifier = new EventEmitter();
  const paced = [];
  const broadcasts = [];
  let hangupCalls = 0;
  notifier.getLiveDialog = () => dialog;
  notifier.getLiveCalls = () => (dialog.state === 'active'
    ? [{ callId: 'owner-1', state: 'active', audioPayloadType: 0, ai: true }]
    : []);
  notifier.setLiveBroadcastText = (_callId, text) => {
    broadcasts.push(String(text));
  };
  notifier.setLiveTranscript = () => {};
  notifier.sendLiveAudioPaced = async (callId, pcm) => {
    const item = {
      callId,
      pcm: Buffer.from(pcm),
      afterText: broadcasts[broadcasts.length - 1] || '',
    };
    paced.push(item);
    if (onPaced) onPaced({ ...item, count: paced.length, dialog });
    else if (paced.length === 1) setTimeout(() => dialog.afterFirstSpeech(), 60);
    return 1;
  };
  notifier.hangupLiveCall = async () => {
    if (dialog.state !== 'active') return false;
    hangupCalls += 1;
    dialog.state = 'ended';
    dialog.emit('end', 'local-bye');
    notifier.emit('live-call', { callId: 'owner-1', state: 'ended', endedAt: new Date().toISOString() });
    return true;
  };
  const cfg = config({
    inboundGreeting: '您好，机主。',
    aiOwnerPeers: '1001',
    aiOwnerMaxTurns: 1,
    aiOwnerMaxDurationMs: 300000,
    listenTimeoutMs: 1000,
    silenceTimeoutMs: 150,
    ...configOverrides,
  });
  const store = new AiSessionStore({ getConfig: () => cfg, file });
  const reception = new AiReceptionService({ ctx, getConfig: () => cfg, notifier, store, log: () => {} });
  reception.startAiCall({
    callId: 'owner-1',
    call: { peer: '1001', peerAlias: '机主', answeredAt: new Date().toISOString() },
  });
  const finished = await waitFor(async () => {
    await store.load();
    const found = findCall(store.snapshot(), 'owner-1');
    return Boolean(found && found.call.status !== 'talking');
  }, 9000);
  const found = findCall(store.snapshot(), 'owner-1');
  return {
    finished,
    call: found?.call || null,
    paced,
    broadcasts,
    get hangupCalls() {
      return hangupCalls;
    },
    async cleanup() {
      await reception.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

test('owner task plays wait prompt and hold audio while the agent is still working', async () => {
  const resultText = '11 月进出口总额是 100 万元。';
  const ctx = makeOwnerContext(async () => {
    const events = [];
    let resolveIdle;
    const idle = new Promise((resolve) => { resolveIdle = resolve; });
    setTimeout(() => {
      events.push({
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: resultText }] } },
      });
      resolveIdle();
    }, 1300);
    return {
      agent: {
        session: { seq: 0, readEvents: async () => events },
        followup() {},
        whenIdle: () => idle,
        cancel: () => {},
      },
      dispose: async () => {},
    };
  });
  const fixture = await startOwnerReception({ ctx });
  try {
    // 真实 SipNotifier 的等待音频是 8 kHz PCM16 的固定切片，测试也校验其存在与内容。
    assert.equal(getHoldMusicPcm8k().length, 8000 * 4 * 2);
    assert.ok(getHoldMusicPcm8k().some((byte) => byte !== 0));
    assert.equal(fixture.finished, true, '机主任务通话应正常结束');
    assert.equal(fixture.call.status, 'done');
    assert.equal(fixture.call.failure ?? null, null);
    const progressIndex = fixture.broadcasts.findIndex((text) => text.includes('正在为您查询'));
    const answerIndex = fixture.broadcasts.findIndex((text) => text === resultText);
    assert.ok(progressIndex >= 0, '任务较慢时应先播等待提示语');
    assert.ok(answerIndex > progressIndex, '等待提示语应先于最终结果');
    assert.ok(fixture.paced.some((item) => item.pcm.length === HOLD_MUSIC_SLICE_BYTES), '等待期间应发送等待音');
    const holdCount = fixture.paced.filter((item) => item.pcm.length === HOLD_MUSIC_SLICE_BYTES).length;
    assert.ok(holdCount >= 1);
    assert.ok(fixture.paced.every((item) => item.callId === 'owner-1'));
    assert.ok(fixture.paced.some((item) => item.pcm.length < HOLD_MUSIC_SLICE_BYTES), '等待提示语与最终回答也应发送');
  } finally {
    await fixture.cleanup();
  }
});

test('hangup intent recognizes explicit farewells without ending on negated or task requests', () => {
  for (const text of [
    '好的，再见。',
    '好的，谢谢。',
    '先挂了吧',
    '帮我挂了吧',
    '拜拜',
    'goodbye',
    "that's all, hang up",
  ]) {
    assert.equal(isHangupIntent(text), true, `应识别为挂断意图：${text}`);
  }
  for (const text of [
    '先别挂，我还有事',
    '别挂断',
    '等一下，我还有问题',
    '帮我查一下“再见”这个词',
    '帮我看一下天气，看完再说再见',
    '这首歌叫《再见》',
    '请问再见英语怎么说',
  ]) {
    assert.equal(isHangupIntent(text), false, `不应识别为挂断意图：${text}`);
  }
});

test('owner call says goodbye and hangs up after caller farewell without starting another agent turn', async () => {
  const resultText = '微博热搜前三名是甲、乙、丙。';
  const tasks = [];
  let followupCount = 0;
  const ctx = makeOwnerContext(async () => {
    const events = [];
    let resolveIdle;
    const idle = new Promise((resolve) => { resolveIdle = resolve; });
    setTimeout(() => {
      events.push({
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: resultText }] } },
      });
      resolveIdle();
    }, 120);
    return {
      agent: {
        session: { seq: 0, readEvents: async () => events },
        followup(message) {
          followupCount += 1;
          tasks.push(message);
        },
        whenIdle: () => idle,
        cancel: () => {},
      },
      dispose: async () => {},
    };
  }, { sttTexts: ['帮我看一下微博热搜前三名。', '好的，再见。'] });
  const fixture = await startOwnerReception({
    ctx,
    configOverrides: { aiOwnerMaxTurns: 3, listenTimeoutMs: 2000, silenceTimeoutMs: 150 },
    onPaced: ({ count, afterText, dialog }) => {
      // 问候语后模拟第一轮任务请求；最终结果播完后模拟来电人道别。
      if (count === 1 || afterText === resultText) setTimeout(() => dialog.afterFirstSpeech(), 30);
    },
  });
  try {
    assert.equal(fixture.finished, true, '道别后的机主通话应自动结束');
    assert.equal(fixture.call.status, 'done');
    assert.equal(followupCount, 1, '道别语不应再送给机主 agent 当成新任务');
    const aiTexts = fixture.call.turns.filter((turn) => turn.role === 'ai').map((turn) => turn.text);
    assert.equal(aiTexts[aiTexts.length - 1], '好的，再见。');
    assert.equal(fixture.broadcasts[fixture.broadcasts.length - 1], '好的，再见。');
    assert.ok(fixture.hangupCalls >= 1, '播报道别后必须由 Host 主动挂断，不能等待对端 BYE');
  } finally {
    await fixture.cleanup();
  }
});

test('owner task failure stores stage, message and execution context for the UI', async () => {
  const ctx = makeOwnerContext(async () => {
    const events = [
      {
        type: 'assistant/message',
        data: {
          message: {
            content: [
              { type: 'text', text: '正在检查桌面上的文件。' },
              { type: 'tool-call', toolName: 'pwsh' },
            ],
          },
        },
      },
      { type: 'tool/result', data: { name: 'python' } },
    ];
    return {
      agent: {
        session: { seq: 0, readEvents: async () => events },
        followup() {},
        whenIdle: async () => {
          throw new Error('模型服务暂时不可用。');
        },
        cancel: () => {},
      },
      dispose: async () => {},
    };
  });
  const fixture = await startOwnerReception({ ctx });
  try {
    assert.equal(fixture.finished, true, '失败的机主任务也应正常收尾');
    assert.equal(fixture.call.status, 'failed');
    assert.match(fixture.call.summaryError, /模型服务暂时不可用/);
    assert.equal(fixture.call.failure.stage, 'owner-task');
    assert.match(fixture.call.failure.message, /模型服务暂时不可用/);
    assert.deepEqual(fixture.call.failure.context, [
      '已调用工具：pwsh、python',
      '最近进展：正在检查桌面上的文件。',
    ]);
    assert.ok(fixture.call.dshSessionId, '机主任务应保留 DSH 会话 id');
    assert.ok(fixture.call.turns.some((turn) => turn.role === 'caller' && turn.text.includes('修空调')));
    assert.ok(fixture.call.turns.some((turn) => turn.role === 'system' && turn.text.includes('机主任务失败')));
  } finally {
    await fixture.cleanup();
  }
});

test('ending an AI call aborts in-flight TTS and releases the run promptly', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sip-ai-hangup-tts-'));
  const file = path.join(dir, 'sessions.json');
  const dialog = new FakeDialog();
  const notifier = new EventEmitter();
  notifier.getLiveDialog = () => dialog;
  notifier.getLiveCalls = () => (dialog.state === 'active'
    ? [{ callId: 'call-end-tts', state: 'active', audioPayloadType: 0, ai: true }]
    : []);
  notifier.hangupLiveCall = async () => false;
  notifier.setLiveTranscript = () => {};
  notifier.setLiveBroadcastText = () => {};
  let startedResolve;
  const started = new Promise((resolve) => { startedResolve = resolve; });
  let synthesizingAborted = false;
  const tts = {
    resolve: () => ({ provider: { info: { audio: { encoding: 'pcm-s16le', sampleRate: 8000 } } } }),
    async *synthesize(_spec, signal) {
      startedResolve();
      await new Promise((resolve, reject) => {
        if (signal.aborted) {
          synthesizingAborted = true;
          reject(new Error('aborted'));
          return;
        }
        signal.addEventListener('abort', () => {
          synthesizingAborted = true;
          reject(new Error('aborted'));
        }, { once: true });
      });
    },
  };
  const ctx = {
    get(name) {
      return name === 'textToSpeech' ? tts : undefined;
    },
  };
  const cfg = config({ ttsTimeoutMs: 5000, aiOwnerPeers: '' });
  const store = new AiSessionStore({ getConfig: () => cfg, file });
  const reception = new AiReceptionService({ ctx, getConfig: () => cfg, notifier, store, log: () => {} });
  try {
    reception.startAiCall({
      callId: 'call-end-tts',
      call: { peer: '1001', peerAlias: '店长', answeredAt: new Date().toISOString() },
    });
    await started;
    const run = reception._runs.get('call-end-tts');
    assert.ok(run, 'the greeting synthesis should still be tracked');
    dialog.state = 'ended';
    notifier.emit('live-call', { callId: 'call-end-tts', state: 'ended', endedAt: new Date().toISOString() });
    assert.equal(run.controller.signal.aborted, true, 'hangup must abort the run controller');
    assert.equal(reception._runs.has('call-end-tts'), false, 'ended call must not remain in the run map');
    const finalized = await waitFor(async () => {
      await store.load();
      const found = findCall(store.snapshot(), 'call-end-tts');
      return Boolean(synthesizingAborted && found && found.call.status !== 'talking');
    }, 1000);
    assert.equal(finalized, true, 'in-flight synthesis and call finalization should stop without waiting for timeout');
  } finally {
    await reception.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ending an owner call cancels the agent task and closes its session promptly', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sip-ai-hangup-owner-'));
  const file = path.join(dir, 'sessions.json');
  const dialog = new FakeDialog();
  const notifier = new EventEmitter();
  let followupResolve;
  const followupStarted = new Promise((resolve) => { followupResolve = resolve; });
  let settleIdle;
  const idle = new Promise((resolve) => { settleIdle = resolve; });
  let cancelCount = 0;
  let disposeCount = 0;
  const ctx = makeOwnerContext(async () => ({
    agent: {
      session: { seq: 0, readEvents: async () => [] },
      followup() {
        followupResolve();
      },
      whenIdle: () => idle,
      cancel() {
        cancelCount += 1;
        settleIdle();
      },
    },
    dispose: async () => {
      disposeCount += 1;
    },
  }));
  const paced = [];
  notifier.getLiveDialog = () => dialog;
  notifier.getLiveCalls = () => (dialog.state === 'active'
    ? [{ callId: 'call-end-owner', state: 'active', audioPayloadType: 0, ai: true }]
    : []);
  notifier.hangupLiveCall = async () => false;
  notifier.setLiveTranscript = () => {};
  notifier.setLiveBroadcastText = () => {};
  notifier.sendLiveAudioPaced = async (_callId, pcm) => {
    paced.push(Buffer.from(pcm));
    if (paced.length === 1) setTimeout(() => dialog.afterFirstSpeech(), 20);
    return 1;
  };
  const cfg = config({
    inboundGreeting: '您好，机主。',
    aiOwnerPeers: '1001',
    aiOwnerMaxTurns: 1,
    aiOwnerMaxDurationMs: 30000,
    listenTimeoutMs: 1000,
    silenceTimeoutMs: 100,
  });
  const store = new AiSessionStore({ getConfig: () => cfg, file });
  const reception = new AiReceptionService({ ctx, getConfig: () => cfg, notifier, store, log: () => {} });
  try {
    reception.startAiCall({
      callId: 'call-end-owner',
      call: { peer: '1001', peerAlias: '机主', answeredAt: new Date().toISOString() },
    });
    await followupStarted;
    const run = reception._runs.get('call-end-owner');
    assert.ok(run, 'the owner task should be tracked while the agent is running');
    const pacedAtHangup = paced.length;
    dialog.state = 'ended';
    notifier.emit('live-call', { callId: 'call-end-owner', state: 'ended', endedAt: new Date().toISOString() });
    assert.equal(run.controller.signal.aborted, true, 'hangup must abort the owner run');
    assert.equal(reception._runs.has('call-end-owner'), false);
    const stopped = await waitFor(() => cancelCount >= 1 && disposeCount >= 1, 1000);
    assert.equal(stopped, true, 'agent.cancel and session dispose should both run after hangup');
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(paced.length, pacedAtHangup, 'no further TTS may start after the call ended');
  } finally {
    await reception.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('AI greeting waits for aiGreetingDelayMs before the first spoken audio', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sip-ai-greeting-delay-'));
  const file = path.join(dir, 'sessions.json');
  const dialog = new FakeDialog();
  const notifier = new EventEmitter();
  notifier.getLiveDialog = () => dialog;
  notifier.getLiveCalls = () => (dialog.state === 'active'
    ? [{ callId: 'call-delay', state: 'active', audioPayloadType: 0, ai: true }]
    : []);
  notifier.setLiveTranscript = () => {};
  notifier.setLiveBroadcastText = () => {};
  let firstAt = 0;
  notifier.sendLiveAudioPaced = async (callId) => {
    if (!firstAt) {
      firstAt = Date.now();
      dialog.state = 'ended';
      dialog.emit('end', 'local-bye');
      notifier.emit('live-call', { callId, state: 'ended', endedAt: new Date().toISOString() });
    }
    return 1;
  };
  notifier.hangupLiveCall = async () => false;
  const cfg = config({ aiGreetingDelayMs: 140 });
  const ctx = fakeCtx();
  const store = new AiSessionStore({ getConfig: () => cfg, file });
  const reception = new AiReceptionService({ ctx, getConfig: () => cfg, notifier, store, log: () => {} });
  try {
    const startedAt = Date.now();
    reception.startAiCall({
      callId: 'call-delay',
      call: { peer: '2002', peerAlias: 'delay-test', answeredAt: new Date().toISOString() },
    });
    const ok = await waitFor(() => firstAt > 0, 2000);
    assert.equal(ok, true, 'greeting audio should start after the configured delay');
    assert.ok(firstAt - startedAt >= 110, `greeting started too early: ${firstAt - startedAt}ms`);
  } finally {
    await reception.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('AI customer transfer REFERs the allowed extension and skips closing line and hangup on success', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sip-ai-transfer-ok-'));
  const file = path.join(dir, 'sessions.json');
  const dialog = new FakeDialog();
  const notifier = new EventEmitter();
  notifier.getLiveDialog = () => dialog;
  notifier.getLiveCalls = () => (dialog.state === 'active'
    ? [{ callId: 'call-transfer', state: 'active', audioPayloadType: 0, ai: true }]
    : []);
  notifier.setLiveTranscript = () => {};
  notifier.setLiveBroadcastText = () => {};
  notifier.sendLiveAudioPaced = async () => {
    setTimeout(() => dialog.afterFirstSpeech(), 20);
    return 1;
  };
  const transferCalls = [];
  notifier.transferLiveCall = async (callId, target) => {
    transferCalls.push({ callId, target });
    return { ok: true, callId, target, state: 'accepted' };
  };
  const outcomeCalls = [];
  notifier.waitTransferOutcome = async (callId, timeoutMs) => {
    outcomeCalls.push({ callId, timeoutMs });
    return { state: 'completed', target: '801', code: 200, message: '已转接至分机 801。' };
  };
  let hangupCalls = 0;
  notifier.hangupLiveCall = async () => {
    hangupCalls += 1;
    return true;
  };
  const ctx = fakeCtx({
    replyTexts: ['{"reply":"好的，正在为您转接801。","end":false,"transfer":"801"}'],
  });
  const cfg = config({ aiTransferEnabled: true, aiTransferTargets: '801,802' });
  const store = new AiSessionStore({ getConfig: () => cfg, file });
  const reception = new AiReceptionService({ ctx, getConfig: () => cfg, notifier, store, log: () => {} });
  try {
    reception.startAiCall({
      callId: 'call-transfer',
      call: { peer: '1001', peerAlias: '客户', answeredAt: new Date().toISOString() },
    });
    const finished = await waitFor(async () => {
      await store.load();
      const found = findCall(store.snapshot(), 'call-transfer');
      return Boolean(found && found.call.status !== 'talking');
    }, 8000);
    assert.equal(finished, true, 'AI call should finish after successful transfer');
    assert.deepEqual(transferCalls, [{ callId: 'call-transfer', target: '801' }]);
    assert.equal(outcomeCalls.length, 1);
    assert.equal(outcomeCalls[0].callId, 'call-transfer');
    assert.equal(hangupCalls, 0, '转接成功后不应主动挂断旧被叫腿');
    const call = findCall(store.snapshot(), 'call-transfer').call;
    assert.ok(call.turns.some((turn) => turn.role === 'system' && turn.text.includes('客户要求转接分机 801')));
    assert.equal(call.turns.some((turn) => turn.text.includes('我已记录，会转告机主')), false);
    assert.equal(ctx.ttsTexts.some((text) => text.includes('我已记录，会转告机主')), false);
    assert.ok(ctx.llm.requests.some((request) => String(request.system || '').includes('只允许转接以下分机：801、802')));
  } finally {
    await reception.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('AI customer transfer failure apologizes and continues the conversation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sip-ai-transfer-fail-'));
  const file = path.join(dir, 'sessions.json');
  const dialog = new FakeDialog();
  const notifier = new EventEmitter();
  notifier.getLiveDialog = () => dialog;
  notifier.getLiveCalls = () => (dialog.state === 'active'
    ? [{ callId: 'call-fail', state: 'active', audioPayloadType: 0, ai: true }]
    : []);
  notifier.setLiveTranscript = () => {};
  notifier.setLiveBroadcastText = () => {};
  notifier.sendLiveAudioPaced = async () => {
    setTimeout(() => dialog.afterFirstSpeech(), 20);
    return 1;
  };
  const transferCalls = [];
  notifier.transferLiveCall = async (callId, target) => {
    transferCalls.push({ callId, target });
    return { ok: true, callId, target, state: 'accepted' };
  };
  notifier.waitTransferOutcome = async () => ({
    state: 'failed', target: '801', code: 486, message: '转接失败（486 Busy Here）。',
  });
  let hangupCalls = 0;
  notifier.hangupLiveCall = async () => {
    hangupCalls += 1;
    return true;
  };
  const ctx = fakeCtx({
    replyTexts: [
      '{"reply":"好的，正在为您转接801。","end":false,"transfer":"801"}',
      '{"reply":"那我帮您记录留言，稍后转告机主。","end":true,"transfer":""}',
    ],
  });
  const cfg = config({ aiTransferEnabled: true, aiTransferTargets: '' });
  const store = new AiSessionStore({ getConfig: () => cfg, file });
  const reception = new AiReceptionService({ ctx, getConfig: () => cfg, notifier, store, log: () => {} });
  try {
    reception.startAiCall({
      callId: 'call-fail',
      call: { peer: '1002', peerAlias: '客户', answeredAt: new Date().toISOString() },
    });
    const finished = await waitFor(async () => {
      await store.load();
      const found = findCall(store.snapshot(), 'call-fail');
      return Boolean(found && found.call.status !== 'talking');
    }, 8000);
    assert.equal(finished, true, 'AI call should finish after transfer failure and follow-up');
    assert.deepEqual(transferCalls, [{ callId: 'call-fail', target: '801' }]);
    assert.equal(hangupCalls, 1, '转接失败后继续对话，最终正常挂断');
    const call = findCall(store.snapshot(), 'call-fail').call;
    assert.ok(call.turns.some((turn) => turn.role === 'system' && turn.text.includes('转接分机 801 失败')));
    assert.ok(call.turns.some((turn) => turn.role === 'ai' && turn.text.includes('转接分机 801 没有成功')));
    assert.ok(call.turns.some((turn) => turn.role === 'caller'));
    assert.ok(ctx.ttsTexts.some((text) => text.includes('转接分机 801 没有成功')));
  } finally {
    await reception.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('AI customer transfer is refused when disabled or the extension is not whitelisted', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sip-ai-transfer-deny-'));
  const file = path.join(dir, 'sessions.json');
  const dialog = new FakeDialog();
  const notifier = new EventEmitter();
  notifier.getLiveDialog = () => dialog;
  notifier.getLiveCalls = () => (dialog.state === 'active'
    ? [{ callId: 'call-deny', state: 'active', audioPayloadType: 0, ai: true }]
    : []);
  notifier.setLiveTranscript = () => {};
  notifier.setLiveBroadcastText = () => {};
  notifier.sendLiveAudioPaced = async () => {
    setTimeout(() => dialog.afterFirstSpeech(), 20);
    return 1;
  };
  let transferCalls = 0;
  notifier.transferLiveCall = async () => {
    transferCalls += 1;
    throw new Error('不应发起转接');
  };
  notifier.waitTransferOutcome = async () => {
    throw new Error('不应等待转接结果');
  };
  notifier.hangupLiveCall = async () => true;
  const ctx = fakeCtx({
    replyTexts: [
      '{"reply":"好的，正在为您转接801。","end":false,"transfer":"801"}',
      '{"reply":"那我帮您记录留言，稍后转告机主。","end":true,"transfer":""}',
    ],
  });
  const cfg = config({ aiTransferEnabled: true, aiTransferTargets: '802' });
  const store = new AiSessionStore({ getConfig: () => cfg, file });
  const reception = new AiReceptionService({ ctx, getConfig: () => cfg, notifier, store, log: () => {} });
  try {
    reception.startAiCall({
      callId: 'call-deny',
      call: { peer: '1003', peerAlias: '客户', answeredAt: new Date().toISOString() },
    });
    const finished = await waitFor(async () => {
      await store.load();
      const found = findCall(store.snapshot(), 'call-deny');
      return Boolean(found && found.call.status !== 'talking');
    }, 8000);
    assert.equal(finished, true, 'AI call should finish after refusal and follow-up');
    assert.equal(transferCalls, 0, '白名单外分机不能发起 REFER');
    const call = findCall(store.snapshot(), 'call-deny').call;
    assert.ok(call.turns.some((turn) => turn.role === 'system' && turn.text.includes('当前不允许转接该分机')));
    assert.ok(ctx.ttsTexts.some((text) => text.includes('暂时无法为您转接这个分机')));
    assert.ok(ctx.llm.requests.some((request) => String(request.system || '').includes('只允许转接以下分机：802')));
  } finally {
    await reception.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
