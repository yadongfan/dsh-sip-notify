# 开发指南

## 环境

- Node.js 20 及以上（当前开发与测试使用 Node.js 22）。
- 可选的 ffmpeg：需要带 `g722` 编码器；可用 `DSH_SIP_NOTIFY_FFMPEG` 指定路径。没有 ffmpeg 时 G.722 测试会自动跳过，SDP 也不再 offer G.722。
- DeepSeek Harness `^0.4.0-rc.1`。客户端表单依赖 DSH 的 `plugins.row.config` / `settings.section` / `sidebar.panellist` / `sidebar.panellist.trailing` / `main` / `shell.overlay` 插槽、`configForms` 服务（`get(id)` 返回快照、订阅与 `mutate`，经 `ctx.inject` 延迟获取）、`locale` 服务、`layout.selectPanel`（点击短信通知打开面板）与 `form.state` / `form.mutate` 约定；Host 入口依赖 `tools`、可选的 `textToSpeech`（`ttsProvider: xiaomi` 时改用小米 API，不依赖 DSH TTS）、可选的 `speechToText`、`llm`、`skills`、`credentials`、`connection.fetch`、可选的 `webServer.registerUpgrade` 和 `approval/request`、`user-questions/request`。

```powershell
npm ci
npm test
npm run check
```

- `npm test` 依次运行 `test/notify.test.js`、`test/dialogue.test.js`、`test/contact.test.js`、`test/plugin.test.js`、`test/ai-mode.test.js`、`test/ai-reception.test.js`、`test/ai-sms.test.js` 和 `test/client.test.js`。全部是离线测试，使用本地模拟 SIP 服务器与测试专用自签证书，不需要真实 SIP 账号。
- `npm run check` 依次跑三道零依赖检查：`scripts/check-syntax.mjs` 对所有 `.js` / `.mjs`（跳过 `.git`、`node_modules`、`secrets`、缓存目录、`test/.tmp-*` 与拼接前的 `src/client/` 片段）运行 `node --check`；`scripts/check-architecture.mjs` 用静态 import 检查分层边界与客户端片段约束；`scripts/build-client.mjs --check` 确认 `client.js` 与 `src/client/` 一致。
- `npm run build:client`：修改 `src/client/` 后重新生成 `client.js`（零依赖文本拼接）。不要手改生成产物。
- 如果 `G.722 16 kHz is negotiated ...` 显示为 skipped，说明当前机器没有带 G.722 编码器的 ffmpeg；这不算失败。

## 测试分组

| 文件 | 覆盖内容 |
|---|---|
| `test/notify.test.js` | 音频重采样/抗混叠/响度/WAV、RTP 20 ms 绝对节拍、配置与密码校验、`Config` schema、volatile 配置重读、小米 MiMo TTS 配置校验/请求形状/WAV 解码/取消与错误路径、连接参数变化重建 SIP 栈、启动预热注册与退避清理、SIP 注册认证、注册过期补注册、旧栈迟到响应防护、续期退避与清理、服务器断流作废注册并立即重注册、403 重注册后仅重试一次（含二次失败继续报错）、注册流保活/非注册空闲回收、vendored TCP 断流上报、呼叫日志 JSONL 追加/路径切换/失败隔离/卸载清理/元数据脱敏、日志尾部读取/大日志逆序分块分页（损坏行/超长行/越界/事件过滤）与只读 HTTP 路由、直接 INVITE、无人接听取消、TLS + SRTP、Opus/G.722/PCMU 双向媒体、回复识别、同一通电话两轮对话、仅响铃呼叫（接通静默挂断不发送 RTP、振铃超时按已送达返回）、SNI 与 TLS 失败处理、入站 INVITE 振铃/接听（含启动后未外呼即可接听、Opus-only 与 PCMA+SDES-SRTP 协商）、未接通来电（拒接/超时/主叫取消）与未接通外呼（本地取消/对端拒接/忙线/无法接通/503 真失败）的呼叫记录分类与 `missed-call` 事件、实时外呼 PCMU RTP、AI 外呼播报原文/转写日志、SIP MESSAGE 收发与中文编码、手机网关路由（始终发往目标、X-VSA-SMS-Id 头、3500 字节拒绝）、可信网关回执与 `X-VSA-SMS-From` 信任边界、短信日志同 id 状态合并、实时外呼挂断后对端无最终响应时本地清理待决对话 |
| `test/dialogue.test.js` | 对话默认值/校验、选项归一化、模板变量与字数、LLM 分类解析与路由、两轮澄清、不明确/静音/ASR/模型失败、完成通知、电话确认/完成/审批仅响铃模式（不概述/不合成/不收音/不判定，确认不产生选择且提问桥保持桌面提问卡，审批始终 `unavailable`）、长/英文确认问题与完成结果概述/翻译、审批原因概述与失败回退、审批电话结果映射、宽限期、取消与忙线桥接、裁决后撤回桌面待审批提示 |
| `test/plugin.test.js` | 三个开关默认关闭、四个工具/四个技能/前置审批监听器注册、关闭时拒绝、关闭时委托、呼叫日志/状态/动作路由注册与真实注册快照字段、手机网关分机配置校验、状态路由 section 校验与分页/搜索参数收敛、`SipPhoneService` 总览/分页/shell 集成与不含备注的 contactHints、媒体桥双向 PCM 转发与挂断清理音频队列/长轮询、手机服务 403 重注册重试一次、运行期未接来电列表与 `ack-missed` 确认/去重、`sip_transfer` 工具开关/活跃通话/参数校验与 NOTIFY 终态判定 |
| `test/contact.test.js` | `ContactStore` 字段/长度/号码校验、新增编辑删除与号码唯一性、磁盘重建与损坏/缺失文件回退，`mergeContacts` 保留配置别名并叠加联系人资料，`SipPhoneService` 的 `contact-save`/`contact-delete` 动作、快照合并、拨号按联系人号码解析、`aiAnswerScope: "contacts"` 认联系人档案、不写回 `recipients`，以及 5000 条联系人下默认分页/搜索/越界/超大 limit/负数参数收敛 |
| `test/ai-mode.test.js` / `test/ai-reception.test.js` | AI 配置默认值与枚举/范围校验、`aiWorkspaceDir` 默认目录与绝对路径校验、会话标题按客户名+号码生成且保留号码/限制 UTF-8 字节、客户通话转写种子事件顺序与未回复错误收尾、无客户语音/失败通话与通话记录头种子、启动回填遗漏通话并挂接历史孤立会话（幂等、不抢占其它工作区已记账会话）、客户通话写入工作区并回填 `dshSessionId`、机主会话在配置工作区打开并写入标题、机主任务创建/续用会话后关闭结构化输出、`speakable()` 提取 persona 块正文兜底、接听范围（全部/联系人/白名单/机主）、振铃即触发 `incoming-call` 与立即 AI 接听、AI 模式即使开启延迟开关仍立即接听、状态快照在 AI 模式标记 `aiAutoAnswer`/`aiAutoAnswerDelayMs: 0`、实时通话模式开启延迟时标记等待秒数、实时通话延迟转 AI 的等待/手动接听取消/结束清理/切到 AI 模式立即接听/最新范围复核与超时上限、AI 电话两级静音/自适应 VAD/pre-roll/短句续说保护（软静音探测、残句合并、明确短回答不误伤）与 `captureReply` 前摇音频不参与 VAD、客户接待多轮概要与会话记忆隔离、客户记忆注入选择（AI 档案优先、手记新的优先、1200 字预算、最近 3 通概要）与快照里生效/超出预算口径、`parseOrganizedMemory` 校验非空/清理空白/≤800 字、AI 记忆整理预览不落盘/审批式应用/stale 签名拒绝/撤销与编辑后不可撤销/仅手记超 500 字拒绝、多轮助手历史按 DSH Message 契约携带 model 来源（严格模拟 `llm.stream()` 的 `message.source.replayState` 读取，回归助手消息缺 `source` 导致模型回复失败）、固定问候语 TTS 缓存与音色变更失效、机主任务超时诊断与可配置单轮预算、机主任务执行中等待提示语+等待音、道别/挂断意图识别与否定/任务请求防误判、机主通话道别后不再调用 agent 并主动挂断、失败记录 `failure` 上下文、通话结束立即中止在途 TTS/机主 agent 并释放运行表（不再合成挂断后收尾语），以及 `stateView()` 会话摘要/当前会话通话分页、缺失会话与越界/非法分页边界 |
| `test/ai-sms.test.js` | AI 接管短信：客户短信经 `SipPhoneService` + `AiReceptionService` 端到端回复并复用同一客户线程的记忆（资料/长期记忆/通话概要注入，`includeSms:false` 不重复短信段）、最近 12 条历史与 assistant 模型来源、人工出站记为 `manual` 且不触发模型、重复 `message.id` 去重、失败兜底（`source: system`）不进入后续历史、`dispose` 后停止处理；机主短信经 `OwnerAgentSession`（`new` 首条附带近期短信摘要并复用会话、失败发机主兜底并重建、`single` 续用持久化会话且不带摘要）；`smsReplyLimit()` 取 `aiSmsReplyMaxChars` 与 `smsMaxChars` 较小值 |
| `test/ai-switches.test.js` | 联系人卡片操作栏三开关（机主 / AI 短信 / AI 电话）与设置联动：`peerList`/`addPeerText`/`removePeerText` 与配置同口径；`matchesAnswerScope`（机主始终命中、白名单任何范围优先、`allowlist` 只认白名单、`all`/`contacts` 受 `phoneBlockedFor` 覆盖）；`ContactStore.aiPhonePeers` 屏蔽表持久化/改号跟随/删除清除/非法输入拒绝/损坏文件容错；`mergeContacts` 三开关推导；`SipPhoneService.setAiOwner`/`setAiPhone`/`setAiSms` 与 `aiAnswerScope`/`aiAnswerAllowlist` 双向联动、机主锁定报错、无 `configEditor` 或写回未生效时的内存覆盖与 `warning`、`ctx.fiber.entry` 写回；状态快照 `aiOwnerPeers`/`aiAnswerAllowlist`/`aiPhonePeers` 字段 |
| `test/client.test.js` | 客户端注册（含 `settings.section` 的 SIP 分区与 `sidebar.panellist.trailing` 角标；测试用严格上下文代理模拟 Cordis 的注入门禁，未 inject 直读 `configForms` 等服务会抛错）与双语词典、分类设置表单渲染（七个页签与字段归属，语音合成/识别各自独立成页且不混入通话页，含小米 TTS 引擎与按模型显隐的字段，手机网关分机字段不再展示，设置表单根节点自身纵向滚动并保留滚动条）、只读/加载/不可用状态、保存全部字段、传输联动与校验、小米 API Key/音色设计必填校验、客户端/ Host 默认值一致、齿轮直接打开面板内设置视图并经共享 `configForms` 控制器保存/同步/返回、配置服务缺席时的插件页降级、原生设置分区的只读渲染、左侧入口（图标与标题后的弱化模式状态随实时通话/AI 模式切换、状态点在未接来电/未读短信/AI 待处理时变红且不叠加第二枚红点；展开态带 `sip-sidebar-badge-wide` 并由 `data-slot` 样式收回标题后、去掉底色药丸，收起态不带该标记）、拨号盘（分段按钮切换后选中态与提示更新，且不重复显示当前模式药丸）、联系人页（表单新增/编辑/删除经 Host 动作提交，合并联系人快捷项/通话记录/短信会话/AI 会话/全局来电弹窗展示客户姓名与公司；卡片操作栏「机主 / AI 短信 / AI 电话」三开关的 `aria-checked`、位于删除按钮后且不再有独立 AI 面板、机主锁定不发动作、取消机主后恢复单独调整、保存不带 `aiSms`；短信会话头部不再重复三开关且姓名/号码链接跳到联系人设置，已有联系人直接编辑、陌生号码预填新增表单）、AI 自动接听提示（AI 模式立即接听时全局层/主面板不弹手动接听与“AI 接听”按钮，仅显示自动接听状态与“来电已由 AI 接听”通知；实时通话模式的延迟等待保留接听/AI 接听/拒接并显示等待秒数）、AI 会话页（左右两栏各自滚动、超长概要与对话记录完整渲染并展开自滚、默认选中最近会话、切换会话重置详情滚动；失败任务卡片点击展开失败阶段/原因/耗时/请求/执行上下文/DSH 会话 id；客户记忆收进详情头部入口打开的独立弹窗，覆盖容量卡统计与进度条、AI 整理预览/编辑/应用、AI 档案标签与压缩元信息、撤销整理、超预算新增自动整理与取消预览、生效/超出预算标记、手记新增/编辑/删除二次确认与默认选中会话的 threadKey）、来电控制、面板状态药丸（模式与连接状态合一、颜色随状态切换）、通话记录（含未接/拒接/取消/无人接听标签）与短信会话渲染、全局未接来电提示与确认、左侧入口状态点在未接来电确认/短信会话查看后变红与恢复、新短信全局通知与点击通知后经 `ctx.layout` 打开面板并选中会话（含面板未挂载/已挂载两条路径）、未读短信在联系人/标签/会话列表的角标与未读气泡样式、停留后自动标已读、已读存档跨刷新保持、短信输入框 Enter 发送/Shift+Enter 与输入法组合拦截、数千条联系人/通话记录/AI 会话的受限首屏/服务端搜索/加载更多/分页去重/横向溢出样式、每秒轻量 shell 轮询与全局层保留联系人资料 |
| `test/mock-sip-server.js` | 测试用 SIP 服务（非测试文件），独立实现 Digest、SRTP 与 MESSAGE 对端校验，支持注入回复音频 |

测试会启动本地端口并使用随机化的 SIP/RTP 端口。若并行运行多个测试进程，可能发生端口冲突，建议串行执行 `npm test`。测试临时目录固定为 `test/.tmp-*` 并已被 `.gitignore` 排除。

## 代码约定

- ESM（`package.json` 的 `"type": "module"`），Node 内置模块加 `node:` 前缀；`vendor/vexyl-sip` 保持 CommonJS，由 `createRequire` 引入。
- 浏览器实时音频默认使用 HTTP 上行 + 长轮询（`lib/telephony/phone/media-bridge.js`）与 Web Audio；`ws` 仅保留为可选 WebSocket 通道。修改音频协议时同步 `src/client/phone/audio.js` 的 `createSoftphoneAudio()` 与 `CallMediaBridge`。
- Host 与 Client 代码注释使用中文，并保持“为什么这样做”的说明，而不是复述代码。
- 自身代码使用 2 空格缩进、单引号、分号、尾随逗号；`vendor/` 沿用上游风格。源文件统一 LF 换行（见 `.gitattributes` / `.editorconfig`）。
- `lib/` 统一为固定三层 `lib/<分类>/<子类>/<文件>.js`：`app/{host,http}`、`core/{config,errors,logging}`、`telephony/{sip,media,phone}`、`speech/providers`、`conversation/{dialogue,approval,tools,skills}`、`ai/{reception,memory,policy}`。`lib/app/` 是唯一组合根与宿主适配层；`lib/core/errors/` 与 `lib/core/logging/` 是零业务依赖底座，`lib/core/config/` 只允许读取各领域默认值与常量定义；`lib/telephony/{sip,media,phone}/` 是**基础 SIP 组件**，不得 import `speech/`、`conversation/` 或 `ai/`（AI 能力经 `SipPhoneService.setAi(adapter)` 注入，适配器在 `lib/ai/reception/phone-ai.js`）；`lib/conversation/dialogue/` 不处理 SIP，`lib/telephony/sip/` 不处理选项/模型，`lib/telephony/media/` 不接触 DSH 服务，`lib/conversation/tools/` 只做工具层校验和结果渲染；`index.js` 只保留宿主契约与启停顺序。硬边界由 `scripts/check-architecture.mjs` 检查，新增功能优先放进已有分类；`lib/` 根下不再放散文件，也不要恢复旧的一级目录。
- 客户端源码在 `src/client/<功能>/<文件>.js`（`app`、`config`、`i18n`、`overlay`、`phone`、`ui`），文件名不带数字/排序前缀；`src/client/manifest.json` 明确声明片段拼接顺序，经 `scripts/build-client.mjs` 拼接为唯一的 `client.js`。交付物仍必须是单文件 UMD 工厂（DSH 通过 `window.__ModuleLoader__.load()` 加载），片段不能使用 ESM `import`/`export` 或其他 `require`；片段共享工厂作用域，新增/重命名片段后要同步 `manifest.json`，未登记片段会被构建与架构检查拒绝。
- 运行时不要读写仓库内文件；只有 `passwordFile`、`tlsCaFile`、`tlsCertFile`、`tlsKeyFile`、`xiaomiTtsVoiceSampleFile` 按用户配置的绝对路径读取；呼叫日志默认开启，只向默认路径（`$DSH_HOME/logs/sip-notify-calls.jsonl`）或用户配置的 `callLogFile` 绝对路径追加呼叫元数据、短信记录（含正文）与 AI 通话的播报原文/转写；普通通知、确认与审批电话不记录口播正文或转写。`callLogEnabled: false` 时完全不写；不记录原始音频、密码或完整号码。联系人档案是单独的用户维护数据，只写默认路径 `$DSH_HOME/logs/sip-notify-contacts.json`，保存号码、姓名、公司/单位与备注，不受 `callLogEnabled` 控制，也不改变配置中的通知对象白名单。
- 所有外部输入（模型参数、配置、SIP 对端数据、语音转写、LLM 输出）都要在边界处做形状/范围校验；新增错误路径时确保不放行、不遗留忙标志、不泄漏资源。

## 修改配置项

## 组件启停（DSH 组合包行）

- 组合包在 `cordis.patch.yml` 注册三行：基础 SIP（根行 `@local/dsh-sip-notify`）、AI 功能（`@local/dsh-sip-notify/ai`，默认启用）、审批电话（`@local/dsh-sip-notify/approval`，`disabled: true` 默认停用）。插件管理页的「包含的组件」直接显示这三行，行开关由 DSH 写入 profile 的 `cordis.patch.yml`。
- 入口：根行 `index.js` + `lib/app/host/runtime.js`（基础运行时）、`lib/app/host/ai-component.js`（AI 适配器/对话服务/四个工具/四个技能/提问桥）、`lib/app/host/approval-component.js`（审批桥）；三行通过 `lib/app/host/bundle-registry.js` 协作，基础行或 AI 行变化时子行自动挂接或摘除。
- 依赖：AI 行需要基础运行时；审批行需要基础运行时与 `DialogueService`（AI 行）同时存活。行停用或重载时 `ctx.effect` 清理器逆序摘除全部注册并 `dispose` 适配器。
- 新增/修改组件行时同步 `package.json` 的 `exports`（`./ai`、`./ai/locale/*.json`、`./ai/icon`、`./approval`、`./approval/locale/*.json`、`./approval/icon`）、`cordis.patch.yml`、`locale/ai/`、`locale/approval/`、`README.md`、`docs/ARCHITECTURE.md` 与 `test/plugin.test.js`。
- 配置里不再有 `componentSipEnabled`/`componentAiEnabled`/`approvalPhoneEnabled`；审批行为参数（`approvalRingOnly`、`approvalRecipient`、`approvalPromptTemplate`、`approvalPhoneDelayMs`）仍保留在配置中。

配置字段分布在多个文件，新增或改名字段时要一起检查：

1. `lib/core/config/config-schema.js`：声明字段、类型、默认值、数值范围、`.volatile()`。
2. `lib/core/config/config.js`：`DEFAULTS`、`normalizeConfig()` 的解析/校验/返回字段；若涉及对话默认值，改 `lib/conversation/dialogue/templates.js` 的 `DIALOGUE_DEFAULTS`。
3. `src/client/`：`i18n/locale.js` 的 `zh`/`en` 词典、`config/defaults.js` 的 `DIALOGUE_DEFAULTS` 副本与数值范围、`config/draft.js` 的 `makeDraft()`/`validateDraft()`/`buildOperations()`，以及 `config/form.js` 中表单控件在 `CONFIG_TABS` 里所属的分类页签（连接与账号/通知对象/通话与短信/语音合成/语音识别/AI 电话/高级）；「AI 电话」页内再分「基本」与「高级」两个子页签（基本：功能开关、各功能的语音/仅响铃方式、审批收件人与 AI 接听常用项；高级：判定模型与阈值、口播模板、对话节奏与机主任务参数），改完运行 `npm run build:client`。
4. `test/client.test.js`、`test/dialogue.test.js`、`test/plugin.test.js` 中对应的默认值/校验/保存测试。
5. `README.md` 配置字段表、`config.example.yml`（示例需要时），以及受影响的 `docs/` 文档。

客户端校验只用于尽早提示；Host 的 `normalizeConfig()` 仍是最终规则。任何一端放宽/收紧都要同步另一端，并保证前端保存的 operations 覆盖全部字段。

## 修改语音合成引擎

- `ttsProvider` 默认 `dsh`，保持 DSH `textToSpeech` 行为；`xiaomi` 只在 `lib/speech/providers/dsh-speech.js` 的入口分流到 `lib/speech/providers/xiaomi-tts.js`，**只替换 TTS**，STT 与 LLM 判定/概述仍走 DSH。
- 小米适配层统一返回 `{ rawPcm, sampleRate }` 单声道 PCM16LE，要求 WAV 为 16-bit PCM、单声道或双声道（下混）、采样率不低于 8000；`ttsTimeoutMs` 与取消信号同时生效，HTTP/解析错误必须变成可读错误，不能静默回退到 DSH 合成。
- `xiaomiTtsApiKey` 只放进 `api-key` 请求头，不写入错误信息、日志、工具返回或模型输入；`xiaomiTtsVoiceSampleFile` 只读绝对路径的 `.mp3`/`.wav`，Base64 后不超过 10 MB。模型/音色白名单与 `lib/core/config/config.js`、`config-schema.js`、`src/client/config/defaults.js` 保持一致。
- 修改请求形状（`messages` 的 user/assistant 角色、`audio.format`、预置/文本设计/音频复刻三种模型参数）时，同步 `test/notify.test.js` 的小米 TTS 用例和 README 的“语音合成引擎”一节。

## 修改对话或审批行为

- 结果语义的源头在 `DialogueService`（`askDecision` / `askDecisions` / `askApproval` / `notifyCompletion`）、`lib/conversation/approval/phone-bridge.js` 和 `lib/conversation/dialogue/question-bridge.js`。
- 必须保持的不变量：
  - 三个开关与 `decisionRingOnly`、`completionRingOnly`、`approvalRingOnly` 默认关闭，关闭时不拨号；
  - 仅响铃模式不概述、不合成、不播报、不收音、不判定：`decisionRingOnly` 只提醒回桌面处理，返回 `status:"rung"` 且不产生选择结果，普通提问的桌面提问卡保持等待；`completionRingOnly` 接通后静默挂断，振铃超时仍返回 `status:"rung"`/`answered:false` 视为送达；`approvalRingOnly` 始终返回 `unavailable`（fail-closed），不得放行、拒绝或撤回桌面审批提示；
  - 校验失败、未登记收件人、缺少模型/STT/TTS 服务、概述后仍超长都在合成或拨号前失败；问题/结果/审批原因超长或以英文为主时只先做概述/翻译，对外返回原始 `question`/`result`，不改变选项、判定或授权语义；
  - 只有分类器返回明确选项且置信度达标才是 `confirmed` / `allowed-once`；
  - 识别失败、分类失败、`unclear`、电话未接通/忙线都不能放行；
  - 审批桥的 `finish()` 只能解析一次，任何迟到结果都不能覆盖已返回结果；
  - 电话忙或电话失败时不得并发拨号，也不得把桌面已经拒绝的结果改成允许。
  - 电话给出终态后必须中止交给下游（浏览器审批转发）的派生 signal，让等待中的桌面审批提示自动撤下；原始执行 signal 不得被中止。电话返回 `unavailable` 时不得撤回桌面提示，关闭审批电话时不得改写请求对象。
  - 提问电话桥只在 `decisionEnabled` 开启且请求的每一题都是单选、2–6 个合法选项、无 `intent` 时参与（一题或多题均可）；关闭、配置无效或任一题不可电话作答时必须直接 `next()` 且不改写请求对象。桌面先答则取消电话并采用桌面答案；电话先答则必须把每题的 `decision.id`/`decision.label` 精确映射回 DSH 原始选项 label，并中止派生 signal 撤回桌面提问卡；`unclear`、错误、任一题无法对应或外部取消不得伪造答案，也不得返回部分答案。忙线让位桌面，不并发、不排队。
  - 多题请求必须只调用一次 `askDecisions()`（同一通电话逐题询问），不得逐题拨号；每题各自最多 `decisionMaxTurns` 轮且只把当前题的转写交给分类器；当前题未明确时不得跳到下一题，整份请求只有全部题目都明确才可返回 `confirmed` 与完整 `answers`。
- 修改这些不变量时，同步更新 `docs/DIALOGUE_DESIGN.md` 的流程/结果表和对应测试名称。

## 修改 SIP 注册与实时通话

## AI 对话工作区

- `aiWorkspaceDir` 留空时由 Host 规范化为 `$DSH_HOME/workspaces/ai-conversations`，非空时只接受绝对路径；目录不存在时创建并注册为 DSH 工作区「AI 对话」，已存在则复用。
- 所有 AI 通话都必须能在工作区找到：客户通话（含接管前 AI 阶段、未取得客户语音或失败）通过 `lib/ai/reception/ai-workspace.js` 写成导入式 DSH 会话：`sessionData.create(id, {cwd}, {seed})` → `agents.createFromData(data)` → `dispose()` → `workspace.attachSession(id)`，并回填通话记录 `dshSessionId`。工作目录从 DSH 0.4 的 `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)` 读取（旧宿主回退 `workspace.path`）。种子必须 seq 从 0 连续、time 非递减、首轮带空 `system/message` 头；记录头由 `buildAiCallNote()` 生成并放在最前，随后按真实顺序保留开场问候、客户与 AI 的每条发言（每条有效发言单独一个 turn；只有客户话语没有 AI 回复时该轮以 `SIP_AI_NO_REPLY` 错误收尾），允许只有 AI 播报或只有记录头的会话。客户会话不挂载预设或工具，不能把客户来电升级成可执行工具会话；机主任务沿用其 agent 会话，未创建成功时按同样格式补齐。
- 启动时 `syncWorkspaceSessions()` 串行扫描本地全部非 `talking` 通话：已归属目标工作区的会话跳过；未归属任何工作区且会话仍存在的直接 `attachSession`；已被其它工作区记账的不移动；会话缺失或从未创建时按轮次重建并回填新的 `dshSessionId`。启动回填由 `runtime.start()` 触发，工作区相关服务尚未就绪时短退避重试；回填与新通话收尾共用串行链，避免并发重复建会话。`phone.action({ action: 'ai-workspace-sync' })` 可手动触发同一流程。
- 标题统一用 `buildAiSessionTitle(name, phone)`：按「客户名 号码」生成，号码优先完整保留，UTF-8 不超过 110 字节；新机主任务会话在创建时也写入相同规则的固定标题。机主会话优先用 `aiOwnerCwd`，否则用 `aiWorkspaceDir`，并挂到对应工作区。
- 工作区/会话服务不可用（例如旧宿主或测试替身）时 `publishAiConversation()` 返回空字符串、机主会话照常创建，只记日志，不阻断通话、概要或短信；`callLogEnabled=false` 不影响 AI 工作区会话。

## 修改 SIP 注册与实时通话

- 启动预热由 `apply()` 末尾的 `notifier.start()` 触发，必须非阻塞且不占 `_busy`；未配置 `server`/`username` 或 `register`/`inboundEnabled`/`smsEnabled` 全关时保持空闲。启动失败按 1s 起、封顶 60s 的指数退避重试，`dispose()` 必须清理启动/续期定时器，且卸载后的迟到结果不得改状态。
- `register: true` 时向 vendored 传输层传 `streamIdleTimeoutMs: 0`（出站 TLS/TCP 流不按空闲销毁并开启 TCP keepalive）；服务器流关闭只应作废属于当前栈、当前配置签名的注册并触发后台重注册，旧栈或对端 Contact 直连流关闭不得误伤注册；`register: false` 保持默认 120s 空闲回收。
- 403 恢复只在 `register: true`、信号未取消且错误文本命中 403/Forbidden 时刷新注册并重试一次；通知/确认/完成/审批/AI 外呼走 `_runCall()`，实时软电话外呼走 `SipPhoneService._withForbiddenRetry()`，不得双层重试或无限重拨。
- 挂断：出站最多两次直连 BYE；入站直连超时（≤1200 ms）后临时把目标/路由改为配置的 SIP 服务器重发一次（≤1500 ms），结束后恢复路由字段；最终结果写入 `_lastByeResult`，由 `_recordCall()` 记入 `byeStatus`/`byeVia`/`byeError`/`byeTarget`/`byeRouteCount`，超时仍须本地清理并释放 `_busy`。
- 实时外呼在振铃中挂断或振铃超时须发 CANCEL，并安排本地兜底结束迟迟没有最终响应的待决 Dialog；取消后迟到到达的 200 OK 必须补发 BYE，不能把活动对话与 RTP 端口留在栈里。实时音频队列与 AI 在途任务在收到 `live-call` ended 后必须立即释放，不能等超时。
- 实时通话在 `_finishLiveCall()` 无论是否接通都记一条日志（`declined`/`missed`/`cancelled`/`no-answer`/`failed` 或 `completed`）；只有 `missed` 发 `missed-call` 事件，`SipPhoneService` 在内存保存最近 50 条供 `missed` 状态与 `ack-missed` 使用，不依赖日志开关、不跨重启恢复。
- 呼叫/短信日志内容边界：短信正文、AI 通话 `broadcastText`/`transcript` 与实时通话挂断诊断可写入；普通通知、确认与审批电话不写入口播正文或转写，任何模式都不记录原始音频、密码、完整号码或 SIP 认证头。写入失败只记诊断日志，不得改变呼叫结果。

## 大数据列表与状态轮询

- `GET /api/sip-notify/state` 默认总览只返回第一批数据：联系人 50（上限 200）、呼叫记录 30（上限 100）、短信 200（上限 500）、AI 会话摘要 30（上限 100）与当前/指定会话通话 10（上限 50）。`section=shell` 只返回实时通话/注册/未接/未读数、运行期最近 50 条短信与当前通话涉及的 `contactHints`，不能在其中读取日志或构建 AI 列表；`section=contacts|calls|messages|aiThreads|aiThread` 配合非负 offset/limit、`contactsQuery`（最多 100 字）与 `threadKey`（最多 256 字）按页取数；未知 section 由 `http.js` 返回 400。`phone.state()` 直接调用时也要自行收敛负数/0/超大 limit/offset，越界返回空列表且 `hasMore: false`。
- `CallLogger.readPage()` 必须是“最新在前”、64 KiB 块从文件尾部反向扫描，跨块边界/损坏行/单个超长行都要正确解析；单页扫描预算默认 8 MiB（`readRecent()` 仍走尾部 512 KiB 预算并保持返回形状），不能改为整文件 `readFile`。`ContactStore.inspect()` / `AiSessionStore.inspect()` 只读访问内存数据，禁止为分页再次 `structuredClone` 整份档案；`revision` 用于 `SipPhoneService` 缓存合并联系人/提醒客户端刷新。
- `state()` 的 `contactHints` 只含展示字段（姓名/公司/号码/别名），不得包含联系人备注；客户端用 `contactHints + 已加载联系人` 建索引解析姓名，并保持旧快照（没有分页元数据）的本地过滤回退，避免破坏旧宿主/测试夹具。
- 客户端首屏请求一次完整总览，之后每秒只请求 `?section=shell` 并把新增消息/提示合并进现有数据；列表修订变化仅刷新当前页签第一页。联系人搜索由 ContactManager 调 `loadContactSearch()` 走 Host 分页；加载更多分别更新 `contacts/calls/aiThreads/aiThreadDetail` 并按钮显示加载态；翻页遇到 offset 漂移产生的重复记录必须去重。拨号/短信页的快捷联系人分别最多渲染 24/12 个，不能把已加载的数百条全部画成按钮。
- `state()` 必须同时返回分域修订号 `revisions.contacts/calls/messages/ai`，`revision` 保留为合并值兼容旧客户端；`messages` 修订覆盖日志 stat、运行期 `_messages.length` 与 `_smsRevision`（网关回执状态更新），`contacts` 复用已缓存合并联系人版本而不是每次重算哈希。客户端 shell 轮询只比较当前页签对应分域（AI 会话更新不能触发联系人/记录列表请求），旧 Host 缺少 `revisions` 时退回整份 `revision`；`document.visibilityState === 'hidden'` 时面板暂停 shell 轮询，`visibilitychange` 恢复可见时立即补拉。回归测试 `test/client.test.js` 的 `the phone panel refreshes only the active tab when its section revision changes` 与 `test/plugin.test.js` 的分页 state 用例覆盖此契约。
- 客户端音频资源必须在通话结束时释放干净：`createSoftphoneAudio` 的 `cleanup()` 断开并置空 MediaStream/节点、清空 `pendingSamples/sendQueue/playbackQueue`、对 `audioContext.close()` 的 Promise 捕获拒绝；拨号按键音共享的 `AudioContext` 在最后一次按键约 400 ms 后主动 `close()` 并置空，不能作为常驻单例保留。`CallMediaBridge.close()` 必须遍历等待者调用 `finish(null)`（清超时定时器与 Map/数组）而非直接 `resolve`，并终止所有页面 WebSocket；`WebSocketServer` 必须设置 `maxPayload`（256 KiB）。`CallLogger.readPage()` 反向读块必须按 `bytesRead` 循环补齐，遇到短读不能把未读缓冲当数据或漏行续拼。

## AI 电话轮次判定

- AI 电话的收音配置独立于普通通知/确认的 `silenceTimeoutMs`：`aiSoftSilenceMs` 是软静音探测（先做一次 ASR，完整才提前收尾），`aiHardSilenceMs` 才是最终结束本轮的静音上限且必须不小于软静音；`aiMinSpeechMs` 过滤喘气/爆音，`aiPreRollMs` 从 `SipNotifier.getRecentAudio()` 取最近对方音频补前摇（只并入最终 PCM，不参与 VAD），`aiShortUtteranceWaitMs` 给“嗯/然后/帮我/我想问一下”等明显残句一个续说窗口。改这些字段时必须同步 `lib/ai/reception/defaults.js`、`config-schema.js`、`config.js`、客户端副本/表单/词典、README、config.example.yml 与 `test/notify.test.js`、`test/ai-reception.test.js`、`test/client.test.js`。
- 软静音探测的 ASR 结果按 `audioVersion` 失效：探测期间用户又说话时迟到的 `done` 必须丢弃，不能把旧片段的完整判断当成当前轮结束；同一段音频的探测转写会缓存给最终结果复用，避免重复调用 STT。短句续说最多两次，合并后的文本仍明显不完整时按识别失败处理，不得把残句交给 LLM 或机主 Agent。
- 残句判断只做保守名单（语气词、连接词结尾、明确的请求开头），完整的短回答（好的/不是/可以/我看一下/再见）不能被拦截。回归测试见 `test/ai-reception.test.js` 的 `endpointing only guards obvious fragments...`、`captureReply keeps pre-roll audio...`、`soft silence probe ends a complete utterance...`、`a short fragment waits for the caller to continue...`。

## 修改联系人模块

- 存储与校验在 `lib/telephony/phone/contact-store.js`：字段限额、SIP 用户字符、号码唯一性、最多 5000 条；写盘用临时文件原子替换，失败要回滚内存；`callLogEnabled` 不影响联系人存储，联系人也不写入日志或模型工具的收件人白名单。
- `SipPhoneService` 用 `mergeContacts()` 把配置 `recipients` 与存档按号码合并（配置别名优先保留，自定义姓名/公司/备注/标签叠加到同一项），按联系人版本与 recipients 签名缓存结果与索引，`state({section: 'contacts', contactsOffset, contactsLimit, contactsQuery})` 只返回请求页；`contact-save`/`contact-delete` 经 `/action` 进入并递增版本。联系人号码只能用于面板拨号、短信与 AI 接听范围（`aiAnswerScope: "contacts"` 同时匹配配置对象、白名单与联系人），不能放开 `sip_notify` 等工具的别名校验。
- 客户端统一用 `src/client/phone/contacts.js` 的 `contactSummary()` / `contactPrimary()` 从快照联系人解析展示名与元信息；号码出现的任何位置（拨号快捷项、通话记录、短信会话与气泡、AI 会话与详情、来电/活跃通话条、全局弹窗与未接提示）都应带入姓名/公司，不要直接回退成裸号码。新增联系人动作要同步 `src/client/phone/contact-manager.js` 的 `ContactManager` 与中英词典，并重新构建 `client.js`。
- `AiReceptionService` 通过 `contactFor` 回调读取合并联系人，仅将姓名/公司复制进客户资料和提示词，不注入备注或号码；新增联系人字段时检查 `test/contact.test.js` 与 `test/ai-reception.test.js`。

## 修改 AI 短信

- 开关只由 `ContactStore.aiSmsPeers` 持有（`setAiSms()`、`aiSmsEnabled()`、`aiSmsPeers()`；`save(contact, { aiSms })` 与联系人资料同一次原子写盘；编辑改号时开关跟随到新号码、删除联系人时清除）。`set-ai-sms` 动作写同一份存储，`mergeContacts()` 与 `state()` 的 `aiSmsPeers`/`aiSmsEnabled` 只是投影；不要写进 `recipients`、`contact` 字段或模型提示词里的备注。机主号码（`aiOwnerPeers` 命中）的 AI 短信始终为开（`isAiSmsEnabled` 返回 true，`mergeContacts` 推导为开），`set-ai-sms` 关闭机主号码要报错提示先关「机主」开关；客户端在机主开启时把另两个开关渲染为禁用并显示锁定说明。
- `AiSmsService.onSms(message)` 只处理 `isAiSmsEnabled(peer)` 为真的号码（未开启的号码只走普通短信收件箱）；入站按号码串行排队，轮到本条时才写入线程，相同 `message.id` 只处理一次；出站来源由 `_pendingOut` 在 `sendSms()` 同步 `emit('sms')` 时识别为 `ai`/`system`，否则记为人工 `manual`（人工出站不触发模型但会进入后续上下文）。
- 客户短信回复：`buildCustomerMemoryBlock(thread, '', { includeSms: false })` 注入客户资料/长期记忆/通话概要，最近 12 条非 `system` 短信作为对话历史（assistant 必须带 model `source`，由 `turnsToMessages` 生成）；模型失败/超时发送 `AI_SMS_FALLBACK_TEXT`（`source: system`），不得进入后续模型历史或机主摘要。
- 机主短信（`aiOwnerPeers`）：走 `OwnerAgentSession.ask(text, undefined, { channel: 'sms', context, maxChars })`，与机主电话共用 `aiOwnerSessionMode`；`new` 模式新会话首条附带约 1200 字近期短信摘要（`resumed` 为真或已发送过则不再附带），同进程内复用，失败/超时后发送 `AI_SMS_OWNER_FALLBACK_TEXT` 并关闭重建；`single` 模式续用持久化会话（外部会话只解除引用）。仍受 DSH 权限/审批/沙箱约束，只允许查询/读取类。
- 发送前统一用 `smsReplyLimit(config)` 取 `aiSmsReplyMaxChars`（20–1000，默认 300）与 `smsMaxChars` 的较小值；`dispose()` 后不再处理任何短信。回归测试见 `test/ai-sms.test.js`、`test/contact.test.js`、`test/ai-mode.test.js`、`test/client.test.js`；`lib/ai/reception/sms.js` 只依赖会话存储、`chat.js`、`owner-agent.js` 与 `defaults.js`，不要反向依赖 `SipPhoneService`。

## 修改三开关与接听范围（机主 / AI 短信 / AI 电话）

- 数据归属：机主开关是配置 `aiOwnerPeers`（`addPeerText`/`removePeerText`/`peerList` 与设置页的号码文本同口径：逗号/空格/分号分隔，写回时用逗号连接）；AI 电话开关写配置 `aiAnswerAllowlist`，并在 `ContactStore.aiPhonePeers` 记/清该号码的屏蔽（只记 `enabled: false`）；AI 短信开关只存 `ContactStore.aiSmsPeers`。三者都不进 `recipients` 或提示词备注。
- 判定口径（`lib/ai/policy/policy.js` 的 `matchesAnswerScope`，`AiReceptionService` 透传 `phoneBlockedFor`）：机主始终命中；`aiAnswerAllowlist` 在任何范围下都优先命中（设置页手改白名单立即生效）；`scope === "allowlist"` 时未进白名单一律不接；`all`/`contacts` 范围下先看 `phoneBlockedFor(peer)`（被屏蔽则不接），`contacts` 再认 `recipients` 或联系人档案，`all` 全部接。`shouldAutoAnswer`/`shouldDelayedAutoAnswer` 都走同一口径。
- 写回与覆盖：`SipPhoneService._editPluginConfig(mutator)` 通过 `ctx.get("configEditor").edit(entry, fn)` 写回插件行（优先 `ctx.fiber.entry`，否则扫描 `entries` 匹配 id/name/moduleName/options 或 `config.inboundEnabled !== undefined`）；`_persistConfigFields(patch)` 写回后若 `rawConfig[key]` 已等于目标值则清内存覆盖，否则记入 `_configOverrides[key]` 并返回 `{ persisted: false, warning }`，运行期统一读 `_effectiveConfig()`（内存覆盖优先）。无 editor 或 `edit` 抛错同样降级为内存覆盖 + warning，不要静默丢开关。
- 客户端三开关由 `src/client/phone/contacts.js` 的 `aiSwitchState()`/`renderAiSwitches()` 统一推导与渲染（`role="switch"` + `aria-checked`），放在联系人卡片操作栏的删除按钮后和编辑表单的「AI接管设置」中（新增时表单内暂存开关选择，保存联系人后再写入 Host；编辑已有联系人时按原号码即时切换，输入新号码但未保存不会改写目标号码，保存改号时由 Host 迁移三个开关并覆盖目标旧状态）；短信会话头部只保留跳转联系人设置的姓名/号码链接。删除联系人必须同时清理 `ContactStore` 的 `aiSmsPeers`/`aiPhonePeers` 与配置的 `aiOwnerPeers`/`aiAnswerAllowlist`；改号或删除时配置写回失败仍走内存覆盖并返回 `warning`。`mergeContacts` 的 `aiOwnerEnabled`/`aiPhoneEnabled`/`aiSmsEnabled` 与客户端的 `aiSwitchState` 必须保持同一口径：机主 ⇒ 电话+短信；电话 = 机主 || 白名单命中 || (`scope !== "allowlist"` 且未被屏蔽)。shell 轮询字段必须包含 `aiOwnerPeers`/`aiAnswerAllowlist`/`aiPhonePeers`/`aiAnswerScope`/`aiSmsPeers`，设置页改了范围/白名单后卡片和编辑表单立即跟着变。
- 配置表单里 `aiAnswerAllowlist` 在任何范围下都可编辑（它不只是 `allowlist` 范围的名单，而是号码级明确允许），不要加回“仅 allowlist 时启用”。回归测试见 `test/ai-switches.test.js`、`test/contact.test.js`、`test/client.test.js`。

## 维护 `vendor/vexyl-sip`

`vendor/vexyl-sip/` 是 `@vexyl.ai/sip` 1.0.4 的本地修改副本（MIT，原许可证保留在目录内），不是从 npm 安装的普通依赖。本地改动与升级方式见 `vendor/vexyl-sip/README.md`：

- 用 `dsh-sip-notify patch` 注释标出补丁点，尽量保持改动局部化，不整体重排上游文件。
- 出站流生命周期补丁（`makeStreamTransport`、`resolve`）：可配置 `streamIdleTimeoutMs`（0 关闭空闲销毁并开启 TCP keepalive）、仅对当前出站流关闭触发 `onTransportClose`（携带目标 `host`/`address`/`port`），旧连接迟到 close 不删除新连接映射；宿主据此作废注册并重新注册。
- 改 vendored 代码后必须跑完整 `npm test`（尤其 `notify.test.js` 的 TLS/SRTP、多编码和回复识别用例）。
- 更新上游版本时保留补丁说明，并更新 `THIRD_PARTY_NOTICES.md`、本文件与 `vendor/vexyl-sip/package.json` 的版本描述。

## 文档

- `README.md`：安装、配置、工具接口、能力边界的唯一完整入口。配置字段表以它为准。
- `docs/DETAIL.md`：DSH 插件详情页展示文案，保持简短、面向使用者。
- `docs/DIALOGUE_DESIGN.md`：短语音的能力边界、流程、结果映射、模板规则与测试映射；其中配置不变量与保证/测试映射包含 AI/软电话转接（`aiTransferEnabled`/`aiTransferTargets`、REFER/NOTIFY 状态推进与失败继续对话）。
- 通话转接（REFER 盲转）不变量：目标在边界校验（AI 客户接待模型仅 1–10 位纯数字；`sip_transfer` 与软电话动作仅已登记别名或 1–10 位数字，不拼接任意 URI）；`aiTransferEnabled=false` 时 AI 客户接待不转接、`sip_transfer` 工具直接拒绝，`aiTransferTargets` 非空时 AI 客户接待、`sip_transfer` 与软电话都必须命中白名单；只允许 active 实时通话、同一通同时只允许一个进行中的转接；`sip_transfer` 不接收 callId，只对当前唯一 active 通话发起；REFER 的 2xx 仅代表受理，最终以 NOTIFY sipfrag 的 2xx/3xx+ 为准，超时/通话结束按失败处理，`sip_transfer` 只有 `completed` 才返回 `ok: true`；AI 客户接待转接成功跳过 CLOSING_LINE 与 hangupLiveCall，失败/拒绝播报后继续对话；机主任务提示词仅额外允许机主明确要求时调用 `sip_transfer`；发起对话内 REFER/BYE 前必须把 remote target/Route 规范到当前栈实际启用的 transport 与配置端口并屏蔽错误的 NAT 地址改写，避免 TLS-only 栈按未启用的 UDP 解析而本地合成 503；vendored `dialog.js` 的 `refer()` 必须忽略 1xx 临时响应并只 settle 一次。回归测试见 `test/notify.test.js`、`test/plugin.test.js`、`test/ai-reception.test.js`、`test/ai-mode.test.js` 中的 transfer 用例。
- `docs/ARCHITECTURE.md`：模块职责、调用链、SIP 栈生命周期与媒体路径。
- `docs/SECURITY.md`：凭据、传输、审批授权与数据流的安全边界。
- `THIRD_PARTY_NOTICES.md`、`vendor/vexyl-sip/README.md`：第三方代码与修改说明。
- `locale/zh.json`、`locale/en.json` 的 `meta.description` 与 `docs/DETAIL.md` 是插件管理页/详情页介绍；`client.js` 的配置页说明、`callLogDescription` 等用户可见文案也应随功能范围同步。
- 修改工具参数/返回字段时同步 README 的“工具与返回”；修改配置默认值/范围时同步 README 配置表与 `docs/DIALOGUE_DESIGN.md` 的不变量表；修改架构、文件职责或呼叫日志字段时同步 ARCHITECTURE 的模块表与日志小节；修改注册/重试/编解码/安全边界时同步 README 的“网络、编解码与兼容性”和 SECURITY。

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
