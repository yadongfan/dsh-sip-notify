// 号码文本（逗号/空白/分号分隔）的纯解析与增删工具。
// 基础 SIP 联系人合并与 AI 策略共用同一口径，放在 core/config 下避免基础层依赖 AI 模块。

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
