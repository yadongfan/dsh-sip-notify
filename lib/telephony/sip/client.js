// SIP 通知与软电话核心（SipNotifier，SIP UAC + 本地入站端点）。
//
// 职责与范围
// SipNotifier 负责 SIP 传输侧：装配后预热并在可选 REGISTER 下维护注册绑定、
// 带 Digest 认证的 INVITE、SDP 编解码与 SDES-SRTP 协商、把调用方给定的 PCM
// 编码成 RTP 定时播放、按需收音（单轮或同一通对话内多轮播放/收音）、
// CANCEL/BYE 收尾，以及实时软电话的入站 INVITE/MESSAGE、实时外呼、挂断与
// SIP MESSAGE。它不知道选项、提示词、STT/LLM 模型或业务判定，这些由
// DialogueService 或工具层处理。不持久化、不排队；仅 register=true 的呼叫
// 在服务器以 403 拒绝时重新注册后重试一次，不因业务失败自动重拨。所有会话
// 状态都在内存中，dispose() 后释放；呼叫/短信记录交给可选的 CallLogger，本
// 模块不直接读写日志文件。DTMF 仍不在范围内。
//
// 生命周期与单通并发闸门
// - notify()/converse() 与实时/AI 外呼都进入 _runCall()。入口先同步检查 _disposed/_busy
//   并校验参数与取消信号，随后在同一个无 await 的同步段里置 _busy，之后才
//   允许读取密码、起栈、注册与拨号；finally 中无条件复位 _busy。因此所有
//   电话共用同一闸门：同一时刻最多一通电话（含入站来电），忙时立刻报错或拒接而不排队，任何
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
// - 2xx 后按响应授予的 Expires（缺失时回退请求值）记录 expiresAt，并在约 80%
//   后由 _scheduleRegisterRefresh() 续期。续期定时器捕获调度时的栈对象与签名：
//   触发时若已 dispose、栈已重建/停止、配置签名已变或 register 已关闭则安静
//   退出，避免旧栈的定时器用新配置去注册新栈；续期失败会清空 _registration，
//   并在进程存活期间按指数退避重试（封顶 60 秒），下一次 _ensureReady()
//   也会重新补注册。register=false 时清定时器并丢弃注册状态。同一时刻同一
//   栈只跑一个 _register() Promise；旧栈的迟到响应不会污染新栈的注册状态。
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
// - 不排队、不因业务失败自动重拨、不持久化通话状态；仅 403 恢复重试一次，
//   DTMF 不在范围内。可选的呼叫日志记录白名单字段（实时通话含挂断诊断；
//   AI 通话可含播报原文/转写，短信含正文），不记录原始音频、密码或完整号码；
//   写入异常不影响呼叫结果。

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';

import { resolveTarget } from '../../core/config/config.js';
import { errorText } from '../../core/errors/error-text.js';
import { pcmDurationMs } from '../media/audio.js';
import {
  buildCodecRuntime,
  createInboundCodec,
  getCodecById,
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
  readTlsClientOptions,
  sipRejectionStatus,
  sipStatusOutcome,
  withTimeout,
} from './utils.js';
import { enableSrtp, parseCryptoLine, remoteAudioMedia, SRTP_SUITE } from './srtp.js';
import { USER_AGENT } from './constants.js';
import { messageTransaction, registerTransaction } from './transactions.js';

const require = createRequire(import.meta.url);
// vendor 的 SIP 模块是修改过的 CommonJS 副本，只能经 createRequire 加载。
const sip = require('../../../vendor/vexyl-sip/sip.js');
const digest = require('../../../vendor/vexyl-sip/digest.js');
const sdp = require('../../../vendor/vexyl-sip/sdp.js');
const { SipStack } = require('../../../vendor/vexyl-sip/stack.js');

const CALL_KINDS = new Set(['notify', 'decision', 'completion', 'approval', 'dial', 'inbound']);
// CANCEL 发出后给对端一个短暂窗口返回 487/响应；网络静默时必须由本地结束待决
// Dialog，释放 RTP socket、端口与栈里的并发名额，不能等下一次停栈才清理。
const CANCEL_CLEANUP_DELAY_MS = 2000;
// 实时通话收尾语最后几个字仍可能在网关 jitter buffer / AudioTrack 中：
// 发 BYE 前先送一段静音 RTP 再等一小段时间，避免“再见”等尾音被蜂窝挂断切掉。
// 实时通话挂断前的总尾音缓冲默认 500 ms：最多先发送 300 ms 静音 RTP 把缓冲里的尾音推完，
// 剩余时间再等待，避免网关 jitter buffer / AudioTrack 尚未播放完就被 BYE 切断。
const LIVE_HANGUP_TAIL_DEFAULT_MS = 500;
const LIVE_HANGUP_SILENCE_MAX_MS = 300;

// 栈或配置在注册过程中被切换时使用这个错误码，_ensureReady 据此重建并重试。
function stackChangedError(message) {
  const error = new Error(message);
  error.code = 'SIP_STACK_CHANGED';
  return error;
}

function sipUser(uri) {
  if (typeof uri !== 'string') {
    return '';
  }
  const text = uri.trim();
  if (/^(?:sips?|tel):/i.test(text)) {
    const match = /^(?:sips?|tel):([^@;>]+)/i.exec(text);
    return match ? match[1].trim() : '';
  }
  return text;
}

/**
 * 从地址头（P-Asserted-Identity / Remote-Party-ID / From）中提取 URI：
 * 兼容 `"显示名" <sip:...>`、裸 `sip:...`、`tel:+...` 以及 vendor 已解析的 `{uri}`。
 * @param {*} value 原始头值，可能是字符串、数组或已解析的 AOR 对象。
 * @returns {string} 去掉尖括号和参数后的 URI；无法提取时返回空字符串。
 */
function identityUri(value) {
  const items = Array.isArray(value) ? value : [value];
  for (const item of items) {
    const text = typeof item === 'string' ? item : (typeof item?.uri === 'string' ? item.uri : '');
    if (!text) continue;
    const angle = /<\s*([^>]+)\s*>/.exec(text);
    const uri = (angle ? angle[1] : text).trim();
    if (uri) return uri;
  }
  return '';
}

/**
 * 解析入站请求的真实主叫号码：优先 P-Asserted-Identity，其次 Remote-Party-ID，最后回退 From。
 * 网关常把 SIP 账号（如 602）放在 From，把蜂窝公网号码放在 PAI；优先 PAI 才能让
 * 来电显示、机主号码识别和 AI 会话线程按真实号码工作。导出供单元测试直接覆盖。
 * @param {object} request vendor SIP 请求（headers 的键为小写）。
 * @returns {string} 主叫号码；全部缺失时返回空字符串。
 */
export function resolveInboundPeer(request) {
  const headers = request?.headers || {};
  for (const name of ['p-asserted-identity', 'remote-party-id', 'from']) {
    const user = sipUser(identityUri(headers[name]));
    if (user) return user;
  }
  return '';
}

// 经手机网关发送的短信最终由手机蜂窝发出，正文按 UTF-8 字节限制在约 3500 字节；
// 超限直接报错，避免网关截断或手机侧静默失败。
const SMS_GATEWAY_MAX_BYTES = 3500;
const SMS_STATUS_VALUES = new Set(['submitted', 'sent', 'delivered', 'failed']);

/**
 * 读取 vendor 解析后的自定义头值：数组按逗号合并，非字符串返回空串。
 * @param {*} value 原始头值。
 * @returns {string} 去除首尾空白后的字符串。
 */
function headerText(value) {
  if (Array.isArray(value)) {
    return value.map((item) => headerText(item)).filter(Boolean).join(',').trim();
  }
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 还原 SIP MESSAGE 正文的 UTF-8 文本。vendor 的 SIP 解析器按 binary/latin1
 * 字符串保存正文，多字节字符必须按原始字节还原，否则中文短信会变成乱码。
 * @param {object} request vendor SIP 请求。
 * @returns {string} 解码后的正文。
 */
function decodeSipText(request) {
  return (Buffer.isBuffer(request?.content)
    ? request.content.toString('utf8')
    : Buffer.from(String(request?.content ?? ''), 'binary').toString('utf8'));
}

/**
 * 判定出站短信是否走手机网关：配置了网关分机，且目标既不是网关分机自身，
 * 也不在 SIP 直发分机白名单内。返回应作为 To 用户的网关分机；直发返回空串。
 * @param {object} cfg 当次规范化配置。
 * @param {string} number 目标号码/分机。
 * @returns {string} 网关分机或空串。
 */
function smsGatewayUserFor(cfg, number, learned = '') {
  const gatewayUser = String(cfg?.smsGatewayUser || '').trim() || String(learned || '').trim();
  if (!gatewayUser) {
    return '';
  }
  const target = String(number || '').trim();
  if (!target || target === gatewayUser) {
    return '';
  }
  const extensions = String(cfg?.smsSipExtensions || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return extensions.includes(target) ? '' : gatewayUser;
}

/**
 * 从入站 INVITE 的 SDP 选择本端可接听的编码：优先 PCMU、其次 PCMA，
 * 对方只提供 Opus 时使用 Opus；仅提供 G.722 等则返回 null，由上层回 488。
 * @param {object} dialog vendor Dialog（request.content 为远端 SDP）。
 * @returns {{ id: string, payloadType: number, name: string, clockRate: number, channels: number, fmtp?: string }|null} 协商结果。
 */
function selectInboundCodec(dialog) {
  let remoteSdp;
  try {
    remoteSdp = sdp.parse(dialog?.request?.content || '');
  } catch {
    return null;
  }
  const audio = remoteSdp?.m?.find((media) => media.media === 'audio');
  if (!audio || !Array.isArray(audio.fmt) || Number(audio.port) === 0) {
    return null;
  }
  const maps = new Map();
  const fmtps = new Map();
  for (const line of audio.a || []) {
    const map = /^rtpmap:(\d+)\s+([^/]+)\/(\d+)(?:\/(\d+))?/i.exec(line);
    if (map) {
      maps.set(Number(map[1]), {
        name: map[2].toUpperCase(),
        clockRate: Number(map[3]),
        channels: Number(map[4] || 1),
      });
    }
    const fmtp = /^fmtp:(\d+)\s+(.+)$/i.exec(line);
    if (fmtp) {
      fmtps.set(Number(fmtp[1]), fmtp[2].trim());
    }
  }
  const formats = audio.fmt.map(Number);
  const pcmu = formats.find((pt) => pt === 0 || maps.get(pt)?.name === 'PCMU');
  if (pcmu !== undefined) {
    return { id: 'pcmu', payloadType: pcmu, name: 'PCMU', clockRate: 8000, channels: 1 };
  }
  const pcma = formats.find((pt) => pt === 8 || maps.get(pt)?.name === 'PCMA');
  if (pcma !== undefined) {
    return { id: 'pcma', payloadType: pcma, name: 'PCMA', clockRate: 8000, channels: 1 };
  }
  const opus = formats.find((pt) => maps.get(pt)?.name === 'OPUS');
  if (opus !== undefined) {
    return {
      id: 'opus',
      payloadType: opus,
      name: 'opus',
      clockRate: 48000,
      channels: 2,
      fmtp: fmtps.get(opus) || 'minptime=10;useinbandfec=1',
    };
  }
  return null;
}

/**
 * 把实时通话的结束原因归一为日志 outcome：已接通的通话按是否带错误记为
 * completed/failed；未接通的来电区分用户拒接（declined）与未接（missed）；
 * 未接通的外呼区分本地取消（cancelled）与无人接听（no-answer）。
 * @param {object} call 实时通话内部状态。
 * @param {string} reason 结束原因（如 ring-timeout、cancelled、remote-bye）。
 * @param {unknown} error 失败时的错误；null 表示正常结束。
 * @returns {string} 归一化后的 outcome。
 */
function liveCallOutcome(call, reason, error) {
  if (call.accepted) {
    return error ? 'failed' : 'completed';
  }
  if (call.direction === 'inbound') {
    if (reason === 'declined' || reason === 'rejected') {
      return 'declined';
    }
    if (reason === 'ring-timeout' || reason === 'cancelled' || reason === 'remote-bye') {
      return 'missed';
    }
    return 'failed';
  }
  if (reason === 'ring-timeout') {
    return 'no-answer';
  }
  if (reason === 'cancelled') {
    return 'cancelled';
  }
  // 对端/线路以最终 SIP 响应明确拒接、忙线或暂时无法接通时，按状态码单独归类，
  // 不要和超时、网络或协商错误混成笼统的 failed。
  const rejected = /^rejected-(\d+)$/.exec(String(reason || ''));
  if (rejected) {
    return sipStatusOutcome(Number(rejected[1]));
  }
  return 'failed';
}

/**
 * 对端以最终非 2xx 响应结束出向对话时，vendored 栈只给出 `rejected-<code>`
 * 原因；在写日志前转换成与拨号错误一致的面向用户说明，避免记录空白错误。
 * @param {string} reason 结束原因。
 * @param {unknown} error 调用方已拿到的错误；优先使用。
 * @returns {unknown} 原错误，或合成的说明性错误，或 null。
 */
function liveCallEndError(reason, error) {
  if (error) {
    return error;
  }
  const rejected = /^rejected-(\d+)$/.exec(String(reason || ''));
  if (!rejected) {
    return null;
  }
  return new Error(describeSipFailure(new Error(`Call rejected: ${rejected[1]} `)));
}

export class SipNotifier extends EventEmitter {
  /**
   * 创建一个通知器并初始化内存状态；不创建 SIP 栈、不读取密码或配置文件。
   * @param {object} options 构造选项。
   * @param {object} [options.config] 未提供 getConfig 时使用的静态配置。
   * @param {() => object} [options.getConfig] 每次读取实时配置的函数；优先于 config，保证 volatile 配置即时生效。
   * @param {(message: string) => void} [options.log] 诊断日志回调，默认丢弃。
   * @param {object} [options.callLogger] 可选呼叫日志器；每次 _runCall() 结束后记录元数据，写入失败不影响呼叫。
   * @sideEffect 只保存回调和重置内部引用，不发起 I/O 或网络活动。
   */
  constructor({ config, getConfig, log = () => {}, callLogger = null }) {
    super();
    // getConfig 优先，保证每次操作重新读取 volatile 配置；未提供时退回静态 config。
    this._getConfig = typeof getConfig === 'function' ? getConfig : () => config;
    this._log = log;
    this._callLogger = callLogger;
    this._stack = null;
    this._starting = null;
    this._registration = null;
    this._registerTimer = null;
    this._registering = null;
    this._registeringStack = null;
    // 启动预热：插件装配后不等第一次外呼就先建栈/REGISTER，让服务器上的号码
    // 绑定尽早生效；失败时用独立的退避定时器重试，dispose() 会取消。
    this._startupPromise = null;
    this._startupTimer = null;
    this._startupAttempt = 0;
    this._localAddress = '';
    this._password = '';
    this._stackSignatureValue = '';
    this._busy = false;
    this._disposed = false;
    // 未配置 smsGatewayUser 时，从手机网关转发的首条短信自动识别的网关分机。
    this._learnedGatewayUser = '';
    // 交互式实时通话（浏览器软电话 / AI 接听）与入站来电；与 _runCall 共用忙闸门。
    this._liveCalls = new Map();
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

  // ── 公开接口：启动预热 ──────────────────────────────────────────
  /**
   * 插件装配完成后立即建栈并按配置 REGISTER，使 SIP 服务器上的号码绑定在
   * 第一次外呼之前就存在；否则空闲期间既没有注册绑定，也没有监听 localPort，
   * 其他客户端来电会被服务器判为“号码不存在”，直到拨出一次才开始可用。
   * 异步执行且不占用 _busy；首次失败后按指数退避在后台重试，直到成功、
   * 配置关闭或 dispose()/卸载。
   * @returns {Promise<void>} 首次预热尝试结束（成功、无需启动或已排期重试）后 resolve；不会 reject。
   * @sideEffect 启动 SIP 栈、发送 REGISTER、设置后台退避重试定时器。
   */
  start() {
    if (this._disposed) {
      return Promise.resolve();
    }
    if (!this._startupPromise) {
      this._startupPromise = this._runStartupAttempt(1);
    }
    return this._startupPromise;
  }

  /**
   * 执行一次启动预热尝试：配置不完整或全部入站/注册都关闭时保持空闲；
   * 通话进行中先避让，避免后台重建打断正在使用的栈；其余情况走 _ensureReady()
   * 启动栈并补注册，失败时记录日志并安排下一次退避重试。
   * @param {number} attempt 当前尝试序号，从 1 开始。
   * @returns {Promise<void>} 本次尝试结束（不向调用方抛错）。
   * @sideEffect 可能建栈、注册并更新启动重试定时器。
   */
  async _runStartupAttempt(attempt) {
    this._clearStartupTimer();
    if (this._disposed) {
      return;
    }
    let cfg;
    try {
      cfg = this.config;
    } catch (error) {
      this._log(`SIP 启动预热读取配置失败：${errorText(error)}`);
      this._scheduleStartupRetry(attempt);
      return;
    }
    // 尚未配置服务器/账号时保持安静，不因缺失密码每分钟告警；真正发起操作时
    // 仍由原有预检给出可读错误。
    if (!cfg.server || !cfg.username) {
      return;
    }
    // 不需要 REGISTER、也不接收入站来电/短信时没有后台保持连接的需求。
    if (!cfg.register && !cfg.inboundEnabled && !cfg.smsEnabled) {
      return;
    }
    // 通话进行中不重建/抢占栈：避让一个退避窗口，等通话结束后再收敛。
    if (this._busy || this._liveCalls.size > 0) {
      this._scheduleStartupRetry(attempt);
      return;
    }
    try {
      await this._ensureReady();
      this._startupAttempt = 0;
    } catch (error) {
      if (this._disposed) {
        return;
      }
      this._startupAttempt = attempt;
      // 首次失败必须可见；长期失败按每 10 次提示一次，避免刷屏日志。
      if (attempt === 1 || attempt % 10 === 0) {
        this._log(`SIP 启动注册失败（第 ${attempt} 次）：${errorText(error)}`);
      }
      this._scheduleStartupRetry(attempt);
    }
  }

  /**
   * 按指数退避（1s 起，封顶 60s）安排下一次启动预热尝试。
   * @param {number} attempt 刚失败的尝试序号。
   * @returns {void}
   * @sideEffect 重设 _startupTimer；unref 使其不阻止进程退出。
   */
  _scheduleStartupRetry(attempt) {
    if (this._disposed) {
      return;
    }
    this._clearStartupTimer();
    const delayMs = Math.min(60_000, 1000 * 2 ** Math.min(Math.max(0, attempt - 1), 6));
    this._startupTimer = setTimeout(() => {
      this._startupTimer = null;
      if (this._disposed) {
        return;
      }
      void this._runStartupAttempt(attempt + 1);
    }, delayMs);
    this._startupTimer.unref?.();
  }

  /**
   * 清除尚未触发的启动重试定时器。
   * @returns {void}
   * @sideEffect 取消 setTimeout；没有定时器时无操作。
   */
  _clearStartupTimer() {
    if (this._startupTimer) {
      clearTimeout(this._startupTimer);
      this._startupTimer = null;
    }
  }

  /**
   * 返回可供面板展示的真实 SIP 状态：是否已配置、栈是否启动、是否需要注册以及
   * 当前注册是否仍有效。面板据此区分“就绪”“注册中/未注册”“未连接”，避免
   * 栈尚未启动或 REGISTER 尚未成功时仍固定显示“就绪”。
   * @returns {{configured: boolean, registerRequired: boolean, registered: boolean, stackActive: boolean, expiresAt: string|null}} 状态快照。
   * @sideEffect 无；仅读取内存状态与实时配置。
   */
  getRegistrationState() {
    let configured = false;
    let registerRequired = true;
    try {
      const cfg = this.config;
      configured = Boolean(cfg.server && cfg.username);
      registerRequired = cfg.register !== false;
    } catch {
      configured = false;
    }
    const registered = this._hasFreshRegistration();
    return {
      configured,
      registerRequired,
      registered,
      stackActive: Boolean(this._stack?.active),
      expiresAt: registered ? new Date(this._registration.expiresAt).toISOString() : null,
    };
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
   * 生成并提交一条呼叫记录。只挑选白名单字段（呼叫元数据、实时通话挂断诊断、
   * AI 通话的播报原文/转写），绝不带出原始 PCM、普通通知/确认/审批电话的
   * 口播正文或转写、完整号码、密码或 TLS 配置；日志器异常不会影响呼叫结果。
   * @param {object} entry 本次呼叫的结果摘要。
   * @returns {void}
   * @sideEffect 调用注入的 callLogger.record()；未配置日志器时无操作。
   */
  _recordCall({ kind, outcome, recipient, startedAt, endedAt, durationMs, result, error }) {
    if (!this._callLogger) {
      return;
    }
    try {
      const record = {
        event: 'call',
        kind: CALL_KINDS.has(kind) ? kind : 'unknown',
        outcome,
        ok: outcome === 'completed',
        recipient,
        startedAt,
        endedAt,
        durationMs,
      };
      if (result) {
        record.callId = result.callId;
        record.answeredAt = result.answeredAt;
        record.audioCodec = result.audioCodec;
        record.audioCodecId = result.audioCodecId;
        record.audioMs = result.audioMs;
        record.rtpPacketsSent = result.rtpPacketsSent;
        record.rounds = Array.isArray(result.rounds) ? result.rounds.length : 0;
        record.replyAudioMs = result.replyAudioMs;
        record.speechDetected = result.speechDetected;
        record.listenEndedReason = result.listenEndedReason;
        // 只有 AI 语音通话会带转写；普通通知/确认/审批电话仍不把转写写入日志。
        if (result.transcript) {
          record.transcript = result.transcript;
        }
        // AI 播报原文与标记只在 AI 模式下写入记录，便于面板核对播报内容与回复。
        if (result.ai === true) {
          record.ai = true;
        }
        if (result.broadcastText) {
          record.broadcastText = result.broadcastText;
        }
        if (result.endedReason) {
          record.endedReason = result.endedReason;
        }
        if (result.byeStatus !== undefined) {
          record.byeStatus = result.byeStatus;
        }
        if (result.byeVia) {
          record.byeVia = result.byeVia;
        }
        if (result.byeError) {
          record.byeError = result.byeError;
        }
        if (result.byeTarget) {
          record.byeTarget = result.byeTarget;
        }
        if (result.byeRouteCount !== undefined) {
          record.byeRouteCount = result.byeRouteCount;
        }
        if (result.ringOnly === true) {
          record.ringOnly = true;
          record.answered = result.answered !== false;
        }
        // 盲转（REFER）结果只记录目标分机号与状态，不记录任何 SIP 凭据。
        if (result.transferTarget) {
          record.transferTarget = result.transferTarget;
        }
        if (result.transferStatus) {
          record.transferStatus = result.transferStatus;
        }
        if (result.transferMessage) {
          record.transferMessage = result.transferMessage;
        }
      }
      if (error) {
        record.error = errorText(error).slice(0, 500);
      }
      // 日志器内部吞掉写入异常；这里仍兜底，确保日志绝不影响呼叫结果或忙标志。
      const pending = this._callLogger.record(record);
      if (pending && typeof pending.catch === 'function') {
        pending.catch(() => {});
      }
    } catch (logError) {
      this._log(`记录呼叫日志失败：${errorText(logError)}`);
    }
  }

  // ── 实时通话（浏览器软电话 / 来电接听）与 SIP MESSAGE 短信 ─────────
  _isAllowedInbound(remote, cfg) {
    if (!remote?.address) {
      return false;
    }
    // server 是 IP 字面量时只接受来自该地址的入站请求；主机名场景无法做
    // 可靠的静态比较，交由 SIP 服务器/网络边界控制。
    if (!net.isIP(cfg.server)) {
      return true;
    }
    const address = String(remote.address).replace(/^::ffff:/i, '');
    return address === cfg.server;
  }

  _publicLiveCall(call) {
    return {
      callId: call.callId,
      direction: call.direction,
      state: call.state,
      peer: call.peer,
      peerAlias: call.peerAlias || '',
      startedAt: call.startedAt,
      answeredAt: call.answeredAt || null,
      endedAt: call.endedAt || null,
      transcript: call.transcript || '',
      ai: call.ai === true,
      audioCodec: call.audioCodec || 'PCMU',
      audioCodecId: call.audioCodecId || 'pcmu',
      audioPayloadType: call.audioPayloadType ?? 0,
      transfer: call.transfer ? { ...call.transfer } : null,
    };
  }

  _emitLiveCall(call) {
    try {
      this.emit('live-call', this._publicLiveCall(call));
    } catch (error) {
      this._log(`发送通话状态失败：${errorText(error)}`);
    }
  }

  _newLiveCall({ callId, direction, dialog = null, peer, peerAlias = '' }) {
    const call = {
      callId,
      direction,
      dialog,
      peer,
      peerAlias,
      ai: false,
      state: direction === 'inbound' ? 'ringing' : 'dialing',
      startedAt: new Date().toISOString(),
      answeredAt: null,
      endedAt: null,
      transcript: '',
      timer: null,
      abortDial: null,
      accepted: false,
      audioAttached: false,
      // 最近一段对方音频（8 kHz PCM16LE），供 AI 收音时补前摇，避免抢话开头被切掉。
      recentAudio: [],
      recentAudioBytes: 0,
      ended: false,
      ownedBusy: false,
      // 本地挂断/超时先设覆盖原因，避免 dialog.reject()/BYE 同步触发的 'end'
      // 事件把真实结束原因（拒接/未接/取消）覆盖成通用的 rejected/local-bye。
      endReasonOverride: '',
      endErrorOverride: null,
      // 盲转（REFER）状态：{ target, state: requesting|accepted|ringing|completed|failed, code, message, startedAt }
      transfer: null,
      transferWaiters: [],
    };
    this._liveCalls.set(callId, call);
    return call;
  }

  _attachLiveAudio(call) {
    if (!call.dialog || call.audioAttached) {
      return;
    }
    call.audioAttached = true;
    call.dialog.on('audio', (pcm, header) => {
      if (call.ended || !pcm?.length) {
        return;
      }
      // 只处理协商出的音频 payload type，过滤 DTMF 等事件包。
      const expectedPayloadType = call.audioPayloadType ?? 0;
      if (header?.payloadType !== undefined && Number(header.payloadType) !== expectedPayloadType) {
        return;
      }
      const copy = Buffer.from(pcm);
      call.recentAudio.push(copy);
      call.recentAudioBytes += copy.length;
      // 最多保留 2 秒（8 kHz × 16 bit = 16 字节/ms），避免长时间通话内存增长。
      while (call.recentAudioBytes > 32000 && call.recentAudio.length > 0) {
        const removed = call.recentAudio.shift();
        call.recentAudioBytes -= removed.length;
      }
      this.emit('call-audio', { callId: call.callId, pcm });
    });
    this._ensureSilenceTimer(call);
  }

  // 实时软电话在浏览器麦克风尚未送出第一帧、或用户静音时持续发送静音 PCMU：
  // 一方面让只在对端收到 RTP 后才开始播音的自动台（如 121）开口，另一方面
  // 维持 NAT 映射。AI 接听由 sendPacedAudio 绝对节拍器驱动，不叠加静音帧；接管后再启动。
  _ensureSilenceTimer(call) {
    if (call.ai || call.silenceTimer || call.ended) {
      return;
    }
    call.silenceTimer = setInterval(() => {
      if (call.ended || call.state !== 'active' || call.dialog?.state !== 'active') {
        return;
      }
      if (call.lastPcmAt && Date.now() - call.lastPcmAt < 200) {
        return;
      }
      try {
        call.dialog.sendAudio(Buffer.alloc(320));
      } catch (error) {
        this._log(`发送实时通话静音帧失败：${errorText(error)}`);
      }
    }, 20);
    call.silenceTimer.unref?.();
  }

  /**
   * 切换实时通话的 AI 标记。AI 接管转真人后传 false，让浏览器音频可用并启动静音保活；
   * 只影响本通通话的本地状态，不改写任何在途请求或日志里的历史标记。
   * @param {string} callId 通话标识。
   * @param {boolean} ai 是否仍由 AI 驱动媒体。
   */
  setLiveAi(callId, ai) {
    const call = this._liveCalls.get(callId);
    if (!call) return false;
    call.ai = ai === true;
    if (!call.ai) this._ensureSilenceTimer(call);
    this._emitLiveCall(call);
    return true;
  }

  _finishLiveCall(callId, reason = 'ended', error = null) {
    const call = this._liveCalls.get(callId);
    if (!call || call.ended) {
      return;
    }
    const effectiveReason = call.endReasonOverride || reason || 'ended';
    const effectiveError = call.endErrorOverride
      || liveCallEndError(effectiveReason, error)
      || call.dialogError
      || null;
    const outcome = liveCallOutcome(call, effectiveReason, effectiveError);
    call.ended = true;
    call.state = 'ended';
    call.endedAt = new Date().toISOString();
    call.endedReason = effectiveReason;
    // 拨号等待期间被本地挂断/停栈时，立刻让 startLiveCall 的 Promise.race 退出，
    // 不让未收到最终响应的呼叫一直等到底层事务超时才释放调用栈与闭包。
    const abortDial = call.abortDial;
    call.abortDial = null;
    // 竞速退出时带上已归一的真实原因（如“对方拒接（603 Decline）。”），
    // 让 startLiveCall 的 catch 直接抛出它，而不是误报成“呼叫已取消”。
    if (abortDial) abortDial(effectiveError || new Error('呼叫已取消。'));
    if (call.timer) {
      clearTimeout(call.timer);
      call.timer = null;
    }
    if (call.silenceTimer) {
      clearInterval(call.silenceTimer);
      call.silenceTimer = null;
    }
    try {
      call.inboundCodec?.close?.();
    } catch {
      // 编解码器可能已随失败路径释放。
    }
    call.inboundCodec = null;
    this._liveCalls.delete(callId);
    let stats = null;
    try {
      stats = call.dialog?.getStats?.() || null;
    } catch {
      stats = null;
    }
    const byeResult = call.dialog?._lastByeResult;
    let byeTarget = '';
    try {
      const parsed = call.dialog?._remoteTarget ? sip.parseUri(call.dialog._remoteTarget) : null;
      if (parsed?.host) {
        byeTarget = `${parsed.host}${parsed.port ? `:${parsed.port}` : ''}`;
      }
    } catch {
      byeTarget = '';
    }
    // 未接通的拒接/未接/取消/失败同样是一条真实呼叫记录；只有已接通的通话
    // 才带编码、应答时间等媒体字段，未接通记录保留结束原因与错误说明。
    this._recordCall({
      kind: call.direction === 'inbound' ? 'inbound' : 'dial',
      outcome,
      recipient: call.peerAlias || call.peer,
      startedAt: call.startedAt,
      endedAt: call.endedAt,
      durationMs: Math.max(0, Date.parse(call.endedAt) - Date.parse(call.startedAt)),
      result: {
        callId: call.callId,
        answeredAt: call.accepted ? call.answeredAt : undefined,
        ...(call.accepted ? {
          audioCodec: call.audioCodec || 'PCMU',
          audioCodecId: call.audioCodecId || 'pcmu',
        } : {}),
        rounds: call.accepted ? 0 : undefined,
        ai: call.ai === true,
        broadcastText: call.broadcastText || undefined,
        transcript: call.transcript || undefined,
        transferTarget: call.transfer?.target || undefined,
        transferStatus: call.transfer?.state || undefined,
        transferMessage: call.transfer?.message || undefined,
        endedReason: effectiveReason,
        byeStatus: byeResult?.status ?? undefined,
        byeVia: byeResult?.via || undefined,
        byeError: byeResult?.error || undefined,
        byeTarget: byeTarget || undefined,
        byeRouteCount: Array.isArray(call.dialog?._routeSet) ? call.dialog._routeSet.length : undefined,
        ...(call.accepted && stats ? { rtpPacketsSent: stats.rtp?.packetsSent } : {}),
      },
      error: effectiveError,
    });
    if (outcome === 'missed') {
      try {
        // 未接提示不依赖呼叫日志是否开启；手机服务据此在任意页面展示提醒，
        // 记录失败或未配置日志器都不能吞掉这次提示。
        this.emit('missed-call', {
          callId: call.callId,
          peer: call.peer,
          peerAlias: call.peerAlias || '',
          startedAt: call.startedAt,
          endedAt: call.endedAt,
          reason: effectiveReason,
        });
      } catch (emitError) {
        this._log(`发送未接来电提示失败：${errorText(emitError)}`);
      }
    }
    if (call.ownedBusy) {
      call.ownedBusy = false;
      this._busy = false;
    }
    // 通话已结束时仍未收到最终 NOTIFY 的等待方不能永久挂起：按当前状态唤醒。
    this._resolveTransferWaiters(call, call.transfer ? {
      state: call.transfer.state === 'completed' ? 'completed' : 'failed',
      target: call.transfer.target || '',
      code: call.transfer.code || 0,
      message: call.transfer.message || '通话已结束。',
    } : null);
    this._emitLiveCall(call);
  }

  _endAllLiveCalls(reason) {
    for (const callId of [...this._liveCalls.keys()]) {
      this._finishLiveCall(callId, reason);
    }
  }

  /**
   * 当前所有 ringing/active 的实时通话快照，供 UI 状态接口轮询。
   * @returns {object[]} 不含内部 Dialog/RTP 的公开快照数组。
   */
  getLiveCalls() {
    return [...this._liveCalls.values()].map((call) => this._publicLiveCall(call));
  }

  /**
   * 取某通实时通话的 Dialog（仅供 Host 侧 AI 接听/收尾使用）。
   * @param {string} callId 通话标识。
   * @returns {object|null} vendor Dialog，或 null。
   */
  getLiveDialog(callId) {
    return this._liveCalls.get(callId)?.dialog || null;
  }

  /**
   * 取某通实时通话最近一段对方音频（8 kHz 单声道 PCM16LE），供 AI 收音补前摇。
   * @param {string} callId 通话标识。
   * @param {number} ms 需要的时长（毫秒）。
   * @returns {Buffer} 最近 ms 毫秒的 PCM；没有缓存时返回空 Buffer。
   */
  getRecentAudio(callId, ms) {
    const call = this._liveCalls.get(callId);
    const wantedBytes = Math.max(0, Math.floor(Number(ms) * 16));
    if (!call || wantedBytes <= 0 || !Array.isArray(call.recentAudio) || call.recentAudio.length === 0) {
      return Buffer.alloc(0);
    }
    const all = Buffer.concat(call.recentAudio);
    return all.length <= wantedBytes ? all : all.subarray(all.length - wantedBytes);
  }

  /**
   * 用绝对时钟节拍器播放 AI 接听的一段 8 kHz 单声道 PCM16LE，播到实时时长后返回。
   * 不能走 vendored Dialog.sendAudioPaced()：它用递归 setTimeout(20)，在 Windows 上会被
   * 约 15.6 ms 的系统时钟粒度拖到每帧约 31 ms，RTP 时间戳却仍按 20 ms 步进，接收端抖动
   * 缓冲持续欠载，语音会被拉长、断续。这里与通知/确认电话共用 sendPacedAudio() 的
   * performance.now() 绝对时间表与首帧 marker，保证 AI 语音按真实时长发出。
   * @param {string} callId 通话标识。
   * @param {Uint8Array} pcm 8 kHz 单声道 PCM16LE；任意长度，尾帧由节拍器补零。
   * @returns {Promise<number>} 实际发送的帧数；通话已结束或不可发送时为 0。
   */
  async sendLiveAudioPaced(callId, pcm) {
    const call = this._liveCalls.get(callId);
    const rtp = call?.dialog?.rtpSession;
    if (!call || call.state !== 'active' || call.dialog?.state !== 'active' || !rtp) {
      return 0;
    }
    return await sendPacedAudio(rtp, pcm);
  }

  setLiveTranscript(callId, transcript) {
    const call = this._liveCalls.get(callId);
    if (call) {
      call.transcript = typeof transcript === 'string' ? transcript : '';
      this._emitLiveCall(call);
    }
  }

  setLiveBroadcastText(callId, text) {
    const call = this._liveCalls.get(callId);
    if (call) {
      call.broadcastText = typeof text === 'string' ? text : '';
    }
  }

  /**
   * 更新实时通话的盲转状态并唤醒等待转接结果的调用方。
   * @param {object} call 实时通话内部状态。
   * @param {object} patch 要合并进 call.transfer 的字段。
   * @returns {void}
   */
  _setTransferState(call, patch) {
    if (!call || !call.transfer) return;
    if (call.transfer.state === 'completed' || call.transfer.state === 'failed') {
      return;
    }
    call.transfer = { ...call.transfer, ...patch };
    this._emitLiveCall(call);
    if (call.transfer.state === 'completed' || call.transfer.state === 'failed') {
      this._resolveTransferWaiters(call);
    }
  }

  _resolveTransferWaiters(call, override = null) {
    if (!call || !Array.isArray(call.transferWaiters) || call.transferWaiters.length === 0) {
      return;
    }
    const transfer = call.transfer || {};
    const result = override || {
      state: transfer.state || 'failed',
      target: transfer.target || '',
      code: transfer.code || 0,
      message: transfer.message || '',
    };
    const waiters = call.transferWaiters.splice(0, call.transferWaiters.length);
    for (const waiter of waiters) {
      try {
        waiter(result);
      } catch {
        // 等待方回调异常不影响其他等待方。
      }
    }
  }

  /**
   * 解析 REFER 订阅的 NOTIFY 正文（message/sipfrag），更新转接状态。
   * 1xx 表示转接进行中，2xx 表示目标分机已应答、转接成功，3xx+ 表示失败。
   * @param {object} call 实时通话内部状态。
   * @param {object} request vendored Dialog 转发的 NOTIFY 请求对象。
   * @returns {void}
   */
  _handleTransferNotify(call, request) {
    if (!call || !call.transfer) return;
    const body = String(request?.content ?? request?.body ?? '');
    const match = /^SIP\/2\.0\s+(\d{3})\s*(.*)$/m.exec(body);
    if (!match) return;
    const code = Number(match[1]);
    const reason = String(match[2] || '').trim();
    if (code >= 100 && code < 200) {
      this._setTransferState(call, {
        state: code === 100 ? 'accepted' : 'ringing',
        code,
        message: `转接中（${code}${reason ? ` ${reason}` : ''}）。`,
      });
      return;
    }
    if (code >= 200 && code < 300) {
      this._setTransferState(call, {
        state: 'completed',
        code,
        message: `已转接至分机 ${call.transfer.target}。`,
      });
      return;
    }
    if (code >= 300) {
      this._setTransferState(call, {
        state: 'failed',
        code,
        message: `转接失败（${code}${reason ? ` ${reason}` : ''}）。`,
      });
    }
  }

  /**
   * 把对话内请求的下一跳 URI 规范到当前栈实际启用的传输与配置端口。
   * PBX 下发的 Contact/Record-Route 常省略 transport（或带 udp/tcp 默认值），
   * 而插件栈只创建配置的单一传输；底层解析器对未启用的传输会直接抛错并在本地
   * 合成空原因 503（转接表现为 REFER failed: 503，BYE 则收不到响应）。
   * @param {string} uri 原始 SIP URI 字符串。
   * @param {object} cfg 当前配置（server/port/transport）。
   * @returns {string} 规范化后的 URI；无法解析时原样返回。
   */
  _normalizeInDialogUri(uri, cfg) {
    if (typeof uri !== 'string' || !uri) return uri;
    let parsed;
    try {
      parsed = sip.parseUri(uri);
    } catch {
      return uri;
    }
    if (!parsed || typeof parsed !== 'object') return uri;
    const transport = String(cfg?.transport || '').trim().toLowerCase();
    if (transport) {
      parsed.params = { ...(parsed.params || {}), transport };
    }
    if (!parsed.port && cfg?.port) {
      parsed.port = Number(cfg.port) || parsed.port;
    }
    return sip.stringifyUri(parsed);
  }

  /**
   * 临时把 Dialog 的对话内路由（remote target 与 Route 集）规范到当前栈启用的传输，
   * 并屏蔽 vendor 的 NAT 地址改写：该改写会把 PBX 域名换成 Via 来源 IP、缺端口时
   * 回退 5060，使只启用 TLS 的栈把对话内请求当 UDP 发送而本地合成 503。
   * @param {object} dialog vendor Dialog。
   * @param {object} cfg 当前配置。
   * @returns {() => void} 恢复原始路由字段的函数。
   */
  _useConfiguredInDialogRoute(dialog, cfg) {
    if (!dialog || typeof dialog !== 'object') return () => {};
    const original = {
      remoteTarget: dialog._remoteTarget,
      routeSet: Array.isArray(dialog._routeSet) ? dialog._routeSet.slice() : dialog._routeSet,
      natAddress: dialog._natAddress,
    };
    if (typeof dialog._remoteTarget === 'string' && dialog._remoteTarget) {
      dialog._remoteTarget = this._normalizeInDialogUri(dialog._remoteTarget, cfg);
    }
    if (Array.isArray(dialog._routeSet)) {
      dialog._routeSet = dialog._routeSet.map((aor) => (
        aor && typeof aor === 'object' && typeof aor.uri === 'string'
          ? { ...aor, uri: this._normalizeInDialogUri(aor.uri, cfg) }
          : aor
      ));
    }
    dialog._natAddress = null;
    return () => {
      dialog._remoteTarget = original.remoteTarget;
      dialog._routeSet = original.routeSet;
      dialog._natAddress = original.natAddress;
    };
  }

  /**
   * 对当前实时通话发起盲转（向 SIP 服务器发送 REFER）。
   * 2xx 只表示服务器受理 REFER；最终是否转接成功由后续 NOTIFY 的 sipfrag 决定，
   * 可用 waitTransferOutcome() 等待最终结果。
   * @param {string} callId 通话标识。
   * @param {string} target 目标分机号（仅允许数字/字母等 SIP 用户字符，不允许 URI）。
   * @returns {Promise<{ok: boolean, callId: string, target: string, state: string}>}
   */
  async transferLiveCall(callId, target) {
    const call = this._liveCalls.get(callId);
    if (!call || call.state !== 'active' || !call.dialog || call.dialog.state !== 'active') {
      throw new Error('当前没有可转接的通话。');
    }
    if (call.transfer && ['requesting', 'accepted', 'ringing'].includes(call.transfer.state)) {
      throw new Error('正在转接中，请稍候。');
    }
    const cfg = this.config;
    if (!cfg.server) {
      throw new Error('SIP 服务器地址未配置。');
    }
    const ext = String(target ?? '').trim();
    if (!/^[0-9A-Za-z_+.*-]{1,32}$/.test(ext)) {
      throw new Error('转接目标无效，请填写分机号。');
    }
    const targetUri = `sip:${ext}@${cfg.server}`;
    call.transfer = {
      target: ext,
      state: 'requesting',
      code: 0,
      message: '',
      startedAt: new Date().toISOString(),
    };
    this._emitLiveCall(call);
    const restoreRoute = this._useConfiguredInDialogRoute(call.dialog, cfg);
    try {
      await call.dialog.refer(targetUri);
    } catch (error) {
      this._setTransferState(call, {
        state: 'failed',
        message: `转接请求被拒绝：${errorText(error)}`,
      });
      throw new Error(`转接失败：${errorText(error)}`);
    } finally {
      restoreRoute();
    }
    if (call.transfer && call.transfer.state === 'requesting') {
      this._setTransferState(call, { state: 'accepted', message: `服务器已受理转接至分机 ${ext}。` });
    }
    return { ok: true, callId, target: ext, state: call.transfer?.state || 'accepted' };
  }

  /**
   * 等待盲转最终结果（NOTIFY 2xx/3xx+ 或通话结束），超时返回 failed。
   * @param {string} callId 通话标识。
   * @param {number} [timeoutMs] 最长等待毫秒数。
   * @returns {Promise<{state: string, target: string, code: number, message: string}>}
   */
  waitTransferOutcome(callId, timeoutMs = 60000) {
    const call = this._liveCalls.get(callId);
    if (!call || !call.transfer) {
      return Promise.resolve({ state: 'failed', target: '', code: 0, message: '转接未开始。' });
    }
    const t = call.transfer;
    if (t.state === 'completed' || t.state === 'failed') {
      return Promise.resolve({ state: t.state, target: t.target, code: t.code, message: t.message });
    }
    if (call.ended) {
      return Promise.resolve({
        state: 'failed',
        target: t.target,
        code: t.code,
        message: t.message || '通话已结束。',
      });
    }
    return new Promise((resolve) => {
      const waiter = (result) => {
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        // 超时同样要把 transfer 状态落为 failed，否则后续快照会一直显示“转接中”并阻止再次转接。
        if (call.transfer && ['requesting', 'accepted', 'ringing'].includes(call.transfer.state)) {
          call.transfer = { ...call.transfer, state: 'failed', message: '转接超时，目标分机未应答。' };
          this._emitLiveCall(call);
        }
        this._resolveTransferWaiters(call);
        resolve({
          state: 'failed',
          target: t.target,
          code: t.code,
          message: '转接超时，目标分机未应答。',
        });
      }, Math.max(1000, Number(timeoutMs) || 60000));
      call.transferWaiters.push(waiter);
    });
  }

  _handleIncomingInvite(dialog, remote) {
    let cfg;
    try {
      cfg = this.config;
    } catch (error) {
      this._log(`处理 SIP 来电时读取配置失败：${errorText(error)}`);
      void dialog.reject?.(500, 'Server Error')?.catch?.(() => {});
      return;
    }
    const request = dialog.request || {};
    const callId = dialog.callId || request.headers?.['call-id'] || crypto.randomUUID();
    if (!cfg.inboundEnabled || this._disposed || this._busy || this._liveCalls.size > 0) {
      void dialog.reject?.(486, 'Busy Here')?.catch?.(() => {});
      return;
    }
    if (!this._isAllowedInbound(remote, cfg)) {
      this._log(`拒绝来自未授权地址的 SIP 来电：${remote?.address || 'unknown'}`);
      void dialog.reject?.(403, 'Forbidden')?.catch?.(() => {});
      return;
    }
    const inboundCodec = selectInboundCodec(dialog);
    if (!inboundCodec) {
      this._log('拒绝入站来电：对方未提供 PCMU、PCMA 或 Opus 编码。');
      void dialog.reject?.(488, 'Not Acceptable Here')?.catch?.(() => {});
      return;
    }
    // 入站 SDES-SRTP：对方要求 RTP/SAVP(F) 时必须提供兼容的 crypto 行，
    // 我们生成一对一次性本地密钥放进 200 OK，并在发送应答前安装解密钩子。
    let offerMedia = null;
    try {
      offerMedia = sdp.parse(request.content || '')?.m?.find((media) => media.media === 'audio') || null;
    } catch {
      // 无有效 SDP 时交给后续协商/拒绝逻辑。
    }
    const offerProto = String(offerMedia?.proto || 'RTP/AVP').toUpperCase();
    const srtpRequired = offerProto.includes('SAVP');
    let srtpLocal = null;
    if (srtpRequired) {
      if (!['RTP/SAVP', 'RTP/SAVPF'].includes(offerProto) || !parseCryptoLine(offerMedia?.a)) {
        this._log(`拒绝入站来电：仅支持 SDES-SRTP（${offerProto}，需 AES_CM_128_HMAC_SHA1_80）。`);
        void dialog.reject?.(488, 'Not Acceptable Here')?.catch?.(() => {});
        return;
      }
      srtpLocal = {
        profile: SRTP_SUITE,
        masterKey: crypto.randomBytes(16),
        masterSalt: crypto.randomBytes(14),
      };
    }
    const peer = resolveInboundPeer(request) || 'unknown';
    const peerAlias = Object.entries(cfg.recipients)
      .find(([, number]) => number === peer)?.[0] || '';
    const call = this._newLiveCall({
      callId,
      direction: 'inbound',
      dialog,
      peer,
      peerAlias,
    });
    call.inboundCodecSelection = inboundCodec;
    call.audioCodec = inboundCodec.id === 'pcmu' ? 'PCMU' : (inboundCodec.id === 'pcma' ? 'PCMA' : 'Opus');
    call.audioCodecId = inboundCodec.id;
    call.audioPayloadType = inboundCodec.payloadType;
    call.srtpLocal = srtpLocal;
    call.srtpProto = srtpRequired ? offerProto : 'RTP/AVP';
    call.ownedBusy = true;
    this._busy = true;
    dialog.on('end', (reason) => this._finishLiveCall(
      callId,
      call.endReasonOverride || reason || 'remote-bye',
      call.endErrorOverride || null,
    ));
    dialog.on('notify', (request) => this._handleTransferNotify(call, request));
    dialog.on('error', (error) => this._log(`SIP 来电错误：${errorText(error)}`));
    call.timer = setTimeout(() => {
      if (call.state !== 'ringing') {
        return;
      }
      // 先登记真实结束原因，再发 480；reject() 会同步触发 'end' 事件。
      call.endReasonOverride = 'ring-timeout';
      void dialog.reject?.(480, 'Temporarily Unavailable')?.catch?.(() => {});
      this._finishLiveCall(callId, 'ring-timeout');
    }, cfg.ringTimeoutMs);
    call.timer.unref?.();
    try {
      void dialog.ringing?.()?.catch?.((error) => {
        this._log(`发送振铃响应失败：${errorText(error)}`);
      });
    } catch (error) {
      this._log(`发送振铃响应失败：${errorText(error)}`);
      this._finishLiveCall(callId, 'ringing-failed', error);
      return;
    }
    this._emitLiveCall(call);
    try {
      // 振铃开始就通知 SipPhoneService 判断 AI 模式/接听范围与延迟；
      // 之前误放在通话结束路径，AI 模式拿到的永远是已结束的来电。
      this.emit('incoming-call', this._publicLiveCall(call));
    } catch (error) {
      this._log(`发送来电事件失败：${errorText(error)}`);
    }
  }

  /**
   * 接听一个正在振铃的入站来电（按远端 SDP 选择 PCMU 或 Opus）；成功后音频通过 call-audio 事件转发。
   * @param {string} callId 来电标识。
   * @param {{ ai?: boolean }} [options] 是否由 AI 接听（只影响日志/状态标记）。
   * @returns {Promise<object>} 接通后的公开通话快照。
   * @throws {Error} 来电不存在、已结束或媒体协商失败时抛出。
   */
  async answerIncoming(callId, { ai = false } = {}) {
    const call = this._liveCalls.get(callId);
    if (!call || call.direction !== 'inbound' || call.state !== 'ringing') {
      throw new Error('来电不存在或已结束。');
    }
    if (call.timer) {
      clearTimeout(call.timer);
      call.timer = null;
    }
    call.state = 'answering';
    this._emitLiveCall(call);
    const selection = call.inboundCodecSelection;
    let runtime = null;
    try {
      runtime = createInboundCodec(selection);
      call.inboundCodec = runtime;
      await call.dialog.accept({
        payloadType: selection.payloadType,
        answerCodec: selection,
        rtpCodec: runtime.codec,
        srtp: call.srtpLocal,
        answerProto: call.srtpProto,
        // SRTP 钩子必须在 200 OK 发出前安装，避免最早几包加密 RTP 被丢弃。
        onBeforeAnswer: call.srtpLocal ? () => enableSrtp(call.dialog) : undefined,
      });
    } catch (error) {
      // 接听失败同样先登记原因与错误，避免 reject(488) 同步触发的 'end'
      // 事件把这次来电记成无错误的拒接或未接。
      call.endReasonOverride = 'accept-failed';
      call.endErrorOverride = error;
      try {
        await call.dialog.reject?.(488, 'Not Acceptable Here');
      } catch {
        // 对端可能已离开，尽力回 488 避免其一直等待。
      }
      try {
        runtime?.close?.();
      } catch {
        // 失败路径尽力释放编解码器。
      }
      call.inboundCodec = null;
      this._finishLiveCall(callId, 'accept-failed', error);
      throw new Error(`接听来电失败：${errorText(error)}`);
    }
    if (call.ended) {
      try {
        runtime?.close?.();
      } catch {
        // 通话已在 accept 期间结束。
      }
      call.inboundCodec = null;
      return this._publicLiveCall(call);
    }
    call.state = 'active';
    call.accepted = true;
    call.ai = ai === true;
    call.answeredAt = new Date().toISOString();
    this._attachLiveAudio(call);
    this._emitLiveCall(call);
    return this._publicLiveCall(call);
  }

  /**
   * 发起一通实时外呼（PCMU，供浏览器软电话使用）；等待对端应答后返回。
   * @param {{ target: { alias?: string, number: string } }} options 目标别名/号码。
   * @returns {Promise<object>} 接通后的公开通话快照。
   * @throws {Error} 忙、配置/注册失败、无人接听或对端拒绝时抛出。
   */
  async startLiveCall({ target } = {}) {
    if (this._disposed) {
      throw new Error('SIP 通知插件已卸载。');
    }
    if (this._busy) {
      throw new Error('已有一个 SIP 电话正在进行，请等它结束后再试。');
    }
    if (!target?.number) {
      throw new Error('拨号目标无效。');
    }
    this._busy = true;
    let call = null;
    let callId = '';
    try {
      this._password = await this._readPassword();
      await this._ensureReady();
      const cfg = this.config;
      const stack = this._stack;
      if (!stack?.active) {
        throw new Error('SIP 栈未启动。');
      }
      callId = `${crypto.randomUUID()}@${this._localAddress}`;
      const pcmu = getCodecById('pcmu');
      const transportSuffix = `;transport=${cfg.transport}`;
      call = this._newLiveCall({
        callId,
        direction: 'outbound',
        peer: target.number,
        peerAlias: target.alias || '',
      });
      call.ownedBusy = true;
      const callPromise = stack.call(
        `sip:${target.number}@${cfg.server}:${cfg.port}${transportSuffix}`,
        {
          callId,
          fromUri: `sip:${cfg.username}@${cfg.server}`,
          credentials: { user: cfg.username, password: this._password },
          headers: { 'user-agent': USER_AGENT },
          offerCodecs: [{
            payloadType: pcmu.payloadType,
            name: pcmu.name,
            clockRate: pcmu.clockRate,
            channels: pcmu.channels,
            fmtp: pcmu.fmtp,
          }],
        },
      );
      const pending = stack.getDialog(callId);
      call.dialog = pending;
      pending?.on('end', (reason) => this._finishLiveCall(callId, reason || 'ended'));
      pending?.on('notify', (request) => this._handleTransferNotify(call, request));
      pending?.on('error', (error) => {
        // 记住对话层错误：若紧接着以 rtp-error 等无状态码原因结束，日志与界面仍能带上真实错误。
        call.dialogError = error;
        this._log(`实时通话错误：${errorText(error)}`);
      });
      let timedOut = false;
      const timeoutPromise = new Promise((_, reject) => {
        call.timer = setTimeout(() => {
          timedOut = true;
          call.endReasonOverride = 'ring-timeout';
          reject(new Error('呼叫无人接听，已取消。'));
        }, cfg.ringTimeoutMs);
      });
      call.timer?.unref?.();
      const cancelDialPromise = new Promise((_, reject) => {
        call.abortDial = reject;
      });
      // 超时后底层 callPromise 仍可能迟到地 resolve/reject；必须吞掉并挂断迟到对话。
      callPromise.then((dialog) => {
        if (timedOut) void this._discardLateDialog(dialog, stack);
      }).catch(() => {});
      let dialog;
      try {
        dialog = await Promise.race([callPromise, timeoutPromise, cancelDialPromise]);
      } catch (error) {
        if (timedOut && pending) {
          call.endReasonOverride = 'ring-timeout';
          cancelPendingInvite(stack, pending);
          this._schedulePendingInviteCleanup(pending);
        }
        // dialog 的 'end' 事件（对端拒接/忙线/本地取消等）可能先于 Promise.race 的
        // 拒绝到达并已写日志；此时保留已归一的结束原因与错误，不再覆盖成 failed。
        const endedByEvent = call.ended === true;
        if (!endedByEvent && !timedOut) {
          call.endReasonOverride = 'failed';
          call.endErrorOverride = error;
        }
        this._finishLiveCall(
          callId,
          timedOut ? 'ring-timeout' : (endedByEvent ? call.endedReason : 'failed'),
          error,
        );
        if (timedOut) {
          throw new Error('呼叫无人接听，已取消。');
        }
        if (endedByEvent) {
          // 对端拒接等已由 _finishLiveCall() 生成面向用户的原因（如“对方拒接（603 Decline）。”），
          // 直接抛出，避免再包一层“拨号失败：SIP 呼叫失败：呼叫已取消。”误导用户。
          throw call.endErrorOverride || error;
        }
        throw new Error(`拨号失败：${describeSipFailure(error) || errorText(error)}`);
      }
      call.abortDial = null;
      if (call.ended) {
        // 本地挂断时 CANCEL 可能与 200 OK 交错到达；迟到的 2xx 已建立媒体，
        // 必须在这里补发 BYE，否则这个对话与 RTP 端口会脱离 liveCalls 束缚留在栈里。
        await this._discardLateDialog(dialog, stack);
        return this._publicLiveCall(call);
      }
      if (call.timer) {
        clearTimeout(call.timer);
        call.timer = null;
      }
      call.dialog = dialog;
      if (cfg.srtp) {
        try {
          await enableSrtp(dialog);
        } catch (error) {
          call.endReasonOverride = 'srtp-failed';
          call.endErrorOverride = error;
          await this._safeBye(dialog);
          this._finishLiveCall(callId, 'srtp-failed', error);
          throw error;
        }
      }
      call.state = 'active';
      call.accepted = true;
      call.answeredAt = new Date().toISOString();
      this._attachLiveAudio(call);
      this._emitLiveCall(call);
      return this._publicLiveCall(call);
    } catch (error) {
      if (call) {
        this._finishLiveCall(callId, 'failed', error);
      } else {
        this._busy = false;
      }
      throw error;
    }
  }

  /**
   * 挂断/拒接实时通话：振铃中的来电发拒绝，通话中的发 BYE，外呼未接通则 CANCEL。
   * @param {string} callId 通话标识。
   * @returns {Promise<boolean>} 找到并处理该通话时为 true。
   */
  async hangupLiveCall(callId) {
    const call = this._liveCalls.get(callId);
    if (!call) {
      return false;
    }
    if (call.timer) {
      clearTimeout(call.timer);
      call.timer = null;
    }
    if (call.dialog && call.dialog.state === 'active') {
      try {
        let tailMs = LIVE_HANGUP_TAIL_DEFAULT_MS;
        try {
          const configured = this.config?.liveHangupTailMs;
          if (Number.isFinite(configured)) tailMs = Math.min(2000, Math.max(0, Math.round(configured)));
        } catch {
          // 配置读取失败时沿用默认值，不能因此跳过挂断。
        }
        const silenceMs = Math.min(tailMs, LIVE_HANGUP_SILENCE_MAX_MS);
        const drainMs = Math.max(0, tailMs - silenceMs);
        if (silenceMs > 0) {
          await this.sendLiveAudioPaced(callId, Buffer.alloc((8000 * 2 * silenceMs) / 1000));
        }
        if (drainMs > 0) await delay(drainMs);
      } catch (error) {
        this._log(`实时通话挂断前尾音缓冲失败：${errorText(error)}`);
      }
      await this._safeBye(call.dialog);
      this._finishLiveCall(callId, 'local-bye');
    } else if (call.direction === 'inbound') {
      call.endReasonOverride = 'declined';
      try {
        await call.dialog?.reject?.(603, 'Decline');
      } catch {
        // 对端可能已经挂断；仍清理本地状态。
      }
      this._finishLiveCall(callId, 'declined');
    } else {
      call.endReasonOverride = 'cancelled';
      if (call.dialog) {
        cancelPendingInvite(this._stack, call.dialog);
        this._schedulePendingInviteCleanup(call.dialog);
      }
      this._finishLiveCall(callId, 'cancelled');
    }
    return true;
  }

  /**
   * 把浏览器发来的 8 kHz PCM16LE 音频编码为 PCMU 并发送到当前实时通话。
   * @param {string} callId 通话标识。
   * @param {Buffer|Uint8Array} pcm 8 kHz 单声道 s16le PCM。
   * @returns {boolean} 通话存在且处于 active 时返回 true。
   */
  sendCallAudio(callId, pcm) {
    const call = this._liveCalls.get(callId);
    if (!call || call.state !== 'active' || !call.dialog || call.dialog.state !== 'active' || !pcm?.length) {
      return false;
    }
    try {
      call.dialog.sendAudio(Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm));
      call.lastPcmAt = Date.now();
      return true;
    } catch (error) {
      this._log(`发送实时通话音频失败：${errorText(error)}`);
      return false;
    }
  }

  _sendStackResponse(request, status, reason) {
    try {
      this._stack?._instance?.send(sip.makeResponse(request, status, reason));
    } catch (error) {
      this._log(`发送 SIP 响应失败：${errorText(error)}`);
    }
  }

  _recordSms(message) {
    if (!this._callLogger) {
      return;
    }
    try {
      const pending = this._callLogger.record({ ...message });
      if (pending && typeof pending.catch === 'function') {
        pending.catch(() => {});
      }
    } catch (error) {
      this._log(`记录短信失败：${errorText(error)}`);
    }
  }

  _handleIncomingMessage(request, remote) {
    let cfg;
    try {
      cfg = this.config;
    } catch (error) {
      this._sendStackResponse(request, 500, 'Server Error');
      return;
    }
    if (request.method !== 'MESSAGE') {
      this._sendStackResponse(request, 405, 'Method Not Allowed');
      return;
    }
    if (!cfg.smsEnabled || !this._isAllowedInbound(remote, cfg)) {
      this._sendStackResponse(request, 403, 'Forbidden');
      return;
    }
    const headers = request.headers || {};
    const rawText = decodeSipText(request).trim();
    const configuredGateway = String(cfg.smsGatewayUser || '').trim();
    const fromUser = sipUser(identityUri(headers.from));
    const statusHeader = headerText(headers['x-vsa-sms-status']);
    const forwardedFrom = headerText(headers['x-vsa-sms-from']);
    // 手机后台的 SIP 配置只让它以分机（如 602）注册到 PBX；插件仍需知道外网号码
    // 应该交给哪个分机。未显式配置 smsGatewayUser 时，从手机网关发来的首条短信
    // （转发短信或回执，均带 X-VSA-SMS-From）自动识别并记住该分机，省去重复配置。
    // PBX 已把 From 重写为认证分机；显式配置 smsGatewayUser 时以配置为准。
    if (!configuredGateway && fromUser && forwardedFrom
      && fromUser !== String(cfg.username || '').trim()) {
      if (this._learnedGatewayUser !== fromUser) {
        this._learnedGatewayUser = fromUser;
        this._log(`自动识别手机网关分机：${fromUser}`);
        this.emit('sms-gateway-learned', fromUser);
      }
    }
    // 显式配置优先；未配置时使用自动识别的网关分机。只有网关分机发出的
    // X-VSA-* 头才可信，其他来源即使带同样的头也不采信。
    const gatewayUser = configuredGateway || this._learnedGatewayUser;
    const trustedGateway = Boolean(gatewayUser) && fromUser === gatewayUser;
    const contentType = headerText(headers['content-type']).toLowerCase();
    const isJsonType = contentType.includes('application/json');
    let jsonBody = null;
    if (rawText && isJsonType) {
      try {
        const parsed = JSON.parse(rawText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          jsonBody = parsed;
        }
      } catch {
        // 非法 JSON 不在这里报错：后续按回执头或普通短信路径判断。
      }
    }
    const receiptShape = Boolean(statusHeader)
      || (isJsonType && jsonBody && (jsonBody.id !== undefined || jsonBody.status !== undefined));
    if (receiptShape) {
      if (!trustedGateway) {
        // 回执只信任网关分机；伪造回执直接拒绝，既不显示成普通短信也不更新发送状态。
        this._sendStackResponse(request, 403, 'Forbidden');
        return;
      }
      const id = headerText(headers['x-vsa-sms-id'])
        || (typeof jsonBody?.id === 'string' ? jsonBody.id.trim() : '');
      const status = (statusHeader
        || (typeof jsonBody?.status === 'string' ? jsonBody.status.trim() : '')).toLowerCase();
      if (!id || !SMS_STATUS_VALUES.has(status)) {
        this._sendStackResponse(request, 400, 'Bad Request');
        return;
      }
      const reason = headerText(headers['x-vsa-sms-reason'])
        || (typeof jsonBody?.reason === 'string' ? jsonBody.reason.trim() : '');
      const peer = headerText(headers['x-vsa-sms-from']);
      const timestamp = new Date().toISOString();
      this._sendStackResponse(request, 200, 'OK');
      // 回执只更新发送状态与日志，不 emit 'sms'，避免被当成新短信展示或触发 AI 回复。
      this.emit('sms-status', { id, status, reason, peer, timestamp });
      this._recordSms({
        event: 'sms',
        id,
        direction: 'out',
        peer,
        text: '',
        timestamp,
        status,
        reason,
        route: 'gateway',
      });
      return;
    }
    const text = rawText;
    if (!text || Array.from(text).length > cfg.smsMaxChars) {
      this._sendStackResponse(request, 413, 'Payload Too Large');
      return;
    }
    this._sendStackResponse(request, 200, 'OK');
    // 只有可信网关转发的普通短信才使用 X-VSA-SMS-From 作为原始发件人；
    // 其他来源回退到现有 PAI/Remote-Party-ID/From 解析。
    const gatewayPeer = trustedGateway ? headerText(headers['x-vsa-sms-from']) : '';
    const message = {
      id: crypto.randomUUID(),
      event: 'sms',
      direction: 'in',
      peer: gatewayPeer || resolveInboundPeer(request) || 'unknown',
      text,
      timestamp: new Date().toISOString(),
      status: 'received',
    };
    this.emit('sms', message);
    this._recordSms(message);
  }

  /**
   * 通过 SIP MESSAGE 发送短信（Digest 401/407 最多重试两次）。
   * @param {{ target: { number: string, alias?: string }, text: string }} options 目标与正文。
   * @returns {Promise<object>} 已发送的短信记录。
   * @throws {Error} 功能关闭、正文非法、忙线配置冲突、认证/发送/超时失败时抛出。
   */
  async sendSms({ target, text } = {}) {
    if (this._disposed) {
      throw new Error('SIP 通知插件已卸载。');
    }
    const normalized = String(text ?? '').trim();
    if (!normalized) {
      throw new Error('短信内容不能为空。');
    }
    let cfg = this.config;
    if (!cfg.smsEnabled) {
      throw new Error('短信功能未启用。');
    }
    if (Array.from(normalized).length > cfg.smsMaxChars) {
      throw new Error(`短信内容过长，最多 ${cfg.smsMaxChars} 字。`);
    }
    if (!target?.number) {
      throw new Error('短信收件人无效。');
    }
    // 路由判定与网关字节上限在起栈/注册前先做一次，配置错误应尽早失败。
    const initialGatewayUser = smsGatewayUserFor(cfg, target.number, this._learnedGatewayUser);
    if (initialGatewayUser && Buffer.byteLength(normalized, 'utf8') > SMS_GATEWAY_MAX_BYTES) {
      throw new Error(`短信内容过长：经手机网关发送最长约 ${SMS_GATEWAY_MAX_BYTES} 字节（UTF-8），请缩短内容。`);
    }
    if (!this._busy) {
      this._password = await this._readPassword();
      await this._ensureReady();
    } else if (!this._stack?.active) {
      throw new Error('当前通话尚未就绪，无法发送短信。');
    }
    const stack = this._stack;
    const instance = stack?._instance;
    if (!stack?.active || !instance) {
      throw new Error('SIP 栈未启动，无法发送短信。');
    }
    cfg = this.config;
    const password = this._password || await this._readPassword();
    if (this._stackSignature(password) !== this._stackSignatureValue) {
      throw new Error('通话进行中不能切换连接配置发送短信。');
    }
    // 等栈就绪期间配置可能变化，这里按最新配置重新判定路由与字节上限。
    const gatewayUser = smsGatewayUserFor(cfg, target.number, this._learnedGatewayUser);
    if (gatewayUser && Buffer.byteLength(normalized, 'utf8') > SMS_GATEWAY_MAX_BYTES) {
      throw new Error(`短信内容过长：经手机网关发送最长约 ${SMS_GATEWAY_MAX_BYTES} 字节（UTF-8），请缩短内容。`);
    }
    const id = crypto.randomUUID();
    try {
      await messageTransaction({
        instance,
        cfg,
        localAddress: this._localAddress,
        password,
        number: target.number,
        toUser: gatewayUser || undefined,
        headers: gatewayUser
          ? { 'x-vsa-dial': target.number, 'x-vsa-sms-id': id }
          : undefined,
        text: normalized,
      });
    } catch (error) {
      // 未配置手机网关时，外网号码会被 PBX 以 404 拒绝（它只认分机）；补一句可操作的提示。
      if (!gatewayUser && /\b404\b/.test(String(error?.message || ''))) {
        throw new Error(`${error.message}（如果目标是外网手机号，请先在设置中填写“手机网关分机”）`);
      }
      throw error;
    }
    const message = {
      id,
      event: 'sms',
      direction: 'out',
      peer: target.number,
      text: normalized,
      timestamp: new Date().toISOString(),
      status: gatewayUser ? 'accepted' : 'sent',
    };
    if (gatewayUser) {
      message.route = 'gateway';
    }
    this.emit('sms', message);
    this._recordSms(message);
    return message;
  }

  /**
   * 所有外呼的唯一入口与并发闸门：同步校验参数后置 _busy，再读取密码、确
   * 保栈与注册就绪并执行 _placeCall()；finally 无条件释放忙标志，并把本次
   * 呼叫结果交给可选呼叫日志器。
   * @param {object} target 已解析的收件人目标 { alias, number }。
   * @param {Uint8Array|{ rawPcm: Uint8Array, sampleRate: number }} audio PCM 源；裸 Uint8Array 按 8kHz s16le PCM 解释。
   * @param {AbortSignal} [signal] 外部取消信号；调用前已 abort 时直接拒绝。
   * @param {object} [options] 传给 _placeCall() 的选项（capture/onReply/maxRounds/kind）。
   * @returns {Promise<object>} 通话概要，字段见 _placeCall() 的返回值。
   * @throws {Error} 已卸载、忙、目标/音频/采样率无效、已取消，或密码、起栈、注册、呼叫任一阶段失败时抛出。
   * @sideEffect 置位/复位 _busy，读写注册与栈状态，可能触发网络注册、完整呼叫和呼叫日志写入。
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
    // 仅响铃模式不播放任何音频，因此跳过音频源校验；普通通知仍要求可播放的 PCM。
    const ringOnly = options.ringOnly === true;
    let source = audio;
    if (!ringOnly) {
      // 裸字节按 8kHz s16le PCM 解释，供只传 PCM 的调用路径使用。
      source = audio instanceof Uint8Array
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
    }
    // 拨号前先看外部取消，避免已取消的请求进入建栈/注册等副作用。
    if (signal?.aborted) {
      throw new Error('通知已取消。');
    }

    // 闸门在第一个 await 之前同步置位，覆盖后续全部异步阶段；任何失败由
    // finally 复位，防止把通知器永久锁死。
    const startedAt = new Date().toISOString();
    const startedMs = Date.now();
    let outcome = 'failed';
    let result;
    let failure;
    this._busy = true;
    try {
      // 密码与配置都按本次操作重新读取；_ensureReady() 负责按签名复用或
      // 重建栈，并在 register=true 时补注册。
      this._password = await this._readPassword();
      await this._ensureReady();
      try {
        result = await this._placeCall(target, source, signal, options);
      } catch (error) {
        // 服务器侧注册绑定失效或连接切换时会以 403 拒绝 INVITE；重新 REGISTER
        // 后只重试一次（仅 register=true 且信号未取消），避免把未接通电话变成
        // 对目标号码的无限重拨。重试仍失败时保留原始错误并照常 fail-closed。
        if (!this._shouldRetryForbidden(error, signal)) {
          throw error;
        }
        this._log('SIP 呼叫被 403 拒绝，重新注册后重试一次。');
        this._registration = null;
        this._clearRegisterTimer();
        await this._ensureReady();
        result = await this._placeCall(target, source, signal, options);
      }
      // 仅响铃模式未接听（振铃超时）仍算提醒已送达，但日志按 no-answer 记录，避免误报接通。
      outcome = ringOnly && result?.answered === false ? 'no-answer' : 'completed';
      return result;
    } catch (error) {
      failure = error;
      // 外呼/通知等经 _placeCall() 失败时，若对端给出了明确的 SIP 最终响应
      // （如 603 拒接、486 忙线、480 暂时无法接通），日志 outcome 与界面标签
      // 同样要与真正的呼叫失败区分；无状态码的本地/网络/协商错误仍归为 failed。
      outcome = error?.sipOutcome || (error?.sipStatus ? sipStatusOutcome(error.sipStatus) : 'failed');
      throw error;
    } finally {
      // 无论成功、取消还是抛错都释放单通闸门；AI 播报在写日志前先完成回复转写，
      // 让同一条呼叫记录同时带上播报原文与对方回复。
      this._busy = false;
      if (outcome === 'completed' && typeof options.onComplete === 'function') {
        try {
          await options.onComplete(result);
        } catch (error) {
          this._log(`呼叫完成回调失败：${errorText(error)}`);
        }
      }
      const recordResult = result ? { ...result } : {};
      if (options.ai === true) {
        recordResult.ai = true;
        if (options.broadcastText) {
          recordResult.broadcastText = options.broadcastText;
        }
      }
      this._recordCall({
        kind: options.kind,
        outcome,
        recipient: target.alias,
        startedAt,
        endedAt: new Date().toISOString(),
        durationMs: Math.max(0, Date.now() - startedMs),
        result: result || options.ai === true ? recordResult : undefined,
        error: failure,
      });
    }
  }

  /**
   * 单向通知入口：播放（可选收音）一段音频。capture 未显式给出时按当前
   * recognizeSpeech 决定，显式 true/false 优先；配置每次调用重新读取。
   * @param {object} target 收件人目标。
   * @param {Uint8Array|{ rawPcm: Uint8Array, sampleRate: number }} audio PCM 音频源。
   * @param {AbortSignal} [signal] 取消信号。
   * @param {{ capture?: boolean, kind?: string, ai?: boolean, broadcastText?: string, onComplete?: (result: object) => void|Promise<void> }} [options] 是否在播放后收音、呼叫类型、AI 播报原文与完成回调（在写日志前执行）。
   * @returns {Promise<object>} 通话概要（同 _runCall()）。
   * @throws {Error} 继承 _runCall() 的全部错误。
   */
  async notify(target, audio, signal, options = {}) {
    return await this._runCall(target, audio, signal, {
      capture: options.capture === undefined
        ? this.config.recognizeSpeech
        : options.capture === true,
      kind: options.kind,
      ai: options.ai === true,
      broadcastText: options.broadcastText,
      onComplete: options.onComplete,
    });
  }

  /**
   * 仅响铃入口：拨号后等待对方接听或 `ringTimeoutMs` 到期，不播放也不收音。
   * 对方接听后静默挂断；振铃超时视为提醒已送达（`answered: false`），不报错。
   * @param {object} target 收件人目标。
   * @param {AbortSignal} [signal] 取消信号。
   * @param {{ kind?: string }} [options] 呼叫类型（写入呼叫日志用）。
   * @returns {Promise<object>} 通话概要；仅响铃结果带 `ringOnly: true` 与 `answered`。
   * @throws {Error} 继承 _runCall() 的错误；对端拒接、忙线或网络失败仍抛出。
   */
  async ring(target, signal, options = {}) {
    return await this._runCall(target, null, signal, {
      ringOnly: true,
      capture: false,
      kind: options.kind,
    });
  }

  /**
   * 判断一次呼叫失败是否属于「重新注册后可以安全重试一次」的 403：
   * 只有配置开启 REGISTER、外部信号未取消，且错误文本明确包含 403/Forbidden 时为 true。
   * 业务层不会把重试失败当作接通、拒绝或其他终态，只继续抛给上层。
   * @param {unknown} error 本次 `_placeCall()` 抛出的错误。
   * @param {AbortSignal} [signal] 调用方取消信号。
   * @returns {boolean} 是否应刷新注册并重试。
   * @sideEffect 无；每次重新读取当前配置。
   */
  _shouldRetryForbidden(error, signal) {
    if (signal?.aborted) {
      return false;
    }
    if (!/403|Forbidden/i.test(String(error?.message || error))) {
      return false;
    }
    try {
      return this.config.register === true;
    } catch {
      return false;
    }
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
   * @param {{ onReply: (round: object) => ({ nextSource?: object } | void | Promise<{ nextSource?: object } | void>), maxRounds?: number, kind?: string }} options 每轮回调、轮数上限（正整数，默认 2）与呼叫类型（写入呼叫日志用）。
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
      kind: options.kind,
    });
  }

  /**
   * 当前注册是否仍属于这个栈且尚未过期。过期注册即使仍带着 registered
   * 标记也不能复用，否则进程休眠或续期定时器被跳过后的首次呼叫会漏注册。
   * @returns {boolean} 栈身份一致、栈仍 active 且 expiresAt 晚于当前时间时为 true。
   */
  _hasFreshRegistration() {
    const registration = this._registration;
    return Boolean(
      registration?.registered
      && registration.stack === this._stack
      && this._stack?.active
      && registration.expiresAt > Date.now(),
    );
  }

  /**
   * 丢弃本地注册状态并重新 REGISTER；用于服务器返回 403 时刷新 Contact/绑定。
   * 仅在空闲时调用，避免打断正在进行的通话。
   * @returns {Promise<void>} 重新注册完成或确认无需注册后 resolve。
   */
  async refreshRegistration() {
    if (this._disposed) {
      throw new Error('SIP 通知插件已卸载。');
    }
    if (this._busy) {
      throw new Error('通话进行中，无法重新注册。');
    }
    this._registration = null;
    this._clearRegisterTimer();
    this._password = await this._readPassword();
    await this._ensureReady();
  }

  /**
   * 判断被关闭的出站传输流是否通往当前配置的 SIP 服务器。
   * 对端 Contact 直连（如入站 BYE 走对端地址）断流不应误伤服务器注册状态。
   * @param {{host?: string, address?: string, port?: number|string}|undefined} info 传输层给出的远端信息。
   * @param {object} cfg 当前规范化配置。
   * @returns {boolean} 端口一致且主机名或解析地址命中配置 server 时为 true。
   */
  _isServerFlow(info, cfg) {
    if (!info || !cfg) {
      return false;
    }
    if (Number(info.port) !== Number(cfg.port)) {
      return false;
    }
    const configured = String(cfg.server || '').toLowerCase().replace(/^\[|\]$/g, '');
    const flowHost = String(info.host || '').toLowerCase();
    const flowAddress = String(info.address || '').toLowerCase();
    return flowHost === configured || flowAddress === configured;
  }

  /**
   * 处理出站 TLS/TCP 流关闭：注册绑定依赖该服务器连接，一旦连接断开，本地
   * 注册状态必须立即作废并在后台重新 REGISTER；否则下一次呼叫会复用“看似
   * 有效”的旧注册，在新连接上被服务器以 403 拒绝。旧栈、配置不匹配、去往
   * 对端 Contact 的连接断开都忽略。
   * @param {object} stack 触发事件所属的 SipStack。
   * @param {{protocol?: string, host?: string, address?: string, port?: number|string}} info 远端信息。
   * @returns {void}
   * @sideEffect 可能清空 _registration/续期定时器，并启动或安排后台重新注册。
   */
  _handleTransportClose(stack, info) {
    if (this._disposed || !stack || this._stack !== stack) {
      return;
    }
    let cfg;
    try {
      cfg = this.config;
    } catch {
      return;
    }
    if (!this._isServerFlow(info, cfg)) {
      return;
    }
    // 只有已存在注册时才有“本地注册仍有效但承载它的连接已消失”的窗口；
    // 首次注册/断线后的在途注册若失败，由 _register()/预热路径自己的超时与
    // 退避重试兜底，避免这里重复触发同一轮注册。
    if (this._registration?.stack !== stack) {
      return;
    }
    this._registration = null;
    this._clearRegisterTimer();
    this._log('SIP 服务器连接已断开，本地注册作废并准备重新注册。');
    // 立即尝试重注册；若正忙，_runStartupAttempt() 会自行避让并退避，
    // 不打断正在进行的通话。真实断线时尽量把不可被叫窗口压到最短。
    void this._runStartupAttempt(1);
  }

  /**
   * 确保 SIP 栈与（register=true 时）注册可用：建栈签名变化时先停旧栈；
   * 栈不存在或非 active 时启动；register=false 时清续期并丢弃注册；否则
   * 在注册不存在、已过期或属于别的栈时重新注册。
   * @returns {Promise<void>} 栈与所需注册就绪后 resolve。
   * @throws {Error} _startStack() 或 _register() 失败时向上抛出。
   * @sideEffect 可能停止/启动栈、清注册定时器与状态、发送 REGISTER。
   */
  async _ensureReady() {
    // 配置和密码在等待启动/注册期间可能变化；最多收敛三轮，每轮都按最新配置
    // 重新校验栈签名，避免把按旧配置启动的栈或旧注册状态交给新操作使用。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const password = await this._readPassword();
      if (this._disposed) {
        throw new Error('SIP 通知插件已卸载。');
      }
      this._password = password;
      const signature = this._stackSignature(password);
      // 本地端口、传输方式、TLS 身份、RTP 端口等建栈参数一旦变化，旧栈和
      // 注册状态都不再可用；在发下一次呼叫前先重建，避免新配置配旧连接。
      if (this._stack && (this._stackSignatureValue !== signature || !this._stack.active)) {
        await this._stopStack();
      }
      if (!this._stack) {
        // 栈缺失或不活跃（例如上次超时被停掉）时重建；_starting 会合并并发请求。
        await this._startStack();
      }
      const cfg = this.config;
      // 共享的 _starting 可能来自另一份配置；启动完成后再次比对签名，不匹配就重来。
      if (!this._stack?.active || this._stackSignatureValue !== this._stackSignature(this._password)) {
        continue;
      }
      if (!cfg.register) {
        // 关闭 REGISTER 时停止续期，也不复用之前建立的注册。
        this._clearRegisterTimer();
        this._registration = null;
        return;
      }
      if (this._hasFreshRegistration()) {
        return;
      }
      try {
        // 未注册、注册已过期、上次续期失败或栈已重建时补注册。
        await this._register();
      } catch (error) {
        if (error?.code === 'SIP_STACK_CHANGED') {
          continue;
        }
        throw error;
      }
      if (this._stack?.active && this._hasFreshRegistration()) {
        return;
      }
    }
    throw new Error('SIP 连接配置在准备过程中持续变化，请稍后重试。');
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
      // register 决定承载绑定的 TLS/TCP 流是否长期保活，属于建栈参数；
      // 在运行期切换 register 时重建栈，避免沿用另一套流回收策略。
      register: cfg.register,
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
      // 延迟引用栈自身：传输层可能在建栈后任何时刻回报出站流关闭，
      // 回调里据此对比当前栈并作废旧注册。
      let stackRef = null;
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
        // 开启 REGISTER 时不让出站 TLS/TCP 流在 120s 空闲后自动销毁：
        // 注册有效期 300s、续期在 240s，连接先断会留下“注册未过期但
        // 服务器绑定已失效”的窗口，下一次呼叫直接新建连接会被 403 拒绝。
        // 关闭 REGISTER 时保留旧的 120s 空闲回收，避免无注册用途的长连接。
        streamIdleTimeoutMs: cfg.register ? 0 : 120000,
        // 服务器连接真正断开（含对端关闭）时由传输层回调，
        // 用作废本地注册并尽快重新 REGISTER。
        onTransportClose: (info) => this._handleTransportClose(stackRef, info),
        ringTimeLimit: cfg.ringTimeoutMs + 2000,
        cancelTimeout: 2000,
        timerB: cfg.ringTimeoutMs + 5000,
        logger: {
          // 栈内部错误统一走注入的 log 回调，与插件其余日志保持同一出口。
          error: (error) => this._log(`SIP 栈错误：${error?.message || error}`),
        },
      });
      stackRef = stack;
      // 监听栈级 error 事件，防止异步错误无人接收导致进程异常退出。
      stack.on('error', (error) => this._log(`SIP 栈错误：${error?.message || error}`));
      // 入站 INVITE 与 SIP MESSAGE 由栈事件交给上层；监听器随栈对象一起释放。
      stack.on('invite', (dialog, remote) => this._handleIncomingInvite(dialog, remote));
      stack.on('message', (request, remote) => this._handleIncomingMessage(request, remote));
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
      this._clearRegisterTimer();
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
   * 栈上的 _registering Promise，避免重复注册；旧栈的注册不会被新栈复用。
   * @returns {Promise<void>} 注册成功并调度续期后 resolve。
   * @throws {Error} 栈未启动、密码不可读、发送/签名失败、认证重试耗尽、服务器返回 >=300、Expires<=0 或 registerTimeoutMs 超时时抛出。
   * @sideEffect 发送 SIP REGISTER，可能更新 _password 与 _registration，并设置 _registerTimer。
   */
  async _register() {
    const stack = this._stack;
    const instance = stack?._instance;
    if (!stack?.active || !instance) {
      throw new Error('SIP 栈未启动，无法注册。');
    }
    // 只有同一个栈上的注册尝试才能合并；旧栈的迟到 Promise 不能阻塞新栈注册。
    if (this._registering && this._registeringStack === stack) {
      return this._registering;
    }
    // 整个注册交换（含认证重试）封装在一个 Promise 内；finally 负责释放去重句柄。
    const task = (async () => {
      const password = await this._readPassword();
      if (this._disposed) {
        throw new Error('SIP 通知插件已卸载。');
      }
      const cfg = this.config;
      const signature = this._stackSignature(password);
      // 注册前再次确认栈和配置未变；否则按新配置构造的 REGISTER 会发到旧连接上。
      if (this._stack !== stack || !stack.active || this._stackSignatureValue !== signature) {
        throw stackChangedError('SIP 栈或配置在注册前发生变化。');
      }
      this._password = password;
      // 事务细节（请求构造、Digest 重试、超时、Expires 解析）在 transactions.js；
      // 这里只保留栈/签名一致性校验与注册状态编排。
      const expires = await registerTransaction({
        instance,
        cfg,
        localAddress: this._localAddress,
        password,
      });

      // 响应可能在等待期间跨过配置变更或栈重建；只有仍属于同一个栈/签名才发布注册状态。
      if (this._disposed) {
        throw new Error('SIP 通知插件已卸载。');
      }
      if (
        this._stack !== stack
        || !stack.active
        || this._stackSignatureValue !== signature
        || this._stackSignature(this._password) !== signature
      ) {
        throw stackChangedError('SIP 栈在注册期间发生变化，放弃本次注册。');
      }
      if (!this.config.register) {
        this._registration = null;
        return;
      }
      // 只有拿到正的授予时长才走到这里；记录过期时刻并按 80% 安排续期。
      this._registration = {
        registered: true,
        expiresAt: Date.now() + expires * 1000,
        stack,
      };
      this._scheduleRegisterRefresh(expires, stack, signature);
    })().finally(() => {
      // 只清理自己这一轮；旧栈的迟到任务不能清掉新栈正在进行的注册句柄。
      if (this._registering === task) {
        this._registering = null;
        this._registeringStack = null;
      }
    });
    this._registering = task;
    this._registeringStack = stack;
    return task;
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
   * 在授予有效期约 80% 后尝试续期注册。回调只在定时器仍属于调度时的栈/
   * 凭据（签名未变）、插件未卸载且 register 仍开启时执行；续期失败会清空
   * _registration 并按指数退避重试，直到成功、配置变化或插件卸载。
   * @param {number} expiresSeconds 服务器授予的注册有效期（秒）。
   * @param {object} [stack] 调度时的栈对象，用于拒绝旧栈定时器污染新栈。
   * @param {string} [signature] 调度时的建栈签名。
   * @returns {void}
   * @sideEffect 重设 _registerTimer；回调触发后可能发送 REGISTER、更新 _registration 并写日志。
   */
  _scheduleRegisterRefresh(
    expiresSeconds,
    stack = this._stack,
    signature = this._stackSignatureValue,
  ) {
    this._clearRegisterTimer();
    // 在过期前留 20% 余量；不设 5 秒下限，否则服务器授予短有效期时会等到过期后
    // 才续期。setTimeout 只有 32 位上限，超长有效期要截断避免溢出成立即触发。
    const refreshMs = Math.max(100, Math.min(2_147_483_647, Math.floor(expiresSeconds * 1000 * 0.8)));
    // 回调捕获调度时的栈与签名：栈已重建、被停掉或插件已卸载时静默退出，
    // 防止旧定时器把新栈/新凭据注册到错误的注册上下文。
    this._registerTimer = setTimeout(async () => {
      this._registerTimer = null;
      if (this._disposed) {
        return;
      }
      try {
        if (!this.config.register) {
          this._registration = null;
          return;
        }
        if (this._stack !== stack || this._stackSignatureValue !== signature) {
          // 配置或栈已切换：旧签名不能继续续期，改按最新配置重建并补注册，
          // 否则空闲时这次配置变更会让号码绑定在过期后悄悄消失。
          void this._runStartupAttempt(1);
          return;
        }
        await this._register();
      } catch (error) {
        if (this._disposed || this._stack !== stack) {
          return;
        }
        // 续期失败时清空注册状态，让下一次 _ensureReady() 重新发起完整注册；
        // 同一栈上的短暂网络失败则继续退避重试，避免空闲期间注册长期丢失。
        this._registration = null;
        if (error?.code === 'SIP_STACK_CHANGED') {
          return;
        }
        this._log(`SIP 注册续期失败：${error.message || error}`);
        this._scheduleRegisterRetry(stack, signature, 1);
      }
    }, refreshMs);
    // 不阻止 Node 进程退出；真正释放仍依赖 _clearRegisterTimer() 的 clearTimeout。
    this._registerTimer.unref?.();
  }

  /**
   * 注册续期失败后的指数退避重试（1s 起，封顶 60s）。只对调度时的同一个
   * 栈和签名重试；栈被停止/重建、配置变化或插件卸载后自动停止，避免向旧
   * 连接发送请求或产生永不停止的定时器。
   * @param {object} stack 需要保持注册的栈对象。
   * @param {string} signature 调度时的建栈签名。
   * @param {number} attempt 当前重试次数，从 1 开始。
   * @returns {void}
   * @sideEffect 重设 _registerTimer；到点后可能发送 REGISTER 并更新 _registration。
   */
  _scheduleRegisterRetry(stack, signature, attempt) {
    if (this._disposed) {
      return;
    }
    this._clearRegisterTimer();
    const delayMs = Math.min(60_000, 1000 * 2 ** Math.min(attempt - 1, 6));
    this._registerTimer = setTimeout(async () => {
      this._registerTimer = null;
      if (this._disposed) {
        return;
      }
      try {
        const cfg = this.config;
        if (!cfg.register) {
          this._registration = null;
          return;
        }
        // 栈已停止/重建或签名已变：旧栈的续期重试到此为止，下一次操作会重新收敛。
        if (this._stack !== stack || this._stackSignatureValue !== signature || !stack.active) {
          void this._runStartupAttempt(1);
          return;
        }
        await this._register();
      } catch (error) {
        if (this._disposed || this._stack !== stack) {
          return;
        }
        this._registration = null;
        if (error?.code === 'SIP_STACK_CHANGED') {
          return;
        }
        // 首次失败已在续期回调记录；长期重试时每 10 次提示一次，避免刷屏。
        if (attempt % 10 === 0) {
          this._log(`SIP 注册续期仍失败（第 ${attempt} 次重试）：${error.message || error}`);
        }
        this._scheduleRegisterRetry(stack, signature, attempt + 1);
      }
    }, delayMs);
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
        // 仅响铃的目标是提醒而不是接通；振铃到超时说明电话已经响过，按已提醒返回。
        if (options.ringOnly === true) {
          return {
            callId,
            answeredAt: null,
            answered: false,
            ringOnly: true,
            audioCodec: null,
            audioCodecId: null,
            audioMs: 0,
            rtpPacketsSent: 0,
            replyAudioMs: 0,
            speechDetected: false,
            listenEndedReason: null,
            rounds: [],
          };
        }
        const timeoutError = new Error(`SIP 电话在 ${Math.round(cfg.ringTimeoutMs / 1000)} 秒内无人接听，已取消呼叫。`);
        // 显式标记无人接听：_runCall() 据此把日志 outcome 记为 no-answer 而非笼统的 failed。
        timeoutError.sipOutcome = 'no-answer';
        throw timeoutError;
      }
      const rejectedError = new Error(describeSipFailure(error));
      // 保留原始 SIP 最终响应码，供 _runCall() 把对端拒接/忙线等与真正失败区分。
      rejectedError.sipStatus = sipRejectionStatus(error);
      throw rejectedError;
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
    // 仅响铃模式：对方接听后不协商媒体、不播放也不收音，短暂静音后直接挂断。
    if (options.ringOnly === true) {
      try {
        if (cfg.hangupDelayMs > 0) {
          await delay(cfg.hangupDelayMs);
        }
      } finally {
        await this._safeBye(dialog);
      }
      return {
        callId,
        answeredAt,
        answered: true,
        ringOnly: true,
        audioCodec: null,
        audioCodecId: null,
        audioMs: 0,
        rtpPacketsSent: 0,
        replyAudioMs: 0,
        speechDetected: false,
        listenEndedReason: null,
        rounds: [],
      };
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
   * 对端在 CANCEL 后迟迟不返回最终响应时，本地结束待决 Dialog 并释放 RTP/套接字。
   * 收到正常 end 事件会清除兜底定时器；定时器 unref，不阻止进程退出。
   * @param {object} dialog 待决 vendored Dialog。
   * @param {string} [reason='cancel-timeout'] 本地强制结束原因。
   * @returns {void}
   */
  _schedulePendingInviteCleanup(dialog, reason = 'cancel-timeout') {
    if (!dialog || dialog.state === 'active' || dialog.state === 'ended') {
      return;
    }
    const timer = setTimeout(() => {
      if (dialog.state === 'active' || dialog.state === 'ended') {
        return;
      }
      try {
        dialog._end?.(reason);
      } catch (error) {
        this._log(`清理未决 SIP 对话失败：${errorText(error)}`);
      }
    }, CANCEL_CLEANUP_DELAY_MS);
    timer.unref?.();
    if (typeof dialog.once === 'function') {
      dialog.once('end', () => clearTimeout(timer));
    }
  }

  /**
   * 处理挂断/超时后才到达的出向应答：仍 active 时发送 BYE，未接通时继续 CANCEL 并
   * 安排本地兜底清理，确保迟到的 200 OK 不会留下无人管理的媒体会话。
   * @param {object} dialog 迟到的应答对话。
   * @param {object} stack 发起该呼叫时所在的栈。
   * @returns {Promise<void>}
   */
  async _discardLateDialog(dialog, stack) {
    if (!dialog || dialog.state === 'ended') {
      return;
    }
    if (dialog.state === 'active') {
      await this._safeBye(dialog);
      return;
    }
    cancelPendingInvite(stack, dialog);
    this._schedulePendingInviteCleanup(dialog);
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
    let cfg = null;
    try {
      cfg = this.config;
    } catch {
      cfg = null;
    }
    let lastError = null;
    // 入站直连对端 Contact 在 NAT/代理后可能不可达；超时后立即改经配置的
    // SIP 服务器重发一次 BYE。出站仍保留两次直连重试。
    const maxAttempts = dialog.direction === 'inbound' ? 1 : 2;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (dialog.state === 'ended') {
        return;
      }
      const restoreRoute = this._useConfiguredInDialogRoute(dialog, cfg);
      try {
        // 限制 BYE 的等待时间，避免对端不回应时收尾永远挂起。UDP 上首包可能
        // 丢失；未收到任何最终响应时重发一次 BYE，收到响应（含非 2xx）即停。
        const timeoutMs = attempt === 0
          ? (dialog.direction === 'inbound' ? Math.min(this.config.hangupWaitMs, 1200) : this.config.hangupWaitMs)
          : Math.min(this.config.hangupWaitMs, 1000);
        const response = await withTimeout(dialog.bye(), timeoutMs, '挂断等待超时。');
        dialog._lastByeResult = {
          status: Number(response?.status) || null,
          reason: response?.reason || '',
          via: 'direct',
        };
        if (response && Number(response.status) >= 300) {
          this._log(`SIP 挂断被对端拒绝：${response.status} ${response.reason || ''}`.trim());
        }
        return;
      } catch (error) {
        lastError = error;
        dialog._lastByeResult = {
          error: error?.message || String(error),
          via: 'direct',
        };
        if (dialog.state === 'ended') {
          return;
        }
      } finally {
        restoreRoute();
      }
    }
    if (dialog.direction === 'inbound') {
      const fallback = await this._safeByeViaServer(dialog);
      if (fallback) {
        return;
      }
    }
    this._log(`SIP 挂断未收到确认：${lastError?.message || lastError}`);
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

  /**
   * 入站 BYE 直连对端 Contact 超时后的兜底：把 BYE 发往配置的 SIP 服务器，
   * 让服务器/中继按被叫用户路由回其他客户端。只修改本次 Dialog 的路由字段，
   * 失败时恢复原值，最终仍由 _safeBye 清理本地状态。
   * @param {object} dialog 入站 vendor Dialog。
   * @returns {Promise<boolean>} 发出并收到最终响应时返回 true。
   */
  async _safeByeViaServer(dialog) {
    let cfg;
    try {
      cfg = this.config;
    } catch {
      return false;
    }
    if (!cfg?.server || typeof dialog?._buildRequest !== 'function' || typeof dialog?._sipSend !== 'function') {
      return false;
    }
    const remoteUri = dialog.remoteUri || dialog.request?.headers?.from?.uri || '';
    let peer = '';
    try {
      peer = sip.parseUri(remoteUri)?.user || '';
    } catch {
      peer = '';
    }
    if (!peer) {
      return false;
    }
    const host = String(cfg.server).includes(':') && !String(cfg.server).startsWith('[')
      ? `[${cfg.server}]`
      : cfg.server;
    const serverUri = `sip:${peer}@${host}:${cfg.port};transport=${cfg.transport}`;
    const original = {
      remoteTarget: dialog._remoteTarget,
      routeSet: dialog._routeSet,
      natAddress: dialog._natAddress,
    };
    dialog._remoteTarget = serverUri;
    dialog._routeSet = [];
    dialog._natAddress = null;
    this._log(`入站挂断直连未确认，改经 SIP 服务器重发 BYE：${host}:${cfg.port}`);
    try {
      const response = await withTimeout(
        dialog.bye(),
        Math.min(this.config.hangupWaitMs, 1500),
        '经 SIP 服务器挂断等待超时。',
      );
      dialog._lastByeResult = {
        status: Number(response?.status) || null,
        reason: response?.reason || '',
        via: 'server',
      };
      if (response && Number(response.status) >= 300) {
        this._log(`经 SIP 服务器挂断被拒绝：${response.status} ${response.reason || ''}`.trim());
      }
      return true;
    } catch (error) {
      dialog._lastByeResult = {
        error: error?.message || String(error),
        via: 'server',
      };
      return false;
    } finally {
      if (dialog.state !== 'ended') {
        dialog._remoteTarget = original.remoteTarget;
        dialog._routeSet = original.routeSet;
        dialog._natAddress = original.natAddress;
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
    // 先清理实时通话状态并写日志；随后的 stack.stop() 会尽力向活动对话发 BYE。
    this._endAllLiveCalls('stack-stop');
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
    this._clearStartupTimer();
    // 2500ms 是卸载路径的等待上限；超时或错误不抛给宿主，避免阻塞卸载流程。
    await withTimeout(this._stopStack(), 2500, 'SIP 栈关闭超时。').catch(() => {});
  }
}
