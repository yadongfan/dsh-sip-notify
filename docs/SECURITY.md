# 安全说明

本文只描述当前实现的安全边界，不构成对任意 SIP 网络环境的合规或安全保证。部署前请按自己的线路、号码和授权风险做评估。

## 1. 信任边界

- 插件运行在 DSH Host 进程内，与当前 profile 有相同的文件与网络权限。它能读取 DSH 配置、通过 `ctx.get('credentials')` 读取指定凭据、按绝对路径读取密码文件与 TLS 证书/私钥。
- **通知对象白名单**是电话号码的唯一边界：`recipient` 只接受 `recipients` 中登记的别名，`approvalRecipient` 与 `defaultRecipient` 也必须指向已登记别名；原始电话号码会被拒绝。模型的工具参数无法直接指定 URI 或主机。
- SIP 服务器返回的 SDP、RTP、SIP 响应和语音转写都按不可信输入处理：分别经过 SDP 字段校验、payload type 过滤、SRTP 校验、JSON 严格解析与置信度阈值。
- 电话确认与审批电话不做声纹识别、来电人身份验证或二次密码确认。信任的落点是配置的收件电话号码和 DSH 会话/桌面审批；能接听该号码并说出“同意”的人会被按相应授权规则对待。对高风险操作应结合业务复核。
- 客户端表单只把输入通过 `form.mutate()` 交给 DSH 配置接口，不直接读写文件，也不通过 Agent 对话传递 SIP 密码。

## 2. 凭据

- `password` 直接填写时由 DSH 保存在 profile 的插件配置中，是**明文存储**的（插件不加密、也不额外写入磁盘）。需要避免落盘时，留空 `password`，改用 DSH 凭据（`passwordRef`）或 `passwordFile`；环境变量方式依赖 DSH 进程环境。
- 密码读取顺序为：`password` → `passwordFile`（整文件内容去掉结尾换行）→ DSH `credentials.resolve(passwordRef)` → `process.env[passwordRef]`。密码只在拨号和 REGISTER 时放入内存，不写入工具返回值、日志或模型输入。
- TLS 客户端私钥、CA 证书只按配置的绝对路径读取到内存后交给 Node `tls`。不要把这些文件、`secrets/`、`*.local.json`、真实 profile 配置或含凭据的日志提交到仓库。
- 仓库的 `.gitignore` 排除了 `node_modules/`、`secrets/`、`*.local.json`、`test/.tmp-*` 以及常见缓存目录；`.gitattributes` 统一文本换行。发布前仍建议人工执行 `git status` 并搜索 diff，不要只依赖忽略规则。
- 错误信息与 `console.warn` 日志可能包含服务器地址、文件名/路径、凭据名和 SIP 状态码，但不包含密码、私钥内容或完整语音转写。提交问题报告前请自行脱敏。

## 3. 传输与媒体

- **TLS**：`transport: tls` 使用 Node TLS，`tlsVerify` 默认为 `true`，会校验证书链与主机名；`tlsCaFile` 用于私有/自签 CA，`tlsServerName` 指定 SNI 与证书主机名校验名；`tlsCertFile` / `tlsKeyFile` 用于双向 TLS。`tlsVerify: false` 会失去对中间人攻击的防护，只应在受控排障时临时使用。
- **仅为出向客户端**：TLS 传输不开放入站监听，也不接受入站呼叫；需要入站通知时应使用其它方案。
- **SDES-SRTP**：仅允许与 TLS 同时启用（`transport: tls` + `srtp: true`），使用 `RTP/SAVP` 与 `AES_CM_128_HMAC_SHA1_80`。SDES 密钥通过受 TLS 保护的 SIP 信令交换，因此不能把 `srtp` 与明文 UDP/TCP 组合使用（配置规范化会拒绝）。媒体层使用 `rtp-packet` 的 `SrtpSession` 做加密认证与解密；当前实现以 `replayProtection: false` 构造会话，**未开启 SRTP 重放保护**，也不支持 DTLS-SRTP 或 AES-GCM。它只能保护 RTP 负载的机密性与完整性，不能替代端到端的语音身份认证。
- **SIP 认证**：REGISTER 与 INVITE 使用 Digest 认证；SIP 服务器/OEM 可能要求特定 realm、From 域、外呼前缀或主叫号码。插件按配置发送，不会自动信任或绕过服务器返回的认证挑战。
- **明文选项**：`transport: udp` 或 `tcp` 时信令与媒体都是明文；`transport: tls` 但 `srtp: false` 时只有信令加密、RTP 仍为明文。需要信令与媒体都加密时请同时启用 TLS 和 SRTP。
- **网络暴露面**：本机会绑定 SIP 本地端口以及 `rtpPortMin`–`rtpPortMax` 的 UDP 端口。请只在必要的网络接口/防火墙范围内放行，并为 `publicAddress` 填写真实可达地址。`server` 不支持 IPv6 字面量。

## 4. 审批授权语义

- 审批电话只是 DSH `approval/request` 的一个应答者，挂在 waterfall 最前面；`approvalPhoneEnabled: false` 时完全委托 `next()`。开启后，所有进入该 waterfall 且桌面在宽限期内没有明确处理的请求都可能触发电话，包括但不限于 Auto review 产生的待用户审批请求。
- 只有分类器明确返回“同意”且置信度达到 `decisionMinConfidence`，才映射为一次性的 `allowed-once`。明确“不同意”返回 `rejected`；中止返回 `cancelled`；不明确、静音、识别失败、模型错误、通话失败、配置错误、电话忙都返回或归一为 `unavailable`，**不会放行**。
- `unavailable` 不是终态：电话失败后审批桥继续等桌面结果；如果桌面此前也只能给出 `unavailable`，结果就是 `unavailable`。桌面给出明确拒绝或允许时以桌面为准；电话先给出终态后，迟到的桌面结果不会覆盖。
- `allowed-once` 只对当前这一个审批请求有效，不写入持久化规则，不产生“始终允许”，不改变会话的 `ask` / `never` 策略。Auto review 的显式 deny、审查失败或策略禁止的请求不会进入插件入口；插件无法覆盖审查器的拒绝。
- 同一时刻只允许一通电话。电话占线时，新到的审批请求不会并发外呼或排队，而是留给桌面应答者；没有可用桌面应答时保持等待（或由桌面返回 `unavailable`）。关闭 `decisionEnabled` / `completionNotifyEnabled` 的工具不会拨号；关闭 `approvalPhoneEnabled` 时不会拨审批电话。
- 风险提示：判定来自配置的 LLM 服务。提示词要求把转写当作不可信数据并只输出固定 JSON，但分类模型仍可能被语音内容误导或误判。对高风险操作，不要只依赖自动电话分类，应保留桌面审批、人工复核或更严格的业务策略。

## 5. 语音与模型数据

- 文本转语音：普通通知的 `message`、确认/审批口播稿、完成通知的 `message` 会交给 DSH 配置的 `textToSpeech` 提供方；其中可能包含用户提供的业务内容、通知对象别名和审批原因文本（`displayReason`/`reason`）。
- 语音识别：对方回复的音频（16 kHz WAV）会交给 DSH 配置的 `speechToText` 提供方，转写结果用于返回或分类判定。插件本身不保存音频文件。
- LLM 分类：只发送问题/场景文本、选项 `id`/`label`/`description`、按时间顺序的转写；不发送电话号码、SIP 密码、TLS 密钥、原始音频或 SIP 头。模型路由使用配置的 `decisionModelProvider`/`decisionModel`，为空时跟随当前会话或 DSH 默认模型；实际数据处理受对应模型提供方策略约束。
- 所有工具返回只保存在当前工具调用和 DSH 会话记录中，由 DSH 的会话持久化策略决定是否写入会话历史；插件不创建数据库、录音文件或重试队列。工具输出包含转写文本和决定，用户分享会话记录时请留意这些内容。
- 依赖供应链：`package-lock.json` 锁定直接与传递依赖的版本和完整性哈希，`npm ci` 按锁文件安装；`vendor/vexyl-sip/` 是随仓库分发的修改版第三方代码，修改内容见该目录的 `README.md`。发布前建议审阅 lockfile 与 vendored 代码变更，不在 CI 中执行不可信的安装脚本。

## 6. 漏洞报告与排查

- 报告问题时不要附带真实 SIP 密码、私钥、完整 profile 配置、客户电话号码或未脱敏的通话转写；用示例服务器、占位号码和错误码描述复现步骤。
- 排查网络问题时，优先核对 `transport`/`tlsVerify`/`tlsServerName`/`srtp` 是否匹配线路，以及 `publicAddress`、`localPort` 和 RTP 端口是否可达；不要用长期关闭证书校验或把明文连接到公网来“解决”问题。
- 若怀疑凭据泄漏：立即在 SIP 服务器侧更换密码/吊销证书，检查 DSH profile 配置与 shell 历史、日志，并轮换对应 DSH 凭据条目。
