// 本地测试用的精简回环 SIP 注册服务器 + UAS。
// 校验 Digest 凭据，完成 REGISTER 与 INVITE，接收 RTP 音频，并处理
// ACK/CANCEL/BYE；它不是通用 SIP 服务器，仅用于自动化测试。

import dgram from 'node:dgram';
import crypto from 'node:crypto';
import OpusScript from 'opusscript';
import { createRequire } from 'node:module';
import { SrtpSession } from 'rtp-packet';
import { parseCryptoLine, SRTP_SUITE } from '../lib/sip/srtp.js';
import { resamplePcm } from '../lib/media/audio.js';
import { getCodecById } from '../lib/media/codecs.js';
import { decodeG722, encodeG722 } from '../lib/media/ffmpeg.js';

const require = createRequire(import.meta.url);
const sip = require('../vendor/vexyl-sip/sip.js');
const digest = require('../vendor/vexyl-sip/digest.js');
const rtp = require('../vendor/vexyl-sip/rtp.js');
const sdp = require('../vendor/vexyl-sip/sdp.js');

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

function codecRtpmap(codec) {
  return `${codec.name}/${codec.clockRate}${codec.channels > 1 ? `/${codec.channels}` : ''}`;
}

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

async function prepareReply(codec, pcm8k) {
  if (!pcm8k?.length) {
    return null;
  }
  const pcm = resamplePcm(pcm8k, 8000, codec.pcmRate, 3600);
  const frameBytes = codec.frameSize * 2;
  const framesInPcm = Math.ceil(pcm.length / frameBytes);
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

export async function startMockSipServer(options = {}) {
  const username = options.username ?? 'notify';
  const password = options.password ?? 'test-password';
  const realm = options.realm ?? 'mock-realm';
  const nonce = 'mock-nonce-0123456789';
  const answerDelayMs = options.answerDelayMs ?? 20;
  const answer = options.answer !== false;
  const transport = options.transport ?? 'udp';
  const useSrtp = options.srtp === true;
  const answerCodecDef = getCodecById(options.answerCodec ?? 'pcmu');
  if (!answerCodecDef) {
    throw new Error(`unknown mock answer codec: ${options.answerCodec}`);
  }
  const sipPort = options.sipPort ?? await freeUdpPort();
  const rtpPort = options.rtpPort ?? await freeUdpPort();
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
    transport,
    srtp: useSrtp,
  };

  let srtpInbound = null;
  const mediaSocket = dgram.createSocket('udp4');
  const incomingPcmChunks = [];
  const incomingG722Chunks = [];
  const incomingOpusDecoder = answerCodecDef.id === 'opus'
    ? new OpusScript(24000, 1, OpusScript.Application.VOIP)
    : null;
  mediaSocket.on('message', (packet, rinfo) => {
    if (closed) {
      return;
    }
    let plain = packet;
    if (useSrtp) {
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
    if (!header || Number(header.payloadType) !== Number(answerCodecDef.payloadType)) {
      return;
    }
    if (replies) {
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
  await new Promise((resolve, reject) => {
    mediaSocket.once('error', reject);
    mediaSocket.bind(rtpPort, '127.0.0.1', resolve);
  });

  const transportSuffix = transport === 'udp' ? '' : `;transport=${transport}`;
  const serverContact = `sip:${username}@127.0.0.1:${sipPort}${transportSuffix}`;

  const pendingInvites = new Map();
  const responseTimers = new Set();
  let instance;
  let closed = false;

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
      return false;
    }
  }

  function inDialogResponse(request, status, reason, toTag) {
    const response = sip.makeResponse(request, status, reason);
    response.headers.to = {
      ...response.headers.to,
      params: { ...response.headers.to.params, ...(toTag ? { tag: toTag } : {}) },
    };
    return response;
  }

  function schedule(callback, ms) {
    const timer = setTimeout(() => {
      responseTimers.delete(timer);
      if (!closed) {
        callback();
      }
    }, ms);
    responseTimers.add(timer);
  }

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

  function sendReply(pending, replyToSend = pending.reply) {
    if (closed || !replyToSend?.frames?.length || !pending.clientRtpPort || !pending.clientRtpAddress) {
      return;
    }
    let protector = null;
    if (useSrtp) {
      const key = pending.srtpKeyBuffer;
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
      schedule(sendNext, 20);
    }
    sendNext();
  }

  function onRequest(request) {
    if (closed) {
      return;
    }
    const callId = request.headers?.['call-id'];
    if (request.method === 'REGISTER') {
      stats.registerRequests += 1;
      stats.lastRegisterHeaders = request.headers;
      if (!authenticate(request, 'authorization', false)) {
        instance.send(challenge(request, 401));
        return;
      }
      const response = sip.makeResponse(request, 200, 'OK');
      response.headers.expires = options.expires ?? 300;
      if (request.headers.contact) {
        response.headers.contact = request.headers.contact;
      }
      stats.registrations += 1;
      instance.send(response);
      return;
    }

    if (request.method === 'INVITE') {
      stats.invites += 1;
      stats.lastInviteHeaders = request.headers;
      if (!authenticate(request, 'proxy-authorization', true)) {
        stats.inviteChallenges += 1;
        instance.send(challenge(request, 407));
        return;
      }
      let offerSdp = null;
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
        srtpKeyBuffer = crypto.randomBytes(30);
        srtpKeyBase64 = srtpKeyBuffer.toString('base64');
      }
      const toTag = sip.generateTag();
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
      if (!answer) {
        return;
      }
      schedule(() => {
        const pending = pendingInvites.get(callId);
        if (!pending || pending.answered || pending.canceled) {
          return;
        }
        pending.answered = true;
        if (pending.inboundSrtp) {
          srtpInbound = pending.inboundSrtp;
        }
        const ok = inDialogResponse(request, 200, 'OK', toTag);
        ok.headers.contact = [{ uri: serverContact }];
        ok.headers['content-type'] = 'application/sdp';
        ok.content = sdpAnswer(rtpPort, pending.srtpKeyBase64, answerCodecDef);
        instance.send(ok);
        if (pending.reply?.frames?.length) {
          schedule(() => sendReply(pending), replyDelayMs);
        }
      }, answerDelayMs);
      return;
    }

    if (request.method === 'ACK') {
      stats.acks += 1;
      return;
    }

    if (request.method === 'CANCEL') {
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
      stats.byes += 1;
      pendingInvites.delete(callId);
      instance.send(sip.makeResponse(request, 200, 'OK'));
      return;
    }

    if (request.method === 'OPTIONS') {
      instance.send(sip.makeResponse(request, 200, 'OK'));
    }
  }

  const listenOptions = {
    address: '127.0.0.1',
    port: sipPort,
    udp: transport === 'udp',
    tcp: transport === 'tcp',
    logger: {
      error: (error) => {
        stats.errors.push(String(error?.stack || error));
        if (options.debug) {
          console.error('[mock-sip] error:', error);
        }
      },
      send: (message) => {
        if (options.debug) {
          console.error('[mock-sip] send:', message.method || message.status, message.reason || '');
        }
      },
      recv: (message) => {
        if (options.debug) {
          console.error('[mock-sip] recv:', message.method || message.status, message.reason || '');
        }
      },
    },
  };
  if (transport === 'tls') {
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
