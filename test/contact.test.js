// 联系人模块离线测试：字段校验、JSON 持久化、与通知对象合并，以及软电话动作。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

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
    assert.equal(phone._reception.matchesAnswerScope(config, { peer: '2002' }), true);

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
