// DSH Host 插件入口（基础 SIP 组件 / 组合包根行）：只保留宿主契约（name/inject/Config/apply）
// 与启动、卸载顺序；依赖创建委托 lib/app/host/runtime.js，Web 注册委托 lib/app/http/routes.js。
// AI 功能与审批电话由同包的子路径行（./ai、./approval）提供，可在插件管理中单独启停。

export { Config } from './lib/core/config/config-schema.js';
import { registerWebSurfaces } from './lib/app/http/routes.js';
import { createRuntime } from './lib/app/host/runtime.js';
import { registerBaseRuntime } from './lib/app/host/bundle-registry.js';

export const name = 'sip-notify';
// 基础 SIP 不注册模型工具，也不直接调用 TTS；AI/审批子行各自声明所需服务。
export const inject = [];

/** 统一日志入口：写入带插件前缀的 console.warn，日志失败不影响业务。 */
function log(message) {
  try {
    console.warn(`[dsh-sip-notify] ${message}`);
  } catch {
    // 忽略日志通道自身的异常。
  }
}

/**
 * DSH 插件入口：装配基础 SIP 运行时，注册 Web 路由并启动预热。
 * 配置错误延迟到各工具/服务实际调用 getConfig() 时抛出。
 */
export function apply(ctx, rawConfig = {}) {
  const runtime = createRuntime({ ctx, rawConfig, log });
  const { callLogger, phone } = runtime;

  // 可选 Web 服务可能晚于 apply 就绪，交注册适配层按宿主能力处理。
  registerWebSurfaces(ctx, { callLogger, phone });

  // 卸载顺序由运行时约定：电话服务 → SIP 栈 → 呼叫日志。
  ctx.effect(() => () => runtime.dispose());
  // 先注册基础运行时，让已存活的 AI/审批子行立即挂接；卸载时再摘除。
  ctx.effect(() => registerBaseRuntime(runtime));

  // 装配后立即在后台预热 SIP 栈并注册，失败退避，不阻塞 apply()。
  void runtime.start();
}
