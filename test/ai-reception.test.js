// AI 客户接待集成单测：用假 SIP Dialog / TTS / STT / LLM 走通“自动接听→多轮→概要→会话落盘与记忆注入”。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { chatComplete, turnsToMessages } from '../lib/ai/reception/chat.js';
import { AiReceptionService } from '../lib/ai/reception/reception.js';
import { AiSessionStore, findCall } from '../lib/ai/reception/session-store.js';

class FakeDialog extends EventEmitter {
  constructor() {
    super();
    this.state = 'active';
    this.sent = [];
  }

  async sendAudioPaced(pcm) {
    this.sent.push(pcm);
    if (this.sent.length === 1) {
      // 第一次问候语播完后模拟对方说话：连续 8 帧高电平 PCM（约 160 ms）足以触发 VAD。
      setTimeout(() => {
        if (this.state !== 'active') return;
        for (let i = 0; i < 8; i += 1) {
          const frame = Buffer.alloc(320, 0x40);
          this.emit('audio', frame, { payloadType: 0 });
        }
      }, 120);
    }
  }
}

function fakeCtx({ onSystem } = {}) {
  const pcm = Buffer.alloc(320, 0x01);
  const tts = {
    resolve: () => ({ provider: { info: { audio: { encoding: 'pcm-s16le', sampleRate: 8000 } } } }),
    async *synthesize() {
      yield pcm;
    },
  };
  const stt = {
    resolve: () => ({}),
    async transcribe() {
      return { text: '我明天下午想请你们来修空调，不急，回这个电话就行。' };
    },
  };
  let calls = 0;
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
          : '{"reply":"好的，王总，已记下您明天下午维修空调的需求，会转告机主。","end":true}');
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
