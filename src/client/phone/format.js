    // ── 左侧入口与拨打记录面板 ──────────────────────────────────
    // 面板只通过 Host 的精确 Fetch 路由读取日志，不直接访问文件系统；
    // 这样浏览器端无需 Node 权限，也复用 DSH 的 owner Peer 鉴权。
    function callLogKindLabel(t, kind) {
      const keys = {
        notify: 'callLogKindNotify',
        decision: 'callLogKindDecision',
        completion: 'callLogKindCompletion',
        approval: 'callLogKindApproval',
        dial: 'callLogKindDial',
        inbound: 'callLogKindInbound',
      };
      return t(keys[kind] || 'callLogKindUnknown');
    }

    function callLogOutcomeLabel(t, record) {
      const outcome = typeof record?.outcome === 'string' && record.outcome
        ? record.outcome
        : (record?.ok === false ? 'failed' : 'completed');
      const keys = {
        completed: 'callLogCompleted',
        failed: 'callLogFailed',
        missed: 'callLogMissed',
        declined: 'callLogDeclined',
        cancelled: 'callLogCancelled',
        'no-answer': 'callLogNoAnswer',
        rejected: 'callLogRejected',
        busy: 'callLogBusy',
        unavailable: 'callLogCalleeUnavailable',
        terminated: 'callLogTerminated',
      };
      return t(keys[outcome] || (record?.ok === false ? 'callLogFailed' : 'callLogCompleted'));
    }

    function formatCallTime(value) {
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
    }

    function formatCallDuration(ms) {
      const value = Number(ms);
      if (!Number.isFinite(value) || value < 0) {
        return '—';
      }
      return value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(1)} s`;
    }

    // ── 短信通知 → 面板会话选择桥 ────────────────────────────────
    // shell.overlay 的全局短信通知与 main 软电话面板位于两棵组件树：点击通知
    // 先把待选会话写到模块级桥，再经 ctx.layout 切到 SIP 面板。面板未挂载时
