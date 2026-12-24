    /**
     * 联系人页签：新增/编辑/删除号码对应的人员资料，并从卡片直接拨号或发短信。
     * 保存/删除通过软电话动作接口落盘，成功后由父组件轮询刷新状态快照。
     */
    function ContactManager(props) {
      const t = props.t;
      const contacts = Array.isArray(props.contacts) ? props.contacts : [];
      const busy = Boolean(props.busy);
      const emptyForm = { id: '', number: '', name: '', organization: '', note: '' };
      const [form, setForm] = useState(emptyForm);
      const [query, setQuery] = useState('');
      const [formError, setFormError] = useState('');
      const [submitting, setSubmitting] = useState(false);
      const [deleteId, setDeleteId] = useState('');
      const [editingRecipient, setEditingRecipient] = useState(false);
      const editing = Boolean(form.id);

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
        } catch (error) {
          setFormError(String(error?.message || error));
        } finally {
          setSubmitting(false);
        }
      };

      const keyword = query.trim().toLowerCase();
      const filtered = contacts.filter((contact) => {
        if (!keyword) {
          return true;
        }
        return [contact.name, contact.alias, contact.number, contact.organization, contact.note]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(keyword));
      });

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
          h('h4', null, `${t('phoneContactsTab')} · ${contacts.length}`),
          h('input', {
            className: 'sip-phone-input',
            value: query,
            placeholder: t('phoneContactSearchPlaceholder'),
            'aria-label': t('phoneContactSearchPlaceholder'),
            onChange: (event) => setQuery(event.target.value),
          })),
        contacts.length === 0
          ? h('p', { className: 'sip-hint' }, t('phoneContactEmpty'))
          : (filtered.length === 0
            ? h('p', { className: 'sip-hint' }, t('phoneContactNoMatch'))
            : h('div', { className: 'sip-phone-contact-list' },
              filtered.map((contact) => {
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
              }))));

      return h('div', { className: 'sip-phone-contact-layout' },
        formCard,
        listCard);
    }
