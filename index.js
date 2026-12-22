// DSH Host 插件入口：只负责依赖装配与注册，不承载具体 SIP/音频/对话逻辑。
//
// 输入/输出与副作用：DSH 调用 apply(ctx, rawConfig)；本模块导出 Config schema
// （供 DSH 配置系统复用）、插件名 name、必需服务声明 inject 与 apply()。
// apply() 没有返回值，副作用是创建 SipNotifier / DialogueService、接入凭据
// provider、按条件注册 approval/request 前置监听器与三个内置技能、始终注册
// 三个工具，并通过 ctx.effect() 在卸载/重载时释放监听、技能与 SIP 资源。
//
// 关键边界与不变量：
// - getConfig() 每次操作都重新解引用并规范化根级 volatile 配置，绝不能在
//   apply() 时缓存快照；连接类参数变化由 SipNotifier 在下次操作检测并重建栈。
// - 配置错误统一包装为“SIP 通知配置无效：…”，保留 errorText() 的原始原因。
// - 审批监听器以 { prepend: true } 注册；approvalPhoneEnabled 关闭时由桥内直接
//   委托 next()。ctx.on 与 skills 是可选基础设施，缺失不影响工具注册。
// - 三个工具始终注册，即使 decision/completion 开关默认关闭；拒绝发生在工具或
//   服务执行、拨号之前。所有外呼共享同一个 SipNotifier 忙标志与 SIP 栈。
// - 运行状态只在内存中：本插件不做持久化、排队、重拨或跨重启恢复；日志通道
//   自身失败绝不影响通知主流程。
//
// 相关模块：lib/config.js + lib/config-schema.js 负责配置；lib/sip/ 负责 SIP
// 注册、呼叫与 SRTP；lib/media/ 负责音频；lib/speech/ 适配 DSH 语音服务；
// lib/dialogue/ 编排确认与完成通知；lib/tools/notify.js 定义普通通知工具；
// lib/approval/phone-bridge.js 是审批电话兜底；lib/runtime-skills.js 提供提示词。

import { createApprovalPhoneHandler } from './lib/approval/phone-bridge.js';
import { normalizeConfig } from './lib/config.js';
import { Config } from './lib/config-schema.js';
import { DialogueService } from './lib/dialogue/service.js';
import { createCompletionTool, createDecisionTool } from './lib/dialogue/tools.js';
import { errorText } from './lib/error-text.js';
import { SIP_PHONE_SKILLS } from './lib/runtime-skills.js';
import { SipNotifier } from './lib/sip/client.js';
import { createNotifyTool } from './lib/tools/notify.js';

// 把 Host schema 暴露给 DSH 的配置系统/宿主复用。
export { Config };

// 插件标识与必需服务声明：tools 用于注册工具，textToSpeech 提供语音合成。
export const name = 'sip-notify';
export const inject = ['tools', 'textToSpeech'];

/**
 * 统一日志入口：写入带插件前缀的 console.warn。
 *
 * @param {string} message 日志文本（不包含密码/密钥等秘密）。
 * @returns {void}
 * @remarks 日志失败绝不能影响通知本身，因此吞掉日志通道抛出的异常。
 */
function log(message) {
  try {
    console.warn(`[dsh-sip-notify] ${message}`);
  } catch {
    // 忽略日志通道本身的异常。
  }
}

/**
 * DSH 插件入口：创建各服务实例并注册审批监听、技能与工具。
 *
 * @param {object} ctx DSH 插件上下文，提供 tools/textToSpeech/effect，可选 on/get。
 * @param {object|{get: () => object}} [rawConfig={}] 原始配置或根级 volatile 配置引用。
 * @returns {void}
 * @sideeffect 注册工具、技能与审批监听并挂接 ctx.effect() 清理函数；配置错误
 *   在各工具/服务实际调用 getConfig() 时抛出并按调用边界处理。
 */
export function apply(ctx, rawConfig = {}) {
  // 配置是根级 volatile 引用：每次操作都重新读取，在可视化设置页保存后
  // 下一次操作即使用新值；连接类参数变化时由 SipNotifier 重建 SIP 栈。
  /**
   * 读取并规范化当前配置（volatile 引用每次经 get() 取实时值）。
   *
   * @returns {object} normalizeConfig() 生成的当次配置快照。
   * @throws {Error} 配置无效时抛出带“SIP 通知配置无效：”前缀的错误。
   */
  const getConfig = () => {
    try {
      return normalizeConfig(rawConfig);
    } catch (error) {
      throw new Error(`SIP 通知配置无效：${errorText(error)}`);
    }
  };

  // ── 核心运行时：SIP 通知器 + 电话对话服务 ──────────────────────
  const notifier = new SipNotifier({ getConfig, log });
  // 凭据服务按需通过 ctx.get('credentials') 查询，不在装配阶段读取或缓存；
  // 宿主没有 ctx.get 时返回 undefined，SipNotifier 会回退到其它密码来源。
  notifier.setCredentialsProvider(() => (
    typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
  ));
  // 卸载/重载时由清理函数停掉 SIP 栈、注册续期定时器与监听。
  ctx.effect(() => () => notifier.dispose());

  const dialogue = new DialogueService({ ctx, getConfig, notifier, log });

  // ── 审批电话桥：可选基础设施 ──────────────────────────────────
  // 注册在桌面应答者之前（prepend），从而可以在等待桌面宽限期的同时
  // 保留电话兜底的控制权；approvalPhoneEnabled 为 false 时直接交给 next()。
  if (typeof ctx.on === 'function') {
    // 闭包按需读取最新配置和共享忙标志；askApproval 只委托拨号与判定，
    // 审批结果归一化/竞速仍由 phone-bridge.js 负责。
    const approvalHandler = createApprovalPhoneHandler({
      getConfig,
      // 电话侧只负责拨号、收音与判定；把业务结果交回 DialogueService 的 askApproval。
      askApproval: (request, signal) => dialogue.askApproval(request, signal),
      log,
      // 共享 SipNotifier 的单通忙标志，保证审批电话不会与其它外呼并发拨号。
      isBusy: () => notifier.busy,
    });
    ctx.effect(() => ctx.on('approval/request', approvalHandler, { prepend: true }));
  }

  // ── 内置技能：可选基础设施 ────────────────────────────────────
  // 没有 skills 服务时工具仍可正常使用；技能只负责引导模型何时调用哪个工具。
  const skills = (typeof ctx.get === 'function' ? ctx.get('skills') : undefined) ?? ctx.skills;
  if (skills && typeof skills.register === 'function') {
    // 每个技能都走 ctx.effect()，卸载时由 DSH 回收注册；技能缺失时静默跳过。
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
    // 工具始终注册；开关关闭时的拒绝由工具/服务在拨号前完成，不依赖是否注册。
    ctx.effect(() => ctx.tools.register(definition));
  }
}
