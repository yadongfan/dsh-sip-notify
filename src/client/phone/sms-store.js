    // 挂载后读取待选会话；已挂载时由订阅者立即切到“短信”标签并选中该对端。
    const smsPanelBridge = (() => {
      let pending = null;
      let seq = 0;
      const listeners = new Set();
      return {
        request(peer) {
          const value = String(peer || '').trim();
          if (!value) {
            return;
          }
          pending = { peer: value, seq: ++seq };
          for (const listener of [...listeners]) {
            try {
              listener();
            } catch {
              // 单个订阅者异常不应阻断其他订阅者或后续面板切换。
            }
          }
        },
        peek() {
          return pending;
        },
        consume() {
          const value = pending;
          pending = null;
          return value;
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      };
    })();

    // 短信记录同时来自实时事件与 JSONL 日志：优先用稳定 id 去重，旧记录没有
    // id 时退回内容指纹，避免同一轮询快照里重复通知。
    function smsMessageKey(message) {
      if (!message || typeof message !== 'object') {
        return '';
      }
      if (message.id) {
        return `id:${message.id}`;
      }
      // 旧记录没有 id 时用 FNV-1a 指纹，避免把短信正文或号码明文写进已读存档。
      const raw = `${message.timestamp || ''}|${message.direction || ''}|${message.peer || ''}|${message.text || ''}`;
      let hash = 0x811c9dc5;
      for (let index = 0; index < raw.length; index += 1) {
        hash ^= raw.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
      return `raw:${hash.toString(36)}:${raw.length}`;
    }

    // 分页/轻量轮询会只返回增量短信：按消息键合并并保持时间顺序，最多保留最近一批避免内存无限增长。
    function mergeSmsMessages(previous, incoming, limit = 700) {
      const byKey = new Map();
      const add = (message) => {
        if (!message || typeof message !== 'object') {
          return;
        }
        const key = smsMessageKey(message) || `seq:${byKey.size}`;
        byKey.set(key, message);
      };
      for (const message of Array.isArray(previous) ? previous : []) {
        add(message);
      }
      for (const message of Array.isArray(incoming) ? incoming : []) {
        add(message);
      }
      const merged = [...byKey.values()].sort((a, b) => (
        String(a.timestamp || '').localeCompare(String(b.timestamp || ''))
      ));
      return merged.length > limit ? merged.slice(-limit) : merged;
    }

    // 联系人提示只保留展示字段并按键去重，避免分页/轻量快照反复合并时堆积重复项。
    function mergeContactHints(previous, incoming, limit = 6000) {
      const byKey = new Map();
      const add = (contact) => {
        if (!contact || typeof contact !== 'object') {
          return;
        }
        const key = contact.id || contact.number || contact.alias || contact.name;
        if (!key) {
          return;
        }
        byKey.set(key, contact);
      };
      for (const contact of Array.isArray(previous) ? previous : []) {
        add(contact);
      }
      for (const contact of Array.isArray(incoming) ? incoming : []) {
        add(contact);
      }
      const merged = [...byKey.values()];
      return merged.length > limit ? merged.slice(-limit) : merged;
    }

    // ── 短信已读状态 ─────────────────────────────────────────────
    // 以消息键记录“已读”，保存在 localStorage 让刷新后未读角标不丢；首次使用
    // （没有存档）时把当前快照里的历史短信全部视为已读建立基线，避免第一次打开
    // 面板就满屏未读。只有入站短信参与未读判断，发件箱不产生角标。
    const SMS_READ_STORAGE_KEY = 'dsh.sip-notify.sms-read.v1';
    const SMS_READ_MAX_KEYS = 2000;
    // 打开会话后停留一小会儿再落“已读”：既让未读气泡的高亮/标签能被看到，
    // 也避免切页时一闪而过；页面在后台标签时不计时，回到前台再开始。
    const SMS_READ_DELAY_MS = 1200;
    const smsReadStore = (() => {
      const read = new Set();
      let initialized = false;
      const listeners = new Set();
      let storage = null;
      try {
        storage = typeof localStorage !== 'undefined' ? localStorage : null;
      } catch {
        // 隐私模式或禁用存储时退回内存态已读。
        storage = null;
      }
      if (storage) {
        try {
          const parsed = JSON.parse(storage.getItem(SMS_READ_STORAGE_KEY) || 'null');
          if (parsed && typeof parsed === 'object' && Array.isArray(parsed.read)) {
            for (const key of parsed.read) {
              if (typeof key === 'string' && key) {
                read.add(key);
              }
            }
          }
          initialized = parsed?.baseline === true;
        } catch {
          // 损坏的存档按首次使用处理，重新建立基线。
        }
      }
      const trim = () => {
        while (read.size > SMS_READ_MAX_KEYS) {
          const oldest = read.values().next().value;
          if (oldest === undefined) {
            break;
          }
          read.delete(oldest);
        }
      };
      const persist = () => {
        if (!storage) {
          return;
        }
        try {
          storage.setItem(SMS_READ_STORAGE_KEY, JSON.stringify({
            baseline: initialized,
            read: [...read],
          }));
        } catch {
          // 存储配额/权限失败不影响本次会话内的未读状态。
        }
      };
      const emit = () => {
        for (const listener of [...listeners]) {
          try {
            listener();
          } catch {
            // 单个订阅者异常不影响其他视图刷新。
          }
        }
      };
      return {
        ensureBaseline(messages) {
          if (initialized) {
            return;
          }
          initialized = true;
          for (const message of Array.isArray(messages) ? messages : []) {
            const key = smsMessageKey(message);
            if (key) {
              read.add(key);
            }
          }
          trim();
          persist();
          emit();
        },
        isUnread(message) {
          if (!initialized || !message || message.direction !== 'in') {
            return false;
          }
          const key = smsMessageKey(message);
          return Boolean(key) && !read.has(key);
        },
        markRead(messages) {
          let changed = false;
          for (const message of Array.isArray(messages) ? messages : []) {
            if (!message || message.direction !== 'in') {
              continue;
            }
            const key = smsMessageKey(message);
            if (key && !read.has(key)) {
              read.add(key);
              changed = true;
            }
          }
          if (changed) {
            trim();
            persist();
            emit();
          }
          return changed;
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      };
    })();
