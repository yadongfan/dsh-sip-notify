    // ── 基础表单控件 ────────────────────────────────────────────
    // 表单字段外壳：label 通过 htmlFor 关联同 id 的控件，可选提示显示在控件下方。
    function Field(props) {
      return h('div', { className: 'sip-field' },
        h('label', { htmlFor: props.id }, props.label),
        props.children,
        props.hint ? h('p', { className: 'sip-hint' }, props.hint) : null);
    }

    // 受控文本输入：默认 type=text、关闭自动完成与拼写检查，变化时只回传字符串值。
    function TextInput(props) {
      return h('input', {
        id: props.id,
        type: props.type || 'text',
        inputMode: props.inputMode,
        autoComplete: props.autoComplete || 'off',
        spellCheck: false,
        value: props.value,
        placeholder: props.placeholder,
        disabled: props.disabled,
        onChange: (event) => props.onChange(event.target.value),
      });
    }

    // 受控多行文本输入（用于口播模板），关闭拼写检查，变化时只回传字符串值。
    function TextArea(props) {
      return h('textarea', {
        id: props.id,
        rows: props.rows || 2,
        spellCheck: false,
        value: props.value,
        disabled: props.disabled,
        onChange: (event) => props.onChange(event.target.value),
      });
    }

    // 受控复选行：label 同时包住 checkbox、标题与可选提示，点击整行即可切换。
    function Check(props) {
      return h('label', { className: 'sip-check', htmlFor: props.id },
        h('input', {
          id: props.id,
          type: 'checkbox',
          checked: props.checked,
          disabled: props.disabled,
          onChange: (event) => props.onChange(event.target.checked),
        }),
        h('span', null,
          h('span', { className: 'sip-check-label' }, props.label),
          props.hint ? h('span', { className: 'sip-hint' }, props.hint) : null));
    }

    // 卡片分区外壳：标题 + 可选说明 + 子内容，保持各配置分区的视觉结构一致。
    function Section(props) {
      return h('section', { className: 'sip-card' },
        h('h4', null, props.title),
        props.description ? h('p', { className: 'sip-section-desc' }, props.description) : null,
        props.children);
    }

    // 卡片内的小分组：把同一标签页里语义不同的字段分开，例如「证书与校验」「超时与节奏」。
    function SubSection(props) {
      return h('div', { className: 'sip-subsection' },
        h('h5', { className: 'sip-subhead' }, props.title),
        props.description ? h('p', { className: 'sip-section-desc' }, props.description) : null,
        props.children);
    }

    // 设置分类图标：与软电话面板的 1.8 描边风格保持一致，全部使用 currentColor 跟随主题。
    function SettingsTabIcon(props) {
      const paths = {
        connection: [
          ['rect', { x: 3, y: 4, width: 18, height: 7, rx: 2 }],
          ['rect', { x: 3, y: 13, width: 18, height: 7, rx: 2 }],
          ['path', { d: 'M7 7.5h.01M7 16.5h.01' }],
        ],
        recipients: [
          ['path', { d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2' }],
          ['circle', { cx: 9, cy: 7, r: 4 }],
          ['path', { d: 'M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75' }],
        ],
        calls: [
          ['path', { d: 'M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.9.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z' }],
        ],
        tts: [
          ['path', { d: 'M11 5 6 9H3v6h3l5 4z' }],
          ['path', { d: 'M15.54 8.46a5 5 0 0 1 0 7.07M18.36 5.64a9 9 0 0 1 0 12.72' }],
        ],
        stt: [
          ['rect', { x: 9, y: 2, width: 6, height: 12, rx: 3 }],
          ['path', { d: 'M5 10a7 7 0 0 0 14 0M12 17v5M8 22h8' }],
        ],
        dialogue: [
          ['path', { d: 'M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }],
          ['path', { d: 'M8 9h8M8 13h5' }],
        ],
        advanced: [
          ['path', { d: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6' }],
        ],
      };
      const shapes = paths[props.name] || [];
      return h('svg', {
        className: 'sip-settings-nav-icon',
        width: 16,
        height: 16,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      }, shapes.map(([tag, attrs], index) => h(tag, { key: index, ...attrs })));
    }
