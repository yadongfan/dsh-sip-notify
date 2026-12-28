// 两个电话对话工具的 DSH 定义：`sip_ask_decision` 与 `sip_notify_completion`。
//
// 职责：声明工具元数据、参数/输出 schema，把 DialogueService 的结构化结果渲染成简短
// 中文文本供模型读取，并在进入业务层前完成工具开关与 recipient 类型的前置检查。
// 输入：工具 `args`、执行上下文 `exec`（可携带 `agent`/`signal`）；输出：交给 DSH 的结果
// 对象（对话式 `render` 会转成文本内容）。边界：不解释选项语义、不合成语音、不操作 SIP；
// 实际校验、预检和拨号全部委托给 `DialogueService`。
// 关键不变量：`decisionEnabled`/`completionNotifyEnabled` 默认关闭，未启用时在调用
// DialogueService 前直接抛错，不触发任何 TTS 或拨号；`recipient` 若提供必须是字符串，
// 由下游 `resolveTarget()` 对照已登记别名白名单，原始电话号码会被拒绝；`isConcurrencySafe`
// 恒为 false，所有电话共用 SipNotifier 的忙线闸门，忙线或失败不得渲染成同意/成功。

// ── 结果渲染（面向对话的简短中文提示）──────────────────────────
/**
 * 把 `askDecision` 的结果渲染成模型可读的中文提示。
 *
 * 只有 `confirmed` 且带 `decision` 的结果才描述为“明确答复”；`unclear` 明确提醒不能
 * 当作同意并附最后转写；`rung` 明确说明仅响铃提醒、未收集选择且不能当作同意；其它
 * （含参数异常或通话失败）统一按失败渲染并带 error/status。
 * 渲染只改变措辞，不改变业务结果，也不授予任何授权。
 *
 * @param {object} _args 工具原始参数（渲染不需要）。
 * @param {object|undefined} value DialogueService 返回的结果。
 * @returns {Array<{ type: 'text', text: string }>} DSH 文本内容数组。
 */
function renderDecision(_args, value) {
  const recipient = value?.recipient ? `「${value.recipient}」` : '';
  if (value?.status === 'confirmed' && value?.decision) {
    return [{
      type: 'text',
      text: `电话确认${recipient}已得到明确答复：${value.decision.label}。`,
    }];
  }
  if (value?.status === 'rung') {
    const answered = value.answered === false ? '未接听，响铃至超时' : '对方已接听';
    return [{
      type: 'text',
      text: `电话确认${recipient}仅通过响铃提醒（${answered}，未播放语音，也未收集选择），不能当作同意；请在桌面确认。`,
    }];
  }
  if (value?.status === 'unclear') {
    const tail = value?.transcript ? ` 对方最后转写：${value.transcript}` : '';
    return [{
      type: 'text',
      text: `电话确认${recipient}未取得明确选项，不能当作同意。${tail}`,
    }];
  }
  return [{
    type: 'text',
    text: `电话确认${recipient}失败：${value?.error || value?.status || '未知错误'}`,
  }];
}

/**
 * 把 `notifyCompletion` 的结果渲染成模型可读的中文提示。
 *
 * 按 `value.ok` 区分“已播放给某收件人”的成功提示与失败提示；失败时只带 error 文本，
 * 不把未播放的消息描述成已发送。
 *
 * @param {object} _args 工具原始参数（渲染不需要）。
 * @param {object|undefined} value DialogueService 返回的结果。
 * @returns {Array<{ type: 'text', text: string }>} DSH 文本内容数组。
 */
function renderCompletion(_args, value) {
  if (value?.ok && value.status === 'rung') {
    const answered = value.answered === false ? '未接听，响铃至超时' : '对方已接听';
    return [{
      type: 'text',
      text: `任务完成通知已通过响铃提醒「${value.recipient ?? ''}」（${answered}，未播放语音）：${value.result ?? ''}`,
    }];
  }
  if (value?.ok) {
    return [{
      type: 'text',
      text: `任务完成通知已播放给「${value.recipient ?? ''}」：${value.result ?? ''}`,
    }];
  }
  return [{
    type: 'text',
    text: `任务完成通知未发送：${value?.error || '未知错误'}`,
  }];
}

// ── 工具定义 ────────────────────────────────────────────────────
/**
 * 创建 `sip_ask_decision` 工具定义。
 *
 * 工具定义始终注册给模型，是否启用由 `execute` 每次读取实时配置决定，因此开关变更
 * 在下一次调用生效；输出 schema 只描述公共字段，额外字段由 render 按需读取。
 *
 * @param {{ getConfig: () => object, dialogue: { askDecision: (input: object) => Promise<object> } }} deps 读取实时配置的函数与对话服务。
 * @returns {object} DSH 工具定义（含参数/输出 schema、render 与 execute）。
 */
export function createDecisionTool({ getConfig, dialogue }) {
  return {
    name: 'sip_ask_decision',
    description:
      '通过 SIP 电话让客户在一个带选项的人工判断中选一项。适用于任务循环需要客户确认、但客户不在电脑前的情况；同一次通话最多两轮，由 DSH 的 LLM 服务把回答归类到选项。options 可省略（默认“同意/不同意”），也可传 2–6 个简短选项；id 可省略，label 必填。只有明确选择才算确认，不明确或失败不能当作同意。仅在插件配置中启用电话确认（decisionEnabled）后可用；若配置了 decisionRingOnly，则只响铃提醒、不播报也不收集选择，结果不能当作确认，需在桌面处理；recipient 必须是已登记别名，不能填电话号码。',
    parameters: {
      type: 'object',
      properties: {
        recipient: {
          type: 'string',
          description: '配置中已登记的通知对象别名；省略时使用 defaultRecipient。不要填写电话号码。',
        },
        question: {
          type: 'string',
          minLength: 1,
          description: '要客户判断或确认的一句话，适合直接口播；整个口播稿受 shortSpeechMaxChars 限制。',
        },
        options: {
          type: 'array',
          minItems: 2,
          maxItems: 6,
          description: '带选项的判断题。每项至少有 label，id 可省略（自动生成）。省略整个 options 时使用“同意/不同意”。',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '可选稳定标识（字母开头，最长 32 个字符）；省略时由插件生成。' },
              label: { type: 'string', description: '要口播的简短选项，例如“同意”“不同意”“方案 A”。' },
              description: { type: 'string', description: '可选说明，只供模型判定参考，不会朗读。' },
            },
            required: ['label'],
            additionalProperties: false,
          },
        },
      },
      required: ['question'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          status: { type: 'string' },
          recipient: { type: 'string' },
          question: { type: 'string' },
          transcript: { type: 'string' },
          turns: { type: 'array', items: { type: 'object' } },
          error: { type: 'string' },
          recognitionError: { type: 'string' },
          ringOnly: { type: 'boolean' },
          answered: { type: 'boolean' },
          audioMs: { type: 'number' },
          audioCodec: { type: 'string' },
          callId: { type: 'string' },
        },
        required: ['ok', 'status', 'recipient'],
        additionalProperties: true,
      },
      render: renderDecision,
    },
    // 向宿主声明不可并发安全，避免并行拨号；实际互斥仍由 SipNotifier 的统一忙线闸门保证。
    isConcurrencySafe: () => false,
    /**
     * 执行电话确认工具。
     *
     * 先读取实时配置，未启用 `decisionEnabled` 时在进入任何 TTS/SIP 动作前抛错；再检查
     * 可选的 `recipient` 必须是字符串（别名合法性由下游白名单校验），随后把参数、agent
     * 与取消信号交给 DialogueService。业务结果（confirmed/unclear/rung/error）原样返回，由
     * renderDecision 呈现；本层不重试也不吞掉参数/开关错误。
     *
     * @param {{ recipient?: string, question?: string, options?: object[] }|undefined} args 工具参数。
     * @param {{ agent?: object, signal?: AbortSignal }|undefined} exec DSH 执行上下文。
     * @returns {Promise<object>} DialogueService.askDecision 的结果。
     * @throws {Error} 功能未启用、recipient 不是字符串，或下游参数/别名/口播稿校验失败。
     */
    async execute(args, exec) {
      const config = getConfig();
      if (!config.decisionEnabled) {
        throw new Error('电话确认功能未启用，请先在插件配置中开启 decisionEnabled。');
      }
      if (args?.recipient !== undefined && typeof args.recipient !== 'string') {
        throw new Error('recipient 必须是配置中的别名。');
      }
      return await dialogue.askDecision({
        recipient: args?.recipient,
        question: args?.question,
        options: args?.options,
        agent: exec?.agent,
        signal: exec?.signal,
      });
    },
  };
}

/**
 * 创建 `sip_notify_completion` 工具定义。
 *
 * 与确认工具一样始终注册、在执行前读取实时开关；完成通知是独立的单向播放工具，
 * 不等待回复，也不自动触发确认电话。
 *
 * @param {{ getConfig: () => object, dialogue: { notifyCompletion: (input: object) => Promise<object> } }} deps 读取实时配置的函数与对话服务。
 * @returns {object} DSH 工具定义（含参数/输出 schema、render 与 execute）。
 */
export function createCompletionTool({ getConfig, dialogue }) {
  return {
    name: 'sip_notify_completion',
    description:
      '通过 SIP 电话单向通知客户：整个任务已经真正完成，并简述关键结果。result 必须是来自实际任务结果的一两句话，不要朗读完整报告或技术细节；语音播报时口播稿受 shortSpeechMaxChars 限制，仅响铃模式（completionRingOnly）不播报语音。它独立于电话确认，不等待回复，也不触发其它电话。仅在插件配置中启用任务完成通知（completionNotifyEnabled）后可用；recipient 必须是已登记别名，不能填电话号码。',
    parameters: {
      type: 'object',
      properties: {
        recipient: {
          type: 'string',
          description: '配置中已登记的通知对象别名；省略时使用 defaultRecipient。不要填写电话号码。',
        },
        result: {
          type: 'string',
          minLength: 1,
          description: '真实任务结果的一两句简短摘要，例如“已为您预订明天 19:00 的包间，4 位，预订成功”。',
        },
      },
      required: ['result'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          status: { type: 'string' },
          recipient: { type: 'string' },
          result: { type: 'string' },
          message: { type: 'string' },
          audioMs: { type: 'number' },
          audioCodec: { type: 'string' },
          callId: { type: 'string' },
          ringOnly: { type: 'boolean' },
          answered: { type: 'boolean' },
          error: { type: 'string' },
        },
        required: ['ok', 'status', 'recipient'],
        additionalProperties: true,
      },
      render: renderCompletion,
    },
    // 与确认工具一致：不可并发安全，真正的外呼互斥由共享忙线闸门负责。
    isConcurrencySafe: () => false,
    /**
     * 执行任务完成通知工具。
     *
     * 开关检查先于任何语音合成/拨号，关闭时直接抛错；`recipient` 若出现必须是字符串，随后
     * 把收件人、结果与取消信号交给 DialogueService（别名、文案与通话阶段的失败按其约定
     * 返回 `ok:false` 结果供 renderCompletion 渲染）。
     *
     * @param {{ recipient?: string, result?: string }|undefined} args 工具参数。
     * @param {{ signal?: AbortSignal }|undefined} exec DSH 执行上下文。
     * @returns {Promise<object>} DialogueService.notifyCompletion 的结果。
     * @throws {Error} 功能未启用、recipient 不是字符串，或下游参数/别名/口播稿校验失败。
     */
    async execute(args, exec) {
      const config = getConfig();
      if (!config.completionNotifyEnabled) {
        throw new Error('任务完成通知未启用，请先在插件配置中开启 completionNotifyEnabled。');
      }
      if (args?.recipient !== undefined && typeof args.recipient !== 'string') {
        throw new Error('recipient 必须是配置中的别名。');
      }
      return await dialogue.notifyCompletion({
        recipient: args?.recipient,
        result: args?.result,
        agent: exec?.agent,
        signal: exec?.signal,
      });
    },
  };
}
