# AGENTS.md

本仓库是 DeepSeek Harness（DSH）的本地插件 `@local/dsh-sip-notify`，插件行 id 为 `sip-notify`：把 DSH 的 TTS/STT/LLM（或用户选择的小米 MiMo TTS）接到 SIP 电话，提供普通通知、语音确认、完成通知、审批电话兜底，以及软电话、来电接听与 SIP MESSAGE 短信（可选经手机蜂窝短信网关转发）。

## 开始工作

- Node.js >= 20，DSH `^0.4.0-rc.1`。依赖已锁定在 `package-lock.json`；需要全新安装时用 `npm ci`。
- `npm run check`：语法检查 + 架构边界检查 + 客户端产物与源码一致性检查。
- `npm test`：串行运行 `test/notify.test.js`、`test/dialogue.test.js`、`test/contact.test.js`、`test/plugin.test.js`、`test/ai-mode.test.js`、`test/ai-reception.test.js`、`test/client.test.js`。全部离线，使用仓库内模拟 SIP 服务器和测试专用证书，不需要真实线路或凭据。
- 没有打包器或 lint 步骤；客户端用零依赖脚本 `npm run build:client`，按 `src/client/manifest.json` 的顺序把 `src/client/<功能>/<文件>.js` 拼接成运行时原样加载的 `client.js`。
- G.722 依赖系统 `ffmpeg` 的 `g722` 编码器（可用 `DSH_SIP_NOTIFY_FFMPEG` 指定）；缺少时相关测试显示 SKIP 不算失败，其余 codec 仍可用。真实 SIP 线路兼容性仍需人工联调。
- 测试会绑定本地端口并写入 `test/.tmp-*`，不要并行启动多个 `npm test`；临时目录应留在 `.gitignore` 中。

权威文档按用途查阅，不要在 `AGENTS.md` 里复制它们的细节：

- `README.md`：用户契约、配置字段表与默认值/范围、工具参数和返回字段。
- `docs/DETAIL.md`：插件管理页/详情页的中文展示文案，保持简短、面向使用者。
- `docs/ARCHITECTURE.md`：模块职责、调用链、SIP 栈生命周期和媒体路径。
- `docs/DIALOGUE_DESIGN.md`：确认/完成/审批电话的流程、结果映射与不变量。
- `docs/DEVELOPMENT.md`：测试分组、改动清单和提交前检查。
- `docs/SECURITY.md`：凭据、TLS/SRTP、授权和语音数据边界。
- `vendor/vexyl-sip/README.md` 与 `THIRD_PARTY_NOTICES.md`：vendored SIP 代码的本地补丁和许可。

## 代码地图与边界

- `index.js` 只保留 Host 契约与启停顺序；依赖创建在 `lib/app/host/runtime.js`（唯一组合根），Fetch/WebSocket 注册在 `lib/app/http/routes.js`。新业务逻辑放进既有分层，不要堆回入口或组合根。
- `lib/` 统一为固定三层 `lib/<分类>/<子类>/<文件>.js`：`app/{host,http}`、`core/{config,errors,logging}`、`telephony/{sip,media,phone}`、`speech/providers`、`conversation/{dialogue,approval,tools,skills}`、`ai/{reception,memory,policy}`。不要再在 `lib/` 根下放散文件或旧的一级分类目录；依赖方向由 `scripts/check-architecture.mjs` 强制。只导出跨文件真正用到的符号，死代码和只在本文件内使用的导出应清理。
- `lib/core/config/config-schema.js` 与 `lib/core/config/config.js`：`Config` schema、运行期规范化、`ttsProvider`/小米 TTS 字段校验（模型/音色常量来自 `lib/speech/providers/xiaomi-tts.js`）、收件人别名白名单和文本校验。组件启停改由 DSH 组合包行控制：`cordis.patch.yml` 注册基础 SIP（根行）、AI 功能（`@local/dsh-sip-notify/ai`，默认启用）、审批电话（`@local/dsh-sip-notify/approval`，默认停用）三行，入口分别是 `index.js`、`lib/app/host/ai-component.js`、`lib/app/host/approval-component.js`，通过 `lib/app/host/bundle-registry.js` 协作；配置中不再有 `componentSipEnabled`/`componentAiEnabled`/`approvalPhoneEnabled`。
- `lib/telephony/sip/`：SIP 启动预热、注册/呼叫/Digest/CANCEL/BYE（入站直连超时后经服务器重发并记录挂断诊断）、栈生命周期、TLS 与 SDES-SRTP；不知道选项或模型。
- `lib/telephony/media/`：Kaiser 窗 FIR 重采样、响度整形、Opus/G.722/PCMU、20 ms RTP 节拍和回复采集；不接触 DSH 服务。
- `lib/speech/providers/`：DSH `textToSpeech` / `speechToText` 适配与 `xiaomi-tts.js`（直连小米 MiMo TTS、WAV 解码为单声道 PCM16LE）；`ttsProvider: xiaomi` 时只用小米做 TTS，STT 与判定/概述仍走 DSH，失败直接报错、不静默回退。`lib/conversation/dialogue/`：口播模板、输入校验、LLM 归类、确认与完成通知编排，以及 `speech-summary.js`/`content-summary.js`/`approval-summary.js`（复用 DSH `llm` 与判定路由，8 秒超时；超长或英文为主的问题/结果/审批原因先概述/翻译）；`lib/conversation/approval/phone-bridge.js`：审批请求的电话兜底。
- `lib/core/logging/call-log.js`：默认开启的呼叫/短信记录日志器，把呼叫元数据、短信记录（含正文）与 AI 通话的播报原文/转写追加为 JSONL（可用 `callLogEnabled: false` 关闭）；提供 `readRecent()`、`readMessages()`（同 id 的发送与网关回执记录合并，保留最新状态并补全正文/对端/原始时间）与只读 Fetch 路由处理函数供左侧软电话面板使用；不记录普通通知/确认/审批电话的口播正文或转写，也不记录原始音频、密码或完整号码，写入失败不影响通话或短信。
- `lib/telephony/phone/service.js` 与 `lib/telephony/phone/media-bridge.js`：`SipPhoneService` 是**基础 SIP 软电话服务**，聚合面板状态（实时通话、联系人、短信、最近呼叫记录、运行期未接来电、真实注册快照）与拨号/接听/拒接/挂断/短信/`ack-missed` 动作；**不得 import `speech/`、`conversation/` 或 `ai/`**，AI 字段/动作通过组合根注入的适配器补齐。收到网关回执（`sms-status`）时更新同 id 短信状态与修订号，不插入空白气泡；软电话 HTTP handler 在 `lib/telephony/phone/http.js`；`CallMediaBridge` 提供 HTTP 音频上行/长轮询下行（`/api/sip-notify/audio/send|recv`），并在已认证的 owner WebSocket 上保留可选实时通道，音频不落盘。
- `lib/ai/reception/phone-ai.js`：`AiPhoneAdapter` 持有 `AiSessionStore`、`AiReceptionService` 与 `AiAutoAnswerCoordinator`，监听 notifier 事件，负责 AI 模式切换、AI 外呼/接听、AI 短信/机主/AI 电话开关、联系人 AI 开关装饰、AI 状态贡献、AI 动作分发与联系人改号/删除时的 AI 配置迁移；适配器由 AI 功能行在基础运行时存活时创建并挂接，行停用或基础行停用时被摘除并 `dispose`。自动接听的延迟/去重/清理在 `lib/ai/reception/auto-answer.js`；盲转目标校验在 `lib/telephony/phone/transfer-target.js`（基础层与 AI 接待共用）。
- `lib/conversation/tools/notify.js`、`lib/conversation/tools/transfer.js` 与 `lib/conversation/dialogue/tools.js`：只做工具层校验和结果渲染（由 AI 功能行注册，行停用时自动卸载，不再保留组件开关检查）；`lib/conversation/skills/runtime-skills.js`：四个内置技能提示词。
- 客户端源码按功能目录拆在 `src/client/<功能>/`（`app`、`config`、`i18n`、`overlay`、`phone`、`ui`，片段共享 UMD 工厂作用域，见该目录 `README.md`），文件名不带数字/排序前缀；拼接顺序由 `src/client/manifest.json` 声明。改完运行 `npm run build:client`；生成的 `client.js` 仍是单文件 UMD 工厂，由 DSH 客户端模块加载器加载，片段不能使用 ESM 或导入 Host 模块。`src/client/` 持有 `zh`/`en` 词典和 `DIALOGUE_DEFAULTS`/数值范围的副本，由 `test/client.test.js` 防止与 Host 漂移。配置页按七个页签组织（连接与账号/通知对象/通话与短信/语音合成/语音识别/AI 电话/高级），插件行配置、`settings.section` 与软电话内嵌设置共用 `configForms`；除 `sidebar.panellist`、`sidebar.panellist.trailing`、`main` 面板外，还注册根作用域 `shell.overlay` 全局来电弹窗与 Web Audio 响铃、未接来电提示和新短信通知。左侧入口角标只保留一枚状态点：展开态在标题文字后紧跟弱化模式状态（小圆点 + 小字），收起态由宿主把同一枚状态点叠在图标右上角；存在未接来电、未读入站短信或待处理 AI 会话时状态点由模式色变红（不再叠加额外红点），由轮询快照结合 `smsReadStore` 驱动；确认未接来电或查看会话后恢复。短信未读/已读状态保存在浏览器 `localStorage`；切换主面板时不能丢失来电提醒。
- `vendor/vexyl-sip/` 是 `@vexyl.ai/sip` 1.0.4 的 CommonJS 修改副本（本地版本 `1.0.4-dsh.4`，经 `createRequire` 加载），不是普通 npm 依赖。本地改动用 `dsh-sip-notify patch` 标记，尽量局部化；升级时保留并重贴补丁、更新版本说明和 `THIRD_PARTY_NOTICES.md`，再跑完整测试。

## 必须保持的行为约定

- 运行状态只在内存中：不排队、不跨重启恢复，也不因业务失败自动重拨；仅开启 `register` 的呼叫被 403 拒绝时重新注册后重试一次（启动/续期/断线重注册失败按 1s 起、封顶 60s 退避）。装配后立即在后台预热 SIP 栈/注册，失败退避、卸载清定时器。未接来电仅存运行内存、由 `ack-missed` 清除，不依赖日志开关。呼叫日志默认开启，只向 `$DSH_HOME/logs/sip-notify-calls.jsonl`（或用户配置的 `callLogFile` 绝对路径）追加呼叫元数据（实时通话含挂断诊断）、短信记录（含正文）与 AI 通话的播报原文/转写；普通通知/确认/审批不写入口播正文或转写，任何模式不记原始音频、密码或完整号码，可用 `callLogEnabled: false` 关闭。除此之外，运行时只读取用户配置的绝对路径（`passwordFile`、`tlsCaFile`、`tlsCertFile`、`tlsKeyFile`、`xiaomiTtsVoiceSampleFile`），不要读写仓库内文件。
- SIP 软电话与短信默认启用（`inboundEnabled`、`smsEnabled`）；实时软电话外呼固定 PCMU，入站实时/AI 接听按远端 SDP 协商 PCMU、PCMA 或 Opus（其余编码回 488），支持 SDES-SRTP（AES_CM_128_HMAC_SHA1_80），不支持入站 TLS/DTLS-SRTP；通知/确认/审批与 AI 外呼支持 Opus/G.722/PCMU；入站仅支持 UDP/TCP；短信协议只走 SIP MESSAGE：默认不是运营商 SMS 网关，出站短信一律发往目标号码/分机，由 SIP 服务器路由（号段内分机直投，号段外经 minghe trunk 路由中继到手机网关分机并由手机蜂窝发送），插件不维护分机白名单，真实状态靠网关回执；只有 From 用户等于 `smsGatewayUser`（或未配置时从网关转发/回执的首条短信自动识别并写回的网关分机）时才采信 `X-VSA-SMS-From` 与回执头，回执不展示为普通短信、不触发 AI；minghe 的 trunk 路由同时覆盖 INVITE 与号段外 MESSAGE，可免去插件显式配置网关分机。浏览器实时音频通过受认证的 owner HTTP 音频接口（或可选 WebSocket）传输，不保存音频文件。实时通话无论是否接通都记日志，`missed` 还发出 `missed-call` 事件；入站挂断直连超时后经配置的 SIP 服务器重发一次 BYE。
- 注册绑定依赖出站 TLS/TCP 流：`register: true` 时流保活并开启 TCP keepalive，服务器流关闭只作废当前栈/配置签名的本地注册并后台重新预热注册；`register: false` 保持默认 120s 空闲回收。
- 语音合成：`ttsProvider` 默认 `dsh`；`xiaomi` 只替换 TTS，STT/LLM 仍走 DSH，`xiaomiTtsApiKey` 仅作 `api-key` 请求头发送且不得写入日志/错误/模型输入，配置不完整或接口失败直接报错、不静默回退。`xiaomiTtsVoiceSampleFile` 仅按绝对路径读取 `.mp3`/`.wav` 且 Base64 后不超过 10 MB。
- 所有电话功能共用同一并发闸门，同一时刻只允许一通电话（来电、实时外呼与通知类外呼互斥）；忙时直接报错或按审批桥约定让位，不并发拨号、不排队重试。
- `decisionEnabled`、`completionNotifyEnabled` 默认全部关闭；关闭时工具仍注册给模型但在执行/拨号前拒绝。审批电话由 DSH 组合包行控制，默认停用（不注册 `approval/request` 监听器）；启用后按既有 fail-closed 规则参与竞速。
- 只有分类器返回明确选项且置信度达阈值，才是 `confirmed` 或 `allowed-once`。`unclear`、静音、识别失败、模型失败、未接通、忙线和任何技术错误都不能当成同意或授权。只有部分审批结果会映射为 `allowed-once` / `rejected` / `cancelled`；其余一律 fail-closed 为 `unavailable`。
- 确认电话最多两轮，且复用同一通 SIP 对话；仅第一轮不明确、静音、识别失败或未取得转写时才追问。技术错误不当作 `unclear` 继续。
- 问题/结果/审批原因超长或以英文为主时，先由与判定同一路由的 DSH `llm` 概述/翻译（8 秒超时）；对外返回原始 `question`/`result`，不改变选项与判定。概述失败时沿用原文，确认/完成仍受字数校验，审批回退原文裁剪或通用问句。
- 审批电话桥不替代桌面应答者和审查器。它先调用 `next()`，宽限期内桌面明确结果优先；`finish()` 只能解析一次，迟到的电话或桌面结果不得覆盖已返回结果。Auto review 的显式 deny、审查失败或会话 `never` 策略不得进入电话放行路径。
- 在边界校验所有外部输入（工具参数、配置、SIP 对端数据、转写、LLM 输出）。校验失败应尽量在语音合成或拨号前完成；错误路径要清理定时器、套接字和忙标志，不泄漏资源。
- 配置是根级 volatile 引用，每次操作重新读取；通知对象、文案、模板、开关和超时下次操作生效。`server`、端口、传输/TLS/SRTP、本地/对外地址、RTP 端口范围等建栈参数变化时，下次操作先停旧栈再重建；正在进行的通话不受影响。
- 不要记录或提交真实密码、私钥、profile 配置或日志。密码读取优先级为配置 `password` → `passwordFile` → DSH 凭据 `passwordRef` → 继承的启动环境变量。

## 修改时同步检查

- **配置字段**：同时检查 `lib/core/config/config-schema.js`、`lib/core/config/config.js`（小米 TTS 字段同时看 `lib/speech/providers/xiaomi-tts.js`）、`lib/conversation/dialogue/templates.js`（如涉及对话默认值）、`src/client/{i18n/locale,config/defaults,config/draft,config/form,config/controls}.js` 并重新构建 `client.js`、相关测试、`README.md` 配置表、`config.example.yml` 和受影响文档。客户端校验只是早期提示，Host 的 `normalizeConfig()` 是最终规则；两端默认值与范围必须一致。
- **工具参数或返回字段**：同步 `README.md` 的“工具与返回”和对应测试；工具一律只接受已登记别名，不接受原始电话号码。
- **对话/审批行为**：同步 `docs/DIALOGUE_DESIGN.md` 的流程与结果表、`docs/DEVELOPMENT.md` 中列出的不变量和测试名称。
- **架构、模块职责、传输/媒体能力或安全边界**：同步 `docs/ARCHITECTURE.md`、`docs/SECURITY.md` 以及 README 对应的能力/限制说明。
- **介绍与配套文档**：功能范围、标签页或用户可见行为变化时同步 `README.md`、`docs/DETAIL.md`、`locale/zh.json`/`locale/en.json` 的 `meta.description`、`src/client/` 中用户可见说明（如 `callLogDescription`）与受影响 docs；改注册/挂断/呼叫日志字段时同步 `docs/DIALOGUE_DESIGN.md`、`ARCHITECTURE`、`DEVELOPMENT` 的不变量与测试列表。
- **二次开发或新增第三方代码**：更新 `THIRD_PARTY_NOTICES.md`；修改 vendored 代码时同步 `vendor/vexyl-sip/README.md` 与 `vendor/vexyl-sip/package.json`。

## 风格与提交前检查

- 自己编写的 Host/Client 代码用中文注释解释“为什么”；2 空格缩进、单引号、分号、尾随逗号；源文件统一 UTF-8 + LF（见 `.editorconfig` / `.gitattributes`）。ESM 源码的 Node 内置模块加 `node:` 前缀；`vendor/` 沿用上游 CommonJS 风格。
- 提交前运行 `npm run check` 和 `npm test`，确认改动对应的文档/测试已同步，并用 `git status --short --untracked-files=all` 确认没有纳入 `node_modules/`、`secrets/`、`*.local.json`、`test/.tmp-*`、真实凭据或 profile 配置。改动建议按“代码 + 测试 + 对应文档”一起提交。
