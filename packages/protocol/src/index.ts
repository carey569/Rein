import { z } from 'zod';

// ---------------------------------------------------------------------------
// Core Enums
// ---------------------------------------------------------------------------

export const AgentProtocolSchema = z.enum(['acp', 'codex-app-server', 'mock']);
export type AgentProtocol = z.infer<typeof AgentProtocolSchema>;

export const SessionStatusSchema = z.enum([
  'idle',
  'running',
  'waiting_approval',
  'error',
  'closed',
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const ApprovalKindSchema = z.enum([
  'command',
  'file_edit',
  'tool',
  'other',
]);
export type ApprovalKind = z.infer<typeof ApprovalKindSchema>;

export const ApprovalOptionKindSchema = z.enum([
  'allow_once',
  'allow_always',
  'reject_once',
  'reject_always',
]);
export type ApprovalOptionKind = z.infer<typeof ApprovalOptionKindSchema>;

export const ApprovalStatusSchema = z.enum([
  'pending',
  'approved',
  'rejected',
  'expired',
  'cancelled',
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const SessionEventTypeSchema = z.enum([
  'session.status',
  'turn.started',
  'turn.completed',
  'turn.failed',
  'turn.cancelled',
  'message.user',
  'message.delta',
  'message.completed',
  'thought.delta',
  'tool.started',
  'tool.update',
  'tool.completed',
  'approval.requested',
  'approval.resolved',
  'error',
]);
export type SessionEventType = z.infer<typeof SessionEventTypeSchema>;

// ---------------------------------------------------------------------------
// Domain Entities
// ---------------------------------------------------------------------------

export const AgentInfoSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  protocol: AgentProtocolSchema,
  available: z.boolean(),
  command: z.string(),
  version: z.string().optional(),
  reason: z.string().optional(),
  supportsApproval: z.boolean(),
});
export type AgentInfo = z.infer<typeof AgentInfoSchema>;

export const WorkspaceSchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  gitBranch: z.string().optional(),
});
export type Workspace = z.infer<typeof WorkspaceSchema>;

export const ApprovalOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: ApprovalOptionKindSchema,
});
export type ApprovalOption = z.infer<typeof ApprovalOptionSchema>;

export const ApprovalRequestSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  agentId: z.string(),
  agentName: z.string(),
  workspaceName: z.string(),
  kind: ApprovalKindSchema,
  title: z.string(),
  summary: z.string(),
  command: z.string().optional(),
  filePath: z.string().optional(),
  diff: z.string().optional(),
  options: z.array(ApprovalOptionSchema),
  status: ApprovalStatusSchema,
  selectedOptionId: z.string().optional(),
  createdAt: z.string(),
  resolvedAt: z.string().optional(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export const SessionSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  agentId: z.string(),
  agentName: z.string(),
  workspaceId: z.string(),
  workspaceName: z.string(),
  workspacePath: z.string(),
  externalSessionId: z.string().optional(),
  status: SessionStatusSchema,
  lastMessagePreview: z.string().optional(),
  lastSeq: z.number().int().nonnegative(),
  pendingApprovalCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

export const SessionEventPayloadSchema = z.object({
  status: SessionStatusSchema.optional(),
  turnId: z.string().optional(),
  messageId: z.string().optional(),
  text: z.string().optional(),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  toolKind: z.string().optional(),
  toolStatus: z.string().optional(),
  command: z.string().optional(),
  output: z.string().optional(),
  filePath: z.string().optional(),
  diff: z.string().optional(),
  approval: ApprovalRequestSchema.optional(),
  approvalId: z.string().optional(),
  optionId: z.string().optional(),
  decisionStatus: ApprovalStatusSchema.optional(),
  error: z.string().optional(),
});
export type SessionEventPayload = z.infer<typeof SessionEventPayloadSchema>;

export const SessionEventSchema = z.object({
  seq: z.number().int().positive(),
  id: z.string(),
  sessionId: z.string(),
  timestamp: z.string(),
  type: SessionEventTypeSchema,
  payload: SessionEventPayloadSchema,
});
export type SessionEvent = z.infer<typeof SessionEventSchema>;

// ---------------------------------------------------------------------------
// REST API Request / Response Schemas
// ---------------------------------------------------------------------------

export const HealthResponseSchema = z.object({
  ok: z.literal(true),
  hostId: z.string(),
  hostName: z.string(),
  version: z.string(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const PairExchangeRequestSchema = z.object({
  code: z.string().min(4).max(32),
  deviceName: z.string().min(1).max(120),
  platform: z.enum(['ios', 'macos', 'cli', 'web']).default('ios'),
});
export type PairExchangeRequest = z.infer<typeof PairExchangeRequestSchema>;

export const PairExchangeResponseSchema = z.object({
  deviceId: z.string(),
  token: z.string(),
  hostId: z.string(),
  hostName: z.string(),
  remoteUrl: z.string().optional(),
});
export type PairExchangeResponse = z.infer<typeof PairExchangeResponseSchema>;

export const HostOverviewResponseSchema = z.object({
  hostId: z.string(),
  hostName: z.string(),
  version: z.string(),
  lanUrl: z.string().optional(),
  remoteUrl: z.string().optional(),
  agents: z.array(AgentInfoSchema),
  workspaces: z.array(WorkspaceSchema),
});
export type HostOverviewResponse = z.infer<typeof HostOverviewResponseSchema>;

export const CreateWorkspaceRequestSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  path: z.string().min(1),
});
export type CreateWorkspaceRequest = z.infer<typeof CreateWorkspaceRequestSchema>;

export const CreateSessionRequestSchema = z.object({
  agentId: z.string().min(1),
  workspaceId: z.string().min(1),
  title: z.string().max(140).optional(),
  prompt: z.string().optional(),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

export const SendTurnRequestSchema = z.object({
  prompt: z.string().min(1),
});
export type SendTurnRequest = z.infer<typeof SendTurnRequestSchema>;

export const ApprovalDecisionRequestSchema = z.object({
  optionId: z.string().min(1),
});
export type ApprovalDecisionRequest = z.infer<typeof ApprovalDecisionRequestSchema>;

// ---------------------------------------------------------------------------
// WebSocket Wire Frames
// ---------------------------------------------------------------------------

export const WsClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('auth'),
    token: z.string().min(1),
  }),
  z.object({
    type: z.literal('subscribe'),
    sessionId: z.string().optional(),
    afterSeq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('unsubscribe'),
    sessionId: z.string(),
  }),
  z.object({
    type: z.literal('ping'),
  }),
]);
export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;

export const WsServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('auth.ok'),
    hostId: z.string(),
    hostName: z.string(),
    deviceId: z.string(),
  }),
  z.object({
    type: z.literal('auth.error'),
    message: z.string(),
  }),
  z.object({
    type: z.literal('snapshot'),
    sessions: z.array(SessionSummarySchema),
    approvals: z.array(ApprovalRequestSchema),
  }),
  z.object({
    type: z.literal('event'),
    event: SessionEventSchema,
  }),
  z.object({
    type: z.literal('session.updated'),
    session: SessionSummarySchema,
  }),
  z.object({
    type: z.literal('approval.requested'),
    approval: ApprovalRequestSchema,
  }),
  z.object({
    type: z.literal('approval.resolved'),
    approval: ApprovalRequestSchema,
  }),
  z.object({
    type: z.literal('pong'),
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal('error'),
    message: z.string(),
  }),
]);
export type WsServerMessage = z.infer<typeof WsServerMessageSchema>;
