// 联系人卡片的三个 AI 开关（机主 / AI 短信 / AI 电话）与设置里接听范围、白名单的联动测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { attachAiPhoneToPhone } from '../lib/ai/reception/phone-ai.js';
import {
  addPeerText,
  isOwnerPeer,
  matchesAnswerScope,
  peerList,
  removePeerText,
  shouldAutoAnswer,
  shouldDelayedAutoAnswer,
} from '../lib/ai/policy/policy.js';
import { normalizeConfig } from '../lib/core/config/config.js';
import { ContactStore } from '../lib/telephony/phone/contact-store.js';
import { SipPhoneService, mergeContacts } from '../lib/telephony/phone/service.js';

async function tempFile(name) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-sip-ai-switches-'));
  return { dir, file: path.join(dir, name) };
}

test('policy: owner always matches; allowlist is explicit opt-in in any scope; phoneBlockedFor overrides all/contacts defaults', () => {
  const config = normalizeConfig({
    server: '127.0.0.1',
    username: 'notify',
    password: 'test-password',
    recipients: { 店长: '1001' },
    aiModeEnabled: true,
    aiOwnerPeers: '155',
    aiAnswerScope: 'all',
    aiAnswerAllowlist: '3003',
  });
  const blocked = (peer) => peer === '2002';
  assert.equal(matchesAnswerScope(config, { peer: '2002' }, () => null, blocked), false);
  assert.equal(matchesAnswerScope(config, { peer: '2001' }, () => null, blocked), true);
  // 机主号码不受按号码关闭影响。
  assert.equal(matchesAnswerScope(config, { peer: '155' }, () => null, () => true), true);
  // 白名单是号码级明确允许：全部/仅联系人范围下同样命中，且优先于旧的屏蔽记录。
  assert.equal(matchesAnswerScope(config, { peer: '3003' }, () => null, blocked), true);
  // 白名单范围只看 aiAnswerAllowlist，不受按号码覆盖干扰。
  const allowlist = { ...config, aiAnswerScope: 'allowlist' };
  assert.equal(matchesAnswerScope(allowlist, { peer: '3003' }, () => null, () => true), true);
  assert.equal(matchesAnswerScope(allowlist, { peer: '2001' }, () => null, () => false), false);
  // 仅联系人范围：联系人档案命中但被单独关闭时不接。
  const contacts = { ...config, aiAnswerScope: 'contacts' };
  const contactFor = (peer) => (peer === '2001' ? { name: '李工' } : null);
  assert.equal(matchesAnswerScope(contacts, { peer: '2001' }, contactFor, () => false), true);
  assert.equal(matchesAnswerScope(contacts, { peer: '2001' }, contactFor, () => true), false);
  assert.equal(matchesAnswerScope(contacts, { peer: '2002' }, contactFor, () => false), false);
  // 仅联系人范围下，白名单里的非联系人（在联系人卡片上打开 AI 电话）也会由 AI 接听。
  assert.equal(matchesAnswerScope(contacts, { peer: '3003' }, contactFor, () => true), true);
  // 自动接听/延迟接听同样遵循按号码关闭。
  assert.equal(shouldAutoAnswer(config, { peer: '2002' }, () => null, blocked), false);
  assert.equal(shouldAutoAnswer(config, { peer: '2001' }, () => null, blocked), true);
  const delayed = { ...config, aiModeEnabled: false, aiDelayedAnswerEnabled: true, aiDelayedAnswerSec: 15 };
  assert.equal(shouldDelayedAutoAnswer(delayed, { peer: '2002' }, () => null, blocked), false);
  assert.equal(shouldDelayedAutoAnswer(delayed, { peer: '2001' }, () => null, blocked), true);
});

test('policy: peer text helpers add/remove normalized numbers without duplicates', () => {
  assert.deepEqual(peerList('155, 166；2002\n3003'), ['155', '166', '2002', '3003']);
  assert.equal(addPeerText('155,166', '2002'), '155,166,2002');
  assert.equal(addPeerText('155,166', '155'), '155,166');
  assert.equal(removePeerText('155,166,2002', '166'), '155,2002');
  assert.equal(removePeerText('', '166'), '');
  assert.equal(isOwnerPeer({ aiOwnerPeers: '155,166' }, '166'), true);
  assert.equal(isOwnerPeer({ aiOwnerPeers: '155,166' }, '2002'), false);
});

test('ContactStore persists per-number AI phone overrides, follows renames, and clears on delete', async () => {
  const { dir, file } = await tempFile('contacts-phone.json');
  try {
    const store = new ContactStore({ file, log: () => {} });
    await store.load();
    assert.equal(store.phoneBlocked('2002'), false);
    assert.deepEqual(store.aiPhonePeers(), {});

    const saved = await store.save({ number: '2002', name: '李工' });
    const blocked = await store.setPhoneBlocked('2002', true);
    assert.deepEqual(blocked, { number: '2002', blocked: true });
    assert.equal(store.phoneBlocked('2002'), true);
    assert.equal(store.aiPhonePeers()['2002'].enabled, false);

    const reloaded = new ContactStore({ file, log: () => {} });
    await reloaded.load();
    assert.equal(reloaded.phoneBlocked('2002'), true);
    // 改号：关闭覆盖跟随到新号码，旧号码不残留。
    await reloaded.save({ id: saved.id, number: '2003', name: '李工' });
    assert.equal(reloaded.phoneBlocked('2002'), false);
    assert.equal(reloaded.phoneBlocked('2003'), true);
    // 解除关闭。
    await reloaded.setPhoneBlocked('2003', false);
    assert.equal(reloaded.phoneBlocked('2003'), false);
    assert.deepEqual(reloaded.aiPhonePeers(), {});
    // 删除联系人时覆盖一并清除。
    await reloaded.setPhoneBlocked('2003', true);
    await reloaded.remove(saved.id);
    assert.equal(reloaded.phoneBlocked('2003'), false);

    // 非法输入在写盘前拒绝。
    await assert.rejects(() => reloaded.setPhoneBlocked('bad number', true), /号码格式无效/);
    await assert.rejects(() => reloaded.setPhoneBlocked('2002', 'yes'), /布尔值/);
    assert.deepEqual(reloaded.aiPhonePeers(), {});

    // 损坏或只含非法条目的 aiPhonePeers 按空处理（只接受 enabled === false）。
    await fs.writeFile(file, JSON.stringify({
      version: 1,
      contacts: [],
      aiSmsPeers: {},
      aiPhonePeers: { '5005': { enabled: 'no' }, 'bad number': { enabled: false }, '6006': true },
    }), 'utf8');
    const legacy = new ContactStore({ file, log: () => {} });
    await legacy.load();
    assert.deepEqual(legacy.aiPhonePeers(), {});
    await legacy.dispose();
    await reloaded.dispose();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ContactStore rename and delete boundaries replace stale switches without touching other numbers', async () => {
  const { dir, file } = await tempFile('contacts-switch-boundaries.json');
  try {
    const store = new ContactStore({ file, log: () => {} });
    const first = await store.save({ number: '2002', name: '李工' });

    // 目标号码预先存在孤立开关；原联系人两个开关都关，改号后目标残留必须被替换。
    await store.setAiSms('4004', true);
    await store.setPhoneBlocked('4004', true);
    await store.save({ id: first.id, number: '4004', name: '李工' });
    assert.equal(store.aiSmsEnabled('2002'), false);
    assert.equal(store.aiSmsEnabled('4004'), false);
    assert.equal(store.phoneBlocked('2002'), false);
    assert.equal(store.phoneBlocked('4004'), false);

    // 再打开两个开关并改回 2002：状态完整跟随，旧号码不残留。
    await store.setAiSms('4004', true);
    await store.setPhoneBlocked('4004', true);
    await store.save({ id: first.id, number: '2002', name: '李工' });
    assert.equal(store.aiSmsEnabled('2002'), true);
    assert.equal(store.aiSmsEnabled('4004'), false);
    assert.equal(store.phoneBlocked('2002'), true);
    assert.equal(store.phoneBlocked('4004'), false);

    // 与已有联系人撞号：拒绝且两个联系人和各自开关都不变。
    const second = await store.save({ number: '3003', name: '王工' });
    await store.setAiSms('3003', true);
    await store.setPhoneBlocked('3003', true);
    await assert.rejects(
      () => store.save({ id: first.id, number: '3003', name: '李工' }),
      /已登记/,
    );
    assert.equal(store.snapshot().contacts.length, 2);
    assert.equal(store.aiSmsEnabled('2002'), true);
    assert.equal(store.phoneBlocked('2002'), true);
    assert.equal(store.aiSmsEnabled('3003'), true);
    assert.equal(store.phoneBlocked('3003'), true);

    // 编辑不存在的 id 不能留下孤立开关。
    await assert.rejects(
      () => store.save({ id: 'missing', number: '5005', name: '无' }, { aiSms: true }),
      /不存在/,
    );
    assert.equal(store.aiSmsEnabled('5005'), false);

    // 删除只清理被删号码的本地开关，不影响其他联系人，也不影响未登记号码的孤立设置。
    await store.setAiSms('6006', true);
    await store.setPhoneBlocked('6006', true);
    await store.remove(first.id);
    assert.equal(store.aiSmsEnabled('2002'), false);
    assert.equal(store.phoneBlocked('2002'), false);
    assert.equal(store.aiSmsEnabled('3003'), true);
    assert.equal(store.phoneBlocked('3003'), true);
    assert.equal(store.aiSmsEnabled('6006'), true);
    assert.equal(store.phoneBlocked('6006'), true);
    assert.equal(store.snapshot().contacts.some((item) => item.id === second.id), true);
    await assert.rejects(() => store.remove(first.id), /不存在/);

    const reloaded = new ContactStore({ file, log: () => {} });
    await reloaded.load();
    assert.equal(reloaded.aiSmsEnabled('2002'), false);
    assert.equal(reloaded.phoneBlocked('2002'), false);
    assert.equal(reloaded.aiSmsEnabled('3003'), true);
    assert.equal(reloaded.phoneBlocked('3003'), true);
    assert.equal(reloaded.aiSmsEnabled('6006'), true);
    assert.equal(reloaded.phoneBlocked('6006'), true);
    await reloaded.dispose();
    await store.dispose();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('mergeContacts derives owner/phone/sms switches from config and per-number overrides', () => {
  const contacts = [
    { id: 'a', number: '155', name: '我自己', organization: '', note: '' },
    { id: 'b', number: '2002', name: '李工', organization: '', note: '' },
    { id: 'c', number: '3003', name: '王工', organization: '', note: '' },
  ];
  const all = mergeContacts({}, contacts, { '3003': { enabled: true } }, {
    isOwner: (number) => number === '155',
    aiPhoneBlocked: { '2002': { enabled: false } },
    scope: 'all',
  });
  const byNumber = (list) => new Map(list.map((item) => [
    item.number,
    [item.aiOwnerEnabled, item.aiPhoneEnabled, item.aiSmsEnabled],
  ]));
  const allSwitches = byNumber(all);
  assert.deepEqual(
    ['155', '2002', '3003'].map((number) => allSwitches.get(number)),
    [
      [true, true, true],
      [false, false, false],
      [false, true, true],
    ],
  );
  // 白名单范围只认 aiAnswerAllowlist；机主始终开启。
  const allowlist = mergeContacts({}, contacts, {}, {
    isOwner: (number) => number === '155',
    aiPhoneBlocked: {},
    scope: 'allowlist',
    aiAnswerAllowlist: '2002',
  });
  const allowlistPhone = new Map(allowlist.map((item) => [item.number, item.aiPhoneEnabled]));
  assert.deepEqual(
    ['155', '2002', '3003'].map((number) => allowlistPhone.get(number)),
    [true, true, false],
  );
  // 未传第四参时保持旧行为：全部号码 AI 电话开启。
  const legacy = mergeContacts({}, [{ number: '2002', name: '李工' }]);
  assert.equal(legacy[0].aiPhoneEnabled, true);
  assert.equal(legacy[0].aiOwnerEnabled, false);
  assert.equal(legacy[0].aiSmsEnabled, false);
});

function fakeEditor(rawConfig) {
  const entry = { id: 'sip-notify', config: rawConfig };
  let edits = 0;
  return {
    entry,
    get edits() { return edits; },
    entries: () => [entry],
    edit: async (target, mutator) => {
      assert.equal(target, entry);
      const next = mutator(rawConfig);
      for (const key of Object.keys(rawConfig)) delete rawConfig[key];
      Object.assign(rawConfig, next);
      edits += 1;
    },
  };
}

function createPhone(rawConfig, editor, contactFile) {
  const notifier = new EventEmitter();
  notifier.getLiveCalls = () => [];
  notifier.getLiveDialog = () => null;
  notifier.getRegistrationState = () => ({ configured: true, registered: true, stackActive: true });
  notifier.sendSms = async () => ({ id: 'sms-out', timestamp: '2026-01-01T00:00:00.000Z' });
  const phone = new SipPhoneService({
    ctx: editor ? { get: (name) => (name === 'configEditor' ? editor : undefined) } : {},
    getConfig: () => normalizeConfig(rawConfig),
    notifier,
    contactFile,
    log: () => {},
  });
  const ai = attachAiPhoneToPhone(phone);
  return { phone, notifier, ai };
}

test('SipPhoneService three switches stay linked with answer scope and allowlist', async () => {
  const { dir, file } = await tempFile('phone-switches.json');
  const rawConfig = {
    server: '127.0.0.1',
    username: 'notify',
    password: 'test-password',
    recipients: { 店长: '1001' },
    aiModeEnabled: true,
    aiAnswerScope: 'all',
    aiAnswerAllowlist: '',
    aiOwnerPeers: '',
  };
  const editor = fakeEditor(rawConfig);
  const { phone, ai } = createPhone(rawConfig, editor, file);
  try {
    await phone.action({ action: 'contact-save', contact: { number: '2002', name: '李工' } });
    let state = await phone.state();
    let contact = state.contacts.find((item) => item.number === '2002');
    // 全部范围默认：新联系人 AI 电话开启，AI 短信默认关闭，非机主。
    assert.equal(contact.aiOwnerEnabled, false);
    assert.equal(contact.aiPhoneEnabled, true);
    assert.equal(contact.aiSmsEnabled, false);
    assert.equal(state.aiAnswerAllowlist, '');
    assert.equal(state.aiOwnerPeers, '');

    // AI 短信：只动联系人存储，不碰配置。
    const editsBefore = editor.edits;
    await phone.action({ action: 'set-ai-sms', number: '2002', enabled: true });
    assert.equal(editor.edits, editsBefore);
    assert.equal(await ai.isAiSmsEnabled('2002'), true);
    state = await phone.state();
    contact = state.contacts.find((item) => item.number === '2002');
    assert.equal(contact.aiSmsEnabled, true);
    assert.equal(contact.aiPhoneEnabled, true);

    // AI 电话关闭（全部范围）：写本地关闭覆盖，不写入白名单。
    const phoneOff = await phone.action({ action: 'set-ai-phone', number: '2002', enabled: false });
    assert.equal(phoneOff.ok, true);
    assert.equal(phoneOff.persisted, true);
    assert.equal(rawConfig.aiAnswerAllowlist, '');
    state = await phone.state();
    contact = state.contacts.find((item) => item.number === '2002');
    assert.equal(contact.aiPhoneEnabled, false);
    assert.equal(state.aiPhonePeers['2002'].enabled, false);
    // 策略层同步：2002 不自动接听，1001 仍自动接听。
    assert.equal(ai.reception.shouldAutoAnswer(phone._effectiveConfig(), { peer: '2002' }), false);
    assert.equal(ai.reception.shouldAutoAnswer(phone._effectiveConfig(), { peer: '1001' }), true);
    assert.equal(await ai.isAiSmsEnabled('2002'), true);

    // AI 电话重新开启：清除关闭覆盖，并把号码记入白名单（切到仅白名单时保持开启）。
    const phoneOn = await phone.action({ action: 'set-ai-phone', number: '2002', enabled: true });
    assert.equal(phoneOn.persisted, true);
    assert.equal(rawConfig.aiAnswerAllowlist, '2002');
    state = await phone.state();
    contact = state.contacts.find((item) => item.number === '2002');
    assert.equal(contact.aiPhoneEnabled, true);
    assert.equal(state.aiPhonePeers['2002'], undefined);
    assert.equal(state.aiAnswerAllowlist, '2002');

    // 机主：写回 aiOwnerPeers，并隐含 AI 电话与 AI 短信。
    const ownerOn = await phone.action({ action: 'set-ai-owner', number: '2002', enabled: true });
    assert.equal(ownerOn.persisted, true);
    assert.equal(rawConfig.aiOwnerPeers, '2002');
    state = await phone.state();
    contact = state.contacts.find((item) => item.number === '2002');
    assert.equal(contact.aiOwnerEnabled, true);
    assert.equal(contact.aiPhoneEnabled, true);
    assert.equal(contact.aiSmsEnabled, true);
    assert.equal(state.aiOwnerPeers, '2002');
    assert.equal(await ai.isAiSmsEnabled('2002'), true);
    // 即使本地短信开关为关，机主号码仍由 AI 接管短信。
    await phone._contacts.setAiSms('2002', false);
    assert.equal(await ai.isAiSmsEnabled('2002'), true);
    // 机主号码不能被单独关闭 AI 短信或 AI 电话。
    await assert.rejects(
      () => phone.action({ action: 'set-ai-sms', number: '2002', enabled: false }),
      /机主号码/,
    );
    await assert.rejects(
      () => phone.action({ action: 'set-ai-phone', number: '2002', enabled: false }),
      /机主号码/,
    );
    // 即使本地关闭覆盖存在，机主号码仍命中策略。
    await phone._contacts.setPhoneBlocked('2002', true);
    assert.equal(ai.reception.shouldAutoAnswer(phone._effectiveConfig(), { peer: '2002' }), true);

    // 关闭机主：不再隐含，回到存储/覆盖的真实状态。
    const ownerOff = await phone.action({ action: 'set-ai-owner', number: '2002', enabled: false });
    assert.equal(ownerOff.persisted, true);
    assert.equal(rawConfig.aiOwnerPeers, '');
    assert.equal(await ai.isAiSmsEnabled('2002'), false);
    state = await phone.state();
    contact = state.contacts.find((item) => item.number === '2002');
    assert.equal(contact.aiOwnerEnabled, false);
    // 之前打开 AI 电话时号码已写入白名单（2002），而白名单是号码级明确允许、任何范围都优先命中，
    // 所以关闭机主后 AI 电话仍保持开启；AI 短信只看本地开关，回到关闭。
    assert.equal(rawConfig.aiAnswerAllowlist, '2002');
    assert.equal(contact.aiPhoneEnabled, true);
    assert.equal(contact.aiSmsEnabled, false);
    // 设置机主会清除该号码的 AI 电话关闭覆盖。
    await phone._contacts.setPhoneBlocked('2002', true);
    await phone.action({ action: 'set-ai-owner', number: '2002', enabled: true });
    assert.equal((await phone.state()).aiPhonePeers['2002'], undefined);
    await phone.action({ action: 'set-ai-owner', number: '2002', enabled: false });

    // 切换到仅白名单范围：AI 电话开关直接增删 aiAnswerAllowlist。
    rawConfig.aiAnswerScope = 'allowlist';
    rawConfig.aiAnswerAllowlist = '1001';
    state = await phone.state();
    assert.equal(state.contacts.find((item) => item.number === '2002').aiPhoneEnabled, false);
    assert.equal(state.contacts.find((item) => item.number === '1001').aiPhoneEnabled, true);
    await phone.action({ action: 'set-ai-phone', number: '2002', enabled: true });
    assert.equal(rawConfig.aiAnswerAllowlist, '1001,2002');
    state = await phone.state();
    assert.equal(state.contacts.find((item) => item.number === '2002').aiPhoneEnabled, true);
    assert.equal(ai.reception.shouldAutoAnswer(phone._effectiveConfig(), { peer: '2002' }), true);
    await phone.action({ action: 'set-ai-phone', number: '2002', enabled: false });
    assert.equal(rawConfig.aiAnswerAllowlist, '1001');
    state = await phone.state();
    assert.equal(state.contacts.find((item) => item.number === '2002').aiPhoneEnabled, false);
    // 仅白名单下机主号码仍始终开启。
    await phone.action({ action: 'set-ai-owner', number: '2002', enabled: true });
    state = await phone.state();
    contact = state.contacts.find((item) => item.number === '2002');
    assert.equal(contact.aiOwnerEnabled, true);
    assert.equal(contact.aiPhoneEnabled, true);
    assert.equal(rawConfig.aiAnswerAllowlist, '1001');

    // 非法输入被拒绝且不改动状态。
    await assert.rejects(
      () => phone.action({ action: 'set-ai-owner', number: 'bad number', enabled: true }),
      /号码格式无效/,
    );
    await assert.rejects(
      () => phone.action({ action: 'set-ai-phone', number: 'bad number', enabled: true }),
      /号码格式无效/,
    );
    await assert.rejects(
      () => phone.action({ action: 'set-ai-owner', number: '3003', enabled: 'yes' }),
      /布尔值/,
    );
    await assert.rejects(
      () => phone.action({ action: 'set-ai-phone', number: '3003', enabled: 'yes' }),
      /布尔值/,
    );
  } finally {
    await phone.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('SipPhoneService moves all three switches on contact rename and clears them on delete', async () => {
  const { dir, file } = await tempFile('phone-switches-boundaries.json');
  const rawConfig = {
    server: '127.0.0.1',
    username: 'notify',
    password: 'test-password',
    recipients: { 店长: '1001' },
    aiModeEnabled: true,
    aiAnswerScope: 'all',
    aiAnswerAllowlist: '',
    aiOwnerPeers: '',
  };
  const editor = fakeEditor(rawConfig);
  const { phone, ai } = createPhone(rawConfig, editor, file);
  try {
    const saved = await phone.action({ action: 'contact-save', contact: { number: '2002', name: '李工' } });
    const id = saved.contact.id;
    await phone.action({ action: 'set-ai-sms', number: '2002', enabled: true });
    await phone.action({ action: 'set-ai-phone', number: '2002', enabled: true });
    await phone.action({ action: 'set-ai-owner', number: '2002', enabled: true });
    assert.equal(rawConfig.aiOwnerPeers, '2002');
    assert.equal(rawConfig.aiAnswerAllowlist, '2002');

    // 改号：配置里的机主/白名单与本地 AI 短信/电话覆盖一起迁移，旧号码不残留。
    const renamed = await phone.action({
      action: 'contact-save',
      contact: { id, number: '2003', name: '李工' },
    });
    assert.equal(renamed.ok, true);
    assert.equal(renamed.warning, undefined);
    assert.equal(renamed.contact.number, '2003');
    assert.equal(rawConfig.aiOwnerPeers, '2003');
    assert.equal(rawConfig.aiAnswerAllowlist, '2003');
    let state = await phone.state();
    assert.equal(state.contacts.some((item) => item.number === '2002'), false);
    let contact = state.contacts.find((item) => item.number === '2003');
    assert.deepEqual(
      [contact.aiOwnerEnabled, contact.aiPhoneEnabled, contact.aiSmsEnabled],
      [true, true, true],
    );
    assert.equal(state.aiSmsPeers['2002'], undefined);
    assert.equal(state.aiSmsPeers['2003'].enabled, true);
    assert.equal(state.aiPhonePeers['2002'], undefined);
    assert.equal(await ai.isAiSmsEnabled('2002'), false);
    assert.equal(await ai.isAiSmsEnabled('2003'), true);

    // 删除：配置项与本地开关一并清除。
    const deleted = await phone.action({ action: 'contact-delete', id });
    assert.equal(deleted.ok, true);
    assert.equal(deleted.warning, undefined);
    assert.equal(rawConfig.aiOwnerPeers, '');
    assert.equal(rawConfig.aiAnswerAllowlist, '');
    state = await phone.state();
    assert.equal(state.contacts.some((item) => item.number === '2003'), false);
    assert.equal(state.aiSmsPeers['2003'], undefined);
    assert.equal(state.aiPhonePeers['2003'], undefined);
    assert.equal(await ai.isAiSmsEnabled('2003'), false);

    // 已删除的 id 再删除或编辑必须拒绝，且不能产生新开关。
    await assert.rejects(() => phone.action({ action: 'contact-delete', id }), /不存在/);
    await assert.rejects(
      () => phone.action({ action: 'contact-save', contact: { id, number: '2004', name: '李工' } }),
      /不存在/,
    );
    assert.equal(rawConfig.aiOwnerPeers, '');
    assert.equal(rawConfig.aiAnswerAllowlist, '');
    assert.equal((await phone.state()).aiSmsPeers['2004'], undefined);

    // 改号到已有机主/白名单配置的目标号码时，以被编辑联系人的状态为准，不能把目标旧状态带进来。
    await phone.action({ action: 'set-ai-phone', number: '4004', enabled: true });
    await phone.action({ action: 'set-ai-owner', number: '4004', enabled: true });
    assert.equal(rawConfig.aiOwnerPeers, '4004');
    assert.equal(rawConfig.aiAnswerAllowlist, '4004');
    const third = await phone.action({ action: 'contact-save', contact: { number: '3003', name: '王工' } });
    await phone.action({
      action: 'contact-save',
      contact: { id: third.contact.id, number: '4004', name: '王工' },
    });
    assert.equal(rawConfig.aiOwnerPeers, '');
    assert.equal(rawConfig.aiAnswerAllowlist, '');
    state = await phone.state();
    contact = state.contacts.find((item) => item.number === '4004');
    assert.equal(contact.aiOwnerEnabled, false);
    assert.equal(contact.aiPhoneEnabled, true);
    assert.equal(contact.aiSmsEnabled, false);
    assert.equal(state.aiSmsPeers['4004'], undefined);
    assert.equal(state.aiPhonePeers['4004'], undefined);
  } finally {
    await phone.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('SipPhoneService rename/delete config sync falls back to memory overrides with a warning', async () => {
  const { dir, file } = await tempFile('phone-switches-boundary-fallback.json');
  const rawConfig = {
    server: '127.0.0.1',
    username: 'notify',
    password: 'test-password',
    recipients: {},
    aiModeEnabled: true,
    aiAnswerScope: 'all',
    aiAnswerAllowlist: '2002',
    aiOwnerPeers: '2002',
  };
  const failingEditor = {
    entries: () => [{ id: 'sip-notify', config: rawConfig }],
    edit: async () => { throw new Error('disk full'); },
  };
  const { phone, ai } = createPhone(rawConfig, failingEditor, file);
  try {
    const saved = await phone.action({
      action: 'contact-save',
      contact: { number: '2002', name: '李工' },
      aiSms: true,
    });
    const id = saved.contact.id;
    const renamed = await phone.action({
      action: 'contact-save',
      contact: { id, number: '2003', name: '李工' },
    });
    assert.equal(renamed.ok, true);
    assert.equal(renamed.persisted, undefined);
    assert.match(renamed.warning, /仅本次运行生效/);
    // 配置写回失败时磁盘配置仍是旧值，但运行期覆盖已指向新号码，三个开关都保持开启。
    assert.equal(rawConfig.aiOwnerPeers, '2002');
    assert.equal(rawConfig.aiAnswerAllowlist, '2002');
    let state = await phone.state();
    assert.equal(state.aiOwnerPeers, '2003');
    assert.equal(state.aiAnswerAllowlist, '2003');
    let contact = state.contacts.find((item) => item.number === '2003');
    assert.deepEqual(
      [contact.aiOwnerEnabled, contact.aiPhoneEnabled, contact.aiSmsEnabled],
      [true, true, true],
    );
    assert.equal(state.aiSmsPeers['2002'], undefined);
    assert.equal(state.aiSmsPeers['2003'].enabled, true);

    const deleted = await phone.action({ action: 'contact-delete', id });
    assert.equal(deleted.ok, true);
    assert.match(deleted.warning, /仅本次运行生效/);
    state = await phone.state();
    assert.equal(state.aiOwnerPeers, '');
    assert.equal(state.aiAnswerAllowlist, '');
    assert.equal(state.aiSmsPeers['2003'], undefined);
    assert.equal(state.aiPhonePeers['2003'], undefined);
    assert.equal(state.contacts.some((item) => item.number === '2003'), false);
  } finally {
    await phone.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('SipPhoneService falls back to in-memory overrides with a warning when config cannot be saved', async () => {
  const { dir, file } = await tempFile('phone-switches-fallback.json');
  const rawConfig = {
    server: '127.0.0.1',
    username: 'notify',
    password: 'test-password',
    recipients: { 店长: '1001' },
    aiModeEnabled: true,
    aiAnswerScope: 'all',
    aiAnswerAllowlist: '',
    aiOwnerPeers: '',
  };
  // 没有 configEditor：写回不可用。
  const { phone, ai } = createPhone(rawConfig, null, file);
  try {
    await phone.action({ action: 'contact-save', contact: { number: '3003', name: '赵工' } });
    const owner = await phone.action({ action: 'set-ai-owner', number: '3003', enabled: true });
    assert.equal(owner.ok, true);
    assert.equal(owner.persisted, false);
    assert.match(owner.warning, /仅本次运行生效/);
    assert.equal(rawConfig.aiOwnerPeers, '');
    let state = await phone.state();
    let contact = state.contacts.find((item) => item.number === '3003');
    assert.equal(contact.aiOwnerEnabled, true);
    assert.equal(contact.aiPhoneEnabled, true);
    assert.equal(contact.aiSmsEnabled, true);
    assert.equal(state.aiOwnerPeers, '3003');
    assert.equal(await ai.isAiSmsEnabled('3003'), true);

    // 关闭 AI 电话同样在本次运行内生效。
    await phone.action({ action: 'set-ai-owner', number: '3003', enabled: false });
    const off = await phone.action({ action: 'set-ai-phone', number: '3003', enabled: false });
    // 全部范围下关闭 AI 电话只写本地关闭覆盖，不需要写回配置，因此没有告警。
    assert.equal(off.ok, true);
    assert.equal(off.warning, undefined);
    state = await phone.state();
    contact = state.contacts.find((item) => item.number === '3003');
    assert.equal(contact.aiOwnerEnabled, false);
    assert.equal(contact.aiPhoneEnabled, false);
    assert.equal(ai.reception.shouldAutoAnswer(phone._effectiveConfig(), { peer: '3003' }), false);

    // 写回失败（editor 抛错）也降级为内存覆盖并给出 warning。
    const failingEditor = {
      entries: () => [{ id: 'sip-notify', config: rawConfig }],
      edit: async () => { throw new Error('disk full'); },
    };
    const second = createPhone(rawConfig, failingEditor, file);
    try {
      const failed = await second.phone.action({ action: 'set-ai-owner', number: '1001', enabled: true });
      assert.equal(failed.persisted, false);
      assert.match(failed.warning, /仅本次运行生效/);
      const secondState = await second.phone.state();
      assert.equal(secondState.contacts.find((item) => item.number === '1001').aiOwnerEnabled, true);
      assert.equal(secondState.aiOwnerPeers, '1001');
      // 再次写回失败时覆盖仍随开关更新，而不是停留在旧值。
      await second.phone.action({ action: 'set-ai-owner', number: '1001', enabled: false });
      const after = await second.phone.state();
      assert.equal(after.contacts.find((item) => item.number === '1001').aiOwnerEnabled, false);
      assert.equal(after.aiOwnerPeers, '');
    } finally {
      await second.phone.dispose();
    }
  } finally {
    await phone.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('SipPhoneService uses ctx.fiber.entry for config write-back when available', async () => {
  const { dir, file } = await tempFile('phone-switches-fiber.json');
  const rawConfig = {
    server: '127.0.0.1',
    username: 'notify',
    password: 'test-password',
    recipients: {},
    aiModeEnabled: true,
    aiAnswerScope: 'all',
    aiAnswerAllowlist: '',
    aiOwnerPeers: '',
  };
  const entry = { config: rawConfig };
  const editor = {
    // 不提供 entries：只能通过 ctx.fiber.entry 找到配置行。
    edit: async (target, mutator) => {
      assert.equal(target, entry);
      const next = mutator(rawConfig);
      for (const key of Object.keys(rawConfig)) delete rawConfig[key];
      Object.assign(rawConfig, next);
    },
  };
  const notifier = new EventEmitter();
  notifier.getLiveCalls = () => [];
  notifier.getLiveDialog = () => null;
  notifier.getRegistrationState = () => ({ configured: true, registered: true, stackActive: true });
  notifier.sendSms = async () => ({ id: 'sms-out', timestamp: '2026-01-01T00:00:00.000Z' });
  const phone = new SipPhoneService({
    ctx: {
      fiber: { entry },
      get: (name) => (name === 'configEditor' ? editor : undefined),
    },
    getConfig: () => normalizeConfig(rawConfig),
    notifier,
    contactFile: file,
    log: () => {},
  });
  const ai = attachAiPhoneToPhone(phone);
  try {
    const result = await phone.action({ action: 'set-ai-owner', number: '155', enabled: true });
    assert.equal(result.persisted, true);
    assert.equal(result.warning, undefined);
    assert.equal(rawConfig.aiOwnerPeers, '155');
    assert.equal(await ai.isAiSmsEnabled('155'), true);
  } finally {
    await phone.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
