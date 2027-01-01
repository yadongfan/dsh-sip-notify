    // 当前页签对应的分域修订号；旧 Host 没有 revisions 时返回 null，由调用方退回整份 revision。
    function tabSectionRevision(snapshot, tab) {
      const revisions = snapshot && typeof snapshot.revisions === 'object' && snapshot.revisions
        ? snapshot.revisions
        : null;
      if (!revisions) {
        return null;
      }
      let key = '';
      if (tab === 'dial' || tab === 'contacts') {
        key = 'contacts';
      } else if (tab === 'calls') {
        key = 'calls';
      } else if (tab === 'ai') {
        key = 'ai';
      }
      if (!key) {
        return null;
      }
      return revisions[key] === undefined || revisions[key] === null ? null : String(revisions[key]);
    }

    // 出站短信状态 → 文案 key；直发短信为 sent，经手机网关的短信随回执更新。
    const SMS_OUT_STATUS_KEYS = {
      accepted: 'smsStatusAccepted',
      submitted: 'smsStatusSubmitted',
      sent: 'smsStatusSent',
      delivered: 'smsStatusDelivered',
      failed: 'smsStatusFailed',
    };

    /**
     * 左侧入口打开的 SIP 软电话面板：拨号盘、来电接听、实时/AI 通话、
     * 通话记录与 SIP MESSAGE 短信。状态每秒从 Host 轮询，实时音频走 HTTP 上行/长轮询。
     * @param {{ t?: (key: string) => string }} props 插槽注入的翻译函数。
     * @returns {object} React 元素。
     */
    function CallLogPanel(props) {
      const t = typeof props.t === 'function'
        ? props.t
        : (key) => zh[key] || key;
      const [data, setData] = useState(null);
      const dataRef = useRef(null);
      const [error, setError] = useState('');
      const [toasts, setToasts] = useState([]);
      // 若用户从全局短信通知进入，挂载前桥里已有待选会话：首屏直接落在“短信”
      // 标签，避免先闪一下拨号盘再跳转。
      const [tab, setTab] = useState(() => (smsPanelBridge.peek() ? 'messages' : 'dial'));
      // 设置视图直接内嵌在软电话面板里：点击齿轮立即切换，不再依赖插件页导航。
      const [settingsOpen, setSettingsOpen] = useState(false);
      const [dialNumber, setDialNumber] = useState('');
      const [dialMode, setDialMode] = useState('softphone');
      const [dialMessage, setDialMessage] = useState('');
      const [aiSelectedThread, setAiSelectedThread] = useState('');
      const [aiDetail, setAiDetail] = useState(null);
      const [loadingMore, setLoadingMore] = useState('');
      const [revisionTick, setRevisionTick] = useState(0);
      const [aiExpanded, setAiExpanded] = useState({});
      const [aiFailureExpanded, setAiFailureExpanded] = useState({});
      const [aiMemoryText, setAiMemoryText] = useState('');
      const [aiMemoryEditId, setAiMemoryEditId] = useState('');
      const [aiMemoryEditText, setAiMemoryEditText] = useState('');
      const [aiMemoryDeleteId, setAiMemoryDeleteId] = useState('');
      const [aiMemoryOpen, setAiMemoryOpen] = useState(false);
      const [aiMemoryPreview, setAiMemoryPreview] = useState(null);
      const [aiMemoryOrganizing, setAiMemoryOrganizing] = useState(false);
      const [aiMemoryShowRefs, setAiMemoryShowRefs] = useState(false);
      const [aiNoteDraft, setAiNoteDraft] = useState('');
      const [aiNoteCallId, setAiNoteCallId] = useState('');
      const [takingOver, setTakingOver] = useState(false);
      const modeSyncedRef = useRef(false);
      const [smsTo, setSmsTo] = useState(() => smsPanelBridge.peek()?.peer || '');
      const [smsText, setSmsText] = useState('');
      const [contactEditRequest, setContactEditRequest] = useState(null);
      const [busyAction, setBusyAction] = useState('');
      const [muted, setMuted] = useState(false);
      const [transferTarget, setTransferTarget] = useState('');
      const [, setSmsReadVersion] = useState(0);
      const [visibilityTick, setVisibilityTick] = useState(0);
      const audioRef = useRef(null);
      const bubblesRef = useRef(null);
      const contactEditNonceRef = useRef(0);
      const aiDetailRef = useRef(null);
      const requestSeq = useRef(0);
      const shellSeqRef = useRef(0);
      const shellBusyRef = useRef(false);
      const detailSeqRef = useRef(0);
      const selectedThreadRef = useRef('');
      const serverPagedRef = useRef(false);
      const refreshBusyRef = useRef(false);
      const refreshPendingRef = useRef(false);
      const tabRef = useRef(tab);
      const toastSeq = useRef(0);
      const toastTimers = useRef(new Set());
      const lastLoadErrorRef = useRef('');
      // 记忆弹窗的异步 AI 请求可能跨越关闭/切换客户：用令牌丢弃过期的预览结果。
      const aiMemoryRequestRef = useRef(0);
      const aiMemoryOpenRef = useRef(false);

      const stopAudio = () => {
        if (audioRef.current) {
          try {
            audioRef.current.stop();
          } catch {
            // 已经关闭的音频会话忽略。
          }
          audioRef.current = null;
        }
        setMuted(false);
      };

      const dismissToast = (id) => {
        setToasts((list) => list.filter((item) => item.id !== id));
      };

      const pushToast = (text, kind = 'info') => {
        const id = toastSeq.current + 1;
        toastSeq.current = id;
        setToasts((list) => [...list.slice(-3), { id, text: String(text), kind }]);
        const timer = setTimeout(() => {
          toastTimers.current.delete(timer);
          setToasts((list) => list.filter((item) => item.id !== id));
        }, kind === 'error' ? 7000 : 5000);
        toastTimers.current.add(timer);
      };

      const stateUrl = (params) => {
        const url = new URL('api/sip-notify/state', document.baseURI);
        if (params && typeof params === 'object') {
          for (const [key, value] of Object.entries(params)) {
            if (value !== undefined && value !== null && value !== '') {
              url.searchParams.set(key, String(value));
            }
          }
        }
        return url.href;
      };

      const fetchState = async (params = null) => {
        if (typeof fetch !== 'function' || typeof document === 'undefined') {
          throw new Error(t('phoneUnavailable'));
        }
        const response = await fetch(stateUrl(params), {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
        });
        if (!response.ok) {
          let message = `HTTP ${response.status}`;
          try {
            const body = await response.json();
            if (body?.error) {
              message = String(body.error);
            }
          } catch {
            // 非 JSON 错误响应保留 HTTP 状态码。
          }
          throw new Error(message);
        }
        const next = await response.json();
        if (!next || typeof next !== 'object' || !Array.isArray(next.live)) {
          throw new Error(t('callLogInvalid'));
        }
        return next;
      };

      const callRecordKey = (record) => {
        if (record?.callId) {
          return `call:${record.callId}`;
        }
        try {
          return `raw:${JSON.stringify(record)}`;
        } catch {
          return `raw:${record?.endedAt || record?.startedAt || ''}:${record?.recipient || ''}:${record?.kind || ''}`;
        }
      };

      const contactRowKey = (contact) => (
        contact?.id || `contact:${contact?.number || ''}:${contact?.alias || ''}:${contact?.name || ''}`
      );

      const aiCallKey = (call) => call?.id || `ai-call:${call?.startedAt || ''}:${call?.status || ''}`;

      const appendUnique = (existing, incoming, keyOf) => {
        const rows = Array.isArray(existing) ? existing.slice() : [];
        const seen = new Set(rows.map((item) => keyOf(item)));
        for (const item of Array.isArray(incoming) ? incoming : []) {
          const key = keyOf(item);
          if (!seen.has(key)) {
            seen.add(key);
            rows.push(item);
          }
        }
        return rows;
      };

      const commitAiDetail = (detail) => {
        aiDetailRef.current = detail || null;
        setAiDetail(detail || null);
      };

      const sameThreads = (left, right) => (
        Array.isArray(left) && Array.isArray(right)
        && left.length === right.length
        && left.every((item, index) => item?.key === right[index]?.key)
      );

      const load = async (options = {}) => {
        const seq = requestSeq.current + 1;
        requestSeq.current = seq;
        try {
          const params = {};
          if (options.aiThreadKey) {
            params.threadKey = options.aiThreadKey;
          }
          const next = await fetchState(Object.keys(params).length > 0 ? params : null);
          if (seq !== requestSeq.current) {
            return;
          }
          const prev = dataRef.current;
          const merged = { ...next };
          // 操作后的总览刷新仍保留用户已加载的更早会话，避免选中较旧会话时列表跳回第一页。
          if (prev && next.aiThreadsPage) {
            const freshThreads = Array.isArray(next.aiThreads) ? next.aiThreads : [];
            const freshKeys = new Set(freshThreads.map((thread) => thread?.key));
            const extras = (Array.isArray(prev.aiThreads) ? prev.aiThreads : [])
              .filter((thread) => thread && !freshKeys.has(thread.key));
            const total = Number(next.aiThreadsPage.total);
            if (extras.length > 0 && (!Number.isFinite(total) || total > freshThreads.length)) {
              const combined = sameThreads(freshThreads, prev.aiThreads)
                ? prev.aiThreads
                : [...freshThreads, ...extras];
              merged.aiThreads = combined.slice(0, Number.isFinite(total) && total > 0 ? total : combined.length);
              merged.aiThreadsPage = {
                ...next.aiThreadsPage,
                total: Number.isFinite(total) ? total : merged.aiThreads.length,
                hasMore: next.aiThreadsPage.hasMore === true
                  || (Number.isFinite(total) && merged.aiThreads.length < total),
              };
            }
          }
          if (prev) {
            merged.contactHints = mergeContactHints(prev.contactHints, next.contactHints);
          }
          dataRef.current = merged;
          setData(merged);
          if (Object.prototype.hasOwnProperty.call(next, 'aiThreadDetail')) {
            commitAiDetail(next.aiThreadDetail);
          }
          // 首次拿到快照时建立已读基线；之后到达的新入站短信才算未读。
          smsReadStore.ensureBaseline(Array.isArray(merged.messages) ? merged.messages : []);
          sidebarBadgeStore.setPhoneState(merged);
          if (!modeSyncedRef.current) {
            modeSyncedRef.current = true;
            setDialMode(next.aiModeEnabled === true ? 'ai' : 'softphone');
          }
          setError('');
          lastLoadErrorRef.current = '';
        } catch (err) {
          if (seq !== requestSeq.current) {
            return;
          }
          const message = String(err?.message || err);
          setError(message);
          if (message !== lastLoadErrorRef.current) {
            lastLoadErrorRef.current = message;
            pushToast(`${t('callLogError')}${message}`, 'error');
          }
        }
      };

      // 每秒只轮询实时状态和运行期新增短信，不再读取/传输联系人、通话记录和全部 AI 会话。
      const pollShell = async () => {
        if (shellBusyRef.current) {
          return;
        }
        shellBusyRef.current = true;
        const seq = shellSeqRef.current + 1;
        shellSeqRef.current = seq;
        try {
          const next = await fetchState({ section: 'shell' });
          if (seq !== shellSeqRef.current) {
            return;
          }
          const prev = dataRef.current;
          if (!prev) {
            return;
          }
          const mergedMessages = mergeSmsMessages(prev.messages, next.messages);
          const mergedHints = mergeContactHints(prev.contactHints, next.contactHints);
          const shellFields = [
            'live', 'incoming', 'missed', 'registration', 'features',
            'aiModeEnabled', 'aiAnswerScope', 'aiAnswerAllowlist', 'aiOwnerPeers', 'aiPhonePeers',
            'aiSmsPeers', 'aiUnread', 'defaultRecipient', 'revision',
          ];
          const messageKeys = (list) => (Array.isArray(list) ? list.map(smsMessageKey).join('|') : '');
          const legacyFields = ['contacts', 'calls', 'aiThreads', 'aiThreadDetail'];
          const changed = shellFields.some((key) => JSON.stringify(prev[key]) !== JSON.stringify(next[key]))
            || messageKeys(prev.messages) !== messageKeys(mergedMessages)
            || JSON.stringify(prev.contactHints || []) !== JSON.stringify(mergedHints)
            || legacyFields.some((key) => (
              Object.prototype.hasOwnProperty.call(next, key)
              && JSON.stringify(prev[key]) !== JSON.stringify(next[key])
            ));
          // 空闲时（通话/未读/修订都没变化）不替换 data，避免每秒重渲染已加载的数百行列表。
          if (changed) {
            const merged = {
              ...prev,
              ...next,
              messages: mergedMessages,
              contactHints: mergedHints,
            };
            dataRef.current = merged;
            setData(merged);
            smsReadStore.ensureBaseline(merged.messages);
            sidebarBadgeStore.setPhoneState(merged);
          }
          if (!modeSyncedRef.current) {
            modeSyncedRef.current = true;
            setDialMode(next.aiModeEnabled === true ? 'ai' : 'softphone');
          }
          setError('');
          lastLoadErrorRef.current = '';
          // 优先按页签对应的分域修订号决定是否刷新：AI 会话更新不应让联系人页多取一页，
          // 反之亦然。旧 Host 快照不带 revisions 时保留整份 revision 的保守行为。
          const activeRevision = tabSectionRevision(next, tabRef.current);
          const previousActiveRevision = tabSectionRevision(prev, tabRef.current);
          if (activeRevision !== null && previousActiveRevision !== null) {
            if (activeRevision !== previousActiveRevision) {
              setRevisionTick((value) => value + 1);
            }
          } else if (prev.revision && next.revision && prev.revision !== next.revision) {
            setRevisionTick((value) => value + 1);
          }
        } catch (err) {
          if (seq !== shellSeqRef.current) {
            return;
          }
          const message = String(err?.message || err);
          setError(message);
          if (message !== lastLoadErrorRef.current) {
            lastLoadErrorRef.current = message;
            pushToast(`${t('callLogError')}${message}`, 'error');
          }
        } finally {
          if (seq === shellSeqRef.current) {
            shellBusyRef.current = false;
          }
        }
      };

      const postAction = async (body) => {
        setBusyAction(body.action);
        try {
          const response = await fetch(new URL('api/sip-notify/action', document.baseURI).href, {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          let payload = null;
          try {
            payload = await response.json();
          } catch {
            // 非 JSON 响应使用 HTTP 状态码。
          }
          if (!response.ok || payload?.ok === false) {
            throw new Error(payload?.error || `HTTP ${response.status}`);
          }
          return payload;
        } catch (err) {
          pushToast(`${t('phoneActionError')}${String(err?.message || err)}`, 'error');
          throw err;
        } finally {
          setBusyAction('');
          // 动作失败（例如外呼被对方拒接）同样会新增一条通话记录；无论成败都刷新快照，
          // 否则记录会停留在旧数据里，切到“通话记录”页签时看不到刚结束的呼叫。
          await load({ aiThreadKey: selectedThreadRef.current || undefined });
        }
      };

      // ── 分页加载：联系人/AI 会话搜索与各列表“加载更多”都走轻量 section 请求 ──
      const loadContactSearch = async (query, offset = 0, limit = 50) => {
        try {
          const next = await fetchState({
            section: 'contacts',
            contactsOffset: offset,
            contactsLimit: limit,
            contactsQuery: query,
          });
          const page = next.contactsPage || {};
          return {
            contacts: Array.isArray(next.contacts) ? next.contacts : [],
            total: Number(page.total) || 0,
            hasMore: page.hasMore === true,
          };
        } catch (err) {
          pushToast(`${t('callLogError')}${String(err?.message || err)}`, 'error');
          throw err;
        }
      };

      const loadMoreContacts = async () => {
        if (loadingMore) return;
        setLoadingMore('contacts');
        try {
          const current = dataRef.current || {};
          const existing = Array.isArray(current.contacts) ? current.contacts : [];
          const next = await fetchState({
            section: 'contacts',
            contactsOffset: existing.length,
            contactsLimit: 50,
            contactsQuery: current.contactsPage?.query || '',
          });
          const rows = appendUnique(existing, next.contacts, contactRowKey);
          setData((prevState) => {
            const base = prevState || dataRef.current || {};
            const merged = {
              ...base,
              contacts: rows,
              contactsPage: {
                ...(next.contactsPage || {}),
                offset: 0,
                limit: rows.length,
                hasMore: next.contactsPage?.hasMore === true,
              },
              contactHints: mergeContactHints(base.contactHints, next.contactHints),
            };
            dataRef.current = merged;
            sidebarBadgeStore.setPhoneState(merged);
            return merged;
          });
        } catch (err) {
          pushToast(`${t('callLogError')}${String(err?.message || err)}`, 'error');
        } finally {
          setLoadingMore('');
        }
      };

      const loadMoreCalls = async () => {
        if (loadingMore) return;
        setLoadingMore('calls');
        try {
          const current = dataRef.current || {};
          const existing = Array.isArray(current.calls) ? current.calls : [];
          const next = await fetchState({
            section: 'calls',
            callsOffset: existing.length,
            callsLimit: 30,
          });
          const rows = appendUnique(existing, next.calls, callRecordKey);
          setData((prevState) => {
            const base = prevState || dataRef.current || {};
            const merged = {
              ...base,
              calls: rows,
              callsPage: {
                ...(next.callsPage || {}),
                offset: 0,
                limit: rows.length,
                hasMore: next.callsPage?.hasMore === true,
              },
              contactHints: mergeContactHints(base.contactHints, next.contactHints),
            };
            dataRef.current = merged;
            sidebarBadgeStore.setPhoneState(merged);
            return merged;
          });
        } catch (err) {
          pushToast(`${t('callLogError')}${String(err?.message || err)}`, 'error');
        } finally {
          setLoadingMore('');
        }
      };

      const loadMoreAiThreads = async () => {
        if (loadingMore) return;
        setLoadingMore('aiThreads');
        try {
          const current = dataRef.current || {};
          const existing = Array.isArray(current.aiThreads) ? current.aiThreads : [];
          const next = await fetchState({
            section: 'aiThreads',
            threadOffset: existing.length,
            threadLimit: 30,
          });
          const rows = appendUnique(existing, next.aiThreads, (thread) => thread?.key);
          setData((prevState) => {
            const base = prevState || dataRef.current || {};
            const merged = {
              ...base,
              aiThreads: rows,
              aiThreadsPage: {
                ...(next.aiThreadsPage || {}),
                offset: 0,
                limit: rows.length,
                total: Number.isFinite(Number(next.aiThreadsPage?.total))
                  ? Number(next.aiThreadsPage.total)
                  : rows.length,
                hasMore: next.aiThreadsPage?.hasMore === true,
              },
              aiUnread: Number.isFinite(Number(next.aiUnread)) ? Number(next.aiUnread) : base.aiUnread,
              contactHints: mergeContactHints(base.contactHints, next.contactHints),
            };
            dataRef.current = merged;
            sidebarBadgeStore.setPhoneState(merged);
            return merged;
          });
        } catch (err) {
          pushToast(`${t('callLogError')}${String(err?.message || err)}`, 'error');
        } finally {
          setLoadingMore('');
        }
      };

      const loadAiDetail = async (threadKey, options = {}) => {
        if (!threadKey) {
          if (!options.append) commitAiDetail(null);
          return null;
        }
        const append = options.append === true;
        const seq = detailSeqRef.current + 1;
        detailSeqRef.current = seq;
        const offset = append ? (aiDetailRef.current?.calls?.length || 0) : 0;
        try {
          const next = await fetchState({
            section: 'aiThread',
            threadKey,
            callOffset: offset,
            callLimit: options.limit || 10,
          });
          if (seq !== detailSeqRef.current) {
            return null;
          }
          const detail = next.aiThreadDetail || null;
          if (!detail) {
            if (!append) {
              commitAiDetail(null);
              const latestKey = dataRef.current?.aiThreads?.[0]?.key || '';
              if (selectedThreadRef.current === threadKey && latestKey && latestKey !== threadKey) {
                selectedThreadRef.current = latestKey;
                setAiSelectedThread(latestKey);
                await loadAiDetail(latestKey);
              }
            }
            return null;
          }
          const previous = aiDetailRef.current;
          if (append && previous?.thread?.key === detail.thread?.key) {
            const calls = appendUnique(previous.calls, detail.calls, aiCallKey);
            commitAiDetail({
              ...detail,
              calls,
              callsPage: {
                ...(detail.callsPage || {}),
                offset: 0,
                limit: calls.length,
                total: Number.isFinite(Number(detail.callsPage?.total))
                  ? Number(detail.callsPage.total)
                  : calls.length,
                hasMore: detail.callsPage?.hasMore === true,
              },
            });
          } else {
            commitAiDetail(detail);
          }
          return detail;
        } catch (err) {
          if (seq === detailSeqRef.current) {
            pushToast(`${t('callLogError')}${String(err?.message || err)}`, 'error');
          }
          return null;
        }
      };

      const loadMoreAiCalls = async () => {
        if (loadingMore) return;
        const current = aiDetailRef.current;
        if (!current?.thread?.key) return;
        setLoadingMore('aiCalls');
        try {
          await loadAiDetail(current.thread.key, { append: true, limit: 10 });
        } finally {
          setLoadingMore('');
        }
      };

      const reloadContactsFirst = async () => {
        const next = await fetchState({
          section: 'contacts',
          contactsOffset: 0,
          contactsLimit: 50,
          contactsQuery: '',
        });
        const rows = Array.isArray(next.contacts) ? next.contacts : [];
        setData((prevState) => {
          const base = prevState || dataRef.current || {};
          const merged = {
            ...base,
            contacts: rows,
            contactsPage: {
              ...(next.contactsPage || {}),
              offset: 0,
              limit: rows.length,
              total: Number.isFinite(Number(next.contactsPage?.total))
                ? Number(next.contactsPage.total)
                : rows.length,
              hasMore: next.contactsPage?.hasMore === true,
            },
            contactHints: mergeContactHints(base.contactHints, next.contactHints),
            revision: next.revision || base.revision,
          };
          dataRef.current = merged;
          sidebarBadgeStore.setPhoneState(merged);
          return merged;
        });
      };

      const reloadCallsFirst = async () => {
        const next = await fetchState({ section: 'calls', callsOffset: 0, callsLimit: 30 });
        const rows = Array.isArray(next.calls) ? next.calls : [];
        setData((prevState) => {
          const base = prevState || dataRef.current || {};
          const merged = {
            ...base,
            calls: rows,
            callsPage: {
              ...(next.callsPage || {}),
              offset: 0,
              limit: rows.length,
              hasMore: next.callsPage?.hasMore === true,
            },
            contactHints: mergeContactHints(base.contactHints, next.contactHints),
            revision: next.revision || base.revision,
          };
          dataRef.current = merged;
          sidebarBadgeStore.setPhoneState(merged);
          return merged;
        });
      };

      const reloadAiFirst = async () => {
        const next = await fetchState({ section: 'aiThreads', threadOffset: 0, threadLimit: 30 });
        const fresh = Array.isArray(next.aiThreads) ? next.aiThreads : [];
        const freshKeys = new Set(fresh.map((thread) => thread?.key));
        const previousThreads = Array.isArray(dataRef.current?.aiThreads) ? dataRef.current.aiThreads : [];
        const fallbackThread = fresh[0] || previousThreads.find((thread) => thread && !freshKeys.has(thread.key)) || null;
        const selectedKey = selectedThreadRef.current || fallbackThread?.key || '';
        setData((prevState) => {
          const base = prevState || dataRef.current || {};
          const loadedThreads = Array.isArray(base.aiThreads) ? base.aiThreads : [];
          const extras = loadedThreads.filter((thread) => thread && !freshKeys.has(thread.key));
          const total = Number(next.aiThreadsPage?.total);
          const keepExtras = extras.length > 0 && (!Number.isFinite(total) || total > fresh.length);
          const combined = keepExtras ? [...fresh, ...extras].slice(0, Number.isFinite(total) && total > 0 ? total : undefined) : fresh;
          const merged = {
            ...base,
            aiThreads: combined,
            aiThreadsPage: {
              ...(next.aiThreadsPage || {}),
              offset: 0,
              limit: combined.length,
              total: Number.isFinite(total) ? total : combined.length,
              hasMore: next.aiThreadsPage?.hasMore === true || (Number.isFinite(total) && combined.length < total),
            },
            aiUnread: Number.isFinite(Number(next.aiUnread)) ? Number(next.aiUnread) : base.aiUnread,
            contactHints: mergeContactHints(base.contactHints, next.contactHints),
            revision: next.revision || base.revision,
          };
          dataRef.current = merged;
          sidebarBadgeStore.setPhoneState(merged);
          return merged;
        });
        if (selectedKey) {
          selectedThreadRef.current = selectedKey;
          setAiSelectedThread((current) => (current === selectedKey ? current : selectedKey));
          await loadAiDetail(selectedKey);
        }
      };

      const startAudio = async (callId) => {
        stopAudio();
        try {
          const session = await createSoftphoneAudio(callId, {
            onError: (err) => pushToast(`${t('phoneAudioError')}${String(err?.message || err)}`, 'error'),
          });
          audioRef.current = session;
          setMuted(false);
        } catch (err) {
          pushToast(`${t('phoneMicError')}${String(err?.message || err)}`, 'error');
        }
      };

      useEffect(() => {
        tabRef.current = tab;
      }, [tab]);

      useEffect(() => {
        void load();
        const timer = setInterval(() => {
          // 页面不可见时不做后台轮询，避免隐藏标签页长期消耗请求与 CPU；
          // 回到前台时由 visibilitychange 监听立即补一次。
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            return;
          }
          void pollShell();
        }, 1000);
        return () => {
          clearInterval(timer);
          requestSeq.current += 1;
          shellSeqRef.current += 1;
          shellBusyRef.current = false;
          detailSeqRef.current += 1;
          for (const toastTimer of toastTimers.current) {
            clearTimeout(toastTimer);
          }
          toastTimers.current.clear();
          stopAudio();
        };
      }, []);

      // 列表数据修订变化后只刷新当前页签的第一页，避免为了发现新记录而每秒全量重载。
      useEffect(() => {
        if (!revisionTick) {
          return;
        }
        if (refreshBusyRef.current) {
          refreshPendingRef.current = true;
          return;
        }
        refreshBusyRef.current = true;
        const run = async () => {
          try {
            if (tab === 'dial' || tab === 'contacts') {
              await reloadContactsFirst();
            } else if (tab === 'calls') {
              await reloadCallsFirst();
            } else if (tab === 'ai') {
              await reloadAiFirst();
            }
          } catch {
            // 后台刷新失败保留已有数据，下轮轮询或手动刷新会重试。
          } finally {
            refreshBusyRef.current = false;
            if (refreshPendingRef.current) {
              refreshPendingRef.current = false;
              setRevisionTick((value) => value + 1);
            }
          }
        };
        void run();
      }, [revisionTick]);

      // 订阅通知点击：面板已挂载时立即切到“短信”并选中对端；挂载前写入的
      // 待选会话已由上面的初始状态消费，这里只清掉桥里残留的待选标记。
      useEffect(() => {
        const applyPendingSmsThread = () => {
          const pending = smsPanelBridge.consume();
          if (!pending) {
            return;
          }
          setSettingsOpen(false);
          setTab('messages');
          setSmsTo(pending.peer);
        };
        if (smsPanelBridge.peek()) {
          applyPendingSmsThread();
        }
        return smsPanelBridge.subscribe(applyPendingSmsThread);
      }, []);

      // 已读集合变化时让面板重渲染：角标、未读行样式与气泡高亮一起更新。
      useEffect(() => smsReadStore.subscribe(() => {
        setSmsReadVersion((value) => value + 1);
      }), []);

      // 页面从后台回到前台时重新开始“停留后标已读”的计时。
      useEffect(() => {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
          return undefined;
        }
        const handleVisibility = () => {
          if (document.visibilityState !== 'hidden') {
            setVisibilityTick((value) => value + 1);
            void pollShell();
          }
        };
        document.addEventListener('visibilitychange', handleVisibility);
        return () => document.removeEventListener('visibilitychange', handleVisibility);
      }, []);

      const liveCalls = Array.isArray(data?.live) ? data.live : [];
      const activeCall = liveCalls.find((call) => call.state === 'active' || call.state === 'answering') || null;
      const incoming = Array.isArray(data?.incoming) ? data.incoming[0] : null;
      const incomingAutoAnswering = Boolean(
        incoming && incoming.aiAutoAnswer === true && !(Number(incoming.aiAutoAnswerDelayMs) > 0),
      );
      // 面板状态药丸必须反映真实 SIP 状态：只有栈已启动且（需要注册时）注册仍在
      // 有效期内才算“就绪”；未配置、未连接与注册中分别提示，避免固定显示就绪。
      // 药丸颜色随状态切换（绿=就绪、琥珀=注册中、红=未连接/未配置），
      // 模式只以文字呈现，避免与连接状态各占一枚角标。
      const registration = data?.registration || null;
      let phoneStatusLabel = t('phoneOnline');
      let phoneStatusModifier = '';
      if (data && registration) {
        if (registration.configured === false) {
          phoneStatusLabel = t('phoneUnconfigured');
          phoneStatusModifier = ' offline';
        } else if (!registration.stackActive) {
          phoneStatusLabel = t('phoneOffline');
          phoneStatusModifier = ' offline';
        } else if (registration.registerRequired !== false && !registration.registered) {
          phoneStatusLabel = t('phoneRegistering');
          phoneStatusModifier = ' pending';
        }
      }
      // 接听模式以 Host 快照为准：其他页面/设备切换 aiModeEnabled 后，下一次
      // 轮询就能让分段按钮、提示文案与侧栏图标一起跟上，不再各说各话。
      // AI 功能组件关闭时强制回到实时通话模式；旧 Host 没有 components 字段时按启用处理。
      const aiEnabled = !data || data.components?.ai !== false;
      const activeMode = aiEnabled && data && typeof data.aiModeEnabled === 'boolean'
        ? (data.aiModeEnabled ? 'ai' : 'softphone')
        : dialMode;
      const activeModeLabel = activeMode === 'ai' ? t('phoneAiMode') : t('phoneSoftMode');

      useEffect(() => {
        if (!aiEnabled && tab === 'ai') {
          setTab('dial');
        }
      }, [aiEnabled, tab]);

      useEffect(() => {
        if (audioRef.current && (!activeCall || activeCall.callId !== audioRef.current.callId)) {
          stopAudio();
        }
      }, [activeCall?.callId]);

      const contacts = Array.isArray(data?.contacts) ? data.contacts : [];
      serverPagedRef.current = Boolean(data?.aiThreadsPage || data?.contactsPage || data?.callsPage);
      const contactLookup = React.useMemo(() => buildContactIndex([
        ...contacts,
        ...(Array.isArray(data?.contactHints) ? data.contactHints : []),
      ]), [contacts, data?.contactHints]);
      const contactTotal = Number.isFinite(Number(data?.contactsPage?.total))
        ? Number(data.contactsPage.total)
        : contacts.length;
      // 拨号/短信页的快捷联系人最多各画一屏，其余引导到联系人页搜索，避免一次创建数千个按钮。
      const dialContacts = contacts.slice(0, 24);
      const smsContacts = contacts.slice(0, 12);
      const peerAlias = (peer) => matchContact(contactLookup, peer)?.alias || '';
      const displayPeer = (peer) => contactSummary(contactLookup, peer, peerAlias(peer)).label;
      // 短信会话头部只做身份入口：点击姓名/号码带着当前资料跳到联系人页编辑，
      // 陌生号码则预填到新建表单，避免在短信里再维护一套重复的 AI 开关。
      const openContactSettings = (peer) => {
        const number = String(peer || '').trim();
        if (!number) return;
        contactEditNonceRef.current += 1;
        setContactEditRequest({
          number,
          contact: matchContact(contactLookup, number) || null,
          nonce: contactEditNonceRef.current,
        });
        setSettingsOpen(false);
        setTab('contacts');
      };

      const messages = Array.isArray(data?.messages) ? data.messages : [];
      const threads = React.useMemo(() => {
        const threadMap = new Map();
        for (const message of messages) {
          if (!message?.peer) {
            continue;
          }
          if (!threadMap.has(message.peer)) {
            threadMap.set(message.peer, []);
          }
          threadMap.get(message.peer).push(message);
        }
        return [...threadMap.entries()].map(([peer, items]) => {
          const sorted = items.slice().sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
          return { peer, items: sorted, last: sorted[sorted.length - 1] };
        }).sort((a, b) => String(b.last?.timestamp || '').localeCompare(String(a.last?.timestamp || '')));
      }, [messages]);
      const activeThread = threads.find((thread) => thread.peer === smsTo.trim()) || null;
      const unreadCount = (items) => (Array.isArray(items) ? items : [])
        .filter((message) => smsReadStore.isUnread(message)).length;
      const unreadByPeer = new Map();
      let totalUnread = 0;
      for (const thread of threads) {
        const count = unreadCount(thread.items);
        unreadByPeer.set(thread.peer, count);
        totalUnread += count;
      }
      const unreadBadge = (count, className) => (count > 0
        ? h('span', {
          className,
          title: `${count} ${t('phoneSmsUnread')}`,
          'aria-label': `${count} ${t('phoneSmsUnread')}`,
        }, count > 99 ? '99+' : String(count))
        : null);
      const activeThreadUnreadKey = activeThread
        ? activeThread.items.filter((message) => smsReadStore.isUnread(message))
          .map(smsMessageKey).join('|')
        : '';
      const activeThreadLastKey = activeThread && activeThread.items.length > 0
        ? smsMessageKey(activeThread.items[activeThread.items.length - 1])
        : '';

      // 打开会话或收到新消息时把气泡列表滚到最新一条；旧内容保持在上方可回看。
      useEffect(() => {
        const node = bubblesRef.current;
        if (!node || tab !== 'messages' || !activeThread) {
          return;
        }
        const top = node.scrollHeight;
        if (typeof node.scrollTo === 'function') {
          node.scrollTo({ top });
        } else {
          node.scrollTop = top;
        }
      }, [tab, activeThread?.peer, activeThreadLastKey]);

      // 会话处于当前“短信”标签且页面可见时，停留 SMS_READ_DELAY_MS 后把这些
      // 未读入站消息标为已读；切走标签/会话或页面隐藏都会取消计时。
      useEffect(() => {
        if (tab !== 'messages' || !activeThread || !activeThreadUnreadKey) {
          return undefined;
        }
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          return undefined;
        }
        const items = activeThread.items;
        const timer = setTimeout(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            return;
          }
          smsReadStore.markRead(items);
        }, SMS_READ_DELAY_MS);
        return () => clearTimeout(timer);
      }, [tab, activeThread?.peer, activeThreadUnreadKey, visibilityTick]);

      const handleDial = async () => {
        if (busyAction || activeCall) {
          return;
        }
        const number = dialNumber.trim();
        if (!number) {
          pushToast(t('phoneDialInvalid'), 'error');
          return;
        }
        if (activeMode === 'ai' && !dialMessage.trim()) {
          pushToast(t('phoneAiMessageRequired'), 'error');
          return;
        }
        try {
          const result = await postAction({
            action: 'dial',
            number,
            mode: activeMode,
            message: activeMode === 'ai' ? dialMessage : undefined,
          });
          if (activeMode === 'ai') {
            setDialMessage('');
            pushToast(result?.transcript ? `${t('phoneReply')}：${result.transcript}` : t('phoneAiDone'), 'success');
          } else if (result?.call?.callId) {
            await startAudio(result.call.callId);
          }
        } catch {
          // postAction 已显示错误提示。
        }
      };

      const handleAnswer = async (call, mode) => {
        try {
          const result = await postAction({ action: 'answer', callId: call.callId, mode });
          if (mode === 'softphone' && result?.call?.callId) {
            await startAudio(result.call.callId);
          }
        } catch {
          // postAction 已显示错误提示。
        }
      };

      const handleDecline = async (call) => {
        try {
          await postAction({ action: 'decline', callId: call.callId });
        } catch {
          // postAction 已显示错误提示。
        }
      };

      const handleHangup = async (call) => {
        try {
          await postAction({ action: 'hangup', callId: call.callId });
          // 只有 Host 确认挂断后才停止本地音频；失败时保留通话条与声音，
          // 让用户能看到错误并重试，而不是出现“界面没了但线路还在”的假挂断。
          stopAudio();
        } catch {
          // postAction 已显示错误提示。
        }
      };

      const handleTransfer = async (call) => {
        const target = transferTarget.trim();
        if (!target) {
          pushToast(t('phoneTransferInvalid'), 'error');
          return;
        }
        try {
          await postAction({ action: 'transfer', callId: call.callId, target });
          setTransferTarget('');
          pushToast(t('phoneTransferSent'), 'success');
        } catch {
          // postAction 已显示错误提示。
        }
      };

      const handleSendSms = async () => {
        const to = smsTo.trim();
        const text = smsText.trim();
        if (!to || !text) {
          pushToast(t('phoneSmsRequired'), 'error');
          return;
        }
        try {
          await postAction({ action: 'sms', to, text });
          setSmsText('');
        } catch {
          // postAction 已显示错误提示。
        }
      };

      // 联系人 CRUD 通过同一个 action 接口落盘；失败时把可读原因返回给表单，
      // 成功后的 load() 会更新 contacts 并同步到所有展示号码的位置。
      const handleContactSave = async (contact, options = {}) => {
        const saveResult = await postAction({ action: 'contact-save', contact });
        if (saveResult?.warning) pushToast(String(saveResult.warning), 'error');
        const aiDraft = options && options.ai && typeof options.ai === 'object' ? options.ai : null;
        const peer = String(contact?.number || '').trim();
        if (aiDraft && peer) {
          const applyAi = async (action, enabled) => {
            const result = await postAction({ action, number: peer, enabled: enabled === true });
            if (result?.warning) pushToast(String(result.warning), 'error');
          };
          try {
            // 新增表单里的开关先暂存在本地；联系人落盘后再按依赖顺序写入 Host：
            // 机主会隐含电话/短信并清除屏蔽，因此先处理机主，再处理电话与短信的单独覆盖。
            if (aiDraft.owner === true) {
              await applyAi('set-ai-owner', true);
            } else {
              if (aiDraft.owner === false) await applyAi('set-ai-owner', false);
              if (aiDraft.phone !== undefined) await applyAi('set-ai-phone', aiDraft.phone === true);
              if (aiDraft.sms !== undefined) await applyAi('set-ai-sms', aiDraft.sms === true);
            }
          } catch {
            // postAction 已弹出具体失败原因；联系人已保存，不让表单因开关写入失败而停留在可重复提交状态。
          }
        }
        setTab('contacts');
        pushToast(t('phoneContactSaved'), 'success');
      };

      // 联系人卡片操作栏的这三个开关：机主写回 aiOwnerPeers，AI 电话联动
      // aiAnswerAllowlist / 按号码关闭覆盖，AI 短信写联系人存储；都由 Host 统一判定。
      const handleToggleAiSwitch = async (number, kind, enabled) => {
        const peer = String(number || '').trim();
        if (!peer || busyAction) return;
        const action = kind === 'owner' ? 'set-ai-owner' : kind === 'phone' ? 'set-ai-phone' : 'set-ai-sms';
        try {
          const result = await postAction({ action, number: peer, enabled: enabled === true });
          // 配置写回失败时 Host 已用内存覆盖让本次运行生效，这里只提示用户去设置页确认保存。
          if (result?.warning) pushToast(String(result.warning), 'error');
        } catch {
          // postAction 已显示错误提示。
        }
      };

      const handleContactDelete = async (id) => {
        const result = await postAction({ action: 'contact-delete', id });
        if (result?.warning) pushToast(String(result.warning), 'error');
        pushToast(t('phoneContactDeleted'), 'success');
      };

      // ── AI 模式：切换、接管、客户会话/记忆动作 ────────────────────
      const handleModeChange = async (mode) => {
        if (busyAction || mode === activeMode || (mode === 'ai' && !aiEnabled)) return;
        try {
          const result = await postAction({ action: 'set-ai-mode', enabled: mode === 'ai' });
          setDialMode(mode);
          if (result?.warning) {
            pushToast(String(result.warning), 'error');
          } else {
            pushToast(mode === 'ai' ? t('phoneModeSwitchAi') : t('phoneModeSwitchSoft'), 'success');
          }
        } catch {
          // postAction 已提示错误；保持原模式。
        }
      };

      const handleTakeover = async (call) => {
        if (takingOver || !call?.callId) return;
        setTakingOver(true);
        let session = null;
        try {
          // 先取得麦克风/建立音频通道，成功后再请求 Host 暂停 AI 并播报接管提示。
          session = await createSoftphoneAudio(call.callId, {
            startMuted: true,
            onError: (err) => pushToast(`${t('phoneAudioError')}${String(err?.message || err)}`, 'error'),
          });
          await postAction({ action: 'takeover', callId: call.callId });
          audioRef.current = session;
          session.setMuted(false);
          setMuted(false);
          pushToast(t('phoneAiTakeoverReady'), 'success');
        } catch (err) {
          try {
            session?.stop();
          } catch {
            // 已经释放的音频会话忽略。
          }
          if (audioRef.current === session) audioRef.current = null;
          pushToast(`${t('phoneAiTakeoverFailed')}${String(err?.message || err)}`, 'error');
        } finally {
          setTakingOver(false);
        }
      };

      const handleAiThreadSelect = async (thread) => {
        selectedThreadRef.current = thread.key;
        setAiSelectedThread(thread.key);
        if (thread.unread) {
          try {
            await postAction({ action: 'ai-thread-read', threadKey: thread.key });
          } catch {
            // 已读失败不影响查看内容；下次打开会重试。
            if (serverPagedRef.current) {
              await loadAiDetail(thread.key);
            }
          }
        } else if (serverPagedRef.current) {
          await loadAiDetail(thread.key);
        }
      };

      const aiMemoryCharCount = (value) => Array.from(String(value ?? '')).length;

      const openAiMemory = (thread) => {
        // 显式记录从哪条会话打开：默认选中最近会话时 aiSelectedThread 还是空串，
        // 记忆动作直接用它会把 threadKey='' 发给 Host 导致保存失败。
        selectedThreadRef.current = thread.key;
        setAiSelectedThread(thread.key);
        setAiMemoryEditId('');
        setAiMemoryEditText('');
        setAiMemoryDeleteId('');
        setAiMemoryPreview(null);
        setAiMemoryOrganizing(false);
        setAiMemoryShowRefs(false);
        aiMemoryRequestRef.current += 1;
        aiMemoryOpenRef.current = true;
        setAiMemoryOpen(true);
      };

      const closeAiMemory = () => {
        aiMemoryRequestRef.current += 1;
        aiMemoryOpenRef.current = false;
        setAiMemoryOpen(false);
        setAiMemoryEditId('');
        setAiMemoryEditText('');
        setAiMemoryDeleteId('');
        setAiMemoryPreview(null);
        setAiMemoryOrganizing(false);
        setAiMemoryShowRefs(false);
      };

      const handleAiMemoryAdd = async (threadKey) => {
        const value = aiMemoryText.trim();
        if (!threadKey || !value || aiMemoryCharCount(value) > 500) {
          pushToast(t('phoneAiMemoryError'), 'error');
          return;
        }
        try {
          const result = await postAction({ action: 'ai-memory-add', threadKey, text: value });
          setAiMemoryText('');
          // 加入后若把旧记忆挤出预算，不弹一堆警告，直接请 AI 合并整理并给出可修改的预览。
          if (result?.overBudget && aiMemoryOpenRef.current) void handleAiMemoryOrganize(threadKey, { auto: true });
        } catch {
          // postAction 已提示。
        }
      };

      const handleAiMemoryUpdate = async (threadKey, memory) => {
        const memoryId = memory?.id || '';
        const value = aiMemoryEditText.trim();
        const max = memory?.source === 'ai' ? AI_MEMORY_LIMITS.organizedChars : AI_MEMORY_LIMITS.manualEntryChars;
        if (!threadKey || !memoryId || !value || aiMemoryCharCount(value) > max) {
          pushToast(formatMemoryText(t('phoneAiMemoryLengthError'), { max }), 'error');
          return;
        }
        try {
          await postAction({ action: 'ai-memory-update', threadKey, memoryId, text: value });
          setAiMemoryEditId('');
          setAiMemoryEditText('');
        } catch {
          // postAction 已提示。
        }
      };

      const handleAiMemoryDelete = async (threadKey, memoryId) => {
        if (!threadKey || !memoryId) return;
        try {
          await postAction({ action: 'ai-memory-delete', threadKey, memoryId });
          setAiMemoryDeleteId('');
          if (aiMemoryEditId === memoryId) {
            setAiMemoryEditId('');
            setAiMemoryEditText('');
          }
        } catch {
          // postAction 已提示。
        }
      };

      const handleAiMemoryOrganize = async (threadKey, options = {}) => {
        if (!threadKey || aiMemoryOrganizing) return;
        const requestId = aiMemoryRequestRef.current + 1;
        aiMemoryRequestRef.current = requestId;
        setAiMemoryOrganizing(true);
        setAiMemoryEditId('');
        setAiMemoryEditText('');
        setAiMemoryDeleteId('');
        try {
          const result = await postAction({ action: 'ai-memory-organize', threadKey });
          const preview = result?.preview;
          if (requestId !== aiMemoryRequestRef.current || !aiMemoryOpenRef.current) return;
          if (!preview || typeof preview.text !== 'string') {
            pushToast(t('phoneAiMemoryAiFailed'), 'error');
            return;
          }
          setAiMemoryPreview({
            ...preview,
            draft: preview.text,
            auto: Boolean(options.auto),
          });
        } catch {
          // postAction 已提示错误；保留原有记忆和弹窗状态。
        } finally {
          if (requestId === aiMemoryRequestRef.current) setAiMemoryOrganizing(false);
        }
      };

      const handleAiMemoryApply = async (threadKey) => {
        const preview = aiMemoryPreview;
        if (!preview || !threadKey) return;
        const value = String(preview.draft ?? '').trim();
        const max = Number(preview.maxChars) || AI_MEMORY_LIMITS.organizedChars;
        if (!value || aiMemoryCharCount(value) > max) {
          pushToast(formatMemoryText(t('phoneAiMemoryLengthError'), { max }), 'error');
          return;
        }
        try {
          await postAction({
            action: 'ai-memory-organize-apply',
            threadKey,
            text: value,
            signature: preview.signature,
            notes: Array.isArray(preview.notes) ? preview.notes : [],
          });
          setAiMemoryPreview(null);
          pushToast(t('phoneAiMemoryAiDone'), 'success');
        } catch {
          // postAction 已提示；保留预览，用户可重试或重新整理。
        }
      };

      const handleAiMemoryUndo = async (threadKey) => {
        if (!threadKey) return;
        try {
          await postAction({ action: 'ai-memory-organize-undo', threadKey });
          setAiMemoryPreview(null);
          pushToast(t('phoneAiMemoryAiUndoDone'), 'success');
        } catch {
          // postAction 已提示。
        }
      };

      const handleAiCallHandle = async (call, handled) => {
        try {
          await postAction({ action: 'ai-call-handle', callId: call.id, handled: !handled });
        } catch {
          // postAction 已提示。
        }
      };

      const handleAiNoteSave = async (callId) => {
        try {
          await postAction({ action: 'ai-call-note', callId, note: aiNoteDraft });
          setAiNoteCallId('');
          setAiNoteDraft('');
        } catch {
          // postAction 已提示。
        }
      };

      const renderDial = () => h('div', { className: 'sip-phone-grid' },
        h('section', { className: 'sip-phone-card' },
          h('h4', null, t('phoneDialTab')),
          h('div', { className: 'sip-phone-number' },
            h('input', {
              value: dialNumber,
              placeholder: t('phoneDialPlaceholder'),
              'aria-label': t('phoneDialPlaceholder'),
              disabled: Boolean(busyAction) || Boolean(activeCall),
              onChange: (event) => setDialNumber(event.target.value.replace(/[^0-9A-Za-z_.+*#-]/g, '').slice(0, 64)),
            }),
            h('button', {
              type: 'button',
              className: 'sip-phone-backspace',
              title: t('phoneBackspace'),
              'aria-label': t('phoneBackspace'),
              disabled: Boolean(busyAction) || !dialNumber,
              onClick: () => setDialNumber((value) => value.slice(0, -1)),
            }, h(PhoneBackspaceIcon))),
          h('div', { className: 'sip-phone-keypad' },
            PHONE_KEYS.map(([key, letters]) => h('button', {
              key,
              type: 'button',
              className: 'sip-phone-key',
              disabled: Boolean(busyAction) || Boolean(activeCall),
              onClick: () => {
                playDialTone(key);
                setDialNumber((value) => (value.length < 64 ? value + key : value));
              },
            },
              h('strong', null, key),
              letters ? h('span', null, letters) : null))),
          h('div', { className: 'sip-phone-dial-actions' },
            h('button', {
              type: 'button',
              className: 'sip-phone-call-btn',
              disabled: Boolean(busyAction) || Boolean(activeCall),
              onClick: () => { void handleDial(); },
            }, busyAction === 'dial' ? t('phoneCalling') : t('phoneCall')))),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
          h('section', { className: `sip-phone-card sip-phone-mode-card ${activeMode}` },
            h('div', { className: 'sip-phone-mode-card-head' },
              h('h4', null, `${t('phoneSoftMode')} / ${t('phoneAiMode')}`)),
            h('div', { className: 'sip-phone-segment' },
              h('button', {
                type: 'button',
                className: activeMode === 'softphone' ? 'active' : '',
                'aria-pressed': activeMode === 'softphone',
                disabled: Boolean(busyAction),
                onClick: () => { void handleModeChange('softphone'); },
              }, t('phoneSoftMode')),
              aiEnabled ? h('button', {
                type: 'button',
                className: activeMode === 'ai' ? 'active' : '',
                'aria-pressed': activeMode === 'ai',
                disabled: Boolean(busyAction),
                onClick: () => { void handleModeChange('ai'); },
              }, t('phoneAiMode')) : null),
            h('p', { className: 'sip-hint', style: { margin: '0 0 10px' } },
              activeMode === 'ai' ? t('phoneAiHint') : t('phoneSoftHint')),
            activeMode === 'ai'
              ? h('p', { className: 'sip-hint', style: { margin: '0 0 10px' } },
                `${data?.aiModeEnabled ? '●' : '○'} ${t('aiAnswerScope')}：${data?.aiAnswerScope === 'contacts'
                  ? t('phoneAiScopeContacts')
                  : data?.aiAnswerScope === 'allowlist' ? t('phoneAiScopeAllowlist') : t('phoneAiScopeAll')}`)
              : null,
            activeMode === 'ai'
              ? h('textarea', {
                className: 'sip-phone-textarea',
                value: dialMessage,
                placeholder: t('phoneAiMessagePlaceholder'),
                disabled: Boolean(busyAction),
                onChange: (event) => setDialMessage(event.target.value),
              })
              : null),
          h('section', { className: 'sip-phone-card' },
            h('h4', null, t('phoneContacts')),
            contacts.length > 0
              ? h('div', { className: 'sip-phone-contacts' },
                [
                  ...dialContacts.map((contact) => {
                  const summary = contactSummary([contact], contact.number, contact.alias);
                  return h('button', {
                    key: contact.id || `${contact.number}-${contact.alias || ''}`,
                    type: 'button',
                    className: 'sip-phone-chip',
                    title: contact.note ? `${summary.label} · ${contact.note}` : summary.label,
                    onClick: () => setDialNumber(contact.number),
                  },
                    summary.label,
                    unreadBadge(unreadByPeer.get(contact.number) || 0, 'sip-phone-contact-badge'));
                  }),
                  contacts.length > dialContacts.length
                    ? h('button', {
                      key: 'dial-view-all-contacts',
                      type: 'button',
                      className: 'sip-phone-chip sip-phone-chip-more',
                      onClick: () => setTab('contacts'),
                    }, formatMemoryText(t('phoneViewAllContacts'), { total: contactTotal }))
                    : null,
                ])
              : h('p', { className: 'sip-hint' }, t('phoneNoContacts')))));

      const renderAutoIncoming = (call) => {
        const summary = contactSummary(contactLookup, call.peer, call.peerAlias);
        return h('div', {
          className: 'sip-phone-ringing sip-phone-ai-auto',
          role: 'status',
        },
          h('div', null,
            h('div', { className: 'sip-phone-eyebrow' }, t('phoneIncoming')),
            h('h4', null, summary.primary),
            h('p', { className: 'sip-hint', style: { margin: 0 } },
              `${t('phoneAiAutoAnswering')} · ${t('phoneIncomingFrom')} ${call.peer}${
                incomingCustomerHint(contactLookup, call.peer, call.peerAlias)}`)));
      };

      const renderIncoming = (call) => {
        const summary = contactSummary(contactLookup, call.peer, call.peerAlias);
        return h('div', { className: 'sip-phone-ringing', role: 'alert' },
          h('div', null,
            h('div', { className: 'sip-phone-eyebrow' }, t('phoneIncoming')),
            h('h4', null, summary.primary),
            h('p', { className: 'sip-hint', style: { margin: 0 } }, call.aiAutoAnswer === true
              ? `${t('phoneIncomingFrom')} ${call.peer}${incomingCustomerHint(contactLookup, call.peer, call.peerAlias)} · ${t('phoneAiAutoDelayPrefix')}${
                Math.max(1, Math.ceil((Number(call.aiAutoAnswerDelayMs) || 0) / 1000))}${t('phoneAiAutoDelaySuffix')}`
              : `${t('phoneIncomingFrom')} ${call.peer}${incomingCustomerHint(contactLookup, call.peer, call.peerAlias)}`)),
        h('div', { className: 'sip-phone-ringing-actions' },
          h('button', {
            type: 'button',
            className: 'sip-phone-call-btn',
            style: { flex: '0 0 auto' },
            disabled: Boolean(busyAction),
            onClick: () => { void handleAnswer(call, 'softphone'); },
          }, t('phoneAnswer')),
          h('button', {
            type: 'button',
            className: 'sip-phone-secondary-btn',
            disabled: Boolean(busyAction),
            onClick: () => { void handleAnswer(call, 'ai'); },
          }, t('phoneAiAnswer')),
            h('button', {
              type: 'button',
              className: 'sip-phone-secondary-btn',
              disabled: Boolean(busyAction),
              onClick: () => { void handleDecline(call); },
            }, t('phoneDecline'))));
      };

      const renderActive = (call) => {
        const summary = contactSummary(contactLookup, call.peer, call.peerAlias);
        const transfer = call.transfer && typeof call.transfer === 'object' ? call.transfer : null;
        const transferBusy = Boolean(transfer && ['requesting', 'accepted', 'ringing'].includes(transfer.state));
        return h('div', { className: 'sip-phone-active' },
          h('div', { className: 'sip-phone-active-main' },
            h('span', { className: 'sip-phone-live-dot' }),
            h('div', null,
              h('strong', null, summary.primary),
              h('div', { className: 'sip-hint', style: { margin: 0 } },
                `${summary.label} · ${call.ai
                  ? `${t('phoneAiActive')} · ${t('phoneAiTakeoverHint')}`
                  : `${t('phoneActive')}${call.direction === 'inbound' ? ` · ${t('callLogKindInbound')}` : ''}`}`))),
        h('div', { className: 'sip-phone-ringing-actions' },
          call.ai
            ? h('button', {
              type: 'button',
              className: 'sip-phone-secondary-btn',
              disabled: Boolean(busyAction) || takingOver,
              onClick: () => { void handleTakeover(call); },
            }, takingOver ? t('phoneAiTakingOver') : t('phoneAiTakeover'))
            : null,
          !call.ai
            ? h('button', {
              type: 'button',
              className: 'sip-phone-secondary-btn',
              onClick: () => {
                setMuted((value) => {
                  const next = !value;
                  audioRef.current?.setMuted?.(next);
                  return next;
                });
              },
            }, muted ? t('phoneUnmute') : t('phoneMuted'))
            : null,
            h('button', {
              type: 'button',
              className: 'sip-phone-call-btn danger',
              style: { flex: '0 0 auto' },
              disabled: Boolean(busyAction),
              onClick: () => { void handleHangup(call); },
            }, t('phoneHangup'))),
          h('div', { className: 'sip-phone-active-transfer' },
            h('input', {
              type: 'text',
              className: 'sip-phone-input',
              value: transferTarget,
              placeholder: t('phoneTransferPlaceholder'),
              'aria-label': t('phoneTransferPlaceholder'),
              disabled: Boolean(busyAction) || transferBusy,
              onChange: (event) => setTransferTarget(event.target.value.slice(0, 64)),
            }),
            h('button', {
              type: 'button',
              className: 'sip-phone-secondary-btn',
              disabled: Boolean(busyAction) || transferBusy || !transferTarget.trim(),
              onClick: () => { void handleTransfer(call); },
            }, transferBusy ? t('phoneTransferring') : t('phoneTransfer')),
            transfer?.message ? h('span', { className: 'sip-hint' }, transfer.message) : null));
      };

      const aiStatusLabel = (status) => {
        if (status === 'need') return t('phoneAiNeed');
        if (status === 'failed') return t('phoneAiFailed');
        if (status === 'no-need') return t('phoneAiNoNeed');
        if (status === 'handled') return t('phoneAiHandled');
        if (status === 'done') return t('phoneAiHandled');
        return t('phoneAiTalking');
      };
      const aiFailureStageLabel = (stage) => {
        if (stage === 'owner-task') return t('phoneAiStageOwnerTask');
        if (stage === 'capture') return t('phoneAiStageCapture');
        if (stage === 'model') return t('phoneAiStageModel');
        if (stage === 'tts') return t('phoneAiStageTts');
        if (stage === 'summary') return t('phoneAiStageSummary');
        if (stage === 'no-request') return t('phoneAiStageNoRequest');
        if (stage === 'unexpected') return t('phoneAiStageUnexpected');
        return String(stage || t('phoneAiStageUnexpected'));
      };
      const renderAiCallCard = (call) => {
        const expanded = aiExpanded[call.id] === true;
        const failureOpen = aiFailureExpanded[call.id] === true;
        const summary = call.summary || null;
        const turns = Array.isArray(call.turns) ? call.turns : [];
        const isOwner = call.mode === 'owner';
        const status = call.status || 'talking';
        const failure = call.failure && typeof call.failure === 'object' ? call.failure : null;
        const failureMessage = call.summaryError || failure?.message || '';
        const callerRequest = turns.filter((turn) => turn.role === 'caller' && turn.text)
          .map((turn) => turn.text).join('；') || summary?.request || '';
        const failureRow = (label, value, className = '') => (value
          ? h('div', { className: `sip-phone-ai-failure-row${className ? ` ${className}` : ''}` },
            h('strong', null, `${label}：`),
            h('span', null, value))
          : null);
        const failureStage = failure?.stage
          || (status === 'failed' ? (isOwner ? 'owner-task' : 'unexpected') : '');
        return h('article', { key: call.id, className: 'sip-phone-ai-call' },
          h('div', { className: 'sip-phone-ai-call-head' },
            h('span', { className: `sip-phone-ai-status is-${status}` }, aiStatusLabel(status)),
            h('span', { className: 'sip-phone-ai-meta' }, formatCallTime(call.startedAt)),
            call.durationMs ? h('span', { className: 'sip-phone-ai-meta' }, formatCallDuration(call.durationMs)) : null,
            isOwner ? h('span', { className: 'sip-phone-ai-tag' }, t('phoneAiOwner')) : null,
            call.takenOver ? h('span', { className: 'sip-phone-ai-meta' }, `· ${t('phoneAiTakeover')} ${formatCallTime(call.takenOverAt)}`) : null),
          (failureMessage || status === 'failed')
            ? h('button', {
              type: 'button',
              className: `sip-phone-ai-warning sip-phone-ai-failure-toggle${failureOpen ? ' is-open' : ''}`,
              'aria-expanded': failureOpen,
              onClick: () => setAiFailureExpanded((prev) => ({ ...prev, [call.id]: !prev[call.id] })),
            },
              h('span', { className: 'sip-phone-ai-warning-text' }, failureMessage || t('phoneAiFailureFallback')),
              h('span', { className: 'sip-phone-ai-warning-action' },
                failureOpen ? t('phoneAiHideFailure') : t('phoneAiViewFailure')))
            : null,
          failureOpen
            ? h('div', {
              className: 'sip-phone-ai-failure',
              role: 'region',
              'aria-label': t('phoneAiFailureTitle'),
            },
              failureRow(t('phoneAiFailureStage'), failureStage ? aiFailureStageLabel(failureStage) : ''),
              failureRow(t('phoneAiFailureMessage'), failure?.message || failureMessage),
              failureRow(t('phoneAiFailureTime'), failure?.at ? formatCallTime(failure.at) : ''),
              failureRow(t('phoneAiFailureElapsed'), failure?.elapsedMs ? formatCallDuration(failure.elapsedMs) : ''),
              failureRow(t('phoneAiFailureLimit'), failure?.timeoutMs ? formatCallDuration(failure.timeoutMs) : ''),
              failureRow(t('phoneAiFailureRequest'), callerRequest),
              failureRow(
                t('phoneAiFailureContext'),
                Array.isArray(failure?.context) && failure.context.length > 0 ? failure.context.join('\n') : '',
                'is-context',
              ),
              failureRow(t('phoneAiFailureSession'), call.dshSessionId || ''))
            : null,
          summary
            ? h('div', { className: 'sip-phone-ai-summary' },
              summary.request ? h('div', { className: 'sip-phone-ai-field' }, h('strong', null, `${t('phoneAiRequest')}：`), summary.request) : null,
              Array.isArray(summary.details) && summary.details.length > 0
                ? h('div', { className: 'sip-phone-ai-field' }, h('strong', null, `${t('phoneAiDetails')}：`), summary.details.join('；'))
                : null,
              summary.callerName || summary.organization
                ? h('div', { className: 'sip-phone-ai-field sip-hint' }, [summary.callerName, summary.organization].filter(Boolean).join(' · '))
                : null,
              summary.urgency ? h('div', { className: 'sip-phone-ai-field sip-hint' }, `${t('phoneAiUrgency')}：${summary.urgency === 'high' ? '高' : summary.urgency === 'low' ? '低' : '一般'}`) : null,
              summary.callback ? h('div', { className: 'sip-phone-ai-field sip-hint' }, `${t('phoneAiCallback')}：${summary.callback}`) : null,
              Array.isArray(summary.commitments) && summary.commitments.length > 0
                ? h('div', { className: 'sip-phone-ai-field sip-hint' }, `${t('phoneAiCommitments')}：${summary.commitments.join('；')}`)
                : null)
            : (!isOwner && call.status !== 'talking'
              ? h('p', { className: 'sip-phone-ai-meta' }, t('phoneAiSummaryFailed'))
              : null),
          call.dshSessionId
            ? h('p', { className: 'sip-phone-ai-session-id' }, `DSH session：${call.dshSessionId}`)
            : null,
          call.note ? h('p', { className: 'sip-phone-ai-note' }, `${t('phoneAiNote')}：${call.note}`) : null,
          h('div', { className: 'sip-phone-ai-actions' },
            turns.length > 0
              ? h('button', {
                type: 'button',
                className: 'sip-phone-secondary-btn',
                onClick: () => setAiExpanded((prev) => ({ ...prev, [call.id]: !prev[call.id] })),
              }, `${t('phoneAiTranscript')} ${expanded ? '▾' : '▸'}`)
              : null,
            !isOwner && call.status !== 'talking'
              ? h('button', {
                type: 'button',
                className: 'sip-phone-secondary-btn',
                disabled: Boolean(busyAction),
                onClick: () => { void handleAiCallHandle(call, call.status === 'handled'); },
              }, call.status === 'handled' ? t('phoneAiUndoHandled') : t('phoneAiMarkHandled'))
              : null,
            h('button', {
              type: 'button',
              className: 'sip-phone-secondary-btn',
              onClick: () => {
                if (aiNoteCallId === call.id) {
                  setAiNoteCallId('');
                } else {
                  setAiNoteCallId(call.id);
                  setAiNoteDraft(call.note || '');
                }
              },
            }, aiNoteCallId === call.id ? t('phoneAiMemoryCancel') : t('phoneAiNote'))),
          aiNoteCallId === call.id
            ? h('div', { className: 'sip-phone-ai-note-edit' },
              h('textarea', {
                className: 'sip-phone-textarea',
                value: aiNoteDraft,
                onChange: (event) => setAiNoteDraft(event.target.value),
                rows: 2,
              }),
              h('button', {
                type: 'button',
                className: 'sip-phone-secondary-btn',
                disabled: Boolean(busyAction),
                onClick: () => { void handleAiNoteSave(call.id); },
              }, t('phoneAiSaveNote')))
            : null,
          expanded
            ? h('div', { className: 'sip-phone-ai-turns' },
              turns.map((turn, index) => h('div', {
                key: `${call.id}-turn-${index}`,
                className: `sip-phone-ai-turn is-${turn.role === 'system' ? 'system' : (turn.role === 'caller' ? 'caller' : 'ai')}`,
              },
                turn.role === 'system'
                  ? h('span', { className: 'sip-phone-ai-turn-text' }, turn.text)
                  : h(React.Fragment, null,
                    h('span', { className: 'sip-phone-ai-turn-role' }, turn.role === 'caller' ? t('phoneAiRoleCaller') : t('phoneAiRoleAi')),
                    h('span', { className: 'sip-phone-ai-turn-text' }, turn.text)))))
            : null);
      };
      const formatMemoryText = (template, values) => String(template).replace(/\{(\w+)\}/g, (match, key) => (
        Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match
      ));
      const SparkleIcon = (props = {}) => h('svg', {
        width: 16,
        height: 16,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        ...props,
      },
      h('path', { d: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z' }),
      h('path', { d: 'M19 15.5l.8 2.7 2.7.8-2.7.8-.8 2.7-.8-2.7-2.7-.8 2.7-.8.8-2.7z' }));

      const renderAiMemoryDialog = (thread) => {
        const memories = Array.isArray(thread.memories) ? thread.memories : [];
        // 手记与 AI 整理档案都可编辑、可注入；新的排前面，AI 档案仍优先于手记装入预算。
        const manualMemories = memories
          .filter((memory) => memory && (memory.source === 'manual' || memory.source === 'ai') && memory.text)
          .slice()
          .reverse();
        const usage = thread.memoryUsage && typeof thread.memoryUsage === 'object' ? thread.memoryUsage : null;
        const hasUsage = Boolean(usage && Array.isArray(usage.injectedManualIds));
        const injectedIds = new Set(hasUsage ? usage.injectedManualIds : []);
        const manualBudget = Number(usage?.manualBudgetChars) || AI_MEMORY_LIMITS.manualChars;
        const injectedChars = Number(usage?.injectedManualChars) || 0;
        const totalCount = manualMemories.length;
        const injectedCount = hasUsage
          ? manualMemories.filter((memory) => injectedIds.has(memory.id)).length
          : totalCount;
        const dropCount = hasUsage ? totalCount - injectedCount : 0;
        const totalChars = hasUsage
          ? (Number(usage?.manualChars) || manualMemories.reduce((sum, memory) => sum + aiMemoryCharCount(memory.text), 0))
          : manualMemories.reduce((sum, memory) => sum + aiMemoryCharCount(memory.text), 0);
        const activeChars = hasUsage ? injectedChars : totalChars;
        const remainingChars = Math.max(0, manualBudget - activeChars);
        const unsentChars = dropCount > 0 ? Math.max(0, totalChars - activeChars) : 0;
        const meterPercent = Math.min(100, Math.round((activeChars / Math.max(1, manualBudget)) * 100));
        const summaryLimit = Number(usage?.summaryLimit) || 3;
        const summaries = hasUsage && Array.isArray(usage.summaries) ? usage.summaries : [];
        const organizing = aiMemoryOrganizing || busyAction === 'ai-memory-organize';
        const draftChars = aiMemoryCharCount(aiMemoryText.trim());
        const draftTooLong = draftChars > AI_MEMORY_LIMITS.manualEntryChars;
        const draftValid = draftChars > 0 && !draftTooLong;
        const editChars = aiMemoryCharCount(aiMemoryEditText.trim());
        const preview = aiMemoryPreview;
        const previewChars = preview ? aiMemoryCharCount(String(preview.draft ?? '').trim()) : 0;
        const previewMax = Number(preview?.maxChars) || AI_MEMORY_LIMITS.organizedChars;
        const previewTooLong = previewChars > previewMax;
        const previewValid = previewChars > 0 && !previewTooLong;
        const previewBusy = Boolean(busyAction) || aiMemoryOrganizing;
        // 旧会话的 displayName 可能仍是来电号码；联系人后补或改名后，弹窗标题
        // 应和列表/详情一致，按当前联系人资料解析姓名，而不是只显示 thread.displayName。
        const displayName = aiThreadIdentity(thread).primary || thread.displayName || thread.key;
        const avatarText = Array.from(String(displayName).trim())[0] || '客';
        const renderMemoryItem = (memory) => {
          const active = hasUsage ? injectedIds.has(memory.id) : true;
          const editing = aiMemoryEditId === memory.id;
          const confirmingDelete = aiMemoryDeleteId === memory.id;
          const isAi = memory.source === 'ai';
          const memoryMax = isAi ? AI_MEMORY_LIMITS.organizedChars : AI_MEMORY_LIMITS.manualEntryChars;
          const editTooLong = editChars > memoryMax;
          const editValid = editChars > 0 && !editTooLong;
          const memoryChars = aiMemoryCharCount(memory.text);
          const tag = h('span', { className: `sip-phone-ai-memory-tag${isAi ? ' is-ai' : ''}` },
            isAi ? h(SparkleIcon, { width: 11, height: 11 }) : null,
            isAi ? t('phoneAiMemoryAiTag') : t('phoneAiMemoryManual'));
          const status = hasUsage
            ? h('span', { className: `sip-phone-ai-status ${active ? 'is-done' : 'is-need'}` },
              active ? t('phoneAiMemoryEffective') : t('phoneAiMemoryOverBudget'))
            : null;
          let body;
          if (editing) {
            const editArea = h('textarea', {
              className: 'sip-phone-textarea',
              value: aiMemoryEditText,
              rows: 3,
              'aria-label': t('phoneAiMemoryEdit'),
              autoFocus: true,
              onChange: (event) => setAiMemoryEditText(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  if (!busyAction && editValid) void handleAiMemoryUpdate(thread.key, memory);
                }
              },
            });
            const editActions = h('div', { className: 'sip-phone-ai-memory-edit-actions' },
              h('button', {
                type: 'button',
                className: 'sip-phone-ai-memory-primary',
                disabled: Boolean(busyAction) || !editValid,
                onClick: () => { void handleAiMemoryUpdate(thread.key, memory); },
              }, t('phoneAiMemorySave')),
              h('button', {
                type: 'button',
                className: 'sip-phone-secondary-btn',
                onClick: () => { setAiMemoryEditId(''); setAiMemoryEditText(''); },
              }, t('phoneAiMemoryCancel')),
              h('span', { className: 'sip-phone-ai-memory-meta' }, t('phoneAiMemoryEditHint')),
              h('span', { className: `sip-phone-ai-memory-counter${editTooLong ? ' is-over' : ''}` }, `${editChars}/${memoryMax}`));
            body = h(React.Fragment, null,
              h('div', { className: 'sip-phone-ai-memory-item-head' },
                tag,
                status,
                h('span', { className: 'sip-phone-ai-memory-meta' }, t('phoneAiMemoryEdit'))),
              h('div', { className: 'sip-phone-ai-memory-edit' }, editArea, editActions));
          } else {
            const actionButtons = confirmingDelete
              ? [
                h('button', {
                  key: 'confirm-delete',
                  type: 'button',
                  className: 'sip-phone-secondary-btn sip-phone-ai-memory-danger',
                  disabled: Boolean(busyAction),
                  onClick: () => { void handleAiMemoryDelete(thread.key, memory.id); },
                }, t('phoneAiMemoryDeleteConfirm')),
                h('button', {
                  key: 'cancel-delete',
                  type: 'button',
                  className: 'sip-phone-secondary-btn',
                  onClick: () => setAiMemoryDeleteId(''),
                }, t('phoneAiMemoryCancel')),
              ]
              : [
                h('button', {
                  key: 'edit',
                  type: 'button',
                  className: 'sip-phone-secondary-btn',
                  onClick: () => {
                    setAiMemoryDeleteId('');
                    setAiMemoryEditId(memory.id);
                    setAiMemoryEditText(memory.text);
                  },
                }, t('phoneAiMemoryEdit')),
                h('button', {
                  key: 'delete',
                  type: 'button',
                  className: 'sip-phone-secondary-btn',
                  disabled: Boolean(busyAction),
                  onClick: () => setAiMemoryDeleteId(memory.id),
                }, t('phoneAiMemoryDelete')),
              ];
            if (isAi && thread.memoryUndoAvailable && !confirmingDelete) {
              actionButtons.unshift(h('button', {
                key: 'undo',
                type: 'button',
                className: 'sip-phone-ai-memory-undo',
                disabled: Boolean(busyAction) || organizing,
                onClick: () => { void handleAiMemoryUndo(thread.key); },
              }, t('phoneAiMemoryAiUndo')));
            }
            const organizedMeta = isAi && memory.organizedFrom && Number(memory.organizedFrom.count) > 0
              ? formatMemoryText(t('phoneAiMemoryAiOrganizedMeta'), {
                count: memory.organizedFrom.count,
                before: Number(memory.organizedFrom.chars) || 0,
                after: memoryChars,
              })
              : '';
            body = h(React.Fragment, null,
              h('div', { className: 'sip-phone-ai-memory-item-head' },
                tag,
                h('span', { className: 'sip-phone-ai-memory-item-chars' },
                  formatMemoryText(t('phoneAiMemoryAiChars'), { chars: memoryChars })),
                status),
              h('div', { className: 'sip-phone-ai-memory-text' }, memory.text),
              organizedMeta ? h('div', { className: 'sip-phone-ai-memory-meta' }, organizedMeta) : null,
              h('div', { className: 'sip-phone-ai-memory-actions' }, actionButtons));
          }
          return h('article', {
            key: memory.id,
            className: `sip-phone-ai-memory-item${isAi ? ' is-ai' : ''}${active ? '' : ' is-inactive'}`,
          }, body);
        };
        const renderPreview = () => {
          const notes = Array.isArray(preview.notes) ? preview.notes.filter((note) => typeof note === 'string' && note.trim()) : [];
          const sourceCount = Number(preview.sourceCount) || totalCount;
          const sourceChars = Number(preview.sourceChars) || totalChars;
          const afterChars = aiMemoryCharCount(String(preview.draft ?? '').trim());
          return h('div', { className: 'sip-phone-ai-memory-preview' },
            preview.auto
              ? h('div', { className: 'sip-phone-ai-memory-preview-banner' },
                h(SparkleIcon), h('span', null, t('phoneAiMemoryAiAutoNotice')))
              : null,
            h('div', { className: 'sip-phone-ai-memory-preview-head' },
              h('span', { className: 'sip-phone-ai-memory-preview-orb', 'aria-hidden': 'true' }, h(SparkleIcon)),
              h('div', { className: 'sip-phone-ai-memory-preview-copy' },
                h('h4', null, t('phoneAiMemoryAiPreviewTitle')),
                h('p', null, t('phoneAiMemoryAiPreviewSub')))),
            h('div', { className: 'sip-phone-ai-memory-preview-stats' },
              h('span', { className: 'sip-phone-ai-memory-preview-stat' },
                formatMemoryText(t('phoneAiMemoryAiPreviewBefore'), { count: sourceCount, chars: sourceChars })),
              h('span', { className: 'sip-phone-ai-memory-preview-arrow', 'aria-hidden': 'true' }, '→'),
              h('span', { className: 'sip-phone-ai-memory-preview-stat is-after' },
                formatMemoryText(t('phoneAiMemoryAiPreviewAfter'), { chars: afterChars }))),
            notes.length > 0
              ? h('div', { className: 'sip-phone-ai-memory-preview-notes' },
                h('span', { className: 'sip-phone-ai-memory-preview-notes-title' }, t('phoneAiMemoryAiNoteTitle')),
                h('ul', null, notes.map((note, index) => h('li', { key: `note-${index}` }, note))))
              : null,
            h('span', { className: 'sip-phone-ai-memory-preview-label' }, t('phoneAiMemoryAiPreviewLabel')),
            h('textarea', {
              className: 'sip-phone-textarea sip-phone-ai-memory-preview-input',
              value: preview.draft,
              rows: 10,
              'aria-label': t('phoneAiMemoryAiPreviewLabel'),
              onChange: (event) => {
                const draft = event.target.value;
                setAiMemoryPreview((current) => (current ? { ...current, draft } : current));
              },
            }),
            previewTooLong
              ? h('p', { className: 'sip-phone-ai-memory-preview-over', role: 'status' },
                formatMemoryText(t('phoneAiMemoryPreviewOver'), { max: previewMax }))
              : null,
            h('div', { className: 'sip-phone-ai-memory-preview-foot' },
              h('span', { className: `sip-phone-ai-memory-counter${previewTooLong ? ' is-over' : ''}` }, `${previewChars}/${previewMax}`),
              h('button', {
                type: 'button',
                className: 'sip-phone-ai-memory-primary',
                disabled: previewBusy || !previewValid,
                onClick: () => { void handleAiMemoryApply(thread.key); },
              }, busyAction === 'ai-memory-organize-apply' ? t('phoneAiMemoryAiApplying') : t('phoneAiMemoryAiApply')),
              h('button', {
                type: 'button',
                className: 'sip-phone-secondary-btn',
                disabled: previewBusy,
                onClick: () => { void handleAiMemoryOrganize(thread.key); },
              }, organizing ? t('phoneAiMemoryAiOrganizing') : t('phoneAiMemoryAiReorganize')),
              h('button', {
                type: 'button',
                className: 'sip-phone-secondary-btn',
                disabled: Boolean(busyAction),
                onClick: () => setAiMemoryPreview(null),
              }, t('phoneAiMemoryAiCancel'))));
        };
        const heroHint = totalCount === 0
          ? t('phoneAiMemoryAiNoInput')
          : (dropCount > 0
            ? formatMemoryText(t('phoneAiMemoryAiHintOver'), { count: dropCount })
            : t('phoneAiMemoryAiHint'));
        return h('div', {
          className: 'sip-phone-ai-memory-backdrop',
          role: 'presentation',
          onClick: (event) => {
            if (event?.target === event?.currentTarget) closeAiMemory();
          },
          onKeyDown: (event) => {
            if (event?.key === 'Escape') {
              event.stopPropagation?.();
              if (aiMemoryPreview) setAiMemoryPreview(null);
              else closeAiMemory();
            }
          },
        },
          h('section', {
            className: 'sip-phone-ai-memory-dialog',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-labelledby': 'sip-phone-ai-memory-title',
          },
            h('div', { className: 'sip-phone-ai-memory-dialog-head' },
              h('div', { className: 'sip-phone-ai-memory-dialog-title' },
                h('span', { className: 'sip-phone-ai-memory-avatar', 'aria-hidden': 'true' }, avatarText),
                h('div', { className: 'sip-phone-ai-memory-title-copy' },
                  h('h3', { id: 'sip-phone-ai-memory-title' }, `${t('phoneAiMemoryTitle')} · ${displayName}`),
                  h('p', { className: 'sip-hint' }, t('phoneAiMemorySubtitle')))),
              h('button', {
                type: 'button',
                className: 'sip-phone-icon-btn',
                title: t('phoneAiMemoryClose'),
                'aria-label': t('phoneAiMemoryClose'),
                onClick: closeAiMemory,
              }, '×')),
            preview
              ? h('div', { className: 'sip-phone-ai-memory-dialog-body' }, renderPreview())
              : h(React.Fragment, null,
                h('div', { className: 'sip-phone-ai-memory-dialog-body' },
                  h('section', { className: `sip-phone-ai-memory-hero${dropCount > 0 ? ' is-over' : ''}` },
                    h('div', { className: 'sip-phone-ai-memory-hero-top' },
                      h('div', { className: 'sip-phone-ai-memory-hero-copy' },
                        h('div', { className: 'sip-phone-ai-memory-kicker' }, t('phoneAiMemoryCapacity')),
                        hasUsage
                          ? h('div', { className: 'sip-phone-ai-memory-stats' },
                            h('strong', null, formatMemoryText(t('phoneAiMemoryUsage'), {
                              active: injectedCount,
                              total: totalCount,
                              chars: activeChars,
                              budget: manualBudget,
                            })),
                            h('span', null, dropCount > 0
                              ? formatMemoryText(t('phoneAiMemoryCapacityOver'), { over: unsentChars })
                              : formatMemoryText(t('phoneAiMemoryCapacityLeft'), { left: remainingChars })))
                          : null,
                        h('div', {
                          className: 'sip-phone-ai-memory-meter',
                          role: 'progressbar',
                          'aria-label': t('phoneAiMemoryCapacity'),
                          'aria-valuemin': 0,
                          'aria-valuemax': manualBudget,
                          'aria-valuenow': activeChars,
                        }, h('span', { className: 'sip-phone-ai-memory-meter-fill', style: { width: `${meterPercent}%` } }))),
                      h('button', {
                        type: 'button',
                        className: 'sip-phone-ai-memory-ai-btn',
                        disabled: Boolean(busyAction) || organizing || totalCount === 0,
                        title: totalCount === 0 ? t('phoneAiMemoryAiNoInput') : t('phoneAiMemoryAiHint'),
                        onClick: () => { void handleAiMemoryOrganize(thread.key); },
                      },
                        organizing ? h('span', { className: 'sip-phone-ai-memory-spinner', 'aria-hidden': 'true' }) : h(SparkleIcon),
                        organizing ? t('phoneAiMemoryAiOrganizing') : t('phoneAiMemoryAiOrganize'))),
                    h('p', { className: 'sip-phone-ai-memory-ai-hint' }, heroHint),
                    organizing
                      ? h('div', { className: 'sip-phone-ai-memory-thinking', role: 'status' },
                        h('span', { className: 'sip-phone-ai-memory-spinner', 'aria-hidden': 'true' }),
                        h('span', null, formatMemoryText(t('phoneAiMemoryAiOrganizingHint'), {
                          memory: totalCount,
                          summary: summaries.length,
                        })))
                      : null),
                  h('div', { className: 'sip-phone-ai-memory-section-head' },
                    h('h4', { className: 'sip-phone-ai-memory-section-title' }, t('phoneAiMemoryListTitle')),
                    totalCount > 0
                      ? h('span', { className: 'sip-phone-ai-memory-section-count' }, String(totalCount))
                      : null),
                  totalCount === 0
                    ? h('div', { className: 'sip-phone-ai-memory-empty' },
                      h(SparkleIcon), h('p', null, t('phoneAiMemoryEmpty')))
                    : h('div', { className: 'sip-phone-ai-memory-list' }, manualMemories.map(renderMemoryItem)),
                  h('div', { className: 'sip-phone-ai-memory-refs' },
                    h('button', {
                      type: 'button',
                      className: 'sip-phone-ai-memory-refs-toggle',
                      'aria-expanded': aiMemoryShowRefs ? 'true' : 'false',
                      onClick: () => setAiMemoryShowRefs((value) => !value),
                    },
                      h('span', null, summaries.length > 0
                        ? formatMemoryText(t('phoneAiMemoryAutoCount'), { count: summaries.length })
                        : t('phoneAiMemoryAutoTitle')),
                      h('span', { className: 'sip-phone-ai-memory-refs-chevron', 'aria-hidden': 'true' }, aiMemoryShowRefs ? '▴' : '▾')),
                    aiMemoryShowRefs
                      ? h('div', { className: 'sip-phone-ai-memory-refs-body' },
                        h('p', { className: 'sip-phone-ai-memory-budget' },
                          formatMemoryText(t('phoneAiMemoryBudgetHint'), { limit: summaryLimit, budget: manualBudget })),
                        summaries.length > 0
                          ? summaries.map((summary, index) => h('div', {
                            key: summary.callId || `summary-${index}`,
                            className: 'sip-phone-ai-memory-auto-item',
                          },
                            h('time', null, summary.time || ''),
                            h('span', null, `${summary.request || ''}${Array.isArray(summary.details) && summary.details.length
                              ? `（${summary.details.join('；')}）`
                              : ''}`)))
                          : h('p', { className: 'sip-phone-ai-memory-budget' }, t('phoneAiMemoryAutoEmpty')))
                      : null)),
                h('div', { className: 'sip-phone-ai-memory-composer' },
                  h('textarea', {
                    className: 'sip-phone-textarea',
                    value: aiMemoryText,
                    rows: 3,
                    placeholder: t('phoneAiMemoryPlaceholder'),
                    'aria-label': t('phoneAiMemoryPlaceholder'),
                    autoFocus: !aiMemoryEditId,
                    onChange: (event) => setAiMemoryText(event.target.value),
                    onKeyDown: (event) => {
                      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                        event.preventDefault();
                        if (!busyAction && !organizing && draftValid) void handleAiMemoryAdd(thread.key);
                      }
                    },
                  }),
                  h('div', { className: 'sip-phone-ai-memory-composer-foot' },
                    h('span', { className: 'sip-phone-ai-memory-meta' }, t('phoneAiMemoryAddHint')),
                    h('span', { className: `sip-phone-ai-memory-counter${draftTooLong ? ' is-over' : ''}` },
                      `${draftChars}/${AI_MEMORY_LIMITS.manualEntryChars}`),
                    h('button', {
                      type: 'button',
                      className: 'sip-phone-ai-memory-primary',
                      disabled: Boolean(busyAction) || organizing || !draftValid,
                      onClick: () => { void handleAiMemoryAdd(thread.key); },
                    }, t('phoneAiMemoryAdd')))))));
      };

      const sortedAiThreads = () => {
        const threads = Array.isArray(data?.aiThreads) ? data.aiThreads.slice() : [];
        threads.sort((a, b) => String(b.lastCallAt || '').localeCompare(String(a.lastCallAt || '')));
        return threads;
      };

      // 未手动选择时默认展示最近一条会话，避免有会话却显示空详情。
      const pickAiThread = (threads) => threads.find((thread) => thread.key === aiSelectedThread) || threads[0] || null;
      const aiThreadPeer = (thread) => {
        const key = String(thread?.key || '');
        if (thread?.peer) {
          return String(thread.peer);
        }
        if (key.startsWith('owner:')) {
          return key.slice('owner:'.length);
        }
        const callPeer = (Array.isArray(thread?.calls) ? thread.calls : [])
          .find((call) => call?.peer)?.peer;
        return String(callPeer || key);
      };
      const aiThreadIdentity = (thread) => {
        const peer = aiThreadPeer(thread);
        const fallback = String(thread?.displayName || thread?.key || peer || '—');
        const contact = matchContact(contactLookup, peer) || matchContact(contactLookup, fallback);
        if (!contact) {
          return { contact: null, primary: fallback, meta: [], label: fallback };
        }
        return contactSummary(contactLookup, peer || contact.number, contact.alias || fallback);
      };

      const renderAiSessions = () => {
        const threads = sortedAiThreads();
        const latestKey = serverPagedRef.current ? (aiDetail?.thread?.key || '') : '';
        const activeKey = aiSelectedThread || latestKey || threads[0]?.key || '';
        const selectedSummary = threads.find((thread) => thread.key === activeKey)
          || (serverPagedRef.current && aiDetail?.thread?.key === activeKey ? aiDetail.thread : null)
          || threads[0] || null;
        const selectedKey = selectedSummary?.key || '';
        const selectedDetail = serverPagedRef.current && aiDetail?.thread?.key === selectedKey
          ? aiDetail
          : null;
        const selected = serverPagedRef.current
          ? (selectedDetail?.thread || selectedSummary)
          : selectedSummary;
        const detailLoaded = !serverPagedRef.current || Boolean(selectedDetail);
        const selectedCalls = serverPagedRef.current
          ? (selectedDetail?.calls || [])
          : (Array.isArray(selected?.calls) ? selected.calls : []);
        const selectedIdentity = selected ? aiThreadIdentity(selected) : null;
        const selectedMetaParts = selectedIdentity ? selectedIdentity.meta.slice() : [];
        const selectedOrg = selected?.profile?.organization || '';
        if (selectedOrg && !selectedMetaParts.includes(selectedOrg)) {
          selectedMetaParts.unshift(selectedOrg);
        }
        const threadTotal = Number.isFinite(Number(data?.aiThreadsPage?.total))
          ? Number(data.aiThreadsPage.total)
          : threads.length;
        return h('div', { className: 'sip-phone-ai-layout' },
          h('section', { className: 'sip-phone-ai-pane sip-phone-ai-list-pane' },
            h('div', { className: 'sip-phone-ai-pane-head' },
              h('h4', null, t('phoneAiSessionTab')),
              threads.length > 0 ? h('span', { className: 'sip-phone-ai-count' }, String(threadTotal)) : null),
            threads.length === 0
              ? h('p', { className: 'sip-phone-ai-empty' }, t('phoneAiNoThreads'))
              : h('div', { className: 'sip-phone-thread-list sip-phone-ai-thread-list' },
                [
                  ...threads.map((thread) => {
                  const calls = Array.isArray(thread.calls) ? thread.calls : [];
                  const latest = calls[0] || thread.latestCall || null;
                  const latestSms = thread.latestSms || null;
                  const unreadCalls = typeof thread.unreadCalls === 'number'
                    ? thread.unreadCalls
                    : calls.filter((call) => call.unread === true).length;
                  const identity = aiThreadIdentity(thread);
                  return h('button', {
                    key: thread.key,
                    type: 'button',
                    title: identity.label,
                    className: `sip-phone-thread${thread.key === activeKey ? ' active' : ''}${thread.unread ? ' unread' : ''}`,
                    onClick: () => { void handleAiThreadSelect(thread); },
                  },
                    h('span', { className: 'sip-phone-thread-top' },
                      h('span', { className: 'sip-phone-thread-name' }, identity.primary),
                      h('span', { className: 'sip-phone-thread-meta' },
                        unreadBadge(unreadCalls, 'sip-phone-unread-badge'),
                        h('span', { className: 'sip-phone-thread-time' }, formatCallTime(latest?.startedAt || latestSms?.at || thread.lastCallAt)))),
                    h('span', { className: 'sip-phone-thread-snippet' },
                      latest
                        ? `${latest.summary?.request || aiStatusLabel(latest.status)}${thread.kind === 'owner' ? ` · ${t('phoneAiOwner')}` : ''}`
                        : (latestSms
                          ? `${t('phoneAiSmsSnippet')}${latestSms.text}`
                          : t('phoneAiNoCalls'))));
                  }),
                  data?.aiThreadsPage?.hasMore
                    ? h('div', { key: 'ai-threads-more', className: 'sip-phone-list-foot' },
                      h('button', {
                        type: 'button',
                        className: 'sip-phone-secondary-btn',
                        disabled: loadingMore === 'aiThreads',
                        onClick: () => { void loadMoreAiThreads(); },
                      }, loadingMore === 'aiThreads' ? t('phoneLoadingMore') : t('phoneLoadMoreSessions')))
                    : null,
                ])),
          h('section', { className: 'sip-phone-ai-pane sip-phone-ai-detail' },
            selected
              ? h(React.Fragment, null,
                h('div', { className: 'sip-phone-ai-detail-head' },
                  h('div', { className: 'sip-phone-ai-detail-title' },
                    h('h4', null, selectedIdentity.primary),
                    selectedMetaParts.length > 0
                      ? h('span', { className: 'sip-hint' }, selectedMetaParts.join(' · '))
                      : null),
                  selected.kind !== 'owner' && selected.key
                    ? h('div', { className: 'sip-phone-ai-detail-actions' },
                      detailLoaded
                        ? h('button', {
                          type: 'button',
                          className: 'sip-phone-secondary-btn sip-phone-ai-memory-open',
                          title: t('phoneAiMemorySubtitle'),
                          onClick: () => openAiMemory(selected),
                        }, `${t('phoneAiMemoryTitle')}${selected.memoryUsage?.manualCount
                          ? ` · ${selected.memoryUsage.manualCount}`
                          : ''}`)
                        : null,
                      h('button', {
                        type: 'button',
                        className: 'sip-phone-secondary-btn',
                        onClick: () => { setDialNumber(aiThreadPeer(selected)); setTab('dial'); },
                      }, t('phoneCall')),
                      h('button', {
                        type: 'button',
                        className: 'sip-phone-secondary-btn',
                        onClick: () => { setSmsTo(aiThreadPeer(selected)); setTab('messages'); },
                      }, t('phoneSmsNew')))
                    : null),
                // key 绑定会话：切换会话时重建滚动区，自动回到顶部而不是沿用上一个会话的滚动位置。
                h('div', {
                  key: `ai-detail-${selected.key}`,
                  className: 'sip-phone-ai-scroll',
                  'data-ai-thread': selected.key,
                },
                  !detailLoaded
                    ? h('p', { className: 'sip-phone-ai-empty' }, t('callLogLoading'))
                    : (selectedCalls.length === 0
                      ? h('p', { className: 'sip-phone-ai-empty' }, t('phoneAiNoCalls'))
                      : h('div', { className: 'sip-phone-ai-calls' },
                        selectedCalls.map((call) => renderAiCallCard(call)))),
                  detailLoaded && serverPagedRef.current && selectedDetail?.callsPage?.hasMore
                    ? h('div', { className: 'sip-phone-list-foot' },
                      h('button', {
                        type: 'button',
                        className: 'sip-phone-secondary-btn',
                        disabled: loadingMore === 'aiCalls',
                        onClick: () => { void loadMoreAiCalls(); },
                      }, loadingMore === 'aiCalls' ? t('phoneLoadingMore') : t('phoneLoadMoreAiCalls')))
                    : null))
              : h(React.Fragment, null,
                h('div', { className: 'sip-phone-ai-pane-head' }, h('h4', null, t('phoneAiSessionTab'))),
                h('div', { className: 'sip-phone-ai-scroll sip-phone-ai-empty-wrap' },
                  h('p', { className: 'sip-phone-ai-empty' }, t('phoneAiNoThreads'))))));
      };

      const renderCalls = () => {
        const calls = Array.isArray(data?.calls) ? data.calls : [];
        if (calls.length === 0) {
          return h('p', { className: 'sip-message sip-empty' }, t('callLogEmpty'));
        }
        return h(React.Fragment, null,
          h('div', { className: 'sip-phone-call-list' },
            calls.map((record, index) => {
            const outcome = typeof record.outcome === 'string' && record.outcome
              ? record.outcome
              : (record.ok === false ? 'failed' : 'completed');
            const badgeClass = outcome === 'completed'
              ? 'sip-call-log-ok'
              : (outcome === 'missed' ? 'sip-call-log-missed' : 'sip-call-log-fail');
            const recipient = record.recipient || '—';
            const summary = contactSummary(contactLookup, recipient);
            const number = summary.contact?.number || '';
            return h('article', {
              key: record.callId || `${record.endedAt || record.startedAt || 'record'}-${index}`,
              className: 'sip-phone-call-row',
            },
              h('div', { className: 'sip-phone-call-head' },
                h('span', {
                  className: `sip-call-log-badge ${badgeClass}`,
                }, callLogOutcomeLabel(t, record)),
                h('strong', { title: summary.label }, summary.primary || recipient),
                summary.meta.length > 0
                  ? h('span', { className: 'sip-call-log-contact-meta' }, summary.meta.join(' · '))
                  : null,
                h('span', { className: 'sip-call-log-kind' }, callLogKindLabel(t, record.kind)),
                number
                  ? h('button', {
                    type: 'button',
                    className: 'sip-phone-secondary-btn',
                    style: { marginLeft: 'auto' },
                    onClick: () => {
                      setDialNumber(number);
                      setTab('dial');
                    },
                  }, t('phoneCall'))
                  : null),
              h('div', { className: 'sip-call-log-meta' },
                h('span', null, formatCallTime(record.endedAt || record.startedAt)),
                h('span', null, formatCallDuration(record.durationMs)),
                record.audioCodec ? h('span', null, record.audioCodec) : null,
                Number(record.rounds) > 0
                  ? h('span', null, `${t('callLogRounds')} ${record.rounds}`)
                  : null),
              record.error
                ? h('p', { className: 'sip-call-log-error' }, record.error)
                : null,
              record.broadcastText
                ? h('p', { className: 'sip-call-log-text' },
                  h('span', { className: 'sip-call-log-label' }, `${t('phoneBroadcast')}：`),
                  record.broadcastText)
                : null,
              record.transcript
                ? h('p', { className: 'sip-call-log-text' },
                  h('span', { className: 'sip-call-log-label' }, `${t('phoneReply')}：`),
                  record.transcript)
                : null);
            })),
          serverPagedRef.current && data?.callsPage?.hasMore
            ? h('div', { className: 'sip-phone-list-foot' },
              h('span', { className: 'sip-hint' },
                formatMemoryText(t('phoneLoadedCount'), { count: calls.length })),
              h('button', {
                type: 'button',
                className: 'sip-phone-secondary-btn',
                disabled: loadingMore === 'calls',
                onClick: () => { void loadMoreCalls(); },
              }, loadingMore === 'calls' ? t('phoneLoadingMore') : t('phoneLoadMoreCalls')))
            : null);
      };

      const renderMessages = () => h('div', { className: 'sip-phone-msg-layout' },
        h('section', { className: 'sip-phone-card' },
          h('h4', null, t('phoneMessagesTab')),
          h('button', {
            type: 'button',
            className: 'sip-phone-secondary-btn',
            style: { marginBottom: '10px', width: '100%' },
            onClick: () => {
              setSmsTo('');
              setSmsText('');
            },
          }, `+ ${t('phoneSmsNew')}`),
          threads.length > 0
            ? h('div', { className: 'sip-phone-thread-list' },
              threads.map((thread) => {
                const unread = unreadByPeer.get(thread.peer) || 0;
                const identity = contactSummary(contactLookup, thread.peer);
                return h('button', {
                  key: thread.peer,
                  type: 'button',
                  title: identity.label,
                  className: `sip-phone-thread${thread.peer === smsTo.trim() ? ' active' : ''}${unread > 0 ? ' unread' : ''}`,
                  onClick: () => setSmsTo(thread.peer),
                },
                  h('span', { className: 'sip-phone-thread-top' },
                    h('span', { className: 'sip-phone-thread-name' }, identity.primary),
                    h('span', { className: 'sip-phone-thread-meta' },
                      unreadBadge(unread, 'sip-phone-unread-badge'),
                      h('span', { className: 'sip-phone-thread-time' },
                        formatCallTime(thread.last?.timestamp)))),
                  h('span', { className: 'sip-phone-thread-snippet' }, thread.last?.text || ''));
              }))
            : h('p', { className: 'sip-hint' }, t('phoneSmsEmpty'))),
        h('section', { className: 'sip-phone-card sip-phone-conversation' },
          h('h4', null, smsTo.trim()
            ? h('button', {
              type: 'button',
              className: 'sip-phone-conversation-link',
              title: t('phoneSmsOpenContact'),
              onClick: () => openContactSettings(smsTo.trim()),
            }, displayPeer(smsTo.trim()))
            : t('phoneSmsNew')),
          h('input', {
            className: 'sip-phone-input',
            value: smsTo,
            placeholder: t('phoneSmsToPlaceholder'),
            'aria-label': t('phoneSmsToPlaceholder'),
            onChange: (event) => setSmsTo(event.target.value.replace(/[^0-9A-Za-z_.+*-]/g, '').slice(0, 64)),
          }),
          contacts.length > 0
            ? h('div', { className: 'sip-phone-contacts' },
              [
                ...smsContacts.map((contact) => {
                  const summary = contactSummary([contact], contact.number, contact.alias);
                  return h('button', {
                    key: contact.id || `${contact.number}-${contact.alias || ''}`,
                    type: 'button',
                    className: 'sip-phone-chip',
                    title: contact.note ? `${summary.label} · ${contact.note}` : summary.label,
                    onClick: () => setSmsTo(contact.number),
                  },
                    summary.label,
                    unreadBadge(unreadByPeer.get(contact.number) || 0, 'sip-phone-contact-badge'));
                }),
                contacts.length > smsContacts.length
                  ? h('button', {
                    key: 'sms-view-all-contacts',
                    type: 'button',
                    className: 'sip-phone-chip sip-phone-chip-more',
                    onClick: () => setTab('contacts'),
                  }, formatMemoryText(t('phoneViewAllContacts'), { total: contactTotal }))
                  : null,
              ])
            : null,
          activeThread
            ? h('div', { className: 'sip-phone-bubbles', ref: bubblesRef },
              activeThread.items.map((message) => {
                const unread = smsReadStore.isUnread(message);
                const statusKey = message.direction === 'out' && message.status
                  ? SMS_OUT_STATUS_KEYS[String(message.status).toLowerCase()]
                  : '';
                const failedReason = statusKey === 'smsStatusFailed' && message.reason
                  ? String(message.reason)
                  : '';
                return h('div', {
                  key: message.id || `${message.timestamp}-${message.direction}`,
                  className: `sip-phone-bubble ${message.direction === 'out' ? 'out' : 'in'}${unread ? ' unread' : ''}`,
                },
                  unread
                    ? h('span', { className: 'sip-phone-bubble-unread' }, t('phoneSmsUnreadTag'))
                    : null,
                  message.text,
                  h('span', { className: 'sip-phone-bubble-time' },
                    formatCallTime(message.timestamp),
                    statusKey
                      ? h('span', {
                        className: `sip-phone-bubble-status${statusKey === 'smsStatusFailed' ? ' failed' : ''}`,
                      }, t(statusKey))
                      : null),
                  failedReason
                    ? h('span', { className: 'sip-phone-bubble-reason' }, failedReason)
                    : null);
              }))
            : h('p', { className: 'sip-hint' }, smsTo.trim() ? t('phoneSmsThreadEmpty') : t('phoneSmsSelect')),
          h('div', { className: 'sip-phone-composer' },
            h('div', { className: 'sip-phone-composer-row' },
              h('textarea', {
                className: 'sip-phone-textarea',
                value: smsText,
                placeholder: t('phoneSmsPlaceholder'),
                disabled: Boolean(busyAction),
                onChange: (event) => setSmsText(event.target.value),
                onKeyDown: (event) => {
                  // Enter 发送、Shift+Enter 换行；输入法组合中的 Enter 不发送。
                  if (event.key !== 'Enter' || event.shiftKey
                    || event.isComposing || event.nativeEvent?.isComposing) {
                    return;
                  }
                  event.preventDefault();
                  if (!busyAction) {
                    void handleSendSms();
                  }
                },
              }),
              h('button', {
                type: 'button',
                className: 'sip-phone-call-btn',
                style: { flex: '0 0 auto', padding: '12px 18px' },
                disabled: Boolean(busyAction),
                onClick: () => { void handleSendSms(); },
              }, busyAction === 'sms' ? t('phoneSmsSending') : t('phoneSmsSend'))))));

      const tabButton = (id, label, badge = 0) => h('button', {
        key: id,
        type: 'button',
        className: `sip-phone-tab${tab === id ? ' active' : ''}`,
        onClick: () => setTab(id),
      }, label, unreadBadge(badge, 'sip-phone-tab-badge'));

      // 弹窗独立于标签页与滚动区：数据每秒刷新时保持当前打开的会话与编辑状态。
      const aiMemoryThread = aiMemoryOpen
        ? (serverPagedRef.current
          ? (aiDetail?.thread && (!aiSelectedThread || aiDetail.thread.key === aiSelectedThread)
            ? aiDetail.thread
            : null)
          : pickAiThread(sortedAiThreads()))
        : null;
      const renderContacts = () => h(ContactManager, {
        t,
        aiEnabled,
        contacts,
        totalContacts: contactTotal,
        hasMoreContacts: data?.contactsPage?.hasMore === true,
        loadingMore: loadingMore === 'contacts',
        onLoadMore: loadMoreContacts,
        onSearch: serverPagedRef.current ? loadContactSearch : undefined,
        busy: busyAction,
        aiOwnerPeers: data?.aiOwnerPeers || '',
        aiAnswerScope: data?.aiAnswerScope || 'all',
        aiAnswerAllowlist: data?.aiAnswerAllowlist || '',
        aiPhonePeers: data?.aiPhonePeers || {},
        aiSmsPeers: data?.aiSmsPeers || {},
        onSave: handleContactSave,
        onDelete: handleContactDelete,
        onToggleSwitch: (contact, kind, enabled) => handleToggleAiSwitch(contact?.number, kind, enabled),
        editRequest: contactEditRequest,
        onEditRequestHandled: () => setContactEditRequest(null),
        onDial: (number) => {
          setDialNumber(number);
          setTab('dial');
        },
        onSms: (number) => {
          setSmsTo(number);
          setTab('messages');
        },
      });

      return h('div', { className: 'sip-notify-config sip-phone' },
        h('style', null, STYLE),
        h('div', { className: 'sip-phone-hero' },
          h('div', null,
            h('div', { className: 'sip-phone-eyebrow' }, settingsOpen ? t('phoneSettings') : t('panel')),
            h('h3', { className: 'sip-phone-title' }, settingsOpen ? t('settingsHeading') : t('phoneTitle')),
            h('p', { className: 'sip-section-desc', style: { margin: 0 } }, settingsOpen ? t('settingsSubtitle') : t('phoneSubtitle'))),
          h('div', { className: 'sip-phone-hero-actions' },
            settingsOpen
              ? h('button', {
                type: 'button',
                className: 'sip-phone-secondary-btn sip-settings-back-btn',
                onClick: () => setSettingsOpen(false),
              }, `← ${t('settingsBackToPhone')}`)
              : h(React.Fragment, null,
                h('span', {
                  className: `sip-phone-state-pill ${activeMode}${phoneStatusModifier}`,
                  title: t('phoneModeChipHint'),
                  'aria-label': `${t('phoneModeCurrent')}：${activeModeLabel} · ${phoneStatusLabel}`,
                },
                  `${activeModeLabel} · ${phoneStatusLabel}`),
                h('button', {
                  type: 'button',
                  className: 'sip-phone-secondary-btn',
                  onClick: () => { void load({ aiThreadKey: selectedThreadRef.current || undefined }); },
                }, t('callLogRefresh')),
                h('button', {
                  type: 'button',
                  className: 'sip-phone-icon-btn',
                  title: t('phoneSettings'),
                  'aria-label': t('phoneSettings'),
                  // 齿轮直接切到面板内的设置视图，不再依赖插件页导航是否可用。
                  onClick: () => setSettingsOpen(true),
                }, h('svg', {
                  width: 18,
                  height: 18,
                  viewBox: '0 0 24 24',
                  fill: 'none',
                  stroke: 'currentColor',
                  strokeWidth: 1.8,
                  strokeLinecap: 'round',
                  strokeLinejoin: 'round',
                  'aria-hidden': 'true',
                },
                  h('circle', { cx: 12, cy: 12, r: 3 }),
                  h('path', {
                    d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
                  })))))),
        settingsOpen
          ? null
          : h('div', { className: 'sip-phone-tabs' },
            tabButton('dial', t('phoneDialTab')),
            tabButton('contacts', t('phoneContactsTab')),
            tabButton('calls', t('phoneCallsTab')),
            aiEnabled ? tabButton('ai', t('phoneAiSessionTab'), Number(data?.aiUnread) || 0) : null,
            tabButton('messages', t('phoneMessagesTab'), totalUnread)),
        !settingsOpen && data?.components?.sip === false
          ? h('p', { className: 'sip-hint', role: 'status' }, t('phoneSipComponentDisabled'))
          : null,
        incomingAutoAnswering ? renderAutoIncoming(incoming) : (incoming ? renderIncoming(incoming) : null),
        activeCall ? renderActive(activeCall) : null,
        settingsOpen
          ? h(SipNotifyConfigHost, {
            t,
            bridge: props.configFormsBridge,
            onOpenPluginPage: props.openSettings,
          })
          : h('div', { className: `sip-phone-body${tab === 'ai' ? ' sip-phone-body-ai' : ''}${tab === 'messages' ? ' sip-phone-body-messages' : ''}` },
            tab === 'dial' ? renderDial()
              : tab === 'contacts' ? renderContacts()
                : tab === 'calls' ? renderCalls()
                  : tab === 'ai' ? renderAiSessions() : renderMessages()),
        !settingsOpen && !data && !error ? h('p', { className: 'sip-hint' }, t('callLogLoading')) : null,
        aiMemoryThread ? renderAiMemoryDialog(aiMemoryThread) : null,
        h('div', { className: 'sip-phone-toasts', 'aria-live': 'polite' },
          toasts.map((toast) => h('div', {
            key: toast.id,
            className: `sip-phone-toast ${toast.kind}`,
            role: toast.kind === 'error' ? 'alert' : 'status',
          },
            h('span', { className: 'sip-phone-toast-text' }, toast.text),
            h('button', {
              type: 'button',
              className: 'sip-phone-toast-close',
              'aria-label': t('phoneToastClose'),
              onClick: () => dismissToast(toast.id),
            }, '×')))));
    }
