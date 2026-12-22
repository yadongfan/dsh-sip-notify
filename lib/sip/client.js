// 最小化的 SIP 通知器（SIP UAC）。
//
// 职责与范围
// SipNotifier 只负责一次出向 SIP 电话的传输侧：可选 REGISTER、带 Digest 认
// 证的 INVITE、SDP 编解码与 SDES-SRTP 协商、把调用方给定的 PCM 编码成 RTP
// 定时播放、按需收音（单轮回复或同一通对话内多轮播放/收音），最后发送
// BYE。它不知道选项、提示词、STT/LLM 模型或业务判定，这些都由
// DialogueService 或工具层处理。不处理入站呼叫、DTMF、持久化、排队或自
// 动重拨；所有会话状态都在内存中，dispose() 后释放。
//
// 生命周期与单通并发闸门
// - notify()/converse() 都进入 _runCall()。入口先同步检查 _disposed/_busy
//   并校验参数与取消信号，随后在同一个无 await 的同步段里置 _busy，之后才
//   允许读取密码、起栈、注册与拨号；finally 中无条件复位 _busy。因此所有
//   电话共用同一闸门：同一时刻最多一通外呼，忙时立刻报错而不排队，任何
//   抛错路径都不会泄漏忙标志。
// - 配置通过 getConfig() 每次调用重新读取（volatile）。收件人、文案、识别
//   开关、speakDelayMs、hangupDelayMs、hangupWaitMs 等业务参数下次操作即
//   生效，不会因此重建连接。
// - 建栈参数记录在 _stackSignatureValue 中：_ensureReady() 比较当前
//   _stackSignature()，不一致就先 _stopStack() 再 _startStack()，旧栈上的
//   注册随栈作废。签名包含 server/port、username、密码哈希、transport、
//   srtp、localPort、publicAddress、rtpPortMin/rtpPortMax、ringTimeoutMs 与
//   TLS 字段，具体原因见 _stackSignature()。
// - _starting 合并并发的 _startStack() 调用；_registering 合并并发的
//   _register() 调用。栈可用性同时检查 _stack 与 active。
// - dispose() 先置 _disposed，再清续期定时器并限时停栈；此后预检与呼叫都
//   报“插件已卸载”。卸载时正在 await 的栈启动会在恢复后自停，不会挂到
//   this._stack 上；外部取消或停栈中断呼叫时，由各阶段路径尽力 BYE 并
//   清理资源。
//
// 注册（REGISTER）流程
// - register=true 时直接构造 REGISTER 经 vendor 的 _instance.send 发出；
//   同一次注册交换内 Call-ID 与 From tag 固定，CSeq 从 1 开始。遇到
//   401/407 时用 digest.signRequest 基于共享 authContext 签名后重试，最多
//   两次认证重试；每次重试都用 buildRequest() 生成干净请求并带上递增后的
//   CSeq。发送同步抛错、签名失败、非 2xx、Expires<=0 与 registerTimeoutMs
//   超时都会拒绝本次注册。
// - 2xx 后按响应授予的 Expires（缺失时回退请求值）记录 expiresAt，并在约 80%（最少 5 秒）
//   后由 _scheduleRegisterRefresh() 续期。续期定时器捕获调度时的栈签名：
//   触发时若已 dispose、栈签名已变或 register 已关闭则安静退出，避免旧栈
//   的定时器去注册新栈；续期失败会清空 _registration 并记日志，下一次
//   _ensureReady() 再执行完整注册。register=false 时清定时器并丢弃注册
//   状态。同一时刻只跑一个 _register() Promise。
//
// 呼叫、媒体与多轮收音（INVITE）流程
// - _placeCall() 先用 getOfferCodecs() 取可用编码（可能瞬时探测 ffmpeg
//   G.722），再以自定义 callId 调 stack.call() 发起 INVITE，带上 fromUri、
//   Digest 凭据与 offerCodecs。SipStack 在 call() 内同步创建 Dialog，而
//   Promise 要等 2xx 才 resolve；这里趁等待时用 stack.getDialog(callId) 取
//   待决 Dialog 并监听 end/error，才能在无应答时发 CANCEL。
// - 振铃阶段与 ringTimeoutMs 竞速。超时后置 timedOut，对未结束的待决
//   Dialog 调 cancelPendingInvite() 尽力发送 CANCEL，等 150ms 让 CANCEL
//   有机会先到；若 Dialog 仍未 ended，则 _stopStack() 强制清掉内存中的
//   SIP/RTP 状态，防止迟到的 200 OK 再启动播放并泄漏资源。ringTimer 在
//   finally 中清理；超时后仍挂在原 callPromise 上的拒绝被空 catch 吞掉。
//   其它呼叫失败经 describeSipFailure() 转成中文说明。
// - 收到 2xx 后：若外部 signal 已 abort，先尽力 BYE 再报取消；从
//   remoteAudioMedia(dialog) 的音频媒体格式按对端 payload type 顺序选第一
//   个双方都支持的编码，选不出则 BYE 并报错；rtpSession 必须存在，若
//   remoteAddress 为空或 0.0.0.0 则按对称 RTP 假设回退到 cfg.server，
//   remotePort 必须有；随后设置 rtp.payloadType。cfg.srtp 为真时在选定编
//   码后调用 enableSrtp()，校验应答为 RTP/SAVP 且有可用 SDES crypto 行，
//   并装好出向保护/入向解保护钩子；失败则 BYE 并报“SRTP 协商失败”。
// - 播放前按 speakDelayMs 等待并再次确认 Dialog 仍 active 且未收到 end。
//   每轮：buildCodecRuntime(selectedCodec, rawPcm, sampleRate) 准备运行时，
//   绑定 rtp.codec 后由 sendPacedAudio() 按 20ms 节拍发送；播放与
//   endedPromise、audioMs+4000ms 兜底超时竞速，提前挂断或超时都抛错。
//   capture=true 时调用 captureReply() 收音（VAD、尾部静音与 G.722 收尾解
//   码由媒体层负责）。在等待可能较慢的 onReply（STT/LLM）之前先 close()
//   编解码器；记录不含原始 replyPcm8k 字节的 round；仅当 onReply 返回带
//   nextSource 的对象、未超过 maxRounds、对端未挂断且新音频非空时，才在同
//   一 Dialog 继续下一轮，否则结束循环。converse() 保证传入正整数轮数，
//   _placeCall() 在未指定时按单轮处理。
// - 无论成功还是抛错，finally 都关闭残留的 codecRuntime（清理失败不覆盖
//   原错误或结果）、按 hangupDelayMs 延迟后调用 _safeBye() 尽力 BYE。
//   _safeBye() 跳过已 ended/不存在的 Dialog，否则以 hangupWaitMs 等待
//   dialog.bye()；超时或失败时记日志，并在 Dialog 仍未 ended 时调用固定
//   版本库的内部方法 dialog._end('local-bye-timeout')，停止 RTP 并把它移
//   出活动集合；BYE 失败不会改写呼叫结果或原始错误。
// - 返回值在 BYE 后汇总：callId、answeredAt、编码名/ID、各轮 audioMs 之
//   和、dialog.getStats().rtp.packetsSent（统计不可用为 null）、最后一轮
//   的回复 PCM/时长/是否检测到语音/收音结束原因，以及剥掉原始 PCM 的
//   rounds 概要；顶层 replyPcm8k 留给上层在挂断后识别转写。
//
// 关键不变量
// - 只有 _runCall() 设置/释放 _busy，且置位前没有 await；所有公开电话入
//   口都经由它，不能在别处并行拨号。
// - 密码只从配置/密码文件/DSH 凭据/环境变量读取，不写入日志；签名中用
//   SHA-256 哈希感知密码变化而不暴露明文。
// - 取消、无人接听、编解码/SRTP/RTP 协商失败、提前挂断、onReply 越界或
//   异常都向上抛出；已建立 Dialog 的失败路径必须先尽力 BYE，超时未结束
//   的 INVITE 要 CANCEL 并视情况停栈。
// - 编解码器清理、BYE 确认失败、停栈兜底失败都不应吞掉或改写主流程结
//   果；只有主流程成功才返回通话概要。
// - 不排队、不重拨、不持久化；无入站呼叫与 DTMF。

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
// vendor 的 SIP 模块是修改过的 CommonJS 副本，只能经 createRequire 加载。
const sip = require('../../vendor/vexyl-sip/sip.js');
const digest = require('../../vendor/vexyl-sip/digest.js');
const { SipStack } = require('../../vendor/vexyl-sip/stack.js');

const USER_AGENT = 'dsh-sip-notify/0.1.0';

export class SipNotifier {
  /**
   * 创建一个通知器并初始化内存状态；不创建 SIP 栈、不读取密码或配置文件。
   * @param {object} options 构造选项。
   * @param {object} [options.config] 未提供 getConfig 时使用的静态配置。
   * @param {() => object} [options.getConfig] 每次读取实时配置的函数；优先于 config，保证 volatile 配置即时生效。
   * @param {(message: string) => void} [options.log] 诊断日志回调，默认丢弃。
   * @sideEffect 只保存回调和重置内部引用，不发起 I/O 或网络活动。
   */
  constructor({ config, getConfig, log = () => {} }) {
    // getConfig 优先，保证每次操作重新读取 volatile 配置；未提供时退回静态 config。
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

  /**
   * 当前是否已有电话占用单通并发闸门。
   * @returns {boolean} _busy 的当前值。
   * @remarks 仅供预检、审批桥或日志观察，不能替代 _runCall() 内的同步检查与置位。
   */
  get busy() {
    return this._busy;
  }

  /**
   * 读取调用时刻的实时配置对象。
   * @returns {object} getConfig() 的返回值（未提供时返回静态 config）。
   */
  get config() {
    return this._getConfig();
  }

  // ── 公开接口：预检 ────────────────────────────────────────────
  // 校验别名、忙状态与密码可读性；真正的语音合成由调用方在通过预检后进行。
  /**
   * 拨号前预检：确认未卸载、闸门空闲、别名已登记且密码可读。通过后调用方
   * 才合成语音；本方法不占用 _busy，真正的并发保护仍由 _runCall() 完成。
   * @param {string} [requestedAlias] 已登记的收件人别名；省略时由 resolveTarget() 回退默认收件人。
   * @returns {Promise<void>} 预检通过时 resolve。
   * @throws {Error} 插件已卸载、已有电话进行、别名未登记或密码无法读取时抛出。
   * @sideEffect 可能读取密码文件、凭据服务或环境变量；不拨号、不建栈、不改变忙标志。
   */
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

  /**
   * 按 password → passwordFile → DSH 凭据(passwordRef) → 启动环境变量
   * (passwordRef) 的优先级解析 SIP 密码；每次调用重新读取 volatile 配置，
   * 不缓存结果。
   * @returns {Promise<string>} 用于本地 SIP 认证的密码明文，不会写入日志。
   * @throws {Error} 密码文件不可读/为空、DSH 凭据解析失败或所有来源都缺失时抛出；错误文案不回显密码。
   * @sideEffect 可能读取文件、调用凭据提供者并访问 process.env。
   */
  async _readPassword() {
    const cfg = this.config;
    if (cfg.password) {
      return cfg.password;
    }
    if (cfg.passwordFile) {
      try {
        const raw = await fs.readFile(cfg.passwordFile, 'utf8');
        // 只剥掉文件末尾换行，保留密码本身可能包含的其他字符。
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
    // 最后兜底继承的启动环境变量，变量名即配置里的 passwordRef。
    const environmentValue = process.env[cfg.passwordRef];
    if (environmentValue) {
      return environmentValue;
    }
    throw new Error(
      '缺少 SIP 密码：请在插件配置中填写 password，或配置 passwordFile，'
        + `或把密码存入 DSH 凭据/环境变量 ${cfg.passwordRef}。`,
    );
  }

  /**
   * 注入 DSH 凭据提供者（Host 装配时传入读取 credentials 服务的 thunk），
   * 供 _readPassword() 在配置与密码文件之后查询 passwordRef。
   * @param {Function|undefined} provider 返回 credentials 服务（含可选 resolve(ref) 方法）的函数，或 undefined。
   * @returns {void}
   * @sideEffect 覆盖已有 provider；不会立即读取凭据。
   */
  setCredentialsProvider(provider) {
    this._credentialsProvider = provider;
  }

  /**
   * 所有外呼的唯一入口与并发闸门：同步校验参数后置 _busy，再读取密码、确
   * 保栈与注册就绪并执行 _placeCall()；finally 无条件释放忙标志。
   * @param {object} target 已解析的收件人目标 { alias, number }。
   * @param {Uint8Array|{ rawPcm: Uint8Array, sampleRate: number }} audio PCM 源；裸 Uint8Array 按 8kHz s16le PCM 解释。
   * @param {AbortSignal} [signal] 外部取消信号；调用前已 abort 时直接拒绝。
   * @param {object} [options] 传给 _placeCall() 的选项（capture/onReply/maxRounds）。
   * @returns {Promise<object>} 通话概要，字段见 _placeCall() 的返回值。
   * @throws {Error} 已卸载、忙、目标/音频/采样率无效、已取消，或密码、起栈、注册、呼叫任一阶段失败时抛出。
   * @sideEffect 置位/复位 _busy，读写注册与栈状态，可能触发网络注册和完整呼叫。
   */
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
    // 裸字节按 8kHz s16le PCM 解释，供只传 PCM 的调用路径使用。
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
    // 拨号前先看外部取消，避免已取消的请求进入建栈/注册等副作用。
    if (signal?.aborted) {
      throw new Error('通知已取消。');
    }

    // 闸门在第一个 await 之前同步置位，覆盖后续全部异步阶段；任何失败由
    // finally 复位，防止把通知器永久锁死。
    this._busy = true;
    try {
      // 密码与配置都按本次操作重新读取；_ensureReady() 负责按签名复用或
      // 重建栈，并在 register=true 时补注册。
      this._password = await this._readPassword();
      await this._ensureReady();
      return await this._placeCall(target, source, signal, options);
    } finally {
      // 无论成功、取消还是抛错都释放单通闸门。
      this._busy = false;
    }
  }

  /**
   * 单向通知入口：播放（可选收音）一段音频。capture 未显式给出时按当前
   * recognizeSpeech 决定，显式 true/false 优先；配置每次调用重新读取。
   * @param {object} target 收件人目标。
   * @param {Uint8Array|{ rawPcm: Uint8Array, sampleRate: number }} audio PCM 音频源。
   * @param {AbortSignal} [signal] 取消信号。
   * @param {{ capture?: boolean }} [options] 是否在播放后收音。
   * @returns {Promise<object>} 通话概要（同 _runCall()）。
   * @throws {Error} 继承 _runCall() 的全部错误。
   */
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
  /**
   * 在同一通 SIP 对话内执行 1..maxRounds 轮“播放→收音”：首段播放后调用
   * onReply(round)，仅当它返回含 nextSource 的对象、轮次未满且对端未挂断
   * 时，才在同一 Dialog 继续播放下一段。
   * @param {object} target 收件人目标。
   * @param {Uint8Array|{ rawPcm: Uint8Array, sampleRate: number }} audio 首轮音频源。
   * @param {AbortSignal} [signal] 取消信号。
   * @param {{ onReply: (round: object) => ({ nextSource?: object } | void | Promise<{ nextSource?: object } | void>), maxRounds?: number }} options 每轮回调与轮数上限（正整数，默认 2）。
   * @returns {Promise<object>} 通话概要，包含每轮概要与最后一轮回复。
   * @throws {Error} onReply 非函数、maxRounds 非正整数、超轮次仍要求继续、对端已挂断或下一轮音频为空时抛出；也传播 onReply 的异常与 _runCall() 的错误。
   * @sideEffect 占用并发闸门并执行一通 SIP 对话；不额外拨号。
   */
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

  /**
   * 确保 SIP 栈与（register=true 时）注册可用：建栈签名变化时先停旧栈；
   * 栈不存在或非 active 时启动；register=false 时清续期并丢弃注册；否则
   * 在尚未注册时发起注册（并发调用共享 _registering）。
   * @returns {Promise<void>} 栈与所需注册就绪后 resolve。
   * @throws {Error} _startStack() 或 _register() 失败时向上抛出。
   * @sideEffect 可能停止/启动栈、清注册定时器与状态、发送 REGISTER。
   */
  async _ensureReady() {
    const cfg = this.config;
    // 本地端口、传输方式、TLS 身份、RTP 端口等建栈参数一旦变化，旧栈和
    // 注册状态都不再可用；在发下一次呼叫前先重建，避免新配置配旧连接。
    if (this._stack && this._stackSignatureValue !== this._stackSignature()) {
      await this._stopStack();
    }
    if (!this._stack || !this._stack.active) {
      // 栈缺失或不活跃（例如上次超时被停掉）时重建；_starting 会合并并发请求。
      await this._startStack();
    }
    if (!cfg.register) {
      // 关闭 REGISTER 时停止续期，也不复用之前建立的注册。
      this._clearRegisterTimer();
      this._registration = null;
      return;
    }
    if (!this._registration?.registered) {
      // 未注册或上次续期失败时补注册；单个注册尝试在 _register() 内共享。
      await this._register();
    }
  }

  // 只包含需要重建 SIP 栈（或重新注册）才能生效的字段；通知对象、文案、
  // 识别与超时等纯业务配置不需要重建连接。
  /**
   * 计算决定是否重建 SIP 栈的配置签名（JSON 字符串）。业务字段（收件人、
   * 文案、识别、延迟与挂断等待等）故意不纳入，避免无关改动打断连接；
   * ringTimeoutMs 纳入是因为建栈时它被换算成栈内 ringTimeLimit/timerB 两个
   * 计时器。密码只以 SHA-256 哈希参与，避免明文留在签名中。
   * @param {string} [password] 参与签名的密码；默认使用本次已读取并缓存的 _password。
   * @returns {string} 规范化 JSON 签名；与 _stackSignatureValue 不同即需重建栈。
   * @sideEffect 无；每次调用重新读取 config。TLS 文件只记路径，不读取内容。
   */
  _stackSignature(password = this._password) {
    const cfg = this.config;
    // 密码只以哈希参与签名，既能感知凭据变化又不把明文留在比较字符串里。
    const passwordHash = crypto.createHash('sha256').update(String(password ?? '')).digest('hex');
    return JSON.stringify({
      // 远端地址/端口、账号、密码与传输方式变化后必须重建套接字与认证上下文。
      server: cfg.server,
      port: cfg.port,
      username: cfg.username,
      passwordHash,
      transport: cfg.transport,
      srtp: cfg.srtp,
      // 本地绑定端口、对外宣告地址与 RTP 端口范围在创建套接字/监听时固定。
      localPort: cfg.localPort,
      publicAddress: cfg.publicAddress,
      rtpPortMin: cfg.rtpPortMin,
      rtpPortMax: cfg.rtpPortMax,
      // 振铃超时被换算进 SipStack 的多个内部计时器，建栈后不能热改。
      ringTimeoutMs: cfg.ringTimeoutMs,
      // TLS 校验、证书身份与文件路径只影响建栈时的 TLS 客户端选项。
      tlsVerify: cfg.tlsVerify,
      tlsCaFile: cfg.tlsCaFile,
      tlsServerName: cfg.tlsServerName,
      tlsCertFile: cfg.tlsCertFile,
      tlsKeyFile: cfg.tlsKeyFile,
    });
  }

  // ── SIP 栈生命周期 ────────────────────────────────────────────
  /**
   * 启动单并发 SIP 栈：校验 server/username，解析本机 IPv4（publicAddress
   * 优先，否则探测到服务器的路由源地址），按 transport 组装 UDP/TCP/TLS
   * 客户端选项，构造 SipStack 并等待 start()。
   * @returns {Promise<void>} 启动成功并记录 _stack/_stackSignatureValue/_localAddress 后 resolve。
   * @throws {Error} 缺少 server/username、无法确定本机地址、TLS 选项读取失败、栈启动失败或启动期间插件被卸载时抛出；启动失败会尽力停止已建栈再包装错误。
   * @sideEffect 同一时刻只允许一次启动（_starting 去重）；重置 _registration；若启动完成时已 dispose 则立即停栈。
   */
  async _startStack() {
    if (this._starting) {
      return this._starting;
    }
    // 用 _starting 串行化并发启动；闭包末尾的 finally 在成功/失败后都清空它。
    this._starting = (async () => {
      const cfg = this.config;
      if (!cfg.server || !cfg.username) {
        throw new Error('SIP 通知缺少 server 或 username 配置。');
      }
      const password = this._password || await this._readPassword();
      const signature = this._stackSignature(password);
      // 显式 publicAddress 优先；否则按到 SIP 服务器的路由探测本机源地址，
      // 多网卡/VPN 场景下比任选第一个网卡可靠。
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
      // maxConcurrentCalls: 1 在 vendor 栈层再次限制并发；ringTimeLimit 与
      // timerB 基于 ringTimeoutMs 派生（cancelTimeout 固定 2000），因此
      // 修改 ringTimeoutMs 必须重建栈才能生效。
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
          // 栈内部错误统一走注入的 log 回调，与插件其余日志保持同一出口。
          error: (error) => this._log(`SIP 栈错误：${error?.message || error}`),
        },
      });
      // 监听栈级 error 事件，防止异步错误无人接收导致进程异常退出。
      stack.on('error', (error) => this._log(`SIP 栈错误：${error?.message || error}`));
      try {
        await stack.start();
      } catch (error) {
        // start() 失败时尽力释放已经创建的套接字/定时器，再抛出可读错误。
        try {
          await stack.stop();
        } catch {
          // 启动失败后的尽力清理。
        }
        throw new Error(`启动 SIP 栈失败：${error.message || error}`);
      }
      // start() 期间插件可能被卸载：不能把新栈挂到实例上，立即停止并失败。
      if (this._disposed) {
        await stack.stop();
        throw new Error('SIP 通知插件已卸载。');
      }
      // 成功后才发布栈与签名，并清空旧注册（新栈需要重新 REGISTER）。
      this._stack = stack;
      this._stackSignatureValue = signature;
      this._localAddress = localAddress;
      this._registration = null;
    })().finally(() => {
      // 无论启动成功与否都释放 _starting，允许后续调用重试。
      this._starting = null;
    });
    return this._starting;
  }

  // ── 注册与续期 ──────────────────────────────────────────────
  // REGISTER 独立于具体呼叫：成功后在过期前自动刷新；并发调用共享同一
  // 个进行中的 Promise，避免重复注册。
  /**
   * 发送一次带 Digest 认证的 REGISTER（401/407 最多重试两次），解析响应
   * 中的 Expires 并记录 _registration、安排 80% 续期。并发调用共享同一个
   * _registering Promise，避免重复注册。
   * @returns {Promise<void>} 注册成功并调度续期后 resolve。
   * @throws {Error} 栈未启动、密码不可读、发送/签名失败、认证重试耗尽、服务器返回 >=300、Expires<=0 或 registerTimeoutMs 超时时抛出。
   * @sideEffect 发送 SIP REGISTER，可能更新 _password 与 _registration，并设置 _registerTimer。
   */
  async _register() {
    if (this._registering) {
      return this._registering;
    }
    // 整个注册交换（含认证重试）封装在一个 Promise 内；finally 负责释放去重句柄。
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
      // 同一次注册交换内 Call-ID 与 From tag 固定，认证重试复用它们并只递增
      // CSeq，服务器才能把重试识别为同一个注册事务链。
      const callId = `${crypto.randomUUID()}@${this._localAddress}`;
      const tag = crypto.randomBytes(6).toString('hex');
      const aor = `sip:${cfg.username}@${cfg.server}`;
      const contact = `sip:${cfg.username}@${this._localAddress}:${cfg.localPort}`
        + (cfg.transport === 'udp' ? '' : transportSuffix);

      // 初始请求与所有认证重试共用同一个总超时器；resolve 值是解析出的有效期（秒）。
      const expires = await new Promise((resolve, reject) => {
        let settled = false;
        let cseq = 1;
        let authAttempts = 0;
        let authContext = {};
        let timer;
        // finish：用 settled 保证 Promise 只结算一次并清理总超时器，迟到的响应/异常会被忽略。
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
        // buildRequest：每次发送都生成全新的 REGISTER（含递增后的 CSeq），
        // 不携带上次签出的 Authorization，避免重试时复用过期的头。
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
        // send：把 instance.send 的同步异常收口到 finish；否则发送失败只能干等超时。
        const send = (request) => {
          try {
            instance.send(request, onResponse);
          } catch (error) {
            finish(new Error(`SIP 注册发送失败：${error.message || error}`));
          }
        };
        // onResponse：处理 401/407 质询、2xx 成功与 >=300 失败；已结算后的响应全部忽略。
        const onResponse = (response) => {
          if (settled) {
            return;
          }
          if (response.status === 401 || response.status === 407) {
            // 401 对应 WWW-Authenticate、407 对应 Proxy-Authenticate；
            // signRequest 依据质询把凭据写入新请求。最多两次重试：每次递增
            // CSeq，同一 authContext 上递增 nonce-count；超过后报认证失败，
            // 避免错误凭据导致无限 401 循环。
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
            // 2xx 才算注册成功；从响应头/Contact 参数解析授予的 Expires，缺失或非正数
            // 时回退请求值，解析结果 <=0 视为拒绝。
            const granted = parseExpires(response, cfg.registerExpiresSeconds);
            if (granted <= 0) {
              finish(new Error('SIP 服务器拒绝了注册有效期（Expires=0）。'));
              return;
            }
            finish(null, granted);
            return;
          }
          // 其余 >=300 是最终失败；1xx 暂不处理，继续等最终响应或总超时。
          if (response.status >= 300) {
            finish(new Error(`SIP 注册失败：${response.status} ${response.reason || ''}`.trim()));
          }
        };
        // 总超时覆盖初始请求与所有认证重试，防止网络静默时一直挂起注册调用。
        timer = setTimeout(
          // 到点仍未结算即判总超时；finish 会清理计时器并保证只结算一次。
          () => finish(new Error(
            `SIP 注册超时（${cfg.registerTimeoutMs}ms）：请检查 ${cfg.server}:${cfg.port} 的 UDP 可达性和账号。`,
          )),
          cfg.registerTimeoutMs,
        );
        send(buildRequest());
      });

      // 只有拿到正的授予时长才走到这里；记录过期时刻并按 80% 安排续期。
      this._registration = {
        registered: true,
        expiresAt: Date.now() + expires * 1000,
      };
      this._scheduleRegisterRefresh(expires);
    })().finally(() => {
      // 无论本次注册成功或失败都清空 _registering，下次调用可重新尝试。
      this._registering = null;
    });
    return this._registering;
  }

  /**
   * 清除挂起的注册续期定时器并置空句柄；不修改 _registration。
   * @returns {void}
   * @sideEffect 取消尚未触发的 setTimeout；没有定时器时无操作。
   */
  _clearRegisterTimer() {
    if (this._registerTimer) {
      clearTimeout(this._registerTimer);
      this._registerTimer = null;
    }
  }

  /**
   * 在授予有效期约 80%（最少 5 秒）后尝试续期注册。回调只在定时器仍属于
   * 调度时的栈/凭据（签名未变）、插件未卸载且 register 仍开启时执行；续
   * 期失败会清空 _registration 并记日志，留待下次 _ensureReady() 补注册。
   * @param {number} expiresSeconds 服务器授予的注册有效期（秒）。
   * @returns {void}
   * @sideEffect 重设 _registerTimer；回调触发后可能发送 REGISTER、更新 _registration 并写日志。
   */
  _scheduleRegisterRefresh(expiresSeconds) {
    this._clearRegisterTimer();
    // 在过期前留 20% 余量；5 秒下限避免服务器给极短有效期时密集重试。
    const refreshMs = Math.max(5000, Math.floor(expiresSeconds * 1000 * 0.8));
    // 捕获调度时的栈签名，回调触发时用它识别已经被重建或停止的旧栈。
    const signature = this._stackSignatureValue;
    // 回调捕获调度时的签名：栈已重建、被停掉或插件已卸载时静默退出，
    // 防止旧定时器把新栈/新凭据注册到错误的注册上下文。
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
        // 续期失败时清空注册状态，让下一次 _ensureReady() 重新发起完整注册。
        this._registration = null;
        this._log(`SIP 注册续期失败：${error.message || error}`);
      }
    }, refreshMs);
    // 不阻止 Node 进程退出；真正释放仍依赖 _clearRegisterTimer() 的 clearTimeout。
    this._registerTimer.unref?.();
  }

  /**
   * 完成一次已获授权的外呼：发起 INVITE、处理无人接听时的 CANCEL、校验
   * 200 OK 的编码/RTP/SRTP、逐轮播放与可选收音、通过 onReply 编排多轮，
   * 并在 finally 中关闭编解码器、按 hangupDelayMs 延迟后发送 BYE。
   * @param {object} target 收件人目标（alias/number）。
   * @param {{ rawPcm: Uint8Array, sampleRate: number }} source 首轮 PCM 音频源。
   * @param {AbortSignal} [signal] 外部取消信号。
   * @param {{ capture?: boolean, maxRounds?: number, onReply?: (round: object) => any }} [options] 收音、轮次与回调选项。
   * @returns {Promise<object>} { callId, answeredAt, audioCodec, audioCodecId, audioMs, rtpPacketsSent, replyPcm8k, replyAudioMs, speechDetected, listenEndedReason, rounds }。
   * @throws {Error} 栈未启动、无人接听、呼叫被拒、取消、编码/RTP/SRTP 协商失败、播放中断或超时、多轮约束不满足、onReply 抛错时抛出。
   * @sideEffect 发送 INVITE/CANCEL/BYE 与 RTP，可能停止 SIP 栈；返回前尽力完成挂断。
   */
  async _placeCall(target, source, signal, options = {}) {
    // ── 呼叫建立与媒体播放 ──────────────────────────────────────
    // 单次出向 INVITE：带上全部候选编码 → 根据应答选择编码 → 准备对应
    // RTP 编码器 → 按绝对时钟发送媒体 → 可选采集回复 → BYE。
    const cfg = this.config;
    const stack = this._stack;
    if (!stack?.active) {
      throw new Error('SIP 栈未启动。');
    }
    // 先探测本次可报价的编码（G.722 依赖 ffmpeg 能力），报价列表也用于之后匹配应答。
    const offeredCodecs = await getOfferCodecs();
    // 自定义 Call-ID，便于在 call() 的 Promise 仍待决时用 getDialog() 找到对应 Dialog。
    const callId = `${crypto.randomUUID()}@${this._localAddress}`;
    const transportSuffix = `;transport=${cfg.transport}`;
    // 发起 INVITE：From 使用配置账号，SDP 按报价顺序带全部候选编码，Digest 凭据供栈内认证重试。
    const callPromise = stack.call(`sip:${target.number}@${cfg.server}:${cfg.port}${transportSuffix}`, {
      callId,
      fromUri: `sip:${cfg.username}@${cfg.server}`,
      credentials: { user: cfg.username, password: this._password },
      headers: { 'user-agent': USER_AGENT },
      // 只把 vendor 需要的 SDP 字段传给 offer，不带插件内部运行时。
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
    // endedPromise 只在首次 end 时 resolve；播放与收音都借它感知对端挂断。
    const endedPromise = new Promise((resolve) => {
      resolveEnded = resolve;
    });
    if (pending) {
      // 记录挂断原因并唤醒 endedPromise，让正在等待的播放/收音尽快中止。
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
      // 振铃阶段与 ringTimeoutMs 竞速；超时分支会主动取消，不等待 call() 自己失败。
      dialog = await Promise.race([
        callPromise,
        // 独立于 callPromise 的振铃计时器；到点即取消并拒绝 race。
        new Promise((_, reject) => {
          // 到点后标记超时并尽力发 CANCEL；拒绝只是让 race 立刻跳出到 catch。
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
      // 超时后原 callPromise 仍可能迟到 reject；挂空 catch 防止未处理拒绝，
      // 主错误统一由下面的 throw 呈现。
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
    // 2xx 已收到：此后每个失败分支都必须尽力 BYE，避免留下半开的对话。
    if (signal?.aborted) {
      // 收到 2xx 前已被取消时 Dialogue 仍已建立，必须先挂断再报取消。
      await this._safeBye(dialog);
      throw new Error('通知已取消。');
    }
    // 只按应答中的音频媒体行协商：对端 payload type 顺序优先，选不出就 BYE。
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
    // 让 RTP 会话使用协商出的 payload type；编码器对象在每一轮开始时绑定到 rtp.codec。
    rtp.payloadType = selectedCodec.payloadType;
    if (cfg.srtp) {
      // SRTP 依赖已选定的编码与 200 OK 中的 SDES crypto 行；协商失败不能继续发流。
      try {
        enableSrtp(dialog);
      } catch (error) {
        await this._safeBye(dialog);
        throw new Error(`SRTP 协商失败：${error.message || error}`);
      }
    }

    if (cfg.speakDelayMs > 0) {
      // 可选的开场延迟，给对端媒体面一点准备时间；期间对端仍可能挂断。
      await delay(cfg.speakDelayMs);
    }
    // 延迟期间可能已收到 end 事件；真正播放前再确认对话仍为 active。
    if (dialog.state !== 'active' || endReason) {
      throw new Error('通话在开始播放前已结束。');
    }

    // capture 仅在显式 true 时开启（notify() 已按 recognizeSpeech 归一化）；
    // 未传有效 maxRounds 时按单轮处理。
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
          // 每轮按本次音频源和选定编码单独准备运行时；失败时包装成可读错误。
          codecRuntime = await buildCodecRuntime(selectedCodec, currentSource.rawPcm, currentSource.sampleRate);
        } catch (error) {
          throw new Error(`无法准备 ${selectedCodec.displayName} 音频：${error.message || error}`);
        }
        // vendor 的 rtp.js 收发都从 rtp.codec 取编解码器，必须绑定本轮 runtime。
        rtp.codec = codecRuntime.codec;
        // 用编码并对齐后的 PCM 时长估算播放时间，作为下面兜底超时的基准。
        const audioMs = pcmDurationMs(codecRuntime.pcm, selectedCodec.pcmRate);
        let playTimer;
        try {
          // 正常发完、对端挂断、audioMs+4s 兜底超时三者竞速；避免 pacer 卡住无限等待。
          const outcome = await Promise.race([
            // 按 20ms 绝对时钟发完本轮全部 RTP 帧。
            sendPacedAudio(rtp, codecRuntime.pcm).then(() => ({ kind: 'done' })),
            // 对端提前挂断。
            endedPromise.then((reason) => ({ kind: 'ended', reason })),
            // 在标称时长外多留 4 秒；仍发不完就视为异常。
            new Promise((resolve) => {
              playTimer = setTimeout(() => resolve({ kind: 'timeout' }), audioMs + 4000);
            }),
          ]);
          if (outcome.kind === 'ended') {
            // 中途挂断意味着对方可能没听全，按失败上报而不是当作已播放。
            throw new Error('对方在语音播放完成前挂断，通知可能未完整播放。');
          }
          if (outcome.kind === 'timeout') {
            throw new Error('等待语音播放完成超时。');
          }
        } finally {
          clearTimeout(playTimer);
        }
        // sendPacedAudio resolve 与 end 事件可能相邻发生，再查一次状态避免误判成功。
        if (dialog.state !== 'active' || endReason) {
          throw new Error('通话在语音播放完成前结束，通知可能未完整播放。');
        }

        // 每轮重置上一轮回复；未开启收音时保持为空且 speechDetected=false。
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
          // 回调在编解码器释放后执行（可能耗时做 STT/LLM）；若它要求下一轮，
          // 先校验轮次、对话状态与新音频，再在同一 Dialog 继续。
          const next = await options.onReply(round);
          if (next && next.nextSource) {
            if (roundIndex >= maxRounds) {
              // 超过上限时明确报错而不是静默截断，避免调用方误以为下一轮已播放。
              throw new Error(`电话对话最多 ${maxRounds} 轮，但调用方仍要求下一轮。`);
            }
            if (dialog.state !== 'active' || endReason) {
              // 等待回调期间对端可能已经挂断，不能再开始下一轮。
              throw new Error('对方已挂断，无法继续下一轮播报。');
            }
            if (!next.nextSource.rawPcm?.length) {
              // 空音频无法播放，直接报错而不是空转一轮。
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
        // 准备或播放中途抛错时补一次 runtime 清理；清理异常不能覆盖原始错误。
        try {
          codecRuntime.close();
        } catch {
          // 编解码器清理失败不能把已完成的通话变成失败。
        }
      }
      if (cfg.hangupDelayMs > 0) {
        // 播放/收音结束后到发 BYE 前的可配置等待，给对端留出收完尾音的余量。
        await delay(cfg.hangupDelayMs);
      }
      // 无论成功、取消还是失败都尽力 BYE；_safeBye() 自身不抛出，只记日志。
      await this._safeBye(dialog);
    }

    // 从 vendor 栈读取实际发出的 RTP 包数；统计不可用时为 null。
    const sentPackets = dialog.getStats?.()?.rtp?.packetsSent ?? null;
    // 汇总所有已发轮次的标称音频时长；下面返回的 rounds 还要剥掉原始 PCM。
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
      // 最后一轮 PCM 已由顶层 replyPcm8k 返回；每轮概要不再复制原始字节。
      rounds: rounds.map(({ replyPcm8k: _pcm, ...round }) => round),
    };
  }

  /**
   * 尽力发送 BYE：Dialog 不存在或已 ended 时直接返回；否则在 hangupWaitMs
   * 内等待 dialog.bye()，超时或抛错时记录日志并在仍未 ended 时调用 vendor
   * 内部 _end('local-bye-timeout') 强制停止 RTP、把对话移出活动集合。
   * @param {object | null | undefined} dialog 待挂断的 SIP Dialog。
   * @returns {Promise<void>} 不因挂断失败而 reject。
   * @sideEffect 可能发送 BYE、记录日志、调用 dialog._end() 修改本地对话状态。
   */
  async _safeBye(dialog) {
    if (!dialog || dialog.state === 'ended') {
      return;
    }
    try {
      // 限制 BYE 的等待时间，避免对端不回应时收尾永远挂起。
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

  /**
   * 停止并清空当前 SIP 栈：先清注册续期定时器与 _registration，再摘除栈
   * 引用/签名，最后限时 stack.stop()；超时或失败时记日志并尽力调用底层
   * 实例 destroy()。
   * @returns {Promise<void>} 停止或兜底清理后 resolve；不因停栈失败 reject。
   * @sideEffect 清空 _stack/_stackSignatureValue/_registration，停止套接字、定时器与 RTP；之后需要重新 _startStack()。
   */
  async _stopStack() {
    this._clearRegisterTimer();
    this._registration = null;
    // 先摘除引用与签名，防止 stop 期间重入或旧续期定时器误用；即使 stop
    // 失败也不再复用这个栈。
    const stack = this._stack;
    this._stack = null;
    this._stackSignatureValue = '';
    if (!stack) {
      return;
    }
    try {
      // 限时等待正常 stop，避免 vendor 清理挂起阻塞调用方或卸载；超时后走实例级兜底。
      await withTimeout(stack.stop(), 3000, 'SIP 栈停止超时。');
    } catch (error) {
      this._log(`停止 SIP 栈时出错：${error.message || error}`);
      try {
        // 正常 stop 超时/失败时直接销毁底层实例，尽力释放套接字与定时器。
        stack._instance?.destroy();
      } catch {
        // 尽力而为的兜底清理。
      }
    }
  }

  /**
   * 卸载清理：先标记 _disposed 阻止新调用（并让晚到的启动自停），再清续期
   * 定时器并限时停栈。可重复调用；清理失败被吞掉，不阻塞插件卸载。
   * @returns {Promise<void>} 清理尝试结束后 resolve。
   * @sideEffect 置 _disposed，清空栈与注册状态，可能中断进行中的呼叫/注册。
   */
  async dispose() {
    // 先置卸载标志，阻止新调用，也让正在 await 启动的 _startStack() 恢复后自停。
    this._disposed = true;
    this._clearRegisterTimer();
    // 2500ms 是卸载路径的等待上限；超时或错误不抛给宿主，避免阻塞卸载流程。
    await withTimeout(this._stopStack(), 2500, 'SIP 栈关闭超时。').catch(() => {});
  }
}
