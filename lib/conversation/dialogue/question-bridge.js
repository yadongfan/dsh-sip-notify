// DSH `ask_user_question` 的电话兜底桥。
//
// 职责：把普通 `ask_user_question`（通过 `user-questions/request` waterfall 发出的
// 带选项问题）在桌面宽限期内无人回答时，交给电话确认流程：单题走
// `DialogueService.askDecision()`，多题走 `DialogueService.askDecisions()` 在同一通
// 电话里逐题询问；只有每道题都明确选中某个原始选项才把答案写回 DSH 的问题请求。
//
// 边界：只接管每一题都是单选、2–6 个合法选项且没有 `intent` 的请求（一题或多题）；
// 任一题多选、自由文本、选项非法或带 plan-review/approval 意图时整份请求继续完全交给
// 桌面/其它应答者。电话桥先调用 `next()` 让原生提问卡显示，宽限期后再拨号；桌面先答则
// 取消电话，电话先答则中止交给下游的派生 signal 以撤回桌面提问卡。原始执行 signal
// 不会被中止。
//
// 关键不变量：关闭 `decisionEnabled`、配置无效、问题不可电话作答或外部已中止时
// 不拨号；`unclear`、静音、识别/模型/线路失败和忙线都不能伪造答案，也不会被映射为
// 某个选项。多题中任何一题未取得明确选项，整份请求都以错误结束，不返回部分答案；
// 电话失败时以错误结束该问题，避免无人值守时永久阻断；忙线则让位给桌面。
// `decisionRingOnly` 时电话只响铃提醒，返回 `rung` 后不撤回桌面提问卡，继续等待桌面作答。

import { errorText } from '../../core/errors/error-text.js';
import { normalizeDecisionOptions, normalizeQuestion } from './inputs.js';

/**
 * 把 DSH 的单个问题归一化为可电话作答的题目；不可作答时返回 null。
 *
 * 选项会先经过与 `sip_ask_decision` 相同的归一化校验；通过后再按位置生成稳定 id，
 * 以便把电话分类结果精确映射回 DSH 要求的原始选项 label。
 *
 * @param {object} question DSH `AskUserQuestionItem`。
 * @returns {{ question: string, options: object[], originalOptions: object[], questionId: string }|null}
 *   单题电话参数；不可电话作答时返回 null。
 */
function phoneQuestionForItem(question) {
  if (!question || typeof question !== 'object') {
    return null;
  }
  if (typeof question.id !== 'string' || !question.id) {
    return null;
  }
  if (question.multiSelect || question.intent !== undefined) {
    return null;
  }
  if (!Array.isArray(question.options) || question.options.length < 2 || question.options.length > 6) {
    return null;
  }
  try {
    const normalizedQuestion = normalizeQuestion(question.question);
    const originalOptions = question.options;
    const options = normalizeDecisionOptions(originalOptions.map((option, index) => ({
      id: `option_${index + 1}`,
      label: option && typeof option === 'object' ? option.label : undefined,
      description: option && typeof option === 'object' ? option.description : undefined,
    })));
    return {
      question: normalizedQuestion,
      options,
      originalOptions,
      questionId: question.id,
    };
  } catch {
    // 选项缺失/超长/重复等不适合口播的请求退回桌面原生提问卡，不能因为兜底桥而报错。
    return null;
  }
}

/**
 * 从 DSH 问题请求中提取可电话作答的题目列表；任一题不可作答时整份请求返回 null。
 *
 * 多题请求只有在每一题都是单选、2–6 个合法选项且没有 `intent` 时才接管，避免只把
 * 一部分题交给电话而留下不完整的答案。
 *
 * @param {object} request DSH `user-questions/request` 请求。
 * @returns {Array<{ question: string, options: object[], originalOptions: object[], questionId: string }>|null}
 *   电话参数列表；不可电话作答时返回 null。
 */
function phoneQuestionsFor(request) {
  if (!request || !Array.isArray(request.questions) || request.questions.length === 0) {
    return null;
  }
  const items = [];
  const seenIds = new Set();
  for (const question of request.questions) {
    const item = phoneQuestionForItem(question);
    if (!item || seenIds.has(item.questionId)) {
      return null;
    }
    seenIds.add(item.questionId);
    items.push(item);
  }
  return items;
}

/**
 * 把电话确认结果映射为 DSH `AskUserQuestionAnswer`。
 *
 * 只有 `status === 'confirmed'` 且 id/label 都能对应到原问题选项时才返回答案；
 * 其余一律返回 null，由调用方按失败处理，绝不猜测选项。
 *
 * @param {{ options: object[], originalOptions: object[], questionId: string }} phoneQuestion 电话参数。
 * @param {object} result `DialogueService.askDecision()` 的返回值。
 * @returns {{ answers: Array<{ id: string, selected: string[] }> }|null} DSH 答案或 null。
 */
function answerFromDecision(phoneQuestion, result) {
  if (result?.status !== 'confirmed' || !result.decision?.id) {
    return null;
  }
  const index = phoneQuestion.options.findIndex((option) => option.id === result.decision.id);
  if (index < 0) {
    return null;
  }
  if (result.decision.label !== phoneQuestion.options[index].label) {
    return null;
  }
  const original = phoneQuestion.originalOptions[index];
  const label = original && typeof original === 'object' ? original.label : undefined;
  if (typeof label !== 'string' || !label) {
    return null;
  }
  return {
    answers: [{ id: phoneQuestion.questionId, selected: [label] }],
  };
}

/**
 * 把多题电话确认结果映射为 DSH `AskUserQuestionAnswer`。
 *
 * 只有整通电话 `status === 'confirmed'`、`decisions` 数量与题目数一致，且每道题的
 * id/label 都能对应回原题选项时才返回完整答案；任何一题缺失或无法对应都返回 null，
 * 绝不返回部分答案或猜测选项。
 *
 * @param {Array<{ options: object[], originalOptions: object[], questionId: string }>} phoneQuestions 电话题目列表。
 * @param {object} result `DialogueService.askDecisions()` 的返回值。
 * @returns {{ answers: Array<{ id: string, selected: string[] }> }|null} DSH 完整答案或 null。
 */
function answersFromDecisions(phoneQuestions, result) {
  if (result?.ok === false || result?.status !== 'confirmed') {
    return null;
  }
  if (!Array.isArray(result.decisions) || result.decisions.length !== phoneQuestions.length) {
    return null;
  }
  const answers = [];
  for (let index = 0; index < phoneQuestions.length; index += 1) {
    const answer = answerFromDecision(phoneQuestions[index], {
      status: 'confirmed',
      decision: result.decisions[index],
    });
    if (!answer) {
      return null;
    }
    answers.push(answer.answers[0]);
  }
  return { answers };
}

/**
 * 创建 `user-questions/request` 监听器。
 *
 * 注册时必须使用 `{ prepend: true }` 放在 waterfall 最前面：先启动 `next()` 触达桌面，
 * 同时保留宽限期后的电话兜底控制权。
 *
 * @param {object} deps 依赖注入。
 * @param {() => object} deps.getConfig 每次请求重新读取并规范化配置；抛错时放弃电话并委托 next()。
 * @param {(input: object) => Promise<object>} deps.askDecision 单题电话确认实现，接收 `{question, options, agent, signal}`。
 * @param {(input: object) => Promise<object>} [deps.askDecisions] 多题电话确认实现，接收 `{questions, agent, signal}`；多题请求缺少它时不拨号。
 * @param {(message: string) => void} [deps.log] 可选日志函数，不记录问题正文或转写。
 * @param {() => boolean} [deps.isBusy] 查询全局电话忙标志；忙时不外呼，让位桌面。
 * @returns {(request: object, next: Function) => Promise<object>} 监听器函数。
 */
export function createQuestionPhoneHandler({
  getConfig,
  askDecision,
  askDecisions,
  log = () => {},
  isBusy = () => false,
  isEnabled = () => true,
}) {
  return async function handleUserQuestion(request, next) {
    const externalSignal = request?.signal;
    let config;
    try {
      config = getConfig();
    } catch (error) {
      log(`读取配置失败，提问交给其它应答者：${errorText(error)}`);
      return next();
    }
    if (!config.decisionEnabled || isEnabled() === false) {
      return next();
    }
    const phoneQuestions = phoneQuestionsFor(request);
    if (!phoneQuestions) {
      return next();
    }
    if (externalSignal?.aborted) {
      throw new Error('ask_user_question was aborted before the user answered');
    }

    return await new Promise((resolve, reject) => {
      const controller = new AbortController();
      // 与审批桥相同：交给下游的派生信号跟随原始取消，也能在电话裁决后主动中止，
      // 从而撤回桌面上的原生提问卡；原始执行 signal 保持存活。
      const withdraw = new AbortController();
      const forwardSignal = externalSignal
        ? AbortSignal.any([externalSignal, withdraw.signal])
        : withdraw.signal;
      let signalReplaced = false;
      if (request !== null && typeof request === 'object') {
        try {
          request.signal = forwardSignal;
          signalReplaced = true;
        } catch {
          // 只读或冻结的请求无法替换时放弃主动撤回，不影响电话兜底。
        }
      }

      let finished = false;
      let timer = null;
      let phoneAbandoned = false;
      let desktopSettled = false;
      let desktopError = null;

      /**
       * 唯一收尾入口：幂等清理定时器/监听/电话控制器并结算本次 Promise。
       *
       * @param {'resolve'|'reject'} kind 结算方式。
       * @param {unknown} value 答案或错误。
       * @returns {void}
       */
      const finish = (kind, value) => {
        if (finished) {
          return;
        }
        finished = true;
        clearTimeout(timer);
        externalSignal?.removeEventListener?.('abort', onAbort);
        controller.abort();
        withdraw.abort(new Error('user question settled by phone bridge'));
        // 下游已捕获派生 signal 用于撤回提问卡；这里把请求对象恢复为原始 signal，
        // 让 DSH 在失败分支能按“原始 signal 未中止”映射为 PROVIDER_ERROR，
        // 而不是把桥主动撤回误判成用户中止（ASK_ABORTED）。
        if (signalReplaced) {
          try {
            request.signal = externalSignal;
          } catch {
            // 同替换时的只读保护。
          }
        }
        if (kind === 'resolve') {
          resolve(value);
        } else {
          reject(value instanceof Error ? value : new Error('电话确认失败，无法回答该问题。'));
        }
      };

      /**
       * 外层问题被中止时的监听器：统一以错误收尾，让 DSH 映射为 ASK_ABORTED。
       *
       * @returns {void}
       */
      const onAbort = () => {
        finish('reject', externalSignal?.reason instanceof Error
          ? externalSignal.reason
          : new Error('ask_user_question was aborted before the user answered'));
      };
      externalSignal?.addEventListener?.('abort', onAbort, { once: true });

      /**
       * 接收桌面/其它应答者结果：桌面成功立即胜出；桌面报错时仍按宽限期尝试电话。
       *
       * @param {{ ok: true, value: object }|{ ok: false, error: unknown }} outcome 桌面结果。
       * @returns {void}
       */
      const onDesktopOutcome = (outcome) => {
        desktopSettled = true;
        if (finished) {
          return;
        }
        if (outcome.ok) {
          finish('resolve', outcome.value);
          return;
        }
        desktopError = outcome.error;
        // 桌面没有可用应答者（或桌面转发失败）时，电话仍可能给出答案；
        // 但若电话此前已因忙线放弃，就不能让问题无限等待，直接以桌面错误结束。
        if (phoneAbandoned) {
          finish('reject', desktopError);
        }
      };

      // 立即调用 next()，让原生桌面提问卡与宽限期并行；同步抛错也统一收进失败分支。
      Promise.resolve()
        .then(() => next())
        .then(
          (value) => onDesktopOutcome({ ok: true, value }),
          (error) => onDesktopOutcome({ ok: false, error }),
        );

      /**
       * 宽限期到期后的电话入口：重新检查是否已结束、已中止或忙线，再委托电话确认。
       *
       * 单题保持调用 `askDecision()`；多题调用 `askDecisions()`，由它在同一通电话里
       * 逐题询问。两条路径最终都只在取得完整明确答案后才 resolve。
       *
       * @returns {void}
       */
      const startPhone = () => {
        if (finished) {
          return;
        }
        if (externalSignal?.aborted) {
          onAbort();
          return;
        }
        if (isBusy()) {
          // 同一时刻只允许一通外呼：忙线时不并发、不排队，把决定权交还桌面。
          phoneAbandoned = true;
          if (desktopSettled) {
            finish('reject', desktopError);
          }
          return;
        }
        const multiple = phoneQuestions.length > 1;
        const runPhone = () => {
          if (!multiple) {
            return askDecision({
              question: phoneQuestions[0].question,
              options: phoneQuestions[0].options,
              agent: request?.agent,
              signal: controller.signal,
            });
          }
          if (typeof askDecisions !== 'function') {
            throw new Error('电话确认未提供多题询问实现。');
          }
          return askDecisions({
            questions: phoneQuestions.map(({ question, options }) => ({ question, options })),
            agent: request?.agent,
            signal: controller.signal,
          });
        };
        Promise.resolve()
          .then(runPhone)
          .then((result) => {
            if (finished) {
              return;
            }
            if (result?.status === 'confirmed') {
              const answer = multiple
                ? answersFromDecisions(phoneQuestions, result)
                : answerFromDecision(phoneQuestions[0], result);
              if (answer) {
                finish('resolve', answer);
                return;
              }
              finish('reject', new Error('电话确认返回了无法对应到原问题的选项。'));
              return;
            }
            if (result?.status === 'rung') {
              // 仅响铃只提醒回桌面处理，不产生答案，也不能撤回仍在等待的桌面提问卡；
              // 桌面若已报错（没有可用应答者）则按桌面错误收尾，否则继续等桌面作答/取消。
              phoneAbandoned = true;
              if (desktopSettled) {
                finish('reject', desktopError);
              }
              return;
            }
            if (result?.status === 'unclear') {
              finish('reject', new Error(multiple
                ? '电话确认未得到全部问题的明确选项，无法回答该问题。'
                : '电话确认未得到明确选项，无法回答该问题。'));
              return;
            }
            const detail = typeof result?.error === 'string' && result.error ? `：${result.error}` : '';
            finish('reject', new Error(`电话确认失败${detail}`));
          }, (error) => {
            if (finished) {
              return;
            }
            log(`提问电话兜底失败：${errorText(error)}`);
            finish('reject', error);
          });
      };

      timer = setTimeout(startPhone, config.decisionPhoneDelayMs ?? 0);
    });
  };
}
