// 统一错误文案格式化：把 Error 或任意抛出值转成给模型/用户看的字符串。
// 各模块只负责抛出语义清晰的错误，展示层统一通过这里取文本。
export function errorText(error) {
  return String(error?.message || error);
}
