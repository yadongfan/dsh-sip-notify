// AI 接听策略：纯函数，只回答“哪些来电应由 AI 接、立即还是延迟”，
// 不做 I/O、不读磁盘、不依赖 SipNotifier/DSH 服务，便于单测和复用。
//
// 判定口径（与 README 一致）：
// - 机主号码始终命中；
// - aiAnswerScope: all | allowlist | contacts（contacts 同时认配置收件人与联系人档案）；
// - AI 模式（aiModeEnabled）下命中范围立即接听，延迟开关只对实时通话模式生效；
// - 延迟秒数不超过 ringTimeoutMs - 1000，给振铃超时前留 1 秒余量。

function peerList(raw) {
  return String(raw || '')
    .split(/[\s,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function isOwnerPeer(config, peer) {
  return peerList(config?.aiOwnerPeers).includes(String(peer || ''));
}

/** 是否命中 AI 接听范围：机主号码始终命中；其余按 aiAnswerScope 判断（不判断模式/开关）。 */
export function matchesAnswerScope(config, call, contactForPeer = () => null) {
  const peer = String(call?.peer || '');
  if (!peer) return false;
  if (isOwnerPeer(config, peer)) return true;
  const scope = config?.aiAnswerScope || 'all';
  if (scope === 'contacts') {
    return Object.values(config.recipients || {}).includes(peer)
      || Boolean(contactForPeer(peer));
  }
  if (scope === 'allowlist') {
    return peerList(config.aiAnswerAllowlist).includes(peer);
  }
  return true;
}

/** AI 模式下命中范围的来电由 Host 立即自动接听；延迟转接设置只用于实时通话模式。 */
export function shouldAutoAnswer(config, call, contactForPeer = () => null) {
  return config?.aiModeEnabled === true
    && config.inboundEnabled === true
    && matchesAnswerScope(config, call, contactForPeer);
}

/** 实时通话模式下开启「无人接听自动转 AI」时，命中范围的来电等待指定秒数后自动转由 AI 接听。 */
export function shouldDelayedAutoAnswer(config, call, contactForPeer = () => null) {
  return config?.aiModeEnabled !== true
    && config.inboundEnabled === true
    && config.aiDelayedAnswerEnabled === true
    && matchesAnswerScope(config, call, contactForPeer);
}

/** 计算延迟转 AI 的等待毫秒数；关闭、非法或非正数返回 0。 */
export function autoAnswerDelayMs(config) {
  if (config?.aiDelayedAnswerEnabled !== true) return 0;
  const seconds = Number(config.aiDelayedAnswerSec);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  const delayMs = seconds * 1000;
  const ringTimeoutMs = Number(config.ringTimeoutMs);
  if (!Number.isFinite(ringTimeoutMs) || ringTimeoutMs <= 0) return delayMs;
  // 设定等待超过来电超时不会生效：留 1 秒余量，在超时前先转给 AI，避免直接变成未接。
  return Math.max(0, Math.min(delayMs, ringTimeoutMs - 1000));
}
