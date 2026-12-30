# Rein Architecture

- **Mac Host (`packages/host`, CLI: `rein`)**: Node.js + TypeScript host service exposing REST (`/api/v1/*`) and WebSocket (`/ws`) APIs, advertising `_rein._tcp` via macOS Bonjour (`dns-sd`), working with Tailscale Funnel / Cloudflare Tunnel for zero-VPN remote HTTPS/WSS access, orchestrating multiple Agent Adapters, persisting sequenced session events, and dispatching notifications (Bark / ntfy / APNs provider interface).
- **Shared Protocol (`packages/protocol`)**: Zod schemas & TypeScript types defining REST payloads, WebSocket frames, normalized session events, and bidirectional approval requests.
- **Native iOS App (`ios/Rein`)**: SwiftUI app (iOS 26+ Liquid Glass, XcodeGen managed) with Bonjour LAN auto-discovery, automatic LAN -> Remote Tunnel failover, Keychain token storage, QR pairing, live session timeline, and cross-agent approval inbox.

## Agent Protocol Mapping

| Agent | Adapter | Launch Command | Approvals |
| :--- | :--- | :--- | :--- |
| Antigravity | `ACPAdapter` | `agy acp --stdio` | `session/request_permission` |
| DeepSeek Harness | `ACPAdapter` | `dsh --profile acp` | `session/request_permission` |
| Codex CLI | `CodexAdapter` | `codex app-server` | `item/commandExecution/requestApproval`, `item/fileChange/requestApproval` |
| Custom ACP Agents | `ACPAdapter` | Configured in `~/.rein/config.json` | `session/request_permission` |
| Mock Agent | `MockAdapter` | In-process simulation | Built-in simulated command approval |
