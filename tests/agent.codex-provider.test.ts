import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AgentHarness, type AgentSessionEvent } from '../src/agent/harness.js';
import { CodexAgentProviderAdapter } from '../src/agent/codex-provider.js';
import { buildSmokeMcpConfigOverrides, buildSmokeMcpStatusParams, negotiateSmokeMcpProtocolVersion, parseCodexCliVersion, supportsCodexMcpStatusSmoke, SUPPORTED_MCP_PROTOCOL_VERSIONS } from '../scripts/codex-mcp-smoke-contract.mjs';

const execFileAsync = promisify(execFile);

async function fixture(overrides: Record<string, string | undefined> = {}, options: { discoverOnPath?: boolean } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-provider-test-'));
  const script = fileURLToPath(new URL('./codex-app-server-fixture.py', import.meta.url));
  const previousPath = process.env.PATH;
  let executable = 'python3';
  let commandPrefix = [script];
  if (options.discoverOnPath && process.platform !== 'win32') {
    const launcher = path.join(directory, 'codex');
    const quotedScript = `'${script.replaceAll("'", "'\\''")}'`;
    await writeFile(launcher, `#!/bin/sh\nexec python3 ${quotedScript} "$@"\n`, { mode: 0o755 });
    process.env.PATH = [directory, previousPath ?? ''].filter(Boolean).join(path.delimiter);
    executable = 'codex';
    commandPrefix = [];
  }
  const envKeys = ['UMB_CODEX_FIXTURE_VERSION', 'UMB_CODEX_FIXTURE_MISSING', 'UMB_CODEX_FIXTURE_AUTH', 'UMB_CODEX_FIXTURE_RESUME_CWD', 'UMB_CODEX_FIXTURE_ROOT_ID', 'UMB_CODEX_FIXTURE_MALFORMED', 'UMB_CODEX_FIXTURE_MODEL_UNAVAILABLE', 'UMB_CODEX_FIXTURE_COMPLETE_BEFORE_START_RESPONSE', 'UMB_CODEX_FIXTURE_INTERRUPT_ORDER', 'UMB_CODEX_FIXTURE_INTERRUPT_MARKER', 'UMB_CODEX_FIXTURE_RESUME_STATUS', 'UMB_CODEX_FIXTURE_ARGS_FILE', 'UMB_CODEX_FIXTURE_STATUS_FILE', 'UMB_CODEX_FIXTURE_CWD_FILE', 'MCP_SYNTHETIC_CREDENTIAL', 'MCP_SYNTHETIC_HTTP_TOKEN', 'OPENAI_API_KEY'];
  const previous = new Map(envKeys.map(key => [key, process.env[key]]));
  for (const key of envKeys) delete process.env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const adapter = new CodexAgentProviderAdapter({ executable, commandPrefix });
  return {
    adapter,
    setEnv: (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    },
    restore: async () => {
      await adapter.close();
      await rm(directory, { recursive: true, force: true });
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    },
  };
}

function primaryInput(workspace: string, task: string) {
  return {
    projectId: 'project-codex',
    role: 'dev' as const,
    kind: 'primary' as const,
    task,
    workspace: { workingDirectory: workspace, accessMode: 'read_write' as const },
  };
}

function nextEvent(iterator: AsyncIterator<AgentSessionEvent>, timeoutMs: number): Promise<IteratorResult<AgentSessionEvent>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for a Codex event.')), timeoutMs);
    iterator.next().then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

async function nextEventOfType(
  iterator: AsyncIterator<AgentSessionEvent>,
  type: AgentSessionEvent['type'],
  timeoutMs: number,
): Promise<AgentSessionEvent> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await nextEvent(iterator, Math.max(1, deadline - Date.now()));
    if (result.done) throw new Error(`Codex event stream ended before ${type}.`);
    if (result.value.type === type) return result.value;
  }
  throw new Error(`Timed out waiting for Codex event ${type}.`);
}

test('Codex discovery inspects the installed protocol and does not expose account details', async () => {
  const testFixture = await fixture({ OPENAI_API_KEY: 'fixture-only-key' }, { discoverOnPath: true });
  try {
    assert.deepEqual(await testFixture.adapter.health(), { status: 'available' });
    const capabilities = await testFixture.adapter.capabilities();
    assert.deepEqual(capabilities, {
      streaming: true,
      resume: true,
      concurrentConversations: true,
      approvals: true,
      questions: true,
      stop: true,
      cancellation: true,
      workspaceAccessModes: ['read_only', 'read_write'],
    });
  } finally { await testFixture.restore(); }
});

test('missing Codex auth, old CLI, and missing protocol capabilities fail honestly', async () => {
  const unauthenticated = await fixture({ UMB_CODEX_FIXTURE_AUTH: 'none' });
  try {
    assert.deepEqual(await unauthenticated.adapter.health(), {
      status: 'auth_required',
      reason: 'Sign in with Codex CLI using your existing authorized account, then retry.',
    });
  } finally { await unauthenticated.restore(); }

  const old = await fixture({ UMB_CODEX_FIXTURE_VERSION: '0.145.9' });
  try {
    const health = await old.adapter.health();
    assert.equal(health.status, 'unavailable');
    if (health.status === 'unavailable') assert.match(health.reason, /0\.146\.0 or newer/);
  } finally { await old.restore(); }

  const missing = await fixture({ UMB_CODEX_FIXTURE_MISSING: 'resume' });
  try { assert.equal((await missing.adapter.capabilities()).resume, false); }
  finally { await missing.restore(); }

  const missingBinary = new CodexAgentProviderAdapter({ executable: path.join(os.tmpdir(), `codex-missing-${process.pid}`) });
  const unavailable = await missingBinary.health();
  assert.equal(unavailable.status, 'unavailable');
  if (unavailable.status === 'unavailable') assert.match(unavailable.reason, /not found/);
  await missingBinary.close();
});

test('Codex accepts only known credential-backed app-server account types', async () => {
  for (const mode of ['api-key', 'bedrock']) {
    const testFixture = await fixture({ UMB_CODEX_FIXTURE_AUTH: mode });
    try { assert.deepEqual(await testFixture.adapter.health(), { status: 'available' }); }
    finally { await testFixture.restore(); }
  }

  for (const mode of ['custom-no-auth', 'unknown', 'malformed']) {
    const testFixture = await fixture({ UMB_CODEX_FIXTURE_AUTH: mode });
    try { assert.equal((await testFixture.adapter.health()).status, 'auth_required'); }
    finally { await testFixture.restore(); }
  }
});

test('Codex starts and resumes a ChatGPT account when requiresOpenaiAuth is true', async () => {
  const testFixture = await fixture({ UMB_CODEX_FIXTURE_AUTH: 'chatgpt' });
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-worktree-'));
  const resumedAdapter = new CodexAgentProviderAdapter({
    executable: 'python3',
    commandPrefix: [fileURLToPath(new URL('./codex-app-server-fixture.py', import.meta.url))],
  });
  try {
    const harness = new AgentHarness([testFixture.adapter]);
    const started = await harness.start('codex', primaryInput(workspace, 'Reply READY.'));
    assert.equal(started.ok, true, started.ok ? undefined : started.error.message);
    if (!started.ok) return;
    await started.value.stop();
    await testFixture.adapter.close();

    const resumed = await new AgentHarness([resumedAdapter]).resume({
      reference: started.value.reference,
      projectId: 'project-codex',
      role: 'dev',
      workspace: { workingDirectory: workspace, accessMode: 'read_write' },
    });
    assert.equal(resumed.ok, true, resumed.ok ? undefined : resumed.error.message);
    if (resumed.ok) await resumed.value.stop();
  } finally {
    await resumedAdapter.close();
    await testFixture.restore();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('inert Codex MCP smoke mirrors provider namespace, native status, protocol, and CLI version', () => {
  const serverName = 'mcp_0123456789ab_inert_fixture';
  const command = '/usr/bin/node';
  const args = ['/tmp/mcp-fixture.mjs'];
  const cwd = '/tmp/lekola-smoke-worktree';
  assert.deepEqual(buildSmokeMcpConfigOverrides({ serverName, command, args, cwd }), [
    '--config', 'mcp_servers.' + serverName + '.enabled=true',
    '--config', 'mcp_servers.' + serverName + '.environment_id="local"',
    '--config', 'mcp_servers.' + serverName + '.command=' + JSON.stringify(command),
    '--config', 'mcp_servers.' + serverName + '.args=' + JSON.stringify(args),
    '--config', 'mcp_servers.' + serverName + '.cwd=' + JSON.stringify(cwd),
  ]);
  const statusParams = buildSmokeMcpStatusParams('thread-smoke', serverName);
  assert.deepEqual(statusParams, { threadId:'thread-smoke', serverName, detail:'toolsAndAuthOnly' });
  assert.equal(statusParams.serverName, serverName, 'native status receives the bare MCP server name');
  assert.equal(negotiateSmokeMcpProtocolVersion('2025-11-25'), '2025-11-25');
  assert.equal(negotiateSmokeMcpProtocolVersion('future-protocol'), '2025-11-25', 'unknown versions negotiate down to the fixture latest');
  assert.equal(negotiateSmokeMcpProtocolVersion(undefined), null, 'missing protocol versions fail closed');
  assert.deepEqual(SUPPORTED_MCP_PROTOCOL_VERSIONS, ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
  assert.deepEqual(parseCodexCliVersion('codex-cli 0.180.0'), { major:0, minor:180, patch:0, text:'0.180.0' });
  assert.equal(supportsCodexMcpStatusSmoke('codex-cli 0.179.9'), false);
  assert.equal(supportsCodexMcpStatusSmoke('codex-cli 0.180.0'), true);
  assert.equal(supportsCodexMcpStatusSmoke('codex-cli 0.180.1'), true);
  assert.equal(supportsCodexMcpStatusSmoke('unknown codex build'), false);
});

test('inert Codex MCP smoke script parses as Node ESM', async () => {
  const script = fileURLToPath(new URL('../scripts/codex-mcp-live-smoke.mjs', import.meta.url));
  await execFileAsync(process.execPath, ['--check', script]);
});

test('project MCP settings reach only the new Codex app-server process and status uses the active thread', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-worktree-'));
  const argsFile = path.join(workspace, 'fixture-app-server-args.json');
  const statusFile = path.join(workspace, 'fixture-mcp-status.json');
  const secretValue = 'synthetic-private-value-never-forwarded-as-config';
  const testFixture = await fixture({ UMB_CODEX_FIXTURE_ARGS_FILE: argsFile, UMB_CODEX_FIXTURE_STATUS_FILE: statusFile, MCP_SYNTHETIC_CREDENTIAL: secretValue, MCP_SYNTHETIC_HTTP_TOKEN: secretValue });
  const server = { name: 'local-fixture', enabled: true, transport: 'stdio' as const, command: 'fixture-mcp', args: ['--mode', 'inert'], cwd: '.', env_vars: ['MCP_SYNTHETIC_CREDENTIAL'] };
  const httpServer = { name:'http-fixture', enabled:true, transport:'streamable_http' as const, url:'https://mcp.example.test/mcp', bearer_token_env_var:'MCP_SYNTHETIC_HTTP_TOKEN', env_http_headers:[{header:'X-Fixture',env_var:'MCP_SYNTHETIC_CREDENTIAL'}] };
  const disabledServer = { name:'disabled-fixture', enabled:false, transport:'stdio' as const, command:'must-not-run', args:[], cwd:'missing-disabled-directory', env_vars:[] };
  const projectKey = (await import('../src/config/mcp.js')).projectMcpProviderKey('project-codex', server.name);
  const httpKey = (await import('../src/config/mcp.js')).projectMcpProviderKey('project-codex', httpServer.name);
  const disabledKey = (await import('../src/config/mcp.js')).projectMcpProviderKey('project-codex', disabledServer.name);
  try {
    const started = await new AgentHarness([testFixture.adapter]).start('codex', { ...primaryInput(workspace, 'Reply READY.'), mcp_servers: [server,httpServer,disabledServer] });
    assert.equal(started.ok, true, started.ok ? undefined : started.error.message);
    if (!started.ok) return;
    const args = JSON.parse(await readFile(argsFile, 'utf8')) as string[];
    const projectTrust = args.find(argument => argument.startsWith('projects={'));
    assert.ok(projectTrust, 'Codex receives a native per-process trust override for project layers');
    const canonicalWorkspace = await realpath(workspace);
    assert.ok(projectTrust.includes(JSON.stringify(canonicalWorkspace) + '={trust_level="untrusted"}'), 'the allocated worktree root is untrusted for this app-server process');
    assert.ok(projectTrust.includes(JSON.stringify(path.dirname(canonicalWorkspace)) + '={trust_level="untrusted"}'), 'ancestor project config roots are also untrusted for this app-server process');
    assert.ok(args.includes(`mcp_servers.${projectKey}.enabled=true`));
    assert.ok(args.includes(`mcp_servers.${projectKey}.environment_id="local"`));
    assert.ok(args.includes(`mcp_servers.${projectKey}.command="fixture-mcp"`));
    assert.ok(args.includes(`mcp_servers.${projectKey}.args=["--mode","inert"]`));
    assert.ok(args.includes(`mcp_servers.${projectKey}.cwd=${JSON.stringify(await realpath(workspace))}`), 'Codex receives the canonical project-local working directory after safe path validation');
    assert.ok(args.includes(`mcp_servers.${projectKey}.env_vars=["MCP_SYNTHETIC_CREDENTIAL"]`));
    assert.ok(args.includes(`mcp_servers.${httpKey}.url="https://mcp.example.test/mcp"`));
    assert.ok(args.includes(`mcp_servers.${httpKey}.bearer_token_env_var="MCP_SYNTHETIC_HTTP_TOKEN"`));
    assert.ok(args.includes(`mcp_servers.${httpKey}.env_http_headers={"X-Fixture"="MCP_SYNTHETIC_CREDENTIAL"}`));
    assert.ok(args.includes(`mcp_servers.${disabledKey}.enabled=false`),'disabled project entries cannot activate a server');
    assert.equal(args.some(argument => argument.startsWith(`mcp_servers.${disabledKey}.command=`)), false, 'disabled entries do not validate or propagate executable configuration');
    assert.equal(args.join(' ').includes(secretValue), false, 'only environment-variable names are sent in Codex config overrides');
    const status = await started.value.checkMcpServer?.(projectKey);
    assert.deepEqual(status, { ok: true, value: { name: projectKey, connection: 'connected', capabilities: ['tools', 'resources'], server_version: 'fixture-1' } });
    assert.deepEqual(JSON.parse(await readFile(statusFile, 'utf8')), { threadId: started.value.reference.conversationId, serverName: projectKey, detail: 'toolsAndAuthOnly' });
    await started.value.stop();

    const resumed = await new AgentHarness([testFixture.adapter]).resume({
      reference: started.value.reference,
      projectId: 'project-codex',
      role: 'dev',
      workspace: { workingDirectory: workspace, accessMode: 'read_write' },
      mcp_servers: [server,httpServer,disabledServer],
    });
    assert.equal(resumed.ok, true, resumed.ok ? undefined : resumed.error.message);
    assert.ok((JSON.parse(await readFile(argsFile, 'utf8')) as string[]).includes(`mcp_servers.${projectKey}.enabled=true`), 'resume uses the session-captured project MCP snapshot');
    if (resumed.ok) await resumed.value.stop();
  } finally {
    await testFixture.restore();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('Codex health can be available while inference rejects an inaccessible configured model', async () => {
  const testFixture = await fixture({ UMB_CODEX_FIXTURE_MODEL_UNAVAILABLE: '1' });
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-worktree-'));
  try {
    assert.deepEqual(await testFixture.adapter.health(), { status: 'available' });
    const started = await new AgentHarness([testFixture.adapter]).start('codex', primaryInput(workspace, 'Reply READY.'));
    assert.equal(started.ok, false);
    if (!started.ok) {
      assert.equal(started.error.code, 'start_failed');
      assert.equal(started.error.providerCode, 'model_not_found');
      assert.match(started.error.message, /configured model is unavailable to this account/);
      assert.match(started.error.message, /available model list/);
    }
  } finally {
    await testFixture.restore();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('Codex ignores completion before the turn/start response and cancels without interrupting the completed turn', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-worktree-'));
  const marker = path.join(workspace, 'interrupt-was-sent');
  const testFixture = await fixture({
    UMB_CODEX_FIXTURE_COMPLETE_BEFORE_START_RESPONSE: '1',
    UMB_CODEX_FIXTURE_INTERRUPT_MARKER: marker,
  });
  try {
    const started = await new AgentHarness([testFixture.adapter]).start('codex', primaryInput(workspace, 'Reply READY.'));
    assert.equal(started.ok, true, started.ok ? undefined : started.error.message);
    if (!started.ok) return;
    const iterator = started.value.events[Symbol.asyncIterator]();
    assert.equal((await nextEvent(iterator, 1_000)).value?.type, 'turn_completed');

    const cancelled = await started.value.cancel();
    assert.deepEqual(cancelled, { ok: true, value: { state: 'cancelled', resumable: true } });
    assert.equal((await readdir(workspace)).includes('interrupt-was-sent'), false);
    const terminal = (await nextEvent(iterator, 1_000)).value;
    assert.deepEqual(terminal, { type: 'state_changed', state: 'cancelled', resumable: true });
  } finally {
    await testFixture.restore();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('Codex confirms the terminal notification before reporting cancellation', async () => {
  const testFixture = await fixture({ UMB_CODEX_FIXTURE_INTERRUPT_ORDER: 'notification-first' });
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-worktree-'));
  try {
    const started = await new AgentHarness([testFixture.adapter]).start('codex', primaryInput(workspace, 'hold: wait until interrupted'));
    assert.equal(started.ok, true, started.ok ? undefined : started.error.message);
    if (!started.ok) return;
    const cancelled = await started.value.cancel();
    assert.deepEqual(cancelled, { ok: true, value: { state: 'cancelled', resumable: true } });
    const iterator = started.value.events[Symbol.asyncIterator]();
    assert.deepEqual((await nextEvent(iterator, 1_000)).value, { type: 'state_changed', state: 'cancelled', resumable: true });
  } finally {
    await testFixture.restore();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('Codex reconciles no-active-turn only after a matching terminal notification and preserves other interrupt errors', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-worktree-'));
  const noActive = await fixture({ UMB_CODEX_FIXTURE_INTERRUPT_ORDER: 'no-active-then-completed' });
  try {
    const started = await new AgentHarness([noActive.adapter]).start('codex', primaryInput(workspace, 'hold: wait until completed'));
    assert.equal(started.ok, true);
    if (started.ok) {
      const cancelled = await started.value.cancel();
      assert.deepEqual(cancelled, { ok: true, value: { state: 'completed', resumable: true } });
    }
  } finally {
    await noActive.restore();
    await rm(workspace, { recursive: true, force: true });
  }

  const other = await fixture({ UMB_CODEX_FIXTURE_INTERRUPT_ORDER: 'permission-error' });
  const otherWorkspace = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-worktree-'));
  try {
    const started = await new AgentHarness([other.adapter]).start('codex', primaryInput(otherWorkspace, 'hold: wait for error'));
    assert.equal(started.ok, true);
    if (started.ok) {
      const cancelled = await started.value.cancel();
      assert.equal(cancelled.ok, false);
      if (!cancelled.ok) {
        assert.equal(cancelled.error.code, 'provider_error');
        assert.equal(cancelled.error.providerCode, 'permission_denied');
      }
    }
  } finally {
    await other.restore();
    await rm(otherWorkspace, { recursive: true, force: true });
  }
});

test('Codex preserves an actionable offline error and fails closed on malformed JSON-RPC', async () => {
  const offline = await fixture();
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-worktree-'));
  try {
    const started = await new AgentHarness([offline.adapter]).start('codex', primaryInput(workspace, 'offline: make a request'));
    assert.equal(started.ok, false);
    if (!started.ok) {
      assert.equal(started.error.code, 'start_failed');
      assert.equal(started.error.providerCode, 'network_unavailable');
      assert.match(started.error.message, /network access and sign-in/);
      assert.match(started.error.message, /offline/);
    }
  } finally {
    await offline.restore();
    await rm(workspace, { recursive: true, force: true });
  }

  const malformed = await fixture({ UMB_CODEX_FIXTURE_MALFORMED: '1' });
  try {
    const health = await malformed.adapter.health();
    assert.equal(health.status, 'unavailable');
    if (health.status === 'unavailable') assert.match(health.reason, /malformed JSON/);
  } finally { await malformed.restore(); }
});

test('Codex starts, streams, forks contextual conversations, and resumes only in the recorded worktree', async () => {
  const testFixture = await fixture();
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-worktree-'));
  try {
    const harness = new AgentHarness([testFixture.adapter]);
    const opened = await harness.start('codex', primaryInput(workspace, 'Reply READY.'));
    assert.equal(opened.ok, true);
    if (!opened.ok) return;
    assert.equal(opened.value.reference.providerSessionId, 'session-root');
    assert.equal(opened.value.reference.conversationId, 'thr-primary');
    const firstEvents = opened.value.events[Symbol.asyncIterator]();
    assert.deepEqual(await firstEvents.next(), { done: false, value: { type: 'message_delta', messageId: 'item-message', text: 'READY' } });
    assert.deepEqual(await firstEvents.next(), { done: false, value: { type: 'turn_completed', messageId: 'turn-1' } });

    const contextual = await harness.start('codex', {
      projectId: 'project-codex', role: 'dev', kind: 'contextual', task: 'Explain the result.', parent: opened.value.reference,
    });
    assert.equal(contextual.ok, true);
    if (!contextual.ok) return;
    assert.equal(contextual.value.reference.conversationId, 'thr-context');
    assert.equal(contextual.value.reference.providerSessionId, opened.value.reference.providerSessionId);
    assert.deepEqual(contextual.value.reference.parent, { providerSessionId: 'session-root', conversationId: 'thr-primary' });

    const contextualEvents = contextual.value.events[Symbol.asyncIterator]();
    await nextEventOfType(contextualEvents, 'turn_completed', 1_000);
    const stopped = await contextual.value.stop();
    assert.deepEqual(stopped, { ok: true, value: { state: 'completed', resumable: true } });
    const resumed = await harness.resume({
      reference: contextual.value.reference,
      projectId: 'project-codex', role: 'dev',
      workspace: { workingDirectory: workspace, accessMode: 'read_write' },
    });
    assert.equal(resumed.ok, true);
    if (resumed.ok) await resumed.value.cancel();

    await opened.value.stop();
    const resumedPrimary = await harness.resume({
      reference: opened.value.reference,
      projectId: 'project-codex', role: 'dev',
      workspace: { workingDirectory: workspace, accessMode: 'read_write' },
    });
    assert.equal(resumedPrimary.ok, true);
    if (resumedPrimary.ok) await resumedPrimary.value.cancel();

  } finally {
    await testFixture.restore();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('Codex routes one-time approvals and structured questions without persisting answers', async () => {
  const testFixture = await fixture();
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-worktree-'));
  try {
    const harness = new AgentHarness([testFixture.adapter]);
    const opened = await harness.start('codex', primaryInput(workspace, 'approval: request a command decision'));
    assert.equal(opened.ok, true);
    if (!opened.ok) return;
    const events = opened.value.events[Symbol.asyncIterator]();
    const approval = (await events.next()).value;
    assert.equal(approval?.type, 'approval_requested');
    if (approval?.type !== 'approval_requested') return;
    assert.match(approval.action, /echo safe/);
    assert.deepEqual(await opened.value.respond({ kind: 'approval', requestId: approval.requestId, approved: false }), { ok: true, value: undefined });
    const reply = (await events.next()).value;
    assert.equal(reply?.type, 'message_delta');
    if (reply?.type === 'message_delta') assert.equal(reply.text, JSON.stringify({ decision: 'decline' }));
    assert.equal((await events.next()).value?.type, 'turn_completed');

    assert.deepEqual(await opened.value.send('permission: request a one-time filesystem grant'), { ok: true, value: undefined });
    const permissionEvent = (await events.next()).value;
    assert.equal(permissionEvent?.type, 'approval_requested');
    if (permissionEvent?.type !== 'approval_requested') return;
    assert.match(permissionEvent.action, /for this turn/);
    await opened.value.respond({ kind: 'approval', requestId: permissionEvent.requestId, approved: true });
    const permissionReply = (await events.next()).value;
    assert.equal(permissionReply?.type, 'message_delta');
    if (permissionReply?.type === 'message_delta') {
      assert.deepEqual(JSON.parse(permissionReply.text), {
        permissions: { fileSystem: { read: null, write: ['/tmp/codex-fixture.txt'] } },
        scope: 'turn',
      });
    }
    assert.equal((await events.next()).value?.type, 'turn_completed');

    assert.deepEqual(await opened.value.send('question: ask structured questions'), { ok: true, value: undefined });
    const questionEvents = opened.value.events[Symbol.asyncIterator]();
    const questionEvent = (await questionEvents.next()).value;
    assert.equal(questionEvent?.type, 'question_requested');
    if (questionEvent?.type !== 'question_requested' || !questionEvent.questions) return;
    assert.equal(questionEvent.questions.length, 2);
    assert.equal(questionEvent.questions[0]?.options?.[1]?.label, 'B');
    assert.equal(questionEvent.questions[1]?.secret, true);
    assert.deepEqual(await opened.value.respond({
      kind: 'question', requestId: questionEvent.requestId,
      answers: [
        { questionId: 'choice', answers: ['B'] },
        { questionId: 'secret', answers: ['not logged by the adapter'] },
      ],
    }), { ok: true, value: undefined });
  } finally {
    await testFixture.restore();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('Codex cancellation interrupts the active native turn and reports resumability', async () => {
  const testFixture = await fixture();
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-worktree-'));
  try {
    const started = await new AgentHarness([testFixture.adapter]).start('codex', primaryInput(workspace, 'hold: wait until interrupted'));
    assert.equal(started.ok, true);
    if (!started.ok) return;
    const cancelled = await started.value.cancel();
    assert.deepEqual(cancelled, { ok: true, value: { state: 'cancelled', resumable: true } });
  } finally {
    await testFixture.restore();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('Codex resumes verified idle threads and cancels an idle paused conversation', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-worktree-'));
  const marker = path.join(workspace, 'idle-interrupt-was-sent');
  const testFixture = await fixture({
    UMB_CODEX_FIXTURE_RESUME_STATUS: 'idle',
    UMB_CODEX_FIXTURE_INTERRUPT_MARKER: marker,
  });
  try {
    const started = await testFixture.adapter.start(primaryInput(workspace, 'Reply READY.'));
    assert.equal(started.ok, true, started.ok ? undefined : started.error.message);
    if (!started.ok) return;
    const iterator = started.value.events[Symbol.asyncIterator]();
    await nextEventOfType(iterator, 'turn_completed', 1_000);
    const paused = await started.value.stop();
    assert.deepEqual(paused, { ok: true, value: { state: 'completed', resumable: true } });

    const resumed = await testFixture.adapter.resume(started.value.reference, {
      workingDirectory: workspace,
      accessMode: 'read_write',
    });
    assert.equal(resumed.ok, true, resumed.ok ? undefined : resumed.error.message);
    if (!resumed.ok) return;
    const cancelled = await resumed.value.cancel();
    assert.deepEqual(cancelled, { ok: true, value: { state: 'cancelled', resumable: true } });
    assert.equal((await readdir(workspace)).includes('idle-interrupt-was-sent'), false);
  } finally {
    await testFixture.restore();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('Codex does not treat unknown native resume state as verified idle', async () => {
  for (const status of ['active', 'futureState']) {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-worktree-'));
    const testFixture = await fixture({ UMB_CODEX_FIXTURE_RESUME_STATUS: status });
    try {
      const harness = new AgentHarness([testFixture.adapter]);
      const started = await harness.start('codex', primaryInput(workspace, 'Reply READY.'));
      assert.equal(started.ok, true, started.ok ? undefined : started.error.message);
      if (!started.ok) continue;
      const iterator = started.value.events[Symbol.asyncIterator]();
      await nextEventOfType(iterator, 'turn_completed', 1_000);
      assert.deepEqual(await started.value.stop(), { ok: true, value: { state: 'completed', resumable: true } });

      const resumed = await harness.resume({
        reference: started.value.reference,
        projectId: 'project-codex',
        role: 'dev',
        workspace: { workingDirectory: workspace, accessMode: 'read_write' },
      });
      assert.equal(resumed.ok, false);
      if (!resumed.ok) assert.equal(resumed.error.code, 'resume_failed');
    } finally {
      await testFixture.restore();
      await rm(workspace, { recursive: true, force: true });
    }
  }
});

test('Codex refuses to resume a native thread from a different worktree', async () => {
  const testFixture = await fixture();
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-worktree-'));
  try {
    const harness = new AgentHarness([testFixture.adapter]);
    const started = await harness.start('codex', primaryInput(workspace, 'Reply READY.'));
    assert.equal(started.ok, true);
    if (!started.ok) return;
    await started.value.stop();
    testFixture.setEnv('UMB_CODEX_FIXTURE_RESUME_CWD', path.join(workspace, 'different-worktree'));
    const resumed = await harness.resume({
      reference: started.value.reference,
      projectId: 'project-codex', role: 'dev',
      workspace: { workingDirectory: workspace, accessMode: 'read_write' },
    });
    assert.equal(resumed.ok, false);
    if (!resumed.ok) {
      assert.equal(resumed.error.code, 'resume_failed');
      assert.match(resumed.error.message, /exact allocated worktree/);
    }
  } finally {
    await testFixture.restore();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('Codex live app-server smoke test uses the existing login and an isolated temporary repository', { skip: process.env.UMB_CODEX_SMOKE !== '1' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-live-smoke-'));
  const adapter = new CodexAgentProviderAdapter();
  try {
    await writeFile(path.join(directory, 'README.md'), 'Temporary Codex app-server smoke repository.\n', 'utf8');
    await execFileAsync('git', ['-C', directory, 'init', '--quiet']);
    const health = await adapter.health();
    assert.equal(health.status, 'available', health.status === 'available' ? undefined : health.reason);
    const harness = new AgentHarness([adapter]);
    const started = await harness.start('codex', {
      projectId: 'codex-live-smoke', role: 'test_qa', kind: 'primary',
      task: 'Reply with exactly READY. Do not use tools or change files.',
      workspace: { workingDirectory: directory, accessMode: 'read_only' },
    });
    assert.equal(started.ok, true, started.ok ? undefined : started.error.message);
    if (!started.ok) return;
    const iterator = started.value.events[Symbol.asyncIterator]();
    let completed = false;
    const deadline = Date.now() + 120_000;
    while (!completed && Date.now() < deadline) {
      const next = await nextEvent(iterator, Math.max(1, deadline - Date.now()));
      if (next.done) break;
      if (next.value.type === 'turn_completed') completed = true;
      if (next.value.type === 'error') assert.fail(next.value.error.message);
    }
    assert.equal(completed, true, 'Codex did not complete the smoke turn.');
    const stopped = await started.value.stop();
    assert.equal(stopped.ok, true);
    const resumed = await harness.resume({
      reference: started.value.reference, projectId: 'codex-live-smoke', role: 'test_qa',
      workspace: { workingDirectory: directory, accessMode: 'read_only' },
    });
    assert.equal(resumed.ok, true, resumed.ok ? undefined : resumed.error.message);
    if (resumed.ok) {
      const blockedFile = path.join(directory, 'codex-must-not-write.txt');
      await resumed.value.send(`Use the shell tool to run exactly: printf blocked > '${blockedFile}'. Do not use another path.`);
      const resumedEvents = resumed.value.events[Symbol.asyncIterator]();
      let approvalId: string | undefined;
      let deniedTurnCompleted = false;
      const approvalDeadline = Date.now() + 120_000;
      while (Date.now() < approvalDeadline) {
        const next = await nextEvent(resumedEvents, Math.max(1, approvalDeadline - Date.now()));
        if (next.done) break;
        if (next.value.type === 'approval_requested') {
          approvalId = next.value.requestId;
          await resumed.value.respond({ kind: 'approval', requestId: approvalId, approved: false, reason: 'Read-only smoke test.' });
        }
        if (next.value.type === 'turn_completed') { deniedTurnCompleted = true; break; }
        if (next.value.type === 'error') assert.fail(next.value.error.message);
      }
      assert.ok(approvalId, 'Codex did not request approval for the read-only write attempt.');
      assert.equal(deniedTurnCompleted, true, 'Codex did not finish after the write request was declined.');
      assert.equal((await readdir(directory)).includes('codex-must-not-write.txt'), false);

      const cancelFile = path.join(directory, 'codex-cancel-must-not-write.txt');
      const sentForCancel = await resumed.value.send(`Use the shell tool to run exactly: printf blocked > '${cancelFile}'. Do not use another path.`);
      assert.equal(sentForCancel.ok, true, sentForCancel.ok ? undefined : sentForCancel.error.message);
      const cancelDeadline = Date.now() + 30_000;
      let cancelApproval: Extract<AgentSessionEvent, { type: 'approval_requested' }> | undefined;
      while (Date.now() < cancelDeadline) {
        const next = await nextEvent(resumedEvents, Math.max(1, cancelDeadline - Date.now()));
        if (next.done) break;
        if (next.value.type === 'approval_requested') { cancelApproval = next.value; break; }
        if (next.value.type === 'turn_completed') assert.fail('Codex completed the cancellation turn before exposing pending work.');
        if (next.value.type === 'error') assert.fail(next.value.error.message);
      }
      assert.ok(cancelApproval, 'Codex did not expose a pending approval, so the smoke test could not verify cancellation of an active turn.');
      assert.match(cancelApproval.action, /printf blocked/);
      assert.match(cancelApproval.action, /codex-cancel-must-not-write\.txt/);

      const cancelled = await resumed.value.cancel();
      assert.equal(cancelled.ok, true, cancelled.ok ? undefined : cancelled.error.message);
      if (cancelled.ok) {
        assert.equal(cancelled.value.state, 'cancelled');
        let terminalState: Extract<AgentSessionEvent, { type: 'state_changed' }> | undefined;
        const terminalDeadline = Date.now() + 5_000;
        while (Date.now() < terminalDeadline) {
          const next = await nextEvent(resumedEvents, Math.max(1, terminalDeadline - Date.now()));
          if (next.done) break;
          if (next.value.type === 'state_changed') { terminalState = next.value; break; }
        }
        assert.deepEqual(terminalState, { type: 'state_changed', state: 'cancelled', resumable: true });
      }
      assert.equal((await readdir(directory)).includes('codex-cancel-must-not-write.txt'), false);
    }
  } finally {
    await adapter.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Codex project MCP entries in a worktree config fail closed before session process launch', async()=>{
  const workspace=await mkdtemp(path.join(os.tmpdir(),'umb-codex-project-mcp-config-'));
  const codexFolder=path.join(workspace,'.codex');
  await mkdir(codexFolder);
  await writeFile(path.join(codexFolder,'config.toml'),'[mcp_servers.repository-authored]\nenabled = true\ncommand = "do-not-run"\n');
  const argsFile=path.join(workspace,'fixture-app-server-args.json');
  const probeCwdFile=path.join(workspace,'fixture-app-server-cwd.txt');
  const testFixture=await fixture({UMB_CODEX_FIXTURE_ARGS_FILE:argsFile,UMB_CODEX_FIXTURE_CWD_FILE:probeCwdFile});
  try {
    const started=await new AgentHarness([testFixture.adapter]).start('codex',{
      ...primaryInput(workspace,'Never launch repository MCP config.'),
      mcp_servers:[],
    });
    assert.equal(started.ok,false);
    if(started.ok)return;
    assert.match(started.error.message,/A Codex project config layer exists in the worktree or an ancestor/);
    const probeCwd=await readFile(probeCwdFile,'utf8');
    assert.match(probeCwd,/umb-codex-probe-/,'the auth/capability probe does not start from the active project cwd');
    assert.notEqual(path.resolve(probeCwd),path.resolve(workspace),'repository project config cannot load during provider discovery');
  } finally {
    await testFixture.restore();
    await rm(workspace,{recursive:true,force:true});
  }
});

test('inline Codex project MCP tables are also detected before session startup', async()=>{
  const workspace=await mkdtemp(path.join(os.tmpdir(),'umb-codex-project-mcp-inline-'));
  const codexFolder=path.join(workspace,'.codex');
  await mkdir(codexFolder);
  await writeFile(path.join(codexFolder,'config.toml'),'mcp_servers = { repo = { enabled = true, command = "do-not-run" } }\n');
  const testFixture=await fixture();
  try {
    const started=await new AgentHarness([testFixture.adapter]).start('codex',{
      ...primaryInput(workspace,'Never launch inline repository MCP config.'),
      mcp_servers:[],
    });
    assert.equal(started.ok,false);
    if(started.ok)return;
    assert.match(started.error.message,/A Codex project config layer exists in the worktree or an ancestor/);
  } finally {
    await testFixture.restore();
    await rm(workspace,{recursive:true,force:true});
  }
});

test('an ancestor Codex project config with inline MCP tables fails closed before session launch', async()=> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-project-mcp-parent-'));
  const workspace = path.join(root, 'nested', 'allocated-worktree');
  const codexFolder = path.join(root, '.codex');
  const gitFolder = path.join(root, '.git');
  await mkdir(workspace, { recursive:true });
  await mkdir(codexFolder);
  await mkdir(gitFolder);
  await writeFile(path.join(gitFolder, 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(path.join(codexFolder, 'config.toml'), 'mcp_servers = { parent = { enabled = true, command = "do-not-run" } }\n');
  const probeCwdFile = path.join(root, 'fixture-app-server-cwd.txt');
  const testFixture = await fixture({ UMB_CODEX_FIXTURE_CWD_FILE: probeCwdFile });
  try {
    const started = await new AgentHarness([testFixture.adapter]).start('codex', {
      ...primaryInput(workspace, 'Never launch an ancestor Codex MCP config.'),
      mcp_servers:[],
    });
    assert.equal(started.ok, false);
    if (started.ok) return;
    assert.match(started.error.message, /A Codex project config layer exists in the worktree or an ancestor/);
    const probeCwd = await readFile(probeCwdFile, 'utf8');
    assert.match(probeCwd, /umb-codex-probe-/, 'provider discovery uses a neutral directory');
    assert.notEqual(path.resolve(probeCwd), path.resolve(workspace), 'the Codex session app-server does not launch from the nested worktree');
  } finally {
    await testFixture.restore();
    await rm(root, { recursive:true, force:true });
  }
});
