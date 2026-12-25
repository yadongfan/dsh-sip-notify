    // 联系人展示统一入口：号码、通知对象别名、联系人 id 或姓名都能定位资料。
    // 通话记录/短信/AI 会话/全局弹窗都调用这里，避免每个位置各自拼号码而漏掉客户信息。
    // 一次性建立号码/别名/id/姓名索引；大量联系人下各列表逐行解析不再做 O(n) 线性查找。
    function buildContactIndex(contacts) {
      const index = new Map();
      for (const contact of Array.isArray(contacts) ? contacts : []) {
        if (!contact) {
          continue;
        }
        for (const key of [contact.number, contact.alias, contact.id, contact.name]) {
          if (key && !index.has(key)) {
            index.set(key, contact);
          }
        }
      }
      return index;
    }

    function matchContact(contacts, identifier) {
      const key = String(identifier ?? '').trim();
      if (!key) {
        return null;
      }
      if (contacts instanceof Map) {
        return contacts.get(key) || null;
      }
      if (!Array.isArray(contacts)) {
        return null;
      }
      return contacts.find((contact) => contact && (
        contact.number === key
        || (contact.alias && contact.alias === key)
        || (contact.id && contact.id === key)
        || (contact.name && contact.name === key)
      )) || null;
    }

    function contactPrimary(contact, fallback = '') {
      if (!contact) {
        return String(fallback || '').trim();
      }
      return String(contact.name || contact.alias || contact.number || fallback || '').trim();
    }

    function contactSummary(contacts, number, alias = '') {
      const num = String(number ?? '').trim();
      const al = String(alias ?? '').trim();
      const contact = matchContact(contacts, num) || matchContact(contacts, al);
      if (!contact) {
        const primary = al || num || '—';
        const meta = al && num && al !== num ? [num] : [];
        return { contact: null, primary, meta, label: [primary, ...meta].join(' · ') };
      }
      const primary = contactPrimary(contact) || al || num || '—';
      const meta = [];
      if (contact.organization) {
        meta.push(String(contact.organization));
      }
      if (contact.alias && contact.alias !== primary) {
        meta.push(String(contact.alias));
      }
      if (al && al !== primary && al !== contact.alias && al !== contact.number) {
        meta.push(al);
      }
      if (contact.number && contact.number !== primary) {
        meta.push(String(contact.number));
      }
      return { contact, primary, meta, label: [primary, ...meta].join(' · ') };
    }

    function incomingCustomerHint(contacts, number, alias = '') {
      const summary = contactSummary(contacts, number, alias);
      if (!summary.contact) {
        return '';
      }
      const parts = [summary.primary, ...summary.meta.filter((part) => part !== String(number ?? '').trim())];
      return parts.length > 0 ? ` · ${parts.join(' · ')}` : '';
    }

    // 号码文本与 Host 的 peerList 同口径：逗号、空白、分号分隔并去重保序。
    function splitPeerText(raw) {
      const tokens = String(raw || '')
        .split(/[\s,，;；]+/)
        .map((item) => item.trim())
        .filter(Boolean);
      return [...new Set(tokens)];
    }

    // 按号码计算「机主 / AI 短信 / AI 电话」三个开关的展示状态，口径与 Host 的
    // mergeContacts / policy.matchesAnswerScope 一致：机主隐含电话与短信；白名单是
    // 号码级明确允许；仅白名单范围下未进白名单即关闭；全部/仅联系人范围看按号码关闭覆盖。
    function aiSwitchState(options = {}) {
      const peer = String(options.peer || '').trim();
      const contact = options.contact || null;
      const ownerList = splitPeerText(options.aiOwnerPeers);
      const allowlist = splitPeerText(options.aiAnswerAllowlist);
      const scope = options.aiAnswerScope || 'all';
      const blocked = options.aiPhonePeers?.[peer]?.enabled === false;
      const smsPeers = options.aiSmsPeers || {};
      const owner = ownerList.includes(peer) || contact?.aiOwnerEnabled === true;
      const defaultPhone = scope === 'allowlist'
        ? false
        : scope === 'contacts'
          ? Boolean(contact)
          : true;
      const phone = owner
        || allowlist.includes(peer)
        || (defaultPhone && !blocked);
      const sms = owner
        || smsPeers?.[peer]?.enabled === true
        || smsPeers?.[peer] === true
        || contact?.aiSmsEnabled === true;
      return { owner, phone, sms };
    }

    // 联系人卡片操作栏与编辑表单里的三个状态开关：只保留小圆点和短标签，避免再占一整块面板。
    // onToggle(kind, next) 由调用方发对应的 Host 动作（set-ai-owner / set-ai-sms / set-ai-phone）。
    function renderAiSwitches(h, options) {
      const t = options.t;
      const state = options.state || {};
      const disabled = options.disabled === true;
      const items = [
        {
          kind: 'owner',
          label: t('phoneAiSwitchOwner'),
          on: state.owner === true,
          locked: false,
          title: t('phoneAiSwitchOwnerTitle'),
        },
        {
          kind: 'sms',
          label: t('phoneAiSwitchSms'),
          on: state.sms === true,
          locked: state.owner === true,
          title: t('phoneAiSwitchSmsTitle'),
        },
        {
          kind: 'phone',
          label: t('phoneAiSwitchPhone'),
          on: state.phone === true,
          locked: state.owner === true,
          title: t('phoneAiSwitchPhoneTitle'),
        },
      ];
      return h('div', { className: 'sip-phone-ai-switches', role: 'group', 'aria-label': t('phoneAiSwitchGroup') },
        items.map((item) => h('button', {
          key: item.kind,
          type: 'button',
          role: 'switch',
          className: `sip-phone-ai-switch${item.on ? ' on' : ''}${item.locked ? ' locked' : ''}`,
          'aria-checked': item.on,
          'aria-label': item.label,
          disabled: disabled || item.locked,
          title: item.locked ? t('phoneAiSwitchOwnerLocked') : item.title,
          onClick: () => {
            if (disabled || item.locked) return;
            options.onToggle(item.kind, !item.on);
          },
        },
        h('span', { className: 'sip-phone-ai-switch-dot', 'aria-hidden': 'true' }),
        h('span', { className: 'sip-phone-ai-switch-label' }, item.label))));
    }
