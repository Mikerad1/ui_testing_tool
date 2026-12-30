#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, rm, writeFile, access, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { buildSmokeMcpConfigOverrides, buildSmokeMcpStatusParams, parseCodexCliVersion, supportsCodexMcpStatusSmoke, SUPPORTED_MCP_PROTOCOL_VERSIONS } from './codex-mcp-smoke-contract.mjs';

const execFileAsync = promisify(execFile);

async function assertNoProjectConfigLayers(worktree, codexHome) {
  const canonicalHome = await realpath(codexHome);
  const canonicalWorktree = await realpath(worktree);
  const pathKey = value => path.resolve(value);
  for (let directory = canonicalWorktree; ; directory = path.dirname(directory)) {
    const projectConfigDirectory = path.join(directory, '.codex');
    let canonicalConfigDirectory = path.resolve(projectConfigDirectory);
    try {
      canonicalConfigDirectory = await realpath(projectConfigDirectory);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw new Error('Could not inspect Codex project config layers; no MCP process was started.');
    }
    if (pathKey(canonicalConfigDirectory) !== pathKey(canonicalHome)) {
      try {
        await access(path.join(projectConfigDirectory, 'config.toml'));
        throw new Error('A Codex project config exists in the smoke worktree or an ancestor; no MCP process was started.');
      } catch (error) {
        if (error instanceof Error && error.message === 'A Codex project config exists in the smoke worktree or an ancestor; no MCP process was started.') throw error;
        if (error?.code !== 'ENOENT') throw new Error('Could not inspect Codex project config layers; no MCP process was started.');
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
  }
}

if (process.platform === 'win32') {
  process.stderr.write('This bounded smoke uses a POSIX process group to clean up the local MCP fixture. Run it on Linux or macOS.\n');
  process.exitCode = 2;
} else if (process.argv[2] !== '--isolated-codex-home') {
  process.stderr.write('Run with --isolated-codex-home. This smoke creates a fresh temporary Codex home and does not use or inspect your normal sign-in.\n');
  process.exitCode = 2;
} else {
  const systemConfigPaths = process.platform === 'win32'
    ? [path.join(process.env.PROGRAMDATA || 'C:\\\\ProgramData', 'OpenAI', 'Codex', 'config.toml')]
    : process.platform === 'darwin'
      ? ['/Library/Application Support/Codex/config.toml']
      : ['/etc/codex/config.toml'];
  let systemConfigFound = false;
  for (const file of systemConfigPaths) {
    try { await access(file); systemConfigFound = true; } catch (error) { if (error?.code !== 'ENOENT') systemConfigFound = true; }
  }
  if (systemConfigFound) {
    process.stderr.write('A system Codex config exists, so this run cannot guarantee that only the local fixture MCP is available. No provider was started.\n');
    process.exitCode = 2;
  } else {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lekola-codex-mcp-smoke-'));
    const home = path.join(root, 'codex-home');
    const worktree = path.join(root, 'worktree');
    const logs = path.join(root, 'logs');
    const fixture = path.join(root, 'mcp-fixture.mjs');
    await Promise.all([mkdir(home), mkdir(worktree), mkdir(logs)]);
    await writeFile(fixture, [
      "import { createInterface } from 'node:readline';",
      "const lines = createInterface({ input: process.stdin });",
      "for await (const line of lines) {",
      "  let message;",
      "  try { message = JSON.parse(line); } catch { continue; }",
      "  if (message.method === 'notifications/initialized') continue;",
      "  if (message.method === 'initialize') {",
      "    const requestedProtocolVersion = message.params?.protocolVersion;",
      "    const supportedProtocolVersions = " + JSON.stringify(SUPPORTED_MCP_PROTOCOL_VERSIONS) + ";",
      "    const negotiatedProtocolVersion = typeof requestedProtocolVersion === 'string' ? (supportedProtocolVersions.includes(requestedProtocolVersion) ? requestedProtocolVersion : supportedProtocolVersions[0]) : null;",
      "    if (!negotiatedProtocolVersion) {",
      "      process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id:message.id, error:{ code:-32602, message:'initialize requires protocolVersion' } }) + '\\n');",
      "      continue;",
      "    }",
      "    process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id:message.id, result:{ protocolVersion:negotiatedProtocolVersion, capabilities:{ tools:{} }, serverInfo:{ name:'lekola-inert-fixture', version:'1.0.0' } } }) + '\\n');",
      "  } else if (message.method === 'tools/list') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id:message.id, result:{ tools:[] } }) + '\\n');",
      "  } else if (message.method === 'ping') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id:message.id, result:{} }) + '\\n');",
      "  } else if (message.id !== undefined) {",
      "    process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id:message.id, error:{ code:-32601, message:'Method not found' } }) + '\\n');",
      "  }",
      "}",
    ].join('\n'));
    const projectId = 'lekola-inert-native-mcp-smoke';
    const name = 'inert_fixture';
    const projectHash = createHash('sha256').update(projectId).digest('hex').slice(0, 12);
    const key = 'mcp_' + projectHash + '_' + name;
    const overrides = buildSmokeMcpConfigOverrides({
      serverName:key,
      command:process.execPath,
      args:[fixture],
      cwd:worktree,
    });
    const env = { PATH: process.env.PATH || '', HOME: home, CODEX_HOME: home };
    for (const keyName of ['SystemRoot', 'WINDIR', 'PATHEXT']) {
      if (process.env[keyName]) env[keyName] = process.env[keyName];
    }
    let child;
    let nextId = 0;
    const pending = new Map();
    let readline;
    const waitForClose = async () => {
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      const wait = (milliseconds) => new Promise(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        const timer = setTimeout(resolve, milliseconds);
        child.once('close', () => { clearTimeout(timer); resolve(); });
      });
      try { process.kill(-child.pid, 'SIGTERM'); } catch {}
      await wait(2000);
      if (child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
        await wait(2000);
      }
    };
    let cliVersion;
    try {
      await assertNoProjectConfigLayers(worktree, home);
      const versionResult = await execFileAsync('codex', ['--version'], {
        cwd:worktree,
        env,
        timeout:5000,
        maxBuffer:4096,
        windowsHide:true,
      });
      const versionOutput = String(versionResult.stdout ?? '');
      cliVersion = parseCodexCliVersion(versionOutput);
      if (!supportsCodexMcpStatusSmoke(versionOutput)) {
        throw new Error('This bounded smoke requires Codex CLI 0.180.0 or newer with native MCP status support. Detected ' + (cliVersion?.text ?? 'an unrecognized version') + '.');
      }
      child = spawn('codex', ['app-server', '--listen', 'stdio://', '--log-dir', logs, ...overrides], {
        cwd: worktree,
        env,
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
      readline = createInterface({ input: child.stdout });
      readline.on('line', line => {
        let message;
        try { message = JSON.parse(line); } catch {
          for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('Codex app-server emitted a non-protocol response.')); }
          pending.clear();
          return;
        }
        if (message.id === undefined) return;
        const item = pending.get(String(message.id));
        if (!item) return;
        pending.delete(String(message.id));
        clearTimeout(item.timer);
        if (message.error) item.reject(new Error('Codex app-server request failed: ' + String(message.error.code ?? 'unknown')));
        else item.resolve(message.result);
      });
      child.once('error', error => {
        for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); }
        pending.clear();
      });
      const request = (method, params, timeout = 10000) => new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => { pending.delete(String(id)); reject(new Error('Timed out waiting for Codex app-server.')); }, timeout);
        pending.set(String(id), { resolve, reject, timer });
        child.stdin.write(JSON.stringify({ jsonrpc:'2.0', id, method, params }) + '\n');
      });
      const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc:'2.0', method, params }) + '\n');
      await request('initialize', {
        clientInfo: { name:'lekola-inert-mcp-smoke', title:'Lekola inert MCP smoke', version:'1.0.0' },
        capabilities: {},
      });
      notify('initialized', {});
      const threadResult = await request('thread/start', { cwd:worktree, sandbox:'read-only', ephemeral:true });
      const thread = threadResult && threadResult.thread;
      if (!thread || typeof thread.id !== 'string') throw new Error('Codex did not create an ephemeral smoke thread.');
      const deadline = Date.now() + 15000;
      let status;
      while (Date.now() < deadline) {
        const result = await request('mcpServerStatus/list', buildSmokeMcpStatusParams(thread.id, key), 5000);
        const entries = result && Array.isArray(result.data) ? result.data : [];
        status = entries.find(item => item && item.name === key);
        if (status && status.runtimeStatus === 'connected') break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      if (!status || status.runtimeStatus !== 'connected') {
        throw new Error('The native MCP status did not reach connected within 15 seconds. Status: ' + String(status?.runtimeStatus ?? 'missing'));
      }
      const serverInfo = status.serverInfo && typeof status.serverInfo === 'object' ? status.serverInfo : {};
      const rawCapabilities = status.serverCapabilities && typeof status.serverCapabilities === 'object' ? status.serverCapabilities : {};
      const capabilities = ['tools', 'resources', 'prompts', 'logging'].filter(item => rawCapabilities[item] !== undefined && rawCapabilities[item] !== null);
      process.stdout.write(JSON.stringify({
        result:'connected',
        codexCliVersion:cliVersion.text,
        transport:'local stdio fixture',
        runtimeStatus:status.runtimeStatus,
        serverVersion:typeof serverInfo.version === 'string' ? serverInfo.version : null,
        capabilities,
        authentication:'not checked',
        inference:'not requested',
        codexHome:'temporary and isolated',
      }) + '\n');
    } catch (error) {
      process.stderr.write((error instanceof Error ? error.message : 'The inert Codex MCP smoke failed.') + '\n');
      process.exitCode = 1;
    } finally {
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('Smoke finished.')); }
      pending.clear();
      readline?.close();
      await waitForClose();
      await rm(root, { recursive:true, force:true });
    }
  }
}
