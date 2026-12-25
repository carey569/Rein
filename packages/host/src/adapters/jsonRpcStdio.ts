import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';

export interface JsonRpcRequestMessage {
  jsonrpc?: '2.0';
  id: string | number;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponseMessage {
  jsonrpc?: '2.0';
  id: string | number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface JsonRpcNotificationMessage {
  jsonrpc?: '2.0';
  method: string;
  params?: unknown;
}

type PendingCall = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
};

export type NotificationHandler = (method: string, params: unknown) => void;
export type ServerRequestHandler = (
  method: string,
  params: unknown,
  id: string | number,
) => Promise<unknown>;

export class JsonRpcStdioClient {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<string | number, PendingCall>();
  private notificationHandlers = new Set<NotificationHandler>();
  private requestHandler: ServerRequestHandler | null = null;
  private stderrLines: string[] = [];
  private closed = false;
  private exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();

  constructor(
    command: string,
    args: string[],
    opts: { cwd: string; env?: Record<string, string> },
  ) {
    this.proc = spawn(command, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const rl = readline.createInterface({
      input: this.proc.stdout,
      crlfDelay: Infinity,
    });

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      this.handleIncoming(msg);
    });

    this.proc.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      this.stderrLines.push(text);
      if (this.stderrLines.length > 50) {
        this.stderrLines.shift();
      }
    });

    this.proc.on('error', (err) => {
      this.rejectAllPending(err);
    });

    this.proc.on('exit', (code, signal) => {
      this.closed = true;
      const tail = this.stderrLines.join('').trim().slice(-400);
      this.rejectAllPending(
        new Error(
          `Agent process exited (code=${code}, signal=${signal})${tail ? `: ${tail}` : ''}`,
        ),
      );
      for (const listener of this.exitListeners) {
        listener(code, signal);
      }
    });
  }

  onNotification(handler: NotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  onRequest(handler: ServerRequestHandler): void {
    this.requestHandler = handler;
  }

  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  sendRequest<T = unknown>(method: string, params?: unknown, timeoutMs = 0): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`JSON-RPC transport is closed (method=${method})`));
    }
    const id = this.nextId++;
    const payload: JsonRpcRequestMessage = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<T>((resolve, reject) => {
      const entry: PendingCall = {
        resolve: resolve as (v: unknown) => void,
        reject,
      };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`JSON-RPC request timed out after ${timeoutMs}ms: ${method}`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      this.writeJson(payload);
    });
  }

  sendNotification(method: string, params?: unknown): void {
    if (this.closed) return;
    const payload: JsonRpcNotificationMessage = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    this.writeJson(payload);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAllPending(new Error('JSON-RPC client closed'));
    try {
      this.proc.stdin.end();
    } catch {
      // ignore
    }
    this.proc.kill('SIGTERM');
  }

  getRecentStderr(): string {
    return this.stderrLines.join('').trim();
  }

  private writeJson(obj: unknown): void {
    if (this.closed || !this.proc.stdin.writable) return;
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  private handleIncoming(msg: Record<string, unknown>): void {
    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';

    // Response to our request
    if (hasId && !hasMethod) {
      const id = msg.id as string | number;
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error) {
        const errObj = msg.error as { code?: number; message?: string };
        pending.reject(new Error(errObj.message ?? `JSON-RPC error ${errObj.code ?? ''}`));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Incoming Server -> Client request (e.g., approval request!)
    if (hasId && hasMethod) {
      const id = msg.id as string | number;
      const method = msg.method as string;
      const params = msg.params;
      if (!this.requestHandler) {
        this.writeJson({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not handled by client: ${method}` },
        });
        return;
      }
      void this.requestHandler(method, params, id)
        .then((result) => {
          this.writeJson({ jsonrpc: '2.0', id, result });
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          this.writeJson({
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message },
          });
        });
      return;
    }

    // Notification
    if (hasMethod) {
      const method = msg.method as string;
      for (const handler of this.notificationHandlers) {
        try {
          handler(method, msg.params);
        } catch (err) {
          console.error('[rein:rpc] notification handler error:', err);
        }
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }
}
