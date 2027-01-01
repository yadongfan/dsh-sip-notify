// 同一组合包的多行（基础 SIP / AI 功能 / 审批电话）通过该进程内注册表协作。
// 根行创建基础运行时并注册；AI 行附加适配器、工具与对话服务；审批行附加审批桥。
// 每行用 ctx.effect 注册清理函数，行被停用或重载时自动摘除，无需重启 DSH。

const listeners = new Set();
let base = null;
let dialogue = null;

function emit() {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // 单行同步失败不能影响其它行的挂载或摘除。
    }
  }
}

/** 订阅基础运行时/对话服务的变化，并立即同步一次当前状态。 */
export function subscribeComponents(listener) {
  listeners.add(listener);
  listener();
  return () => listeners.delete(listener);
}

/** 当前存活的基础 SIP 运行时；基础行停用时为 null。 */
export function getBaseRuntime() {
  return base;
}

/** 注册基础运行时；返回的清理函数只移除自己注册的那一个实例。 */
export function registerBaseRuntime(runtime) {
  base = runtime;
  emit();
  return () => {
    if (base === runtime) {
      base = null;
      emit();
    }
  };
}

/** 当前存活的对话服务（由 AI 功能行提供）；审批电话依赖它。 */
export function getDialogueService() {
  return dialogue;
}

/** 注册对话服务；返回的清理函数只移除自己注册的那一个实例。 */
export function registerDialogueService(service) {
  dialogue = service;
  emit();
  return () => {
    if (dialogue === service) {
      dialogue = null;
      emit();
    }
  };
}
