import type { AgentInfo } from '@rein/protocol';
import type { AgentPresetConfig } from '../config/configStore.js';
import { ACPAdapter } from './acpAdapter.js';
import { CodexAdapter } from './codexAdapter.js';
import { MockAdapter } from './mockAdapter.js';
import type { AgentAdapter } from './types.js';

export class AdapterRegistry {
  private adapters = new Map<string, AgentAdapter>();

  constructor(presets: AgentPresetConfig[]) {
    for (const preset of presets) {
      if (preset.enabled === false) continue;
      if (preset.protocol === 'mock') {
        this.adapters.set(preset.id, new MockAdapter());
      } else if (preset.protocol === 'acp') {
        this.adapters.set(preset.id, new ACPAdapter(preset));
      } else if (preset.protocol === 'codex-app-server') {
        this.adapters.set(preset.id, new CodexAdapter(preset));
      }
    }
  }

  get(agentId: string): AgentAdapter | undefined {
    return this.adapters.get(agentId);
  }

  async detectAll(): Promise<AgentInfo[]> {
    const list = Array.from(this.adapters.values());
    return Promise.all(list.map((a) => a.detect()));
  }
}
