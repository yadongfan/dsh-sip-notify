// 审批电话组件（组合包子路径行 @local/dsh-sip-notify/approval）。
//
// 依赖基础运行时（SIP/忙线闸门）与 AI 功能行提供的 DialogueService（TTS/STT/LLM
// 判定）。任一行停用或本行被停用时，审批监听器与状态标记一并摘除；因此插件管理
// 中的「审批电话」行开关就是审批电话组件开关。

import { createApprovalPhoneHandler } from '../../conversation/approval/phone-bridge.js';
import {
  getBaseRuntime,
  getDialogueService,
  subscribeComponents,
} from './bundle-registry.js';

export const name = 'sip-notify-approval';

function log(message) {
  try {
    console.warn(`[dsh-sip-notify/approval] ${message}`);
  } catch {
    // 忽略日志通道自身的异常。
  }
}

/** 挂接审批电话桥；依赖基础运行时与对话服务同时存活。 */
export function apply(ctx) {
  let active = null;

  const detach = () => {
    if (!active) return;
    const current = active;
    active = null;
    try {
      current.off?.();
    } catch {
      // 清理尽力而为。
    }
    try {
      current.base.setApprovalAttached(false);
    } catch {
      // 清理尽力而为。
    }
  };

  const sync = () => {
    const base = getBaseRuntime();
    const dialogue = getDialogueService();
    if (!base || !dialogue || typeof ctx.on !== 'function') {
      detach();
      return;
    }
    if (active && active.base === base && active.dialogue === dialogue) return;
    detach();
    const handler = createApprovalPhoneHandler({
      getConfig: base.getConfig,
      askApproval: (request, signal) => dialogue.askApproval(request, signal),
      log,
      // 共享 SipNotifier 的单通忙标志，保证审批电话不会与其它外呼并发拨号。
      isBusy: () => base.notifier.busy,
    });
    const off = ctx.on('approval/request', handler, { prepend: true });
    base.setApprovalAttached(true);
    active = { base, dialogue, off };
  };

  const unsubscribe = subscribeComponents(sync);
  ctx.effect(() => () => {
    unsubscribe();
    detach();
  });
}
