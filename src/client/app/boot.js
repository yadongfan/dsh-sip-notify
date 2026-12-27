// DSH Web 客户端插件：在 Plugins 页面、原生设置弹层和软电话面板内渲染同一套
// 分类 SIP 设置表单，并在左侧提供 SIP 通话入口。
//
// 功能：读写 Host 侧 `sip-notify` 的根级配置，覆盖 SIP 服务器/账号/传输、
// TLS/SRTP、通知对象白名单，以及语音识别回复、电话确认、任务完成通知、
// 审批电话兜底的开关、默认值、范围与口播模板。SIP 密码只在本机设置页
// 保存，不经过 Agent 对话。左侧 `sidebar.panellist` 的“SIP 通话”入口打开
// `main` 的软电话面板，面板通过 Host 的只读路由读取通话与短信状态；右上角
// 齿轮直接切到面板内嵌的 SIP 设置视图（不依赖插件页导航），原生设置弹层的
// “SIP 设置”分区与插件行配置页也共用同一个表单宿主。根作用域
// `shell.overlay` 除了全局来电接听与未接提示，还会在收到新入站短信时弹出通知；
// 点击通知会切到“SIP 通话”面板并选中对应会话（`smsPanelBridge` + `ctx.layout`）。
// 软电话面板用 `smsReadStore` 在联系人快捷按钮/短信标签/会话列表显示未读角标，
// 未读入站气泡带“未读”高亮；会话可见停留后标已读，存档在 localStorage。
// 左侧 `sidebar.panellist` 的入口图标与 `sidebar.panellist.trailing` 状态角标
// 由全局轮询同步的状态驱动（不依赖软电话面板是否已打开）：图标按实时通话 /
// AI 模式切换形状，展开侧栏时标题文字后紧跟弱化的当前模式（小圆点 + 小字），
// 有未接来电或未读入站短信/待处理 AI 会话时这枚状态点变红，不再叠加第二枚红点。
//
// DSH 加载方式：客户端插件以单文件 UMD 工厂形式由 DSH 客户端模块加载器
// 通过 `window.__ModuleLoader__.load` 加载；`factory(require)` 只向 DSH 取
// `react`，不导入 Host 模块，也不能拆成 ESM 或额外源码文件。导出对象用
// `inject: ['slots', 'locale']` 声明依赖，由 `apply(ctx)` 借 `ctx.effect`
// 把表单挂到 `plugins.row.config` / `settings.section` 插槽并注册双语文案
// （locale 命名空间 NS），样式通过组件内联 `<style>` 注入；可选的 `configForms`
// 服务只能经 `ctx.inject(['configForms'])`（或 `ctx.get`）取得，再通过可订阅的
// `configFormsBridge` 交给面板内嵌设置视图。未声明 inject 时直接读 `ctx.configForms`
// 会被 Cordis 拒绝（`cannot get property "configForms" without inject`）。
//
// 数据流：Host（插件行配置页）把表单对象经 props.form 传入；`SipNotifyConfigHost`
// 则从共享 `configForms.get('sip-notify')` 读取快照并订阅变化。`form.state` 是当前配置快照
// （status 为 loading/ready/unavailable，另有 value、revision、writable）；
// 组件只在快照 ready 且有 value 时用 `makeDraft` 生成可编辑草稿，用户输入
// 只改本地 draft，不直接改 form。保存时先用 `validateDraft` 做本地校验，
// 再由 `buildOperations` 生成整份配置的 `{ op: 'set', path: [key], value }`
// 操作列表，连同当前 `snapshot.revision` 交给 `form.mutate(operations,
// revision)` 提交；Host 侧 `normalizeConfig()` 做最终校验，并在 revision
// 过期时拒绝提交，防止覆盖别处（或其他页面）刚保存的修改。
//
// 分区：多语言词典（zh/en）→ 对话功能默认值与校验元数据 → 表单草稿与
// 校验/保存操作生成 → 基础表单控件 → SipNotifyConfigForm 主组件（按 CONFIG_TABS
// 分七个页签）→ SipNotifyConfigHost 共享宿主 → 样式
// STYLE → 客户端入口 apply。`zh` 与 `en` 的键必须一一对应；
// `DIALOGUE_DEFAULTS`、`STRING_FIELDS`、`NUMERIC_LIMITS` 是 Host 配置默认值
// 与数值范围的副本，改动时须同步 Host（客户端校验只是早期提示，不是权威
// 规则；`test/client.test.js` 负责防止两侧漂移）。
//
// 关键不变量：草稿是控件的唯一数据源；用户有未保存改动（dirty）时，外部
// 快照的自动同步绝不覆盖草稿；`writable !== true` 一律视为只读；保存必须
// 带 revision，被接受后才清除 dirty；所有草稿修改都经 update /
// updateRecipient / addRecipient / removeRecipient，并同步 dirty 与提示。

window.__ModuleLoader__.load({
  id: '@local/dsh-sip-notify',
  /**
   * UMD 工厂：向 DSH 客户端模块加载器提供 React 依赖并构造插件定义。
   * @param {Function} require 加载器注入的 require，只用于获取 `react`。
   * @returns {{ inject: string[], apply: (ctx: object) => void }} 客户端插件模块。
   */
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef } = React;
