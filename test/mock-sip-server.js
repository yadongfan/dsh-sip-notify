// 本地测试用的独立 SIP 对端（精简 REGISTER 服务器 + UAS），供通知、对话与传输测试在
// 127.0.0.1 上完成真实信令和 RTP 交互。它复用 lib/media 与 lib/telephony/sip/srtp 的基础编解码/密钥
// 工具，但信令、SDP、RTP 打包/收包与校验路径由本文件独立实现，用作插件的对端。
//
// 能力与边界：
// - 信令传输支持 UDP（默认）、TCP 与 TLS（options.tlsKey/tlsCert 提供测试证书）；处理
//   REGISTER、INVITE、ACK、CANCEL、BYE、OPTIONS，不追求成为通用 SIP 服务器或做重协商。
// - REGISTER 用 MD5/qop=auth Digest 质询 401；INVITE 用 407 代理认证，并校验 offer 必须包含
//   指定 codec（pcmu/opus/g722）；开启 SRTP 时还要求 RTP/SAVP(F) 与 SDES crypto 行，否则回 488。
// - 可配置应答延迟或不应答（answer:false 留出 CANCEL 窗口），200 OK 携带所选 codec 的 SDP
//   与可选 SDES-SRTP 密钥。
// - 收包：在 rtpPort 接收 RTP，检查 payload type，按需 SRTP 解保护并解码；累计数量/字节，
//   G.722 负载缓存到 close() 时整段解码，结果放在 stats.receivedPcm。
// - 回复注入：可预编码单条 replyPcm8k（应答后延迟发送）或多轮 replyPcm8kReplies（等待对端
//   RTP marker 后的静默间隔再依次发送）；每帧按 20 ms 节拍发送，并可加 SRTP 保护。
// - 资源清理：close() 幂等，清空 responseTimers 与待决邀请，释放 Opus 解码器、媒体 socket
//   和 SIP 实例。

import dgram from 'node:dgram';
import crypto from 'node:crypto';
import OpusScript from 'opusscript';
import { createRequire } from 'node:module';
import { SrtpSession } from 'rtp-packet';
import { parseCryptoLine, SRTP_SUITE } from '../lib/telephony/sip/srtp.js';
import { resamplePcm } from '../lib/telephony/media/audio.js';
import { getCodecById } from '../lib/telephony/media/codecs.js';
import { decodeG722, encodeG722 } from '../lib/telephony/media/ffmpeg.js';

const require = createRequire(import.meta.url);
const sip = require('../vendor/vexyl-sip/sip.js');
const digest = require('../vendor/vexyl-sip/digest.js');
const rtp = require('../vendor/vexyl-sip/rtp.js');
const sdp = require('../vendor/vexyl-sip/sdp.js');

// 绑定 127.0.0.1 的临时 UDP 端口后立即关闭，返回系统分配的端口号供本模拟对端使用。
function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => {
      const port = socket.address().port;
      socket.close(() => resolve(port));
    });
  });
}

// 按 SDP rtpmap 语法拼出“编码名/时钟频率”，多声道编码再追加 /声道数。
function codecRtpmap(codec) {
  return `${codec.name}/${codec.clockRate}${codec.channels > 1 ? `/${codec.channels}` : ''}`;
}

// 构造仅音频的 SDP 应答：返回指定的主 codec 和 telephone-event/101，开启 SRTP 时把
// m= 行切到 RTP/SAVP 并附带 SDES crypto 行；末尾保留 CRLF 空行以符合 SDP 语法。
function sdpAnswer(rtpPort, srtpKeyBase64, codec) {
  const lines = [
    'v=0',
    'o=- 1 1 IN IP4 127.0.0.1',
    's=mock-sip-notify',
    'c=IN IP4 127.0.0.1',
    't=0 0',
    `m=audio ${rtpPort} ${srtpKeyBase64 ? 'RTP/SAVP' : 'RTP/AVP'} ${codec.payloadType} 101`,
    `a=rtpmap:${codec.payloadType} ${codecRtpmap(codec)}`,
    'a=rtpmap:101 telephone-event/8000',
    'a=ptime:20',
    'a=sendrecv',
  ];
  if (codec.fmtp) {
    lines.push(`a=fmtp:${codec.payloadType} ${codec.fmtp}`);
  }
  if (srtpKeyBase64) {
    lines.push(`a=crypto:1 ${SRTP_SUITE} inline:${srtpKeyBase64}`);
  }
  lines.push('');
  return lines.join('\r\n');
}

// 把 8 kHz PCM 重采样到目标 codec 采样率并补齐整帧，再预编码为 RTP 负载帧：
// 空输入返回 null；Opus 用 OpusScript 逐帧编码（finally 释放），G.722/G.711 编码后切 160 字节帧。
async function prepareReply(codec, pcm8k) {
  if (!pcm8k?.length) {
    return null;
  }
  const pcm = resamplePcm(pcm8k, 8000, codec.pcmRate, 3600);
  const frameBytes = codec.frameSize * 2;
  const framesInPcm = Math.ceil(pcm.length / frameBytes);
  // 编码器按固定帧长工作，尾部补零避免最后一帧被截断。
  const padded = Buffer.alloc(framesInPcm * frameBytes);
  pcm.copy(padded);
  const frames = [];
  if (codec.id === 'opus') {
    const encoder = new OpusScript(codec.pcmRate, 1, OpusScript.Application.VOIP);
    encoder.setBitrate(32000);
    try {
      for (let offset = 0; offset < padded.length; offset += frameBytes) {
        frames.push(Buffer.from(encoder.encode(
          padded.subarray(offset, offset + frameBytes),
          codec.frameSize,
        )));
      }
    } finally {
      encoder.delete();
    }
  } else if (codec.id === 'g722') {
    const encoded = await encodeG722(padded);
    for (let offset = 0; offset + 160 <= encoded.length; offset += 160) {
      frames.push(Buffer.from(encoded.subarray(offset, offset + 160)));
    }
  } else {
    const encoded = rtp.pcmuEncode(padded);
    for (let offset = 0; offset + 160 <= encoded.length; offset += 160) {
      frames.push(Buffer.from(encoded.subarray(offset, offset + 160)));
    }
  }
  return {
    frames,
    payloadType: codec.payloadType,
    timestampStep: codec.rtpFrameSize,
  };
}

// 启动一个模拟 SIP 对端并返回 { sipPort, rtpPort, username, password, realm, transport, srtp, stats, close }。
// options 可配置账号/域、应答延迟或不应答、UDP/TCP/TLS、是否启用 SRTP、应答 codec（pcmu/opus/g722）
// 以及单条/多轮回复 PCM；返回的 close() 负责清空定时器并释放套接字等资源。
export async function startMockSipServer(options = {}) {
  const username = options.username ?? 'notify';
  const password = options.password ?? 'test-password';
  const realm = options.realm ?? 'mock-realm';
  const nonce = 'mock-nonce-0123456789';
  const answerDelayMs = options.answerDelayMs ?? 20;
  const answer = options.answer !== false;
  // 可选：INVITE 通过鉴权后不返回 200 OK，而是回指定最终失败响应（如 603/486/480），
  // 模拟对端拒接、忙线或暂时无法接通，供呼叫结果分类与提示文案测试使用。
  const rejectStatus = Number.isInteger(options.rejectStatus) ? options.rejectStatus : null;
  const rejectReason = options.rejectReason ?? 'Rejected';
  const transport = options.transport ?? 'udp';
  const useSrtp = options.srtp === true;
  const answerCodecDef = getCodecById(options.answerCodec ?? 'pcmu');
  if (!answerCodecDef) {
    throw new Error(`unknown mock answer codec: ${options.answerCodec}`);
  }
  const sipPort = options.sipPort ?? await freeUdpPort();
  const rtpPort = options.rtpPort ?? await freeUdpPort();
  // 复制调用方 PCM，避免测试后续改动污染预编码所用的数据。
  const replyPcm8k = options.replyPcm8k instanceof Uint8Array
    ? Buffer.from(options.replyPcm8k)
    : null;
  const reply = await prepareReply(answerCodecDef, replyPcm8k);
  const replyPcm8kReplies = Array.isArray(options.replyPcm8kReplies)
    ? options.replyPcm8kReplies.map((pcm) => (pcm instanceof Uint8Array ? Buffer.from(pcm) : null))
    : null;
  const replies = replyPcm8kReplies
    ? await Promise.all(replyPcm8kReplies.map((pcm) => prepareReply(answerCodecDef, pcm)))
    : null;
  const replyDelayMs = options.replyDelayMs ?? 250;

  // 对外暴露的统计与调试快照：信令/媒体计数、最近请求头与 offer 媒体行、错误列表。
  const stats = {
    registerRequests: 0,
    registrations: 0,
    invites: 0,
    inviteChallenges: 0,
    cancels: 0,
    byes: 0,
    acks: 0,
    rtpPackets: 0,
    rtpBytes: 0,
    rtpPayloadBytes: 0,
    replyPacketsSent: 0,
    lastInviteHeaders: null,
    lastRegisterHeaders: null,
    lastOfferMedia: null,
    answerCodec: answerCodecDef.id,
    errors: [],
    messages: [],
    transport,
    srtp: useSrtp,
  };

  let srtpInbound = null;
  // 媒体平面面向单通测试流：同一个 UDP socket 收发，SRTP 入向密钥只有一套。
  const mediaSocket = dgram.createSocket('udp4');
  const incomingPcmChunks = [];
  const incomingG722Chunks = [];
  const incomingOpusDecoder = answerCodecDef.id === 'opus'
    ? new OpusScript(24000, 1, OpusScript.Application.VOIP)
    : null;
  // 收到 RTP 后先按需 SRTP 解保护，再按 payload type 筛选并计数、解码为 PCM；
  // 多轮回复模式下还会观察对端 marker 与静默间隔来排期下一次回复注入。
  mediaSocket.on('message', (packet, rinfo) => {
    if (closed) {
      // close 后的迟到包直接丢弃，不再触碰已释放的解码器或 socket。
      return;
    }
    let plain = packet;
    if (useSrtp) {
      // 入向 SRTP 密钥要等 INVITE 应答时才安装；协商前或解保护/认证失败的包只丢弃并记错，
      // 不让异步事件回调抛错。
      if (!srtpInbound) {
        return;
      }
      try {
        plain = srtpInbound.unprotectRtp(packet);
        if (!plain) {
          throw new Error('authentication failed');
        }
      } catch (error) {
        stats.errors.push(`srtp decrypt: ${error.message || error}`);
        return;
      }
    }
    const header = rtp.parseRtpHeader(plain);
    // 只处理应答 codec 的 RTP，过滤 telephone-event 等可能共存的负载。
    if (!header || Number(header.payloadType) !== Number(answerCodecDef.payloadType)) {
      return;
    }
    if (replies) {
      // 多轮回复注入要等对端先说话：marker 标记新的 talkspurt，之后静默 replyDelayMs 才排下一段
      // 回复（queueNextReply 再延迟一次 replyDelayMs 发送），避免回复与用户语音重叠。
      const pending = [...pendingInvites.values()].find((entry) => (
        entry.answered
        && !entry.canceled
        && entry.clientRtpPort === rinfo?.port
      ));
      if (pending) {
        if (header.marker) {
          pending.replyArmed = true;
        }
        if (pending.replyArmed && !pending.replyScheduled) {
          clearTimeout(pending.replyQuietTimer);
          pending.replyQuietTimer = setTimeout(() => {
            pending.replyQuietTimer = null;
            pending.replyArmed = false;
            queueNextReply(pending);
          }, replyDelayMs);
        }
      }
    }
    stats.rtpPackets += 1;
    stats.rtpPayloadBytes += header.payload.length;
    try {
      // G.722 保留压缩负载待 close() 时整段解码；Opus/PCMU 则逐包解码并累计 PCM 字节。
      if (answerCodecDef.id === 'opus') {
        const pcm = incomingOpusDecoder.decode(header.payload);
        stats.rtpBytes += pcm.length;
        incomingPcmChunks.push(Buffer.from(pcm));
      } else if (answerCodecDef.id === 'g722') {
        incomingG722Chunks.push(Buffer.from(header.payload));
      } else {
        const pcm = rtp.pcmuDecode(header.payload);
        stats.rtpBytes += pcm.length;
        incomingPcmChunks.push(pcm);
      }
    } catch (error) {
      stats.errors.push(`${answerCodecDef.id} decode: ${error.message || error}`);
    }
  });
  // 等待媒体端口绑定完成后再继续启动 SIP 监听，保证返回的 rtpPort 已经可以收包。
  await new Promise((resolve, reject) => {
    mediaSocket.once('error', reject);
    mediaSocket.bind(rtpPort, '127.0.0.1', resolve);
  });

  // 非 UDP 时 Contact 必须携带 ;transport=tcp/tls，确保对端后续请求仍走同一传输。
  const transportSuffix = transport === 'udp' ? '' : `;transport=${transport}`;
  const serverContact = `sip:${username}@127.0.0.1:${sipPort}${transportSuffix}`;

  // 对话状态按 Call-ID 保存；responseTimers 集中登记所有延时任务，close() 可一次清空。
  const pendingInvites = new Map();
  const responseTimers = new Set();
  let instance;
  let closed = false;

  // 生成 401（REGISTER）或 407（INVITE 代理）Digest 质询：使用配置的 realm 与固定 nonce、
  // qop=auth、MD5 和 opaque，让测试可以稳定重算并重放凭据。
  function challenge(request, status) {
    const response = sip.makeResponse(
      request,
      status,
      status === 401 ? 'Unauthorized' : 'Proxy Authentication Required',
    );
    digest.challenge({
      realm,
      nonce,
      // 存在 cnonce 时 digest.challenge() 会据此推导 nonce；测试里使用固定
      // nonce，保证服务端校验结果可复现。
      cnonce: nonce,
      qop: 'auth',
      algorithm: 'md5',
      opaque: 'mock-opaque',
    }, response);
    return response;
  }

  // 确认指定 Authorization/Proxy-Authorization 头存在后，交给 vendored Digest 按 realm
  // 校验用户名/密码；缺头、畸形头或摘要不匹配都返回 false（fail-closed）。
  function authenticate(request, headerName, proxy) {
    const header = request.headers?.[headerName]?.[0];
    if (!header) {
      return false;
    }
    try {
      return digest.authenticateRequest({
        realm,
        nonce,
        algorithm: 'md5',
        nc: 0,
        proxy,
      }, request, { user: username, password });
    } catch {
      // 畸形头可能让 Digest 解析抛错，按认证失败处理而不是让请求处理器崩溃。
      return false;
    }
  }

  // 构造对话内响应并补上 To tag，使 180/200/487 都归属同一个早期对话。
  function inDialogResponse(request, status, reason, toTag) {
    const response = sip.makeResponse(request, status, reason);
    response.headers.to = {
      ...response.headers.to,
      params: { ...response.headers.to.params, ...(toTag ? { tag: toTag } : {}) },
    };
    return response;
  }

  // 登记一次性响应/发送定时器：触发时先移出集合，服务关闭后不再执行回调，close() 统一清除。
  function schedule(callback, ms) {
    const timer = setTimeout(() => {
      responseTimers.delete(timer);
      if (!closed) {
        callback();
      }
    }, ms);
    responseTimers.add(timer);
  }

  // 从多轮回复队列取下一段并通过 schedule 延迟 replyDelayMs 发送；同一时刻只允许一个已排期回复，
  // 服务关闭、队列耗尽或条目为空时直接返回，避免重复注入或越界。
  function queueNextReply(pending) {
    if (
      closed
      || !pending.replies
      || pending.replyScheduled
      || pending.nextReplyIndex >= pending.replies.length
    ) {
      return;
    }
    const nextReply = pending.replies[pending.nextReplyIndex];
    pending.nextReplyIndex += 1;
    if (!nextReply?.frames?.length) {
      return;
    }
    pending.replyScheduled = true;
    schedule(() => {
      pending.replyScheduled = false;
      sendReply(pending, nextReply);
    }, replyDelayMs);
  }

  // 把一段预编码回复按 20 ms 节拍发给 offer 中的 RTP 地址/端口，并维护该对话递增的
  // RTP sequence/timestamp 与固定 SSRC；开启 SRTP 时用协商密钥保护每个 RTP 包。
  function sendReply(pending, replyToSend = pending.reply) {
    if (closed || !replyToSend?.frames?.length || !pending.clientRtpPort || !pending.clientRtpAddress) {
      return;
    }
    let protector = null;
    if (useSrtp) {
      const key = pending.srtpKeyBuffer;
      // 出向用 200 OK 中 SDES crypto 行给出的本地密钥保护，与插件的入向解保护互验。
      protector = new SrtpSession({
        profile: SRTP_SUITE,
        masterKey: key.subarray(0, 16),
        masterSalt: key.subarray(16, 30),
        replayProtection: false,
      });
    }
    let index = 0;
    // 同一对话内的回复共用一条发送方 SSRC/序号流；若换用新的随机流，真实
    // RTP 抖动缓冲区会把它当成旧包丢弃。
    if (!pending.replyStream) {
      pending.replyStream = {
        sequence: crypto.randomInt(0, 65536),
        timestamp: crypto.randomInt(0, 0x100000000),
        ssrc: crypto.randomBytes(4).readUInt32BE(0),
      };
    }
    // 逐帧构造 RTP：首帧置 marker 标出 talkspurt 起点，序号递增、时间戳按 codec 帧步长前进；
    // 每帧发送后 schedule 下一帧，服务关闭后停止续排。
    function sendNext() {
      if (closed || index >= replyToSend.frames.length) {
        return;
      }
      const frame = replyToSend.frames[index];
      const stream = pending.replyStream;
      let packet = rtp.buildRtpPacket({
        payloadType: replyToSend.payloadType,
        sequenceNumber: stream.sequence,
        timestamp: stream.timestamp,
        ssrc: stream.ssrc,
        marker: index === 0 ? 1 : 0,
      }, frame);
      stream.sequence = (stream.sequence + 1) & 0xffff;
      stream.timestamp = (stream.timestamp + replyToSend.timestampStep) >>> 0;
      index += 1;
      if (protector) {
        packet = protector.protectRtp(packet);
      }
      if (packet) {
        mediaSocket.send(packet, pending.clientRtpPort, pending.clientRtpAddress);
        stats.replyPacketsSent += 1;
      }
      // 20 ms 一帧模拟实时 RTP 流；schedule 保证定时器被 close() 清理且关闭后不再发送。
      schedule(sendNext, 20);
    }
    sendNext();
  }

  // SIP 请求总入口：REGISTER 走 401 Digest 并返回 Expires/Contact；INVITE 走 407 代理认证、
  // offer codec/SRTP 校验、180 Ringing 与可选延迟 200 OK；随后处理 ACK/CANCEL/BYE/OPTIONS。
  // 协议或媒体错误记录到 stats.errors，便于测试定位是哪一步协商不符合预期。
  function onRequest(request) {
    if (closed) {
      // 已关闭后不再处理迟到请求，也不再发送响应。
      return;
    }
    const callId = request.headers?.['call-id'];
    if (request.method === 'REGISTER') {
      stats.registerRequests += 1;
      stats.lastRegisterHeaders = request.headers;
      if (!authenticate(request, 'authorization', false)) {
        // 未带有效 Digest 凭据时返回 401，插件客户端应带 Authorization 重试。
        instance.send(challenge(request, 401));
        return;
      }
      const response = sip.makeResponse(request, 200, 'OK');
      // 设置 Expires 并回显 Contact，让插件的注册续期和联系地址解析行为贴近真实注册商。
      response.headers.expires = options.expires ?? 300;
      if (request.headers.contact) {
        response.headers.contact = request.headers.contact;
      }
      stats.registrations += 1;
      instance.send(response);
      return;
    }

    if (request.method === 'MESSAGE') {
      // SIP MESSAGE 是无对话的独立请求：记录正文并回 200 OK，供短信发送测试断言。
      stats.messages.push({
        headers: request.headers,
        content: Buffer.isBuffer(request.content)
          ? request.content.toString('utf8')
          : Buffer.from(String(request.content ?? ''), 'binary').toString('utf8'),
      });
      instance.send(sip.makeResponse(request, 200, 'OK'));
      return;
    }

    if (request.method === 'INVITE') {
      stats.invites += 1;
      stats.lastInviteHeaders = request.headers;
      if (!authenticate(request, 'proxy-authorization', true)) {
        // INVITE 采用代理认证：407 + Proxy-Authorization，挑战与校验共用固定 nonce。
        stats.inviteChallenges += 1;
        instance.send(challenge(request, 407));
        return;
      }
      let offerSdp = null;
      // 解析 offer 并记录音频媒体行供断言；解析失败按未 offer 处理，后面回 488。
      try {
        offerSdp = sdp.parse(request.content);
      } catch {
        offerSdp = null;
      }
      const offerMedia = offerSdp?.m?.find((media) => media.media === 'audio');
      stats.lastOfferMedia = offerMedia
        ? { fmt: offerMedia.fmt, attributes: offerMedia.a, proto: offerMedia.proto }
        : null;
      const offerConnection = offerMedia?.c ?? offerSdp?.c;
      const clientRtpAddress = offerConnection?.address;
      const clientRtpPort = Number(offerMedia?.port);
      if (
        !Array.isArray(offerMedia?.fmt)
        || !offerMedia.fmt.map(Number).includes(answerCodecDef.payloadType)
      ) {
        // 应答 codec 必须在 offer 列表中，否则按 SIP 语义回 488，而不是假装能通话。
        stats.errors.push(`INVITE did not offer ${answerCodecDef.id}`);
        instance.send(inDialogResponse(request, 488, 'Not Acceptable Here', sip.generateTag()));
        return;
      }
      let inboundSrtp = null;
      let srtpKeyBase64 = null;
      let srtpKeyBuffer = null;
      if (useSrtp) {
        const remoteKey = parseCryptoLine(offerMedia?.a);
        if (!remoteKey || !['RTP/SAVP', 'RTP/SAVPF'].includes(String(offerMedia?.proto).toUpperCase())) {
          // 开启 SRTP 时必须同时看到兼容的 RTP/SAVP(F) 传输和可解析的 SDES inline 密钥。
          stats.errors.push('INVITE did not offer compatible RTP/SAVP with SDES key');
          instance.send(inDialogResponse(request, 488, 'Not Acceptable Here', sip.generateTag()));
          return;
        }
        inboundSrtp = new SrtpSession({
          profile: SRTP_SUITE,
          masterKey: remoteKey.masterKey,
          masterSalt: remoteKey.masterSalt,
          replayProtection: false,
        });
        // 入向用对端 offer 中的密钥解保护；出向另生成 30 字节（16 字节主密钥 + 14 字节盐）
        // 放进 200 OK 的 crypto 行。
        srtpKeyBuffer = crypto.randomBytes(30);
        srtpKeyBase64 = srtpKeyBuffer.toString('base64');
      }
      const toTag = sip.generateTag();
      // 按 Call-ID 记录待应答/已应答状态、SRTP 密钥与回复队列，供收包和后续请求查找。
      pendingInvites.set(callId, {
        request,
        toTag,
        answered: false,
        canceled: false,
        inboundSrtp,
        srtpKeyBase64,
        srtpKeyBuffer,
        reply: replies ? null : reply,
        replies,
        nextReplyIndex: 0,
        replyScheduled: false,
        replyArmed: false,
        replyQuietTimer: null,
        clientRtpAddress,
        clientRtpPort,
      });
      const ringing = inDialogResponse(request, 180, 'Ringing', toTag);
      ringing.headers.contact = [{ uri: serverContact }];
      instance.send(ringing);
      if (rejectStatus) {
        schedule(() => {
          const pending = pendingInvites.get(callId);
          if (!pending || pending.answered || pending.canceled) {
            // 延迟期间可能已收到 CANCEL，此时不能再补发最终失败响应。
            return;
          }
          pending.answered = true;
          instance.send(inDialogResponse(request, rejectStatus, rejectReason, toTag));
          pendingInvites.delete(callId);
        }, answerDelayMs);
        return;
      }
      if (!answer) {
        // answer:false 时停在 180 Ringing，留给测试触发 CANCEL 并验证 487 终止。
        return;
      }
      schedule(() => {
        const pending = pendingInvites.get(callId);
        if (!pending || pending.answered || pending.canceled) {
          // 延迟期间可能已收到 CANCEL 或 BYE，此时不能再补发 200 OK。
          return;
        }
        pending.answered = true;
        // 只有真正应答后才启用入向 SRTP，并返回带 codec 与可选 crypto 行的 SDP。
        if (pending.inboundSrtp) {
          srtpInbound = pending.inboundSrtp;
        }
        const ok = inDialogResponse(request, 200, 'OK', toTag);
        ok.headers.contact = [{ uri: serverContact }];
        ok.headers['content-type'] = 'application/sdp';
        ok.content = sdpAnswer(rtpPort, pending.srtpKeyBase64, answerCodecDef);
        instance.send(ok);
        // 单条回复在 200 OK 后延迟注入；多轮回复由 mediaSocket 的 marker/静默逻辑触发。
        if (pending.reply?.frames?.length) {
          schedule(() => sendReply(pending), replyDelayMs);
        }
      }, answerDelayMs);
      return;
    }

    if (request.method === 'ACK') {
      // ACK 只需计数；对话状态保留到 BYE/CANCEL 或 close()。
      stats.acks += 1;
      return;
    }

    if (request.method === 'CANCEL') {
      // CANCEL 总是先回 200 OK；若原 INVITE 尚未应答，再回 487 Request Terminated 并清理状态，
      // 防止稍后的定时器再发出 200 OK。
      stats.cancels += 1;
      instance.send(sip.makeResponse(request, 200, 'OK'));
      const pending = pendingInvites.get(callId);
      if (pending && !pending.answered) {
        pending.canceled = true;
        const terminated = inDialogResponse(
          pending.request,
          487,
          'Request Terminated',
          pending.toTag,
        );
        instance.send(terminated);
        pendingInvites.delete(callId);
      }
      return;
    }

    if (request.method === 'BYE') {
      // BYE 回 200 OK 并移除对话状态，后续队列/查找不会再命中这个 Call-ID。
      stats.byes += 1;
      pendingInvites.delete(callId);
      instance.send(sip.makeResponse(request, 200, 'OK'));
      return;
    }

    if (request.method === 'OPTIONS') {
      // 仅对 OPTIONS 回 200 OK，便于探活。
      instance.send(sip.makeResponse(request, 200, 'OK'));
    }
  }

  // sip.create 监听 127.0.0.1:sipPort：按 transport 选择 UDP/TCP，TLS 额外传入证书与 tls_port；
  // logger 把错误收进 stats.errors，仅 debug 时写 stderr 以免污染测试输出。
  const listenOptions = {
    address: '127.0.0.1',
    port: sipPort,
    udp: transport === 'udp',
    tcp: transport === 'tcp',
    logger: {
      // 将 vendored SIP 栈的异步错误留在 stats.errors，debug 时再输出便于排障。
      error: (error) => {
        stats.errors.push(String(error?.stack || error));
        if (options.debug) {
          console.error('[mock-sip] error:', error);
        }
      },
      // 仅在 debug 时打印发出的 SIP 消息摘要。
      send: (message) => {
        if (options.debug) {
          console.error('[mock-sip] send:', message.method || message.status, message.reason || '');
        }
      },
      // 仅在 debug 时打印收到的 SIP 消息摘要。
      recv: (message) => {
        if (options.debug) {
          console.error('[mock-sip] recv:', message.method || message.status, message.reason || '');
        }
      },
    },
  };
  if (transport === 'tls') {
    // TLS 传输需要调用方提供测试证书/私钥，并按 sip.create 约定指定 tls_port。
    listenOptions.tls = { key: options.tlsKey, cert: options.tlsCert };
    listenOptions.tls_port = sipPort;
  }
  instance = sip.create(listenOptions, onRequest);

  return {
    sipPort,
    rtpPort,
    username,
    password,
    realm,
    transport,
    srtp: useSrtp,
    stats,
    // 幂等关闭：先置 closed 阻止定时器与收包回调再动作，清空 responseTimers 和待决邀请；
    // 如有缓存的 G.722 上行负载则整段解码；最后释放 Opus 解码器、媒体 socket 与 SIP 实例。
    // 每个释放步骤单独 try/catch，确保某项已关闭时其余资源仍会被清理。
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      for (const timer of responseTimers) {
        clearTimeout(timer);
      }
      responseTimers.clear();
      pendingInvites.clear();
      if (incomingG722Chunks.length) {
        // 先完成 G.722 整段解码再关媒体 socket，保证 close() 返回前 receivedPcm 已可用。
        try {
          const pcm = await decodeG722(Buffer.concat(incomingG722Chunks));
          stats.receivedPcm = pcm;
          stats.receivedPcmRate = 16000;
          stats.rtpBytes += pcm.length;
        } catch (error) {
          stats.errors.push(`g722 decode: ${error.message || error}`);
        }
      }
      if (!stats.receivedPcm && incomingPcmChunks.length) {
        // Opus/PCMU 已在收包时逐包解码，这里合并成完整上行 PCM 与真实解码采样率。
        stats.receivedPcm = Buffer.concat(incomingPcmChunks);
        stats.receivedPcmRate = answerCodecDef.pcmRate;
      }
      try {
        incomingOpusDecoder?.delete();
      } catch {
        // 模拟的 Opus 解码器可能已经释放。
      }
      try {
        mediaSocket.close();
      } catch {
        // 模拟的媒体 socket 可能已经关闭。
      }
      try {
        instance.destroy();
      } catch {
        // 模拟服务器可能已经开始关闭。
      }
    },
  };
}
