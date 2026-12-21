# 架构说明

## 总览

插件由 **Host 侧**（`index.js` + `lib/`，运行在 DSH Host 进程中）和 **Web Client 侧**（`client.js`，单文件 UMD 工厂，由 DSH 客户端模块加载器执行）组成。Host 负责工具、技能注册、审批监听、SIP 信令与媒体；Client 只负责在 Plugins 页面渲染配置表单，本身不持有 SIP 状态。

```text
Host（DSH）
├─ index.js  apply(ctx, rawConfig)
│   ├─ getConfig()  → lib/config.js normalizeConfig（每次操作重新读取）
│   ├─ SipNotifier ── lib/sip/* + lib/media/* ── vendor/vexyl-sip/*
│   ├─ DialogueService ── lib/dialogue/* ── lib/speech/dsh-speech.js
│   ├─ approval/request 前置监听器 ── lib/approval/phone-bridge.js
│   ├─ 技能：lib/runtime-skills.js（notify / confirm / complete）
│   └─ 工具：lib/tools/notify.js、lib/dialogue/tools.js
└─ Web Client：client.js
    ├─ locale 命名空间 sipNotifyConfig（zh / en）
    └─ slot plugins.row.config → 配置表单 → form.mutate(operations, revision)
```

没有任何数据库、队列或磁盘缓存。唯一可能落盘的是 DSH 自己保存的 profile 配置；密码文件、TLS 证书与 CA 只按路径读取。

## 模块职责

| 路径 | 职责 |
|---|---|
| `index.js` | Host 插件入口：组装 `getConfig`、`SipNotifier`、`DialogueService`，注册审批监听、内置技能与三个工具；用 `ctx.effect()` 挂清理函数 |
| `client.js` | Web Client 配置表单：中英词典、草稿生成与校验、保存 operations、只读/加载态、传输联动；必须保持单文件，因为 DSH 以 UMD 工厂加载它 |
| `lib/config-schema.js` | `Config`（`@deepseek-ai/schemastery`）声明字段默认值、数值范围、字符串/字典/布尔类型，末尾 `.volatile()` |
| `lib/config.js` | `normalizeConfig()` 运行期规范化与校验；`resolveTarget()` 别名白名单；`normalizeMessage()` 普通通知文本校验；`ConfigError` |
| `lib/error-text.js` | 统一的 `errorText()`，把抛出值转成展示用字符串 |
| `lib/runtime-skills.js` | 三个内置技能的 `name`、`description`、`whenToUse`、`invocation` 与提示词正文 |
| `lib/tools/notify.js` | `sip_notify` 工具定义与执行：校验、TTS、SIP 播放、可选回复识别、结果渲染 |
| `lib/dialogue/templates.js` | 默认选项、默认配置（`DIALOGUE_DEFAULTS`）、模板变量校验/渲染、口播稿构造与长度上限、审批文案回退 |
| `lib/dialogue/inputs.js` | `question` / `result` 归一化；`options` 归一化、ID 生成与重复/保留值校验 |
| `lib/dialogue/classifier.js` | DSH `llm` 服务与模型路由解析、provider 预检、分类输入构造、流式响应读取、严格 JSON 解析与置信度阈值 |
| `lib/dialogue/service.js` | `DialogueService`：`askDecision`、`askApproval`、`notifyCompletion` 与多轮流程 `_runChoice` |
| `lib/dialogue/tools.js` | `sip_ask_decision` 与 `sip_notify_completion` 的 schema、开关前置检查、渲染与委托 |
| `lib/approval/phone-bridge.js` | `createApprovalPhoneHandler()`：与桌面/其它应答者竞速、宽限期、中止、忙线处理与 fail-closed 归一化 |
| `lib/speech/dsh-speech.js` | 适配 `ctx.get('textToSpeech')` 与 `ctx.get('speechToText')`：校验输出格式与采样率、收集 PCM、超时/取消、调用识别 |
| `lib/sip/client.js` | `SipNotifier`：栈生命周期、REGISTER 与续期、INVITE 建立、编解码/SRTP 协商、多轮播放收音、CANCEL 与 BYE、忙标志 |
| `lib/sip/utils.js` | 无状态辅助：超时、Expires 解析、SIP 失败中文描述、本机地址探测、TLS 客户端选项、手动 CANCEL |
| `lib/sip/srtp.js` | SDES-SRTP 的 crypto 行解析、应答校验、本地/远端密钥材料与 RTP 保护/解保护钩子 |
| `lib/media/audio.js` | Kaiser 窗 FIR 重采样、电话音频响度/峰值整形、PCM 时长、WAV 封装与 16 kHz 转换 |
| `lib/media/codecs.js` | Opus/G.722/PCMU 定义、按应答选择、编码器运行时（含 `opusscript` 与 ffmpeg G.722）、Opus 全局 codec 注册与清理 |
| `lib/media/ffmpeg.js` | 探测系统 ffmpeg 的 G.722 编码器，调用 `g722` 编解码（stdin/stdout，无临时文件） |
| `lib/media/rtp-pacer.js` | 按 `performance.now()` 绝对时间每 20 ms 发送一帧，尾部自旋补精度，设置 talkspurt 首包 marker |
| `lib/media/reply-capture.js` | 收音：过滤 payload type、PCM RMS 语音活动检测、尾部静音、G.722 收尾整段解码、超时/挂断/取消 |
| `vendor/vexyl-sip/` | `@vexyl.ai/sip` 1.0.4 的本地修改副本（MIT），见该目录 `README.md` |
| `test/mock-sip-server.js` | 本地模拟 SIP 服务器：REGISTER/INVITE/Digest、TLS/SRTP、多编码应答、收包与回复注入 |

## Host 装配与配置

`apply(ctx, rawConfig)` 中的 `getConfig()` 每次调用 `normalizeConfig(rawConfig)`；`normalizeConfig()` 识别 DSH 根级 volatile 引用（有 `.get()` 时取实时值），因此配置页保存后无需重载插件即可生效。`rawConfig` 无效时抛出的错误会统一加上“SIP 通知配置无效：”前缀。

- `SipNotifier` 通过 `setCredentialsProvider()` 接入 `ctx.get('credentials')`；`ctx.effect(() => () => notifier.dispose())` 在卸载时清理栈、注册续期定时器与监听。
- `DialogueService` 只依赖 `ctx`、`getConfig`、`notifier` 和日志函数，不直接操作 SIP 协议。
- 审批监听器只在 `ctx.on` 存在时注册，使用 `{ prepend: true }`；`approvalPhoneEnabled` 为 `false` 时它直接调用 `next()`。
- 技能通过 `ctx.get('skills') ?? ctx.skills` 获取，缺失时跳过注册，不影响工具；每个技能经 `ctx.effect(() => skills.register(skill))` 登记。
- 三个工具定义始终注册（开关关闭时由工具自身或服务在拨号前拒绝）。

### 配置数据流

```text
Config schema 默认值 ──► normalizeConfig ──► 内部配置对象（数字已校验、模板已校验）
       ▲                  ▲
       │                  └─ 可视化表单保存（DSH 写入 profile）或 profile YAML
       └─ client.js 的 DIALOGUE_DEFAULTS 副本（测试保证与 Host 一致）

SipNotifier：每次拨号前读取密码（config.password → passwordFile → credentials → env）
```

Host 的 `DIALOGUE_DEFAULTS` 是对话默认值的来源；`client.js` 无法在浏览器模块里直接 import Host 模块，所以保留一份相同默认值，并由 `test/client.test.js` 的默认值一致性测试防止漂移。数值范围在 `lib/config.js`、`lib/config-schema.js` 和 `client.js` 的 `NUMERIC_LIMITS` 中保持一致。

## 关键调用链

### 普通通知 `sip_notify`

1. 工具读取配置，校验 `message`（`maxTextChars`）、`recipient`（别名），开启了识别时检查 `speechToText` 可用。
2. `notifier.assertConfigured(alias)` 预检：未卸载、不忙、目标有效、密码可读。
3. `synthesizeAudioSource()`：读取 TTS 服务状态（有 snapshot 时）、`tts.resolve({ text })`、收集 `pcm-s16le` 原始 PCM 与原始采样率，应用 `ttsTimeoutMs` 与外部取消信号。
4. `notifier.notify(target, source, signal)` → `_runCall` → `_ensureReady` → `_placeCall`。
5. 返回通话结果后，如有 `replyPcm8k` 且检测到语音，则 `transcribeReply()` 转成 16 kHz WAV 调 DSH 识别；识别失败写入 `recognitionError`，不推翻已播放结果。

### 确认与审批电话

```text
sip_ask_decision ─┐
                  ├─► DialogueService._runChoice
askApproval ──────┘      ├─ 预检 llm / route / provider / STT / SIP 配置与密码
                         ├─ TTS 首轮（及可选澄清问句）
                         └─► SipNotifier.converse(target, opening, signal, { maxRounds, onReply })
                                 └─ 一通 SIP 对话：每轮 sendPacedAudio → captureReply → onReply(round)
                                        onReply：transcribeReply → classifyChoice → 决定是否继续
```

`SipNotifier.converse()` 对业务无感知，只承诺：在同一通 SIP 对话里播放首段、收音、把每轮结果交给 `onReply`，并根据回调是否返回 `nextSource` 决定继续下一轮或挂断；超过 `maxRounds` 或对方已挂断时拒绝继续。

### 审批电话桥

```text
approval/request (request, next)
  ├─ 配置无效 / approvalPhoneEnabled=false → next()
  ├─ request.signal.aborted → cancelled
  └─ Promise 竞速：
       桌面：next() → 终态？结束并中止电话；unavailable？继续等定时器
       定时器 approvalPhoneDelayMs → 忙？交给桌面；否则 askApproval(request, signal)
       电话：allowed-once / rejected / cancelled 为终态；unavailable 不授权，继续等桌面
```

`finish()` 是唯一的 Promise resolve 入口：清除定时器、移除 abort 监听、中止内部 `AbortController`，并用 `finished` 阻止迟到结果覆盖。

## SipNotifier 生命周期

- **并发闸门**：`_runCall` 在入口检查并设置 `_busy`，`finally` 重置；所有电话功能共用这个标志。
- **栈创建**：`_ensureReady()` 计算 `_stackSignature()`（远端服务器/端口、用户名/密码、传输方式、SRTP、本地端口、对外地址、RTP 端口范围、ring 超时、TLS 配置）。栈不存在或签名变化时，先 `_stopStack()` 再 `_startStack()`，因此 volatile 配置中的连接类参数在下次呼叫前生效；只改通知对象、文案或超时等业务字段不会重建栈。
- **启动与清理**：`_startStack()` 解析本机地址（`publicAddress` 或 `detectLocalAddress`），构造 `SipStack`（仅一个并发呼叫），失败时尽力 `stack.stop()`；`_starting` 合并并发启动。旧栈的 TLS/TCP 套接字与定时器由 vendored 代码的补丁确保释放。
- **REGISTER**：`register: true` 时插件直接构造 REGISTER 请求（Digest 401/407 重试最多两次），成功后记录过期时间并按约 80%（最短 5 秒）续期；续期前检查栈签名是否变化，关闭 `register` 时停止续期并丢弃注册状态。同一时刻共享一个注册 Promise。
- **INVITE**：`stack.call()` 传入 `offerCodecs`、`fromUri`、Digest 凭据与自定义 `callId`；通过 `stack.getDialog(callId)` 取得待决对话，监听 `end` 与 `error`。`ringTimeoutMs` 超时后手动发 CANCEL，短暂等待后若对话仍未结束则停止整个栈，防止迟到 200 OK 再播放。
- **媒体协商**：`getOfferCodecs()` 探测 ffmpeg G.722 能力后得到报价列表；`selectCodecFromAnswer()` 按远端 answer 的 payload type 顺序选择第一个支持的编码；`enableSrtp()` 在 `cfg.srtp` 时校验 `RTP/SAVP` 与 crypto 行并安装出向保护、入向解保护钩子。
- **多轮播放**：每轮 `buildCodecRuntime()` 准备对应编码运行时 → `sendPacedAudio()` 实时发送 → 可选 `captureReply()` → 回调 → 关闭 codec runtime。结尾 `hangupDelayMs` 后 `_safeBye()`，超时则强制结束对话。返回 `callId`、`answeredAt`、codec、音频时长、RTP 计数、最后一轮回复与各轮概要。
- **dispose**：置 `_disposed`、清注册定时器、`_stopStack()`（带超时），之后的调用会报“插件已卸载”。

## 媒体路径

- **下行（播放）**：DSH TTS PCM（任意 ≥8 kHz 采样率）→ 按目标 codec 采样率使用 Kaiser 窗 FIR 抗混叠重采样（PCMU 截止约 3.5 kHz；G.722 约 0.45×采样率）→ 去直流/RMS 归一化/85% 峰值限制 → 编码并补齐整帧 → 按 20 ms 绝对时钟发 RTP。
- **上行（收音）**：RTP 入包（SRTP 先解保护）→ PCMU/Opus 在 `rtp.js` 中解码为 8 kHz PCM，`reply-capture.js` 做 RMS VAD 与尾部静音；音频事件同时带原始 payload 供 G.722 收集，收听窗口结束后用 ffmpeg 整段解码到 16 kHz，再降采样到 8 kHz 统一交给 `transcribeReply()`。
- **编解码运行时**：Opus 用 `opusscript` 编码（24 kHz 单声道）并在发送前预编码所有包，接收方向实时解码到 8 kHz 再混为单声道；G.722 用 ffmpeg 预编码为 160 字节/20 ms 帧，发送时切片；PCMU 复用 vendored `rtp.js` 的 G.711 编解码器。Opus 运行时临时把 codec 挂到 vendored 模块的 `rtp.codecs[111]`，`close()` 时只在仍是自己的对象时摘除。

## 测试用模拟栈

`test/mock-sip-server.js` 是独立的本地 SIP 服务器（UDP/TLS、REGISTER/INVITE/Digest、可选 SRTP、多 codec SDP 应答、收包计数与注入回复音频），不复用插件的媒体运行时；这样编解码、SRTP 与信令都有独立的对端校验。测试通过环境变量 `DSH_SIP_NOTIFY_TEST_PASSWORD` 注入密码，临时文件写入 `test/.tmp-*` 并在 `finally` 中删除；TLS 证书为仓库内的测试专用自签证书。

## 扩展时看哪里

- 增加配置项：同时修改 `lib/config-schema.js`、`lib/config.js`、`client.js`（草稿/校验/保存/词典）和 `lib/dialogue/templates.js`（如涉及默认值），并补测试和 README。
- 增加编解码：在 `lib/media/codecs.js` 的 `OFFERED_CODECS` 与运行时构造分支中实现，并保证 `selectCodecFromAnswer`、`reply-capture.js` 与 vendor 的 `rtp.js` 能处理对应采样率/时钟；同步更新 README、`THIRD_PARTY_NOTICES.md`。
- 调整审批语义：只改 `lib/approval/phone-bridge.js` 和/或 `DialogueService.askApproval()`，保持“只有明确允许才返回 `allowed-once`”的 fail-closed 不变量，并更新 [对话与审批设计](DIALOGUE_DESIGN.md) 与测试。

具体命令、配置项改动清单与提交前检查见 [开发指南](DEVELOPMENT.md)。
