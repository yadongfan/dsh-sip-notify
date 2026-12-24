    const GLOBAL_CALL_STYLE = `
      .sip-global-layer {
        position: fixed;
        inset: 0;
        z-index: 2147483000;
        pointer-events: none;
        font-family: inherit;
      }
      .sip-global-backdrop {
        position: absolute;
        inset: 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: flex-start;
        gap: 12px;
        padding: max(72px, calc(var(--dsh-frame-overlay-top, 20px) + 44px)) 16px 24px;
        overflow-y: auto;
        background: rgba(0, 0, 0, 0.46);
        backdrop-filter: blur(3px);
        pointer-events: auto;
      }
      .sip-global-ring {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 10px;
        width: min(420px, 100%);
        padding: 26px 24px 22px;
        border: 1px solid var(--dsw-alias-border-l2, #3a3a3a);
        border-radius: 22px;
        background: var(--dsw-alias-bg-layer-1, #1f1f1f);
        color: var(--dsw-alias-label-primary, #f5f5f5);
        box-shadow: 0 24px 80px rgba(0, 0, 0, 0.45);
        text-align: center;
        animation: sip-global-pop 0.2s ease-out;
      }
      .sip-global-ring-icon {
        position: relative;
        display: grid;
        place-items: center;
        width: 64px;
        height: 64px;
        margin-bottom: 4px;
        border-radius: 50%;
        background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4f8cff) 16%, transparent);
        color: var(--dsw-alias-brand-primary, #4f8cff);
      }
      .sip-global-ring-icon::after {
        content: '';
        position: absolute;
        inset: -8px;
        border: 2px solid var(--dsw-alias-brand-primary, #4f8cff);
        border-radius: 50%;
        opacity: 0.4;
        animation: sip-global-pulse 1.4s ease-out infinite;
      }
      .sip-global-eyebrow {
        color: var(--dsw-alias-brand-primary, #4f8cff);
        font-size: 12px;
        font-weight: 700;
        letter-spacing: 0.12em;
      }
      .sip-global-caller {
        margin: 0;
        max-width: 100%;
        overflow-wrap: anywhere;
        font-size: 24px;
        line-height: 1.25;
      }
      .sip-global-sub {
        margin: 0;
        color: var(--dsw-alias-label-secondary, #a3a3a3);
        font-size: 13px;
        line-height: 1.5;
        overflow-wrap: anywhere;
      }
      .sip-global-actions {
        display: flex;
        flex-wrap: wrap;
        justify-content: center;
        gap: 10px;
        width: 100%;
        margin-top: 12px;
      }
      .sip-global-btn {
        appearance: none;
        padding: 11px 18px;
        border: 1px solid var(--dsw-alias-border-l2, #3a3a3a);
        border-radius: 999px;
        background: transparent;
        color: var(--dsw-alias-label-primary, #f5f5f5);
        cursor: pointer;
        font: inherit;
        font-size: 14px;
        font-weight: 600;
        white-space: nowrap;
      }
      .sip-global-btn:hover:not(:disabled) {
        border-color: var(--dsw-alias-label-secondary, #a3a3a3);
      }
      .sip-global-btn:disabled {
        opacity: 0.55;
        cursor: default;
      }
      .sip-global-btn.primary {
        border-color: transparent;
        background: var(--dsw-alias-state-success-primary, #16a34a);
        color: #ffffff;
      }
      .sip-global-btn.danger {
        border-color: var(--dsw-alias-state-error-primary, #ef4444);
        color: var(--dsw-alias-state-error-primary, #ef4444);
      }
      .sip-global-btn.small {
        padding: 7px 12px;
        font-size: 12px;
      }
      .sip-global-error {
        margin: 2px 0 0;
        color: var(--dsw-alias-state-error-primary, #ef4444);
        font-size: 12px;
        line-height: 1.4;
        overflow-wrap: anywhere;
      }
      .sip-global-active {
        position: fixed;
        left: 50%;
        bottom: 24px;
        z-index: 2147483001;
        display: flex;
        align-items: center;
        gap: 12px;
        max-width: calc(100vw - 24px);
        padding: 10px 14px;
        border: 1px solid var(--dsw-alias-border-l2, #3a3a3a);
        border-radius: 999px;
        background: var(--dsw-alias-bg-layer-1, #1f1f1f);
        color: var(--dsw-alias-label-primary, #f5f5f5);
        box-shadow: 0 12px 36px rgba(0, 0, 0, 0.28);
        transform: translateX(-50%);
        pointer-events: auto;
      }
      .sip-global-active-dot {
        flex-shrink: 0;
        width: 9px;
        height: 9px;
        border-radius: 50%;
        background: var(--dsw-alias-state-success-primary, #16a34a);
        box-shadow: 0 0 0 4px color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 18%, transparent);
      }
      .sip-global-active-text {
        display: flex;
        flex-direction: column;
        min-width: 0;
        line-height: 1.25;
      }
      .sip-global-active-text strong {
        max-width: 180px;
        overflow: hidden;
        font-size: 13px;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sip-global-active-text span {
        color: var(--dsw-alias-label-secondary, #a3a3a3);
        font-size: 11px;
      }
      .sip-global-error-toast {
        position: fixed;
        left: 50%;
        bottom: 86px;
        z-index: 2147483002;
        max-width: min(420px, calc(100vw - 32px));
        padding: 9px 14px;
        border: 1px solid var(--dsw-alias-border-l2, #3a3a3a);
        border-left: 3px solid var(--dsw-alias-state-error-primary, #ef4444);
        border-radius: 12px;
        background: var(--dsw-alias-bg-layer-1, #1f1f1f);
        color: var(--dsw-alias-label-primary, #f5f5f5);
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.28);
        font-size: 12px;
        line-height: 1.4;
        overflow-wrap: anywhere;
        transform: translateX(-50%);
        pointer-events: auto;
      }
      .sip-global-topstack {
        /* 固定在顶部居中：右上角是宿主窗口的关闭/窗口控件区，放那里会互相遮挡。 */
        position: fixed;
        top: 16px;
        left: 50%;
        z-index: 2147483003;
        display: flex;
        flex-direction: column;
        gap: 8px;
        width: min(340px, calc(100vw - 32px));
        transform: translateX(-50%);
        pointer-events: none;
      }
      .sip-global-backdrop .sip-global-topstack {
        /* 振铃弹窗可见时通知并入遮罩列排在弹窗下方，避免顶部居中后盖住弹窗与接听按钮。 */
        position: static;
        flex: 0 0 auto;
        width: min(340px, 100%);
        transform: none;
        pointer-events: auto;
      }
      .sip-global-sms-notices {
        display: flex;
        flex-direction: column;
        gap: 8px;
        pointer-events: auto;
      }
      .sip-global-ai-notices {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .sip-global-ai-notice {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        padding: 10px 10px 10px 12px;
        border: 1px solid var(--dsw-alias-border-l2, #3a3a3a);
        border-left: 3px solid var(--dsw-alias-state-success-primary, #16a34a);
        border-radius: 12px;
        background: var(--dsw-alias-bg-layer-1, #1f1f1f);
        color: var(--dsw-alias-label-primary, #f5f5f5);
        box-shadow: 0 12px 36px rgba(0, 0, 0, 0.32);
        animation: sip-global-pop 0.2s ease-out;
        pointer-events: auto;
      }
      .sip-global-ai-notice.pending {
        border-left-color: var(--dsw-alias-brand-primary, #4f8cff);
      }
      .sip-global-ai-notice-body {
        display: flex;
        flex: 1 1 auto;
        flex-direction: column;
        gap: 3px;
        min-width: 0;
      }
      .sip-global-ai-notice-body strong {
        color: var(--dsw-alias-state-success-primary, #16a34a);
        font-size: 12px;
        font-weight: 700;
        letter-spacing: 0.04em;
        overflow-wrap: anywhere;
      }
      .sip-global-ai-notice.pending .sip-global-ai-notice-body strong {
        color: var(--dsw-alias-brand-primary, #4f8cff);
      }
      .sip-global-ai-notice-body span {
        color: var(--dsw-alias-label-secondary, #a3a3a3);
        font-size: 13px;
        line-height: 1.45;
        overflow-wrap: anywhere;
      }
      .sip-global-sms-notice {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        padding: 10px 10px 10px 12px;
        border: 1px solid var(--dsw-alias-border-l2, #3a3a3a);
        border-left: 3px solid var(--dsw-alias-brand-primary, #4f8cff);
        border-radius: 12px;
        background: var(--dsw-alias-bg-layer-1, #1f1f1f);
        color: var(--dsw-alias-label-primary, #f5f5f5);
        box-shadow: 0 12px 36px rgba(0, 0, 0, 0.32);
        animation: sip-global-pop 0.2s ease-out;
      }
      .sip-global-sms-notice-open {
        display: flex;
        flex: 1 1 auto;
        flex-direction: column;
        gap: 3px;
        min-width: 0;
        padding: 0;
        border: 0;
        background: transparent;
        color: inherit;
        cursor: pointer;
        font: inherit;
        text-align: left;
      }
      .sip-global-sms-notice-title {
        color: var(--dsw-alias-brand-primary, #4f8cff);
        font-size: 12px;
        font-weight: 700;
        letter-spacing: 0.04em;
        overflow-wrap: anywhere;
      }
      .sip-global-sms-notice-text {
        display: -webkit-box;
        overflow: hidden;
        color: var(--dsw-alias-label-secondary, #a3a3a3);
        font-size: 13px;
        line-height: 1.45;
        overflow-wrap: anywhere;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
      }
      .sip-global-sms-notice-close,
      .sip-global-ai-notice-close {
        flex: 0 0 auto;
        width: 24px;
        height: 24px;
        padding: 0;
        border: 0;
        border-radius: 999px;
        background: transparent;
        color: var(--dsw-alias-label-secondary, #a3a3a3);
        cursor: pointer;
        font-size: 16px;
        line-height: 24px;
        text-align: center;
      }
      .sip-global-sms-notice-close:hover,
      .sip-global-ai-notice-close:hover {
        background: rgba(127, 127, 127, 0.18);
        color: var(--dsw-alias-label-primary, #f5f5f5);
      }
      .sip-global-missed {
        display: flex;
        flex-direction: column;
        gap: 8px;
        width: 100%;
        padding: 12px 14px;
        border: 1px solid var(--dsw-alias-border-l2, #3a3a3a);
        border-left: 3px solid var(--dsw-alias-state-warning-primary, #d97706);
        border-radius: 12px;
        background: var(--dsw-alias-bg-layer-1, #1f1f1f);
        color: var(--dsw-alias-label-primary, #f5f5f5);
        box-shadow: 0 12px 36px rgba(0, 0, 0, 0.32);
        pointer-events: auto;
      }
      .sip-global-missed-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }
      .sip-global-missed-title {
        color: var(--dsw-alias-state-warning-primary, #d97706);
        font-size: 12px;
        font-weight: 700;
        letter-spacing: 0.08em;
      }
      .sip-global-missed-count {
        color: var(--dsw-alias-label-secondary, #a3a3a3);
        font-size: 11px;
      }
      .sip-global-missed-item {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
      }
      .sip-global-missed-item strong {
        overflow: hidden;
        font-size: 15px;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sip-global-missed-item span {
        color: var(--dsw-alias-label-secondary, #a3a3a3);
        font-size: 12px;
        overflow-wrap: anywhere;
      }
      .sip-global-missed-actions {
        display: flex;
        justify-content: flex-end;
      }
      @keyframes sip-global-pulse {
        from {
          transform: scale(0.9);
          opacity: 0.55;
        }
        to {
          transform: scale(1.25);
          opacity: 0;
        }
      }
      @keyframes sip-global-pop {
        from {
          opacity: 0;
          transform: translateY(-10px) scale(0.98);
        }
        to {
          opacity: 1;
          transform: none;
        }
      }
      @media (max-width: 520px) {
        .sip-global-backdrop {
          padding-top: 56px;
        }
        .sip-global-ring {
          padding: 22px 16px 18px;
        }
      }
      @media (prefers-reduced-motion: reduce) {
        .sip-global-ring,
        .sip-global-sms-notice,
        .sip-global-ring-icon::after {
          animation: none;
        }
      }
    `;
