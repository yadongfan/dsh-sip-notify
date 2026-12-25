    /**
     * 根作用域的全局来电层：不随当前主面板卸载。任意页面收到 SIP 来电时
     * 显示顶部接听弹窗并循环响铃；从弹窗接听后保留底部通话条以便挂断/静音。
     * @param {{ t?: (key: string) => string }} props 插槽注入的翻译函数。
     * @returns {object|null} React 元素，无来电/无弹窗通话时为 null。
     */
    function IncomingCallOverlay(props) {
      const t = typeof props.t === 'function'
        ? props.t
        : (key) => zh[key] || key;
      const [state, setState] = useState(null);
      const [busy, setBusy] = useState('');
      const [actionError, setActionError] = useState('');
      const [muted, setMuted] = useState(false);
      const [overlayCallId, setOverlayCallId] = useState('');
      const [smsNotices, setSmsNotices] = useState([]);
      const [aiNotices, setAiNotices] = useState([]);
      const audioRef = useRef(null);
      const ringtoneRef = useRef(null);
      const stateSeqRef = useRef(0);
      const stateRef = useRef(null);
      const seenSmsRef = useRef(null);
      const smsNoticeSeqRef = useRef(0);
      const smsNoticeTimersRef = useRef(new Map());
      const aiNoticeSeqRef = useRef(0);
      const aiNoticeTimersRef = useRef(new Map());
      const notifiedAiCallsRef = useRef(new Set());

      const rawIncoming = Array.isArray(state?.incoming) ? state.incoming[0] : null;
      const incomingAutoDelayMs = rawIncoming?.aiAutoAnswer === true
        ? Math.max(0, Number(rawIncoming.aiAutoAnswerDelayMs) || 0)
        : 0;
      const autoAnsweringNow = Boolean(rawIncoming && rawIncoming.aiAutoAnswer === true && incomingAutoDelayMs === 0);
      const incomingAutoDelaySec = incomingAutoDelayMs > 0 ? Math.max(1, Math.ceil(incomingAutoDelayMs / 1000)) : 0;
      // AI 立即接听中的来电不应再渲染手动接听/拒接弹窗，只展示一条“AI 正在接听”状态；
      // 开启延迟转接时仍按普通来电振铃，让用户可在等待期间人工接听或拒接。
      const incoming = autoAnsweringNow ? null : rawIncoming;
      const active = Array.isArray(state?.live)
        ? state.live.find((call) => call.state === 'active' || call.state === 'answering') || null
        : null;
      const overlayActive = active && overlayCallId === active.callId ? active : null;
      const missed = Array.isArray(state?.missed) ? state.missed : [];
      const latestMissed = missed.length > 0 ? missed[missed.length - 1] : null;
      const showMissed = !incoming && Boolean(latestMissed);
      const contacts = [
        ...(Array.isArray(state?.contacts) ? state.contacts : []),
        ...(Array.isArray(state?.contactHints) ? state.contactHints : []),
      ];
      const noticePeerLabel = (peer) => {
        return contactSummary(contacts, peer).label;
      };

      const stopAudio = () => {
        if (audioRef.current) {
          try {
            audioRef.current.stop();
          } catch {
            // 已经关闭的音频会话忽略。
          }
          audioRef.current = null;
        }
      };

      const dismissAiNotice = (id) => {
        const timer = aiNoticeTimersRef.current.get(id);
        if (timer) {
          clearTimeout(timer);
          aiNoticeTimersRef.current.delete(id);
        }
        setAiNotices((list) => list.filter((item) => item.id !== id));
      };

      const pushAiNotice = (call) => {
        const id = aiNoticeSeqRef.current + 1;
        aiNoticeSeqRef.current = id;
        setAiNotices((list) => [...list.slice(-2), {
          id,
          callId: String(call?.callId || ''),
          peer: String(call?.peer || ''),
          peerAlias: String(call?.peerAlias || ''),
        }]);
        const timer = setTimeout(() => {
          aiNoticeTimersRef.current.delete(id);
          setAiNotices((list) => list.filter((item) => item.id !== id));
        }, 8000);
        aiNoticeTimersRef.current.set(id, timer);
      };

      const dismissSmsNotice = (id) => {
        const timer = smsNoticeTimersRef.current.get(id);
        if (timer) {
          clearTimeout(timer);
          smsNoticeTimersRef.current.delete(id);
        }
        setSmsNotices((list) => list.filter((item) => item.id !== id));
      };

      const pushSmsNotice = (message) => {
        const peer = String(message?.peer || '').trim();
        const text = String(message?.text || '').trim();
        if (!peer || !text) {
          return;
        }
        const id = smsNoticeSeqRef.current + 1;
        smsNoticeSeqRef.current = id;
        setSmsNotices((list) => [...list.slice(-2), {
          id,
          peer,
          text: text.length > 160 ? `${text.slice(0, 160)}…` : text,
          timestamp: String(message?.timestamp || ''),
        }]);
        const timer = setTimeout(() => {
          smsNoticeTimersRef.current.delete(id);
          setSmsNotices((list) => list.filter((item) => item.id !== id));
        }, 12000);
        smsNoticeTimersRef.current.set(id, timer);
      };

      const loadState = async (shell = false) => {
        const seq = stateSeqRef.current + 1;
        stateSeqRef.current = seq;
        try {
          if (typeof fetch !== 'function' || typeof document === 'undefined') {
            return;
          }
          const url = new URL('api/sip-notify/state', document.baseURI);
          if (shell) {
            url.searchParams.set('section', 'shell');
          }
          const response = await fetch(url.href, {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
          });
          if (!response.ok) {
            return;
          }
          const next = await response.json();
          if (seq !== stateSeqRef.current) {
            return;
          }
          if (next && typeof next === 'object' && Array.isArray(next.live)) {
            const previous = stateRef.current;
            const mergedMessages = mergeSmsMessages(previous?.messages, next.messages);
            const mergedHints = mergeContactHints(previous?.contactHints, next.contactHints);
            const merged = shell && previous
              ? { ...previous, ...next, messages: mergedMessages, contactHints: mergedHints }
              : { ...next, messages: mergedMessages, contactHints: mergedHints };
            const shellFields = [
              'live', 'incoming', 'missed', 'registration', 'features',
              'aiModeEnabled', 'aiAnswerScope', 'aiUnread', 'defaultRecipient', 'revision',
            ];
            const messageKeys = (list) => (Array.isArray(list) ? list.map(smsMessageKey).join('|') : '');
            const changed = !shell
              || shellFields.some((key) => JSON.stringify(previous?.[key]) !== JSON.stringify(next[key]))
              || messageKeys(previous?.messages) !== messageKeys(mergedMessages)
              || JSON.stringify(previous?.contactHints || []) !== JSON.stringify(mergedHints);
            // AI 自动/手动接听的入站通话一旦进入 active，弹出一条非阻塞提示；
            // 同一 callId 只提示一次，避免每秒轮询重复骚扰。
            for (const call of next.live) {
              if (call?.direction !== 'inbound' || call?.ai !== true) continue;
              if (call.state !== 'active' && call.state !== 'answering') continue;
              const callId = String(call.callId || '');
              if (!callId || notifiedAiCallsRef.current.has(callId)) continue;
              notifiedAiCallsRef.current.add(callId);
              if (notifiedAiCallsRef.current.size > 2000) notifiedAiCallsRef.current.clear();
              pushAiNotice(call);
            }
            // 首次成功快照只建立已见基线，不把历史短信当作新消息弹窗；之后
            // 才把新出现的入站短信加入通知队列（出站与历史记录只记入基线）。
            const messages = merged.messages;
            // 未读账本与通知共用同一份快照：首次拿到快照时一并建立已读基线，
            // 之后到达的入站短信保持未读，直到用户在面板里查看对应会话。
            if (changed) {
              smsReadStore.ensureBaseline(messages);
              sidebarBadgeStore.setPhoneState(merged);
            }
            const seen = seenSmsRef.current;
            if (seen === null) {
              seenSmsRef.current = new Set(messages.map(smsMessageKey).filter(Boolean));
            } else {
              const freshInbound = [];
              for (const message of messages) {
                const key = smsMessageKey(message);
                if (!key || seen.has(key)) {
                  continue;
                }
                seen.add(key);
                if (message.direction === 'in') {
                  freshInbound.push(message);
                }
              }
              // 长时间运行时集合不能无限增长：超阈值后收敛为当前快照的键。
              if (seen.size > 2000) {
                seenSmsRef.current = new Set(messages.map(smsMessageKey).filter(Boolean));
              }
              for (const message of freshInbound) {
                pushSmsNotice(message);
              }
            }
            if (changed) {
              stateRef.current = merged;
              setState(merged);
            }
          }
        } catch {
          // 全局弹窗静默重试；主面板负责展示加载错误。
        }
      };

      useEffect(() => {
        void loadState(false);
        const timer = setInterval(() => {
          // 首次取完整快照建立短信/联系人基线，之后每秒只轮询轻量实时状态。
          void loadState(true);
        }, 1000);
        return () => {
          clearInterval(timer);
          stateSeqRef.current += 1;
          stopAudio();
          for (const noticeTimer of smsNoticeTimersRef.current.values()) {
            clearTimeout(noticeTimer);
          }
          smsNoticeTimersRef.current.clear();
          for (const aiNoticeTimer of aiNoticeTimersRef.current.values()) {
            clearTimeout(aiNoticeTimer);
          }
          aiNoticeTimersRef.current.clear();
          if (ringtoneRef.current) {
            ringtoneRef.current.stop();
            ringtoneRef.current = null;
          }
        };
      }, []);

      useEffect(() => {
        if (!incoming) {
          return undefined;
        }
        if (!ringtoneRef.current) {
          ringtoneRef.current = createRingtone();
          ringtoneRef.current.start();
        }
        return () => {
          if (ringtoneRef.current) {
            ringtoneRef.current.stop();
            ringtoneRef.current = null;
          }
        };
      }, [incoming?.callId]);

      useEffect(() => {
        if (audioRef.current && (!active || active.callId !== audioRef.current.callId)) {
          stopAudio();
          setMuted(false);
          setOverlayCallId('');
        }
      }, [active?.callId]);

      const postAction = async (body) => {
        setBusy(body.action);
        setActionError('');
        try {
          if (typeof fetch !== 'function' || typeof document === 'undefined') {
            throw new Error(t('phoneUnavailable'));
          }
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
          await loadState();
          return payload;
        } catch (err) {
          setActionError(`${t('phoneActionError')}${String(err?.message || err)}`);
          throw err;
        } finally {
          setBusy('');
        }
      };

      const startAudio = async (callId) => {
        stopAudio();
        try {
          const session = await createSoftphoneAudio(callId, {
            onError: (err) => setActionError(`${t('phoneAudioError')}${String(err?.message || err)}`),
          });
          audioRef.current = session;
          setMuted(false);
        } catch (err) {
          setActionError(`${t('phoneMicError')}${String(err?.message || err)}`);
        }
      };

      const handleAnswer = async (mode) => {
        if (!incoming || busy) {
          return;
        }
        try {
          const result = await postAction({ action: 'answer', callId: incoming.callId, mode });
          const callId = result?.call?.callId || incoming.callId;
          setOverlayCallId(callId);
          if (mode === 'softphone') {
            await startAudio(callId);
          }
        } catch {
          // postAction 已在弹窗内显示错误。
        }
      };

      const handleDecline = async () => {
        if (!incoming || busy) {
          return;
        }
        try {
          await postAction({ action: 'decline', callId: incoming.callId });
        } catch {
          // postAction 已在弹窗内显示错误。
        }
      };

      const handleHangup = async () => {
        if (!overlayActive || busy) {
          return;
        }
        try {
          await postAction({ action: 'hangup', callId: overlayActive.callId });
          stopAudio();
          setMuted(false);
          setOverlayCallId('');
        } catch {
          // Host 未确认挂断时保留通话条，等状态轮询确认对端结束或用户重试。
        }
      };

      const handleAckMissed = async () => {
        if (busy) {
          return;
        }
        try {
          await postAction({ action: 'ack-missed' });
        } catch {
          // postAction 已在弹窗内显示错误；保留未接提示等待重试。
        }
      };

      const handleOpenSmsNotice = (notice) => {
        dismissSmsNotice(notice.id);
        if (typeof props.openSmsThread === 'function') {
          props.openSmsThread(notice.peer);
        } else {
          // 没有注入导航句柄时仍写入桥，至少让已经挂载的面板切到该会话。
          smsPanelBridge.request(notice.peer);
        }
      };

      const toggleMute = () => {
        if (!audioRef.current) {
          return;
        }
        const next = !muted;
        audioRef.current.setMuted(next);
        setMuted(next);
      };

      if (!incoming && !autoAnsweringNow && !overlayActive && !showMissed && smsNotices.length === 0 && aiNotices.length === 0) {
        return null;
      }

      // 顶部通知栈：平时固定在顶部居中；振铃弹窗可见时并入遮罩列排在弹窗下方，
      // 避免新短信/AI 提示压住来电接听弹窗的图标与按钮。
      const topstack = h('div', { className: 'sip-global-topstack' },
        autoAnsweringNow && rawIncoming
          ? h('section', {
            className: 'sip-global-ai-notice pending',
            role: 'status',
            'aria-label': t('phoneAiAutoAnswering'),
          },
            h('div', { className: 'sip-global-ai-notice-body' },
              h('strong', null, t('phoneAiAutoAnswering')),
              h('span', null, `${t('phoneIncomingFrom')} ${
                contactSummary(contacts, rawIncoming.peer, rawIncoming.peerAlias).label}`)))
          : null,
        aiNotices.length > 0
          ? h('div', { className: 'sip-global-ai-notices', 'aria-live': 'polite' },
            aiNotices.map((notice) => h('section', {
              key: notice.id,
              className: 'sip-global-ai-notice',
              role: 'status',
              'aria-label': t('phoneAiAnsweredNotice'),
            },
              h('div', { className: 'sip-global-ai-notice-body' },
                h('strong', null, t('phoneAiAnsweredNotice')),
                h('span', null, `${t('phoneIncomingFrom')} ${
                  contactSummary(contacts, notice.peer, notice.peerAlias).label}`)),
              h('button', {
                type: 'button',
                className: 'sip-global-ai-notice-close',
                title: t('phoneAiNoticeDismiss'),
                'aria-label': t('phoneAiNoticeDismiss'),
                onClick: () => dismissAiNotice(notice.id),
              }, '×'))))
          : null,
        smsNotices.length > 0
          ? h('div', { className: 'sip-global-sms-notices', 'aria-live': 'polite' },
            smsNotices.map((notice) => h('section', {
              key: notice.id,
              className: 'sip-global-sms-notice',
              role: 'status',
              'aria-label': `${t('phoneSmsNoticeTitle')} ${noticePeerLabel(notice.peer)}`,
            },
              h('button', {
                type: 'button',
                className: 'sip-global-sms-notice-open',
                title: t('phoneSmsNoticeHint'),
                onClick: () => handleOpenSmsNotice(notice),
              },
                h('span', { className: 'sip-global-sms-notice-title' },
                  `${t('phoneSmsNoticeTitle')} · ${noticePeerLabel(notice.peer)}`),
                h('span', { className: 'sip-global-sms-notice-text' }, notice.text)),
              h('button', {
                type: 'button',
                className: 'sip-global-sms-notice-close',
                title: t('phoneSmsNoticeDismiss'),
                'aria-label': t('phoneSmsNoticeDismiss'),
                onClick: () => dismissSmsNotice(notice.id),
              }, '×'))))
          : null,
        showMissed
          ? h('section', {
            className: 'sip-global-missed',
            role: 'alert',
            'aria-label': t('phoneMissedTitle'),
          },
            h('div', { className: 'sip-global-missed-head' },
              h('strong', { className: 'sip-global-missed-title' }, t('phoneMissedTitle')),
              missed.length > 1
                ? h('span', { className: 'sip-global-missed-count' },
                  `${missed.length - 1} ${t('phoneMissedOthers')}`)
                : null),
            h('div', { className: 'sip-global-missed-item' },
              h('strong', null, contactSummary(contacts, latestMissed.peer, latestMissed.peerAlias).primary),
              h('span', null, `${contactSummary(contacts, latestMissed.peer, latestMissed.peerAlias).label} · ${
                formatCallTime(latestMissed.endedAt || latestMissed.startedAt)
              }`)),
            h('div', { className: 'sip-global-missed-actions' },
              h('button', {
                type: 'button',
                className: 'sip-global-btn small',
                disabled: Boolean(busy),
                onClick: () => { void handleAckMissed(); },
              }, t('phoneMissedDismiss'))))
          : null);

      return h('div', { className: 'sip-global-layer' },
        h('style', null, GLOBAL_CALL_STYLE),
        incoming
          ? h('div', { className: 'sip-global-backdrop' },
            h('section', {
              className: 'sip-global-ring',
              role: 'alertdialog',
              'aria-modal': 'true',
              'aria-label': t('phoneIncomingTitle'),
            },
              h('div', { className: 'sip-global-ring-icon', 'aria-hidden': 'true' },
                h('svg', {
                  width: 30,
                  height: 30,
                  viewBox: '0 0 24 24',
                  fill: 'none',
                  stroke: 'currentColor',
                  strokeWidth: 1.8,
                  strokeLinecap: 'round',
                  strokeLinejoin: 'round',
                }, h('path', {
                  d: 'M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.79 19.79 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.12.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.58 2.81.7A2 2 0 0 1 22 16.92z',
                }))),
              h('div', { className: 'sip-global-eyebrow' }, t('phoneIncomingTitle')),
              h('h2', { className: 'sip-global-caller' }, contactSummary(contacts, incoming.peer, incoming.peerAlias).primary),
              h('p', { className: 'sip-global-sub' }, `${contactSummary(contacts, incoming.peer, incoming.peerAlias).label} · ${incoming.aiAutoAnswer === true
                ? `${t('phoneAiAutoDelayPrefix')}${incomingAutoDelaySec}${t('phoneAiAutoDelaySuffix')}`
                : t('phoneIncomingHint')}`),
              actionError
                ? h('p', { className: 'sip-global-error', role: 'alert' }, actionError)
                : null,
              h('div', { className: 'sip-global-actions' },
                h('button', {
                  type: 'button',
                  className: 'sip-global-btn primary',
                  disabled: Boolean(busy),
                  onClick: () => { void handleAnswer('softphone'); },
                }, t('phoneAnswer')),
                h('button', {
                  type: 'button',
                  className: 'sip-global-btn',
                  disabled: Boolean(busy),
                  onClick: () => { void handleAnswer('ai'); },
                }, t('phoneAiAnswer')),
                h('button', {
                  type: 'button',
                  className: 'sip-global-btn danger',
                  disabled: Boolean(busy),
                  onClick: () => { void handleDecline(); },
                }, t('phoneDecline')))),
            topstack)
          : null,
        overlayActive
          ? h('div', { className: 'sip-global-active', role: 'status' },
            h('span', { className: 'sip-global-active-dot' }),
            h('div', { className: 'sip-global-active-text' },
              h('strong', null, contactSummary(contacts, overlayActive.peer, overlayActive.peerAlias).primary),
              h('span', null, `${contactSummary(contacts, overlayActive.peer, overlayActive.peerAlias).label} · ${
                overlayActive.ai ? t('phoneAiActive') : t('phoneActive')}`)),
            overlayActive.ai
              ? null
              : h('button', {
                type: 'button',
                className: 'sip-global-btn small',
                onClick: toggleMute,
              }, muted ? t('phoneUnmute') : t('phoneMuted')),
            h('button', {
              type: 'button',
              className: 'sip-global-btn small danger',
              disabled: Boolean(busy),
              onClick: () => { void handleHangup(); },
            }, t('phoneHangup')))
          : null,
        actionError && !incoming
          ? h('div', { className: 'sip-global-error-toast', role: 'alert' }, actionError)
          : null,
        incoming ? null : topstack);
    }
