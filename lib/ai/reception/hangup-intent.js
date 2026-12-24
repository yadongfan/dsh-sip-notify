// 来电人道别/挂断意图的确定性识别：模型有时只回“好的，再见！”却忽略 end 标记，
// 机主任务模式更没有逐轮 JSON end 字段。显式结束语必须由 Host 直接收尾并挂断，
// 不能继续收音等对方自己挂机。
//
// 边界：只接收已经转写的来电文本，不访问 DSH、网络或磁盘；结果仅用于是否
// 播放道别语并结束本通，不改变任务结果、概要或授权边界。

// 明确请求“帮我挂了/请挂断电话”等指令，即使带“帮我”也属于结束通话而不是任务。
const DIRECTIVE_HANGUP = /^(?:(?:好的?|好嘞|行|嗯+|那|那就|可以|麻烦(?:你|您)?|请(?:你|您)?|你|您|帮我|帮忙))*?(?:把)?(?:电话|通话)?(?:挂断|挂掉|挂了|挂)(?:电话|通话)?(?:吧|啊|呀|哈|啦)?$/;

// 否定挂断、让对方等待或声明还有事时不能结束；否则会打断“先别挂，我还有事”。
const NEGATE_OR_WAIT = /(?:先?别|不要|先不要|不能|不许|不可以|不用)(?:急着?|马上|先|再)?(?:挂|挂断|挂电话|下线|说再见|说拜拜)|(?:等一下|等下|等会儿?|等一会|稍等|先等|等我|等等)|还没(?:说|讲|问)?完|还没结束|还有(?:事|问题|话|请求)|先不挂|不能挂/;

// 含查询/操作请求词时不能把“再见”当作道别（如“帮我查一下再见这个词”）。
const TASK_CUE = /(?:帮我|帮忙|麻烦(?:你|您)?(?:帮|查|看|打开|找|搜|来一?下)|查一下|查询|查查|查一查|搜一下|搜索|搜搜|看一下|看看|打开|找一下|找找|告诉我|说一下|讲一下|请问|怎么|为什么|哪里|哪个|什么|多少|几点|几个|能不能|可不可以|是不是|要不要|我想知道|给我|发给我|写|修改|删除|播放|计算|统计|整理|下载|翻译|歌曲|歌词|歌名|这首歌|那首歌|这本书|电影|单词|叫什么|用英语|念一下|读一下|发一下|发个|打给|发短信|拨给)/;

const CN_THANKS_ONLY = /^(?:(?:好的?|好嘞?|好|行|可以了?|嗯+|那|那就|ok|okay|alright|yes|yeah)?(?:太)?(?:谢谢|感谢|多谢|辛苦(?:你|您)?了?|麻烦(?:你|您)?了?)(?:你|您)?(?:啦|了|哈)?)$/;
const EN_THANKS_ONLY = /^(?:(?:oh|well|ok|okay|alright|allright|yes|yeah)?(?:thanks?|thankyou(?:verymuch|somuch|alot)?|manythanks|cheers|appreciateit))$/;
const GOODBYE_CN = /(?:再见|再会|拜拜|晚安|回头见|回头聊|改天聊|下次聊|下次再聊|挂了|挂了吧|挂了啊|挂了哈|挂啦|挂断吧|挂断电话|挂电话|结束通话|结束吧|就到这里吧?|先这样|就这样|那先这样|没事了|没什么事了|没什么事|没别的事了?|没有其他?事了?|没其他事了?|不用了|不需要了|没有了|不聊了|先下了|下线了|我走了|先走了|你忙吧|您忙吧|去忙吧|不打扰了|不麻烦你了|就这些|就这些了)/;
// 英文常把道别和“就这些/请挂断”连说；允许填充词与多个道别片段组合。
const EN_GOODBYE_PART = '(?:(?:bye)+|goodbye|goodnight|seeyou(?:later|soon)?|talktoyoulater|ttyl|hangup(?:now|please)?|pleasehangup|youcanhangup|thatsall|thatisall|thatsit|thatisit|nothingelse|nothingmore|alldone|imdone|weredone)';
const EN_FILLER = '(?:ok|okay|alright|allright|yes|yeah|well|so|and|then|please|now|thanks?|thankyou)*';
const GOODBYE_EN = new RegExp(`^${EN_FILLER}${EN_GOODBYE_PART}(?:${EN_FILLER}${EN_GOODBYE_PART})*${EN_FILLER}$`);

/**
 * 判断来电人的一句转写是否表达明确道别或挂断意图。
 * @param {string} text 来电人语音转写。
 * @returns {boolean} true 表示应播放道别语并主动挂断。
 */
export function isHangupIntent(text) {
  if (typeof text !== 'string') return false;
  const compact = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s，。！？、,.!?;；:：~～…"'“”‘’()（）\[\]【】-]/g, '');
  if (!compact || Array.from(compact).length > 40) return false;
  if (NEGATE_OR_WAIT.test(compact)) return false;
  if (DIRECTIVE_HANGUP.test(compact)) return true;
  if (TASK_CUE.test(compact)) return false;
  if (CN_THANKS_ONLY.test(compact) || EN_THANKS_ONLY.test(compact)) return true;
  return GOODBYE_CN.test(compact) || GOODBYE_EN.test(compact);
}
