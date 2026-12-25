import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';

export function getLanIpv4Address(): string | undefined {
  const interfaces = os.networkInterfaces();
  // Prefer en0 / en1 (Wi-Fi / Ethernet on macOS)
  const preferredOrder = ['en0', 'en1', ...Object.keys(interfaces)];
  const seen = new Set<string>();

  for (const name of preferredOrder) {
    if (seen.has(name)) continue;
    seen.add(name);
    const list = interfaces[name];
    if (!list) continue;
    for (const addr of list) {
      if (addr.family === 'IPv4' && !addr.internal && !addr.address.startsWith('169.254.')) {
        return addr.address;
      }
    }
  }
  return undefined;
}

export class BonjourAdvertiser {
  private proc: ChildProcess | null = null;

  start(opts: { hostName: string; hostId: string; port: number; version: string }): void {
    if (process.platform !== 'darwin') return;
    if (this.proc) return;

    try {
      const proc = spawn(
        '/usr/bin/dns-sd',
        [
          '-R',
          opts.hostName,
          '_rein._tcp',
          'local',
          String(opts.port),
          `hostId=${opts.hostId}`,
          `ver=${opts.version}`,
        ],
        { stdio: 'ignore' },
      );
      proc.on('error', () => {
        this.proc = null;
      });
      proc.on('exit', () => {
        this.proc = null;
      });
      this.proc = proc;
    } catch {
      this.proc = null;
    }
  }

  stop(): void {
    if (this.proc) {
      this.proc.kill('SIGTERM');
      this.proc = null;
    }
  }
}
