import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { URL } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  ApprovalDecisionRequestSchema,
  CreateSessionRequestSchema,
  CreateWorkspaceRequestSchema,
  PairExchangeRequestSchema,
  SendTurnRequestSchema,
  WsClientMessageSchema,
  type WsServerMessage,
} from '@rein/protocol';
import type { AdapterRegistry } from '../adapters/registry.js';
import type { ConfigStore } from '../config/configStore.js';
import type { PairingManager } from '../config/pairing.js';
import { getLanIpv4Address } from '../network/bonjour.js';
import type { SessionOrchestrator } from '../orchestrator/sessionOrchestrator.js';

export const HOST_VERSION = '0.1.0';
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_WS_AUTH_TIMEOUT_MS = 10_000;
const DEFAULT_WS_HEARTBEAT_INTERVAL_MS = 30_000;
const LOCAL_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface WsClientState {
  ws: WebSocket;
  authenticated: boolean;
  isAlive: boolean;
  authTimer?: NodeJS.Timeout;
  deviceId?: string;
  subscribedSessions: Set<string>;
}

export interface GatewayOptions {
  port: number;
  host?: string;
  configStore: ConfigStore;
  pairing: PairingManager;
  adapters: AdapterRegistry;
  orchestrator: SessionOrchestrator;
  maxBodyBytes?: number;
  wsAuthTimeoutMs?: number;
  wsHeartbeatIntervalMs?: number;
}

export class ReinGateway {
  private server: http.Server;
  private wss: WebSocketServer;
  private clients = new Set<WsClientState>();
  private port: number;
  private host: string;
  private maxBodyBytes: number;
  private wsAuthTimeoutMs: number;
  private wsHeartbeatIntervalMs: number;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private unsubOrchestrator: (() => void) | null = null;

  constructor(private readonly opts: GatewayOptions) {
    this.port = opts.port;
    this.host = opts.host ?? '0.0.0.0';
    this.maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.wsAuthTimeoutMs = opts.wsAuthTimeoutMs ?? DEFAULT_WS_AUTH_TIMEOUT_MS;
    this.wsHeartbeatIntervalMs = opts.wsHeartbeatIntervalMs ?? DEFAULT_WS_HEARTBEAT_INTERVAL_MS;

    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    this.wss = new WebSocketServer({ noServer: true });
    this.server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      if (url.pathname !== '/ws') {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.handleWsConnection(ws, req, url);
      });
    });

    this.unsubOrchestrator = this.opts.orchestrator.addListener({
      onEvent: (event) => {
        for (const client of this.clients) {
          if (!client.authenticated) continue;
          if (client.subscribedSessions.has(event.sessionId) || client.subscribedSessions.has('*')) {
            this.sendWs(client.ws, { type: 'event', event });
          }
        }
      },
      onSessionUpdated: (session) => {
        this.broadcast({ type: 'session.updated', session });
      },
      onApprovalRequested: (approval) => {
        this.broadcast({ type: 'approval.requested', approval });
      },
      onApprovalResolved: (approval) => {
        this.broadcast({ type: 'approval.resolved', approval });
      },
    });
  }

  async start(): Promise<{ port: number; lanUrl?: string }> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    const addr = this.server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : this.port;
    this.port = actualPort;
    this.startHeartbeat();
    const lanIp = getLanIpv4Address();
    return {
      port: actualPort,
      lanUrl: lanIp ? `http://${lanIp}:${actualPort}` : undefined,
    };
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.unsubOrchestrator?.();
    this.unsubOrchestrator = null;
    for (const client of this.clients) {
      if (client.authTimer) clearTimeout(client.authTimer);
      client.ws.close();
    }
    this.clients.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  getPort(): number {
    return this.port;
  }

  // -------------------------------------------------------------------------
  // HTTP Handling
  // -------------------------------------------------------------------------

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.setCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const pathname = url.pathname;

    try {
      // Public endpoints
      if (method === 'GET' && pathname === '/health') {
        const cfg = this.opts.configStore.get();
        return this.sendJson(res, 200, {
          ok: true,
          hostId: cfg.hostId,
          hostName: cfg.hostName,
          version: HOST_VERSION,
        });
      }

      if (method === 'POST' && pathname === '/api/v1/pair/exchange') {
        const body = PairExchangeRequestSchema.parse(await this.readJsonBody(req));
        const exchanged = await this.opts.pairing.exchangeCode(
          body.code,
          body.deviceName,
          body.platform,
        );
        return this.sendJson(res, 200, exchanged);
      }

      // Authenticated API routes
      if (pathname.startsWith('/api/v1/')) {
        const device = this.authenticateRequest(req);
        if (!device) {
          return this.sendJson(res, 401, { error: 'Unauthorized: missing or invalid bearer token' });
        }

        if (method === 'GET' && pathname === '/api/v1/host') {
          const cfg = this.opts.configStore.get();
          const [agents, workspaces] = await Promise.all([
            this.opts.adapters.detectAll(),
            this.opts.configStore.getWorkspacesWithGit(),
          ]);
          const lanIp = getLanIpv4Address();
          return this.sendJson(res, 200, {
            hostId: cfg.hostId,
            hostName: cfg.hostName,
            version: HOST_VERSION,
            lanUrl: lanIp ? `http://${lanIp}:${this.port}` : undefined,
            remoteUrl: cfg.remoteUrl,
            agents,
            workspaces,
          });
        }

        if (method === 'GET' && pathname === '/api/v1/agents') {
          const agents = await this.opts.adapters.detectAll();
          return this.sendJson(res, 200, { agents });
        }

        if (method === 'GET' && pathname === '/api/v1/workspaces') {
          const workspaces = await this.opts.configStore.getWorkspacesWithGit();
          return this.sendJson(res, 200, { workspaces });
        }

        if (method === 'POST' && pathname === '/api/v1/workspaces') {
          const body = CreateWorkspaceRequestSchema.parse(await this.readJsonBody(req));
          const workspace = await this.opts.configStore.addWorkspace(body.path, body.name);
          return this.sendJson(res, 201, { workspace });
        }

        const wsDeleteMatch = pathname.match(/^\/api\/v1\/workspaces\/([^/]+)$/);
        if (method === 'DELETE' && wsDeleteMatch) {
          const removed = await this.opts.configStore.removeWorkspace(wsDeleteMatch[1]!);
          if (!removed) return this.sendJson(res, 404, { error: 'Workspace not found' });
          return this.sendJson(res, 200, { ok: true });
        }

        if (method === 'GET' && pathname === '/api/v1/sessions') {
          return this.sendJson(res, 200, { sessions: this.opts.orchestrator.listSessions() });
        }

        if (method === 'POST' && pathname === '/api/v1/sessions') {
          const body = CreateSessionRequestSchema.parse(await this.readJsonBody(req));
          const session = await this.opts.orchestrator.createSession(body);
          return this.sendJson(res, 201, { session });
        }

        const sessionMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)$/);
        if (sessionMatch) {
          const sessionId = sessionMatch[1]!;
          if (method === 'GET') {
            const session = this.opts.orchestrator.getSession(sessionId);
            if (!session) return this.sendJson(res, 404, { error: 'Session not found' });
            return this.sendJson(res, 200, { session });
          }
          if (method === 'DELETE') {
            const deleted = await this.opts.orchestrator.deleteSession(sessionId);
            if (!deleted) return this.sendJson(res, 404, { error: 'Session not found' });
            return this.sendJson(res, 200, { ok: true });
          }
        }

        const eventsMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/events$/);
        if (method === 'GET' && eventsMatch) {
          const sessionId = eventsMatch[1]!;
          const afterSeq = Number(url.searchParams.get('afterSeq') ?? '0') || 0;
          const events = await this.opts.orchestrator.getSessionEvents(sessionId, afterSeq);
          return this.sendJson(res, 200, { events });
        }

        const turnsMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/turns$/);
        if (method === 'POST' && turnsMatch) {
          const sessionId = turnsMatch[1]!;
          const body = SendTurnRequestSchema.parse(await this.readJsonBody(req));
          await this.opts.orchestrator.sendTurn(sessionId, body.prompt);
          return this.sendJson(res, 202, { ok: true });
        }

        const cancelMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/cancel$/);
        if (method === 'POST' && cancelMatch) {
          const sessionId = cancelMatch[1]!;
          await this.opts.orchestrator.cancelTurn(sessionId);
          return this.sendJson(res, 200, { ok: true });
        }

        if (method === 'GET' && pathname === '/api/v1/approvals') {
          const status = url.searchParams.get('status') as
            | 'pending'
            | 'approved'
            | 'rejected'
            | 'expired'
            | 'cancelled'
            | null;
          const approvals = this.opts.orchestrator.listApprovals(status ?? undefined);
          return this.sendJson(res, 200, { approvals });
        }

        const approvalDecisionMatch = pathname.match(/^\/api\/v1\/approvals\/([^/]+)\/decision$/);
        if (method === 'POST' && approvalDecisionMatch) {
          const approvalId = approvalDecisionMatch[1]!;
          const body = ApprovalDecisionRequestSchema.parse(await this.readJsonBody(req));
          const approval = await this.opts.orchestrator.respondApproval(approvalId, body.optionId);
          return this.sendJson(res, 200, { approval });
        }
      }

      return this.sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      if (err instanceof HttpError) {
        return this.sendJson(res, err.status, { error: err.message });
      }
      const message = err instanceof Error ? err.message : String(err);
      const status =
        message.includes('Invalid') || message.includes('Unknown') || err?.constructor?.name === 'ZodError'
          ? 400
          : 500;
      return this.sendJson(res, status, { error: message });
    }
  }

  // -------------------------------------------------------------------------
  // WebSocket Handling
  // -------------------------------------------------------------------------

  private handleWsConnection(ws: WebSocket, req: IncomingMessage, url: URL): void {
    const state: WsClientState = {
      ws,
      authenticated: false,
      isAlive: true,
      subscribedSessions: new Set(),
    };
    this.clients.add(state);

    const cleanup = () => {
      if (state.authTimer) {
        clearTimeout(state.authTimer);
        state.authTimer = undefined;
      }
      this.clients.delete(state);
    };

    // Allow immediate authentication via query param or Authorization header
    const headerToken = this.extractBearerToken(req);
    const queryToken = url.searchParams.get('token') ?? undefined;
    const initialToken = headerToken ?? queryToken;
    if (initialToken) {
      this.authenticateWs(state, initialToken);
    }

    if (!state.authenticated && this.wsAuthTimeoutMs > 0) {
      state.authTimer = setTimeout(() => {
        if (!state.authenticated && ws.readyState === ws.OPEN) {
          this.sendWs(ws, { type: 'auth.error', message: 'Authentication timeout' });
          ws.close(4001, 'Authentication timeout');
        }
      }, this.wsAuthTimeoutMs);
    }

    ws.on('pong', () => {
      state.isAlive = true;
    });

    ws.on('message', (raw) => {
      state.isAlive = true;
      void this.handleWsMessage(state, raw.toString('utf8'));
    });

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  private async handleWsMessage(state: WsClientState, raw: string): Promise<void> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      this.sendWs(state.ws, { type: 'error', message: 'Invalid JSON frame' });
      return;
    }

    const parsed = WsClientMessageSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.sendWs(state.ws, { type: 'error', message: 'Invalid WebSocket message schema' });
      return;
    }

    const msg = parsed.data;

    if (msg.type === 'ping') {
      this.sendWs(state.ws, { type: 'pong', timestamp: new Date().toISOString() });
      return;
    }

    if (msg.type === 'auth') {
      this.authenticateWs(state, msg.token);
      return;
    }

    if (!state.authenticated) {
      this.sendWs(state.ws, { type: 'auth.error', message: 'Authenticate first' });
      return;
    }

    if (msg.type === 'subscribe') {
      if (msg.sessionId) {
        state.subscribedSessions.add(msg.sessionId);
        const missed = await this.opts.orchestrator.getSessionEvents(
          msg.sessionId,
          msg.afterSeq ?? 0,
        );
        for (const event of missed) {
          this.sendWs(state.ws, { type: 'event', event });
        }
      } else {
        state.subscribedSessions.add('*');
      }
      return;
    }

    if (msg.type === 'unsubscribe') {
      state.subscribedSessions.delete(msg.sessionId);
    }
  }

  private authenticateWs(state: WsClientState, token: string): void {
    const device = this.opts.configStore.verifyToken(token);
    if (!device) {
      this.sendWs(state.ws, { type: 'auth.error', message: 'Invalid device token' });
      return;
    }
    const wasAuthenticated = state.authenticated;
    state.authenticated = true;
    state.isAlive = true;
    state.deviceId = device.deviceId;
    if (state.authTimer) {
      clearTimeout(state.authTimer);
      state.authTimer = undefined;
    }
    const cfg = this.opts.configStore.get();
    this.sendWs(state.ws, {
      type: 'auth.ok',
      hostId: cfg.hostId,
      hostName: cfg.hostName,
      deviceId: device.deviceId,
    });
    if (!wasAuthenticated) {
      this.sendWs(state.ws, {
        type: 'snapshot',
        sessions: this.opts.orchestrator.listSessions(),
        approvals: this.opts.orchestrator.listApprovals('pending'),
      });
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer || this.wsHeartbeatIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      for (const client of this.clients) {
        if (!client.isAlive) {
          if (client.authTimer) clearTimeout(client.authTimer);
          this.clients.delete(client);
          client.ws.terminate();
          continue;
        }
        client.isAlive = false;
        if (client.ws.readyState === client.ws.OPEN) {
          client.ws.ping();
        }
      }
    }, this.wsHeartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private broadcast(msg: WsServerMessage): void {
    for (const client of this.clients) {
      if (client.authenticated) {
        this.sendWs(client.ws, msg);
      }
    }
  }

  private sendWs(ws: WebSocket, msg: WsServerMessage): void {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private extractBearerToken(req: IncomingMessage): string | undefined {
    const auth = req.headers.authorization;
    if (!auth) return undefined;
    const match = auth.match(/^Bearer\s+(.+)$/i);
    return match?.[1]?.trim();
  }

  private authenticateRequest(req: IncomingMessage) {
    const token = this.extractBearerToken(req);
    if (!token) return null;
    return this.opts.configStore.verifyToken(token);
  }

  private async readJsonBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      totalBytes += buf.length;
      if (totalBytes > this.maxBodyBytes) {
        throw new HttpError(413, `Request body exceeds limit of ${this.maxBodyBytes} bytes`);
      }
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      throw new HttpError(400, 'Invalid JSON body');
    }
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  private setCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin;
    if (origin && LOCAL_ORIGIN_RE.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }
  }
}
