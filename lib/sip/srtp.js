// 出向通话的 SDES-SRTP 支持：解析 SDP crypto 行、校验应答并在对话的 RTP
// 会话上安装加解密钩子。
//
// SDP 报价声明 RTP/SAVP 与一条 crypto 属性；对方应答必须选择兼容的协议并提供
// inline 主密钥。双方使用 RFC 3711 的 AES_CM_128_HMAC_SHA1_80：出向 RTP 用
// 本地生成的主密钥/盐加密认证，入向 RTP 用应答方提供的主密钥/盐解保护。
//
// 输入/输出与边界：
// - parseCryptoLine(attributes)：从 `a=crypto:` 属性数组找第一条套件兼容、密钥
//   长度正确的行；只接受 AES_CM_128_HMAC_SHA1_80 且 inline 内容 base64 解码后
//   恰为 16 字节主密钥 + 14 字节盐，否则返回 null（跳过并继续尝试下一行）。
// - remoteAudioMedia(dialog)：只返回远端 SDP 中第一条 audio 媒体描述，不修改输入。
// - enableSrtp(dialog)：校验本地密钥材料、远端音频媒体、RTP/SAVP(F) 与 crypto
//   行、RTP 会话后安装钩子；校验失败抛 Error，且所有校验发生在安装钩子之前。
//   返回 { suite, remoteTag }，不返回任何密钥材料。
//
// 安全与实现不变量：SDES 密钥经 SIP 信令交换，配置层强制 srtp 只能在
// transport: tls 下启用；本模块只支持出向通话、AES_CM_128_HMAC_SHA1_80，不支持
// DTLS-SRTP/AES-GCM。SrtpSession 以 replayProtection: false 构造，当前未开启
// SRTP 重放保护。入向解保护失败/返回空的数据包直接丢弃，不交给上层解码；
// 出向 protectRtp 返回空时抛错，避免发出空包或未受保护的数据。

import { SrtpSession } from 'rtp-packet';

export const SRTP_SUITE = 'AES_CM_128_HMAC_SHA1_80';
const SRTP_MASTER_BYTES = 16 + 14;

// ── SDP crypto 属性解析 ─────────────────────────────────────────
/**
 * 解析 SDP crypto 属性，返回本项目支持的第一条 SDES 密钥材料。
 * 行格式为 `crypto:<tag> <suite> inline:<base64>|...`；只接受
 * AES_CM_128_HMAC_SHA1_80，inline 解码后必须是 16 字节主密钥 + 14 字节盐。
 * 其他套件、格式不符或密钥长度不对的行会被跳过；不修改输入数组。
 *
 * @param {string[]|undefined} attributes 媒体级的 SDP 属性数组（如 `crypto:1 ...`）。
 * @returns {{tag: string, suite: string, masterKey: Buffer, masterSalt: Buffer}|null}
 *   第一条兼容材料；没有可用行时返回 null。
 */
export function parseCryptoLine(attributes) {
  if (!Array.isArray(attributes)) {
    return null;
  }
  for (const attribute of attributes) {
    // 忽略行首尾空白；可选的生命周期参数（`|...`）不影响套件与主密钥提取。
    const match = /^crypto:(\d+)\s+(\S+)\s+inline:([^|\s]+)(?:\|.*)?$/i.exec(String(attribute).trim());
    if (!match || match[2].toUpperCase() !== SRTP_SUITE) {
      continue;
    }
    const material = Buffer.from(match[3], 'base64');
    // base64 解码对部分非法字符较宽松，长度必须精确匹配才算有效密钥材料。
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

/**
 * 从对话的远端 SDP 中取出第一条音频媒体描述。
 *
 * @param {object} dialog SIP 对话对象，远端 SDP 位于 dialog.remoteSdp.m。
 * @returns {object|undefined} 第一条 `media === 'audio'` 的媒体描述；缺失时为 undefined。
 */
export function remoteAudioMedia(dialog) {
  // SDP 可能没有 m 行或含多条媒体；按媒体类型筛选，只取最早的 audio。
  return dialog?.remoteSdp?.m?.find((media) => media.media === 'audio');
}

// ── 启用 SRTP ───────────────────────────────────────────────────
// 校验应答后，在对话的 RTP 会话上安装出向加密与入向解密钩子。
// 打包进项目的 RTP 会话会在 socket.send() 之前立即调用 srtpProtector(packet)。
/**
 * 根据本地与远端 SDES 密钥材料，为已建立的对话安装 SRTP 保护钩子。
 * 先完成全部校验再安装钩子；失败抛错，不留下半套加解密状态。
 *
 * @param {object} dialog 含 srtpLocal、remoteSdp 与 rtpSession 的 SIP 对话。
 * @returns {{suite: string, remoteTag: string}} 协商得到的套件与远端 crypto 标签。
 * @throws {Error} 本地未生成密钥、应答缺音频媒体/不支持 RTP/SAVP(F)/缺兼容 crypto、
 *   或对话没有 RTP 会话时抛出。
 * @sideeffect 设置 dialog.rtpSession.srtpProtector，并包装实例的 _onPacket 做入向解保护。
 */
export function enableSrtp(dialog) {
  const local = dialog?.srtpLocal;
  if (!local || local.profile !== SRTP_SUITE) {
    // 本地密钥是出向加密的根；没有对应套件的密钥材料就无法构成合法 SDES 报价。
    throw new Error('呼叫没有生成 SDES-SRTP 本地密钥材料。');
  }
  const media = remoteAudioMedia(dialog);
  if (!media) {
    throw new Error('SIP 应答没有音频媒体描述。');
  }
  if (!['RTP/SAVP', 'RTP/SAVPF'].includes(String(media.proto).toUpperCase())) {
    // 对方必须明确应答安全 RTP 协议；普通 RTP/AVP 不能被当作已启用 SRTP。
    throw new Error(`对方没有接受 RTP/SAVP（收到 ${media.proto || '空'}）。`);
  }
  const remote = parseCryptoLine(media.a);
  if (!remote) {
    throw new Error(`对方没有在应答中提供 ${SRTP_SUITE} 的 SDES 密钥。`);
  }
  if (!dialog.rtpSession) {
    throw new Error('通话没有 RTP 会话，无法启用 SRTP。');
  }
  // 出向使用本地密钥材料；入向使用应答方提供的远端密钥材料，二者方向不可混用。
  // replayProtection: false 是当前实现的已知边界（未开启 SRTP 重放保护）。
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
  // 出向钩子：vendor 的 RTP 会话在 socket.send() 前调用它；protectRtp() 无返回值
  // 说明保护失败，此时必须抛错，不能继续发送未受保护或空的数据。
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
    // 入向钩子：先解保护，只有得到有效明文包才交给原 _onPacket 解码；
    // 认证失败、解保护抛错或返回空时静默丢弃，避免把伪造包送入上层。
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
  // 只暴露展示/核对用的套件与对端 tag，不把主密钥或盐带出本模块。
  return {
    suite: SRTP_SUITE,
    remoteTag: remote.tag,
  };
}
