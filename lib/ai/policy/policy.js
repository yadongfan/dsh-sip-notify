// AI 接听策略：纯函数，只回答“哪些来电应由 AI 接、立即还是延迟”，
// 不做 I/O、不读磁盘、不依赖 SipNotifier/DSH 服务，便于单测和复用。
//
// 判定口径（与 README 一致）：
// - 机主号码始终命中，且不受按号码的「AI 电话」关闭覆盖；
// - aiAnswerAllowlist 是「明确允许 AI 接听的号码」：任何范围下都优先命中，
//   联系人卡片的「AI 电话」开关开启时会同步把号码写进这里；
// - aiAnswerScope 是其余号码的默认范围：all 全部、contacts 联系人/收件人、
//   allowlist 仅白名单（此时未进白名单的号码一律不接）；
// - all/contacts 下允许按号码关闭（「AI 电话」关闭后写入本地屏蔽表），
//   白名单优先于屏蔽，避免设置页手改白名单被旧屏蔽记录压住；
// - AI 模式（aiModeEnabled）下命中范围立即接听，延迟开关只对实时通话模式生效；
// - 延迟秒数不超过 ringTimeoutMs - 1000，给振铃超时前留 1 秒余量。

/** 把逗号/空白/分号分隔的号码文本拆成去重后的列表（保持出现顺序）。 */
export function peerList(raw) {
  const tokens = String(raw || '')
    .split(/[\s,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  return [...new Set(tokens)];
}

/** 把号码加入号码文本；已存在时原样返回规范化文本。 */
export function addPeerText(raw, peer) {
  const list = peerList(raw);
  const value = String(peer || '').trim();
  if (value && !list.includes(value)) list.push(value);
  return list.join(',');
}

/** 把号码从号码文本移除。 */
export function removePeerText(raw, peer) {
  const value = String(peer || '').trim();
  return peerList(raw).filter((item) => item !== value).join(',');
}

export function isOwnerPeer(config, peer) {
  return peerList(config?.aiOwnerPeers).includes(String(peer || ''));
}

/**
 * 是否命中 AI 接听范围：机主号码始终命中；其余先看明确允许的白名单，再按 aiAnswerScope 判断（不判断模式/开关）。
 * @param {object} config 规范化后的插件配置。
 * @param {{ peer?: string }} call 来电快照。
 * @param {(peer: string) => unknown} [contactForPeer] 联系人档案查询（仅 contacts 范围使用）。
 * @param {(peer: string) => boolean} [phoneBlockedFor] 该号码是否被「AI 电话」开关单独关闭（仅 all/contacts 范围使用）。
 */
export function matchesAnswerScope(config, call, contactForPeer = () => null, phoneBlockedFor = null) {
  const peer = String(call?.peer || '');
  if (!peer) return false;
  if (isOwnerPeer(config, peer)) return true;
  const scope = config?.aiAnswerScope || 'all';
  // 白名单是号码级的明确允许：联系人页「AI 电话」开启时同步写入，设置页手改也立即生效。
  if (peerList(config.aiAnswerAllowlist).includes(peer)) return true;
  // 仅白名单范围下不再有默认命中，未进白名单的号码一律不接。
  if (scope === 'allowlist') return false;
  if (typeof phoneBlockedFor === 'function') {
    let blocked = false;
    try {
      blocked = phoneBlockedFor(peer) === true;
    } catch {
      blocked = false;
    }
    if (blocked) return false;
  }
  if (scope === 'contacts') {
    return Object.values(config.recipients || {}).includes(peer)
      || Boolean(contactForPeer(peer));
  }
  return true;
}

/** AI 模式下命中范围的来电由 Host 立即自动接听；延迟转接设置只用于实时通话模式。 */
export function shouldAutoAnswer(config, call, contactForPeer = () => null, phoneBlockedFor = null) {
  return config?.aiModeEnabled === true
    && config.inboundEnabled === true
    && matchesAnswerScope(config, call, contactForPeer, phoneBlockedFor);
}

/** 实时通话模式下开启「无人接听自动转 AI」时，命中范围的来电等待指定秒数后自动转由 AI 接听。 */
export function shouldDelayedAutoAnswer(config, call, contactForPeer = () => null, phoneBlockedFor = null) {
  return config?.aiModeEnabled !== true
    && config.inboundEnabled === true
    && config.aiDelayedAnswerEnabled === true
    && matchesAnswerScope(config, call, contactForPeer, phoneBlockedFor);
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
