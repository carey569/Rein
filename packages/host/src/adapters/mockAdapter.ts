import { randomUUID } from 'node:crypto';
import type { AgentInfo } from '@rein/protocol';
import type {
  AdapterSessionHandle,
  AgentAdapter,
  CreateAdapterSessionInput,
  NormalizedAgentEvent,
} from './types.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class MockSessionHandle implements AdapterSessionHandle {
  readonly externalSessionId = `mock_${randomUUID()}`;
  private listeners = new Set<(event: NormalizedAgentEvent) => void>();
  private pendingApprovals = new Map<string, (optionId: string) => void>();
  private cancelled = false;
  private closed = false;

  constructor(private readonly workspacePath: string) {}

  onEvent(listener: (event: NormalizedAgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async sendPrompt(text: string): Promise<void> {
    if (this.closed) throw new Error('Mock session is closed');
    this.cancelled = false;
    const turnId = randomUUID();
    const messageId = randomUUID();

    this.emit({ type: 'turn.started', turnId });
    this.emit({
      type: 'thought.delta',
      text: `分析任务「${text}」并检查工作区 ${this.workspacePath}...\n`,
    });
    await sleep(250);
    if (this.cancelled) return this.finishCancelled(turnId);

    const toolCallId = randomUUID();
    const needsApproval = !text.toLowerCase().includes('no-approval');

    if (needsApproval) {
      const approvalId = randomUUID();
      const command = `git status && pnpm test`;
      this.emit({
        type: 'approval.requested',
        approval: {
          approvalId,
          kind: 'command',
          title: '运行终端命令验证项目状态',
          summary: `Mock Agent 请求在 ${this.workspacePath} 执行测试命令`,
          command,
          options: [
            { id: 'allow_once', label: '批准本次', kind: 'allow_once' },
            { id: 'allow_always', label: '本次会话总是允许', kind: 'allow_always' },
            { id: 'reject_once', label: '拒绝', kind: 'reject_once' },
          ],
        },
      });

      const decision = await new Promise<string>((resolve) => {
        this.pendingApprovals.set(approvalId, resolve);
      });

      if (this.cancelled || this.closed) {
        this.emit({ type: 'approval.resolved', approvalId, status: 'cancelled' });
        return this.finishCancelled(turnId);
      }

      const approved = decision.startsWith('allow');
      this.emit({
        type: 'approval.resolved',
        approvalId,
        optionId: decision,
        status: approved ? 'approved' : 'rejected',
      });

      if (!approved) {
        this.emit({
          type: 'message.delta',
          messageId,
          text: '已收到你在手机端的拒绝指令，我跳过了命令执行。请告诉我下一步希望如何处理。',
        });
        this.emit({ type: 'message.completed', messageId });
        this.emit({ type: 'turn.completed', turnId });
        return;
      }

      this.emit({
        type: 'tool.started',
        toolCallId,
        toolName: 'run_command',
        toolKind: 'execute',
        command,
      });
      await sleep(300);
      this.emit({
        type: 'tool.completed',
        toolCallId,
        toolName: 'run_command',
        toolStatus: 'completed',
        output: 'On branch main\nAll 12 tests passed in 0.4s.',
      });
    }

    const chunks = [
      '任务已完成！',
      '\n\n这是来自 **Mock Agent** 的结构化流式回复：',
      `\n- 收到指令：\`${text}\``,
      `\n- 工作目录：\`${this.workspacePath}\``,
      '\n- 双向审批与实时流通信链路工作正常。',
    ];
    for (const chunk of chunks) {
      if (this.cancelled) return this.finishCancelled(turnId);
      this.emit({ type: 'message.delta', messageId, text: chunk });
      await sleep(120);
    }

    this.emit({ type: 'message.completed', messageId });
    this.emit({ type: 'turn.completed', turnId });
  }

  async respondApproval(approvalId: string, optionId: string): Promise<void> {
    const resolver = this.pendingApprovals.get(approvalId);
    if (!resolver) {
      throw new Error(`Approval ${approvalId} is no longer pending`);
    }
    this.pendingApprovals.delete(approvalId);
    resolver(optionId);
  }

  async cancel(): Promise<void> {
    this.cancelled = true;
    for (const [id, resolver] of this.pendingApprovals) {
      this.pendingApprovals.delete(id);
      resolver('cancelled');
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.cancel();
  }

  private finishCancelled(turnId: string): void {
    this.emit({ type: 'turn.cancelled', turnId });
  }

  private emit(event: NormalizedAgentEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

export class MockAdapter implements AgentAdapter {
  readonly id = 'mock';
  readonly displayName = 'Mock Agent (Demo)';
  readonly protocol = 'mock' as const;

  async detect(): Promise<AgentInfo> {
    return {
      id: this.id,
      displayName: this.displayName,
      protocol: this.protocol,
      available: true,
      command: 'builtin:mock',
      version: '0.1.0',
      supportsApproval: true,
    };
  }

  async createSession(input: CreateAdapterSessionInput): Promise<AdapterSessionHandle> {
    return new MockSessionHandle(input.workspacePath);
  }
}
