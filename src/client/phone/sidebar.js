    // ── 侧栏入口提醒角标 ────────────────────────────────────────
    // 左侧 SIP 通话入口位于根作用域侧栏，与主面板/全局来电层不在同一组件
    // 树里：轮询方每次拿到有效 /state 快照后把未接来电、短信列表与当前模式
    // 同步到这里，角标结合 smsReadStore 的未读集合判断是否显示红点，入口图标
    // 与标题后的模式状态据此切换。快照对象只在可见状态变化时替换，React 的
    // useState 据此跳过无变化的重渲染。
    const sidebarBadgeStore = (() => {
      let missed = false;
      let messages = [];
      let aiPending = false;
      let mode = null;
      let snapshot = { missed: false, unread: false, ai: false, mode: null };
      const listeners = new Set();
      const compute = () => {
        const unread = messages.some((message) => smsReadStore.isUnread(message));
        if (snapshot.missed !== missed || snapshot.unread !== unread || snapshot.ai !== aiPending
          || snapshot.mode !== mode) {
          snapshot = { missed, unread, ai: aiPending, mode };
        }
        return snapshot;
      };
      const emit = () => {
        for (const listener of [...listeners]) {
          try {
            listener();
          } catch {
            // 单个订阅者异常不能中断其他视图刷新。
          }
        }
      };
      return {
        setPhoneState(state) {
          const nextMissed = Array.isArray(state?.missed) && state.missed.length > 0;
          const nextMessages = Array.isArray(state?.messages) ? state.messages : [];
          const previous = snapshot;
          missed = nextMissed;
          messages = nextMessages;
          aiPending = Number(state?.aiUnread) > 0;
          // 老快照或测试夹具可能不带模式字段，缺省时保留上一次已知模式。
          if (typeof state?.aiModeEnabled === 'boolean') {
            mode = state.aiModeEnabled ? 'ai' : 'softphone';
          }
          compute();
          if (snapshot !== previous) {
            emit();
          }
        },
        getSnapshot() {
          return compute();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      };
    })();

    /**
     * 左侧导航的 SIP 通话入口图标；使用内联 SVG，不依赖 DSH 内部 primitives。
     * 图标订阅侧栏状态里的当前模式：AI 模式画成“听筒 + 星芒”，实时通话保持
     * 原“听筒 + 声波”，这样收起侧栏后也能一眼分辨当前模式。
     * @param {{ size?: number }} props 侧栏请求的图标边长。
     * @returns {object} React 元素。
     */
    function SipCallPanelIcon({ size }) {
      const edge = size || 16;
      const [mode, setMode] = useState(() => sidebarBadgeStore.getSnapshot().mode);
      useEffect(() => {
        const sync = () => setMode(sidebarBadgeStore.getSnapshot().mode);
        // 挂载时同步一次，覆盖轮询先于图标挂载写入状态的时序。
        sync();
        return sidebarBadgeStore.subscribe(sync);
      }, []);
      const ai = mode === 'ai';
      const iconProps = {
        width: edge,
        height: edge,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        className: `sip-sidebar-icon${ai ? ' sip-sidebar-icon-ai' : ''}`,
        'aria-hidden': 'true',
      };
      if (ai) {
        return h('svg', iconProps,
          h('path', { d: 'M5 5.6h2.8l1.3 3.3-1.7 1.2a10 10 0 0 0 5.1 5.1l1.2-1.7 3.3 1.3v2.8a1.7 1.7 0 0 1-1.9 1.7A13.6 13.6 0 0 1 3.3 7.5 1.7 1.7 0 0 1 5 5.6Z' }),
          h('path', {
            d: 'M17.8 2.8l1 2.4 2.4 1-2.4 1-1 2.4-1-2.4-2.4-1 2.4-1 1-2.4Z',
            fill: 'var(--dsw-alias-brand-primary, #2563eb)',
            stroke: 'none',
          }));
      }
      return h('svg', iconProps,
        h('path', { d: 'M6.6 3.5h3l1.5 4-2 1.5a12 12 0 0 0 6 6l1.5-2 4 1.5v3a2 2 0 0 1-2.2 2A17 17 0 0 1 4.5 5.7 2 2 0 0 1 6.6 3.5Z' }),
        h('path', { d: 'M14.5 3.5a6 6 0 0 1 6 6' }),
        h('path', { d: 'M14.5 7a2.5 2.5 0 0 1 2.5 2.5' }));
    }

    // 宿主把 `sidebar.panellist.trailing` 的容器默认推到行尾（margin-left:auto，
    // 悬停时还要让位给取消固定按钮），整行视觉重心因此落在角标上。这里用宿主
    // 渲染器暴露的稳定 data-slot 锚点，只对展开态带 `sip-sidebar-badge-wide`
    // 的角标把外层容器收回标题文字后的文档流并保持可见；收起态不命中，仍由
    // 宿主把红点叠在图标右上角。选择器比宿主行尾/悬停规则更具体，不依赖哈希类名。
    const SIDEBAR_BADGE_STYLE = `
      span:has(> [data-slot-factory="sidebar.panel.trailing"] [data-slot="sidebar.panellist.trailing"] .sip-sidebar-badge.sip-sidebar-badge-wide) {
        margin-left: 0;
        min-width: 0;
        justify-content: flex-start;
        opacity: 1;
      }
    `;

    /**
     * 左侧 SIP 通话入口的状态角标：展开态在标题文字后紧跟弱化的模式状态
     * （与模式同色的小圆点 + 小号弱化文字，不用整块底色药丸），存在未接来电、
     * 未读入站短信或未查看的 AI 会话时再叠加小红点。收起态只保留红点（模式
     * 已由图标形状表达），由宿主叠在图标右上角，避免小标签遮挡图标。
     * 内容不可交互，视觉隐藏文字供读屏器朗读。
     * @param {{ t?: (key: string) => string, wide?: boolean }} props 插槽注入的翻译函数与展开态标记。
     * @returns {object|null} React 元素；没有提醒且没有可显示的模式信息时为 null。
     */
    function SipSidebarBadge(props) {
      const t = typeof props.t === 'function'
        ? props.t
        : (key) => zh[key] || key;
      const [badge, setBadge] = useState(() => sidebarBadgeStore.getSnapshot());
      useEffect(() => {
        const sync = () => setBadge(sidebarBadgeStore.getSnapshot());
        // 挂载时同步一次，覆盖轮询先于角标挂载写入状态的时序；随后同时订阅
        // 轮询快照与已读集合，查看短信后红点无需等下一次轮询即可消失。
        sync();
        const offBadge = sidebarBadgeStore.subscribe(sync);
        const offSmsRead = smsReadStore.subscribe(sync);
        return () => {
          offBadge();
          offSmsRead();
        };
      }, []);
      const hasAlert = badge.missed || badge.unread || badge.ai;
      const mode = badge.mode === 'ai' || badge.mode === 'softphone' ? badge.mode : null;
      const collapsed = props.wide === false;
      // 收起态没有提醒时不渲染任何节点，保持原有行为（模式由图标本身表达）。
      if (!hasAlert && !(mode && !collapsed)) {
        return null;
      }
      const modeColor = mode === 'ai'
        ? 'var(--dsw-alias-brand-primary, #2563eb)'
        : 'var(--dsw-alias-state-success-primary, #16a34a)';
      const modeText = mode === 'ai' ? t('phoneBadgeModeAi') : mode === 'softphone' ? t('phoneBadgeModeSoft') : '';
      const alertText = t('phoneBadgeUnseen');
      const labelText = hasAlert
        ? (modeText ? `${alertText}；${modeText}` : alertText)
        : modeText;
      return h('span', {
        className: `sip-sidebar-badge${collapsed ? '' : ' sip-sidebar-badge-wide'}${mode ? ` mode-${mode}` : ''}`,
        style: { display: 'inline-flex', alignItems: 'center', gap: 4 },
      },
        h('style', null, SIDEBAR_BADGE_STYLE),
        mode && !collapsed
          ? h('span', {
            className: `sip-sidebar-mode-pill ${mode}`,
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3,
              padding: 0,
              border: 0,
              background: 'transparent',
              fontSize: 10,
              fontWeight: 500,
              lineHeight: '14px',
              whiteSpace: 'nowrap',
              // 弱化文字、让颜色只由前面的小圆点承担，避免抢走标题的注意力。
              color: 'inherit',
              opacity: 0.9,
            },
            'aria-hidden': 'true',
          },
            h('span', {
              style: {
                display: 'block',
                flex: 'none',
                width: 5,
                height: 5,
                borderRadius: '999px',
                background: modeColor,
              },
            }),
            // 侧栏角标只保留最短的模式字样（AI / 实时），完整名称留给读屏文案与拨号页。
            mode === 'ai' ? t('phoneBadgeShortAi') : t('phoneBadgeShortSoft'))
          : null,
        hasAlert
          ? h('span', {
            className: 'sip-sidebar-badge-dot',
            style: {
              display: 'block',
              flex: 'none',
              width: 6,
              height: 6,
              borderRadius: '999px',
              background: 'var(--dsw-alias-state-error-primary, #ef4444)',
            },
            'aria-hidden': 'true',
          })
          : null,
        h('span', {
          className: 'sip-sidebar-badge-label',
          style: {
            position: 'absolute',
            width: 1,
            height: 1,
            padding: 0,
            margin: -1,
            overflow: 'hidden',
            clip: 'rect(0 0 0 0)',
            whiteSpace: 'nowrap',
            border: 0,
          },
        }, labelText));
    }

    /**
     * 拨号盘“删除末位”图标：统一用 SVG 描边，避免系统字体把 ⌫ 渲染成
     * 粗细、大小和基线都不一致的字符；路径与设置图标的 1.8 描边保持一致。
     * @returns {object} React 元素。
     */
    function PhoneBackspaceIcon() {
      return h('svg', {
        width: 20,
        height: 20,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        h('path', { d: 'M9.5 5.5H19a2.5 2.5 0 0 1 2.5 2.5v8a2.5 2.5 0 0 1-2.5 2.5H9.5L3 12l6.5-6.5Z' }),
        h('path', { d: 'm13 9.5 5 5' }),
        h('path', { d: 'm18 9.5-5 5' }));
    }
