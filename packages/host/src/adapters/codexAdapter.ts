import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type { AgentInfo, ApprovalOption } from '@rein/protocol';
import type { AgentPresetConfig } from '../config/configStore.js';
import { JsonRpcStdioClient } from './jsonRpcStdio.js';
import type {
  AdapterSessionHandle,
  AgentAdapter,
  CreateAdapterSessionInput,
  NormalizedAgentEvent,
} from './types.js';

const execFileAsync = promisify(execFile);

interface PendingCodexApproval {
  resolve: (result: unknown) => void;
}

class CodexSessionHandle implements AdapterSessionHandle {
  public readonly externalSessionId: string;
  public readonly resumed: boolean;
  private listeners = new Set<(event: NormalizedAgentEvent) => void>();
  private pendingApprovals = new Map<string, PendingCodexApproval>();
  private activeTurnId: string | null = null;
  private activeMessageId: string | null = null;
  private closed = false;

  constructor(
    private readonly rpc: JsonRpcStdioClient,
    threadId: string,
    resumed = false,
  ) {
    this.externalSessionId = threadId;
    this.resumed = resumed;

    this.rpc.onNotification((method, params) => {
      this.handleNotification(method, params);
    });

    this.rpc.onRequest(async (method, params) => {
      if (
        method === 'item/commandExecution/requestApproval' ||
        method === 'item/fileChange/requestApproval'
      ) {
        return this.handleApprovalRequest(method, params);
      }
      throw new Error(`Unsupported Codex app-server client method: ${method}`);
    });

    this.rpc.onExit((code, signal) => {
      if (!this.closed) {
        this.cancelPendingApprovals();
        this.emit({
          type: 'error',
          error: `codex app-server exited unexpectedly (code=${code}, signal=${signal})`,
        });
      }
    });
  }

  onEvent(listener: (event: NormalizedAgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async sendPrompt(text: string): Promise<void> {
    if (this.closed) throw new Error('Codex session is closed');
    const localTurnId = randomUUID();
    this.activeTurnId = localTurnId;
    this.activeMessageId = randomUUID();
    this.emit({ type: 'turn.started', turnId: localTurnId });

    try {
      const res = (await this.rpc.sendRequest('turn/start', {
        threadId: this.externalSessionId,
        input: [{ type: 'text', text }],
      })) as { turn?: { id?: string }; turnId?: string } | undefined;

      const serverTurnId = res?.turn?.id ?? res?.turnId;
      if (serverTurnId) {
        this.activeTurnId = serverTurnId;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.activeTurnId = null;
      this.activeMessageId = null;
      this.emit({ type: 'turn.failed', turnId: localTurnId, error: msg });
    }
  }

  async cancel(): Promise<void> {
    this.cancelPendingApprovals();
    if (this.activeTurnId) {
      try {
        await this.rpc.sendRequest(
          'turn/interrupt',
          { threadId: this.externalSessionId, turnId: this.activeTurnId },
          5_000,
        );
      } catch {
        // ignore interrupt errors
      }
    }
  }

  async respondApproval(approvalId: string, optionId: string): Promise<void> {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) {
      throw new Error(`Codex approval ${approvalId} is not pending`);
    }
    this.pendingApprovals.delete(approvalId);

    const decisionMap: Record<string, string> = {
      accept: 'accept',
      acceptForSession: 'acceptForSession',
      decline: 'decline',
      cancel: 'cancel',
    };
    const decision = decisionMap[optionId] ?? 'decline';
    const approved = decision === 'accept' || decision === 'acceptForSession';

    pending.resolve({ decision });
    this.emit({
      type: 'approval.resolved',
      approvalId,
      optionId: decision,
      status: approved ? 'approved' : decision === 'cancel' ? 'cancelled' : 'rejected',
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.cancelPendingApprovals();
    this.rpc.close();
  }

  private handleNotification(method: string, params: unknown): void {
    const obj = (params ?? {}) as Record<string, unknown>;

    switch (method) {
      case 'item/agentMessage/delta': {
        const delta = typeof obj.delta === 'string' ? obj.delta : '';
        if (delta) {
          if (!this.activeMessageId) this.activeMessageId = randomUUID();
          this.emit({ type: 'message.delta', messageId: this.activeMessageId, text: delta });
        }
        break;
      }
      case 'item/reasoning/textDelta':
      case 'item/reasoning/summaryTextDelta': {
        const delta = typeof obj.delta === 'string' ? obj.delta : '';
        if (delta) {
          this.emit({ type: 'thought.delta', text: delta });
        }
        break;
      }
      case 'item/commandExecution/outputDelta': {
        const toolCallId = String(obj.itemId ?? 'cmd');
        const delta = typeof obj.delta === 'string' ? obj.delta : '';
        if (delta) {
          this.emit({ type: 'tool.update', toolCallId, output: delta });
        }
        break;
      }
      case 'item/started': {
        const item = (obj.item ?? {}) as Record<string, unknown>;
        if (item.type === 'commandExecution' || item.type === 'fileChange') {
          if (this.activeMessageId) {
            this.emit({ type: 'message.completed', messageId: this.activeMessageId });
            this.activeMessageId = null;
          }
          this.emit({
            type: 'tool.started',
            toolCallId: String(item.id ?? randomUUID()),
            toolName: item.type === 'commandExecution' ? 'Shell Command' : 'File Edit',
            toolKind: String(item.type),
            command: typeof item.command === 'string' ? item.command : undefined,
          });
        }
        break;
      }
      case 'item/completed': {
        const item = (obj.item ?? {}) as Record<string, unknown>;
        if (item.type === 'commandExecution' || item.type === 'fileChange') {
          this.emit({
            type: 'tool.completed',
            toolCallId: String(item.id ?? randomUUID()),
            toolName: item.type === 'commandExecution' ? 'Shell Command' : 'File Edit',
            toolStatus: String(item.status ?? 'completed'),
            output: typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : undefined,
          });
        }
        break;
      }
      case 'turn/completed': {
        if (this.activeMessageId) {
          this.emit({ type: 'message.completed', messageId: this.activeMessageId });
          this.activeMessageId = null;
        }
        const turn = (obj.turn ?? {}) as Record<string, unknown>;
        const status = String(turn.status ?? 'completed');
        const turnId = String(turn.id ?? this.activeTurnId ?? randomUUID());
        this.activeTurnId = null;
        if (status === 'failed') {
          const errObj = turn.error as { message?: string } | undefined;
          this.emit({ type: 'turn.failed', turnId, error: errObj?.message ?? 'Codex turn failed' });
        } else if (status === 'interrupted') {
          this.emit({ type: 'turn.cancelled', turnId });
        } else {
          this.emit({ type: 'turn.completed', turnId });
        }
        break;
      }
      default:
        break;
    }
  }

  private handleApprovalRequest(method: string, params: unknown): Promise<unknown> {
    const obj = (params ?? {}) as Record<string, unknown>;
    const approvalId = String(obj.approvalId ?? obj.itemId ?? randomUUID());
    const isCommand = method === 'item/commandExecution/requestApproval';
    const command =
      typeof obj.command === 'string'
        ? obj.command
        : Array.isArray(obj.command)
          ? obj.command.join(' ')
          : undefined;
    const reason = typeof obj.reason === 'string' ? obj.reason : undefined;

    const options: ApprovalOption[] = [
      { id: 'accept', label: '批准本次', kind: 'allow_once' },
      { id: 'acceptForSession', label: '本次会话总是允许', kind: 'allow_always' },
      { id: 'decline', label: '拒绝', kind: 'reject_once' },
    ];

    return new Promise<unknown>((resolve) => {
      this.pendingApprovals.set(approvalId, { resolve });
      this.emit({
        type: 'approval.requested',
        approval: {
          approvalId,
          kind: isCommand ? 'command' : 'file_edit',
          title: isCommand ? 'Codex 请求执行命令' : 'Codex 请求修改文件',
          summary: reason ?? (command ? `执行命令: ${command}` : '请求变更工作区文件'),
          command,
          options,
        },
      });
    });
  }

  private cancelPendingApprovals(): void {
    for (const [approvalId, pending] of this.pendingApprovals) {
      this.pendingApprovals.delete(approvalId);
      pending.resolve({ decision: 'cancel' });
      this.emit({ type: 'approval.resolved', approvalId, status: 'cancelled' });
    }
  }

  private emit(event: NormalizedAgentEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

export class CodexAdapter implements AgentAdapter {
  public readonly id: string;
  public readonly displayName: string;
  public readonly protocol = 'codex-app-server' as const;

  constructor(private readonly config: AgentPresetConfig) {
    this.id = config.id;
    this.displayName = config.displayName;
  }

  async detect(): Promise<AgentInfo> {
    try {
      const { stdout } = await execFileAsync('which', [this.config.command], { timeout: 2000 });
      return {
        id: this.id,
        displayName: this.displayName,
        protocol: this.protocol,
        available: Boolean(stdout.trim()),
        command: `${this.config.command} ${this.config.args.join(' ')}`.trim(),
        supportsApproval: true,
      };
    } catch {
      return {
        id: this.id,
        displayName: this.displayName,
        protocol: this.protocol,
        available: false,
        command: `${this.config.command} ${this.config.args.join(' ')}`.trim(),
        reason: `Command '${this.config.command}' not found in PATH`,
        supportsApproval: true,
      };
    }
  }

  async createSession(input: CreateAdapterSessionInput): Promise<AdapterSessionHandle> {
    const rpc = new JsonRpcStdioClient(this.config.command, this.config.args, {
      cwd: input.workspacePath,
      env: this.config.env,
    });

    try {
      await rpc.sendRequest(
        'initialize',
        {
          clientInfo: { name: 'rein', title: 'Rein Mobile Controller', version: '0.1.0' },
          capabilities: { experimentalApi: true },
        },
        30_000,
      );
      rpc.sendNotification('initialized', {});

      if (input.resumeExternalSessionId) {
        try {
          const resumeRes = (await rpc.sendRequest(
            'thread/resume',
            {
              threadId: input.resumeExternalSessionId,
              cwd: input.workspacePath,
              approvalPolicy: 'on-request',
            },
            30_000,
          )) as { thread?: { id?: string }; threadId?: string } | undefined;
          const resumedThreadId =
            resumeRes?.thread?.id ?? resumeRes?.threadId ?? input.resumeExternalSessionId;
          return new CodexSessionHandle(rpc, resumedThreadId, true);
        } catch (resumeErr) {
          console.warn(
            `[rein:codex:${this.id}] thread/resume failed for ${input.resumeExternalSessionId}, starting fresh thread:`,
            resumeErr instanceof Error ? resumeErr.message : resumeErr,
          );
        }
      }

      const threadRes = (await rpc.sendRequest(
        'thread/start',
        {
          cwd: input.workspacePath,
          approvalPolicy: 'on-request',
        },
        30_000,
      )) as { thread?: { id?: string }; threadId?: string };

      const threadId = threadRes?.thread?.id ?? threadRes?.threadId;
      if (!threadId) {
        throw new Error('Codex thread/start did not return threadId');
      }

      return new CodexSessionHandle(rpc, threadId, false);
    } catch (err) {
      rpc.close();
      throw err;
    }
  }
}
