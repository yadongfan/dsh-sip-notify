    /**
     * 共享配置表单的独立宿主：从 DSH 的 configForms 服务读取本插件行配置，
     * 并订阅快照变化。软电话面板与原生设置分区都用它，因此不依赖插件页导航；
     * 与插件页的配置表单读写同一个控制器，任一处保存后其他视图自动同步。
     * @param {object} props 组件属性：bridge（配置服务桥）、t、onOpenPluginPage。
     * @returns {object} React 元素。
     */
    function SipNotifyConfigHost(props) {
      const t = typeof props.t === 'function'
        ? props.t
        : (key) => zh[key] || key;
      const [, setTick] = useState(0);
      const refresh = () => setTick((value) => value + 1);
      useEffect(() => {
        if (!props.bridge || typeof props.bridge.subscribe !== 'function') {
          return undefined;
        }
        return props.bridge.subscribe(refresh);
      }, []);
      const service = props.bridge && typeof props.bridge.get === 'function'
        ? props.bridge.get()
        : null;
      const controller = service && typeof service.get === 'function'
        ? service.get(CONFIG_ENTRY_ID)
        : null;
      useEffect(() => {
        if (!controller || typeof controller.subscribe !== 'function') {
          return undefined;
        }
        return controller.subscribe(refresh);
      }, [controller]);
      // 配置服务尚未就绪或暂不可用时，明确提示并保留回到插件页面的入口。
      if (!controller) {
        return h('div', { className: 'sip-notify-config sip-settings-fallback' },
          h('style', null, STYLE),
          h('p', { className: 'sip-hint', role: 'status' }, t('unavailable')),
          typeof props.onOpenPluginPage === 'function'
            ? h('div', { className: 'sip-actions' },
              h('button', {
                type: 'button',
                className: 'sip-btn',
                onClick: () => { props.onOpenPluginPage(); },
              }, t('settingsOpenPluginPage')))
            : null);
      }
      const form = {
        state: controller.getSnapshot(),
        mutate: (operations, revision) => controller.mutate(operations, revision),
      };
      return h(SipNotifyConfigForm, { t, form, initialTab: props.initialTab });
    }
