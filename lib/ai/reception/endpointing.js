/**
 * AI 电话轮次的短句/半句保护。
 *
 * 只做保守的文本判断：明显的语气词（嗯/啊/呃…）或以连接词/请求开头结尾的残句，
 * 不直接交给 LLM/机主 Agent，而是给用户一个短暂的续说窗口，避免喘气停顿后把
 * “嗯”“然后”当成完整一轮。完整的短回答（好的/是/不是/可以/不用/再见…）不在
 * 名单内，保持正常轮次，不误伤用户的明确回复。
 *
 * 本文件只处理文本，不访问网络、配置或媒体层。
 */

// 单独出现时几乎不携带完整请求的填充词/语气词。
const FILLER_UTTERANCES = new Set([
  '嗯', '嗯嗯', '嗯嗯嗯', '啊', '啊啊', '呃', '呃呃', '额', '额额', '哦', '哦哦', '噢', '噢噢',
  '唔', '唔唔', '哎', '哎哎', '诶', '诶诶', '那个', '这个', '就是', '然后', '还有', '另外',
  '所以', '但是', '不过', '因为', '如果', '假如', '而且', '并且', '或者', '我说', '我跟你说',
  '是这样的', '帮我', '麻烦', '麻烦你', '我想', '我要', '请问',
]);

// 以这些词结尾通常意味着话还没说完，除非后面已经跟了完整内容。
const TRAILING_CONNECTORS = [
  '然后', '就是', '那个', '这个', '还有', '另外', '所以', '但是', '不过', '因为', '如果',
  '假如', '而且', '并且', '或者', '我想', '我要', '帮我', '麻烦', '麻烦你', '请问',
  '能不能', '可不可以', '我跟你说', '是这样的', '我想问一下', '我想问', '问一下',
  '我想知道', '帮我查一下', '帮我看看', '帮我看一下', '帮我找一下', '帮我查查',
];

// 去掉空白和常见标点后再做判断，避免“然后，”被误判成完整句。
function compactText(value) {
  return String(value ?? '').replace(/[\s，。！？、,.!?;；:："'“”‘’（）()…—\-]/g, '');
}

/**
 * 判断一段 ASR 转写是否明显不完整，值得给用户一个续说窗口。
 * @param {string} text ASR 转写文本。
 * @returns {boolean} true 表示应继续等待/引导用户说完。
 */
export function isLikelyIncompleteUtterance(text) {
  const compact = compactText(text);
  if (!compact) {
    return true;
  }
  if (FILLER_UTTERANCES.has(compact)) {
    return true;
  }
  return TRAILING_CONNECTORS.some((suffix) => compact.endsWith(suffix));
}

/**
 * 合并同一轮内两段续说的转写：中文直接拼接，英文/数字之间补一个空格。
 * @param {string} first 第一段转写。
 * @param {string} second 续说转写。
 * @returns {string} 合并后的转写。
 */
export function mergeTranscripts(first, second) {
  const left = String(first ?? '').trim();
  const right = String(second ?? '').trim();
  if (!left) return right;
  if (!right) return left;
  const needSpace = /[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right);
  return needSpace ? `${left} ${right}` : `${left}${right}`;
}
