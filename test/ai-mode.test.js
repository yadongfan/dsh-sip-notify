// AI 模式离线单测：接听范围、客户记忆/会话存储、口播/概要解析与配置默认值。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AiPhoneAdapter, attachAiPhoneToPhone } from '../lib/ai/reception/phone-ai.js';

import { normalizeConfig, defaultAiWorkspaceDir } from '../lib/core/config/config.js';
import { AI_DEFAULTS, DEFAULT_AI_RECEPTION_PROMPT } from '../lib/ai/reception/defaults.js';
import {
  buildAiCallNote,
  buildAiSessionEvents,
  buildAiSessionTitle,
} from '../lib/ai/reception/ai-workspace.js';
import { parseOrganizedMemory, parseReply, parseSummary, speakable } from '../lib/ai/reception/chat.js';
import { AiReceptionService } from '../lib/ai/reception/reception.js';
import { describeCustomerMemory } from '../lib/ai/memory/customer-memory.js';
import { autoAnswerDelayMs } from '../lib/ai/policy/policy.js';
import { AiSessionStore, ensureThread, findCall, unreadCount } from '../lib/ai/reception/session-store.js';
import { SipPhoneService } from '../lib/telephony/phone/service.js';

function makeReception(overrides = {}) {
  const config = {
    aiModeEnabled: true,
    inboundEnabled: true,
    aiAnswerScope: 'all',
    aiAnswerAllowlist: '',
    aiOwnerPeers: '',
    recipients: { 店长: '1001' },
    ...overrides,
  };
  const notifier = new EventEmitter();
  const store = { load: async () => {}, snapshot: () => ({ threads: [], ownerSessionId: '' }) };
  const service = new AiReceptionService({
    ctx: {},
    getConfig: () => config,
    notifier,
    store,
    log: () => {},
  });
  return { service, config };
}

test('config normalizes AI mode defaults and validates enums', () => {
  const cfg = normalizeConfig({ server: '127.0.0.1', username: 'u', recipients: {} });
  assert.equal(cfg.aiModeEnabled, false);
  assert.equal(cfg.aiAnswerScope, 'all');
  assert.equal(cfg.aiDelayedAnswerEnabled, false);
  assert.equal(cfg.aiDelayedAnswerSec, 15);
  assert.equal(cfg.aiReceptionPrompt, DEFAULT_AI_RECEPTION_PROMPT);
  assert.equal(cfg.aiReplyMaxChars, AI_DEFAULTS.aiReplyMaxChars);
  assert.equal(cfg.aiTransferEnabled, true);
  assert.equal(cfg.aiTransferTargets, '');
  assert.equal(cfg.aiOwnerSessionMode, 'new');
  assert.equal(cfg.aiWorkspaceDir, defaultAiWorkspaceDir());
  assert.match(cfg.aiWorkspaceDir, /workspaces[\\/]ai-conversations$/);
  assert.equal(normalizeConfig({ aiWorkspaceDir: path.join(os.tmpdir(), 'ai-workspace-test') }).aiWorkspaceDir, path.join(os.tmpdir(), 'ai-workspace-test'));
  assert.equal(normalizeConfig({ aiModeEnabled: true, aiOwnerPeers: '13800138000, 1002\n13800138000' }).aiOwnerPeers, '13800138000,1002');
  assert.throws(() => normalizeConfig({ aiAnswerScope: 'nobody' }), /aiAnswerScope/);
  assert.throws(() => normalizeConfig({ aiOwnerCwd: 'relative/path' }), /aiOwnerCwd/);
  assert.throws(() => normalizeConfig({ aiWorkspaceDir: 'relative/path' }), /aiWorkspaceDir/);
  assert.throws(() => normalizeConfig({ aiOwnerSessionMode: 'other' }), /aiOwnerSessionMode/);
  assert.equal(normalizeConfig({ aiDelayedAnswerEnabled: true, aiDelayedAnswerSec: 30 }).aiDelayedAnswerSec, 30);
  assert.throws(() => normalizeConfig({ aiDelayedAnswerSec: 2 }), /aiDelayedAnswerSec/);
  assert.throws(() => normalizeConfig({ aiDelayedAnswerSec: 121 }), /aiDelayedAnswerSec/);
  assert.equal(normalizeConfig({ aiTransferEnabled: false }).aiTransferEnabled, false);
  assert.equal(normalizeConfig({ aiTransferTargets: '801, 802\n801' }).aiTransferTargets, '801,802');
  assert.throws(() => normalizeConfig({ aiTransferTargets: '801, sales' }), /aiTransferTargets/);
  assert.throws(() => normalizeConfig({ aiTransferTargets: '12345678901' }), /aiTransferTargets/);
});

test('AI workspace titles use customer name and phone, and session turns mirror the call', () => {
  assert.equal(buildAiSessionTitle('王总', '13800138000'), '王总 13800138000');
  assert.equal(buildAiSessionTitle('', '13800138000'), '13800138000');
  assert.equal(buildAiSessionTitle('13800138000', '13800138000'), '13800138000');
  assert.equal(buildAiSessionTitle('王总', ''), '王总');
  assert.equal(buildAiSessionTitle(' 王总 \n', ' 13800138000 '), '王总 13800138000');
  const long = buildAiSessionTitle('非常非常长的客户姓名'.repeat(20), '13800138000');
  assert.ok(long.endsWith(' 13800138000'));
  assert.ok(Buffer.byteLength(long, 'utf8') <= 120);

  const now = Date.parse('2026-01-01T00:00:00.000Z');
  let id = 0;
  const events = buildAiSessionEvents([
    { role: 'system', text: 'AI 已接听，正在接待', at: '2026-01-01T00:00:00.000Z' },
    { role: 'ai', text: '您好，请讲。', at: '2026-01-01T00:00:01.000Z' },
    { role: 'caller', text: '我明天要修空调', at: '2026-01-01T00:00:02.000Z' },
    { role: 'ai', text: '好的，已记录，会转告机主。', at: '2026-01-01T00:00:03.000Z' },
    { role: 'caller', text: '谢谢', at: '2026-01-01T00:00:04.000Z' },
  ], '王总 13800138000', { now, createId: () => `message-${++id}` });
  assert.deepEqual(events.map((event) => event.type), [
    'turn/start', 'step/start', 'system/message', 'assistant/message',
    'step/end', 'turn/end', 'session/title',
    'turn/start', 'step/start', 'user/message', 'step/end', 'turn/end',
    'turn/start', 'step/start', 'assistant/message', 'step/end', 'turn/end',
    'turn/start', 'step/start', 'user/message', 'step/end', 'turn/end',
  ]);
  events.forEach((event, index) => {
    assert.equal(event.seq, index);
    if (index > 0) assert.ok(event.time >= events[index - 1].time);
  });
  const titleEvent = events.find((event) => event.type === 'session/title');
  assert.equal(titleEvent.data.title, '王总 13800138000');
  assert.equal(titleEvent.data.source.kind, 'user');
  const userEvents = events.filter((event) => event.type === 'user/message');
  assert.deepEqual(userEvents.map((event) => event.data.content[0].text), ['我明天要修空调', '谢谢']);
  const assistantEvents = events.filter((event) => event.type === 'assistant/message');
  assert.deepEqual(assistantEvents.map((event) => event.data.message.content[0].text), [
    '您好，请讲。',
    '好的，已记录，会转告机主。',
  ]);
  assert.equal(assistantEvents[0].data.message.source.kind, 'model');
  assert.ok(Array.isArray(assistantEvents[0].data.stream));
  const lastTurnEnd = events[events.length - 1];
  assert.equal(lastTurnEnd.data.reason.kind, 'error');
  assert.equal(lastTurnEnd.data.reason.error.code, 'SIP_AI_NO_REPLY');
  // 只有 AI 问候或只有通话记录头的失败通话也必须生成可回看的会话，不能悄悄丢弃。
  const greetingOnly = buildAiSessionEvents([{ role: 'ai', text: '您好' }], '标题');
  assert.ok(greetingOnly.some((event) => event.type === 'assistant/message'
    && event.data.message.content[0].text === '您好'));
  assert.deepEqual(buildAiSessionEvents([], '标题'), []);
  const note = buildAiCallNote({
    mode: 'customer',
    startedAt: '2026-01-01T00:00:00.000Z',
    status: 'failed',
    summaryError: '没有可用转写，未生成概要。',
    summary: null,
  });
  assert.match(note, /【通话记录】客户来电/);
  assert.match(note, /状态：失败/);
  assert.match(note, /没有可用转写/);
  const noteOnly = buildAiSessionEvents([], '标题', { note, noteAt: '2026-01-01T00:00:00.000Z' });
  assert.ok(noteOnly.some((event) => event.type === 'user/message'
    && event.data.content[0].text === note));
});

test('auto-answer scope defaults to all, supports contacts and allowlist, and always answers owner numbers', () => {
  const { service } = makeReception();
  assert.equal(service.shouldAutoAnswer(service._getConfig(), { peer: '9999' }), true);
  assert.equal(service.shouldAutoAnswer({ ...service._getConfig(), aiAnswerScope: 'contacts' }, { peer: '1001' }), true);
  assert.equal(service.shouldAutoAnswer({ ...service._getConfig(), aiAnswerScope: 'contacts' }, { peer: '9999' }), false);
  assert.equal(service.shouldAutoAnswer({ ...service._getConfig(), aiAnswerScope: 'allowlist', aiAnswerAllowlist: '8888' }, { peer: '8888' }), true);
  assert.equal(service.shouldAutoAnswer({ ...service._getConfig(), aiAnswerScope: 'allowlist', aiAnswerAllowlist: '8888' }, { peer: '7777' }), false);
  assert.equal(service.shouldAutoAnswer({ ...service._getConfig(), aiAnswerScope: 'allowlist', aiAnswerAllowlist: '', aiOwnerPeers: '6666' }, { peer: '6666' }), true);
  assert.equal(service.shouldAutoAnswer({ ...service._getConfig(), aiModeEnabled: false }, { peer: '1001' }), false);
  // 延迟转接只在实时通话模式生效；AI 模式即使开启该开关也走立即接听。
  assert.equal(service.shouldDelayedAutoAnswer({ ...service._getConfig(), aiDelayedAnswerEnabled: true }, { peer: '9999' }), false);
  assert.equal(service.shouldDelayedAutoAnswer({ ...service._getConfig(), aiModeEnabled: false, aiDelayedAnswerEnabled: true }, { peer: '9999' }), true);
  assert.equal(service.shouldDelayedAutoAnswer({ ...service._getConfig(), aiModeEnabled: false, aiDelayedAnswerEnabled: false }, { peer: '9999' }), false);
  assert.equal(service.shouldDelayedAutoAnswer({ ...service._getConfig(), aiModeEnabled: false, aiDelayedAnswerEnabled: true, aiAnswerScope: 'allowlist', aiAnswerAllowlist: '8888' }, { peer: '7777' }), false);
});

function waitFor(check, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = async () => {
      if (await check()) {
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error('等待超时'));
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

function makePhone(rawOverrides = {}, configOverrides = {}) {
  const notifier = new EventEmitter();
  const live = new Map();
  const answers = [];
  notifier.getLiveCalls = () => [...live.values()].map((call) => ({ ...call }));
  notifier.getLiveDialog = () => null;
  notifier.answerIncoming = async (callId, options = {}) => {
    const call = live.get(callId);
    if (!call || call.state !== 'ringing') throw new Error('来电不存在或已结束。');
    call.state = 'active';
    call.ai = options.ai === true;
    answers.push({ callId, ai: call.ai });
    notifier.emit('live-call', { callId, state: 'active' });
    return { ...call };
  };
  notifier.hangupLiveCall = async (callId) => {
    const call = live.get(callId);
    if (!call) return false;
    call.state = 'ended';
    notifier.emit('live-call', { callId, state: 'ended' });
    return true;
  };
  notifier.setLiveTranscript = () => {};
  let config = {
    ...normalizeConfig({
      server: '127.0.0.1',
      username: 'u',
      password: 'p',
      recipients: { 店长: '1001' },
      aiModeEnabled: true,
      aiAnswerScope: 'all',
      ...rawOverrides,
    }),
    ...configOverrides,
  };
  const phone = new SipPhoneService({ ctx: {}, getConfig: () => config, notifier, log: () => {} });
  const ai = attachAiPhoneToPhone(phone);
  // 这里只验证接听决策与定时器，不启动真正的 AI 对话循环。
  ai.reception.startAiCall = () => {};
  const ring = (callId, peer = '1001') => {
    const call = {
      callId,
      direction: 'inbound',
      state: 'ringing',
      peer,
      peerAlias: '',
      startedAt: new Date().toISOString(),
    };
    live.set(callId, call);
    notifier.emit('incoming-call', { ...call });
    return call;
  };
  return { phone, notifier, live, answers, ring, ai, setConfig: (next) => { config = next; } };
}

test('AI mode answers a ringing incoming call immediately by default', async () => {
  const { phone, answers, ring } = makePhone();
  try {
    ring('call-immediate');
    await waitFor(() => answers.length === 1);
    assert.deepEqual(answers, [{ callId: 'call-immediate', ai: true }]);
  } finally {
    await phone.dispose();
  }
});

test('state snapshot marks immediate AI auto-answer in AI mode and delayed transfer only in live mode', async () => {
  const { phone, live: liveCalls, ai } = makePhone(
    { aiModeEnabled: true, aiDelayedAnswerEnabled: true },
    { aiDelayedAnswerSec: 0.5 },
  );
  ai.store.load = async () => {};
  try {
    // 不触发 incoming-call 事件，直接让快照看到振铃中的来电。
    liveCalls.set('call-plan', {
      callId: 'call-plan',
      direction: 'inbound',
      state: 'ringing',
      peer: '1001',
      peerAlias: '',
      startedAt: new Date().toISOString(),
    });
    const snapshot = await phone.state();
    const incoming = snapshot.incoming.find((call) => call.callId === 'call-plan');
    assert.ok(incoming);
    assert.equal(incoming.aiAutoAnswer, true);
    // AI 模式始终立即自动接听，即使打开了「未接自动转 AI」也不延迟。
    assert.equal(incoming.aiAutoAnswerDelayMs, 0);
    const live = snapshot.live.find((call) => call.callId === 'call-plan');
    assert.equal(live.aiAutoAnswer, true);

    // 切回实时通话后，同一通振铃来电才按延迟设置安排等待，并带等待时长标记。
    await ai.setMode(false);
    const realtime = await phone.state();
    const delayed = realtime.incoming.find((call) => call.callId === 'call-plan');
    assert.equal(delayed.aiAutoAnswer, true);
    assert.equal(delayed.aiAutoAnswerDelayMs, 500);
  } finally {
    await phone.dispose();
  }
});

test('AI mode answers immediately even with delayed transfer enabled; live mode delays then hands to AI', async () => {
  const { phone: firstPhone, ai: firstAi, answers: firstAnswers, ring: firstRing } = makePhone(
    { aiModeEnabled: true, aiDelayedAnswerEnabled: true },
    { aiDelayedAnswerSec: 0.06 },
  );
  try {
    firstRing('call-ai-immediate');
    assert.equal(firstAi.autoAnswer._pending.has('call-ai-immediate'), false);
    await waitFor(() => firstAnswers.some((item) => item.callId === 'call-ai-immediate'));
    assert.deepEqual(firstAnswers.find((item) => item.callId === 'call-ai-immediate'), { callId: 'call-ai-immediate', ai: true });
  } finally {
    await firstPhone.dispose();
  }

  const { phone, notifier, answers, ring, setConfig, ai } = makePhone(
    { aiModeEnabled: false, aiDelayedAnswerEnabled: true },
    { aiDelayedAnswerSec: 0.06 },
  );
  try {
    // 实时通话模式开启延迟：先振铃等待，到点仍无人接听才由 AI 接听。
    ring('call-delayed');
    assert.equal(ai.autoAnswer._pending.has('call-delayed'), true);
    await waitFor(() => answers.some((item) => item.callId === 'call-delayed'));
    assert.deepEqual(answers.find((item) => item.callId === 'call-delayed'), { callId: 'call-delayed', ai: true });

    // 等待期间手动接听：取消延迟计时，之后不会被 AI 再“接听”一次。
    ring('call-manual');
    await phone.answer({ callId: 'call-manual', mode: 'softphone' });
    assert.equal(ai.autoAnswer._pending.has('call-manual'), false);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(answers.filter((item) => item.callId === 'call-manual').length, 1);
    assert.equal(answers.find((item) => item.callId === 'call-manual').ai, false);

    // 重复写入同一模式（幂等调用）不应清掉进行中的延迟转接计时。
    ring('call-repeat-mode');
    assert.equal(ai.autoAnswer._pending.has('call-repeat-mode'), true);
    await ai.setMode(false);
    assert.equal(ai.autoAnswer._pending.has('call-repeat-mode'), true);
    await waitFor(() => answers.some((item) => item.callId === 'call-repeat-mode' && item.ai === true));

    // 来电结束：清掉等待中的定时器。
    ring('call-ended');
    assert.equal(ai.autoAnswer._pending.has('call-ended'), true);
    notifier.emit('live-call', { callId: 'call-ended', state: 'ended' });
    assert.equal(ai.autoAnswer._pending.has('call-ended'), false);

    // 等待期间切到 AI 模式：撤销旧延迟并立即由 AI 接听。
    ring('call-switch');
    assert.equal(ai.autoAnswer._pending.has('call-switch'), true);
    await ai.setMode(true);
    assert.equal(ai.autoAnswer._pending.size, 0);
    await waitFor(() => answers.some((item) => item.callId === 'call-switch' && item.ai === true));

    // 回到实时通话模式；等待期间配置变化导致范围不再命中：到点后按最新配置复核，不接听。
    await ai.setMode(false);
    ring('call-scope');
    assert.equal(ai.autoAnswer._pending.has('call-scope'), true);
    setConfig({
      ...normalizeConfig({
        server: '127.0.0.1',
        username: 'u',
        recipients: { 店长: '1001' },
        aiModeEnabled: false,
        aiDelayedAnswerEnabled: true,
        aiAnswerScope: 'allowlist',
        aiAnswerAllowlist: '2002',
      }),
      aiDelayedAnswerSec: 0.06,
    });
    await waitFor(() => ai.autoAnswer._pending.has('call-scope') === false);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(answers.some((item) => item.callId === 'call-scope'), false);

    // 关闭延迟时返回 0；等待秒数超过来电超时时在超时前 1 秒转接。
    assert.equal(autoAnswerDelayMs({ aiDelayedAnswerEnabled: false }), 0);
    assert.equal(autoAnswerDelayMs({ aiDelayedAnswerEnabled: true, aiDelayedAnswerSec: 60, ringTimeoutMs: 10000 }), 9000);
  } finally {
    await phone.dispose();
  }
});

test('reply parsing enforces brevity and degrades safely; summary parsing refuses non-boolean need', () => {
  const parsed = parseReply('{"reply":"好的，您贵姓？我来记一下。","end":false}', 60);
  assert.deepEqual(parsed, { reply: '好的，您贵姓？我来记一下。', end: false, transfer: '' });
  assert.equal(parseReply('{"reply":"好的，正在为您转接。","end":false,"transfer":"801"}', 60).transfer, '801');
  assert.equal(parseReply('{"reply":"好的。","end":false,"transfer":801}', 60).transfer, '801');
  assert.equal(parseReply('{"reply":"好的。","end":false,"transfer":"sip:801@pbx"}', 60).transfer, '');
  assert.equal(parseReply('{"reply":"好的。","end":false,"transfer":"12345678901"}', 60).transfer, '');
  const long = parseReply(`{"reply":"${'字'.repeat(80)}","end":true}`, 20);
  assert.equal(long.end, true);
  assert.ok(Array.from(long.reply).length <= 20);
  assert.equal(parseReply('抱歉，我没听清，请再说一遍。', 60).end, false);
  assert.equal(speakable('## 标题\n\n- 第一项\n- 第二项', 100), '标题 第一项 第二项');
  assert.equal(
    speakable('```persona\n{"version":1,"kind":"short","text":"深圳明天阴天，不会下雨。"}\n```', 100),
    '深圳明天阴天，不会下雨。',
  );
  assert.equal(
    speakable('```persona\n{"version":1,"kind":"normal","conclusion":{"lead":"结论先行。","points":["要点一。","要点二。"]},"suggestions":["建议一。"]}\n```', 100),
    '结论先行。 要点一。 要点二。',
  );
  assert.throws(() => parseReply('', 60));
  const summary = parseSummary('{"need":true,"callerName":"王总","request":"约明天维修","details":["3 台空调"],"urgency":"high","callback":"本号码","commitments":["会转告"]}');
  assert.equal(summary.need, true);
  assert.equal(summary.organization, null);
  assert.equal(summary.urgency, 'high');
  assert.throws(() => parseSummary('{"need":"yes","request":"x"}'), /need/);
  assert.throws(() => parseSummary('not json'), /JSON/);
  const organized = parseOrganizedMemory('```json\n{"memory":"【称呼】王总\\n\\n【偏好】  周末联系 ","notes":["合并称呼","删去重复","","  "]}```', 20);
  assert.equal(organized.text, '【称呼】王总\n【偏好】 周末联系');
  assert.deepEqual(organized.notes, ['合并称呼', '删去重复']);
  assert.throws(() => parseOrganizedMemory('{"memory":"   "}', 20), /有效内容/);
  assert.throws(() => parseOrganizedMemory(`{"memory":"${'字'.repeat(21)}"}`, 20), /超过 20 字上限/);
  assert.throws(() => parseOrganizedMemory('不是 JSON', 20), /JSON/);
});

test('session store persists per-customer threads, memories, unread state and calls', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sip-ai-store-'));
  const file = path.join(dir, 'sessions.json');
  try {
    const config = { aiSessionRetentionDays: 30, aiSessionMaxRecords: 200 };
    const store = new AiSessionStore({ getConfig: () => config, file });
    await store.mutate((data) => {
      const a = ensureThread(data, { key: '1001', displayName: '店长', kind: 'customer' });
      a.calls.unshift({
        id: 'call-a', mode: 'customer', peer: '1001', startedAt: new Date().toISOString(), status: 'need', unread: true,
        turns: [{ role: 'caller', text: '约明天维修' }], summary: { need: true, request: '约明天维修', details: [] },
      });
      a.memories.push({ id: 'm1', text: '称呼王总', source: 'manual', createdAt: 'x', updatedAt: 'x' });
      const b = ensureThread(data, { key: '1002', displayName: '值班', kind: 'customer' });
      b.calls.unshift({ id: 'call-b', mode: 'customer', peer: '1002', startedAt: new Date().toISOString(), status: 'no-need', unread: false, turns: [], summary: { need: false, request: '' } });
    });
    assert.equal(unreadCount(store.snapshot()), 1);
    assert.equal(findCall(store.snapshot(), 'call-a').thread.key, '1001');
    await store.mutate((data) => {
      const found = findCall(data, 'call-a');
      found.call.unread = false;
      found.call.status = 'handled';
    });
    // 重新加载验证持久化，并且不同客户的线程/记忆互不串线。
    const reloaded = new AiSessionStore({ getConfig: () => config, file });
    await reloaded.load();
    const snap = reloaded.snapshot();
    assert.equal(snap.threads.length, 2);
    assert.equal(snap.threads.find((t) => t.key === '1001').memories[0].text, '称呼王总');
    assert.equal(snap.threads.find((t) => t.key === '1002').memories.length, 0);
    assert.equal(unreadCount(snap), 0);
    assert.equal(findCall(snap, 'call-a').call.status, 'handled');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('customer memory selection prioritizes AI profile, then newest notes within budget, and lists effective summaries', () => {
  const thread = {
    memories: [
      { id: 'old', source: 'manual', text: '旧'.repeat(500) },
      { id: 'mid', source: 'manual', text: '中'.repeat(700) },
      { id: 'new', source: 'manual', text: '新'.repeat(400) },
      { id: 'auto', source: 'auto', text: '自动记忆不参与手动预算' },
    ],
    calls: [
      { id: 'c0', startedAt: '2026-11-30T09:00:00.000Z', summary: { request: '', details: [] } },
      { id: 'c1', startedAt: '2026-12-01T09:00:00.000Z', summary: { request: '最早', details: [] } },
      { id: 'c2', startedAt: '2026-12-02T09:00:00.000Z', summary: { request: '第二', details: ['带发票'] } },
      { id: 'c3', startedAt: '2026-12-03T09:00:00.000Z', summary: { request: '第三', details: [] } },
      { id: 'c4', startedAt: '2026-12-04T09:00:00.000Z', summary: { request: '最新', details: [] } },
    ],
  };
  const usage = describeCustomerMemory(thread);
  // 手记按新的优先装入 1200 字预算：400+700=1100 装得下，再加最旧 500 字会到 1600，整条不再带入。
  assert.deepEqual(usage.manual.picked.map((item) => item.id), ['mid', 'new']);
  assert.deepEqual(usage.manual.dropped.map((item) => item.id), ['old']);
  assert.equal(usage.manual.total, 3);
  assert.equal(usage.manual.totalChars, 1600);
  assert.equal(usage.manual.pickedChars, 1100);
  assert.equal(usage.manual.budgetChars, 1200);
  // AI 整理档案是长期底座：即使不是数组末尾，也优先于手记带入，不能被新笔记整体挤掉。
  const withProfile = describeCustomerMemory({
    memories: [
      { id: 'profile', source: 'ai', text: '档'.repeat(800) },
      { id: 'old-note', source: 'manual', text: '旧'.repeat(200) },
      { id: 'new-note', source: 'manual', text: '新'.repeat(300) },
    ],
    calls: [],
  });
  assert.deepEqual(withProfile.manual.picked.map((item) => item.id), ['profile', 'new-note']);
  assert.deepEqual(withProfile.manual.dropped.map((item) => item.id), ['old-note']);
  assert.equal(withProfile.manual.pickedChars, 1100);
  // 概要只取最近 3 通有 request 的，按时间倒序并附细节。
  assert.deepEqual(usage.summaries.picked.map((item) => item.callId), ['c4', 'c3', 'c2']);
  assert.equal(usage.summaries.picked[2].request, '第二');
  assert.deepEqual(usage.summaries.picked[2].details, ['带发票']);
  assert.equal(usage.summaries.limit, 3);
  // 正在进行的本通不把自身概要当历史背景。
  assert.deepEqual(describeCustomerMemory(thread, 'c4').summaries.picked.map((item) => item.callId), ['c3', 'c2', 'c1']);
});

test('phone actions route AI memory organize preview, apply, and undo with all parameters', async () => {
  const calls = [];
  const fakePhone = {
    _reception: {
      organizeMemory: async (...args) => {
        calls.push(['organize', ...args]);
        return { ok: true, preview: { text: '档案', notes: [], signature: 's1' } };
      },
      applyOrganizedMemory: async (...args) => {
        calls.push(['apply', ...args]);
        return { ok: true, memoryId: 'ai1' };
      },
      undoOrganizedMemory: async (...args) => {
        calls.push(['undo', ...args]);
        return { ok: true };
      },
    },
  };
  const dispatch = (body) => AiPhoneAdapter.prototype.action.call({ _enabled: () => true, _reception: fakePhone._reception }, body);
  assert.equal((await dispatch({ action: 'ai-memory-organize', threadKey: '1001' })).preview.text, '档案');
  assert.deepEqual(
    await dispatch({
      action: 'ai-memory-organize-apply',
      threadKey: '1001',
      text: '编辑后的档案',
      signature: 's1',
      notes: ['合并重复'],
    }),
    { ok: true, memoryId: 'ai1' },
  );
  assert.deepEqual(await dispatch({ action: 'ai-memory-organize-undo', threadKey: '1001' }), { ok: true });
  assert.deepEqual(calls, [
    ['organize', '1001'],
    ['apply', '1001', '编辑后的档案', 's1', ['合并重复']],
    ['undo', '1001'],
  ]);
});

test('config defaults and bounds the AI SMS reply length limit', () => {
  assert.equal(AI_DEFAULTS.aiSmsReplyMaxChars, 300);
  const defaults = normalizeConfig({ server: '127.0.0.1', username: 'u', recipients: {} });
  assert.equal(defaults.aiSmsReplyMaxChars, 300);
  assert.equal(normalizeConfig({ aiSmsReplyMaxChars: 20 }).aiSmsReplyMaxChars, 20);
  assert.equal(normalizeConfig({ aiSmsReplyMaxChars: 1000 }).aiSmsReplyMaxChars, 1000);
  assert.equal(normalizeConfig({ aiSmsReplyMaxChars: '500' }).aiSmsReplyMaxChars, 500);
  assert.throws(() => normalizeConfig({ aiSmsReplyMaxChars: 19 }), /aiSmsReplyMaxChars/);
  assert.throws(() => normalizeConfig({ aiSmsReplyMaxChars: 1001 }), /aiSmsReplyMaxChars/);
  assert.throws(() => normalizeConfig({ aiSmsReplyMaxChars: 30.5 }), /aiSmsReplyMaxChars/);
  assert.throws(() => normalizeConfig({ aiSmsReplyMaxChars: 'abc' }), /aiSmsReplyMaxChars/);
});
