/*
 * dsh-sip-notify vendored RTP 说明
 *
 * 职责：提供 G.711 μ-law/A-law 编解码与 256 项查找表、RTP 固定头解析与最小组包、
 * 偶数端口池、按 16 位序号回绕排序的简单抖动缓冲，以及每通呼叫独立的 RTP/UDP
 * 会话（收发、对称 RTP/NAT 地址学习、按帧节拍发送、队列和统计）。
 *
 * 主要导出（CommonJS）：pcmuDecode/pcmuEncode、pcmaDecode/pcmaEncode、可变的
 * codecs 注册表、parseRtpHeader、buildRtpPacket、PortPool、getDefaultPool、
 * JitterBuffer、RtpSession 和工厂 createSession。
 *
 * 与其它 vendored/本地模块的关系：本模块不依赖 SIP/SDP。stack.js 的 call() 通过
 * createSession() 建立会话并把 audio/error 事件接到 Dialog；Dialog 通过 rtpSession
 * 的 sendPcm/sendPcmPaced/enqueuePcm/sendPayload 等发送媒体；lib/telephony/media/codecs.js
 * 复用 G.711 函数、读取 codecs[0] 并临时注册 Opus 等扩展编码；lib/telephony/sip/srtp.js 在
 * 会话上安装 srtpProtector 并包装 _onPacket 做入向解保护。
 *
 * 本地补丁点（均保留上游结构）：
 * - dsh-sip-notify patch：sendPayload() 在打包后、发送前调用可选的
 *   srtpProtector(packet)，保护后的整包才计入发送字节数。
 * - codec-aware RTP 时间戳：发送后优先按 codec.rtpFrameSize 推进，否则回退
 *   codec.frameSize，以同时适配 G.722（8 kHz RTP 时钟）与 Opus（48 kHz 时钟）。
 *
 * 关键不变量：RTP 固定头按大端读写、版本必须为 2；写入报文时序号按 16 位、
 * 时间戳和 SSRC 按 32 位截断回绕；抖动缓冲只在初始预灌达到阈值后才出队，并以
 * 16 位序号半区判断先后；会话 stop() 必须取消节拍定时器、释放 socket 与端口池
 * 占用的端口。
 */

var dgram = require('dgram');
var EventEmitter = require('events').EventEmitter;
var crypto = require('crypto');

// ============================================================================
// T-10: G.711 mu-law (PCMU) codec — payload type 0
// ============================================================================

// mu-law decode table: 256 entries, maps u-law byte → 16-bit PCM
var ulawDecodeLut = new Int16Array(256);
// 一次性预计算 256 项 μ-law 解码表，避免逐样本播放时重复做位展开。
(function() {
  for (var i = 0; i < 256; i++) {
    var sign, exponent, mantissa, sample;
    var inv = ~i & 0xFF;
    sign = inv & 0x80;
    exponent = (inv >> 4) & 0x07;
    mantissa = inv & 0x0F;
    sample = (mantissa << 3) + 0x84;
    sample <<= exponent;
    sample -= 0x84;
    ulawDecodeLut[i] = sign ? -sample : sample;
  }
})();


/**
 * 将 G.711 μ-law 负载解码为 16 位小端 PCM。
 * @param {Buffer} ulawBuf 每字节一个 μ-law 码字的负载。
 * @returns {Buffer} 长度为输入两倍的 PCM16LE。
 */
function pcmuDecode(ulawBuf) {
  var pcm = Buffer.alloc(ulawBuf.length * 2);
  for (var i = 0; i < ulawBuf.length; i++) {
    var sample = ulawDecodeLut[ulawBuf[i]];
    pcm.writeInt16LE(sample, i * 2);
  }
  return pcm;
}

/**
 * 将单个 16 位有符号 PCM 样本压缩为一个 μ-law 码字。
 * @param {number} sample 有符号 PCM 样本（通常范围为 -32768..32767）。
 * @returns {number} 0..255 的 μ-law 字节值。
 */
function pcmuEncodeSample(sample) {
  var BIAS = 0x84;
  var CLIP = 32635;
  var sign = 0;
  if (sample < 0) { sign = 0x80; sample = -sample; }
  if (sample > CLIP) sample = CLIP;
  // 先限幅并加偏置，再用最高有效位确定指数和尾数；μ-law 的符号位随结果按位取反。
  sample += BIAS;
  var exponent = 7;
  var mask = 0x4000;
  for (; exponent > 0; exponent--, mask >>= 1) {
    if (sample & mask) break;
  }
  var mantissa = (sample >> (exponent + 3)) & 0x0F;
  return ~(sign | (exponent << 4) | mantissa) & 0xFF;
}

/**
 * 将 PCM16LE 逐样本编码为 G.711 μ-law 负载。
 * @param {Buffer} pcmBuf 16 位小端线性 PCM。
 * @returns {Buffer} 每样本一个字节的 μ-law 负载。
 */
function pcmuEncode(pcmBuf) {
  var ulaw = Buffer.alloc(pcmBuf.length / 2);
  for (var i = 0; i < ulaw.length; i++) {
    ulaw[i] = pcmuEncodeSample(pcmBuf.readInt16LE(i * 2));
  }
  return ulaw;
}

// ============================================================================
// T-11: G.711 A-law (PCMA) codec — payload type 8
// ============================================================================

var alawDecodeLut = new Int16Array(256);
// 预先还原 A-law 的符号/段号/尾数，运行时解码只需一次查表。
(function() {
  for (var i = 0; i < 256; i++) {
    var val = i ^ 0x55;
    var sign = val & 0x80;
    var exponent = (val >> 4) & 0x07;
    var mantissa = val & 0x0F;
    var sample;
    if (exponent === 0) {
      sample = (mantissa << 4) + 8;
    } else {
      sample = ((mantissa << 4) + 0x108) << (exponent - 1);
    }
    alawDecodeLut[i] = sign ? -sample : sample;
  }
})();


/**
 * 将 G.711 A-law 负载解码为 16 位小端 PCM。
 * @param {Buffer} alawBuf 每字节一个 A-law 码字的负载。
 * @returns {Buffer} 长度为输入两倍的 PCM16LE。
 */
function pcmaDecode(alawBuf) {
  var pcm = Buffer.alloc(alawBuf.length * 2);
  for (var i = 0; i < alawBuf.length; i++) {
    var sample = alawDecodeLut[alawBuf[i]];
    pcm.writeInt16LE(sample, i * 2);
  }
  return pcm;
}

/**
 * 将单个 16 位有符号 PCM 样本压缩为一个 A-law 码字。
 * @param {number} sample 有符号 PCM 样本（通常范围为 -32768..32767）。
 * @returns {number} 0..255 的 A-law 字节值。
 */
function pcmaEncodeSample(sample) {
  var sign = 0;
  if (sample < 0) { sign = 0x80; sample = -sample; }
  if (sample > 32767) sample = 32767;
  var companded;
  if (sample >= 256) {
    // 大幅值走对数分段编码：定位最高有效位得到指数，再截取 4 位尾数。
    var exponent = 7;
    var mask = 0x4000;
    for (; exponent > 1; exponent--, mask >>= 1) {
      if (sample & mask) break;
    }
    var mantissa = (sample >> (exponent + 3)) & 0x0F;
    companded = (exponent << 4) | mantissa;
  } else {
    // 小幅值直接用线性段表示，避免进入对数段后损失低位样本。
    companded = sample >> 4;
  }
  // 合成符号与幅度码字后与 0x55 异或，得到 A-law 在线路上的交替位模式。
  return (sign | companded) ^ 0x55;
}

/**
 * 将 PCM16LE 逐样本编码为 G.711 A-law 负载。
 * @param {Buffer} pcmBuf 16 位小端线性 PCM。
 * @returns {Buffer} 每样本一个字节的 A-law 负载。
 */
function pcmaEncode(pcmBuf) {
  var alaw = Buffer.alloc(pcmBuf.length / 2);
  for (var i = 0; i < alaw.length; i++) {
    alaw[i] = pcmaEncodeSample(pcmBuf.readInt16LE(i * 2));
  }
  return alaw;
}

exports.pcmuDecode = pcmuDecode;
exports.pcmuEncode = pcmuEncode;
exports.pcmaDecode = pcmaDecode;
exports.pcmaEncode = pcmaEncode;

// Codec registry
// 上游内置 PCMU/PCMA；codecs 是可变导出，媒体层会按需挂接扩展编码的运行时供入向解码。
var codecs = {
  0:  { name: 'PCMU', decode: pcmuDecode, encode: pcmuEncode, sampleRate: 8000, frameDuration: 20, frameSize: 160 },
  8:  { name: 'PCMA', decode: pcmaDecode, encode: pcmaEncode, sampleRate: 8000, frameDuration: 20, frameSize: 160 }
};

exports.codecs = codecs;

// ============================================================================
// T-09: RTP header parser / T-13: RTP packet builder
// ============================================================================

// RTP header: 12 bytes minimum
//  0                   1                   2                   3
//  0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |V=2|P|X|  CC   |M|     PT      |       sequence number         |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |                           timestamp                           |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |                             SSRC                              |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+

/**
 * 解析 RTP 固定头以及可选的 CSRC 列表、头扩展和负载填充。
 * 固定头 12 字节；版本号不是 2、长度不足或跳过扩展后头长越界时返回 null。
 * 扩展位仅在有空间读取 4 字节扩展头时按 extLength 跳过；填充位按报文末字节的
 * 填充计数收缩负载末尾。payload 是输入 Buffer 的切片视图，不复制数据。
 * @param {Buffer} buf 收到的完整 RTP 报文。
 * @returns {object|null} 含各头字段、headerLength 和 payload 的对象；无法解析时为 null。
 */
function parseRtpHeader(buf) {
  if (!buf || buf.length < 12) return null;

  var byte0 = buf[0];
  var byte1 = buf[1];
  var version = (byte0 >> 6) & 0x03;
  if (version !== 2) return null;

  var padding = (byte0 >> 5) & 0x01;
  var extension = (byte0 >> 4) & 0x01;
  var csrcCount = byte0 & 0x0F;
  var marker = (byte1 >> 7) & 0x01;
  var payloadType = byte1 & 0x7F;
  var sequenceNumber = buf.readUInt16BE(2);
  var timestamp = buf.readUInt32BE(4);
  var ssrc = buf.readUInt32BE(8);

  var headerLength = 12 + (csrcCount * 4);

  // Skip extension header if present
  if (extension && buf.length >= headerLength + 4) {
    var extLength = buf.readUInt16BE(headerLength + 2);
    headerLength += 4 + (extLength * 4);
  }

  // Handle padding
  var payloadEnd = buf.length;
  if (padding && buf.length > headerLength) {
    payloadEnd -= buf[buf.length - 1];
  }

  if (headerLength > buf.length) return null;

  return {
    version: version,
    padding: padding,
    extension: extension,
    csrcCount: csrcCount,
    marker: marker,
    payloadType: payloadType,
    sequenceNumber: sequenceNumber,
    timestamp: timestamp,
    ssrc: ssrc,
    headerLength: headerLength,
    payload: buf.slice(headerLength, payloadEnd)
  };
}

exports.parseRtpHeader = parseRtpHeader;

/**
 * 按固定 12 字节头（V=2，无填充、无扩展、无 CSRC）组装一个 RTP 报文。
 * marker 为真时写入标记位；payloadType 仅取低 7 位，序号取低 16 位，
 * 时间戳和 SSRC 无符号化为 32 位；返回新分配的 Buffer，不改动入参。
 * @param {{marker?: boolean|number, payloadType: number, sequenceNumber: number, timestamp: number, ssrc: number}} header RTP 头字段。
 * @param {Buffer} payload 已编码的负载。
 * @returns {Buffer} 12 字节头加负载的完整 RTP 包。
 */
function buildRtpPacket(header, payload) {
  var buf = Buffer.alloc(12 + payload.length);

  buf[0] = 0x80; // V=2, no padding, no extension, no CSRC
  buf[1] = (header.marker ? 0x80 : 0) | (header.payloadType & 0x7F);
  buf.writeUInt16BE(header.sequenceNumber & 0xFFFF, 2);
  buf.writeUInt32BE(header.timestamp >>> 0, 4);
  buf.writeUInt32BE(header.ssrc >>> 0, 8);

  payload.copy(buf, 12);
  return buf;
}

exports.buildRtpPacket = buildRtpPacket;

// ============================================================================
// T-15: RTP port pool manager
// ============================================================================

/**
 * 构造只包含偶数 RTP 端口的端口池；范围是 [minPort, maxPort)，默认 10000..20000。
 * minPort 为奇数时向上取偶，供 RTCP 使用紧邻的 RTP+1 端口但本类只分配 RTP 端口。
 * 构造仅填充内部可用列表，不绑定任何 socket。
 * @param {number} [minPort] 最小端口，含。
 * @param {number} [maxPort] 最大端口，不含。
 */
function PortPool(minPort, maxPort) {
  this.minPort = minPort || 10000;
  this.maxPort = maxPort || 20000;
  // RTP ports must be even (RTCP = RTP + 1)
  if (this.minPort % 2 !== 0) this.minPort++;
  this.available = [];
  for (var p = this.minPort; p < this.maxPort; p += 2) {
    this.available.push(p);
  }
  this.inUse = new Set();
}

/**
 * 从可用偶数端口中随机取一个并标记为占用。
 * @returns {number|null} 分配到的端口；池耗尽时返回 null。
 * @sideeffect 从 available 删除并加入 inUse。
 */
PortPool.prototype.allocate = function() {
  if (this.available.length === 0) return null;
  // Random selection to avoid predictable ports
  var idx = Math.floor(Math.random() * this.available.length);
  var port = this.available.splice(idx, 1)[0];
  this.inUse.add(port);
  return port;
};

/**
 * 归还此前分配且仍处于占用状态的端口。
 * @param {number} port 要释放的端口。
 * @returns {void}
 * @sideeffect 仅当端口在 inUse 中时从 inUse 删除并追加回 available；未知或重复释放无效。
 */
PortPool.prototype.release = function(port) {
  if (this.inUse.has(port)) {
    this.inUse.delete(port);
    this.available.push(port);
  }
};

/**
 * 返回端口池当前可用数、占用数和总数快照。
 * @returns {{available: number, inUse: number, total: number}}
 */
PortPool.prototype.stats = function() {
  return { available: this.available.length, inUse: this.inUse.size, total: this.available.length + this.inUse.size };
};

exports.PortPool = PortPool;

// Default shared pool
var defaultPool = null;
/**
 * 懒创建并返回进程内共享的默认端口池。
 * 首次调用决定端口范围，后续调用忽略 minPort/maxPort 并复用同一实例。
 * @param {number} [minPort] 首次创建时的最小端口。
 * @param {number} [maxPort] 首次创建时的最大端口（不含）。
 * @returns {PortPool} 共享端口池。
 * @sideeffect 首次调用会写入模块级 defaultPool。
 */
exports.getDefaultPool = function(minPort, maxPort) {
  if (!defaultPool) defaultPool = new PortPool(minPort, maxPort);
  return defaultPool;
};

// ============================================================================
// T-17: Basic RTP jitter buffer
// ============================================================================

/**
 * 构造按序号排序的简单抖动缓冲，用于在播放前预灌少量 RTP 包。
 * @param {object} [options] 缓冲参数。
 * @param {number} [options.bufferMs=60] 目标预灌时长（毫秒）。
 * @param {number} [options.maxSize=50] 最多保留的包数。
 * @param {number} [options.frameDuration=20] 每包时长（毫秒），用于换算预灌包数。
 */
function JitterBuffer(options) {
  options = options || {};
  this.bufferMs = options.bufferMs || 60;        // buffer depth in ms
  this.maxSize = options.maxSize || 50;           // max packets to hold
  this.packets = [];
  this.lastSeq = -1;
  this.ready = false;
  this.frameDuration = options.frameDuration || 20;
  this.bufferPackets = Math.ceil(this.bufferMs / this.frameDuration);
}

/**
 * 将一个已解析的 RTP 包按 16 位回绕序号插入缓冲。
 * 以 lastSeq 判断已播放位置：落后于该位置的迟到包、与已播放包同号或队列中的
 * 重复包直接丢弃；按 seqBefore 的顺序插入，长度超过 maxSize 时弃掉队头最老的包。
 * 队列长度首次达到预灌阈值后把 ready 置为 true。
 * @param {object} packet 至少含 sequenceNumber 的 RTP 头对象。
 * @returns {void}
 * @sideeffect 修改 packets、ready 以及可能淘汰的包。
 */
JitterBuffer.prototype.put = function(packet) {
  // Insert in sequence order
  var seq = packet.sequenceNumber;
  var inserted = false;

  // Drop duplicates and very old packets
  if (this.lastSeq >= 0) {
    var diff = seq - this.lastSeq;
    // Handle 16-bit wrap
    if (diff < -32000) diff += 65536;
    if (diff < 0) return; // already played
  }

  for (var i = this.packets.length - 1; i >= 0; i--) {
    if (this.packets[i].sequenceNumber === seq) return; // duplicate
    if (this.seqBefore(this.packets[i].sequenceNumber, seq)) {
      this.packets.splice(i + 1, 0, packet);
      inserted = true;
      break;
    }
  }
  if (!inserted) this.packets.splice(0, 0, packet);

  // Trim overflow
  while (this.packets.length > this.maxSize) {
    this.packets.shift();
  }

  if (!this.ready && this.packets.length >= this.bufferPackets) {
    this.ready = true;
  }
};

/**
 * 在完成预灌且队列非空时取出最早的 RTP 包并推进 lastSeq。
 * 未 ready、队列为空或已因缓冲溢出被截断时可能返回 null；一旦开始出队，
 * 之后才到的缺包会因序号落后于 lastSeq 而被丢弃，不再回填播放时隙。
 * @returns {object|null} 队头 RTP 头对象；当前不可出队时为 null。
 * @sideeffect 弹出 packets 队头并更新 lastSeq。
 */
JitterBuffer.prototype.get = function() {
  if (!this.ready || this.packets.length === 0) return null;
  var pkt = this.packets.shift();
  this.lastSeq = pkt.sequenceNumber;
  return pkt;
};

/**
 * 判断 16 位 RTP 序号 a 是否在 b 之前，并将差值折到以 0 为中心的半区，
 * 使 65535→0 跨越回绕点时仍保持正确先后关系。
 * @param {number} a 第一个 16 位序号。
 * @param {number} b 第二个 16 位序号。
 * @returns {boolean} a 在 b 之前时为 true。
 */
JitterBuffer.prototype.seqBefore = function(a, b) {
  var diff = b - a;
  if (diff < -32000) diff += 65536;
  if (diff > 32000) diff -= 65536;
  return diff > 0;
};

/**
 * 清空缓冲并重置逻辑播放位置与预灌状态。
 * @returns {void}
 * @sideeffect 丢弃所有已缓存包，下次出队前需要重新预灌。
 */
JitterBuffer.prototype.reset = function() {
  this.packets = [];
  this.lastSeq = -1;
  this.ready = false;
};

/**
 * 返回当前仍缓存在队列中的包数。
 * @returns {number}
 */
JitterBuffer.prototype.length = function() {
  return this.packets.length;
};

exports.JitterBuffer = JitterBuffer;

// ============================================================================
// T-08: RTP Session — per-call UDP socket
// T-12: Symmetric RTP for NAT
// T-14: RTP packet pacing (20ms intervals)
// T-16: SSRC tracking per call
// ============================================================================

/**
 * 构造单通呼叫的 RTP 会话；继承 EventEmitter，但构造阶段不创建 socket。
 * 默认开启对称 RTP 与抖动缓冲，SSRC、起始序号和时间戳在缺省时随机生成。
 * @param {object} [options] 会话选项。
 * @param {number} [options.port] 指定本地 RTP 端口；缺省时若给了 pool 由端口池分配。
 * @param {string} [options.address='0.0.0.0'] 本地绑定地址。
 * @param {string} [options.remoteAddress] 初始远端 RTP 地址。
 * @param {number} [options.remotePort] 初始远端 RTP 端口。
 * @param {number} [options.payloadType=0] 会话默认 RTP 负载类型。
 * @param {number} [options.ssrc] 显式指定本端 SSRC，否则从 crypto.randomBytes 生成。
 * @param {boolean} [options.symmetricRtp=true] 是否从首个入站包学习远端地址并锁定。
 * @param {boolean|object} [options.jitterBuffer] 为 false 时禁用，否则启用抖动缓冲或传其选项。
 * @param {PortPool} [options.pool] 本地端口分配/归还所用的端口池。
 */
function RtpSession(options) {
  EventEmitter.call(this);

  options = options || {};
  this.localPort = options.port || null;
  this.localAddress = options.address || '0.0.0.0';
  this.remoteAddress = options.remoteAddress || null;
  this.remotePort = options.remotePort || null;
  this.payloadType = options.payloadType !== undefined ? options.payloadType : 0;
  this.codec = codecs[this.payloadType] || codecs[0];

  // T-16: Per-call SSRC
  this.ssrc = options.ssrc || crypto.randomBytes(4).readUInt32BE(0);
  this.remoteSSRC = null;

  // Outbound state
  this.sequenceNumber = Math.floor(Math.random() * 65535);
  this.timestamp = Math.floor(Math.random() * 0xFFFFFFFF);

  // T-12: Symmetric RTP — track actual source address
  this.symmetricRtp = options.symmetricRtp !== false; // default: true
  this.natAddress = null;
  this.natPort = null;
  this.natLocked = false;

  // T-17: Jitter buffer
  this.jitterBuffer = options.jitterBuffer !== false ? new JitterBuffer(options.jitterBuffer || {}) : null;

  // Internal state
  this.socket = null;
  this.active = false;
  this.pacingTimer = null;
  this.sendQueue = [];
  this.pool = options.pool || null;
  this.stats = { packetsReceived: 0, packetsSent: 0, bytesReceived: 0, bytesSent: 0, packetsLost: 0 };
}

RtpSession.prototype = Object.create(EventEmitter.prototype);
RtpSession.prototype.constructor = RtpSession;

/**
 * 启动单通 RTP/UDP 会话：必要时从端口池取端口，创建 udp4 socket，注册错误与
 * 数据报监听并绑定本地地址。bind 成功后回填实际端口、置 active、发出 ready，
 * 并调用可选 callback(null, {address, port})；端口池耗尽时若给 callback 则以其
 * 返回错误，否则发出 error，二者都不创建 socket；底层 socket 错误通过 error 事件转发。
 * @param {Function} [callback] Node 风格回调 (err, addr)。
 * @returns {void}
 * @sideeffect 创建并绑定 socket、修改 localPort/active，可能发出 ready/error。
 */
RtpSession.prototype.start = function(callback) {
  var self = this;

  // Allocate port from pool if not specified
  if (!this.localPort && this.pool) {
    this.localPort = this.pool.allocate();
    if (!this.localPort) {
      var err = new Error('No RTP ports available');
      if (callback) return callback(err);
      this.emit('error', err);
      return;
    }
  }

  this.socket = dgram.createSocket('udp4');

  // UDP socket 自身的错误统一转成会话 error 事件，避免错误滞留在底层对象上。
  this.socket.on('error', function(err) {
    self.emit('error', err);
  });

  // 入站数据报都先交给 _onPacket 解析 RTP 头，并完成统计、NAT 学习和解码。
  this.socket.on('message', function(data, rinfo) {
    self._onPacket(data, rinfo);
  });

  // bind 完成时端口才最终确定（允许 0 让系统选端口），再通知上层可以发 SDP。
  this.socket.bind(this.localPort, this.localAddress, function() {
    var addr = self.socket.address();
    self.localPort = addr.port;
    self.active = true;
    self.emit('ready', { address: addr.address, port: addr.port });
    if (callback) callback(null, { address: addr.address, port: addr.port });
  });
};

/**
 * 处理一个入站 RTP 数据报：解析头部并累计收包统计，记录对端 SSRC；开启对称 RTP
 * 时用首个数据报来源锁定 NAT 地址/端口；若 codecs 表中有对应解码器则解码到
 * header.pcm；最后交给抖动缓冲排队并尝试出队，未启用缓冲时直接发出 audio 事件。
 * 无法解析的报文直接忽略，不计入统计也不触发事件。
 * @param {Buffer} data 原始 UDP 负载（已经过可选 SRTP 解保护）。
 * @param {object} rinfo dgram 提供的来源 {address, port, ...}。
 * @returns {void}
 * @sideeffect 更新统计、remoteSSRC、NAT 字段、jitterBuffer 并发出 audio。
 */
RtpSession.prototype._onPacket = function(data, rinfo) {
  var header = parseRtpHeader(data);
  if (!header) return;

  this.stats.packetsReceived++;
  this.stats.bytesReceived += data.length;

  // T-16: Track remote SSRC
  if (this.remoteSSRC === null) {
    this.remoteSSRC = header.ssrc;
  }

  // T-12: Symmetric RTP — learn actual source address for NAT traversal
  if (this.symmetricRtp && !this.natLocked) {
    this.natAddress = rinfo.address;
    this.natPort = rinfo.port;
    // Lock after first packet to prevent spoofing
    this.natLocked = true;
  }

  // Decode payload if we have a codec
  var codec = codecs[header.payloadType];
  if (codec && codec.decode) {
    header.pcm = codec.decode(header.payload);
  }

  if (this.jitterBuffer) {
    this.jitterBuffer.put(header);
    this._drainJitterBuffer();
  } else {
    this.emit('audio', header.pcm || header.payload, header);
  }
};

/**
 * 尽可能从抖动缓冲取出已就绪的包，并按出队顺序逐个发出 audio 事件。
 * @returns {void}
 * @sideeffect 消费 jitterBuffer 中的就绪包。
 */
RtpSession.prototype._drainJitterBuffer = function() {
  var pkt;
  while ((pkt = this.jitterBuffer.get()) !== null) {
    this.emit('audio', pkt.pcm || pkt.payload, pkt);
  }
};

// T-12: Get the effective remote address (NAT-learned or configured)
/**
 * 返回当前实际使用的远端 RTP 端点。
 * 对称 RTP 开启且已学习到 natAddress 时优先使用学习值，否则回退到构造时的配置。
 * @returns {{address: (string|null|undefined), port: (number|null|undefined)}}
 */
RtpSession.prototype.getRemote = function() {
  if (this.symmetricRtp && this.natAddress) {
    return { address: this.natAddress, port: this.natPort };
  }
  return { address: this.remoteAddress, port: this.remotePort };
};

// Send raw RTP payload (already encoded)
/**
 * 发送一个已编码的 RTP 负载。会话未启动/无 socket 或远端端点不完整时静默返回；
 * 否则按当前序号、时间戳、SSRC 组包。本地补丁允许外部安装的 srtpProtector 在
 * 发送前替换整包，保护异常会被转成 error 事件并提前返回（不发送、不计发送统计；
 * 序号已在组包参数中自增）。发送成功后按 codec.rtpFrameSize 优先、否则
 * codec.frameSize 推进时间戳，并累计包数和保护后整包字节数。
 * @param {Buffer} payload RTP 负载。
 * @param {object} [options] 单包覆盖项。
 * @param {number} [options.payloadType] 覆盖会话默认负载类型（如 DTMF 101）。
 * @param {boolean|number} [options.marker] 非零时设置 marker 位。
 * @returns {void}
 * @sideeffect 发 UDP 包、推进序号/时间戳、更新发送统计，保护失败时发出 error。
 */
RtpSession.prototype.sendPayload = function(payload, options) {
  if (!this.active || !this.socket) return;

  options = options || {};
  var remote = this.getRemote();
  if (!remote.address || !remote.port) return;

  var packet = buildRtpPacket({
    payloadType: options.payloadType !== undefined ? options.payloadType : this.payloadType,
    sequenceNumber: this.sequenceNumber++,
    timestamp: this.timestamp,
    ssrc: this.ssrc,
    marker: options.marker || 0
  }, payload);

  // dsh-sip-notify patch: optional packet protector (for example SDES-SRTP).
  // Protect before sending and before counting bytesSent so RTP auth tags are
  // included in the byte statistics.
  if (typeof this.srtpProtector === 'function') {
    try {
      packet = this.srtpProtector(packet);
    } catch (error) {
      this.emit('error', error);
      return;
    }
  }

  // T-13: timestamp advances by the RTP clock's samples per frame. For
  // G.722 this is 160 at an 8 kHz clock despite 320 PCM samples at 16 kHz;
  // for Opus the RTP clock is 48 kHz (960 samples per 20 ms frame).
  this.timestamp += this.codec.rtpFrameSize || this.codec.frameSize;

  this.socket.send(packet, 0, packet.length, remote.port, remote.address);
  this.stats.packetsSent++;
  this.stats.bytesSent += packet.length;
};

// Send PCM audio — encodes and sends
/**
 * 用会话当前 codec 将 PCM 编码成一帧负载后交由 sendPayload 发送。
 * 没有可用编码器时静默返回；编码器抛出的异常不会被此方法捕获。
 * @param {Buffer} pcmBuffer 当前编码器所需的 PCM 帧。
 * @param {object} [options] 透传给 sendPayload 的覆盖项。
 * @returns {void}
 */
RtpSession.prototype.sendPcm = function(pcmBuffer, options) {
  if (!this.codec || !this.codec.encode) return;
  var encoded = this.codec.encode(pcmBuffer);
  this.sendPayload(encoded, options);
};

// T-14: Send PCM audio with proper 20ms pacing
// Accepts a full PCM buffer (any length), splits into 20ms frames, paces at real-time rate
/**
 * 把一段 PCM16LE 按当前 codec 的帧长切成帧，以真实时间节拍逐帧发送。
 * 第一帧立即发送，之后每 frameDuration 毫秒发送一帧；尾帧不足时补零到整帧。
 * 发送完或会话已停用时调用可选 callback（无参数）并发出 sendComplete。
 * stop() 会清除尚未触发的 pacingTimer，因此中途停止时不保证再触发完成回调。
 * @param {Buffer} pcmBuffer 任意长度的 16 位单声道 PCM。
 * @param {Function} [callback] 本次播放结束（正常完成或已停用）时的回调。
 * @returns {void}
 * @sideeffect 循环调用 sendPcm/sendPayload、设置 pacingTimer，发出 sendComplete。
 */
RtpSession.prototype.sendPcmPaced = function(pcmBuffer, callback) {
  var self = this;
  var frameBytes = this.codec.frameSize * 2; // 16-bit PCM = 2 bytes per sample
  var frameDuration = this.codec.frameDuration;
  var offset = 0;

  /**
   * 发送下一帧并在仍有帧且会话仍 active 时预约下一次节拍；否则收尾。
   * 通过闭包中的 offset、frameBytes 和 self 推进状态，无参数/返回值。
   * @returns {void}
   * @sideeffect 调用 sendPcm、重设 self.pacingTimer，结束路径可能调用 callback 并发出 sendComplete。
   */
  function sendNext() {
    if (offset >= pcmBuffer.length || !self.active) {
      if (callback) callback();
      self.emit('sendComplete');
      return;
    }

    var end = Math.min(offset + frameBytes, pcmBuffer.length);
    var frame = pcmBuffer.slice(offset, end);

    // Pad last frame if needed
    if (frame.length < frameBytes) {
      var padded = Buffer.alloc(frameBytes);
      frame.copy(padded);
      frame = padded;
    }

    self.sendPcm(frame);
    offset += frameBytes;

    self.pacingTimer = setTimeout(sendNext, frameDuration);
  }

  sendNext();
};

// Enqueue PCM buffer for paced sending (queues multiple buffers)
/**
 * 把一段 PCM 追加到串行播放队列。
 * 仅当队列由空变为非空时启动 _processQueue，后续追加以现有队尾为起点排队，
 * 避免多个缓冲各自创建节拍器而相互重叠。
 * @param {Buffer} pcmBuffer 待播放的 PCM16LE。
 * @returns {void}
 * @sideeffect 修改 sendQueue，队列原先为空时启动异步播放。
 */
RtpSession.prototype.enqueuePcm = function(pcmBuffer) {
  this.sendQueue.push(pcmBuffer);
  if (this.sendQueue.length === 1) {
    this._processQueue();
  }
};

/**
 * 串行消费 sendQueue：取出队头交给 sendPcmPaced，播放完成后再移出队头并递归处理
 * 下一缓冲；队列为空时直接返回。stop() 会清空队列并取消当前节拍定时器。
 * @returns {void}
 * @sideeffect 修改 sendQueue 并通过 sendPcmPaced 驱动发送。
 */
RtpSession.prototype._processQueue = function() {
  var self = this;
  if (this.sendQueue.length === 0) return;

  var buf = this.sendQueue[0];
  // 等当前缓冲按节拍播放完再出队并启动下一段，保证整条队列只有一个活动节拍器。
  this.sendPcmPaced(buf, function() {
    self.sendQueue.shift();
    self._processQueue();
  });
};

/**
 * 停止会话并释放其运行时资源：先置 active=false 阻止后续发送，取消节拍定时器，
 * 清空待播队列、重置抖动缓冲，关闭 socket（吞掉 close 异常），把从端口池取得的
 * 端口归还，最后发出 close 事件。重复调用时不会再关闭已置空的 socket。
 * @returns {void}
 * @sideeffect 清理定时器/队列/socket，归还端口并发出 close。
 */
RtpSession.prototype.stop = function() {
  this.active = false;

  if (this.pacingTimer) {
    clearTimeout(this.pacingTimer);
    this.pacingTimer = null;
  }

  this.sendQueue = [];

  if (this.jitterBuffer) {
    this.jitterBuffer.reset();
  }

  if (this.socket) {
    try { this.socket.close(); } catch(e) {}
    this.socket = null;
  }

  // Return port to pool
  if (this.pool && this.localPort) {
    this.pool.release(this.localPort);
  }

  this.emit('close');
};

/**
 * 返回会话收发统计和当前端点/SSRC/抖缓长度的浅拷贝快照。
 * @returns {object} 统计副本及 localPort、remoteAddress、remotePort、ssrc、remoteSSRC、jitterBufferLength。
 */
RtpSession.prototype.getStats = function() {
  return Object.assign({}, this.stats, {
    localPort: this.localPort,
    remoteAddress: this.getRemote().address,
    remotePort: this.getRemote().port,
    ssrc: this.ssrc,
    remoteSSRC: this.remoteSSRC,
    jitterBufferLength: this.jitterBuffer ? this.jitterBuffer.length() : 0
  });
};

exports.RtpSession = RtpSession;

// ============================================================================
// Convenience: create a session with port pool
// ============================================================================

/**
 * 创建 RtpSession 的便捷工厂，不会自动 start()。
 * 若调用方既未给 pool 也未给固定 port，则把模块级默认端口池（按 minPort/maxPort
 * 首次初始化）写入传入的 options.pool；因此无 options 时会新建对象，有 options 时
 * 会原地补上 pool 字段。
 * @param {object} [options] 传给 RtpSession 的选项，另可含 minPort/maxPort。
 * @param {number} [options.minPort] 默认端口池最小端口。
 * @param {number} [options.maxPort] 默认端口池最大端口（不含）。
 * @returns {RtpSession} 尚未启动的新会话。
 */
exports.createSession = function(options) {
  options = options || {};
  if (!options.pool && !options.port) {
    options.pool = exports.getDefaultPool(options.minPort, options.maxPort);
  }
  return new RtpSession(options);
};
