// 出向通话的 SDES-SRTP 支持。
//
// SDP 报价声明 RTP/SAVP 与一条 crypto 属性；对方应答必须选择兼容的
// RTP/SAVP 并提供 inline 主密钥。双方使用 RFC 3711 的
// AES_CM_128_HMAC_SHA1_80：出向 RTP 用本地密钥加密，入向 RTP 用应答方
// 提供的密钥解密。

import { SrtpSession } from 'rtp-packet';

export const SRTP_SUITE = 'AES_CM_128_HMAC_SHA1_80';
const SRTP_MASTER_BYTES = 16 + 14;

// ── SDP crypto 属性解析 ─────────────────────────────────────────
// 只接受本项目支持的加密套件；inline 内容为 base64(16 字节主密钥 + 14 字节盐)。
export function parseCryptoLine(attributes) {
  if (!Array.isArray(attributes)) {
    return null;
  }
  for (const attribute of attributes) {
    const match = /^crypto:(\d+)\s+(\S+)\s+inline:([^|\s]+)(?:\|.*)?$/i.exec(String(attribute).trim());
    if (!match || match[2].toUpperCase() !== SRTP_SUITE) {
      continue;
    }
    const material = Buffer.from(match[3], 'base64');
    if (material.length !== SRTP_MASTER_BYTES) {
      continue;
    }
    return {
      tag: match[1],
      suite: match[2].toUpperCase(),
      masterKey: material.subarray(0, 16),
      masterSalt: material.subarray(16, 30),
    };
  }
  return null;
}

// 从对话的远端 SDP 中取出第一条音频媒体描述。
export function remoteAudioMedia(dialog) {
  return dialog?.remoteSdp?.m?.find((media) => media.media === 'audio');
}

// ── 启用 SRTP ───────────────────────────────────────────────────
// 校验应答后，在对话的 RTP 会话上安装出向加密与入向解密钩子。
// 打包进项目的 RTP 会话会在 socket.send() 之前立即调用 srtpProtector(packet)。
export function enableSrtp(dialog) {
  const local = dialog?.srtpLocal;
  if (!local || local.profile !== SRTP_SUITE) {
    throw new Error('呼叫没有生成 SDES-SRTP 本地密钥材料。');
  }
  const media = remoteAudioMedia(dialog);
  if (!media) {
    throw new Error('SIP 应答没有音频媒体描述。');
  }
  if (!['RTP/SAVP', 'RTP/SAVPF'].includes(String(media.proto).toUpperCase())) {
    throw new Error(`对方没有接受 RTP/SAVP（收到 ${media.proto || '空'}）。`);
  }
  const remote = parseCryptoLine(media.a);
  if (!remote) {
    throw new Error(`对方没有在应答中提供 ${SRTP_SUITE} 的 SDES 密钥。`);
  }
  if (!dialog.rtpSession) {
    throw new Error('通话没有 RTP 会话，无法启用 SRTP。');
  }
  const session = new SrtpSession({
    profile: SRTP_SUITE,
    masterKey: local.masterKey,
    masterSalt: local.masterSalt,
    replayProtection: false,
  });
  const inbound = new SrtpSession({
    profile: SRTP_SUITE,
    masterKey: remote.masterKey,
    masterSalt: remote.masterSalt,
    replayProtection: false,
  });
  dialog.rtpSession.srtpProtector = (packet) => {
    const protectedPacket = session.protectRtp(packet);
    if (!protectedPacket) {
      throw new Error('SRTP 加密没有返回数据包。');
    }
    return protectedPacket;
  };
  // 打包进项目的 RtpSession 对每个收到的数据报都会调用自身的 _onPacket。
  // 这里包装实例方法而不是改库代码：vendor 的 CJS 模块在热重载时仍命中缓存，
  // 包装实例可保证每次重载后钩子依然生效。
  const rtpSession = dialog.rtpSession;
  if (typeof rtpSession._onPacket === 'function') {
    const originalOnPacket = rtpSession._onPacket.bind(rtpSession);
    rtpSession._onPacket = (packet, rinfo) => {
      let plain;
      try {
        plain = inbound.unprotectRtp(packet);
      } catch {
        return;
      }
      if (!plain) {
        return;
      }
      originalOnPacket(plain, rinfo);
    };
  }
  return {
    suite: SRTP_SUITE,
    remoteTag: remote.tag,
  };
}
