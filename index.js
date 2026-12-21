// DSH Host 插件入口：只负责组装与注册，不承载具体 SIP/音频/对话逻辑。
//
// 模块分组（详见 lib/ 下各目录）：
//   lib/config.js + lib/config-schema.js   配置 schema 与规范化
//   lib/sip/                               SIP 注册、呼叫、SRTP
//   lib/media/                             音频重采样、编解码、RTP 发送、回复采集
//   lib/speech/                            接入 DSH 的语音合成/识别服务
//   lib/dialogue/                          电话确认/完成通知的口播稿、判定与编排
//   lib/tools/notify.js                    普通通知工具 sip_notify
//   lib/approval/phone-bridge.js           审批请求的电话兜底
//   lib/runtime-skills.js                  给模型使用的内置技能说明
//
// 本插件不做持久化、排队或重试调度，所有运行状态都在内存中。

import { createApprovalPhoneHandler } from './lib/approval/phone-bridge.js';
import { normalizeConfig } from './lib/config.js';
import { Config } from './lib/config-schema.js';
import { DialogueService } from './lib/dialogue/service.js';
import { createCompletionTool, createDecisionTool } from './lib/dialogue/tools.js';
import { errorText } from './lib/error-text.js';
import { SIP_PHONE_SKILLS } from './lib/runtime-skills.js';
import { SipNotifier } from './lib/sip/client.js';
import { createNotifyTool } from './lib/tools/notify.js';

export { Config };

export const name = 'sip-notify';
export const inject = ['tools', 'textToSpeech'];

/** 统一日志入口；日志失败绝不能影响通知本身。 */
function log(message) {
  try {
    console.warn(`[dsh-sip-notify] ${message}`);
  } catch {
    // 忽略日志通道本身的异常。
  }
}

/** DSH 插件入口：创建各服务实例并注册审批监听、技能与工具。 */
export function apply(ctx, rawConfig = {}) {
  // 配置是根级 volatile 引用：每次操作都重新读取，在可视化设置页保存后
  // 下一次操作即使用新值；连接类参数变化时由 SipNotifier 重建 SIP 栈。
  const getConfig = () => {
    try {
      return normalizeConfig(rawConfig);
    } catch (error) {
      throw new Error(`SIP 通知配置无效：${errorText(error)}`);
    }
  };

  // ── 核心运行时：SIP 通知器 + 电话对话服务 ──────────────────────
  const notifier = new SipNotifier({ getConfig, log });
  notifier.setCredentialsProvider(() => (
    typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
  ));
  ctx.effect(() => () => notifier.dispose());

  const dialogue = new DialogueService({ ctx, getConfig, notifier, log });

  // ── 审批电话桥：可选基础设施 ──────────────────────────────────
  // 注册在桌面应答者之前（prepend），从而可以在等待桌面宽限期的同时
  // 保留电话兜底的控制权；approvalPhoneEnabled 为 false 时直接交给 next()。
  if (typeof ctx.on === 'function') {
    const approvalHandler = createApprovalPhoneHandler({
      getConfig,
      askApproval: (request, signal) => dialogue.askApproval(request, signal),
      log,
      isBusy: () => notifier.busy,
    });
    ctx.effect(() => ctx.on('approval/request', approvalHandler, { prepend: true }));
  }

  // ── 内置技能：可选基础设施 ────────────────────────────────────
  // 没有 skills 服务时工具仍可正常使用；技能只负责引导模型何时调用哪个工具。
  const skills = (typeof ctx.get === 'function' ? ctx.get('skills') : undefined) ?? ctx.skills;
  if (skills && typeof skills.register === 'function') {
    for (const skill of SIP_PHONE_SKILLS) {
      ctx.effect(() => skills.register(skill));
    }
  }

  // ── 工具注册 ──────────────────────────────────────────────────
  const definitions = [
    createNotifyTool({ ctx, getConfig, notifier }),
    createDecisionTool({ getConfig, dialogue }),
    createCompletionTool({ getConfig, dialogue }),
  ];
  for (const definition of definitions) {
    ctx.effect(() => ctx.tools.register(definition));
  }
}
