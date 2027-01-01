// 测试：普通 SIP 通知、音频与配置链路（test/notify.test.js）。
//
// 覆盖模块与场景：
//   - lib/telephony/media/audio.js、rtp-pacer.js、ffmpeg.js：PCM 重采样与 Kaiser 低通抗混叠、
//     电话响度整形、16 kHz 单声道 WAV 封装、RTP 20 ms 绝对节拍、编解码双向往返；
//   - lib/core/config/config.js、lib/core/config/config-schema.js、index.js：别名白名单与文本校验、
//     密码/TLS/SRTP 选项与 Config schema 默认值、volatile 配置重读；
//   - lib/telephony/sip/client.js、utils.js、srtp.js：SIP 栈按连接参数重建或复用、
//     REGISTER/直接 INVITE 的 Digest 认证、无人接听 CANCEL、TLS+SDES-SRTP、
//     SNI 保持、TLS 失败处理、回复采集、同一通对话两轮交流、Opus/G.711/G.722；
//   - lib/conversation/tools/notify.js、lib/conversation/skills/runtime-skills.js 与插件装配：sip_notify 注册/执行、
//     内置技能注册、未配置/未登记别名在合成拨号前被拒绝。
//
// 运行方式：node test/notify.test.js（或串行 npm test 的第一段）。测试会绑定本地
// 回环端口并占用随机化 SIP/RTP/localPort，不要与其他测试进程并行运行。
//
// 离线模拟前提：不需要真实 SIP 线路、账号或 DSH 服务。mock-sip-server 在 127.0.0.1
// 上独立实现 Digest 注册/呼叫、407/401 挑战、CANCEL/BYE 与 RTP 收发（含可选 SRTP）；
// DSH 的 textToSpeech/speechToText/skills 用进程内假对象替代；依赖 passwordRef 的
// 用例临时设置并在 finally 中删除环境变量 DSH_SIP_NOTIFY_TEST_PASSWORD。
//
// 条件与清理约定：
//   - 临时目录：密码文件用例在 test/.tmp-* 下用 fs.mkdtemp 创建目录并写入
//     password.txt，最后在 finally 中递归强制删除；仓库内 TLS 夹具只读使用。
//   - TLS：test/fixtures/tls/server.crt 与 server.key 是仅供离线测试的自签证书/私钥
//     （CN=127.0.0.1，SAN 含 127.0.0.1 与 localhost），不是生产凭据；TLS/SRTP 用例
//     把它作为 tlsCaFile 与 mock 服务器证书，并显式开启 tlsVerify。
//   - G.722：需要系统 ffmpeg 带 g722 编码器（可用 DSH_SIP_NOTIFY_FFMPEG 指定路径）；
//     探测不可用时对应测试调用 t.skip 记为 SKIP，不算失败，SDP 也不再报价 G.722；
//     Opus 依赖纯 JS 的 opusscript，始终可离线运行。
//   - 清理：涉及资源的用例都在 finally 中收尾——执行 registerFakePlugin 收集的 effect
//     清理器或直接 dispose SipNotifier（停栈、取消注册定时器）、关闭 mock 服务器与媒体
//     socket、删除临时环境变量或临时目录；断言失败时同样执行，避免端口、套接字和定时器泄漏。

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SrtpSession } from 'rtp-packet';

import { apply, Config } from '../index.js';
import { apply as applyAi } from '../lib/app/host/ai-component.js';
import { apply as applyApproval } from '../lib/app/host/approval-component.js';
import { CallLogger, createCallLogHandler, mergeSmsRecords } from '../lib/core/logging/call-log.js';
import {
  conditionTelephonyAudio,
  pcm16To8k,
  pcmDurationMs,
  pcm8kToWav16k,
} from '../lib/telephony/media/audio.js';
import {
  ConfigError,
  defaultCallLogFile,
  normalizeConfig,
  normalizeMessage,
  resolveTarget,
} from '../lib/core/config/config.js';
import { isG722Available } from '../lib/telephony/media/ffmpeg.js';
import { sendPacedAudio } from '../lib/telephony/media/rtp-pacer.js';
import { SipNotifier, resolveInboundPeer } from '../lib/telephony/sip/client.js';
import { messageTransaction } from '../lib/telephony/sip/transactions.js';
import { synthesizeAudioSource } from '../lib/speech/providers/dsh-speech.js';
import {
  parseWavPcm16,
  XIAOMI_TTS_ENDPOINT,
  XIAOMI_TTS_MODELS,
  XIAOMI_TTS_VOICES,
} from '../lib/speech/providers/xiaomi-tts.js';
import { readTlsClientOptions } from '../lib/telephony/sip/utils.js';
import { enableSrtp, SRTP_SUITE } from '../lib/telephony/sip/srtp.js';
import { startMockSipServer } from './mock-sip-server.js';

// 测试专用凭据名与假密码值：由用例写入/删除 process.env，不读取真实凭据。
const TEST_PASSWORD_REF = 'DSH_SIP_NOTIFY_TEST_PASSWORD';
const TEST_PASSWORD = 'test-password';
// 测试文件所在目录；临时目录与只读 TLS 夹具都相对它定位。
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const sip = require('../vendor/vexyl-sip/sip.js');
const rtp = require('../vendor/vexyl-sip/rtp.js');

// 生成固定 440 Hz、幅度 9000 的 PCM16LE 单声道正弦音，给重采样、编解码和时长测试当可识别信号。
function tonePcm(sampleRate, seconds) {
  const samples = Math.round(sampleRate * seconds);
  const pcm = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    const value = Math.round(Math.sin((2 * Math.PI * 440 * index) / sampleRate) * 9000);
    pcm.writeInt16LE(value, index * 2);
  }
  return pcm;
}

// 生成指定频率与幅度的 PCM16LE 单声道测试音，用来区分抗混叠滤波的通过带、语音高频与阻带。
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

// 截掉首尾各最多 200 个采样（不超过总长的 1/5）以避开滤波边界瞬态，返回主体 RMS 与峰值。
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

// 构造最小 DSH textToSpeech 假服务：按指定采样率预生成 PCM，供插件走真实合成适配层。
function makeFakeTts(sampleRate = 16000, seconds = 0.3) {
  const pcm = tonePcm(sampleRate, seconds);
  const tts = {
    // 返回已选中的 fake provider 且 phase=ready，让 synthesizeAudioSource 的可用性预检通过。
    snapshot() {
      return {
        selected: 'fake',
        providers: [{ id: 'fake', availability: { phase: 'ready' } }],
      };
    },
    // 回显待朗读文本并声明输出为 pcm-s16le 与固定采样率，避开真实厂商 TTS。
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
    // 按真实 TTS 的异步迭代器协议流式吐出预生成 PCM。
    async *synthesize() {
      // 故意拆成多个分片，模拟真实流式语音提供方的行为。
      yield pcm.subarray(0, 1000);
      yield pcm.subarray(1000, 5000);
      yield pcm.subarray(5000);
    },
  };
  return tts;
}

// 构造最小 16-bit PCM WAV，供小米 TTS 适配层的解码与立体声下混测试使用。
function makeTestWav(pcm, sampleRate = 24000, channels = 1) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// 构造返回指定 WAV 的假 fetch：记录请求 URL/init，便于断言请求头、消息角色与音频参数。
function makeWavResponseFetch(wav, calls) {
  return async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({
      choices: [{ message: { audio: { data: wav.toString('base64') } } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
}

// 构造最小 DSH speechToText 假服务：记录 resolve/transcribe 调用，并返回可断言的固定转写。
function makeFakeStt(text = '确认参加') {
  const calls = [];
  return {
    calls,
    // 记录适配层交付的 WAV 请求并原样回传，测试随后可检查音频格式是否为 16 kHz 单声道 PCM16。
    resolve(request) {
      calls.push({ kind: 'resolve', request });
      return { provider: { info: { id: 'fake-asr' } }, audio: request.audio };
    },
    // 记录最终识别请求并返回固定文本，不调用任何真实语音识别服务。
    async transcribe(spec) {
      calls.push({ kind: 'transcribe', spec });
      return { text, audioSeconds: 0.4, inferenceSeconds: 0.01 };
    },
  };
}

// 生成指向本机 mock SIP 服务器的完整配置：随机错开 localPort/RTP 端口并关闭播报延迟；
// 默认只给 passwordRef（由用例临时提供测试环境变量），extra 可覆盖为直填密码或 passwordFile。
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

// 用假 ctx 调用插件 apply()，收集注册的四个工具与 effect 清理函数，模拟 DSH Host 装配而不连真实服务。
function registerFakePlugin(rawConfig, tts, stt, skills) {
  const registered = [];
  const cleanups = [];
  const ctx = {
    textToSpeech: tts,
    speechToText: stt,
    skills,
    // 通过 DSH 的 ctx.get 暴露假 TTS/STT/skills；其他服务（如 credentials）返回 undefined 走环境变量回退。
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
      // 记录工具定义并返回无操作 disposer，满足插件用 ctx.effect 包裹注册的清理约定。
      register(definition) {
        registered.push(definition);
        return () => {};
      },
    },
    // 立即执行 DSH effect 回调，仅在返回函数时收集为清理器，由各用例在 finally 中逐个调用。
    effect(callback) {
      const disposer = callback();
      if (typeof disposer === 'function') {
        cleanups.push(disposer);
      }
    },
  };
  // 默认关闭日志，避免无关测试向真实 DSH 数据目录写文件；呼叫日志用例显式开启。
  apply(ctx, { callLogEnabled: false, ...rawConfig });
  // 模拟组合包其余两行（AI 功能、审批电话）同时启用。
  applyAi(ctx);
  applyApproval(ctx);
  return { registered, cleanups };
}

// 音频重采样：16 kHz PCM 降到 8 kHz 后字节数减半、时长保持 250 ms 且仍有信号；
// 8 kHz 输入原样返回，空输入不报错。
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

// 抗混叠低通：24 kHz 降到 8 kHz 前必须先滤除超声，否则 7 kHz 会折叠回语音频段；
// 断言 1 kHz 与 3.2 kHz 语音频段保留、7 kHz 被压到接近静音。
test('8 kHz downsampling filters ultrasonic aliases while preserving speech tones', () => {
  const pass = pcm16To8k(customTonePcm(24000, 0.3, 1000, 12000), 24000);
  const speechHigh = pcm16To8k(customTonePcm(24000, 0.3, 3200, 12000), 24000);
  const stop = pcm16To8k(customTonePcm(24000, 0.3, 7000, 12000), 24000);
  assert.ok(pcmStats(pass).rms > 7000, `1 kHz should pass, got ${pcmStats(pass).rms}`);
  assert.ok(pcmStats(speechHigh).rms > 5000, `3.2 kHz should remain audible, got ${pcmStats(speechHigh).rms}`);
  assert.ok(pcmStats(stop).rms < 80, `7 kHz should be filtered, got ${pcmStats(stop).rms}`);
});

// 电话响度整形：大音量话音的 RMS 收敛到目标附近并把峰值限制在约 85% 满量程；
// 小音量话音被抬升到可听电平，同时受最大增益上限约束而不会无限放大底噪。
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

// RTP 绝对节拍：20 帧、每帧 20 ms 应在约 400 ms 内均匀发完，用单调时钟容忍定时器粒度，
// 防止相对 setTimeout 在 Windows 15.6 ms 时钟粒度下累积漂移、拉长语音。
test('RTP frames follow a 20 ms absolute schedule instead of drifting with timers', async () => {
  const sent = [];
  const markers = [];
  // 伪 RTP 会话只暴露节拍器需要的 codec 帧信息，并记录每帧时间与 marker，隔离真实套接字与编码。
  const fakeRtp = {
    active: true,
    codec: { frameSize: 160, frameDuration: 20 },
    // 记录每帧发送时刻与 marker 位，替代真实 RTP 发送；不校验负载内容。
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
  // 同一段语音（talkspurt）只有首帧置 marker，后续帧必须为 0。
  assert.equal(markers[0], 1, 'the first packet of a talkspurt should carry the RTP marker bit');
  assert.ok(markers.slice(1).every((marker) => marker === 0));
  // 允许调度抖动，但 20 帧总耗时仍应贴近 400 ms，而不是被定时器粒度拖慢。
  assert.ok(elapsed >= 380 && elapsed < 560, `20 frames should take about 400 ms, got ${Math.round(elapsed)} ms`);
  // 平均相邻帧间隔接近 20 ms，直接守住「按绝对时间点排程」而不是等待固定延迟。
  const averageGap = (sent[sent.length - 1] - sent[0]) / (sent.length - 1);
  assert.ok(averageGap < 25, `average RTP gap should be near 20 ms, got ${averageGap}`);
});

// AI 接听回归：SipNotifier 的实时语音发送必须走绝对时钟节拍器并带首帧 marker，
// 不能回退到 vendored Dialog.sendAudioPaced 的相对 setTimeout（Windows 上会拖成约 31 ms/帧）。
test('AI live speech uses the absolute RTP pacer and skips ended calls', async () => {
  const notifier = new SipNotifier({ config: {} });
  const sent = [];
  const markers = [];
  const rtp = {
    active: true,
    codec: { frameSize: 160, frameDuration: 20 },
    sendPcm(_frame, options) {
      sent.push(performance.now());
      markers.push(options?.marker);
    },
  };
  notifier._liveCalls.set('ai-1', {
    state: 'active',
    dialog: { state: 'active', rtpSession: rtp },
  });
  const started = performance.now();
  const count = await notifier.sendLiveAudioPaced('ai-1', Buffer.alloc(320 * 20));
  const elapsed = performance.now() - started;
  assert.equal(count, 20);
  assert.equal(sent.length, 20);
  assert.equal(markers[0], 1, 'AI 语音首帧应带 RTP marker');
  assert.ok(markers.slice(1).every((marker) => marker === 0));
  assert.ok(elapsed >= 380 && elapsed < 560, `20 frames should take about 400 ms, got ${Math.round(elapsed)} ms`);
  const averageGap = (sent[sent.length - 1] - sent[0]) / (sent.length - 1);
  assert.ok(averageGap < 25, `average AI RTP gap should be near 20 ms, got ${averageGap}`);
  // 已结束或未知通话不能再发帧。
  notifier._liveCalls.get('ai-1').state = 'ended';
  assert.equal(await notifier.sendLiveAudioPaced('ai-1', Buffer.alloc(320 * 5)), 0);
  assert.equal(await notifier.sendLiveAudioPaced('missing', Buffer.alloc(320 * 5)), 0);
  assert.equal(sent.length, 20);
});

// DSH 语音识别输入契约：8 kHz PCM 上采样两倍后包成标准 16 kHz 单声道 PCM16 WAV，
// 逐字段核对 44 字节头与 data/RIFF 长度，避免真实 STT 因格式不符拒收。
test('call audio becomes canonical 16 kHz mono PCM16 WAV for DSH speech recognition', () => {
  const pcm8k = tonePcm(8000, 0.2);
  const wav = pcm8kToWav16k(pcm8k);
  // 头部声明 PCM 格式（1）、单声道（1）、16 kHz、16 bit，data 为 0.2 s 上采样后的 6400 字节。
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

// 配置与文本边界：收件人只接受已登记别名，拒绝原始手机号与缺失配置，并校验 server 形状；
// 消息文本折叠空白、去除首尾并受字数上限约束。
test('config rejects raw phone recipients and accepts only registered aliases', () => {
  const config = normalizeConfig({
    server: '192.168.3.50',
    username: 'notify',
    recipients: { 店长: '1001' },
  });
  // 省略别名时自动落到唯一收件人（它成为 defaultRecipient）；显式合法别名返回登记号码。
  assert.deepEqual(resolveTarget(config, undefined), { alias: '店长', number: '1001' });
  assert.deepEqual(resolveTarget(config, '店长'), { alias: '店长', number: '1001' });
  // 原始手机号不是白名单键，必须在拨号前拒绝，防止模型绕过别名表。
  assert.throws(() => resolveTarget(config, '13800138000'), ConfigError);
  assert.throws(() => resolveTarget(normalizeConfig({}), undefined), ConfigError);
  // server 只能是主机名/IP，带 sip: 前缀或路径应在配置规范化阶段就失败。
  assert.throws(
    () => normalizeConfig({ server: 'sip:bad/value', username: 'notify' }),
    ConfigError,
  );
  // 换行等连续空白折叠成一个空格；空文本和超过 maxTextChars（按字符数而非字节）都抛 ConfigError。
  assert.equal(normalizeMessage('  你好\n  世界  ', 10), '你好 世界');
  assert.throws(() => normalizeMessage('  ', 10), ConfigError);
  assert.throws(() => normalizeMessage('123456', 5), ConfigError);
});

// TLS/SRTP 选项校验：直填密码原样保留，TLS 默认端口 5061 且默认校验证书；
// SRTP 只能在 TLS 上使用，客户端证书与私钥必须同时配置。
test('config accepts a direct password and validates TLS/SRTP options', () => {
  const config = normalizeConfig({
    server: '192.168.3.50',
    username: 'notify',
    password: 'secret-in-config',
    transport: 'tls',
    srtp: true,
    recipients: { 店长: '1001' },
  });
  // 直接密码优先于其他密码来源（配置阶段只保存原值），传输方式与 SRTP 标记透传。
  assert.equal(config.password, 'secret-in-config');
  assert.equal(config.transport, 'tls');
  assert.equal(config.srtp, true);
  assert.equal(config.port, 5061);
  assert.equal(config.tlsVerify, true);
  // SDES-SRTP 依赖 TLS 信令承载密钥，单独打开 srtp 必须在配置阶段拒绝。
  assert.throws(
    () => normalizeConfig({ server: '192.168.3.50', username: 'notify', srtp: true }),
    /需要先启用 TLS/,
  );
  // tlsCertFile 与 tlsKeyFile 必须成对出现，只给证书不能启动 TLS 客户端认证。
  assert.throws(
    () => normalizeConfig({
      server: '192.168.3.50',
      username: 'notify',
      transport: 'tls',
      tlsCertFile: 'client.crt',
    }),
    /同时配置/,
  );
  // 呼叫日志路径必须为绝对路径；留空使用默认路径，显式关闭时不解析路径。
  assert.throws(
    () => normalizeConfig({
      server: '192.168.3.50',
      username: 'notify',
      callLogFile: 'logs/calls.jsonl',
    }),
    /绝对路径/,
  );
  const absoluteLogFile = path.resolve(TEST_DIR, '.tmp-call-log.jsonl');
  assert.equal(
    normalizeConfig({
      server: '192.168.3.50',
      username: 'notify',
      callLogFile: absoluteLogFile,
    }).callLogFile,
    absoluteLogFile,
  );
  assert.equal(normalizeConfig({ server: '192.168.3.50', username: 'notify' }).callLogFile, defaultCallLogFile());
  assert.equal(normalizeConfig({ server: '192.168.3.50', username: 'notify' }).callLogEnabled, true);
  const disabledLog = normalizeConfig({
    server: '192.168.3.50',
    username: 'notify',
    callLogEnabled: false,
  });
  assert.equal(disabledLog.callLogEnabled, false);
  assert.equal(disabledLog.callLogFile, '');
});

// Config schema：声明为根级 volatile 并暴露可编辑的 SIP/TLS/SRTP/密码字段与默认值；
// 默认值需与运行期规范化一致，否则设置页和实际拨号会使用不同配置。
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
  assert.equal(defaults.aiSoftSilenceMs, 800);
  assert.equal(defaults.aiHardSilenceMs, 3000);
  assert.equal(defaults.aiMinSpeechMs, 200);
  assert.equal(defaults.aiPreRollMs, 400);
  assert.equal(defaults.aiShortUtteranceWaitMs, 1200);
  assert.equal(defaults.liveHangupTailMs, 500);
  assert.equal(defaults.callLogEnabled, true);
  assert.equal(defaults.callLogFile, '');
  assert.equal(defaults.ttsProvider, 'dsh');
  assert.equal(defaults.xiaomiTtsApiKey, '');
  assert.equal(defaults.xiaomiTtsModel, 'mimo-v2.5-tts');
  assert.equal(defaults.xiaomiTtsVoice, 'mimo_default');
  assert.deepEqual(defaults.recipients, {});
  // 显式字段经 schema get() 原样可读（直填密码、SRTP 开关与收件人字典都不被默认值覆盖）。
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
  // schema 的 port=0 表示自动：normalizeConfig 按传输方式补 5061（TLS）或 5060（UDP/TCP）。
  assert.equal(normalizeConfig(Config({ transport: 'tls' })).port, 5061);
  assert.equal(normalizeConfig(Config({ transport: 'udp' })).port, 5060);
});

test('AI endpointing config keeps soft/hard silence ordered and bounded', () => {
  const defaults = normalizeConfig({});
  assert.equal(defaults.aiSoftSilenceMs, 800);
  assert.equal(defaults.aiHardSilenceMs, 3000);
  assert.equal(defaults.aiMinSpeechMs, 200);
  assert.equal(defaults.aiPreRollMs, 400);
  assert.equal(defaults.aiShortUtteranceWaitMs, 1200);
  assert.equal(defaults.aiGreetingDelayMs, 300);
  const configured = normalizeConfig({
    aiGreetingDelayMs: 1500,
    aiSoftSilenceMs: 600,
    aiHardSilenceMs: 2600,
    aiMinSpeechMs: 220,
    aiPreRollMs: 350,
    aiShortUtteranceWaitMs: 900,
  });
  assert.equal(configured.aiSoftSilenceMs, 600);
  assert.equal(configured.aiGreetingDelayMs, 1500);
  assert.equal(configured.aiHardSilenceMs, 2600);
  assert.equal(configured.aiMinSpeechMs, 220);
  assert.equal(configured.aiPreRollMs, 350);
  assert.equal(configured.aiShortUtteranceWaitMs, 900);
  assert.throws(() => normalizeConfig({ aiSoftSilenceMs: 2000, aiHardSilenceMs: 1000 }), /不能小于 aiSoftSilenceMs/);
  assert.throws(() => normalizeConfig({ aiSoftSilenceMs: 100 }), /aiSoftSilenceMs 必须是/);
  assert.throws(() => normalizeConfig({ aiHardSilenceMs: 20000 }), /aiHardSilenceMs 必须是/);
  assert.equal(normalizeConfig({ aiGreetingDelayMs: 0 }).aiGreetingDelayMs, 0);
  assert.equal(normalizeConfig({ aiGreetingDelayMs: 5000 }).aiGreetingDelayMs, 5000);
  assert.throws(() => normalizeConfig({ aiGreetingDelayMs: -1 }), /aiGreetingDelayMs 必须是/);
  assert.throws(() => normalizeConfig({ aiGreetingDelayMs: 5001 }), /aiGreetingDelayMs 必须是/);
});

test('liveHangupTailMs config is bounded and defaults to 500 ms', () => {
  const defaults = normalizeConfig({});
  assert.equal(defaults.liveHangupTailMs, 500);
  assert.equal(normalizeConfig({ liveHangupTailMs: 0 }).liveHangupTailMs, 0);
  assert.equal(normalizeConfig({ liveHangupTailMs: 800 }).liveHangupTailMs, 800);
  assert.equal(normalizeConfig({ liveHangupTailMs: 2000 }).liveHangupTailMs, 2000);
  assert.throws(() => normalizeConfig({ liveHangupTailMs: -1 }), /liveHangupTailMs 必须是/);
  assert.throws(() => normalizeConfig({ liveHangupTailMs: 2001 }), /liveHangupTailMs 必须是/);
});

// 小米 TTS 配置：默认不启用，显式选择 xiaomi 后模型/音色/Key/风格描述透传；
// 非法规格在 normalizeConfig 阶段就被拒绝，避免到合成/拨号时才暴露。
test('xiaomi TTS config normalizes and validates provider, model, voice and sample path', () => {
  const defaults = normalizeConfig({});
  assert.equal(defaults.ttsProvider, 'dsh');
  assert.equal(defaults.xiaomiTtsModel, 'mimo-v2.5-tts');
  assert.equal(defaults.xiaomiTtsVoice, 'mimo_default');
  assert.equal(defaults.xiaomiTtsApiKey, '');

  const configured = normalizeConfig({
    ttsProvider: 'xiaomi',
    xiaomiTtsApiKey: '  test-mimo-key  ',
    xiaomiTtsModel: 'mimo-v2.5-tts-voicedesign',
    xiaomiTtsVoice: '冰糖',
    xiaomiTtsInstruction: ' 温柔一点 ',
    xiaomiTtsVoiceDesign: ' 温柔的女声 ',
    xiaomiTtsVoiceSampleFile: 'C:\\voices\\sample.wav',
  });
  assert.equal(configured.ttsProvider, 'xiaomi');
  assert.equal(configured.xiaomiTtsApiKey, 'test-mimo-key');
  assert.equal(configured.xiaomiTtsModel, 'mimo-v2.5-tts-voicedesign');
  assert.equal(configured.xiaomiTtsVoice, '冰糖');
  assert.equal(configured.xiaomiTtsInstruction, '温柔一点');
  assert.equal(configured.xiaomiTtsVoiceDesign, '温柔的女声');
  assert.equal(configured.xiaomiTtsVoiceSampleFile, 'C:\\voices\\sample.wav');

  assert.throws(() => normalizeConfig({ ttsProvider: 'other' }), /ttsProvider 只支持/);
  assert.throws(() => normalizeConfig({ xiaomiTtsModel: 'unknown' }), /xiaomiTtsModel 只支持/);
  assert.throws(() => normalizeConfig({ xiaomiTtsVoice: 'unknown' }), /xiaomiTtsVoice 只支持/);
  assert.throws(() => normalizeConfig({ xiaomiTtsVoiceSampleFile: 'relative.wav' }), /必须是绝对路径/);
  assert.throws(() => normalizeConfig({ xiaomiTtsVoiceSampleFile: 'C:\\voices\\sample.ogg' }), /只支持 \.mp3 或 \.wav/);
  assert.throws(() => normalizeConfig({ xiaomiTtsInstruction: '好'.repeat(1001) }), /最长 1000 字/);
  assert.throws(() => normalizeConfig({ xiaomiTtsVoiceDesign: '好'.repeat(1001) }), /最长 1000 字/);
  assert.throws(() => normalizeConfig({ xiaomiTtsApiKey: 123 }), /必须是字符串/);
});

// 小米 TTS 预置音色：synthesizeAudioSource 在 ttsProvider=xiaomi 时绕过 DSH 的
// textToSpeech（ctx 里没有 TTS 也能工作），按文档发送 api-key 头与 user/assistant 消息，
// 并把返回的 WAV 解码为单声道 PCM16LE 与采样率。
test('xiaomi TTS routes preset-voice synthesis without DSH TTS and parses WAV', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const pcm = tonePcm(24000, 0.05);
  const wav = makeTestWav(pcm, 24000, 1);
  globalThis.fetch = makeWavResponseFetch(wav, calls);
  try {
    const config = normalizeConfig({
      ttsProvider: 'xiaomi',
      xiaomiTtsApiKey: 'test-mimo-key',
      xiaomiTtsVoice: '冰糖',
      xiaomiTtsInstruction: '温柔一点，语速略慢',
    });
    // ctx 故意不提供 textToSpeech：证明小米分支不依赖 DSH 的 TTS 服务。
    const source = await synthesizeAudioSource({}, config, '你好，世界');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, XIAOMI_TTS_ENDPOINT);
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers['api-key'], 'test-mimo-key');
    assert.deepEqual(calls[0].body, {
      model: 'mimo-v2.5-tts',
      messages: [
        { role: 'user', content: '温柔一点，语速略慢' },
        { role: 'assistant', content: '你好，世界' },
      ],
      audio: { format: 'wav', voice: '冰糖' },
    });
    assert.equal(source.sampleRate, 24000);
    assert.deepEqual(source.rawPcm, pcm);
    assert.ok(calls[0].init.signal instanceof AbortSignal);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// 小米 TTS 音色设计：user 消息承载音色描述，audio 不带 voice；空描述在请求前拒绝。
test('xiaomi TTS voice design sends the description as user content and requires it', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const pcm = tonePcm(16000, 0.04);
  globalThis.fetch = makeWavResponseFetch(makeTestWav(pcm, 16000, 1), calls);
  try {
    const config = normalizeConfig({
      ttsProvider: 'xiaomi',
      xiaomiTtsApiKey: 'test-mimo-key',
      xiaomiTtsModel: 'mimo-v2.5-tts-voicedesign',
      xiaomiTtsVoiceDesign: '一位年迈的老先生，语速缓慢而沉稳',
    });
    const source = await synthesizeAudioSource({}, config, '从前有座山');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body.messages, [
      { role: 'user', content: '一位年迈的老先生，语速缓慢而沉稳' },
      { role: 'assistant', content: '从前有座山' },
    ]);
    assert.deepEqual(calls[0].body.audio, { format: 'wav' });
    assert.equal(source.sampleRate, 16000);
    assert.deepEqual(source.rawPcm, pcm);

    await assert.rejects(
      synthesizeAudioSource({}, normalizeConfig({
        ttsProvider: 'xiaomi',
        xiaomiTtsApiKey: 'test-mimo-key',
        xiaomiTtsModel: 'mimo-v2.5-tts-voicedesign',
      }), '你好'),
      /需要填写音色描述/,
    );
    assert.equal(calls.length, 1, 'missing description must fail before fetch');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// 小米 TTS 音色复刻：从配置的绝对路径读取 .mp3 样本并编码成 data URL；
// 样本文件不存在/Key 缺失都在合成前给出可读错误。
test('xiaomi TTS voice clone reads an absolute mp3 sample and fails closed without key', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-xiaomi-'));
  const sampleFile = path.join(tmpDir, 'voice.mp3');
  await fs.writeFile(sampleFile, Buffer.from('fake-mp3-bytes'));
  globalThis.fetch = makeWavResponseFetch(makeTestWav(tonePcm(24000, 0.03), 24000, 1), calls);
  try {
    const config = normalizeConfig({
      ttsProvider: 'xiaomi',
      xiaomiTtsApiKey: 'test-mimo-key',
      xiaomiTtsModel: 'mimo-v2.5-tts-voiceclone',
      xiaomiTtsVoiceSampleFile: sampleFile,
    });
    await synthesizeAudioSource({}, config, '复刻测试');
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].body.audio.voice,
      `data:audio/mpeg;base64,${Buffer.from('fake-mp3-bytes').toString('base64')}`,
    );
    assert.deepEqual(calls[0].body.messages, [{ role: 'assistant', content: '复刻测试' }]);

    // 未填 API Key 时在任何网络请求前失败，错误信息不包含凭据占位或上游细节。
    const noKey = normalizeConfig({
      ttsProvider: 'xiaomi',
      xiaomiTtsModel: 'mimo-v2.5-tts',
    });
    await assert.rejects(
      synthesizeAudioSource({}, noKey, '你好'),
      /未填写 API Key/,
    );
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// 小米 TTS 错误与音频解码边界：HTTP 错误带状态与错误摘要；畸形 WAV/空音频拒绝；
// 外部取消信号能中止进行中的请求。
test('xiaomi TTS surfaces HTTP errors, rejects invalid WAV, and honors cancellation', async () => {
  const originalFetch = globalThis.fetch;
  const config = normalizeConfig({
    ttsProvider: 'xiaomi',
    xiaomiTtsApiKey: 'test-mimo-key',
    ttsTimeoutMs: 1000,
  });
  try {
    globalThis.fetch = async () => new Response(
      JSON.stringify({ error: { message: 'invalid api key' } }),
      { status: 401, headers: { 'Content-Type': 'application/json' } },
    );
    await assert.rejects(
      synthesizeAudioSource({}, config, '你好'),
      /HTTP 401.*invalid api key/,
    );

    globalThis.fetch = async () => new Response(
      JSON.stringify({ choices: [{ message: { audio: { data: Buffer.from('not-a-wav').toString('base64') } } }] }),
      { status: 200 },
    );
    await assert.rejects(
      synthesizeAudioSource({}, config, '你好'),
      /不是有效的 WAV/,
    );

    globalThis.fetch = async () => new Response(
      JSON.stringify({ choices: [{ message: {} }] }),
      { status: 200 },
    );
    await assert.rejects(
      synthesizeAudioSource({}, config, '你好'),
      /没有返回音频/,
    );

    const controller = new AbortController();
    globalThis.fetch = async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
    const pending = synthesizeAudioSource({}, { ...config, ttsTimeoutMs: 60000 }, '你好', controller.signal);
    controller.abort();
    await assert.rejects(pending, /超时或被取消/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// WAV 解码边界：立体声按声道平均下混为单声道；非 PCM/非 WAV 拒绝；
// 额外 RIFF 块会被跳过，sampleRate 保持原值。
test('WAV parsing downmixes stereo PCM16 and ignores extra chunks', () => {
  const stereo = Buffer.alloc(8);
  stereo.writeInt16LE(1000, 0);
  stereo.writeInt16LE(3000, 2);
  stereo.writeInt16LE(-2000, 4);
  stereo.writeInt16LE(2000, 6);
  const wav = makeTestWav(stereo, 24000, 2);
  // 在 fmt 与 data 之间插入一个 LIST 块，验证块遍历能跳过元数据。
  const withExtra = Buffer.concat([
    wav.subarray(0, 36),
    Buffer.from('LIST', 'ascii'), Buffer.from([4, 0, 0, 0]), Buffer.from('INFO', 'ascii'),
    wav.subarray(36),
  ]);
  // RIFF 总长随之变化；解析器按缓冲末尾截断即可，不需要重写长度。
  const parsed = parseWavPcm16(withExtra);
  assert.equal(parsed.sampleRate, 24000);
  assert.equal(parsed.rawPcm.length, 4);
  assert.equal(parsed.rawPcm.readInt16LE(0), 2000);
  assert.equal(parsed.rawPcm.readInt16LE(2), 0);
  assert.throws(() => parseWavPcm16(Buffer.from('not-a-wav')), /不是有效的 WAV/);
  assert.throws(() => parseWavPcm16(makeTestWav(Buffer.alloc(4), 24000, 1).fill(0, 20, 22)), /不是 16-bit PCM/);
  assert.ok(XIAOMI_TTS_MODELS.length === 3 && XIAOMI_TTS_VOICES.includes('冰糖'));
});

// volatile 配置重读：每次访问 getConfig 都读取根引用的最新内容并重新规范化，
// 修改 server/transport/SRTP/收件人后无需重新 apply 即可在下次操作生效。
test('volatile config is re-read for each operation without remounting', async () => {
  let plain = {
    server: '192.168.3.50',
    username: 'notify',
    recipients: { 店长: '1001' },
  };
  // 模拟 DSH 根级 volatile 引用：get() 返回替换后的普通对象，从而观察 SipNotifier.config 的实时读取。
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
    // 替换引用内容后立即看到新服务器、TLS、SRTP、TLS 默认端口与收件人映射，证明没有缓存 apply 时的快照。
    assert.equal(notifier.config.server, '192.168.3.51');
    assert.equal(notifier.config.transport, 'tls');
    assert.equal(notifier.config.srtp, true);
    assert.equal(notifier.config.port, 5061);
    assert.equal(notifier.config.recipients['店长'], '2002');
  } finally {
    await notifier.dispose();
  }
});

// SIP 栈生命周期：只有 server/端口/传输/TLS/SRTP 等建栈参数变化时才 stop+start 重建；
// 仅通知对象、业务超时等变化必须复用已启动的栈，避免下次通知无谓断连。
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
  // 用只记录事件并维护最小状态的假 _startStack 替换真实套接字启动，隔离网络但保留签名计算。
  notifier._startStack = async () => {
    events.push('start');
    notifier._stack = { active: true };
    notifier._stackSignatureValue = notifier._stackSignature();
  };
  // 假 _stopStack 记录 stop 并清空栈/签名/注册状态，模拟真实停栈后的可重建状态。
  notifier._stopStack = async () => {
    events.push('stop');
    notifier._stack = null;
    notifier._stackSignatureValue = '';
    notifier._registration = null;
  };
  try {
    // 预置已读取的密码，让签名与实际栈一致，避免测试触发真实密码读取或 REGISTER。
    notifier._password = 'test-password';
    // 连续两次 _ensureReady 应复用同一个已启动栈，只留下一次 start。
    await notifier._ensureReady();
    await notifier._ensureReady();
    assert.deepEqual(events, ['start']);

    // 改收件人和业务超时不属于建栈签名，不能触发停栈或重新启动。
    plain = { ...plain, recipients: { 店长: '2002' }, listenTimeoutMs: 5000 };
    await notifier._ensureReady();
    assert.deepEqual(events, ['start'], 'business-only changes must not rebuild the stack');

    // 改 transport/TLS/SRTP/port 属于建栈参数，必须先停旧栈再启动新栈，且新栈处于 active。
    plain = { ...plain, transport: 'tls', srtp: true, port: 5061 };
    await notifier._ensureReady();
    assert.deepEqual(events, ['start', 'stop', 'start']);
    assert.equal(notifier._stack.active, true);
  } finally {
    await notifier.dispose();
  }
});

// 注册生命周期竞态：旧栈的 REGISTER 响应可能在栈重建后才到达；它必须被拒绝，
// 不能覆盖新栈的注册状态，新栈也不能复用旧栈仍在等待的注册 Promise。
test('stale registration responses cannot mark a rebuilt SIP stack as registered', async () => {
  const config = normalizeConfig({
    server: '127.0.0.1',
    port: 5060,
    username: 'notify',
    password: TEST_PASSWORD,
    recipients: { 测试员: '1001' },
    defaultRecipient: '测试员',
  });
  const notifier = new SipNotifier({ config, log: () => {} });
  let oldRespond;
  let newRespond;
  const oldStack = {
    active: true,
    stop: async () => {},
    _instance: {
      send(_request, onResponse) {
        oldRespond = onResponse;
      },
    },
  };
  const newStack = {
    active: true,
    stop: async () => {},
    _instance: {
      send(_request, onResponse) {
        newRespond = onResponse;
      },
    },
  };
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  try {
    notifier._localAddress = '127.0.0.1';
    notifier._password = TEST_PASSWORD;
    notifier._stack = oldStack;
    notifier._stackSignatureValue = notifier._stackSignature(TEST_PASSWORD);
    const oldTask = notifier._register();
    const oldRejection = assert.rejects(oldTask, (error) => error.code === 'SIP_STACK_CHANGED');
    await flush();
    assert.equal(typeof oldRespond, 'function');

    // 模拟旧栈被重建：新栈应独立发起注册，而不是等待旧栈的 Promise。
    notifier._stack = newStack;
    notifier._stackSignatureValue = notifier._stackSignature(TEST_PASSWORD);
    const newTask = notifier._register();
    await flush();
    assert.equal(typeof newRespond, 'function');
    newRespond({ status: 200, headers: { expires: 300 } });
    await newTask;
    assert.equal(notifier._registration?.stack, newStack);

    // 旧栈的 2xx 迟到：只能让旧任务以栈变更错误结束，不能污染新栈注册。
    oldRespond({ status: 200, headers: { expires: 300 } });
    await oldRejection;
    assert.equal(notifier._registration?.stack, newStack);
    assert.equal(notifier._registration?.registered, true);
  } finally {
    await notifier.dispose();
  }
});

// 注册前必须再次确认栈签名与当前配置一致；配置在读取密码期间变化时，不能把按
// 新配置构造的 REGISTER 发到旧栈连接上，而要交给 _ensureReady 重建后重试。
test('registration rejects sending on an old stack after connection config changes', async () => {
  let plain = {
    server: '127.0.0.1',
    port: 5060,
    username: 'notify',
    password: TEST_PASSWORD,
    recipients: { 测试员: '1001' },
    defaultRecipient: '测试员',
  };
  const notifier = new SipNotifier({
    getConfig: () => normalizeConfig(plain),
    log: () => {},
  });
  let sent = 0;
  const stack = {
    active: true,
    stop: async () => {},
    _instance: {
      send() {
        sent += 1;
      },
    },
  };
  try {
    notifier._localAddress = '127.0.0.1';
    notifier._password = TEST_PASSWORD;
    notifier._stack = stack;
    notifier._stackSignatureValue = notifier._stackSignature(TEST_PASSWORD);
    // 模拟配置页在注册读取密码/准备请求期间把端口改掉。
    plain = { ...plain, port: 5061 };
    await assert.rejects(
      notifier._register(),
      (error) => error.code === 'SIP_STACK_CHANGED',
    );
    assert.equal(sent, 0);
    assert.equal(notifier._registration, null);
  } finally {
    await notifier.dispose();
  }
});

// 栈启动共享 _starting：若等待期间连接配置变化，旧签名栈不能被当成新配置就绪，
// 必须停掉并按最新签名再启动一次，之后才允许进入呼叫/注册阶段。
test('stack startup that races a config change is rebuilt before use', async () => {
  let plain = {
    server: '127.0.0.1',
    port: 5060,
    username: 'notify',
    password: TEST_PASSWORD,
    recipients: { 测试员: '1001' },
    defaultRecipient: '测试员',
    register: false,
  };
  const notifier = new SipNotifier({
    getConfig: () => normalizeConfig(plain),
    log: () => {},
  });
  let starts = 0;
  notifier._startStack = async () => {
    starts += 1;
    const signature = notifier._stackSignature();
    notifier._stack = { active: true, stop: async () => {} };
    notifier._stackSignatureValue = signature;
    if (starts === 1) {
      // 模拟第一次启动等待期间配置页保存了新的端口。
      plain = { ...plain, port: 5061 };
    }
  };
  notifier._stopStack = async () => {
    notifier._stack = null;
    notifier._stackSignatureValue = '';
    notifier._registration = null;
  };
  try {
    await notifier._ensureReady();
    assert.equal(starts, 2);
    assert.equal(JSON.parse(notifier._stackSignatureValue).port, 5061);
  } finally {
    await notifier.dispose();
  }
});

// 续期失败后的退避重试：同一栈上首次失败后约 1 秒重试；dispose 必须清掉
// 后续退避定时器，避免插件卸载后仍有旧栈注册任务在后台运行。
test('failed registration refresh retries with backoff and is cancelled by dispose', async () => {
  const config = normalizeConfig({
    server: '127.0.0.1',
    port: 5060,
    username: 'notify',
    password: TEST_PASSWORD,
    recipients: { 测试员: '1001' },
    defaultRecipient: '测试员',
  });
  const notifier = new SipNotifier({ config, log: () => {} });
  const stack = { active: true, stop: async () => {} };
  let attempts = 0;
  // 只替换网络注册本身，保留退避调度的真实逻辑。
  notifier._register = async () => {
    attempts += 1;
    throw new Error('temporary network failure');
  };
  try {
    notifier._localAddress = '127.0.0.1';
    notifier._password = TEST_PASSWORD;
    notifier._stack = stack;
    notifier._stackSignatureValue = notifier._stackSignature(TEST_PASSWORD);
    notifier._scheduleRegisterRetry(stack, notifier._stackSignatureValue, 1);

    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(attempts, 1);
    assert.ok(notifier._registerTimer, 'a failed retry should schedule the next attempt');

    // 第二次重试被安排在约 2 秒后；dispose 立即清掉它，之后不能再调用 _register。
    await notifier.dispose();
    assert.equal(notifier._registerTimer, null);
    assert.equal(attempts, 1);
  } finally {
    await notifier.dispose();
  }
});

// 启动预热：start() 不等第一次外呼就调用 _ensureReady() 建栈并注册；失败时
// 安排退避重试且不向调用方抛错，成功清掉待重试定时器，dispose 取消未触发重试。
test('start warms up the SIP stack eagerly, retries failures with backoff, and stops on dispose', async () => {
  const config = normalizeConfig({
    server: '127.0.0.1',
    port: 5060,
    username: 'notify',
    password: TEST_PASSWORD,
    recipients: { 测试员: '1001' },
    defaultRecipient: '测试员',
  });
  const warnings = [];
  const notifier = new SipNotifier({ config, log: (message) => warnings.push(message) });
  let readyCalls = 0;
  let fail = true;
  // 只替换准备流程本身，保留启动重试与定时器清理的真实逻辑。
  notifier._ensureReady = async () => {
    readyCalls += 1;
    if (fail) {
      throw new Error('network down');
    }
  };
  try {
    await notifier.start();
    assert.equal(readyCalls, 1);
    assert.ok(notifier._startupTimer, 'a failed startup attempt should schedule a retry');
    assert.ok(warnings.some((message) => message.includes('SIP 启动注册失败')));

    // 再次失败仍只排期不抛错，尝试序号递增。
    await notifier._runStartupAttempt(2);
    assert.ok(notifier._startupTimer);
    assert.equal(notifier._startupAttempt, 2);

    // 成功尝试清掉待执行的退避定时器并回到稳定状态。
    fail = false;
    await notifier._runStartupAttempt(3);
    assert.equal(notifier._startupTimer, null);
    assert.equal(notifier._startupAttempt, 0);
    assert.equal(readyCalls, 3);

    // 再次失败后 dispose 必须取消尚未触发的重试。
    fail = true;
    await notifier._runStartupAttempt(1);
    assert.ok(notifier._startupTimer);
  } finally {
    await notifier.dispose();
  }
  assert.equal(notifier._startupTimer, null);
});

// 过期注册不能因为 registered 标记还在就被复用：模拟休眠后定时器未触发的状态，
// 下一次呼叫前必须先重新 REGISTER，再发 INVITE。
test('an expired registration is renewed before the next call', async () => {
  process.env[TEST_PASSWORD_REF] = TEST_PASSWORD;
  const server = await startMockSipServer({ answerDelayMs: 10 });
  const notifier = new SipNotifier({ config: testConfig(server), log: () => {} });
  try {
    const pcm = pcm16To8k(tonePcm(16000, 0.1), 16000);
    const target = { alias: '测试员', number: '1001' };
    await notifier.notify(target, pcm);
    assert.equal(server.stats.registrations, 1);
    // 注册开启时出站流不按空闲销毁，避免 120s 断流早于 240s 注册续期。
    assert.equal(notifier._stack.options.streamIdleTimeoutMs, 0);

    // 模拟进程休眠导致续期定时器没有触发：注册对象还在，但 expiresAt 已过期。
    notifier._clearRegisterTimer();
    notifier._registration.expiresAt = Date.now() - 1;
    await notifier.notify(target, pcm);
    assert.equal(server.stats.registrations, 2);
  } finally {
    await notifier.dispose();
    await server.close();
    delete process.env[TEST_PASSWORD_REF];
  }
});

// 服务器出站流关闭后，本地注册必须立即作废并触发重新 REGISTER；去往对端 Contact 的
// 直连流、旧栈迟到事件与端口不匹配的连接关闭不能误伤当前注册。否则下一次呼叫会
// 在本地“注册仍有效”的假象下新建连接，被服务器直接以 403 拒绝。
test('closed SIP server transport invalidates registration and immediately re-registers', async () => {
  const config = normalizeConfig({
    server: '127.0.0.1',
    port: 5060,
    username: 'notify',
    password: TEST_PASSWORD,
    recipients: { 测试员: '1001' },
    defaultRecipient: '测试员',
  });
  const notifier = new SipNotifier({ config, log: () => {} });
  const stack = { active: true, stop: async () => {} };
  let reconnects = 0;
  try {
    notifier._localAddress = '127.0.0.1';
    notifier._password = TEST_PASSWORD;
    notifier._stack = stack;
    notifier._stackSignatureValue = notifier._stackSignature(TEST_PASSWORD);
    notifier._registration = {
      registered: true,
      expiresAt: Date.now() + 300000,
      stack,
    };
    // 仅替代网络准备，保留 _handleTransportClose 的真实作废/预热调度逻辑。
    notifier._ensureReady = async () => {
      reconnects += 1;
    };

    // 去往其他地址/端口（例如直连对端 Contact 的入站 BYE）断流与当前服务器注册无关。
    notifier._handleTransportClose(stack, { host: '127.0.0.2', address: '127.0.0.2', port: 5060 });
    notifier._handleTransportClose(stack, { host: '127.0.0.1', address: '127.0.0.1', port: 5062 });
    assert.equal(notifier._registration?.stack, stack);
    // 旧栈的迟到关闭事件不能清掉当前栈注册。
    notifier._handleTransportClose({ active: true }, { host: '127.0.0.1', address: '127.0.0.1', port: 5060 });
    assert.equal(notifier._registration?.stack, stack);
    assert.equal(reconnects, 0);

    // 当前服务器连接真正关闭：清掉注册并立刻后台重新 REGISTER。
    notifier._handleTransportClose(stack, { host: '127.0.0.1', address: '127.0.0.1', port: 5060 });
    assert.equal(notifier._registration, null);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reconnects, 1);
  } finally {
    await notifier.dispose();
  }
});

// 语音外呼遇到 403 时重新 REGISTER 后只重试一次；第二次仍失败必须原样报错，
// 不能把技术失败当成接通，也不能无限重拨目标号码。
test('voice calls re-register and retry exactly once after a 403 rejection', async () => {
  const config = normalizeConfig({
    server: '127.0.0.1',
    port: 5060,
    username: 'notify',
    password: TEST_PASSWORD,
    recipients: { 测试员: '1001' },
    defaultRecipient: '测试员',
  });
  const logs = [];
  const notifier = new SipNotifier({ config, log: (message) => logs.push(message) });
  let ensureCalls = 0;
  let placeCalls = 0;
  notifier._ensureReady = async () => {
    ensureCalls += 1;
  };
  const pcm = pcm16To8k(tonePcm(16000, 0.05), 16000);
  const target = { alias: '测试员', number: '1001' };
  try {
    notifier._placeCall = async () => {
      placeCalls += 1;
      if (placeCalls === 1) {
        throw new Error('SIP 呼叫失败：403 Forbidden');
      }
      return { callId: 'retry-ok', audioMs: 50 };
    };
    const result = await notifier.notify(target, pcm);
    assert.equal(result.callId, 'retry-ok');
    assert.equal(placeCalls, 2);
    assert.equal(ensureCalls, 2);
    assert.ok(logs.some((line) => line.includes('403')));

    // 连续两次 403 只允许一次重试，第二次错误原样向上抛出。
    ensureCalls = 0;
    placeCalls = 0;
    notifier._placeCall = async () => {
      placeCalls += 1;
      throw new Error('SIP 呼叫失败：403 Forbidden');
    };
    await assert.rejects(
      () => notifier.notify(target, pcm),
      /403 Forbidden/,
    );
    assert.equal(placeCalls, 2);
    assert.equal(ensureCalls, 2);
    assert.equal(notifier.busy, false);
  } finally {
    await notifier.dispose();
  }
});

// 关闭 REGISTER 时无需长期保活出站流，应继续按 120s 空闲回收，避免连接永久悬挂。
test('register=false keeps the default idle timeout for outbound streams', async () => {
  process.env[TEST_PASSWORD_REF] = TEST_PASSWORD;
  const server = await startMockSipServer({ answerDelayMs: 10 });
  const notifier = new SipNotifier({
    config: testConfig(server, { register: false, rtpPortMin: 44000, rtpPortMax: 44020 }),
    log: () => {},
  });
  try {
    const pcm = pcm16To8k(tonePcm(16000, 0.05), 16000);
    await notifier.notify({ alias: '测试员', number: '1001' }, pcm);
    assert.equal(notifier._stack.options.streamIdleTimeoutMs, 120000);
  } finally {
    await notifier.dispose();
    await server.close();
    delete process.env[TEST_PASSWORD_REF];
  }
});

// vendored TCP/TLS 出站连接被对端关闭时要向上报关闭事件，带上目标主机名、
// 解析地址与端口，宿主才能识别为 SIP 服务器断流并立即作废/补注册。
test('vendored TCP transport reports outbound stream closure with the target host', async () => {
  const accepted = [];
  const server = net.createServer((socket) => {
    accepted.push(socket);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const serverPort = server.address().port;
  // sip.create 的 TCP 模式会监听一个本地端口；临时探测一个空闲端口再关闭。
  const listenPort = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
  let resolveClosed;
  const closedPromise = new Promise((resolve) => {
    resolveClosed = resolve;
  });
  const instance = sip.create({
    address: '127.0.0.1',
    port: listenPort,
    udp: false,
    tcp: true,
    streamIdleTimeoutMs: 0,
    onTransportClose(info) {
      resolveClosed?.(info);
    },
  }, () => {});
  try {
    const callId = `close-${Date.now()}`;
    instance.send({
      method: 'OPTIONS',
      uri: `sip:127.0.0.1:${serverPort};transport=tcp`,
      headers: {
        to: { uri: `sip:127.0.0.1:${serverPort}` },
        from: { uri: 'sip:probe@127.0.0.1', params: { tag: 'probe' } },
        'call-id': callId,
        cseq: { method: 'OPTIONS', seq: 1 },
        'max-forwards': 70,
      },
    });
    for (let index = 0; index < 100 && accepted.length === 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(accepted.length, 1);
    accepted[0].destroy();
    const info = await Promise.race([
      closedPromise,
      new Promise((_, reject) => setTimeout(
        () => reject(new Error('出站 TCP 连接关闭未上报 onTransportClose')),
        1000,
      )),
    ]);
    assert.equal(info.protocol, 'TCP');
    assert.equal(info.host, '127.0.0.1');
    assert.equal(info.address, '127.0.0.1');
    assert.equal(info.port, serverPort);
  } finally {
    for (const socket of accepted) {
      socket.destroy();
    }
    instance.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

// 密码文件：passwordFile 指向 test/.tmp-* 下的临时文件时，_readPassword 读取并去掉结尾换行；
// assertConfigured 同时完成别名与密码预检。临时目录和 mock 服务器都在 finally 中清理。
test('SIP password can be read from a local password file', async () => {
  // 只在测试目录下创建临时子目录；整个用例结束后递归强制删除，避免残留明文文件。
  const directory = await fs.mkdtemp(path.join(TEST_DIR, '.tmp-'));
  const file = path.join(directory, 'password.txt');
  // 文件以换行结尾，模拟手工创建的密码文件；读取逻辑必须只去掉 CR/LF 而不能把换行算进密码。
  await fs.writeFile(file, `${TEST_PASSWORD}\n`, 'utf8');
  try {
    const server = await startMockSipServer();
    const notifier = new SipNotifier({
      config: testConfig(server, { passwordFile: file }),
      log: () => {},
    });
    try {
      // _readPassword 的优先级是配置 password → passwordFile → DSH 凭据 passwordRef → 环境变量；
      // 本用例不直填 password 而配置 passwordFile，断言读取文件内容并去掉结尾换行，而不是走凭据/环境变量回退。
      await notifier.assertConfigured('测试员');
      assert.equal(await notifier._readPassword(), TEST_PASSWORD);
    } finally {
      // 先释放 notifier 内的定时器和 mock 服务器端口，再在外层 finally 删除临时目录。
      await notifier.dispose();
      await server.close();
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

// 呼叫日志模块：多条记录并发提交时按顺序整行追加；路径每次从配置读取，
// 清空即关闭；写入失败只记诊断日志，不影响后续记录，dispose 后不再写入。
test('CallLogger appends JSONL records, follows the current config path, and never throws', async () => {
  const directory = await fs.mkdtemp(path.join(TEST_DIR, '.tmp-'));
  const firstFile = path.join(directory, 'nested', 'calls.jsonl');
  const secondFile = path.join(directory, 'other.jsonl');
  let config = { callLogFile: firstFile };
  const warnings = [];
  const logger = new CallLogger({
    getConfig: () => config,
    log: (message) => warnings.push(message),
  });
  try {
    await Promise.all([
      logger.record({ event: 'call', seq: 1, recipient: '测试员' }),
      logger.record({ event: 'call', seq: 2, recipient: '值班' }),
    ]);
    await logger.record({ event: 'call', seq: 3 });
    const first = (await fs.readFile(firstFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(first.map((entry) => entry.seq), [1, 2, 3]);

    // volatile 路径变化后，下一条记录写到新文件，不在旧文件上继续追加。
    config = { callLogFile: secondFile };
    await logger.record({ event: 'call', seq: 4 });
    const second = (await fs.readFile(secondFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(second.map((entry) => entry.seq), [4]);

    // 日志器直接收到空路径时视为关闭（真实配置会先由 normalizeConfig 回退默认路径）。
    config = { callLogFile: '' };
    await logger.record({ event: 'call', seq: 5 });
    assert.equal((await fs.readFile(firstFile, 'utf8')).trim().split('\n').length, 3);
    // 显式 callLogEnabled=false 时，即使还保留路径也不能写入。
    config = { callLogEnabled: false, callLogFile: secondFile };
    await logger.record({ event: 'call', seq: 51 });
    assert.equal((await fs.readFile(secondFile, 'utf8')).trim().split('\n').length, 1);

    // 指向目录触发写入失败：只记录诊断日志，record 不抛错，后续记录仍可写入。
    config = { callLogFile: directory };
    await logger.record({ event: 'call', seq: 6 });
    assert.ok(warnings.some((message) => message.includes('呼叫日志写入失败')));
    config = { callLogFile: secondFile };
    await logger.record({ event: 'call', seq: 7 });
    const afterFailure = (await fs.readFile(secondFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(afterFailure.map((entry) => entry.seq), [4, 7]);

    await logger.dispose();
    await logger.record({ event: 'call', seq: 8 });
    await logger.flush();
    assert.equal((await fs.readFile(secondFile, 'utf8')).trim().split('\n').length, 2);
  } finally {
    await logger.dispose();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

// 面板读取接口：按最新在前返回有效 call 记录，跳过损坏行与非 call 行；limit
// 截断时报告 truncated；日志关闭返回 enabled:false，文件不存在返回空记录。
test('CallLogger reads recent records from the log tail and reports truncation', async () => {
  const directory = await fs.mkdtemp(path.join(TEST_DIR, '.tmp-'));
  const file = path.join(directory, 'calls.jsonl');
  const lines = Array.from({ length: 5 }, (_, index) => JSON.stringify({
    event: 'call',
    seq: index + 1,
  }));
  await fs.writeFile(file, `${lines.join('\n')}\nnot-json\n${JSON.stringify({ event: 'other' })}\n`, 'utf8');
  const logger = new CallLogger({ getConfig: () => ({ callLogFile: file }), log: () => {} });
  try {
    const recent = await logger.readRecent({ limit: 3 });
    assert.equal(recent.enabled, true);
    assert.equal(recent.file, file);
    assert.equal(recent.truncated, true);
    assert.deepEqual(recent.records.map((record) => record.seq), [5, 4, 3]);

    const all = await logger.readRecent({ limit: 10 });
    assert.equal(all.truncated, false);
    assert.deepEqual(all.records.map((record) => record.seq), [5, 4, 3, 2, 1]);

    const disabled = new CallLogger({ getConfig: () => ({ callLogFile: '' }), log: () => {} });
    assert.deepEqual(await disabled.readRecent(), { enabled: false, records: [], truncated: false });

    const missingFile = path.join(directory, 'missing.jsonl');
    const missing = new CallLogger({ getConfig: () => ({ callLogFile: missingFile }), log: () => {} });
    assert.deepEqual(await missing.readRecent(), {
      enabled: true,
      file: missingFile,
      records: [],
      truncated: false,
    });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

// 大日志按页从尾部反向扫描：翻页不重复不丢记录，跨 64KB 分块/损坏行/超长行都能恢复；
// offset 越界返回空页，负数与 0 限制回退安全默认值。
test('CallLogger paginates large logs from the tail with stable boundaries and event filtering', async () => {
  const directory = await fs.mkdtemp(path.join(TEST_DIR, '.tmp-page-'));
  const file = path.join(directory, 'large.jsonl');
  const totalCalls = 1200;
  const lines = [];
  for (let index = 0; index < totalCalls; index += 1) {
    lines.push(JSON.stringify({
      event: 'call',
      callId: `call-${index}`,
      seq: index + 1,
      recipient: `8${String(index % 50).padStart(4, '0')}`,
      padding: '长'.repeat(160),
    }));
    if (index % 100 === 0) {
      lines.push(JSON.stringify({
        event: 'sms',
        id: `sms-${index}`,
        peer: `8${String(index % 50).padStart(4, '0')}`,
        text: `短信 ${index}`,
        timestamp: '2026-04-01T00:00:00.000Z',
      }));
      lines.push('not-json');
      lines.push(JSON.stringify({ event: 'other', seq: 'ignored' }));
    }
  }
  // 单行超过读取块大小，验证按块扫描时不会丢失/重复这一行。
  lines.push(JSON.stringify({ event: 'call', callId: 'huge-line', seq: 9999, padding: 'x'.repeat(90 * 1024) }));
  await fs.writeFile(file, `${lines.join('\n')}\n`, 'utf8');
  const logger = new CallLogger({ getConfig: () => ({ callLogFile: file }), log: () => {} });
  try {
    const seen = [];
    let offset = 0;
    let page = null;
    for (let guard = 0; guard < 30; guard += 1) {
      page = await logger.readPage({ limit: 100, offset, event: 'call' });
      assert.equal(page.enabled, true);
      assert.equal(page.offset, offset);
      assert.equal(page.limit, 100);
      seen.push(...page.records.map((record) => record.seq));
      offset += page.records.length;
      if (!page.hasMore) break;
      assert.ok(page.records.length > 0, 'hasMore page must not be empty');
    }
    assert.equal(page.hasMore, false);
    assert.equal(seen.length, totalCalls + 1);
    assert.equal(seen[0], 9999);
    assert.deepEqual(seen.slice(1), Array.from({ length: totalCalls }, (_, index) => totalCalls - index));
    assert.equal(new Set(seen).size, seen.length);

    const beyond = await logger.readPage({ limit: 10, offset: 100000, event: 'call' });
    assert.deepEqual(beyond.records, []);
    assert.equal(beyond.hasMore, false);

    const scanLimited = await logger.readPage({ limit: 10, offset: 5000, event: 'call', scanBytes: 1024 });
    assert.deepEqual(scanLimited.records, []);
    assert.equal(scanLimited.hasMore, false, 'scan budget exhaustion must not report an empty page as having more');

    const defaults = await logger.readPage({ limit: 0, offset: -5, event: 'call' });
    assert.equal(defaults.records.length, 100);
    assert.equal(defaults.records[0].seq, 9999);
    assert.equal(defaults.hasMore, true);

    const smsPage = await logger.readPage({ limit: 5, offset: 2, event: 'sms' });
    assert.equal(smsPage.records.length, 5);
    assert.equal(smsPage.records[0].id, 'sms-900');
    assert.equal(smsPage.records[4].id, 'sms-500');
    assert.equal(smsPage.hasMore, true);
    assert.ok(smsPage.records.every((record) => record.event === 'sms'));

    const tail = await logger.readRecent({ limit: 5000 });
    assert.equal(tail.enabled, true);
    assert.equal(tail.truncated, true);
    assert.ok(tail.records.length < totalCalls, 'recent-tail read must stay bounded to its byte budget');
    assert.equal(tail.records[0].seq, 9999);
  } finally {
    await logger.dispose();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

// Host 精确 Fetch 路由：GET 返回 JSON 并限制 limit 上限，非 GET 返回 405；
// 读取失败转成 500 JSON 错误，不把异常抛到 Host 进程。
test('the call log HTTP handler returns JSON and rejects unsupported methods', async () => {
  const logger = {
    async readRecent({ limit }) {
      return {
        enabled: true,
        records: [{ event: 'call', seq: 1, limit }],
        truncated: false,
      };
    },
  };
  const handler = createCallLogHandler(logger);
  const ok = await handler(new Request('http://localhost/api/sip-notify/calls?limit=9999', { method: 'GET' }));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  const body = await ok.json();
  assert.equal(body.records[0].limit, 500);

  const post = await handler(new Request('http://localhost/api/sip-notify/calls', { method: 'POST' }));
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET');

  const failing = createCallLogHandler({
    async readRecent() {
      throw new Error('日志不可读');
    },
  });
  const error = await failing(new Request('http://localhost/api/sip-notify/calls'));
  assert.equal(error.status, 500);
  assert.match((await error.json()).error, /日志不可读/);
});

// SipNotifier 失败路径也要落一条失败记录，但不能把原始 PCM、完整号码或
// 语音正文带进日志；日志器异常更不能改变原始错误与忙标志释放。
test('SipNotifier records failed calls without raw audio or phone numbers', async () => {
  const entries = [];
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      username: 'notify',
      password: TEST_PASSWORD,
      recipients: { 测试员: '1001' },
      defaultRecipient: '测试员',
    }),
    log: () => {},
    callLogger: {
      record(entry) {
        entries.push(entry);
        return Promise.resolve();
      },
    },
  });
  // 让呼叫在读取密码阶段失败，避免测试依赖真实网络；仍会经过 _runCall 的 finally 记录。
  notifier._readPassword = async () => {
    throw new Error('凭据不可读');
  };
  try {
    await assert.rejects(
      () => notifier.notify(
        { alias: '测试员', number: '1001' },
        tonePcm(8000, 0.1),
        undefined,
        { kind: 'notify' },
      ),
      /凭据不可读/,
    );
    assert.equal(entries.length, 1);
    assert.equal(entries[0].event, 'call');
    assert.equal(entries[0].kind, 'notify');
    assert.equal(entries[0].outcome, 'failed');
    assert.equal(entries[0].ok, false);
    assert.equal(entries[0].recipient, '测试员');
    assert.match(entries[0].error, /凭据不可读/);
    assert.equal(JSON.stringify(entries[0]).includes('1001'), false);
    assert.equal('rawPcm' in entries[0], false);
  } finally {
    await notifier.dispose();
  }
});

// 插件装配链路：默认开启日志并配置 callLogFile 后，一次普通通知写入一条 JSONL 元数据；
// 卸载清理器负责等待日志队列落盘。日志不得包含口播正文、完整号码或原始音频字段。
test('configured callLogFile records successful call metadata from the plugin', async () => {
  process.env[TEST_PASSWORD_REF] = TEST_PASSWORD;
  const directory = await fs.mkdtemp(path.join(TEST_DIR, '.tmp-'));
  const logFile = path.join(directory, 'calls.jsonl');
  const server = await startMockSipServer({ answerDelayMs: 10 });
  const tts = makeFakeTts(16000, 0.1);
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
    callLogFile: logFile,
    callLogEnabled: true,
  }, tts);
  try {
    const tool = registered.find((item) => item.name === 'sip_notify');
    const result = await tool.execute(
      { message: '不应写入呼叫日志的正文', recipient: '测试员' },
      { signal: new AbortController().signal },
    );
    assert.equal(result.ok, true);
    // 清理器会先停栈并等待日志队列 flush，再读取文件。
    for (const cleanup of cleanups) {
      await cleanup();
    }
    const records = (await fs.readFile(logFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(records.length, 1);
    const record = records[0];
    assert.equal(record.event, 'call');
    assert.equal(record.kind, 'notify');
    assert.equal(record.outcome, 'completed');
    assert.equal(record.ok, true);
    assert.equal(record.recipient, '测试员');
    assert.equal(record.callId, result.callId);
    assert.equal(record.audioCodec, result.audioCodec);
    assert.equal(typeof record.durationMs, 'number');
    assert.equal(typeof record.rounds, 'number');
    const serialized = JSON.stringify(record);
    assert.equal(serialized.includes('不应写入呼叫日志的正文'), false);
    assert.equal(serialized.includes('1001'), false);
    assert.equal(serialized.includes('replyPcm8k'), false);
  } finally {
    for (const cleanup of cleanups) {
      await cleanup();
    }
    await server.close();
    delete process.env[TEST_PASSWORD_REF];
    await fs.rm(directory, { recursive: true, force: true });
  }
});

// sip_notify 普通通知全链路：插件装配注册四个工具并校验必填参数；假 TTS 经真实 SipNotifier
// 向 mock 服务器 REGISTER、响应 Digest 挑战并 INVITE 播放 300 ms PCMU，随后核对返回字段、
// SDP 报价顺序、RTP 计数与中文渲染，并确认未登记号码在拨号前被拒绝。
test('sip_notify tool registers, uses DSH textToSpeech, registers over SIP, plays RTP, and hangs up', async () => {
  // 用测试专用环境变量提供 passwordRef 对应的密码，finally 中删除以免污染后续用例。
  process.env[TEST_PASSWORD_REF] = TEST_PASSWORD;
  const server = await startMockSipServer();
  const tts = makeFakeTts(16000, 0.3);
  // 随机偏移 RTP 端口段，降低与其它本地进程或并行测试冲突的概率。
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
    // apply 应注册普通通知、确认、完成通知、通话转接四个工具；这里只查找并执行 sip_notify。
    assert.equal(registered.length, 4);
    const tool = registered.find((item) => item.name === 'sip_notify');
    assert.ok(tool);
    assert.equal(tool.name, 'sip_notify');
    assert.equal(tool.parameters.required.includes('message'), true);

    // 经插件注册的独立工具实例执行，走假 TTS → SipNotifier.notify → mock SIP 服务器的完整链路。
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
    // REGISTER 一次；INVITE 两次 = 首个 407 挑战 + 携带 Digest 的重发；最终 2xx 被 ACK，通话以 BYE 结束。
    assert.equal(server.stats.registrations, 1);
    assert.equal(server.stats.inviteChallenges, 1);
    assert.equal(server.stats.invites, 2);
    assert.ok(server.stats.acks >= 1, 'the final 2xx should be acknowledged');
    assert.equal(server.stats.byes, 1);
    // 300 ms / 20 ms = 15 个 RTP 帧；mock 解码后的 PCM 为 15 × 320 字节 = 4800 字节。
    assert.equal(server.stats.rtpPackets, 15);
    assert.equal(server.stats.rtpBytes, 4800);
    // 报价顺序：Opus（PT 111）必须最先，PCMU（PT 0）保持兜底；G.722 是否出现取决于 ffmpeg 探测。
    assert.equal(Number(server.stats.lastOfferMedia.fmt[0]), 111, 'Opus must be the first offered codec');
    assert.equal(Number(server.stats.lastOfferMedia.fmt.at(-2)), 0, 'PCMU must remain an offered fallback');
    // 工具渲染结果应给出面向用户的中文成功提示与收件人别名。
    assert.match(tool.output.render([], result)[0].text, /SIP 通知已播放给「测试员」/);

    // 原始号码即使像合法手机号也不是白名单键，必须在合成/拨号前被拒绝。
    await assert.rejects(
      () => tool.execute({ message: '不应拨出', recipient: '13800138000' }, {}),
      /未登记/,
    );
    assert.equal(server.stats.registrations, 1, 'rejected alias must not trigger another call');
  } finally {
    // 先执行 effect 清理器释放 SipNotifier/栈，再关闭 mock 服务器并删除测试环境变量；断言失败时也执行。
    for (const cleanup of cleanups) {
      await cleanup();
    }
    await server.close();
    delete process.env[TEST_PASSWORD_REF];
  }
});

// 内置技能注册：插件把四个 SIP 技能交给 DSH skills 服务；sip-phone-notify 同时允许模型与
// 用户调用，whenToUse 强调用户主动请求，content 必须引导调用 sip_notify、汇报 transcript
// 并禁止索要电话号码，另外三个技能分别指向确认、完成通知与转接工具。
test('the plugin registers a user-invocable sip-phone-notify skill', async () => {
  const registeredSkills = [];
  const skills = {
    // 记录技能定义并返回无操作 disposer，便于断言注册后的名称、调用方式与提示词内容。
    register(skill) {
      registeredSkills.push(skill);
      return () => {};
    },
  };
  const { cleanups } = registerFakePlugin({}, makeFakeTts(), undefined, skills);
  try {
    // 四个技能都应注册；本用例重点核对普通通知技能，另外三个只检查其引用的工具名。
    assert.equal(registeredSkills.length, 4);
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
    const transferSkill = registeredSkills.find((item) => item.name === 'sip-phone-transfer');
    assert.match(transferSkill.content, /sip_transfer/);
    assert.match(transferSkill.content, /completed/);
  } finally {
    // 即使没有真实 SIP 配置，apply 仍创建了 SipNotifier；运行清理器释放其资源。
    for (const cleanup of cleanups) {
      await cleanup();
    }
  }
});

// 配置缺失的前置拒绝：空配置下调用 sip_notify 必须在语音合成或拨号前报「尚未配置完整」，
// 不产生副作用，并且失败路径也要执行插件的清理器。
test('SIP notifier reports a missing configuration before making a call', async () => {
  const { registered, cleanups } = registerFakePlugin({}, makeFakeTts());
  try {
    // 假 TTS 可用也不应被触发：工具先做 normalizeConfig/resolveTarget 校验并抛出可读错误。
    await assert.rejects(
      () => registered[0].execute({ message: '测试' }, {}),
      /尚未配置完整/,
    );
  } finally {
    // 失败路径同样要执行 effect 清理器，关闭内部创建的 SipNotifier。
    for (const cleanup of cleanups) {
      await cleanup();
    }
  }
});

// 鉴权失败路径：错误密码在 mock 的 401 挑战后使 REGISTER 失败，应转成「SIP 注册认证失败」，
// 不进入 INVITE/RTP，且错误处理后 notifier.busy 必须归零、不会泄漏并发闸门。
test('a wrong SIP password is reported as an authentication failure', async () => {
  // 通过测试专用环境变量提供错误密码，不接触真实凭据。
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
    // 注册未成功就不该有 RTP 发出；notify 的 finally 必须把 busy 复位，允许后续操作。
    assert.equal(server.stats.registrations, 0);
    assert.equal(server.stats.rtpPackets, 0);
    assert.equal(notifier.busy, false);
  } finally {
    // 错误路径也释放 notifier 和 mock 服务器，并删除临时环境变量。
    await notifier.dispose();
    await server.close();
    delete process.env[TEST_PASSWORD_REF];
  }
});

// 直呼模式：register=false 时跳过 REGISTER，但出向 INVITE 仍响应 407 Digest 挑战重发认证；
// 音频正常送达，最终只发一次 BYE，证明不依赖注册状态也能完成呼叫。
test('direct INVITE without REGISTER still authenticates and plays audio', async () => {
  process.env[TEST_PASSWORD_REF] = TEST_PASSWORD;
  // mock 延迟 10 ms 应答 200 OK，缩短握手等待同时保留真实的挑战/重发时序。
  const server = await startMockSipServer({ answerDelayMs: 10 });
  const notifier = new SipNotifier({
    config: testConfig(server, { register: false, rtpPortMin: 44000, rtpPortMax: 44020 }),
    log: () => {},
  });
  try {
    const pcm = pcm16To8k(tonePcm(16000, 0.2), 16000);
    const result = await notifier.notify({ alias: '测试员', number: '1001' }, pcm);
    // 未注册时 registrations=0，但 INVITE 仍经过一次 407 挑战；200 ms 音频解码后的字节数不少于原始 PCM。
    assert.equal(result.audioMs, 200);
    assert.equal(server.stats.registrations, 0);
    assert.equal(server.stats.inviteChallenges, 1);
    assert.equal(server.stats.byes, 1);
    assert.ok(server.stats.rtpBytes >= pcm.length);
  } finally {
    // 清理 notifier 的定时器/套接字，关闭 mock 服务器并删除测试环境变量。
    await notifier.dispose();
    await server.close();
    delete process.env[TEST_PASSWORD_REF];
  }
});

// 无人接听：mock 对 INVITE 只回 180 Ringing 而不回 200；到达 ringTimeoutMs 后客户端应主动
// 发 CANCEL 并报「无人接听，已取消呼叫」，未接通不得发送 RTP，失败后 busy 也要复位。
test('unanswered call is cancelled after the ring timeout', async () => {
  process.env[TEST_PASSWORD_REF] = TEST_PASSWORD;
  // answer:false 让 mock 永远停在振铃状态；ringTimeoutMs 缩到 2 s，避免离线用例空等默认 30 s。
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
    // 超时应发出 CANCEL 结束待决 INVITE；INVITE 始终未得到 200 OK，因此没有 RTP 媒体流。
    assert.ok(server.stats.cancels >= 1, 'a CANCEL should be sent');
    assert.equal(server.stats.rtpPackets, 0);
    // 超时错误路径必须在 finally 中复位 busy，否则后续通知会被并发闸门永久挡住。
    assert.equal(notifier.busy, false);
  } finally {
    // 释放 notifier 与 mock 服务器资源，并清除测试环境变量。
    await notifier.dispose();
    await server.close();
    delete process.env[TEST_PASSWORD_REF];
  }
});

// 仅响铃：接通后不发送任何 RTP，直接静默挂断；日志带 ringOnly/answered，忙线标志复位。
test('ring-only call sends no audio and hangs up silently after answer', async () => {
  process.env[TEST_PASSWORD_REF] = TEST_PASSWORD;
  const server = await startMockSipServer({ answerDelayMs: 10 });
  const notifier = new SipNotifier({
    config: testConfig(server, {
      register: false,
      rtpPortMin: 44600,
      rtpPortMax: 44620,
    }),
    log: () => {},
  });
  try {
    const result = await notifier.ring({ alias: '测试员', number: '1001' }, undefined, { kind: 'completion' });
    assert.equal(result.ringOnly, true);
    assert.equal(result.answered, true);
    assert.equal(result.audioMs, 0);
    assert.equal(result.rtpPacketsSent, 0);
    assert.equal(server.stats.rtpPackets, 0);
    assert.equal(server.stats.byes, 1);
    assert.equal(notifier.busy, false);
  } finally {
    await notifier.dispose();
    await server.close();
    delete process.env[TEST_PASSWORD_REF];
  }
});

// 仅响铃遇到振铃超时：取消待决 INVITE，但不当作技术失败，返回 answered:false 表示已响铃提醒。
test('ring-only call treats ring timeout as a delivered alert', async () => {
  process.env[TEST_PASSWORD_REF] = TEST_PASSWORD;
  const server = await startMockSipServer({ answer: false });
  const notifier = new SipNotifier({
    config: testConfig(server, {
      register: false,
      ringTimeoutMs: 2000,
      rtpPortMin: 44700,
      rtpPortMax: 44720,
    }),
    log: () => {},
  });
  try {
    const result = await notifier.ring({ alias: '测试员', number: '1001' }, undefined, { kind: 'approval' });
    assert.equal(result.ringOnly, true);
    assert.equal(result.answered, false);
    assert.equal(result.audioMs, 0);
    assert.ok(server.stats.cancels >= 1, 'a CANCEL should be sent');
    assert.equal(server.stats.rtpPackets, 0);
    assert.equal(notifier.busy, false);
  } finally {
    await notifier.dispose();
    await server.close();
    delete process.env[TEST_PASSWORD_REF];
  }
});

// TLS 信令 + SDES-SRTP 媒体：用只读测试自签证书启动 TLS mock 服务器并开启 SRTP，
// 客户端配置 tlsCaFile、tlsVerify=true 与 srtp=true；断言信令确实走 TLS、媒体经
// AES_CM_128_HMAC_SHA1_80 加密后仍完整送达 300 ms 音频（15 帧、4800 字节解码 PCM），
// 同时任何 notifier 日志都直接抛错，防止握手告警或媒体错误被静默吞掉。
test('TLS signalling and SDES-SRTP encrypt and deliver the audio', async () => {
  // 读取 test/fixtures/tls 下的测试自签证书/私钥：仅本地 mock TLS 服务器与 CA 校验使用，不是生产凭据。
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
  // 直接配置 password 时 _readPassword 优先采用它（高于 passwordFile、DSH 凭据与 passwordRef 环境变量）；
  // tlsCaFile 指向测试证书作为受信 CA，tlsVerify 显式开启以同时验证证书链与主机名。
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
    // 日志回调直接抛错：任何 TLS 握手异常、SIP 栈错误或挂断告警都会让用例失败。
    log: (message) => {
      throw new Error(`unexpected notifier log: ${message}`);
    },
  });
  try {
    const pcm = pcm16To8k(tonePcm(16000, 0.3), 16000);
    const result = await notifier.notify({ alias: '测试员', number: '1001' }, pcm);
    assert.equal(result.audioMs, 300);
    // 信令层确认使用 TLS 与 SRTP；挑战重发后注册成功，媒体层 15 个 20 ms 包解码为 4800 字节且未丢包。
    assert.equal(server.stats.transport, 'tls');
    assert.equal(server.stats.srtp, true);
    assert.equal(server.stats.registrations, 1);
    assert.equal(server.stats.inviteChallenges, 1);
    assert.equal(server.stats.byes, 1);
    assert.equal(server.stats.rtpPackets, 15);
    assert.equal(server.stats.rtpBytes, 4800);
    // errors 为空说明对端 SRTP 认证/解密与媒体解码都成功；busy 已释放证明整通通话干净收尾。
    assert.deepEqual(server.stats.errors, []);
    assert.equal(notifier.busy, false);
  } finally {
    // 无论断言是否失败都 dispose notifier（停栈、清定时器）并关闭 TLS mock 服务器。
    await notifier.dispose();
    await server.close();
  }
});

// 回复识别全链路（TLS + SDES-SRTP）：通过 sip_notify 播放 200 ms 后采集对端加密回复，
// 经 SRTP 解密、PCMU 解码与语音活动检测得到 8 kHz PCM，再由假 STT 转成 16 kHz 单声道 PCM16 WAV；
// 断言返回 transcript、工具文本含回复内容、不向下游暴露 replyPcm8k，且 mock 只 BYE 一次、无媒体错误。
test('sip_notify captures the reply, decrypts SRTP, and returns a DSH speech transcript', async () => {
  // 复用同一组离线测试证书，开启 TLS 与 SRTP 以覆盖「加密回复 → 解密 → 静音截断 → 识别」。
  const certDir = path.join(TEST_DIR, 'fixtures', 'tls');
  const certPath = path.join(certDir, 'server.crt');
  const [tlsCert, tlsKey] = await Promise.all([
    fs.readFile(certPath),
    fs.readFile(path.join(certDir, 'server.key')),
  ]);
  // mock 在应答 200 OK 后延迟 400 ms 注入 0.4 s 回复音频；listenTimeoutMs 3 s 配合 silenceTimeoutMs 300 ms
  // 让语音结束后的尾部静音提前收尾，而不是等满整个收听窗口。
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
    // 经注册后的工具执行：启用 recognizeSpeech，假 TTS 播报 0.2 s 后进入回复采集与识别。
    const result = await registered[0].execute(
      { message: '请确认是否参加。', recipient: '测试员' },
      { signal: new AbortController().signal },
    );
    assert.equal(result.recognized, true);
    assert.equal(result.transcript, '确认参加');
    // 回复采到语音且至少保留 200 ms 音频；结果只暴露文字与统计，不泄漏内部 replyPcm8k。
    assert.equal(result.speechDetected, true);
    assert.ok(result.replyAudioMs >= 200);
    assert.equal('replyPcm8k' in result, false);
    assert.ok(server.stats.replyPacketsSent >= 10);
    assert.equal(server.stats.byes, 1);
    assert.deepEqual(server.stats.errors, []);
    // 假 STT 必须收到 transcribe 调用，且收到的 WAV 头声明 16 kHz、单声道、16 bit，负载非空。
    const transcribe = stt.calls.find((call) => call.kind === 'transcribe');
    assert.ok(transcribe, 'speech recognition must be invoked');
    const wav = transcribe.spec.audio;
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.readUInt16LE(22), 1);
    assert.equal(wav.readUInt16LE(34), 16);
    assert.ok(wav.length > 44);
    // 工具文本渲染应包含识别出的回复，便于主流程直接展示给用户。
    assert.match(
      registered[0].output.render([], result)[0].text,
      /对方回复：确认参加/,
    );
  } finally {
    // 释放插件 effect 清理器（dispose SipNotifier/停栈/定时器）并关闭 TLS mock 服务器。
    for (const cleanup of cleanups) {
      await cleanup();
    }
    await server.close();
  }
});

// 同一通 SIP 对话两轮：SipNotifier.converse 在一次 INVITE 建立的对话内完成两轮「播放 → 收音」；
// mock 依序注入两段 0.4 s 回复，onReply 首轮后返回第二段 0.15 s 语音、次轮返回 null 结束。
// 断言两轮都检测到语音、两段播报合计 300 ms、共享一次认证 INVITE、只 BYE 一次且共发 40 个回复包。
test('SipNotifier.converse runs two play/capture rounds inside one SIP dialog', async () => {
  // mock 为两轮各准备一条 0.4 s 回复流；answerDelayMs=10 缩短握手，replyDelayMs=120 控制注入间隔。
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
    // 两轮各播 0.15 s（8 kHz），开启 maxRounds=2；密码直填、listen/silence 超时缩短以加快离线执行。
    const result = await notifier.converse(
      { alias: '测试员', number: '1001' },
      opening,
      new AbortController().signal,
      {
        maxRounds: 2,
        // 首轮收到回复后返回第二段可播放语音，模拟第一轮不明确而追问一次；第二轮返回 null 结束。
        onReply: async (round) => {
          rounds.push(round);
          if (round.index === 1) {
            return { nextSource: { rawPcm: retry, sampleRate: 8000 } };
          }
          return null;
        },
      },
    );
    // onReply 应被调用两次，两轮 round 都检测到语音且回复音频至少 300 ms（实际 0.4 s）。
    assert.equal(rounds.length, 2);
    assert.equal(rounds[0].speechDetected, true);
    assert.equal(rounds[1].speechDetected, true);
    assert.ok(rounds[0].replyAudioMs >= 300);
    assert.ok(rounds[1].replyAudioMs >= 300);
    // 两轮播报 0.15 s + 0.15 s 合计 300 ms，最终结果汇总两轮。
    assert.equal(result.rounds.length, 2);
    assert.equal(result.audioMs, 300);
    assert.equal(result.speechDetected, true);
    // 两轮复用同一通已认证的 INVITE 对话：invites=2 是首个 407 挑战 + 一次认证重发，不是重拨第二通；
    // 只有一次 BYE，replyPacketsSent=40 来自两轮各 20 个 20 ms 回复包。
    assert.equal(server.stats.invites, 2, 'two rounds must use one authenticated INVITE, not a redial');
    assert.equal(server.stats.byes, 1);
    assert.equal(server.stats.replyPacketsSent, 40);
    assert.deepEqual(server.stats.errors, []);
  } finally {
    // dispose 会停止 SIP 栈并清理注册定时器；随后关闭 mock 服务器释放本地端口。
    await notifier.dispose();
    await server.close();
  }
});

// Opus/G.722 端到端共用辅助：按指定应答编码启动 mock 服务器并注入 0.4 s 回复，走完整 sip_notify
// （假 TTS 播报 → SIP 协商与 RTP 双向媒体 → 假 STT 识别），最后断言返回字段、SDP 报价顺序、
// 对端解码结果与错误列表。调用方负责在入口测试中处理 G.722 的 ffmpeg 可用性跳过。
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
    // G.722 的回复只能先收原始负载、等收听窗口结束后整段解码，无法边收边做静音截断，因此把听窗缩到 1500 ms；
    // Opus 可实时解码并在尾部静音后提前结束，保留 3000 ms 上限即可。
    listenTimeoutMs: codecId === 'g722' ? 1500 : 3000,
    silenceTimeoutMs: 300,
    rtpPortMin: rtpBase,
    rtpPortMax: rtpBase + 20,
    // 用 24 kHz、0.2 s 的假 TTS 输出覆盖需要重采样的高采样率路径，并验证两种编码都支持双向媒体。
  }, makeFakeTts(24000, 0.2), stt);
  try {
    // 经 sip_notify 执行完整链路：播报 0.2 s → 采集 mock 的 0.4 s 回复 → 假 STT 返回「确认参加」。
    const result = await registered[0].execute(
      { message: '请确认是否参加。', recipient: '测试员' },
      { signal: new AbortController().signal },
    );
    assert.equal(result.recognized, true);
    assert.equal(result.transcript, '确认参加');
    // 协商出的显示名与 id 必须匹配 mock 指定编码；回复已识别且不向工具调用方暴露原始 replyPcm8k。
    assert.equal(result.audioCodec, codecId === 'opus' ? 'Opus' : 'G.722');
    assert.equal(result.audioCodecId, codecId);
    assert.equal(result.speechDetected, true);
    assert.ok(result.replyAudioMs >= 200);
    assert.equal('replyPcm8k' in result, false);
    assert.equal(server.stats.answerCodec, codecId);
    assert.ok(server.stats.replyPacketsSent >= 10);
    assert.equal(server.stats.byes, 1);
    assert.deepEqual(server.stats.errors, []);
    // 不管最终应答哪种编码，出价都必须 Opus 第一、PCMU 最后兜底；G.722 仅在 ffmpeg 可用时出现在报价中。
    const offer = server.stats.lastOfferMedia.fmt.map(Number);
    assert.equal(offer[0], 111, 'Opus must be offered first');
    assert.equal(offer.at(-2), 0, 'PCMU must remain the last media fallback');
    if (codecId === 'g722') {
      assert.ok(offer.includes(9), 'G.722 should be offered when ffmpeg can encode it');
    }
    // 先关闭一次 mock 触发收尾解码（close 幂等，finally 再次调用安全），再检查解码出的 PCM 非空且采样率匹配：
    // Opus 解出 24 kHz，G.722 解出 16 kHz，证明出向媒体确实按协商编码被对方正确解码。
    await server.close();
    assert.ok(server.stats.receivedPcm?.length > 0, 'the mock should have decoded the sent audio');
    assert.equal(server.stats.receivedPcmRate, codecId === 'opus' ? 24000 : 16000);
    assert.ok(server.stats.rtpBytes > 0);
  } finally {
    // 执行工具 effect 清理器（dispose SipNotifier/停栈/定时器）并再次关闭幂等的 mock 服务器。
    for (const cleanup of cleanups) {
      await cleanup();
    }
    await server.close();
  }
}

// Opus 端到端：mock 选择 Opus 应答，24 kHz 播报与回复编解码双向往返成功；
// 纯 JS 的 opusscript 让这条路径不依赖 ffmpeg，始终应离线通过。
test('Opus 24 kHz is negotiated and both directions decode end-to-end', async () => {
  await runCodecToolCall('opus');
});

// G.722 端到端：依赖系统 ffmpeg 的 g722 编码器（可用 DSH_SIP_NOTIFY_FFMPEG 指定路径）；
// 不可用时记为 SKIP 而非失败，可用时验证 16 kHz 双向编解码与 SDP 报价中的 PT 9。
test('G.722 16 kHz is negotiated and both directions decode end-to-end', async (t) => {
  // isG722Available 的探测结果在进程内缓存；缺少 ffmpeg 或编码器时跳过本用例并返回，SDP 报价同步省略 G.722。
  if (!(await isG722Available())) {
    t.skip('ffmpeg with the G.722 encoder is not available');
    return;
  }
  await runCodecToolCall('g722');
});

// SDES-SRTP 出向加密回归：固定主密钥/盐、远端 SDP crypto 行与确定性 RTP 头+160 字节负载，
// 安装 srtpProtector 后断言整包密文与认证标签的十六进制值，锁定 RFC 3711 会话盐派生 IV 的布局，
// 防止密钥材料解析、盐使用方式或包格式改动后仍能「加密」但互通性悄悄破坏。
test('outbound SDES-SRTP uses the RFC 3711 session-salt IV layout', () => {
  const masterKey = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const masterSalt = Buffer.from('a1a2a3a4a5a6a7a8a9aaabacadae', 'hex');
  const remoteKey = Buffer.alloc(30, 0x5a).toString('base64');
  // 构造最小 dialog：本地 SRTP 密钥材料、RTP/SAVP 应答与内联远端密钥，rtpSession 只需承载 srtpProtector 钩子。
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
  // enableSrtp 校验套件与密钥长度，并在 rtpSession 上安装出向加密（以及可选的入向解密包装）。
  enableSrtp(dialog);
  // 固定 12 字节 RTP 头（V=2、PT=0、序列号 0x03e8、时间戳 0x0001e240、SSRC 0x11223344）与 160 字节递增负载，
  // 使密文和 10 字节 HMAC-SHA1-80 认证标签完全可复现。
  const header = Buffer.from([
    0x80, 0x00, 0x03, 0xe8,
    0x00, 0x01, 0xe2, 0x40,
    0x11, 0x22, 0x33, 0x44,
  ]);
  const payload = Buffer.from(Array.from({ length: 160 }, (_, index) => index & 0xff));
  const protectedPacket = dialog.rtpSession.srtpProtector(Buffer.concat([header, payload]));
  // 整包逐字节固定，任何 IV/盐布局、头部保留或认证标签计算变化都会在此暴露。
  assert.equal(
    protectedPacket.toString('hex'),
    '800003e80001e24011223344d30c452696d212a89f6ba470b275f11b2fc0125714e449a566566169eeb26005cd62dda29a1c76c5c2172dec5037620d97b751c42176cc9716e63686e9c163ad9a9c862ac4fa8395fc6591da392d49a588a821e2736fe61fbd3cadccf1834e1f60453db22577a51fe814b1d1eae8d5d3a2100941d128bc13f963d4c88b4cf99f82e8a5f58f39d42ed19352505b95893d165d0e9d6db4e9d5af8417e5a32c495b6312fd256b9ae9e3392e',
  );
});

// TLS SNI 保持：SIP 栈先把 server 解析成 IP 后，readTlsClientOptions 仍须用配置的 SIP 主机名作为
// servername 做 SNI 与证书主机名校验；显式 tlsServerName 优先，纯 IP 且无显式名时不发送 SNI。
test('TLS keeps the configured hostname as SNI after the SIP stack resolves it to an IP', async () => {
  const certPath = path.join(TEST_DIR, 'fixtures', 'tls', 'server.crt');
  // 主机名配置默认保留为 servername，并开启证书校验、加载指定的测试 CA 文件。
  const hostnameOptions = await readTlsClientOptions(normalizeConfig({
    server: 'sip.example.test',
    transport: 'tls',
    tlsCaFile: certPath,
    username: 'notify',
  }));
  assert.equal(hostnameOptions.servername, 'sip.example.test');
  assert.equal(hostnameOptions.rejectUnauthorized, true);
  assert.ok(hostnameOptions.ca);

  // 显式 tlsServerName 覆盖默认值（即使 server 是 IP 也能用主机名校验）。
  const explicitOptions = await readTlsClientOptions(normalizeConfig({
    server: '192.168.3.20',
    transport: 'tls',
    tlsServerName: 'sip.example.test',
    username: 'notify',
  }));
  assert.equal(explicitOptions.servername, 'sip.example.test');

  // server 为 IP 且未配置 tlsServerName 时不设置 servername，避免把 IP 当成 SNI 主机名。
  const ipOptions = await readTlsClientOptions(normalizeConfig({
    server: '192.168.3.20',
    transport: 'tls',
    username: 'notify',
  }));
  assert.equal(ipOptions.servername, undefined);
});

// TLS 连接失败：对已释放的本地端口发起 TLS+SRTP 呼叫（register=false）应被归一化为可读的
// SIP 呼叫失败错误，不产生未处理 rejection 或让宿主进程崩溃，且失败后 busy 复位、资源可清理。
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
    // 端口已关闭，建连会得到 ECONNREFUSED；只匹配归一化后的中文 SIP 失败文本，不依赖底层错误措辞。
    await assert.rejects(
      () => notifier.notify({ alias: '测试员', number: '1001' }, pcm),
      /SIP 呼叫失败|SIP 电话/,
    );
    // 建连失败路径必须释放并发闸门；finally 中 dispose 还会停止栈并清除注册定时器。
    assert.equal(notifier.busy, false);
  } finally {
    // 即使呼叫从未建立，也要 dispose 以清理内部状态，防止定时器或套接字残留。
    await notifier.dispose();
  }
});

// 软电话相关配置默认开启来电接听与 SIP 短信，并拒绝越界字数/超时。
test('SIP phone config defaults enable inbound calls and SIP messaging', () => {
  const cfg = normalizeConfig({
    server: '127.0.0.1',
    username: 'notify',
    password: 'test-password',
    recipients: { 测试员: '1001' },
  });
  assert.equal(cfg.inboundEnabled, true);
  assert.equal(cfg.inboundGreeting, '您好，这里是 DeepSeek 语音助理，请讲。');
  assert.equal(cfg.smsEnabled, true);
  assert.equal(cfg.smsMaxChars, 1000);
  assert.equal(cfg.smsTimeoutMs, 10000);
  assert.throws(
    () => normalizeConfig({
      server: '127.0.0.1',
      username: 'notify',
      password: 'test-password',
      recipients: { 测试员: '1001' },
      inboundGreeting: '字'.repeat(301),
    }),
    ConfigError,
  );
  assert.throws(
    () => normalizeConfig({
      server: '127.0.0.1',
      username: 'notify',
      password: 'test-password',
      recipients: { 测试员: '1001' },
      smsMaxChars: 0,
    }),
    ConfigError,
  );
  assert.throws(
    () => normalizeConfig({
      server: '127.0.0.1',
      username: 'notify',
      password: 'test-password',
      recipients: { 测试员: '1001' },
      smsTimeoutMs: 500,
    }),
    ConfigError,
  );
});

// 呼叫日志读取按 event 过滤：短信记录不会混入通话记录，反之亦然。
test('call logger separates call records from SMS records', async () => {
  const dir = await fs.mkdtemp(path.join(TEST_DIR, '.tmp-sms-log-'));
  const file = path.join(dir, 'calls.jsonl');
  const logger = new CallLogger({
    getConfig: () => ({ callLogEnabled: true, callLogFile: file }),
    log: () => {},
  });
  try {
    await logger.record({
      event: 'call', kind: 'notify', outcome: 'completed', ok: true,
      recipient: '测试员', startedAt: '2026-12-23T00:00:00.000Z',
      endedAt: '2026-12-23T00:00:01.000Z', durationMs: 1000,
    });
    await logger.record({
      event: 'sms', id: 'm1', direction: 'in', peer: '1001',
      text: '你好', timestamp: '2026-12-23T00:00:02.000Z', status: 'received',
    });
    const calls = await logger.readRecent();
    assert.equal(calls.records.length, 1);
    assert.equal(calls.records[0].kind, 'notify');
    const messages = await logger.readMessages();
    assert.equal(messages.records.length, 1);
    assert.equal(messages.records[0].id, 'm1');
    assert.equal(messages.records[0].text, '你好');
  } finally {
    await logger.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 出站 SIP MESSAGE：通过现有 SIP 栈发送正文到模拟对端，并生成一条 out 短信记录。
test('SIP MESSAGE sends an outbound SMS through the configured server', async () => {
  const server = await startMockSipServer();
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: server.sipPort,
      localPort: 56000 + Math.floor(Math.random() * 500),
      username: 'notify',
      password: 'test-password',
      register: false,
      recipients: { 测试员: '1001' },
      hangupWaitMs: 200,
      smsTimeoutMs: 3000,
    }),
    log: () => {},
  });
  try {
    const message = await notifier.sendSms({
      target: { number: '1001', alias: '测试员' },
      text: '短信测试',
    });
    assert.equal(message.event, 'sms');
    assert.equal(message.direction, 'out');
    assert.equal(message.peer, '1001');
    assert.equal(message.status, 'sent');
    for (let index = 0; index < 50 && server.stats.messages.length === 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(server.stats.messages.length, 1);
    assert.equal(server.stats.messages[0].content, '短信测试');
  } finally {
    await notifier.dispose();
    await server.close();
  }
});

// 入站主叫号码优先级：网关把 SIP 账号放在 From、公网号码放在 PAI；PAI 缺失时再依次回退。
test('resolveInboundPeer prefers PAI, then Remote-Party-ID, then From', () => {
  assert.equal(resolveInboundPeer({
    headers: {
      from: { uri: 'sip:602@sip.example' },
      'p-asserted-identity': '<sip:13800138000@sip.example>',
      'remote-party-id': '"外网手机" <sip:13900139000@sip.example>',
    },
  }), '13800138000');
  assert.equal(resolveInboundPeer({
    headers: {
      from: { uri: 'sip:602@sip.example' },
      'remote-party-id': '"外网手机" <sip:13900139000@sip.example>',
    },
  }), '13900139000');
  assert.equal(resolveInboundPeer({
    headers: { from: { uri: 'sip:602@sip.example' } },
  }), '602');
  assert.equal(resolveInboundPeer({
    headers: { 'p-asserted-identity': '<tel:+8613800138000>' },
  }), '+8613800138000');
  assert.equal(resolveInboundPeer({
    headers: { 'p-asserted-identity': ['<sip:13800138000@sip.example>', '<sip:13900139000@sip.example>'] },
  }), '13800138000');
  assert.equal(resolveInboundPeer({
    headers: { 'p-asserted-identity': '<sip:>', from: { uri: 'sip:602@sip.example' } },
  }), '602');
  assert.equal(resolveInboundPeer({ headers: {} }), '');
});

// 入站 SIP MESSAGE：本地栈监听 UDP 端口，收到 MESSAGE 后回 200 OK 并发出 sms 事件。
test('SIP MESSAGE receives an inbound SMS and acknowledges it', async () => {
  const localPort = 57000 + Math.floor(Math.random() * 500);
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: 5099,
      localPort,
      username: 'notify',
      password: 'test-password',
      register: false,
      recipients: { 测试员: '1001' },
      smsEnabled: true,
    }),
    log: () => {},
  });
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  try {
    await notifier._ensureReady();
    const received = new Promise((resolve) => notifier.once('sms', resolve));
    const responsePromise = new Promise((resolve) => socket.once('message', (data) => resolve(data.toString())));
    const body = '来自对端的短信';
    const raw = [
      `MESSAGE sip:notify@127.0.0.1:${localPort} SIP/2.0`,
      `Via: SIP/2.0/UDP 127.0.0.1:${socket.address().port};branch=z9hG4bK${crypto.randomBytes(4).toString('hex')}`,
      'From: <sip:1001@127.0.0.1>;tag=inbound-sms',
      'To: <sip:notify@127.0.0.1>',
      `Call-ID: sms-${crypto.randomUUID()}@127.0.0.1`,
      'CSeq: 1 MESSAGE',
      'Max-Forwards: 70',
      'Content-Type: text/plain; charset=utf-8',
      `Content-Length: ${Buffer.byteLength(body)}`,
      '',
      body,
    ].join('\r\n');
    socket.send(raw, localPort, '127.0.0.1');
    const [message, response] = await Promise.all([received, responsePromise]);
    assert.equal(message.direction, 'in');
    assert.equal(message.peer, '1001');
    assert.equal(message.text, body);
    assert.match(response, /^SIP\/2\.0 200/);
  } finally {
    socket.close();
    await notifier.dispose();
  }
});

// SIP MESSAGE 同样优先使用 PAI：短信会话与自动回复按公网号码而不是网关 SIP 账号归档。
test('SIP MESSAGE uses P-Asserted-Identity as the peer when present', async () => {
  const localPort = 57500 + Math.floor(Math.random() * 500);
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: 5099,
      localPort,
      username: 'notify',
      password: 'test-password',
      register: false,
      recipients: { 测试员: '1001' },
      smsEnabled: true,
    }),
    log: () => {},
  });
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  try {
    await notifier._ensureReady();
    const received = new Promise((resolve) => notifier.once('sms', resolve));
    const responsePromise = new Promise((resolve) => socket.once('message', (data) => resolve(data.toString())));
    const body = '来自公网号码的短信';
    const raw = [
      `MESSAGE sip:notify@127.0.0.1:${localPort} SIP/2.0`,
      `Via: SIP/2.0/UDP 127.0.0.1:${socket.address().port};branch=z9hG4bK${crypto.randomBytes(4).toString('hex')}`,
      'From: <sip:1001@127.0.0.1>;tag=inbound-sms-pai',
      'P-Asserted-Identity: <sip:13800138000@127.0.0.1>',
      'To: <sip:notify@127.0.0.1>',
      `Call-ID: sms-${crypto.randomUUID()}@127.0.0.1`,
      'CSeq: 1 MESSAGE',
      'Max-Forwards: 70',
      'Content-Type: text/plain; charset=utf-8',
      `Content-Length: ${Buffer.byteLength(body)}`,
      '',
      body,
    ].join('\r\n');
    socket.send(raw, localPort, '127.0.0.1');
    const [message, response] = await Promise.all([received, responsePromise]);
    assert.equal(message.direction, 'in');
    assert.equal(message.peer, '13800138000');
    assert.equal(message.text, body);
    assert.match(response, /^SIP\/2\.0 200/);
  } finally {
    socket.close();
    await notifier.dispose();
  }
});

// 发送一条原始 SIP MESSAGE 并等待响应文本，供网关短信与回执用例复用。
async function sendRawSipMessage(socket, localPort, {
  from,
  to = 'notify',
  headers = {},
  contentType = 'text/plain; charset=utf-8',
  body = '',
}) {
  const responsePromise = new Promise((resolve) => socket.once('message', (data) => resolve(data.toString())));
  const raw = [
    `MESSAGE sip:${to}@127.0.0.1:${localPort} SIP/2.0`,
    `Via: SIP/2.0/UDP 127.0.0.1:${socket.address().port};branch=z9hG4bK${crypto.randomBytes(4).toString('hex')}`,
    `From: <${from}>;tag=${crypto.randomBytes(4).toString('hex')}`,
    'To: <sip:notify@127.0.0.1>',
    `Call-ID: sms-${crypto.randomUUID()}@127.0.0.1`,
    'CSeq: 1 MESSAGE',
    'Max-Forwards: 70',
    `Content-Type: ${contentType}`,
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    `Content-Length: ${Buffer.byteLength(body)}`,
    '',
    body,
  ].join('\r\n');
  socket.send(raw, localPort, '127.0.0.1');
  return await responsePromise;
}

// messageTransaction：自定义 To 用户（网关分机）与 X-VSA-* 头；Request-URI 仍为服务器地址，
// 核心头不允许被自定义头覆盖。
test('messageTransaction supports a custom To user and merges custom headers safely', async () => {
  const requests = [];
  const instance = {
    send(request, onResponse) {
      requests.push(request);
      onResponse({ status: 200, reason: 'OK' });
    },
  };
  const cfg = normalizeConfig({
    server: '127.0.0.1',
    port: 5060,
    username: 'notify',
    password: TEST_PASSWORD,
    smsTimeoutMs: 1000,
  });
  await messageTransaction({
    instance,
    cfg,
    localAddress: '127.0.0.1',
    password: TEST_PASSWORD,
    number: '13800138000',
    toUser: '1602',
    text: '网关短信',
    headers: {
      'x-vsa-dial': '13800138000',
      'x-vsa-sms-id': 'sms-id-1',
      'call-id': 'forged-call-id',
      to: 'sip:forged@host',
      'content-type': 'application/json',
    },
  });
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.method, 'MESSAGE');
  assert.equal(request.uri, 'sip:127.0.0.1:5060;transport=udp');
  assert.equal(request.headers.to.uri, 'sip:1602@127.0.0.1');
  assert.equal(request.headers['x-vsa-dial'], '13800138000');
  assert.equal(request.headers['x-vsa-sms-id'], 'sms-id-1');
  // 自定义头不能覆盖核心事务头。
  assert.notEqual(request.headers['call-id'], 'forged-call-id');
  assert.equal(request.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(Buffer.from(request.content, 'binary').toString('utf8'), '网关短信');
});

// sendSms 不自己判断路由：To 始终是目标号码/分机，携带 X-VSA-SMS-Id 供网关回执关联，
// 由 SIP 服务器决定直投分机还是中继到手机网关；PBX 2xx 后记 status sent。
test('sendSms addresses the target directly and lets the SIP server route', async () => {
  const server = await startMockSipServer();
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: server.sipPort,
      localPort: 59100 + Math.floor(Math.random() * 300),
      username: 'notify',
      password: TEST_PASSWORD,
      register: false,
      recipients: { 测试员: '1001', 外部: '13800138000', 网关: '1602' },
      smsTimeoutMs: 3000,
      smsGatewayUser: '1602',
    }),
    log: () => {},
  });
  try {
    const external = await notifier.sendSms({
      target: { number: '13800138000', alias: '外部' },
      text: '网关短信',
    });
    assert.equal(external.status, 'sent');
    assert.equal(external.route, undefined);
    assert.equal(external.peer, '13800138000');
    for (let index = 0; index < 50 && server.stats.messages.length === 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(server.stats.messages.length, 1);
    const sent = server.stats.messages[0];
    assert.equal(sent.content, '网关短信');
    assert.equal(sent.headers.to.uri, 'sip:13800138000@127.0.0.1');
    assert.equal(sent.headers['x-vsa-dial'], undefined);
    assert.equal(sent.headers['x-vsa-sms-id'], external.id);
    assert.equal(sent.headers['content-type'], 'text/plain; charset=utf-8');

    const direct = await notifier.sendSms({
      target: { number: '1001', alias: '测试员' },
      text: '内部短信',
    });
    assert.equal(direct.status, 'sent');
    assert.equal(direct.route, undefined);
    const toGateway = await notifier.sendSms({
      target: { number: '1602', alias: '网关' },
      text: '发给网关',
    });
    assert.equal(toGateway.status, 'sent');
    assert.equal(toGateway.route, undefined);
    for (let index = 0; index < 50 && server.stats.messages.length < 3; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(server.stats.messages.length, 3);
    assert.equal(server.stats.messages[1].headers.to.uri, 'sip:1001@127.0.0.1');
    assert.equal(server.stats.messages[1].headers['x-vsa-dial'], undefined);
    assert.equal(server.stats.messages[1].headers['x-vsa-sms-id'], direct.id);
    assert.equal(server.stats.messages[2].headers.to.uri, 'sip:1602@127.0.0.1');
    assert.equal(server.stats.messages[2].headers['x-vsa-dial'], undefined);
    assert.equal(server.stats.messages[2].headers['x-vsa-sms-id'], toGateway.id);
  } finally {
    await notifier.dispose();
    await server.close();
  }
});

// 经手机网关发送的正文按 UTF-8 字节限制 ≤ 3500；超限在起栈前直接拒绝。
test('sendSms rejects gateway payloads larger than 3500 UTF-8 bytes', async () => {
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      username: 'notify',
      password: TEST_PASSWORD,
      register: false,
      smsMaxChars: 2000,
      smsGatewayUser: '1602',
    }),
    log: () => {},
  });
  try {
    // 1167 个中文字符 = 3501 字节，刚好超过上限。
    await assert.rejects(
      () => notifier.sendSms({ target: { number: '13800138000' }, text: '字'.repeat(1167) }),
      /3500 字节/,
    );
    assert.equal(notifier.busy, false);
  } finally {
    await notifier.dispose();
  }
});

// 入站回执：仅信任来自 smsGatewayUser 的 X-VSA-SMS-Status / JSON 回执，发出 sms-status 与同 id
// 更新日志记录，不 emit sms、不触发 AI；伪造来源直接 403。
test('SIP MESSAGE recognizes trusted gateway delivery receipts without emitting sms', async () => {
  const localPort = 59500 + Math.floor(Math.random() * 200);
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: 5099,
      localPort,
      username: 'notify',
      password: TEST_PASSWORD,
      register: false,
      recipients: { 测试员: '1001' },
      smsEnabled: true,
      smsGatewayUser: '1602',
    }),
    log: () => {},
  });
  const recorded = [];
  notifier._recordSms = (message) => recorded.push(message);
  const smsEvents = [];
  notifier.on('sms', (message) => smsEvents.push(message));
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  try {
    await notifier._ensureReady();
    const statusEvent = new Promise((resolve) => notifier.once('sms-status', resolve));
    const body = JSON.stringify({ id: 'sms-1', status: 'delivered', parts: 1, reason: 'ok' });
    const response = await sendRawSipMessage(socket, localPort, {
      from: 'sip:1602@127.0.0.1',
      contentType: 'application/json',
      headers: {
        'X-VSA-SMS-Id': 'sms-1',
        'X-VSA-SMS-Status': 'delivered',
        'X-VSA-SMS-Reason': 'ok',
        'X-VSA-SMS-From': '13800138000',
      },
      body,
    });
    const status = await statusEvent;
    assert.match(response, /^SIP\/2\.0 200/);
    assert.equal(status.id, 'sms-1');
    assert.equal(status.status, 'delivered');
    assert.equal(status.reason, 'ok');
    assert.equal(status.peer, '13800138000');
    assert.ok(status.timestamp);
    assert.equal(smsEvents.length, 0);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].event, 'sms');
    assert.equal(recorded[0].id, 'sms-1');
    assert.equal(recorded[0].direction, 'out');
    assert.equal(recorded[0].peer, '13800138000');
    assert.equal(recorded[0].status, 'delivered');
    assert.equal(recorded[0].reason, 'ok');
    assert.equal(recorded[0].route, 'gateway');
    assert.equal(recorded[0].text, '');

    // 非网关分机伪造回执：拒绝且不更新状态、不显示为普通短信。
    const forged = await sendRawSipMessage(socket, localPort, {
      from: 'sip:1001@127.0.0.1',
      contentType: 'application/json',
      headers: { 'X-VSA-SMS-Id': 'sms-1', 'X-VSA-SMS-Status': 'failed' },
      body: JSON.stringify({ id: 'sms-1', status: 'failed' }),
    });
    assert.match(forged, /^SIP\/2\.0 403/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(smsEvents.length, 0);
    assert.equal(recorded.length, 1);
  } finally {
    socket.close();
    await notifier.dispose();
  }
});

// 端到端模拟：插件发出外网短信 → mock SIP 服务器收到 MESSAGE（由服务器负责中继到网关）→
// 网关回执 submitted/delivered → 插件状态更新；网关转发入站运营商短信 → 插件入库 → 回复仍发往原号码。
test('gateway SMS uplink and downlink loop is simulated end to end', async () => {
  const server = await startMockSipServer();
  const localPort = 59600 + Math.floor(Math.random() * 200);
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: server.sipPort,
      localPort,
      username: 'notify',
      password: TEST_PASSWORD,
      register: false,
      recipients: { 外部: '13800138000' },
      smsTimeoutMs: 3000,
      smsGatewayUser: '1602',
    }),
    log: () => {},
  });
  const recorded = [];
  notifier._recordSms = (message) => recorded.push(message);
  const smsEvents = [];
  notifier.on('sms', (message) => smsEvents.push(message));
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  try {
    // 1) 插件 → 目标号码：To 是原号码并携带 id，由 SIP 服务器决定是否中继到网关。
    const outbound = await notifier.sendSms({ target: { number: '13800138000' }, text: '插件下行' });
    assert.equal(outbound.status, 'sent');
    assert.equal(outbound.route, undefined);
    for (let index = 0; index < 50 && server.stats.messages.length === 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(server.stats.messages.length, 1);
    const sent = server.stats.messages[0];
    assert.equal(sent.headers.to.uri, 'sip:13800138000@127.0.0.1');
    assert.equal(sent.headers['x-vsa-dial'], undefined);
    assert.equal(sent.headers['x-vsa-sms-id'], outbound.id);
    assert.equal(sent.content, '插件下行');

    // 2) 模拟网关回执：submitted → delivered，插件发出 sms-status 并合并日志。
    for (const status of ['submitted', 'delivered']) {
      const statusEvent = new Promise((resolve) => notifier.once('sms-status', resolve));
      const response = await sendRawSipMessage(socket, localPort, {
        from: 'sip:1602@127.0.0.1',
        contentType: 'application/json',
        headers: {
          'X-VSA-SMS-Id': outbound.id,
          'X-VSA-SMS-Status': status,
          'X-VSA-SMS-From': '13800138000',
        },
        body: JSON.stringify({ id: outbound.id, status, parts: 1, reason: '' }),
      });
      assert.match(response, /^SIP\/2\.0 200/);
      const event = await statusEvent;
      assert.equal(event.id, outbound.id);
      assert.equal(event.status, status);
      assert.equal(event.peer, '13800138000');
    }
    // mergeSmsRecords 与 readMessages 一样按“最新在前”输入（日志尾部反向读取），这里反转录制顺序。
    const merged = mergeSmsRecords(recorded.filter((record) => record.id === outbound.id).reverse());
    assert.equal(merged.length, 1);
    assert.equal(merged[0].status, 'delivered');
    assert.equal(merged[0].text, '插件下行');
    assert.equal(merged[0].peer, '13800138000');
    assert.equal(smsEvents.filter((event) => event.direction === 'out').length, 1);

    // 3) 模拟网关转发入站运营商短信：插件按原始发件人入库。
    const inboundEvent = new Promise((resolve) => notifier.once('sms', resolve));
    const inboundResponse = await sendRawSipMessage(socket, localPort, {
      from: 'sip:1602@127.0.0.1',
      headers: { 'X-VSA-SMS-From': '13900139000', 'X-VSA-SIMSLOT': '0' },
      body: '运营商上行短信',
    });
    assert.match(inboundResponse, /^SIP\/2\.0 200/);
    const inbound = await inboundEvent;
    assert.equal(inbound.direction, 'in');
    assert.equal(inbound.peer, '13900139000');
    assert.equal(inbound.text, '运营商上行短信');

    // 4) 插件回复该入站短信：仍发往原号码（To=13900139000），由 SIP 服务器路由。
    const reply = await notifier.sendSms({ target: { number: '13900139000' }, text: '插件回复' });
    assert.equal(reply.status, 'sent');
    assert.equal(reply.route, undefined);
    for (let index = 0; index < 50 && server.stats.messages.length < 2; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(server.stats.messages.length, 2);
    assert.equal(server.stats.messages[1].headers.to.uri, 'sip:13900139000@127.0.0.1');
    assert.equal(server.stats.messages[1].headers['x-vsa-dial'], undefined);
    assert.equal(server.stats.messages[1].headers['x-vsa-sms-id'], reply.id);
    assert.equal(server.stats.messages[1].content, '插件回复');
  } finally {
    socket.close();
    await notifier.dispose();
    await server.close();
  }
});

// 未配置 smsGatewayUser 时：插件从手机网关转发的首条运营商短信（带 X-VSA-SMS-From）
// 自动识别网关分机；普通分机不带该头的短信不会触发学习；出站短信仍发往目标号码由服务器路由。
test('unconfigured gateway extension is learned from the first forwarded carrier SMS', async () => {
  const server = await startMockSipServer();
  const localPort = 59800 + Math.floor(Math.random() * 150);
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: server.sipPort,
      localPort,
      username: 'notify',
      password: TEST_PASSWORD,
      register: false,
      recipients: { 外部: '13800138000' },
      smsTimeoutMs: 3000,
    }),
    log: () => {},
  });
  const learned = [];
  notifier.on('sms-gateway-learned', (user) => learned.push(user));
  const smsEvents = [];
  notifier.on('sms', (message) => smsEvents.push(message));
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  try {
    await notifier._ensureReady();
    // 普通分机（无 X-VSA-SMS-From）不触发自动识别。
    const plain = await sendRawSipMessage(socket, localPort, {
      from: 'sip:1999@127.0.0.1',
      body: '普通短信',
    });
    assert.match(plain, /^SIP\/2\.0 200/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(learned, []);

    // 手机网关转发运营商短信：带 X-VSA-SMS-From，自动学习 1602 且 peer 为原始发件人。
    const forwarded = await sendRawSipMessage(socket, localPort, {
      from: 'sip:1602@127.0.0.1',
      headers: { 'X-VSA-SMS-From': '13900139000', 'X-VSA-SIMSLOT': '0' },
      body: '自动识别测试',
    });
    assert.match(forwarded, /^SIP\/2\.0 200/);
    for (let index = 0; index < 50 && smsEvents.length < 2; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(learned, ['1602']);
    const inbound = smsEvents.find((event) => event.direction === 'in' && event.text === '自动识别测试');
    assert.ok(inbound);
    assert.equal(inbound.peer, '13900139000');

    // 学习后外网短信仍发往目标号码，由 SIP 服务器决定中继路由。
    const outbound = await notifier.sendSms({ target: { number: '13800138000' }, text: '学习后发送' });
    assert.equal(outbound.status, 'sent');
    assert.equal(outbound.route, undefined);
    for (let index = 0; index < 50 && server.stats.messages.length === 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(server.stats.messages.length, 1);
    assert.equal(server.stats.messages[0].headers.to.uri, 'sip:13800138000@127.0.0.1');
    assert.equal(server.stats.messages[0].headers['x-vsa-dial'], undefined);
    assert.equal(server.stats.messages[0].headers['x-vsa-sms-id'], outbound.id);
  } finally {
    socket.close();
    await notifier.dispose();
    await server.close();
  }
});

// 未配置网关分机时，手机网关回执同样能触发自动识别（用于“先发后收”的场景）。
test('unconfigured gateway extension is learned from a trusted receipt', async () => {
  const localPort = 59950 + Math.floor(Math.random() * 40);
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: 5099,
      localPort,
      username: 'notify',
      password: TEST_PASSWORD,
      register: false,
    }),
    log: () => {},
  });
  const learned = [];
  notifier.on('sms-gateway-learned', (user) => learned.push(user));
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  try {
    await notifier._ensureReady();
    const statusEvent = new Promise((resolve) => notifier.once('sms-status', resolve));
    const response = await sendRawSipMessage(socket, localPort, {
      from: 'sip:1602@127.0.0.1',
      contentType: 'application/json',
      headers: {
        'X-VSA-SMS-Id': 'sms-r1',
        'X-VSA-SMS-Status': 'delivered',
        'X-VSA-SMS-From': '13800138000',
      },
      body: JSON.stringify({ id: 'sms-r1', status: 'delivered', parts: 1, reason: '' }),
    });
    assert.match(response, /^SIP\/2\.0 200/);
    const status = await statusEvent;
    assert.equal(status.id, 'sms-r1');
    assert.equal(status.status, 'delivered');
    assert.deepEqual(learned, ['1602']);
  } finally {
    socket.close();
    await notifier.dispose();
  }
});

// 普通入站：可信网关的 X-VSA-SMS-From 作为原始发件人；不可信来源忽略该头并回退现有解析。
test('SIP MESSAGE trusts X-VSA-SMS-From only from the configured gateway', async () => {
  const localPort = 59700 + Math.floor(Math.random() * 200);
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: 5099,
      localPort,
      username: 'notify',
      password: TEST_PASSWORD,
      register: false,
      recipients: { 测试员: '1001' },
      smsEnabled: true,
      smsGatewayUser: '1602',
    }),
    log: () => {},
  });
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  try {
    await notifier._ensureReady();
    const received = new Promise((resolve) => notifier.once('sms', resolve));
    const response = await sendRawSipMessage(socket, localPort, {
      from: 'sip:1602@127.0.0.1',
      headers: { 'X-VSA-SMS-From': '13800138000', 'X-VSA-SIMSLOT': '1' },
      body: '手机转发的短信',
    });
    const message = await received;
    assert.match(response, /^SIP\/2\.0 200/);
    assert.equal(message.direction, 'in');
    assert.equal(message.peer, '13800138000');
    assert.equal(message.text, '手机转发的短信');

    const untrusted = new Promise((resolve) => notifier.once('sms', resolve));
    const untrustedResponse = await sendRawSipMessage(socket, localPort, {
      from: 'sip:1001@127.0.0.1',
      headers: { 'X-VSA-SMS-From': '13900139000' },
      body: '冒充转发',
    });
    const fallback = await untrusted;
    assert.match(untrustedResponse, /^SIP\/2\.0 200/);
    assert.equal(fallback.peer, '1001');
    assert.equal(fallback.text, '冒充转发');
  } finally {
    socket.close();
    await notifier.dispose();
  }
});

// mergeSmsRecords：最新状态/原因优先，旧记录补全正文/对端/原始时间，结果按原时间倒序。
test('mergeSmsRecords keeps newest status and fills missing fields from older records', () => {
  const merged = mergeSmsRecords([
    {
      event: 'sms', id: 'm1', direction: 'out', peer: '', text: '',
      timestamp: '2026-12-23T00:00:09.000Z', status: 'failed', reason: '手机无信号', route: 'gateway',
    },
    {
      event: 'sms', id: 'm1', direction: 'out', peer: '13800138000', text: '',
      timestamp: '2026-12-23T00:00:05.000Z', status: 'delivered', reason: '', route: 'gateway',
    },
    {
      event: 'sms', id: 'm1', direction: 'out', peer: '13800138000', text: '网关短信',
      timestamp: '2026-12-23T00:00:00.000Z', status: 'accepted', route: 'gateway',
    },
    {
      event: 'sms', id: 'm2', direction: 'in', peer: '1001', text: '另一条',
      timestamp: '2026-12-23T00:00:02.000Z', status: 'received',
    },
  ]);
  assert.deepEqual(merged.map((record) => record.id), ['m2', 'm1']);
  const record = merged.find((item) => item.id === 'm1');
  assert.equal(record.status, 'failed');
  assert.equal(record.reason, '手机无信号');
  assert.equal(record.text, '网关短信');
  assert.equal(record.peer, '13800138000');
  assert.equal(record.timestamp, '2026-12-23T00:00:00.000Z');
  assert.equal(record.route, 'gateway');
});

// readMessages 读取日志时合并同 id 的发送记录与回执更新记录。
test('readMessages merges status updates into the original SMS record', async () => {
  const dir = await fs.mkdtemp(path.join(TEST_DIR, '.tmp-sms-merge-'));
  const file = path.join(dir, 'calls.jsonl');
  const logger = new CallLogger({
    getConfig: () => ({ callLogEnabled: true, callLogFile: file }),
    log: () => {},
  });
  try {
    await logger.record({
      event: 'sms', id: 'm1', direction: 'out', peer: '13800138000',
      text: '网关短信', timestamp: '2026-12-23T00:00:00.000Z', status: 'accepted', route: 'gateway',
    });
    await logger.record({
      event: 'sms', id: 'm1', direction: 'out', peer: '',
      text: '', timestamp: '2026-12-23T00:00:05.000Z', status: 'failed', reason: '手机无信号', route: 'gateway',
    });
    await logger.record({
      event: 'sms', id: 'm2', direction: 'in', peer: '1001',
      text: '另一条', timestamp: '2026-12-23T00:00:02.000Z', status: 'received',
    });
    const result = await logger.readMessages();
    assert.equal(result.records.length, 2);
    assert.deepEqual(result.records.map((record) => record.id), ['m2', 'm1']);
    const merged = result.records.find((record) => record.id === 'm1');
    assert.equal(merged.status, 'failed');
    assert.equal(merged.reason, '手机无信号');
    assert.equal(merged.text, '网关短信');
    assert.equal(merged.peer, '13800138000');
    assert.equal(merged.timestamp, '2026-12-23T00:00:00.000Z');
    assert.equal(merged.route, 'gateway');
  } finally {
    await logger.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 入站 INVITE：本地栈发 180 Ringing 并暴露 ringing 快照；接听后发 200 OK 并进入 active。
test('SIP INVITE rings the UI and answers with PCMU media', async () => {
  const localPort = 58000 + Math.floor(Math.random() * 500);
  const rtpBase = 47000 + Math.floor(Math.random() * 100) * 2;
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: 5099,
      localPort,
      username: 'notify',
      password: 'test-password',
      register: false,
      recipients: { 测试员: '1001' },
      ringTimeoutMs: 5000,
      hangupWaitMs: 500,
      rtpPortMin: rtpBase,
      rtpPortMax: rtpBase + 20,
    }),
    log: () => {},
  });
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  const responses = [];
  socket.on('message', (data) => {
    const text = data.toString();
    responses.push(text);
    if (text.startsWith('BYE ')) {
      try {
        const request = sip.parse(text);
        const response = sip.makeResponse(request, 200, 'OK');
        socket.send(sip.stringify(response), localPort, '127.0.0.1');
      } catch {
        // 测试对端尽力应答 BYE；解析失败时由插件超时兜底。
      }
    }
  });
  try {
    await notifier._ensureReady();
    const sdp = [
      'v=0',
      'o=- 1 1 IN IP4 127.0.0.1',
      's=test',
      'c=IN IP4 127.0.0.1',
      't=0 0',
      'm=audio 40000 RTP/AVP 0',
      'a=rtpmap:0 PCMU/8000',
      'a=sendrecv',
      '',
    ].join('\r\n');
    const raw = [
      `INVITE sip:notify@127.0.0.1:${localPort} SIP/2.0`,
      `Via: SIP/2.0/UDP 127.0.0.1:${socket.address().port};branch=z9hG4bK${crypto.randomBytes(4).toString('hex')}`,
      'From: <sip:1001@127.0.0.1>;tag=inbound-call',
      'P-Asserted-Identity: <sip:13800138000@127.0.0.1>',
      'To: <sip:notify@127.0.0.1>',
      `Call-ID: invite-${crypto.randomUUID()}@127.0.0.1`,
      'CSeq: 1 INVITE',
      `Contact: <sip:1001@127.0.0.1:${socket.address().port}>`,
      'Max-Forwards: 70',
      'Content-Type: application/sdp',
      `Content-Length: ${Buffer.byteLength(sdp)}`,
      '',
      sdp,
    ].join('\r\n');
    const ringing = new Promise((resolve) => {
      notifier.on('live-call', (call) => {
        if (call.direction === 'inbound' && call.state === 'ringing') {
          resolve(call);
        }
      });
    });
    socket.send(raw, localPort, '127.0.0.1');
    const call = await ringing;
    assert.equal(call.peer, '13800138000');
    for (let index = 0; index < 50 && !responses.some((item) => item.startsWith('SIP/2.0 180')); index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(responses.some((item) => item.startsWith('SIP/2.0 180')), 'inbound INVITE should receive 180 Ringing');
    const answered = await notifier.answerIncoming(call.callId);
    assert.equal(answered.state, 'active');
    assert.equal(answered.direction, 'inbound');
    for (let index = 0; index < 50 && !responses.some((item) => item.startsWith('SIP/2.0 200')); index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(responses.some((item) => item.startsWith('SIP/2.0 200')), 'answered INVITE should receive 200 OK');
    await notifier.hangupLiveCall(call.callId);
    assert.equal(notifier.getLiveCalls().length, 0);
  } finally {
    socket.close();
    await notifier.dispose();
  }
});

// 启动预热端到端：插件装配后无需先外呼就会 REGISTER，并且服务器按注册 Contact
// 路由来的 INVITE 能直接振铃；不能等到第一次外呼才建立号码绑定（否则显示号码不存在）。
test('plugin startup registers and accepts an inbound INVITE before any outbound call', async () => {
  process.env[TEST_PASSWORD_REF] = TEST_PASSWORD;
  const server = await startMockSipServer();
  const localPort = 61500 + Math.floor(Math.random() * 300);
  const rtpBase = 53000 + Math.floor(Math.random() * 100) * 2;
  const { cleanups } = registerFakePlugin({
    server: '127.0.0.1',
    port: server.sipPort,
    localPort,
    username: server.username,
    passwordRef: TEST_PASSWORD_REF,
    recipients: { 测试员: '1001' },
    defaultRecipient: '测试员',
    register: true,
    ringTimeoutMs: 3000,
    hangupWaitMs: 300,
    rtpPortMin: rtpBase,
    rtpPortMax: rtpBase + 20,
  }, makeFakeTts());
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  const responses = [];
  socket.on('message', (data) => {
    responses.push(data.toString());
  });
  try {
    for (let index = 0; index < 150 && server.stats.registrations === 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(server.stats.registrations, 1, 'plugin startup should REGISTER without an outbound call');
    assert.equal(server.stats.invites, 0, 'startup warm-up must not send an outbound INVITE');
    // 真实呼叫时由 SIP 服务器按 REGISTER 的 Contact 绑定路由；这里从记录的 Contact
    // 取出本机地址与端口，模拟其他客户端经服务器打进来电。
    const contact = sip.parseUri(server.stats.lastRegisterHeaders.contact[0].uri);
    assert.equal(contact.host, '127.0.0.1');
    assert.equal(Number(contact.port), localPort);
    const sdp = [
      'v=0',
      'o=- 1 1 IN IP4 127.0.0.1',
      's=test',
      'c=IN IP4 127.0.0.1',
      't=0 0',
      'm=audio 40000 RTP/AVP 0',
      'a=rtpmap:0 PCMU/8000',
      'a=sendrecv',
      '',
    ].join('\r\n');
    const raw = [
      `INVITE sip:notify@127.0.0.1:${localPort} SIP/2.0`,
      `Via: SIP/2.0/UDP 127.0.0.1:${socket.address().port};branch=z9hG4bK${crypto.randomBytes(4).toString('hex')}`,
      'From: <sip:1001@127.0.0.1>;tag=inbound-after-startup',
      'To: <sip:notify@127.0.0.1>',
      `Call-ID: invite-${crypto.randomUUID()}@127.0.0.1`,
      'CSeq: 1 INVITE',
      `Contact: <sip:1001@127.0.0.1:${socket.address().port}>`,
      'Max-Forwards: 70',
      'Content-Type: application/sdp',
      `Content-Length: ${Buffer.byteLength(sdp)}`,
      '',
      sdp,
    ].join('\r\n');
    socket.send(raw, Number(contact.port), contact.host);
    for (let index = 0; index < 100 && !responses.some((item) => item.startsWith('SIP/2.0 180')); index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(responses.some((item) => item.startsWith('SIP/2.0 180')), 'inbound INVITE should ring after startup registration');
  } finally {
    socket.close();
    for (const cleanup of cleanups) {
      await cleanup();
    }
    await server.close();
    delete process.env[TEST_PASSWORD_REF];
  }
});

// 实时外呼：通过现有栈发起 PCMU 呼叫，接通后浏览器 PCM 可编码为 RTP 发到对端并挂断。
test('live outbound call sends browser PCM as PCMU RTP and hangs up cleanly', async () => {
  const server = await startMockSipServer({ answerDelayMs: 10 });
  const rtpBase = 48000 + Math.floor(Math.random() * 100) * 2;
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: server.sipPort,
      localPort: 59000 + Math.floor(Math.random() * 500),
      username: 'notify',
      password: 'test-password',
      register: false,
      recipients: { 测试员: '1001' },
      ringTimeoutMs: 5000,
      hangupWaitMs: 500,
      rtpPortMin: rtpBase,
      rtpPortMax: rtpBase + 20,
    }),
    log: () => {},
  });
  try {
    const call = await notifier.startLiveCall({ target: { number: '1001', alias: '测试员' } });
    assert.equal(call.state, 'active');
    assert.equal(call.direction, 'outbound');
    assert.equal(call.peer, '1001');
    assert.equal(call.peerAlias, '测试员');
    // 浏览器麦克风尚未送出第一帧时，Host 也应以静音 PCMU 维持 RTP/NAT，
    // 这样只在对端收到 RTP 后才播音的自动台（如 121）才会开始发送音频。
    for (let index = 0; index < 20 && server.stats.rtpPackets === 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(server.stats.rtpPackets > 0, 'live call should send silence keepalive before browser audio');
    const pcm = pcm16To8k(tonePcm(16000, 0.1), 16000);
    assert.equal(notifier.sendCallAudio(call.callId, pcm), true);
    for (let index = 0; index < 50 && server.stats.rtpPackets === 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(server.stats.rtpPackets > 0, 'live call should send PCMU RTP packets');
    await notifier.hangupLiveCall(call.callId);
    assert.equal(notifier.getLiveCalls().length, 0);
    assert.equal(notifier.busy, false);
  } finally {
    await notifier.dispose();
    await server.close();
  }
});

// AI 外呼：在写呼叫日志前完成回复转写，记录同时保存播报原文与对方回复。
test('AI dial records both broadcast text and reply transcript', async () => {
  const server = await startMockSipServer({ answerDelayMs: 10 });
  const rtpBase = 49000 + Math.floor(Math.random() * 100) * 2;
  const records = [];
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: server.sipPort,
      localPort: 60000 + Math.floor(Math.random() * 500),
      username: 'notify',
      password: 'test-password',
      register: false,
      recipients: { 测试员: '1001' },
      hangupWaitMs: 200,
      hangupDelayMs: 0,
      rtpPortMin: rtpBase,
      rtpPortMax: rtpBase + 20,
    }),
    callLogger: {
      record(record) {
        records.push(record);
        return Promise.resolve();
      },
    },
    log: () => {},
  });
  try {
    const pcm = pcm16To8k(tonePcm(16000, 0.1), 16000);
    const result = await notifier.notify(
      { alias: '测试员', number: '1001' },
      pcm,
      undefined,
      {
        kind: 'dial',
        capture: false,
        ai: true,
        broadcastText: '今天天气怎么样？',
        onComplete: async (callResult) => {
          callResult.transcript = '今天晴，气温 20 度。';
        },
      },
    );
    assert.equal(result.transcript, '今天晴，气温 20 度。');
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, 'dial');
    assert.equal(records[0].ai, true);
    assert.equal(records[0].broadcastText, '今天天气怎么样？');
    assert.equal(records[0].transcript, '今天晴，气温 20 度。');
  } finally {
    await notifier.dispose();
    await server.close();
  }
});

// 入站 Opus-only 客户端：不能强制回答 PCMU；协商 Opus 并在 200 OK 中回显 opus/48000/2。
test('SIP INVITE with Opus-only offer is answered with Opus', async () => {
  const localPort = 61000 + Math.floor(Math.random() * 500);
  const rtpBase = 50000 + Math.floor(Math.random() * 100) * 2;
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: 5099,
      localPort,
      username: 'notify',
      password: 'test-password',
      register: false,
      recipients: { 测试员: '1001' },
      ringTimeoutMs: 5000,
      hangupWaitMs: 500,
      rtpPortMin: rtpBase,
      rtpPortMax: rtpBase + 20,
    }),
    log: () => {},
  });
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  const responses = [];
  socket.on('message', (data) => {
    const text = data.toString();
    responses.push(text);
    if (text.startsWith('BYE ')) {
      try {
        const request = sip.parse(text);
        socket.send(sip.stringify(sip.makeResponse(request, 200, 'OK')), localPort, '127.0.0.1');
      } catch {
        // 测试对端尽力应答 BYE。
      }
    }
  });
  try {
    await notifier._ensureReady();
    const sdpBody = [
      'v=0',
      'o=- 1 1 IN IP4 127.0.0.1',
      's=test',
      'c=IN IP4 127.0.0.1',
      't=0 0',
      'm=audio 40000 RTP/AVP 111',
      'a=rtpmap:111 opus/48000/2',
      'a=fmtp:111 minptime=10;useinbandfec=1',
      'a=sendrecv',
      '',
    ].join('\r\n');
    const callIdHeader = `invite-opus-${crypto.randomUUID()}@127.0.0.1`;
    const raw = [
      `INVITE sip:notify@127.0.0.1:${localPort} SIP/2.0`,
      `Via: SIP/2.0/UDP 127.0.0.1:${socket.address().port};branch=z9hG4bK${crypto.randomBytes(4).toString('hex')}`,
      'From: <sip:1001@127.0.0.1>;tag=opus-caller',
      'To: <sip:notify@127.0.0.1>',
      `Call-ID: ${callIdHeader}`,
      'CSeq: 1 INVITE',
      `Contact: <sip:1001@127.0.0.1:${socket.address().port}>`,
      'Max-Forwards: 70',
      'Content-Type: application/sdp',
      `Content-Length: ${Buffer.byteLength(sdpBody)}`,
      '',
      sdpBody,
    ].join('\r\n');
    const ringing = new Promise((resolve) => {
      notifier.on('live-call', (call) => {
        if (call.direction === 'inbound' && call.state === 'ringing') {
          resolve(call);
        }
      });
    });
    socket.send(raw, localPort, '127.0.0.1');
    const call = await ringing;
    assert.equal(call.audioCodecId, 'opus');
    assert.equal(call.audioPayloadType, 111);
    const answered = await notifier.answerIncoming(call.callId);
    assert.equal(answered.state, 'active');
    assert.equal(answered.audioCodecId, 'opus');
    for (let index = 0; index < 50 && !responses.some((item) => item.startsWith('SIP/2.0 200')); index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const ok = responses.find((item) => item.startsWith('SIP/2.0 200'));
    assert.ok(ok, 'Opus INVITE should receive 200 OK');
    assert.match(ok, /a=rtpmap:111 opus\/48000\/2/);
    assert.match(ok, /a=fmtp:111 /);
    // 对端强制挂断：发送 BYE 后本端应立即释放通话并清除忙标志。
    const toTag = /^To:.*;tag=([^\s;]+)/mi.exec(ok)?.[1];
    assert.ok(toTag, '200 OK should carry To tag');
    const bye = [
      `BYE sip:notify@127.0.0.1:${localPort} SIP/2.0`,
      `Via: SIP/2.0/UDP 127.0.0.1:${socket.address().port};branch=z9hG4bK${crypto.randomBytes(4).toString('hex')}`,
      'From: <sip:1001@127.0.0.1>;tag=opus-caller',
      `To: <sip:notify@127.0.0.1>;tag=${toTag}`,
      `Call-ID: ${callIdHeader}`,
      'CSeq: 2 BYE',
      'Max-Forwards: 70',
      'Content-Length: 0',
      '',
      '',
    ].join('\r\n');
    socket.send(bye, localPort, '127.0.0.1');
    for (let index = 0; index < 50 && notifier.getLiveCalls().length > 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(notifier.getLiveCalls().length, 0);
    assert.equal(notifier.busy, false);
  } finally {
    socket.close();
    await notifier.dispose();
  }
});

// 只提供不支持的编码时立即回 488，不进入振铃状态，避免对端显示不兼容编码后挂起。
test('SIP INVITE with only unsupported codec is rejected with 488 and cleaned up', async () => {
  const localPort = 62000 + Math.floor(Math.random() * 500);
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: 5099,
      localPort,
      username: 'notify',
      password: 'test-password',
      register: false,
      recipients: { 测试员: '1001' },
      ringTimeoutMs: 5000,
    }),
    log: () => {},
  });
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  try {
    await notifier._ensureReady();
    const sdpBody = [
      'v=0',
      'o=- 1 1 IN IP4 127.0.0.1',
      's=test',
      'c=IN IP4 127.0.0.1',
      't=0 0',
      'm=audio 40000 RTP/AVP 9',
      'a=rtpmap:9 G722/8000',
      'a=sendrecv',
      '',
    ].join('\r\n');
    const raw = [
      `INVITE sip:notify@127.0.0.1:${localPort} SIP/2.0`,
      `Via: SIP/2.0/UDP 127.0.0.1:${socket.address().port};branch=z9hG4bK${crypto.randomBytes(4).toString('hex')}`,
      'From: <sip:1001@127.0.0.1>;tag=pcma-caller',
      'To: <sip:notify@127.0.0.1>',
      `Call-ID: invite-pcma-${crypto.randomUUID()}@127.0.0.1`,
      'CSeq: 1 INVITE',
      `Contact: <sip:1001@127.0.0.1:${socket.address().port}>`,
      'Max-Forwards: 70',
      'Content-Type: application/sdp',
      `Content-Length: ${Buffer.byteLength(sdpBody)}`,
      '',
      sdpBody,
    ].join('\r\n');
    const responsePromise = new Promise((resolve) => socket.once('message', (data) => resolve(data.toString())));
    socket.send(raw, localPort, '127.0.0.1');
    const response = await responsePromise;
    assert.match(response, /^SIP\/2\.0 488/);
    assert.equal(notifier.getLiveCalls().length, 0);
    assert.equal(notifier.busy, false);
  } finally {
    socket.close();
    await notifier.dispose();
  }
});

// 其他客户端常见组合：PCMA-only + SDES-SRTP。应协商 PCMA 并回显 crypto，
// 且能用对方在 INVITE 中提供的密钥解开入向 SRTP 媒体包。
test('inbound PCMA with SDES-SRTP is negotiated, answered with crypto, and decrypted', async () => {
  const localPort = 63000 + Math.floor(Math.random() * 500);
  const rtpBase = 51000 + Math.floor(Math.random() * 100) * 2;
  const remoteRtpPort = 41000 + Math.floor(Math.random() * 1000);
  const remoteKey = crypto.randomBytes(30);
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: 5099,
      localPort,
      username: 'notify',
      password: 'test-password',
      register: false,
      recipients: { 测试员: '1001' },
      ringTimeoutMs: 5000,
      hangupWaitMs: 500,
      rtpPortMin: rtpBase,
      rtpPortMax: rtpBase + 20,
    }),
    log: () => {},
  });
  const socket = dgram.createSocket('udp4');
  const rtpSocket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  await new Promise((resolve, reject) => {
    rtpSocket.once('error', reject);
    rtpSocket.bind(remoteRtpPort, '127.0.0.1', resolve);
  });
  const responses = [];
  socket.on('message', (data) => responses.push(data.toString()));
  let callId = '';
  try {
    await notifier._ensureReady();
    const sdpBody = [
      'v=0',
      'o=- 1 1 IN IP4 127.0.0.1',
      's=test',
      'c=IN IP4 127.0.0.1',
      't=0 0',
      `m=audio ${remoteRtpPort} RTP/SAVP 8`,
      'a=rtpmap:8 PCMA/8000',
      `a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${remoteKey.toString('base64')}`,
      'a=sendrecv',
      '',
    ].join('\r\n');
    const callIdHeader = `invite-pcma-srtp-${crypto.randomUUID()}@127.0.0.1`;
    const raw = [
      `INVITE sip:notify@127.0.0.1:${localPort} SIP/2.0`,
      `Via: SIP/2.0/UDP 127.0.0.1:${socket.address().port};branch=z9hG4bK${crypto.randomBytes(4).toString('hex')}`,
      'From: <sip:1001@127.0.0.1>;tag=pcma-srtp-caller',
      'To: <sip:notify@127.0.0.1>',
      `Call-ID: ${callIdHeader}`,
      'CSeq: 1 INVITE',
      `Contact: <sip:1001@127.0.0.1:${socket.address().port}>`,
      'Max-Forwards: 70',
      'Content-Type: application/sdp',
      `Content-Length: ${Buffer.byteLength(sdpBody)}`,
      '',
      sdpBody,
    ].join('\r\n');
    const ringing = new Promise((resolve) => {
      notifier.on('live-call', (call) => {
        if (call.direction === 'inbound' && call.state === 'ringing') {
          resolve(call);
        }
      });
    });
    // AI 模式挂接在 incoming-call 上，必须在振铃开始就发出，而不是等来电结束。
    let incomingEvent = null;
    notifier.on('incoming-call', (call) => {
      incomingEvent = call;
    });
    socket.send(raw, localPort, '127.0.0.1');
    const call = await ringing;
    assert.equal(incomingEvent?.callId, call.callId);
    assert.equal(incomingEvent?.state, 'ringing');
    callId = call.callId;
    assert.equal(call.audioCodecId, 'pcma');
    assert.equal(call.audioPayloadType, 8);
    const answered = await notifier.answerIncoming(call.callId);
    assert.equal(answered.state, 'active');
    for (let index = 0; index < 50 && !responses.some((item) => item.startsWith('SIP/2.0 200')); index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const ok = responses.find((item) => item.startsWith('SIP/2.0 200'));
    assert.ok(ok, 'PCMA SRTP INVITE should receive 200 OK');
    assert.match(ok, /a=rtpmap:8 PCMA\/8000/);
    assert.match(ok, /m=audio \d+ RTP\/SAVP 8 101/);
    assert.match(ok, /a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:[A-Za-z0-9+/=]+/);
    const localRtpPort = Number(/m=audio (\d+) RTP\/SAVP/.exec(ok)?.[1]);
    assert.ok(localRtpPort > 0, '200 OK should include the local RTP port');
    const pcm = Buffer.alloc(320);
    for (let sample = 0; sample < 160; sample += 1) {
      pcm.writeInt16LE(Math.round(Math.sin((sample / 160) * Math.PI * 8) * 8000), sample * 2);
    }
    const senderSrtp = new SrtpSession({
      profile: SRTP_SUITE,
      masterKey: remoteKey.subarray(0, 16),
      masterSalt: remoteKey.subarray(16, 30),
      replayProtection: false,
    });
    const audio = new Promise((resolve) => notifier.once('call-audio', resolve));
    // 抖动缓冲需要约 3 包（60 ms）预灌后才会放出首包。
    for (let sequence = 1; sequence <= 3; sequence += 1) {
      const protectedPacket = senderSrtp.protectRtp(rtp.buildRtpPacket({
        version: 2,
        padding: false,
        extension: false,
        csrcCount: 0,
        marker: false,
        payloadType: 8,
        sequenceNumber: sequence,
        timestamp: 160 * sequence,
        ssrc: 0x12345678,
      }, rtp.pcmaEncode(pcm)));
      assert.ok(protectedPacket);
      rtpSocket.send(protectedPacket, localRtpPort, '127.0.0.1');
    }
    const chunk = await Promise.race([
      audio,
      new Promise((_, reject) => setTimeout(() => reject(new Error('没有收到解密后的 PCMA 音频')), 2000)),
    ]);
    assert.equal(chunk.callId, call.callId);
    assert.equal(chunk.pcm.length, 320);
    await notifier.hangupLiveCall(call.callId);
    for (let index = 0; index < 50 && !responses.some((item) => item.startsWith('BYE ')); index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(responses.some((item) => item.startsWith('BYE ')), 'local hangup should send BYE to the caller');
  } finally {
    if (callId) {
      await notifier.hangupLiveCall(callId).catch(() => {});
    }
    socket.close();
    rtpSocket.close();
    await notifier.dispose();
  }
});

// 未接通的实时通话同样是一条真实呼叫：拒接、振铃超时、对端取消都要写日志，
// 其中未接来电（超时/对端取消）还要发出 missed-call 供面板提示。
test('unanswered inbound live calls are logged as declined or missed', async () => {
  const localPort = 62000 + Math.floor(Math.random() * 500);
  const rtpBase = 54000 + Math.floor(Math.random() * 100) * 2;
  const records = [];
  const missedEvents = [];
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: 5099,
      localPort,
      username: 'notify',
      password: 'test-password',
      register: false,
      recipients: { 测试员: '1001' },
      ringTimeoutMs: 2000,
      hangupWaitMs: 500,
      rtpPortMin: rtpBase,
      rtpPortMax: rtpBase + 20,
    }),
    callLogger: {
      record(entry) {
        records.push(entry);
        return Promise.resolve();
      },
    },
    log: () => {},
  });
  notifier.on('missed-call', (entry) => missedEvents.push(entry));
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  const responses = [];
  socket.on('message', (data) => {
    const text = data.toString();
    responses.push(text);
    if (text.startsWith('BYE ')) {
      try {
        const request = sip.parse(text);
        socket.send(sip.stringify(sip.makeResponse(request, 200, 'OK')), localPort, '127.0.0.1');
      } catch {
        // 测试对端尽力应答 BYE。
      }
    }
  });
  const sourcePort = socket.address().port;
  const sdp = [
    'v=0',
    'o=- 1 1 IN IP4 127.0.0.1',
    's=test',
    'c=IN IP4 127.0.0.1',
    't=0 0',
    'm=audio 40000 RTP/AVP 0',
    'a=rtpmap:0 PCMU/8000',
    'a=sendrecv',
    '',
  ].join('\r\n');
  const invite = (callId, tag, branch) => [
    `INVITE sip:notify@127.0.0.1:${localPort} SIP/2.0`,
    `Via: SIP/2.0/UDP 127.0.0.1:${sourcePort};branch=${branch}`,
    `From: <sip:1001@127.0.0.1>;tag=${tag}`,
    'To: <sip:notify@127.0.0.1>',
    `Call-ID: ${callId}`,
    'CSeq: 1 INVITE',
    `Contact: <sip:1001@127.0.0.1:${sourcePort}>`,
    'Max-Forwards: 70',
    'Content-Type: application/sdp',
    `Content-Length: ${Buffer.byteLength(sdp)}`,
    '',
    sdp,
  ].join('\r\n');
  const cancel = (callId, tag, branch) => [
    `CANCEL sip:notify@127.0.0.1:${localPort} SIP/2.0`,
    `Via: SIP/2.0/UDP 127.0.0.1:${sourcePort};branch=${branch}`,
    `From: <sip:1001@127.0.0.1>;tag=${tag}`,
    'To: <sip:notify@127.0.0.1>',
    `Call-ID: ${callId}`,
    'CSeq: 1 CANCEL',
    'Max-Forwards: 70',
    'Content-Length: 0',
    '',
    '',
  ].join('\r\n');
  const waitForMissed = async (predicate, timeoutMs = 1000) => {
    for (let index = 0; index < timeoutMs / 20 && !predicate(); index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  try {
    await notifier._ensureReady();
    const ringing = [];
    notifier.on('live-call', (call) => {
      if (call.direction === 'inbound' && call.state === 'ringing') {
        ringing.push(call);
      }
    });

    // 1) 本地拒接：603 Decline，日志记为 declined 且不触发未接提示。
    const declineId = `decline-${crypto.randomUUID()}@127.0.0.1`;
    socket.send(invite(declineId, 'tag-decline', 'z9hG4bKdecline'), localPort, '127.0.0.1');
    await waitForMissed(() => ringing.some((call) => call.callId === declineId));
    const declined = ringing.find((call) => call.callId === declineId);
    assert.ok(declined);
    await notifier.hangupLiveCall(declineId);
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, 'inbound');
    assert.equal(records[0].outcome, 'declined');
    assert.equal(records[0].ok, false);
    assert.equal(records[0].recipient, '测试员');
    assert.equal(records[0].endedReason, 'declined');
    assert.equal(missedEvents.length, 0);
    for (let index = 0; index < 50 && !responses.some((item) => item.startsWith('SIP/2.0 603')); index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(responses.some((item) => item.startsWith('SIP/2.0 603')));

    // 2) 振铃超时：本地回 480 并记为 missed，发出未接来电事件。
    const timeoutId = `timeout-${crypto.randomUUID()}@127.0.0.1`;
    socket.send(invite(timeoutId, 'tag-timeout', 'z9hG4bKtimeout'), localPort, '127.0.0.1');
    await waitForMissed(() => ringing.some((call) => call.callId === timeoutId));
    await waitForMissed(() => records.length >= 2, 3000);
    assert.equal(records.length, 2);
    assert.equal(records[1].outcome, 'missed');
    assert.equal(records[1].endedReason, 'ring-timeout');
    assert.equal(records[1].ok, false);
    assert.equal(missedEvents.length, 1);
    assert.equal(missedEvents[0].callId, timeoutId);
    assert.equal(missedEvents[0].peer, '1001');
    assert.equal(missedEvents[0].peerAlias, '测试员');

    // 3) 主叫在接听前 CANCEL：同样属于未接来电。
    const cancelId = `cancel-${crypto.randomUUID()}@127.0.0.1`;
    socket.send(invite(cancelId, 'tag-cancel', 'z9hG4bKcancel'), localPort, '127.0.0.1');
    await waitForMissed(() => ringing.some((call) => call.callId === cancelId));
    socket.send(cancel(cancelId, 'tag-cancel', 'z9hG4bKcancel'), localPort, '127.0.0.1');
    await waitForMissed(() => records.length >= 3);
    assert.equal(records.length, 3);
    assert.equal(records[2].outcome, 'missed');
    assert.equal(records[2].endedReason, 'cancelled');
    assert.equal(missedEvents.length, 2);
    assert.equal(missedEvents[1].callId, cancelId);
  } finally {
    socket.close();
    await notifier.dispose();
  }
});

// 未接通的外呼在本地挂断/取消后也要落一条 cancelled，而不是整通消失；
// 已挂断的对话不能因为迟到的 487 再记第二条记录。
test('cancelled outbound live calls are logged once without losing the outcome', async () => {
  const server = await startMockSipServer({ answer: false });
  const rtpBase = 55000 + Math.floor(Math.random() * 100) * 2;
  const records = [];
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: server.sipPort,
      localPort: 63000 + Math.floor(Math.random() * 500),
      username: 'notify',
      password: 'test-password',
      register: false,
      recipients: { 测试员: '1001' },
      ringTimeoutMs: 5000,
      hangupWaitMs: 300,
      rtpPortMin: rtpBase,
      rtpPortMax: rtpBase + 20,
    }),
    callLogger: {
      record(entry) {
        records.push(entry);
        return Promise.resolve();
      },
    },
    log: () => {},
  });
  try {
    const settled = notifier.startLiveCall({ target: { number: '1001', alias: '测试员' } })
      .then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
    let dialing = null;
    for (let index = 0; index < 100 && !dialing; index += 1) {
      dialing = notifier.getLiveCalls().find((call) => call.direction === 'outbound') || null;
      if (!dialing) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    assert.ok(dialing, 'outbound call should be tracked while dialing');
    assert.equal(await notifier.hangupLiveCall(dialing.callId), true);
    const outcome = await settled;
    assert.equal(outcome.ok, false);
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, 'dial');
    assert.equal(records[0].outcome, 'cancelled');
    assert.equal(records[0].endedReason, 'cancelled');
    assert.equal(records[0].ok, false);
    assert.equal(notifier.getLiveCalls().length, 0);
  } finally {
    // 留下一个事件循环回合让刚发出的 CANCEL 客户端事务完成 nextTick 入队，
    // 避免同步 dispose 落在 vendored 事务创建与启动之间。
    await new Promise((resolve) => setImmediate(resolve));
    await notifier.dispose();
    await server.close();
  }
});

// 对端以明确的 SIP 最终响应拒接/忙线/无法接通时，外呼要按状态码区分结果与提示：
// 不能误报成“呼叫已取消”，也不能和 503 这类真正的呼叫失败混为一类；日志仍只记一条。
test('outbound live calls distinguish callee rejection, busy and unavailable from failures', async () => {
  const cases = [
    { status: 603, reason: 'Decline', outcome: 'rejected', message: '对方拒接（603 Decline）。' },
    { status: 486, reason: 'Busy Here', outcome: 'busy', message: '对方忙线（486 Busy Here）。' },
    {
      status: 480,
      reason: 'Temporarily Unavailable',
      outcome: 'unavailable',
      message: '对方暂时无法接通（480 Temporarily Unavailable）。',
    },
    { status: 503, reason: 'Service Unavailable', outcome: 'failed', message: 'SIP 呼叫失败：503' },
  ];
  for (let index = 0; index < cases.length; index += 1) {
    const item = cases[index];
    const server = await startMockSipServer({
      rejectStatus: item.status,
      rejectReason: item.reason,
    });
    const rtpBase = 59000 + index * 60 + Math.floor(Math.random() * 20) * 2;
    const records = [];
    const notifier = new SipNotifier({
      config: normalizeConfig({
        server: '127.0.0.1',
        port: server.sipPort,
        localPort: 65000 + Math.floor(Math.random() * 300),
        username: 'notify',
        password: 'test-password',
        register: false,
        recipients: { 测试员: '1001' },
        ringTimeoutMs: 5000,
        hangupWaitMs: 300,
        rtpPortMin: rtpBase,
        rtpPortMax: rtpBase + 20,
      }),
      callLogger: {
        record(entry) {
          records.push(entry);
          return Promise.resolve();
        },
      },
      log: () => {},
    });
    try {
      await assert.rejects(
        () => notifier.startLiveCall({ target: { number: '1001', alias: '测试员' } }),
        (error) => {
          const message = String(error?.message || error);
          assert.ok(message.includes(item.message), `expected "${item.message}", got "${message}"`);
          // 对端明确拒接/忙线/无法接通时，不应再套上“拨号失败：SIP 呼叫失败：呼叫已取消”。
          assert.equal(message.includes('呼叫已取消'), false);
          assert.equal(message.startsWith('拨号失败：'), false);
          return true;
        },
      );
      assert.equal(records.length, 1);
      assert.equal(records[0].kind, 'dial');
      assert.equal(records[0].outcome, item.outcome);
      assert.equal(records[0].ok, false);
      assert.equal(records[0].endedReason, `rejected-${item.status}`);
      assert.ok(records[0].error.startsWith(item.message));
      assert.equal(notifier.getLiveCalls().length, 0);
      assert.equal(notifier.busy, false);
    } finally {
      await new Promise((resolve) => setImmediate(resolve));
      await notifier.dispose();
      await server.close();
    }
  }
});

// AI 外呼/通知类外呼走 _runCall()：对端明确拒接时日志 outcome 同样按 SIP 状态归类，
// 不再笼统记为 failed；无状态码的本地错误仍由既有用例覆盖为 failed。
test('notification-style outbound calls log callee rejection by SIP status', async () => {
  const server = await startMockSipServer({ rejectStatus: 603, rejectReason: 'Decline' });
  const rtpBase = 59600 + Math.floor(Math.random() * 40) * 2;
  const records = [];
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: server.sipPort,
      localPort: 65200 + Math.floor(Math.random() * 300),
      username: 'notify',
      password: 'test-password',
      register: false,
      recipients: { 测试员: '1001' },
      ringTimeoutMs: 5000,
      hangupWaitMs: 300,
      rtpPortMin: rtpBase,
      rtpPortMax: rtpBase + 20,
    }),
    callLogger: {
      record(entry) {
        records.push(entry);
        return Promise.resolve();
      },
    },
    log: () => {},
  });
  try {
    await assert.rejects(
      () => notifier.notify(
        { alias: '测试员', number: '1001' },
        pcm16To8k(tonePcm(16000, 0.2), 16000),
        undefined,
        { kind: 'dial', ai: true, broadcastText: '您好' },
      ),
      /对方拒接（603 Decline）/,
    );
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, 'dial');
    assert.equal(records[0].outcome, 'rejected');
    assert.equal(records[0].ok, false);
    assert.equal(records[0].error, '对方拒接（603 Decline）。');
  } finally {
    await new Promise((resolve) => setImmediate(resolve));
    await notifier.dispose();
    await server.close();
  }
});

// 对端对 INVITE/CANCEL 都不回应时，本地挂断仍必须在有限时间内结束待决 Dialog，
// 释放 RTP socket、端口与栈的单通名额；否则后续拨号会一直报并发已满。
test('cancelled outbound live call cleans up a pending dialog without a server response', async () => {
  const silentServer = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    silentServer.once('error', reject);
    silentServer.bind(0, '127.0.0.1', resolve);
  });
  const rtpBase = 56000 + Math.floor(Math.random() * 100) * 2;
  const notifier = new SipNotifier({
    config: normalizeConfig({
      server: '127.0.0.1',
      port: silentServer.address().port,
      localPort: 64000 + Math.floor(Math.random() * 500),
      username: 'notify',
      password: 'test-password',
      register: false,
      recipients: { 测试员: '1001' },
      ringTimeoutMs: 5000,
      hangupWaitMs: 300,
      rtpPortMin: rtpBase,
      rtpPortMax: rtpBase + 20,
    }),
    log: () => {},
  });
  try {
    const settled = notifier.startLiveCall({ target: { number: '1001', alias: '测试员' } })
      .then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
    let dialing = null;
    for (let index = 0; index < 100 && !dialing; index += 1) {
      dialing = notifier.getLiveCalls().find((call) => call.direction === 'outbound') || null;
      if (!dialing) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(dialing, 'outbound call should be tracked while dialing');
    assert.equal(Object.keys(notifier._stack._dialogs).length, 1);
    assert.equal(await notifier.hangupLiveCall(dialing.callId), true);
    for (let index = 0; index < 150 && Object.keys(notifier._stack._dialogs).length > 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(Object.keys(notifier._stack._dialogs).length, 0, 'pending dialog must be released locally');
    assert.equal(notifier.getLiveCalls().length, 0);
    assert.equal(notifier.busy, false);
    assert.equal(notifier._stack.active, true);
    const outcome = await settled;
    assert.equal(outcome.ok, false);
    assert.match(outcome.error?.message || '', /取消/);
  } finally {
    silentServer.close();
    await notifier.dispose();
  }
});

test('live call blind transfer sends REFER and tracks NOTIFY sipfrag progress', async () => {
  const notifier = new SipNotifier({
    getConfig: () => normalizeConfig({ server: '127.0.0.1', username: 'notify', recipients: {} }),
    log: () => {},
  });
  try {
    const referred = [];
    const dialog = {
      state: 'active',
      refer: async (uri) => {
        referred.push(uri);
        return { status: 202 };
      },
    };
    const callId = 'transfer-call-1';
    const call = notifier._newLiveCall({
      callId,
      direction: 'inbound',
      dialog,
      peer: '1001',
      peerAlias: '',
    });
    call.state = 'active';
    call.accepted = true;
    const started = await notifier.transferLiveCall(callId, '801');
    assert.deepEqual(referred, ['sip:801@127.0.0.1']);
    assert.equal(started.ok, true);
    assert.equal(started.target, '801');
    assert.equal(started.state, 'accepted');

    const outcomePromise = notifier.waitTransferOutcome(callId, 5000);
    notifier._handleTransferNotify(call, { content: 'SIP/2.0 100 Trying\r\n' });
    assert.equal(call.transfer.state, 'accepted');
    notifier._handleTransferNotify(call, { content: 'SIP/2.0 180 Ringing\r\n' });
    assert.equal(call.transfer.state, 'ringing');
    notifier._handleTransferNotify(call, { content: 'SIP/2.0 200 OK\r\n' });
    const outcome = await outcomePromise;
    assert.equal(outcome.state, 'completed');
    assert.equal(outcome.target, '801');
    assert.equal(outcome.code, 200);

    // 非法目标（URI 注入样式）与非活动通话在发 REFER 前拒绝。
    await assert.rejects(
      () => notifier.transferLiveCall(callId, 'sip:801@evil.example'),
      /转接目标无效/,
    );
    await assert.rejects(
      () => notifier.transferLiveCall('missing-call', '801'),
      /没有可转接的通话/,
    );

    // REFER 被拒绝时进入 failed，并唤醒等待方。
    call.transfer = null;
    dialog.refer = async () => {
      throw new Error('REFER failed: 486 Busy Here');
    };
    await assert.rejects(() => notifier.transferLiveCall(callId, '802'), /转接失败/);
    assert.equal(call.transfer.state, 'failed');
    const failed = await notifier.waitTransferOutcome(callId, 1000);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.target, '802');

    // 受理后一直收不到最终 NOTIFY：超时按失败处理，并把状态落为 failed 以允许重新转接。
    call.transfer = null;
    dialog.refer = async () => ({ status: 202 });
    await notifier.transferLiveCall(callId, '803');
    const timeoutOutcome = await notifier.waitTransferOutcome(callId, 1000);
    assert.equal(timeoutOutcome.state, 'failed');
    assert.equal(call.transfer.state, 'failed');
    assert.match(call.transfer.message, /超时/);
  } finally {
    await notifier.dispose();
  }
});

// 回归：PBX 下发的 Contact/Record-Route 常省略 transport，且 Contact 域名会被 vendor
// 的 NAT 判断改写成 Via 来源 IP（缺端口时回退 5060）。TLS-only 栈若照此发送 REFER/BYE，
// 底层会把下一跳解析成未启用的 UDP 并本地合成空原因 503（REFER failed: 503）。
// 发起对话内请求前必须把路由规范到当前配置的传输与端口，并在结束后恢复原字段。
test('in-dialog REFER and BYE use the configured transport instead of the PBX Contact defaults', async () => {
  const notifier = new SipNotifier({
    getConfig: () => normalizeConfig({
      server: 'sip.beisulu.com',
      port: 5061,
      transport: 'tls',
      username: '601',
      recipients: {},
      hangupWaitMs: 200,
    }),
    log: () => {},
  });
  try {
    const dialog = {
      state: 'active',
      direction: 'inbound',
      _remoteTarget: 'sip:106@sip.beisulu.com',
      _routeSet: [{ uri: 'sip:203.0.113.10:5061;lr' }],
      _natAddress: { host: '203.0.113.10', port: 5060 },
      refer: async (uri) => {
        dialog._seenRefer = {
          uri,
          remoteTarget: dialog._remoteTarget,
          routeSet: dialog._routeSet.map((aor) => aor.uri),
          natAddress: dialog._natAddress,
        };
        return { status: 202 };
      },
    };
    const callId = 'transfer-tls-route-1';
    const call = notifier._newLiveCall({
      callId,
      direction: 'inbound',
      dialog,
      peer: '106',
      peerAlias: '',
    });
    call.state = 'active';
    call.accepted = true;

    const started = await notifier.transferLiveCall(callId, '801');
    assert.equal(started.ok, true);
    assert.equal(dialog._seenRefer.uri, 'sip:801@sip.beisulu.com');
    assert.equal(dialog._seenRefer.remoteTarget, 'sip:106@sip.beisulu.com:5061;transport=tls');
    assert.deepEqual(dialog._seenRefer.routeSet, ['sip:203.0.113.10:5061;lr;transport=tls']);
    assert.equal(dialog._seenRefer.natAddress, null);
    // 请求结束后恢复 Dialog 原始路由字段，避免影响后续其它逻辑。
    assert.equal(dialog._remoteTarget, 'sip:106@sip.beisulu.com');
    assert.equal(dialog._routeSet[0].uri, 'sip:203.0.113.10:5061;lr');
    assert.deepEqual(dialog._natAddress, { host: '203.0.113.10', port: 5060 });

    // 本地 BYE 同样按配置的 TLS 传输发出，而不是被 NAT 改写成 IP:5060 UDP。
    const seenByes = [];
    dialog.bye = async () => {
      seenByes.push({
        remoteTarget: dialog._remoteTarget,
        routeSet: dialog._routeSet.map((aor) => aor.uri),
        natAddress: dialog._natAddress,
      });
      dialog.state = 'ended';
      return { status: 200, reason: 'OK' };
    };
    await notifier._safeBye(dialog);
    assert.equal(seenByes.length, 1);
    assert.equal(seenByes[0].remoteTarget, 'sip:106@sip.beisulu.com:5061;transport=tls');
    assert.deepEqual(seenByes[0].routeSet, ['sip:203.0.113.10:5061;lr;transport=tls']);
    assert.equal(seenByes[0].natAddress, null);

    // 直连 BYE 失败后改经服务器重发时，服务器 URI 也必须带配置的 transport。
    const fallbackDialog = {
      state: 'active',
      direction: 'inbound',
      remoteUri: 'sip:106@sip.beisulu.com',
      _remoteTarget: 'sip:106@sip.beisulu.com',
      _routeSet: [],
      _natAddress: { host: '203.0.113.10', port: 5060 },
      _buildRequest: () => ({}),
      _sipSend: () => ({ shutdown() {} }),
      bye: async () => {
        fallbackDialog._seenTarget = fallbackDialog._remoteTarget;
        fallbackDialog.state = 'ended';
        return { status: 200, reason: 'OK' };
      },
    };
    const fallbackRestored = await notifier._safeByeViaServer(fallbackDialog);
    assert.equal(fallbackRestored, true);
    assert.equal(fallbackDialog._seenTarget, 'sip:106@sip.beisulu.com:5061;transport=tls');
  } finally {
    await notifier.dispose();
  }
});
