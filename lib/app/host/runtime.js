// Host 组合根：集中创建并连接运行时依赖，是唯一允许同时了解 SIP、对话、
// 电话面板与 AI 接待等具体实现的装配模块。
//
// 生命周期约定：createRuntime() 只构造对象，不发起网络或磁盘 I/O；调用方
// 在完成界面注册后调用 start() 预热 SIP 栈，卸载时调用 dispose() 按
// “电话服务 → SIP 栈 → 呼叫日志”的顺序释放资源。

import { createApprovalPhoneHandler } from '../../conversation/approval/phone-bridge.js';
import { createQuestionPhoneHandler } from '../../conversation/dialogue/question-bridge.js';
import { CallLogger } from '../../core/logging/call-log.js';
import { SIP_PHONE_SKILLS } from '../../conversation/skills/runtime-skills.js';
import { SipNotifier } from '../../telephony/sip/client.js';
import { DialogueService } from '../../conversation/dialogue/service.js';
import { createCompletionTool, createDecisionTool } from '../../conversation/dialogue/tools.js';
import { normalizeConfig } from '../../core/config/config.js';
import { errorText } from '../../core/errors/error-text.js';
import { SipPhoneService } from '../../telephony/phone/service.js';
import { createNotifyTool } from '../../conversation/tools/notify.js';
import { createTransferTool } from '../../conversation/tools/transfer.js';

function createLogger(log) {
  return (message) => {
    try {
      log(message);
    } catch {
      // 日志通道自身失败不能影响业务路径。
    }
  };
}

/**
 * 创建一次插件装配所需的全部运行时对象（尚不启动 SIP 栈）。
 * @param {{ ctx: object, rawConfig?: object, log?: (message: string) => void }} options 装配上下文。
 */
export function createRuntime({ ctx, rawConfig = {}, log = () => {} }) {
  const writeLog = createLogger(log);
  let disposed = false;
  let backfillTimer = null;
  // 配置是根级 volatile 引用：每次操作都重新读取，保存设置后下一次操作即生效。
  const getConfig = () => {
    try {
      return normalizeConfig(rawConfig);
    } catch (error) {
      throw new Error(`SIP 通知配置无效：${errorText(error)}`);
    }
  };

  // 日志器独立于 SIP 栈：每次写入前重新读取 callLogEnabled/callLogFile。
  const callLogger = new CallLogger({ getConfig, log: writeLog });
  const notifier = new SipNotifier({ getConfig, log: writeLog, callLogger });
  // 凭据服务按需查询，不在装配阶段读取或缓存；宿主没有 ctx.get 时回退到其它密码来源。
  notifier.setCredentialsProvider(() => (
    typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
  ));
  const phone = new SipPhoneService({ ctx, getConfig, notifier, callLogger, log: writeLog });
  const dialogue = new DialogueService({ ctx, getConfig, notifier, log: writeLog });
  // DSH 工作区相关服务可能晚于插件装配就绪；启动时回填一次，未就绪则短退避重试。
  const retryDelays = [1500, 5000, 15000];
  const scheduleWorkspaceBackfill = (attempt = 0) => {
    if (disposed) return;
    void phone.syncAiWorkspace().then((result) => {
      if (disposed || !result?.retry || attempt >= retryDelays.length) return;
      backfillTimer = setTimeout(() => {
        backfillTimer = null;
        scheduleWorkspaceBackfill(attempt + 1);
      }, retryDelays[attempt]);
      backfillTimer.unref?.();
    }).catch((error) => writeLog(`同步 AI 对话工作区失败：${errorText(error)}`));
  };

  return {
    getConfig,
    callLogger,
    notifier,
    phone,
    dialogue,
    /** 装配完成后异步预热 SIP 栈并注册；不阻塞 apply()。 */
    start: () => {
      const startup = notifier.start();
      scheduleWorkspaceBackfill(0);
      return startup;
    },
    /** 卸载时先结束实时通话/音频桥，再停 SIP 栈，最后等待日志队列落盘。 */
    async dispose() {
      disposed = true;
      if (backfillTimer) {
        clearTimeout(backfillTimer);
        backfillTimer = null;
      }
      await phone.dispose();
      await notifier.dispose();
      await callLogger.dispose();
    },
  };
}

/** 注册审批电话桥（仅当宿主支持 ctx.on）。 */
export function registerApprovalBridge(ctx, { getConfig, dialogue, notifier, log }) {
  if (typeof ctx.on !== 'function') {
    return;
  }
  const approvalHandler = createApprovalPhoneHandler({
    getConfig,
    askApproval: (request, signal) => dialogue.askApproval(request, signal),
    log,
    // 共享 SipNotifier 的单通忙标志，保证审批电话不会与其它外呼并发拨号。
    isBusy: () => notifier.busy,
  });
  ctx.effect(() => ctx.on('approval/request', approvalHandler, { prepend: true }));
}

/**
 * 注册 `ask_user_question` 的电话兜底桥（仅当宿主支持 ctx.on）。
 *
 * 挂在 `user-questions/request` waterfall 最前面，先让原生桌面提问卡处理，宽限期后
 * 仍无人回答时复用 `DialogueService.askDecision()`（单题）或 `askDecisions()`（多题，
 * 同一通电话逐题询问）拨打电话并回填选择结果。
 */
export function registerQuestionBridge(ctx, { getConfig, dialogue, notifier, log }) {
  if (typeof ctx.on !== 'function') {
    return;
  }
  const questionHandler = createQuestionPhoneHandler({
    getConfig,
    askDecision: (input) => dialogue.askDecision(input),
    askDecisions: (input) => dialogue.askDecisions(input),
    log,
    // 与审批桥共用同一个单通忙标志，避免普通提问兜底与其它外呼并发拨号。
    isBusy: () => notifier.busy,
  });
  ctx.effect(() => ctx.on('user-questions/request', questionHandler, { prepend: true }));
}

/** 注册四个内置技能（缺少 skills 服务时跳过，不影响工具使用）。 */
export function registerSkills(ctx) {
  const skills = (typeof ctx.get === 'function' ? ctx.get('skills') : undefined) ?? ctx.skills;
  if (!skills || typeof skills.register !== 'function') {
    return;
  }
  for (const skill of SIP_PHONE_SKILLS) {
    ctx.effect(() => skills.register(skill));
  }
}

/** 注册四个工具定义；开关关闭时的拒绝发生在执行路径内，注册本身始终进行。 */
export function registerTools(ctx, { getConfig, notifier, dialogue, phone }) {
  const definitions = [
    createNotifyTool({ ctx, getConfig, notifier }),
    createDecisionTool({ getConfig, dialogue }),
    createCompletionTool({ getConfig, dialogue }),
    createTransferTool({ getConfig, phone, notifier }),
  ];
  for (const definition of definitions) {
    ctx.effect(() => ctx.tools.register(definition));
  }
}
