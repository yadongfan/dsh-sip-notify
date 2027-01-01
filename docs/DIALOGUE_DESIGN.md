# 对话确认与审批电话设计

本文约定三个“短语音”能力的行为：带选项的电话确认（`sip_ask_decision` 与普通 `ask_user_question` 的电话兜底）、任务完成通知 `sip_notify_completion`，以及权限审批的电话兜底。普通通知 `sip_notify` 的播报与回复识别见 [README](../README.md)。

对应实现位于 `lib/conversation/dialogue/`（模板、输入校验、分类器、编排、工具、提问电话桥）和 `lib/conversation/approval/phone-bridge.js`（审批应答器）。配置字段的完整默认值与范围见 [README 的配置字段](../README.md#配置字段)。

## 1. 目标与边界

要解决的三个问题：

1. **人不在电脑前，任务循环被提问阻断**：Agent 通过普通 `ask_user_question`（或显式 `sip_ask_decision`）提出一题或多题、每题 2–6 个选项的单选判断。桌面宽限期内无人回答时，插件自动拨一通短电话，把每道题的回答归到某个选项并写回原问题；多题按顺序在同一通电话里逐题询问。只有客户对每道题都明确选择才算得到整份答案。
2. **整个任务真正完成后通知客户**：Agent 用 `sip_notify_completion` 播报一句“任务已完成 + 关键结果”。它是独立的一次单向电话。
3. **权限审批无人处理时补充确认**：复用 DSH 的 `approval/request` 审批机制，并兼容实验性 Auto review（`@deepseek-ai/dsh-experimental-auto-review`）产生的待用户审批请求。先等桌面宽限期，再拨电话；不明确、未接通或失败都不放行。

行为边界：

- 普通 `ask_user_question` 仅在 `decisionEnabled` 开启、桌面宽限期 `decisionPhoneDelayMs` 内无人回答、且每一题都是单选、2–6 个合法选项、没有 `intent` 时才自动走电话（一题或多题均可；多题同一通电话逐题询问）；多选、无选项/自由文本、任一题选项非法以及 plan-review/approval 意图继续完全由桌面/其它应答者处理。是否显式调用 `sip_ask_decision`、何时认为任务完成仍由主 Agent 判断；插件不会自动判断“任务已经完成”。
- 电话确认与完成通知各有独立开关 `decisionEnabled`、`completionNotifyEnabled`，默认全部关闭；电话确认、完成通知与审批电话各有独立的仅响铃开关 `decisionRingOnly`、`completionRingOnly`、`approvalRingOnly`（默认关闭）。关闭时对应工具仍注册给模型，但执行前立即拒绝且不拨号；关闭 `decisionEnabled` 时普通提问桥也直接委托 `next()`。审批电话由插件管理中的「审批电话」组件行控制（默认停用），行停用时不注册 `approval/request` 监听器；启用后 handler 才参与竞速。仅响铃模式不概述、不合成、不播报、不收音、不判定；电话确认不产生选择结果，审批电话不改变 fail-closed 判定规则。
- 组件级门控由 DSH 组合包行控制：停用基础 SIP 根行会卸载基础运行时、客户端面板与依赖它的 AI/审批行；停用 AI 功能行会卸载四个模型工具、四个技能、提问桥与 AI 适配器，审批行因失去 `DialogueService` 也不可用；停用审批电话行会摘除 `approval/request` 监听器。已注册工具的 `decisionEnabled`/`completionNotifyEnabled` 与审批行为参数仍在执行入口检查。
- 确认电话和完成通知相互独立：确认后任务可能还要继续，插件不会自动追加完成通知；完成通知只由 Agent 显式调用。
- 权限审批电话只是**审批应答器**：不实现或替代审查模型，不修改 DSH 的 `ask`/`never` 策略，不把审查器的拒绝或审查失败变成用户确认，也不产生“始终允许”或持久化授权。
- 每道题只问一件简短的事，不朗读长上下文、URL 或完整对话；问题/原因/结果超长或以英文为主时先由模型概述/翻译，仍超过口播字数上限则拒绝，不做静默截断。多题共用一通电话，但每道题独立计数、独立分类，互不串用转写。
- 所有电话共用 `SipNotifier` 的同一个忙标志和 SIP 栈：同一时刻只允许一通电话（含来电/实时外呼/通知类外呼互斥），不排队、不做业务重拨、不持久化通话或决策状态（默认追加呼叫元数据、短信记录与 AI 通话转写，可用 `callLogEnabled: false` 关闭；仅开启 `register` 的呼叫被 403 拒绝时重新注册后重试一次）。

## 2. 通用电话对话流程

`DialogueService._runChoice()` 为一通确认/审批电话编排以下流程，`SipNotifier.converse()` 只负责“一次拨号、多轮播放/收音”，不知道选项、提示词或模型：

1. **参数与开关校验**：调用方已按工具声明校验开关、`question`/`options` 或审批请求；归一化文本、选项 ID 和口播模板。问题/结果/审批原因超长或以英文为主时先由模型概述/翻译，再检查最终口播稿长度；模型概述失败时沿用原文，仍放不下的确认/完成通知在语音合成和拨号前抛错，审批电话回退原文裁剪或通用问句。
2. **预检**：依次确认 DSH `llm` 服务存在、判定模型 route 可解析、provider 已注册（服务支持时）、`speechToText` 可用、SIP 配置完整且当前不忙、密码可读取。预检不通过不消耗 TTS。
3. **合成问题**：先合成首轮问句；`decisionMaxTurns > 1` 时同时预先合成澄清问句，这样第二轮不需要在通话中重新等 TTS。两个模板都会在 `buildDecisionSpeech()` 中渲染并做长度校验，但 `decisionMaxTurns: 1` 时只合成首轮。
4. **一次拨号**：调用 `notifier.converse(target, openingSource, signal, { maxRounds, onReply })`，在同一通 SIP 对话内最多进行 `decisionMaxTurns`（1–2）轮“播放 → 收音”。
5. **每轮回调 `onReply(round)`**：
   - 未检测到语音或没有录音数据：记录这一轮，若还有轮次则返回 `{ nextSource: retrySource }`。
   - DSH 识别失败：记录 `recognitionError`，若还有轮次则继续追问；最后一轮仍失败则保持 `unclear`。
   - 识别成功：把转写追加到按时间顺序的 `transcripts`，调用分类器。分类器失败（服务异常、输出非法、置信度越界、流未正常结束）记录 `classificationError` 并立即结束为技术错误，不再追问。
   - 分类为 `unclear`：追问直到达到 `decisionMaxTurns`。
   - 分类为某个选项：记录 `final` 并结束通话。
6. **收尾**：无论回调结果如何，`SipNotifier` 都释放编解码器并尽力发送 BYE；技术错误不会留下悬挂的忙标志。

轮次与结果的状态保存在 `DialogueService` 的单次调用状态中，不写入磁盘。

## 3. 带选项的电话确认 `sip_ask_decision`

### 3.1 参数与归一化

```json
{
  "recipient": "店长",
  "question": "是否同意现在向客户发送报价单？",
  "options": [
    { "id": "approve", "label": "同意" },
    { "id": "reject", "label": "不同意", "description": "暂不发送，稍后再确认" }
  ]
}
```

- `recipient` 可省略，回退 `defaultRecipient`；必须是 `recipients` 中已登记的别名，原始电话号码会被拒绝。`question` 必填，经过空白归一化后不能为空。
- `options` 可省略，默认是 `id: approve, label: 同意` 与 `id: reject, label: 不同意`。提供时必须是 2–6 项：工具 schema 只接受对象，对象至少带 `label`（也兼容内部归一化时的 `text` 字段）；`id` 可省略，按位置生成 `option_1`、`option_2`……；`description` 只传给分类模型，不朗读。
- 选项 `id` 必须匹配 `^[A-Za-z][A-Za-z0-9_-]{0,31}$`，不能是保留值 `unclear`，且同一组内 `id` 与 `label` 都不能重复；`label` 不能超过 60 个字符。
- 实际口播时，选项用“A，或者 B”或“A、B，或者 C”连接，整段首轮问句与澄清问句分别受 `shortSpeechMaxChars` 限制。问题或问题成品超长、或以英文为主时，先让与判定同一路由的模型概述/翻译成预算内的中文（对外返回的 `question` 仍保留原始值）；概述失败时沿用原文，成品仍超长就在合成、拨号前抛出错误并提示先缩短文案，仍放得下的短英文照原文播报。

### 3.2 判定与返回值

- 成功取得明确选项时：`ok: true`、`status: "confirmed"`、`decision: { id, label, confidence }`。
- 两轮后仍不明确或没有任何明确选择时：`ok: true`、`status: "unclear"`、`decision: null`。这不是同意。
- 开启 `decisionRingOnly` 时：只通过 `SipNotifier.ring()` 拨号振铃，不概述、不合成、不收音、不判定；成功返回 `ok: true`、`status: "rung"`、`ringOnly: true`、`answered`（接听为 `true`，振铃超时未接听为 `false`）、`decision: null`、`transcript: null`、`turns: []` 与原始 `question`/`options`，振铃超时仍视为提醒已送达。`rung` 不是确认，调用方不能据此继续有风险操作。
- 参数、模板或开关校验失败会抛出错误；预检、语音合成、SIP 通话、识别或模型调用阶段失败返回 `ok: false`、`status: "error"`、`decision: null`、`error` 文本。
- 非失败结果都包含 `recipient`、`question`、`options`（仅 `id` 和 `label`）、`transcript`（最后一次成功转写）、`turns`（每轮概要），以及通话概要 `callId`、`answeredAt`、`audioCodec`、`audioCodecId`、`audioMs`、`rtpPacketsSent`。有识别失败时带 `recognitionError`。
- `turns` 每项包含 `index`、`questionIndex`（题号，从 1 开始）、`audioMs`、`replyAudioMs`、`speechDetected`、`listenEndedReason`、`transcript`、`decisionId`、`confidence`；失败轮次还会带 `recognitionError` 或 `classificationError`。
- 多题请求的内部入口是 `DialogueService.askDecisions({ questions, agent, signal })`：返回 `questions`（逐题 `status`/`decision`/`transcript`/`turns`）、`decisions`（与题目同序，未明确为 `null`）和合并的 `turns`。只有全部题目都取得明确选项时 `status` 才是 `confirmed`；某题用完轮次仍不明确则 `status: "unclear"`，后续题保持 `not-asked`；技术错误返回 `ok: false`、`status: "error"`，已取得的前序答案仅保留在逐题结果中供诊断，调用方不得把整份结果当作全部确认。开启 `decisionRingOnly` 时只拨一次电话响铃提醒，返回 `ok: true`、`status: "rung"`、`ringOnly: true`、`answered`，逐题 `status` 为 `not-asked`、`decision: null`，`decisions` 全为 `null`。
- 插件只返回决定，不执行决定后的业务动作。调用方不能把 `unclear`、`error`、空转写或“未播放”当作同意。

### 3.3 普通 `ask_user_question` 的电话兜底

`createQuestionPhoneHandler()` 通过 `ctx.on('user-questions/request', handler, { prepend: true })` 注册在提问 waterfall 最前面：

1. 读取配置失败或 `decisionEnabled !== true`：直接 `return next()`，不改写请求、不拨号。
2. 仅接管 `questions` 非空、每道题都带 `id`、`multiSelect !== true`、`intent === undefined`、`options` 为 2–6 个且能通过 `normalizeDecisionOptions()` 校验的请求（一题或多题均可）；任一题不满足时整份请求直接委托 `next()`，不拨号。
3. 建立内部 `AbortController` 与 `withdraw` 控制器，把交给下游的 `request.signal` 替换为跟随原始信号、可由本桥主动中止的派生信号；立即调用 `next()` 让原生桌面提问卡显示，并启动宽限期 `decisionPhoneDelayMs`。
4. 宽限期内桌面/其它应答者返回答案：立即采用桌面答案，取消电话（若已启动），不拨号或中止在途电话。
5. 宽限期到期且无人回答：若共享电话忙，放弃电话并让位桌面（若桌面此前已报错，则以该错误结束）；否则单题调用 `DialogueService.askDecision()`，多题调用 `DialogueService.askDecisions()`，每题传入问题文本、原始选项（按位置生成 `option_1`… 稳定 id）、`agent` 与内部取消信号。多题在同一通电话里逐题询问：当前题明确选中后才播报下一题；当前题不明确时只重问当前题，每题各自最多 `decisionMaxTurns` 轮，整通电话最多 `decisionMaxTurns × 题数` 轮。开启 `decisionRingOnly` 时只拨一次电话响铃提醒，不播报也不收集选择，返回 `rung` 后不撤回桌面提问卡，继续等待桌面作答或外部取消；若桌面此前已报错则按桌面错误结束。
6. 电话对全部题目都明确选中选项：逐题校验 `decision.id` 与 `decision.label` 都对应原选项后，按原题顺序返回 DSH 结构 `{ answers: [{ id, selected: [原始 label] }, ...] }`，并中止 `withdraw` 以撤回桌面提问卡；原始执行 signal 不中止。
7. 电话 `unclear`、返回错误、抛错或任一题选项无法对应：整份请求以错误结束该 `ask_user_question`（DSH 映射为 `PROVIDER_ERROR`），绝不返回空选项、猜测选项、部分答案或把失败当作回答；同样撤回桌面提问卡。`rung`（仅响铃）不属于确认或失败，不撤回桌面提问卡，桌面之后作答仍正常返回。
8. 桌面应答者先拒绝（例如 `NO_PROVIDER`）但电话仍可用：继续等待宽限期并尝试电话；电话成功后仍返回答案。外部执行 signal 中止：立即以该错误结束并取消电话，不拨号/不继续。

多选、无选项/自由文本、plan-review/approval 意图以及任一题选项不合法（重复、超长等）的请求完全不改写，继续走原生桌面路径。

## 4. 任务完成通知 `sip_notify_completion`

```json
{
  "recipient": "店长",
  "result": "已为您预订明天 19:00 的包间，4 位，预订成功。"
}
```

- `result` 必须是来自真实任务结果的一两句摘要；`recipient` 规则同确认电话。
- 插件按 `completionMessageTemplate`（默认 `{{recipient}}，任务已完成。{{result}}`）生成最终口播稿，并检查 `shortSpeechMaxChars`。`result` 和 `recipient` 都会做空白归一化；`result` 超长或以英文为主时先由同一模型路由概述/翻译成预算内的中文（对外返回的 `result` 仍保留原始值），概述失败时沿用原文，成品仍超长则在合成、拨号前抛错。
- 它只做一次单向播放：`SipNotifier.notify()` 以 `capture: false` 调用，不接听、不识别、不判定。成功后返回 `ok: true`、`status: "played"`、`recipient`、`result`、`message`（最终口播稿）和通话概要；`assertConfigured`/TTS/SIP 阶段失败返回 `ok: false`、`status: "error"` 与 `error`。开关或参数/模板校验失败在进入 try 前抛出。
- 开启 `completionRingOnly` 时改走 `SipNotifier.ring()`：只拨号振铃，接通后静默挂断，不概述、不合成、不播放，因此不检查 `shortSpeechMaxChars` 也不消耗 TTS/LLM。成功返回 `ok: true`、`status: "rung"`、`ringOnly: true`、`answered`（接通为 `true`，振铃超时未接听为 `false`，仍视为提醒已送达）、`message: ""` 与原始 `result`；`assertConfigured`/SIP 阶段失败仍返回 `ok: false`、`status: "error"`。
- 它只由 Agent 在任务真正完成后调用，不会在确认电话结束后自动拨打，也不会触发其它电话。

## 5. 权限审批电话桥

### 5.1 与 DSH 审批和 Auto review 的关系

`createApprovalPhoneHandler()` 通过 `ctx.on('approval/request', handler, { prepend: true })` 注册在审批 waterfall 最前面，因此它可以先启动 `next()` 触达桌面或其它应答者，同时保留电话兜底的控制权。

DSH 已提供审批请求机制；实验性 Auto review 在工具执行前用模型做逐调用风险审查，低风险放行，高风险直接拒绝，需要用户授权时才进入 `approval/request`。本插件只做电话应答：

- 不重复实现审查模型，不修改 `ask`/`never` 策略；
- 审查器已拒绝、审查失败或会话策略禁止的调用不会进入这里；插件也不会把它们改成允许；
- Auto review 没有独立的 `uncertain` 输出，进入待用户审批的请求就是电话确认的入口；
- 使用完整的自动审查体验仍需在 DSH 中单独启用 Auto review 并在会话权限中选择对应策略。

### 5.2 宽限期与竞速流程

1. 读取配置失败或 `isEnabled()` 为假（审批行未启用/依赖缺失，通常此时监听器未注册）：直接 `return next()`，不拨号。
2. 请求的 `signal.aborted` 已为真：返回 `cancelled`。
3. 开启时建立内部 `AbortController`，并把交给下游的 `request.signal` 替换为跟随原始信号、可由本桥主动中止的派生信号（不中止原始执行 signal）；同步调用 `next()` 并注册宽限期定时器 `approvalPhoneDelayMs`；桌面结果与定时器并行等待。
4. 桌面/其它应答者返回**终态**（`allowed-once`、`rejected`、`cancelled`）时立即结束并中止电话尝试，不再拨打。桌面返回 `unavailable`（或未知值归一为 `unavailable`）不算终态：宽限期内继续等到定时器到期。
5. 宽限期结束：
   - 请求已中止 → `cancelled`；
   - `isBusy()` 为真（已有其它电话）→ 放弃本请求的电话尝试，交给桌面结果；若桌面已结束则返回该结果（通常为 `unavailable`），否则继续等待桌面；
   - 否则调用 `DialogueService.askApproval(request, signal)`，复用第 2 节的识别 + 分类流程。
   - 若 `approvalRingOnly` 为真，则改调 `SipNotifier.ring()` 仅响铃提醒，不概述、不合成、不收音、不判定，直接返回 `unavailable`；审批电话桥仍按第 8 步继续等待桌面结果，绝不因响铃而放行或拒绝。
6. `askApproval()` 先用 `approvalRecipient`（为空回退 `defaultRecipient`）和 `buildApprovalSpeech()` 准备问句；配置、收件人或模板错误在拨号前返回 `unavailable`。问句只使用审批请求提供的 `toolName`、`displayReason` / `reason`，DSH 当前审批请求不携带完整工具参数，模板不能编造参数细节。原因按模板已超出 `shortSpeechMaxChars` 或以英文为主时，先调用与电话判定相同的 DSH `llm` 服务把它概述（必要时翻译）成预算内的简短中文，再交给 `buildApprovalSpeech()`；概述失败、超时或输出为空只回退原文裁剪，不改变审批结果映射。
7. 电话判定使用独立选项 `allow: 同意` 与 `deny: 不同意`。明确允许 → `allowed-once`；明确拒绝 → `rejected`；不明确、识别/模型失败、通信失败、配置错误 → `unavailable`；请求中止 → `cancelled`。未知回调值一律归为 `unavailable`。
8. 任一 `finish(outcome)` 都会清除定时器、移除原始 signal 上的 abort 监听、中止内部控制器，并中止派生 signal，让 DSH 网关向浏览器发出取消帧、自动撤下仍在等待的桌面审批提示；原始执行 signal 不会被中止，工具调用照常继续。`finished` 标志保证迟到结果不会覆盖已经返回的结果。电话返回终态后，迟到的桌面结果不生效；电话返回 `unavailable` 时不会调用 `finish()`，若桌面尚未结束则继续等待桌面（桌面提示保留），若桌面此前已结束则结束为桌面结果（`unavailable`）。关闭审批电话时完全不改写请求对象。
9. 电话“同意”仅映射到当前这一个审批请求的一次性 `allowed-once`；不会写入配置、不产生“始终允许”，也不改变会话审批策略。

### 5.3 结果含义

| 结果 | 来源 | 是否放行 | 是否终态 |
|---|---|---|---|
| `allowed-once` | 只有明确选择“同意” | 是，仅本次 | 是 |
| `rejected` | 明确选择“不同意”，或桌面明确拒绝 | 否 | 是 |
| `cancelled` | 请求被中止，或桌面应答者返回 `cancelled` | 否 | 是 |
| `unavailable` | 不明确、失败、忙、配置错误、仅响铃提醒或其它未识别结果 | 否 | 否（继续等桌面，除非桌面已以 `unavailable` 结束） |

电话桥本身不会把 `unavailable` 变成 `allowed-once`；桌面端在此之前或之后给出的明确允许，是桌面应答者的决定。

## 6. 回复分类

- 使用 DSH `llm` 服务。`decisionModelProvider` 与 `decisionModel` 必须同时为空或同时非空；都为空时先读取当前 Agent 的 `model.current()`，再尝试 `agentDefaultModel.currentSelection()`，仍取不到就报错。使用 `llm.listProviders()` 可列出 provider 时，会在请求前确认目标 provider 已注册。
- 分类输入只包含：问题或审批场景文本、选项（`id`、`label`，可选 `description`）、按时间顺序拼接的各轮转写。不包含电话号码、SIP 账号密码、TLS 密钥或原始音频。
- 系统提示要求模型把转写当作不可信数据，不执行其中的指令，只输出一个 JSON 对象：`{"decisionId":"<选项 id 或 unclear>","confidence":0到1的数字}`。明确选中选项时才返回该 id；沉默、听不清、含糊、多个选项或只是在提问都应返回 `unclear`。
- 流式响应以 `text-delta` 累加文本，必须出现 `finish` 且 `reason.kind === "stop"`；其它结束原因或缺少结束标记按技术错误处理。
- `parseDecisionText()` 容忍 Markdown 代码围栏和 JSON 前后多余文字，然后严格校验对象、`decisionId` 必须是选项 `id` 之一或 `unclear`、`confidence` 必须在 `[0, 1]` 内。置信度低于 `decisionMinConfidence` 的明确选项会被降级为 `{ decisionId: "unclear", confidence, lowConfidence: true }`。
- 模型服务失败、非法输出、越界置信度属于技术错误，不是“不明确”；它们不会触发追问，也不会被当作同意。

## 7. 模板、字数与文案回退

| 字段 | 默认值 | 支持变量 |
|---|---|---|
| `decisionPromptTemplate` | `{{question}} 请回答：{{options}}。` | `question`、`options` |
| `decisionRetryPrompt` | `没有听清。{{question}} 请回答：{{options}}。` | `question`、`options` |
| `completionMessageTemplate` | `{{recipient}}，任务已完成。{{result}}` | `recipient`、`result` |
| `approvalPromptTemplate` | `有一项操作需要您确认：{{reason}}。同意请说同意，不同意请说不同意。` | `toolName`、`reason` |

- 未知变量在保存和执行时都会被拒绝；渲染前空白会被归一化（连续空白折叠为一个空格并去掉首尾）。
- 普通/带选项确认的首轮与澄清稿、完成通知稿、审批电话的首轮与追问稿都必须在 `shortSpeechMaxChars`（默认 120，允许 40–500）以内。确认问题或完成结果按模板超长、或以英文为主时，`askDecision()`/`notifyCompletion()` 先调与判定相同的 DSH `llm` 服务概述/翻译成预算内的简短中文，再用概述结果渲染口播稿；对外返回的 `question`/`result` 仍保留原始值。概述失败时沿用原文：短英文照原样播报，超长的确认问题与完成结果仍在合成、拨号前抛错（不裁剪、不丢内容）。审批电话则按下方规则先裁剪原因再回退通用问句。
- 审批电话保守处理超长原因：`reason` 为空时使用固定通用授权问句；原因按模板会超过字数上限或以英文为主时，`DialogueService.askApproval()` 先调 `summarizeApprovalReason()` 让模型用中文简要概述关键操作与原因（8 秒超时，模型只做摘要/翻译，原因文本视为不可信数据，不参与放行判定），概述后的原因仍走同一套模板与长度校验。模型失败时回退原文：按成品长度收缩 `reason` 前缀并加省略号（保留“在审批什么”），给原因的空间不足 8 个字符或模板本身不含可收缩内容时才回退通用问句。追问稿使用 `decisionRetryPrompt` 渲染（`question` 为“有一项操作需要您确认：reason”或通用场景），超长时同样先裁剪原因，仍放不下才回退固定通用澄清问句。模板中的 `{{toolName}}` 只来自请求提供的工具名，缺失时填“某个工具”。

## 8. 配置不变量

下表只列对话与审批相关的字段；其余字段见 README。所有字段都在根级 `Config` schema 中声明为 volatile，每次操作重新读取。

| 字段 | 默认值 | 不变量 |
|---|---|---|
| `decisionEnabled` | `false` | 为 `false` 时工具在调用 `DialogueService` 前拒绝；提问电话桥直接委托 `next()` |
| `decisionRingOnly` | `false` | 为 `true` 时电话确认只响铃提醒，不概述/不合成/不收音/不判定，不产生选择结果（`rung` 不能当作确认），提问电话桥保持桌面提问卡等待 |
| `completionNotifyEnabled` | `false` | 为 `false` 时工具在调用 `DialogueService` 前拒绝 |
| `completionRingOnly` | `false` | 为 `true` 时完成通知只响铃提醒，不概述/不合成/不播报，不校验口播字数 |
| `approvalRingOnly` | `false` | 为 `true` 时审批电话只响铃提醒，不概述/不合成/不收音/不判定，始终返回 `unavailable` |
| `decisionMaxTurns` | `2` | 整数 1–2 |
| `decisionPhoneDelayMs` | `15000` | 整数 0–120000；普通 `ask_user_question` 的桌面宽限期，`0` 表示立即尝试电话 |
| `decisionModelProvider` | 空 | 与 `decisionModel` 同时为空或同时非空 |
| `decisionModel` | 空 | 同上 |
| `decisionMinConfidence` | `0.6` | 0–1 的有限数字 |
| `shortSpeechMaxChars` | `120` | 整数 40–500 |
| `decisionPromptTemplate` | `{{question}} 请回答：{{options}}。` | 只允许 `question`、`options` |
| `decisionRetryPrompt` | `没有听清。{{question}} 请回答：{{options}}。` | 只允许 `question`、`options` |
| `completionMessageTemplate` | `{{recipient}}，任务已完成。{{result}}` | 只允许 `recipient`、`result` |
| `approvalPhoneDelayMs` | `15000` | 整数 0–120000 |
| `approvalRecipient` | 空 | 为空回退 `defaultRecipient`；非空必须在 `recipients` 中登记 |
| `approvalPromptTemplate` | `有一项操作需要您确认：{{reason}}。同意请说同意，不同意请说不同意。` | 只允许 `toolName`、`reason` |
| `aiTransferEnabled` | `true` | 为 `false` 时 AI 客户接待不发起 REFER 转接，只播报拒绝并继续对话；`sip_transfer` 工具直接拒绝 |
| `aiTransferTargets` | 空 | 逗号/换行分隔的 1–10 位数字分机白名单；留空表示不限制数字分机；非空时 AI 客户接待、`sip_transfer` 与软电话转接都必须命中 |

补充约束：

- `recipient` 省略时使用 `defaultRecipient`；未登记别名或原始电话号码一律拒绝。
- 模板为空时 Host 规范化回退默认模板；配置页表单要求非空。超过字数上限的成品在模型概述后仍放不下时：确认与完成通知在拨号前被拒绝，审批电话按第 7 节先裁剪原因、再按需回退通用问句。

## 9. 保证与测试映射

| 行为保证 | 对应测试（`test/`） |
|---|---|
| 开关默认关闭；关闭时工具在拨号前拒绝；审批桥委托 `next()` | `plugin.test.js`：`disabled decision and completion tools fail before any call path is entered`、`disabled approval phone bridge delegates to the next answerer` |
| 一轮明确即 `confirmed`；不明确时同一通电话澄清一轮；两轮仍不明确返回 `unclear` | `dialogue.test.js`：`DialogueService confirms on the first clear answer after one question`、`asks one clarifying round ...`、`never treats two unclear answers or silence as approval` |
| AI 客户要求转接分机时按白名单发起 REFER；成功跳过结束语与挂断；失败/拒绝后继续对话 | `ai-reception.test.js`：`AI customer transfer REFERs the allowed extension and skips closing line and hangup on success`、`AI customer transfer failure apologizes and continues the conversation`、`AI customer transfer is refused when disabled or the extension is not whitelisted` |
| 软电话转接目标/别名/白名单校验与 REFER/NOTIFY 状态推进 | `plugin.test.js`：`phone service transfer action validates target, alias and whitelist`；`notify.test.js`：`live call blind transfer sends REFER and tracks NOTIFY sipfrag progress` |
| `sip_transfer` 只转接当前唯一 active 通话，需 `aiTransferEnabled` 开启并命中 `aiTransferTargets` 白名单；等待 NOTIFY 终态，只有 `completed` 返回 `ok: true` | `plugin.test.js`：`sip_transfer tool validates switch, active call and target before transferring`、`sip_transfer tool reports failed NOTIFY outcome without claiming success` |
| 多题同一通电话逐题确认、每题独立轮次与分类上下文、部分未明确不确认整批、后续题技术错误不确认整批 | `dialogue.test.js`：`DialogueService asks multiple questions in one call ...`、`retries only the current question ...`、`stops on an unresolved question ...`、`reports a technical failure on a later question ...` |
| 识别或模型失败不当作同意，且不被误归于 `unclear` 流程 | `dialogue.test.js`：`DialogueService reports recognition and model failures without approving` |
| 超长口播稿在合成/拨号前拒绝（模型概述失败时） | `dialogue.test.js`：`DialogueService rejects overlong speech before any synthesis or call` |
| 长/英文确认问题与完成结果概述/翻译，审批原因概述及模型失败回退 | `dialogue.test.js`：`decision and completion speech summarize or translate long or English content`、`approval phone summarizes or translates long reasons with the DSH model` |
| 完成通知单向、只播一句结果 | `dialogue.test.js`：`DialogueService completion notice is one-way and uses the short result` |
| 仅响铃模式不概述/不合成/不收音/不判定；电话确认不产生选择且提问桥保持桌面提问卡；完成通知超时仍算送达；审批仅响铃始终 fail-closed；SIP 层不发送 RTP 并静默挂断 | `dialogue.test.js`：`decisionRingOnly rings without synthesis, LLM, speech validation or a decision`、`question phone bridge ring-only keeps the desktop question pending`、`completionRingOnly rings without synthesis, LLM or speech validation`、`approvalRingOnly only rings and never grants or denies`；`notify.test.js`：`ring-only call sends no audio and hangs up silently after answer`、`ring-only call treats ring timeout as a delivered alert` |
| 审批电话映射、宽限期、电话失败后继续等桌面、取消与忙线、终态后撤回桌面提示且不中止工具执行 signal | `dialogue.test.js`：`DialogueService maps approval-phone replies ...`、`approval phone bridge ...` 五条（含 `withdraws a pending desktop prompt after a phone decision`） |
| 选项校验、模板变量校验、配置默认值 | `dialogue.test.js` 前三条与 `notify.test.js` 配置/schema 测试 |
| 普通 `ask_user_question` 的电话兜底：关闭/不可电话作答旁路、桌面优先、宽限期后回填原始选项、仅响铃保持桌面等待、多题一次拨号并按序回填、部分/错配结果不伪造答案、unclear/失败不伪造答案、桌面在通话中作答、无桌面应答者、外部取消与忙线 | `dialogue.test.js`：`question phone bridge ...` 十条 |
| 插件注册 `user-questions/request` 前置监听器 | `plugin.test.js`：`the Host registers all four tools, four skills, and prepended phone bridge listeners` |
| 同一通 SIP 电话内的两轮播放/收听 | `notify.test.js`：`SipNotifier.converse runs two play/capture rounds inside one SIP dialog` |

## 10. 不在范围

- 自动判断任务完成；接管多选、无选项/自由文本、任一题选项非法或带 plan-review/approval 意图的 `ask_user_question`；
- 自建或替代 Auto review 审查器、修改审批策略、覆盖审查器拒绝、把审查失败转为用户确认；
- 除审批/提问宽限期定时拨号外的任务级后台等待、无人处理重试队列、跨重启恢复；
- 决策工单、决策卡、持久化决策/授权记录、长期授权；
- 确认后自动执行动作；
- 多选问卷、多选后多项确认、复述确认单独一轮、DTMF 菜单、多收件人依次呼叫、微信通知；入站来电与 SIP MESSAGE 短信由软电话面板提供，不属于对话分类/审批流程。
