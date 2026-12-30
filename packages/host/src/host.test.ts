import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import type { ApprovalRequest, SessionEvent, SessionSummary, WsServerMessage } from '@rein/protocol';
import { ACPAdapter } from './adapters/acpAdapter.js';
import { CodexAdapter } from './adapters/codexAdapter.js';
import { ConfigStore } from './config/configStore.js';
import { PairingManager } from './config/pairing.js';
import { startReinHost } from './index.js';
import { SessionStore } from './store/sessionStore.js';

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

test('ACPAdapter resumes session via session/load when agentCapabilities.loadSession is true', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rein-acp-resume-'));
  const fakeAcpScript = path.join(tmpDir, 'fake-acp-resume.mjs');

  await fs.writeFile(
    fakeAcpScript,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === 'session/load') {
    if (msg.params?.sessionId === 'acp_existing') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'Session expired' } });
    }
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_fresh' } });
  }
});
`,
    'utf8',
  );

  try {
    const adapter = new ACPAdapter({
      id: 'test-acp-resume',
      displayName: 'Test ACP Resume',
      protocol: 'acp',
      command: process.execPath,
      args: [fakeAcpScript],
    });

    const resumedHandle = await adapter.createSession({
      sessionId: 'local-r1',
      workspacePath: tmpDir,
      workspaceName: 'tmp',
      resumeExternalSessionId: 'acp_existing',
    });
    assert.equal(resumedHandle.resumed, true);
    assert.equal(resumedHandle.externalSessionId, 'acp_existing');
    await resumedHandle.close();

    const fallbackHandle = await adapter.createSession({
      sessionId: 'local-r2',
      workspacePath: tmpDir,
      workspaceName: 'tmp',
      resumeExternalSessionId: 'acp_missing',
    });
    assert.equal(fallbackHandle.resumed, false);
    assert.equal(fallbackHandle.externalSessionId, 'acp_fresh');
    await fallbackHandle.close();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('CodexAdapter JSON-RPC 2.0 streaming, approval interception, and thread/resume', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rein-codex-test-'));
  const fakeCodexScript = path.join(tmpDir, 'fake-codex.mjs');

  await fs.writeFile(
    fakeCodexScript,
    `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let approvalResolver = null;

rl.on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.id && !msg.method && approvalResolver) {
    approvalResolver(msg.result);
    approvalResolver = null;
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'fake-codex' } } });
  } else if (msg.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_new_1' } } });
  } else if (msg.method === 'thread/resume') {
    if (msg.params?.threadId === 'thr_saved_1') {
      send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_saved_1' } } });
    } else {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'Thread not found' } });
    }
  } else if (msg.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_1' } } });
    send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { delta: 'checking tests' } });
    send({
      jsonrpc: '2.0',
      method: 'item/started',
      params: { item: { id: 'cmd_1', type: 'commandExecution', command: 'pnpm test' } }
    });
    const approvalPromise = new Promise((r) => { approvalResolver = r; });
    send({
      jsonrpc: '2.0',
      id: 77,
      method: 'item/commandExecution/requestApproval',
      params: { approvalId: 'apr_1', command: 'pnpm test', reason: 'Run unit tests' }
    });
    const decision = await approvalPromise;
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { item: { id: 'cmd_1', type: 'commandExecution', status: 'completed', aggregatedOutput: 'ok' } }
    });
    send({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { delta: 'Codex decision: ' + decision.decision }
    });
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { turn: { id: 'turn_1', status: 'completed' } }
    });
  }
});
`,
    'utf8',
  );

  try {
    const adapter = new CodexAdapter({
      id: 'codex-test',
      displayName: 'Codex Test',
      protocol: 'codex-app-server',
      command: process.execPath,
      args: [fakeCodexScript],
    });

    const handle = await adapter.createSession({
      sessionId: 'local-c1',
      workspacePath: tmpDir,
      workspaceName: 'tmp',
    });
    assert.equal(handle.resumed, false);
    assert.equal(handle.externalSessionId, 'thr_new_1');

    const events: string[] = [];
    let outputText = '';
    let approvalId: string | undefined;
    let turnCompleted = false;

    handle.onEvent((evt) => {
      events.push(evt.type);
      if (evt.type === 'approval.requested') approvalId = evt.approval.approvalId;
      if (evt.type === 'message.delta') outputText += evt.text;
      if (evt.type === 'turn.completed') turnCompleted = true;
    });

    await handle.sendPrompt('run tests');
    const aid = await waitFor(() => approvalId, 5000, 'codex approval');
    await handle.respondApproval(aid, 'accept');
    await waitFor(() => (turnCompleted ? true : undefined), 5000, 'codex turn.completed');

    assert.equal(outputText, 'Codex decision: accept');
    assert.ok(events.includes('thought.delta'));
    assert.ok(events.includes('tool.started'));
    assert.ok(events.includes('tool.completed'));
    assert.ok(events.includes('approval.resolved'));
    await handle.close();

    // Verify thread/resume succeeds and falls back cleanly on unknown thread
    const resumed = await adapter.createSession({
      sessionId: 'local-c2',
      workspacePath: tmpDir,
      workspaceName: 'tmp',
      resumeExternalSessionId: 'thr_saved_1',
    });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.externalSessionId, 'thr_saved_1');
    await resumed.close();

    const fallback = await adapter.createSession({
      sessionId: 'local-c3',
      workspacePath: tmpDir,
      workspaceName: 'tmp',
      resumeExternalSessionId: 'thr_nonexistent',
    });
    assert.equal(fallback.resumed, false);
    assert.equal(fallback.externalSessionId, 'thr_new_1');
    await fallback.close();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('SessionStore handles concurrent debounced/immediate saves safely without ENOENT', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'rein-store-test-'));
  try {
    const store = new SessionStore(tmpHome, { indexDebounceMs: 20 });
    await store.init();

    const makeSession = (i: number): SessionSummary => ({
      id: `sess-${i}`,
      title: `Session ${i}`,
      agentId: 'mock',
      agentName: 'Mock',
      workspaceId: 'ws-1',
      workspaceName: 'demo',
      workspacePath: tmpHome,
      externalSessionId: `ext-${i}`,
      status: i % 2 === 0 ? 'running' : 'idle',
      lastSeq: i,
      pendingApprovalCount: i % 2 === 0 ? 1 : 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date(Date.now() + i).toISOString(),
    });

    await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        store.saveSession(makeSession(i), { debounced: i % 3 !== 0 }),
      ),
    );
    await store.flush();

    // Reload into a fresh store and verify running sessions reset to idle while externalSessionId persists
    const reloaded = new SessionStore(tmpHome);
    await reloaded.init();
    assert.equal(reloaded.listSessions().length, 25);
    const s0 = reloaded.getSession('sess-0');
    assert.equal(s0?.externalSessionId, 'ext-0');
    assert.equal(s0?.status, 'idle');
    assert.equal(s0?.pendingApprovalCount, 0);
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test('PairingManager enforces single-use codes and brute-force lockout', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'rein-pair-test-'));
  try {
    const cfg = new ConfigStore(tmpHome);
    await cfg.load();
    const pairing = new PairingManager(cfg);

    const { code } = pairing.createPairingCode(60_000);
    const res = await pairing.exchangeCode(code, 'My iPhone', 'ios');
    assert.ok(res.token.startsWith('rein_'));

    // Single-use: second exchange with same code must fail
    await assert.rejects(
      () => pairing.exchangeCode(code, 'Another iPhone', 'ios'),
      /Invalid or expired/,
    );

    // 4 more failures trigger lockout (5 total)
    for (let i = 0; i < 4; i++) {
      await assert.rejects(() => pairing.exchangeCode('000000', 'Bad', 'ios'), /Invalid or expired/);
    }
    const fresh = pairing.createPairingCode(60_000);
    await assert.rejects(
      () => pairing.exchangeCode(fresh.code, 'Legit', 'ios'),
      /Too many failed pairing attempts/,
    );
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test('ReinGateway enforces body size limit, idempotent WS auth, WS auth timeout, and strict CORS', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'rein-gw-test-'));
  const runtime = await startReinHost({
    homeDir: tmpHome,
    port: 0,
    host: '127.0.0.1',
    enableBonjour: false,
    enableQuickTunnel: false,
    maxBodyBytes: 256,
    wsAuthTimeoutMs: 150,
  });

  try {
    const baseUrl = `http://127.0.0.1:${runtime.port}`;

    // 1. Strict CORS: remote origin does not receive ACAO; localhost origin does
    const remoteCors = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(remoteCors.headers.get('access-control-allow-origin'), null);

    const localCors = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'http://localhost:3000' },
    });
    assert.equal(localCors.headers.get('access-control-allow-origin'), 'http://localhost:3000');

    // 2. Oversized body returns 413
    const hugeRes = await fetch(`${baseUrl}/api/v1/pair/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: '123456', deviceName: 'x'.repeat(500), platform: 'ios' }),
    });
    assert.equal(hugeRes.status, 413);

    // 3. Idempotent WS auth: authenticating via query + auth frame only sends 1 snapshot
    const pairCode = runtime.pairing.createPairingCode();
    const paired = await runtime.pairing.exchangeCode(pairCode.code, 'WS Tester', 'ios');

    const ws = new WebSocket(
      `ws://127.0.0.1:${runtime.port}/ws?token=${encodeURIComponent(paired.token)}`,
    );
    const frames: WsServerMessage[] = [];
    ws.on('message', (d) => frames.push(JSON.parse(d.toString('utf8')) as WsServerMessage));
    await waitFor(() => frames.find((f) => f.type === 'snapshot'), 3000, 'initial snapshot');

    ws.send(JSON.stringify({ type: 'auth', token: paired.token }));
    ws.send(JSON.stringify({ type: 'ping' }));
    await waitFor(() => frames.find((f) => f.type === 'pong'), 3000, 'pong');

    const snapshots = frames.filter((f) => f.type === 'snapshot');
    assert.equal(snapshots.length, 1);
    ws.close();

    // 4. Unauthenticated WS connection closes with 4001 after wsAuthTimeoutMs
    const unauthWs = new WebSocket(`ws://127.0.0.1:${runtime.port}/ws`);
    let closeCode: number | undefined;
    unauthWs.on('close', (code) => {
      closeCode = code;
    });
    const code = await waitFor(() => closeCode, 2000, 'unauth ws close');
    assert.equal(code, 4001);
  } finally {
    await runtime.stop();
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});
