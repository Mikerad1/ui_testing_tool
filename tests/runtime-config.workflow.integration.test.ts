import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chromium } from 'playwright';
import { BrowserController } from '../src/browser/controller.js';
import { parseRuntimeConfig, serializeRuntimeConfig } from '../src/studio/runtime-config.js';
import { Store } from '../src/memory/store.js';
import { reconcile } from '../src/knowledge/reconcile.js';
import { serve } from '../src/mcp/server.js';
import type { Config } from '../src/config/config.js';
import { testWriter } from './helpers/learning.js';

async function listen(server: Server): Promise<number> { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return (server.address() as { port: number }).port; }
async function close(server: Server): Promise<void> { if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); }
async function waitFor(testFn: () => Promise<boolean>, timeoutMs = 10000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) { if (await testFn()) return; await new Promise(resolve => setTimeout(resolve, 25)); }
  throw new Error('Timed out waiting for the workflow checkpoint.');
}

test('active and newly started workflow runs use coherent authorization policies across a live config update', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-config-runs-'));
  const projectId = `run-${process.pid}-${Date.now()}`, knowledgeRoot = path.join(root, 'knowledge'), configPath = path.join(root, 'umb.config.yaml');
  await mkdir(path.join(root, '.umb'), { recursive: true }); await mkdir(knowledgeRoot, { recursive: true });
  const app = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<button data-testid="gate" onclick="this.dataset.clicked=\'1\'">Gate</button><button data-testid="legacy">Legacy protected</button><button data-testid="new-rule">New protected</button>'));
  const appPort = await listen(app), probe = createServer(), mcpPort = await listen(probe); await close(probe);
  const tokenEnv = `UMB_RUNTIME_${process.pid}_${Date.now()}`, token = `token-${Date.now()}`, previous = process.env[tokenEnv]; process.env[tokenEnv] = token;
  const legacy = { action: 'click' as const, target: { by: 'test_id' as const, value: 'legacy' }, description: 'Legacy approval' };
  const newer = { action: 'click' as const, target: { by: 'test_id' as const, value: 'new-rule' }, description: 'New approval' };
  const config = parseRuntimeConfig(serializeRuntimeConfig({
    version: 1, project: { id: projectId, name: 'Config run test', base_url: `http://127.0.0.1:${appPort}` },
    server: { host: '127.0.0.1', port: mcpPort, auth: { mode: 'token', token_env: tokenEnv } },
    browser: { engine: 'chromium', headless: true, ignore_https_errors: false, viewport: { width: 800, height: 600 }, allowed_origins: [], diagnostics: { console_errors: true, page_errors: true, failed_requests: true, http_errors: true, capacity: 100 } },
    memory: { database: './.umb/memory.sqlite', persistent_learning_writes: false, trust_yaml_seeds: false },
    knowledge: { path: './knowledge' }, coordination: { path: './coordination.yaml' }, security: { high_risk: [legacy] },
  } as Config));
  const flow = (id: string, steps: unknown[]) => `schema_version: 1\nkind: workflow\nid: ${id}\nname: ${id}\nstart_screen: home\nsteps:\n${steps.map(step => `  - ${JSON.stringify(step)}`).join('\n')}\n`;
  await writeFile(path.join(knowledgeRoot, 'home.yaml'), `schema_version: 1\nkind: screen\nid: home\nname: Home\nroute: /\nelements:\n  - {id: gate, locator: {by: test_id, value: gate}}\n  - {id: release, locator: {by: test_id, value: release}}\n  - {id: legacy, locator: {by: test_id, value: legacy}}\n  - {id: new-rule, locator: {by: test_id, value: new-rule}}\nactions:\n  - {id: click-gate, element: gate}\n  - {id: click-legacy, element: legacy}\n  - {id: click-new, element: new-rule}\n`);
  await writeFile(path.join(knowledgeRoot, 'run-a.yaml'), flow('run-a', [
    { id: 'gate', action: 'click', target: { by: 'test_id', value: 'gate' } },
    { id: 'hold', action: 'wait', condition: 'visible', target: { by: 'test_id', value: 'release' }, timeout_ms: 25000 },
    { id: 'legacy-action', action: 'click', target: { by: 'test_id', value: 'legacy' } },
    { id: 'new-action', action: 'click', target: { by: 'test_id', value: 'new-rule' } },
  ]));
  await writeFile(path.join(knowledgeRoot, 'run-b.yaml'), flow('run-b', [
    { id: 'legacy-action', action: 'click', target: { by: 'test_id', value: 'legacy' } },
    { id: 'new-action', action: 'click', target: { by: 'test_id', value: 'new-rule' } },
  ]));
  await writeFile(path.join(root, 'coordination.yaml'), `version: 1\nresources: [shared-page]\nscreens:\n  home:\n    uses: [{resource: shared-page, mode: shared}]\nactions:\n  home:\n    click-gate:\n      uses: [{resource: shared-page, mode: shared}]\n    click-legacy:\n      uses: [{resource: shared-page, mode: shared}]\n    click-new:\n      uses: [{resource: shared-page, mode: shared}]\n`);
  await writeFile(configPath, serializeRuntimeConfig(config));
  const store = new Store(path.join(root, '.umb', 'memory.sqlite'), projectId); await reconcile(knowledgeRoot, store, testWriter(store));
  const browsers: BrowserController[] = [], project = { config, store, projectRoot: root, configPath, knowledgeRoot, createBrowser: () => { const browser = new BrowserController(config, root); browsers.push(browser); return browser; } };
  const rootBrowser = new BrowserController(config, root); await rootBrowser.start();
  const studioRoot = path.join(root, 'studio'); await mkdir(studioRoot); await writeFile(path.join(studioRoot, 'index.html'), '<html>studio</html>');
  const operatorCode = 'runtime-run-test-code', prompts: string[] = [];
  let stop: (() => Promise<void>) | undefined, clientA: Client | undefined, clientB: Client | undefined;
  let transportA: StreamableHTTPClientTransport | undefined, transportB: StreamableHTTPClientTransport | undefined;
  const client = async (name: string) => {
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } }, fetch: async (input, init) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), accept: 'application/json, text/event-stream' } }) });
    const instance = new Client({ name, version: '1' }); await instance.connect(transport); return { instance, transport };
  };
  const call = async (target: Client, name: string, args: Record<string, unknown>) => {
    const result = await target.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, `${name} must succeed: ${JSON.stringify(result.structuredContent)}`);
    assert.notEqual((result.structuredContent as any)?.ok, false, `${name} must succeed: ${JSON.stringify(result.structuredContent)}`);
    return (result.structuredContent as any).data;
  };
  let runA: Promise<any> | undefined;
  try {
    stop = await serve(config, store, rootBrowser, { projects: [project], studioRoot, studioOperatorCode: operatorCode, approver: async prompt => { prompts.push(prompt); return true; } });
    ({ instance: clientA, transport: transportA } = await client('active-run'));
    ({ instance: clientB, transport: transportB } = await client('new-run'));
    const browserA = await call(clientA, 'project_select', { project_id: projectId }); assert.equal(browserA.project_id, projectId);
    const browserB = await call(clientB, 'project_select', { project_id: projectId }); assert.equal(browserB.project_id, projectId);
    assert.equal(browsers.length, 2);
    await call(clientA, 'browser_refresh', {}); const leasesA = await call(clientA, 'coordination_list', {}); await call(clientA, 'coordination_release', { lease_id: leasesA.active_leases[0].lease_id });
    await call(clientB, 'browser_refresh', {}); const leasesB = await call(clientB, 'coordination_list', {}); await call(clientB, 'coordination_release', { lease_id: leasesB.active_leases[0].lease_id });
    await call(clientA, 'coordination_acquire', { workflow_id: 'run-a' });
    await call(clientB, 'coordination_acquire', { workflow_id: 'run-b' });
    runA = clientA.callTool({ name: 'test_run_workflow', arguments: { workflow_id: 'run-a', expected_revision: browsers[0]!.revision } });
    await waitFor(async () => await browsers[0]!.page.getByTestId('gate').getAttribute('data-clicked') === '1');

    // Replace the canonical config like a published YAML edit, then explicitly apply a compatible
    // live setting. The full validated policy candidate is activated as one new project revision.
    const next = structuredClone(config); next.security = { high_risk: [newer] };
    await writeFile(configPath, serializeRuntimeConfig(next));
    const origin = `http://127.0.0.1:${mcpPort}`;
    const login = await fetch(`${origin}/studio/api/session`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ operator_code: operatorCode }) });
    assert.equal(login.status, 200); const cookie = (login.headers.get('set-cookie') ?? '').split(';', 1)[0]!;
    await fetch(`${origin}/studio/api/project`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ project_id: projectId }) });
    const inventory = await (await fetch(`${origin}/studio/api/runtime-config`, { headers: { cookie } })).json() as any;
    assert.equal(inventory.settings.find((item: any) => item.path === 'security.high_risk').pending, true);
    const update = await fetch(`${origin}/studio/api/runtime-config/apply`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ project_id: projectId, source_revision: inventory.source_revision, changes: {}, confirm_security_changes: true }) });
    assert.equal(update.status, 200, await update.text());

    const newRun = await call(clientB, 'test_run_workflow', { workflow_id: 'run-b', expected_revision: browsers[1]!.revision });
    assert.equal(newRun.status, 'passed');
    assert.deepEqual(prompts.map(item => item.includes('New approval') ? 'new' : 'legacy'), ['new'], 'the new run uses only the new policy; removed rules do not leak forward');
    await browsers[0]!.page.evaluate(() => { const release = document.createElement('button'); release.setAttribute('data-testid', 'release'); document.body.append(release); });
    const activeResult = await runA;
    assert.notEqual(activeResult.isError, true);
    assert.equal((activeResult.structuredContent as any).data.status, 'passed');
    assert.deepEqual(prompts.map(item => item.includes('New approval') ? 'new' : 'legacy'), ['new', 'legacy', 'new'], 'the active run retained its prior approval and also honors the tightened current policy');
  } finally {
    // If an assertion fails mid-scenario, unblock the active run before stopping the MCP server.
    // Otherwise server shutdown waits for its workflow timeout and obscures the original failure.
    if (runA && browsers[0]?.page) {
      await browsers[0].page.evaluate(() => {
        if (!document.querySelector('[data-testid="release"]')) {
          const release = document.createElement('button'); release.setAttribute('data-testid', 'release'); document.body.append(release);
        }
      }).catch(() => {});
      await runA.catch(() => {});
    }
    if (clientA) await clientA.close().catch(() => {}); if (clientB) await clientB.close().catch(() => {});
    await transportA?.close().catch(() => {}); await transportB?.close().catch(() => {});
    await stop?.(); await rootBrowser.close().catch(() => {}); store.close(); await close(app); await rm(root, { recursive: true, force: true });
    if (previous === undefined) delete process.env[tokenEnv]; else process.env[tokenEnv] = previous;
  }
});
