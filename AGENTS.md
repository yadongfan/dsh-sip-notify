# AGENTS.md

本仓库是 DeepSeek Harness（DSH）的本地插件 `@local/dsh-sip-notify`，插件行 id 为 `sip-notify`：把 DSH 的 TTS/STT/LLM 接到 SIP 电话，提供普通通知、语音确认、完成通知和审批电话兜底。

## 开始工作

- Node.js >= 20，DSH `^0.3.0-rc.4`。依赖已锁定在 `package-lock.json`；需要全新安装时用 `npm ci`。
- `npm run check`：对所有 `.js` / `.mjs` 运行 `node --check`（跳过 `node_modules` 等目录）。
- `npm test`：串行运行 `test/notify.test.js`、`test/dialogue.test.js`、`test/plugin.test.js`、`test/client.test.js`。全部离线，使用仓库内模拟 SIP 服务器和测试专用证书，不需要真实线路或凭据。
- 没有构建、打包或 lint 步骤。`client.js` 是运行时原样加载的源码。
- G.722 依赖系统 `ffmpeg` 的 `g722` 编码器（可用 `DSH_SIP_NOTIFY_FFMPEG` 指定）；缺少时相关测试显示 SKIP 不算失败，其余 codec 仍可用。真实 SIP 线路兼容性仍需人工联调。
- 测试会绑定本地端口并写入 `test/.tmp-*`，不要并行启动多个 `npm test`；临时目录应留在 `.gitignore` 中。

权威文档按用途查阅，不要在 `AGENTS.md` 里复制它们的细节：

- `README.md`：用户契约、配置字段表与默认值/范围、工具参数和返回字段。
- `docs/ARCHITECTURE.md`：模块职责、调用链、SIP 栈生命周期和媒体路径。
- `docs/DIALOGUE_DESIGN.md`：确认/完成/审批电话的流程、结果映射与不变量。
- `docs/DEVELOPMENT.md`：测试分组、改动清单和提交前检查。
- `docs/SECURITY.md`：凭据、TLS/SRTP、授权和语音数据边界。
- `vendor/vexyl-sip/README.md` 与 `THIRD_PARTY_NOTICES.md`：vendored SIP 代码的本地补丁和许可。

## 代码地图与边界

- `index.js` 只做 Host 装配：创建 `SipNotifier` 与 `DialogueService`，注册审批监听器、内置技能和三个工具，并用 `ctx.effect()` 清理。新业务逻辑放进既有分层，不要堆回入口。
- `lib/config-schema.js` 与 `lib/config.js`：`Config` schema、运行期规范化、收件人别名白名单和文本校验。
- `lib/sip/`：SIP 注册/呼叫/Digest/CANCEL、栈生命周期、TLS 与 SDES-SRTP；不知道选项或模型。
- `lib/media/`：Kaiser 窗 FIR 重采样、响度整形、Opus/G.722/PCMU、20 ms RTP 节拍和回复采集；不接触 DSH 服务。
- `lib/speech/`：DSH `textToSpeech` / `speechToText` 适配；`lib/dialogue/`：口播模板、输入校验、LLM 归类、确认与完成通知编排；`lib/approval/phone-bridge.js`：审批请求的电话兜底。
- `lib/call-log.js`：默认开启的呼叫/短信记录日志器，把呼叫元数据、短信记录（含正文）与 AI 通话的播报原文/转写追加为 JSONL（可用 `callLogEnabled: false` 关闭）；提供 `readRecent()`、`readMessages()` 与只读 Fetch 路由处理函数供左侧软电话面板使用；不记录普通通知/确认电话的口播正文、原始音频、密码或完整号码，写入失败不影响通话或短信。
- `lib/phone/service.js` 与 `lib/phone/media-bridge.js`：`SipPhoneService` 聚合面板状态与拨号/接听/拒接/挂断/短信动作，AI 接听复用 DSH TTS/STT；`CallMediaBridge` 提供 HTTP 音频上行/长轮询下行（`/api/sip-notify/audio/send|recv`），并在已认证的 owner WebSocket 上保留可选实时通道，音频不落盘。
- `lib/tools/notify.js` 与 `lib/dialogue/tools.js`：只做工具层校验和结果渲染；`lib/runtime-skills.js`：三个内置技能提示词。
- `client.js` 必须保持单文件 UMD 工厂，由 DSH 客户端模块加载器加载；不能拆成 ESM 或导入 Host 模块。它持有 `zh`/`en` 词典和 `DIALOGUE_DEFAULTS`/数值范围的副本，由 `test/client.test.js` 防止与 Host 漂移。除配置页、`sidebar.panellist`、`main` 面板外，还注册根作用域 `shell.overlay` 全局来电弹窗与 Web Audio 响铃；切换主面板时不能丢失来电提醒。
- `vendor/vexyl-sip/` 是 `@vexyl.ai/sip` 1.0.4 的 CommonJS 修改副本（经 `createRequire` 加载），不是普通 npm 依赖。本地改动用 `dsh-sip-notify patch` 标记，尽量局部化；升级时保留并重贴补丁、更新版本说明和 `THIRD_PARTY_NOTICES.md`，再跑完整测试。

## 必须保持的行为约定

- 运行状态只在内存中：不做排队、重拨或跨重启恢复。呼叫日志默认开启，只向 `$DSH_HOME/logs/sip-notify-calls.jsonl`（或用户配置的 `callLogFile` 绝对路径）追加呼叫元数据、短信记录（含正文）与 AI 通话的播报原文/转写，可用 `callLogEnabled: false` 关闭；除此之外，运行时只读取用户配置的绝对路径（`passwordFile`、`tlsCaFile`、`tlsCertFile`、`tlsKeyFile`），不要读写仓库内文件。
- SIP 软电话与短信默认启用（`inboundEnabled`、`smsEnabled`）；实时软电话外呼固定 PCMU，入站实时/AI 接听按远端 SDP 协商 PCMU、PCMA 或 Opus（其余编码回 488），支持 SDES-SRTP（AES_CM_128_HMAC_SHA1_80），不支持入站 TLS/DTLS-SRTP；通知/确认/审批与 AI 外呼支持 Opus/G.722/PCMU；入站仅支持 UDP/TCP；短信只走 SIP MESSAGE，不是运营商 SMS 网关。浏览器实时音频通过受认证的 owner HTTP 音频接口（或可选 WebSocket）传输，不保存音频文件。
- 所有工具共用同一并发闸门，同一时刻只允许一通外呼；忙时直接报错或按审批桥约定让位，不并发拨号、不排队重试。
- `decisionEnabled`、`completionNotifyEnabled`、`approvalPhoneEnabled` 默认全部关闭。关闭时工具仍注册给模型但在执行/拨号前拒绝；关闭审批电话时监听器立即委托 `next()`。
- 只有分类器返回明确选项且置信度达阈值，才是 `confirmed` 或 `allowed-once`。`unclear`、静音、识别失败、模型失败、未接通、忙线和任何技术错误都不能当成同意或授权。只有部分审批结果会映射为 `allowed-once` / `rejected` / `cancelled`；其余一律 fail-closed 为 `unavailable`。
- 确认电话最多两轮，且复用同一通 SIP 对话；仅第一轮不明确、静音、识别失败或未取得转写时才追问。技术错误不当作 `unclear` 继续。
- 审批电话桥不替代桌面应答者和审查器。它先调用 `next()`，宽限期内桌面明确结果优先；`finish()` 只能解析一次，迟到的电话或桌面结果不得覆盖已返回结果。Auto review 的显式 deny、审查失败或会话 `never` 策略不得进入电话放行路径。
- 在边界校验所有外部输入（工具参数、配置、SIP 对端数据、转写、LLM 输出）。校验失败应尽量在语音合成或拨号前完成；错误路径要清理定时器、套接字和忙标志，不泄漏资源。
- 配置是根级 volatile 引用，每次操作重新读取；通知对象、文案、模板、开关和超时下次操作生效。`server`、端口、传输/TLS/SRTP、本地/对外地址、RTP 端口范围等建栈参数变化时，下次操作先停旧栈再重建；正在进行的通话不受影响。
- 不要记录或提交真实密码、私钥、profile 配置或日志。密码读取优先级为配置 `password` → `passwordFile` → DSH 凭据 `passwordRef` → 继承的启动环境变量。

## 修改时同步检查

- **配置字段**：同时检查 `lib/config-schema.js`、`lib/config.js`、`lib/dialogue/templates.js`（如涉及对话默认值）、`client.js`（`zh`/`en` 词典、默认值、`makeDraft`、`validateDraft`、`buildOperations`、分区控件）、相关测试、`README.md` 配置表、`config.example.yml` 和受影响文档。客户端校验只是早期提示，Host 的 `normalizeConfig()` 是最终规则；两端默认值与范围必须一致。
- **工具参数或返回字段**：同步 `README.md` 的“工具与返回”和对应测试；工具一律只接受已登记别名，不接受原始电话号码。
- **对话/审批行为**：同步 `docs/DIALOGUE_DESIGN.md` 的流程与结果表、`docs/DEVELOPMENT.md` 中列出的不变量和测试名称。
- **架构、模块职责、传输/媒体能力或安全边界**：同步 `docs/ARCHITECTURE.md`、`docs/SECURITY.md` 以及 README 对应的能力/限制说明。
- **二次开发或新增第三方代码**：更新 `THIRD_PARTY_NOTICES.md`；修改 vendored 代码时同步 `vendor/vexyl-sip/README.md` 与 `vendor/vexyl-sip/package.json`。

## 风格与提交前检查

- 自己编写的 Host/Client 代码用中文注释解释“为什么”；2 空格缩进、单引号、分号、尾随逗号；源文件统一 UTF-8 + LF（见 `.editorconfig` / `.gitattributes`）。ESM 源码的 Node 内置模块加 `node:` 前缀；`vendor/` 沿用上游 CommonJS 风格。
- 提交前运行 `npm run check` 和 `npm test`，确认改动对应的文档/测试已同步，并用 `git status --short --untracked-files=all` 确认没有纳入 `node_modules/`、`secrets/`、`*.local.json`、`test/.tmp-*`、真实凭据或 profile 配置。改动建议按“代码 + 测试 + 对应文档”一起提交。
