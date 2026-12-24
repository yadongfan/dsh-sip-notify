// 机主电话任务会话：把语音转写送进一个真正的 DSH agent 会话，由它按现有预设/工具回答。
//
// 边界：
// - 只通过 ctx.get('agents' | 'agentPresets' | 'agentDefaultModel') 的公开服务工作；
//   不修改 agent 的工具策略、沙箱或审批设置，因此 DSH 现有权限仍是唯一授权来源。
// - 每通电话默认新建一个会话；aiOwnerSessionMode='single' 时续用持久化的同一个会话。
// - 当前阶段通过提示词要求只做查询/读取类工作；后续若要放开写入类，应在 agent 审批链
//   接入“高危操作口令/确认”后再改这里（保留 OwnerAgentSession.ask 的接入点）。

import crypto from 'node:crypto';

import { errorText } from '../error-text.js';
import { resolveDecisionRoute } from '../dialogue/classifier.js';
import { OWNER_AGENT_VOICE_INSTRUCTION } from './defaults.js';

function createUserMessage(text) {
  // 与 @deepseek-ai/dsh-llm 的 createUserMessage 保持同一数据结构（稳定 id、role、content、source）。
  return {
    id: crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

function assistantText(events) {
  let text = '';
  for (const event of events) {
    if (event?.type !== 'assistant/message') continue;
    const blocks = Array.isArray(event.data?.message?.content) ? event.data.message.content : [];
    const piece = blocks.filter((block) => block?.type === 'text').map((block) => block.text || '').join('').trim();
    if (piece) text = piece;
  }
  return text;
}

export class OwnerAgentSession {
  constructor({ ctx, store, log = () => {} }) {
    this._ctx = ctx;
    this._store = store;
    this._log = log;
    this._handle = null;
    this._sessionId = '';
    this._toolsNote = '';
  }

  get sessionId() {
    return this._sessionId;
  }

  get toolsNote() {
    return this._toolsNote;
  }

  async open(config) {
    const agents = this._ctx?.get?.('agents');
    if (!agents || typeof agents.create !== 'function') {
      throw new Error('DSH agent 服务不可用，无法进入机主任务模式。');
    }
    let selection = null;
    try {
      selection = this._ctx.get?.('agentDefaultModel')?.currentSelection?.();
    } catch {
      selection = null;
    }
    if (!selection?.provider || !selection?.model) {
      selection = resolveDecisionRoute(this._ctx, undefined, config);
    }
    const agentOptions = {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
    };
    const presets = this._ctx?.get?.('agentPresets');
    const setup = async (agentCtx) => {
      if (presets && typeof presets.mount === 'function') {
        await presets.mount(agentCtx, config.aiOwnerPreset || undefined);
      }
    };
    const meta = {
      ...(config.aiOwnerCwd ? { cwd: config.aiOwnerCwd } : {}),
      ...(config.aiOwnerPreset ? { agentPreset: config.aiOwnerPreset } : {}),
    };

    const single = config.aiOwnerSessionMode === 'single';
    let savedId = '';
    if (single) {
      try {
        await this._store.load();
        savedId = String(this._store.snapshot().ownerSessionId || '');
      } catch {
        savedId = '';
      }
    }
    if (single && savedId) {
      try {
        const live = agents.get?.(savedId);
        if (live && typeof live.followup === 'function' && live.status !== 'running') {
          this._handle = { agent: live, dispose: async () => {}, external: true };
          this._sessionId = savedId;
          return;
        }
        if (typeof agents.resume === 'function') {
          this._handle = await agents.resume({ resumeSessionId: savedId, agentOptions, setup });
          this._sessionId = savedId;
          return;
        }
      } catch (error) {
        this._log(`续用机主 DSH 会话失败，将新建会话：${errorText(error)}`);
      }
    }
    const sessionId = single ? savedId || crypto.randomUUID() : crypto.randomUUID();
    this._handle = await agents.create({
      sessionId,
      meta,
      agentOptions,
      setup,
    });
    this._sessionId = sessionId;
    if (single) {
      await this._store.mutate((data) => {
        data.ownerSessionId = sessionId;
      }).catch((error) => this._log(`保存机主会话标识失败：${errorText(error)}`));
    }
  }

  /**
   * 发送一条机主语音请求并等待本轮结束，返回最后的助手文本。
   * @param {string} text 机主话语（语音转写）。
   * @param {AbortSignal} [signal] 通话取消/接管信号。
   * @returns {Promise<string>} 助手最终文本。
   */
  async ask(text, signal) {
    const agent = this._handle?.agent;
    if (!agent || typeof agent.followup !== 'function' || typeof agent.whenIdle !== 'function') {
      throw new Error('机主任务会话尚未就绪。');
    }
    if (signal?.aborted) throw new Error('机主任务已取消。');
    const startSeq = typeof agent.session?.seq === 'number' ? agent.session.seq : 0;
    agent.followup(createUserMessage(`${OWNER_AGENT_VOICE_INSTRUCTION}\n\n机主说：${text}`));
    let timedOut = false;
    const timeoutMs = 90000;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error('机主任务处理超时。'));
      }, timeoutMs);
      timer.unref?.();
    });
    const aborted = new Promise((_, reject) => {
      const onAbort = () => reject(new Error('机主任务已取消。'));
      signal?.addEventListener?.('abort', onAbort, { once: true });
      this._cleanupAbort = () => signal?.removeEventListener?.('abort', onAbort);
    });
    try {
      await Promise.race([agent.whenIdle(), timeout, aborted]);
    } catch (error) {
      if (timedOut || signal?.aborted) {
        try {
          agent.cancel?.({ kind: 'user' });
        } catch {
          // 取消失败时仍等待下面的清理。
        }
        await Promise.race([agent.whenIdle().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 3000))]);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      this._cleanupAbort?.();
      this._cleanupAbort = null;
    }
    let events = [];
    try {
      events = await agent.session.readEvents?.(startSeq) ?? agent.session.snapshotEvents?.(startSeq) ?? [];
    } catch (error) {
      this._log(`读取机主任务会话输出失败：${errorText(error)}`);
    }
    const answer = assistantText(events);
    if (!answer) throw new Error('机主任务会话没有返回文本结果。');
    return answer;
  }

  async close() {
    const handle = this._handle;
    this._handle = null;
    if (!handle) return;
    if (handle.external) {
      // 正在被 DSH 其它界面使用的会话不强制销毁，仅解除本通的引用。
      return;
    }
    try {
      await handle.dispose?.();
    } catch (error) {
      this._log(`关闭机主任务会话失败：${errorText(error)}`);
    }
  }
}
