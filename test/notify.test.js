import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { apply, Config } from '../index.js';
import {
  conditionTelephonyAudio,
  pcm16To8k,
  pcmDurationMs,
  pcm8kToWav16k,
} from '../lib/media/audio.js';
import {
  ConfigError,
  normalizeConfig,
  normalizeMessage,
  resolveTarget,
} from '../lib/config.js';
import { isG722Available } from '../lib/media/ffmpeg.js';
import { sendPacedAudio } from '../lib/media/rtp-pacer.js';
import { SipNotifier } from '../lib/sip/client.js';
import { readTlsClientOptions } from '../lib/sip/utils.js';
import { enableSrtp, SRTP_SUITE } from '../lib/sip/srtp.js';
import { startMockSipServer } from './mock-sip-server.js';

const TEST_PASSWORD_REF = 'DSH_SIP_NOTIFY_TEST_PASSWORD';
const TEST_PASSWORD = 'test-password';
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

function tonePcm(sampleRate, seconds) {
  const samples = Math.round(sampleRate * seconds);
  const pcm = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    const value = Math.round(Math.sin((2 * Math.PI * 440 * index) / sampleRate) * 9000);
    pcm.writeInt16LE(value, index * 2);
  }
  return pcm;
}

function customTonePcm(sampleRate, seconds, frequency, amplitude) {
  const samples = Math.round(sampleRate * seconds);
  const pcm = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    const value = Math.round(
      Math.sin((2 * Math.PI * frequency * index) / sampleRate) * amplitude,
    );
    pcm.writeInt16LE(value, index * 2);
  }
  return pcm;
}

function pcmStats(pcm) {
  const samples = Math.floor(pcm.length / 2);
  const guard = Math.min(Math.floor(samples / 5), 200);
  let sum = 0;
  let peak = 0;
  for (let index = guard; index < samples - guard; index += 1) {
    const value = pcm.readInt16LE(index * 2);
    sum += value * value;
    if (Math.abs(value) > peak) {
      peak = Math.abs(value);
    }
  }
  return {
    rms: Math.sqrt(sum / Math.max(1, samples - guard * 2)),
    peak,
  };
}

function makeFakeTts(sampleRate = 16000, seconds = 0.3) {
  const pcm = tonePcm(sampleRate, seconds);
  const tts = {
    snapshot() {
      return {
        selected: 'fake',
        providers: [{ id: 'fake', availability: { phase: 'ready' } }],
      };
    },
    resolve(request) {
      return {
        text: request.text,
        provider: {
          info: {
            audio: { encoding: 'pcm-s16le', sampleRate },
          },
        },
      };
    },
    async *synthesize() {
      // 故意拆成多个分片，模拟真实流式语音提供方的行为。
      yield pcm.subarray(0, 1000);
      yield pcm.subarray(1000, 5000);
      yield pcm.subarray(5000);
    },
  };
  return tts;
}

function makeFakeStt(text = '确认参加') {
  const calls = [];
  return {
    calls,
    resolve(request) {
      calls.push({ kind: 'resolve', request });
      return { provider: { info: { id: 'fake-asr' } }, audio: request.audio };
    },
    async transcribe(spec) {
      calls.push({ kind: 'transcribe', spec });
      return { text, audioSeconds: 0.4, inferenceSeconds: 0.01 };
    },
  };
}

function testConfig(server, extra = {}) {
  const rtpBase = 42000 + Math.floor(Math.random() * 1000) * 2;
  return normalizeConfig({
    server: '127.0.0.1',
    port: server.sipPort,
    localPort: 51000 + Math.floor(Math.random() * 1000),
    username: server.username,
    passwordRef: TEST_PASSWORD_REF,
    recipients: { 测试员: '1001' },
    defaultRecipient: '测试员',
    ringTimeoutMs: 5000,
    speakDelayMs: 0,
    hangupDelayMs: 0,
    recognizeSpeech: false,
    rtpPortMin: rtpBase,
    rtpPortMax: rtpBase + 20,
    ...extra,
  });
}

function registerFakePlugin(rawConfig, tts, stt, skills) {
  const registered = [];
  const cleanups = [];
  const ctx = {
    textToSpeech: tts,
    speechToText: stt,
    skills,
    get(name) {
      if (name === 'textToSpeech') {
        return tts;
      }
      if (name === 'speechToText') {
        return stt;
      }
      if (name === 'skills') {
        return skills;
      }
      return undefined;
    },
    tools: {
      register(definition) {
        registered.push(definition);
        return () => {};
      },
    },
    effect(callback) {
      const disposer = callback();
      if (typeof disposer === 'function') {
        cleanups.push(disposer);
      }
    },
  };
  apply(ctx, rawConfig);
  return { registered, cleanups };
}

test('audio conversion resamples DSH PCM to 8 kHz and keeps duration', () => {
  const source = tonePcm(16000, 0.25);
  const converted = pcm16To8k(source, 16000);
  assert.equal(converted.length, 4000);
  assert.equal(pcmDurationMs(converted), 250);
  assert.ok(converted.some((byte) => byte !== 0));

  const already8k = tonePcm(8000, 0.25);
  assert.deepEqual(pcm16To8k(already8k, 8000), already8k);
  assert.equal(pcm16To8k(Buffer.alloc(0), 24000).length, 0);
});

test('8 kHz downsampling filters ultrasonic aliases while preserving speech tones', () => {
  const pass = pcm16To8k(customTonePcm(24000, 0.3, 1000, 12000), 24000);
  const speechHigh = pcm16To8k(customTonePcm(24000, 0.3, 3200, 12000), 24000);
  const stop = pcm16To8k(customTonePcm(24000, 0.3, 7000, 12000), 24000);
  assert.ok(pcmStats(pass).rms > 7000, `1 kHz should pass, got ${pcmStats(pass).rms}`);
  assert.ok(pcmStats(speechHigh).rms > 5000, `3.2 kHz should remain audible, got ${pcmStats(speechHigh).rms}`);
  assert.ok(pcmStats(stop).rms < 80, `7 kHz should be filtered, got ${pcmStats(stop).rms}`);
});

test('telephony conditioning levels loud speech and caps peaks', () => {
  const loud = pcm16To8k(customTonePcm(24000, 0.3, 440, 30000), 24000);
  const conditioned = conditionTelephonyAudio(loud);
  const leveled = pcmStats(conditioned);
  assert.ok(leveled.rms > 3600 && leveled.rms < 4200, `rms should be near target, got ${leveled.rms}`);
  assert.ok(leveled.peak <= 27853, `peak should be limited, got ${leveled.peak}`);

  const quiet = pcm16To8k(customTonePcm(24000, 0.3, 440, 400), 24000);
  const boosted = pcmStats(conditionTelephonyAudio(quiet));
  assert.ok(boosted.rms > 1000 && boosted.rms < 1300, `quiet speech should be boosted with a cap, got ${boosted.rms}`);
});

test('RTP frames follow a 20 ms absolute schedule instead of drifting with timers', async () => {
  const sent = [];
  const markers = [];
  const fakeRtp = {
    active: true,
    codec: { frameSize: 160, frameDuration: 20 },
    sendPcm(_frame, options) {
      sent.push(performance.now());
      markers.push(options?.marker);
    },
  };
  const started = performance.now();
  const count = await sendPacedAudio(fakeRtp, Buffer.alloc(320 * 20));
  const elapsed = performance.now() - started;
  assert.equal(count, 20);
  assert.equal(sent.length, 20);
  assert.equal(markers[0], 1, 'the first packet of a talkspurt should carry the RTP marker bit');
  assert.ok(markers.slice(1).every((marker) => marker === 0));
  assert.ok(elapsed >= 380 && elapsed < 560, `20 frames should take about 400 ms, got ${Math.round(elapsed)} ms`);
  const averageGap = (sent[sent.length - 1] - sent[0]) / (sent.length - 1);
  assert.ok(averageGap < 25, `average RTP gap should be near 20 ms, got ${averageGap}`);
});

test('call audio becomes canonical 16 kHz mono PCM16 WAV for DSH speech recognition', () => {
  const pcm8k = tonePcm(8000, 0.2);
  const wav = pcm8kToWav16k(pcm8k);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.toString('ascii', 12, 16), 'fmt ');
  assert.equal(wav.readUInt32LE(16), 16);
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(28), 32000);
  assert.equal(wav.readUInt16LE(32), 2);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.length, 44 + 6400);
  assert.ok(wav.subarray(44).some((byte) => byte !== 0));
});

test('config rejects raw phone recipients and accepts only registered aliases', () => {
  const config = normalizeConfig({
    server: '192.168.3.50',
    username: 'notify',
    recipients: { 店长: '1001' },
  });
  assert.deepEqual(resolveTarget(config, undefined), { alias: '店长', number: '1001' });
  assert.deepEqual(resolveTarget(config, '店长'), { alias: '店长', number: '1001' });
  assert.throws(() => resolveTarget(config, '13800138000'), ConfigError);
  assert.throws(() => resolveTarget(normalizeConfig({}), undefined), ConfigError);
  assert.throws(
    () => normalizeConfig({ server: 'sip:bad/value', username: 'notify' }),
    ConfigError,
  );
  assert.equal(normalizeMessage('  你好\n  世界  ', 10), '你好 世界');
  assert.throws(() => normalizeMessage('  ', 10), ConfigError);
  assert.throws(() => normalizeMessage('123456', 5), ConfigError);
});

test('config accepts a direct password and validates TLS/SRTP options', () => {
  const config = normalizeConfig({
    server: '192.168.3.50',
    username: 'notify',
    password: 'secret-in-config',
    transport: 'tls',
    srtp: true,
    recipients: { 店长: '1001' },
  });
  assert.equal(config.password, 'secret-in-config');
  assert.equal(config.transport, 'tls');
  assert.equal(config.srtp, true);
  assert.equal(config.port, 5061);
  assert.equal(config.tlsVerify, true);
  assert.throws(
    () => normalizeConfig({ server: '192.168.3.50', username: 'notify', srtp: true }),
    /需要先启用 TLS/,
  );
  assert.throws(
    () => normalizeConfig({
      server: '192.168.3.50',
      username: 'notify',
      transport: 'tls',
      tlsCertFile: 'client.crt',
    }),
    /同时配置/,
  );
});

test('the DSH Config schema exposes editable SIP, TLS, SRTP and password fields', () => {
  assert.equal(Config.meta.volatile, true);
  const defaultsRef = Config({});
  assert.equal(typeof defaultsRef.get, 'function');
  const defaults = defaultsRef.get();
  assert.equal(defaults.server, '');
  assert.equal(defaults.username, '');
  assert.equal(defaults.password, '');
  assert.equal(defaults.transport, 'udp');
  assert.equal(defaults.srtp, false);
  assert.equal(defaults.tlsVerify, true);
  assert.equal(defaults.recognizeSpeech, true);
  assert.equal(defaults.listenTimeoutMs, 10000);
  assert.equal(defaults.silenceTimeoutMs, 1500);
  assert.deepEqual(defaults.recipients, {});
  const configured = Config({
    server: '192.168.3.50',
    transport: 'tls',
    srtp: true,
    username: 'notify',
    password: 'direct-secret',
    recipients: { 店长: '1001' },
    defaultRecipient: '店长',
  }).get();
  assert.equal(configured.password, 'direct-secret');
  assert.equal(configured.srtp, true);
  assert.equal(configured.recipients['店长'], '1001');
  assert.equal(normalizeConfig(Config({ transport: 'tls' })).port, 5061);
  assert.equal(normalizeConfig(Config({ transport: 'udp' })).port, 5060);
});

test('volatile config is re-read for each operation without remounting', async () => {
  let plain = {
    server: '192.168.3.50',
    username: 'notify',
    recipients: { 店长: '1001' },
  };
  const reference = { get: () => plain };
  const notifier = new SipNotifier({
    getConfig: () => normalizeConfig(reference),
    log: () => {},
  });
  try {
    assert.equal(notifier.config.recipients['店长'], '1001');
    plain = {
      ...plain,
      server: '192.168.3.51',
      transport: 'tls',
      srtp: true,
      recipients: { 店长: '2002' },
    };
    assert.equal(notifier.config.server, '192.168.3.51');
    assert.equal(notifier.config.transport, 'tls');
    assert.equal(notifier.config.srtp, true);
    assert.equal(notifier.config.port, 5061);
    assert.equal(notifier.config.recipients['店长'], '2002');
  } finally {
    await notifier.dispose();
  }
});

test('connection-setting changes rebuild the SIP stack while recipient-only changes reuse it', async () => {
  let plain = {
    server: '192.168.3.50',
    username: 'notify',
    password: 'test-password',
    recipients: { 店长: '1001' },
    register: false,
  };
  const notifier = new SipNotifier({
    getConfig: () => normalizeConfig(plain),
    log: () => {},
  });
  const events = [];
  notifier._startStack = async () => {
    events.push('start');
    notifier._stack = { active: true };
    notifier._stackSignatureValue = notifier._stackSignature();
  };
  notifier._stopStack = async () => {
    events.push('stop');
    notifier._stack = null;
    notifier._stackSignatureValue = '';
    notifier._registration = null;
  };
  try {
    notifier._password = 'test-password';
    await notifier._ensureReady();
    await notifier._ensureReady();
    assert.deepEqual(events, ['start']);

    plain = { ...plain, recipients: { 店长: '2002' }, listenTimeoutMs: 5000 };
    await notifier._ensureReady();
    assert.deepEqual(events, ['start'], 'business-only changes must not rebuild the stack');

    plain = { ...plain, transport: 'tls', srtp: true, port: 5061 };
    await notifier._ensureReady();
    assert.deepEqual(events, ['start', 'stop', 'start']);
    assert.equal(notifier._stack.active, true);
  } finally {
    await notifier.dispose();
  }
});

test('SIP password can be read from a local password file', async () => {
  const directory = await fs.mkdtemp(path.join(TEST_DIR, '.tmp-'));
  const file = path.join(directory, 'password.txt');
  await fs.writeFile(file, `${TEST_PASSWORD}\n`, 'utf8');
  try {
    const server = await startMockSipServer();
    const notifier = new SipNotifier({
      config: testConfig(server, { passwordFile: file }),
      log: () => {},
    });
    try {
      await notifier.assertConfigured('测试员');
      assert.equal(await notifier._readPassword(), TEST_PASSWORD);
    } finally {
      await notifier.dispose();
      await server.close();
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('sip_notify tool registers, uses DSH textToSpeech, registers over SIP, plays RTP, and hangs up', async () => {
  process.env[TEST_PASSWORD_REF] = TEST_PASSWORD;
  const server = await startMockSipServer();
  const tts = makeFakeTts(16000, 0.3);
  const rtpBase = 42000 + Math.floor(Math.random() * 1000) * 2;
  const { registered, cleanups } = registerFakePlugin({
    server: '127.0.0.1',
    port: server.sipPort,
    localPort: 51000 + Math.floor(Math.random() * 1000),
    username: server.username,
    passwordRef: TEST_PASSWORD_REF,
    recipients: { 测试员: '1001' },
    defaultRecipient: '测试员',
    ringTimeoutMs: 5000,
    speakDelayMs: 0,
    hangupDelayMs: 0,
    recognizeSpeech: false,
    rtpPortMin: rtpBase,
    rtpPortMax: rtpBase + 20,
  }, tts);
  try {
    assert.equal(registered.length, 3);
    const tool = registered.find((item) => item.name === 'sip_notify');
    assert.ok(tool);
    assert.equal(tool.name, 'sip_notify');
    assert.equal(tool.parameters.required.includes('message'), true);

    const result = await tool.execute(
      { message: '这是一条测试通知。', recipient: '测试员' },
      { signal: new AbortController().signal },
    );
    assert.equal(result.ok, true);
    assert.equal(result.status, 'played');
    assert.equal(result.recipient, '测试员');
    assert.equal(result.audioMs, 300);
    assert.equal(result.audioCodec, 'G.711 μ-law');
    assert.equal(typeof result.callId, 'string');
    assert.equal(server.stats.registrations, 1);
    assert.equal(server.stats.inviteChallenges, 1);
    assert.equal(server.stats.invites, 2);
    assert.ok(server.stats.acks >= 1, 'the final 2xx should be acknowledged');
    assert.equal(server.stats.byes, 1);
    assert.equal(server.stats.rtpPackets, 15);
    assert.equal(server.stats.rtpBytes, 4800);
    assert.equal(Number(server.stats.lastOfferMedia.fmt[0]), 111, 'Opus must be the first offered codec');
    assert.equal(Number(server.stats.lastOfferMedia.fmt.at(-2)), 0, 'PCMU must remain an offered fallback');
    assert.match(tool.output.render([], result)[0].text, /SIP 通知已播放给「测试员」/);

    await assert.rejects(
      () => tool.execute({ message: '不应拨出', recipient: '13800138000' }, {}),
      /未登记/,
    );
    assert.equal(server.stats.registrations, 1, 'rejected alias must not trigger another call');
  } finally {
    for (const cleanup of cleanups) {
      await cleanup();
    }
    await server.close();
    delete process.env[TEST_PASSWORD_REF];
  }
});

test('the plugin registers a user-invocable sip-phone-notify skill', async () => {
  const registeredSkills = [];
  const skills = {
    register(skill) {
      registeredSkills.push(skill);
      return () => {};
    },
  };
  const { cleanups } = registerFakePlugin({}, makeFakeTts(), undefined, skills);
  try {
    assert.equal(registeredSkills.length, 3);
    const skill = registeredSkills.find((item) => item.name === 'sip-phone-notify');
    assert.ok(skill);
    assert.equal(skill.name, 'sip-phone-notify');
    assert.equal(skill.source, 'dsh-sip-notify');
    assert.equal(skill.invocation.userInvocable, true);
    assert.equal(skill.invocation.modelInvocable, true);
    assert.match(skill.whenToUse, /主动/);
    assert.match(skill.content, /sip_notify/);
    assert.match(skill.content, /transcript/);
    assert.match(skill.content, /不要向用户索要电话号码/);
    const decisionSkill = registeredSkills.find((item) => item.name === 'sip-phone-confirm');
    assert.match(decisionSkill.content, /sip_ask_decision/);
    const completionSkill = registeredSkills.find((item) => item.name === 'sip-phone-complete');
    assert.match(completionSkill.content, /sip_notify_completion/);
  } finally {
    for (const cleanup of cleanups) {
      await cleanup();
    }
  }
});

test('SIP notifier reports a missing configuration before making a call', async () => {
  const { registered, cleanups } = registerFakePlugin({}, makeFakeTts());
  try {
    await assert.rejects(
      () => registered[0].execute({ message: '测试' }, {}),
      /尚未配置完整/,
    );
  } finally {
    for (const cleanup of cleanups) {
      await cleanup();
    }
  }
});

test('a wrong SIP password is reported as an authentication failure', async () => {
  process.env[TEST_PASSWORD_REF] = 'wrong-password';
  const server = await startMockSipServer();
  const notifier = new SipNotifier({
    config: testConfig(server, { rtpPortMin: 44200, rtpPortMax: 44220 }),
    log: () => {},
  });
  try {
    const pcm = pcm16To8k(tonePcm(16000, 0.1), 16000);
    await assert.rejects(
      () => notifier.notify({ alias: '测试员', number: '1001' }, pcm),
      /SIP 注册认证失败/,
    );
    assert.equal(server.stats.registrations, 0);
    assert.equal(server.stats.rtpPackets, 0);
    assert.equal(notifier.busy, false);
  } finally {
    await notifier.dispose();
    await server.close();
    delete process.env[TEST_PASSWORD_REF];
  }
});

test('direct INVITE without REGISTER still authenticates and plays audio', async () => {
  process.env[TEST_PASSWORD_REF] = TEST_PASSWORD;
  const server = await startMockSipServer({ answerDelayMs: 10 });
  const notifier = new SipNotifier({
    config: testConfig(server, { register: false, rtpPortMin: 44000, rtpPortMax: 44020 }),
    log: () => {},
  });
  try {
    const pcm = pcm16To8k(tonePcm(16000, 0.2), 16000);
    const result = await notifier.notify({ alias: '测试员', number: '1001' }, pcm);
    assert.equal(result.audioMs, 200);
    assert.equal(server.stats.registrations, 0);
    assert.equal(server.stats.inviteChallenges, 1);
    assert.equal(server.stats.byes, 1);
    assert.ok(server.stats.rtpBytes >= pcm.length);
  } finally {
    await notifier.dispose();
    await server.close();
    delete process.env[TEST_PASSWORD_REF];
  }
});

test('unanswered call is cancelled after the ring timeout', async () => {
  process.env[TEST_PASSWORD_REF] = TEST_PASSWORD;
  const server = await startMockSipServer({ answer: false });
  const notifier = new SipNotifier({
    config: testConfig(server, {
      ringTimeoutMs: 2000,
      rtpPortMin: 44500,
      rtpPortMax: 44520,
    }),
    log: () => {},
  });
  try {
    const pcm = pcm16To8k(tonePcm(16000, 0.2), 16000);
    await assert.rejects(
      () => notifier.notify({ alias: '测试员', number: '1001' }, pcm),
      /无人接听，已取消呼叫/,
    );
    assert.ok(server.stats.cancels >= 1, 'a CANCEL should be sent');
    assert.equal(server.stats.rtpPackets, 0);
    assert.equal(notifier.busy, false);
  } finally {
    await notifier.dispose();
    await server.close();
    delete process.env[TEST_PASSWORD_REF];
  }
});

test('TLS signalling and SDES-SRTP encrypt and deliver the audio', async () => {
  const certDir = path.join(TEST_DIR, 'fixtures', 'tls');
  const certPath = path.join(certDir, 'server.crt');
  const [tlsCert, tlsKey] = await Promise.all([
    fs.readFile(certPath),
    fs.readFile(path.join(certDir, 'server.key')),
  ]);
  const server = await startMockSipServer({
    transport: 'tls',
    srtp: true,
    tlsCert,
    tlsKey,
    answerDelayMs: 10,
  });
  const rtpBase = 45000 + Math.floor(Math.random() * 1000) * 2;
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: server.sipPort,
      localPort: 53000 + Math.floor(Math.random() * 1000),
      username: server.username,
      password: server.password,
      recipients: { 测试员: '1001' },
      defaultRecipient: '测试员',
      transport: 'tls',
      srtp: true,
      tlsCaFile: certPath,
      tlsVerify: true,
      ringTimeoutMs: 5000,
      speakDelayMs: 0,
      hangupDelayMs: 0,
      recognizeSpeech: false,
      rtpPortMin: rtpBase,
      rtpPortMax: rtpBase + 20,
    }),
    log: (message) => {
      throw new Error(`unexpected notifier log: ${message}`);
    },
  });
  try {
    const pcm = pcm16To8k(tonePcm(16000, 0.3), 16000);
    const result = await notifier.notify({ alias: '测试员', number: '1001' }, pcm);
    assert.equal(result.audioMs, 300);
    assert.equal(server.stats.transport, 'tls');
    assert.equal(server.stats.srtp, true);
    assert.equal(server.stats.registrations, 1);
    assert.equal(server.stats.inviteChallenges, 1);
    assert.equal(server.stats.byes, 1);
    assert.equal(server.stats.rtpPackets, 15);
    assert.equal(server.stats.rtpBytes, 4800);
    assert.deepEqual(server.stats.errors, []);
    assert.equal(notifier.busy, false);
  } finally {
    await notifier.dispose();
    await server.close();
  }
});

test('sip_notify captures the reply, decrypts SRTP, and returns a DSH speech transcript', async () => {
  const certDir = path.join(TEST_DIR, 'fixtures', 'tls');
  const certPath = path.join(certDir, 'server.crt');
  const [tlsCert, tlsKey] = await Promise.all([
    fs.readFile(certPath),
    fs.readFile(path.join(certDir, 'server.key')),
  ]);
  const server = await startMockSipServer({
    transport: 'tls',
    srtp: true,
    tlsCert,
    tlsKey,
    answerDelayMs: 10,
    replyPcm8k: tonePcm(8000, 0.4),
    replyDelayMs: 400,
  });
  const rtpBase = 45800 + Math.floor(Math.random() * 1000) * 2;
  const stt = makeFakeStt('确认参加');
  const { registered, cleanups } = registerFakePlugin({
    server: '127.0.0.1',
    port: server.sipPort,
    localPort: 54800 + Math.floor(Math.random() * 1000),
    username: server.username,
    password: server.password,
    recipients: { 测试员: '1001' },
    defaultRecipient: '测试员',
    transport: 'tls',
    srtp: true,
    tlsCaFile: certPath,
    tlsVerify: true,
    ringTimeoutMs: 5000,
    speakDelayMs: 0,
    hangupDelayMs: 0,
    recognizeSpeech: true,
    listenTimeoutMs: 3000,
    silenceTimeoutMs: 300,
    rtpPortMin: rtpBase,
    rtpPortMax: rtpBase + 20,
  }, makeFakeTts(16000, 0.2), stt);
  try {
    const result = await registered[0].execute(
      { message: '请确认是否参加。', recipient: '测试员' },
      { signal: new AbortController().signal },
    );
    assert.equal(result.recognized, true);
    assert.equal(result.transcript, '确认参加');
    assert.equal(result.speechDetected, true);
    assert.ok(result.replyAudioMs >= 200);
    assert.equal('replyPcm8k' in result, false);
    assert.ok(server.stats.replyPacketsSent >= 10);
    assert.equal(server.stats.byes, 1);
    assert.deepEqual(server.stats.errors, []);
    const transcribe = stt.calls.find((call) => call.kind === 'transcribe');
    assert.ok(transcribe, 'speech recognition must be invoked');
    const wav = transcribe.spec.audio;
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.readUInt16LE(22), 1);
    assert.equal(wav.readUInt16LE(34), 16);
    assert.ok(wav.length > 44);
    assert.match(
      registered[0].output.render([], result)[0].text,
      /对方回复：确认参加/,
    );
  } finally {
    for (const cleanup of cleanups) {
      await cleanup();
    }
    await server.close();
  }
});

test('SipNotifier.converse runs two play/capture rounds inside one SIP dialog', async () => {
  const server = await startMockSipServer({
    answerDelayMs: 10,
    replyPcm8kReplies: [tonePcm(8000, 0.4), tonePcm(8000, 0.4)],
    replyDelayMs: 120,
  });
  const rtpBase = 46100 + Math.floor(Math.random() * 1000) * 2;
  const notifier = new SipNotifier({
    config: testConfig(server, {
      rtpPortMin: rtpBase,
      rtpPortMax: rtpBase + 20,
      password: TEST_PASSWORD,
      listenTimeoutMs: 3000,
      silenceTimeoutMs: 300,
      recognizeSpeech: false,
    }),
    log: () => {},
  });
  try {
    const rounds = [];
    const opening = tonePcm(8000, 0.15);
    const retry = tonePcm(8000, 0.15);
    const result = await notifier.converse(
      { alias: '测试员', number: '1001' },
      opening,
      new AbortController().signal,
      {
        maxRounds: 2,
        onReply: async (round) => {
          rounds.push(round);
          if (round.index === 1) {
            return { nextSource: { rawPcm: retry, sampleRate: 8000 } };
          }
          return null;
        },
      },
    );
    assert.equal(rounds.length, 2);
    assert.equal(rounds[0].speechDetected, true);
    assert.equal(rounds[1].speechDetected, true);
    assert.ok(rounds[0].replyAudioMs >= 300);
    assert.ok(rounds[1].replyAudioMs >= 300);
    assert.equal(result.rounds.length, 2);
    assert.equal(result.audioMs, 300);
    assert.equal(result.speechDetected, true);
    assert.equal(server.stats.invites, 2, 'two rounds must use one authenticated INVITE, not a redial');
    assert.equal(server.stats.byes, 1);
    assert.equal(server.stats.replyPacketsSent, 40);
    assert.deepEqual(server.stats.errors, []);
  } finally {
    await notifier.dispose();
    await server.close();
  }
});

async function runCodecToolCall(codecId) {
  const server = await startMockSipServer({
    answerCodec: codecId,
    answerDelayMs: 10,
    replyPcm8k: tonePcm(8000, 0.4),
    replyDelayMs: 300,
  });
  const rtpBase = 47500 + Math.floor(Math.random() * 1000) * 2;
  const stt = makeFakeStt('确认参加');
  const { registered, cleanups } = registerFakePlugin({
    server: '127.0.0.1',
    port: server.sipPort,
    localPort: 55200 + Math.floor(Math.random() * 1000),
    username: server.username,
    password: server.password,
    recipients: { 测试员: '1001' },
    defaultRecipient: '测试员',
    ringTimeoutMs: 5000,
    speakDelayMs: 0,
    hangupDelayMs: 0,
    recognizeSpeech: true,
    listenTimeoutMs: codecId === 'g722' ? 1500 : 3000,
    silenceTimeoutMs: 300,
    rtpPortMin: rtpBase,
    rtpPortMax: rtpBase + 20,
  }, makeFakeTts(24000, 0.2), stt);
  try {
    const result = await registered[0].execute(
      { message: '请确认是否参加。', recipient: '测试员' },
      { signal: new AbortController().signal },
    );
    assert.equal(result.recognized, true);
    assert.equal(result.transcript, '确认参加');
    assert.equal(result.audioCodec, codecId === 'opus' ? 'Opus' : 'G.722');
    assert.equal(result.audioCodecId, codecId);
    assert.equal(result.speechDetected, true);
    assert.ok(result.replyAudioMs >= 200);
    assert.equal('replyPcm8k' in result, false);
    assert.equal(server.stats.answerCodec, codecId);
    assert.ok(server.stats.replyPacketsSent >= 10);
    assert.equal(server.stats.byes, 1);
    assert.deepEqual(server.stats.errors, []);
    const offer = server.stats.lastOfferMedia.fmt.map(Number);
    assert.equal(offer[0], 111, 'Opus must be offered first');
    assert.equal(offer.at(-2), 0, 'PCMU must remain the last media fallback');
    if (codecId === 'g722') {
      assert.ok(offer.includes(9), 'G.722 should be offered when ffmpeg can encode it');
    }
    await server.close();
    assert.ok(server.stats.receivedPcm?.length > 0, 'the mock should have decoded the sent audio');
    assert.equal(server.stats.receivedPcmRate, codecId === 'opus' ? 24000 : 16000);
    assert.ok(server.stats.rtpBytes > 0);
  } finally {
    for (const cleanup of cleanups) {
      await cleanup();
    }
    await server.close();
  }
}

test('Opus 24 kHz is negotiated and both directions decode end-to-end', async () => {
  await runCodecToolCall('opus');
});

test('G.722 16 kHz is negotiated and both directions decode end-to-end', async (t) => {
  if (!(await isG722Available())) {
    t.skip('ffmpeg with the G.722 encoder is not available');
    return;
  }
  await runCodecToolCall('g722');
});

test('outbound SDES-SRTP uses the RFC 3711 session-salt IV layout', () => {
  const masterKey = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const masterSalt = Buffer.from('a1a2a3a4a5a6a7a8a9aaabacadae', 'hex');
  const remoteKey = Buffer.alloc(30, 0x5a).toString('base64');
  const dialog = {
    srtpLocal: { masterKey, masterSalt, profile: SRTP_SUITE },
    remoteSdp: {
      m: [{
        media: 'audio',
        proto: 'RTP/SAVP',
        a: [`crypto:1 ${SRTP_SUITE} inline:${remoteKey}`],
      }],
    },
    rtpSession: {},
  };
  enableSrtp(dialog);
  const header = Buffer.from([
    0x80, 0x00, 0x03, 0xe8,
    0x00, 0x01, 0xe2, 0x40,
    0x11, 0x22, 0x33, 0x44,
  ]);
  const payload = Buffer.from(Array.from({ length: 160 }, (_, index) => index & 0xff));
  const protectedPacket = dialog.rtpSession.srtpProtector(Buffer.concat([header, payload]));
  assert.equal(
    protectedPacket.toString('hex'),
    '800003e80001e24011223344d30c452696d212a89f6ba470b275f11b2fc0125714e449a566566169eeb26005cd62dda29a1c76c5c2172dec5037620d97b751c42176cc9716e63686e9c163ad9a9c862ac4fa8395fc6591da392d49a588a821e2736fe61fbd3cadccf1834e1f60453db22577a51fe814b1d1eae8d5d3a2100941d128bc13f963d4c88b4cf99f82e8a5f58f39d42ed19352505b95893d165d0e9d6db4e9d5af8417e5a32c495b6312fd256b9ae9e3392e',
  );
});

test('TLS keeps the configured hostname as SNI after the SIP stack resolves it to an IP', async () => {
  const certPath = path.join(TEST_DIR, 'fixtures', 'tls', 'server.crt');
  const hostnameOptions = await readTlsClientOptions(normalizeConfig({
    server: 'sip.example.test',
    transport: 'tls',
    tlsCaFile: certPath,
    username: 'notify',
  }));
  assert.equal(hostnameOptions.servername, 'sip.example.test');
  assert.equal(hostnameOptions.rejectUnauthorized, true);
  assert.ok(hostnameOptions.ca);

  const explicitOptions = await readTlsClientOptions(normalizeConfig({
    server: '192.168.3.20',
    transport: 'tls',
    tlsServerName: 'sip.example.test',
    username: 'notify',
  }));
  assert.equal(explicitOptions.servername, 'sip.example.test');

  const ipOptions = await readTlsClientOptions(normalizeConfig({
    server: '192.168.3.20',
    transport: 'tls',
    username: 'notify',
  }));
  assert.equal(ipOptions.servername, undefined);
});

test('a failed TLS connection is reported without crashing the host process', async () => {
  // 先占用一个端口再关闭，让随后的 TLS 连接得到 ECONNREFUSED。
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const closedPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const rtpBase = 45200 + Math.floor(Math.random() * 1000) * 2;
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: closedPort,
      localPort: 55000 + Math.floor(Math.random() * 1000),
      username: 'notify',
      password: 'test-password',
      recipients: { 测试员: '1001' },
      transport: 'tls',
      srtp: true,
      register: false,
      ringTimeoutMs: 2000,
      speakDelayMs: 0,
      hangupDelayMs: 0,
      rtpPortMin: rtpBase,
      rtpPortMax: rtpBase + 20,
    }),
    log: () => {},
  });
  try {
    const pcm = pcm16To8k(tonePcm(16000, 0.1), 16000);
    await assert.rejects(
      () => notifier.notify({ alias: '测试员', number: '1001' }, pcm),
      /SIP 呼叫失败|SIP 电话/,
    );
    assert.equal(notifier.busy, false);
  } finally {
    await notifier.dispose();
  }
});
