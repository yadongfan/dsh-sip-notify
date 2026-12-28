// `sip_transfer` 工具：把当前 active 的实时通话盲转（REFER）到指定分机。
//
// 职责与边界：
// - 输入：{ target }；配置每次执行重新读取。目标校验、别名解析与白名单检查
//   全部委托 SipPhoneService.transfer()，本模块不拼接 SIP URI，也不直接操作 Dialog。
// - 只允许转接当前 active 的实时通话：通过 notifier.getLiveCalls() 找唯一活跃通话，
//   不接收调用方传入的 callId，避免误转已结束或他人的通话。
// - 开关：aiTransferEnabled=false 时在调用任何电话动作前拒绝；aiTransferTargets
//   白名单由 phone.transfer() 强制校验。
// - 结果语义：REFER 2xx 只代表受理；等待 waitTransferOutcome() 的 NOTIFY 终态或
//   超时/通话结束，只有 state==='completed' 才返回 ok:true，其余为 ok:false，
//   调用方不得把受理当成转接成功。

const TRANSFER_WAIT_TIMEOUT_MS = 45000;

/**
 * 将 sip_transfer 的结构化结果渲染为对话中的简短中文提示。
 *
 * @param {object} _args 原始工具参数（此渲染器不需要）。
 * @param {object} [value] execute() 返回的转接结果。
 * @returns {{type: 'text', text: string}[]} 工具框架展示用的文本内容数组。
 */
function renderTransferResult(_args, value) {
  if (value?.ok && value?.status === 'completed') {
    return [{ type: 'text', text: `通话已成功转接到分机 ${value.target}。` }];
  }
  return [{
    type: 'text',
    text: `转接分机 ${value?.target || ''} 未成功：${value?.message || value?.status || '未知错误'}`,
  }];
}

/**
 * 创建 `sip_transfer` 工具定义。
 *
 * @param {object} deps 依赖注入。
 * @param {() => object} deps.getConfig 每次执行读取并规范化当前配置。
 * @param {{ transfer: (input: { callId: string, target: string }) => Promise<object> }} deps.phone 软电话服务。
 * @param {{ getLiveCalls: () => object[], waitTransferOutcome: (callId: string, timeoutMs: number) => Promise<object> }} deps.notifier 共享 SipNotifier。
 * @returns {object} 工具定义，含 name/description/parameters/output/isConcurrencySafe/execute。
 */
export function createTransferTool({ getConfig, phone, notifier }) {
  return {
    name: 'sip_transfer',
    description:
      '把当前正在进行的 SIP 实时通话盲转（REFER）到指定分机，并等待转接最终结果。只能转接当前处于通话中的那一通电话，没有正在进行的通话时会报错。target 只填用户明确给出的 1–10 位数字分机号，或插件配置中已登记的通知对象别名；不要填写 SIP URI，也不要猜测分机号。需插件配置开启 aiTransferEnabled，且配置了 aiTransferTargets 白名单时目标必须命中白名单。只有返回 ok:true 且 status:"completed" 才表示转接成功；受理（accepted）或失败都不要声称已转接。',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          minLength: 1,
          description: '要转接到的 1–10 位数字分机号，或配置中已登记的通知对象别名；不要填写 SIP URI 或完整号码。',
        },
      },
      required: ['target'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          status: { type: 'string' },
          callId: { type: 'string' },
          target: { type: 'string' },
          state: { type: 'string' },
          code: { type: 'number' },
          message: { type: 'string' },
        },
        required: ['ok', 'status', 'target'],
        additionalProperties: true,
      },
      render: renderTransferResult,
    },
    // 转接会改变当前实时通话状态，与其它电话动作一样声明为不可并发安全。
    isConcurrencySafe: () => false,
    /**
     * 执行通话转接：校验开关与参数、定位唯一活跃通话、委托软电话服务发起 REFER，
     * 再等待 NOTIFY 终态。
     *
     * @param {{ target?: string }|undefined} args 工具参数。
     * @param {{ signal?: AbortSignal }|undefined} exec DSH 执行上下文。
     * @returns {Promise<object>} { ok, status: 'completed'|'failed', callId, target, state, code, message }。
     * @throws {Error} 功能未启用、参数无效、当前没有可转接通话、目标不在白名单或 REFER 被拒绝时抛出。
     */
    async execute(args, exec) {
      const config = getConfig();
      if (config.aiTransferEnabled === false) {
        throw new Error('AI 转接功能未启用，请先在插件配置中开启 aiTransferEnabled。');
      }
      if (typeof args?.target !== 'string' || !args.target.trim()) {
        throw new Error('target 必须是 1–10 位数字分机号或已登记的通知对象别名。');
      }
      if (exec?.signal?.aborted) {
        throw new Error('转接已取消。');
      }
      const active = (notifier.getLiveCalls?.() ?? []).filter((call) => call?.state === 'active');
      if (active.length === 0) {
        throw new Error('当前没有可转接的通话。');
      }
      if (active.length > 1) {
        throw new Error('当前有多通通话，无法确定要转接哪一通。');
      }
      const callId = active[0].callId;
      // phone.transfer() 统一处理数字分机/已登记别名解析、aiTransferTargets 白名单与 REFER 发送。
      const accepted = await phone.transfer({ callId, target: args.target });
      const target = accepted?.target || args.target.trim();
      const outcome = await notifier.waitTransferOutcome(callId, TRANSFER_WAIT_TIMEOUT_MS);
      const completed = outcome?.state === 'completed';
      return {
        ok: completed,
        status: completed ? 'completed' : 'failed',
        callId,
        target,
        state: outcome?.state || (completed ? 'completed' : 'failed'),
        code: outcome?.code ?? 0,
        message: outcome?.message || (completed ? `已转接至分机 ${target}。` : '转接未成功。'),
      };
    },
  };
}
