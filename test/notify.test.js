// 测试：普通 SIP 通知、音频与配置链路（test/notify.test.js）。
//
// 覆盖模块与场景：
//   - lib/media/audio.js、rtp-pacer.js、ffmpeg.js：PCM 重采样与 Kaiser 低通抗混叠、
//     电话响度整形、16 kHz 单声道 WAV 封装、RTP 20 ms 绝对节拍、编解码双向往返；
//   - lib/config.js、lib/config-schema.js、index.js：别名白名单与文本校验、
//     密码/TLS/SRTP 选项与 Config schema 默认值、volatile 配置重读；
//   - lib/sip/client.js、utils.js、srtp.js：SIP 栈按连接参数重建或复用、
//     REGISTER/直接 INVITE 的 Digest 认证、无人接听 CANCEL、TLS+SDES-SRTP、
//     SNI 保持、TLS 失败处理、回复采集、同一通对话两轮交流、Opus/G.711/G.722；
//   - lib/tools/notify.js、lib/runtime-skills.js 与插件装配：sip_notify 注册/执行、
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

// 测试专用凭据名与假密码值：由用例写入/删除 process.env，不读取真实凭据。
const TEST_PASSWORD_REF = 'DSH_SIP_NOTIFY_TEST_PASSWORD';
const TEST_PASSWORD = 'test-password';
// 测试文件所在目录；临时目录与只读 TLS 夹具都相对它定位。
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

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

// 用假 ctx 调用插件 apply()，收集注册的三个工具与 effect 清理函数，模拟 DSH Host 装配而不连真实服务。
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
  apply(ctx, rawConfig);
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

// sip_notify 普通通知全链路：插件装配注册三个工具并校验必填参数；假 TTS 经真实 SipNotifier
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
    // apply 应注册普通通知、确认、完成通知三个工具；这里只查找并执行 sip_notify。
    assert.equal(registered.length, 3);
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

// 内置技能注册：插件把三个 SIP 技能交给 DSH skills 服务；sip-phone-notify 同时允许模型与
// 用户调用，whenToUse 强调用户主动请求，content 必须引导调用 sip_notify、汇报 transcript
// 并禁止索要电话号码，另外两个技能分别指向确认与完成通知工具。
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
    // 三个技能都应注册；本用例重点核对普通通知技能，另两个只检查其引用的工具名。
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
