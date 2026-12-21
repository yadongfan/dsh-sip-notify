// DSH 权限审批请求的电话兜底桥。
//
// 覆盖普通审批以及实验性 Auto review 要求用户授权某次工具调用时产生的
// 审批请求。本模块只做「审批应答者」：挂到现有的 approval/request
// waterfall 上，绝不修改审查器的判定结果或权限策略。

import { errorText } from '../error-text.js';

// ── 审批结果归一化 ──────────────────────────────────────────────
// 只有调用方明确返回 allowed-once 才算放行一次；其余未知值一律按 unavailable。
function normalizeOutcome(value) {
  return ['allowed-once', 'rejected', 'cancelled', 'unavailable'].includes(value)
    ? value
    : 'unavailable';
}

// allowed-once / rejected / cancelled 已经可以结束等待；unavailable 还需继续等。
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
 */
export function createApprovalPhoneHandler({
  getConfig,
  askApproval,
  log = () => {},
  isBusy = () => false,
}) {
  return async function handleApprovalRequest(request, next) {
    let config;
    try {
      config = getConfig();
    } catch (error) {
      log(`读取配置失败，审批请求交给其它应答者：${errorText(error)}`);
      return next();
    }
    if (!config.approvalPhoneEnabled) {
      return next();
    }
    if (request?.signal?.aborted) {
      return 'cancelled';
    }

    return await new Promise((resolve) => {
      const controller = new AbortController();
      let finished = false;
      let timer = null;
      let phoneAbandoned = false;
      let desktopSettled = false;
      let desktopOutcome = 'unavailable';

      const finish = (rawOutcome) => {
        if (finished) {
          return;
        }
        finished = true;
        clearTimeout(timer);
        request?.signal?.removeEventListener?.('abort', onAbort);
        controller.abort();
        resolve(normalizeOutcome(rawOutcome));
      };
      const onAbort = () => finish('cancelled');
      request?.signal?.addEventListener?.('abort', onAbort, { once: true });

      const onDesktopOutcome = (rawOutcome) => {
        desktopSettled = true;
        desktopOutcome = normalizeOutcome(rawOutcome);
        if (isTerminal(desktopOutcome)) {
          finish(desktopOutcome);
          return;
        }
        if (phoneAbandoned) {
          finish('unavailable');
        }
        // 宽限期内拿到 unavailable，说明桌面暂时没有可用应答者；
        // 继续等定时器到期后再尝试打电话。
      };

      Promise.resolve()
        .then(() => next())
        .then(onDesktopOutcome, () => onDesktopOutcome('unavailable'));

      const startPhone = () => {
        if (finished) {
          return;
        }
        if (request?.signal?.aborted) {
          finish('cancelled');
          return;
        }
        if (isBusy()) {
          phoneAbandoned = true;
          if (desktopSettled) {
            finish(desktopOutcome);
          }
          return;
        }

        Promise.resolve()
          .then(() => askApproval(request, controller.signal))
          .then((rawOutcome) => {
            if (finished) {
              return;
            }
            const outcome = normalizeOutcome(rawOutcome);
            if (outcome === 'unavailable') {
              if (desktopSettled) {
                finish(desktopOutcome);
              }
              return;
            }
            finish(outcome);
          }, (error) => {
            log(`审批电话失败：${errorText(error)}`);
            if (finished) {
              return;
            }
            if (desktopSettled) {
              finish(desktopOutcome);
            }
          });
      };

      timer = setTimeout(startPhone, config.approvalPhoneDelayMs);
    });
  };
}
