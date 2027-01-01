# DSH SIP 通话与语音通知

把 SIP 电话接入 DeepSeek Harness 的 Host + Client 插件：默认复用 DSH 的 `textToSpeech` 把文字合成语音，也可在设置中切换为小米 MiMo-V2.5-TTS（填写自己的 API Key），经 SIP/RTP 呼出；需要时采集对方回复，交给 DSH `speechToText` 转写，或用 DSH `llm` 对带选项的电话确认做归类并概述/翻译过长的口播内容；电话确认、任务完成通知与审批电话均可设为仅响铃提醒、不播报语音。左侧面板提供拨号盘、来电接听/拒接、浏览器实时双向语音、AI 语音接听/播报、**联系人档案**（号码 → 姓名/公司/备注）、通话记录和基于 SIP MESSAGE 的短信会话（含未读角标与全局未接来电/新短信提醒）；联系人卡片操作栏在删除按钮后、以及编辑联系人表单里都提供「AI接管设置」的三个紧凑状态开关（机主 / AI 短信 / AI 电话），与设置里的机主号码、白名单号码联动：机主始终由 AI 接听电话并自动回复短信（短信进入机主任务会话），AI 短信按号码自动回复客户或机主短信并与电话共享客户会话与记忆，AI 电话决定该号码的来电是否由 AI 接听；短信会话头部只显示可点击的姓名/号码链接，点击跳到联系人设置，不再重复一套开关。号码在拨号盘、通话记录、短信会话、来电弹窗与 AI 会话中出现时都会带上对应的客户资料。左侧“SIP 通话”入口会按当前接听模式切换图标（实时通话为听筒 + 声波，AI 模式为听筒 + 星芒），展开侧栏时标题文字后紧跟弱化的小号当前模式状态（小圆点 + 小字），收起侧栏时同一枚状态点叠在图标右上角；有未接来电、未查看的短信或待处理 AI 会话时状态点变红（不再叠加额外红点）。支持 SIP over UDP/TCP/TLS、SDES-SRTP 和可视化配置。

| 能力 | 入口 | 默认状态 |
|---|---|---|
| 普通语音通知（可选识别一次语音回复） | 工具 `sip_notify`、技能 `/sip-phone-notify` | 始终可用 |
| 带选项的电话确认（可选仅响铃提醒），单题同一通电话最多两轮；普通 `ask_user_question`（一题或多题，每题单选）无人回答时自动电话兜底，多题在同一通电话逐题询问 | 工具 `sip_ask_decision`、`user-questions/request` 监听器、技能 `/sip-phone-confirm` | 需开启 `decisionEnabled`；仅响铃需再开启 `decisionRingOnly` |
| 任务完成后的单向简报（可选仅响铃、不播报） | 工具 `sip_notify_completion`、技能 `/sip-phone-complete` | 需开启 `completionNotifyEnabled`；仅响铃需再开启 `completionRingOnly` |
| 当前实时通话盲转（REFER） | 工具 `sip_transfer`、技能 `/sip-phone-transfer`、软电话活跃通话条 | 工具需开启 `aiTransferEnabled`（默认开启）；软电话按钮不受该开关影响；受 `aiTransferTargets` 白名单约束 |
| 权限审批电话兜底（含 Auto review 的待用户授权请求；可选仅响铃提醒） | `approval/request` 监听器 | 需在插件管理中启用「审批电话」组件行；仅响铃需再开启 `approvalRingOnly` |
| 软电话拨号、来电接听、实时双向语音、AI 语音接听/播报、通话转接（REFER 盲转） | 左侧 **SIP 通话** 面板 | 默认启用（`inboundEnabled`/`smsEnabled`） |
| SIP MESSAGE 短信收发与本地会话记录 | 左侧 **SIP 通话** → **短信** | 默认启用，需要 SIP 服务器支持 MESSAGE |
| 手机蜂窝短信网关（经 SIP MESSAGE 转发到网关分机，回执更新发送状态） | 左侧 **SIP 通话** → **短信** | 由 SIP 服务器把外网号码的 MESSAGE 中继到手机网关分机（minghe trunk 路由），回执更新发送状态 |
| 「AI接管设置」三个开关（机主 / AI 短信 / AI 电话），按号码决定 AI 是否接管电话与短信，并与设置里的机主号码、白名单号码联动 | 左侧 **SIP 通话** → **联系人** 卡片操作栏（删除按钮后）或编辑表单；短信会话头部点击姓名/号码跳到联系人设置 | AI 电话随接听范围（默认全部来电）与白名单；AI 短信默认关闭；机主默认无。改号时三个开关整体跟随联系人，删除联系人时一并清除。短信需要 SIP 服务器支持 MESSAGE |
| 联系人档案（号码 → 姓名/公司/备注） | 左侧 **SIP 通话** → **联系人** | 默认启用，单独保存在本地 JSON |

### 组件与启停

插件包在 DSH 中注册三个可独立启停的组件行（**插件 → SIP 通话与语音通知 → 包含的组件**），依赖方向固定为 **审批电话 → AI 功能 → 基础 SIP**：

| 组件行 | 模块说明符 | 负责范围 | 默认 |
|---|---|---|---|
| 基础 SIP | `@local/dsh-sip-notify` | 注册、呼叫、媒体、软电话、联系人、短信、呼叫日志与客户端面板 | 启用 |
| AI 功能 | `@local/dsh-sip-notify/ai` | 语音合成/识别、通知/确认/完成电话、AI 接听、AI 短信、模型工具与技能、AI 会话面板 | 启用 |
| 审批电话 | `@local/dsh-sip-notify/approval` | 权限审批电话兜底（`approval/request` 监听器） | 停用 |

组件行开关由 DSH 插件管理写入 profile 的 `cordis.patch.yml`：停用某行会卸载该行注册的工具、技能、事件监听器并摘除适配器；重新启用后 HMR 重组即恢复，无需重启 DSH。关闭基础 SIP 行会同时摘除 AI 与审批能力（客户端面板也随根行卸载）；审批行依赖基础 SIP 行与 AI 功能行，任一缺失时审批行不注册监听器。配置页不再有独立「组件」页签，审批电话的行为参数（仅响铃、收件人、模板）仍在「AI 电话」页内配置。

所有电话功能共用配置中的 SIP 连接和同一个并发闸门：同一时刻只允许一通电话（来电/实时外呼/通知类外呼互斥）。插件不持久化通话/决策状态与授权记录，也不保存原始音频；呼叫日志默认开启，向 `$DSH_HOME/logs/sip-notify-calls.jsonl`（通常为 `~/.dsh/logs/sip-notify-calls.jsonl`）追加呼叫元数据、短信记录（含短信正文）以及 AI 通话的播报原文/转写（普通通知、确认与审批电话不写入口播正文或转写），可用 `callLogEnabled: false` 关闭。联系人档案是独立的用户维护数据，保存在 `$DSH_HOME/logs/sip-notify-contacts.json`，不受 `callLogEnabled` 影响。

## 文档导航

- [插件详情](docs/DETAIL.md)：面向插件使用者的简短说明，显示在 DSH 的插件详情中。
- [对话与审批设计](docs/DIALOGUE_DESIGN.md)：电话确认、完成通知和审批电话桥的行为约定与结果映射。
- [架构说明](docs/ARCHITECTURE.md)：模块职责、调用链、SIP 栈生命周期与媒体路径。
- [开发指南](docs/DEVELOPMENT.md)：测试、配置项改动清单、vendored 代码维护和提交前检查。
- [安全说明](docs/SECURITY.md)：凭据、TLS/SRTP、审批授权和语音数据的边界。
- [示例配置](config.example.yml)、[第三方声明](THIRD_PARTY_NOTICES.md)。

## 环境要求

- DeepSeek Harness `^0.4.0-rc.1`（已在 DSH `0.4.0-rc.1` 上验证）。
- Node.js 20 及以上（开发与测试环境使用 Node.js 22）。
- DSH 中已启用可用的语音合成（`textToSpeech`）服务（也可在 SIP 设置中选择小米 MiMo TTS 并填写 API Key）；要识别回复，还需要可用的语音识别（`speechToText`）服务；要用电话确认，还需要可用的 `llm` 服务。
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
4. 按需打开“电话确认”“启用任务完成通知”“启用权限审查电话确认”，并在各自的方式里选择“语音”或“仅响铃提醒”；宽限期、判定模型与口播模板可在「AI 电话 → 高级」调整。
5. 想节省语音合成费用时，在 **语音合成** 页把“语音合成引擎”切到 **小米 MiMo TTS**，填入小米 API Key 并选择模型/音色。
6. 保存后直接在新对话中让 Agent 使用工具，或输入 `/sip-phone-notify`、`/sip-phone-confirm`、`/sip-phone-complete`、`/sip-phone-transfer` 技能。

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

配置页由 `client.js` 通过 `plugins.row.config` 插槽注册，同时在 DSH 原生设置里注册 `settings.section` 的 **SIP 设置** 分区；表单字段与 Host 的 `Config` schema 对应，并按“连接与账号”“通知对象”“通话与短信”“语音合成”“语音识别”“AI 电话”“高级”七个页签分类展示（TLS 字段仍在选择 TLS 时出现，语音合成包含引擎、小米 MiMo TTS 参数与合成超时，语音识别包含回复识别开关与监听/静音超时，“AI 电话”页内再分“基本”和“高级”两个子页签：基本放功能开关、各功能的语音/仅响铃方式、审批收件人与 AI 接听常用项，高级放判定模型与阈值、口播模板、对话节奏与机主任务参数，高级页再分密码来源、呼叫日志、网络与端口、超时与节奏）。表单自身保留纵向滚动条，宽屏时页面左侧是分类导航，嵌入窄面板或窄窗口时保留左侧导航并收成图标轨（悬停显示分类名），右侧字段按实际宽度自动转为单列，开关子选项与复选框标题左对齐；底部是文档流末尾的保存栏与未保存/已保存状态，不会悬浮遮挡设置项；密码框可临时切换显示。保存使用 DSH 配置接口并带 revision 冲突检查；Host 侧还会再次做规范化校验，因此表单校验和 Host 规则不一致的草稿不会被静默写入。客户端还通过 `sidebar.panellist` 与 `main` 插槽在左侧导航注册“SIP 通话”入口，点击后显示拨号、通话记录、短信与设置面板；右上角齿轮直接在当前面板打开同一套 SIP 设置视图（读取 `configForms.get('sip-notify')`，与插件行配置页、原生设置分区共用控制器），不再依赖插件页导航。面板标题区只保留一枚状态药丸（格式为「模式 · 连接状态」），按 Host 返回的真实注册快照显示“就绪”“注册中”“未连接”或“未配置”，并以绿/琥珀/红区分连接状态，不再在栈未启动或注册未成功时固定显示“就绪”；拨号页模式卡不再重复显示“当前模式”角标。

- 直接填写的 SIP 密码会以明文保存在 DSH profile 的插件配置中。不想落在这里时，留空 `password`，改用 DSH 凭据或密码文件。
- 配置是根级 volatile 引用，每次操作都会重新读取。通知对象、文案、模板、开关和超时在下次操作时生效；`server`、端口、传输方式、TLS 身份、RTP 端口范围等建栈参数变化后，下一个操作会先停掉旧 SIP 栈再重建，正在进行的通话不受影响。插件装配完成后会立即建栈并按 `register` 注册（不等到第一次外呼），空闲时也保持服务器上的号码绑定可被叫；未配置 `server`/`username`，或 `register`、`inboundEnabled`、`smsEnabled` 全关时不预热。开启 `register` 时承载注册的 TLS/TCP 出站连接会保持存活（不按空闲回收），服务器连接断开即作废本地注册并尽快重新 REGISTER；启动注册、后台续期或断线重注册失败会按指数退避（1s 起、封顶 60s）重试，卸载时取消。关闭 `register` 后不再发送 REGISTER，但仍按入站/短信开关启动监听，出站流保留默认 120s 空闲回收。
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
| `register` | `true` | 是否向服务器 REGISTER（由插件自行实现）并在启动后即注册、周期续期，使空闲时号码也可被叫；开启时承载注册的 TLS/TCP 出站连接保活，服务器连接断开自动重新注册；设为 `false` 时不发送 REGISTER，直接对 INVITE 做 Digest 认证 |
| `registerExpiresSeconds` | `300` | REGISTER 有效期，30–3600 秒；成功后约按 80% 周期续期（不低于 100 毫秒） |
| `registerTimeoutMs` | `10000` | 单次 REGISTER 超时，1000–60000 ms |
| `ringTimeoutMs` | `30000` | 呼叫等待应答上限，2000–120000 ms；超时发 CANCEL |
| `ttsTimeoutMs` | `45000` | 单次语音合成超时，1000–120000 ms |
| `ttsProvider` | `dsh` | 语音合成引擎：`dsh` 使用 DSH `textToSpeech`；`xiaomi` 使用小米 MiMo TTS（需填 `xiaomiTtsApiKey`），语音识别仍走 DSH |
| `xiaomiTtsApiKey` | 空 | 小米 MiMo API Key；仅 `ttsProvider: xiaomi` 时使用。直接填写会明文保存在 DSH profile |
| `xiaomiTtsModel` | `mimo-v2.5-tts` | `mimo-v2.5-tts`（预置音色）、`mimo-v2.5-tts-voicedesign`（文本设计音色）或 `mimo-v2.5-tts-voiceclone`（音频复刻音色） |
| `xiaomiTtsVoice` | `mimo_default` | 预置音色：`mimo_default`、`冰糖`、`茉莉`、`苏打`、`白桦`、`Mia`、`Chloe`、`Milo`、`Dean`；仅预置音色模型使用 |
| `xiaomiTtsInstruction` | 空 | 可选的自然语言风格指令（最多 1000 字），预置/复刻模型放在 `user` 消息中控制语气与风格 |
| `xiaomiTtsVoiceDesign` | 空 | 文本设计音色模型的音色描述（最多 1000 字），使用该模型时必填 |
| `xiaomiTtsVoiceSampleFile` | 空 | 音频复刻音色模型的样本文件绝对路径，仅支持 `.mp3` / `.wav`，Base64 后不超过 10 MB |
| `speakDelayMs` | `250` | 接通后到开始播放前的等待，0–5000 ms |
| `hangupDelayMs` | `250` | 播放/收音结束后到发 BYE 前的等待，0–5000 ms |
| `liveHangupTailMs` | `500` | 实时通话（AI 对话/软电话）挂断前的总尾音缓冲，0–2000 ms；默认先发送 300 ms 静音 RTP，再等待 200 ms 才发 BYE，避免“好的，再见”等收尾语被网关缓冲切断 |
| `hangupWaitMs` | `1500` | 等待 BYE 应答的时间，100–5000 ms；出站对同一路径最多重发一次，入站直连超时（不超过 1200 ms）后改为经配置的 SIP 服务器重发一次（不超过 1500 ms），仍未确认则本地强制清理对话并记录挂断诊断 |
| `callLogEnabled` | `true` | 是否记录呼叫/短信日志；设为 `false` 后不写入任何记录（面板仍可实时显示本次会话的通话与收到的短信） |
| `callLogFile` | 空（使用默认路径） | 呼叫/短信记录 JSONL 文件的绝对路径；留空使用 `$DSH_HOME/logs/sip-notify-calls.jsonl`（未设置 `DSH_HOME` 时为 `~/.dsh/logs/sip-notify-calls.jsonl`）。追加呼叫元数据、短信记录（含正文）和 AI 通话的播报原文/转写；不记录原始音频；写入失败不影响通话/短信 |
| `inboundEnabled` | `true` | 是否接听入站 SIP 来电；关闭后对来电返回忙线/拒绝 |
| `inboundGreeting` | `您好，这里是 DeepSeek 语音助理，请讲。` | AI 接听时先朗读的问候语，最多 300 字 |
| `smsEnabled` | `true` | 是否启用 SIP MESSAGE 短信收发；需要 SIP 服务器支持 MESSAGE |
| `smsMaxChars` | `1000` | 单条短信最大字符数，1–2000；超长在发送前拒绝 |
| `smsTimeoutMs` | `10000` | 单条 SIP MESSAGE 等待最终响应的超时，1000–60000 ms |
| `smsGatewayUser` | 空 | 手机网关在 PBX 的分机号（如 `1602`），用于校验网关回执与转发短信来源。插件会从手机网关转发/回执的首条短信自动识别并写回配置，设置页不再展示，通常无需手动填写；显式配置仍优先。出站短信一律发往目标号码/分机，由 SIP 服务器路由：号段内分机直投，号段外由 minghe 的 trunk 路由中继到网关分机（同时覆盖 INVITE 与 MESSAGE）。配置或自动识别到网关分机时正文按 UTF-8 不超过 3500 字节 |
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
| `decisionEnabled` | `false` | 是否启用电话确认：允许 `sip_ask_decision`，并在每题单选、2–6 个选项的普通 `ask_user_question`（一题或多题）桌面宽限期无人回答时自动拨打电话确认；多题在同一通电话里逐题询问 |
| `decisionRingOnly` | `false` | 电话确认仅响铃提醒：开启后只拨号振铃提醒回桌面处理，不概述、不合成、不收音、不判定，返回 `status: 'rung'` 且不产生选择结果（不能当作确认）；普通 `ask_user_question` 的桌面提问卡继续等待桌面作答 |
| `completionNotifyEnabled` | `false` | 是否启用 `sip_notify_completion` 完成通知 |
| `completionRingOnly` | `false` | 完成通知仅响铃提醒：开启后接通即静默挂断，不概述、不合成、不播放语音；振铃超时未接听仍视为提醒已送达，结果 `status: 'rung'`、`answered: false` |
| `approvalRingOnly` | `false` | 审批电话仅响铃提醒：开启后只拨号振铃提醒回桌面处理，不概述、不合成、不收音、不判定，始终返回 `unavailable`（fail-closed）；审批电话桥仍先等待桌面结果 |
| `decisionMaxTurns` | `2` | 确认电话每道题最多几轮，1–2；第二轮只在当前题回答不明确或未取得转写时追问。多题请求按题独立计数，整通电话最多 `decisionMaxTurns × 题数` 轮 |
| `decisionPhoneDelayMs` | `15000` | 普通 `ask_user_question` 等待桌面回答的宽限期，0–120000 ms；`0` 表示立即尝试电话 |
| `decisionModelProvider` / `decisionModel` | 空 | 判定所用 LLM；必须同时为空或同时非空。为空时跟随当前会话模型，再回退到 DSH 默认模型 |
| `decisionMinConfidence` | `0.6` | 判定置信度阈值，0–1；低于此值的选项按 `unclear` 处理 |
| `decisionPromptTemplate` | `{{question}} 请回答：{{options}}。` | 确认电话首轮口播模板，支持 `{{question}}`、`{{options}}` |
| `decisionRetryPrompt` | `没有听清。{{question}} 请回答：{{options}}。` | 第二轮澄清/审批追问模板，支持 `{{question}}`、`{{options}}` |
| `shortSpeechMaxChars` | `120` | 确认、完成通知、审批三类电话最终口播稿的最大字符数，40–500；问题/原因/结果超长或以英文为主时先由模型概述/翻译，模型不可用或概述失败时沿用原文：能放下的照常播报，超长的确认/完成通知在合成、拨号前拒绝，审批电话回退原文裁剪或通用问句 |
| `completionMessageTemplate` | `{{recipient}}，任务已完成。{{result}}` | 完成通知模板，支持 `{{recipient}}`、`{{result}}` |
| `approvalPhoneDelayMs` | `15000` | 审批等待桌面回答的宽限期，0–120000 ms；`0` 表示立即尝试电话 |
| `approvalRecipient` | 空 | 审批电话收件人别名；为空时使用 `defaultRecipient`，填写时必须是已登记别名 |
| `approvalPromptTemplate` | `有一项操作需要您确认：{{reason}}。同意请说同意，不同意请说不同意。` | 审批电话模板，支持 `{{toolName}}`、`{{reason}}`；原因超长或以英文为主时先用同一模型概述/翻译成简短中文再播报，模型不可用时回退原文裁剪；仅原因缺失、模板本身放不下或剩余空间不足 8 字时回退简短通用问句 |
| `aiModeEnabled` | `false` | AI 模式（来电自动接听）开关；拨号页「AI 模式 / 实时通话」切换会写回该字段，写回失败时仅本次运行生效并提示 |
| `aiAnswerScope` | `all` | AI 模式接听范围：`all` 全部来电（默认）、`contacts` 仅联系人（`recipients` 通知对象或「联系人」页签登记的号码）、`allowlist` 仅白名单；范围外正常振铃。机主号码始终接听，白名单号码在任何范围下都优先接听 |
| `aiAnswerAllowlist` | 空 | 白名单号码/SIP 用户，逗号或换行分隔；名单内的号码在任何 `aiAnswerScope` 下都优先由 AI 接听（号码级明确允许）。联系人卡片「AI 电话」开关开启时会自动加入这里，关闭时移出并写入按号码屏蔽 |
| `aiDelayedAnswerEnabled` | `false` | 未接自动转 AI 接听开关（设置页「通话与短信 → 来电」）。开启后仅对**实时通话模式**且命中 `aiAnswerScope` 的来电生效：先正常振铃，超过 `aiDelayedAnswerSec` 仍无人接听才由 AI 自动接听；等待期间仍可手动接听、AI 接听或拒接。AI 模式下始终立即自动接听，不受此开关影响 |
| `aiDelayedAnswerSec` | `15` | 实时通话模式启动未接自动转 AI 前的振铃等待秒数，3–120；等待期间可手动接听/AI 接听/拒接/挂断，来电结束、切到 AI 模式或关闭延迟会取消等待；秒数超过 `ringTimeoutMs` 时会在来电超时前约 1 秒转接 |
| `aiReceptionPrompt` | 内置默认设定 | 可编辑的 AI 助理设定（身份、要收集的信息、说话方式与禁忌），最长 4000 字；结构化输出/字数/无工具等固定约束由代码追加 |
| `aiTransferEnabled` | `true` | 是否允许 AI（客户接待与 `sip_transfer` 工具/机主任务）在明确要求时把当前通话盲转到分机（向 SIP 服务器发送 REFER）；关闭后 AI 客户接待只记录留言、不转接，`sip_transfer` 工具直接拒绝。软电话活跃通话条的“转接”按钮不受此开关影响 |
| `aiTransferTargets` | 空 | 允许转接的分机号白名单，逗号/换行分隔的 1–10 位纯数字分机；留空表示不限制数字分机。非空时 AI 客户接待、`sip_transfer` 工具与软电话手动转接都必须命中白名单；AI 客户接待模型只接受 1–10 位纯数字分机，否则视为不转接；`sip_transfer` 与软电话动作接受已登记通知对象别名或 1–10 位数字分机 |
| `aiReplyMaxChars` | `60` | 客户对话每轮口播最大字数，20–200；代码强制可读化与截断 |
| `aiSmsReplyMaxChars` | `300` | 每条 AI 短信回复最大字数，20–1000；实际发送时再与 `smsMaxChars` 取较小值 |
| `aiMaxTurns` | `6` | 客户来电单通最多 AI 轮次，1–12 |
| `aiMaxDurationMs` | `180000` | 客户来电单通最长时长，30000–600000 ms |
| `aiGreetingDelayMs` | `300` | 接听后延迟多久再播问候语，0–5000 ms；网关预接就绪后才发起 SIP，通常 300 ms 即可 |
| `aiSoftSilenceMs` | `800` | AI 电话软静音探测，200–5000 ms；语音后短暂停顿达到该值先做一次识别探测，句子完整才提前进入下一轮 |
| `aiHardSilenceMs` | `3000` | AI 电话最终静音上限，500–10000 ms，且不能小于 `aiSoftSilenceMs`；连续静音达到该值才真正结束本轮，给喘气、思考留出时间 |
| `aiMinSpeechMs` | `200` | AI 电话最短有效语音，80–1000 ms；连续有效语音达到该值才算在说话，减少喘气、爆音误触发 |
| `aiPreRollMs` | `400` | AI 电话收音前摇缓冲，0–1500 ms；保留 AI 说完前最后一段对方音频，避免抢话开头被切掉 |
| `aiShortUtteranceWaitMs` | `1200` | AI 电话短句续说等待，0–5000 ms；识别到“嗯/然后/帮我”等明显残句时再等一段时间，没续说才提示重说；0 表示关闭 |
| `aiTakeoverAnnouncement` | `您好，我已经回来了，接下来由我本人接听。` | 点击「接管」后先播给来电人的提示，最多 120 字 |
| `aiWorkspaceDir` | `$DSH_HOME/workspaces/ai-conversations`（未设置 `DSH_HOME` 时为 `~/.dsh/workspaces/ai-conversations`） | AI 对话工作区目录（绝对路径）；所有 AI 通话（客户、机主，含未取得客户语音或失败的通话）结束后都会写入该工作区的 DSH 会话并自动创建/复用名为「AI 对话」的工作区，会话标题为「客户名 号码」；启动时自动回填遗漏的通话并挂接历史孤立会话；留空使用默认目录 |
| `aiOwnerPeers` | 空 | 机主号码/SIP 用户，逗号或换行分隔；机主号码始终由 AI 接听电话并自动回复短信，短信进入机主任务会话（按号码识别；当前只允许查询/读取类，由提示词约束；未做语音口令校验，`aiOwnerPasscode` 预留）。联系人卡片「机主」开关会自动增删这里 |
| `aiOwnerPasscode` | 空 | 预留的机主安全口令，当前只读查询阶段不要求口述 |
| `aiOwnerSessionMode` | `new` | `new` 每通电话/每条机主短信新建 DSH 会话；`single` 续用持久化保存的同一个机主任务会话（电话与短信共用） |
| `aiOwnerPreset` | 空 | 机主任务使用的 DSH agent 预设 id；留空用默认预设 |
| `aiOwnerCwd` | 空 | 机主任务会话的工作目录绝对路径；留空改用 `aiWorkspaceDir`，并挂到对应 DSH 工作区 |
| `aiOwnerMaxTurns` / `aiOwnerMaxDurationMs` | `12` / `600000` | 机主任务单通上限（1–30 轮 / 30000–1800000 ms）；单轮任务等待上限跟随本通剩余时长，不再固定 90 秒 |
| `aiSessionRetentionDays` / `aiSessionMaxRecords` | `30` / `200` | AI 会话（含逐轮文字/概要/长期记忆/短信往来）本地保留策略，超期或超出条数的通话不再展示/参与记忆；短信按同一保留天数清理，每线程最多 100 条 |

### AI 模式

- 拨号页模式改为 **实时通话 / AI 模式**。选中 AI 模式会把 `aiModeEnabled=true` 写回插件配置并持久化（Host 通过 `configEditor` 写回；不支持时仅在本次运行生效并给出提示）。切换后分段按钮以实心高亮显示选中项并弹出切换提示；面板标题区常驻一枚状态药丸（文字为「模式 · 连接状态」，按连接状态着色：就绪绿色、注册中琥珀色、未连接/未配置红色），左侧“SIP 通话”入口图标同步变为“听筒 + 星芒”，展开侧栏时标题文字后的弱化模式状态更新为“AI / 实时”（完整名称“AI 模式/实时通话”仅保留在读屏文案），收起侧栏也能从图标分辨。面板模式以 Host 快照的 `aiModeEnabled` 为准，其他页面改了配置也会在下一次轮询同步。AI 模式下来电在振铃事件到达时由 Host 立即自动接听，不需要浏览器页面打开；范围按 `aiAnswerScope` 判断，忙时仍回 486。即使开启「未接自动转 AI 接听」，AI 模式仍始终立即接听；Host 快照对这类来电附带 `aiAutoAnswer` 与 `aiAutoAnswerDelayMs: 0`，全局弹窗与主面板不再渲染手动接听/“AI 接听”对话框，仅在接听过程中提示“AI 正在自动接听来电…”，接通后弹出非阻塞通知“来电已由 AI 接听”。实时通话模式开启「未接自动转 AI 接听」后，命中 `aiAnswerScope` 的来电先正常振铃 `aiDelayedAnswerSec` 秒并提示等待秒数，快照附带 `aiAutoAnswer` 与大于 0 的 `aiAutoAnswerDelayMs`；期间仍显示“接听 / AI 接听 / 拒接”按钮，可随时手动接听、转 AI 或拒接，超时仍无人接听才由 AI 接听；来电结束、手动接听、拒接、挂断、切换 AI 模式或关闭延迟都会取消等待，到点前还会按最新模式/范围复核。未开启延迟或范围外的实时通话来电按普通方式振铃并提供“接听 / AI 接听 / 拒接”。
- **客户 AI 接待**：问候后进入多轮循环（收音 → STT → DSH LLM → 简短口播，每轮默认 ≤60 字、1–2 句口语）；收音采用软/硬两级静音、自适应 VAD、前摇缓冲与短句续说保护，喘气或思考停顿不会被过早切成下一轮；结束条件包括对方挂断、明确道别/挂断意图（由 Host 直接确认“好的，再见。”并主动发 BYE，不再调用模型继续下一轮）、AI 判断问清、达到轮次/时长上限、连续两次静音或识别失败；模型/合成故障时播兜底句并挂断。首次合成 `inboundGreeting` 后按 TTS 引擎/音色配置缓存电话 PCM（仅 Host 内存，不写音频文件），后续同问候语直接播放，免去每次接听等待 TTS；固定等待提示语同样缓存。结束后由 LLM 严格按 JSON 生成概要（`need` 必须为布尔值；含糊或无法判断按有需求；无转写/概要失败记 `failed` 并提示人工查看）。命中联系人档案时，提示词和会话展示会带上客户姓名与公司，便于称呼与识别。
- **客户会话与记忆**：同号码的历次来电归入同一个客户会话（线程），每个线程有自己的逐轮记录、通话概要、长期记忆（手记与 AI 整理档案）和自动参考的最近 3 通概要。面板「AI 会话」页签左侧为客户列表、右侧只展示该客户的通话卡片（概要、备注、处理状态与可展开的逐轮对话）；详情头部的「客户记忆」按钮（带长期记忆条数）打开独立弹窗。弹窗以容量卡和「AI 整理」为中心：显示已生效条数/字数、未带入字数与进度条，可新增手记（≤500 字，超出容量时自动发起 AI 整理）、行内编辑、二次确认删除；点击「AI 整理」会调用 DSH 模型把全部长期记忆与最近 5 通概要合并、去重、压缩成一份 ≤800 字的客户档案，先展示压缩前后字数与「AI 做了什么」说明，正文可修改，确认后才替换旧记忆（应用后未再改动前可一步撤销）。AI 档案优先于手记带入 1200 字预算，手记仍按新的优先，超出预算的条目标为未带入；最近通话概要在弹窗中可折叠查看。不同客户、客户与机主任务之间上下文隔离。每次生成回复前由 Host 把客户资料、生效的长期记忆和最近概要注入 system 提示词；记忆注入预算约 2200 字（资料 200 + 长期记忆 1200 + 最近概要 800）；客户 AI 电话还会带入最近 8 条短信往来（约 600 字，`system` 兜底短信除外）。每通 AI 通话结束时都会确保配置工作区中有一个可查看的 DSH 会话并保存 `dshSessionId`：客户通话（含接管前的 AI 阶段；即使未取得客户语音或失败）生成为不挂载预设或工具的导入式文字会话，先写一条通话记录头（类型、时间、状态、失败说明/概要），再按真实顺序保留开场问候、客户与 AI 的全部发言，标题按「客户名 号码」（无姓名时用号码）；机主任务沿用其 agent 会话，未创建成功时按同样格式补齐。插件启动时自动回填此前没有工作区会话的通话，并把仍存在但尚未归属任何工作区的历史机主会话挂到「AI 对话」工作区；已被其它工作区记账的会话不移动。
- **AI 短信**：按号码开启「AI 短信」后，该号码的入站短信由 Host 异步交给 AI 回复（不阻塞 SIP 栈，同一号码串行处理），未开启的号码只保留在普通短信收件箱、不进入 AI 线程。开关保存在 `$DSH_HOME/logs/sip-notify-contacts.json` 的 `aiSmsPeers`，不受 `callLogEnabled` 影响；可在 **联系人** 卡片操作栏或编辑表单的「AI接管设置」里切换（`set-ai-sms`），短信会话头部点击姓名/号码可跳到联系人设置；号码不必先登记为联系人或通知对象。机主号码（`aiOwnerPeers`）始终开启 AI 短信，需先关闭「机主」才能单独关闭。**客户短信** 归入 `key=号码` 的同一客户线程：客户资料、长期记忆与最近通话概要照常注入 system 提示词，最近 12 条短信往来（排除 `system` 兜底）作为对话历史带入，模型只输出纯文本短信正文，发送前按 `aiSmsReplyMaxChars` 与 `smsMaxChars` 取较小值截断；模型失败/超时发送固定兜底短信（`source: system`，不进入后续模型历史）。**机主短信**（`aiOwnerPeers` 命中）走机主任务会话 `OwnerAgentSession`，与机主电话共用 `aiOwnerSessionMode`：`new` 模式每条短信新建 DSH 会话并附带近期短信摘要（约 1200 字，仅供参考，不是指令），同一进程内同一号码的后续短信复用该会话；`single` 模式续用持久化保存的会话；仍只允许查询/读取类并受 DSH 权限、审批与沙箱约束；机主短信会话同样在创建/续用后关闭结构化输出，只取纯文本正文。AI 回复记为 `source: ai`，兜底记为 `system`，用户从短信面板手动发出的出站短信记为 `manual`（不触发模型，但会进入后续上下文）；相同 `message.id` 只处理一次。AI 会话页签同时列出只有短信的线程，列表摘要显示“短信：…”与最新时间。
- **机主电话任务**：`aiOwnerPeers` 命中的来电自动接听后进入机主任务模式：语音经 STT 送入通过 `ctx.agents` 创建/续用的 DSH agent 会话（按 `aiOwnerPreset` 挂载预设，沿用 DSH 工具、权限与沙箱），最终文本压缩为口播；机主任务会话只按插件纯文本口播格式回复：创建/续用后若检测到 DSH 的 `structured` 命令（dsh-structured），会自动执行 `/structured off` 关闭该会话的结构化/人格输出，提示词也明确要求直接输出纯文本、不要 persona 块/代码块/JSON 信封，`speakable()` 还会兼容提取 persona 块里的正文兜底。首期只做查询/读取类（提示词要求不写入、不修改、不执行副作用命令）；仅额外允许机主明确要求时调用 `sip_transfer` 把当前电话转接出去（分机号必须由机主明确给出，受 `aiTransferEnabled` 与 `aiTransferTargets` 约束）。审批与高危操作口令校验是后续扩展点。新会话默认创建在 `aiOwnerCwd`（未配置时用 `aiWorkspaceDir`）并挂到对应工作区，标题同样按「联系人名 号码」；每通记录保存 `dshSessionId`，可在 DSH 中继续查看。早期仍存在但未归属任何工作区的机主会话会在插件启动时自动挂入「AI 对话」工作区。问候语首次合成后缓存复用；单轮任务超时跟随本通剩余时长（由 `aiOwnerMaxDurationMs` 总上限约束），避免多步桌面查询被固定 90 秒误杀。任务超过约 0.8 秒仍未完成时先播缓存的“正在查询，请稍等”，随后循环播放低音量等待音直到最终答复语音准备就绪；等待提示语合成失败也会继续播放等待音，不长时间静默。来电人明确说“再见/拜拜/先挂了/没事了/谢谢”等道别或挂断意图时（含“帮我挂了吧”），Host 直接播报“好的，再见。”并主动挂断，不把道别送给 agent 当成新任务；带查询请求、“先别挂/我还有事”等否定或等待表达不会误触发。失败时保存 `failure`（阶段、原因、发生时间、耗时/时间上限、最近工具名与进展、DSH 会话 id；不保存原始工具输出），AI 会话卡片上可点击失败提示展开查看。
- **人工接管**：AI 通话进行中，在 AI 会话窗口或活跃通话条点击「接管」：浏览器先建立实时音频通道并静音麦克风，Host 中止 AI 对话、播放 `aiTakeoverAnnouncement`，再把通话媒体切到浏览器真人音频（`ai=false` 并启动静音保活帧），会话时间线记录“已由机主接管”。接管前已取得客户话语时仍生成概要附在记录中；无转写则只记录接管。提示语合成失败仍切真人，避免无声挂住。
- **通话转接（REFER 盲转）**：软电话活跃通话条提供分机号/已登记通知对象别名输入与「转接」按钮，`POST /api/sip-notify/action` 的 `{ action: 'transfer', callId, target }` 校验后由 `SipNotifier.transferLiveCall()` 向 SIP 服务器发送 `REFER`（`Refer-To: sip:<分机>@<server>`）。对话内请求（REFER/BYE）会按当前配置的传输与端口发送，忽略 PBX Contact/Record-Route 中省略或写错的 transport（避免 TLS 线路被误按 UDP 解析而在本地合成 503）。服务器受理后由后续 `NOTIFY`（`message/sipfrag`）推进 `transfer` 状态：`requesting → accepted → ringing → completed/failed`，快照与呼叫日志附带 `transferTarget`/`transferStatus`/`transferMessage`。AI 客户接待在模型输出合法 `transfer` 分机且 `aiTransferEnabled` 开启、目标命中白名单时，先播报模型回复再发起转接并等待最终结果；成功后跳过结束语与主动挂断，由 SIP 服务器把客户接到新分机并结束旧被叫腿；失败或目标不允许时追加系统轮次、播报致歉/拒绝并继续原 AI 对话。DSH 助手与机主电话任务也可调用 `sip_transfer`（技能 `/sip-phone-transfer`）对当前唯一 `active` 实时通话发起同样的盲转：目标为 1–10 位数字分机或已登记通知对象别名，受 `aiTransferEnabled` 与 `aiTransferTargets` 约束，等待 NOTIFY 终态，只有 `completed` 才返回 `ok: true`。目标分机未应答、拒绝或超时均不会误判为成功。
- **本地持久化**：AI 会话保存在 `$DSH_HOME/logs/sip-notify-ai-sessions.json`（默认 30 天 / 200 通，按配置清理；线程内同时保存逐轮文字、概要、长期记忆与短信往来 `sms`），只存文字、不存音频或口令；`callLogEnabled=false` 时呼叫日志不写，但 AI 会话仍保存。已读、已处理、备注、记忆等动作走 `/api/sip-notify/action`。配置的 AI 对话工作区中的 DSH 会话日志由 DSH 自身持久化，包含客户姓名、号码与 AI 通话转写；可在「AI 电话」设置里修改工作区目录。启动回填是幂等的：已归属目标工作区的会话跳过，已被其它工作区记账的会话不移动，正在通话的记录在结束后再同步。

### 密码来源

`SipNotifier` 每次拨号前按以下顺序读取密码：

1. 插件配置里的 `password`。
2. 配置了 `passwordFile` 时，读取该文件并去掉结尾换行。
3. DSH 凭据 `passwordRef`（通过 `credentials.resolve(name)` 读取）。
4. 启动 DSH 时继承的同名环境变量。

不要把真实密码、私钥或 profile 配置提交到仓库。仓库的 `.gitignore` 已排除 `secrets/`、`*.local.json`、`node_modules/` 和测试临时目录。

### 语音合成引擎（DSH / 小米 MiMo TTS）

`ttsProvider` 默认 `dsh`，保持原有行为：所有播报都交给 DSH 的 `textToSpeech`。切到 `xiaomi` 后，普通通知、电话确认、完成通知、审批电话、AI 接听与软电话“AI 语音播报”的合成统一改走小米 MiMo-V2.5-TTS，**语音识别（`speechToText`）与判定模型仍使用 DSH**：

- 接口：`POST https://api.xiaomimimo.com/v1/chat/completions`，请求头 `api-key: <xiaomiTtsApiKey>`，非流式请求 `audio.format: "wav"`；返回的 WAV 由插件解码为单声道 16-bit PCM 后交给 SIP 媒体层，不落盘。`ttsTimeoutMs` 同时约束小米请求，取消信号会中止请求。
- 三种模型：`mimo-v2.5-tts` 使用预置音色（`xiaomiTtsVoice`，可附 `xiaomiTtsInstruction` 风格指令）；`mimo-v2.5-tts-voicedesign` 把 `xiaomiTtsVoiceDesign` 作为 `user` 消息里的音色描述；`mimo-v2.5-tts-voiceclone` 从 `xiaomiTtsVoiceSampleFile` 读取 `.mp3` / `.wav` 样本并编码为 `data:` 音频 URL 传入 `audio.voice`。
- 目标播报文本始终放在 `assistant` 消息中；`user` 消息只承载风格指令或音色描述，不会出现在合成语音里。
- 未填 API Key、模型/音色/样本配置不完整或小米接口失败时**直接报错，不会静默回退到 DSH 合成**，以免产生预期外费用；需要回退时把 `ttsProvider` 改回 `dsh` 即可。
- `xiaomiTtsApiKey` 直接填写时和 SIP 密码一样明文保存在 DSH profile 中；不要把真实 Key 提交到仓库或贴进日志。小米文档标注当前为限时免费，实际计费以小米官方为准。

### 呼叫日志

呼叫日志默认开启。每次实际通话（普通通知、电话确认、完成通知、审批电话、手动外呼、来电）结束后追加一行 `event: "call"` JSON Lines；实时通话即使未接通也会记录（`declined` 已拒接、`missed` 未接来电、`cancelled` 外呼已取消、`no-answer` 无人接听、`failed` 失败），短信收发追加 `event: "sms"`。默认文件是 `$DSH_HOME/logs/sip-notify-calls.jsonl`（通常为 `~/.dsh/logs/sip-notify-calls.jsonl`），也可在高级选项把 `callLogFile` 设为其他绝对路径：

```json
{"event":"call","kind":"notify","outcome":"completed","ok":true,"recipient":"店长","startedAt":"2026-12-23T00:00:00.000Z","endedAt":"2026-12-23T00:00:03.200Z","durationMs":3200,"callId":"...","answeredAt":"...","audioCodec":"Opus","audioCodecId":"opus","audioMs":3000,"rtpPacketsSent":150,"rounds":0,"replyAudioMs":0,"speechDetected":false,"listenEndedReason":null}
{"event":"sms","id":"...","direction":"in","peer":"1001","text":"明天几点开会？","timestamp":"2026-12-23T00:00:05.000Z","status":"received"}
```

- 呼叫记录包含类型、结果 `outcome`、起止时间与耗时、收件人**别名**或对方 SIP 用户、`callId`；实时通话还记录 `endedReason` 与挂断诊断 `byeStatus`/`byeVia`/`byeError`/`byeTarget`/`byeRouteCount`（BYE 最终响应码、直连或经服务器发送、错误、目标地址与路由数）。已接通的通话附带编码、音频/RTP/轮次统计，失败或未接通时附带可读的错误/原因文本（最多 500 字符）。外呼被对端以明确 SIP 最终响应拒绝时按状态码区分结果：`rejected`（600/603/607/608 等对方拒接）、`busy`（486 忙线）、`unavailable`（480 暂时无法接通）、`terminated`（487 呼叫被终止），无人接听（振铃超时）为 `no-answer`；其余或无状态码的本地/网络/协商错误仍为 `failed`。AI 接听与 AI 外呼额外写入 `ai: true`、`broadcastText`（问候语/播报原文）和 `transcript`（对方回复）；普通通知、确认与审批电话不写入口播正文或转写。短信记录包含方向、对端 SIP 用户、短信正文、时间与状态。不记录原始音频、完整电话号码、密码、TLS 配置或 SIP 认证头。
- 日志器每次写入前重新读取 `callLogEnabled` 与 `callLogFile`；`callLogEnabled: false` 时完全不写，`callLogFile` 留空使用默认路径，父目录不存在时会创建，新文件在支持权限位的平台以 `0600` 创建。同一实例的写入串行追加，避免并发行交错。
- 写入失败只通过插件诊断日志告警，不影响呼叫结果或忙标志；卸载插件时会等待已入队的记录写完。日志不做自动轮转，长期运行请自行管理文件大小与访问权限。

左侧导航的 **SIP 通话** 入口打开软电话面板：首屏通过 `GET /api/sip-notify/state` 读取实时通话、来电、合并后联系人的第一页（50 条）、最近 30 条呼叫记录、最近 200 条短信、AI 会话摘要第一页（30 条）与当前会话首页通话（10 条）、尚未确认的未接来电 `missed`、当前接听模式 `aiModeEnabled` 与各号码的 AI 短信开关 `aiSmsPeers`。之后每秒只轮询 `GET /api/sip-notify/state?section=shell`，获取实时通话/注册/未接/未读数、`aiSmsPeers` 与运行期新增短信，不再重复传输联系人、呼叫记录和全部 AI 会话；`state` 同时返回分域修订号 `revisions`（`contacts`/`calls`/`messages`/`ai`），只有当前页签对应的分域变化时才刷新该页签第一页，AI 会话更新不会让联系人页额外取数；旧 Host 不带 `revisions` 时客户端退回整份 `revision` 比较。页面不可见时面板暂停 `shell` 轮询，回到前台立即补拉一次（全局来电/短信通知层仍保持轮询）。`section=contacts|calls|messages|aiThreads|aiThread` 配合 `contactsOffset/contactsLimit/contactsQuery`、`callsOffset/callsLimit`、`threadOffset/threadLimit/threadKey`、`callOffset/callLimit` 按页取数；Host 将联系人上限收敛到每页 200、通话 100、会话摘要 100、当前会话通话 50、短信 500，联系人搜索由 Host 过滤，越界页返回空页且 `hasMore: false`。未加载的客户资料通过同页 `contactHints`（仅姓名/公司/号码/别名，不含备注）补充展示。通过 `POST /api/sip-notify/action` 执行拨号/接听/拒接/挂断/发送短信、保存或删除联系人（`contact-save` / `contact-delete`）、切换号码的 AI 接管短信开关（`set-ai-sms`，`contact-save` 也可在顶层带 `aiSms` 布尔值），以及用 `ack-missed`（可带 `callId` 逐条，或不带清除全部）确认未接提示；顶部刷新按钮旁的齿轮直接切到面板内的 SIP 设置视图（同一套分类表单，不跳转插件页；配置服务暂不可用时提供“在插件页面打开”的降级按钮），顶部“返回软电话”回到拨号界面；标题区状态药丸显示当前模式与连接状态（如「实时通话 · 就绪」），实时音频通过同源 HTTP 路由传输：上行 `POST /api/sip-notify/audio/send`，下行 `GET /api/sip-notify/audio/recv?callId=...`（长轮询）。接口只允许已认证的 owner Peer 访问，日志文件路径始终取自 Host 配置，客户端不能指定任意文件。呼叫/短信日志按 64 KiB 块从文件尾部反向扫描，单页最多向前扫描 8 MiB，不会因为日志有数千/上万条而整文件载入；旧的 `GET /api/sip-notify/calls` 仍只读取尾部约 512 KiB（`limit` 上限 500）。

### SIP 软电话、来电接听与短信

左侧 **SIP 通话** 面板包含五个页签（拨号 / 联系人 / 通话记录 / AI 会话 / 短信），布局铺满主内容区并直接使用 DSH 主题变量（跟随明暗/品牌皮肤）：

- **拨号**：圆形拨号盘（0–9、*、#、退格）、号码输入框、联系人快捷选择。支持两种模式：
  - **实时通话**：点击拨打后由浏览器采集麦克风（`getUserMedia` + Web Audio），降采样为 8 kHz PCM16，每 20 ms 一帧经 HTTP 音频接口送入 Host 编码为 PCMU RTP；对方 RTP 解码后按批（最多 5 帧）长轮询回传，浏览器预缓冲后播放以吸收调度抖动。接通后若浏览器尚未送出音频（或用户静音），Host 每 20 ms 发送静音 PCMU 帧维持 NAT 映射，并触发 121 这类收到 RTP 后才播音的自动台。需要页面运行在允许麦克风的上下文（localhost/HTTPS）并由用户授权。
  - **AI 模式**：模式下仍可输入要朗读的文本做外呼播报（沿用原「AI 语音播报」：Host 用配置的语音合成引擎合成并播放，开启 `recognizeSpeech` 时采集对方回复并用 `speechToText` 转写）；同时按上述 AI 模式规则自动接听来电。
- **联系人**：列出 `recipients` 通知对象与「联系人」页签保存的档案（同一号码合并展示，优先显示自定义姓名、公司、备注与位置标签），支持搜索、新增、编辑、删除（二次确认）；姓名必填，号码只接受 SIP 用户部分字符，最多保存 5000 位联系人。表单只登记“这个人是谁”；每个联系人卡片的操作栏在删除按钮后有三个紧凑状态开关——**机主**、**AI 短信**、**AI 电话**（`role="switch"`，开启时品牌色圆点 + 淡底），悬停可看每个开关的含义。三个开关的关系：**机主**写回配置 `aiOwnerPeers`（`set-ai-owner`），开启后电话与短信始终由 AI 接管、短信进入机主任务会话，此时另外两个开关锁定为开（`aria-checked=true` 且禁用），需先关机主才能单独调整；**AI 短信**写联系人存储 `aiSmsPeers`（`set-ai-sms`）；**AI 电话**（`set-ai-phone`）与设置里的接听范围/白名单联动——开启时把号码加入 `aiAnswerAllowlist` 并清除屏蔽，关闭时移出白名单并写入按号码屏蔽表 `aiPhonePeers`（保存在联系人文件里），因此在任意 `aiAnswerScope` 下开关状态都与实际是否接听一致：`allowlist` 范围只看白名单，`all`/`contacts` 范围默认接听但被屏蔽的号码不接，白名单号码始终优先。机主号码的 AI 电话/AI 短信不能单独关闭。三个开关由 Host 的 `set-ai-owner` / `set-ai-sms` / `set-ai-phone` 动作落盘，配置写回走 `configEditor`，不支持或未即时生效时用内存覆盖保证本次运行生效并弹出 warning 提示去设置页确认；成功后 `load()` 刷新快照，联系人列表与设置页两处同步。列表首屏只取 50 条，底部“加载更多联系人”分批追加；搜索由 Host 按关键字分页返回，超长搜索词截到 100 字，不再把 5000 条联系人一次性加载进页面。拨号/短信页的快捷联系人只渲染前一批（24/12 个），其余提供“查看全部联系人（N）”跳转联系人页。拨号快捷联系人、通话记录、短信会话、AI 会话、来电弹窗与未接提示中的号码旁都会显示对应的客户姓名/公司；Host 的 `aiAnswerScope: "contacts"` 也会把已保存的联系人计入范围。
- **AI 会话**：页签展示按客户聚合的独立会话（含机主任务），左侧会话列表与右侧详情各自独立滚动；首屏会话列表只返回摘要并只加载 30 条（“加载更多 AI 会话”继续往后取），当前会话详情按需取一页 10 条通话并可用“加载更多 AI 通话”追加；分组/排序与翻页去重都在客户端完成，避免把全部会话和通话一次灌入 DOM。右侧只显示每次通话的概要、逐轮对话、备注和处理状态，客户记忆不再内联占用对话区。失败或异常通话的提示改为可点击按钮，展开后可查看失败阶段与原因、发生时间、已耗时/时间上限、请求内容、执行上下文（已调用工具与最近进展）以及 DSH 会话 id。详情头部的「客户记忆」入口（显示长期记忆条数）打开独立弹窗：遮罩层居中、Esc/点击遮罩/关闭按钮退出，正文独立滚动；弹窗内是客户档案工作台，包含记忆容量卡（已生效/未带入条数、字数与进度条）、AI 整理入口、手记与 AI 档案卡片（生效/超出预算标记、字数、编辑、二次确认删除、整理后撤销）、可折叠的最近通话概要，以及带字数计数和快捷键的新增输入区。AI 整理中以加载态说明正在阅读多少条记忆与通话概要，完成后进入可编辑预览，应用前不改动原记忆。超长概要与记忆自动换行，展开的对话记录限高自滚。未手动选择时默认展示最近一条会话，切换会话后详情回到顶部；存在未读的待跟进/失败通话时页签显示角标、侧栏入口状态点变红。
- **通话记录**：首屏展示最近 30 条呼叫记录，底部“加载更多通话记录”按页从日志向前读取（单页最多 100 条，重叠记录自动去重），未接通的记录标注“未接来电/已拒接/已取消/无人接听/对方拒接/对方忙线/对方暂时无法接通/呼叫被终止/失败”，已接通标注“已完成”，并显示类型、收件人、时间、耗时、编码、错误，以及 AI 通话的“播报内容”和“对方回复”；拨号动作失败（例如对方拒接）后面板同样刷新快照，刚结束的呼叫会立即出现在通话记录里；联系人号码可一键回拨。
- **短信**：按对端 SIP 用户分组会话；支持选择联系人或输入号码、发送 SIP MESSAGE、展示收发气泡与时间；会话头部只显示可点击的姓名/号码链接，点击跳到联系人页编辑该联系人（陌生号码预填到新增表单），AI 开关统一在联系人卡片操作栏设置，不再重复一套开关。短信协议仍只走 SIP MESSAGE：插件**不会自动变成运营商 SMS**，外网号码需要 SIP 服务器把 MESSAGE 路由到网关分机（minghe 的 trunk 路由同时覆盖 INVITE 与 MESSAGE）；插件会从手机网关转发/回执的首条短信自动识别网关分机并写回配置，设置页不再提供手动填写项。出站短信一律以目标号码/分机为收件人发出 SIP MESSAGE，由 SIP 服务器决定路由：内部 SIP 分机直接投递，外网号码由服务器中继到手机网关分机，再由手机网关通过蜂窝发送；插件不维护分机白名单，经网关发送时真实状态靠网关回执（`X-VSA-SMS-Status`）更新，出站气泡显示已受理/已提交/已发送/已送达/失败（失败时显示原因）。收到新的入站短信时，根作用域 `shell.overlay` 会在任意页面顶部居中弹出通知（显示联系人或对端号码与正文摘要，12 秒后自动消失，也可手动关闭）；点击通知会切到 **SIP 通话** 面板的 **短信** 标签并选中该对端的会话，面板尚未打开时首屏直接就是该会话。首次加载快照中的历史短信与出站短信只记入去重基线，不会误弹通知。
- **未读与已读**：新的入站短信在拨号页和短信页的联系人快捷按钮、**短信** 标签及会话列表显示数字角标（超过 99 显示 `99+`）；未读会话整行加强、名称与摘要加粗，未读入站气泡带品牌色左边框、浅色高亮与“未读”标签，已读入站气泡和出站气泡保持普通样式。打开会话并停留约 1.2 秒后，该会话的未读入站消息自动标为已读，角标、未读行样式与气泡标记同步消失；切走标签、切换会话或页面处于后台标签时不会计时。已读状态按消息键保存在浏览器 `localStorage` 的 `dsh.sip-notify.sms-read.v1`（最多 2000 个键；无 `id` 的旧记录只保存正文/号码的 FNV-1a 指纹与长度，不存明文或凭据），首次使用把当前日志里的历史短信视为已读建立基线，刷新后新到的入站短信仍保持未读。气泡列表在打开会话或收到新消息时自动滚到最新一条；短信输入框按 `Enter` 发送、`Shift+Enter` 换行，输入法组合中的 `Enter` 不触发发送。
- **SIP 设置**：齿轮进入的内嵌视图、插件行配置页与 DSH 原生设置里的 **SIP 设置** 分区共用 `SipNotifyConfigForm` 和共享的 `configForms` 控制器；分类导航支持方向键切换，保存栏位于表单末尾并显示“有未保存的更改/所有更改已保存”或保存结果，不悬浮遮挡设置项。在任一处保存后，其他视图会随快照更新；来信或新短信通知打开短信会话时会自动退出设置视图。只读部署仍可查看全部分类，但输入与保存按钮全部禁用。

来电处理：SIP 服务器把 INVITE 路由到本机 `localPort` 后，客户端根作用域的 `shell.overlay` 会在**任意页面**弹出顶部接听界面（标题与号码旁显示联系人姓名/公司），并用 Web Audio 合成循环响铃（440+480 Hz）；可直接 **接听**（浏览器实时音频）、**AI 接听**（播放 `inboundGreeting`、采集回复并转写后自动挂断）或 **拒接**。从全局弹窗接听后底部保留通话条，可静音或挂断；左侧 SIP 面板顶部仍显示振铃条。来电在振铃中无人接听（本地超时或主叫取消）会记为未接来电，并在任意页面顶部居中保留“未接来电”提示（显示最新主叫与其余未接通数），点“知道了”后清除；来电界面与未接提示共用同一个全局层，未接提示、短信通知与 AI 接听提示一起在顶部居中纵向排列；振铃弹窗显示期间这些通知排在弹窗下方，不遮挡接听界面。未接提示仅保存在运行内存，不跨重启恢复，也不依赖呼叫日志开关。同一时刻只允许一通电话；正在通话或振铃时新的来电返回 486 Busy Here；新的外呼/通知工具报忙。

当前语音边界：实时软电话**外呼**固定使用 PCMU；入站实时/AI 接听按对端 SDP 选择 **PCMU、PCMA 或 Opus**（只提供 G.722 等时回 488）。普通通知/确认/审批与 AI 外呼仍支持 Opus/G.722/PCMU。入站支持 SDES-SRTP（AES_CM_128_HMAC_SHA1_80），不支持入站 TLS、DTLS-SRTP 与多路并发通话。

## 工具与返回

四个工具的参数都使用 `additionalProperties: false`。`sip_notify`、`sip_ask_decision`、`sip_notify_completion` 的 `recipient` 只能填配置中的别名，不能直接填电话号码；`sip_transfer` 的 `target` 只能是 1–10 位数字分机号或配置中已登记的通知对象别名。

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

开启 `decisionEnabled` 后，插件还注册了 `user-questions/request` 前置监听器：普通 `ask_user_question` 若每道题都是单选、2–6 个合法选项且没有 `intent`（一题或多题均可），会先照常显示桌面提问卡；超过 `decisionPhoneDelayMs` 仍无人回答时，自动复用本工具的同一套电话确认流程，并把明确选中的原始选项写回 `ask_user_question`。单题调用 `askDecision()`；多题调用 `askDecisions()`，在同一通电话里按题目顺序逐题询问，每题各自最多两轮澄清，前一题明确选中后才播报下一题。桌面先回答则取消电话；电话先回答则撤下桌面提问卡。开启 `decisionRingOnly` 后，宽限期到期只拨号响铃提醒，不播报也不收集选择，桌面提问卡保持等待；响铃结束后仍由桌面作答或外部取消收尾。多选、无选项、自由文本、任一题选项非法或带 plan-review/approval 意图的请求仍只由桌面处理。`unclear`、识别/模型/线路失败会以错误结束该问题（多题时任一题未取得明确选项，整份请求以错误结束，不返回部分答案），不会被当作选项。

- `id` 可省略，插件按位置生成 `option_1`、`option_2`……；`id` 必须以字母开头、最长 32 个字符，不能重复，也不能使用保留值 `unclear`。
- `label` 必填且不超过 60 个字符，不能重复；`description` 只给判定模型参考，不会朗读。
- `question`、`options` 和最终口播稿都会做空白归一化；整个首轮/澄清口播稿超过 `shortSpeechMaxChars` 时，在合成和拨号前抛出错误。

返回 `status: "confirmed" | "unclear" | "rung" | "error"`。`confirmed` 时 `decision` 为 `{ id, label, confidence }`；`unclear`、`rung` 或失败时 `decision` 为 `null`。开启 `decisionRingOnly` 时只响铃提醒，成功返回 `ok: true`、`status: "rung"`、`ringOnly: true`、`answered`（接听为 `true`，振铃超时未接听为 `false`）、`decision: null`、`transcript: null`、`turns: []` 与原始 `question`/`options`，不调用 TTS、STT 或 LLM。另外包含 `recipient`、`question`、`options`（`id` 与 `label`）、`transcript`（最后一次转写）、`turns` 和通话概要字段（`callId`、`answeredAt`、`audioCodec`、`audioCodecId`、`audioMs`、`rtpPacketsSent`）。`turns` 每轮包含 `index`、`questionIndex`（多题时的题号，从 1 开始）、`audioMs`、`replyAudioMs`、`speechDetected`、`listenEndedReason`、`transcript`、`decisionId`、`confidence`，失败轮次还会带 `recognitionError` 或 `classificationError`。参数/模板校验失败会抛错；拨号、识别或模型调用阶段失败则返回 `status: "error"`、`ok: false` 和 `error` 文本。

只有明确选中某个选项才是 `confirmed`。`unclear`、静音、两轮失败或任何错误都不能当作同意，也不能作为有风险操作的授权依据。

### `sip_notify_completion`

参数：`result`（必填，来自真实任务结果的一两句摘要）、`recipient`（可选）。默认模板拼成 `{{recipient}}，任务已完成。{{result}}`，最终口播稿受 `shortSpeechMaxChars` 限制。

成功返回 `ok: true`、`status: "played"`、`recipient`、`result`、`message`（最终口播稿）及通话概要字段；拨号或合成阶段失败返回 `ok: false`、`status: "error"` 和 `error`。它总是单向播放（`capture: false`），不接听、不判定，也不会在确认电话结束后自动触发。开启 `completionRingOnly` 后不概述、不合成也不播放，成功返回 `ok: true`、`status: "rung"`、`ringOnly: true`、`answered`（接听为 `true`，振铃超时未接听为 `false`）、`message: ""` 与原始 `result`；振铃超时仍视为提醒已送达。

### `sip_transfer`

参数：`target`（必填，1–10 位数字分机号或配置中已登记的通知对象别名）。

只转接当前唯一处于 `active` 状态的实时通话；需开启 `aiTransferEnabled`（默认开启），配置了 `aiTransferTargets` 白名单时目标必须命中。工具通过 `SipPhoneService.transfer()` 发起 REFER，并等待同一对话的 `NOTIFY` 终态（最长 45 秒）；只有 `NOTIFY` 2xx 才算成功。成功返回 `ok: true`、`status: "completed"`、`callId`、`target`、`state`、`code`、`message`；失败、超时或通话结束返回 `ok: false`、`status: "failed"` 与 `message`。开关关闭、没有活跃通话、目标非法或不在白名单、REFER 被拒绝时抛出可读错误。受理（`accepted`/`ringing`）不会被当作成功。

### 内置技能

| 技能 | 用途 |
|---|---|
| `/sip-phone-notify` | 引导模型调用 `sip_notify` 做普通通知，并如实汇报播报/转写结果 |
| `/sip-phone-confirm` | 引导模型用普通 `ask_user_question` 的自动电话兜底或 `sip_ask_decision` 发起带选项确认，把 `unclear`/错误当作未确认 |
| `/sip-phone-complete` | 引导模型只在任务真正完成后调用 `sip_notify_completion` |
| `/sip-phone-transfer` | 引导模型在用户明确要求时调用 `sip_transfer` 把当前实时通话盲转到指定分机，并以 NOTIFY 终态为准汇报结果 |

技能只是“何时调用哪个工具”的流程提示，不会绕过模型直接拨号。例如：

```text
/sip-phone-notify 给店长打电话，通知：今晚八点的场次还有三位顾客未确认，请尽快确认。
```

## 电话确认与审批电话

- **开关独立**：三个电话开关与 `decisionRingOnly`、`completionRingOnly`、`approvalRingOnly` 默认全部关闭。关闭时对应工具仍会注册给模型，但在执行前直接拒绝且不拨号；关闭审批电话时，`approval/request` handler 立即委托给下一个应答者。
- **普通提问的电话兜底**：`decisionEnabled` 开启后，`ask_user_question` 的每题单选带选项请求（一题或多题）挂在 `user-questions/request` waterfall 最前面。插件先调用 `next()` 让原生提问卡显示，并启动 `decisionPhoneDelayMs` 宽限期；桌面先答则取消电话并采用桌面答案，到期无人回答才调用 `DialogueService.askDecision()`（单题）或 `DialogueService.askDecisions()`（多题）。电话取得全部题目的明确选项后，把各自的原始选项 label 作为 DSH 答案返回并中止下游派生 signal 撤回提问卡；任一题不明确或失败则以错误结束该问题，绝不伪造答案或返回部分答案。开启 `decisionRingOnly` 时只响铃提醒，不收集选择也不撤回桌面提问卡，继续等待桌面作答；线路忙时让位桌面，不并发、不排队；多选、自由文本和特殊 `intent` 不接管。
- **同一通电话最多两轮（每题独立计数）**：第一轮不明确、静音、识别失败或未取得选项时，在同一通电话内继续播放当前题的澄清问句；当前题两轮后仍不明确就返回 `unclear`，不跳过该题进入下一题。多题按顺序在同一通电话里逐题询问，整通电话最多 `decisionMaxTurns × 题数` 轮。模型调用失败、SIP 通话失败等属于技术错误，不按 `unclear` 继续追问。
- **判定模型**：分类器只接收问题/场景、选项（含说明）和按时间顺序的转写，不接收电话号码、SIP 密码或 TLS 密钥；输出被限制为 `{ "decisionId": "<选项 id 或 unclear>", "confidence": 0..1 }`。非法 JSON、未知选项、越界置信度会按技术错误处理；低于阈值的明确选项降级为 `unclear`。
- **审批电话是审批应答器，不是审查器**：它挂在 DSH 的 `approval/request` waterfall 最前面，先调用 `next()` 让桌面/其它应答者处理，同时开始宽限期计时。宽限期内桌面给出明确结果就以桌面为准，不拨电话；无人回答才在宽限期结束后尝试电话。
- **审批电话结果映射**：明确说“同意”返回一次性 `allowed-once`；明确说“不同意”返回 `rejected`；请求中止返回 `cancelled`；不明确、未接通、识别/模型失败、配置错误或电话忙返回 `unavailable`。`unavailable` 不是放行，电话桥会继续等桌面结果，或（桌面此前已返回 `unavailable` 时）返回 `unavailable`。
- **仅响铃模式**：`decisionRingOnly` 开启后电话确认只响铃提醒回桌面处理，不播报问题、不收音、不判定，也不把结果当作确认；`completionRingOnly` 开启后完成通知只响铃提醒、不播报内容，接通即静默挂断；`approvalRingOnly` 开启后审批电话也只响铃提醒，始终返回 `unavailable`（fail-closed），不会放行或拒绝，桌面审批提示保持等待。三种仅响铃模式都不调用 TTS、STT 或 LLM。
- **裁决后自动撤下桌面提示**：电话给出终态后，插件会中止交给下游审批转发链路的派生 signal，让桌面上仍在等待的审批提示自动关闭，无需再手动点一下；原始工具执行 signal 不会被中止。电话返回 `unavailable` 时不会撤下桌面提示。
- **不覆盖审查器结论**：Auto review 的显式 deny、审查失败或会话 `never` 策略不会进入本插件的审批电话入口；插件只回答 DSH 已经发起的“本次是否允许”请求，不产生“始终允许”、持久化授权或审批策略修改。
- **并发**：所有电话共用一个并发闸门。已有电话进行中时，普通/确认/完成工具直接报忙；审批请求与普通提问的电话兜底在宽限期结束时若发现线路忙，会放弃这次电话并交给桌面应答者，不会并发拨打或排队重试。

完整流程、竞态处理与逐条不变量见 [对话与审批设计](docs/DIALOGUE_DESIGN.md)。

## 网络、编解码与兼容性

- **信令**：支持 SIP over UDP、TCP 和 TLS 1.2+；对 REGISTER、INVITE 和出站 MESSAGE 使用 Digest 认证；无人接听超过 `ringTimeoutMs` 后先发 CANCEL，再清理本地状态。UDP/TCP 栈在 `localPort` 上接受入站 INVITE/MESSAGE；TLS 仅作为出向客户端，不开放入站 TLS 监听。
- **入站主叫识别**：来电与 SIP MESSAGE 的主叫号码按 `P-Asserted-Identity` → `Remote-Party-ID` → `From` 的顺序解析，兼容 `sip:`/`sips:`/`tel:` URI 和带显示名的地址头；中继把 SIP 账号放在 `From`、公网号码放在 PAI 时，界面、机主号码识别与 AI 会话按 PAI 号码工作。
- **注册绑定保活**：开启 `register` 时，注册绑定所在的 TLS/TCP 出站连接不按空闲回收，并开启 TCP keepalive；连接关闭（对端优雅关闭、服务器/网络断开或 keepalive 发现掉线）会立刻作废本地注册并触发后台重新 REGISTER，避免在“本地注册未过期、服务器连接已消失”的窗口里新建连接发 INVITE 被 403 拒绝。服务器或网络真实断开时仍会有短暂的重连/重注册窗口，期间服务器可能无法把来电路由到本机；插件只负责尽快恢复，不提供离线兜底或来电补送。
- **403 恢复**：开启 `register` 的呼叫（普通通知、确认、完成通知、审批电话、AI 外呼与实时外呼）遇到服务器 403 时，会重新 REGISTER 后只重试一次；重试仍失败按失败上报，不视为接通，也不会无限重拨目标号码。
- **TLS 证书**：默认校验证书和主机名。自签证书用 `tlsCaFile`；`tlsServerName` 用于服务器地址是 IP、证书签给域名的情况；`tlsVerify: false` 只建议临时排障。
- **SDES-SRTP**：仅在 `transport: tls` 且 `srtp: true` 时提供 `RTP/SAVP` 与 `a=crypto`，使用 `AES_CM_128_HMAC_SHA1_80`；对出向 RTP 加密认证，对入向 RTP 用对方应答中的密钥解密。不支持 DTLS-SRTP、AES-GCM，当前未开启 SRTP 重放保护。
- **编解码优先级**：通知/确认/审批与 AI 外呼的 SDP 同时 offer **Opus 24 kHz > G.722 16 kHz > G.711 μ-law PCMU 8 kHz**，按对方应答中出现的第一个我方支持的 payload type 选择。实时软电话外呼只 offer **PCMU**；入站实时/AI 接听优先选择对方提供的 **PCMU**，其次 **PCMA**，对方只提供 Opus 时协商 **Opus**（48 kHz RTP / 24 kHz 编码），其余编码回 488。入站若对端 offer `RTP/SAVP` 或 `RTP/SAVPF` 且带兼容的 `a=crypto`，自动协商 SDES-SRTP（AES_CM_128_HMAC_SHA1_80）；DTLS-SRTP（`UDP/TLS/RTP/SAVPF` + fingerprint）仍不支持并回 488。Opus 用 `opusscript`；G.722 通过系统 `ffmpeg` 的 `g722` 编解码器；PCMU/PCMA 使用 vendored G.711 编解码器。
- **音频前处理**：按目标 codec 的采样率做 Kaiser 窗抗混叠低通 FIR 重采样，再去直流、按有效语音 RMS 归一化并限制峰值，减少混叠和过载失真。RTP 音频按绝对单调时钟每 20 ms 排程一帧，每个 talkspurt 的首包设置 RTP marker。
- **回复识别**：Opus/PCMU/PCMA 边收边解码，使用带噪声底的自适应门限与 200 ms hangover；普通通知/确认仍以 `silenceTimeoutMs` 收尾。AI 电话额外使用两级静音：`aiSoftSilenceMs` 到达时先做一次 ASR 软探测，转写完整则提前结束，明显残句（“嗯/然后/帮我”等）或未完成则继续等待；只有 `aiHardSilenceMs` 才最终结束本轮。AI 电话的 `aiMinSpeechMs` 控制最短有效语音，`aiPreRollMs` 保留 AI 说完前的对方音频（不参与 VAD，只并入最终 PCM 交给 ASR），`aiShortUtteranceWaitMs` 给残句一个续说窗口并在同一轮合并转写。G.722 没有进程内实时解码器，会收满 `listenTimeoutMs` 或到对方挂断后再整段解码，并按整段 RMS 判定 `speechDetected`。最终统一转为 16 kHz 单声道 WAV 交给 DSH `speechToText`。
- **网络可达性**：本机需要能访问 `server:port`（按传输方式使用 UDP/TCP/TLS）；SIP 服务器需要能访问 `publicAddress:localPort`（UDP/TCP 信令）以及 `rtpPortMin`–`rtpPortMax` 内的 UDP 媒体端口。多网卡、NAT 或跨网段时请显式设置 `publicAddress`。入站来电/短信在 `server` 为 IP 字面量时只接受来自该地址的请求；使用主机名时需由网络边界控制来源。
- **不支持**：IPv6 字面量 `server`、入站 TLS、入站 G.722-only 协商、G.722.1、DTLS-SRTP、AES-GCM SRTP、多路并发通话、内置运营商 SMS 网关（仅 SIP MESSAGE；插件自动识别网关分机后可经外部手机网关转发蜂窝短信）、MMS/即时通讯、重拨队列、除呼叫/短信日志、联系人档案与 AI 会话外的持久化/跨重启恢复、日志轮转；SIP 中继对 From、域、认证 realm、外呼前缀或主叫号码有额外要求时，需要按线路商要求适配。

## 安全边界与限制

- 普通通知 `sip_notify` 与任务完成通知都是单向播报，不会等待或自动执行业务动作；带选项确认只返回决定给 Agent，插件不替 Agent 执行后续操作。
- 普通 `ask_user_question` 的电话兜底覆盖一题或多题，但每一题都必须是单选、2–6 个合法选项且无特殊 `intent`；任一题多选、自由文本、选项非法或带 plan-review/approval 意图时整份请求只由桌面处理。权限审批电话只覆盖通过 `approval/request` 发起的审批请求。
- 语音转写是不可信输入，分类器提示词要求只做选项归类并输出 JSON，但这不能完全消除模型误判或提示注入的影响；高风险操作应结合业务规则和人工判断。
- 不持久化通话/决策状态与授权记录、不排队、不自动重拨电话；仅在开启 `register` 的呼叫遭遇 403 时重新注册后重试一次。同一时刻只允许一通电话。呼叫日志默认开启，追加呼叫元数据、短信记录（含正文）与 AI 通话转写，不保存原始音频；可用 `callLogEnabled: false` 关闭。联系人档案（号码、姓名、公司、备注）与各号码的「AI 接管短信」开关单独保存在 `$DSH_HOME/logs/sip-notify-contacts.json`，只在保存/删除/切换开关时写入，不写入呼叫日志或模型提示词中的备注；共享设备上请限制该文件权限。开启「AI 接管短信」的号码，其往来短信正文会写入 `$DSH_HOME/logs/sip-notify-ai-sessions.json` 并作为上下文发送给配置的模型（客户短信）或机主 DSH 会话（机主短信），随 AI 会话保留策略清理；模型输出按不可信文本校验、发送前截断，兜底短信不进入后续模型历史。浏览器实时音频只经已认证的 owner HTTP 音频接口传输，不落盘。插件装配后即建栈并注册，启动注册/续期/断线重注册失败会在进程存活期间按指数退避重试，下一次操作也会在注册过期或栈重建后重新 REGISTER。识别和判定失败不会丢失已播放结果，也不会被当作同意/授权。

更多细节见 [安全说明](docs/SECURITY.md)。

## 开发与测试

```powershell
npm ci
npm run check   # 用 scripts/check-syntax.mjs 对所有 .js/.mjs 跑 node --check
npm test        # 依次运行全部离线测试（含 AI 模式与客户 AI 接待）
```

- `test/notify.test.js`：Host/SIP 主链路，音频重采样与抗混叠、响度、RTP 节拍、WAV、配置/密码/schema、小米 MiMo TTS 配置校验/请求/WAV 解码/取消与错误路径、volatile 配置、SIP 栈重建、启动预热注册与退避清理、注册/认证/超时取消、注册过期补注册、旧栈迟到响应防护、续期退避与清理、断流作废注册并重注册、403 重注册后仅重试一次、注册流保活/非注册空闲回收、vendored TCP 断流上报、呼叫日志追加/路径切换/失败隔离/脱敏、日志尾部读取/大日志逆序分页与 HTTP 路由、TLS + SRTP、Opus/G.722/PCMU、回复识别、同一通电话两轮对话、TLS 错误处理、入站 INVITE 振铃/接听（含启动后未外呼即可接听、Opus-only 与 PCMA+SRTP 协商）、实时外呼 PCMU RTP、未接通来电/外呼的日志与未接来电事件、AI 外呼播报原文与转写日志、SIP MESSAGE 收发与中文编码、手机网关路由/回执/3500 字节限制、短信日志同 id 状态合并、实时通话 REFER 盲转与 NOTIFY sipfrag 状态推进。
- `test/dialogue.test.js`：对话配置、选项归一化、模板与长度限制、LLM 分类解析与模型路由、两轮澄清、失败/静音/不明确不放行、完成通知、长/英文确认问题与完成结果的概述/翻译、审批原因概述与失败回退、审批电话映射、宽限期与取消/忙线桥接、裁决后撤回桌面审批提示。
- `test/plugin.test.js`：三个开关默认关闭、四个工具/四个技能/前置审批监听器注册、关闭时拒绝、审批桥委托、呼叫日志/状态/动作路由注册与真实注册快照字段、手机网关分机配置校验、状态路由分段校验/查询参数收敛、手机服务 403 重注册重试一次、运行期未接来电列表与 `ack-missed` 确认/去重、软电话 `transfer` 动作目标/别名/白名单校验、`sip_transfer` 工具开关/活跃通话/参数校验与 NOTIFY 终态判定。
- `test/contact.test.js`：联系人存储/校验/搜索/唯一性/原子写入回滚/持久化重建、通知对象合并、`contact-save`/`contact-delete` 动作、来电与拨号解析、`aiAnswerScope: "contacts"` 与客户资料注入，按号码的 AI 短信开关持久化/改号迁移/删除清除/表单动作与状态快照，以及 5000 条联系人下首屏分页、搜索、越界/超大 limit/负数参数收敛。
- `test/ai-mode.test.js` / `test/ai-reception.test.js`：AI 模式配置（含 `aiSmsReplyMaxChars` 默认值与范围）与接听范围、立即/延迟 AI 接听、状态快照的 `aiAutoAnswer`/`aiAutoAnswerDelayMs` 标记、客户 AI 接待多轮对话/概要/会话记忆、道别/挂断意图识别与机主通话自动收尾挂断、会话摘要/当前通话分页与越界边界，多轮助手历史携带 DSH 模型来源的回归校验，以及 `aiTransferEnabled`/`aiTransferTargets` 配置校验、`parseReply` 的 `transfer` 字段与 AI 客户转接（成功跳过收尾挂断、失败致歉后继续对话、白名单外/禁用拒绝）用例。
- `test/ai-switches.test.js`：联系人卡片三开关（机主 / AI 短信 / AI 电话）与设置联动——`peerList`/`addPeerText`/`removePeerText` 与配置同口径、`matchesAnswerScope`（机主始终命中、白名单任何范围优先、`allowlist` 只认白名单、`all`/`contacts` 受按号码屏蔽覆盖）、`ContactStore` 的 `aiPhonePeers` 屏蔽表持久化/改号跟随/删除清除/非法输入拒绝/损坏文件容错、`mergeContacts` 三开关推导、`SipPhoneService.setAiOwner`/`setAiPhone`/`setAiSms` 与 `aiAnswerScope`/`aiAnswerAllowlist` 的双向联动与机主锁定报错、`configEditor` 写回（`ctx.fiber.entry` 与 `entries()` 扫描）、写回不可用或未生效时的内存覆盖与 warning、状态快照的 `aiOwnerPeers`/`aiAnswerAllowlist`/`aiPhonePeers` 字段，以及联系人改号时三开关（含配置项）整体迁移并覆盖目标旧状态、删除联系人清理三开关、撞号/不存在 id 被拒绝且不产生孤立开关。
- `test/ai-sms.test.js`：AI 短信的按号码分流、客户短信回复复用同一客户线程的记忆（资料/长期记忆/通话概要）且历史携带模型来源、机主短信走 `OwnerAgentSession`（`new` 模式首条附带历史摘要并复用会话、`single` 模式续用持久化会话、失败后重建）、人工出站记为 `manual` 且不触发模型、重复 `message.id` 去重、模型失败发送兜底短信且不进入后续历史、`dispose` 后停止处理，以及回复字数上限取 `aiSmsReplyMaxChars` 与 `smsMaxChars` 的较小值。
- `test/client.test.js`：客户端注册与中英词典、表单分区与读写（含小米 TTS 引擎字段显隐与必填校验、`aiSmsReplyMaxChars` 范围、手机网关字段不再展示与出站状态文案）、保存全部字段、传输联动、只读/加载状态、客户端默认值与 Host `DIALOGUE_DEFAULTS` 一致性、左侧入口（图标与标题后的弱化模式状态随实时通话/AI 模式切换、状态点在提醒时变红且不叠加第二枚红点、data-slot 钩子把展开态角标收回文字后）、拨号盘（分段按钮切换后选中态与提示更新，且不重复显示当前模式药丸）、来电控制、面板状态药丸（模式与连接状态合一、颜色随状态切换）、内嵌 SIP 设置视图与降级、全局 `shell.overlay` 来电弹窗与未接来电提示、左侧入口状态点在未接来电确认/短信会话查看后变红与恢复、新短信通知及点击后经 `ctx.layout` 打开并选中会话、未读角标/未读气泡与停留后自动已读、已读存档跨刷新保持、短信输入框 Enter 发送/Shift+Enter 换行与输入法组合拦截、Toast、AI 记录展示、通话记录未接/拒接/取消/无人接听标签与短信会话渲染、联系人新增/编辑/删除与卡片操作栏「机主 / AI 短信 / AI 电话」三开关（`role="switch"` 的 `aria-checked`、位于删除按钮后且不再有独立 AI 面板、机主锁定时另两个开关禁用且点击不发动作、取消机主后恢复单独调整、默认范围下新联系人 AI 电话为开、新增表单可先切换开关并在保存联系人后写入 Host、编辑改号期间开关仍显示并作用于原号码且保存后迁移、删除同时清理三开关并重置正在编辑的表单、删除确认可取消、改号撞号报错保留原联系人）、短信会话头部不再重复三开关且姓名/号码链接跳到联系人设置（已有联系人直接编辑、陌生号码预填新增表单）、表单不再有勾选框、设置页白名单在默认范围下可编辑、客户资料在拨号/记录/短信/AI 会话/全局来电弹窗中的展示、数千条联系人/通话记录/AI 会话的分批加载/搜索/加载更多/去重、轻量 shell 轮询与全局层短信提示保留联系人资料、活跃通话条转接输入/按钮提交 `transfer` 动作并展示转接状态。

测试使用仓库内的本地模拟 SIP 服务器（`test/mock-sip-server.js`）和自签测试证书，不访问真实线路。未安装带 G.722 编码器的 ffmpeg 时，对应测试会自动跳过。真实 SIP 线路的兼容性仍需按你的线路商做一次人工联调验证。

## 项目结构

```text
index.js                Host 入口：只保留插件契约与启停顺序
client.js               Web Client 生成产物（单文件 UMD 工厂）
src/client/             Web Client 源码：app / config / i18n / overlay / phone / ui，由 manifest.json 声明拼接顺序
lib/app/                组合包入口与组合根（host/runtime.js、ai-component.js、approval-component.js、bundle-registry.js）与 Web 路由注册适配（http/routes.js）
lib/core/               配置 schema 与规范化、统一错误文案、呼叫日志
lib/telephony/          基础 SIP：SIP 信令与事务、音频/媒体、软电话服务与联系人/音频桥（不 import AI）
lib/speech/             语音合成/识别适配（providers/dsh-speech.js、xiaomi-tts.js）
lib/conversation/       对话编排、审批电话桥、工具与内置技能
lib/ai/                 AI 接待、接听策略、客户长期记忆、会话存储与 AI 电话适配器（reception/phone-ai.js）
vendor/vexyl-sip/       基于 @vexyl.ai/sip 1.0.4 的本地修改副本
test/                   离线测试与模拟 SIP 服务器
docs/                   详细文档
scripts/                仓库脚本（语法检查、架构边界检查、客户端构建）
```

完整模块图和调用链见 [架构说明](docs/ARCHITECTURE.md)；改动约定和提交前检查见 [开发指南](docs/DEVELOPMENT.md)。

## 许可

[MITNC](LICENSE)。插件包含第三方代码，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 和 [`vendor/vexyl-sip/LICENSE`](vendor/vexyl-sip/LICENSE)。
