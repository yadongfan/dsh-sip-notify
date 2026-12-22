# 开发指南

## 环境

- Node.js 20 及以上（当前开发与测试使用 Node.js 22）。
- 可选的 ffmpeg：需要带 `g722` 编码器；可用 `DSH_SIP_NOTIFY_FFMPEG` 指定路径。没有 ffmpeg 时 G.722 测试会自动跳过，SDP 也不再 offer G.722。
- DeepSeek Harness `^0.3.0-rc.4`。客户端表单依赖 DSH 的 `plugins.row.config` 插槽、`locale` 服务与 `form.state` / `form.mutate` 约定；Host 入口依赖 `tools`、`textToSpeech`、可选的 `speechToText`、`llm`、`skills`、`credentials` 和 `approval/request`。

```powershell
npm ci
npm test
npm run check
```

- `npm test` 依次运行 `test/notify.test.js`、`test/dialogue.test.js`、`test/plugin.test.js` 和 `test/client.test.js`。全部是离线测试，使用本地模拟 SIP 服务器与测试专用自签证书，不需要真实 SIP 账号。
- `npm run check` 调用 `scripts/check-syntax.mjs`，递归找到仓库内所有 `.js` / `.mjs`（跳过 `.git`、`node_modules`、`secrets`、缓存目录和 `test/.tmp-*`），逐个运行 `node --check`。不依赖 shell 通配符，Windows / macOS / Linux 行为一致。
- 如果 `G.722 16 kHz is negotiated ...` 显示为 skipped，说明当前机器没有带 G.722 编码器的 ffmpeg；这不算失败。

## 测试分组

| 文件 | 覆盖内容 |
|---|---|
| `test/notify.test.js` | 音频重采样/抗混叠/响度/WAV、RTP 20 ms 绝对节拍、配置与密码校验、`Config` schema、volatile 配置重读、连接参数变化重建 SIP 栈、SIP 注册认证、注册过期补注册、旧栈迟到响应防护、续期退避与清理、呼叫日志 JSONL 追加/路径切换/失败隔离/卸载清理/元数据脱敏、日志尾部读取与只读 HTTP 路由、直接 INVITE、无人接听取消、TLS + SRTP、Opus/G.722/PCMU 双向媒体、回复识别、同一通电话两轮对话、SNI 与 TLS 失败处理、入站 INVITE 振铃/接听、实时外呼 PCMU RTP、SIP MESSAGE 收发与中文编码 |
| `test/dialogue.test.js` | 对话默认值/校验、选项归一化、模板变量与字数、LLM 分类解析与路由、两轮澄清、不明确/静音/ASR/模型失败、完成通知、审批电话结果映射、宽限期、取消与忙线桥接 |
| `test/plugin.test.js` | 三个开关默认关闭、三个工具/三个技能/前置审批监听器注册、关闭时拒绝、关闭时委托、呼叫日志/状态/动作路由注册 |
| `test/client.test.js` | 客户端注册与双语词典、配置表单渲染、只读/加载/不可用状态、保存全部字段、传输联动与校验、客户端/ Host 默认值一致、左侧入口、拨号盘、来电控制、通话记录与短信会话渲染 |
| `test/mock-sip-server.js` | 测试用 SIP 服务（非测试文件），独立实现 Digest、SRTP 与 MESSAGE 对端校验，支持注入回复音频 |

测试会启动本地端口并使用随机化的 SIP/RTP 端口。若并行运行多个测试进程，可能发生端口冲突，建议串行执行 `npm test`。测试临时目录固定为 `test/.tmp-*` 并已被 `.gitignore` 排除。

## 代码约定

- ESM（`package.json` 的 `"type": "module"`），Node 内置模块加 `node:` 前缀；`vendor/vexyl-sip` 保持 CommonJS，由 `createRequire` 引入。
- 浏览器实时音频默认使用 HTTP 上行 + 长轮询（`lib/phone/media-bridge.js`）与 Web Audio；`ws` 仅保留为可选 WebSocket 通道。修改音频协议时同步 `client.js` 的 `createSoftphoneAudio()` 与 `CallMediaBridge`。
- Host 与 Client 代码注释使用中文，并保持“为什么这样做”的说明，而不是复述代码。
- 自身代码使用 2 空格缩进、单引号、分号、尾随逗号；`vendor/` 沿用上游风格。源文件统一 LF 换行（见 `.gitattributes` / `.editorconfig`）。
- `lib/` 按职责分层：`lib/dialogue/` 不处理 SIP，`lib/sip/` 不处理选项/模型，`lib/media/` 不接触 DSH 服务，`lib/tools/` 只做工具层校验和结果渲染；新增功能优先放在已有分层中，不要把业务逻辑堆回 `index.js`。
- `client.js` 必须保持单文件 UMD 工厂：DSH 通过 `window.__ModuleLoader__.load()` 加载它，不能拆成浏览器端 ESM 依赖。
- 运行时不要读写仓库内文件；只有 `passwordFile`、`tlsCaFile`、`tlsCertFile`、`tlsKeyFile` 按用户配置的绝对路径读取；呼叫日志默认开启，只向默认路径（`$DSH_HOME/logs/sip-notify-calls.jsonl`）或用户配置的 `callLogFile` 绝对路径追加呼叫元数据，`callLogEnabled: false` 时完全不写，不得记录正文、转写、原始音频或完整号码。
- 所有外部输入（模型参数、配置、SIP 对端数据、语音转写、LLM 输出）都要在边界处做形状/范围校验；新增错误路径时确保不放行、不遗留忙标志、不泄漏资源。

## 修改配置项

配置字段分布在多个文件，新增或改名字段时要一起检查：

1. `lib/config-schema.js`：声明字段、类型、默认值、数值范围、`.volatile()`。
2. `lib/config.js`：`DEFAULTS`、`normalizeConfig()` 的解析/校验/返回字段；若涉及对话默认值，改 `lib/dialogue/templates.js` 的 `DIALOGUE_DEFAULTS`。
3. `client.js`：`zh`/`en` 词典、`DIALOGUE_DEFAULTS` 副本（如有）、`makeDraft()`、`validateDraft()`、`buildOperations()`，以及表单控件所在的分区。
4. `test/client.test.js`、`test/dialogue.test.js`、`test/plugin.test.js` 中对应的默认值/校验/保存测试。
5. `README.md` 配置字段表、`config.example.yml`（示例需要时），以及受影响的 `docs/` 文档。

客户端校验只用于尽早提示；Host 的 `normalizeConfig()` 仍是最终规则。任何一端放宽/收紧都要同步另一端，并保证前端保存的 operations 覆盖全部字段。

## 修改对话或审批行为

- 结果语义的源头在 `DialogueService`（`askDecision` / `askApproval` / `notifyCompletion`）和 `lib/approval/phone-bridge.js`。
- 必须保持的不变量：
  - 三个开关默认关闭，关闭时不拨号；
  - 校验失败、超长、未登记收件人、缺少模型/STT/TTS 服务都在合成或拨号前失败；
  - 只有分类器返回明确选项且置信度达标才是 `confirmed` / `allowed-once`；
  - 识别失败、分类失败、`unclear`、电话未接通/忙线都不能放行；
  - 审批桥的 `finish()` 只能解析一次，任何迟到结果都不能覆盖已返回结果；
  - 电话忙或电话失败时不得并发拨号，也不得把桌面已经拒绝的结果改成允许。
- 修改这些不变量时，同步更新 `docs/DIALOGUE_DESIGN.md` 的流程/结果表和对应测试名称。

## 维护 `vendor/vexyl-sip`

`vendor/vexyl-sip/` 是 `@vexyl.ai/sip` 1.0.4 的本地修改副本（MIT，原许可证保留在目录内），不是从 npm 安装的普通依赖。本地改动与升级方式见 `vendor/vexyl-sip/README.md`：

- 用 `dsh-sip-notify patch` 注释标出补丁点，尽量保持改动局部化，不整体重排上游文件。
- 改 vendored 代码后必须跑完整 `npm test`（尤其 `notify.test.js` 的 TLS/SRTP、多编码和回复识别用例）。
- 更新上游版本时保留补丁说明，并更新 `THIRD_PARTY_NOTICES.md`、本文件与 `vendor/vexyl-sip/package.json` 的版本描述。

## 文档

- `README.md`：安装、配置、工具接口、能力边界的唯一完整入口。配置字段表以它为准。
- `docs/DETAIL.md`：DSH 插件详情页展示文案，保持简短、面向使用者。
- `docs/DIALOGUE_DESIGN.md`：短语音的能力边界、流程、结果映射、模板规则与测试映射。
- `docs/ARCHITECTURE.md`：模块职责、调用链、SIP 栈生命周期与媒体路径。
- `docs/SECURITY.md`：凭据、传输、审批授权与数据流的安全边界。
- `THIRD_PARTY_NOTICES.md`、`vendor/vexyl-sip/README.md`：第三方代码与修改说明。
- 修改工具参数/返回字段时同步 README 的“工具与返回”；修改配置默认值/范围时同步 README 配置表与 `docs/DIALOGUE_DESIGN.md` 的不变量表；修改架构或文件职责时同步 ARCHITECTURE 的模块表。

## 提交前检查

```powershell
npm run check
npm test
git status --short --untracked-files=all
```

- 确认没有把 `node_modules/`、`secrets/`、`*.local.json`、`test/.tmp-*`、含真实密码/证书私钥的 profile 配置或日志加入暂存区。
- 确认 README/详情/设计文档中的默认值、范围、工具返回与代码一致。
- 确认测试全部通过（G.722 可因缺少 ffmpeg 跳过），并记录手动联调未能覆盖的部分。
- 一个建议的提交拆分：`feat: initial SIP notification plugin` 作为初始提交；之后每次改动按“代码 + 测试 + 对应文档”一起提交，避免文档漂移。
