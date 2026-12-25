import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Workspace } from '@rein/protocol';

const execFileAsync = promisify(execFile);

export interface PairedDevice {
  deviceId: string;
  deviceName: string;
  platform: 'ios' | 'macos' | 'cli' | 'web';
  tokenHash: string;
  pairedAt: string;
  lastSeenAt?: string;
}

export interface AgentPresetConfig {
  id: string;
  displayName: string;
  protocol: 'acp' | 'codex-app-server' | 'mock';
  command: string;
  args: string[];
  env?: Record<string, string>;
  enabled?: boolean;
}

export interface NotificationConfig {
  bark?: {
    enabled: boolean;
    /** Full Bark push endpoint, e.g. https://api.day.app/<your-key> */
    endpoint: string;
    sound?: string;
    group?: string;
  };
  ntfy?: {
    enabled: boolean;
    /** Full topic URL, e.g. https://ntfy.sh/<secret-topic> */
    topicUrl: string;
    token?: string;
  };
  apns?: {
    enabled: boolean;
    teamId: string;
    keyId: string;
    bundleId: string;
    privateKeyPath: string;
    deviceTokens: string[];
    sandbox?: boolean;
  };
}

export interface ReinConfig {
  hostId: string;
  hostName: string;
  port: number;
  remoteUrl?: string;
  workspaces: Workspace[];
  devices: PairedDevice[];
  agents: AgentPresetConfig[];
  notifications: NotificationConfig;
}

export const DEFAULT_AGENT_PRESETS: AgentPresetConfig[] = [
  {
    id: 'antigravity',
    displayName: 'Antigravity',
    protocol: 'acp',
    command: 'agy',
    args: ['acp', '--stdio'],
    enabled: true,
  },
  {
    id: 'codex',
    displayName: 'Codex CLI',
    protocol: 'codex-app-server',
    command: 'codex',
    args: ['app-server'],
    enabled: true,
  },
  {
    id: 'deepseek-harness',
    displayName: 'DeepSeek Harness',
    protocol: 'acp',
    command: 'dsh',
    args: ['--profile', 'acp'],
    enabled: true,
  },
  {
    id: 'mock',
    displayName: 'Mock Agent (Demo)',
    protocol: 'mock',
    command: 'builtin:mock',
    args: [],
    enabled: true,
  },
];

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function generateToken(): string {
  return `rein_${randomBytes(32).toString('base64url')}`;
}

export async function detectGitBranch(dirPath: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', dirPath, 'rev-parse', '--abbrev-ref', 'HEAD'],
      { timeout: 2000 },
    );
    const branch = stdout.trim();
    return branch || undefined;
  } catch {
    return undefined;
  }
}

export class ConfigStore {
  public readonly homeDir: string;
  public readonly configPath: string;
  private config: ReinConfig | null = null;

  constructor(homeDir?: string) {
    this.homeDir = homeDir ?? process.env.REIN_HOME ?? path.join(os.homedir(), '.rein');
    this.configPath = path.join(this.homeDir, 'config.json');
  }

  async load(): Promise<ReinConfig> {
    await fs.mkdir(this.homeDir, { recursive: true });
    try {
      const raw = await fs.readFile(this.configPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<ReinConfig>;
      const merged: ReinConfig = {
        hostId: parsed.hostId ?? randomUUID(),
        hostName: parsed.hostName ?? os.hostname().replace(/\.local$/, ''),
        port: parsed.port ?? 7420,
        remoteUrl: parsed.remoteUrl,
        workspaces: parsed.workspaces ?? [],
        devices: parsed.devices ?? [],
        agents: parsed.agents && parsed.agents.length > 0 ? parsed.agents : DEFAULT_AGENT_PRESETS,
        notifications: parsed.notifications ?? {},
      };
      this.config = merged;
      await this.save();
      return merged;
    } catch {
      const cwd = process.cwd();
      const initial: ReinConfig = {
        hostId: randomUUID(),
        hostName: os.hostname().replace(/\.local$/, ''),
        port: 7420,
        workspaces: [
          {
            id: randomUUID(),
            name: path.basename(cwd),
            path: cwd,
          },
        ],
        devices: [],
        agents: DEFAULT_AGENT_PRESETS,
        notifications: {},
      };
      this.config = initial;
      await this.save();
      return initial;
    }
  }

  get(): ReinConfig {
    if (!this.config) {
      throw new Error('ConfigStore not loaded yet');
    }
    return this.config;
  }

  async save(): Promise<void> {
    if (!this.config) return;
    await fs.mkdir(this.homeDir, { recursive: true });
    const tmp = `${this.configPath}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.config, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, this.configPath);
  }

  async setRemoteUrl(remoteUrl: string | undefined): Promise<void> {
    const cfg = this.get();
    cfg.remoteUrl = remoteUrl;
    await this.save();
  }

  async addWorkspace(workspacePath: string, name?: string): Promise<Workspace> {
    const resolved = path.resolve(workspacePath);
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) {
      throw new Error(`Not a directory: ${resolved}`);
    }
    const cfg = this.get();
    const existing = cfg.workspaces.find((w) => w.path === resolved);
    if (existing) {
      existing.gitBranch = await detectGitBranch(resolved);
      if (name) existing.name = name;
      await this.save();
      return existing;
    }
    const ws: Workspace = {
      id: randomUUID(),
      name: name ?? path.basename(resolved),
      path: resolved,
      gitBranch: await detectGitBranch(resolved),
    };
    cfg.workspaces.push(ws);
    await this.save();
    return ws;
  }

  async removeWorkspace(id: string): Promise<boolean> {
    const cfg = this.get();
    const idx = cfg.workspaces.findIndex((w) => w.id === id);
    if (idx === -1) return false;
    cfg.workspaces.splice(idx, 1);
    await this.save();
    return true;
  }

  async getWorkspacesWithGit(): Promise<Workspace[]> {
    const cfg = this.get();
    const enriched = await Promise.all(
      cfg.workspaces.map(async (w) => ({
        ...w,
        gitBranch: await detectGitBranch(w.path),
      })),
    );
    return enriched;
  }

  async addPairedDevice(
    deviceName: string,
    platform: PairedDevice['platform'],
  ): Promise<{ device: PairedDevice; token: string }> {
    const token = generateToken();
    const device: PairedDevice = {
      deviceId: randomUUID(),
      deviceName,
      platform,
      tokenHash: hashToken(token),
      pairedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    };
    const cfg = this.get();
    cfg.devices.push(device);
    await this.save();
    return { device, token };
  }

  verifyToken(token: string): PairedDevice | null {
    const cfg = this.get();
    const hashed = hashToken(token);
    const device = cfg.devices.find((d) => d.tokenHash === hashed);
    if (!device) return null;
    device.lastSeenAt = new Date().toISOString();
    return device;
  }

  async revokeDevice(deviceId: string): Promise<boolean> {
    const cfg = this.get();
    const idx = cfg.devices.findIndex((d) => d.deviceId === deviceId);
    if (idx === -1) return false;
    cfg.devices.splice(idx, 1);
    await this.save();
    return true;
  }
}
