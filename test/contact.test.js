// 联系人模块离线测试：字段校验、JSON 持久化、与通知对象合并，以及软电话动作。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { attachAiPhoneToPhone } from '../lib/ai/reception/phone-ai.js';

import { normalizeConfig } from '../lib/core/config/config.js';
import {
  ContactStore,
  normalizeContactInput,
} from '../lib/telephony/phone/contact-store.js';
import { mergeContacts, SipPhoneService } from '../lib/telephony/phone/service.js';

async function tempFile(name = 'contacts.json') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-sip-contacts-'));
  return { dir, file: path.join(dir, name) };
}

test('normalizeContactInput validates and trims contact fields', () => {
  assert.deepEqual(normalizeContactInput({
    number: ' 13800138000 ',
    name: ' 王经理 ',
    organization: ' 星河科技 ',
    note: ' 老客户 ',
  }), {
    number: '13800138000',
    name: '王经理',
    organization: '星河科技',
    note: '老客户',
  });
  assert.throws(() => normalizeContactInput({ number: 'sip:1001@host', name: '王' }), /号码格式无效/);
  assert.throws(() => normalizeContactInput({ number: '1001', name: '   ' }), /姓名/);
  assert.throws(() => normalizeContactInput({ number: '1001', name: '王', note: 'a'.repeat(501) }), /备注/);
  assert.throws(() => normalizeContactInput(null), /格式无效/);
});

test('ContactStore persists create/update/delete and rejects duplicate numbers', async () => {
  const { dir, file } = await tempFile();
  try {
    const store = new ContactStore({ file, log: () => {} });
    const first = await store.save({ number: '2001', name: '李工', organization: '研发部', note: '负责人' });
    assert.ok(first.id);
    assert.equal(first.name, '李工');
    await assert.rejects(() => store.save({ number: '2001', name: '重复' }), /已登记/);

    const updated = await store.save({
      id: first.id,
      number: '2001',
      name: '李工程师',
      organization: '星辰科技',
      note: '偏好短信',
    });
    assert.equal(updated.id, first.id);
    assert.equal(updated.name, '李工程师');
    await assert.rejects(() => store.save({ id: 'missing', number: '2002', name: '无' }), /不存在/);

    const reloaded = new ContactStore({ file, log: () => {} });
    const list = await reloaded.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].organization, '星辰科技');
    await reloaded.remove(first.id);
    assert.deepEqual(await new ContactStore({ file }).list(), []);
    await assert.rejects(() => reloaded.remove(first.id), /不存在/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ContactStore tolerates missing or corrupt files without blocking the phone panel', async () => {
  const { dir, file } = await tempFile();
  try {
    const missing = new ContactStore({ file });
    assert.deepEqual(await missing.list(), []);
    await fs.writeFile(file, '{broken json', 'utf8');
    const corrupt = new ContactStore({ file, log: () => {} });
    assert.deepEqual(await corrupt.list(), []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('mergeContacts keeps configured recipient aliases and adds contact profiles', () => {
  const merged = mergeContacts({ 店长: '1001' }, [
    {
      id: 'c1',
      number: '1001',
      name: '王强',
      organization: '星河科技',
      note: '店长',
      createdAt: 'a',
      updatedAt: 'b',
    },
    {
      id: 'c2',
      number: '2002',
      name: '李工',
      organization: '研发部',
      note: '',
      createdAt: 'a',
      updatedAt: 'b',
    },
  ]);
  assert.equal(merged.length, 2);
  assert.deepEqual(
    { alias: merged[0].alias, number: merged[0].number, name: merged[0].name, organization: merged[0].organization, source: merged[0].source },
    { alias: '店长', number: '1001', name: '王强', organization: '星河科技', source: 'both' },
  );
  assert.equal(merged[1].alias, '');
  assert.equal(merged[1].source, 'book');
});

test('SipPhoneService exposes contact actions, merged state, and contact-book AI scope', async () => {
  const { dir, file } = await tempFile();
  const notifier = new EventEmitter();
  notifier.getLiveCalls = () => [];
  notifier.getLiveDialog = () => null;
  notifier.getRegistrationState = () => ({ configured: true, registered: true, stackActive: true });
  let dialTarget = null;
  notifier.startLiveCall = async (options) => {
    dialTarget = options.target;
    return { callId: 'call-1', state: 'active', peer: options.target.number, direction: 'outbound' };
  };
  const config = normalizeConfig({
    server: '127.0.0.1',
    username: 'notify',
    password: 'test-password',
    recipients: { 店长: '1001' },
    aiAnswerScope: 'contacts',
    aiModeEnabled: true,
  });
  const phone = new SipPhoneService({
    ctx: {},
    getConfig: () => config,
    notifier,
    contactFile: file,
    log: () => {},
  });
  const ai = attachAiPhoneToPhone(phone);
  try {
    const saved = await phone.action({
      action: 'contact-save',
      contact: { number: '2002', name: '李工', organization: '研发部', note: '负责售后' },
    });
    assert.equal(saved.ok, true);
    assert.ok(saved.contact.id);
    const state = await phone.state();
    assert.equal(state.contacts.length, 2);
    assert.equal(state.contacts[0].alias, '店长');
    assert.equal(state.contacts[0].name, '店长');
    const bookContact = state.contacts.find((contact) => contact.number === '2002');
    assert.equal(bookContact.name, '李工');
    assert.equal(bookContact.organization, '研发部');
    assert.equal(bookContact.note, '负责售后');

    // 联系人模块中的号码也算「仅联系人」接听范围；不写回模型可见的 recipients。
    assert.equal(config.recipients['2002'], undefined);
    assert.equal(ai.reception.matchesAnswerScope(config, { peer: '2002' }), true);

    // 给已有通知对象补充资料：alias 仍保留，展示姓名/公司。
    const enriched = await phone.action({
      action: 'contact-save',
      contact: { number: '1001', name: '王强', organization: '星河科技', note: '' },
    });
    let next = await phone.state();
    const recipient = next.contacts.find((contact) => contact.number === '1001');
    assert.equal(recipient.alias, '店长');
    assert.equal(recipient.name, '王强');
    assert.equal(recipient.source, 'both');

    // 删除独立资料后，配置的通知对象仍保留并回退显示别名。
    await phone.action({ action: 'contact-delete', id: enriched.contact.id });
    next = await phone.state();
    assert.equal(next.contacts.find((contact) => contact.number === '1001').name, '店长');

    // 联系人号码可直接外呼，日志别名优先使用联系人姓名（不要求进入 recipients）。
    await phone.dial({ number: '2002', mode: 'softphone' });
    assert.deepEqual(dialTarget, { alias: '李工', number: '2002' });
    await assert.rejects(
      () => phone.action({ action: 'contact-save', contact: { number: '2002', name: '重复' } }),
      /已登记/,
    );
  } finally {
    await phone.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 大数据量联系人：默认只返回一页，搜索/翻页由 Host 切片；越界页码、超大 limit、
// 负数参数与超长搜索词都必须被收敛，不能把 5000 条联系人一次性塞给面板。
test('SipPhoneService pages and searches thousands of contacts without loading all at once', async () => {
  const { dir, file } = await tempFile('many-contacts.json');
  const totalSaved = 5000;
  const contacts = Array.from({ length: totalSaved }, (_, index) => ({
    id: `contact-${index}`,
    number: `n${index}`,
    name: `客户${index}`,
    organization: index % 2 === 0 ? '星河科技' : '远山贸易',
    note: index % 100 === 0 ? '重点客户' : '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }));
  await fs.writeFile(file, JSON.stringify({ version: 1, contacts }, null, 2), 'utf8');
  const notifier = new EventEmitter();
  notifier.getLiveCalls = () => [];
  notifier.getRegistrationState = () => ({ configured: true, registered: true, stackActive: true });
  const config = normalizeConfig({
    server: '127.0.0.1',
    username: 'notify',
    password: 'test-password',
    recipients: { 店长: '1001' },
  });
  const phone = new SipPhoneService({
    ctx: {},
    getConfig: () => config,
    notifier,
    contactFile: file,
    log: () => {},
  });
  const ai = attachAiPhoneToPhone(phone);
  try {
    const overview = await phone.state();
    assert.equal(overview.contacts.length, 50);
    assert.equal(overview.contactsPage.offset, 0);
    assert.equal(overview.contactsPage.limit, 50);
    assert.equal(overview.contactsPage.total, totalSaved + 1);
    assert.equal(overview.contactsPage.hasMore, true);
    assert.equal(overview.contacts[0].alias, '店长');
    assert.equal(overview.contacts.some((contact) => contact.number === 'n4999'), false);
    assert.ok(JSON.stringify(overview).length < 60 * 1024, 'overview must stay bounded');

    const second = await phone.state({
      section: 'contacts',
      contactsOffset: 50,
      contactsLimit: 50,
    });
    assert.equal(second.contacts.length, 50);
    assert.equal(second.contactsPage.offset, 50);
    assert.equal(second.contacts.some((contact) => contact.number === '1001'), false);
    const firstPageIds = new Set(overview.contacts.map((contact) => contact.id));
    assert.equal(second.contacts.some((contact) => firstPageIds.has(contact.id)), false);

    const last = await phone.state({
      section: 'contacts',
      contactsOffset: totalSaved - 10,
      contactsLimit: 50,
    });
    assert.equal(last.contactsPage.hasMore, false);
    assert.equal(last.contacts.length, 11);

    const found = await phone.state({
      section: 'contacts',
      contactsQuery: '客户4999',
      contactsLimit: 20,
    });
    assert.equal(found.contactsPage.total, 1);
    assert.equal(found.contacts.length, 1);
    assert.equal(found.contacts[0].name, '客户4999');
    assert.equal(found.contactsPage.query, '客户4999');

    const notes = await phone.state({
      section: 'contacts',
      contactsQuery: '重点客户',
      contactsOffset: 20,
      contactsLimit: 20,
    });
    assert.equal(notes.contactsPage.total, 50);
    assert.equal(notes.contacts.length, 20);
    assert.equal(notes.contactsPage.hasMore, true);
    assert.ok(notes.contacts.every((contact) => contact.note === '重点客户'));

    const clamped = await phone.state({
      section: 'contacts',
      contactsOffset: -99,
      contactsLimit: 99999,
    });
    assert.equal(clamped.contactsPage.offset, 0);
    assert.equal(clamped.contactsPage.limit, 200);
    assert.equal(clamped.contacts.length, 200);
    assert.equal(clamped.contactsPage.hasMore, true);

    const zeroLimit = await phone.state({ section: 'contacts', contactsLimit: 0 });
    assert.equal(zeroLimit.contactsPage.limit, 50);
    assert.equal(zeroLimit.contacts.length, 50);

    const beyond = await phone.state({
      section: 'contacts',
      contactsOffset: 99999,
      contactsLimit: 50,
    });
    assert.deepEqual(beyond.contacts, []);
    assert.equal(beyond.contactsPage.hasMore, false);
    assert.equal(beyond.contactsPage.total, totalSaved + 1);

    const longQuery = await phone.state({
      section: 'contacts',
      contactsQuery: '客'.repeat(500),
    });
    assert.equal(longQuery.contactsPage.query.length, 100);
    assert.equal(longQuery.contactsPage.total, 0);
    assert.deepEqual(longQuery.contacts, []);
  } finally {
    await phone.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ContactStore persists per-number AI SMS switches, follows renames, and clears on delete', async () => {
  const { dir, file } = await tempFile('ai-sms-contacts.json');
  try {
    const store = new ContactStore({ file, log: () => {} });
    const saved = await store.save({ number: '2002', name: '李工' });
    assert.equal(store.aiSmsEnabled('2002'), false);
    assert.deepEqual(store.aiSmsPeers(), {});

    const before = store.revision;
    const toggled = await store.setAiSms(' 2002 ', true);
    assert.deepEqual(toggled, { number: '2002', enabled: true });
    assert.ok(store.revision > before);
    assert.equal(store.aiSmsEnabled('2002'), true);
    const peers = store.aiSmsPeers();
    assert.equal(peers['2002'].enabled, true);
    // 返回副本：调用方改它不会影响内部状态。
    peers['2002'].enabled = false;
    assert.equal(store.aiSmsEnabled('2002'), true);

    // 重新载入同一文件后开关仍在。
    const reloaded = new ContactStore({ file, log: () => {} });
    await reloaded.load();
    assert.equal(reloaded.aiSmsEnabled('2002'), true);

    // 关闭即删除条目，避免存储无限增长。
    await reloaded.setAiSms('2002', false);
    assert.equal(reloaded.aiSmsEnabled('2002'), false);
    assert.deepEqual(reloaded.snapshot().aiSmsPeers, {});

    // 非法号码与非布尔开关必须拒绝。
    await assert.rejects(() => reloaded.setAiSms('bad number', true), /号码格式无效/);
    await assert.rejects(() => reloaded.setAiSms('2002', 'yes'), /布尔值/);
    await assert.rejects(() => reloaded.setAiSms('', true), /号码格式无效/);

    // 联系人表单保存时同一份存储更新开关；contact 本身不携带开关字段。
    const savedOn = await reloaded.save(
      { id: saved.id, number: '2002', name: '李工', organization: '', note: '' },
      { aiSms: true },
    );
    assert.equal(savedOn.aiSms, undefined);
    assert.equal(reloaded.aiSmsEnabled('2002'), true);
    // 未传 aiSms 的普通编辑沿用该号码既有开关。
    await reloaded.save({ id: saved.id, number: '2002', name: '李工改', organization: '', note: '' });
    assert.equal(reloaded.aiSmsEnabled('2002'), true);
    // 编辑改号：开关跟随到新号码，旧号码不残留。
    await reloaded.save({ id: saved.id, number: '2003', name: '李工改', organization: '', note: '' });
    assert.equal(reloaded.aiSmsEnabled('2003'), true);
    assert.equal(reloaded.aiSmsEnabled('2002'), false);
    // 显式关闭后编辑仍保持关闭。
    await reloaded.save(
      { id: saved.id, number: '2003', name: '李工改', organization: '', note: '' },
      { aiSms: false },
    );
    assert.equal(reloaded.aiSmsEnabled('2003'), false);

    // 新增联系人时可直接开启；删除联系人时开关一并清除。
    const second = await reloaded.save({ number: '3003', name: '王工' }, { aiSms: true });
    assert.equal(reloaded.aiSmsEnabled('3003'), true);
    await reloaded.remove(second.id);
    assert.equal(reloaded.aiSmsEnabled('3003'), false);

    // 非法的 aiSms 选项在写盘前拒绝，不改变联系人。
    await assert.rejects(
      () => reloaded.save({ number: '4004', name: '赵工' }, { aiSms: 'on' }),
      /布尔值/,
    );
    assert.equal(reloaded.snapshot().contacts.some((item) => item.number === '4004'), false);

    // 损坏或缺失 aiSmsPeers 的旧文件按无开关处理。
    await fs.writeFile(file, JSON.stringify({
      version: 1,
      contacts: [],
      aiSmsPeers: { '5005': { enabled: 'yes' }, 'bad number': true, '6006': { enabled: false } },
    }), 'utf8');
    const legacy = new ContactStore({ file, log: () => {} });
    await legacy.load();
    assert.deepEqual(legacy.aiSmsPeers(), {});
    await legacy.dispose();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('mergeContacts marks contacts with the per-number AI SMS switch', () => {
  const merged = mergeContacts(
    { 店长: '1001' },
    [
      { id: 'a', number: '1001', name: '王强', organization: '', note: '' },
      { id: 'b', number: '2002', name: '李工', organization: '', note: '' },
    ],
    { '1001': { enabled: true, updatedAt: '2026-01-01T00:00:00.000Z' }, '3003': { enabled: true } },
  );
  assert.equal(merged.find((item) => item.number === '1001').aiSmsEnabled, true);
  assert.equal(merged.find((item) => item.number === '2002').aiSmsEnabled, false);
  // 兼容旧调用不传映射时全部为 false。
  assert.equal(mergeContacts({}, [{ number: '2002', name: '李工' }])[0].aiSmsEnabled, false);
});

test('SipPhoneService toggles AI SMS from contacts and the SMS panel through one store', async () => {
  const { dir, file } = await tempFile('phone-ai-sms.json');
  const notifier = new EventEmitter();
  notifier.getLiveCalls = () => [];
  notifier.getLiveDialog = () => null;
  notifier.getRegistrationState = () => ({ configured: true, registered: true, stackActive: true });
  notifier.sendSms = async () => ({ id: 'sms-out', timestamp: '2026-01-01T00:00:00.000Z' });
  const config = normalizeConfig({
    server: '127.0.0.1',
    username: 'notify',
    password: 'test-password',
    recipients: { 店长: '1001' },
    aiModeEnabled: true,
  });
  const phone = new SipPhoneService({
    ctx: {},
    getConfig: () => config,
    notifier,
    contactFile: file,
    log: () => {},
  });
  const ai = attachAiPhoneToPhone(phone);
  try {
    // 联系人表单：开关作为动作顶层字段，contact 字段结构保持不变。
    const saved = await phone.action({
      action: 'contact-save',
      contact: { number: '2002', name: '李工', organization: '研发部', note: '' },
      aiSms: true,
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.contact.aiSms, undefined);
    let state = await phone.state();
    assert.equal(state.contacts.find((item) => item.number === '2002').aiSmsEnabled, true);
    assert.equal(state.aiSmsPeers['2002'].enabled, true);
    assert.equal(await ai.isAiSmsEnabled('2002'), true);
    assert.equal(await ai.isAiSmsEnabled('9999'), false);

    // 短信面板：按号码关闭，联系人卡片同步反映。
    const off = await phone.action({ action: 'set-ai-sms', number: '2002', enabled: false });
    assert.deepEqual(off, { ok: true, number: '2002', enabled: false });
    state = await phone.state();
    assert.equal(state.contacts.find((item) => item.number === '2002').aiSmsEnabled, false);
    assert.equal(state.aiSmsPeers['2002'], undefined);
    assert.equal(await ai.isAiSmsEnabled('2002'), false);

    // 短信面板也能给尚未登记为联系人的号码开启（如通知对象 1001 或陌生号码 3003）。
    await phone.action({ action: 'set-ai-sms', number: '3003', enabled: true });
    state = await phone.state();
    assert.equal(state.aiSmsPeers['3003'].enabled, true);
    assert.equal(await ai.isAiSmsEnabled('3003'), true);

    // 未传 aiSms 的普通联系人编辑不会覆盖短信面板的设置。
    await phone.action({
      action: 'contact-save',
      contact: { number: '3003', name: '赵工', organization: '', note: '' },
    });
    assert.equal(await ai.isAiSmsEnabled('3003'), true);

    // 非法号码/开关类型被拒绝。
    await assert.rejects(
      () => phone.action({ action: 'set-ai-sms', number: 'bad number', enabled: true }),
      /号码格式无效/,
    );
    await assert.rejects(
      () => phone.action({ action: 'set-ai-sms', number: '2002', enabled: 'true' }),
      /布尔值/,
    );
  } finally {
    await phone.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
