# 架构说明

## 总览

插件由 **Host 侧**（`index.js` + `lib/`，运行在 DSH Host 进程中）和 **Web Client 侧**（`client.js`，单文件 UMD 工厂，由 DSH 客户端模块加载器执行）组成。Host 负责工具、技能注册、审批监听、普通 `ask_user_question` 电话兜底监听、SIP 信令与媒体、联系人档案存储，以及软电话/SMS 路由；Client 渲染 Plugins 配置表单、左侧“SIP 通话”入口角标和软电话面板（拨号盘、联系人管理、来电接听、实时音频采集/播放、通话记录与短信会话），并在所有出现号码的位置合并联系人姓名/公司；通过根作用域 `shell.overlay` 显示全局来电弹窗/响铃、未接来电提示、新短信通知与 AI 自动接听提示（立即自动接听的来电不弹手动振铃框，接通后显示“来电已由 AI 接听”非阻塞通知），本身不持有 SIP 信令状态。

```text
Host（DSH）
├─ 组合包三行（cordis.patch.yml）：基础 SIP（根行）、AI 功能（./ai）、审批电话（./approval，默认停用）
├─ index.js（根行） 宿主契约（Config/name/inject/apply）与启动顺序
│   └─ lib/app/host/runtime.js createRuntime：基础 SIP 运行时
│       ├─ getConfig()  → lib/core/config/config.js normalizeConfig（每次操作重新读取）
│       ├─ SipNotifier ── lib/telephony/sip/client.js + transactions.js + lib/telephony/media/* ── vendor/vexyl-sip/*
│       ├─ SipPhoneService ── lib/telephony/phone/service.js + media-bridge.js（基础 SIP，不 import AI）
│       └─ CallLogger ── lib/core/logging/call-log.js
├─ lib/app/host/bundle-registry.js  三行共享的进程内注册表（基础运行时与 DialogueService）
├─ lib/app/host/ai-component.js（./ai 行）
│   └─ 基础运行时存活时挂接：AiPhoneAdapter（lib/ai/reception/phone-ai.js）+ DialogueService（lib/conversation/dialogue/*）
│       + 四个模型工具（lib/conversation/tools/*、dialogue/tools.js）+ 四个技能（skills/runtime-skills.js）
│       + user-questions/request 前置监听器（dialogue/question-bridge.js）
├─ lib/app/host/approval-component.js（./approval 行）
│   └─ 基础运行时与 DialogueService 都存活时挂接：approval/request 前置监听器（approval/phone-bridge.js）
└─ lib/app/http/routes.js  把 Fetch / WebSocket 路由注册到宿主（传输适配，基础行注册）

Web Client
└─ client.js（生成产物，单文件 UMD；scripts/build-client.mjs 按 src/client/manifest.json 拼接 src/client/<功能>/*.js）
    ├─ locale 命名空间 sipNotifyConfig（zh / en）
    ├─ slot plugins.row.config + settings.section → SipNotifyConfigHost / SipNotifyConfigForm
    │   → configForms.get('sip-notify').mutate(operations, revision)
    ├─ slot sidebar.panellist + sidebar.panellist.trailing → SipCallPanelIcon + SipSidebarBadge（按实时通话/AI 模式切换图标与标题后的弱化模式状态；未接来电/未读短信/AI 待处理时状态点变红，不叠加额外红点）
    ├─ slot main → CallLogPanel（拨号/联系人/记录/AI 会话/短信/内嵌设置视图；首屏分页 /state、每秒轻量 /state?section=shell、按需分页 section 请求、POST /action、HTTP 音频长轮询）
    └─ slot shell.overlay → IncomingCallOverlay（全局来电弹窗与响铃、未接来电提示、新短信通知）
```

没有数据库或呼叫队列；只在 Host 内存保留 paged 视图所需的合并联系人缓存/版本标识与运行期短信，不跨重启恢复。除 DSH 自己保存的 profile 配置外，可能写入的只有默认开启的呼叫日志（默认 `$DSH_HOME/logs/sip-notify-calls.jsonl`，可用 `callLogEnabled: false` 关闭或由 `callLogFile` 覆盖）、用户主动保存的联系人档案（固定默认 `$DSH_HOME/logs/sip-notify-contacts.json`）、AI 会话文件，以及配置的 AI 对话工作区目录下的 DSH 会话与工作区记录；密码文件、TLS 证书与 CA 只按路径读取。

## 模块职责

### 目录分层规则

`lib/` 固定为三层 `lib/<分类>/<子类>/<文件>.js`，由 `scripts/check-architecture.mjs` 在 `npm run check` 中校验：

- `lib/app/{host,http}/`：组合根与宿主 Web 适配，是唯一可以同时认识所有具体实现的分类。
- `lib/core/{config,errors,logging}/`：错误与日志是零业务依赖底座；配置模块只额外读取 `ai/reception/defaults.js`、`conversation/dialogue/templates.js`、`speech/providers/xiaomi-tts.js` 中的默认值与常量。
- `lib/telephony/{sip,media,phone}/`：**基础 SIP 组件**。`media` 只依赖自身；`sip` 可依赖 `media` 与 `core`；`phone` 只可依赖 `media`、`core` 与自身，不能 import `speech/`、`conversation/`、`ai/`（AI 能力通过 `phone.setAi(adapter)` 注入），也不能反向导入 `sip`。
- `lib/speech/providers/`：语音适配，只依赖 `core/errors` 与 `telephony/media`。
- `lib/conversation/{dialogue,approval,tools,skills}/`：对话、审批、工具与技能层，不反向依赖 `ai`、`telephony` 或 `app`。
- `lib/ai/{reception,memory,policy}/`：**AI 功能组件**。接待编排、客户记忆、接听策略与电话适配器；可依赖 `conversation/dialogue`、`speech/providers`、`telephony/media`、`telephony/phone`（转接目标校验/电话原语）与 `core`，不依赖 `app`。

Web Client 源码位于 `src/client/<功能>/<文件>.js`，不保留数字/排序前缀；拼接顺序由 `src/client/manifest.json` 显式声明，未登记或带数字前缀的片段会被构建/架构检查拒绝。

### 组件与启停（DSH 组合包行）

插件包在 DSH 中注册三个可独立启停的组件行，依赖方向固定为 **审批电话 → AI 功能 → 基础 SIP**：

| 组件行 | 模块说明符 | 默认 | 运行期行为 |
|---|---|---|---|
| 基础 SIP | `@local/dsh-sip-notify` | 启用 | 根行；创建 `SipNotifier`/`SipPhoneService`/`CallLogger`、注册 Web 路由与客户端面板（`client.js` 只挂在说明符恰为包名的根行上），并注册基础运行时 |
| AI 功能 | `@local/dsh-sip-notify/ai` | 启用 | 订阅基础运行时；基础行存活时创建并挂接 `AiPhoneAdapter` 与 `DialogueService`，注册四个模型工具、四个技能与 `user-questions/request` 前置监听器；行停用或基础行停用时按相反顺序摘除全部注册并 `dispose` 适配器 |
| 审批电话 | `@local/dsh-sip-notify/approval` | 停用 | 订阅基础运行时与对话服务；两者都存活时注册 `approval/request` 前置监听器并把状态快照的 `components.approval` 置真；任一依赖缺失或行停用时摘除监听器；`approvalRingOnly` 等行为参数仍在插件配置中 |

行开关由 DSH 插件管理写入 profile 的 `cordis.patch.yml`（`disabled`），HMR 重组时停用行被卸载、启用行重新 `apply`；三行通过 `lib/app/host/bundle-registry.js` 的进程内注册表协作，`subscribeComponents()` 在基础运行时或对话服务变化时通知各子行重新同步。配置页不提供额外的组件开关；`lib/core/config/components.js` 已移除。状态快照的 `components: { sip, ai, approval }` 由 `SipPhoneService` 根据 `_ai` 适配器是否挂接与 `_approvalAttached` 标记生成，供客户端隐藏 AI 入口。

| 路径 | 职责 |
|---|---|
| `index.js` | 基础 SIP 根行入口：只保留 `Config`/`name`/`inject`/`apply` 宿主契约与启动、卸载顺序；依赖创建委托 `lib/app/host/runtime.js`，Web 注册委托 `lib/app/http/routes.js`，并通过 `registerBaseRuntime()` 注册到进程内注册表 |
| `lib/app/host/runtime.js` | 基础 SIP 运行时：`createRuntime()` 创建 `CallLogger`、`SipNotifier`、`SipPhoneService` 与 `getConfig()`；提供 `attachAi()`/`detachAi()`/`setApprovalAttached()` 给子行挂接，不直接 import AI/对话模块 |
| `lib/app/http/routes.js` | Web 传输注册适配：把 `/api/sip-notify/*` Fetch 路由（含音频上行/长轮询）与可选 `/api/sip-notify/media` WebSocket 升级路由挂到宿主能力上，不实现业务逻辑 |
| `src/client/` | Web Client 源码，按功能目录分层：`app/`（boot/register）、`i18n/locale.js`、`config/`（defaults/draft/controls/form/host）、`ui/styles.js`、`phone/`（format/sms-store/sidebar/audio/contacts/contact-manager/panel）、`overlay/`（styles/incoming）；片段共享 UMD 工厂作用域，详见 `src/client/README.md` |
| `scripts/build-client.mjs` | 零依赖客户端构建：按 `src/client/manifest.json` 声明的顺序拼接各功能片段为 `client.js`，缺文件/重复/未登记片段直接报错；`--check` 检查产物与源码一致，`npm run build:client` 重新生成 |
| `client.js` | Web Client 生成产物：必须保持单文件 UMD 工厂（DSH 客户端加载器直接执行）；不要直接修改，改 `src/client/` 后重新构建。渲染配置表单、侧栏入口/角标、软电话面板（拨号/联系人/实时音频/通话记录/AI 会话/短信/内嵌设置）、全局来电层与未接/短信提示，包含 `localStorage` 短信已读状态 |
| `lib/core/config/config-schema.js` | `Config`（`@deepseek-ai/schemastery`）声明字段默认值、数值范围、字符串/字典/布尔类型，末尾 `.volatile()` |
| `lib/core/config/config.js` | `normalizeConfig()` 运行期规范化与校验；`resolveTarget()` 别名白名单；`normalizeMessage()` 普通通知文本校验；`ConfigError` |
| `lib/app/host/bundle-registry.js` | 组合包三行共享的进程内注册表：`registerBaseRuntime()`/`getBaseRuntime()`、`registerDialogueService()`/`getDialogueService()`、`subscribeComponents()`；基础行或 AI 行变化时通知审批行与 AI 行同步 |
| `lib/app/host/ai-component.js` | AI 功能行入口（`@local/dsh-sip-notify/ai`）：基础运行时存活时创建 `AiPhoneAdapter`/`DialogueService`，注册四个模型工具、四个技能与 `user-questions/request` 监听器，并调度 AI 工作区回填；行停用时逆序摘除 |
| `lib/app/host/approval-component.js` | 审批电话行入口（`@local/dsh-sip-notify/approval`）：基础运行时与对话服务都存活时注册 `approval/request` 监听器并标记 `components.approval`；依赖缺失或行停用时摘除 |
| `lib/core/errors/error-text.js` | 统一的 `errorText()`，把抛出值转成展示用字符串 |
| `lib/core/logging/call-log.js` | `CallLogger`：按配置 `callLogEnabled`/`callLogFile` 追加 `event: call` 呼叫元数据与 `event: sms` 短信记录为 JSONL（默认开启）；串行写入、写入失败只记诊断日志、卸载时等待队列清空；`readRecent()` / `readMessages()` 保留尾部 512 KiB 最近读取，`readPage({limit, offset, event})` 以 64 KiB 块从尾部反向扫描（默认最多 8 MiB）供“加载更多”，`revision()` 提供文件大小/修改时间供轮询判断列表是否变化，`createCallLogHandler()` 提供只读 Fetch 路由 |
| `lib/telephony/phone/contact-store.js` | `ContactStore`：按号码保存姓名、公司/单位与备注到 `$DSH_HOME/logs/sip-notify-contacts.json`（默认最多 5000 条）；`normalizeContactInput` 做字段/长度/SIP 用户字符校验；按实例串行写入、临时文件原子替换、写盘失败回滚内存；损坏/不存在文件回退为空并记诊断日志；支持搜索、增改（编辑按 `id`、新增拒绝重复号码）、删除与列表/快照复制；`inspect()` 只读访问内存数据、`revision` 在载入/写删后递增，避免分页视图反复整份克隆 |
| `lib/telephony/phone/service.js` | `SipPhoneService`（基础 SIP）：把配置 `recipients` 与 `ContactStore` 合并为 `contacts`（同号码优先保留配置别名并叠加自定义姓名/公司/备注），按联系人版本与 recipients 签名缓存合并结果/索引；`state(options)` 支持总览首屏分页、`section=shell` 轻量轮询、联系人搜索/分页、通话记录分页，并给出 `contactHints`、`revision` 与分域修订号；保留实时通话、短信、运行期未接来电与真实注册快照；处理拨号/接听/拒接/挂断/转接（`transfer`，目标支持已登记别名或 1–10 位数字分机并受 `aiTransferTargets` 白名单约束）/短信/联系人/`ack-missed`；AI 字段、AI 动作与联系人 AI 开关通过 `setAi(adapter)` 注入的适配器补齐，基础层不 import AI 模块；HTTP 响应委托 `http.js` |
| `lib/ai/reception/phone-ai.js` | `AiPhoneAdapter`（AI 功能）：持有 `AiSessionStore`、`AiReceptionService` 与 `AiAutoAnswerCoordinator`，监听 notifier 的 `incoming-call`/`live-call`/`sms` 事件；负责 AI 模式切换、AI 外呼/接听、AI 短信开关、机主/AI 电话/短信开关、联系人 AI 开关装饰、AI 状态贡献、AI 动作分发与联系人改号/删除时的 AI 配置迁移；组件关闭时所有入口直接拒绝或返回空值。`attachAiPhone()`/`attachAiPhoneToPhone()` 供 AI 功能行与测试挂接；行停用或基础行停用时由 `ai-component.js` 摘除并 `dispose` |
| `lib/ai/reception/auto-answer.js` | `AiAutoAnswerCoordinator`（AI 功能）：只管理来电自动接听的判定时点、延迟定时器、重复接听保护与清理；通过注入的 `answer()` 回到 AI 适配器，共用基础 SIP 的并发闸门 |
| `lib/telephony/phone/http.js` | 软电话 HTTP 适配：`/state`（`parsePhoneStateQuery` 校验 section、解析并收敛分页/搜索参数，未知 section 返回 400）、`/action`、音频上行/长轮询的请求解析、统一 JSON 响应与 handler 工厂 |
| `lib/telephony/phone/media-bridge.js` | `CallMediaBridge`：浏览器 8 kHz PCM16 与 `SipNotifier.sendCallAudio()`/`call-audio` 事件互转；HTTP 上行与长轮询下行供面板使用，并保留基于 `ws` 的 `/api/sip-notify/media` 可选 WebSocket 通道（单帧上限 256 KiB）；收到 `live-call` ended 时立即丢弃该通话的内存队列并唤醒挂起轮询，挂断后不保留 callId 条目；`close()` 对所有挂起长轮询走 `finish(null)` 清除超时定时器并立即终止页面连接；音频不落盘 |
| `lib/conversation/skills/runtime-skills.js` | 四个内置技能的 `name`、`description`、`whenToUse`、`invocation` 与提示词正文 |
| `lib/conversation/tools/notify.js` | `sip_notify` 工具定义与执行：校验、TTS、SIP 播放、可选回复识别、结果渲染 |
| `lib/conversation/tools/transfer.js` | `sip_transfer` 工具定义与执行：`aiTransferEnabled`/活跃通话/参数校验，委托 `SipPhoneService.transfer()` 发起 REFER，等待 NOTIFY 终态与结果渲染 |
| `lib/conversation/dialogue/templates.js` | 默认选项、默认配置（`DIALOGUE_DEFAULTS`）、模板变量校验/渲染、口播稿构造与长度上限、三类电话的概述预算计划、审批原因裁剪与文案回退 |
| `lib/conversation/dialogue/inputs.js` | `question` / `result` 归一化；`options` 归一化、ID 生成与重复/保留值校验 |
| `lib/conversation/dialogue/classifier.js` | DSH `llm` 服务与模型路由解析、provider 预检、分类输入构造、流式响应读取、严格 JSON 解析与置信度阈值 |
| `lib/conversation/dialogue/speech-summary.js` | 口播概述底座：复用 DSH `llm` 服务与判定模型路由，把手动传入的提示与文本压缩/翻译成预算内的简短中文；8 秒超时、支持取消、严格清理输出 |
| `lib/conversation/dialogue/approval-summary.js` | 审批原因的口播概述：构造审批专用提示并委托 `speech-summary.js`，失败时由调用方回退原文裁剪 |
| `lib/conversation/dialogue/content-summary.js` | 确认问题与任务完成结果的概述提示词与调用入口，委托 `speech-summary.js`；失败时由调用方沿用原文并按原规则校验 |
| `lib/conversation/dialogue/service.js` | `DialogueService`：`askDecision`、`askDecisions`（多题同一通电话逐题确认）、`askApproval`、`notifyCompletion` 与多轮流程 `_runChoices`（单题兼容包装 `_runChoice`）；`decisionRingOnly`/`completionRingOnly`/`approvalRingOnly` 时改走仅响铃路径，不概述、不合成、不收音、不判定，电话确认与完成通知返回 `rung`（不产生选择结果），审批始终 fail-closed 为 `unavailable` |
| `lib/conversation/dialogue/tools.js` | `sip_ask_decision` 与 `sip_notify_completion` 的 schema、开关前置检查、渲染与委托 |
| `lib/conversation/dialogue/question-bridge.js` | `createQuestionPhoneHandler()`：普通 `ask_user_question` 的电话兜底；接管一题或多题请求，但每道题都必须是单选 2–6 个合法选项且无 `intent`；先 `next()` 显示桌面提问卡，宽限期 `decisionPhoneDelayMs` 后无人回答再调用 `askDecision()`（单题）或 `askDecisions()`（多题，同一通电话逐题询问），桌面/电话竞速、忙线让位、任一题失败不伪造答案或返回部分答案、裁决后撤回桌面提问卡 |
| `lib/conversation/approval/phone-bridge.js` | `createApprovalPhoneHandler()`：与桌面/其它应答者竞速、宽限期、中止、忙线处理、裁决后撤回桌面待审批提示（替换为派生 signal，不中止工具执行 signal）与 fail-closed 归一化 |
| `lib/speech/providers/dsh-speech.js` | 语音适配入口：`ttsProvider: xiaomi` 时委托 `xiaomi-tts.js`，否则适配 `ctx.get('textToSpeech')`；校验输出格式与采样率、收集 PCM、超时/取消；同时适配 `ctx.get('speechToText')` 调用识别 |
| `lib/speech/providers/xiaomi-tts.js` | 小米 MiMo-V2.5-TTS 适配：读取 API Key/模型/音色/风格指令与复刻样本（绝对路径），向 `api.xiaomimimo.com` 发 `chat/completions` 请求，把返回 WAV 解码为单声道 PCM16LE；超时/取消、错误摘要与音频边界校验 |
| `lib/speech/providers/speech-cache.js` | `SpeechAudioCache`：按 key 在 Host 内存缓存已转为电话 PCM 的固定问候语/等待提示语，LRU 上限与 in-flight Promise 合并；不落盘、不记日志 |
| `lib/telephony/sip/client.js` | `SipNotifier`（EventEmitter）：启动预热 `start()`（装配后立即建栈并注册、失败指数退避）、栈生命周期、注册与续期编排、出站断流作废注册并后台重注册、真实注册状态查询、INVITE 建立（403 时重注册后重试一次）、编解码/SRTP 协商、多轮播放收音、`ring()` 仅响铃（接通后静默挂断、不发送 RTP，振铃超时按已送达返回）、CANCEL 与 BYE、入站挂断直连超时后经服务器重发与挂断诊断、实时外呼挂断/超时后的待决对话本地兜底清理（迟到 200 OK 补 BYE）、忙标志；入站 INVITE/MESSAGE、实时通话（`startLiveCall`/`answerIncoming`/`hangupLiveCall`/`sendCallAudio`/`transferLiveCall`/`waitTransferOutcome`）、NOTIFY `sipfrag` 转接状态跟踪、`missed-call` 事件，向 `CallLogger` 提交呼叫/短信记录（含 `transferTarget`/`transferStatus`/`transferMessage`） |
| `lib/telephony/sip/transactions.js` | 独立 SIP 事务：`registerTransaction()` 与 `messageTransaction()` 负责请求构造、Digest 401/407 重试、总超时与响应解析；不读写 `SipNotifier` 内部状态 |
| `lib/telephony/sip/constants.js` | SIP 层共享常量（User-Agent） |
| `lib/telephony/sip/utils.js` | 无状态辅助：超时、Expires 解析、SIP 失败中文描述、本机地址探测、TLS 客户端选项、手动 CANCEL |
| `lib/telephony/sip/srtp.js` | SDES-SRTP 的 crypto 行解析、应答校验、本地/远端密钥材料与 RTP 保护/解保护钩子 |
| `lib/telephony/media/audio.js` | Kaiser 窗 FIR 重采样、电话音频响度/峰值整形、PCM 时长、WAV 封装与 16 kHz 转换 |
| `lib/telephony/media/codecs.js` | Opus/G.722/PCMU 定义、按应答选择、编码器运行时（含 `opusscript` 与 ffmpeg G.722）、Opus 全局 codec 注册与清理 |
| `lib/telephony/media/ffmpeg.js` | 探测系统 ffmpeg 的 G.722 编码器，调用 `g722` 编解码（stdin/stdout，无临时文件） |
| `lib/telephony/media/rtp-pacer.js` | 按 `performance.now()` 绝对时间每 20 ms 发送一帧，尾部自旋补精度，设置 talkspurt 首包 marker |
| `lib/telephony/media/hold-audio.js` | 本地合成可循环的 4 秒 8 kHz 单声道 PCM16LE 轻量等待音，按 1 秒切片供机主任务执行期间播放；不依赖 TTS、网络或磁盘 |
| `lib/telephony/media/reply-capture.js` | 收音：过滤 payload type、自适应噪声底 RMS VAD、hangover、两级静音（软静音探测/硬静音收尾）、短句续说等待、pre-roll 前摇、G.722 收尾整段解码、超时/挂断/取消 |
| `vendor/vexyl-sip/` | `@vexyl.ai/sip` 1.0.4 的本地修改副本（MIT），见该目录 `README.md` |
| `test/mock-sip-server.js` | 本地模拟 SIP 服务器：REGISTER/INVITE/Digest、TLS/SRTP、多编码应答、收包与回复注入 |

## Host 装配与配置

`index.js` 的 `apply(ctx, rawConfig)` 只负责基础 SIP 根行：调用 `createRuntime()` 创建基础运行时，注册 Web 表面与卸载清理，把运行时登记到 `bundle-registry.js`，最后后台预热 SIP 栈。`createRuntime()` 中的 `getConfig()` 每次调用 `normalizeConfig(rawConfig)`；`normalizeConfig()` 识别 DSH 根级 volatile 引用（有 `.get()` 时取实时值），因此配置页保存后无需重载插件即可生效。`rawConfig` 无效时抛出的错误会统一加上“SIP 通知配置无效：”前缀。

- `CallLogger` 与 `SipNotifier` 共用 `getConfig` 和日志函数；`SipNotifier` 通过 `setCredentialsProvider()` 接入 `ctx.get('credentials')`；装配末尾调用 `notifier.start()` 异步预热 SIP 栈并注册（不阻塞 `apply()`）；`ctx.effect()` 在卸载时先 `phone.dispose()`（关闭音频桥并挂断实时通话），再 `notifier.dispose()` 清理栈、注册/启动重试定时器，最后 `callLogger.dispose()` 等待已入队的日志写完。
- 有 `connection.fetch` 服务时，基础行在 `ctx.effect()` 中注册精确 Fetch 路由：只读 `GET /api/sip-notify/calls`（`createCallLogHandler`）、`GET /api/sip-notify/state`、`POST /api/sip-notify/action`、`POST /api/sip-notify/audio/send` 与 `GET /api/sip-notify/audio/recv`（长轮询）；Connection 负责认证并只放行 owner Peer。有 `webServer.registerUpgrade` 时额外注册精确升级路由 `/api/sip-notify/media` 交给 `CallMediaBridge`。没有 Web 载体的装配跳过注册，不影响呼叫。
- `lib/app/host/ai-component.js` 的 `apply(ctx)` 订阅基础运行时：基础运行时出现后创建 `AiPhoneAdapter` 与 `DialogueService`，挂接 `phone.setAi(adapter)` 并注册 `registerDialogueService(dialogue)`，再注册四个工具（`sip_notify`、`sip_ask_decision`、`sip_notify_completion`、`sip_transfer`）、四个内置技能（经 `ctx.get('skills') ?? ctx.skills`）与 `user-questions/request` 前置监听器（`{ prepend: true }`）。`DialogueService` 只依赖 `ctx`、`getConfig`、`notifier` 和日志函数，不直接操作 SIP 协议。
- `lib/app/host/approval-component.js` 的 `apply(ctx)` 订阅基础运行时与对话服务：两者都存活时创建 `createApprovalPhoneHandler()` 并注册 `approval/request` 前置监听器（`{ prepend: true }`），同时 `base.setApprovalAttached(true)`；任一依赖缺失或本行停用时摘除监听器并置回 false。审批桥不再读取配置里的组件开关。
- 基础行被停用/重载时，注册表通知 AI 行与审批行先摘除各自注册，再释放基础运行时；因此三行可以任意顺序启停，不依赖启动顺序。

### 配置数据流

```text
Config schema 默认值 ──► normalizeConfig ──► 内部配置对象（数字已校验、模板已校验）
       ▲                  ▲
       │                  └─ 可视化表单保存（DSH 写入 profile）或 profile YAML
        └─ src/client/config/defaults.js 的 DIALOGUE_DEFAULTS 副本（测试保证与 Host 一致）

SipNotifier：每次拨号前读取密码（config.password → passwordFile → credentials → env）
```

Host 的 `DIALOGUE_DEFAULTS` 是对话默认值的来源；`src/client/` 的片段无法在浏览器模块里直接 import Host 模块，所以保留一份相同默认值，并由 `test/client.test.js` 的默认值一致性测试防止漂移。数值范围在 `lib/core/config/config.js`、`lib/core/config/config-schema.js` 和 `src/client/config/defaults.js` 的 `NUMERIC_LIMITS` 中保持一致。

### 呼叫日志

`SipNotifier._runCall()` 在 `finally` 中生成一条元数据记录交给 `CallLogger.record()`：`event: "call"`、`kind`（`notify`/`decision`/`completion`/`approval`/`dial`/`inbound`，未知为 `unknown`）、`outcome`、`ok`、收件人别名、起止时间与耗时；成功时附带 `callId`、`answeredAt`、编码、音频时长、RTP 包数、轮数与回复统计，失败时附带截断后的错误文本。`_runCall()` 失败时若对端给出明确 SIP 最终响应（如 603 拒接、486 忙线、480 无法接通），`outcome` 按状态码归为 `rejected`/`busy`/`unavailable`/`terminated`，振铃超时为 `no-answer`，其余或无状态码的本地/网络/协商错误为 `failed`。实时通话在 `_finishLiveCall()` 写同类记录，**无论是否接通**：已接通为 `completed`/`failed`，未接通来电按原因区分 `declined`（本地拒接）、`missed`（振铃超时、主叫取消或对端挂断）与 `failed`（接听/振铃失败），未接通外呼区分 `cancelled`（本地取消）、`no-answer`（无人应答）、`rejected`/`busy`/`unavailable`/`terminated`（对端以明确 SIP 最终响应拒绝）与 `failed`；对端拒接时 `_finishLiveCall()` 先写入已归一的结束原因（如 `rejected-603`）再中止待决呼叫，`startLiveCall()` 据此直接抛出面向用户的原因（如“对方拒接（603 Decline）。”），不再覆盖成 `failed` 或误报“呼叫已取消”；实时通话还写入 `endedReason` 以及 `byeStatus`、`byeVia`、`byeError`、`byeTarget`、`byeRouteCount` 等挂断诊断字段；未接通的 `missed` 还会发出 `missed-call` 事件供手机服务做页面提示（不依赖日志开关）。SMS 收发写 `event: "sms"`（`direction`、`peer`、`text`、`timestamp`、`status`）。记录不包含原始音频、完整号码、密码或 TLS 配置；AI 通话额外附带 `ai: true`、`broadcastText`（问候语/播报原文）与对方回复的 `transcript`，普通通知、确认与审批电话不写入正文或转写。

`normalizeConfig()` 在 `callLogEnabled` 未显式设为 `false` 时默认开启日志：`callLogFile` 留空回退到 `defaultCallLogFile()`（`$DSH_HOME/logs/sip-notify-calls.jsonl`，未设置 `DSH_HOME` 时用 `~/.dsh/logs/sip-notify-calls.jsonl`），显式关闭时解析为空串。`CallLogger` 每次写入前重新读取这两个字段，按实例串行追加 JSON Lines；写入失败只写诊断日志，不影响呼叫结果。目标父目录不存在时会递归创建，新文件在支持权限位的平台以 `0600` 创建。日志不做自动轮转，长期运行请由部署方管理文件大小。

客户端左侧 `SIP 通话` 入口通过 `sidebar.panellist` 注册，并在同一 id 的 `sidebar.panellist.trailing` 注册 `SipSidebarBadge`（展开态在标题文字后紧跟弱化的小号模式状态——与模式同色的小圆点 + 弱化文字，不含底色药丸；组件通过宿主暴露的稳定 `data-slot` 锚点注入作用域样式，把宿主的行尾容器收回标题后的文档流并在悬停时保持可见；收起态不命中该样式，由 DSH 把同一枚状态点叠在图标右上角，模式由 `SipCallPanelIcon` 的图标形状表达）；`main` 的 `sip-notify` 面板由 `CallLogPanel` 渲染。面板每秒请求相对路径 `api/sip-notify/state` 获取实时通话、来电、合并联系人 `contacts`、短信、真实注册快照（`registration`：是否已配置、是否需要注册、当前是否有效注册、栈是否 active）、最近 100 条呼叫记录、运行期未确认的未接来电 `missed` 与当前接听模式 `aiModeEnabled`；标题区合并药丸据此显示「模式 · 状态」（文字表明模式，颜色区分就绪/注册中/未连接/未配置），拨号页分段按钮据此显示当前模式（不依赖本地乐观状态）。动作通过 `POST api/sip-notify/action` 提交（含 `contact-save`/`contact-delete`、`ack-missed` 逐条/全部确认未接提示与 `set-ai-mode` 切换模式）；实时音频使用同源 `POST api/sip-notify/audio/send` 上行与 `GET api/sip-notify/audio/recv` 长轮询下行（WebSocket 路由保留为可选通道）。Host 的 `CallLogger.readRecent()`/`readMessages()` 先 flush 队列，再从日志尾部读取最多 512 KiB，跳过不完整或损坏的行，返回最新在前、最多 `limit`（路由上限 500）条记录。路径来自 Host 配置，客户端不能指定文件。根作用域 `shell.overlay`（`IncomingCallOverlay`）也每秒读取同一快照：首次成功快照只建立短信去重基线，之后新出现的 `direction: "in"` 短信在顶部居中弹出通知（显示联系人姓名/公司/对端号码与正文摘要，12 秒自动消失/可关闭）；顶部通知栈统一居中（避开右上角宿主窗口关闭控件），来电振铃弹窗显示时通知栈并入遮罩列排在弹窗下方，避免遮挡接听界面。点击通知经 `openSmsThread` 把对端写入模块级 `smsPanelBridge`，再调用 `ctx.layout.selectPanel('sip-notify')` 切到软电话面板，`CallLogPanel` 在挂载或已挂载时消费该桥并选中对应短信会话。

设置入口：`SipNotifyConfigForm` 是同一个表单组件，插件行配置（`plugins.row.config`）、DSH 原生设置分区（`settings.section`，id `sip-notify`）与软电话面板内的设置视图都通过 `SipNotifyConfigHost` 读取共享控制器 `configForms.get('sip-notify')`；软电话齿轮不再调用 `pluginNavigation`，而是立即在 `CallLogPanel` 内切换 `settingsOpen`，因此不依赖插件页是否可打开。`apply()` 只在 `ctx.inject(['configForms'])` 回调（或缺少 `inject` 时的 `ctx.get('configForms')`）中取得由 dsh-client-ui-settings 提供的 `configForms` 服务，再经可订阅的 `configFormsBridge` 延迟接管：不能直接读 `ctx.configForms`，因为它不在顶层 `inject: ['slots', 'locale']` 中，Cordis 会抛 `cannot get property "configForms" without inject` 导致客户端插件同步失败。服务缺席时显示“配置暂不可用”并保留“在插件页面打开”的降级按钮（经 `pluginNavigation.openBundle`）。表单内部按 `CONFIG_TABS` 分为连接与账号、通知对象、通话与短信、语音合成、语音识别、AI 电话、高级七个分类；语音合成页独立承载 `ttsProvider`、小米 MiMo TTS 参数与 `ttsTimeoutMs`，语音识别页独立承载 `recognizeSpeech`、`listenTimeoutMs` 与 `silenceTimeoutMs`，通话与短信页只保留来电和短信。软电话面板读取状态快照的 `components`：基础 SIP 行停用时客户端面板随根行卸载；AI 功能行停用（`components.ai=false`）时隐藏 AI 页签、模式切换按钮与联系人 AI 开关，强制回到实时通话模式。设置表单根节点带 `sip-settings-form`，在宿主限高时自身纵向滚动并保留滚动条，避免末尾设置项和保存按钮不可达；底部保存栏位于文档流末尾并显示未保存/已保存/错误/成功状态，避免悬浮遮挡设置项；发送短信通知打开会话时会退出设置视图。

客户端 `smsReadStore` 与去重基线同时建立（首次快照把已有消息全部记为已读），之后新到的入站短信 `isUnread()` 为真：拨号页/短信页的联系人快捷按钮、短信标签与会话列表显示未读数量角标（`99+` 封顶），未读会话行与未读入站气泡带 `unread` 样式与“未读”标签。`CallLogPanel` 与 `IncomingCallOverlay` 每次拿到有效快照后调用 `sidebarBadgeStore.setPhoneState()` 同步 `missed`、`messages`、`aiUnread` 与当前模式 `aiModeEnabled`；`SipSidebarBadge` 订阅该快照与 `smsReadStore`，展开态在标题文字后常驻弱化的当前模式状态（小圆点 + 小字，只显示最短的“AI / 实时”，完整名称留给读屏文案与拨号页，不用底色药丸），只要存在未确认的未接来电、任一未读入站短信或未查看的 AI 会话就把这枚状态点由模式色改为红色（`aria-hidden`）并用视觉隐藏文字说明，不再叠加第二枚红点；收起态保留同一枚状态点；`SipCallPanelIcon` 订阅同一快照，在 AI 模式下把图标换成“听筒 + 星芒”，实时通话保持“听筒 + 声波”。状态变化前保持同一个快照对象避免重复渲染。`CallLogPanel` 在“短信”标签且当前会话可见时启动 1.2 s 计时，到时 `markRead()` 把该会话入站消息加入已读集合并广播刷新；切走标签/会话或 `document.visibilityState === 'hidden'` 时取消计时。已读集合最多保留 2000 个消息键并写入 `localStorage['dsh.sip-notify.sms-read.v1']`（`id:` 或对原始字段的 FNV-1a 指纹，不存正文/号码明文）；存档里的 `baseline` 标记阻止刷新后再次把历史消息当作基线。气泡容器用 ref 在切换会话/新消息到达时滚到最新；短信输入框 `Enter` 发送、`Shift+Enter` 换行，`isComposing`（输入法组合）时不拦截。

### SIP 软电话与短信

- **来电**：`SipStack` 在 `localPort` 上收到新 INVITE 时发 `invite` 事件；`SipNotifier._handleIncomingInvite()` 在未卸载、未忙、`inboundEnabled` 且远端地址通过校验时调用 `dialog.ringing()`，把来电放入 `_liveCalls` 并发出 `live-call` 事件。面板看到 `incoming` 后显示振铃条，由用户选择“接听”（浏览器实时音频）、“AI 接听”或“拒接”。拒绝时 `hangupLiveCall()` 先登记 `declined` 覆盖原因再发 603，避免 vendor 的 `reject()` 同步触发 `end('rejected')` 把真实原因覆盖掉；振铃超时与主叫 CANCEL 分别以 `ring-timeout`/`cancelled` 记为 `missed`，并发出 `missed-call`。`SipPhoneService` 在内存中保存最近 50 条未确认的未接来电（重复 callId 去重），`shell.overlay` 在任意页面显示顶部居中提示，用户确认后通过 `ack-missed` 清除；重启不恢复。
- **接听**：`_handleIncomingInvite()` 解析远端 SDP，优先选 PCMU、其次 PCMA，对方只提供 Opus 时选 Opus，其余编码立即回 488；若对端 offer `RTP/SAVP(F)`，要求存在兼容的 SDES `a=crypto`（AES_CM_128_HMAC_SHA1_80），生成本地一次性密钥并在 200 OK 中回显，发送应答前安装 SRTP 保护/解保护钩子。`answerIncoming()` 用 `createInboundCodec()` 建立对应 RTP 会话，将 Dialog 的 `audio` 事件转发为 `call-audio` 事件；`sendCallAudio()` 把浏览器 PCM 交给 `dialog.sendAudio()`。AI 接听由 `SipPhoneService._runAiInbound()` 合成 `inboundGreeting`、播放、用 `captureReply()` 收音并 `transcribeReply()` 转写，然后挂断。对端 BYE 会立即结束实时通话、释放 codec/麦克风，并让音频接口返回 `ended` 而不是报错。
- **实时外呼**：`startLiveCall()` 只 offer PCMU，等待 `stack.call()` 应答并进入 active；面板在 `POST /action` 返回后开始采集麦克风，8 kHz PCM16 经 HTTP 上行送入 Host，Host 收到的 RTP 音频进入内存队列供长轮询取回播放。接通后 Host 在没有浏览器音频时每 20 ms 发送静音 PCMU 帧（浏览器音频到来后暂停），既维持 NAT 映射，也让只在收到 RTP 后才播音的自动台（例如 121）开始发声；AI 接听（问候、每轮回复与接管提示）由 `SipNotifier.sendLiveAudioPaced()` 转交 `sendPacedAudio()` 绝对时钟节拍器发送，不叠加静音，也不使用 vendored `Dialog.sendAudioPaced()` 的相对 `setTimeout` 节拍。`hangupLiveCall()` 按 ringing/active 状态分别拒绝、CANCEL 或 BYE。
- **盲转（REFER）**：软电话活跃通话条提交 `{ action: 'transfer', callId, target }` 后，`SipPhoneService.transfer()` 把通知对象别名解析成号码（或直接接受 1–10 位数字分机），白名单非空时要求命中 `aiTransferTargets`，再调用 `SipNotifier.transferLiveCall()`；后者要求对话处于 active，发送 `REFER`（`Refer-To: sip:<分机>@<server>`），服务器 2xx 仅代表受理，最终结果由同一对话的 `NOTIFY`（`message/sipfrag`）驱动 `transfer.state`：`100/1xx → accepted/ringing`、`2xx → completed`、`3xx+ → failed`；`waitTransferOutcome()` 等待终态或通话结束（超时按 failed）。发起 REFER/BYE 前 `_useConfiguredInDialogRoute()` 会临时把 Dialog 的 remote target 与 Route 集规范到当前栈实际启用的 `transport` 和配置端口，并屏蔽 vendor 对域名 Contact 的 NAT 改写（否则 TLS-only 栈会把对话内请求解析成未启用的 UDP 并在本地合成空原因 503），请求结束后恢复原字段。vendored `dialog.js` 的 `refer()` 已忽略 1xx 临时响应并防止重复 settle。成功转接后旧被叫腿由服务器 BYE 结束，客户端不重复发 BYE；`getLiveCalls()` 快照带 `transfer` 对象，呼叫日志记录 `transferTarget`/`transferStatus`/`transferMessage`。
- **短信**：`sendSms()` 构造无对话的 SIP MESSAGE 请求（Digest 401/407 最多重试两次），正文按 UTF-8 字节写入二进制安全传输；出站短信一律发往目标号码/分机，由 SIP 服务器决定路由（号段内分机直投，号段外经 minghe trunk 路由中继到网关分机并注入 `X-VSA-Dial`/`X-VSA-SIMSLOT`）；插件不维护分机白名单，始终携带 `X-VSA-SMS-Id` 供网关回执关联，PBX 返回 2xx 后记为 `status: sent`（配置了网关分机时正文按 UTF-8 ≤ 3500 字节校验）。`_handleIncomingMessage()` 处理入站 MESSAGE，校验 `smsEnabled`、远端与 `smsMaxChars`；只有 From 用户等于显式配置或自动识别的网关分机时才采信 `X-VSA-SMS-From` 作为普通短信原始发件人，或把带 `X-VSA-SMS-Status`/JSON `id`、`status` 的 MESSAGE 视为回执：发出 `sms-status` 事件并追加同 id 的 `event: sms` 更新记录，不发出 `sms`、不触发 AI；其余来源回退现有 PAI/Remote-Party-ID/From 解析。`CallLogger.readMessages()` 与 `SipPhoneService._mergeMessages()` 对同 id 记录保留最新状态/原因并用旧记录补全正文/对端/原始时间；短信状态修订号 `_smsRevision` 计入快照修订号。短信协议仍只走 SIP MESSAGE，不是内置运营商短信网关。客户端 `IncomingCallOverlay` 轮询到新的入站短信时弹出全局通知；通知点击走 `smsPanelBridge` 将“短信”标签与对端 `peer` 传给 `CallLogPanel`，同时由 `ctx.layout.selectPanel('sip-notify')` 打开面板；该待选会话只存在于浏览器内存，通知重复到达时按消息 `id`（无 `id` 的回退为时间/方向/对端/正文的 FNV-1a 指纹）去重；未读/已读状态另存 `localStorage['dsh.sip-notify.sms-read.v1']`（最多 2000 个消息键，不存正文）。出站气泡在时间旁显示状态标签（已受理/已提交/已发送/已送达/失败），失败时显示原因。
- **联系人档案**：`ContactStore` 只由 `SipPhoneService` 内部创建，调用 `save()`/`delete()` 后 `state()` 把 `recipients` 与存档按号码合并；`contact-save`（`contact` 对象）与 `contact-delete`（`id`）经 `POST /action` 进入，校验失败返回可读错误、不触碰磁盘。拨号 `/action` 的 `recipient` 仍先按配置别名解析，号码也可命中已保存联系人（模型工具仍只接受配置别名，不使用联系人存储）。客户端按号码/别名匹配同一份 `contacts` 快照：`contactSummary()` 生成主显示名与元信息（公司、别名、号码），用于拨号快捷项、通话记录、短信与 AI 会话、来电/活跃通话条、未接来电与全局弹窗；`ContactManager` 提供列表、搜索、表单与二次确认删除。联系人档案不写呼叫日志，也不放宽模型工具的目标白名单。
- **语音能力边界**：实时软电话外呼固定 PCMU；入站实时/AI 接听支持 PCMU、PCMA 与 Opus，并支持 SDES-SRTP（AES_CM_128_HMAC_SHA1_80）；普通通知/确认/审批与 AI 外呼支持 Opus/G.722/PCMU。入站 TLS、DTLS-SRTP 与多路并发通话尚未实现；同一时刻只允许一通电话。

## 关键调用链

### 普通通知 `sip_notify`

1. 工具读取配置，校验 `message`（`maxTextChars`）、`recipient`（别名），开启了识别时检查 `speechToText` 可用。
2. `notifier.assertConfigured(alias)` 预检：未卸载、不忙、目标有效、密码可读。
3. `synthesizeAudioSource()`：`ttsProvider` 为 `xiaomi` 时调用 `synthesizeXiaomiAudio()`（小米 API + WAV 解码）；为 `dsh` 时读取 TTS 服务状态（有 snapshot 时）、`tts.resolve({ text })`、收集 `pcm-s16le` 原始 PCM 与原始采样率，应用 `ttsTimeoutMs` 与外部取消信号。
4. `notifier.notify(target, source, signal)` → `_runCall` → `_ensureReady` → `_placeCall`。
5. 返回通话结果后，如有 `replyPcm8k` 且检测到语音，则 `transcribeReply()` 转成 16 kHz WAV 调 DSH 识别；识别失败写入 `recognitionError`，不推翻已播放结果。

### 确认与审批电话

```text
sip_ask_decision ──────────────┐
ask_user_question 电话兜底 ────┼─► DialogueService._runChoices（单题经 _runChoice 兼容包装）
askApproval ───────────────────┘      ├─ 预检 llm / route / provider / STT / SIP 配置与密码
                         ├─ TTS 首轮（及可选澄清问句）；多题时逐题预合成
                         └─► SipNotifier.converse(target, opening, signal, { maxRounds, onReply })
                                 └─ 一通 SIP 对话：每轮 sendPacedAudio → captureReply → onReply(round)
                                        onReply：transcribeReply → classifyChoice → 当前题明确则进入下一题，否则按当前题剩余轮次澄清
```

`SipNotifier.converse()` 对业务无感知，只承诺：在同一通 SIP 对话里播放首段、收音、把每轮结果交给 `onReply`，并根据回调是否返回 `nextSource` 决定继续下一轮或挂断；超过 `maxRounds` 或对方已挂断时拒绝继续。

### 提问电话兜底桥

```text
user-questions/request (request, next)
  ├─ 配置无效 / decisionEnabled=false / 任一题非单选 2–6 选项 / 带 intent → next()
  ├─ request.signal.aborted → 以错误结束
  └─ 并行：
       桌面：next() → 返回答案即采用并取消电话；报错/NO_PROVIDER 则继续等宽限期
       定时器 decisionPhoneDelayMs → 忙？让位桌面；否则单题 askDecision(question, options, agent, signal)，
                                    多题 askDecisions(questions, agent, signal)（同一通电话逐题询问）
       电话：confirmed 且每题的 id/label 都对应原选项 → { answers: [{ id, selected: [原始 label] }, ...] }，
             中止派生 signal 撤回桌面提问卡；unclear / error / 任一题无法对应 → 以错误结束，不伪造答案或返回部分答案
```

### 审批电话桥

```text
approval/request (request, next)
  ├─ 配置无效 / 审批组件行未启用或依赖缺失（未注册监听器）→ next()
  ├─ request.signal.aborted → cancelled
  └─ Promise 竞速：
       桌面：next() → 终态？结束并中止电话；unavailable？继续等定时器
       定时器 approvalPhoneDelayMs → 忙？交给桌面；否则 askApproval(request, signal)
       电话：allowed-once / rejected / cancelled 为终态；unavailable 不授权，继续等桌面
```

`finish()` 是唯一的 Promise resolve 入口：清除定时器、移除原始 signal 上的 abort 监听、中止内部 `AbortController` 与交给下游的派生 signal（网关据此向浏览器发送取消帧，撤下桌面待审批提示），并用 `finished` 阻止迟到结果覆盖。原始 signal 是整次工具调用的执行信号，桥内绝不主动中止它；电话返回 `unavailable` 不进入 `finish()`，桌面提示继续保留。

## SipNotifier 生命周期

- **并发闸门**：`_runCall`、实时外呼与入站来电在入口检查并设置 `_busy`，结束/失败/拒绝时重置；所有电话功能共用这个标志。SIP MESSAGE 不占对话，但通话进行中若连接配置签名变化会拒绝发送，避免重建栈打断通话。
- **启动预热**：`apply()` 末尾调用 `notifier.start()`；若配置了 `server`/`username` 且 `register`、`inboundEnabled`、`smsEnabled` 至少一项为真，立即经 `_ensureReady()` 建栈（`register: true` 时同时 REGISTER），否则安静跳过。启动失败（网络未就绪、认证暂时失败、配置暂时无效）记录日志并按 1s 起、封顶 60s 的指数退避在后台重试；通话进行中只顺延重试而不重建栈，成功或卸载后清除启动定时器。配置变化时由续期/续期重试回调转入启动预热路径，按最新配置重建栈并补注册。
- **栈创建**：`_ensureReady()` 计算 `_stackSignature()`（远端服务器/端口、用户名/密码、传输方式、SRTP、`register`、本地端口、对外地址、RTP 端口范围、ring 超时、TLS 配置）。栈不存在或签名变化时，先 `_stopStack()` 再 `_startStack()`，因此 volatile 配置中的连接类参数在下次呼叫前生效；只改通知对象、文案或超时等业务字段不会重建栈。启动或注册等待期间若配置变化，会按最新签名收敛（最多三轮），不会把旧签名栈交给新配置使用。
- **启动与清理**：`_startStack()` 解析本机地址（`publicAddress` 或 `detectLocalAddress`），构造 `SipStack`（仅一个并发呼叫），失败时尽力 `stack.stop()`；`_starting` 合并并发启动。开启 `register` 时向 vendored 传输层传 `streamIdleTimeoutMs: 0`（不按空闲销毁出站 TLS/TCP 流并开启 TCP keepalive），关闭时保留默认 120s 空闲回收；同时注入 `onTransportClose` 回调，出站服务器连接关闭会通知 `_handleTransportClose()`。旧栈的 TLS/TCP 套接字与定时器由 vendored 代码的补丁确保释放。
- **REGISTER**：`register: true` 时插件直接构造 REGISTER 请求（Digest 401/407 重试最多两次），成功后记录过期时间、所属栈与签名，并按约 80% 续期；使用前会校验注册属于当前栈且尚未过期。续期前重新校验当前配置签名，关闭 `register` 时停止续期并丢弃注册状态。续期失败会清空注册状态并按指数退避重试（1 秒起，封顶 60 秒）；同一栈共享一个注册 Promise，旧栈的迟到响应会被丢弃，不能覆盖新栈的注册状态。保留长连接后，服务器连接关闭（FIN、网络断开或 keepalive 发现）会由 `_handleTransportClose()` 立即清空 `_registration`/续期定时器并触发后台重新预热注册；去往对端 Contact 的直连流、旧栈迟到事件、端口不匹配的连接关闭不误伤当前注册。
- **INVITE**：`stack.call()` 传入 `offerCodecs`、`fromUri`、Digest 凭据与自定义 `callId`；通过 `stack.getDialog(callId)` 取得待决对话，监听 `end` 与 `error`。`ringTimeoutMs` 超时后手动发 CANCEL，短暂等待后若对话仍未结束则停止整个栈，防止迟到 200 OK 再播放。`_runCall()` 捕获 `_placeCall()` 的 403/Forbidden 错误时，若 `register` 开启且信号未取消，会清空本地注册、重新 `_ensureReady()` 并只重试一次 `_placeCall()`；二次失败照常上抛，不视为接通。实时软电话的同类重试仍由 `SipPhoneService._withForbiddenRetry()` 包裹 `startLiveCall()`，AI 外呼走 `_runCall()` 的同一条重试路径，避免双层重试。
- **媒体协商**：`getOfferCodecs()` 探测 ffmpeg G.722 能力后得到报价列表；`selectCodecFromAnswer()` 按远端 answer 的 payload type 顺序选择第一个支持的编码；`enableSrtp()` 在 `cfg.srtp` 时校验 `RTP/SAVP` 与 crypto 行并安装出向保护、入向解保护钩子。
- **多轮播放**：每轮 `buildCodecRuntime()` 准备对应编码运行时 → `sendPacedAudio()` 实时发送 → 可选 `captureReply()` → 回调 → 关闭 codec runtime。结尾 `hangupDelayMs` 后 `_safeBye()`：出站对同一路径最多直连重发一次；入站直连超时（不超过 1200 ms）后改为经配置的 SIP 服务器重发一次（不超过 1500 ms），结果记入 `dialog._lastByeResult`（`byeStatus`/`byeVia`/`byeError`）并随实时通话日志落盘；仍未确认则强制结束本地对话。返回 `callId`、`answeredAt`、codec、音频时长、RTP 计数、最后一轮回复与各轮概要。
- **入站/实时生命周期**：`_startStack()` 绑定 `invite` 与 `message` 监听；`_stopStack()` 先 `_endAllLiveCalls()` 记录并清理实时通话状态，再停栈；`dispose()` 置 `_disposed`、清注册续期/退避定时器、`_stopStack()`（带超时），之后的调用会报“插件已卸载”。实时外呼在振铃中本地挂断或振铃超时会发送 CANCEL，并启动 2 秒本地兜底：对端一直不返回最终响应时直接 `_end()` 待决 Dialog，释放 RTP socket、端口与栈并发名额；取消后迟到到达的 200 OK 由 `_discardLateDialog()` 补发 BYE，不能留下无人管理的活动对话。

## 媒体路径

- **下行（播放）**：DSH TTS PCM（任意 ≥8 kHz 采样率）→ 按目标 codec 采样率使用 Kaiser 窗 FIR 抗混叠重采样（PCMU 截止约 3.5 kHz；G.722 约 0.45×采样率）→ 去直流/RMS 归一化/85% 峰值限制 → 编码并补齐整帧 → 按 20 ms 绝对时钟发 RTP。
- **上行（收音）**：RTP 入包（SRTP 先解保护）→ PCMU/PCMA/Opus 在 `rtp.js` 中解码为 8 kHz PCM，`reply-capture.js` 做带噪声底的自适应 VAD、200 ms hangover 与两级静音；AI 电话在软静音时先做 ASR 探测、完整才提前收尾，硬静音才最终结束，并用 `aiShortUtteranceWaitMs` 给“嗯/然后/帮我”等残句续说窗口，`aiPreRollMs` 从 `SipNotifier.getRecentAudio()` 取前摇音频只并入最终 PCM 不参与 VAD；音频事件同时带原始 payload 供 G.722 收集，收听窗口结束后用 ffmpeg 整段解码到 16 kHz，再降采样到 8 kHz 统一交给 `transcribeReply()`。
- **编解码运行时**：Opus 用 `opusscript` 编码（外呼 24 kHz 单声道预编码；入站实时编码器把 8 kHz PCM 升采样到 24 kHz），接收方向实时解码到 8 kHz 再混为单声道；G.722 用 ffmpeg 预编码为 160 字节/20 ms 帧，发送时切片；PCMU 复用 vendored `rtp.js` 的 G.711 编解码器。Opus 运行时临时把 codec 挂到 vendored 模块的 `rtp.codecs[111]`，`close()` 时只在仍是自己的对象时摘除；入站 PCMU 动态 payload type 也会注册临时映射。
- **浏览器实时音频**：页面用 Web Audio 采集麦克风，按约 6:1 降采样到 8 kHz s16le，每 20 ms（160 样本）一帧经 HTTP POST 发到 Host；Host 用 `dialog.sendAudio()` 按 PCMU 编码发送。入向 RTP 由 vendor `rtp.js` 解码为 8 kHz PCM，进入 `CallMediaBridge` 的内存队列；长轮询一次最多取 5 帧（约 100 ms），页面预缓冲约 80 ms 后用 `AudioBuffer(8000)` 按时间轴播放，欠载时重新建立 40 ms 缓冲，避免抖动产生毛刺；链路只存在内存中，通话结束/组件卸载时释放麦克风、播放节点、PCM 队列并关闭 `AudioContext`（拨号按键音的共享 `AudioContext` 在最后一次按键约 400 ms 后空闲关闭）。

## 测试用模拟栈

`test/mock-sip-server.js` 是独立的本地 SIP 服务器（UDP/TLS、REGISTER/INVITE/Digest、可选 SRTP、多 codec SDP 应答、收包计数与注入回复音频），不复用插件的媒体运行时；这样编解码、SRTP 与信令都有独立的对端校验。测试通过环境变量 `DSH_SIP_NOTIFY_TEST_PASSWORD` 注入密码，临时文件写入 `test/.tmp-*` 并在 `finally` 中删除；TLS 证书为仓库内的测试专用自签证书。

## 扩展时看哪里

- 增加配置项：同时修改 `lib/core/config/config-schema.js`、`lib/core/config/config.js`（小米 TTS 的模型/音色常量来自 `lib/speech/providers/xiaomi-tts.js`）、`src/client/`（词典、默认值副本、草稿/校验/保存、表单控件，对应 `i18n/locale.js`、`config/defaults.js`、`config/draft.js`、`config/form.js`）和 `lib/conversation/dialogue/templates.js`（如涉及默认值），运行 `npm run build:client`，并补测试和 README、`config.example.yml`。
- 增加编解码：在 `lib/telephony/media/codecs.js` 的 `OFFERED_CODECS` 与运行时构造分支中实现，并保证 `selectCodecFromAnswer`、`reply-capture.js` 与 vendor 的 `rtp.js` 能处理对应采样率/时钟；同步更新 README、`THIRD_PARTY_NOTICES.md`。
- 调整审批语义：只改 `lib/conversation/approval/phone-bridge.js` 和/或 `DialogueService.askApproval()`，保持“只有明确允许才返回 `allowed-once`”的 fail-closed 不变量，并更新 [对话与审批设计](DIALOGUE_DESIGN.md) 与测试。

具体命令、配置项改动清单与提交前检查见 [开发指南](DEVELOPMENT.md)。

## AI 模式（`lib/ai/`）

- `lib/ai/reception/defaults.js`：默认 AI 助理设定、数值默认与固定约束层（结构化 JSON、简概字数、无工具、转写不可信）；同时提供 AI 短信的纯文本约束、客户/机主兜底短信、机主短信任务提示与 `aiSmsReplyMaxChars` 默认值（300）；机主电话/短信提示词均要求直接输出纯文本、不要 persona 块/代码块/JSON 信封。
- `lib/ai/policy/policy.js`：无 I/O 的接听策略纯函数（接听范围、机主判定、立即/延迟自动接听与延迟时长上限）；`AiReceptionService` 与 `SipPhoneService`/`AiAutoAnswerCoordinator` 共用同一套口径。
- `lib/ai/memory/customer-memory.js`：客户长期记忆子域：预算选择、提示词注入块、手记/AI 档案 CRUD、整理预览/应用/撤销与乐观签名校验；`CustomerMemoryService` 通过 `AiSessionStore` 读写，`AiReceptionService` 只做委托并保留旧导出；`describeCustomerMemory(thread, callId, { includeSms })`/`buildCustomerMemoryBlock` 还会选取最近 8 条非 `system` 短信（约 600 字预算）拼成“最近短信往来”段（客户短信回复传 `includeSms: false`，由对话历史带入）。
- `lib/ai/reception/chat.js`：复用电话判定模型路由调用 DSH `llm.stream()`；`buildCustomerSystemPrompt` 拼接“可编辑助理设定 + 固定约束 + 客户长期背景（资料/手记与 AI 档案/最近 3 通概要）”；`buildCustomerSmsSystemPrompt` 为短信回复拼接助理设定 + 纯文本约束 + 记忆块；`parseReply` 与 `parseSummary` 严格校验模型输出并强制口播长度；`parseOrganizedMemory` 校验 AI 记忆整理的 `{memory, notes}` 输出（非空、逐行清理空白、≤800 字，超限不静默截断）；`speakable()` 同时兼容从 PersonaMode 的 persona 代码块提取正文（short.text / conclusion / table 行）再压缩为口播，避免整个代码块被删后口播为空；`turnsToMessages` 把本通历史转换为多轮消息，其中 user 轮次是轻量无身份输入，assistant 轮次必须是带 `id` 与 `source: { kind: 'model', provider, model }` 的 DSH Message（不伪造 `replayState`）——DSH 运行时会读取 `message.source.replayState`，缺 `source` 会被当成技术错误结束流。
- `lib/ai/reception/ai-workspace.js`：AI 对话工作区适配：`buildAiSessionTitle()` 生成「客户名 号码」并限制 UTF-8 字节长度（号码优先完整保留）；`buildAiCallNote()` 生成通话记录头（类型/时间/状态/失败说明或概要），`buildAiSessionEvents()` 把记录头与 caller/ai 轮次转换为与 DSH 聊天导入同形的种子日志（每条有效发言单独一个 turn，`turn/start`、`step/start`、首轮空 `system/message` 头、`user/message` 或 `assistant/message`、`step/end`、`turn/end`，首轮后附用户来源 `session/title`），保留开场问候与无客户语音的通话，只有客户话语没有回复时该轮以 `SIP_AI_NO_REPLY` 错误收尾；`workspaceAccountsSession()`/`findSessionWorkspace()`/`sessionExists()` 供回填判断会话归属与是否仍存在；`ensureAiWorkspace()` 仅通过 `ctx.get('workspaceRegistry').create()` 创建/复用目录（默认标题「AI 对话」），`workspaceMainDirectory()` 从 DSH 0.4 的 `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)` 读取默认目录（旧宿主回退 `workspace.path`），`publishAiConversation()` 经 `ctx.get('sessionData').create(id, {cwd}, {seed})` + `ctx.get('agents').createFromData(data)` + dispose 落盘，再 `workspace.attachSession(id)`；`renameAiSession()` 优先 `ctx.get('sessionTitle').rename()`，否则追加 `session/title`。这些服务缺失或写入失败只记日志，不阻断通话；客户会话不挂预设或工具。
- `lib/ai/reception/session-store.js`：`AiSessionStore` 本地 JSON（默认 `$DSH_HOME/logs/sip-notify-ai-sessions.json`）保存客户线程（`key=peer`）与机主线程（`key=owner:peer`）、每次通话逐轮文字/概要/状态/备注/记忆与失败诊断 `failure`（阶段、原因、时间、耗时/上限、工具名与最近进展），以及短信往来 `sms`（`id`/`role`/`text`/`at`/`source`，每线程最多 100 条，随保留天数清理；只有短信的线程也会保留，`refreshThreadUnread()` 的 `lastCallAt` 同时参考短信时间）；写入串行化、保留策略清理，写入失败只记日志不影响通话；`inspect()` 只读访问内存数据、`revision` 在载入/落盘变更后递增，供分页视图避免整份克隆。
- `lib/ai/reception/reception.js`：`AiReceptionService` 负责接听策略委托、客户自动接待（`captureReply` + `transcribeReply` + 对话 + TTS；结束条件/兜底/概要；客户明确要求转接分机且 `aiTransferEnabled`/白名单允许时发起 REFER 盲转，成功跳过结束语与主动挂断，失败/拒绝播报后继续对话）与机主任务模式（`OwnerAgentSession` + 语音循环）；AI 电话通过 `aiSoftSilenceMs`/`aiHardSilenceMs`/`aiMinSpeechMs`/`aiPreRollMs` 做两级静音与自适应 VAD，`_extendShortUtterance()` 用 `aiShortUtteranceWaitMs` 给明显残句一次续说窗口（最多两次），`lib/ai/reception/endpointing.js` 做保守的残句判断与转写合并；固定问候语与机主等待提示语经 `SpeechAudioCache` 按 TTS 配置/文本缓存电话 PCM，首次合成后续直接播；机主任务超过约 0.8 秒未完成时先播等待提示语，再循环播放 `hold-audio.js` 切片直到任务与最终答复 TTS 都准备好，避免线路静默。两种模式在送入模型/agent 前都先经 `hangup-intent.js` 识别来电人明确道别/挂断意图，命中后播报固定道别语、写入轮次并主动挂断，不让模型回复或机主任务继续收音。通话结束事件会立即中止运行控制器（取消在途 TTS/STT/LLM 与机主 agent 任务）、从运行表移除该通话，并跳过已挂断后的收尾/失败提示语合成；之后只完成通话记录与概要收尾，并在客户通话收尾/接管、机主任务收尾时调用 `_publishCallWorkspaceSession()`，串行确保每通 AI 通话（含接管前 AI 阶段、无客户语音或失败的通话）都在配置的 DSH 工作区有会话并把 `dshSessionId` 回填到通话记录：已有会话优先挂接、缺失时按记录头与完整轮次重建、已被其它工作区记账的不移动；`syncWorkspaceSessions()` 在插件启动时（`runtime.start()`，服务未就绪短退避重试）及 `ai-workspace-sync` 动作中回填历史通话，`_runOwner()` 把按联系人名与号码生成的标题传给 `OwnerAgentSession.open()`。失败记录保存 `failure`（阶段、原因、时间、耗时/上限、工具名/最近进展，不保存原始工具输出）供面板展开查看。客户记忆的预算/注入/整理/撤销委托给 `CustomerMemoryService`（`describeCustomerMemory()` 口径不变：AI 整理档案优先、其后手记新的优先，共 1200 字预算，最近 3 通概要 800 字预算；`addMemory()` 返回 `overBudget` 供面板自动发起整理）；`takeover()` 中止 AI 循环、播放 `aiTakeoverAnnouncement`、调用 `SipNotifier.setLiveAi(callId, false)` 切真人实时音频并记录接管；同时提供已读/已处理/备注/记忆动作与 `onSms(message)`（委托 `AiSmsService`，与电话共用同一会话存储）；`stateView()` 按页返回会话摘要（不含 calls/memories/sms，但带 `smsCount` 与 `latestSms`）与选中会话的一页通话（含 memories/memoryUsage），`unreadCount()` 供轻量轮询只统计未读数。
- `lib/telephony/phone/transfer-target.js`：盲转目标的纯函数校验（`normalizeTransferTarget` 仅接受 1–10 位纯数字分机、`parseTransferTargets` 解析去重白名单、`isTransferTargetAllowed` 空名单不限/非空强制命中），放在基础 SIP 层，供 `AiReceptionService`、`SipPhoneService` 与 `chat.js` 提示词注入共用同一口径；客户 AI 接待在模型输出 `transfer` 且 `aiTransferEnabled !== false` 且目标允许时先追加系统轮次、发起 `transferLiveCall` 并等待结果，`completed` 则跳过结束语与主动挂断，失败/拒绝则播报致歉或拒绝并继续对话。
- `lib/ai/reception/hangup-intent.js`：纯函数 `isHangupIntent(text)` 识别中文/英文明确道别与“帮我挂了吧/没事了/谢谢”等结束表达；否定或等待（“先别挂/我还有事/等一下”）、任务请求（含查询/操作动词）与过长句子不触发，避免误挂断。
- `lib/ai/reception/owner-agent.js`：`OwnerAgentSession` 通过 `ctx.get('agents')` 创建或续用 DSH agent 会话（`setup` 里用 `ctx.get('agentPresets').mount()` 挂载预设），模型取自 `agentDefaultModel` 或电话判定路由；`open(config, { title })` 优先用 `aiOwnerCwd`、否则用 `aiWorkspaceDir` 作为会话目录，先确保目录注册为 DSH 工作区；新建/恢复后把会话挂到该工作区，并通过 `ctx.get('commands')` 对会话执行 `/structured off`（存在该命令时）关闭聊天 PersonaMode 输出，失败仅记日志不影响通话；新建时用 `renameAiSession()` 设为「联系人名 号码」；`ask()` 投递用户消息并等待空闲后读取会话事件里的最终助手文本（`channel: 'sms'` 时改用机主短信提示词、按 `maxChars` 限制并附带可选近期短信摘要；`resumed` 标记是否续用已有会话）；接受 `options.timeoutMs`（接待层传本通剩余时长，不再固定 90 秒），超时/失败时提取工具名与最近进展作为 `error.failure` 诊断，不修改 DSH 权限/审批/沙箱。
- `lib/ai/reception/sms.js`：`AiSmsService` 编排「AI 接管短信」：`onSms(message)` 接收 SIP 短信事件，按 `isAiSmsEnabled(peer)` 决定是否处理；入站按号码串行排队，轮到本条才写入线程（`key=peer` 客户 / `key=owner:peer` 机主）并生成回复；出站由 `_pendingOut` 同步识别为 AI/兜底回复，否则记为人工 `manual`；相同 `message.id` 去重，线程最多保留 100 条；客户走 `chatComplete`（纯文本约束 + `buildCustomerMemoryBlock(thread, '', { includeSms: false })` + 最近 12 条短信历史），机主走 `OwnerAgentSession.ask(..., { channel: 'sms' })`（新会话首条附带约 1200 字近期短信摘要，同一进程内复用，失败后重建）；模型/agent 失败时发送固定兜底短信（`source: system`，不进入后续模型历史）；`smsReplyLimit(config)` 取 `aiSmsReplyMaxChars` 与 `smsMaxChars` 的较小值；`dispose()` 置停止标志并关闭机主会话。
- `SipNotifier`：入站 INVITE 建好 ringing 后额外发出 `incoming-call` 事件；新增 `setLiveAi(callId, ai)` 与 `_ensureSilenceTimer()`，接管转真人后启动浏览器静音保活；`_attachLiveAudio()` 维护最近 2 秒对方 PCM 的 `recentAudio` 环形缓存，`getRecentAudio(callId, ms)` 供 AI 收音取 pre-roll。
- `SipPhoneService`：装配 `AiSessionStore`、`AiReceptionService` 与 `AiAutoAnswerCoordinator`；监听 `sms` 把入站/出站短信交给 `AiReceptionService.onSms()`（不阻塞事件派发，由 `isAiSmsEnabled(peer)` 决定是否进入 AI 线程），`state()` 附带 `aiSmsPeers` 与 `contact.aiSmsEnabled`；监听 `incoming-call` 交给协调器，按 `aiModeEnabled`/`aiAnswerScope` 自动 `answer`（AI）；`state(options)` 首屏附带 `aiModeEnabled`、`aiAnswerScope`、`aiUnread`、`aiThreads`（默认 30 条摘要）与 `aiThreadDetail`（默认/指定会话 10 条通话，`stateSlice()` 不暴露 `memoryArchive`，详情附带 `memoryUndoAvailable` 与 `memoryUsage`），并可切换 `shell`/联系人/记录/消息/AI 分段；动作包括 `set-ai-mode`、`transfer`（活跃通话盲转：callId + 别名/数字分机，白名单校验后调用 `SipNotifier.transferLiveCall`）、`set-ai-sms`（切换号码的 AI 接管短信开关，状态存于 `ContactStore` 的 `aiSmsPeers`；机主号码始终为开，关闭会报错）、`set-ai-owner`（切换机主开关，写回配置 `aiOwnerPeers`，启用时清除该号码的电话屏蔽）、`set-ai-phone`（切换 AI 电话开关：写回配置 `aiAnswerAllowlist`，并在 `ContactStore` 的 `aiPhonePeers` 记一条屏蔽或清除；`allowlist` 范围下只动白名单）、`contact-save`、`takeover`、`ai-thread-read`、`ai-memory-add/update/delete`、`ai-memory-organize`、`ai-memory-organize-apply`、`ai-memory-organize-undo`、`ai-call-handle`、`ai-call-note`、`ai-workspace-sync`。`set-ai-mode`、`set-ai-owner`、`set-ai-phone` 优先通过 `ctx.get('configEditor')` 写回插件行（`aiModeEnabled`/`aiOwnerPeers`/`aiAnswerAllowlist`）；`_effectiveConfig()` 在配置写回不可用或读回未生效时用内存覆盖 `_configOverrides` 让开关本次运行立即生效，并返回 `warning` 提示未持久化。`saveContact()` 改号时同步迁移 `aiOwnerPeers`/`aiAnswerAllowlist`，`deleteContact()` 删除联系人后清理这两个配置项及 `ContactStore` 的本地覆盖，配置写回失败时返回 `warning`。`mergeContacts` 的三开关由 `_effectiveConfig()` 推导（机主隐含电话+短信；`aiAnswerAllowlist` 在任何范围下都优先命中；`all`/`contacts` 范围下 `aiPhonePeers` 可屏蔽；`allowlist` 范围只认白名单），`state()` 附带 `aiOwnerPeers`、`aiAnswerAllowlist`、`aiPhonePeers` 供客户端推导开关。
- 客户端：拨号页模式切换改为「实时通话 / AI 模式」（切换时调用 `set-ai-mode`），保留 AI 模式下的文字播报；新增「AI 会话」页签（客户线程列表、通话卡片、概要、逐轮对话、备注、处理状态），会话列表/当前会话通话列表底部提供“加载更多”并保持加载指示；失败或异常的卡片显示可点击的失败提示按钮，展开 `failure` 的阶段、原因、时间、耗时/上限、请求内容、执行上下文与 DSH 会话 id；客户记忆改由详情头部的「客户记忆」入口打开独立弹窗管理，弹窗重做为客户档案工作台：容量卡（生效/未带入、进度条）、AI 整理（加载态→可编辑预览→应用→撤销）、手记/AI 档案卡片、折叠的参考概要列表与底部输入区；新增后返回 `overBudget` 时自动发起 AI 整理，异步整理结果用请求令牌丢弃过期预览，关闭或切换客户后不会串入；活跃 AI 通话条提供「接管」按钮（先创建静音音频通道，再调用 Host 接管，成功后取消静音）；`sidebarBadgeStore` 把 `aiUnread` 纳入侧栏状态点（有待处理时变红）。面板初始加载总览分页快照，每秒只轮询 `?section=shell`；联系人/通话记录/AI 会话分别按页请求并去重，联系人搜索与分页由 Host 执行，拨号/短信快捷联系人只渲染前 24/12 条并提供“查看全部联系人”；`contactHints` 与本地索引确保未加载联系人仍显示姓名。联系人卡片操作栏在删除按钮后、以及编辑联系人表单里渲染三个紧凑的 `role="switch"` 状态开关（机主 / AI 短信 / AI 电话），由 `aiSwitchState`/`renderAiSwitches` 推导状态；机主开启时另两个开关禁用并显示锁定说明，表单不再有勾选框，改为「AI接管设置」三开关（新增时可直接切换并暂存在表单，保存联系人后再写入 Host；编辑已有联系人时按原号码即时生效，改号保存后由 Host 迁移）；三个开关分别发 `set-ai-owner`/`set-ai-sms`/`set-ai-phone`，`aiOwnerPeers`/`aiAnswerAllowlist`/`aiPhonePeers` 随 shell 轮询同步；短信会话头部只显示姓名/号码链接，点击跳到联系人页编辑该联系人（陌生号码预填新增表单），不再重复三开关。设置页「AI 电话」页签新增「AI 接听」「AI 对话工作区目录」、机主号码/预设/工作目录等字段（含「短信回复字数上限」`aiSmsReplyMaxChars`）以及「自然对话节奏」子分组（`aiSoftSilenceMs`/`aiHardSilenceMs`/`aiMinSpeechMs`/`aiPreRollMs`/`aiShortUtteranceWaitMs`）；AI 会话列表对只有短信的线程显示“短信：…”摘要，`aiSmsPeers` 随 shell 轮询同步。
