#!/usr/bin/env node
import QRCode from 'qrcode';
import { AdapterRegistry } from './adapters/registry.js';
import { ConfigStore } from './config/configStore.js';
import { startReinHost } from './index.js';

function printHelp(): void {
  console.log(`
Rein Host — Control Mac AI Coding Agents from your iPhone

Usage:
  rein start [options]                 Start Rein Host & print pairing QR code
    --port <number>                    Port to listen on (default: 7420)
    --tunnel                           Start a Cloudflare Quick Tunnel (requires cloudflared)
    --remote-url <url>                 Set a persistent remote URL (e.g. Tailscale Funnel / Cloudflare Tunnel)
    --no-bonjour                       Disable macOS Bonjour (_rein._tcp) discovery
  rein agents                          Check installed agents (Antigravity, Codex, DeepSeek Harness)
  rein workspace add <path> [name]     Allow agents to work in a local directory
  rein workspace list                  List configured workspaces
  rein notify bark <endpoint>          Configure Bark push notifications (e.g. https://api.day.app/<key>)
  rein notify ntfy <topicUrl>          Configure ntfy push notifications (e.g. https://ntfy.sh/<topic>)
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? 'start';

  if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printHelp();
    return;
  }

  if (cmd === 'agents') {
    const configStore = new ConfigStore();
    const cfg = await configStore.load();
    const registry = new AdapterRegistry(cfg.agents);
    const list = await registry.detectAll();
    console.log('\nDetected Rein Agents:\n');
    for (const a of list) {
      const icon = a.available ? '✅' : '❌';
      console.log(`  ${icon} ${a.displayName} (${a.id}) [${a.protocol}]`);
      console.log(`     Command: ${a.command}`);
      if (a.reason) console.log(`     Note:    ${a.reason}`);
    }
    console.log('');
    return;
  }

  if (cmd === 'workspace') {
    const sub = args[1];
    const configStore = new ConfigStore();
    await configStore.load();

    if (sub === 'add') {
      const dir = args[2];
      const name = args[3];
      if (!dir) {
        console.error('Usage: rein workspace add <path> [name]');
        process.exit(1);
      }
      const ws = await configStore.addWorkspace(dir, name);
      console.log(`✅ Workspace added: ${ws.name} (${ws.path})`);
      return;
    }

    const list = await configStore.getWorkspacesWithGit();
    console.log('\nConfigured Workspaces:\n');
    for (const w of list) {
      console.log(`  • ${w.name}  (${w.path})${w.gitBranch ? `  [${w.gitBranch}]` : ''}`);
    }
    console.log('');
    return;
  }

  if (cmd === 'notify') {
    const provider = args[1];
    const target = args[2];
    const configStore = new ConfigStore();
    const cfg = await configStore.load();
    if (provider === 'bark' && target) {
      cfg.notifications.bark = { enabled: true, endpoint: target, group: 'Rein' };
      await configStore.save();
      console.log(`✅ Bark notification configured: ${target}`);
      return;
    }
    if (provider === 'ntfy' && target) {
      cfg.notifications.ntfy = { enabled: true, topicUrl: target };
      await configStore.save();
      console.log(`✅ ntfy notification configured: ${target}`);
      return;
    }
    console.error('Usage: rein notify bark <endpoint> | rein notify ntfy <topicUrl>');
    process.exit(1);
  }

  if (cmd === 'start') {
    let port: number | undefined;
    let enableQuickTunnel = false;
    let enableBonjour = true;
    let explicitRemoteUrl: string | undefined;

    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--port' && args[i + 1]) {
        port = Number(args[++i]);
      } else if (arg === '--tunnel') {
        enableQuickTunnel = true;
      } else if (arg === '--no-bonjour') {
        enableBonjour = false;
      } else if (arg === '--remote-url' && args[i + 1]) {
        explicitRemoteUrl = args[++i];
      }
    }

    if (explicitRemoteUrl) {
      const store = new ConfigStore();
      await store.load();
      await store.setRemoteUrl(explicitRemoteUrl);
    }

    const runtime = await startReinHost({
      port,
      enableBonjour,
      enableQuickTunnel,
    });

    const agents = await runtime.adapters.detectAll();
    const pair = runtime.pairing.createPairingCode(10 * 60 * 1000);
    const pairUri = runtime.pairing.buildPairingUri({
      code: pair.code,
      lanUrl: runtime.lanUrl,
      remoteUrl: runtime.remoteUrl,
    });

    console.log('\n======================================================');
    console.log(`  🐴 Rein Host running on ${runtime.configStore.get().hostName}`);
    console.log('======================================================');
    console.log(`  Local:   http://127.0.0.1:${runtime.port}`);
    if (runtime.lanUrl) console.log(`  LAN:     ${runtime.lanUrl}  (Bonjour _rein._tcp active)`);
    if (runtime.remoteUrl) console.log(`  Remote:  ${runtime.remoteUrl}`);
    console.log(`  Config:  ${runtime.configStore.configPath}`);
    console.log('\n  Agents:');
    for (const a of agents) {
      console.log(`    ${a.available ? '✅' : '⚪'} ${a.displayName} (${a.id})`);
    }
    console.log(`\n  Pairing Code (10 min): ${pair.code}`);
    console.log(`  Pairing URI:           ${pairUri}\n`);

    try {
      const qr = await QRCode.toString(pairUri, { type: 'terminal', small: true });
      console.log(qr);
    } catch {
      // ignore QR rendering failure
    }

    console.log('  Press Ctrl+C to stop Rein Host.\n');

    const shutdown = async () => {
      console.log('\nShutting down Rein Host...');
      await runtime.stop();
      process.exit(0);
    };
    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error('[rein] Fatal error:', err);
  process.exit(1);
});
