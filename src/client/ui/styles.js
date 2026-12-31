    // 内联样式：全部使用 DSH 主题 CSS 变量，自动适配明暗主题。
    const STYLE = `
      .sip-notify-config {
        --sip-cfg-line: var(--dsw-alias-border-l1);
        --sip-cfg-line-strong: var(--dsw-alias-border-l2);
        --sip-cfg-brand: var(--dsw-alias-brand-primary);
        --sip-cfg-soft: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent);
        display: flex;
        flex-direction: column;
        gap: 14px;
        box-sizing: border-box;
        width: 100%;
        max-width: none;
        min-width: 0;
        color: var(--dsw-alias-label-primary);
        font-size: 13px;
        line-height: 1.5;
      }
      /* 设置表单自身是滚动容器：宿主页面若限制高度并隐藏溢出，内容仍可滚动到达；
         软电话主面板不带 sip-settings-form，不受这条规则影响。 */
      .sip-notify-config.sip-settings-form {
        flex: 1 1 auto;
        min-height: 0;
        max-height: 100%;
        overflow-x: hidden;
        overflow-y: auto;
        overscroll-behavior: contain;
        scrollbar-gutter: stable;
        scrollbar-width: thin;
        scrollbar-color: color-mix(in srgb, var(--dsw-alias-label-secondary) 48%, transparent) transparent;
        padding-right: 4px;
        /* 设置页经常嵌在窄面板里，按容器宽度而不是浏览器窗口宽度做响应式排版。 */
        container-type: inline-size;
        container-name: sip-settings;
      }
      .sip-notify-config.sip-settings-form::-webkit-scrollbar {
        width: 10px;
      }
      .sip-notify-config.sip-settings-form::-webkit-scrollbar-track {
        background: transparent;
      }
      .sip-notify-config.sip-settings-form::-webkit-scrollbar-thumb {
        border: 3px solid transparent;
        border-radius: 999px;
        background-color: color-mix(in srgb, var(--dsw-alias-label-secondary) 48%, transparent);
        background-clip: padding-box;
      }
      .sip-notify-config.sip-settings-form::-webkit-scrollbar-thumb:hover {
        background-color: color-mix(in srgb, var(--dsw-alias-label-secondary) 68%, transparent);
      }
      .sip-notify-config .sip-settings-banner {
        margin: 0;
        padding: 9px 12px;
        border: 1px solid var(--dsw-alias-border-l2);
        border-radius: 10px;
        background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent);
        color: var(--dsw-alias-label-secondary);
        font-size: 12px;
      }
      .sip-notify-config .sip-settings-shell {
        display: grid;
        grid-template-columns: 188px minmax(0, 1fr);
        gap: 18px;
        align-items: start;
        width: 100%;
        max-width: 1180px;
        margin: 0 auto;
      }
      .sip-notify-config .sip-settings-nav {
        position: sticky;
        top: 8px;
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 6px;
        border: 1px solid var(--sip-cfg-line);
        border-radius: 14px;
        background: var(--dsw-alias-bg-layer-1);
      }
      .sip-notify-config .sip-settings-nav-item {
        display: flex;
        align-items: center;
        gap: 9px;
        width: 100%;
        padding: 9px 10px;
        border: 0;
        border-radius: 9px;
        background: transparent;
        color: var(--dsw-alias-label-secondary);
        font: inherit;
        font-size: 13px;
        font-weight: 500;
        text-align: left;
        white-space: nowrap;
        cursor: pointer;
        transition: background 0.15s ease, color 0.15s ease;
      }
      .sip-notify-config .sip-settings-nav-item:hover {
        background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent);
        color: var(--dsw-alias-label-primary);
      }
      .sip-notify-config .sip-settings-nav-item.active {
        background: var(--sip-cfg-soft);
        color: var(--sip-cfg-brand);
        font-weight: 600;
      }
      .sip-notify-config .sip-settings-nav-item:focus-visible {
        outline: 2px solid var(--sip-cfg-brand);
        outline-offset: -2px;
      }
      .sip-notify-config .sip-settings-nav-icon {
        flex: 0 0 auto;
        display: inline-block;
      }
      .sip-notify-config .sip-settings-main {
        display: flex;
        flex-direction: column;
        gap: 16px;
        min-width: 0;
      }
      .sip-notify-config .sip-settings-intro {
        margin: 0;
        color: var(--dsw-alias-label-secondary);
        font-size: 12px;
        line-height: 1.6;
      }
      .sip-notify-config .sip-settings-pane {
        display: flex;
        flex-direction: column;
        gap: 16px;
        min-width: 0;
      }
      .sip-notify-config .sip-card {
        min-width: 0;
        border: 1px solid var(--sip-cfg-line);
        border-radius: 14px;
        padding: 18px 20px;
        background: var(--dsw-alias-bg-layer-1);
      }
      .sip-notify-config h4 {
        margin: 0 0 14px;
        font-size: 14px;
        font-weight: 650;
        letter-spacing: -0.005em;
        color: var(--dsw-alias-label-primary);
      }
      .sip-notify-config .sip-subsection {
        margin-top: 16px;
        padding-top: 16px;
        border-top: 1px solid var(--sip-cfg-line);
      }
      .sip-notify-config .sip-subhead {
        margin: 0 0 12px;
        font-size: 12px;
        font-weight: 650;
        color: var(--dsw-alias-label-secondary);
      }
      .sip-notify-config .sip-section-desc {
        margin: 0 0 14px;
        color: var(--dsw-alias-label-secondary);
        font-size: 12px;
        line-height: 1.6;
        overflow-wrap: anywhere;
      }
      .sip-notify-config .sip-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
        gap: 14px 16px;
        align-items: start;
        min-width: 0;
      }
      .sip-notify-config .sip-grid-single {
        grid-template-columns: minmax(0, 1fr);
      }
      /* 复选框本身是一整张卡片，放进栅格时独占一行，避免和输入框错位。 */
      .sip-notify-config .sip-grid > .sip-check {
        grid-column: 1 / -1;
      }
      .sip-notify-config .sip-field-span {
        grid-column: 1 / -1;
        min-width: 0;
      }
      .sip-notify-config .sip-stack {
        display: flex;
        flex-direction: column;
        gap: 14px;
        min-width: 0;
      }
      .sip-notify-config .sip-field {
        display: flex;
        flex-direction: column;
        gap: 6px;
        min-width: 0;
      }
      .sip-notify-config label {
        color: var(--dsw-alias-label-primary);
        font-weight: 550;
        font-size: 12px;
        line-height: 1.45;
      }
      .sip-notify-config input[type="text"],
      .sip-notify-config input[type="password"],
      .sip-notify-config select,
      .sip-notify-config textarea {
        box-sizing: border-box;
        width: 100%;
        min-width: 0;
        min-height: 36px;
        border: 1px solid var(--dsw-alias-border-l2);
        border-radius: 8px;
        padding: 8px 10px;
        background: var(--dsw-alias-bg-base);
        color: var(--dsw-alias-label-primary);
        font: inherit;
        font-size: 13px;
        line-height: 1.4;
        outline: none;
        resize: vertical;
        transition: border-color 0.15s ease, box-shadow 0.15s ease;
      }
      .sip-notify-config textarea {
        min-height: 72px;
        line-height: 1.55;
      }
      .sip-notify-config input:hover:not(:disabled),
      .sip-notify-config select:hover:not(:disabled),
      .sip-notify-config textarea:hover:not(:disabled) {
        border-color: color-mix(in srgb, var(--sip-cfg-brand) 45%, var(--dsw-alias-border-l2));
      }
      .sip-notify-config input:focus,
      .sip-notify-config select:focus,
      .sip-notify-config textarea:focus {
        border-color: var(--sip-cfg-brand);
        box-shadow: 0 0 0 3px var(--sip-cfg-soft);
      }
      .sip-notify-config input:disabled,
      .sip-notify-config select:disabled,
      .sip-notify-config textarea:disabled {
        opacity: 0.55;
        cursor: not-allowed;
      }
      .sip-notify-config .sip-input-with-action {
        display: flex;
        align-items: stretch;
        gap: 6px;
      }
      .sip-notify-config .sip-input-with-action input {
        flex: 1 1 auto;
      }
      .sip-notify-config .sip-input-action {
        flex: 0 0 auto;
        padding-left: 9px;
        padding-right: 9px;
      }
      .sip-notify-config .sip-hint {
        margin: 0;
        color: var(--dsw-alias-label-secondary);
        font-size: 11.5px;
        line-height: 1.55;
        overflow-wrap: anywhere;
      }
      .sip-notify-config .sip-check {
        display: flex;
        align-items: flex-start;
        gap: 10px;
        min-width: 0;
        padding: 11px 12px;
        border: 1px solid var(--sip-cfg-line);
        border-radius: 10px;
        background: color-mix(in srgb, var(--dsw-alias-label-primary) 2.5%, transparent);
        cursor: pointer;
        transition: border-color 0.15s ease, background 0.15s ease;
      }
      .sip-notify-config .sip-check:hover {
        border-color: var(--sip-cfg-line-strong);
      }
      .sip-notify-config .sip-check:has(input:focus-visible) {
        outline: 2px solid var(--sip-cfg-brand);
        outline-offset: 2px;
      }
      .sip-notify-config .sip-check:has(input:checked) {
        border-color: color-mix(in srgb, var(--sip-cfg-brand) 45%, var(--sip-cfg-line));
        background: color-mix(in srgb, var(--sip-cfg-brand) 6%, transparent);
      }
      .sip-notify-config .sip-check > span {
        min-width: 0;
      }
      .sip-notify-config .sip-check input {
        flex: 0 0 auto;
        width: 15px;
        height: 15px;
        margin: 2px 0 0;
        accent-color: var(--sip-cfg-brand);
      }
      .sip-notify-config .sip-check-label {
        display: block;
        font-weight: 600;
        font-size: 12.5px;
        line-height: 1.45;
        color: var(--dsw-alias-label-primary);
      }
      .sip-notify-config .sip-check .sip-hint {
        display: block;
        margin-top: 3px;
      }
      .sip-notify-config .sip-subtabs {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 4px;
        width: 100%;
        max-width: 360px;
        padding: 4px;
        border: 1px solid var(--sip-cfg-line);
        border-radius: 12px;
        background: color-mix(in srgb, var(--dsw-alias-label-primary) 2.5%, transparent);
      }
      .sip-notify-config .sip-subtab {
        appearance: none;
        border: 1px solid transparent;
        border-radius: 8px;
        min-height: 34px;
        padding: 6px 12px;
        background: transparent;
        color: var(--dsw-alias-label-secondary);
        font: inherit;
        font-size: 12.5px;
        font-weight: 600;
        white-space: nowrap;
        cursor: pointer;
        transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
      }
      .sip-notify-config .sip-subtab:hover {
        color: var(--dsw-alias-label-primary);
      }
      .sip-notify-config .sip-subtab.active {
        background: var(--dsw-alias-bg-base);
        border-color: var(--sip-cfg-line);
        color: var(--dsw-alias-label-primary);
        box-shadow: 0 1px 2px color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);
      }
      .sip-notify-config .sip-subtab:focus-visible {
        outline: 2px solid var(--sip-cfg-brand);
        outline-offset: 2px;
      }
      .sip-notify-config .sip-advanced-hint {
        margin: 0;
        padding: 10px 14px;
        border-left: 3px solid color-mix(in srgb, var(--sip-cfg-brand) 60%, transparent);
        border-radius: 8px;
        background: color-mix(in srgb, var(--sip-cfg-brand) 5%, transparent);
      }
      .sip-notify-config .sip-feature-list {
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      .sip-notify-config .sip-feature {
        display: flex;
        flex-direction: column;
        min-width: 0;
        border: 1px solid var(--sip-cfg-line);
        border-radius: 12px;
        background: color-mix(in srgb, var(--dsw-alias-label-primary) 2.5%, transparent);
        overflow: hidden;
        transition: border-color 0.15s ease, background 0.15s ease;
      }
      .sip-notify-config .sip-feature:has(> .sip-check input:checked) {
        border-color: color-mix(in srgb, var(--sip-cfg-brand) 38%, var(--sip-cfg-line));
        background: color-mix(in srgb, var(--sip-cfg-brand) 4%, transparent);
      }
      .sip-notify-config .sip-feature:has(> .sip-check input:disabled) {
        opacity: 0.72;
      }
      .sip-notify-config .sip-feature > .sip-check {
        padding: 12px 14px;
        border: 0;
        border-radius: 0;
        background: transparent;
      }
      .sip-notify-config .sip-feature > .sip-check:hover,
      .sip-notify-config .sip-feature > .sip-check:has(input:checked) {
        border-color: transparent;
        background: transparent;
      }
      .sip-notify-config .sip-feature > .sip-check:has(input:focus-visible) {
        outline-offset: -3px;
      }
      /* 子选项与复选框文字左对齐：14px 内边距 + 15px 复选框 + 10px 间距。 */
      .sip-notify-config .sip-feature-options {
        display: flex;
        flex-direction: column;
        gap: 12px;
        padding: 0 14px 14px calc(14px + 15px + 10px);
        min-width: 0;
      }
      .sip-notify-config .sip-feature:has(> .sip-check input:not(:checked)) .sip-feature-options {
        opacity: 0.68;
      }
      .sip-notify-config .sip-feature-fields {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr));
        gap: 12px 16px;
        min-width: 0;
      }
      .sip-notify-config .sip-feature-options > .sip-field,
      .sip-notify-config .sip-feature-fields > .sip-field {
        max-width: 420px;
      }
      .sip-notify-config .sip-recipient-list {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .sip-notify-config .sip-recipient-row {
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
        gap: 10px;
        align-items: end;
        padding: 10px 12px;
        border: 1px solid var(--sip-cfg-line);
        border-radius: 10px;
        background: color-mix(in srgb, var(--dsw-alias-label-primary) 2%, transparent);
      }
      .sip-notify-config .sip-btn {
        appearance: none;
        cursor: pointer;
        border: 1px solid var(--dsw-alias-border-l2);
        border-radius: 8px;
        padding: 7px 12px;
        background: transparent;
        color: var(--dsw-alias-label-primary);
        font: inherit;
        font-size: 12px;
        white-space: nowrap;
        transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
      }
      .sip-notify-config .sip-btn:hover:not(:disabled) {
        border-color: var(--sip-cfg-brand);
        background: var(--sip-cfg-soft);
        color: var(--sip-cfg-brand);
      }
      .sip-notify-config .sip-btn:focus-visible {
        outline: 2px solid var(--sip-cfg-brand);
        outline-offset: 2px;
      }
      .sip-notify-config .sip-btn:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
      .sip-notify-config .sip-primary {
        border-color: var(--sip-cfg-brand);
        background: var(--sip-cfg-soft);
        color: var(--sip-cfg-brand);
        font-weight: 600;
        padding: 8px 18px;
      }
      .sip-notify-config .sip-primary:hover:not(:disabled) {
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, transparent);
      }
      .sip-notify-config .sip-quiet {
        border-color: transparent;
        color: var(--dsw-alias-label-secondary);
      }
      .sip-notify-config .sip-add-btn {
        border-style: dashed;
        color: var(--dsw-alias-label-secondary);
      }
      .sip-notify-config .sip-remove {
        align-self: end;
        color: var(--dsw-alias-state-error-primary);
      }
      .sip-notify-config .sip-remove:hover:not(:disabled) {
        border-color: var(--dsw-alias-state-error-primary);
        background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
        color: var(--dsw-alias-state-error-primary);
      }
      .sip-notify-config .sip-actions {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
        margin-top: 10px;
      }
      .sip-notify-config .sip-settings-footer {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 10px 14px;
        padding: 11px 14px;
        border: 1px solid var(--sip-cfg-line);
        border-radius: 14px;
        background: var(--dsw-alias-bg-layer-1);
      }
      .sip-notify-config .sip-settings-status {
        display: flex;
        flex: 1 1 180px;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }
      .sip-notify-config .sip-settings-status .sip-message,
      .sip-notify-config .sip-settings-status .sip-settings-state {
        margin: 0;
      }
      .sip-notify-config .sip-settings-state {
        display: inline-flex;
        align-items: center;
        gap: 7px;
      }
      .sip-notify-config .sip-settings-state-dot {
        flex: 0 0 auto;
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: var(--dsw-alias-label-secondary);
        opacity: 0.55;
      }
      .sip-notify-config .sip-settings-state-dot.dirty {
        background: var(--dsw-alias-state-warning-primary, #d97706);
        opacity: 1;
      }
      .sip-notify-config .sip-settings-footer-actions {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-left: auto;
      }
      .sip-notify-config .sip-message {
        margin: 0;
        font-size: 12px;
        line-height: 1.45;
      }
      .sip-notify-config .sip-error {
        color: var(--dsw-alias-state-error-primary);
      }
      .sip-notify-config .sip-success {
        color: var(--dsw-alias-state-success-primary);
      }
      /* 软电话面板里的设置视图复用同一套表单样式；覆盖手机消息气泡的边框/内边距。 */
      .sip-phone .sip-notify-config .sip-settings-footer .sip-message {
        margin: 0;
        padding: 0;
        border: 0;
        border-radius: 0;
        background: transparent;
      }
      .sip-phone .sip-notify-config .sip-settings-footer .sip-message.sip-error {
        color: var(--dsw-alias-state-error-primary);
      }
      .sip-phone .sip-notify-config .sip-settings-footer .sip-message.sip-success {
        color: var(--dsw-alias-state-success-primary);
      }
      .sip-phone .sip-notify-config .sip-card .sip-section-desc {
        font-size: 12px;
      }
      @media (max-width: 760px) {
        .sip-notify-config .sip-settings-shell {
          grid-template-columns: 52px minmax(0, 1fr);
          gap: 10px;
        }
        .sip-notify-config .sip-settings-nav {
          position: sticky;
          top: 8px;
          display: flex;
          flex-direction: column;
          gap: 4px;
          overflow: visible;
          padding: 5px;
          border-radius: 12px;
        }
        .sip-notify-config .sip-settings-nav-item {
          width: 100%;
          justify-content: center;
          gap: 0;
          padding: 10px 0;
        }
        .sip-notify-config .sip-settings-nav-label {
          display: none;
        }
        .sip-notify-config .sip-settings-nav-icon {
          width: 17px;
          height: 17px;
        }
      }
      @media (max-width: 560px) {
        .sip-notify-config .sip-recipient-row {
          grid-template-columns: minmax(0, 1fr);
        }
        .sip-notify-config .sip-remove {
          justify-self: start;
        }
        .sip-notify-config .sip-settings-footer {
          align-items: stretch;
        }
        .sip-notify-config .sip-settings-footer-actions {
          width: 100%;
        }
        .sip-notify-config .sip-settings-footer-actions .sip-btn {
          flex: 1 1 0;
        }
      }
      /* 设置页会嵌在软电话等窄面板里，容器查询比视口媒体查询更贴近真实可用宽度。 */
      @container sip-settings (max-width: 760px) {
        .sip-notify-config .sip-settings-shell {
          grid-template-columns: 52px minmax(0, 1fr);
          gap: 10px;
        }
        .sip-notify-config .sip-settings-nav {
          position: sticky;
          top: 8px;
          display: flex;
          flex-direction: column;
          gap: 4px;
          overflow: visible;
          padding: 5px;
          border-radius: 12px;
        }
        .sip-notify-config .sip-settings-nav-item {
          width: 100%;
          justify-content: center;
          gap: 0;
          padding: 10px 0;
        }
        .sip-notify-config .sip-settings-nav-label {
          display: none;
        }
        .sip-notify-config .sip-settings-nav-icon {
          width: 17px;
          height: 17px;
        }
      }
      @container sip-settings (max-width: 560px) {
        .sip-notify-config .sip-settings-shell {
          grid-template-columns: 46px minmax(0, 1fr);
          gap: 8px;
        }
        .sip-notify-config .sip-settings-nav {
          padding: 4px;
          border-radius: 11px;
        }
        .sip-notify-config .sip-settings-nav-item {
          padding: 9px 0;
        }
        .sip-notify-config .sip-settings-main,
        .sip-notify-config .sip-settings-pane {
          gap: 12px;
        }
        .sip-notify-config .sip-card {
          padding: 14px;
          border-radius: 12px;
        }
        .sip-notify-config .sip-settings-footer {
          padding: 10px 12px;
          border-radius: 12px;
          align-items: stretch;
        }
        .sip-notify-config .sip-settings-footer-actions {
          width: 100%;
          margin-left: 0;
        }
        .sip-notify-config .sip-settings-footer-actions .sip-btn {
          flex: 1 1 0;
        }
        .sip-notify-config .sip-grid,
        .sip-notify-config .sip-feature-fields,
        .sip-notify-config .sip-recipient-row {
          grid-template-columns: minmax(0, 1fr);
        }
        .sip-notify-config .sip-remove {
          justify-self: start;
        }
        .sip-notify-config .sip-subtabs {
          max-width: none;
        }
        .sip-notify-config .sip-feature-options > .sip-field,
        .sip-notify-config .sip-feature-fields > .sip-field {
          max-width: none;
        }
      }
      @container sip-settings (max-width: 360px) {
        .sip-notify-config .sip-settings-shell {
          grid-template-columns: 42px minmax(0, 1fr);
          gap: 6px;
        }
        .sip-notify-config .sip-card {
          padding: 12px;
        }
        .sip-notify-config .sip-feature > .sip-check {
          padding: 11px 12px;
        }
        .sip-notify-config .sip-feature-options {
          padding: 0 12px 12px calc(12px + 15px + 10px);
        }
        .sip-notify-config .sip-settings-nav-item {
          padding: 8px 0;
        }
        .sip-notify-config .sip-settings-nav-icon {
          width: 16px;
          height: 16px;
        }
      }
      .sip-call-log {
        max-width: 1080px;
      }
      .sip-call-log-head {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 12px;
      }
      .sip-call-log-title {
        margin: 0 0 4px;
        font-size: 16px;
        font-weight: 600;
      }
      .sip-call-log-list {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .sip-call-log-row {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 10px 12px;
        border: 1px solid var(--dsw-alias-border-l1);
        border-radius: 10px;
        background: var(--dsw-alias-bg-layer-1);
      }
      .sip-call-log-row-head {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
      }
      .sip-call-log-kind {
        color: var(--dsw-alias-label-secondary);
        font-size: 12px;
      }
      .sip-call-log-badge {
        padding: 1px 8px;
        border: 1px solid currentColor;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 600;
      }
      .sip-call-log-ok {
        color: var(--dsw-alias-state-success-primary);
      }
      .sip-call-log-fail {
        color: var(--dsw-alias-state-error-primary);
      }
      .sip-call-log-missed {
        color: var(--dsw-alias-state-warning-primary, #d97706);
      }
      .sip-call-log-meta {
        display: flex;
        flex-wrap: wrap;
        gap: 6px 14px;
        color: var(--dsw-alias-label-secondary);
        font-size: 12px;
      }
      .sip-call-log-error {
        margin: 0;
        color: var(--dsw-alias-state-error-primary);
        font-size: 12px;
        word-break: break-word;
      }
      .sip-call-log-file {
        margin-top: 2px;
        word-break: break-all;
      }
      .sip-call-log .sip-empty {
        margin: 0;
      }

      /* ── SIP 软电话：跟随 DSH 主题铺满主区域 ─────────────────── */
      .sip-phone {
        --sip-ink: var(--dsw-alias-bg-base);
        --sip-surface: var(--dsw-alias-bg-layer-1);
        --sip-surface-2: var(--dsw-alias-bg-layer-1);
        --sip-line: var(--dsw-alias-border-l1);
        --sip-line-strong: var(--dsw-alias-border-l2);
        --sip-text: var(--dsw-alias-label-primary);
        --sip-muted: var(--dsw-alias-label-secondary);
        --sip-amber: var(--dsw-alias-brand-primary);
        --sip-amber-soft: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
        --sip-green: var(--dsw-alias-state-success-primary);
        --sip-red: var(--dsw-alias-state-error-primary);
        display: flex;
        position: relative;
        box-sizing: border-box;
        flex: 1 1 auto;
        flex-direction: column;
        align-self: stretch;
        gap: 18px;
        width: 100%;
        max-width: 100%;
        min-width: 0;
        /* 宿主主区域是固定高度的 flex 列并裁掉溢出：面板自身必须收口，
           由内部内容区滚动，否则超长会话/信息会被直接截断且无法滚动。 */
        height: 100%;
        max-height: 100%;
        min-height: 0;
        overflow: hidden;
        margin: 0;
        padding: 24px 28px 32px;
        border: 0;
        border-radius: 0;
        background: var(--sip-ink);
        color: var(--sip-text);
        box-shadow: none;
        font-variant-numeric: tabular-nums;
      }
      .sip-phone * {
        box-sizing: border-box;
      }
      .sip-phone > * {
        min-width: 0;
      }
      /* 标题与页签固定，页签内容在独立滚动区里滚动；AI 会话页改用两栏各自滚动。 */
      .sip-phone .sip-phone-body {
        display: flex;
        flex-direction: column;
        flex: 1 1 auto;
        min-width: 0;
        min-height: 0;
        overflow-x: hidden;
        overflow-y: auto;
        overscroll-behavior: contain;
        scrollbar-gutter: stable;
        padding-right: 4px;
      }
      .sip-phone .sip-phone-body-ai {
        overflow: hidden;
        padding-right: 0;
      }
      /* 短信页同样收口外层：线程列表与会话气泡各自在列内滚动，
         发送输入区固定在底部，避免短信多时外层与气泡出现双重滚动条。 */
      .sip-phone .sip-phone-body-messages {
        overflow: hidden;
        padding-right: 0;
      }
      /* Chromium（DSH 桌面端）走 ::-webkit-scrollbar 画无箭头圆角滚动条；
         不支持该伪元素的浏览器再退回标准细滚动条。 */
      @supports not selector(::-webkit-scrollbar) {
        .sip-phone .sip-phone-body,
        .sip-phone .sip-phone-ai-thread-list,
        .sip-phone .sip-phone-ai-scroll,
        .sip-phone .sip-phone-ai-turns {
          scrollbar-width: thin;
          scrollbar-color: color-mix(in srgb, var(--sip-muted) 55%, transparent) transparent;
        }
      }
      .sip-phone .sip-phone-body::-webkit-scrollbar,
      .sip-phone .sip-phone-ai-thread-list::-webkit-scrollbar,
      .sip-phone .sip-phone-ai-scroll::-webkit-scrollbar,
      .sip-phone .sip-phone-ai-turns::-webkit-scrollbar {
        width: 10px;
        height: 10px;
      }
      .sip-phone .sip-phone-body::-webkit-scrollbar-track,
      .sip-phone .sip-phone-ai-thread-list::-webkit-scrollbar-track,
      .sip-phone .sip-phone-ai-scroll::-webkit-scrollbar-track,
      .sip-phone .sip-phone-ai-turns::-webkit-scrollbar-track {
        background: transparent;
      }
      .sip-phone .sip-phone-body::-webkit-scrollbar-thumb,
      .sip-phone .sip-phone-ai-thread-list::-webkit-scrollbar-thumb,
      .sip-phone .sip-phone-ai-scroll::-webkit-scrollbar-thumb,
      .sip-phone .sip-phone-ai-turns::-webkit-scrollbar-thumb {
        border: 3px solid transparent;
        border-radius: 999px;
        background-color: color-mix(in srgb, var(--sip-muted) 55%, transparent);
        background-clip: padding-box;
      }
      .sip-phone .sip-phone-body::-webkit-scrollbar-thumb:hover,
      .sip-phone .sip-phone-ai-thread-list::-webkit-scrollbar-thumb:hover,
      .sip-phone .sip-phone-ai-scroll::-webkit-scrollbar-thumb:hover,
      .sip-phone .sip-phone-ai-turns::-webkit-scrollbar-thumb:hover {
        background-color: color-mix(in srgb, var(--sip-muted) 78%, transparent);
      }
      .sip-phone .sip-phone-hero {
        display: flex;
        flex-wrap: wrap;
        flex: 0 0 auto;
        align-items: flex-end;
        justify-content: space-between;
        gap: 16px;
        padding: 0 0 18px;
        border: 0;
        border-bottom: 1px solid var(--sip-line);
        border-radius: 0;
        background: transparent;
        box-shadow: none;
      }
      .sip-phone .sip-phone-eyebrow {
        color: var(--sip-amber);
        font-size: 12px;
        font-weight: 600;
        letter-spacing: 0;
        text-transform: none;
      }
      .sip-phone .sip-phone-title {
        margin: 6px 0 4px;
        color: var(--sip-text);
        font-size: 24px;
        font-weight: 650;
        letter-spacing: -0.01em;
        line-height: 1.2;
      }
      .sip-phone .sip-section-desc {
        color: var(--sip-muted);
        font-size: 13px;
      }
      .sip-phone-hero-actions {
        display: flex;
        align-items: center;
        flex: 0 1 auto;
        flex-wrap: wrap;
        justify-content: flex-end;
        gap: 12px;
        max-width: 100%;
        min-width: 0;
      }
      .sip-phone .sip-phone-icon-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        width: 36px;
        height: 36px;
        padding: 0;
        border: 1px solid var(--sip-line);
        border-radius: 10px;
        background: transparent;
        color: var(--sip-text);
        cursor: pointer;
        transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
      }
      .sip-phone .sip-phone-icon-btn:hover {
        border-color: var(--sip-line-strong);
        background: var(--sip-amber-soft);
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-icon-btn:focus-visible {
        outline: 2px solid var(--sip-amber);
        outline-offset: 2px;
      }
      /* 模式与连接状态合并为一枚药丸：文字说明模式，颜色区分连接状态
         （绿=就绪、琥珀=注册中、红=未连接/未配置），不再重复摆三枚角标。 */
      .sip-phone .sip-phone-state-pill {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        padding: 4px 10px;
        border: 1px solid color-mix(in srgb, currentColor 32%, transparent);
        border-radius: 999px;
        background: color-mix(in srgb, currentColor 10%, transparent);
        color: var(--sip-green);
        font-size: 12px;
        font-weight: 650;
        line-height: 1.2;
        white-space: nowrap;
      }
      .sip-phone .sip-phone-state-pill::before {
        content: '';
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: currentColor;
        box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 18%, transparent);
      }
      .sip-phone .sip-phone-state-pill.pending {
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-state-pill.offline {
        color: var(--sip-red);
      }
      .sip-phone .sip-phone-mode-card-head {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 12px;
      }
      .sip-phone .sip-phone-mode-card-head h4 {
        margin: 0;
      }
      .sip-phone-tabs {
        display: flex;
        flex: 0 0 auto;
        position: sticky;
        top: 0;
        z-index: 3;
        gap: 26px;
        width: auto;
        max-width: 100%;
        overflow-x: auto;
        overflow-y: hidden;
        scrollbar-width: none;
        padding: 0 2px;
        border: 0;
        border-bottom: 1px solid var(--sip-line);
        border-radius: 0;
        background: var(--sip-ink);
      }
      .sip-phone-tabs::-webkit-scrollbar {
        display: none;
      }
      .sip-phone-tab {
        position: relative;
        padding: 8px 0 10px;
        border: 0;
        border-radius: 0;
        background: transparent;
        color: var(--sip-muted);
        cursor: pointer;
        font-size: 13px;
        font-weight: 600;
        white-space: nowrap;
      }
      .sip-phone-tab:hover {
        color: var(--sip-text);
      }
      .sip-phone-tab.active {
        background: transparent;
        color: var(--sip-amber);
        box-shadow: none;
      }
      .sip-phone-tab.active::after {
        content: '';
        position: absolute;
        left: 0;
        right: 0;
        bottom: -1px;
        height: 2px;
        border-radius: 2px;
        background: var(--sip-amber);
      }
      .sip-phone .sip-phone-secondary-btn {
        border: 1px solid var(--sip-line-strong);
        border-radius: 10px;
        background: var(--sip-surface);
        color: var(--sip-text);
        cursor: pointer;
        padding: 8px 12px;
        font-size: 12px;
        font-weight: 600;
      }
      .sip-phone .sip-phone-secondary-btn:hover:not(:disabled) {
        border-color: var(--sip-amber);
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-secondary-btn:disabled,
      .sip-phone .sip-phone-call-btn:disabled,
      .sip-phone .sip-phone-key:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      .sip-phone .sip-phone-grid {
        display: grid;
        flex: 0 0 auto;
        grid-template-columns: minmax(0, 0.85fr) minmax(0, 1.15fr);
        gap: 32px;
        align-items: start;
        width: 100%;
      }
      .sip-phone .sip-phone-card {
        min-width: 0;
        min-height: 0;
        max-width: 100%;
        padding: 0;
        border: 0;
        border-radius: 0;
        background: transparent;
      }
      .sip-phone .sip-phone-card h4 {
        margin: 0 0 12px;
        color: var(--sip-muted);
        font-size: 12px;
        font-weight: 600;
        letter-spacing: 0;
      }
      .sip-phone .sip-phone-number {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
        margin-bottom: 18px;
      }
      .sip-phone .sip-phone-number input {
        flex: 1;
        min-width: 0;
        padding: 12px 14px;
        border: 1px solid var(--sip-line-strong);
        border-radius: 14px;
        background: var(--sip-surface);
        color: var(--sip-text);
        font: inherit;
        font-size: 24px;
        font-weight: 600;
        letter-spacing: 0.08em;
      }
      .sip-phone .sip-phone-backspace {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex: 0 0 auto;
        align-self: stretch;
        width: 52px;
        min-height: 48px;
        padding: 0;
        border: 1px solid var(--sip-line-strong);
        border-radius: 14px;
        background: var(--sip-surface);
        color: var(--sip-text);
        cursor: pointer;
        transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease, transform 0.12s ease;
      }
      .sip-phone .sip-phone-backspace:hover:not(:disabled) {
        border-color: var(--sip-amber);
        background: var(--sip-amber-soft);
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-backspace:active:not(:disabled) {
        transform: scale(0.96);
      }
      .sip-phone .sip-phone-backspace:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      .sip-phone .sip-phone-keypad {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 14px;
        justify-items: center;
        width: 100%;
        max-width: 360px;
        margin: 0 auto;
      }
      .sip-phone .sip-phone-key {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 2px;
        width: 64px;
        height: 64px;
        min-height: 0;
        margin: 0 auto;
        padding: 0;
        border: 1px solid var(--sip-line-strong);
        border-radius: 50%;
        background: var(--sip-surface);
        color: var(--sip-text);
        cursor: pointer;
        transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
      }
      .sip-phone .sip-phone-key strong {
        font-size: 22px;
        font-weight: 500;
        line-height: 1;
      }
      .sip-phone .sip-phone-key span {
        color: var(--sip-muted);
        font-size: 9px;
        letter-spacing: 0.14em;
      }
      .sip-phone .sip-phone-key:hover:not(:disabled) {
        border-color: var(--sip-amber);
        background: var(--sip-amber-soft);
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-key:active:not(:disabled) {
        transform: scale(0.96);
      }
      .sip-phone .sip-phone-dial-actions {
        display: flex;
        gap: 10px;
        margin-top: 20px;
      }
      .sip-phone .sip-phone-call-btn {
        flex: 1;
        min-width: 0;
        max-width: 100%;
        padding: 12px 16px;
        border: 0;
        border-radius: 12px;
        background: var(--sip-amber);
        color: var(--sip-ink);
        cursor: pointer;
        font: inherit;
        font-size: 14px;
        font-weight: 700;
        box-shadow: none;
      }
      .sip-phone .sip-phone-call-btn:hover:not(:disabled) {
        opacity: 0.88;
      }
      .sip-phone .sip-phone-call-btn.danger {
        background: var(--sip-red);
        color: var(--sip-ink);
      }
      .sip-phone .sip-phone-segment {
        display: flex;
        gap: 3px;
        margin-bottom: 12px;
        padding: 3px;
        border: 1px solid var(--sip-line);
        border-radius: 12px;
        background: var(--sip-surface);
      }
      .sip-phone .sip-phone-segment button {
        flex: 1;
        padding: 8px 10px;
        border: 0;
        border-radius: 9px;
        background: transparent;
        color: var(--sip-muted);
        cursor: pointer;
        font: inherit;
        font-size: 12px;
        font-weight: 600;
      }
      .sip-phone .sip-phone-segment button.active {
        background: var(--sip-amber);
        color: var(--sip-ink);
        box-shadow: 0 1px 3px color-mix(in srgb, var(--sip-amber) 45%, transparent);
      }
      .sip-phone .sip-phone-contacts {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin-top: 8px;
        max-height: 110px;
        overflow-y: auto;
        padding-right: 2px;
        overscroll-behavior: contain;
      }
      .sip-phone .sip-phone-chip {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        max-width: 100%;
        overflow: hidden;
        padding: 5px 10px;
        border: 1px solid var(--sip-line-strong);
        border-radius: 999px;
        background: transparent;
        color: var(--sip-text);
        cursor: pointer;
        font: inherit;
        font-size: 12px;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sip-phone .sip-phone-chip:hover {
        border-color: var(--sip-amber);
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-contact-layout {
        display: grid;
        grid-template-columns: minmax(0, 0.85fr) minmax(0, 1.15fr);
        gap: 24px;
        align-items: start;
        min-width: 0;
        max-width: 100%;
        /* 滚动区会裁掉溢出的焦点轮廓；给卡片留 4px 呼吸位，搜索框和表单的 outline 才能完整显示。 */
        padding: 4px;
      }
      .sip-phone .sip-phone-contact-form,
      .sip-phone .sip-phone-contact-list-card {
        display: flex;
        flex-direction: column;
        gap: 10px;
        min-width: 0;
      }
      .sip-phone .sip-phone-contact-form-head,
      .sip-phone .sip-phone-contact-list-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
      }
      .sip-phone .sip-phone-contact-form-head h4,
      .sip-phone .sip-phone-contact-list-head h4 {
        margin: 0;
      }
      .sip-phone .sip-phone-contact-list-head .sip-phone-input {
        flex: 1 1 180px;
        min-width: 0;
      }
      .sip-phone .sip-phone-contact-field {
        display: flex;
        flex-direction: column;
        gap: 4px;
        color: var(--sip-muted);
        font-size: 12px;
      }
      .sip-phone .sip-phone-contact-field .sip-phone-input,
      .sip-phone .sip-phone-contact-field .sip-phone-contact-note {
        color: var(--sip-text);
        font-size: 13px;
      }
      .sip-phone .sip-phone-contact-note {
        min-height: 86px;
      }
      .sip-phone .sip-phone-contact-form-actions {
        display: flex;
        gap: 8px;
        margin-top: 2px;
      }
      .sip-phone .sip-phone-contact-ai {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        min-width: 0;
      }
      .sip-phone .sip-phone-contact-ai-title {
        color: var(--sip-muted);
        font-size: 12px;
        font-weight: 600;
        white-space: nowrap;
      }
      .sip-phone .sip-phone-contact-list {
        display: flex;
        flex-direction: column;
        gap: 8px;
        min-width: 0;
        max-width: 100%;
        max-height: 56vh;
        overflow-y: auto;
        overscroll-behavior: contain;
        padding-right: 2px;
      }
      .sip-phone .sip-phone-contact-card {
        display: flex;
        flex-direction: column;
        gap: 5px;
        min-width: 0;
        max-width: 100%;
        padding: 12px 14px;
        border: 1px solid var(--sip-line);
        border-radius: 12px;
        background: var(--sip-surface);
      }
      .sip-phone .sip-phone-contact-card:hover {
        border-color: color-mix(in srgb, var(--sip-amber) 45%, var(--sip-line));
      }
      .sip-phone .sip-phone-contact-card-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        min-width: 0;
      }
      .sip-phone .sip-phone-contact-card-head strong {
        overflow-wrap: anywhere;
        font-size: 14px;
      }
      .sip-phone .sip-phone-contact-tag {
        flex: 0 0 auto;
        padding: 1px 7px;
        border: 1px solid var(--sip-line-strong);
        border-radius: 999px;
        color: var(--sip-muted);
        font-size: 10px;
        font-weight: 600;
      }
      .sip-phone .sip-phone-contact-meta {
        margin: 0;
        color: var(--sip-muted);
        font-size: 12px;
        overflow-wrap: anywhere;
      }
      .sip-phone .sip-phone-contact-note-text {
        margin: 0;
        padding: 6px 8px;
        border-left: 2px solid var(--sip-line-strong);
        color: var(--sip-text);
        font-size: 12px;
        line-height: 1.5;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }
      .sip-phone .sip-phone-contact-actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
        margin-top: 2px;
      }
      /* AI 三开关：收进联系人卡片操作栏和编辑表单，只保留小圆点 + 短标签的状态开关。 */
      .sip-phone .sip-phone-ai-switches {
        display: inline-flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 4px;
        min-width: 0;
      }
      .sip-phone .sip-phone-ai-switch {
        display: inline-flex;
        flex: 0 0 auto;
        align-items: center;
        justify-content: center;
        gap: 4px;
        min-width: 0;
        padding: 2px 6px;
        border: 1px solid transparent;
        border-radius: 999px;
        background: transparent;
        color: var(--sip-muted);
        font: inherit;
        font-size: 11px;
        font-weight: 600;
        line-height: 1.4;
        white-space: nowrap;
        cursor: pointer;
        transition: border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease;
      }
      .sip-phone .sip-phone-ai-switch:hover:not(:disabled) {
        background: color-mix(in srgb, var(--sip-amber) 8%, transparent);
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-ai-switch-dot {
        flex: 0 0 auto;
        width: 6px;
        height: 6px;
        box-sizing: border-box;
        border: 1.5px solid currentColor;
        border-radius: 50%;
      }
      .sip-phone .sip-phone-ai-switch.on {
        border-color: color-mix(in srgb, var(--sip-amber) 35%, transparent);
        background: var(--sip-amber-soft);
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-ai-switch.on .sip-phone-ai-switch-dot {
        border-color: var(--sip-amber);
        background: var(--sip-amber);
      }
      /* 机主开启后电话与短信两个开关锁定为开：保持可读但不再响应点击。 */
      .sip-phone .sip-phone-ai-switch.locked {
        opacity: 0.85;
        cursor: default;
      }
      .sip-phone .sip-phone-ai-switch:disabled {
        cursor: not-allowed;
      }
      .sip-phone .sip-phone-ai-switch:not(.locked):disabled {
        opacity: 0.55;
      }
      .sip-phone .sip-phone-ai-switch:focus-visible {
        outline: 2px solid var(--sip-amber);
        outline-offset: 2px;
      }
      .sip-phone .sip-phone-contact-form-hint {
        margin: 0;
      }
      .sip-phone .sip-phone-conversation-link {
        display: inline;
        padding: 0;
        border: 0;
        background: none;
        color: inherit;
        font: inherit;
        text-align: left;
        text-decoration: underline;
        text-decoration-color: color-mix(in srgb, var(--sip-amber) 45%, transparent);
        text-underline-offset: 3px;
        cursor: pointer;
      }
      .sip-phone .sip-phone-conversation-link:hover {
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-conversation-link:focus-visible {
        outline: 2px solid var(--sip-amber);
        outline-offset: 2px;
        border-radius: 4px;
      }
      .sip-phone .sip-phone-secondary-btn.danger {
        border-color: color-mix(in srgb, var(--sip-red) 55%, var(--sip-line-strong));
        color: var(--sip-red);
      }
      .sip-phone .sip-phone-contact-error {
        margin: 0;
        color: var(--sip-red);
        font-size: 12px;
        line-height: 1.45;
        overflow-wrap: anywhere;
      }
      @media (max-width: 760px) {
        .sip-phone .sip-phone-contact-layout {
          grid-template-columns: minmax(0, 1fr);
          gap: 18px;
        }
      }
      .sip-phone .sip-phone-textarea,
      .sip-phone .sip-phone-input {
        width: 100%;
        border: 1px solid var(--sip-line-strong);
        border-radius: 12px;
        background: var(--sip-surface);
        color: var(--sip-text);
        font: inherit;
        font-size: 13px;
        padding: 10px 12px;
      }
      .sip-phone .sip-phone-textarea {
        min-height: 74px;
        resize: vertical;
      }
      .sip-phone .sip-phone-number input::placeholder,
      .sip-phone .sip-phone-textarea::placeholder,
      .sip-phone .sip-phone-input::placeholder {
        color: var(--sip-muted);
      }
      .sip-phone .sip-phone-number input:focus-visible,
      .sip-phone .sip-phone-textarea:focus-visible,
      .sip-phone .sip-phone-input:focus-visible,
      .sip-phone .sip-phone-key:focus-visible,
      .sip-phone .sip-phone-backspace:focus-visible,
      .sip-phone .sip-phone-tab:focus-visible,
      .sip-phone .sip-phone-secondary-btn:focus-visible,
      .sip-phone .sip-phone-call-btn:focus-visible,
      .sip-phone .sip-phone-chip:focus-visible,
      .sip-phone .sip-phone-segment button:focus-visible,
      .sip-phone .sip-phone-thread:focus-visible {
        outline: 2px solid var(--sip-amber);
        outline-offset: 2px;
      }
      .sip-phone .sip-phone-ringing {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 16px;
        padding: 16px 18px;
        border: 1px solid color-mix(in srgb, var(--sip-amber) 42%, transparent);
        border-radius: 14px;
        background: var(--sip-amber-soft);
        animation: sip-ring 1.6s ease-in-out infinite;
      }
      @keyframes sip-ring {
        0%, 100% {
          box-shadow: 0 0 0 0 color-mix(in srgb, var(--sip-amber) 22%, transparent);
        }
        50% {
          box-shadow: 0 0 0 6px transparent;
        }
      }
      .sip-phone .sip-phone-ringing h4 {
        margin: 0 0 2px;
        color: var(--sip-text);
        font-size: 18px;
      }
      .sip-phone-ringing-actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
      }
      .sip-phone .sip-phone-active {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 12px;
        padding: 12px 16px;
        border: 1px solid var(--sip-line);
        border-left: 3px solid var(--sip-green);
        border-radius: 12px;
        background: var(--sip-surface);
      }
      .sip-phone-active-main {
        display: flex;
        align-items: center;
        gap: 10px;
      }
      .sip-phone-active-transfer {
        display: flex;
        flex: 1 0 100%;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }
      .sip-phone-active-transfer .sip-phone-input {
        flex: 1 1 160px;
        min-width: 0;
        max-width: 260px;
      }
      .sip-phone-live-dot {
        width: 9px;
        height: 9px;
        border-radius: 50%;
        background: var(--sip-green);
        box-shadow: 0 0 0 4px color-mix(in srgb, var(--sip-green) 18%, transparent);
      }
      .sip-phone .sip-phone-call-list {
        display: flex;
        flex-direction: column;
        flex: 1 1 auto;
        min-height: 0;
        min-width: 0;
        max-width: 100%;
        gap: 8px;
        max-height: 62vh;
        overflow-y: auto;
        padding-right: 2px;
      }
      .sip-phone .sip-phone-call-row {
        display: flex;
        flex-direction: column;
        gap: 6px;
        min-width: 0;
        max-width: 100%;
        padding: 12px 14px;
        border: 1px solid var(--sip-line);
        border-radius: 12px;
        background: var(--sip-surface);
      }
      .sip-phone .sip-phone-call-row:hover {
        border-color: color-mix(in srgb, var(--sip-amber) 45%, var(--sip-line));
      }
      .sip-phone .sip-phone-call-head {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
        min-width: 0;
      }
      .sip-phone .sip-phone-call-head strong {
        min-width: 0;
        overflow-wrap: anywhere;
      }
      .sip-phone .sip-call-log-kind,
      .sip-phone .sip-call-log-contact-meta,
      .sip-phone .sip-call-log-meta {
        color: var(--sip-muted);
        font-size: 12px;
      }
      .sip-phone .sip-call-log-contact-meta {
        overflow-wrap: anywhere;
      }
      .sip-phone .sip-call-log-meta {
        display: flex;
        flex-wrap: wrap;
        gap: 6px 14px;
      }
      .sip-phone .sip-call-log-badge {
        padding: 1px 8px;
        border: 1px solid currentColor;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 600;
      }
      .sip-phone .sip-call-log-badge.sip-call-log-ok {
        color: var(--sip-green);
      }
      .sip-phone .sip-call-log-badge.sip-call-log-fail {
        color: var(--sip-red);
      }
      .sip-phone .sip-call-log-badge.sip-call-log-missed {
        color: #d97706;
      }
      .sip-phone .sip-call-log-error {
        margin: 0;
        color: var(--sip-red);
        font-size: 12px;
        word-break: break-word;
      }
      .sip-phone .sip-phone-msg-layout {
        display: grid;
        flex: 0 0 auto;
        grid-template-columns: minmax(0, 0.36fr) minmax(0, 1fr);
        gap: 32px;
        align-items: start;
        width: 100%;
        min-width: 0;
        max-width: 100%;
      }
      .sip-phone .sip-phone-body-messages .sip-phone-msg-layout {
        flex: 1 1 auto;
        min-height: 0;
        align-items: stretch;
        grid-template-rows: minmax(0, 1fr);
      }
      .sip-phone .sip-phone-body-messages .sip-phone-msg-layout > .sip-phone-card {
        display: flex;
        flex-direction: column;
        min-height: 0;
        overflow: hidden;
      }
      .sip-phone .sip-phone-body-messages .sip-phone-msg-layout > .sip-phone-card > h4,
      .sip-phone .sip-phone-body-messages .sip-phone-msg-layout > .sip-phone-card > .sip-phone-secondary-btn,
      .sip-phone .sip-phone-body-messages .sip-phone-msg-layout > .sip-phone-card > .sip-phone-input {
        flex: 0 0 auto;
      }
      .sip-phone .sip-phone-body-messages .sip-phone-thread-list {
        flex: 1 1 auto;
        min-height: 0;
        max-height: none;
        overflow-x: hidden;
        overflow-y: auto;
      }
      .sip-phone .sip-phone-body-messages .sip-phone-conversation {
        min-height: 0;
      }
      .sip-phone .sip-phone-body-messages .sip-phone-contacts {
        flex: 0 0 auto;
      }
      .sip-phone .sip-phone-body-messages .sip-phone-bubbles {
        flex: 1 1 auto;
        min-height: 0;
        max-height: none;
        overflow-x: hidden;
        overflow-y: auto;
      }
      .sip-phone .sip-phone-body-messages .sip-phone-composer {
        flex: 0 0 auto;
        margin-top: auto;
      }
      .sip-phone .sip-phone-thread-list {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        max-height: 60vh;
        overflow: auto;
        overscroll-behavior: contain;
        padding-right: 2px;
      }
      .sip-phone .sip-phone-thread {
        display: flex;
        flex-direction: column;
        gap: 3px;
        width: 100%;
        min-width: 0;
        max-width: 100%;
        padding: 10px;
        border: 0;
        border-left: 2px solid transparent;
        border-radius: 4px 8px 8px 4px;
        background: transparent;
        color: var(--sip-text);
        cursor: pointer;
        text-align: left;
      }
      .sip-phone .sip-phone-thread:hover {
        background: var(--sip-surface);
      }
      .sip-phone .sip-phone-thread.active {
        border-left-color: var(--sip-amber);
        background: var(--sip-surface);
      }
      .sip-phone .sip-phone-thread.unread {
        background: color-mix(in srgb, var(--sip-amber) 6%, transparent);
      }
      .sip-phone .sip-phone-thread.unread:hover,
      .sip-phone .sip-phone-thread.unread.active {
        background: var(--sip-surface);
      }
      .sip-phone-thread-top {
        display: flex;
        justify-content: space-between;
        gap: 8px;
        min-width: 0;
        font-size: 13px;
        font-weight: 650;
      }
      .sip-phone-thread-top > span:first-child {
        overflow: hidden;
        min-width: 0;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sip-phone-thread-top > span:last-child {
        flex-shrink: 0;
      }
      .sip-phone-thread-name {
        font-weight: 650;
      }
      .sip-phone .sip-phone-thread.unread .sip-phone-thread-name {
        font-weight: 750;
      }
      .sip-phone-thread-meta {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .sip-phone-thread-time {
        color: var(--sip-muted);
        font-size: 10px;
        font-weight: 400;
        white-space: nowrap;
      }
      .sip-phone-thread-snippet {
        overflow: hidden;
        color: var(--sip-muted);
        font-size: 11px;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sip-phone .sip-phone-thread.unread .sip-phone-thread-snippet {
        color: var(--sip-text);
        font-weight: 600;
      }
      .sip-phone-unread-badge,
      .sip-phone-tab-badge,
      .sip-phone-contact-badge {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        box-sizing: border-box;
        min-width: 18px;
        height: 18px;
        padding: 0 5px;
        border-radius: 999px;
        background: var(--sip-amber);
        color: var(--sip-ink);
        font-size: 10px;
        font-weight: 700;
        line-height: 1;
        white-space: nowrap;
      }
      .sip-phone-tab-badge {
        min-width: 16px;
        height: 16px;
        margin-left: 5px;
        padding: 0 4px;
        vertical-align: middle;
      }
      .sip-phone-contact-badge {
        min-width: 16px;
        height: 16px;
        padding: 0 4px;
      }
      .sip-phone .sip-phone-conversation {
        display: flex;
        flex-direction: column;
        gap: 10px;
        min-width: 0;
        min-height: 300px;
      }
      /* ── AI 会话：左列表 + 右详情，两栏各自滚动，长内容不撑破面板 ── */
      .sip-phone .sip-phone-ai-layout {
        display: grid;
        grid-template-columns: minmax(200px, 280px) minmax(0, 1fr);
        gap: 16px;
        flex: 1 1 auto;
        align-items: stretch;
        width: 100%;
        min-width: 0;
        min-height: 0;
      }
      .sip-phone .sip-phone-ai-pane {
        display: flex;
        flex-direction: column;
        min-width: 0;
        min-height: 0;
        overflow: hidden;
        border: 1px solid var(--sip-line);
        border-radius: 16px;
        background: var(--sip-surface);
      }
      .sip-phone .sip-phone-ai-pane-head {
        display: flex;
        align-items: center;
        gap: 8px;
        flex: 0 0 auto;
        min-width: 0;
        padding: 12px 14px;
        border-bottom: 1px solid var(--sip-line);
      }
      .sip-phone .sip-phone-ai-pane-head h4 {
        margin: 0;
        color: var(--sip-text);
        font-size: 13px;
        font-weight: 650;
        letter-spacing: 0;
      }
      .sip-phone .sip-phone-ai-count {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 20px;
        height: 20px;
        padding: 0 6px;
        border-radius: 999px;
        background: color-mix(in srgb, var(--sip-muted) 14%, transparent);
        color: var(--sip-muted);
        font-size: 11px;
        font-weight: 650;
        line-height: 1;
      }
      .sip-phone .sip-phone-ai-thread-list {
        flex: 1 1 auto;
        min-height: 0;
        max-height: none;
        overflow-x: hidden;
        overflow-y: auto;
        overscroll-behavior: contain;
        scrollbar-gutter: stable;
        padding: 6px;
        gap: 2px;
      }
      .sip-phone .sip-phone-ai-thread-list .sip-phone-thread {
        padding: 10px 12px;
        border-left-width: 3px;
        border-radius: 10px;
        gap: 4px;
      }
      .sip-phone .sip-phone-ai-thread-list .sip-phone-thread:hover {
        background: color-mix(in srgb, var(--sip-text) 6%, transparent);
      }
      .sip-phone .sip-phone-ai-thread-list .sip-phone-thread.active {
        border-left-color: var(--sip-amber);
        background: var(--sip-amber-soft);
      }
      .sip-phone .sip-phone-ai-thread-list .sip-phone-thread.unread {
        background: color-mix(in srgb, var(--sip-amber) 5%, transparent);
      }
      .sip-phone .sip-phone-ai-thread-list .sip-phone-thread.unread:hover,
      .sip-phone .sip-phone-ai-thread-list .sip-phone-thread.unread.active {
        background: var(--sip-amber-soft);
      }
      .sip-phone .sip-phone-ai-detail-head {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 10px;
        flex: 0 0 auto;
        flex-wrap: wrap;
        min-width: 0;
        padding: 12px 16px;
        border-bottom: 1px solid var(--sip-line);
        background: color-mix(in srgb, var(--sip-surface) 82%, var(--sip-ink));
      }
      .sip-phone .sip-phone-ai-detail-title {
        display: flex;
        flex-direction: column;
        gap: 2px;
        flex: 1 1 160px;
        min-width: 0;
      }
      .sip-phone .sip-phone-ai-detail-title h4 {
        margin: 0;
        color: var(--sip-text);
        font-size: 15px;
        font-weight: 650;
        letter-spacing: 0;
        overflow-wrap: anywhere;
      }
      .sip-phone .sip-phone-ai-detail-title .sip-hint {
        margin: 0;
        font-size: 12px;
        overflow-wrap: anywhere;
      }
      .sip-phone .sip-phone-ai-detail-actions {
        display: flex;
        flex: 0 0 auto;
        flex-wrap: wrap;
        gap: 8px;
      }
      .sip-phone .sip-phone-ai-scroll {
        display: flex;
        flex-direction: column;
        gap: 12px;
        flex: 1 1 auto;
        min-height: 0;
        overflow-x: hidden;
        overflow-y: auto;
        overscroll-behavior: contain;
        scrollbar-gutter: stable;
        padding: 14px 16px 18px;
      }
      .sip-phone .sip-phone-ai-calls {
        display: flex;
        flex-direction: column;
        gap: 12px;
        min-width: 0;
      }
      .sip-phone .sip-phone-ai-empty {
        margin: 0;
        padding: 18px 12px;
        color: var(--sip-muted);
        font-size: 13px;
        text-align: center;
      }
      .sip-phone .sip-phone-ai-empty-wrap {
        justify-content: center;
      }
      .sip-phone .sip-phone-ai-call {
        display: flex;
        flex-direction: column;
        gap: 10px;
        min-width: 0;
        max-width: 100%;
        padding: 14px;
        border: 1px solid var(--sip-line);
        border-radius: 14px;
        background: var(--sip-surface);
      }
      .sip-phone .sip-phone-ai-call-head {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px 10px;
        min-width: 0;
      }
      .sip-phone .sip-phone-ai-status {
        display: inline-flex;
        align-items: center;
        padding: 2px 9px;
        border: 1px solid currentColor;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 650;
        line-height: 1.5;
        white-space: nowrap;
      }
      .sip-phone .sip-phone-ai-status.is-need {
        color: #d97706;
      }
      .sip-phone .sip-phone-ai-status.is-failed {
        color: var(--sip-red);
      }
      .sip-phone .sip-phone-ai-status.is-handled,
      .sip-phone .sip-phone-ai-status.is-done {
        color: var(--sip-green);
      }
      .sip-phone .sip-phone-ai-status.is-talking {
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-ai-status.is-idle {
        color: var(--sip-muted);
      }
      .sip-phone .sip-phone-ai-meta {
        margin: 0;
        color: var(--sip-muted);
        font-size: 12px;
      }
      .sip-phone .sip-phone-ai-tag {
        padding: 1px 8px;
        border-radius: 999px;
        background: var(--sip-amber-soft);
        color: var(--sip-amber);
        font-size: 11px;
        font-weight: 650;
      }
      .sip-phone .sip-phone-ai-warning {
        margin: 0;
        color: #b45309;
        font-size: 12px;
        line-height: 1.5;
        overflow-wrap: anywhere;
      }
      .sip-phone .sip-phone-ai-failure-toggle {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 10px;
        width: 100%;
        min-width: 0;
        padding: 8px 10px;
        border: 1px solid color-mix(in srgb, #b45309 35%, var(--sip-line));
        border-radius: 10px;
        background: color-mix(in srgb, #b45309 8%, transparent);
        font: inherit;
        font-size: 12px;
        line-height: 1.5;
        text-align: left;
        cursor: pointer;
      }
      .sip-phone .sip-phone-ai-failure-toggle:hover,
      .sip-phone .sip-phone-ai-failure-toggle:focus-visible {
        border-color: #b45309;
      }
      .sip-phone .sip-phone-ai-failure-toggle:focus-visible {
        outline: 2px solid color-mix(in srgb, #b45309 55%, transparent);
        outline-offset: 2px;
      }
      .sip-phone .sip-phone-ai-warning-text {
        min-width: 0;
        flex: 1 1 auto;
        overflow-wrap: anywhere;
      }
      .sip-phone .sip-phone-ai-warning-action {
        flex: 0 0 auto;
        color: var(--sip-text);
        font-weight: 650;
        white-space: nowrap;
        text-decoration: underline;
        text-underline-offset: 2px;
      }
      .sip-phone .sip-phone-ai-failure {
        display: flex;
        flex-direction: column;
        gap: 5px;
        padding: 10px;
        border: 1px solid var(--sip-line);
        border-radius: 10px;
        background: color-mix(in srgb, var(--sip-ink) 35%, transparent);
        color: var(--sip-text);
        font-size: 12px;
        line-height: 1.55;
      }
      .sip-phone .sip-phone-ai-failure-row {
        display: flex;
        align-items: flex-start;
        gap: 4px;
        min-width: 0;
        overflow-wrap: anywhere;
        word-break: break-word;
      }
      .sip-phone .sip-phone-ai-failure-row strong {
        flex: 0 0 auto;
        color: var(--sip-text);
        font-weight: 650;
      }
      .sip-phone .sip-phone-ai-failure-row span {
        min-width: 0;
        white-space: pre-wrap;
      }
      .sip-phone .sip-phone-ai-failure-row.is-context {
        flex-direction: column;
        gap: 2px;
      }
      .sip-phone .sip-phone-ai-summary {
        display: flex;
        flex-direction: column;
        gap: 6px;
        min-width: 0;
        font-size: 13px;
        line-height: 1.6;
      }
      .sip-phone .sip-phone-ai-field {
        min-width: 0;
        overflow-wrap: anywhere;
        word-break: break-word;
        white-space: pre-wrap;
      }
      .sip-phone .sip-phone-ai-field strong {
        color: var(--sip-text);
        font-weight: 650;
      }
      .sip-phone .sip-phone-ai-session-id {
        margin: 0;
        color: var(--sip-muted);
        font-size: 11px;
        line-height: 1.5;
        overflow-wrap: anywhere;
        word-break: break-all;
      }
      .sip-phone .sip-phone-ai-note {
        margin: 0;
        padding: 8px 10px;
        border-radius: 10px;
        background: color-mix(in srgb, var(--sip-amber) 8%, transparent);
        font-size: 13px;
        line-height: 1.55;
        overflow-wrap: anywhere;
        white-space: pre-wrap;
      }
      .sip-phone .sip-phone-ai-actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
      }
      .sip-phone .sip-phone-ai-note-edit {
        display: flex;
        flex-wrap: wrap;
        align-items: flex-start;
        gap: 8px;
      }
      .sip-phone .sip-phone-ai-note-edit .sip-phone-textarea {
        flex: 1 1 200px;
        min-width: 0;
        min-height: 54px;
      }
      .sip-phone .sip-phone-ai-turns {
        display: flex;
        flex-direction: column;
        gap: 8px;
        max-height: min(380px, 45vh);
        overflow-x: hidden;
        overflow-y: auto;
        overscroll-behavior: contain;
        scrollbar-gutter: stable;
        padding: 10px;
        border: 1px solid var(--sip-line);
        border-radius: 12px;
        background: color-mix(in srgb, var(--sip-ink) 45%, transparent);
        font-size: 13px;
        line-height: 1.55;
      }
      .sip-phone .sip-phone-ai-turn {
        display: flex;
        flex-direction: column;
        gap: 2px;
        max-width: 88%;
        min-width: 0;
        padding: 8px 10px;
        border: 1px solid var(--sip-line);
        border-radius: 12px;
        background: var(--sip-surface);
        overflow-wrap: anywhere;
        white-space: pre-wrap;
      }
      .sip-phone .sip-phone-ai-turn.is-caller {
        align-self: flex-start;
        border-bottom-left-radius: 4px;
      }
      .sip-phone .sip-phone-ai-turn.is-ai {
        align-self: flex-end;
        border-color: color-mix(in srgb, var(--sip-amber) 35%, var(--sip-line));
        border-bottom-right-radius: 4px;
        background: var(--sip-amber-soft);
      }
      .sip-phone .sip-phone-ai-turn.is-system {
        align-self: stretch;
        max-width: 100%;
        border-style: dashed;
        background: transparent;
        color: var(--sip-muted);
        font-style: italic;
      }
      .sip-phone .sip-phone-ai-turn-role {
        color: var(--sip-muted);
        font-size: 10px;
        font-weight: 700;
        letter-spacing: 0.02em;
      }
      .sip-phone .sip-phone-ai-turn-text {
        min-width: 0;
        overflow-wrap: anywhere;
        white-space: pre-wrap;
      }
      /* 客户记忆弹窗：以「AI 整理」为中心的客户档案工作台，容量、生效状态与参考依据一眼可见。 */
      .sip-phone .sip-phone-ai-memory-backdrop {
        position: absolute;
        inset: 0;
        z-index: 40;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 18px;
        background: rgba(0, 0, 0, 0.52);
        backdrop-filter: blur(8px) saturate(115%);
        animation: sip-ai-memory-fade 0.14s ease-out;
      }
      .sip-phone .sip-phone-ai-memory-dialog {
        display: flex;
        flex-direction: column;
        width: min(720px, 100%);
        max-height: 100%;
        min-height: 0;
        overflow: hidden;
        border: 1px solid var(--sip-line-strong);
        border-radius: 24px;
        background: var(--sip-ink);
        color: var(--sip-text);
        box-shadow: 0 32px 96px rgba(0, 0, 0, 0.48), inset 0 1px 0 color-mix(in srgb, #fff 7%, transparent);
        animation: sip-ai-memory-pop 0.16s ease-out;
      }
      .sip-phone .sip-phone-ai-memory-dialog-head {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 14px;
        flex: 0 0 auto;
        padding: 20px 24px 18px;
        border-bottom: 1px solid var(--sip-line);
        background: radial-gradient(120% 160% at 0% 0%, color-mix(in srgb, var(--sip-amber) 13%, transparent), transparent 58%);
      }
      .sip-phone .sip-phone-ai-memory-dialog-title {
        display: flex;
        align-items: center;
        gap: 12px;
        min-width: 0;
      }
      .sip-phone .sip-phone-ai-memory-avatar {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex: 0 0 auto;
        width: 44px;
        height: 44px;
        border: 1px solid color-mix(in srgb, var(--sip-amber) 35%, var(--sip-line));
        border-radius: 15px;
        background: linear-gradient(145deg, color-mix(in srgb, var(--sip-amber) 22%, var(--sip-surface)), var(--sip-surface));
        color: var(--sip-amber);
        font-size: 18px;
        font-weight: 750;
        line-height: 1;
        box-shadow: inset 0 1px 0 color-mix(in srgb, #fff 8%, transparent);
      }
      .sip-phone .sip-phone-ai-memory-title-copy {
        display: flex;
        flex-direction: column;
        gap: 4px;
        min-width: 0;
      }
      .sip-phone .sip-phone-ai-memory-dialog-head h3 {
        margin: 0;
        color: var(--sip-text);
        font-size: 19px;
        font-weight: 700;
        letter-spacing: -0.01em;
        line-height: 1.3;
        overflow-wrap: anywhere;
      }
      .sip-phone .sip-phone-ai-memory-dialog-title .sip-hint {
        margin: 0;
        font-size: 11.5px;
        line-height: 1.5;
      }
      .sip-phone .sip-phone-ai-memory-dialog-head .sip-phone-icon-btn {
        border-radius: 12px;
      }
      .sip-phone .sip-phone-ai-memory-dialog-body {
        display: flex;
        flex-direction: column;
        gap: 16px;
        flex: 1 1 auto;
        min-height: 0;
        overflow-x: hidden;
        overflow-y: auto;
        overscroll-behavior: contain;
        scrollbar-gutter: stable;
        padding: 18px 24px 20px;
      }
      .sip-phone .sip-phone-ai-memory-hero {
        display: flex;
        flex-direction: column;
        gap: 12px;
        flex: 0 0 auto;
        min-width: 0;
        padding: 16px;
        border: 1px solid color-mix(in srgb, var(--sip-amber) 30%, var(--sip-line));
        border-radius: 16px;
        background: linear-gradient(135deg, color-mix(in srgb, var(--sip-amber) 11%, var(--sip-surface)) 0%, var(--sip-surface) 64%);
      }
      .sip-phone .sip-phone-ai-memory-hero.is-over {
        border-color: color-mix(in srgb, var(--sip-red) 38%, var(--sip-line));
        background: linear-gradient(135deg, color-mix(in srgb, var(--sip-red) 8%, var(--sip-surface)) 0%, var(--sip-surface) 64%);
      }
      .sip-phone .sip-phone-ai-memory-hero-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 12px 16px;
        min-width: 0;
      }
      .sip-phone .sip-phone-ai-memory-hero-copy {
        display: flex;
        flex-direction: column;
        gap: 7px;
        flex: 1 1 250px;
        min-width: 0;
      }
      .sip-phone .sip-phone-ai-memory-kicker {
        display: flex;
        align-items: center;
        gap: 8px;
        color: var(--sip-muted);
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.04em;
      }
      .sip-phone .sip-phone-ai-memory-kicker::before {
        content: '';
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: var(--sip-amber);
        box-shadow: 0 0 0 4px color-mix(in srgb, var(--sip-amber) 16%, transparent);
      }
      .sip-phone .sip-phone-ai-memory-hero.is-over .sip-phone-ai-memory-kicker::before {
        background: var(--sip-red);
        box-shadow: 0 0 0 4px color-mix(in srgb, var(--sip-red) 14%, transparent);
      }
      .sip-phone .sip-phone-ai-memory-stats {
        display: flex;
        align-items: baseline;
        flex-wrap: wrap;
        justify-content: space-between;
        gap: 4px 10px;
        flex: 0 0 auto;
        min-width: 0;
      }
      .sip-phone .sip-phone-ai-memory-stats strong {
        color: var(--sip-text);
        font-size: 13px;
        font-weight: 650;
      }
      .sip-phone .sip-phone-ai-memory-stats span {
        color: var(--sip-muted);
        font-size: 11px;
      }
      .sip-phone .sip-phone-ai-memory-hero.is-over .sip-phone-ai-memory-stats span {
        color: var(--sip-red);
        font-weight: 650;
      }
      .sip-phone .sip-phone-ai-memory-meter {
        position: relative;
        height: 6px;
        overflow: hidden;
        border-radius: 999px;
        background: color-mix(in srgb, var(--sip-muted) 16%, transparent);
      }
      .sip-phone .sip-phone-ai-memory-meter-fill {
        display: block;
        height: 100%;
        min-width: 2px;
        border-radius: inherit;
        background: linear-gradient(90deg, color-mix(in srgb, var(--sip-amber) 70%, var(--sip-surface)), var(--sip-amber));
        transition: width 0.25s ease;
      }
      .sip-phone .sip-phone-ai-memory-hero.is-over .sip-phone-ai-memory-meter-fill {
        background: var(--sip-red);
      }
      .sip-phone .sip-phone-ai-memory-ai-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        flex: 0 0 auto;
        min-height: 36px;
        padding: 8px 14px;
        border: 0;
        border-radius: 11px;
        background: var(--sip-amber);
        color: var(--sip-ink);
        cursor: pointer;
        font: inherit;
        font-size: 12px;
        font-weight: 700;
        white-space: nowrap;
        box-shadow: 0 6px 18px color-mix(in srgb, var(--sip-amber) 22%, transparent);
        transition: transform 0.15s ease, opacity 0.15s ease;
      }
      .sip-phone .sip-phone-ai-memory-ai-btn:hover:not(:disabled) {
        transform: translateY(-1px);
        opacity: 0.92;
      }
      .sip-phone .sip-phone-ai-memory-ai-btn:disabled {
        opacity: 0.45;
        cursor: not-allowed;
        box-shadow: none;
      }
      .sip-phone .sip-phone-ai-memory-ai-btn svg {
        width: 14px;
        height: 14px;
        flex: 0 0 auto;
      }
      .sip-phone .sip-phone-ai-memory-ai-hint {
        margin: 0;
        color: var(--sip-muted);
        font-size: 11.5px;
        line-height: 1.55;
        overflow-wrap: anywhere;
      }
      .sip-phone .sip-phone-ai-memory-hero.is-over .sip-phone-ai-memory-ai-hint {
        color: var(--sip-text);
      }
      .sip-phone .sip-phone-ai-memory-thinking {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 10px 12px;
        border: 1px dashed color-mix(in srgb, var(--sip-amber) 35%, var(--sip-line));
        border-radius: 11px;
        background: color-mix(in srgb, var(--sip-amber) 6%, transparent);
        color: var(--sip-text);
        font-size: 12px;
        line-height: 1.5;
      }
      .sip-phone .sip-phone-ai-memory-spinner {
        width: 14px;
        height: 14px;
        flex: 0 0 auto;
        border: 2px solid color-mix(in srgb, var(--sip-amber) 25%, transparent);
        border-top-color: var(--sip-amber);
        border-radius: 50%;
        animation: sip-ai-memory-spin 0.75s linear infinite;
      }
      .sip-phone .sip-phone-ai-memory-section-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        min-width: 0;
      }
      .sip-phone .sip-phone-ai-memory-section-title {
        margin: 0;
        color: var(--sip-muted);
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.05em;
      }
      .sip-phone .sip-phone-ai-memory-section-count {
        padding: 1px 8px;
        border-radius: 999px;
        background: color-mix(in srgb, var(--sip-muted) 12%, transparent);
        color: var(--sip-muted);
        font-size: 10px;
        font-weight: 650;
        line-height: 1.6;
      }
      .sip-phone .sip-phone-ai-memory-list {
        display: flex;
        flex-direction: column;
        gap: 9px;
        min-width: 0;
      }
      .sip-phone .sip-phone-ai-memory-empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 8px;
        padding: 24px 18px;
        border: 1px dashed var(--sip-line-strong);
        border-radius: 14px;
        background: color-mix(in srgb, var(--sip-surface) 55%, transparent);
        color: var(--sip-muted);
        text-align: center;
        font-size: 12px;
        line-height: 1.6;
      }
      .sip-phone .sip-phone-ai-memory-empty svg {
        width: 22px;
        height: 22px;
        color: var(--sip-amber);
        opacity: 0.8;
      }
      .sip-phone .sip-phone-ai-memory-empty p {
        margin: 0;
        max-width: 380px;
      }
      .sip-phone .sip-phone-ai-memory-item {
        display: flex;
        flex-direction: column;
        gap: 10px;
        min-width: 0;
        padding: 13px 15px;
        border: 1px solid var(--sip-line);
        border-radius: 14px;
        background: var(--sip-surface);
        font-size: 13px;
        line-height: 1.55;
        transition: border-color 0.15s ease, background 0.15s ease;
      }
      .sip-phone .sip-phone-ai-memory-item:hover {
        border-color: color-mix(in srgb, var(--sip-amber) 28%, var(--sip-line));
      }
      .sip-phone .sip-phone-ai-memory-item.is-ai {
        border-color: color-mix(in srgb, var(--sip-amber) 30%, var(--sip-line));
        background: linear-gradient(160deg, color-mix(in srgb, var(--sip-amber) 7%, var(--sip-surface)), var(--sip-surface) 62%);
      }
      .sip-phone .sip-phone-ai-memory-item.is-inactive {
        border-style: dashed;
        background: color-mix(in srgb, var(--sip-surface) 70%, var(--sip-ink));
      }
      .sip-phone .sip-phone-ai-memory-item-head {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px 8px;
        min-width: 0;
      }
      .sip-phone .sip-phone-ai-memory-tag {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        flex: 0 0 auto;
        padding: 2px 8px;
        border: 1px solid color-mix(in srgb, var(--sip-muted) 22%, transparent);
        border-radius: 999px;
        background: color-mix(in srgb, var(--sip-muted) 10%, transparent);
        color: var(--sip-muted);
        font-size: 10px;
        font-weight: 650;
        line-height: 1.6;
        letter-spacing: 0.02em;
      }
      .sip-phone .sip-phone-ai-memory-tag.is-ai {
        border-color: color-mix(in srgb, var(--sip-amber) 30%, transparent);
        background: color-mix(in srgb, var(--sip-amber) 14%, transparent);
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-ai-memory-tag svg {
        width: 11px;
        height: 11px;
      }
      .sip-phone .sip-phone-ai-memory-item-chars {
        color: var(--sip-muted);
        font-size: 10.5px;
        line-height: 1.4;
      }
      .sip-phone .sip-phone-ai-memory-item-head .sip-phone-ai-status {
        margin-left: auto;
        font-size: 10.5px;
      }
      .sip-phone .sip-phone-ai-memory-text {
        min-width: 0;
        overflow-wrap: anywhere;
        white-space: pre-wrap;
        line-height: 1.62;
      }
      .sip-phone .sip-phone-ai-memory-item.is-ai .sip-phone-ai-memory-text {
        line-height: 1.68;
      }
      .sip-phone .sip-phone-ai-memory-item.is-inactive .sip-phone-ai-memory-text {
        color: var(--sip-muted);
      }
      .sip-phone .sip-phone-ai-memory-actions {
        display: flex;
        align-items: center;
        flex: 0 0 auto;
        flex-wrap: wrap;
        gap: 6px;
        padding-top: 2px;
      }
      .sip-phone .sip-phone-ai-memory-actions .sip-phone-secondary-btn {
        padding: 5px 10px;
        border-radius: 8px;
        font-size: 11px;
        line-height: 1.4;
      }
      .sip-phone .sip-phone-ai-memory-undo {
        margin-right: auto;
        padding: 4px 2px;
        border: 0;
        background: transparent;
        color: var(--sip-amber);
        cursor: pointer;
        font: inherit;
        font-size: 11px;
        font-weight: 650;
        line-height: 1.4;
      }
      .sip-phone .sip-phone-ai-memory-undo:hover:not(:disabled) {
        text-decoration: underline;
      }
      .sip-phone .sip-phone-ai-memory-undo:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
      .sip-phone .sip-phone-ai-memory-edit {
        display: flex;
        flex-direction: column;
        gap: 8px;
        min-width: 0;
      }
      .sip-phone .sip-phone-ai-memory-edit .sip-phone-textarea {
        min-height: 72px;
      }
      .sip-phone .sip-phone-ai-memory-edit-actions {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
      }
      .sip-phone .sip-phone-ai-memory-meta {
        color: var(--sip-muted);
        font-size: 10.5px;
        line-height: 1.4;
      }
      .sip-phone .sip-phone-ai-memory-counter {
        margin-left: auto;
        color: var(--sip-muted);
        font-size: 10.5px;
        line-height: 1.4;
      }
      .sip-phone .sip-phone-ai-memory-counter.is-over {
        color: var(--sip-red);
        font-weight: 650;
      }
      .sip-phone .sip-phone-ai-memory-budget {
        margin: 0;
        color: var(--sip-muted);
        font-size: 11.5px;
        line-height: 1.55;
        overflow-wrap: anywhere;
      }
      .sip-phone .sip-phone-ai-memory-refs {
        display: flex;
        flex-direction: column;
        gap: 10px;
        flex: 0 0 auto;
        min-width: 0;
        padding-top: 14px;
        border-top: 1px solid var(--sip-line);
      }
      .sip-phone .sip-phone-ai-memory-refs-toggle {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        width: 100%;
        padding: 0;
        border: 0;
        background: transparent;
        color: var(--sip-muted);
        cursor: pointer;
        font: inherit;
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.03em;
        text-align: left;
      }
      .sip-phone .sip-phone-ai-memory-refs-toggle:hover {
        color: var(--sip-text);
      }
      .sip-phone .sip-phone-ai-memory-refs-chevron {
        color: var(--sip-muted);
        font-size: 12px;
        line-height: 1;
      }
      .sip-phone .sip-phone-ai-memory-refs-body {
        display: flex;
        flex-direction: column;
        gap: 8px;
        min-width: 0;
      }
      .sip-phone .sip-phone-ai-memory-auto-item {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        padding: 9px 11px;
        border: 1px solid var(--sip-line);
        border-radius: 10px;
        background: color-mix(in srgb, var(--sip-muted) 6%, transparent);
        font-size: 11.5px;
        line-height: 1.55;
        overflow-wrap: anywhere;
      }
      .sip-phone .sip-phone-ai-memory-auto-item time {
        color: var(--sip-muted);
        font-size: 10px;
        letter-spacing: 0.02em;
      }
      .sip-phone .sip-phone-ai-memory-preview {
        display: flex;
        flex-direction: column;
        gap: 14px;
        min-width: 0;
      }
      .sip-phone .sip-phone-ai-memory-preview-banner {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 9px 11px;
        border-radius: 10px;
        background: color-mix(in srgb, var(--sip-amber) 12%, transparent);
        color: var(--sip-text);
        font-size: 11.5px;
        line-height: 1.5;
      }
      .sip-phone .sip-phone-ai-memory-preview-banner svg {
        width: 14px;
        height: 14px;
        flex: 0 0 auto;
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-ai-memory-preview-head {
        display: flex;
        align-items: flex-start;
        gap: 11px;
      }
      .sip-phone .sip-phone-ai-memory-preview-orb {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex: 0 0 auto;
        width: 36px;
        height: 36px;
        border: 1px solid color-mix(in srgb, var(--sip-amber) 35%, var(--sip-line));
        border-radius: 12px;
        background: linear-gradient(145deg, color-mix(in srgb, var(--sip-amber) 24%, var(--sip-surface)), var(--sip-surface));
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-ai-memory-preview-orb svg {
        width: 18px;
        height: 18px;
      }
      .sip-phone .sip-phone-ai-memory-preview-copy {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
      }
      .sip-phone .sip-phone-ai-memory-preview-copy h4 {
        margin: 0;
        color: var(--sip-text);
        font-size: 16px;
        font-weight: 700;
        line-height: 1.35;
      }
      .sip-phone .sip-phone-ai-memory-preview-copy p {
        margin: 0;
        color: var(--sip-muted);
        font-size: 11.5px;
        line-height: 1.5;
      }
      .sip-phone .sip-phone-ai-memory-preview-stats {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
      }
      .sip-phone .sip-phone-ai-memory-preview-stat {
        padding: 5px 10px;
        border: 1px solid var(--sip-line);
        border-radius: 9px;
        background: var(--sip-surface);
        color: var(--sip-muted);
        font-size: 11px;
        font-weight: 600;
        line-height: 1.4;
      }
      .sip-phone .sip-phone-ai-memory-preview-stat.is-after {
        border-color: color-mix(in srgb, var(--sip-amber) 35%, var(--sip-line));
        background: color-mix(in srgb, var(--sip-amber) 10%, transparent);
        color: var(--sip-amber);
      }
      .sip-phone .sip-phone-ai-memory-preview-arrow {
        color: var(--sip-muted);
        font-size: 13px;
      }
      .sip-phone .sip-phone-ai-memory-preview-notes {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 11px 13px;
        border: 1px solid color-mix(in srgb, var(--sip-amber) 22%, var(--sip-line));
        border-radius: 12px;
        background: color-mix(in srgb, var(--sip-amber) 5%, transparent);
      }
      .sip-phone .sip-phone-ai-memory-preview-notes-title {
        color: var(--sip-muted);
        font-size: 10.5px;
        font-weight: 700;
        letter-spacing: 0.04em;
      }
      .sip-phone .sip-phone-ai-memory-preview-notes ul {
        display: flex;
        flex-direction: column;
        gap: 4px;
        margin: 0;
        padding: 0;
        list-style: none;
      }
      .sip-phone .sip-phone-ai-memory-preview-notes li {
        position: relative;
        padding-left: 14px;
        color: var(--sip-text);
        font-size: 11.5px;
        line-height: 1.5;
      }
      .sip-phone .sip-phone-ai-memory-preview-notes li::before {
        content: '✓';
        position: absolute;
        left: 0;
        top: 0;
        color: var(--sip-amber);
        font-weight: 700;
      }
      .sip-phone .sip-phone-ai-memory-preview-label {
        color: var(--sip-muted);
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.03em;
      }
      .sip-phone .sip-phone-ai-memory-preview textarea {
        min-height: 230px;
        padding: 12px 14px;
        border-radius: 12px;
        background: var(--sip-surface);
        font-size: 13px;
        line-height: 1.68;
        resize: vertical;
      }
      .sip-phone .sip-phone-ai-memory-preview-over {
        margin: 0;
        color: var(--sip-red);
        font-size: 11px;
        line-height: 1.5;
      }
      .sip-phone .sip-phone-ai-memory-preview-foot {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
        padding-top: 12px;
        border-top: 1px solid var(--sip-line);
      }
      .sip-phone .sip-phone-ai-memory-preview-foot .sip-phone-ai-memory-meta {
        margin-right: auto;
      }
      .sip-phone .sip-phone-ai-memory-composer {
        display: flex;
        flex-direction: column;
        gap: 8px;
        flex: 0 0 auto;
        min-width: 0;
        padding: 16px 24px 20px;
        border-top: 1px solid var(--sip-line);
        background: color-mix(in srgb, var(--sip-surface) 62%, var(--sip-ink));
      }
      .sip-phone .sip-phone-ai-memory-composer textarea {
        min-height: 82px;
        border-radius: 12px;
        line-height: 1.55;
        resize: vertical;
      }
      .sip-phone .sip-phone-ai-memory-composer-foot {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        flex-wrap: wrap;
        gap: 8px 10px;
      }
      .sip-phone .sip-phone-ai-memory-composer-foot .sip-phone-ai-memory-meta {
        margin-right: auto;
      }
      .sip-phone .sip-phone-ai-memory-primary {
        border: 0;
        border-radius: 11px;
        padding: 9px 16px;
        background: var(--sip-amber);
        color: var(--sip-ink);
        cursor: pointer;
        font: inherit;
        font-size: 12px;
        font-weight: 700;
        white-space: nowrap;
        box-shadow: 0 6px 18px color-mix(in srgb, var(--sip-amber) 20%, transparent);
      }
      .sip-phone .sip-phone-ai-memory-primary:hover:not(:disabled) {
        opacity: 0.88;
      }
      .sip-phone .sip-phone-ai-memory-primary:disabled {
        opacity: 0.45;
        cursor: not-allowed;
        box-shadow: none;
      }
      .sip-phone .sip-phone-ai-memory-danger {
        border-color: color-mix(in srgb, var(--sip-red) 55%, var(--sip-line-strong));
        color: var(--sip-red);
      }
      .sip-phone .sip-phone-ai-memory-danger:hover:not(:disabled) {
        border-color: var(--sip-red);
        color: var(--sip-red);
      }
      .sip-phone .sip-phone-ai-memory-dialog button:focus-visible,
      .sip-phone .sip-phone-ai-memory-dialog textarea:focus-visible {
        outline: 2px solid var(--sip-amber);
        outline-offset: 2px;
      }
      @keyframes sip-ai-memory-fade {
        from { opacity: 0; }
        to { opacity: 1; }
      }
      @keyframes sip-ai-memory-pop {
        from { opacity: 0; transform: translateY(8px) scale(0.985); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
      @keyframes sip-ai-memory-spin {
        to { transform: rotate(360deg); }
      }
      @media (max-width: 640px) {
        .sip-phone .sip-phone-ai-memory-backdrop {
          padding: 8px;
        }
        .sip-phone .sip-phone-ai-memory-dialog {
          border-radius: 18px;
        }
        .sip-phone .sip-phone-ai-memory-dialog-head {
          padding: 16px 16px 14px;
        }
        .sip-phone .sip-phone-ai-memory-dialog-body {
          padding: 14px 16px 16px;
        }
        .sip-phone .sip-phone-ai-memory-composer {
          padding: 14px 16px 16px;
        }
        .sip-phone .sip-phone-ai-memory-avatar {
          width: 38px;
          height: 38px;
          border-radius: 12px;
        }
        .sip-phone .sip-phone-ai-memory-ai-btn {
          flex: 1 1 100%;
        }
      }
      .sip-phone .sip-phone-bubbles {
        display: flex;
        flex-direction: column;
        gap: 10px;
        min-width: 0;
        max-height: 52vh;
        overflow: auto;
        overflow-x: hidden;
        overscroll-behavior: contain;
        padding: 4px 0;
      }
      .sip-phone .sip-phone-bubble {
        max-width: 78%;
        min-width: 0;
        padding: 9px 13px;
        border-radius: 16px;
        font-size: 13px;
        line-height: 1.5;
        overflow-wrap: anywhere;
        white-space: pre-wrap;
      }
      .sip-phone .sip-phone-bubble.in {
        align-self: flex-start;
        border: 1px solid var(--sip-line);
        border-bottom-left-radius: 4px;
        background: var(--sip-surface);
        color: var(--sip-text);
      }
      .sip-phone .sip-phone-bubble.in.unread {
        border-color: color-mix(in srgb, var(--sip-amber) 55%, var(--sip-line));
        border-left: 3px solid var(--sip-amber);
        background: color-mix(in srgb, var(--sip-amber) 10%, var(--sip-surface));
        font-weight: 600;
      }
      .sip-phone-bubble-unread {
        display: block;
        width: fit-content;
        margin-bottom: 4px;
        padding: 1px 6px;
        border-radius: 999px;
        background: var(--sip-amber);
        color: var(--sip-ink);
        font-size: 9px;
        font-weight: 700;
        line-height: 1.5;
      }
      .sip-phone .sip-phone-bubble.out {
        align-self: flex-end;
        border: 1px solid color-mix(in srgb, var(--sip-amber) 35%, var(--sip-line));
        border-bottom-right-radius: 4px;
        background: var(--sip-amber-soft);
        color: var(--sip-text);
      }
      .sip-phone .sip-phone-bubble-time {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        margin-top: 3px;
        color: var(--sip-muted);
        font-size: 10px;
      }
      .sip-phone .sip-phone-bubble-status {
        padding: 0 5px;
        border-radius: 999px;
        background: color-mix(in srgb, var(--sip-muted) 14%, transparent);
        color: var(--sip-muted);
        font-size: 9px;
        line-height: 1.6;
      }
      .sip-phone .sip-phone-bubble-status.failed {
        background: color-mix(in srgb, var(--sip-red) 16%, transparent);
        color: var(--sip-red);
      }
      .sip-phone .sip-phone-bubble-reason {
        display: block;
        margin-top: 2px;
        color: var(--sip-red);
        font-size: 10px;
        overflow-wrap: anywhere;
      }
      .sip-phone .sip-phone-composer {
        display: flex;
        flex-direction: column;
        gap: 8px;
        min-width: 0;
        padding-top: 10px;
        border-top: 1px solid var(--sip-line);
      }
      .sip-phone .sip-phone-composer-row {
        display: flex;
        flex-wrap: wrap;
        align-items: flex-end;
        gap: 8px;
        min-width: 0;
      }
      .sip-phone .sip-phone-composer-row textarea {
        flex: 1 1 180px;
        min-width: 0;
        min-height: 54px;
      }
      .sip-phone .sip-phone-composer-row .sip-phone-call-btn {
        flex: 0 0 auto;
        max-width: 100%;
      }
      .sip-phone .sip-message {
        margin: 0;
        padding: 10px 12px;
        border: 1px solid var(--sip-line);
        border-radius: 12px;
        background: var(--sip-surface);
        color: var(--sip-text);
      }
      .sip-phone .sip-message.sip-error {
        border-color: color-mix(in srgb, var(--sip-red) 40%, transparent);
        color: var(--sip-red);
      }
      .sip-phone .sip-hint,
      .sip-phone .sip-empty {
        color: var(--sip-muted);
      }
      .sip-phone .sip-call-log-text {
        margin: 0;
        color: var(--sip-text);
        font-size: 12px;
        line-height: 1.5;
        overflow-wrap: anywhere;
      }
      /* 分批列表底部的“加载更多”：放在滚动容器外/列表尾部，不挤压页签和操作区。 */
      .sip-phone .sip-phone-list-foot {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: center;
        gap: 8px 12px;
        min-width: 0;
        padding: 10px 4px 2px;
      }
      .sip-phone .sip-phone-list-foot .sip-hint {
        margin: 0;
        font-size: 11px;
      }
      .sip-phone .sip-phone-chip-more {
        border-style: dashed;
        color: var(--sip-muted);
      }
      .sip-phone .sip-call-log-label {
        color: var(--sip-muted);
        font-weight: 600;
      }
      .sip-phone .sip-phone-toasts {
        position: fixed;
        right: 24px;
        bottom: 24px;
        z-index: 1000;
        display: flex;
        flex-direction: column;
        gap: 8px;
        width: min(420px, calc(100vw - 32px));
        max-width: calc(100vw - 32px);
        pointer-events: none;
      }
      .sip-phone .sip-phone-toast {
        display: flex;
        align-items: flex-start;
        gap: 10px;
        pointer-events: auto;
        padding: 12px 14px;
        border: 1px solid var(--sip-line-strong);
        border-left: 3px solid var(--sip-amber);
        border-radius: 12px;
        background: var(--dsw-alias-bg-layer-1);
        color: var(--sip-text);
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.18);
        font-size: 13px;
        line-height: 1.45;
        animation: sip-toast-in 0.18s ease-out;
      }
      .sip-phone .sip-phone-toast.error {
        border-left-color: var(--sip-red);
      }
      .sip-phone .sip-phone-toast.success {
        border-left-color: var(--sip-green);
      }
      .sip-phone .sip-phone-toast-text {
        flex: 1;
        min-width: 0;
        overflow-wrap: anywhere;
      }
      .sip-phone .sip-phone-toast-close {
        flex-shrink: 0;
        padding: 0 2px;
        border: 0;
        background: transparent;
        color: var(--sip-muted);
        cursor: pointer;
        font-size: 16px;
        line-height: 1;
      }
      .sip-phone .sip-phone-toast-close:hover {
        color: var(--sip-text);
      }
      @keyframes sip-toast-in {
        from {
          opacity: 0;
          transform: translateY(6px);
        }
        to {
          opacity: 1;
          transform: none;
        }
      }
      @media (max-width: 960px) {
        .sip-phone .sip-phone-ai-layout {
          grid-template-columns: minmax(180px, 230px) minmax(0, 1fr);
          gap: 12px;
        }
      }
      @media (max-width: 760px) {
        .sip-phone .sip-phone-grid,
        .sip-phone .sip-phone-msg-layout {
          grid-template-columns: 1fr;
        }
        /* 窄屏堆叠时左列限高，右列占满剩余高度，输入区仍在底部可见。 */
        .sip-phone .sip-phone-body-messages .sip-phone-msg-layout {
          grid-template-rows: minmax(0, auto) minmax(0, 1fr);
        }
        .sip-phone .sip-phone-body-messages .sip-phone-msg-layout > .sip-phone-card:first-child {
          max-height: 28vh;
        }
        .sip-phone .sip-phone-hero {
          align-items: flex-start;
          flex-direction: column;
        }
        /* 窄屏改为整页滚动：会话列表限高自滚，详情随页面自然展开。 */
        .sip-phone .sip-phone-body-ai {
          overflow-y: auto;
        }
        .sip-phone .sip-phone-ai-layout {
          display: flex;
          flex: 0 0 auto;
          flex-direction: column;
          gap: 12px;
        }
        .sip-phone .sip-phone-ai-list-pane {
          flex: 0 0 auto;
          max-height: 44vh;
        }
        .sip-phone .sip-phone-ai-detail {
          flex: 0 0 auto;
        }
        .sip-phone .sip-phone-ai-scroll {
          overflow: visible;
          max-height: none;
        }
        .sip-phone .sip-phone-ai-turns {
          max-height: 50vh;
        }
      }
      @media (max-width: 480px) {
        .sip-phone {
          padding: 16px;
        }
        .sip-phone .sip-phone-ai-memory-backdrop {
          padding: 12px;
        }
        .sip-phone .sip-phone-ai-memory-dialog-head,
        .sip-phone .sip-phone-ai-memory-dialog-body,
        .sip-phone .sip-phone-ai-memory-composer {
          padding-left: 14px;
          padding-right: 14px;
        }
        .sip-phone .sip-phone-key {
          width: 58px;
          height: 58px;
        }
        .sip-phone .sip-phone-toasts {
          right: 12px;
          bottom: 12px;
          width: calc(100vw - 24px);
          max-width: calc(100vw - 24px);
        }
      }
      @media (prefers-reduced-motion: reduce) {
        .sip-phone .sip-phone-ringing {
          animation: none;
        }
        .sip-phone .sip-phone-toast {
          animation: none;
        }
        .sip-phone .sip-phone-ai-memory-backdrop,
        .sip-phone .sip-phone-ai-memory-dialog {
          animation: none;
        }
        .sip-phone .sip-phone-key {
          transition: none;
        }
      }
      @media (max-width: 620px) {
        .sip-notify-config .sip-recipient-row {
          grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
        }
        .sip-notify-config .sip-remove {
          grid-column: 1 / -1;
          justify-self: start;
        }
      }
    `;
