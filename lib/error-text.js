// 统一错误文案格式化：把 Error 或任意抛出值转成给模型/用户看的字符串。
//
// 职责与边界：各模块只负责抛出语义清晰的错误，展示层（配置提示、工具错误、
// 审批日志等）统一通过 errorText() 取文本，避免各处对 undefined/null 或
// 非 Error 抛出值出现不同的字符串化结果。本模块无状态、无 I/O，也不解析、
// 改写或脱敏底层错误语义；输出优先取非空的 error.message，否则回退
// String(error)，调用方按场景自行补前缀。
/**
 * 将任意抛出值转换为用于展示的字符串。
 *
 * @param {unknown} error 捕获到的 Error、字符串或任意抛出值。
 * @returns {string} 优先返回 `error.message`；其不存在或为空时返回 `String(error)`。
 */
export function errorText(error) {
  return String(error?.message || error);
}
