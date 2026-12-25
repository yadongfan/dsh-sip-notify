# 客户端源码分层

`client.js` 是交付物，由 `scripts/build-client.mjs` 按 `manifest.json` 声明的顺序，把本目录各功能目录里的源码片段拼接而成。不要直接修改 `client.js`；改完源码后运行 `npm run build:client`。

这些片段共享同一个 UMD 工厂作用域（`React`、`h`、词典、表单组件、面板组件等都在该作用域内），不是独立 ESM 模块。这是为了保持 DSH 客户端只加载单文件源码的约束。文件名不带数字或排序前缀；新增、删除或重命名片段时，同步 `manifest.json` 里的顺序（数组顺序就是拼接顺序），`npm run check` 会拒绝未登记或带数字前缀的片段。

## 目录

| 目录/文件 | 职责 |
| --- | --- |
| `app/boot.js` | UMD 工厂开头与 React 依赖获取 |
| `app/register.js` | 插件导出与 `apply(ctx)` 注册 |
| `i18n/locale.js` | `zh`/`en` 词典、locale 命名空间与页签常量 |
| `config/defaults.js` | 对话功能默认值、模板字段与数值范围副本 |
| `config/draft.js` | 配置草稿生成、校验与保存 operations |
| `config/controls.js` | 基础表单控件 |
| `config/form.js` | 配置表单主组件（七个页签） |
| `config/host.js` | 共享配置宿主，订阅 `configForms` 快照 |
| `ui/styles.js` | 配置页与面板内联样式 |
| `phone/format.js` | 呼叫记录文案与时间/时长格式化 |
| `phone/sms-store.js` | 短信面板桥、浏览器已读状态存储，以及轻量轮询/分页时的短信与联系人提示合并 |
| `phone/sidebar.js` | 侧栏角标状态、入口图标与徽章组件 |
| `phone/audio.js` | 响铃、实时音频桥、拨号音与 Web Audio 工具 |
| `phone/contacts.js` | 联系人索引、匹配与展示辅助 |
| `phone/contact-manager.js` | 联系人管理组件（本地过滤回退 + Host 分页搜索/加载更多） |
| `phone/panel.js` | 软电话主面板（拨号/通话/AI 会话/短信/设置/记录；首屏分页、轻量 shell 轮询与各列表加载更多） |
| `overlay/styles.js` | 全局来电层样式 |
| `overlay/incoming.js` | 全局来电弹窗、响铃与底部通话条 |
