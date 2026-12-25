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
      const emptyForm = { id: '', number: '', name: '', organization: '', note: '' };
      const [form, setForm] = useState(emptyForm);
      const [query, setQuery] = useState('');
      const [formError, setFormError] = useState('');
      const [submitting, setSubmitting] = useState(false);
      const [deleteId, setDeleteId] = useState('');
      const [editingRecipient, setEditingRecipient] = useState(false);
      const [remote, setRemote] = useState(null);
      const [remoteLoading, setRemoteLoading] = useState(false);
      const [remoteMoreLoading, setRemoteMoreLoading] = useState(false);
      const [searchNonce, setSearchNonce] = useState(0);
      const searchSeqRef = useRef(0);
      const editing = Boolean(form.id);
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
        setFormError('');
      };

      const beginEdit = (contact) => {
        setDeleteId('');
        setFormError('');
        setEditingRecipient(!contact.id);
        setForm({
          id: contact.id || '',
          number: contact.number || '',
          name: contactPrimary(contact),
          organization: contact.organization || '',
          note: contact.note || '',
        });
      };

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
          await props.onSave({
            ...(form.id ? { id: form.id } : {}),
            number,
            name,
            organization: String(form.organization || '').trim(),
            note: String(form.note || '').trim(),
          });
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
                      : null));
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
