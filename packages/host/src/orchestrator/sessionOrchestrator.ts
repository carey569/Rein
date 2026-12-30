import { randomUUID } from 'node:crypto';
import type {
  ApprovalRequest,
  SessionEvent,
  SessionEventPayload,
  SessionEventType,
  SessionStatus,
  SessionSummary,
} from '@rein/protocol';
import type { AdapterRegistry } from '../adapters/registry.js';
import type { AdapterSessionHandle, NormalizedAgentEvent } from '../adapters/types.js';
import type { ConfigStore } from '../config/configStore.js';
import type { NotificationDispatcher } from '../notify/notifier.js';
import type { SessionStore } from '../store/sessionStore.js';

export interface OrchestratorListeners {
  onEvent?: (event: SessionEvent) => void;
  onSessionUpdated?: (session: SessionSummary) => void;
  onApprovalRequested?: (approval: ApprovalRequest) => void;
  onApprovalResolved?: (approval: ApprovalRequest) => void;
}

export class SessionOrchestrator {
  private handles = new Map<string, AdapterSessionHandle>();
  private approvals = new Map<string, ApprovalRequest>();
  private seqQueues = new Map<string, Promise<void>>();
  private listeners = new Set<OrchestratorListeners>();
  private messageBuffers = new Map<string, string>();

  constructor(
    private readonly configStore: ConfigStore,
    private readonly sessionStore: SessionStore,
    private readonly adapters: AdapterRegistry,
    private readonly notifier: NotificationDispatcher,
  ) {}

  addListener(listener: OrchestratorListeners): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  listSessions(): SessionSummary[] {
    return this.sessionStore.listSessions();
  }

  getSession(id: string): SessionSummary | undefined {
    return this.sessionStore.getSession(id);
  }

  async getSessionEvents(sessionId: string, afterSeq = 0): Promise<SessionEvent[]> {
    return this.sessionStore.getEvents(sessionId, afterSeq);
  }

  listApprovals(statusFilter?: ApprovalRequest['status']): ApprovalRequest[] {
    const all = Array.from(this.approvals.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    if (!statusFilter) return all;
    return all.filter((a) => a.status === statusFilter);
  }

  async createSession(input: {
    agentId: string;
    workspaceId: string;
    title?: string;
    prompt?: string;
  }): Promise<SessionSummary> {
    const adapter = this.adapters.get(input.agentId);
    if (!adapter) {
      throw new Error(`Unknown agent: ${input.agentId}`);
    }
    const workspace = this.configStore
      .get()
      .workspaces.find((w) => w.id === input.workspaceId);
    if (!workspace) {
      throw new Error(`Unknown workspace: ${input.workspaceId}`);
    }

    const now = new Date().toISOString();
    const sessionId = randomUUID();
    const initialTitle =
      input.title?.trim() ||
      (input.prompt?.trim() ? input.prompt.trim().slice(0, 60) : `${adapter.displayName} · ${workspace.name}`);

    const session: SessionSummary = {
      id: sessionId,
      title: initialTitle,
      agentId: adapter.id,
      agentName: adapter.displayName,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      workspacePath: workspace.path,
      status: 'idle',
      lastSeq: 0,
      pendingApprovalCount: 0,
      createdAt: now,
      updatedAt: now,
    };

    await this.sessionStore.saveSession(session);
    this.notifySessionUpdated(session);

    // Boot underlying agent process immediately so startup errors surface early
    await this.ensureHandle(session);

    if (input.prompt?.trim()) {
      void this.sendTurn(session.id, input.prompt.trim()).catch((err) => {
        console.error(`[rein:orchestrator] initial turn failed for ${session.id}:`, err);
      });
    }

    return session;
  }

  async sendTurn(sessionId: string, prompt: string): Promise<void> {
    const session = this.sessionStore.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (session.status === 'closed') throw new Error('Session is closed');

    const handle = await this.ensureHandle(session);
    this.messageBuffers.set(sessionId, '');

    if (session.lastSeq === 0 && session.title.startsWith(session.agentName)) {
      session.title = prompt.slice(0, 60);
    }

    await this.recordEvent(sessionId, 'message.user', {
      messageId: randomUUID(),
      text: prompt,
    });
    await this.updateStatus(sessionId, 'running');

    // Run turn asynchronously without blocking the HTTP response; all progress streams via events
    void handle.sendPrompt(prompt).catch(async (err) => {
      const message = err instanceof Error ? err.message : String(err);
      await this.recordEvent(sessionId, 'turn.failed', { error: message });
      await this.updateStatus(sessionId, 'error');
      const latest = this.sessionStore.getSession(sessionId);
      if (latest) {
        void this.notifier.notifyTurnFailed(latest, message);
      }
    });
  }

  async cancelTurn(sessionId: string): Promise<void> {
    const handle = this.handles.get(sessionId);
    if (handle) {
      await handle.cancel();
    }
    await this.updateStatus(sessionId, 'idle');
  }

  async respondApproval(approvalId: string, optionId: string): Promise<ApprovalRequest> {
    const approval = this.approvals.get(approvalId);
    if (!approval) {
      throw new Error(`Approval not found: ${approvalId}`);
    }
    if (approval.status !== 'pending') {
      throw new Error(`Approval ${approvalId} is already ${approval.status}`);
    }
    const handle = this.handles.get(approval.sessionId);
    if (!handle) {
      throw new Error(`Session handle not active for ${approval.sessionId}`);
    }

    await handle.respondApproval(approvalId, optionId);
    // Note: handle emits approval.resolved, which updates approval status. Return latest snapshot.
    return this.approvals.get(approvalId) ?? approval;
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    const handle = this.handles.get(sessionId);
    if (handle) {
      this.handles.delete(sessionId);
      await handle.close();
    }
    for (const [id, approval] of this.approvals) {
      if (approval.sessionId === sessionId) {
        this.approvals.delete(id);
      }
    }
    this.messageBuffers.delete(sessionId);
    return this.sessionStore.deleteSession(sessionId);
  }

  async shutdown(): Promise<void> {
    const closers = Array.from(this.handles.values()).map((h) => h.close().catch(() => {}));
    this.handles.clear();
    await Promise.all(closers);
    await this.sessionStore.flush();
  }

  private async ensureHandle(session: SessionSummary): Promise<AdapterSessionHandle> {
    const existing = this.handles.get(session.id);
    if (existing) return existing;

    const adapter = this.adapters.get(session.agentId);
    if (!adapter) {
      throw new Error(`Adapter ${session.agentId} is not registered`);
    }

    const hadPriorHistory = session.lastSeq > 0;
    const handle = await adapter.createSession({
      sessionId: session.id,
      workspacePath: session.workspacePath,
      workspaceName: session.workspaceName,
      resumeExternalSessionId: session.externalSessionId,
    });

    session.externalSessionId = handle.externalSessionId;
    await this.sessionStore.saveSession(session);

    handle.onEvent((evt) => {
      this.enqueue(session.id, () => this.handleAdapterEvent(session.id, evt));
    });

    this.handles.set(session.id, handle);

    if (hadPriorHistory && !handle.resumed) {
      await this.recordEvent(session.id, 'thought.delta', {
        text: '[系统提示] Rein Host 已重启且未能恢复原 Agent 进程上下文，后续消息将在新的会话上下文中继续。\n',
      });
    }

    return handle;
  }

  private async handleAdapterEvent(sessionId: string, evt: NormalizedAgentEvent): Promise<void> {
    const session = this.sessionStore.getSession(sessionId);
    if (!session) return;

    switch (evt.type) {
      case 'turn.started':
        await this.recordEvent(sessionId, 'turn.started', { turnId: evt.turnId });
        await this.updateStatus(sessionId, 'running');
        break;

      case 'thought.delta':
        await this.recordEvent(sessionId, 'thought.delta', { text: evt.text });
        break;

      case 'message.delta': {
        const prev = this.messageBuffers.get(sessionId) ?? '';
        const next = prev + evt.text;
        this.messageBuffers.set(sessionId, next);
        session.lastMessagePreview = next.replace(/\s+/g, ' ').trim().slice(0, 140);
        await this.recordEvent(sessionId, 'message.delta', {
          messageId: evt.messageId,
          text: evt.text,
        });
        break;
      }

      case 'message.completed':
        await this.recordEvent(sessionId, 'message.completed', {
          messageId: evt.messageId,
          text: evt.text,
        });
        break;

      case 'tool.started':
        await this.recordEvent(sessionId, 'tool.started', {
          toolCallId: evt.toolCallId,
          toolName: evt.toolName,
          toolKind: evt.toolKind,
          command: evt.command,
          filePath: evt.filePath,
        });
        break;

      case 'tool.update':
        await this.recordEvent(sessionId, 'tool.update', {
          toolCallId: evt.toolCallId,
          toolName: evt.toolName,
          toolStatus: evt.toolStatus,
          output: evt.output,
          diff: evt.diff,
        });
        break;

      case 'tool.completed':
        await this.recordEvent(sessionId, 'tool.completed', {
          toolCallId: evt.toolCallId,
          toolName: evt.toolName,
          toolStatus: evt.toolStatus,
          output: evt.output,
          diff: evt.diff,
        });
        break;

      case 'approval.requested': {
        const approval: ApprovalRequest = {
          id: evt.approval.approvalId,
          sessionId,
          agentId: session.agentId,
          agentName: session.agentName,
          workspaceName: session.workspaceName,
          kind: evt.approval.kind,
          title: evt.approval.title,
          summary: evt.approval.summary,
          command: evt.approval.command,
          filePath: evt.approval.filePath,
          diff: evt.approval.diff,
          options: evt.approval.options,
          status: 'pending',
          createdAt: new Date().toISOString(),
        };
        this.approvals.set(approval.id, approval);
        session.pendingApprovalCount = this.countPendingApprovals(sessionId);
        await this.recordEvent(sessionId, 'approval.requested', { approval });
        await this.updateStatus(sessionId, 'waiting_approval');
        for (const l of this.listeners) {
          l.onApprovalRequested?.(approval);
        }
        void this.notifier.notifyApprovalRequested(approval);
        break;
      }

      case 'approval.resolved': {
        const approval = this.approvals.get(evt.approvalId);
        if (approval) {
          approval.status = evt.status;
          approval.selectedOptionId = evt.optionId;
          approval.resolvedAt = new Date().toISOString();
          for (const l of this.listeners) {
            l.onApprovalResolved?.(approval);
          }
        }
        session.pendingApprovalCount = this.countPendingApprovals(sessionId);
        this.pruneResolvedApprovals();
        await this.recordEvent(sessionId, 'approval.resolved', {
          approvalId: evt.approvalId,
          optionId: evt.optionId,
          decisionStatus: evt.status,
          approval,
        });
        if (session.pendingApprovalCount === 0 && session.status === 'waiting_approval') {
          await this.updateStatus(sessionId, 'running');
        } else {
          await this.sessionStore.saveSession(session);
          this.notifySessionUpdated(session);
        }
        break;
      }

      case 'turn.completed':
        await this.recordEvent(sessionId, 'turn.completed', { turnId: evt.turnId });
        await this.updateStatus(sessionId, 'idle');
        void this.notifier.notifyTurnCompleted(session);
        break;

      case 'turn.cancelled':
        await this.recordEvent(sessionId, 'turn.cancelled', { turnId: evt.turnId });
        await this.updateStatus(sessionId, 'idle');
        break;

      case 'turn.failed':
        await this.recordEvent(sessionId, 'turn.failed', {
          turnId: evt.turnId,
          error: evt.error,
        });
        await this.updateStatus(sessionId, 'error');
        void this.notifier.notifyTurnFailed(session, evt.error);
        break;

      case 'error':
        await this.recordEvent(sessionId, 'error', { error: evt.error });
        await this.updateStatus(sessionId, 'error');
        this.handles.delete(sessionId);
        break;
    }
  }

  private countPendingApprovals(sessionId: string): number {
    let count = 0;
    for (const a of this.approvals.values()) {
      if (a.sessionId === sessionId && a.status === 'pending') {
        count += 1;
      }
    }
    return count;
  }

  private async updateStatus(sessionId: string, status: SessionStatus): Promise<void> {
    const session = this.sessionStore.getSession(sessionId);
    if (!session) return;
    const changed = session.status !== status;
    session.status = status;
    session.updatedAt = new Date().toISOString();
    await this.sessionStore.saveSession(session);
    if (changed) {
      await this.recordEvent(sessionId, 'session.status', { status });
    } else {
      this.notifySessionUpdated(session);
    }
  }

  private async recordEvent(
    sessionId: string,
    type: SessionEventType,
    payload: SessionEventPayload,
  ): Promise<SessionEvent> {
    const session = this.sessionStore.getSession(sessionId);
    if (!session) {
      throw new Error(`Session not found while recording event: ${sessionId}`);
    }
    const seq = session.lastSeq + 1;
    const now = new Date().toISOString();
    const event: SessionEvent = {
      seq,
      id: randomUUID(),
      sessionId,
      timestamp: now,
      type,
      payload,
    };

    session.lastSeq = seq;
    session.updatedAt = now;
    await this.sessionStore.appendEvent(event);
    const isHighFrequencyDelta =
      type === 'message.delta' || type === 'thought.delta' || type === 'tool.update';
    await this.sessionStore.saveSession(session, { debounced: isHighFrequencyDelta });

    for (const l of this.listeners) {
      l.onEvent?.(event);
      l.onSessionUpdated?.(session);
    }
    return event;
  }

  private pruneResolvedApprovals(maxResolved = 200): void {
    const resolved = Array.from(this.approvals.values())
      .filter((a) => a.status !== 'pending')
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    if (resolved.length <= maxResolved) return;
    for (const old of resolved.slice(maxResolved)) {
      this.approvals.delete(old.id);
    }
  }

  private notifySessionUpdated(session: SessionSummary): void {
    for (const l of this.listeners) {
      l.onSessionUpdated?.(session);
    }
  }

  private enqueue(sessionId: string, task: () => Promise<void>): void {
    const prev = this.seqQueues.get(sessionId) ?? Promise.resolve();
    const next = prev
      .then(task)
      .catch((err) => {
        console.error(`[rein:orchestrator:${sessionId}] event processing error:`, err);
      });
    this.seqQueues.set(sessionId, next);
  }
}
