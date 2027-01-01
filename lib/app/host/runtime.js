// 基础 SIP 组件（组合包根行）的运行时：只创建 SIP 栈、软电话服务与呼叫日志。
//
// 边界：AI 功能（适配器、对话服务、模型工具/技能、提问桥）由 ai-component.js 行
// 在基础运行时可用时挂接；审批电话由 approval-component.js 行在基础运行时与对话
// 服务都可用时挂接。三行通过 bundle-registry.js 协作，任一行停用/重载都会自动摘除
// 自己注册的部分。
//
// 生命周期约定：createRuntime() 只构造对象，不发起网络或磁盘 I/O；调用方
// 在完成界面注册后调用 start() 预热 SIP 栈，卸载时调用 dispose() 按
// “电话服务 → SIP 栈 → 呼叫日志”的顺序释放资源。

import { CallLogger } from '../../core/logging/call-log.js';
import { SipNotifier } from '../../telephony/sip/client.js';
import { normalizeConfig } from '../../core/config/config.js';
import { errorText } from '../../core/errors/error-text.js';
import { SipPhoneService } from '../../telephony/phone/service.js';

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
 * 创建基础 SIP 运行时对象（尚不启动 SIP 栈）。
 * @param {{ ctx: object, rawConfig?: object, log?: (message: string) => void }} options 装配上下文。
 */
export function createRuntime({ ctx, rawConfig = {}, log = () => {} }) {
  const writeLog = createLogger(log);
  let disposed = false;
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

  return {
    getConfig,
    callLogger,
    notifier,
    phone,
    /** 挂接 AI 适配器（由 AI 功能行调用）。 */
    attachAi: (adapter) => phone.setAi(adapter),
    /** 摘除 AI 适配器（AI 行停用或重载时调用）。 */
    detachAi: () => phone.setAi(null),
    /** 标记审批电话桥是否已挂接，供状态快照与客户端展示。 */
    setApprovalAttached: (attached) => phone.setApprovalAttached(attached),
    /** 装配完成后异步预热 SIP 栈并注册；不阻塞 apply()。 */
    start: () => notifier.start(),
    /** 卸载时先结束实时通话/音频桥，再停 SIP 栈，最后等待日志队列落盘。 */
    async dispose() {
      disposed = true;
      await phone.dispose();
      await notifier.dispose();
      await callLogger.dispose();
    },
  };
}
