# Rein

用 iPhone 远程掌控你 Mac 上的多个 AI Coding Agent（**Antigravity**、**Codex CLI**、**DeepSeek Harness** 以及任意 ACP Agent）：

- **结构化任务流**：直接对接各 Agent 官方 JSON-RPC 2.0 协议（`agy acp` / `dsh --profile acp` / `codex app-server`），实时展示思考过程、工具调用与流式回复
- **远程双向审批拦截**：Agent 执行命令或修改文件前暂停，实时推送到 iPhone 审批中心一键「批准本次 / 总是允许 / 拒绝」
- **双链路无感切换**：同一 Wi-Fi 自动通过 **Bonjour (`_rein._tcp`)** 局域网毫秒级直连；外出 5G 自动切换 **Tailscale Funnel / Cloudflare Tunnel (`wss://`)**，手机免装 VPN
- **断点可续传**：所有事件带递增 `seq` 持久化在本地，手机息屏切后台重连后自动补齐缺失进度
- **状态通知**：支持 **Bark** / **ntfy** 后台推送（适配免费 Apple ID，点击直接 `rein://session/<id>` 跳回会话）+ iOS 本地通知，预留原生 APNs HTTP/2 接口

---

## 仓库结构

```text
Rein/
├── packages/
│   ├── protocol/      # 共享 Zod Schema 与通信协议定义
│   └── host/          # Mac 端 Rein Host 服务与 `rein` CLI (Node.js / TypeScript)
├── ios/
│   └── Rein/          # 原生 SwiftUI iOS App (iOS 26+ Liquid Glass, XcodeGen)
└── docs/
    └── ARCHITECTURE.md
```

---

## 快速上手

### 1. 安装依赖并构建 Rein Host

```bash
pnpm install
pnpm build
```

检查本机已安装的 Agent：

```bash
rein agents        # 若未注册全局命令，可用 pnpm rein agents
```

添加允许 Agent 操作的本地项目目录：

```bash
rein workspace add /Users/你的用户名/path/to/repo my-project
```

### 2. 启动 Rein Host

#### 日常启动（推荐）

```bash
rein start         # 或在仓库根目录运行 pnpm start
```

终端会打印局域网地址（Bonjour `_rein._tcp`）、远程地址、6 位配对码与可扫描二维码。

#### 搭配公网远程访问（手机免开 VPN）

- **Tailscale Funnel（推荐，永久固定 HTTPS 域名）**：
  ```bash
  tailscale funnel --bg http://127.0.0.1:7420
  rein start --remote-url https://<你的节点>.ts.net
  ```
- **Cloudflare Tunnel**：
  ```bash
  brew install cloudflared
  rein start --tunnel                                    # Quick Tunnel（零域名）
  rein start --remote-url https://rein.yourdomain.com    # Named Tunnel（固定域名）
  ```

### 3. 配置推送通知（可选，适配免费 Apple ID）

- **Bark（推荐 iOS 用户）**：App Store 安装免费 Bark App，复制推送 URL：
  ```bash
  rein notify bark https://api.day.app/<你的BarkKey>
  ```
- **ntfy**：
  ```bash
  rein notify ntfy https://ntfy.sh/<你的私密Topic>
  ```

### 4. 编译并安装 iOS App 到 iPhone

> 如需重新生成 Xcode 工程：`cd ios/Rein && xcodegen generate`

1. 用 Xcode 打开 `ios/Rein/Rein.xcodeproj`
2. 在 Target `Rein` -> **Signing & Capabilities** 选择你的 Apple ID
3. 连接 iPhone，点击 **Run (⌘R)** 安装到手机
4. 打开手机上的 **Rein**，扫描 Mac 终端二维码即可开始使用！

---

## 扩展更多 ACP Agent

配置文件位于 `~/.rein/config.json`，在 `agents` 数组中添加任意支持 Agent Client Protocol (`acp`) 的 CLI 命令即可零代码接入：

```json
{
  "id": "my-acp-agent",
  "displayName": "My ACP Agent",
  "protocol": "acp",
  "command": "my-agent",
  "args": ["acp"],
  "enabled": true
}
```

## 运行测试

```bash
pnpm test
```
