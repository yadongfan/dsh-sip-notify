// 盲转（REFER）目标解析与白名单校验：AI 接待与软电话手动转接共用同一口径。
// 这里只做纯字符串校验，不接触 SIP、配置读取或媒体层。

/** 把模型/界面传入的分机号规范成 1–10 位纯数字；不合法返回空串。 */
export function normalizeTransferTarget(value) {
  const raw = typeof value === 'number' ? String(value) : String(value ?? '').trim();
  return /^\d{1,10}$/.test(raw) ? raw : '';
}

/** 把配置中的分机号白名单（逗号/空白分隔）拆成去重后的数字分机数组。 */
export function parseTransferTargets(value) {
  const tokens = String(value ?? '')
    .split(/[\s,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  const result = [];
  for (const token of tokens) {
    const normalized = normalizeTransferTarget(token);
    if (normalized && !result.includes(normalized)) result.push(normalized);
  }
  return result;
}

/** 目标分机是否允许转接：白名单为空时不限制数字分机，非空时必须命中白名单。 */
export function isTransferTargetAllowed(config, target) {
  const normalized = normalizeTransferTarget(target);
  if (!normalized) return false;
  const allowlist = parseTransferTargets(config?.aiTransferTargets);
  return allowlist.length === 0 || allowlist.includes(normalized);
}
