// 两个电话对话工具的 DSH 定义：`sip_ask_decision` 与 `sip_notify_completion`。
// 这里只声明参数/输出 schema 与渲染文本，所有业务行为都委托给 DialogueService。

// ── 结果渲染（面向对话的简短中文提示）──────────────────────────
function renderDecision(_args, value) {
  const recipient = value?.recipient ? `「${value.recipient}」` : '';
  if (value?.status === 'confirmed' && value?.decision) {
    return [{
      type: 'text',
      text: `电话确认${recipient}已得到明确答复：${value.decision.label}。`,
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

function renderCompletion(_args, value) {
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
export function createDecisionTool({ getConfig, dialogue }) {
  return {
    name: 'sip_ask_decision',
    description:
      '通过 SIP 电话让客户在一个带选项的人工判断中选一项。适用于任务循环需要客户确认、但客户不在电脑前的情况；同一次通话最多两轮，由 DSH 的 LLM 服务把回答归类到选项。options 可省略（默认“同意/不同意”），也可传 2–6 个简短选项；id 可省略，label 必填。只有明确选择才算确认，不明确或失败不能当作同意。仅在插件配置中启用电话确认（decisionEnabled）后可用；recipient 必须是已登记别名，不能填电话号码。',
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
          audioMs: { type: 'number' },
          audioCodec: { type: 'string' },
          callId: { type: 'string' },
        },
        required: ['ok', 'status', 'recipient'],
        additionalProperties: true,
      },
      render: renderDecision,
    },
    isConcurrencySafe: () => false,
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

export function createCompletionTool({ getConfig, dialogue }) {
  return {
    name: 'sip_notify_completion',
    description:
      '通过 SIP 电话单向通知客户：整个任务已经真正完成，并简述关键结果。result 必须是来自实际任务结果的一两句话，不要朗读完整报告或技术细节；整个口播稿受 shortSpeechMaxChars 限制。它独立于电话确认，不等待回复，也不触发其它电话。仅在插件配置中启用任务完成通知（completionNotifyEnabled）后可用；recipient 必须是已登记别名，不能填电话号码。',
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
          error: { type: 'string' },
        },
        required: ['ok', 'status', 'recipient'],
        additionalProperties: true,
      },
      render: renderCompletion,
    },
    isConcurrencySafe: () => false,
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
        signal: exec?.signal,
      });
    },
  };
}
