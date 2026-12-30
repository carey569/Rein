import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type { AgentInfo, ApprovalKind, ApprovalOption, ApprovalOptionKind } from '@rein/protocol';
import type { AgentPresetConfig } from '../config/configStore.js';
import { JsonRpcStdioClient } from './jsonRpcStdio.js';
import type {
  AdapterSessionHandle,
  AgentAdapter,
  CreateAdapterSessionInput,
  NormalizedAgentEvent,
} from './types.js';

const execFileAsync = promisify(execFile);

function extractTextFromContent(content: unknown): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(extractTextFromContent).filter(Boolean).join('');
  }
  if (typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (obj.content) return extractTextFromContent(obj.content);
  }
  return '';
}

function mapAcpOptionKind(raw?: string): ApprovalOptionKind {
  switch (raw) {
    case 'allow_always':
      return 'allow_always';
    case 'reject_once':
      return 'reject_once';
    case 'reject_always':
      return 'reject_always';
    case 'allow_once':
    default:
      return 'allow_once';
  }
}

function mapAcpApprovalKind(toolKind?: string): ApprovalKind {
  if (!toolKind) return 'tool';
  const k = toolKind.toLowerCase();
  if (k.includes('exec') || k.includes('bash') || k.includes('shell') || k.includes('command')) {
    return 'command';
  }
  if (k.includes('edit') || k.includes('write') || k.includes('patch') || k.includes('file')) {
    return 'file_edit';
  }
  return 'tool';
}

interface PendingPermission {
  resolve: (result: unknown) => void;
  options: ApprovalOption[];
}

class AcpSessionHandle implements AdapterSessionHandle {
  public readonly externalSessionId: string;
  public readonly resumed: boolean;
  private listeners = new Set<(event: NormalizedAgentEvent) => void>();
  private pendingPermissions = new Map<string, PendingPermission>();
  private activeMessageId: string | null = null;
  private closed = false;

  constructor(
    private readonly rpc: JsonRpcStdioClient,
    externalSessionId: string,
    resumed = false,
  ) {
    this.externalSessionId = externalSessionId;
    this.resumed = resumed;

    this.rpc.onNotification((method, params) => {
      if (method === 'session/update') {
        this.handleSessionUpdate(params);
      }
    });

    this.rpc.onRequest(async (method, params) => {
      if (method === 'session/request_permission') {
        return this.handlePermissionRequest(params);
      }
      throw new Error(`Unsupported ACP client method: ${method}`);
    });

    this.rpc.onExit((code, signal) => {
      if (!this.closed) {
        this.cancelPendingPermissions();
        this.emit({
          type: 'error',
          error: `ACP agent process exited unexpectedly (code=${code}, signal=${signal})`,
        });
      }
    });
  }

  onEvent(listener: (event: NormalizedAgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async sendPrompt(text: string): Promise<void> {
    if (this.closed) throw new Error('ACP session is closed');
    const turnId = randomUUID();
    this.activeMessageId = randomUUID();
    this.emit({ type: 'turn.started', turnId });

    try {
      const result = (await this.rpc.sendRequest('session/prompt', {
        sessionId: this.externalSessionId,
        prompt: [{ type: 'text', text }],
      })) as { stopReason?: string } | undefined;

      if (this.activeMessageId) {
        this.emit({ type: 'message.completed', messageId: this.activeMessageId });
        this.activeMessageId = null;
      }

      if (result?.stopReason === 'cancelled') {
        this.emit({ type: 'turn.cancelled', turnId });
      } else {
        this.emit({ type: 'turn.completed', turnId });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.activeMessageId = null;
      this.emit({ type: 'turn.failed', turnId, error: msg });
    }
  }

  async cancel(): Promise<void> {
    this.cancelPendingPermissions();
    this.rpc.sendNotification('session/cancel', {
      sessionId: this.externalSessionId,
    });
  }

  async respondApproval(approvalId: string, optionId: string): Promise<void> {
    const pending = this.pendingPermissions.get(approvalId);
    if (!pending) {
      throw new Error(`Approval ${approvalId} is not pending`);
    }
    this.pendingPermissions.delete(approvalId);

    const opt = pending.options.find((o) => o.id === optionId);
    const approved = opt ? opt.kind.startsWith('allow') : !optionId.startsWith('reject');

    pending.resolve({
      outcome: {
        outcome: 'selected',
        optionId,
      },
    });

    this.emit({
      type: 'approval.resolved',
      approvalId,
      optionId,
      status: approved ? 'approved' : 'rejected',
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.cancelPendingPermissions();
    this.rpc.close();
  }

  private handleSessionUpdate(params: unknown): void {
    if (!params || typeof params !== 'object') return;
    const root = params as Record<string, unknown>;
    const update = (root.update ?? root) as Record<string, unknown>;
    const updateType = String(update.sessionUpdate ?? update.type ?? '');

    switch (updateType) {
      case 'agent_message_chunk': {
        const text = extractTextFromContent(update.content ?? update.text);
        if (text) {
          if (!this.activeMessageId) this.activeMessageId = randomUUID();
          this.emit({ type: 'message.delta', messageId: this.activeMessageId, text });
        }
        break;
      }
      case 'agent_thought_chunk': {
        this.finishActiveMessageIfNeeded();
        const text = extractTextFromContent(update.content ?? update.text);
        if (text) {
          this.emit({ type: 'thought.delta', text });
        }
        break;
      }
      case 'tool_call': {
        this.finishActiveMessageIfNeeded();
        const toolCallId = String(update.toolCallId ?? randomUUID());
        const toolName = String(update.title ?? update.name ?? 'Tool Call');
        const toolKind = typeof update.kind === 'string' ? update.kind : undefined;
        const rawInput = update.rawInput as Record<string, unknown> | undefined;
        const command =
          typeof rawInput?.command === 'string'
            ? rawInput.command
            : typeof rawInput?.CommandLine === 'string'
              ? rawInput.CommandLine
              : undefined;
        const locations = update.locations as Array<{ path?: string }> | undefined;
        const filePath =
          locations?.[0]?.path ??
          (typeof rawInput?.path === 'string'
            ? rawInput.path
            : typeof rawInput?.Path === 'string'
              ? rawInput.Path
              : undefined);
        this.emit({
          type: 'tool.started',
          toolCallId,
          toolName,
          toolKind,
          command,
          filePath,
        });
        break;
      }
      case 'tool_call_update': {
        const toolCallId = String(update.toolCallId ?? randomUUID());
        const toolStatus = typeof update.status === 'string' ? update.status : undefined;
        const toolName = typeof update.title === 'string' ? update.title : undefined;
        const output =
          extractTextFromContent(update.content) ||
          (typeof update.rawOutput === 'string'
            ? update.rawOutput
            : update.rawOutput
              ? JSON.stringify(update.rawOutput).slice(0, 2000)
              : undefined);
        const isDone = toolStatus === 'completed' || toolStatus === 'failed';
        this.emit({
          type: isDone ? 'tool.completed' : 'tool.update',
          toolCallId,
          toolName,
          toolStatus,
          output,
        });
        break;
      }
      case 'plan': {
        const entries = update.entries as Array<{ content?: string; status?: string }> | undefined;
        if (entries && entries.length > 0) {
          const summary = entries
            .map((e) => `[${e.status ?? 'pending'}] ${e.content ?? ''}`)
            .join('\n');
          this.emit({ type: 'thought.delta', text: `\n计划更新:\n${summary}\n` });
        }
        break;
      }
      default:
        break;
    }
  }

  private handlePermissionRequest(params: unknown): Promise<unknown> {
    const obj = (params ?? {}) as Record<string, unknown>;
    const toolCall = (obj.toolCall ?? {}) as Record<string, unknown>;
    const rawOptions = Array.isArray(obj.options)
      ? (obj.options as Array<Record<string, unknown>>)
      : [];

    const options: ApprovalOption[] =
      rawOptions.length > 0
        ? rawOptions.map((o) => ({
            id: String(o.optionId ?? o.id ?? 'allow_once'),
            label: String(o.name ?? o.label ?? o.optionId ?? 'Allow'),
            kind: mapAcpOptionKind(typeof o.kind === 'string' ? o.kind : undefined),
          }))
        : [
            { id: 'allow_once', label: '允许一次', kind: 'allow_once' },
            { id: 'reject_once', label: '拒绝', kind: 'reject_once' },
          ];

    const rawInput = (toolCall.rawInput ?? {}) as Record<string, unknown>;
    const command =
      typeof rawInput.command === 'string'
        ? rawInput.command
        : typeof rawInput.CommandLine === 'string'
          ? rawInput.CommandLine
          : undefined;
    const locations = toolCall.locations as Array<{ path?: string }> | undefined;
    const filePath =
      locations?.[0]?.path ??
      (typeof rawInput.path === 'string'
        ? rawInput.path
        : typeof rawInput.Path === 'string'
          ? rawInput.Path
          : undefined);

    const approvalId = randomUUID();
    const title = String(toolCall.title ?? '请求执行工具操作');
    const summary =
      extractTextFromContent(toolCall.content) ||
      (command ? `请求执行命令: ${command}` : filePath ? `请求操作文件: ${filePath}` : title);

    return new Promise<unknown>((resolve) => {
      this.pendingPermissions.set(approvalId, { resolve, options });
      this.emit({
        type: 'approval.requested',
        approval: {
          approvalId,
          kind: mapAcpApprovalKind(typeof toolCall.kind === 'string' ? toolCall.kind : undefined),
          title,
          summary,
          command,
          filePath,
          options,
        },
      });
    });
  }

  private cancelPendingPermissions(): void {
    for (const [approvalId, pending] of this.pendingPermissions) {
      this.pendingPermissions.delete(approvalId);
      pending.resolve({ outcome: { outcome: 'cancelled' } });
      this.emit({
        type: 'approval.resolved',
        approvalId,
        status: 'cancelled',
      });
    }
  }

  private finishActiveMessageIfNeeded(): void {
    if (this.activeMessageId) {
      this.emit({ type: 'message.completed', messageId: this.activeMessageId });
      this.activeMessageId = null;
    }
  }

  private emit(event: NormalizedAgentEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

export class ACPAdapter implements AgentAdapter {
  public readonly id: string;
  public readonly displayName: string;
  public readonly protocol = 'acp' as const;

  constructor(private readonly config: AgentPresetConfig) {
    this.id = config.id;
    this.displayName = config.displayName;
  }

  async detect(): Promise<AgentInfo> {
    try {
      const { stdout } = await execFileAsync('which', [this.config.command], { timeout: 2000 });
      const resolvedPath = stdout.trim();
      return {
        id: this.id,
        displayName: this.displayName,
        protocol: this.protocol,
        available: Boolean(resolvedPath),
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
      const initRes = (await rpc.sendRequest(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: {
            name: 'rein',
            version: '0.1.0',
          },
        },
        30_000,
      )) as { agentCapabilities?: { loadSession?: boolean } } | undefined;

      if (input.resumeExternalSessionId && initRes?.agentCapabilities?.loadSession) {
        try {
          await rpc.sendRequest(
            'session/load',
            {
              sessionId: input.resumeExternalSessionId,
              cwd: input.workspacePath,
              mcpServers: [],
            },
            30_000,
          );
          return new AcpSessionHandle(rpc, input.resumeExternalSessionId, true);
        } catch (resumeErr) {
          console.warn(
            `[rein:acp:${this.id}] session/load failed for ${input.resumeExternalSessionId}, starting fresh session:`,
            resumeErr instanceof Error ? resumeErr.message : resumeErr,
          );
        }
      }

      const sessionRes = (await rpc.sendRequest(
        'session/new',
        {
          cwd: input.workspacePath,
          mcpServers: [],
        },
        30_000,
      )) as { sessionId?: string };

      if (!sessionRes?.sessionId) {
        throw new Error('ACP session/new did not return sessionId');
      }

      return new AcpSessionHandle(rpc, sessionRes.sessionId, false);
    } catch (err) {
      rpc.close();
      throw err;
    }
  }
}
