import type {
  AgentInfo,
  ApprovalKind,
  ApprovalOption,
  ApprovalStatus,
} from '@rein/protocol';

export interface CreateAdapterSessionInput {
  sessionId: string;
  workspacePath: string;
  workspaceName: string;
  resumeExternalSessionId?: string;
}

export interface IncomingApprovalPayload {
  approvalId: string;
  kind: ApprovalKind;
  title: string;
  summary: string;
  command?: string;
  filePath?: string;
  diff?: string;
  options: ApprovalOption[];
}

export type NormalizedAgentEvent =
  | { type: 'turn.started'; turnId: string }
  | { type: 'turn.completed'; turnId?: string }
  | { type: 'turn.failed'; turnId?: string; error: string }
  | { type: 'turn.cancelled'; turnId?: string }
  | { type: 'message.delta'; messageId?: string; text: string }
  | { type: 'message.completed'; messageId?: string; text?: string }
  | { type: 'thought.delta'; text: string }
  | {
      type: 'tool.started';
      toolCallId: string;
      toolName: string;
      toolKind?: string;
      command?: string;
      filePath?: string;
    }
  | {
      type: 'tool.update';
      toolCallId: string;
      toolName?: string;
      toolStatus?: string;
      output?: string;
      diff?: string;
    }
  | {
      type: 'tool.completed';
      toolCallId: string;
      toolName?: string;
      toolStatus?: string;
      output?: string;
      diff?: string;
    }
  | { type: 'approval.requested'; approval: IncomingApprovalPayload }
  | {
      type: 'approval.resolved';
      approvalId: string;
      optionId?: string;
      status: ApprovalStatus;
    }
  | { type: 'error'; error: string };

export interface AdapterSessionHandle {
  readonly externalSessionId: string;
  readonly resumed?: boolean;
  sendPrompt(text: string): Promise<void>;
  cancel(): Promise<void>;
  respondApproval(approvalId: string, optionId: string): Promise<void>;
  close(): Promise<void>;
  onEvent(listener: (event: NormalizedAgentEvent) => void): () => void;
}

export interface AgentAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly protocol: AgentInfo['protocol'];
  detect(): Promise<AgentInfo>;
  createSession(input: CreateAdapterSessionInput): Promise<AdapterSessionHandle>;
}
