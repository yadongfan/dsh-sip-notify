/*
 * dsh-sip-notify vendored SIP Dialog 说明
 *
 * 本文件是 @vexyl.ai/sip 1.0.4 中 Dialog 类的 CommonJS 副本，负责单通 SIP 呼叫的
 * 对话状态机与媒体编排：处理入站应答流程（trying/progress/ringing/accept/reject/decline），
 * 维护对话内的 SDP、Route、Contact、标签与 CSeq，提供发音频、RFC 2833 DTMF、hold/unhold
 * re-INVITE、BYE 和 REFER，并承接 SIP 栈分发的 BYE/ACK/INFO/re-INVITE/REFER/NOTIFY 事件；
 * 最终通过 _end() 统一释放 RTP、定时器与监听器。本模块只导出 EventEmitter 子类 Dialog。
 *
 * 与其它 vendored 模块的关系：依赖 sip.js 解析/序列化 URI 与构造请求，依赖 sdp.js
 * 解析/序列化 SDP，依赖 rtp.js 的 RtpSession 收发媒体，依赖 dtmf.js 发送和检测 DTMF。
 * stack.js 的 _onInvite()/call() 创建 Dialog 并把对话内请求转给此处的 _onXxx() 处理器；
 * 出站呼叫的初始 INVITE 事务、RtpSession 挂载与 localSdp 由 stack.js 预置，本类负责后续
 * 对话操作与入站媒体应答。绝对时间、随机数和媒体编码策略都由这些相邻模块共同决定。
 *
 * 本地补丁点（可搜索 `dsh-sip-notify patch`）：accept() 接收 answerCodec、rtpCodec、
 * srtp、answerProto 与 onBeforeAnswer，用协商出的 PCMU/PCMA/Opus 编码构造 200 OK，
 * 在 audio m-line 写入对应的 rtpmap（及 Opus fmtp）、可选的回显式 crypto 行与
 * RTP/SAVP(F) 协议，并在发送 200 OK 前安装入向 SRTP 钩子。加密本身仍由 rtp.js 的
 * RtpSession 钩子完成，本文件不生成 SRTP 密钥，也不直接读写套接字。
 *
 * 关键不变量/边界：状态使用 init/trying/ringing/active/held/holding/unholding/ended，
 * _end() 对 ended 幂等，清理顺序是先停止定时器与 RTP、再发 'end'、最后移除监听；
 * trying/progress/ringing 只检查状态不检查错误响应；对话内请求在发起前递增 _cseqOut，
 * 而 ACK 显式复用被确认 INVITE 的 CSeq；入站 accept() 只取首条 audio m-line 与首个 fmt
 * 作为默认负载类型，协商结果通过 answerCodec/rtpCodec 显式传入；SDP 解析失败会静默降级；
 * NTP/NAT、To/From 标签和 Contact 都被用于后续对话内请求的路由，不可随意覆盖。
 */

// ============================================================================
// @vexyl.ai/sip — Dialog Class
// T-18: EventEmitter-based Dialog class
// T-19: Promise-based call setup
// T-26: Re-INVITE handling
// T-27: REFER / call transfer
// T-29: Graceful cleanup on call end
// ============================================================================

var EventEmitter = require('events').EventEmitter;
var crypto = require('crypto');
var sip = require('./sip');
var sdp = require('./sdp');
var rtp = require('./rtp');
var dtmf = require('./dtmf');

// ============================================================================
// T-18: EventEmitter-based Dialog
// ============================================================================
//
// Events:
//   'audio'       (pcmBuffer, rtpHeader)  — decoded audio from remote party
//   'dtmf'        (digit, method)         — DTMF digit detected
//   'end'         (reason)                — call terminated
//   'error'       (err)                   — error occurred
//   'ready'       ()                      — RTP session ready
//   'response'    (rs)                    — SIP response received (outbound)
//   'reinvite'    (request)               — re-INVITE received
//   'refer'       (targetUri, request)    — REFER received (call transfer)
//   'transferred' (targetUri)             — REFER sent successfully
//   'hold'        ()                      — call put on hold
//   'unhold'      ()                      — call taken off hold

/**
 * 构造一个 SIP 对话实例，初始化对话标识、状态、SIP/SDP 路由字段、RTP/DTMF 子系统
 * 以及清理所需的簿记。构造本身不发送任何 SIP 消息，也不启动 RTP。
 *
 * @param {object} [options] 对话选项
 * @param {string} [options.callId] Call-ID；缺省生成 UUID（旧版 Node 用 16 字节随机十六进制）
 * @param {'inbound'|'outbound'} [options.direction='inbound'] 决定 To/From 与标签的来源
 * @param {object} [options.request] 入站 INVITE 请求对象，也是构造响应的模板
 * @param {string} [options.localTag] 本地对话标签，入站 200 OK 会强制写到 To tag
 * @param {string} [options.remoteTag] 对端对话标签，用于对话内请求的 To tag
 * @param {string} [options.localUri] 本地 From URI
 * @param {string} [options.remoteUri] 对端 URI，缺少远端 Contact 时作为请求回退目标
 * @param {Function} [options.sipSend] SIP 栈发送函数（响应事务与对话内请求）
 * @param {Function} [options.sipMakeResponse] SIP 响应构造器 (request, status, reason)
 * @param {object} [options.sipOptions] 栈级选项（端口、对外地址、传输等）
 * @param {object} [options.rtp] RTP 选项（port、address、pool、symmetricRtp 等）
 * @param {object} [options.dtmf] 传给 dtmf.DtmfDetector 的检测选项
 * @sideeffect 创建 DtmfDetector 并绑定其 'digit' 监听；初始化状态为 init、CSeq 为 1。
 */
function Dialog(options) {
  EventEmitter.call(this);

  options = options || {};
  // 优先用 CSPRNG UUID；旧版 Node 没有 randomUUID 时退回 randomBytes，仍保持 128 位随机性。
  this.id = options.callId || (crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'));
  this.direction = options.direction || 'inbound';
  this.state = 'init'; // init, trying, ringing, active, held, ended
  // holding/unholding 是 re-INVITE 在途的过渡态，额外用于拒绝并发 hold()/unhold()；
  // 上面的上游枚举注释未列出这两个实际存在的状态。

  // SIP context
  this.request = options.request || null;
  this.localTag = options.localTag || null;
  this.remoteTag = options.remoteTag || null;
  this.localUri = options.localUri || null;
  this.remoteUri = options.remoteUri || null;
  this._cseqOut = 1; // outbound CSeq counter

  // SIP stack reference
  this._sipSend = options.sipSend || null;
  this._sipMakeResponse = options.sipMakeResponse || null;
  this._sipOptions = options.sipOptions || {};

  // RTP session
  this.rtpSession = null;
  this.rtpOptions = options.rtp || {};

  // DTMF detector
  this.dtmfDetector = new dtmf.DtmfDetector(options.dtmf || {});
  // 保存绑定后的监听函数，_end() 必须用同一引用反注册，避免 removeListener 无效导致泄漏。
  this._boundOnDtmf = this._onDtmf.bind(this);
  this.dtmfDetector.on('digit', this._boundOnDtmf);

  // Track pending DTMF send timers for cleanup
  // 每次 sendDtmf() 的递归定时器都登记在这里，保证 _end() 能一次性取消尚未触发的发送。
  this._dtmfTimers = [];

  // SDP state
  this.remoteSdp = null;
  this.localSdp = null;

  // RFC 3261 §12 — Route set for in-dialog requests
  this._routeSet = null;
  // Remote target (Contact URI) for request-URI of in-dialog requests
  this._remoteTarget = null;

  // BYE transaction handle — for cancellation on inbound BYE
  this._byeTransaction = null;
  // NAT traversal — detected public address for in-dialog request routing
  this._natAddress = null;

  // T-29: Cleanup tracking
  // 上游遗留的清理标记，当前代码没有读写它；真正的幂等保护是 _end() 对 ended 的判断。
  this._cleanedUp = false;
}

Dialog.prototype = Object.create(EventEmitter.prototype);
Dialog.prototype.constructor = Dialog;

// ---- Inbound call flow ----

/**
 * 为入站呼叫发送 100 Trying，并把状态切到 trying。
 *
 * @returns {Promise<void>} 发送响应后即 resolve，不等待对端 ACK/后续响应
 * @sideeffect 修改 state，通过 _sipSend 发送 100 响应
 * @throws {PromiseRejection} 缺少 request/sipSend 时 Error('No SIP context')；
 *   已 ended 时 Error('Dialog ended')
 */
Dialog.prototype.trying = function() {
  var self = this;
  // Promise 只把前置校验和同步发送结果统一成异步接口，不等待任何网络回执。
  return new Promise(function(resolve, reject) {
    if (!self.request || !self._sipSend) return reject(new Error('No SIP context'));
    if (self.state === 'ended') return reject(new Error('Dialog ended'));

    self.state = 'trying';
    var rs = self._sipMakeResponse(self.request, 100, 'Trying');
    self._sipSend(rs);
    resolve();
  });
};

// RFC 3261 §13.3.1 — 183 Session Progress (early media)
/**
 * 为入站呼叫发送 183 Session Progress，可携带早期媒体 SDP。
 *
 * @param {object} [options] 选项
 * @param {string|Buffer} [options.sdp] 非空时作为 application/sdp 正文发送
 * @returns {Promise<void>} 响应交给 SIP 栈后 resolve
 * @sideeffect 状态置为 ringing（上游复用该状态表示早期对话）；
 *   options.sdp 存在时设置 content-type 与 content
 * @throws {PromiseRejection} No SIP context / Dialog ended
 */
Dialog.prototype.progress = function(options) {
  var self = this;
  options = options || {};
  // 校验 request/sipSend 并检查 ended；183 与 180 共用 ringing 状态，不引入单独状态。
  return new Promise(function(resolve, reject) {
    if (!self.request || !self._sipSend) return reject(new Error('No SIP context'));
    if (self.state === 'ended') return reject(new Error('Dialog ended'));

    self.state = 'ringing';
    var rs = self._sipMakeResponse(self.request, 183, 'Session Progress');
    if (options.sdp) {
      rs.headers['content-type'] = 'application/sdp';
      rs.content = options.sdp;
    }
    self._sipSend(rs);
    resolve();
  });
};

/**
 * 为入站呼叫发送 180 Ringing 振铃响应。
 *
 * @returns {Promise<void>} 发送响应后 resolve
 * @sideeffect 将 state 置为 ringing 并调用 _sipSend
 * @throws {PromiseRejection} No SIP context / Dialog ended
 */
Dialog.prototype.ringing = function() {
  var self = this;
  // 与 trying/progress 一样以 Promise 包裹同步响应；不检查是否收到 100rel/PRACK。
  return new Promise(function(resolve, reject) {
    if (!self.request || !self._sipSend) return reject(new Error('No SIP context'));
    if (self.state === 'ended') return reject(new Error('Dialog ended'));

    self.state = 'ringing';
    var rs = self._sipMakeResponse(self.request, 180, 'Ringing');
    self._sipSend(rs);
    resolve();
  });
};

/**
 * 接受入站呼叫：解析对端 SDP，建立并启动 RTP 会话，生成 200 OK 的本地 SDP，
 * 保存对话内路由/NAT 信息后发送应答，并在成功时发出 'ready' 事件。
 *
 * @param {object} [options] 入站媒体与 RTP 覆盖项
 * @param {number} [options.payloadType] 强制本地答案使用的 RTP payload type；
 *   未指定时取远端首条 audio m-line 的 fmt[0]，再退到 0（PCMU）
 * @param {number} [options.rtpPort] 本地 RTP 端口覆盖值
 * @param {object} [options.pool] RTP 端口池覆盖值
 * @returns {Promise<Dialog>} RTP 启动成功且 200 OK 已发出后以本 Dialog resolve
 * @sideeffect 创建/启动 RtpSession 并挂监听，写 remoteSdp/localSdp/_routeSet/
 *   _remoteTarget/_natAddress，设 state='active'，发出 'ready'；
 *   RTP 启动失败时停止会话、清除 rtpSession 并 reject
 * @throws {PromiseRejection} No SIP context / Dialog ended / RTP start 错误
 */
Dialog.prototype.accept = function(options) {
  var self = this;
  options = options || {};

  // 异步启动 RTP 后：解析远端 SDP 得到远端 RTP 端点，再发 200 OK；任一步失败都要清理。
  return new Promise(function(resolve, reject) {
    if (!self.request || !self._sipSend) return reject(new Error('No SIP context'));
    if (self.state === 'ended') return reject(new Error('Dialog ended'));

    // Parse remote SDP
    // 对端 SDP 解析失败不应阻断接听：保持 remoteSdp 为空，后续用默认 PCMU 与空远端启动。
    if (self.request.content) {
      try { self.remoteSdp = sdp.parse(self.request.content); } catch(e) {}
    }

    var remoteRtpPort = null;
    var remoteRtpAddr = null;
    var payloadType = options.answerCodec && options.answerCodec.payloadType !== undefined
      ? options.answerCodec.payloadType
      : (options.payloadType !== undefined ? options.payloadType : 0);

    if (self.remoteSdp) {
      var audioMedia = null;
      // 上游仅识别首条 audio m-line；非 audio 媒体与后续 m-line 被忽略。
      if (self.remoteSdp.m) {
        for (var i = 0; i < self.remoteSdp.m.length; i++) {
          if (self.remoteSdp.m[i].media === 'audio') {
            audioMedia = self.remoteSdp.m[i];
            break;
          }
        }
      }
      if (audioMedia) {
        remoteRtpPort = audioMedia.port;
        // 媒体级 c= 覆盖 session 级 c=，这是 SDP 的作用域规则。
        var cLine = audioMedia.c || self.remoteSdp.c;
        if (cLine) remoteRtpAddr = cLine.address;
        if (options.payloadType === undefined && audioMedia.fmt && audioMedia.fmt.length > 0) {
          payloadType = audioMedia.fmt[0];
        }
      }
    }

    var rtpOpts = {
      remoteAddress: remoteRtpAddr,
      remotePort: remoteRtpPort,
      payloadType: payloadType,
      pool: options.pool || self.rtpOptions.pool || undefined,
      port: options.rtpPort || self.rtpOptions.port || undefined,
      address: self.rtpOptions.address || '0.0.0.0',
      // 默认开启 symmetric RTP，便于从实际来源学习 NAT 后的远端 RTP 端口。
      symmetricRtp: self.rtpOptions.symmetricRtp !== false
    };

    self.rtpSession = rtp.createSession(rtpOpts);
    // dsh-sip-notify patch: inbound codec negotiation may select Opus or a
    // non-zero PCMU payload type; bind the negotiated runtime before RTP starts.
    if (options.rtpCodec) {
      self.rtpSession.codec = options.rtpCodec;
    }

    // 把解码后的 PCM 透传给上层，同时把同一 RTP 头交给 DTMF 检测器（RFC 2833 与带内检测）。
    self.rtpSession.on('audio', function(pcm, header) {
      self.emit('audio', pcm, header);
      self.dtmfDetector.processRtp(header);
    });

    // RTP 运行时错误只向 Dialog 上层转发，不在这里隐式结束通话。
    self.rtpSession.on('error', function(err) {
      self.emit('error', err);
    });

    // 端口绑定是异步的：成功后才构造 200 OK，失败则先回收 RTP 会话再 reject。
    self.rtpSession.start(function(err, addr) {
      if (err) {
        // start 可能已部分占有 socket/端口池，reject 前必须摘监听并 stop 以释放资源。
        self.rtpSession.removeAllListeners();
        self.rtpSession.stop();
        self.rtpSession = null;
        return reject(err);
      }

      var publicAddress = self._sipOptions.publicAddress || self._sipOptions.address || addr.address || '127.0.0.1';
      // dsh-sip-notify patch: answer with the negotiated codec (PCMU/Opus)
      // instead of always forcing PCMU/8000.
      var answerCodec = options.answerCodec || null;
      var codecName = answerCodec ? answerCodec.name : (payloadType === 8 ? 'PCMA' : 'PCMU');
      var clockRate = answerCodec ? (answerCodec.clockRate || 8000) : 8000;
      var channels = answerCodec ? (answerCodec.channels || 1) : 1;
      var rtpmapLine = 'rtpmap:' + payloadType + ' ' + codecName + '/' + clockRate
        + (channels > 1 ? '/' + channels : '');
      var answerAttributes = [rtpmapLine];
      if (answerCodec && answerCodec.fmtp) {
        answerAttributes.push('fmtp:' + payloadType + ' ' + answerCodec.fmtp);
      }
      if (options.srtp) {
        // dsh-sip-notify patch: inbound SDES-SRTP answer with our local key.
        answerAttributes.push('crypto:1 ' + options.srtp.profile + ' inline:'
          + Buffer.concat([options.srtp.masterKey, options.srtp.masterSalt]).toString('base64'));
      }
      answerAttributes.push('ptime:20', 'sendrecv', 'rtpmap:101 telephone-event/8000', 'fmtp:101 0-15');

      var answerSdp = {
        v: 0,
        o: { username: '-', id: Date.now(), version: 1, nettype: 'IN', addrtype: 'IP4', address: publicAddress },
        s: 'vexyl',
        c: { nettype: 'IN', addrtype: 'IP4', address: publicAddress },
        t: '0 0',
        m: [{
          media: 'audio',
          port: addr.port,
          proto: options.answerProto || 'RTP/AVP',
          // fmt 固定附带 101 作为 telephone-event；本地 SDP 只记录本端选中的首个音频编码。
          fmt: [payloadType, 101],
          a: answerAttributes
        }]
      };

      self.localSdp = answerSdp;
      var sdpBody = sdp.stringify(answerSdp);

      var rs = self._sipMakeResponse(self.request, 200, 'OK');
      // Ensure To tag matches dialog.localTag so in-dialog requests use consistent tags (RFC 3261 §12.1.1)
      // 若 makeResponse 未带 To tag 或带错 tag，对端后续请求的对话标识会与本 Dialog 不一致。
      rs.headers.to.params.tag = self.localTag;
      rs.headers['content-type'] = 'application/sdp';
      rs.content = sdpBody;

      // Fix Contact header: use our own address, not the caller's
      // Contact 必须指向本端可回达地址与监听端口，不能沿用 caller 的 Contact。
      var sipPort = self._sipOptions.port || 5060;
      var contactUri = 'sip:' + self.localTag + '@' + publicAddress + ':' + sipPort;
      rs.headers.contact = [{uri: contactUri}];

      // RFC 3261 §12.1.1 — construct route set from Record-Route (reversed for UAS)
      // UAS 必须逆序保存 Record-Route，作为后续出站对话内请求的 Route 头。
      if (self.request.headers['record-route']) {
        self._routeSet = self.request.headers['record-route'].slice().reverse();
      }
      // RFC 3261 §12.1.1 — remote target from Contact header
      if (self.request.headers.contact && self.request.headers.contact.length > 0) {
        self._remoteTarget = self.request.headers.contact[0].uri;
      }

      // NAT detection: compare Contact host with Via received parameter
      // Contact 主机与 Via received 不同说明对端位于 NAT 后，后续请求改发 received:rport。
      if (self._remoteTarget && self.request.headers.via && self.request.headers.via.length > 0) {
        var via0 = self.request.headers.via[0];
        var received = via0.params && via0.params.received;
        var rport = via0.params && via0.params.rport;
        if (received) {
          var contactParsed = sip.parseUri(self._remoteTarget);
          if (contactParsed && contactParsed.host !== received) {
            self._natAddress = { host: received, port: (rport && +rport) || contactParsed.port || 5060 };
          }
        }
      }

      // dsh-sip-notify patch: install inbound SRTP hooks before sending 200 OK,
      // so the first protected RTP packet is not lost in a race.
      self.srtpLocal = options.srtp || null;
      if (typeof options.onBeforeAnswer === 'function') {
        try {
          options.onBeforeAnswer(self);
        } catch (error) {
          if (self.rtpSession) {
            self.rtpSession.removeAllListeners();
            self.rtpSession.stop();
            self.rtpSession = null;
          }
          return reject(error);
        }
      }
      // 先把 200 OK 交给 SIP 栈，再切 active/发 ready，确保上层收到 ready 时信令与媒体均已就绪。
      self._sipSend(rs);
      self.state = 'active';
      self.emit('ready');
      resolve(self);
    });
  });
};

/**
 * 用指定状态码和原因短语拒绝入站请求，并结束对话。
 *
 * @param {number} [status=486] SIP 状态码
 * @param {string} [reason='Busy Here'] SIP 原因短语
 * @returns {Promise<void>} 响应发送且 _end() 执行后 resolve
 * @sideeffect 通过 _sipSend 发送响应，并调用 _end('rejected') 释放媒体、定时器和监听；
 *   即使 state 已为 ended 也会先尝试发送响应，重复清理由 _end() 的幂等保护吸收
 * @throws {PromiseRejection} 缺少 request/sipSend 时 Error('No SIP context')
 */
Dialog.prototype.reject = function(status, reason) {
  var self = this;
  status = status || 486;
  reason = reason || 'Busy Here';

  // 与 trying 等不同，这里不单独检查 ended；_end() 保证重复结束不会二次清理。
  return new Promise(function(resolve, reject) {
    if (!self.request || !self._sipSend) return reject(new Error('No SIP context'));

    var rs = self._sipMakeResponse(self.request, status, reason);
    self._sipSend(rs);
    self._end('rejected');
    resolve();
  });
};

/**
 * 以 603 Decline 拒绝入站呼叫，是 reject() 的固定状态码封装。
 *
 * @param {string} [text='Decline'] 原因短语；省略时写 Decline
 * @returns {Promise<void>} 透传 reject(603, text || 'Decline') 的 Promise
 * @sideeffect 发送 603 响应并结束对话
 */
Dialog.prototype.decline = function(text) {
  return this.reject(603, text || 'Decline');
};

// ---- Active call operations ----

/**
 * 直接把 PCM 音频交给 RTP 会话编码并发送，不等待发送完成或对端确认。
 *
 * @param {Buffer} pcmBuffer 编码器期望的 16-bit PCM 缓冲区
 * @returns {undefined} 无返回值；无 RTP 会话或非 active 状态时静默忽略
 * @sideeffect 调用 RtpSession.sendPcm()，最终经 sendPayload() 发送；
 *   本地 SDES-SRTP 补丁若已挂载 srtpProtector，会在此发送路径上加保护
 */
Dialog.prototype.sendAudio = function(pcmBuffer) {
  if (this.rtpSession && this.state === 'active') {
    this.rtpSession.sendPcm(pcmBuffer);
  }
};

/**
 * 按 RTP 帧时长节拍播放整段 PCM，并在发送结束时 resolve。
 *
 * @param {Buffer} pcmBuffer PCM 数据（可任意长度，由 RtpSession 按帧切分并补齐末帧）
 * @returns {Promise<void>} 发送完或当前不可发送时 resolve；此方法没有 reject 路径
 * @sideeffect 在 active 状态下启动 RtpSession.sendPcmPaced() 的 pacing timer，
 *   全部帧发完后 RtpSession 发出 sendComplete 并回调 resolve
 */
Dialog.prototype.sendAudioPaced = function(pcmBuffer) {
  var self = this;
  // 没有 reject 分支：缺少会话或非 active 时立即完成，否则把 RtpSession 的完成回调转成 resolve。
  return new Promise(function(resolve) {
    if (!self.rtpSession || self.state !== 'active') return resolve();
    self.rtpSession.sendPcmPaced(pcmBuffer, resolve);
  });
};

/**
 * 把 PCM 音频追加到 RtpSession 的发送队列，由 RTP 会话顺序节拍播放。
 *
 * @param {Buffer} pcmBuffer PCM 数据
 * @returns {undefined} 无返回值；不返回队列长度或完成通知
 * @sideeffect 仅在 active 且存在 RtpSession 时调用 enqueuePcm()；
 *   队列已有音频时只入队，不打断正在播放的帧
 */
Dialog.prototype.enqueueAudio = function(pcmBuffer) {
  if (this.rtpSession && this.state === 'active') {
    this.rtpSession.enqueuePcm(pcmBuffer);
  }
};

/**
 * 通过 RFC 2833/4733 telephone-event（payload type 101）发送一个 DTMF 数字。
 * 一次按键共发 6 个事件包：前 3 个为非结束包，duration 随包递增；后 3 个为结束包，
 * duration 固定为完整时长；全部包共享起始 RTP 时间戳，靠 duration 字段表达持续时间。
 *
 * @param {string} digit 0-9、*、#、A-D 之一；编码器查表失败时静默不发
 * @param {number} [duration=160] 完整按键时长（8 kHz RTP 时钟 tick，160 tick = 20 ms）
 * @returns {undefined} 不返回发送完成 Promise；仅 active 且存在 RtpSession 时发送
 * @sideeffect 每 20 ms 递归调用一次 sendEvent()，定时器句柄压入 _dtmfTimers；
 *   首包设置 marker，每次 sendPayload() 后手动复位 RTP timestamp；
 *   中途离开 active 时回调自行停止，_end() 清除尚未触发的定时器
 */
Dialog.prototype.sendDtmf = function(digit, duration) {
  if (!this.rtpSession || this.state !== 'active') return;

  duration = duration || 160;
  var self = this;

  // 先编码一次用于校验 digit：非法数字得到 null 时原样返回，避免发出不完整的按键序列。
  var eventPayload = dtmf.buildRfc2833(digit, false, 10, 0);
  if (!eventPayload) return;

  var startTimestamp = this.rtpSession.timestamp;
  var sendCount = 0;

  /**
   * DTMF 发送链的定时器递归体：发送当前事件包，并在尚未结束时预约 20 ms 后的下一次发送。
   *
   * @returns {undefined}
   * @sideeffect 修改闭包变量 sendCount；调用 RtpSession.sendPayload() 发事件包，
   *   向 _dtmfTimers 追加 setTimeout 句柄，并改写 RtpSession.timestamp 为起始值
   */
  function sendEvent() {
    // 定时器是异步回调，可能在 BYE/_end() 后才触发；每次进入都重新确认对话仍 active。
    if (self.state !== 'active' || !self.rtpSession) return;
    if (sendCount < 3) {
      var dur = Math.min((sendCount + 1) * 160, duration);
      var payload = dtmf.buildRfc2833(digit, false, 10, dur);
      self.rtpSession.sendPayload(payload, {
        payloadType: 101,
        marker: sendCount === 0 ? 1 : 0
      });
      // sendPayload() 会推进 RTP 时间戳；RFC 2833 的一个按键事件要求各包复用起始时间戳。
      self.rtpSession.timestamp = startTimestamp;
      sendCount++;
      self._dtmfTimers.push(setTimeout(sendEvent, 20));
    } else if (sendCount < 6) {
      // 后三个包置结束位 E，并携带完整 duration；第 6 包之后不再预约定时器。
      var payload = dtmf.buildRfc2833(digit, true, 10, duration);
      self.rtpSession.sendPayload(payload, { payloadType: 101 });
      self.rtpSession.timestamp = startTimestamp;
      sendCount++;
      if (sendCount < 6) self._dtmfTimers.push(setTimeout(sendEvent, 20));
    }
  }

  sendEvent();
};

// T-26: Send hold (re-INVITE with sendonly)
/**
 * 发送 re-INVITE，把本地保持期间的首条媒体方向从 sendrecv 改为 sendonly，使对端/本端进入保持。
 *
 * @returns {Promise<void>} 收到 2xx、补发 ACK 并切到 held 后 resolve；>=300 回滚 active 并 reject
 * @sideeffect 同步将 state 设为 holding 防并发；深拷贝 localSdp 并改写请求副本；
 *   自增 _cseqOut 后发送 INVITE；2xx 时发送同 CSeq 的 ACK、emit('hold')、state='held'
 * @throws {PromiseRejection} 非 active 或缺少 _sipSend 时 Error('Cannot hold')；
 *   最终响应 >=300 时 Error('Hold failed: ' + rs.status)
 * 边界：只改 m[0].a 中精确等于 sendrecv 的项；1xx 临时响应不处理且无响应超时
 */
Dialog.prototype.hold = function() {
  var self = this;
  if (self.state !== 'active' || !self._sipSend) return Promise.reject(new Error('Cannot hold'));

  // Set state immediately to prevent concurrent hold() calls
  self.state = 'holding';

  // Promise 执行器同步构造 re-INVITE；状态已在外面切到 holding，避免重入发出并行请求。
  return new Promise(function(resolve, reject) {
    // 深拷贝本地 SDP，只改发出去的 hold SDP；保留 self.localSdp 作为 unhold() 时恢复的基线。
    var holdSdp = JSON.parse(JSON.stringify(self.localSdp));
    if (holdSdp.m && holdSdp.m[0] && holdSdp.m[0].a) {
      // 只把 sendrecv 改成 sendonly，其余属性原样保留；未命中任何项时仍是合法重发。
      holdSdp.m[0].a = holdSdp.m[0].a.map(function(a) {
        return a === 'sendrecv' ? 'sendonly' : a;
      });
    }

    self._cseqOut++;
    var reinvite = self._buildRequest('INVITE');
    reinvite.headers['content-type'] = 'application/sdp';
    reinvite.content = sdp.stringify(holdSdp);

    // 2xx 后须用同一 CSeq 补 ACK 完成 INVITE 三次握手；>=300 回滚 active，1xx 等待最终响应。
    self._sipSend(reinvite, function(rs) {
      if (rs.status >= 200 && rs.status < 300) {
        // ACK the 200
        var ack = self._buildRequest('ACK');
        ack.headers.cseq = { method: 'ACK', seq: reinvite.headers.cseq.seq };
        self._sipSend(ack);
        self.state = 'held';
        self.emit('hold');
        resolve();
      } else if (rs.status >= 300) {
        self.state = 'active'; // Revert on failure
        reject(new Error('Hold failed: ' + rs.status));
      }
    });
  });
};

// T-26: Take off hold (re-INVITE with sendrecv)
/**
 * 发送 re-INVITE，以当前 localSdp 恢复双向媒体，解除保持状态。
 *
 * @returns {Promise<void>} 2xx 并补发 ACK 后 resolve；>=300 回滚 held 并 reject
 * @sideeffect 同步将 state 设为 unholding 防并发；自增 _cseqOut 后发送 INVITE；
 *   2xx 时发送同 CSeq 的 ACK、state='active'、emit('unhold')
 * @throws {PromiseRejection} 非 held 或缺少 _sipSend 时 Error('Not on hold')；
 *   最终响应 >=300 时 Error('Unhold failed: ' + rs.status)
 * 边界：不重新协商 peer SDP，直接重发保存的 localSdp；1xx 不处理且无响应超时
 */
Dialog.prototype.unhold = function() {
  var self = this;
  if (self.state !== 'held' || !self._sipSend) return Promise.reject(new Error('Not on hold'));

  // Set state immediately to prevent concurrent unhold() calls
  self.state = 'unholding';

  // Promise 执行器同步发送恢复 INVITE；unholding 过渡态阻止第二个 unhold() 并进入。
  return new Promise(function(resolve, reject) {
    self._cseqOut++;
    var reinvite = self._buildRequest('INVITE');
    reinvite.headers['content-type'] = 'application/sdp';
    reinvite.content = sdp.stringify(self.localSdp);

    // 2xx 后用同一 CSeq 发 ACK 并恢复 active；失败 >=300 回退 held，等待后续重试或挂断。
    self._sipSend(reinvite, function(rs) {
      if (rs.status >= 200 && rs.status < 300) {
        var ack = self._buildRequest('ACK');
        ack.headers.cseq = { method: 'ACK', seq: reinvite.headers.cseq.seq };
        self._sipSend(ack);
        self.state = 'active';
        self.emit('unhold');
        resolve();
      } else if (rs.status >= 300) {
        self.state = 'held'; // Revert on failure
        reject(new Error('Unhold failed: ' + rs.status));
      }
    });
  });
};

// Hang up
/**
 * 主动发起挂断：发送 BYE，并在收到对端响应后结束并清理对话。
 *
 * @returns {Promise<object|undefined>} 已 ended 时立即 resolve(undefined)；
 *   否则在 BYE 响应回调中 resolve(rs)
 * @sideeffect 自增 _cseqOut 并发送 BYE；把 _sipSend() 返回的事务句柄暂存到 _byeTransaction；
 *   收到响应后清空该句柄并调用 _end('local-bye')；非 2xx 响应同样会结束并 resolve(rs)
 * @throws {PromiseRejection} 未 ended 但缺少 _sipSend 时 Error('No SIP context')
 * 边界：不判断 rs.status，也不设置超时；若对端永不回复，Promise 会一直悬挂直到外部清理
 */
Dialog.prototype.bye = function() {
  var self = this;
  // 已结束的对话零成本返回；缺少 SIP 发送能力才拒绝。
  return new Promise(function(resolve, reject) {
    if (self.state === 'ended') return resolve();
    if (!self._sipSend) return reject(new Error('No SIP context'));

    self._cseqOut++;
    var bye = self._buildRequest('BYE');

    // 任何最终响应都算 BYE 已送达；保存并清空事务句柄，_onBye()/ _end() 也用它取消并行挂断。
    self._byeTransaction = self._sipSend(bye, function(rs) {
      self._byeTransaction = null;
      self._end('local-bye');
      resolve(rs);
    });
  });
};

// ---- T-27: REFER / Call Transfer ----

// Send REFER to transfer the remote party
/**
 * 向对端发送 REFER，请求把当前通话转移到 targetUri。
 *
 * @param {string} targetUri Refer-To 目标 SIP URI（原样写入请求头，本方法不校验格式）
 * @returns {Promise<object>} 收到 2xx 时以原始 SIP 响应 resolve；其他最终响应 reject
 * @sideeffect 仅 active 状态可发；自增 _cseqOut 并发送 REFER，设置 refer-to/referred-by；
 *   2xx 时 emit('transferred', targetUri)
 * @throws {PromiseRejection} 非 active 或无 _sipSend 时 Error('Cannot REFER')；
 *   非 2xx 时 Error('REFER failed: ' + rs.status + ' ' + rs.reason)
 * 边界：只发送转接请求，不自动结束本方对话；结果 NOTIFY 由 _onNotify() 单独转发
 */
Dialog.prototype.refer = function(targetUri) {
  var self = this;
  // 转接只能在已建立（active）的对话上发起；即使有 _sipSend，held 等状态也会拒绝。
  return new Promise(function(resolve, reject) {
    if (self.state !== 'active' || !self._sipSend) return reject(new Error('Cannot REFER'));

    self._cseqOut++;
    var refer = self._buildRequest('REFER');
    refer.headers['refer-to'] = targetUri;
    // Referred-By 尽量用配置的本地 URI；缺失时用 localTag 拼一个兜底 URI，保证头字段存在。
    refer.headers['referred-by'] = self.localUri || ('sip:' + self.localTag + '@localhost');

    // REFER 的 2xx 只表示转接请求被接受，发出 transferred 事件后返回原始响应；1xx 继续等待。
    // dsh-sip-notify patch: 底层 send 回调会收到临时响应（如 100 Trying），必须先忽略，
    // 否则会对端/中间设备发 1xx 时被误判为 REFER 失败；同时用 settled 防止重复回调。
    var settled = false;
    self._sipSend(refer, function(rs) {
      if (settled) return;
      if (rs.status < 200) return;
      settled = true;
      if (rs.status >= 200 && rs.status < 300) {
        self.emit('transferred', targetUri);
        resolve(rs);
      } else {
        reject(new Error('REFER failed: ' + rs.status + ' ' + rs.reason));
      }
    });
  });
};

// ---- Internal: build in-dialog request ----

/**
 * 构造一条对话内 SIP 请求（不发送）：按 RFC 3261 §12.2 填入目标 URI、对话双方标签、
 * Call-ID、CSeq、Route 以及需要刷新目标的 Contact。
 *
 * @param {string} method SIP 方法名（INVITE/ACK/BYE/REFER/UPDATE 等）
 * @returns {object} 供 _sipSend 或 SIP 栈发送的请求对象；Route 数组使用副本
 * @sideeffect 只读取对话字段和 _sipOptions，不发送、不递增 _cseqOut
 * 边界：NAT 地址只覆盖非 sips: URI 的 host/port；Contact 仅用于 INVITE/UPDATE/REFER；
 *   To/From 只在写入标签时深拷贝；缺少 remoteTag/localTag 时保持原请求头对象
 */
Dialog.prototype._buildRequest = function(method) {
  // RFC 3261 §12.2.1.1 — Request-URI is remote target (Contact from peer)
  // 对话内请求优先发往对端 Contact（remote target）；无目标时依次退到 remoteUri、
  // 入站 From URI，最后才用 sip:unknown@localhost 占位，尽量让缺字段的呼叫仍可构造请求。
  var requestUri = this._remoteTarget || this.remoteUri
    || (this.request ? this.request.headers.from.uri : 'sip:unknown@localhost');

  // Fallback: if no stored remote target, check request Contact
  // 出站对话在 2xx 处理前或入站尚未保存目标时，再从初始请求的 Contact 补找一次。
  if (!this._remoteTarget && this.request && this.request.headers.contact && this.request.headers.contact.length > 0) {
    requestUri = this.request.headers.contact[0].uri;
  }

  // NAT traversal: override Request-URI host with detected public address
  // 仅对非 sips: URI 重写主机/端口，避免把安全 URI 改成与方案不匹配的明文目标。
  if (this._natAddress && requestUri) {
    var parsed = sip.parseUri(requestUri);
    if (parsed && parsed.schema !== 'sips') {
      parsed.host = this._natAddress.host;
      parsed.port = this._natAddress.port;
      requestUri = sip.stringifyUri(parsed);
    }
  }

  var toHeader = this.direction === 'inbound' ? this.request.headers.from : this.request.headers.to;
  var fromHeader = this.direction === 'inbound' ? this.request.headers.to : this.request.headers.from;

  // RFC 3261 §12.2.1.1 — in-dialog requests must include both tags
  // 深拷贝 To/From 后再写 dialog 标签，避免污染原 request.headers 中被其他逻辑复用的对象。
  if (this.remoteTag && toHeader) {
    toHeader = JSON.parse(JSON.stringify(toHeader));
    if (!toHeader.params) toHeader.params = {};
    toHeader.params.tag = this.remoteTag;
  }

  if (this.localTag && fromHeader) {
    fromHeader = JSON.parse(JSON.stringify(fromHeader));
    if (!fromHeader.params) fromHeader.params = {};
    fromHeader.params.tag = this.localTag;
  }

  var rq = {
    method: method,
    uri: requestUri,
    headers: {
      to: toHeader,
      from: fromHeader,
      'call-id': this.id,
      cseq: { method: method, seq: this._cseqOut },
      'max-forwards': 70
    }
  };

  // RFC 3261 §12.2.1.1 — include Route set if present
  // Route 用副本交给调用方，避免后续修改 _routeSet 意外改写已构造或正在重发的请求。
  if (this._routeSet && this._routeSet.length > 0) {
    rq.headers.route = this._routeSet.slice();
  }

  // RFC 3261 §12.2.1.1 — Contact for dialog-modifying requests
  // 会话目标修改类请求携带本端 Contact；ACK/BYE 等沿用对端已保存目标即可，不额外附带。
  if (method === 'INVITE' || method === 'UPDATE' || method === 'REFER') {
    var localAddr = (this._sipOptions && this._sipOptions.publicAddress) || '127.0.0.1';
    var localPort = (this._sipOptions && this._sipOptions.port) || 5060;
    rq.headers.contact = [{ uri: 'sip:' + this.localTag + '@' + localAddr + ':' + localPort }];
  }

  return rq;
};

// ---- Internal event handlers ----

/**
 * 处理对端发来的 BYE：有 SIP 钩子时先回 200 OK，再取消可能并存的本地 BYE 事务，
 * 最后以 'remote-bye' 结束并清理对话。
 *
 * @param {object} request 入站 BYE 请求
 * @returns {undefined}
 * @sideeffect 发送 200 OK；shutdown 并清空 _byeTransaction；调用 _end('remote-bye')，
 *   触发 'end' 事件并释放 RTP、DTMF 定时器与监听
 * 边界：即使缺少响应钩子仍会结束对话；先回响应再拆事务，避免对端重传。
 */
Dialog.prototype._onBye = function(request) {
  if (this._sipSend && this._sipMakeResponse) {
    var rs = this._sipMakeResponse(request, 200, 'OK');
    this._sipSend(rs);
  }
  // Cancel outbound BYE transaction if we had sent one (simultaneous BYE)
  // 双方同时挂断时取消本地挂起事务，防止其响应回调在网络层已拆除后再次触发清理。
  if (this._byeTransaction) {
    this._byeTransaction.shutdown();
    this._byeTransaction = null;
  }
  this._end('remote-bye');
};

/**
 * 处理入站 ACK 的占位钩子。ACK 本身不需要响应；对话在上游发出 2xx 时已切到 active，
 * 因此这里不改变状态，只保留给需要观察 ACK 的扩展实现。
 *
 * @returns {undefined}
 * @sideeffect 无
 */
Dialog.prototype._onAck = function() {
  // ACK confirms dialog established
};

/**
 * 处理入站 SIP INFO：把请求交给 DTMF 检测器解析（application/dtmf 或 dtmf-relay），
 * 随后在具备 SIP 钩子时统一回复 200 OK。
 *
 * @param {object} request 入站 SIP INFO 请求
 * @returns {undefined}
 * @sideeffect dtmfDetector.processSipInfo() 命中时同步发出 'dtmf'（method='sip-info'）；
 *   发送 200 OK；无论解析是否成功都会回复 200
 * 边界：INFO 里的非法/不支持内容不会返回 4xx；未知 Content-Type 由 dtmf.js 判为 null
 */
Dialog.prototype._onInfo = function(request) {
  this.dtmfDetector.processSipInfo(request);
  if (this._sipSend && this._sipMakeResponse) {
    var rs = this._sipMakeResponse(request, 200, 'OK');
    this._sipSend(rs);
  }
};

// T-26: Handle incoming re-INVITE
/**
 * 处理对端发来的 re-INVITE：尽力解析新 SDP 并推断 hold/unhold，更新远端媒体端点、
 * Contact 与 NAT 路由信息，通知上层后用当前 localSdp 回复 200 OK。
 *
 * @param {object} request 入站 re-INVITE 请求
 * @returns {undefined}
 * @sideeffect 可能更新 remoteSdp 与 state，发出 'hold'/'unhold'；更新 rtpSession 的
 *   remoteAddress/remotePort；更新 _remoteTarget/_natAddress；发出 'reinvite'；
 *   有 SIP 钩子时发送带当前 localSdp 与本端 Contact 的 200 OK
 * 边界：SDP 解析失败被静默忽略；hold 只检查首条 m-line 属性是否为 sendonly/inactive；
 *   不重新协商编码/payloadType，也不更新 localSdp；没有 Via received 时不重新判断 NAT；
 *   不处理 1xx/ACK/超时或错误应答
 */
Dialog.prototype._onReInvite = function(request) {
  // Parse new SDP
  // 与 accept() 一致，解析失败保持 newSdp=null，不抛出也不拒绝重协商，只是不更新远端状态。
  var newSdp = null;
  if (request.content) {
    try { newSdp = sdp.parse(request.content); } catch(e) {}
  }

  // Detect hold (sendonly/inactive from remote = they're holding us)
  // 对端声明 sendonly 表示它只收不发，inactive 表示双向暂停；此时的 active -> held 映射
  // 是本模块的近似状态机，不检查 direction 以外的 SDP 语义。
  if (newSdp && newSdp.m && newSdp.m[0] && newSdp.m[0].a) {
    var attrs = newSdp.m[0].a;
    var isHold = attrs.indexOf('sendonly') >= 0 || attrs.indexOf('inactive') >= 0;
    if (isHold && this.state === 'active') {
      this.state = 'held';
      this.emit('hold');
    } else if (!isHold && this.state === 'held') {
      this.state = 'active';
      this.emit('unhold');
    }
  }

  // Update remote SDP
  // 只有新 SDP 存在时才覆盖 remoteSdp；遇首条 audio m-line 即停，m.port=0 视为不更新旧端口。
  if (newSdp) {
    this.remoteSdp = newSdp;

    // Update RTP remote address if changed
    if (this.rtpSession && newSdp.m) {
      for (var i = 0; i < newSdp.m.length; i++) {
        if (newSdp.m[i].media === 'audio') {
          var cLine = newSdp.m[i].c || newSdp.c;
          if (cLine) this.rtpSession.remoteAddress = cLine.address;
          if (newSdp.m[i].port) this.rtpSession.remotePort = newSdp.m[i].port;
          break;
        }
      }
    }
  }

  // RFC 3261 §12.2.2 — update remote target if Contact changed
  // 更新目标后重算 NAT：Contact host 与 Via received 不同则改走 received:rport，
  // 相同说明直连可达并清空之前学到的 NAT 地址；没有 Via received 时保持旧值。
  if (request.headers.contact && request.headers.contact.length > 0) {
    this._remoteTarget = request.headers.contact[0].uri;

    // Re-evaluate NAT detection with updated Contact
    if (request.headers.via && request.headers.via.length > 0) {
      var via0 = request.headers.via[0];
      var received = via0.params && via0.params.received;
      var rport = via0.params && via0.params.rport;
      if (received) {
        var contactParsed = sip.parseUri(this._remoteTarget);
        if (contactParsed && contactParsed.host !== received) {
          this._natAddress = { host: received, port: (rport && +rport) || contactParsed.port || 5060 };
        } else {
          this._natAddress = null; // NAT no longer detected
        }
      }
    }
  }

  this.emit('reinvite', request);

  // Respond 200 OK with current SDP
  // 先通知监听者，再回 200；应答只回显已保存的 localSdp，上层没有改写 SDP 的返回通道。
  if (this._sipSend && this._sipMakeResponse) {
    var rs = this._sipMakeResponse(request, 200, 'OK');
    if (this.localSdp) {
      rs.headers['content-type'] = 'application/sdp';
      rs.content = sdp.stringify(this.localSdp);
    }
    // Fix Contact header: use our own address, not the caller's
    var localAddr = (this._sipOptions && this._sipOptions.publicAddress) || '127.0.0.1';
    var localPort = (this._sipOptions && this._sipOptions.port) || 5060;
    rs.headers.contact = [{ uri: 'sip:' + this.localTag + '@' + localAddr + ':' + localPort }];
    this._sipSend(rs);
  }
};

// T-27: Handle incoming REFER
/**
 * 处理入站 REFER：取出 Refer-To 目标，回复 202 Accepted，并把目标与原始请求交给上层。
 *
 * @param {object} request 入站 SIP REFER 请求
 * @returns {undefined}
 * @sideeffect 有 SIP 钩子时发送 202 Accepted；同步 emit('refer', referTo, request)
 * 边界：本方法不实际拨号或迁移媒体，也不订阅 NOTIFY；referTo 缺失时仍会发出事件
 */
Dialog.prototype._onRefer = function(request) {
  var referTo = request.headers['refer-to'];

  if (this._sipSend && this._sipMakeResponse) {
    // Accept the REFER with 202
    var rs = this._sipMakeResponse(request, 202, 'Accepted');
    this._sipSend(rs);
  }

  this.emit('refer', referTo, request);
};

// Handle NOTIFY (typically for REFER status)
/**
 * 处理入站 NOTIFY（通常传递 REFER 转接进度/结果）：回复 200 OK 并向上层转发原始请求。
 *
 * @param {object} request 入站 SIP NOTIFY 请求
 * @returns {undefined}
 * @sideeffect 有 SIP 钩子时发送 200 OK；emit('notify', request)；不解析正文事件包
 */
Dialog.prototype._onNotify = function(request) {
  if (this._sipSend && this._sipMakeResponse) {
    var rs = this._sipMakeResponse(request, 200, 'OK');
    this._sipSend(rs);
  }
  this.emit('notify', request);
};

/**
 * DtmfDetector 的 'digit' 监听器：把检测到的数字及方式原样转成 Dialog 的 'dtmf' 事件。
 *
 * @param {string} digit 检测到的 DTMF 数字
 * @param {'rfc2833'|'goertzel'|'sip-info'} method 检测来源
 * @returns {undefined}
 * @sideeffect emit('dtmf', digit, method)
 */
Dialog.prototype._onDtmf = function(digit, method) {
  this.emit('dtmf', digit, method);
};

// T-29: Graceful cleanup
/**
 * 幂等地结束对话并统一清理：取消 BYE 事务和 DTMF 定时器，停止并释放 RTP 会话，
 * 解绑/复位 DTMF 检测器，发出 'end'，最后移除本 Dialog 的所有监听器。
 *
 * @param {string} [reason='unknown'] 结束原因，随 'end' 事件传出
 * @returns {undefined} 已处于 ended 时立即返回，不重复清理或重复发事件
 * @sideeffect state='ended'；shutdown _byeTransaction 并置空；clearTimeout 全部 _dtmfTimers
 *   并清空数组；移除 RTP 监听并 stop()（关闭套接字/归还端口池）后置 null；
 *   移除 _boundOnDtmf 并 reset() DtmfDetector；emit('end', reason || 'unknown')；
 *   最后 removeAllListeners()
 * 边界：先发 'end' 再移除 Dialog 监听，SIP 栈才能在事件中删除登记；不吞掉 shutdown/stop 异常
 */
Dialog.prototype._end = function(reason) {
  if (this.state === 'ended') return;

  this.state = 'ended';

  // Cancel any pending outbound BYE transaction
  // 结束原因可能来自对端 BYE/RTP 错误；先撤销本地仍挂起的 BYE 事务，避免残留回调。
  if (this._byeTransaction) {
    this._byeTransaction.shutdown();
    this._byeTransaction = null;
  }

  // Clear pending DTMF send timers
  if (this._dtmfTimers) {
    // 已触发的句柄仍留在数组中，对它们 clearTimeout 无副作用；清空数组同时释放引用。
    this._dtmfTimers.forEach(function(t) { clearTimeout(t); });
    this._dtmfTimers = [];
  }

  // Stop RTP session, remove listeners, and return port to pool
  // 先摘监听再 stop，防止 stop() 发出的 close 等事件回调到已经结束的 Dialog。
  if (this.rtpSession) {
    this.rtpSession.removeAllListeners();
    this.rtpSession.stop();
    this.rtpSession = null;
  }

  // Reset DTMF detector and remove listener
  if (this.dtmfDetector) {
    this.dtmfDetector.removeListener('digit', this._boundOnDtmf);
    this.dtmfDetector.reset();
  }

  this.emit('end', reason || 'unknown');

  // Remove all dialog listeners after emitting 'end'
  // 必须保留到 end 事件之后再统一移除：SipStack 靠 end 回调把该 Call-ID 从 _dialogs 删除。
  this.removeAllListeners();
};

/**
 * 返回对话标识、方向、状态和 RTP 统计快照。
 *
 * @returns {{id: string, direction: string, state: string, rtp: (object|null)}}
 *   rtp 无会话时为 null，否则为新取的 RtpSession.getStats() 对象
 * @sideeffect 无；只读取当前状态，不启动或停止资源
 */
Dialog.prototype.getStats = function() {
  return {
    id: this.id,
    direction: this.direction,
    state: this.state,
    rtp: this.rtpSession ? this.rtpSession.getStats() : null
  };
};

exports.Dialog = Dialog;
