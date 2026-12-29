
    // ── 配置表单主组件 ──────────────────────────────────────────
    /**
     * SIP 通知插件配置页主组件。
     * @param {object} props 组件属性。
     * @param {'page' | 'summary'} [props.view] 页面视图或插件行摘要视图。
     * @param {object} [props.form] Host 表单对象：`state` 快照 + `mutate(operations, revision)`。
     * @param {(key: string) => string} [props.t] 文案查询函数，缺省回退到中文词典。
     * @returns {object} React 元素。
     */
    function SipNotifyConfigForm(props) {
      // 优先使用 Host 注入的翻译函数；未提供时退回内置中文词典，再退回键名本身。
      const t = typeof props.t === 'function'
        ? props.t
        : (key) => zh[key] || key;
      const form = props.form;
      const snapshot = form?.state;
      // 仅在表单首次就绪时生成草稿；若首次渲染仍在 loading，则保持 null，
      // 等下方的 effect 在快照就绪后生成，避免用空配置建草稿。
      const [draft, setDraft] = useState(() => (
        snapshot?.status === 'ready' && snapshot.value ? makeDraft(snapshot.value) : null
      ));
      // dirty 标记本地有未保存改动；busy 控制保存期间禁用控件与防重入；
      // message 保存本地校验/提交结果提示。
      const [dirty, setDirty] = useState(false);
      const [busy, setBusy] = useState(false);
      const [message, setMessage] = useState(null);
      // 当前设置分类；插件页、设置弹层与软电话面板共用这一个表单组件。
      const [activeTab, setActiveTab] = useState(() => (
        CONFIG_TABS.some((tab) => tab.id === props.initialTab) ? props.initialTab : 'connection'
      ));
      // 「AI 电话」内部再分基本/高级：基本只放开关、模式与常用对象，高级收拢模型、模板与节奏参数。
      const [dialogueSection, setDialogueSection] = useState(() => (
        props.initialDialogueSection === 'advanced' ? 'advanced' : 'basic'
      ));
      // 密码框默认隐藏，允许用户临时查看；不改变草稿与提交内容。
      const [showPassword, setShowPassword] = useState(false);
      // 小米 API Key 与 SIP 密码分开控制显隐，避免在一个页签切换影响另一个页签。
      const [showTtsKey, setShowTtsKey] = useState(false);
      // 记录已同步到 draft 的快照 revision，用来区分「外部真的更新了」与同一
      // revision 的重渲染，并作为 effect 跳过重复初始化的依据。
      const initializedRevision = useRef(
        snapshot?.status === 'ready' ? snapshot.revision : undefined,
      );

      // 外部快照同步：仅在没有本地未保存改动（!dirty）且 revision 变化时重建草稿。
      // 依赖项覆盖 status/revision/value，快照对象更新或加载状态变化都能触发；
      // 用户正在编辑时跳过同步，防止尚未保存的输入被后台刷新覆盖。makeDraft、
      // text 等是模块级稳定引用，无需列入依赖。
      useEffect(() => {
        if (!snapshot || snapshot.status !== 'ready' || !snapshot.value) {
          return;
        }
        if (initializedRevision.current === snapshot.revision || dirty) {
          return;
        }
        setDraft(makeDraft(snapshot.value));
        initializedRevision.current = snapshot.revision;
      }, [snapshot?.status, snapshot?.revision, snapshot?.value, dirty]);

      // 插件行摘要视图只输出一句话说明，不依赖 form，可在配置尚未加载时渲染。
      if (props.view === 'summary') {
        return h('span', null, t('summary'));
      }
      // 没有表单对象时提示不可用，避免在缺少 Host 绑定时渲染不可操作的控件。
      if (!form) {
        return h('div', { className: 'sip-notify-config' },
          h('p', { className: 'sip-hint' }, t('unavailable')));
      }
      // 首次加载快照期间显示状态提示，不把 loading 误当成不可用或空配置。
      if (snapshot?.status === 'loading') {
        return h('div', { className: 'sip-notify-config' },
          h('p', { className: 'sip-hint', role: 'status' }, t('loading')));
      }
      // 快照不是 ready、缺少 value 或草稿尚未初始化时统一按不可用处理。
      if (!snapshot || snapshot.status !== 'ready' || !snapshot.value || !draft) {
        return h('div', { className: 'sip-notify-config' },
          h('p', { className: 'sip-hint' }, t('unavailable')));
      }

      // 只读判定：只有 Host 明确给出 writable: true 才允许编辑，缺省/未知一律按只读。
      const readOnly = snapshot.writable !== true;
      // 只读或保存中时统一禁用输入与按钮，用户无法在提交期间继续改动草稿。
      const disabled = readOnly || busy;
      // 字段变更统一走 update：在函数式更新里基于最新草稿计算，标记 dirty、
      // 清除旧提示，并处理传输方式切换时的默认端口与 SRTP 联动。
      const update = (key, value) => {
        setDraft((previous) => {
          if (!previous) {
            return previous;
          }
          const next = { ...previous, [key]: value };
          if (key === 'transport') {
            // 只有端口仍是原传输方式的默认值时才跟随切换，避免覆盖用户自定义端口；
            // 切离 TLS 时关闭 SRTP，因为 SRTP 依赖 TLS，隐藏的开关不能继续为真。
            const previousDefault = previous.transport === 'tls' ? '5061' : '5060';
            if (text(previous.port) === previousDefault) {
              next.port = value === 'tls' ? '5061' : '5060';
            }
            if (value !== 'tls') {
              next.srtp = false;
            }
          }
          return next;
        });
        setDirty(true);
        setMessage(null);
      };
      // 按行下标更新单个通知对象字段：只替换命中的行对象，行顺序与其余行不变。
      const updateRecipient = (index, field, value) => {
        setDraft((previous) => {
          if (!previous) {
            return previous;
          }
          const rows = previous.recipients.map((row, rowIndex) => (
            rowIndex === index ? { ...row, [field]: value } : row
          ));
          return { ...previous, recipients: rows };
        });
        setDirty(true);
        setMessage(null);
      };
      // 追加一行空白通知对象；保存时完全空白的行会被忽略，一旦填写则必须同时有别名与号码。
      const addRecipient = () => {
        setDraft((previous) => previous
          ? { ...previous, recipients: [...previous.recipients, { alias: '', number: '' }] }
          : previous);
        setDirty(true);
        setMessage(null);
      };
      // 删除指定行并至少保留一行空记录；若被删别名是默认通知对象或审批收件人，
      // 同步清空为「自动」，避免留下指向已不存在别名的选择（校验也会拦截）。
      const removeRecipient = (index) => {
        setDraft((previous) => {
          if (!previous) {
            return previous;
          }
          const rows = previous.recipients.filter((_, rowIndex) => rowIndex !== index);
          const recipients = rows.length > 0 ? rows : [{ alias: '', number: '' }];
          // 删除对象后，默认通知对象 / 审批收件人若已不存在则清空为「自动」。
          const aliases = new Set(recipients.map((row) => text(row.alias).trim()).filter(Boolean));
          return {
            ...previous,
            recipients,
            defaultRecipient: aliases.has(previous.defaultRecipient) ? previous.defaultRecipient : '',
            approvalRecipient: aliases.has(previous.approvalRecipient) ? previous.approvalRecipient : '',
          };
        });
        setDirty(true);
        setMessage(null);
      };
      // 放弃本地草稿：从当前 Host 快照重建字段并清除 dirty/提示，同时把已同步
      // revision 对齐到当前快照，防止 effect 把刚载入的草稿当成外部更新。
      const reload = () => {
        setDraft(makeDraft(snapshot.value));
        setDirty(false);
        setMessage(null);
        initializedRevision.current = snapshot.revision;
      };
      // 保存：先本地校验 → 生成 operations → 带当前 snapshot.revision 提交。
      // revision 让 Host 能检测提交期间别处的并发修改并拒绝；busy 期间直接返回，
      // 防止重入造成重复提交和提示错乱。只有被接受才清除 dirty。
      const save = async () => {
        if (!draft || busy) {
          return;
        }
        const invalid = validateDraft(draft, t);
        // 本地校验失败时不调用 form.mutate，直接把错误显示在表单底部。
        if (invalid) {
          setMessage({ kind: 'error', text: invalid });
          return;
        }
        setBusy(true);
        setMessage(null);
        try {
          // 提交由整份配置生成的 operations 与创建草稿时的 revision，冲突时 Host 返回 false。
          const accepted = await form.mutate(buildOperations(draft), snapshot.revision);
          if (accepted) {
            setDirty(false);
            setMessage({ kind: 'success', text: t('saved') });
          } else {
            // 未被接受（如 revision 过期或取值被 Host 拒绝）时保留 dirty，方便重试或重新载入。
            setMessage({ kind: 'error', text: t('saveFailed') });
          }
        } catch (error) {
          // 异常同样视为保存失败并带上错误信息；finally 保证 busy 被释放。
          setMessage({ kind: 'error', text: `${t('saveFailed')} ${error?.message || ''}`.trim() });
        } finally {
          setBusy(false);
        }
      };

      // 默认/审批收件人下拉的候选：按当前草稿别名去重；草稿里的当前值即使暂时
      // 匹配不到现有别名也保留为选项，避免编辑过程中受控 select 的值丢失。
      const recipients = draft.recipients.map((row) => text(row.alias).trim()).filter(Boolean);
      const defaultOptions = [...new Set(recipients)];
      if (draft.defaultRecipient && !defaultOptions.includes(draft.defaultRecipient)) {
        defaultOptions.push(draft.defaultRecipient);
      }
      // 生成数字输入字段：label/hint 按文案 key 获取，inputMode=numeric 只提示
      // 移动端数字键盘；真正的范围校验在 validateDraft，extra 可覆盖 placeholder 等属性。
      const numberField = (key, labelKey, hintKey, extra = {}) => h(Field, {
        id: `sip-notify-${key}`,
        label: t(labelKey),
        hint: hintKey ? t(hintKey) : undefined,
      }, h(TextInput, {
        id: `sip-notify-${key}`,
        value: draft[key],
        disabled,
        inputMode: 'numeric',
        onChange: (value) => update(key, value),
        ...extra,
      }));
      // 生成口播模板多行字段：label 直接取模板字段 key，hint 取对应说明 key。
      const templateField = (key, hintKey) => h(Field, {
        id: `sip-notify-${key}`,
        label: t(key),
        hint: t(hintKey),
      }, h(TextArea, {
        id: `sip-notify-${key}`,
        value: draft[key],
        disabled,
        rows: 2,
        onChange: (value) => update(key, value),
      }));

      // 分类导航键盘支持：上下/左右键在分类间循环，符合 tablist 的交互习惯。
      const handleTabKeyDown = (event) => {
        if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
          return;
        }
        event.preventDefault();
        const current = CONFIG_TABS.findIndex((tab) => tab.id === activeTab);
        const delta = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1;
        const next = CONFIG_TABS[(current + delta + CONFIG_TABS.length) % CONFIG_TABS.length];
        setActiveTab(next.id);
        if (typeof document !== 'undefined' && typeof document.getElementById === 'function') {
          const node = document.getElementById(`sip-settings-tab-${next.id}`);
          if (node && typeof node.focus === 'function') {
            node.focus();
          }
        }
      };
      const paneAttrs = (id) => ({
        className: 'sip-settings-pane',
        id: `sip-settings-panel-${id}`,
        role: 'tabpanel',
        'aria-labelledby': `sip-settings-tab-${id}`,
      });

      // ── 连接与账号：服务器、账号、密码以及 TLS/SRTP ─────────────
      const renderConnectionTab = () => h('div', paneAttrs('connection'),
        h(Section, { title: t('serverSection') },
          h('div', { className: 'sip-grid' },
            h(Field, { id: 'sip-notify-server', label: t('server'), hint: t('serverHint') },
              h(TextInput, {
                id: 'sip-notify-server',
                value: draft.server,
                disabled,
                placeholder: '192.168.3.20',
                onChange: (value) => update('server', value),
              })),
            numberField('port', 'port', 'portHint', { placeholder: '5061' }),
            h(Field, { id: 'sip-notify-transport', label: t('transport') },
              h('select', {
                id: 'sip-notify-transport',
                value: draft.transport,
                disabled,
                onChange: (event) => update('transport', event.target.value),
              },
                h('option', { value: 'udp' }, t('transportUdp')),
                h('option', { value: 'tcp' }, t('transportTcp')),
                h('option', { value: 'tls' }, t('transportTls')))),
            h(Field, { id: 'sip-notify-username', label: t('username'), hint: t('usernameHint') },
              h(TextInput, {
                id: 'sip-notify-username',
                value: draft.username,
                disabled,
                onChange: (value) => update('username', value),
              })),
            h(Field, { id: 'sip-notify-password', label: t('password'), hint: t('passwordHint') },
              h('div', { className: 'sip-input-with-action' },
                h(TextInput, {
                  id: 'sip-notify-password',
                  type: showPassword ? 'text' : 'password',
                  autoComplete: 'new-password',
                  value: draft.password,
                  disabled,
                  onChange: (value) => update('password', value),
                }),
                h('button', {
                  type: 'button',
                  className: 'sip-btn sip-quiet sip-input-action',
                  disabled,
                  'aria-label': showPassword ? t('settingsHidePasswordAria') : t('settingsShowPasswordAria'),
                  'aria-pressed': showPassword,
                  onClick: () => setShowPassword((value) => !value),
                }, showPassword ? t('settingsHidePassword') : t('settingsShowPassword')))),
            h(Check, {
              id: 'sip-notify-register',
              label: t('register'),
              hint: t('registerHint'),
              checked: draft.register,
              disabled,
              onChange: (value) => update('register', value),
            }),
          )),
        // TLS 专属配置随传输方式显隐；切离 TLS 时 update 已关闭 SRTP，不会留下隐藏的冲突状态。
        draft.transport === 'tls'
          ? h(Section, { title: t('tlsSection') },
            h(Check, {
              id: 'sip-notify-srtp',
              label: t('srtp'),
              hint: t('srtpHint'),
              checked: draft.srtp,
              disabled,
              onChange: (value) => update('srtp', value),
            }),
            h(SubSection, { title: t('settingsGroupTls') },
              h('div', { className: 'sip-grid' },
                h(Check, {
                  id: 'sip-notify-tlsVerify',
                  label: t('tlsVerify'),
                  hint: t('tlsVerifyHint'),
                  checked: draft.tlsVerify,
                  disabled,
                  onChange: (value) => update('tlsVerify', value),
                }),
                h(Field, { id: 'sip-notify-tlsCaFile', label: t('tlsCaFile'), hint: t('tlsCaFileHint') },
                  h(TextInput, {
                    id: 'sip-notify-tlsCaFile',
                    value: draft.tlsCaFile,
                    disabled,
                    onChange: (value) => update('tlsCaFile', value),
                  })),
                h(Field, { id: 'sip-notify-tlsServerName', label: t('tlsServerName'), hint: t('tlsServerNameHint') },
                  h(TextInput, {
                    id: 'sip-notify-tlsServerName',
                    value: draft.tlsServerName,
                    disabled,
                    onChange: (value) => update('tlsServerName', value),
                  })),
                h(Field, { id: 'sip-notify-tlsCertFile', label: t('tlsCertFile'), hint: t('tlsCertFileHint') },
                  h(TextInput, {
                    id: 'sip-notify-tlsCertFile',
                    value: draft.tlsCertFile,
                    disabled,
                    onChange: (value) => update('tlsCertFile', value),
                  })),
                h(Field, { id: 'sip-notify-tlsKeyFile', label: t('tlsKeyFile'), hint: t('tlsKeyFileHint') },
                  h(TextInput, {
                    id: 'sip-notify-tlsKeyFile',
                    value: draft.tlsKeyFile,
                    disabled,
                    onChange: (value) => update('tlsKeyFile', value),
                  })))))
          : null);

      // ── 通知对象：别名白名单与默认收件人 ─────────────────────────
      const renderRecipientsTab = () => h('div', paneAttrs('recipients'),
        h(Section, { title: t('recipientsSection'), description: t('recipientsHint') },
          // 行只整体增删、顺序稳定，因此用下标作 key；所有输入受控，切换时不会丢值。
          h('div', { className: 'sip-recipient-list' },
            draft.recipients.map((row, index) => h('div', { className: 'sip-recipient-row', key: index },
              h('div', { className: 'sip-field' },
                h('label', { htmlFor: `sip-notify-recipient-alias-${index}` }, `${t('alias')} ${index + 1}`),
                h(TextInput, {
                  id: `sip-notify-recipient-alias-${index}`,
                  value: row.alias,
                  disabled,
                  placeholder: '店长',
                  onChange: (value) => updateRecipient(index, 'alias', value),
                })),
              h('div', { className: 'sip-field' },
                h('label', { htmlFor: `sip-notify-recipient-number-${index}` }, `${t('number')} ${index + 1}`),
                h(TextInput, {
                  id: `sip-notify-recipient-number-${index}`,
                  value: row.number,
                  disabled,
                  placeholder: '1001',
                  onChange: (value) => updateRecipient(index, 'number', value),
                })),
              h('button', {
                type: 'button',
                className: 'sip-btn sip-quiet sip-remove',
                disabled,
                title: t('remove'),
                'aria-label': `${t('remove')} ${index + 1}`,
                onClick: () => removeRecipient(index),
              }, t('remove'))))),
          h('div', { className: 'sip-actions' },
            h('button', {
              type: 'button',
              className: 'sip-btn sip-add-btn',
              disabled,
              onClick: addRecipient,
            }, `+ ${t('addRecipient')}`)),
          h('div', { className: 'sip-grid', style: { marginTop: 14 } },
            h(Field, { id: 'sip-notify-defaultRecipient', label: t('defaultRecipient'), hint: t('defaultRecipientHint') },
              h('select', {
                id: 'sip-notify-defaultRecipient',
                value: draft.defaultRecipient,
                disabled,
                onChange: (event) => update('defaultRecipient', event.target.value),
              },
                h('option', { value: '' }, t('defaultRecipientAuto')),
                defaultOptions.map((alias) => h('option', { key: alias, value: alias }, alias)))))));

      // ── 通话与短信：只保留来电与短信，语音合成/识别各自独立成页 ────
      const renderCallsTab = () => h('div', paneAttrs('calls'),
        h(Section, { title: t('settingsGroupIncoming') },
          h(Check, {
            id: 'sip-notify-inboundEnabled',
            label: t('inboundEnabled'),
            hint: t('inboundEnabledHint'),
            checked: draft.inboundEnabled,
            disabled,
            onChange: (value) => update('inboundEnabled', value),
          }),
          h(Check, {
            id: 'sip-notify-aiDelayedAnswerEnabled',
            label: t('aiDelayedAnswerEnabled'),
            hint: t('aiDelayedAnswerEnabledHint'),
            checked: draft.aiDelayedAnswerEnabled === true,
            disabled,
            onChange: (value) => update('aiDelayedAnswerEnabled', value),
          }),
          h('div', { className: 'sip-grid', style: { marginTop: 12 } },
            h(Field, { id: 'sip-notify-inboundGreeting', label: t('inboundGreeting'), hint: t('inboundGreetingHint') },
              h(TextInput, {
                id: 'sip-notify-inboundGreeting',
                value: draft.inboundGreeting,
                disabled,
                onChange: (value) => update('inboundGreeting', value),
              })),
            numberField('aiDelayedAnswerSec', 'aiDelayedAnswerSec', 'aiDelayedAnswerSecHint', {
              disabled: disabled || draft.aiDelayedAnswerEnabled !== true,
            }))),
        h(Section, { title: t('settingsGroupSms') },
          h(Check, {
            id: 'sip-notify-smsEnabled',
            label: t('smsEnabled'),
            hint: t('smsEnabledHint'),
            checked: draft.smsEnabled,
            disabled,
            onChange: (value) => update('smsEnabled', value),
          }),
          h('div', { className: 'sip-grid', style: { marginTop: 12 } },
            h(Field, {
              id: 'sip-notify-smsGatewayUser',
              label: t('smsGatewayUser'),
              hint: t('smsGatewayUserHint'),
            }, h(TextInput, {
              id: 'sip-notify-smsGatewayUser',
              value: draft.smsGatewayUser,
              disabled,
              onChange: (value) => update('smsGatewayUser', value),
            })),
            h(Field, {
              id: 'sip-notify-smsSipExtensions',
              label: t('smsSipExtensions'),
              hint: t('smsSipExtensionsHint'),
            }, h(TextInput, {
              id: 'sip-notify-smsSipExtensions',
              value: draft.smsSipExtensions,
              disabled,
              onChange: (value) => update('smsSipExtensions', value),
            }))),
          h('div', { className: 'sip-grid', style: { marginTop: 12 } },
            numberField('smsMaxChars', 'smsMaxChars'),
            numberField('smsTimeoutMs', 'smsTimeoutMs'))));

      // ── 语音合成：引擎、小米 MiMo 参数与合成超时 ───────────────────
      const renderTtsTab = () => h('div', paneAttrs('tts'),
        h(Section, { title: t('settingsGroupTts') },
          h('div', { className: 'sip-grid' },
            h(Field, {
              id: 'sip-notify-ttsProvider',
              label: t('ttsProvider'),
              hint: t('ttsProviderHint'),
            }, h('select', {
              id: 'sip-notify-ttsProvider',
              value: draft.ttsProvider,
              disabled,
              onChange: (event) => update('ttsProvider', event.target.value),
            },
              h('option', { value: 'dsh' }, t('ttsProviderDsh')),
              h('option', { value: 'xiaomi' }, t('ttsProviderXiaomi')))),
            numberField('ttsTimeoutMs', 'ttsTimeoutMs')),
          draft.ttsProvider === 'xiaomi'
            ? h('div', null,
              h('p', { className: 'sip-hint' }, t('xiaomiTtsPricingHint')),
              h('div', { className: 'sip-grid', style: { marginTop: 12 } },
                h(Field, {
                  id: 'sip-notify-xiaomiTtsApiKey',
                  label: t('xiaomiTtsApiKey'),
                  hint: t('xiaomiTtsApiKeyHint'),
                }, h('div', { className: 'sip-input-with-action' },
                  h(TextInput, {
                    id: 'sip-notify-xiaomiTtsApiKey',
                    type: showTtsKey ? 'text' : 'password',
                    autoComplete: 'new-password',
                    value: draft.xiaomiTtsApiKey,
                    disabled,
                    onChange: (value) => update('xiaomiTtsApiKey', value),
                  }),
                  h('button', {
                    type: 'button',
                    className: 'sip-btn sip-quiet sip-input-action',
                    disabled,
                    'aria-label': showTtsKey ? t('settingsHidePasswordAria') : t('settingsShowPasswordAria'),
                    'aria-pressed': showTtsKey,
                    onClick: () => setShowTtsKey((value) => !value),
                  }, showTtsKey ? t('settingsHidePassword') : t('settingsShowPassword')))),
                h(Field, { id: 'sip-notify-xiaomiTtsModel', label: t('xiaomiTtsModel') },
                  h('select', {
                    id: 'sip-notify-xiaomiTtsModel',
                    value: draft.xiaomiTtsModel,
                    disabled,
                    onChange: (event) => update('xiaomiTtsModel', event.target.value),
                  },
                    h('option', { value: 'mimo-v2.5-tts' }, t('xiaomiTtsModelPreset')),
                    h('option', { value: 'mimo-v2.5-tts-voicedesign' }, t('xiaomiTtsModelVoiceDesign')),
                    h('option', { value: 'mimo-v2.5-tts-voiceclone' }, t('xiaomiTtsModelVoiceClone')))),
                draft.xiaomiTtsModel === 'mimo-v2.5-tts'
                  ? h(Field, {
                    id: 'sip-notify-xiaomiTtsVoice',
                    label: t('xiaomiTtsVoice'),
                    hint: t('xiaomiTtsVoiceHint'),
                  }, h('select', {
                    id: 'sip-notify-xiaomiTtsVoice',
                    value: draft.xiaomiTtsVoice,
                    disabled,
                    onChange: (event) => update('xiaomiTtsVoice', event.target.value),
                  }, XIAOMI_TTS_VOICES.map((voice) => h('option', { key: voice, value: voice }, voice))))
                  : null,
                draft.xiaomiTtsModel === 'mimo-v2.5-tts-voicedesign'
                  ? h(Field, {
                    id: 'sip-notify-xiaomiTtsVoiceDesign',
                    label: t('xiaomiTtsVoiceDesign'),
                    hint: t('xiaomiTtsVoiceDesignHint'),
                  }, h(TextArea, {
                    id: 'sip-notify-xiaomiTtsVoiceDesign',
                    value: draft.xiaomiTtsVoiceDesign,
                    disabled,
                    rows: 2,
                    onChange: (value) => update('xiaomiTtsVoiceDesign', value),
                  }))
                  : null,
                draft.xiaomiTtsModel === 'mimo-v2.5-tts-voiceclone'
                  ? h(Field, {
                    id: 'sip-notify-xiaomiTtsVoiceSampleFile',
                    label: t('xiaomiTtsVoiceSampleFile'),
                    hint: t('xiaomiTtsVoiceSampleFileHint'),
                  }, h(TextInput, {
                    id: 'sip-notify-xiaomiTtsVoiceSampleFile',
                    value: draft.xiaomiTtsVoiceSampleFile,
                    disabled,
                    onChange: (value) => update('xiaomiTtsVoiceSampleFile', value),
                  }))
                  : null,
                draft.xiaomiTtsModel !== 'mimo-v2.5-tts-voicedesign'
                  ? h(Field, {
                    id: 'sip-notify-xiaomiTtsInstruction',
                    label: t('xiaomiTtsInstruction'),
                    hint: t('xiaomiTtsInstructionHint'),
                  }, h(TextArea, {
                    id: 'sip-notify-xiaomiTtsInstruction',
                    value: draft.xiaomiTtsInstruction,
                    disabled,
                    rows: 2,
                    onChange: (value) => update('xiaomiTtsInstruction', value),
                  }))
                  : null))
            : null));

      // ── 语音识别：回复识别开关与收尾超时，与语音合成引擎互不影响 ────
      const renderSttTab = () => h('div', paneAttrs('stt'),
        h(Section, { title: t('settingsGroupSpeech') },
          h(Check, {
            id: 'sip-notify-recognizeSpeech',
            label: t('recognizeSpeech'),
            hint: t('recognizeSpeechHint'),
            checked: draft.recognizeSpeech,
            disabled,
            onChange: (value) => update('recognizeSpeech', value),
          }),
          h('div', { className: 'sip-grid', style: { marginTop: 12 } },
            numberField('listenTimeoutMs', 'listenTimeoutMs'),
            numberField('silenceTimeoutMs', 'silenceTimeoutMs'))));

      // ── AI 电话：基本（开关/模式/常用对象）与高级（模型/模板/节奏） ──
      const renderDialogueTab = () => {
        const basic = dialogueSection !== 'advanced';
        // 左右方向键在子页签间切换，保持与主设置导航一致的键盘可达性。
        const handleDialogueTabKeyDown = (event) => {
          if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
            return;
          }
          event.preventDefault();
          const next = basic ? 'advanced' : 'basic';
          setDialogueSection(next);
          if (typeof document !== 'undefined' && typeof document.getElementById === 'function') {
            const node = document.getElementById(`sip-dialogue-tab-${next}`);
            if (node && typeof node.focus === 'function') {
              node.focus();
            }
          }
        };
        const decisionMode = draft.decisionRingOnly ? 'ring' : 'voice';
        const completionMode = draft.completionRingOnly ? 'ring' : 'voice';
        const approvalMode = draft.approvalRingOnly ? 'ring' : 'voice';
        // 每个功能是一张独立的开关卡片：选项区与复选框标题左对齐，窄面板下也能自然换行。
        const featureCard = (checkProps, extra) => h('div', { className: 'sip-feature' },
          h(Check, checkProps),
          extra ? h('div', { className: 'sip-feature-options' }, extra) : null);

        const basicPane = h('div', {
          className: 'sip-settings-pane',
          id: 'sip-dialogue-panel-basic',
          role: 'tabpanel',
          'aria-labelledby': 'sip-dialogue-tab-basic',
        },
          h(Section, { title: t('settingsGroupPhoneFeatures'), description: t('dialogueHint') },
            h('div', { className: 'sip-feature-list' },
              featureCard({
                id: 'sip-notify-decisionEnabled',
                label: t('decisionEnabled'),
                hint: t('decisionEnabledHint'),
                checked: draft.decisionEnabled,
                disabled,
                onChange: (value) => update('decisionEnabled', value),
              }, h(Field, {
                id: 'sip-notify-decisionRingOnly',
                label: t('decisionModeLabel'),
                hint: draft.decisionRingOnly ? t('decisionRingOnlyHint') : t('decisionVoiceHint'),
              }, h('select', {
                id: 'sip-notify-decisionRingOnly',
                value: decisionMode,
                disabled: disabled || !draft.decisionEnabled,
                onChange: (event) => update('decisionRingOnly', event.target.value === 'ring'),
              },
                h('option', { value: 'voice' }, t('decisionModeVoice')),
                h('option', { value: 'ring' }, t('decisionModeRing'))))),
              featureCard({
                id: 'sip-notify-completionNotifyEnabled',
                label: t('completionNotifyEnabled'),
                hint: t('completionNotifyEnabledHint'),
                checked: draft.completionNotifyEnabled,
                disabled,
                onChange: (value) => update('completionNotifyEnabled', value),
              }, h(Field, {
                id: 'sip-notify-completionRingOnly',
                label: t('completionModeLabel'),
                hint: draft.completionRingOnly ? t('completionRingOnlyHint') : t('completionVoiceHint'),
              }, h('select', {
                id: 'sip-notify-completionRingOnly',
                value: completionMode,
                disabled: disabled || !draft.completionNotifyEnabled,
                onChange: (event) => update('completionRingOnly', event.target.value === 'ring'),
              },
                h('option', { value: 'voice' }, t('notifyModeVoice')),
                h('option', { value: 'ring' }, t('notifyModeRing'))))),
              featureCard({
                id: 'sip-notify-approvalPhoneEnabled',
                label: t('approvalPhoneEnabled'),
                hint: t('approvalPhoneEnabledHint'),
                checked: draft.approvalPhoneEnabled,
                disabled,
                onChange: (value) => update('approvalPhoneEnabled', value),
              }, h('div', { className: 'sip-feature-fields' },
                h(Field, {
                  id: 'sip-notify-approvalRingOnly',
                  label: t('approvalModeLabel'),
                  hint: draft.approvalRingOnly ? t('approvalRingOnlyHint') : t('approvalVoiceHint'),
                }, h('select', {
                  id: 'sip-notify-approvalRingOnly',
                  value: approvalMode,
                  disabled: disabled || !draft.approvalPhoneEnabled,
                  onChange: (event) => update('approvalRingOnly', event.target.value === 'ring'),
                },
                  h('option', { value: 'voice' }, t('approvalModeVoice')),
                  h('option', { value: 'ring' }, t('approvalModeRing')))),
                h(Field, {
                  id: 'sip-notify-approvalRecipient',
                  label: t('approvalRecipient'),
                  hint: t('approvalRecipientHint'),
                }, h('select', {
                  id: 'sip-notify-approvalRecipient',
                  value: draft.approvalRecipient,
                  disabled,
                  onChange: (event) => update('approvalRecipient', event.target.value),
                },
                  h('option', { value: '' }, t('approvalRecipientDefault')),
                  defaultOptions.map((alias) => h('option', { key: alias, value: alias }, alias)))))))),
          h(Section, { title: t('settingsGroupAi') },
            h('div', { className: 'sip-stack' },
              h(Check, {
                id: 'sip-notify-aiModeEnabled',
                label: t('aiModeEnabled'),
                hint: t('aiModeEnabledHint'),
                checked: draft.aiModeEnabled === true,
                disabled,
                onChange: (value) => update('aiModeEnabled', value),
              }),
              h('div', { className: 'sip-grid' },
                h(Field, {
                  id: 'sip-notify-aiAnswerScope',
                  label: t('aiAnswerScope'),
                  hint: t('aiAnswerScopeHint'),
                }, h('select', {
                  id: 'sip-notify-aiAnswerScope',
                  value: draft.aiAnswerScope,
                  disabled,
                  onChange: (event) => update('aiAnswerScope', event.target.value),
                },
                  h('option', { value: 'all' }, t('aiAnswerScopeAll')),
                  h('option', { value: 'contacts' }, t('aiAnswerScopeContacts')),
                  h('option', { value: 'allowlist' }, t('aiAnswerScopeAllowlist')))),
                h(Field, {
                  id: 'sip-notify-aiAnswerAllowlist',
                  label: t('aiAnswerAllowlist'),
                  hint: t('aiAnswerAllowlistHint'),
                }, h(TextInput, {
                  id: 'sip-notify-aiAnswerAllowlist',
                  value: draft.aiAnswerAllowlist,
                  // 白名单是号码级的明确允许：任何接听范围下都生效，所以始终可编辑。
                  disabled,
                  onChange: (value) => update('aiAnswerAllowlist', value),
                }))),
              h('div', { className: 'sip-grid sip-grid-single' },
                h(Field, {
                  id: 'sip-notify-aiOwnerPeers',
                  label: t('aiOwnerPeers'),
                  hint: t('aiOwnerPeersHint'),
                }, h(TextInput, {
                  id: 'sip-notify-aiOwnerPeers',
                  value: draft.aiOwnerPeers,
                  disabled,
                  onChange: (value) => update('aiOwnerPeers', value),
                })),
                h(Field, {
                  id: 'sip-notify-aiReceptionPrompt',
                  label: t('aiReceptionPrompt'),
                  hint: t('aiReceptionPromptHint'),
                }, h(TextArea, {
                  id: 'sip-notify-aiReceptionPrompt',
                  value: draft.aiReceptionPrompt,
                  disabled,
                  rows: 8,
                  onChange: (value) => update('aiReceptionPrompt', value),
                }))))),
          h(Section, { title: t('aiTransferSection'), description: t('aiTransferSectionHint') },
            h('div', { className: 'sip-feature-list' },
              featureCard({
                id: 'sip-notify-aiTransferEnabled',
                label: t('aiTransferEnabled'),
                hint: t('aiTransferEnabledHint'),
                checked: draft.aiTransferEnabled === true,
                disabled,
                onChange: (value) => update('aiTransferEnabled', value),
              }, h(Field, {
                id: 'sip-notify-aiTransferTargets',
                label: t('aiTransferTargets'),
                hint: t('aiTransferTargetsHint'),
              }, h(TextInput, {
                id: 'sip-notify-aiTransferTargets',
                value: draft.aiTransferTargets,
                disabled: disabled || draft.aiTransferEnabled !== true,
                onChange: (value) => update('aiTransferTargets', value),
              }))))));

        const advancedPane = h('div', {
          className: 'sip-settings-pane',
          id: 'sip-dialogue-panel-advanced',
          role: 'tabpanel',
          'aria-labelledby': 'sip-dialogue-tab-advanced',
        },
          h('p', { className: 'sip-hint sip-advanced-hint' }, t('dialogueAdvancedHint')),
          h(Section, { title: t('settingsGroupModel') },
            h('div', { className: 'sip-grid' },
              h(Field, {
                id: 'sip-notify-decisionModelProvider',
                label: t('decisionModelProvider'),
                hint: t('decisionModelHint'),
              }, h(TextInput, {
                id: 'sip-notify-decisionModelProvider',
                value: draft.decisionModelProvider,
                disabled,
                placeholder: 'deepseek',
                onChange: (value) => update('decisionModelProvider', value),
              })),
              h(Field, { id: 'sip-notify-decisionModel', label: t('decisionModel') },
                h(TextInput, {
                  id: 'sip-notify-decisionModel',
                  value: draft.decisionModel,
                  disabled,
                  placeholder: 'deepseek-chat',
                  onChange: (value) => update('decisionModel', value),
                })),
              numberField('decisionMinConfidence', 'decisionMinConfidence', 'decisionMinConfidenceHint', { placeholder: '0.6' }),
              numberField('decisionMaxTurns', 'decisionMaxTurns', 'decisionMaxTurnsHint'),
              numberField('shortSpeechMaxChars', 'shortSpeechMaxChars', 'shortSpeechMaxCharsHint'))),
          h(Section, { title: t('settingsGroupPhoneTuning') },
            h('div', { className: 'sip-grid' },
              numberField('decisionPhoneDelayMs', 'decisionPhoneDelayMs', 'decisionPhoneDelayMsHint', { placeholder: '15000' }),
              numberField('approvalPhoneDelayMs', 'approvalPhoneDelayMs', 'approvalPhoneDelayMsHint', { placeholder: '15000' }))),
          h(Section, { title: t('settingsGroupTemplates') },
            h('div', { className: 'sip-grid sip-grid-single' },
              templateField('decisionPromptTemplate', 'decisionPromptTemplateHint'),
              templateField('decisionRetryPrompt', 'decisionRetryPromptHint'),
              templateField('completionMessageTemplate', 'completionMessageTemplateHint'),
              templateField('approvalPromptTemplate', 'approvalPromptTemplateHint'))),
          h(Section, { title: t('settingsGroupAiAdvanced') },
            h('div', { className: 'sip-stack' },
              h('div', { className: 'sip-grid' },
                numberField('aiReplyMaxChars', 'aiReplyMaxChars', 'aiReplyMaxCharsHint'),
                numberField('aiSmsReplyMaxChars', 'aiSmsReplyMaxChars', 'aiSmsReplyMaxCharsHint'),
                numberField('aiMaxTurns', 'aiMaxTurns', 'aiMaxTurnsHint'),
                numberField('aiMaxDurationMs', 'aiMaxDurationMs', 'aiMaxDurationMsHint'),
                numberField('aiSessionRetentionDays', 'aiSessionRetentionDays', 'aiSessionRetentionDaysHint'),
                numberField('aiSessionMaxRecords', 'aiSessionMaxRecords', 'aiSessionMaxRecordsHint')),
              h('div', { className: 'sip-grid sip-grid-single' },
                h(Field, {
                  id: 'sip-notify-aiTakeoverAnnouncement',
                  label: t('aiTakeoverAnnouncement'),
                  hint: t('aiTakeoverAnnouncementHint'),
                }, h(TextInput, {
                  id: 'sip-notify-aiTakeoverAnnouncement',
                  value: draft.aiTakeoverAnnouncement,
                  disabled,
                  onChange: (value) => update('aiTakeoverAnnouncement', value),
                })),
                h(Field, {
                  id: 'sip-notify-aiWorkspaceDir',
                  label: t('aiWorkspaceDir'),
                  hint: t('aiWorkspaceDirHint'),
                }, h(TextInput, {
                  id: 'sip-notify-aiWorkspaceDir',
                  value: draft.aiWorkspaceDir,
                  disabled,
                  onChange: (value) => update('aiWorkspaceDir', value),
                }))))),
          h(Section, { title: t('aiEndpointingSection'), description: t('aiEndpointingHint') },
            h('div', { className: 'sip-grid' },
              numberField('aiGreetingDelayMs', 'aiGreetingDelayMs', 'aiGreetingDelayMsHint'),
              numberField('aiSoftSilenceMs', 'aiSoftSilenceMs', 'aiSoftSilenceMsHint'),
              numberField('aiHardSilenceMs', 'aiHardSilenceMs', 'aiHardSilenceMsHint'),
              numberField('aiMinSpeechMs', 'aiMinSpeechMs', 'aiMinSpeechMsHint'),
              numberField('aiPreRollMs', 'aiPreRollMs', 'aiPreRollMsHint'),
              numberField('aiShortUtteranceWaitMs', 'aiShortUtteranceWaitMs', 'aiShortUtteranceWaitMsHint'))),
          h(Section, { title: t('settingsGroupOwnerTask') },
            h('div', { className: 'sip-grid' },
              h(Field, {
                id: 'sip-notify-aiOwnerSessionMode',
                label: t('aiOwnerSessionMode'),
                hint: t('aiOwnerSessionModeHint'),
              }, h('select', {
                id: 'sip-notify-aiOwnerSessionMode',
                value: draft.aiOwnerSessionMode,
                disabled,
                onChange: (event) => update('aiOwnerSessionMode', event.target.value),
              },
                h('option', { value: 'new' }, t('aiOwnerSessionNew')),
                h('option', { value: 'single' }, t('aiOwnerSessionSingle')))),
              h(Field, { id: 'sip-notify-aiOwnerPreset', label: t('aiOwnerPreset'), hint: t('aiOwnerPresetHint') },
                h(TextInput, {
                  id: 'sip-notify-aiOwnerPreset',
                  value: draft.aiOwnerPreset,
                  disabled,
                  onChange: (value) => update('aiOwnerPreset', value),
                })),
              h('div', { className: 'sip-field-span' },
                h(Field, { id: 'sip-notify-aiOwnerCwd', label: t('aiOwnerCwd'), hint: t('aiOwnerCwdHint') },
                  h(TextInput, {
                    id: 'sip-notify-aiOwnerCwd',
                    value: draft.aiOwnerCwd,
                    disabled,
                    onChange: (value) => update('aiOwnerCwd', value),
                  }))),
              numberField('aiOwnerMaxTurns', 'aiOwnerMaxTurns', 'aiOwnerMaxTurnsHint'),
              numberField('aiOwnerMaxDurationMs', 'aiOwnerMaxDurationMs', 'aiOwnerMaxDurationMsHint'),
              h(Field, { id: 'sip-notify-aiOwnerPasscode', label: t('aiOwnerPasscode'), hint: t('aiOwnerPasscodeHint') },
                h(TextInput, {
                  id: 'sip-notify-aiOwnerPasscode',
                  type: 'password',
                  value: draft.aiOwnerPasscode,
                  disabled,
                  onChange: (value) => update('aiOwnerPasscode', value),
                })))));

        return h('div', paneAttrs('dialogue'),
          h('div', {
            className: 'sip-subtabs',
            role: 'tablist',
            'aria-label': t('settingsDialogueSubtabs'),
          },
            h('button', {
              id: 'sip-dialogue-tab-basic',
              type: 'button',
              role: 'tab',
              'aria-selected': basic,
              'aria-controls': 'sip-dialogue-panel-basic',
              tabIndex: basic ? 0 : -1,
              className: `sip-subtab${basic ? ' active' : ''}`,
              onClick: () => setDialogueSection('basic'),
              onKeyDown: handleDialogueTabKeyDown,
            }, t('settingsDialogueBasic')),
            h('button', {
              id: 'sip-dialogue-tab-advanced',
              type: 'button',
              role: 'tab',
              'aria-selected': !basic,
              'aria-controls': 'sip-dialogue-panel-advanced',
              tabIndex: basic ? -1 : 0,
              className: `sip-subtab${!basic ? ' active' : ''}`,
              onClick: () => setDialogueSection('advanced'),
              onKeyDown: handleDialogueTabKeyDown,
            }, t('settingsDialogueAdvanced'))),
          basic ? basicPane : advancedPane);
      };

      // ── 高级：密码来源、呼叫日志、网络端口、超时与节奏 ───────────
      const renderAdvancedTab = () => h('div', paneAttrs('advanced'),
        h(Section, { title: t('settingsGroupCredentials') },
          h('div', { className: 'sip-grid' },
            h(Field, { id: 'sip-notify-passwordRef', label: t('passwordRef'), hint: t('passwordRefHint') },
              h(TextInput, {
                id: 'sip-notify-passwordRef',
                value: draft.passwordRef,
                disabled,
                onChange: (value) => update('passwordRef', value),
              })),
            h(Field, { id: 'sip-notify-passwordFile', label: t('passwordFile'), hint: t('passwordFileHint') },
              h(TextInput, {
                id: 'sip-notify-passwordFile',
                value: draft.passwordFile,
                disabled,
                onChange: (value) => update('passwordFile', value),
              })))),
        h(Section, { title: t('settingsGroupCallLog') },
          h('div', { className: 'sip-grid' },
            h(Check, {
              id: 'sip-notify-callLogEnabled',
              label: t('callLogEnabled'),
              hint: t('callLogEnabledHint'),
              checked: draft.callLogEnabled,
              disabled,
              onChange: (value) => update('callLogEnabled', value),
            })),
          h('div', { className: 'sip-grid sip-grid-single', style: { marginTop: 12 } },
            h(Field, { id: 'sip-notify-callLogFile', label: t('callLogFile'), hint: t('callLogFileHint') },
              h(TextInput, {
                id: 'sip-notify-callLogFile',
                value: draft.callLogFile,
                disabled: disabled || !draft.callLogEnabled,
                onChange: (value) => update('callLogFile', value),
              })))),
        h(Section, { title: t('settingsGroupNetwork') },
          h('div', { className: 'sip-grid' },
            numberField('localPort', 'localPort'),
            h(Field, { id: 'sip-notify-publicAddress', label: t('publicAddress') },
              h(TextInput, {
                id: 'sip-notify-publicAddress',
                value: draft.publicAddress,
                disabled,
                onChange: (value) => update('publicAddress', value),
              })),
            numberField('rtpPortMin', 'rtpPortMin'),
            numberField('rtpPortMax', 'rtpPortMax'))),
        h(Section, { title: t('settingsGroupTimeouts') },
          h('div', { className: 'sip-grid' },
            numberField('ringTimeoutMs', 'ringTimeoutMs'),
            numberField('maxTextChars', 'maxTextChars'),
            numberField('registerExpiresSeconds', 'registerExpiresSeconds'),
            numberField('registerTimeoutMs', 'registerTimeoutMs'),
            numberField('speakDelayMs', 'speakDelayMs'),
            numberField('hangupDelayMs', 'hangupDelayMs'),
            numberField('liveHangupTailMs', 'liveHangupTailMs'),
            numberField('hangupWaitMs', 'hangupWaitMs'))));

      const activePane = activeTab === 'recipients'
        ? renderRecipientsTab()
        : activeTab === 'calls'
          ? renderCallsTab()
          : activeTab === 'tts'
            ? renderTtsTab()
            : activeTab === 'stt'
              ? renderSttTab()
              : activeTab === 'dialogue'
                ? renderDialogueTab()
                : activeTab === 'advanced'
                  ? renderAdvancedTab()
                  : renderConnectionTab();

      // 表单外壳：左侧分类导航 + 当前分类内容 + 表单末尾的保存栏。
      // 保存栏不再 sticky：它只占自身文档流高度，滚动时不会盖住下面的设置项。
      return h('div', { className: 'sip-notify-config sip-settings-form' },
        h('style', null, STYLE),
        // 只读部署仍展示当前配置，但明确提示不可编辑（disabled 已禁用全部控件）。
        readOnly ? h('p', { className: 'sip-settings-banner', role: 'status' }, t('readOnly')) : null,
        h('div', { className: 'sip-settings-shell' },
          h('nav', {
            className: 'sip-settings-nav',
            role: 'tablist',
            'aria-label': t('settingsTabLabel'),
            'aria-orientation': 'vertical',
          }, CONFIG_TABS.map((tab) => h('button', {
            key: tab.id,
            id: `sip-settings-tab-${tab.id}`,
            type: 'button',
            role: 'tab',
            'aria-selected': activeTab === tab.id,
            'aria-controls': `sip-settings-panel-${tab.id}`,
            tabIndex: activeTab === tab.id ? 0 : -1,
            // 窄面板下导航只显示图标，用 title/aria-label 保留名称提示与无障碍名称。
            title: t(tab.labelKey),
            'aria-label': t(tab.labelKey),
            className: `sip-settings-nav-item${activeTab === tab.id ? ' active' : ''}`,
            onClick: () => setActiveTab(tab.id),
            onKeyDown: handleTabKeyDown,
          }, h(SettingsTabIcon, { name: tab.icon }), h('span', { className: 'sip-settings-nav-label' }, t(tab.labelKey))))),
          h('div', { className: 'sip-settings-main' },
            h('p', { className: 'sip-settings-intro' }, t('description')),
            activePane,
            // 底部操作栏：错误用 alert、成功用 status；无消息时显示草稿是否已保存。
            h('div', { className: 'sip-settings-footer' },
              h('div', { className: 'sip-settings-status' },
                message
                  ? h('p', {
                    className: message.kind === 'error' ? 'sip-hint sip-message sip-error' : 'sip-hint sip-message sip-success',
                    role: message.kind === 'error' ? 'alert' : 'status',
                  }, message.text)
                  : h('p', { className: 'sip-hint sip-settings-state', role: 'status' },
                    h('span', {
                      className: `sip-settings-state-dot${dirty ? ' dirty' : ''}`,
                      'aria-hidden': 'true',
                    }),
                    dirty ? t('settingsUnsaved') : t('settingsAllSaved'))),
              h('div', { className: 'sip-settings-footer-actions' },
                h('button', {
                  type: 'button',
                  className: 'sip-btn',
                  disabled: busy || !dirty,
                  onClick: reload,
                }, t('reload')),
                // 保存按钮在只读或保存中禁用；重新载入仅在存在未保存改动且非 busy 时可用。
                h('button', {
                  type: 'button',
                  className: 'sip-btn sip-primary',
                  disabled: disabled,
                  onClick: save,
        }, busy ? t('saving') : t('save')))))));
    }
