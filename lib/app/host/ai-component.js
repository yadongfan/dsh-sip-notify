// AI 功能组件（组合包子路径行 @local/dsh-sip-notify/ai）。
//
// 生命周期：本行启用时订阅基础运行时；基础运行时存活时挂接 AiPhoneAdapter、
// DialogueService、四个模型工具、四个内置技能与 ask_user_question 电话兜底桥；
// 基础运行时停用或本行被停用时，按相反顺序摘除全部注册，因此可在插件管理页
// 独立启停，无需重启 DSH。

import { AiPhoneAdapter } from '../../ai/reception/phone-ai.js';
import { DialogueService } from '../../conversation/dialogue/service.js';
import { createQuestionPhoneHandler } from '../../conversation/dialogue/question-bridge.js';
import { createCompletionTool, createDecisionTool } from '../../conversation/dialogue/tools.js';
import { SIP_PHONE_SKILLS } from '../../conversation/skills/runtime-skills.js';
import { createNotifyTool } from '../../conversation/tools/notify.js';
import { createTransferTool } from '../../conversation/tools/transfer.js';
import { errorText } from '../../core/errors/error-text.js';
import {
  getBaseRuntime,
  registerDialogueService,
  subscribeComponents,
} from './bundle-registry.js';

export const name = 'sip-notify-ai';
export const inject = ['tools', 'textToSpeech'];

function log(message) {
  try {
    console.warn(`[dsh-sip-notify/ai] ${message}`);
  } catch {
    // 忽略日志通道自身的异常。
  }
}

/**
 * 挂接 AI 功能；依赖基础运行时与宿主 tools/skills/events 能力。
 */
export function apply(ctx) {
  const writeLog = (message) => {
    try {
      log(message);
    } catch {
      // 日志失败不影响业务。
    }
  };
  let session = null;
  let attaching = false;

  const clearBackfillTimer = () => {
    if (session?.backfillTimer) {
      clearTimeout(session.backfillTimer);
      session.backfillTimer = null;
    }
  };

  const detach = () => {
    if (!session) return;
    clearBackfillTimer();
    const current = session;
    session = null;
    for (const dispose of current.disposers.reverse()) {
      try {
        dispose?.();
      } catch {
        // 清理尽力而为，不能阻断其它注册的摘除。
      }
    }
    try {
      current.unregisterDialogue?.();
    } catch {
      // 清理尽力而为。
    }
    try {
      current.base.detachAi();
    } catch {
      // 清理尽力而为。
    }
    Promise.resolve(current.adapter.dispose?.()).catch(() => {});
  };

  const attach = () => {
    if (attaching) return;
    const base = getBaseRuntime();
    if (!base) {
      detach();
      return;
    }
    if (session && session.base === base) return;
    detach();
    attaching = true;
    try {
    const adapter = new AiPhoneAdapter({
      ctx,
      getConfig: base.getConfig,
      notifier: base.notifier,
      phone: base.phone,
      log: writeLog,
    });
    base.attachAi(adapter);
    const dialogue = new DialogueService({
      ctx,
      getConfig: base.getConfig,
      notifier: base.notifier,
      log: writeLog,
    });
    const unregisterDialogue = registerDialogueService(dialogue);
    const disposers = [];

    const tools = ctx.tools ?? (typeof ctx.get === 'function' ? ctx.get('tools') : undefined);
    if (tools && typeof tools.register === 'function') {
      const definitions = [
        createNotifyTool({ ctx, getConfig: base.getConfig, notifier: base.notifier }),
        createDecisionTool({ getConfig: base.getConfig, dialogue }),
        createCompletionTool({ getConfig: base.getConfig, dialogue }),
        createTransferTool({ getConfig: base.getConfig, phone: base.phone, notifier: base.notifier }),
      ];
      for (const definition of definitions) {
        disposers.push(tools.register(definition));
      }
    }

    const skills = (typeof ctx.get === 'function' ? ctx.get('skills') : undefined) ?? ctx.skills;
    if (skills && typeof skills.register === 'function') {
      for (const skill of SIP_PHONE_SKILLS) {
        disposers.push(skills.register(skill));
      }
    }

    if (typeof ctx.on === 'function') {
      const questionHandler = createQuestionPhoneHandler({
        getConfig: base.getConfig,
        askDecision: (input) => dialogue.askDecision(input),
        askDecisions: (input) => dialogue.askDecisions(input),
        log: writeLog,
        isBusy: () => base.notifier.busy,
      });
      disposers.push(ctx.on('user-questions/request', questionHandler, { prepend: true }));
    }

    session = { base, adapter, dialogue, disposers, unregisterDialogue, backfillTimer: null };

    // DSH 工作区相关服务可能晚于插件装配就绪；启动时回填一次，未就绪则短退避重试。
    const retryDelays = [1500, 5000, 15000];
    const scheduleBackfill = (attempt = 0) => {
      if (!session || session.base !== base) return;
      void adapter.syncWorkspace().then((result) => {
        if (!session || session.base !== base || !result?.retry || attempt >= retryDelays.length) return;
        const timer = setTimeout(() => {
          if (session) session.backfillTimer = null;
          scheduleBackfill(attempt + 1);
        }, retryDelays[attempt]);
        timer.unref?.();
        if (session) session.backfillTimer = timer;
      }).catch((error) => writeLog(`同步 AI 对话工作区失败：${errorText(error)}`));
    };
    scheduleBackfill(0);
    } finally {
      attaching = false;
    }
  };

  const unsubscribe = subscribeComponents(attach);
  ctx.effect(() => () => {
    unsubscribe();
    detach();
  });
}

/**
 * 注册 `ask_user_question` 的电话兜底桥（导出供测试与独立装配复用）。
 * 挂在 `user-questions/request` waterfall 最前面，先让原生桌面提问卡处理，宽限期后
 * 仍无人回答时复用 `DialogueService.askDecision()`/`askDecisions()`。
 */
export function registerQuestionBridge(ctx, { getConfig, dialogue, notifier, log = () => {} }) {
  if (typeof ctx.on !== 'function') return;
  const questionHandler = createQuestionPhoneHandler({
    getConfig,
    askDecision: (input) => dialogue.askDecision(input),
    askDecisions: (input) => dialogue.askDecisions(input),
    log,
    isBusy: () => notifier.busy,
  });
  ctx.effect(() => ctx.on('user-questions/request', questionHandler, { prepend: true }));
}
