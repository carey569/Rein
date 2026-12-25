import { randomInt } from 'node:crypto';
import type { ConfigStore } from './configStore.js';

export interface ActivePairCode {
  code: string;
  expiresAt: number;
  used: boolean;
}

export class PairingManager {
  private activeCodes = new Map<string, ActivePairCode>();
  private failedAttempts = 0;
  private lockUntil = 0;

  constructor(private readonly configStore: ConfigStore) {}

  createPairingCode(ttlMs = 5 * 60 * 1000): ActivePairCode {
    this.pruneExpired();
    const code = String(randomInt(100000, 999999));
    const entry: ActivePairCode = {
      code,
      expiresAt: Date.now() + ttlMs,
      used: false,
    };
    this.activeCodes.set(code, entry);
    return entry;
  }

  buildPairingUri(opts: {
    code: string;
    lanUrl?: string;
    remoteUrl?: string;
  }): string {
    const cfg = this.configStore.get();
    const params = new URLSearchParams();
    params.set('hostId', cfg.hostId);
    params.set('name', cfg.hostName);
    params.set('code', opts.code);
    if (opts.lanUrl) params.set('lan', opts.lanUrl);
    if (opts.remoteUrl ?? cfg.remoteUrl) {
      params.set('remote', (opts.remoteUrl ?? cfg.remoteUrl)!);
    }
    return `rein://pair?${params.toString()}`;
  }

  async exchangeCode(
    code: string,
    deviceName: string,
    platform: 'ios' | 'macos' | 'cli' | 'web' = 'ios',
  ): Promise<{ deviceId: string; token: string; hostId: string; hostName: string; remoteUrl?: string }> {
    this.pruneExpired();
    const now = Date.now();
    if (now < this.lockUntil) {
      throw new Error('Too many failed pairing attempts. Try again shortly.');
    }

    const normalized = code.trim();
    const entry = this.activeCodes.get(normalized);
    if (!entry || entry.used || entry.expiresAt <= now) {
      this.failedAttempts += 1;
      if (this.failedAttempts >= 5) {
        this.lockUntil = now + 30_000;
        this.failedAttempts = 0;
      }
      throw new Error('Invalid or expired pairing code');
    }

    entry.used = true;
    this.activeCodes.delete(normalized);
    this.failedAttempts = 0;

    const { device, token } = await this.configStore.addPairedDevice(deviceName, platform);
    const cfg = this.configStore.get();
    return {
      deviceId: device.deviceId,
      token,
      hostId: cfg.hostId,
      hostName: cfg.hostName,
      remoteUrl: cfg.remoteUrl,
    };
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.activeCodes) {
      if (entry.expiresAt <= now || entry.used) {
        this.activeCodes.delete(key);
      }
    }
  }
}
