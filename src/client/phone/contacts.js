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
