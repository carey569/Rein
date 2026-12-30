import { AdapterRegistry } from './adapters/registry.js';
import { ConfigStore } from './config/configStore.js';
import { PairingManager } from './config/pairing.js';
import { BonjourAdvertiser } from './network/bonjour.js';
import { startQuickCloudflareTunnel, type TunnelHandle } from './network/tunnel.js';
import { NotificationDispatcher } from './notify/notifier.js';
import { SessionOrchestrator } from './orchestrator/sessionOrchestrator.js';
import { HOST_VERSION, ReinGateway } from './server/gateway.js';
import { SessionStore } from './store/sessionStore.js';

export interface StartHostOptions {
  homeDir?: string;
  port?: number;
  host?: string;
  enableBonjour?: boolean;
  enableQuickTunnel?: boolean;
  maxBodyBytes?: number;
  wsAuthTimeoutMs?: number;
}

export interface ReinHostRuntime {
  port: number;
  lanUrl?: string;
  remoteUrl?: string;
  configStore: ConfigStore;
  pairing: PairingManager;
  adapters: AdapterRegistry;
  orchestrator: SessionOrchestrator;
  gateway: ReinGateway;
  stop: () => Promise<void>;
}

export async function startReinHost(opts: StartHostOptions = {}): Promise<ReinHostRuntime> {
  const configStore = new ConfigStore(opts.homeDir);
  const cfg = await configStore.load();

  const sessionStore = new SessionStore(configStore.homeDir);
  await sessionStore.init();

  const adapters = new AdapterRegistry(cfg.agents);
  const notifier = new NotificationDispatcher(cfg.notifications);
  const pairing = new PairingManager(configStore);
  const orchestrator = new SessionOrchestrator(configStore, sessionStore, adapters, notifier);

  const gateway = new ReinGateway({
    port: opts.port ?? cfg.port,
    host: opts.host ?? '0.0.0.0',
    configStore,
    pairing,
    adapters,
    orchestrator,
    maxBodyBytes: opts.maxBodyBytes,
    wsAuthTimeoutMs: opts.wsAuthTimeoutMs,
  });

  const { port, lanUrl } = await gateway.start();

  const bonjour = new BonjourAdvertiser();
  if (opts.enableBonjour !== false) {
    bonjour.start({
      hostName: cfg.hostName,
      hostId: cfg.hostId,
      port,
      version: HOST_VERSION,
    });
  }

  let tunnel: TunnelHandle | null = null;
  let remoteUrl = cfg.remoteUrl;
  if (opts.enableQuickTunnel) {
    tunnel = await startQuickCloudflareTunnel(port);
    remoteUrl = tunnel.url;
    await configStore.setRemoteUrl(remoteUrl);
  }

  return {
    port,
    lanUrl,
    remoteUrl,
    configStore,
    pairing,
    adapters,
    orchestrator,
    gateway,
    stop: async () => {
      tunnel?.stop();
      bonjour.stop();
      await orchestrator.shutdown();
      await gateway.stop();
    },
  };
}

export * from './adapters/acpAdapter.js';
export * from './adapters/codexAdapter.js';
export * from './adapters/mockAdapter.js';
export * from './adapters/registry.js';
export * from './adapters/types.js';
export * from './config/configStore.js';
export * from './config/pairing.js';
export * from './notify/notifier.js';
export * from './orchestrator/sessionOrchestrator.js';
export * from './server/gateway.js';
export * from './store/sessionStore.js';
