    // 客户端插件入口：注册双语文案、配置表单、左侧入口与拨打记录面板。
    return {
      inject: ['slots', 'locale'],
      /**
        * 向 DSH 客户端注册 locale 词典、`plugins.row.config` 表单插槽，
        * 以及 `sidebar.panellist` / `main` 的 SIP 通话入口与记录面板、
        * `sidebar.panellist.trailing` 的模式标签与状态点角标（有未接来电/未读短信时变红）。
       * 所有注册都包在 ctx.effect 中，插件卸载/重载时由 DSH 执行清理。
       * @param {object} ctx DSH 客户端插件上下文（需要 slots、locale、effect）。
       * @returns {void}
       */
      apply(ctx) {
        const t = typeof ctx.locale.bind === 'function'
          ? ctx.locale.bind(NS)
          : (key) => zh[key] || key;
        // 配置表单服务由 dsh-client-ui-settings 提供，可能晚于本插件就绪；
        // 用一个可订阅的桥让内嵌设置视图在服务就绪后自动刷新。
        const configFormsListeners = new Set();
        let configFormsService = null;
        const notifyConfigForms = () => {
          for (const listener of Array.from(configFormsListeners)) {
            try {
              listener();
            } catch {
              // 单个视图刷新失败不影响其他视图。
            }
          }
        };
        const configFormsBridge = {
          get: () => configFormsService,
          subscribe: (listener) => {
            configFormsListeners.add(listener);
            return () => { configFormsListeners.delete(listener); };
          },
        };
        const adoptConfigForms = (service) => {
          if (!service) {
            return;
          }
          configFormsService = service;
          notifyConfigForms();
        };
        // 不直接读 ctx.configForms：它不在本插件的 inject 列表里，Cordis 会抛
        // `cannot get property "configForms" without inject` 并让整页同步失败。
        // 正常路径由下方的 ctx.inject 回调接管；只有上下文缺少 inject 时才退回 ctx.get。
        if (typeof ctx.inject !== 'function' && typeof ctx.get === 'function') {
          adoptConfigForms(ctx.get('configForms') || null);
        }
        // 设置图标通过 DSH 的 pluginNavigation 打开本插件配置页；服务由
        // 插件管理器提供，可能晚于本插件就绪，所以用稳定包装函数延迟解析。
        let openSettingsHandler = null;
        const openSettings = () => {
          if (typeof openSettingsHandler !== 'function') {
            return false;
          }
          openSettingsHandler();
          return true;
        };
        // 短信通知点击后要切到 main 的 sip-notify 面板；layout 服务由
        // dsh-client-ui-layout 提供，可能晚于本插件就绪，因此同样延迟解析。
        let selectSmsPanelHandler = null;
        const openSmsThread = (peer) => {
          smsPanelBridge.request(peer);
          if (typeof selectSmsPanelHandler !== 'function') {
            return false;
          }
          try {
            selectSmsPanelHandler();
            return true;
          } catch {
            return false;
          }
        };
        if (typeof ctx.inject === 'function') {
          ctx.inject(['layout'], (scope) => {
            const layout = scope.layout
              || (typeof scope.get === 'function' ? scope.get('layout') : null);
            if (!layout || typeof layout.selectPanel !== 'function') {
              return;
            }
            selectSmsPanelHandler = () => layout.selectPanel('sip-notify');
          });
          ctx.inject(['pluginNavigation'], (scope) => {
            const navigation = scope.pluginNavigation
              || (typeof scope.get === 'function' ? scope.get('pluginNavigation') : null);
            if (!navigation) {
              return;
            }
            openSettingsHandler = () => {
              if (typeof navigation.openBundle === 'function') {
                navigation.openBundle('@local/dsh-sip-notify');
                return;
              }
              if (typeof navigation.openItem === 'function') {
                navigation.openItem('sip-notify');
              }
            };
          });
          ctx.inject(['configForms'], (scope) => {
            adoptConfigForms(scope.configForms
              || (typeof scope.get === 'function' ? scope.get('configForms') : null));
          });
        }
        // 词典与插槽均通过 ctx.effect 注册，卸载时自动撤销对应注册。
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'sip-notify: locale');
        ctx.effect(() => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_KEY,
          locale: NS,
        }, SipNotifyConfigForm)), 'sip-notify: config page');
        // 原生设置弹层里的「SIP 设置」分区：与软电话面板、插件页共用同一套分类表单。
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: CONFIG_ENTRY_ID,
          order: 60,
          locale: NS,
          label: () => t('phoneSettings'),
          inject: () => ({ bridge: configFormsBridge, onOpenPluginPage: openSettings, t }),
        }, SipNotifyConfigHost)), 'sip-notify: settings section');
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'sip-notify',
          order: 20,
          locale: NS,
          label: () => t('panel'),
        }, SipCallPanelIcon)), 'sip-notify: sidebar entry');
        // 同一 id 的状态角标只保留一枚状态点：展开态在标题文字后紧跟弱化的
        // 当前模式（实时/AI），收起侧栏时由 DSH 叠到图标右上角（模式由图标
        // 形状表达）；有未接来电、未读短信或待处理 AI 会话时状态点变红。
        ctx.effect(() => ctx.slots.inject('sidebar.panellist.trailing', () => ctx.slots.register({
          name: 'sidebar.panellist.trailing',
          id: 'sip-notify',
          locale: NS,
          inject: () => ({ t }),
        }, SipSidebarBadge)), 'sip-notify: sidebar badge');
        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'sip-notify',
          locale: NS,
          inject: () => ({ openSettings, configFormsBridge, t }),
        }, CallLogPanel)), 'sip-notify: call log page');
        // 根作用域来电层：挂到 shell.overlay 后切换任何主面板都不会卸载，
        // 来电时可在当前界面直接接听/拒接并听到响铃。
        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'sip-notify.incoming',
          locale: NS,
          inject: () => ({ openSmsThread }),
        }, IncomingCallOverlay)), 'sip-notify: incoming call overlay');
      },
    };
  },
});
