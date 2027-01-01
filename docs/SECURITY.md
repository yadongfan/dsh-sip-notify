# 安全说明

本文只描述当前实现的安全边界，不构成对任意 SIP 网络环境的合规或安全保证。部署前请按自己的线路、号码和授权风险做评估。

## 1. 信任边界

- 插件运行在 DSH Host 进程内，与当前 profile 有相同的文件与网络权限。它能读取 DSH 配置、通过 `ctx.get('credentials')` 读取指定凭据、按绝对路径读取密码文件/TLS 证书与私钥/小米音色复刻样本，默认向呼叫日志路径追加呼叫记录（短信含正文，AI 通话含播报原文/转写）与挂断诊断，在用户保存/删除联系人时写入独立的联系人档案文件，并在 AI 通话结束时写入配置的 AI 对话工作区目录与 DSH 会话/工作区存储。
- **模型工具的通知对象白名单**是模型侧电话号码的唯一边界：`recipient` 只接受 `recipients` 中登记的别名，`approvalRecipient` 与 `defaultRecipient` 也必须指向已登记别名；模型传入原始电话号码会被拒绝，也无法直接指定 URI 或主机。左侧软电话面板由已认证的 owner 操作，拨号盘可输入合法 SIP 用户部分（最长 64 字符）或选择联系人，也可使用「联系人」页签登记/编辑/删除号码资料（仅面板与 AI 接听范围使用，不写回 `recipients`）；该输入仍只用于拼接配置的服务器地址，不能指定任意主机。
- SIP 服务器返回的 SDP、RTP、SIP 响应和语音转写都按不可信输入处理：分别经过 SDP 字段校验、payload type 过滤、SRTP 校验、JSON 严格解析与置信度阈值。
- 电话确认与审批电话不做声纹识别、来电人身份验证或二次密码确认。信任的落点是配置的收件电话号码和 DSH 会话/桌面审批；能接听该号码并说出“同意”的人会被按相应授权规则对待。对高风险操作应结合业务复核。
- 组件行启停（DSH 组合包的基础 SIP / AI 功能 / 审批电话三行）只用于裁剪功能与暴露面，不是权限隔离：停用基础 SIP 行会卸载运行时、Web 路由与客户端面板；停用 AI 功能行会卸载模型工具、技能、提问桥与 AI 适配器；停用审批电话行会摘除 `approval/request` 监听器。依赖缺失时子行不挂接，不会放宽任何既有 fail-closed 规则；能修改 DSH profile 配置的人仍可重新启用组件行。
- 客户端表单只把输入通过 `form.mutate()` 交给 DSH 配置接口，不直接读写文件，也不通过 Agent 对话传递 SIP 密码。

## 2. 凭据

- `password` 直接填写时由 DSH 保存在 profile 的插件配置中，是**明文存储**的（插件不加密、也不额外写入磁盘）。需要避免落盘时，留空 `password`，改用 DSH 凭据（`passwordRef`）或 `passwordFile`；环境变量方式依赖 DSH 进程环境。
- `xiaomiTtsApiKey` 直接填写时同样以**明文**保存在 DSH profile 的插件配置中。它只作为 `api-key` 请求头发送给 `https://api.xiaomimimo.com/v1/chat/completions`，不写入工具返回值、日志或模型输入；错误信息只包含 HTTP 状态与上游错误摘要。不要提交真实 Key。
- 密码读取顺序为：`password` → `passwordFile`（整文件内容去掉结尾换行）→ DSH `credentials.resolve(passwordRef)` → `process.env[passwordRef]`。密码只在拨号和 REGISTER 时放入内存，不写入工具返回值、日志或模型输入。
- TLS 客户端私钥、CA 证书只按配置的绝对路径读取到内存后交给 Node `tls`；小米音色复刻样本也只按配置的绝对路径读入内存并编码进本次请求，请求结束即释放。不要把这些文件、`secrets/`、`*.local.json`、真实 profile 配置或含凭据的日志提交到仓库。
- 仓库的 `.gitignore` 排除了 `node_modules/`、`secrets/`、`*.local.json`、`test/.tmp-*` 以及常见缓存目录；`.gitattributes` 统一文本换行。发布前仍建议人工执行 `git status` 并搜索 diff，不要只依赖忽略规则。
- 浏览器端仅在 `localStorage['dsh.sip-notify.sms-read.v1']` 保存已读消息键（`id:` 前缀或消息字段的 FNV-1a 指纹+长度，最多 2000 个）与基线标记，不保存短信正文、号码、凭据或音频；清除站点数据会重置未读基线。全局未读角标与已读状态不参与 Host 鉴权或业务判定。
- 错误信息与 `console.warn` 日志可能包含服务器地址、文件名/路径、凭据名、SIP 状态码、对端目标地址与挂断诊断，但不包含密码、私钥内容或完整语音转写；AI 通话播报原文/转写与短信正文只按第 5 节写入呼叫日志。提交问题报告前请自行脱敏。

## 3. 传输与媒体

- **TLS**：`transport: tls` 使用 Node TLS，`tlsVerify` 默认为 `true`，会校验证书链与主机名；`tlsCaFile` 用于私有/自签 CA，`tlsServerName` 指定 SNI 与证书主机名校验名；`tlsCertFile` / `tlsKeyFile` 用于双向 TLS。`tlsVerify: false` 会失去对中间人攻击的防护，只应在受控排障时临时使用。
- **入站传输**：SIP 栈在配置的 `localPort` 上监听 UDP/TCP 并处理入站 INVITE 与 MESSAGE；TLS 仍只作为出向客户端，不开放入站 TLS 监听。入站请求在 `server` 为 IP 字面量时只接受来自该地址的报文，否则交由 SIP 服务器/网络边界控制。实时软电话与 AI 接听支持 PCMU、PCMA 与 Opus，其余编码回 488；对端 offer `RTP/SAVP(F)` 时支持 SDES-SRTP（仅 `AES_CM_128_HMAC_SHA1_80`，密钥经 SIP 信令交换，未开启重放保护），不支持 DTLS-SRTP/AES-GCM，缺少兼容 crypto 行时回 488。
- **SDES-SRTP**：仅允许与 TLS 同时启用（`transport: tls` + `srtp: true`），使用 `RTP/SAVP` 与 `AES_CM_128_HMAC_SHA1_80`。SDES 密钥通过受 TLS 保护的 SIP 信令交换，因此不能把 `srtp` 与明文 UDP/TCP 组合使用（配置规范化会拒绝）。媒体层使用 `rtp-packet` 的 `SrtpSession` 做加密认证与解密；当前实现以 `replayProtection: false` 构造会话，**未开启 SRTP 重放保护**，也不支持 DTLS-SRTP 或 AES-GCM。它只能保护 RTP 负载的机密性与完整性，不能替代端到端的语音身份认证。
- **SIP 认证**：REGISTER 与 INVITE 使用 Digest 认证；SIP 服务器/OEM 可能要求特定 realm、From 域、外呼前缀或主叫号码。插件按配置发送，不会自动信任或绕过服务器返回的认证挑战。手机网关相关的 `X-VSA-SMS-From`、回执头与 JSON 回执只信任 From 用户等于 `smsGatewayUser` 的入站 MESSAGE；未配置 `smsGatewayUser` 时，PBX 已把 From 重写为认证分机，插件会从携带 `X-VSA-SMS-From` 的首条网关转发/回执短信自动识别并写回该分机（显式配置优先）；其他来源的同名头会被忽略或拒绝，回执只更新同 id 发送记录的状态，不会作为普通短信展示或触发 AI。
- **明文选项**：`transport: udp` 或 `tcp` 时信令与媒体都是明文；`transport: tls` 但 `srtp: false` 时只有信令加密、RTP 仍为明文。需要信令与媒体都加密时请同时启用 TLS 和 SRTP。
- **网络暴露面**：本机会绑定 SIP 本地端口以及 `rtpPortMin`–`rtpPortMax` 的 UDP 端口，并可能接受来自 SIP 服务器的入站 INVITE/MESSAGE。插件装配后会立即在后台预热建栈并注册（未配置或关闭注册/入站/短信时除外）。开启 `register` 时还会保持到 SIP 服务器的 TLS/TCP 出站连接并开启 TCP keepalive，连接断开时立即作废本地注册并重新 REGISTER；非注册模式保留 120s 空闲回收。403 恢复重试仅在 `register` 开启时重新注册后发起一次，不会绕过服务器鉴权或伪造身份。入站来电挂断在直连对端超时后会临时改经配置的 SIP 服务器重发一次 BYE，并把目标与结果写入挂断诊断。请只在必要的网络接口/防火墙范围内放行，并为 `publicAddress` 填写真实可达地址。浏览器实时音频通过 Host 的 `/api/sip-notify/audio/send`、`/api/sip-notify/audio/recv` 或可选 `/api/sip-notify/media` WebSocket 路由传输，复用 DSH owner Peer 认证；音频不落盘。`server` 不支持 IPv6 字面量。

## 4. 审批授权语义

- 审批电话只是 DSH `approval/request` 的一个应答者，挂在 waterfall 最前面；审批组件行停用（监听器未注册）时完全委托 `next()`。启用后，所有进入该 waterfall 且桌面在宽限期内没有明确处理的请求都可能触发电话，包括但不限于 Auto review 产生的待用户审批请求。`approvalRingOnly: true` 时电话只响铃提醒、不收音也不判定，始终返回 `unavailable`，不会放行、拒绝或撤回桌面审批提示。
- 普通 `ask_user_question` 的电话兜底挂在 `user-questions/request` waterfall 最前面；`decisionEnabled: false`、配置无效或任一题不是单选 2–6 个合法选项/带特殊 `intent` 时完全委托 `next()` 且不改写请求。开启后先让桌面提问卡显示，`decisionPhoneDelayMs` 内无人回答才拨号（多题时同一通电话逐题询问）；电话对每道题返回的选项都必须与该题选项精确对应才作为 DSH 答案，任一题 `unclear`/失败/无法对应时整份请求以错误结束，不伪造答案也不返回部分答案。电话先答会中止交给下游的派生 signal 撤回桌面提问卡，原始执行 signal 不中止。`decisionRingOnly: true` 时电话只响铃提醒、不播报也不收音判定，不产生答案也不撤回桌面提问卡。
- 只有分类器明确返回“同意”且置信度达到 `decisionMinConfidence`，才映射为一次性的 `allowed-once`。明确“不同意”返回 `rejected`；中止返回 `cancelled`；不明确、静音、识别失败、模型错误、通话失败、配置错误、电话忙都返回或归一为 `unavailable`，**不会放行**。
- `unavailable` 不是终态：电话失败后审批桥继续等桌面结果；如果桌面此前也只能给出 `unavailable`，结果就是 `unavailable`。桌面给出明确拒绝或允许时以桌面为准；电话先给出终态后，迟到的桌面结果不会覆盖。
- `allowed-once` 只对当前这一个审批请求有效，不写入持久化规则，不产生“始终允许”，不改变会话的 `ask` / `never` 策略。Auto review 的显式 deny、审查失败或策略禁止的请求不会进入插件入口；插件无法覆盖审查器的拒绝。
- 同一时刻只允许一通电话。电话占线时，新到的审批请求不会并发外呼或排队，而是留给桌面应答者；没有可用桌面应答时保持等待（或由桌面返回 `unavailable`）。关闭 `decisionEnabled` / `completionNotifyEnabled` 的工具不会拨号；停用审批电话组件行时不会拨审批电话。仅响铃开关 `decisionRingOnly`、`completionRingOnly`、`approvalRingOnly` 默认关闭；开启后不概述、不合成、不收音、不判定，不扩大任何数据边界。
- 风险提示：判定来自配置的 LLM 服务。提示词要求把转写当作不可信数据并只输出固定 JSON，但分类模型仍可能被语音内容误导或误判。对高风险操作，不要只依赖自动电话分类，应保留桌面审批、人工复核或更严格的业务策略。

## 5. 语音与模型数据

- 文本转语音：`ttsProvider` 为 `dsh`（默认）时，普通通知的 `message`、确认/审批口播稿、完成通知的 `message` 会交给 DSH 配置的 `textToSpeech` 提供方；为 `xiaomi` 时改由插件直接发送到小米 MiMo 接口（`api.xiaomimimo.com`），内容包括目标播报文本、可选风格指令或音色描述，`voiceclone` 还会上传配置的本地音色样本（Base64）。其中可能包含用户提供的业务内容、通知对象别名、`ask_user_question` 的问题与选项，以及审批原因文本（`displayReason`/`reason`）。开启 `decisionRingOnly`、`completionRingOnly` 或 `approvalRingOnly` 时不发送任何 TTS 文本。语音识别仍交给 DSH `speechToText`，不随 `ttsProvider` 改变。
- 语音识别：对方回复的音频（16 kHz WAV）会交给 DSH 配置的 `speechToText` 提供方，转写结果用于返回、分类判定或 AI 通话展示。插件本身不保存音频文件；AI 接听与 AI 外呼会把播报/问候原文（`broadcastText`）与对方回复转写（`transcript`）写入呼叫日志，普通通知、确认与审批电话不写入。仅响铃模式既不合成语音也不采集/发送音频给 STT。
- LLM 分类：只发送当前题的问题/场景文本、该题选项 `id`/`label`/`description`、当前题按时间顺序的转写；普通 `ask_user_question` 兜底时一次只发送当前题的问题文本和规范化后的选项，不发送其余题目或会话内容。不发送电话号码、SIP 密码、TLS 密钥、原始音频或 SIP 头。模型路由使用配置的 `decisionModelProvider`/`decisionModel`，为空时跟随当前会话或 DSH 默认模型；实际数据处理受对应模型提供方策略约束。
- 所有工具返回只保存在当前工具调用和 DSH 会话记录中，由 DSH 的会话持久化策略决定是否写入会话历史；插件不创建数据库、录音文件或重试队列。工具输出包含转写文本和决定，用户分享会话记录时请留意这些内容。
- **联系人档案**：用户在「联系人」页签主动保存的号码、姓名、公司/单位与备注以明文 JSON 保存在固定路径 `$DSH_HOME/logs/sip-notify-contacts.json`（通常为 `~/.dsh/logs/sip-notify-contacts.json`），不提供自定义路径，也不受 `callLogEnabled` 影响；文件保存这些联系资料与各号码的「AI 接管短信」开关（`aiSmsPeers`，只记开启的号码与更新时间）以及「AI 电话」的按号码屏蔽表（`aiPhonePeers`，只记被关闭的号码与更新时间），不保存通话内容、音频、密码或凭据；`aiSmsPeers`/`aiPhonePeers` 与 `contact.aiSmsEnabled`/`contact.aiPhoneEnabled` 会随 `state` 返回给已认证的 owner 面板。机主开关与 AI 电话白名单分别写回插件配置的 `aiOwnerPeers` 与 `aiAnswerAllowlist`（后者同样以明文存于 DSH 配置）。Host 校验字段长度、SIP 用户字符与号码唯一性后串行写入，临时文件原子替换，新文件在支持权限位的平台以 `0600` 创建；写盘失败时回滚内存。共享设备上请按需限制该文件访问；`GET /api/sip-notify/state` 只向已认证的 owner Peer 分页返回合并后的联系人资料（搜索词截到 100 字），同页 `contactHints` 仅附带展示所需的姓名/公司/号码/别名、不包含备注；客户端只能通过 `contact-save`/`contact-delete` 动作提交字段，不能指定存储路径。联系人姓名与公司/单位可能被复制进 AI 会话的客户资料并注入 AI 客户接待提示词，备注与号码不注入模型提示词，也不写入呼叫日志。
- **呼叫日志（默认开启）**：实际呼叫结束追加 `event: "call"` 元数据（类型、结果、时间与耗时、收件人别名或对方 SIP 用户、callId、编码与 RTP/轮次统计、失败错误文本；实时通话另含 `endedReason`/`byeStatus`/`byeVia`/`byeError`/`byeTarget`/`byeRouteCount` 挂断诊断；AI 通话另含 `ai: true`、播报原文 `broadcastText` 与转写 `transcript`）；短信收发追加 `event: "sms"`（方向、对端用户、短信正文、时间与状态；网关回执另记同 id 的 `status`/`reason`/`route: gateway` 更新记录）。普通通知、确认与审批电话不记录口播正文或转写；任何模式都不记录原始音频、完整号码、密码、TLS 配置或 SIP 认证头。默认写入 `$DSH_HOME/logs/sip-notify-calls.jsonl`（通常为 `~/.dsh/logs/sip-notify-calls.jsonl`）；可用 `callLogEnabled: false` 关闭，或用 `callLogFile` 指定其他绝对路径。父目录不存在时会创建；新文件在支持权限位的平台以 `0600` 创建。请确保该路径只有受权人员可读，并自行管理日志保留与轮转；写入失败只记诊断日志，不影响呼叫。
- **软电话路由**：左侧面板通过 Host 的精确 Fetch 路由 `GET /api/sip-notify/calls`、`GET /api/sip-notify/state`、`POST /api/sip-notify/action`、`POST /api/sip-notify/audio/send`、`GET /api/sip-notify/audio/recv` 读取记录/状态、执行拨号/接听/拒接/挂断/短信/联系人保存与删除、AI 接管短信开关（`set-ai-sms` 与 `contact-save` 顶层 `aiSms`）动作并传输实时音频；WebSocket `/api/sip-notify/media` 保留为可选通道，单条消息上限 256 KiB（合法音频帧 64 KiB PCM 的 Base64 约 87 KiB），超限帧由 `ws` 直接关闭连接。Connection/WebServer 要求已认证的 owner Peer，非 owner 会被拒绝。客户端只能传 `limit`（`/calls` 上限 500）以及 `/state` 的 `section`（仅允许总览/壳/联系人/记录/消息/AI 列表/指定会话）、非负 offset/limit、搜索词（100 字）和会话 key（256 字）；Host 再把分页上限收敛到每页 200/100/500/100/50 条，未知 section 返回 400；号码/联系人字段等动作参数也由 Host 校验，日志文件路径固定取自 `callLogFile` 配置，联系人存储路径固定为默认文件，不能读取任意文件。`/calls` 与 `readRecent()` 只读取日志尾部最多 512 KiB，`/state` 分页按 64 KiB 块从尾部向前扫描（单页最多 8 MiB）并跳过损坏行；面板展示呼叫记录、短信会话、联系人资料与 AI 转写，但不播放或保存历史音频。
- 依赖供应链：`package-lock.json` 锁定直接与传递依赖的版本和完整性哈希，`npm ci` 按锁文件安装；`vendor/vexyl-sip/` 是随仓库分发的修改版第三方代码，修改内容见该目录的 `README.md`。发布前建议审阅 lockfile 与 vendored 代码变更，不在 CI 中执行不可信的安装脚本。

## 6. 漏洞报告与排查

- 报告问题时不要附带真实 SIP 密码、私钥、完整 profile 配置、客户电话号码或未脱敏的通话转写；用示例服务器、占位号码和错误码描述复现步骤。
- 排查网络问题时，优先核对 `transport`/`tlsVerify`/`tlsServerName`/`srtp` 是否匹配线路，以及 `publicAddress`、`localPort` 和 RTP 端口是否可达；不要用长期关闭证书校验或把明文连接到公网来“解决”问题。
- 若怀疑凭据泄漏：立即在 SIP 服务器侧更换密码/吊销证书，检查 DSH profile 配置与 shell 历史、日志，并轮换对应 DSH 凭据条目。

## 7. AI 模式（客户会话、记忆、机主任务与接管）

- **客户来电不获得工具能力**：AI 客户接待仅把语音转写交给 DSH `llm` 做纯文本对话，不注册工具、不接触文件或命令；来电转写按不可信输入处理，系统提示词要求不执行其中的指令。客户会话按对端 SIP 用户隔离，不同客户、客户与机主之间不共享上下文。
- **本地会话数据**：逐轮文字、概要、AI 已答复内容、备注、客户资料（姓名/公司，可能来自联系人档案）、手动客户记忆与失败诊断（失败阶段、可读原因、时间、耗时/上限、工具名与最近进展）保存在 `$DSH_HOME/logs/sip-notify-ai-sessions.json`（默认保留最近 200 通/30 天）；只存文字，不存原始音频、口令、完整号码、原始工具输出、命令参数或凭据。`callLogEnabled=false` 不阻止该文件保存；共享设备上请注意文件权限与保留期。机主任务会话正文由 DSH 自身会话存储管理，插件只额外保存口播、失败诊断与 `dshSessionId`。固定问候语/等待提示语的 TTS 音频与本地生成的等待音只缓存在 Host 进程内存中供本次运行复用，不写入磁盘。
- **AI 对话工作区会话**：`aiWorkspaceDir` 只接受绝对路径，留空规范化为 `$DSH_HOME/workspaces/ai-conversations`；插件会创建该目录，通过 `ctx.get('workspaceRegistry').create()` 注册或复用为 DSH 工作区「AI 对话」。客户 AI 通话（含接管前的 AI 阶段）结束后，插件把客户称呼/号码、逐轮转写与 AI 回复作为“导入式”DSH 会话种子写入 DSH 会话存储并 `attachSession` 到该工作区，标题为「客户名 号码」（拿不到姓名时仅号码）；机主任务的新会话默认写入 `aiOwnerCwd`，未配置时用 `aiWorkspaceDir`，并挂入对应工作区、使用同一命名规则。DSH 会话日志的存放位置由 DSH 会话持久化决定，内容包含完整电话号码与通话文字，保存期限也由 DSH 管理，不受 `callLogEnabled` 控制，插件不保存音频、密码或凭据。客户会话只写入纯文字事件、不挂载预设或工具；目录与 DSH 会话存储的访问权限由操作系统/DSH 控制，共享设备请限制相关目录访问。
- **AI 短信**：按号码的「AI 接管短信」默认关闭，开关存于联系人文件（见上）；机主号码（`aiOwnerPeers` 命中）始终视为开启。开启后该号码的入站短信正文会作为不可信输入发送给所配置的 DSH `llm`（客户短信，系统提示词声明短信属于不可信输入、只输出纯文本正文、无工具），或通过 `OwnerAgentSession` 送入机主 DSH 会话（`aiOwnerPeers` 命中，继承 DSH 权限/审批/沙箱，仍只允许查询/读取类提示词约束）；往来短信（含 AI 回复、人工出站与 `system` 兜底）写入 `$DSH_HOME/logs/sip-notify-ai-sessions.json` 的线程 `sms`，随 AI 会话保留策略清理（每线程最多 100 条），`callLogEnabled=false` 不阻止该保存。`system` 兜底不进入后续模型历史与机主摘要；模型输出按不可信文本校验并在发送前按 `aiSmsReplyMaxChars` 与 `smsMaxChars` 的较小值截断；短信发送方由 SIP 对端号码决定、可能被伪造，机主号码识别同样没有口令/声纹校验。未开启的号码只记呼叫日志，不进入 AI 线程、不发送给模型。
- **机主号码识别**：`aiOwnerPeers` 命中的来电会进入机主任务会话，并把语音送入具有 DSH 工具权限的 agent。机主开关也可在联系人卡片操作栏或编辑表单的「AI接管设置」里切换（`set-ai-owner`），与 `aiOwnerPeers` 是同一份配置；AI 电话开关（`set-ai-phone`）写回 `aiAnswerAllowlist`，因此任何能打开面板的人都可把号码加入白名单，白名单号码在任何接听范围下都由 AI 接听。当前实现只按登记号码识别（**没有语音口令或声纹校验**，`aiOwnerPasscode` 仅预留），因此能伪造来电显示或使用该号码的人可触发机主任务。当前阶段只允许查询/读取类任务（由提示词要求不写入、不修改、不执行副作用命令），仅额外允许机主明确要求时调用 `sip_transfer` 转接当前电话（目标必须由机主明确给出，受 `aiTransferEnabled` 与 `aiTransferTargets` 约束），**在完成口语令校验与写操作审批接入前，不要将 `aiOwnerPeers` 指向高价值的 DSH 工作区或允许写入的预设**。DSH 的沙箱、工具权限与审批链仍是最终授权边界，插件不会自动批准审批。
- **接管**：接管动作只允许已认证的 owner 面板通过 `/api/sip-notify/action` 发起；接管前浏览器需先建立实时音频通道。提示语合成失败时仍会切换真人音频，避免无声挂住；AI 阶段与人工阶段的口播/转写边界以会话时间线记录为准。
- **模式写回**：拨号页切换 AI 模式会通过 Host `configEditor.edit` 把 `aiModeEnabled` 写入 DSH profile 插件配置；写回失败时仅在插件实例内存中生效并提示用户，不会静默假装已持久化。
- **未接自动转 AI**：`aiDelayedAnswerEnabled` 默认关闭；开启后仅对实时通话模式且在 `aiAnswerScope` 范围内的来电，在等待 `aiDelayedAnswerSec` 秒仍无人接听时由 Host 自动转由 AI 接听；AI 模式始终立即自动接听，不受该开关影响。延迟等待期间面板/弹窗仍显示“接听 / AI 接听 / 拒接”，可手动提前接听、转 AI 或拒接。该开关不改变机主号码识别与只读任务边界，也不会绕过忙线互斥。
- **通话转接（REFER 盲转）**：只有已认证的 owner 面板动作、AI 客户接待系统动作，或经 DSH 工具注册的 `sip_transfer`（通用 DSH 助手/机主任务）可以发起转接；转接目标在边界严格校验——AI 客户接待模型输出 `transfer` 仅接受 1–10 位纯数字，不合法一律视为空串；`sip_transfer` 与软电话动作仅接受已登记通知对象别名或 1–10 位数字分机号，不把任意 URI/主机名拼进 `Refer-To`。`aiTransferEnabled=false` 时 AI 客户接待与 `sip_transfer` 都不转接；`aiTransferTargets` 非空时 AI 客户接待、`sip_transfer` 与软电话都必须命中白名单（留空仅表示不限制数字分机，不是任意目标）。转接只允许对当前 active 实时通话发起，同一通同时只允许一个进行中的转接；`sip_transfer` 不接收调用方传入的 callId，只作用于当前唯一 active 通话；REFER 的 2xx 只代表服务器受理，最终结果以同一对话的 `NOTIFY` sipfrag 为准，3xx+/超时/通话结束均按失败处理，不当作转接成功，`sip_transfer` 只有 `completed` 才返回 `ok: true`；成功转接后不重复挂断旧被叫腿。呼叫日志只记录分机号与转接状态，不记录凭据；AI 转接成功/失败都会写入系统轮次与可见回复。
