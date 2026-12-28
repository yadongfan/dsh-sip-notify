// DSH Host 插件入口：只保留宿主契约（name/inject/Config/apply）与装配顺序，
// 具体依赖创建、Web 适配与注册细节分别委托给 lib/app/ 下的组合根和适配层。

export { Config } from './lib/core/config/config-schema.js';
import { registerWebSurfaces } from './lib/app/http/routes.js';
import {
  createRuntime,
  registerApprovalBridge,
  registerQuestionBridge,
  registerSkills,
  registerTools,
} from './lib/app/host/runtime.js';

export const name = 'sip-notify';
export const inject = ['tools', 'textToSpeech'];

/** 统一日志入口：写入带插件前缀的 console.warn，日志失败不影响业务。 */
function log(message) {
  try {
    console.warn(`[dsh-sip-notify] ${message}`);
  } catch {
    // 忽略日志通道自身的异常。
  }
}

/**
 * DSH 插件入口：装配运行时，注册审批监听、技能、工具与可选 Web 路由。
 * 配置错误延迟到各工具/服务实际调用 getConfig() 时抛出。
 */
export function apply(ctx, rawConfig = {}) {
  // 组合根集中连接所有具体实现；这里只决定启动与卸载时序。
  const runtime = createRuntime({ ctx, rawConfig, log });
  const { callLogger, notifier, phone, dialogue, getConfig } = runtime;

  // 可选 Web 服务可能晚于 apply 就绪，交注册适配层按宿主能力处理。
  registerWebSurfaces(ctx, { callLogger, phone });

  // 卸载顺序由运行时约定：电话服务 → SIP 栈 → 呼叫日志。
  ctx.effect(() => () => runtime.dispose());

  // 装配后立即在后台预热 SIP 栈并注册，失败退避，不阻塞 apply()。
  void runtime.start();

  registerApprovalBridge(ctx, { getConfig, dialogue, notifier, log });
  registerQuestionBridge(ctx, { getConfig, dialogue, notifier, log });
  registerSkills(ctx);
  registerTools(ctx, { getConfig, notifier, dialogue, phone });
}
