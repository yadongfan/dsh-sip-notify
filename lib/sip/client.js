// 最小化的 SIP 通知器（SIP UAC）。
//
// 一次呼叫的范围：可选 REGISTER → 一次经过认证的出向 INVITE → 协商
// Opus/G.722/PCMU → 通过 RTP 播放语音（可选录音/对话轮次）→ BYE。
// 不处理入站呼叫、DTMF、持久化与排队；所有状态都在内存中，插件卸载即释放。

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';

import { resolveTarget } from '../config.js';
import { pcmDurationMs } from '../media/audio.js';
import {
  buildCodecRuntime,
  getOfferCodecs,
  selectCodecFromAnswer,
} from '../media/codecs.js';
import { captureReply } from '../media/reply-capture.js';
import { sendPacedAudio } from '../media/rtp-pacer.js';
import {
  cancelPendingInvite,
  delay,
  describeSipFailure,
  detectLocalAddress,
  parseExpires,
  readTlsClientOptions,
  withTimeout,
} from './utils.js';
import { enableSrtp, remoteAudioMedia } from './srtp.js';

const require = createRequire(import.meta.url);
const sip = require('../../vendor/vexyl-sip/sip.js');
const digest = require('../../vendor/vexyl-sip/digest.js');
const { SipStack } = require('../../vendor/vexyl-sip/stack.js');

const USER_AGENT = 'dsh-sip-notify/0.1.0';

export class SipNotifier {
  constructor({ config, getConfig, log = () => {} }) {
    this._getConfig = typeof getConfig === 'function' ? getConfig : () => config;
    this._log = log;
    this._stack = null;
    this._starting = null;
    this._registration = null;
    this._registerTimer = null;
    this._registering = null;
    this._localAddress = '';
    this._password = '';
    this._stackSignatureValue = '';
    this._busy = false;
    this._disposed = false;
  }

  get busy() {
    return this._busy;
  }

  get config() {
    return this._getConfig();
  }

  // ── 公开接口：预检 ────────────────────────────────────────────
  // 校验别名、忙状态与密码可读性；真正的语音合成由调用方在通过预检后进行。
  async assertConfigured(requestedAlias) {
    if (this._disposed) {
      throw new Error('SIP 通知插件已卸载。');
    }
    if (this._busy) {
      throw new Error('已有一个 SIP 通知电话正在进行，请等它结束后再试。');
    }
    resolveTarget(this.config, requestedAlias);
    await this._readPassword();
  }

  async _readPassword() {
    const cfg = this.config;
    if (cfg.password) {
      return cfg.password;
    }
    if (cfg.passwordFile) {
      try {
        const raw = await fs.readFile(cfg.passwordFile, 'utf8');
        const value = raw.replace(/[\r\n]+$/u, '');
        if (!value) {
          throw new Error('密码文件为空。');
        }
        return value;
      } catch (error) {
        throw new Error(`无法读取 SIP 密码文件（${error.code || error.message}）。请检查 passwordFile。`);
      }
    }

    const credentials = typeof this._credentialsProvider === 'function'
      ? this._credentialsProvider()
      : undefined;
    if (credentials?.resolve) {
      try {
        const hit = await credentials.resolve(cfg.passwordRef);
        if (hit?.value) {
          return String(hit.value);
        }
      } catch (error) {
        throw new Error(`读取 DSH 凭据 ${cfg.passwordRef} 失败：${error.message || error}`);
      }
    }
    const environmentValue = process.env[cfg.passwordRef];
    if (environmentValue) {
      return environmentValue;
    }
    throw new Error(
      '缺少 SIP 密码：请在插件配置中填写 password，或配置 passwordFile，'
        + `或把密码存入 DSH 凭据/环境变量 ${cfg.passwordRef}。`,
    );
  }

  setCredentialsProvider(provider) {
    this._credentialsProvider = provider;
  }

  async _runCall(target, audio, signal, options = {}) {
    if (this._disposed) {
      throw new Error('SIP 通知插件已卸载。');
    }
    if (this._busy) {
      throw new Error('已有一个 SIP 通知电话正在进行，请等它结束后再试。');
    }
    if (!target?.alias || !target?.number) {
      throw new Error('通知对象无效。');
    }
    const source = audio instanceof Uint8Array
      ? {
          rawPcm: Buffer.from(audio),
          sampleRate: 8000,
        }
      : audio;
    if (!source?.rawPcm?.length) {
      throw new Error('没有可播放的语音数据。');
    }
    if (!Number.isInteger(source.sampleRate) || source.sampleRate < 8000) {
      throw new Error(`不支持的音频采样率：${source.sampleRate}。`);
    }
    if (signal?.aborted) {
      throw new Error('通知已取消。');
    }

    this._busy = true;
    try {
      this._password = await this._readPassword();
      await this._ensureReady();
      return await this._placeCall(target, source, signal, options);
    } finally {
      this._busy = false;
    }
  }

  async notify(target, audio, signal, options = {}) {
    return await this._runCall(target, audio, signal, {
      capture: options.capture === undefined
        ? this.config.recognizeSpeech
        : options.capture === true,
    });
  }

  // ── 公开接口：多轮电话对话 ────────────────────────────────────
  // 一通 SIP 电话内进行一轮或多轮「播放/收音」。只有分类器需要下一轮时，
  // 调用方才会通过 onReply 返回下一段语音；SIP 层完全不知道选项、提示词
  // 或模型判定等业务概念。
  async converse(target, audio, signal, options = {}) {
    const { onReply, maxRounds = 2 } = options;
    if (typeof onReply !== 'function') {
      throw new Error('电话对话需要 onReply 回调。');
    }
    if (!Number.isInteger(maxRounds) || maxRounds < 1) {
      throw new Error('电话对话轮数必须是正整数。');
    }
    return await this._runCall(target, audio, signal, {
      capture: true,
      onReply,
      maxRounds,
    });
  }

  async _ensureReady() {
    const cfg = this.config;
    // 本地端口、传输方式、TLS 身份、RTP 端口等建栈参数一旦变化，旧栈和
    // 注册状态都不再可用；在发下一次呼叫前先重建，避免新配置配旧连接。
    if (this._stack && this._stackSignatureValue !== this._stackSignature()) {
      await this._stopStack();
    }
    if (!this._stack || !this._stack.active) {
      await this._startStack();
    }
    if (!cfg.register) {
      // 关闭 REGISTER 时停止续期，也不复用之前建立的注册。
      this._clearRegisterTimer();
      this._registration = null;
      return;
    }
    if (!this._registration?.registered) {
      await this._register();
    }
  }

  // 只包含需要重建 SIP 栈（或重新注册）才能生效的字段；通知对象、文案、
  // 识别与超时等纯业务配置不需要重建连接。
  _stackSignature(password = this._password) {
    const cfg = this.config;
    const passwordHash = crypto.createHash('sha256').update(String(password ?? '')).digest('hex');
    return JSON.stringify({
      server: cfg.server,
      port: cfg.port,
      username: cfg.username,
      passwordHash,
      transport: cfg.transport,
      srtp: cfg.srtp,
      localPort: cfg.localPort,
      publicAddress: cfg.publicAddress,
      rtpPortMin: cfg.rtpPortMin,
      rtpPortMax: cfg.rtpPortMax,
      ringTimeoutMs: cfg.ringTimeoutMs,
      tlsVerify: cfg.tlsVerify,
      tlsCaFile: cfg.tlsCaFile,
      tlsServerName: cfg.tlsServerName,
      tlsCertFile: cfg.tlsCertFile,
      tlsKeyFile: cfg.tlsKeyFile,
    });
  }

  // ── SIP 栈生命周期 ────────────────────────────────────────────
  async _startStack() {
    if (this._starting) {
      return this._starting;
    }
    this._starting = (async () => {
      const cfg = this.config;
      if (!cfg.server || !cfg.username) {
        throw new Error('SIP 通知缺少 server 或 username 配置。');
      }
      const password = this._password || await this._readPassword();
      const signature = this._stackSignature(password);
      const localAddress = cfg.publicAddress
        || await detectLocalAddress(cfg.server, cfg.port);
      if (!localAddress) {
        throw new Error('无法确定本机用于 SIP 的 IPv4 地址，请在插件配置中设置 publicAddress。');
      }
      const transportOptions = {
        udp: cfg.transport === 'udp',
        tcp: cfg.transport === 'tcp',
      };
      if (cfg.transport === 'tls') {
        transportOptions.tlsServer = false;
        transportOptions.tlsClient = await readTlsClientOptions(cfg);
      }
      const stack = new SipStack({
        port: cfg.localPort,
        address: '0.0.0.0',
        publicAddress: localAddress,
        hostname: localAddress,
        ...transportOptions,
        transport: cfg.transport,
        srtp: cfg.srtp,
        credentials: { user: cfg.username, password },
        rtpPortMin: cfg.rtpPortMin,
        rtpPortMax: cfg.rtpPortMax,
        maxConcurrentCalls: 1,
        ringTimeLimit: cfg.ringTimeoutMs + 2000,
        cancelTimeout: 2000,
        timerB: cfg.ringTimeoutMs + 5000,
        logger: {
          error: (error) => this._log(`SIP 栈错误：${error?.message || error}`),
        },
      });
      stack.on('error', (error) => this._log(`SIP 栈错误：${error?.message || error}`));
      try {
        await stack.start();
      } catch (error) {
        try {
          await stack.stop();
        } catch {
          // 启动失败后的尽力清理。
        }
        throw new Error(`启动 SIP 栈失败：${error.message || error}`);
      }
      if (this._disposed) {
        await stack.stop();
        throw new Error('SIP 通知插件已卸载。');
      }
      this._stack = stack;
      this._stackSignatureValue = signature;
      this._localAddress = localAddress;
      this._registration = null;
    })().finally(() => {
      this._starting = null;
    });
    return this._starting;
  }

  async _register() {
    // ── 注册与续期 ──────────────────────────────────────────────
    // REGISTER 独立于具体呼叫：成功后在过期前自动刷新；并发调用共享同一
    // 个进行中的 Promise，避免重复注册。
    if (this._registering) {
      return this._registering;
    }
    this._registering = (async () => {
      const cfg = this.config;
      const stack = this._stack;
      const instance = stack?._instance;
      if (!stack?.active || !instance) {
        throw new Error('SIP 栈未启动，无法注册。');
      }
      const password = await this._readPassword();
      this._password = password;
      const creds = { user: cfg.username, password };
      const transportSuffix = `;transport=${cfg.transport}`;
      const authority = `${cfg.server}:${cfg.port}${transportSuffix}`;
      const callId = `${crypto.randomUUID()}@${this._localAddress}`;
      const tag = crypto.randomBytes(6).toString('hex');
      const aor = `sip:${cfg.username}@${cfg.server}`;
      const contact = `sip:${cfg.username}@${this._localAddress}:${cfg.localPort}`
        + (cfg.transport === 'udp' ? '' : transportSuffix);

      const expires = await new Promise((resolve, reject) => {
        let settled = false;
        let cseq = 1;
        let authAttempts = 0;
        let authContext = {};
        let timer;
        const finish = (error, value) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          if (error) {
            reject(error);
          } else {
            resolve(value);
          }
        };
        const buildRequest = () => ({
          method: 'REGISTER',
          uri: `sip:${authority}`,
          headers: {
            to: { uri: aor },
            from: { uri: aor, params: { tag } },
            'call-id': callId,
            cseq: { method: 'REGISTER', seq: cseq },
            contact: [{ uri: contact }],
            expires: cfg.registerExpiresSeconds,
            'max-forwards': 70,
            'user-agent': USER_AGENT,
          },
        });
        const send = (request) => {
          try {
            instance.send(request, onResponse);
          } catch (error) {
            finish(new Error(`SIP 注册发送失败：${error.message || error}`));
          }
        };
        const onResponse = (response) => {
          if (settled) {
            return;
          }
          if (response.status === 401 || response.status === 407) {
            if (authAttempts >= 2) {
              finish(new Error(`SIP 注册认证失败（${response.status}），请检查账号、密码和 realm。`));
              return;
            }
            authAttempts += 1;
            cseq += 1;
            const request = buildRequest();
            try {
              digest.signRequest(authContext, request, response, creds);
            } catch (error) {
              finish(new Error(`SIP 注册认证签名失败：${error.message || error}`));
              return;
            }
            send(request);
            return;
          }
          if (response.status >= 200 && response.status < 300) {
            const granted = parseExpires(response, cfg.registerExpiresSeconds);
            if (granted <= 0) {
              finish(new Error('SIP 服务器拒绝了注册有效期（Expires=0）。'));
              return;
            }
            finish(null, granted);
            return;
          }
          if (response.status >= 300) {
            finish(new Error(`SIP 注册失败：${response.status} ${response.reason || ''}`.trim()));
          }
        };
        timer = setTimeout(
          () => finish(new Error(
            `SIP 注册超时（${cfg.registerTimeoutMs}ms）：请检查 ${cfg.server}:${cfg.port} 的 UDP 可达性和账号。`,
          )),
          cfg.registerTimeoutMs,
        );
        send(buildRequest());
      });

      this._registration = {
        registered: true,
        expiresAt: Date.now() + expires * 1000,
      };
      this._scheduleRegisterRefresh(expires);
    })().finally(() => {
      this._registering = null;
    });
    return this._registering;
  }

  _clearRegisterTimer() {
    if (this._registerTimer) {
      clearTimeout(this._registerTimer);
      this._registerTimer = null;
    }
  }

  _scheduleRegisterRefresh(expiresSeconds) {
    this._clearRegisterTimer();
    const refreshMs = Math.max(5000, Math.floor(expiresSeconds * 1000 * 0.8));
    const signature = this._stackSignatureValue;
    this._registerTimer = setTimeout(async () => {
      if (this._disposed || this._stackSignatureValue !== signature) {
        return;
      }
      try {
        if (!this.config.register) {
          return;
        }
        await this._register();
      } catch (error) {
        this._registration = null;
        this._log(`SIP 注册续期失败：${error.message || error}`);
      }
    }, refreshMs);
    this._registerTimer.unref?.();
  }

  async _placeCall(target, source, signal, options = {}) {
    // ── 呼叫建立与媒体播放 ──────────────────────────────────────
    // 单次出向 INVITE：带上全部候选编码 → 根据应答选择编码 → 准备对应
    // RTP 编码器 → 按绝对时钟发送媒体 → 可选采集回复 → BYE。
    const cfg = this.config;
    const stack = this._stack;
    if (!stack?.active) {
      throw new Error('SIP 栈未启动。');
    }
    const offeredCodecs = await getOfferCodecs();
    const callId = `${crypto.randomUUID()}@${this._localAddress}`;
    const transportSuffix = `;transport=${cfg.transport}`;
    const callPromise = stack.call(`sip:${target.number}@${cfg.server}:${cfg.port}${transportSuffix}`, {
      callId,
      fromUri: `sip:${cfg.username}@${cfg.server}`,
      credentials: { user: cfg.username, password: this._password },
      headers: { 'user-agent': USER_AGENT },
      offerCodecs: offeredCodecs.map((codec) => ({
        payloadType: codec.payloadType,
        name: codec.name,
        clockRate: codec.clockRate,
        channels: codec.channels,
        fmtp: codec.fmtp,
      })),
    });

    // SipStack 在 call() 内同步创建 Dialog，但 Promise 要等 2xx 应答才
    // resolve。这里先拿到待决 Dialog 引用，超时时才能对其发送 CANCEL。
    const pending = stack.getDialog(callId);
    let endReason = null;
    let resolveEnded;
    const endedPromise = new Promise((resolve) => {
      resolveEnded = resolve;
    });
    if (pending) {
      pending.on('end', (reason) => {
        endReason = reason;
        resolveEnded(reason);
      });
      // 必须监听 error，否则 RTP 会话发出 'error' 事件时会直接抛出异常。
      pending.on('error', (error) => this._log(`SIP 通话错误：${error?.message || error}`));
    }

    let ringTimer;
    let timedOut = false;
    let dialog;
    try {
      dialog = await Promise.race([
        callPromise,
        new Promise((_, reject) => {
          ringTimer = setTimeout(() => {
            timedOut = true;
            if (pending) {
              cancelPendingInvite(stack, pending);
            }
            reject(new Error('SIP_NOTIFY_RING_TIMEOUT'));
          }, cfg.ringTimeoutMs);
        }),
      ]);
    } catch (error) {
      callPromise.catch(() => {});
      if (timedOut) {
        // 给 CANCEL 一点时间到达服务器，然后强制清理内存中的 SIP 状态，
        // 确保迟到的 200 OK 无法再启动音频播放。
        await delay(150);
        if (pending && pending.state !== 'ended') {
          await this._stopStack();
        }
        throw new Error(`SIP 电话在 ${Math.round(cfg.ringTimeoutMs / 1000)} 秒内无人接听，已取消呼叫。`);
      }
      throw new Error(describeSipFailure(error));
    } finally {
      clearTimeout(ringTimer);
    }

    const answeredAt = new Date().toISOString();
    if (signal?.aborted) {
      await this._safeBye(dialog);
      throw new Error('通知已取消。');
    }
    const audioMedia = remoteAudioMedia(dialog);
    const selectedCodec = selectCodecFromAnswer(audioMedia, offeredCodecs);
    if (!selectedCodec) {
      await this._safeBye(dialog);
      const answerFormats = Array.isArray(audioMedia?.fmt) ? audioMedia.fmt.join(', ') : '无';
      throw new Error(`对方没有接受本次提供的音频编解码器（应答 payload type：${answerFormats}）。`);
    }
    const rtp = dialog.rtpSession;
    if (!rtp) {
      await this._safeBye(dialog);
      throw new Error('SIP 200 应答没有建立 RTP 音频会话。');
    }
    // 有些 PBX 在 SDP 连接行里填 0.0.0.0 并依赖对称 RTP。我方先发流时，
    // 先把初始目标设为信令对端地址。
    if (!rtp.remoteAddress || rtp.remoteAddress === '0.0.0.0') {
      rtp.remoteAddress = cfg.server;
    }
    if (!rtp.remotePort) {
      await this._safeBye(dialog);
      throw new Error('SIP 200 应答中没有可用的音频端口。');
    }
    rtp.payloadType = selectedCodec.payloadType;
    if (cfg.srtp) {
      try {
        enableSrtp(dialog);
      } catch (error) {
        await this._safeBye(dialog);
        throw new Error(`SRTP 协商失败：${error.message || error}`);
      }
    }

    if (cfg.speakDelayMs > 0) {
      await delay(cfg.speakDelayMs);
    }
    if (dialog.state !== 'active' || endReason) {
      throw new Error('通话在开始播放前已结束。');
    }

    const captureEnabled = options.capture === true;
    const maxRounds = Number.isInteger(options.maxRounds) && options.maxRounds > 0
      ? options.maxRounds
      : 1;
    let currentSource = source;
    let codecRuntime = null;
    let roundIndex = 0;
    let lastReply = null;
    const rounds = [];

    try {
      while (currentSource) {
        roundIndex += 1;
        try {
          codecRuntime = await buildCodecRuntime(selectedCodec, currentSource.rawPcm, currentSource.sampleRate);
        } catch (error) {
          throw new Error(`无法准备 ${selectedCodec.displayName} 音频：${error.message || error}`);
        }
        rtp.codec = codecRuntime.codec;
        const audioMs = pcmDurationMs(codecRuntime.pcm, selectedCodec.pcmRate);
        let playTimer;
        try {
          const outcome = await Promise.race([
            sendPacedAudio(rtp, codecRuntime.pcm).then(() => ({ kind: 'done' })),
            endedPromise.then((reason) => ({ kind: 'ended', reason })),
            new Promise((resolve) => {
              playTimer = setTimeout(() => resolve({ kind: 'timeout' }), audioMs + 4000);
            }),
          ]);
          if (outcome.kind === 'ended') {
            throw new Error('对方在语音播放完成前挂断，通知可能未完整播放。');
          }
          if (outcome.kind === 'timeout') {
            throw new Error('等待语音播放完成超时。');
          }
        } finally {
          clearTimeout(playTimer);
        }
        if (dialog.state !== 'active' || endReason) {
          throw new Error('通话在语音播放完成前结束，通知可能未完整播放。');
        }

        lastReply = null;
        if (captureEnabled) {
          lastReply = await captureReply(dialog, cfg, signal, endedPromise, codecRuntime.capture);
        }
        // 在等待较慢的 STT/LLM 之前先释放编码器/解码器，降低资源占用。
        try {
          codecRuntime.close();
        } catch {
          // 编解码器清理失败不能把已完成的一轮变成失败。
        }
        codecRuntime = null;

        const round = {
          index: roundIndex,
          audioMs,
          replyPcm8k: lastReply?.pcm8k,
          replyAudioMs: lastReply?.audioMs ?? 0,
          speechDetected: lastReply?.speechDetected ?? false,
          listenEndedReason: lastReply?.reason ?? null,
        };
        rounds.push(round);

        if (typeof options.onReply === 'function') {
          const next = await options.onReply(round);
          if (next && next.nextSource) {
            if (roundIndex >= maxRounds) {
              throw new Error(`电话对话最多 ${maxRounds} 轮，但调用方仍要求下一轮。`);
            }
            if (dialog.state !== 'active' || endReason) {
              throw new Error('对方已挂断，无法继续下一轮播报。');
            }
            if (!next.nextSource.rawPcm?.length) {
              throw new Error('下一轮没有可播放的语音数据。');
            }
            currentSource = next.nextSource;
            continue;
          }
        }
        break;
      }
    } finally {
      if (codecRuntime) {
        try {
          codecRuntime.close();
        } catch {
          // 编解码器清理失败不能把已完成的通话变成失败。
        }
      }
      if (cfg.hangupDelayMs > 0) {
        await delay(cfg.hangupDelayMs);
      }
      await this._safeBye(dialog);
    }

    const sentPackets = dialog.getStats?.()?.rtp?.packetsSent ?? null;
    const audioMs = rounds.reduce((total, round) => total + round.audioMs, 0);
    return {
      callId,
      answeredAt,
      audioCodec: selectedCodec.displayName,
      audioCodecId: selectedCodec.id,
      audioMs,
      rtpPacketsSent: sentPackets,
      replyPcm8k: lastReply?.pcm8k,
      replyAudioMs: lastReply?.audioMs ?? 0,
      speechDetected: lastReply?.speechDetected ?? false,
      listenEndedReason: lastReply?.reason ?? null,
      rounds: rounds.map(({ replyPcm8k: _pcm, ...round }) => round),
    };
  }

  async _safeBye(dialog) {
    if (!dialog || dialog.state === 'ended') {
      return;
    }
    try {
      await withTimeout(dialog.bye(), this.config.hangupWaitMs, '挂断等待超时。');
    } catch (error) {
      this._log(`SIP 挂断未收到确认：${error.message || error}`);
      if (dialog.state !== 'ended') {
        try {
          // 固定版本库的内部方法：对端始终不回应 BYE 时，停止 RTP 并把该
          // Dialog 从 SIP 栈的活动集合中摘除。
          dialog._end('local-bye-timeout');
        } catch {
          // Dialog 可能已经被移除了。
        }
      }
    }
  }

  async _stopStack() {
    this._clearRegisterTimer();
    this._registration = null;
    const stack = this._stack;
    this._stack = null;
    this._stackSignatureValue = '';
    if (!stack) {
      return;
    }
    try {
      await withTimeout(stack.stop(), 3000, 'SIP 栈停止超时。');
    } catch (error) {
      this._log(`停止 SIP 栈时出错：${error.message || error}`);
      try {
        stack._instance?.destroy();
      } catch {
        // 尽力而为的兜底清理。
      }
    }
  }

  async dispose() {
    this._disposed = true;
    this._clearRegisterTimer();
    await withTimeout(this._stopStack(), 2500, 'SIP 栈关闭超时。').catch(() => {});
  }
}
