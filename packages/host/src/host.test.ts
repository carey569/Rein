import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import type { ApprovalRequest, SessionEvent, WsServerMessage } from '@rein/protocol';
import { ACPAdapter } from './adapters/acpAdapter.js';
import { startReinHost } from './index.js';

async function waitFor<T>(
  check: () => T | undefined,
  timeoutMs = 8000,
  label = 'condition',
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = check();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('Rein Host end-to-end: pairing, WebSocket streaming, approval interception, and afterSeq replay', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'rein-test-'));
  const runtime = await startReinHost({
    homeDir: tmpHome,
    port: 0,
    host: '127.0.0.1',
    enableBonjour: false,
    enableQuickTunnel: false,
  });

  try {
    const baseUrl = `http://127.0.0.1:${runtime.port}`;

    // 1. Public health check
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; hostId: string };
    assert.equal(health.ok, true);

    // 2. Protected route rejects unauthenticated calls
    const unauthRes = await fetch(`${baseUrl}/api/v1/host`);
    assert.equal(unauthRes.status, 401);

    // 3. Pair device via 6-digit code
    const pairCode = runtime.pairing.createPairingCode();
    const pairRes = await fetch(`${baseUrl}/api/v1/pair/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: pairCode.code,
        deviceName: 'Test iPhone',
        platform: 'ios',
      }),
    });
    assert.equal(pairRes.status, 200);
    const paired = (await pairRes.json()) as { token: string; deviceId: string };
    assert.ok(paired.token.startsWith('rein_'));

    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${paired.token}`,
    };

    // 4. Inspect host overview (agents & workspaces)
    const hostRes = await fetch(`${baseUrl}/api/v1/host`, { headers });
    assert.equal(hostRes.status, 200);
    const host = (await hostRes.json()) as {
      agents: Array<{ id: string; available: boolean }>;
      workspaces: Array<{ id: string; path: string }>;
    };
    assert.ok(host.agents.some((a) => a.id === 'mock' && a.available));
    assert.ok(host.agents.some((a) => a.id === 'antigravity'));
    assert.ok(host.agents.some((a) => a.id === 'codex'));
    assert.ok(host.agents.some((a) => a.id === 'deepseek-harness'));
    assert.ok(host.workspaces.length >= 1);

    // 5. Connect WebSocket client and authenticate
    const ws = new WebSocket(`ws://127.0.0.1:${runtime.port}/ws?token=${encodeURIComponent(paired.token)}`);
    const receivedFrames: WsServerMessage[] = [];
    const receivedEvents: SessionEvent[] = [];
    let pendingApproval: ApprovalRequest | undefined;

    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString('utf8')) as WsServerMessage;
      receivedFrames.push(msg);
      if (msg.type === 'event') {
        receivedEvents.push(msg.event);
      }
      if (msg.type === 'approval.requested') {
        pendingApproval = msg.approval;
      }
    });

    await waitFor(
      () => receivedFrames.find((m) => m.type === 'snapshot'),
      5000,
      'ws snapshot',
    );

    // Subscribe to all session events
    ws.send(JSON.stringify({ type: 'subscribe' }));

    // 6. Create session with mock agent & initial prompt
    const createRes = await fetch(`${baseUrl}/api/v1/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        agentId: 'mock',
        workspaceId: host.workspaces[0]!.id,
        prompt: '运行项目测试并汇报结果',
      }),
    });
    assert.equal(createRes.status, 201);
    const { session } = (await createRes.json()) as { session: { id: string } };

    // 7. Wait for approval request over WebSocket
    const approval = await waitFor(() => pendingApproval, 5000, 'approval.requested');
    assert.equal(approval.sessionId, session.id);
    assert.equal(approval.status, 'pending');
    assert.ok(approval.command?.includes('pnpm test'));

    // 8. Approve remotely via REST API
    const decideRes = await fetch(`${baseUrl}/api/v1/approvals/${approval.id}/decision`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ optionId: 'allow_once' }),
    });
    assert.equal(decideRes.status, 200);

    // 9. Wait for turn completion
    await waitFor(
      () => receivedEvents.find((e) => e.sessionId === session.id && e.type === 'turn.completed'),
      5000,
      'turn.completed',
    );

    // 10. Verify afterSeq replay API
    const replayRes = await fetch(`${baseUrl}/api/v1/sessions/${session.id}/events?afterSeq=2`, {
      headers,
    });
    assert.equal(replayRes.status, 200);
    const { events: replayed } = (await replayRes.json()) as { events: SessionEvent[] };
    assert.ok(replayed.length > 0);
    assert.ok(replayed.every((e) => e.seq > 2));

    ws.close();
  } finally {
    await runtime.stop();
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test('ACPAdapter JSON-RPC 2.0 bidirectional permission handshake with ACP stdio server', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rein-acp-test-'));
  const fakeAcpScript = path.join(tmpDir, 'fake-acp.mjs');

  await fs.writeFile(
    fakeAcpScript,
    `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let permResolver = null;

rl.on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.id && !msg.method && permResolver) {
    permResolver(msg.result);
    permResolver = null;
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_sess_1' } });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp_sess_1',
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'checking repo...' } }
      }
    });
    const permPromise = new Promise((r) => { permResolver = r; });
    send({
      jsonrpc: '2.0',
      id: 99,
      method: 'session/request_permission',
      params: {
        sessionId: 'acp_sess_1',
        toolCall: { toolCallId: 'tc_1', title: 'Run git status', kind: 'execute', rawInput: { command: 'git status' } },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
        ]
      }
    });
    const outcome = await permPromise;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp_sess_1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Permission outcome: ' + outcome.outcome.optionId }
        }
      }
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    'utf8',
  );

  try {
    const adapter = new ACPAdapter({
      id: 'test-acp',
      displayName: 'Test ACP Agent',
      protocol: 'acp',
      command: process.execPath,
      args: [fakeAcpScript],
    });

    const handle = await adapter.createSession({
      sessionId: 'local-1',
      workspacePath: tmpDir,
      workspaceName: 'tmp',
    });

    const events: string[] = [];
    let receivedText = '';
    let approvalId: string | undefined;

    handle.onEvent((e) => {
      events.push(e.type);
      if (e.type === 'approval.requested') {
        approvalId = e.approval.approvalId;
      }
      if (e.type === 'message.delta') {
        receivedText += e.text;
      }
    });

    const promptDone = handle.sendPrompt('hello acp');
    const id = await waitFor(() => approvalId, 5000, 'ACP permission request');
    await handle.respondApproval(id, 'allow_once');
    await promptDone;

    assert.equal(receivedText, 'Permission outcome: allow_once');
    assert.ok(events.includes('thought.delta'));
    assert.ok(events.includes('approval.requested'));
    assert.ok(events.includes('approval.resolved'));
    assert.ok(events.includes('turn.completed'));

    await handle.close();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
