    /**
     * 联系人页签：新增/编辑/删除号码对应的人员资料，并从卡片直接拨号或发短信。
     * 保存/删除通过软电话动作接口落盘，成功后由父组件轮询刷新状态快照。
     */
    function ContactManager(props) {
      const t = props.t;
      const contacts = Array.isArray(props.contacts) ? props.contacts : [];
      const busy = Boolean(props.busy);
      const remoteSearch = typeof props.onSearch === 'function';
      const totalContacts = Number.isFinite(Number(props.totalContacts))
        ? Number(props.totalContacts)
        : contacts.length;
      // originalNumber 保存编辑前的号码：改号过程中三个 AI 开关仍作用于原号码，
      // 保存时由 Host 一并迁移，避免表单提前去读新号码的设置或写错号码。
      const emptyForm = { id: '', originalNumber: '', number: '', name: '', organization: '', note: '' };
      const [form, setForm] = useState(emptyForm);
      const [query, setQuery] = useState('');
      const [formError, setFormError] = useState('');
      const [submitting, setSubmitting] = useState(false);
      const [deleteId, setDeleteId] = useState('');
      const [editingRecipient, setEditingRecipient] = useState(false);
      // 新增联系人还没有号码可写回 Host，三个 AI 开关先暂存在表单里，保存后再应用。
      const [aiDraft, setAiDraft] = useState(null);
      const [remote, setRemote] = useState(null);
      const [remoteLoading, setRemoteLoading] = useState(false);
      const [remoteMoreLoading, setRemoteMoreLoading] = useState(false);
      const [searchNonce, setSearchNonce] = useState(0);
      const searchSeqRef = useRef(0);
      const editing = Boolean(form.id);
      const creating = !form.id && !editingRecipient;
      const keyword = query.trim().toLowerCase();

      // 服务端分页后联系人不再全量在内存：搜索由 Host 按关键字分页返回，旧宿主/测试夹具没有该能力时回退本地过滤。
      useEffect(() => {
        if (!remoteSearch || !keyword) {
          searchSeqRef.current += 1;
          setRemote(null);
          setRemoteLoading(false);
          return undefined;
        }
        const seq = searchSeqRef.current + 1;
        searchSeqRef.current = seq;
        setRemoteLoading(true);
        const timer = setTimeout(async () => {
          try {
            const page = await props.onSearch(keyword, 0);
            if (seq !== searchSeqRef.current) return;
            setRemote({
              query: keyword,
              rows: Array.isArray(page?.contacts) ? page.contacts : [],
              total: Math.max(0, Number(page?.total) || 0),
              hasMore: page?.hasMore === true,
            });
          } catch {
            if (seq === searchSeqRef.current) {
              setRemote({ query: keyword, rows: [], total: 0, hasMore: false });
            }
          } finally {
            if (seq === searchSeqRef.current) {
              setRemoteLoading(false);
            }
          }
        }, 200);
        return () => clearTimeout(timer);
      }, [keyword, remoteSearch, searchNonce]);

      const resetForm = () => {
        setForm(emptyForm);
        setEditingRecipient(false);
        setAiDraft(null);
        setFormError('');
      };

      const beginEdit = (contact) => {
        setDeleteId('');
        setFormError('');
        setEditingRecipient(!contact.id);
        setAiDraft(null);
        setForm({
          id: contact.id || '',
          originalNumber: contact.number || '',
          number: contact.number || '',
          name: contactPrimary(contact),
          organization: contact.organization || '',
          note: contact.note || '',
        });
      };

      // 从短信会话头部跳转过来：已有联系人直接打开编辑，陌生号码预填到新建表单。
      useEffect(() => {
        const request = props.editRequest;
        if (!request || !request.number) return;
        const number = String(request.number).trim();
        const target = request.contact || matchContact(contacts, number);
        if (target) {
          beginEdit(target);
        } else {
          setDeleteId('');
          setFormError('');
          setEditingRecipient(false);
          setAiDraft(null);
          setForm({ ...emptyForm, number });
        }
        if (typeof props.onEditRequestHandled === 'function') {
          props.onEditRequestHandled();
        }
      }, [props.editRequest]);

      const submit = async () => {
        const number = String(form.number || '').trim();
        const name = String(form.name || '').trim();
        if (!/^[0-9A-Za-z_.+*-]{1,64}$/.test(number) || !name) {
          setFormError(t('phoneContactInvalid'));
          return;
        }
        setSubmitting(true);
        setFormError('');
        try {
          const aiDraftPatch = creating && aiDraft && Object.keys(aiDraft).length > 0
            ? { ...aiDraft }
            : null;
          await props.onSave(
            {
              ...(form.id ? { id: form.id } : {}),
              number,
              name,
              organization: String(form.organization || '').trim(),
              note: String(form.note || '').trim(),
            },
            aiDraftPatch ? { ai: aiDraftPatch } : undefined,
          );
          resetForm();
          setDeleteId('');
          setSearchNonce((value) => value + 1);
        } catch (error) {
          setFormError(String(error?.message || error));
        } finally {
          setSubmitting(false);
        }
      };

      const remove = async (id) => {
        setSubmitting(true);
        setFormError('');
        try {
          await props.onDelete(id);
          setDeleteId('');
          if (form.id === id) {
            resetForm();
          }
          setSearchNonce((value) => value + 1);
        } catch (error) {
          setFormError(String(error?.message || error));
        } finally {
          setSubmitting(false);
        }
      };

      const remoteActive = remoteSearch && keyword.length > 0;
      const remoteReady = remoteActive && remote && remote.query === keyword;
      const displayContacts = remoteActive ? (remoteReady ? remote.rows : []) : contacts;
      const filtered = contacts.filter((contact) => {
        if (!keyword) {
          return true;
        }
        return [contact.name, contact.alias, contact.number, contact.organization, contact.note]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(keyword));
      });
      const shownContacts = remoteActive ? displayContacts : filtered;
      const shownTotal = remoteReady ? remote.total : totalContacts;
      const noContactsYet = !remoteActive && contacts.length === 0;
      const hasMore = remoteActive
        ? Boolean(remoteReady && remote.hasMore)
        : props.hasMoreContacts === true;
      const moreLoading = remoteActive ? remoteMoreLoading : props.loadingMore === true;

      const loadMore = async () => {
        if (moreLoading) return;
        if (remoteActive) {
          if (!remoteReady) return;
          const offset = remote.rows.length;
          setRemoteMoreLoading(true);
          try {
            const page = await props.onSearch(keyword, offset);
            const rows = Array.isArray(page?.contacts) ? page.contacts : [];
            setRemote((current) => {
              if (!current || current.query !== keyword) return current;
              const seen = new Set(current.rows.map((contact) => (
                contact.id || `${contact.number}-${contact.alias || ''}`
              )));
              const appended = rows.filter((contact) => {
                const key = contact.id || `${contact.number}-${contact.alias || ''}`;
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
              });
              return {
                ...current,
                rows: [...current.rows, ...appended],
                hasMore: page?.hasMore === true,
                total: Number.isFinite(Number(page?.total)) ? Number(page.total) : current.total,
              };
            });
          } catch {
            // 加载更多失败由父组件提示；保留现有列表。
          } finally {
            setRemoteMoreLoading(false);
          }
          return;
        }
        if (typeof props.onLoadMore === 'function') {
          try {
            await props.onLoadMore();
          } catch {
            // 父组件会展示失败提示。
          }
        }
      };

      const field = (key, label, placeholder, options = {}) => h('label', { className: 'sip-phone-contact-field' },
        h('span', null, label),
        options.multiline
          ? h('textarea', {
            className: 'sip-phone-textarea sip-phone-contact-note',
            value: form[key],
            placeholder,
            maxLength: options.maxLength || 500,
            disabled: submitting || busy,
            onChange: (event) => setForm((prev) => ({ ...prev, [key]: event.target.value })),
          })
          : h('input', {
            className: 'sip-phone-input',
            value: form[key],
            placeholder,
            maxLength: options.maxLength || 80,
            disabled: submitting || busy,
            onChange: (event) => setForm((prev) => ({ ...prev, [key]: event.target.value })),
          }));

      // 卡片操作栏和编辑已有联系人的表单直接走 Host 动作；新增表单在保存前只改本地
      // aiDraft，等联系人落盘后再由父组件写入 set-ai-owner / set-ai-sms / set-ai-phone。
      const toggleSwitch = (contact, kind, next) => {
        if (typeof props.onToggleSwitch !== 'function') return;
        Promise.resolve(props.onToggleSwitch(contact, kind, next)).catch(() => {
          // 失败提示由父组件的 postAction 统一弹出，这里只避免未处理的 rejection。
        });
      };
      const formPeer = editing
        ? String(form.originalNumber || form.number || '').trim()
        : String(form.number || '').trim();
      const formContactExists = contacts.some((item) => item.number === formPeer);
      // 新增保存后就是联系人：按「联系人已存在」推导默认状态，避免「仅联系人」范围下
      // 表单显示关闭、保存后卡片却自动打开。编辑已保存联系人固定按原号码读取全局状态；
      // 通知对象尚未落盘，改号后保存的是新号码，因此按当前输入号码处理。
      const formContact = creating ? (formContactExists ? {} : null) : {};
      const aiState = aiSwitchState({
        peer: formPeer,
        contact: formContact,
        aiOwnerPeers: props.aiOwnerPeers,
        aiAnswerScope: props.aiAnswerScope,
        aiAnswerAllowlist: props.aiAnswerAllowlist,
        aiPhonePeers: props.aiPhonePeers,
        aiSmsPeers: props.aiSmsPeers,
      });
      // 新增表单里关闭「机主」时，电话/短信要回落到去掉机主身份后的真实默认状态，
      // 不能继续沿用机主隐含的开启值，否则保存后卡片会与表单不一致。
      const aiStateWithoutOwner = creating
        ? aiSwitchState({
          peer: formPeer,
          contact: formContact,
          aiOwnerPeers: splitPeerText(props.aiOwnerPeers).filter((item) => item !== formPeer).join(','),
          aiAnswerScope: props.aiAnswerScope,
          aiAnswerAllowlist: props.aiAnswerAllowlist,
          aiPhonePeers: props.aiPhonePeers,
          aiSmsPeers: props.aiSmsPeers,
        })
        : aiState;
      const aiDisplayState = creating
        ? { ...(aiDraft?.owner === false ? aiStateWithoutOwner : aiState), ...(aiDraft || {}) }
        : aiState;
      if (creating && aiDisplayState.owner) {
        // 机主隐含电话与短信，锁定期间展示为开启。
        aiDisplayState.phone = true;
        aiDisplayState.sms = true;
      }
      const toggleFormSwitch = (kind, next) => {
        if (!creating) {
          toggleSwitch({ number: formPeer }, kind, next);
          return;
        }
        setAiDraft((prev) => {
          const patch = { ...(prev || {}), [kind]: next === true };
          if (kind === 'owner' && patch.owner) {
            // 机主隐含电话与短信，锁定期间不保留被覆盖的单独选择。
            delete patch.phone;
            delete patch.sms;
          }
          return patch;
        });
      };

      const formCard = h('section', { className: 'sip-phone-card sip-phone-contact-form' },
        h('div', { className: 'sip-phone-contact-form-head' },
          h('h4', null, editing || editingRecipient ? t('phoneContactEditTitle') : t('phoneContactNew')),
          (editing || editingRecipient)
            ? h('button', {
              type: 'button',
              className: 'sip-phone-secondary-btn',
              disabled: submitting,
              onClick: resetForm,
            }, t('phoneContactNew'))
            : null),
        field('number', t('phoneContactNumber'), t('phoneContactNumberPlaceholder'), { maxLength: 64 }),
        field('name', t('phoneContactName'), t('phoneContactNamePlaceholder'), { maxLength: 80 }),
        field('organization', t('phoneContactOrganization'), t('phoneContactOrganizationPlaceholder'), { maxLength: 120 }),
        field('note', t('phoneContactNote'), t('phoneContactNotePlaceholder'), { multiline: true, maxLength: 500 }),
        props.aiEnabled === false ? null : h('div', { className: 'sip-phone-contact-ai' },
          h('span', { className: 'sip-phone-contact-ai-title' }, t('phoneAiSwitchGroup')),
          renderAiSwitches(h, {
            t,
            state: aiDisplayState,
            disabled: submitting || busy,
            onToggle: toggleFormSwitch,
          })),
        formError ? h('p', { className: 'sip-phone-contact-error', role: 'alert' }, formError) : null,
        h('div', { className: 'sip-phone-contact-form-actions' },
          h('button', {
            type: 'button',
            className: 'sip-phone-call-btn',
            disabled: submitting || busy,
            onClick: () => { void submit(); },
          }, submitting ? t('phoneContactSaving') : t('phoneContactSave'))));

      const listCard = h('section', { className: 'sip-phone-card sip-phone-contact-list-card' },
        h('div', { className: 'sip-phone-contact-list-head' },
          h('h4', null, `${t('phoneContactsTab')} · ${shownTotal}`),
          h('input', {
            className: 'sip-phone-input',
            value: query,
            placeholder: t('phoneContactSearchPlaceholder'),
            'aria-label': t('phoneContactSearchPlaceholder'),
            onChange: (event) => setQuery(event.target.value),
          })),
        noContactsYet
          ? h('p', { className: 'sip-hint' }, t('phoneContactEmpty'))
          : (shownContacts.length === 0
            ? h('p', { className: 'sip-hint' }, remoteActive && remoteLoading
              ? t('phoneContactSearching')
              : t('phoneContactNoMatch'))
            : h('div', { className: 'sip-phone-contact-list' },
              shownContacts.map((contact) => {
                const primary = contactPrimary(contact, contact.number);
                const meta = [];
                if (contact.organization) meta.push(contact.organization);
                if (contact.alias && contact.alias !== primary) meta.push(contact.alias);
                if (contact.number && contact.number !== primary) meta.push(contact.number);
                const confirming = Boolean(contact.id) && deleteId === contact.id;
                const isBusy = submitting || busy;
                const aiState = {
                  owner: contact.aiOwnerEnabled === true,
                  phone: contact.aiPhoneEnabled === true,
                  sms: contact.aiSmsEnabled === true,
                };
                return h('article', {
                  key: contact.id || `${contact.number}-${contact.alias || ''}`,
                  className: 'sip-phone-contact-card',
                },
                  h('div', { className: 'sip-phone-contact-card-head' },
                    h('strong', null, primary),
                    contact.alias
                      ? h('span', { className: 'sip-phone-contact-tag' }, t('phoneContactRecipientTag'))
                      : null),
                  meta.length > 0
                    ? h('p', { className: 'sip-phone-contact-meta' }, meta.join(' · '))
                    : null,
                  contact.note
                    ? h('p', { className: 'sip-phone-contact-note-text' }, contact.note)
                    : null,
                  h('div', { className: 'sip-phone-contact-actions' },
                    h('button', {
                      type: 'button',
                      className: 'sip-phone-secondary-btn',
                      disabled: isBusy || !contact.number,
                      onClick: () => props.onDial(contact.number),
                    }, t('phoneContactDial')),
                    h('button', {
                      type: 'button',
                      className: 'sip-phone-secondary-btn',
                      disabled: isBusy || !contact.number,
                      onClick: () => props.onSms(contact.number),
                    }, t('phoneContactSms')),
                    h('button', {
                      type: 'button',
                      className: 'sip-phone-secondary-btn',
                      disabled: isBusy,
                      onClick: () => beginEdit(contact),
                    }, t('phoneContactEdit')),
                    contact.id
                      ? (confirming
                        ? h(React.Fragment, null,
                          h('button', {
                            type: 'button',
                            className: 'sip-phone-secondary-btn danger',
                            disabled: isBusy,
                            onClick: () => { void remove(contact.id); },
                          }, t('phoneContactDeleteConfirm')),
                          h('button', {
                            type: 'button',
                            className: 'sip-phone-secondary-btn',
                            disabled: isBusy,
                            onClick: () => setDeleteId(''),
                          }, t('phoneContactCancel')))
                        : h('button', {
                          type: 'button',
                          className: 'sip-phone-secondary-btn',
                          disabled: isBusy,
                          onClick: () => setDeleteId(contact.id),
                        }, t('phoneContactDelete')))
                      : null,
                    props.aiEnabled === false ? null : renderAiSwitches(h, {
                      t,
                      state: aiState,
                      disabled: isBusy,
                      onToggle: (kind, next) => toggleSwitch(contact, kind, next),
                    })));
              }))),
        !noContactsYet && hasMore
          ? h('div', { className: 'sip-phone-list-foot' },
            h('button', {
              type: 'button',
              className: 'sip-phone-secondary-btn',
              disabled: moreLoading || (remoteActive && !remoteReady),
              onClick: () => { void loadMore(); },
            }, moreLoading ? t('phoneLoadingMore') : t('phoneLoadMoreContacts')))
          : null);

      return h('div', { className: 'sip-phone-contact-layout' },
        formCard,
        listCard);
    }
