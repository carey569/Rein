import fs from 'node:fs/promises';
import path from 'node:path';
import type { SessionEvent, SessionSummary } from '@rein/protocol';

export class SessionStore {
  private readonly sessionsDir: string;
  private readonly indexPath: string;
  private sessions = new Map<string, SessionSummary>();

  constructor(homeDir: string) {
    this.sessionsDir = path.join(homeDir, 'sessions');
    this.indexPath = path.join(this.sessionsDir, 'index.json');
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

  async saveSession(session: SessionSummary): Promise<void> {
    this.sessions.set(session.id, session);
    await this.persistIndex();
  }

  async deleteSession(id: string): Promise<boolean> {
    const existed = this.sessions.delete(id);
    if (!existed) return false;
    await this.persistIndex();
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

  private eventFilePath(sessionId: string): string {
    return path.join(this.sessionsDir, `${sessionId}.jsonl`);
  }

  private async persistIndex(): Promise<void> {
    const tmp = `${this.indexPath}.tmp`;
    const list = this.listSessions();
    await fs.writeFile(tmp, JSON.stringify(list, null, 2), 'utf8');
    await fs.rename(tmp, this.indexPath);
  }
}
