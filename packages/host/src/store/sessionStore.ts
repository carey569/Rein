import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { SessionEvent, SessionSummary } from '@rein/protocol';

export interface SaveSessionOptions {
  /** If true (default), debounce index.json persistence; set false to flush immediately. */
  debounced?: boolean;
}

export class SessionStore {
  private readonly sessionsDir: string;
  private readonly indexPath: string;
  private sessions = new Map<string, SessionSummary>();
  private indexDirty = false;
  private debounceTimer: NodeJS.Timeout | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private readonly debounceMs: number;

  constructor(homeDir: string, opts?: { indexDebounceMs?: number }) {
    this.sessionsDir = path.join(homeDir, 'sessions');
    this.indexPath = path.join(this.sessionsDir, 'index.json');
    this.debounceMs = opts?.indexDebounceMs ?? 250;
  }

  async init(): Promise<void> {
    await fs.mkdir(this.sessionsDir, { recursive: true });
    try {
      const raw = await fs.readFile(this.indexPath, 'utf8');
      const list = JSON.parse(raw) as SessionSummary[];
      for (const s of list) {
        // Any session left running when daemon crashed/restarted becomes idle on reload
        if (s.status === 'running' || s.status === 'waiting_approval') {
          s.status = 'idle';
          s.pendingApprovalCount = 0;
        }
        this.sessions.set(s.id, s);
      }
    } catch {
      this.sessions.clear();
    }
  }

  listSessions(): SessionSummary[] {
    return Array.from(this.sessions.values()).sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );
  }

  getSession(id: string): SessionSummary | undefined {
    return this.sessions.get(id);
  }

  async saveSession(session: SessionSummary, opts: SaveSessionOptions = {}): Promise<void> {
    this.sessions.set(session.id, session);
    if (opts.debounced) {
      this.schedulePersistIndex();
      return;
    }
    await this.flush();
  }

  async deleteSession(id: string): Promise<boolean> {
    const existed = this.sessions.delete(id);
    if (!existed) return false;
    await this.flush();
    try {
      await fs.unlink(this.eventFilePath(id));
    } catch {
      // ignore if file does not exist
    }
    return true;
  }

  async appendEvent(event: SessionEvent): Promise<void> {
    const line = `${JSON.stringify(event)}\n`;
    await fs.appendFile(this.eventFilePath(event.sessionId), line, 'utf8');
  }

  async getEvents(sessionId: string, afterSeq = 0): Promise<SessionEvent[]> {
    try {
      const content = await fs.readFile(this.eventFilePath(sessionId), 'utf8');
      const events: SessionEvent[] = [];
      for (const line of content.split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as SessionEvent;
          if (parsed.seq > afterSeq) {
            events.push(parsed);
          }
        } catch {
          // skip corrupt trailing line if any
        }
      }
      return events;
    } catch {
      return [];
    }
  }

  /** Immediately persists any pending index changes and awaits in-flight disk writes. */
  async flush(): Promise<void> {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.indexDirty = true;
    await this.enqueuePersist();
  }

  private schedulePersistIndex(): void {
    this.indexDirty = true;
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.enqueuePersist();
    }, this.debounceMs);
  }

  private enqueuePersist(): Promise<void> {
    const run = this.persistChain.then(async () => {
      if (!this.indexDirty) return;
      this.indexDirty = false;
      await this.writeIndexAtomically();
    });
    this.persistChain = run.catch((err) => {
      console.error('[rein:store] failed to persist sessions index:', err);
    });
    return run;
  }

  private eventFilePath(sessionId: string): string {
    return path.join(this.sessionsDir, `${sessionId}.jsonl`);
  }

  private async writeIndexAtomically(): Promise<void> {
    await fs.mkdir(this.sessionsDir, { recursive: true });
    const tmp = `${this.indexPath}.${process.pid}.${randomUUID()}.tmp`;
    const list = this.listSessions();
    try {
      await fs.writeFile(tmp, JSON.stringify(list, null, 2), 'utf8');
      await fs.rename(tmp, this.indexPath);
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
  }
}
