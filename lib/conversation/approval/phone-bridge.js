// DSH 权限审批请求的电话兜底桥。
//
// 职责：覆盖普通审批以及实验性 Auto review 要求用户授权某次工具调用时产生的
// 审批请求。本模块只做「审批应答者」：挂到现有的 approval/request waterfall
// 最前面，先启动 next() 触达桌面/其它应答者，同时保留宽限期到期后的电话兜底。
// 它不重复实现审查模型、不修改 ask/never 策略或审查器判定，不产生持久授权；
// Auto review 的显式 deny、审查失败或会话 never 策略不会进入电话放行路径。
//
// 输入/输出：createApprovalPhoneHandler(deps) 返回 async (request, next) =>
// Promise<'allowed-once'|'rejected'|'cancelled'|'unavailable'>。竞速路径的结果
// 只可能是这四种；只有明确同意才映射为 allowed-once（仅当前请求一次），其余
// 未知值一律归一为 unavailable（fail-closed，绝不放行）。组件未启用（行被停用或
// 依赖缺失）或读取配置失败时原样委托/返回 next()，不做结果改写。
//
// 关键不变量：
// - 配置读取失败或 isEnabled() 为假（审批组件行未启用/依赖缺失）时
//   直接 return next()，不拨号；请求已中止则返回 cancelled。
// - next() 立即启动，桌面/其它应答者给出终态（allowed-once/rejected/cancelled）
//   时立刻结束并中止电话尝试；桌面 unavailable 不是终态，宽限期内继续计时。
// - 宽限期到达后再次检查中止与共享电话忙标志；忙线时让给桌面结果，不并发
//   外呼、不排队、不重试。
// - finish() 是唯一 resolve 入口且只 resolve 一次：清除定时器、移除 abort
//   监听、中止内部 AbortController，并用 finished 阻止迟到的桌面/电话结果覆盖。
// - 电话返回终态后迟到桌面结果不生效；电话返回 unavailable 或抛错时若桌面
//   已有结果则采用桌面结果，否则继续等待桌面/中止事件。
// - 电话给出终态后要撤回仍挂在桌面上的审批提示：交给下游的 request.signal 是
//   跟随原始取消、可由本桥主动中止的派生信号；原始 signal 属于整次工具调用，
//   绝不在这里主动中止（否则工具会被误取消）。

import { errorText } from '../../core/errors/error-text.js';

// ── 审批结果归一化 ──────────────────────────────────────────────
/**
 * 把任意来源的审批结果限制在四种合法值内。
 * 只有调用方明确返回 allowed-once 才算放行一次；其余未知值一律按 unavailable
 * 处理，保证出错时默认拒绝而不是意外放行。
 *
 * @param {unknown} value 电话、桌面或回调返回的原始结果。
 * @returns {'allowed-once'|'rejected'|'cancelled'|'unavailable'} 归一化后的结果。
 */
function normalizeOutcome(value) {
  return ['allowed-once', 'rejected', 'cancelled', 'unavailable'].includes(value)
    ? value
    : 'unavailable';
}

/**
 * 判断审批结果是否足以结束整个请求的等待。
 * allowed-once / rejected / cancelled 已经可以结束；unavailable 不授权，
 * 仍需继续等桌面结果或中止信号。
 *
 * @param {string} outcome 已归一化的审批结果。
 * @returns {boolean} true 表示终态，可以 resolve。
 */
function isTerminal(outcome) {
  return outcome === 'allowed-once' || outcome === 'rejected' || outcome === 'cancelled';
}

// ── 审批电话处理器 ──────────────────────────────────────────────
/**
 * 创建 `approval/request` 监听器。
 *
 * 注册顺序：调用方必须用 `{ prepend: true }` 把它放在最前面，这样它既能
 * 调用 `next()` 触达桌面/其它应答者，又能同时保留控制权，让电话兜底与
 * 桌面回答赛跑。
 *
 * @param {object} deps 依赖注入。
 * @param {() => object} deps.getConfig 每次请求重新读取并规范化配置；抛错时放弃电话并委托 next()。
 * @param {(request: object, signal: AbortSignal) => Promise<string>} deps.askApproval
 *   电话审批实现，接收内部中止信号并返回原始审批结果。
 * @param {(message: string) => void} [deps.log] 可选日志函数，不记录密码或完整转写。
 * @param {() => boolean} [deps.isBusy] 查询全局电话忙标志；忙时不外呼，让位桌面。
 * @returns {(request: object, next: Function) => Promise<'allowed-once'|'rejected'|'cancelled'|'unavailable'>}
 *   监听器函数。
 */
export function createApprovalPhoneHandler({
  getConfig,
  askApproval,
  log = () => {},
  isBusy = () => false,
  isEnabled = () => true,
}) {
  /**
   * 处理单次 approval/request：启动桌面应答，并在宽限期后按需启动电话审批。
   *
   * @param {object} request DSH 审批请求，可带 AbortSignal 与工具/原因信息。
   * @param {Function} next 继续 waterfall，调用桌面/其它应答者并返回其结果。
   * @returns {Promise<string>} 归一化后的审批结果；关闭开关或配置读取失败时
   *   直接返回 next() 的原始结果。
   */
  return async function handleApprovalRequest(request, next) {
    const externalSignal = request?.signal;
    let config;
    try {
      config = getConfig();
    } catch (error) {
      log(`读取配置失败，审批请求交给其它应答者：${errorText(error)}`);
      return next();
    }
    if (isEnabled() === false) {
      return next();
    }
    if (externalSignal?.aborted) {
      return 'cancelled';
    }

    // 所有竞速状态都封闭在这次 Promise 内：定时器、桌面结果、电话结果和
    // 外部中止都只能通过 finish() 决定最终值，避免多个来源重复 resolve。
    return await new Promise((resolve) => {
      const controller = new AbortController();
      // DSH 把 approval/request 投影给浏览器审批 UI 时，用 request.signal 的 abort
      // 通知桌面撤下待审批提示；前置监听器直接返回结果并不会结束这个远端待审批项。
      // 因此交给下游（next() / 远端转发）一个本桥可控的派生信号：它仍随原始请求
      // 中止而中止，也能在裁决后主动撤回桌面提示；原信号本身不中止。
      const withdraw = new AbortController();
      const forwardSignal = externalSignal
        ? AbortSignal.any([externalSignal, withdraw.signal])
        : withdraw.signal;
      if (request !== null && typeof request === 'object') {
        try {
          // ApprovalService 在分派 waterfall 前已捕获原始 signal，改写只影响后续
          // 监听器（如 API Remotes 的浏览器转发）；只读或冻结对象则保持原语义。
          request.signal = forwardSignal;
        } catch {
          // 无法替换时放弃主动撤回，不把对象不可写变成审批流程错误。
        }
      }
      let finished = false;
      let timer = null;
      let phoneAbandoned = false;
      let desktopSettled = false;
      let desktopOutcome = 'unavailable';

      /**
       * 唯一 resolve 入口：幂等收尾并清除定时器、abort 监听和内部电话控制器。
       *
       * @param {unknown} rawOutcome 桌面、电话或中止事件给出的原始结果。
       * @returns {void}
       */
      const finish = (rawOutcome) => {
        if (finished) {
          return;
        }
        finished = true;
        clearTimeout(timer);
        externalSignal?.removeEventListener?.('abort', onAbort);
        controller.abort();
        // 中止派生信号：网关向浏览器发送取消帧并移除待审批 UI。桌面已作答时
        // 对应待审批项早已结束，这里的中止是空操作。
        withdraw.abort(new Error('approval request settled by phone bridge'));
        resolve(normalizeOutcome(rawOutcome));
      };
      /**
       * 外层审批请求被中止时的监听器：统一映射为 cancelled（不授权）。
       * @returns {void}
       */
      const onAbort = () => finish('cancelled');
      // 使用 { once: true }，且 finish() 也会显式移除监听，防止重复触发和泄漏。
      externalSignal?.addEventListener?.('abort', onAbort, { once: true });

      /**
       * 接收桌面/其它应答者的结果：终态立即结束；unavailable 不算终态，
       * 宽限期内继续等定时器，或按已放弃电话的约定返回桌面结果。
       *
       * @param {unknown} rawOutcome next() 的原始结果。
       * @returns {void}
       */
      const onDesktopOutcome = (rawOutcome) => {
        desktopSettled = true;
        desktopOutcome = normalizeOutcome(rawOutcome);
        if (isTerminal(desktopOutcome)) {
          finish(desktopOutcome);
          return;
        }
        if (phoneAbandoned) {
          // 已决定不打电话（忙线/定时器前已有结果）时，以桌面结果收尾；
          // 此时桌面结果不可能是终态（终态已在上面 finish），必然是 unavailable。
          finish('unavailable');
        }
        // 宽限期内拿到 unavailable，说明桌面暂时没有可用应答者；
        // 继续等定时器到期后再尝试打电话。
      };

      // 用微任务立即调用 next()，同时把同步抛错或 Promise 拒绝统一转成
      // unavailable 交给 onDesktopOutcome，既不产生未处理拒绝也不中断电话路径。
      Promise.resolve()
        .then(() => next())
        .then(onDesktopOutcome, () => onDesktopOutcome('unavailable'));

      /**
       * 宽限期到期后的电话入口：重新检查是否已结束、已中止或忙线，再委托 askApproval()。
       * 电话结果与异常均按 fail-closed 归一化，并在可能时采用桌面结果。
       *
       * @returns {void}
       */
      const startPhone = () => {
        if (finished) {
          return;
        }
        if (externalSignal?.aborted) {
          finish('cancelled');
          return;
        }
        if (isBusy()) {
          // 同一时刻只允许一通外呼：忙线时不并发、不排队，标记放弃电话，
          // 把决定权交还给桌面（若桌面还没结束，就继续等它的结果）。
          phoneAbandoned = true;
          if (desktopSettled) {
            finish(desktopOutcome);
          }
          return;
        }

        // 电话回调同样放进微任务链，把同步抛错与 Promise 拒绝都收进失败分支；
        // finish() 的 finished 标志确保迟到的电话结果不能覆盖已返回的桌面结果。
        Promise.resolve()
          .then(() => askApproval(request, controller.signal))
          .then((rawOutcome) => {
            if (finished) {
              return;
            }
            const outcome = normalizeOutcome(rawOutcome);
            if (outcome === 'unavailable') {
              // 电话侧的 unavailable 不授权也不单独结束等待：桌面若已有结果
              // 就采用桌面结果（此时必然仍是 unavailable），否则继续等待桌面/中止事件。
              if (desktopSettled) {
                finish(desktopOutcome);
              }
              return;
            }
            finish(outcome);
          }, (error) => {
            // 电话异常不能视为同意，也不能把它当成终态；记录后按 fail-closed
            // 走与 unavailable 相同的收尾规则（桌面已结束则采用桌面结果）。
            log(`审批电话失败：${errorText(error)}`);
            if (finished) {
              return;
            }
            if (desktopSettled) {
              finish(desktopOutcome);
            }
          });
      };

      // 宽限期计时在调度 next() 后立即设置；到期后只尝试一次电话，不重复调度。
      timer = setTimeout(startPhone, config.approvalPhoneDelayMs);
    });
  };
}
