# DSH SIP 通话与语音通知

把 SIP 电话接入 DeepSeek Harness 的 Host + Client 插件：复用 DSH 的 `textToSpeech` 把文字合成语音，经 SIP/RTP 呼出；需要时采集对方回复，交给 DSH `speechToText` 转写，或用 DSH `llm` 对带选项的电话确认做归类。左侧面板提供拨号盘、来电接听/拒接、浏览器实时双向语音、AI 语音接听/播报、通话记录和基于 SIP MESSAGE 的短信会话。支持 SIP over UDP/TCP/TLS、SDES-SRTP 和可视化配置。

| 能力 | 入口 | 默认状态 |
|---|---|---|
| 普通语音通知（可选识别一次语音回复） | 工具 `sip_notify`、技能 `/sip-phone-notify` | 始终可用 |
| 带选项的电话确认，同一通电话最多两轮 | 工具 `sip_ask_decision`、技能 `/sip-phone-confirm` | 需开启 `decisionEnabled` |
| 任务完成后的单向简报 | 工具 `sip_notify_completion`、技能 `/sip-phone-complete` | 需开启 `completionNotifyEnabled` |
| 权限审批电话兜底（含 Auto review 的待用户授权请求） | `approval/request` 监听器 | 需开启 `approvalPhoneEnabled` |
| 软电话拨号、来电接听、实时双向语音、AI 语音接听/播报 | 左侧 **SIP 通话** 面板 | 默认启用（`inboundEnabled`/`smsEnabled`） |
| SIP MESSAGE 短信收发与本地会话记录 | 左侧 **SIP 通话** → **短信** | 默认启用，需要 SIP 服务器支持 MESSAGE |

所有电话功能共用配置中的 SIP 连接和同一个并发闸门：同一时刻只允许一通电话（来电/实时外呼/通知类外呼互斥）。插件不保存通知正文、决定、授权或录音；呼叫日志默认开启，向 `$DSH_HOME/logs/sip-notify-calls.jsonl`（通常为 `~/.dsh/logs/sip-notify-calls.jsonl`）追加呼叫元数据、短信记录（含短信正文）和 AI 通话转写，可用 `callLogEnabled: false` 关闭。

## 文档导航

- [插件详情](docs/DETAIL.md)：面向插件使用者的简短说明，显示在 DSH 的插件详情中。
- [对话与审批设计](docs/DIALOGUE_DESIGN.md)：电话确认、完成通知和审批电话桥的行为约定与结果映射。
- [架构说明](docs/ARCHITECTURE.md)：模块职责、调用链、SIP 栈生命周期与媒体路径。
- [开发指南](docs/DEVELOPMENT.md)：测试、配置项改动清单、vendored 代码维护和提交前检查。
- [安全说明](docs/SECURITY.md)：凭据、TLS/SRTP、审批授权和语音数据的边界。
- [示例配置](config.example.yml)、[第三方声明](THIRD_PARTY_NOTICES.md)。

## 环境要求

- DeepSeek Harness `^0.3.0-rc.4`（已在 DSH `0.3.0-rc.4` 上验证）。
- Node.js 20 及以上（开发与测试环境使用 Node.js 22）。
- DSH 中已启用可用的语音合成（`textToSpeech`）服务；要识别回复，还需要可用的语音识别（`speechToText`）服务；要用电话确认，还需要可用的 `llm` 服务。
- 可选项：系统 `ffmpeg` 且带有 `g722` 编码器。没有它时插件仍可使用 Opus 和 PCMU；可用环境变量 `DSH_SIP_NOTIFY_FFMPEG` 指定 ffmpeg 可执行文件路径。
- 使用权限审批电话时，DSH 本身必须产生 `approval/request` 请求。实验性 Auto review（`@deepseek-ai/dsh-experimental-auto-review`）仍需在 DSH 中单独启用，本插件不负责开启或替代它。

## 安装

```powershell
git clone https://github.com/yadongfan/dsh-sip-notify.git
cd dsh-sip-notify
npm ci
```

然后在 DSH 的 **Plugins** 页面添加并启用这个本地目录（**Add plugin**），或让 `plugin_manager` 以该目录的绝对路径执行 `install_bundle`。bundle 包名为 `@local/dsh-sip-notify`，插入的插件行 id 为 `sip-notify`。修改插件代码后，重新启用该行或重启 DSH 即可加载新代码；新增原生或第三方依赖时按 DSH 的提示处理。

`npm ci` 只在开发、运行本地测试时需要。真实 SIP 线路、账号和密码不随仓库分发。

## 快速开始

1. 打开 DSH 的 **Plugins → SIP 语音通知 → 配置**。
2. 填写 `server`、`port`、`transport`、`username`、`password`，并在“通知对象”中登记至少一个“别名 → 号码/分机号”。只登记一个对象时可省略默认通知对象。
3. 需要加密时把传输方式设为 `tls`，按需打开 `srtp`、配置 CA 或客户端证书。
4. 按需打开“电话确认”“启用任务完成通知”“启用权限审查电话确认”，调整宽限期、判定模型与口播模板。
5. 保存后直接在新对话中让 Agent 使用工具，或输入 `/sip-phone-notify`、`/sip-phone-confirm`、`/sip-phone-complete` 技能。

也可以手动编辑 DSH **profile** 的 `cordis.patch.yml`（不是本仓库自带的 `cordis.patch.yml`，它只负责插入插件行）：

```yaml
- id: sip-notify
  name: "@local/dsh-sip-notify"
  config:
    server: "192.168.3.20"
    port: 5061
    transport: tls
    srtp: true
    username: "notify"
    password: "replace-with-your-sip-password"
    recipients:
      店长: "1001"
      值班: "1002"
    defaultRecipient: "店长"
```

更完整的 TLS、电话确认和短语音示例见 [`config.example.yml`](config.example.yml)。

## 配置

### 可视化表单

配置页由 `client.js` 通过 `plugins.row.config` 插槽注册，表单字段与 Host 的 `Config` schema 对应，分为“SIP 服务器与账号”“TLS 与加密媒体”“通知对象”“电话确认、任务完成通知与自动审查”“高级选项”等区域。保存使用 DSH 配置接口并带 revision 冲突检查；Host 侧还会再次做规范化校验，因此表单校验和 Host 规则不一致的草稿不会被静默写入。客户端还通过 `sidebar.panellist` 与 `main` 插槽在左侧导航注册“SIP 通话”入口，点击后显示拨打记录面板。

- 直接填写的 SIP 密码会以明文保存在 DSH profile 的插件配置中。不想落在这里时，留空 `password`，改用 DSH 凭据或密码文件。
- 配置是根级 volatile 引用，每次操作都会重新读取。通知对象、文案、模板、开关和超时在下次操作时生效；`server`、端口、传输方式、TLS 身份、RTP 端口范围等建栈参数变化后，下一个操作会先停掉旧 SIP 栈再重建，正在进行的通话不受影响。关闭 `register` 后也不再续期注册。
- 模板变量在保存和执行时都会校验，未知变量会被拒绝。

### 配置字段

数值范围来自 Host 的规范化校验。`—` 表示没有非空默认值。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `server` | —（必填） | SIP 服务器 IPv4 地址或主机名；不要带 `sip:`、端口或路径，不支持 IPv6 字面量 |
| `port` | `0`（自动） | 远端 SIP 端口；`0` 表示 TLS 用 5061、UDP/TCP 用 5060 |
| `transport` | `udp` | `udp`、`tcp` 或 `tls`（TLS 1.2+，仅出向客户端） |
| `srtp` | `false` | SDES-SRTP（`RTP/SAVP` + `AES_CM_128_HMAC_SHA1_80`）；只能与 `transport: tls` 同时使用 |
| `username` | —（必填） | SIP 账号用户名，1–64 个字母、数字或 `_.+*-` |
| `password` | 空 | 直接填写 SIP 密码；为空时按下方“密码来源”依次回退 |
| `passwordRef` | `DSH_SIP_NOTIFY_PASSWORD` | DSH 凭据名或启动 DSH 时继承的环境变量名 |
| `passwordFile` | 空 | 可选，绝对路径；文件内容为密码（去掉结尾换行） |
| `recipients` | `{}` | “别名 → SIP 号码/分机号”映射；号码是 SIP 用户部分，不是完整 URI；别名为 1–60 个字符 |
| `defaultRecipient` | 空 | 工具省略 `recipient` 时使用；只有一个通知对象时自动取它 |
| `register` | `true` | 是否先发 REGISTER（由插件自行实现）再 INVITE；设为 `false` 时直接对 INVITE 做 Digest 认证 |
| `registerExpiresSeconds` | `300` | REGISTER 有效期，30–3600 秒；成功后约按 80% 周期续期（不低于 100 毫秒） |
| `registerTimeoutMs` | `10000` | 单次 REGISTER 超时，1000–60000 ms |
| `ringTimeoutMs` | `30000` | 呼叫等待应答上限，2000–120000 ms；超时发 CANCEL |
| `ttsTimeoutMs` | `45000` | 单次语音合成超时，1000–120000 ms |
| `speakDelayMs` | `250` | 接通后到开始播放前的等待，0–5000 ms |
| `hangupDelayMs` | `250` | 播放/收音结束后到发 BYE 前的等待，0–5000 ms |
| `hangupWaitMs` | `1500` | 等待 BYE 应答的时间，100–5000 ms；超时后本地强制清理对话 |
| `callLogEnabled` | `true` | 是否记录呼叫/短信日志；设为 `false` 后不写入任何记录（面板仍可实时显示本次会话的通话与收到的短信） |
| `callLogFile` | 空（使用默认路径） | 呼叫/短信记录 JSONL 文件的绝对路径；留空使用 `$DSH_HOME/logs/sip-notify-calls.jsonl`（未设置 `DSH_HOME` 时为 `~/.dsh/logs/sip-notify-calls.jsonl`）。追加呼叫元数据、短信记录（含正文）和 AI 通话转写；不记录原始音频；写入失败不影响通话/短信 |
| `inboundEnabled` | `true` | 是否接听入站 SIP 来电；关闭后对来电返回忙线/拒绝 |
| `inboundGreeting` | `您好，这里是 DeepSeek 语音助理，请讲。` | AI 接听时先朗读的问候语，最多 300 字 |
| `smsEnabled` | `true` | 是否启用 SIP MESSAGE 短信收发；需要 SIP 服务器支持 MESSAGE |
| `smsMaxChars` | `1000` | 单条短信最大字符数，1–2000；超长在发送前拒绝 |
| `smsTimeoutMs` | `10000` | 单条 SIP MESSAGE 等待最终响应的超时，1000–60000 ms |
| `localPort` | `5070` | 本机 SIP 端口；同一台机器只应运行一个占用该端口的实例 |
| `publicAddress` | 空（自动探测） | 写进 SDP/Contact 的本机地址；多网卡、NAT 或服务器不在同网段时应显式填写 |
| `rtpPortMin` / `rtpPortMax` | `16000` / `16100` | 本机 RTP UDP 端口范围，1024–65535；至少相差 1（至少两个端口） |
| `maxTextChars` | `300` | 普通通知 `message` 的最大字符数，1–1000；超长在合成前拒绝 |
| `recognizeSpeech` | `true` | 普通通知播完后是否继续接听并用 DSH 识别回复 |
| `listenTimeoutMs` | `10000` | 播完后等待回复的最长时间，1000–60000 ms |
| `silenceTimeoutMs` | `1500` | 检测到语音后，尾部静音达到该值就结束录音（300–10000 ms）；G.722 不用实时静音判断 |
| `tlsVerify` | `true` | 是否校验证书链与主机名；仅排障时设为 `false` |
| `tlsCaFile` | 空 | 可选，自定义或自签 CA 的 PEM 文件路径 |
| `tlsServerName` | 空（取 `server` 主机名） | 可选，TLS SNI 与证书主机名校验名；服务器地址是 IP、证书签给域名时填写 |
| `tlsCertFile` / `tlsKeyFile` | 空 | 可选，双向 TLS 的客户端证书与私钥路径；必须同时填写 |
| `decisionEnabled` | `false` | 是否启用 `sip_ask_decision` 电话确认 |
| `completionNotifyEnabled` | `false` | 是否启用 `sip_notify_completion` 完成通知 |
| `approvalPhoneEnabled` | `false` | 是否启用权限审批电话兜底 |
| `decisionMaxTurns` | `2` | 确认电话最多几轮，1–2；第二轮只在回答不明确或未取得转写时追问 |
| `decisionModelProvider` / `decisionModel` | 空 | 判定所用 LLM；必须同时为空或同时非空。为空时跟随当前会话模型，再回退到 DSH 默认模型 |
| `decisionMinConfidence` | `0.6` | 判定置信度阈值，0–1；低于此值的选项按 `unclear` 处理 |
| `decisionPromptTemplate` | `{{question}} 请回答：{{options}}。` | 确认电话首轮口播模板，支持 `{{question}}`、`{{options}}` |
| `decisionRetryPrompt` | `没有听清。{{question}} 请回答：{{options}}。` | 第二轮澄清/审批追问模板，支持 `{{question}}`、`{{options}}` |
| `shortSpeechMaxChars` | `120` | 确认、完成通知、审批三类电话最终口播稿的最大字符数，40–500；问题/原因/结果超长或以英文为主时先由模型概述/翻译，模型不可用时确认与完成通知在拨号前拒绝，审批电话回退原文裁剪 |
| `completionMessageTemplate` | `{{recipient}}，任务已完成。{{result}}` | 完成通知模板，支持 `{{recipient}}`、`{{result}}` |
| `approvalPhoneDelayMs` | `15000` | 审批等待桌面回答的宽限期，0–120000 ms；`0` 表示立即尝试电话 |
| `approvalRecipient` | 空 | 审批电话收件人别名；为空时使用 `defaultRecipient`，填写时必须是已登记别名 |
| `approvalPromptTemplate` | `有一项操作需要您确认：{{reason}}。同意请说同意，不同意请说不同意。` | 审批电话模板，支持 `{{toolName}}`、`{{reason}}`；原因超长或以英文为主时先用同一模型概述/翻译成简短中文再播报，模型不可用时回退原文裁剪；仅原因缺失或模板本身放不下时回退简短通用问句 |

### 密码来源

`SipNotifier` 每次拨号前按以下顺序读取密码：

1. 插件配置里的 `password`。
2. 配置了 `passwordFile` 时，读取该文件并去掉结尾换行。
3. DSH 凭据 `passwordRef`（通过 `credentials.resolve(name)` 读取）。
4. 启动 DSH 时继承的同名环境变量。

不要把真实密码、私钥或 profile 配置提交到仓库。仓库的 `.gitignore` 已排除 `secrets/`、`*.local.json`、`node_modules/` 和测试临时目录。

### 呼叫日志

呼叫日志默认开启。每次实际通话（普通通知、电话确认、完成通知、审批电话、手动外呼、来电）结束后追加一行 `event: "call"` JSON Lines；短信收发追加 `event: "sms"`。默认文件是 `$DSH_HOME/logs/sip-notify-calls.jsonl`（通常为 `~/.dsh/logs/sip-notify-calls.jsonl`），也可在高级选项把 `callLogFile` 设为其他绝对路径：

```json
{"event":"call","kind":"notify","outcome":"completed","ok":true,"recipient":"店长","startedAt":"2026-12-23T00:00:00.000Z","endedAt":"2026-12-23T00:00:03.200Z","durationMs":3200,"callId":"...","answeredAt":"...","audioCodec":"Opus","audioCodecId":"opus","audioMs":3000,"rtpPacketsSent":150,"rounds":0,"replyAudioMs":0,"speechDetected":false,"listenEndedReason":null}
{"event":"sms","id":"...","direction":"in","peer":"1001","text":"明天几点开会？","timestamp":"2026-12-23T00:00:05.000Z","status":"received"}
```

- 呼叫记录包含类型、结果、起止时间与耗时、收件人**别名**或对方 SIP 用户、callId、编码、音频/RTP/轮次统计，以及失败时的错误文本（最多 500 字符）。AI 接听与 AI 外呼额外写入 `ai: true`、`broadcastText`（问候语/播报原文）和 `transcript`（对方回复）；普通通知与确认电话不写入口播正文或转写。短信记录包含方向、对端 SIP 用户、短信正文、时间与状态。不记录原始音频、完整电话号码、密码、TLS 配置或 SIP 认证头。
- 日志器每次写入前重新读取 `callLogEnabled` 与 `callLogFile`；`callLogEnabled: false` 时完全不写，`callLogFile` 留空使用默认路径，父目录不存在时会创建，新文件在支持权限位的平台以 `0600` 创建。同一实例的写入串行追加，避免并发行交错。
- 写入失败只通过插件诊断日志告警，不影响呼叫结果或忙标志；卸载插件时会等待已入队的记录写完。日志不做自动轮转，长期运行请自行管理文件大小与访问权限。

左侧导航的 **SIP 通话** 入口打开软电话面板：每秒通过 `GET /api/sip-notify/state` 读取实时通话、来电、联系人、短信会话与最近 100 条呼叫记录；通过 `POST /api/sip-notify/action` 执行拨号/接听/拒接/挂断/发送短信；顶部刷新按钮旁有设置图标，可直接跳转到插件管理器中的 SIP 配置页；实时音频通过同源 HTTP 路由传输：上行 `POST /api/sip-notify/audio/send`，下行 `GET /api/sip-notify/audio/recv?callId=...`（长轮询）。接口只允许已认证的 owner Peer 访问，日志文件路径始终取自 Host 配置，客户端不能指定任意文件。读取只取文件尾部约 512 KiB（最多 500 条），不会因为日志很大而整文件载入。

### SIP 软电话、来电接听与短信

左侧 **SIP 通话** 面板包含三个页签，布局铺满主内容区并直接使用 DSH 主题变量（跟随明暗/品牌皮肤）：

- **拨号**：圆形拨号盘（0–9、*、#、退格）、号码输入框、联系人快捷选择。支持两种模式：
  - **实时通话**：点击拨打后由浏览器采集麦克风（`getUserMedia` + Web Audio），降采样为 8 kHz PCM16，每 20 ms 一帧经 HTTP 音频接口送入 Host 编码为 PCMU RTP；对方 RTP 解码后按批（最多 5 帧）长轮询回传，浏览器预缓冲后播放以吸收调度抖动。接通后若浏览器尚未送出音频（或用户静音），Host 每 20 ms 发送静音 PCMU 帧维持 NAT 映射，并触发 121 这类收到 RTP 后才播音的自动台。需要页面运行在允许麦克风的上下文（localhost/HTTPS）并由用户授权。
  - **AI 语音播报**：输入要朗读的文本，Host 用 DSH `textToSpeech` 合成并播放；开启 `recognizeSpeech` 时采集对方回复并用 `speechToText` 转写，结果显示在面板提示中。
- **通话记录**：展示最近 100 条呼叫记录（成功/失败、类型、收件人、时间、耗时、编码、错误，以及 AI 通话的“播报内容”和“对方回复”）；联系人号码可一键回拨。
- **短信**：按对端 SIP 用户分组会话；支持选择联系人或输入号码、发送 SIP MESSAGE、展示收发气泡与时间。短信只通过 SIP MESSAGE 传输，**不会自动变成运营商 SMS**，需要 SIP 服务器/线路商支持并桥接。

来电处理：SIP 服务器把 INVITE 路由到本机 `localPort` 后，客户端根作用域的 `shell.overlay` 会在**任意页面**弹出顶部接听界面，并用 Web Audio 合成循环响铃（440+480 Hz）；可直接 **接听**（浏览器实时音频）、**AI 接听**（播放 `inboundGreeting`、采集回复并转写后自动挂断）或 **拒接**。从全局弹窗接听后底部保留通话条，可静音或挂断；左侧 SIP 面板顶部仍显示振铃条。同一时刻只允许一通电话；正在通话或振铃时新的来电返回 486 Busy Here，新的外呼/通知工具报忙。

当前语音边界：实时软电话**外呼**固定使用 PCMU；入站实时/AI 接听按对端 SDP 选择 **PCMU、PCMA 或 Opus**（只提供 G.722 等时回 488）。普通通知/确认/审批与 AI 外呼仍支持 Opus/G.722/PCMU。入站支持 SDES-SRTP（AES_CM_128_HMAC_SHA1_80），不支持入站 TLS、DTLS-SRTP 与多路并发通话。

## 工具与返回

三个工具的参数都使用 `additionalProperties: false`，`recipient` 只能填配置中的别名，不能直接填电话号码。

### `sip_notify`

```json
{
  "recipient": "店长",
  "message": "提醒：今晚八点的场次还有三位顾客未确认，请查看后台。"
}
```

成功时返回 `ok: true`、`status: "played"`，主要字段包括：

```json
{
  "ok": true,
  "status": "played",
  "recipient": "店长",
  "audioCodec": "Opus",
  "audioCodecId": "opus",
  "audioMs": 4200,
  "rtpPacketsSent": 132,
  "answeredAt": "2026-12-17T11:30:00.000Z",
  "callId": "...",
  "replyAudioMs": 1200,
  "speechDetected": true,
  "listenEndedReason": "silence",
  "recognized": true,
  "transcript": "确认参加",
  "rounds": [
    {
      "index": 1,
      "audioMs": 4200,
      "replyAudioMs": 1200,
      "speechDetected": true,
      "listenEndedReason": "silence"
    }
  ]
}
```

- 配置缺失、密码读取失败、语音合成失败、SIP 认证/忙线/无人接听等错误会让工具抛出可读的错误文本，而不是返回 `ok: false`。
- 若已成功播放但识别失败，仍返回 `ok: true`、`status: "played"`、`transcript: ""`、`recognized: false`，并附带 `recognitionError`。
- `listenEndedReason` 可能是 `silence`（尾部静音结束）、`timeout`、`ended`（对方挂断），或 `null`（未采集回复）。取消会以错误结束本次调用。
- `rounds` 记录每轮的播放与收音概要，不包含原始音频。

### `sip_ask_decision`

参数：`question`（必填，适合口播的一句话）、`options`（可选，2–6 项；每项 `{ "label": "同意" }`，可选 `id` 和 `description`；省略时使用“同意/不同意”）、`recipient`（可选）。

- `id` 可省略，插件按位置生成 `option_1`、`option_2`……；`id` 必须以字母开头、最长 32 个字符，不能重复，也不能使用保留值 `unclear`。
- `label` 必填且不超过 60 个字符，不能重复；`description` 只给判定模型参考，不会朗读。
- `question`、`options` 和最终口播稿都会做空白归一化；整个首轮/澄清口播稿超过 `shortSpeechMaxChars` 时，在合成和拨号前抛出错误。

返回 `status: "confirmed" | "unclear" | "error"`。`confirmed` 时 `decision` 为 `{ id, label, confidence }`；`unclear` 或失败时 `decision` 为 `null`。另外包含 `recipient`、`question`、`options`（`id` 与 `label`）、`transcript`（最后一次转写）、`turns` 和通话概要字段（`callId`、`answeredAt`、`audioCodec`、`audioCodecId`、`audioMs`、`rtpPacketsSent`）。`turns` 每轮包含 `index`、`audioMs`、`replyAudioMs`、`speechDetected`、`listenEndedReason`、`transcript`、`decisionId`、`confidence`，失败轮次还会带 `recognitionError` 或 `classificationError`。参数/模板校验失败会抛错；拨号、识别或模型调用阶段失败则返回 `status: "error"`、`ok: false` 和 `error` 文本。

只有明确选中某个选项才是 `confirmed`。`unclear`、静音、两轮失败或任何错误都不能当作同意，也不能作为有风险操作的授权依据。

### `sip_notify_completion`

参数：`result`（必填，来自真实任务结果的一两句摘要）、`recipient`（可选）。默认模板拼成 `{{recipient}}，任务已完成。{{result}}`，最终口播稿受 `shortSpeechMaxChars` 限制。

成功返回 `ok: true`、`status: "played"`、`recipient`、`result`、`message`（最终口播稿）及通话概要字段；拨号或合成阶段失败返回 `ok: false`、`status: "error"` 和 `error`。它总是单向播放（`capture: false`），不接听、不判定，也不会在确认电话结束后自动触发。

### 内置技能

| 技能 | 用途 |
|---|---|
| `/sip-phone-notify` | 引导模型调用 `sip_notify` 做普通通知，并如实汇报播报/转写结果 |
| `/sip-phone-confirm` | 引导模型用 `sip_ask_decision` 发起带选项确认，把 `unclear`/错误当作未确认 |
| `/sip-phone-complete` | 引导模型只在任务真正完成后调用 `sip_notify_completion` |

技能只是“何时调用哪个工具”的流程提示，不会绕过模型直接拨号。例如：

```text
/sip-phone-notify 给店长打电话，通知：今晚八点的场次还有三位顾客未确认，请尽快确认。
```

## 电话确认与审批电话

- **开关独立**：三个开关默认全部关闭。关闭时对应工具仍会注册给模型，但在执行前直接拒绝且不拨号；关闭审批电话时，`approval/request` handler 立即委托给下一个应答者。
- **同一通电话最多两轮**：第一轮不明确、静音、识别失败或未取得选项时，在同一通电话内继续播放澄清问句；两轮后仍不明确就返回 `unclear`。模型调用失败、SIP 通话失败等属于技术错误，不按 `unclear` 继续追问。
- **判定模型**：分类器只接收问题/场景、选项（含说明）和按时间顺序的转写，不接收电话号码、SIP 密码或 TLS 密钥；输出被限制为 `{ "decisionId": "<选项 id 或 unclear>", "confidence": 0..1 }`。非法 JSON、未知选项、越界置信度会按技术错误处理；低于阈值的明确选项降级为 `unclear`。
- **审批电话是审批应答器，不是审查器**：它挂在 DSH 的 `approval/request` waterfall 最前面，先调用 `next()` 让桌面/其它应答者处理，同时开始宽限期计时。宽限期内桌面给出明确结果就以桌面为准，不拨电话；无人回答才在宽限期结束后尝试电话。
- **审批电话结果映射**：明确说“同意”返回一次性 `allowed-once`；明确说“不同意”返回 `rejected`；请求中止返回 `cancelled`；不明确、未接通、识别/模型失败、配置错误或电话忙返回 `unavailable`。`unavailable` 不是放行，电话桥会继续等桌面结果，或（桌面此前已返回 `unavailable` 时）返回 `unavailable`。
- **不覆盖审查器结论**：Auto review 的显式 deny、审查失败或会话 `never` 策略不会进入本插件的审批电话入口；插件只回答 DSH 已经发起的“本次是否允许”请求，不产生“始终允许”、持久化授权或审批策略修改。
- **并发**：所有电话共用一个并发闸门。已有电话进行中时，普通/确认/完成工具直接报忙；审批请求的电话兜底在宽限期结束时若发现线路忙，会放弃这次电话并交给桌面应答者，不会并发拨打或排队重试。

完整流程、竞态处理与逐条不变量见 [对话与审批设计](docs/DIALOGUE_DESIGN.md)。

## 网络、编解码与兼容性

- **信令**：支持 SIP over UDP、TCP 和 TLS 1.2+；对 REGISTER、INVITE 和出站 MESSAGE 使用 Digest 认证；无人接听超过 `ringTimeoutMs` 后先发 CANCEL，再清理本地状态。UDP/TCP 栈在 `localPort` 上接受入站 INVITE/MESSAGE；TLS 仅作为出向客户端，不开放入站 TLS 监听。
- **TLS 证书**：默认校验证书和主机名。自签证书用 `tlsCaFile`；`tlsServerName` 用于服务器地址是 IP、证书签给域名的情况；`tlsVerify: false` 只建议临时排障。
- **SDES-SRTP**：仅在 `transport: tls` 且 `srtp: true` 时提供 `RTP/SAVP` 与 `a=crypto`，使用 `AES_CM_128_HMAC_SHA1_80`；对出向 RTP 加密认证，对入向 RTP 用对方应答中的密钥解密。不支持 DTLS-SRTP、AES-GCM，当前未开启 SRTP 重放保护。
- **编解码优先级**：通知/确认/审批与 AI 外呼的 SDP 同时 offer **Opus 24 kHz > G.722 16 kHz > G.711 μ-law PCMU 8 kHz**，按对方应答中出现的第一个我方支持的 payload type 选择。实时软电话外呼只 offer **PCMU**；入站实时/AI 接听优先选择对方提供的 **PCMU**，其次 **PCMA**，对方只提供 Opus 时协商 **Opus**（48 kHz RTP / 24 kHz 编码），其余编码回 488。入站若对端 offer `RTP/SAVP` 或 `RTP/SAVPF` 且带兼容的 `a=crypto`，自动协商 SDES-SRTP（AES_CM_128_HMAC_SHA1_80）；DTLS-SRTP（`UDP/TLS/RTP/SAVPF` + fingerprint）仍不支持并回 488。Opus 用 `opusscript`；G.722 通过系统 `ffmpeg` 的 `g722` 编解码器；PCMU/PCMA 使用 vendored G.711 编解码器。
- **音频前处理**：按目标 codec 的采样率做 Kaiser 窗抗混叠低通 FIR 重采样，再去直流、按有效语音 RMS 归一化并限制峰值，减少混叠和过载失真。RTP 音频按绝对单调时钟每 20 ms 排程一帧，每个 talkspurt 的首包设置 RTP marker。
- **回复识别**：Opus/PCMU 边收边解码，连续语音达到 120 ms 后判定“在说话”，尾部静音超过 `silenceTimeoutMs` 即结束；G.722 没有进程内实时解码器，会收满 `listenTimeoutMs` 或到对方挂断后再整段解码，并按整段 RMS 判定 `speechDetected`。最终统一转为 16 kHz 单声道 WAV 交给 DSH `speechToText`。
- **网络可达性**：本机需要能访问 `server:port`（按传输方式使用 UDP/TCP/TLS）；SIP 服务器需要能访问 `publicAddress:localPort`（UDP/TCP 信令）以及 `rtpPortMin`–`rtpPortMax` 内的 UDP 媒体端口。多网卡、NAT 或跨网段时请显式设置 `publicAddress`。入站来电/短信在 `server` 为 IP 字面量时只接受来自该地址的请求；使用主机名时需由网络边界控制来源。
- **不支持**：IPv6 字面量 `server`、入站 TLS、入站 G.722-only 协商、G.722.1、DTLS-SRTP、AES-GCM SRTP、多路并发通话、运营商 SMS 网关（仅 SIP MESSAGE）、MMS/即时通讯、重拨队列、除呼叫/短信日志外的持久化/跨重启恢复、日志轮转；SIP 中继对 From、域、认证 realm、外呼前缀或主叫号码有额外要求时，需要按线路商要求适配。

## 安全边界与限制

- 普通通知 `sip_notify` 与任务完成通知都是单向播报，不会等待或自动执行业务动作；带选项确认只返回决定给 Agent，插件不替 Agent 执行后续操作。
- 电话确认不是普通 DSH `ask_user_question` 的自动替代；权限审批电话只覆盖通过 `approval/request` 发起的审批请求。
- 语音转写是不可信输入，分类器提示词要求只做选项归类并输出 JSON，但这不能完全消除模型误判或提示注入的影响；高风险操作应结合业务规则和人工判断。
- 不持久化通话/决策状态、不排队、不自动重拨电话；同一时刻只允许一通电话。呼叫日志默认开启，追加呼叫元数据、短信记录（含正文）与 AI 通话转写，不保存原始音频；可用 `callLogEnabled: false` 关闭。浏览器实时音频只经已认证的 owner HTTP 音频接口传输，不落盘。注册续期失败会在进程存活期间按退避重试，下一次操作也会在注册过期或栈重建后重新 REGISTER。识别和判定失败不会丢失已播放结果，也不会被当作同意/授权。

更多细节见 [安全说明](docs/SECURITY.md)。

## 开发与测试

```powershell
npm ci
npm run check   # 用 scripts/check-syntax.mjs 对所有 .js/.mjs 跑 node --check
npm test        # 依次运行 4 组离线测试
```

- `test/notify.test.js`：Host/SIP 主链路，音频重采样与抗混叠、响度、RTP 节拍、WAV、配置/密码/schema、volatile 配置、SIP 栈重建、注册/认证/超时取消、注册过期补注册、旧栈迟到响应防护、续期退避与清理、呼叫日志追加/路径切换/失败隔离/脱敏、日志尾部读取与 HTTP 路由、TLS + SRTP、Opus/G.722/PCMU、回复识别与同一通电话两轮对话、TLS 错误处理、入站 INVITE 振铃/接听、实时外呼 PCMU RTP、SIP MESSAGE 收发与中文编码。
- `test/dialogue.test.js`：对话配置、选项归一化、模板与长度限制、LLM 分类解析与模型路由、两轮澄清、失败/静音/不明确不放行、完成通知、审批电话映射、宽限期与取消/忙线桥接。
- `test/plugin.test.js`：三个开关默认关闭、工具/技能/前置审批监听器注册、关闭时拒绝、审批桥委托、呼叫日志/状态/动作路由注册。
- `test/client.test.js`：客户端注册与中英词典、表单分区与读写、保存全部字段、传输联动、只读/加载状态、客户端默认值与 Host `DIALOGUE_DEFAULTS` 一致性、左侧入口、拨号盘、来电控制、全局 `shell.overlay` 来电弹窗、Toast、AI 记录展示、通话记录与短信会话渲染。

测试使用仓库内的本地模拟 SIP 服务器（`test/mock-sip-server.js`）和自签测试证书，不访问真实线路。未安装带 G.722 编码器的 ffmpeg 时，对应测试会自动跳过。真实 SIP 线路的兼容性仍需按你的线路商做一次人工联调验证。

## 项目结构

```text
index.js                Host 入口：装配服务、注册审批监听、技能和工具
client.js               Web Client 配置表单（单文件 UMD 工厂）
lib/config*.js          配置 schema、规范化、收件人白名单和文本校验
lib/tools/notify.js     普通通知工具 sip_notify
lib/dialogue/           口播模板、参数校验、LLM 归类、确认/完成通知编排
lib/approval/           权限审批电话桥
lib/phone/              软电话状态/动作服务与音频桥（HTTP 长轮询；保留可选 WebSocket 路由）
lib/speech/             DSH textToSpeech / speechToText 适配
lib/sip/                SIP 注册/呼叫、SRTP、TLS 与无状态工具
lib/media/              重采样、编解码、RTP 节拍、回复采集、ffmpeg 适配
lib/runtime-skills.js   三个内置技能
vendor/vexyl-sip/       基于 @vexyl.ai/sip 1.0.4 的本地修改副本
test/                   离线测试与模拟 SIP 服务器
docs/                   详细文档
scripts/                仓库脚本（语法检查）
```

完整模块图和调用链见 [架构说明](docs/ARCHITECTURE.md)；改动约定和提交前检查见 [开发指南](docs/DEVELOPMENT.md)。

## 许可

[MIT](LICENSE)。插件包含第三方代码，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 和 [`vendor/vexyl-sip/LICENSE`](vendor/vexyl-sip/LICENSE)。
