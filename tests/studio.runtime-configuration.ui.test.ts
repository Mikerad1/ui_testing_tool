import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { loadConfig } from '../src/config/config.js';
import { serve } from '../src/mcp/server.js';
import { serializeRuntimeConfig } from '../src/studio/runtime-config.js';

async function waitForSavedMcpConfig(configPath: string, matches: (value: unknown) => boolean): Promise<unknown> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const saved = await loadConfig(configPath, { loadEnv:false });
    const value = saved.config.mcp_servers ?? [];
    if (matches(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('Project MCP YAML did not reach the expected persisted state.');
}

const freePort = async () => { const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const port = (server.address() as { port: number }).port; await new Promise<void>(resolve => server.close(() => resolve())); return port; };

test('runtime configuration workbench previews changes before applying through the real Studio UI', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-runtime-ui-'));
  const configPath = path.join(root, 'umb.config.yaml'), knowledgeRoot = path.join(root, 'knowledge'), studioRoot = path.resolve('dist/studio/browser');
  await mkdir(knowledgeRoot, { recursive: true });
  await writeFile(path.join(knowledgeRoot, 'app.yaml'), 'schema_version: 1\nkind: application\nid: demo-app\nname: Demo application\n');
  await writeFile(configPath, `version: 1\nproject:\n  id: demo\n  name: Demo app\n  base_url: http://127.0.0.1:3000\nserver:\n  host: 127.0.0.1\n  port: 7317\n  auth:\n    mode: none\n    token_env: STUDIO_UI_TEST_TOKEN\nbrowser:\n  headless: true\n  allowed_origins: []\nmemory:\n  database: ./.umb/memory.sqlite\n  persistent_learning_writes: false\n  trust_yaml_seeds: false\nknowledge:\n  path: ./knowledge\n`);
  const port = await freePort(), origin = `http://127.0.0.1:${port}`, operatorCode = 'runtime-ui-code';
  const loaded = await loadConfig(configPath, { loadEnv: false }), config = loaded.config;
  config.server.port = port; config.server.auth.mode = 'none';
  config.security = { high_risk: [{ action: 'click', target: { by: 'test_id', value: 'delete-record' }, description: 'Confirm delete' }] };
  await writeFile(configPath, serializeRuntimeConfig(config));
  let stop: (() => Promise<void>) | undefined, browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    stop = await serve(config, { listBlockedWorkflowRuns: () => [] } as any, {} as any, { studioRoot, studioOperatorCode: operatorCode, studioSessionRoot:path.join(root,'session-state'), projectRoot: root, configPath, knowledgeRoot });
    browser = await chromium.launch({ headless: true, ...(process.env.UMB_CHROMIUM_PATH ? { executablePath: process.env.UMB_CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
    const page = await browser.newPage({ viewport: { width: 1760, height: 1120 } });
    page.setDefaultTimeout(4000);
    await page.goto(`${origin}/studio/#instance`);
    await page.getByLabel('Operator code').fill(operatorCode);
    await page.getByRole('button', { name: 'Open Studio' }).click();
    await page.getByRole('heading', { name: 'Flows', level: 1 }).waitFor();
    assert.equal(new URL(page.url()).hash, '', 'an unavailable instance route falls back to Flows');
    assert.equal(await page.getByRole('link', { name: 'Shared instance', exact: true }).isVisible(), false);
    await page.getByRole('link', { name: 'Runtime config' }).click();
    const displayName = page.getByLabel('Display name');
    await displayName.waitFor({ state: 'visible' });
    assert.equal(await page.getByText(/does not inventory inherited Codex registrations/i).count(), 1, 'Studio states that inherited Codex registrations are not inventoried');
    assert.equal(await displayName.inputValue(), 'Demo app');
    assert.equal(await page.getByLabel('Token environment name').inputValue(), 'STUDIO_UI_TEST_TOKEN');
    assert.equal(await page.getByLabel('MCP authentication').inputValue(), 'none', 'the loaded select reflects its saved value');
    const field = page.getByLabel('Port', { exact: true });
    await field.fill('0');
    await page.getByRole('button', { name: 'Review diff & impact' }).click();
    await page.getByRole('button', { name: 'Apply reviewed changes' }).click();
    await page.locator('.runtime-panel .runtime-alert[role=alert]').waitFor();
    assert.equal(await field.inputValue(), '0', 'validation leaves the edit available for correction');
    assert.equal((await loadConfig(configPath, { loadEnv: false })).config.server.port, port);
    const newPort = port === 7318 ? 7319 : 7318;
    await field.fill(String(newPort));
    await displayName.fill('Reviewed name');
    const advanced = page.locator('umb-runtime-configuration summary');
    await advanced.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Use artifact defaults' }).click();
    await page.getByRole('button', { name: 'Remove' }).click();
    await page.getByRole('button', { name: 'Add server' }).click();
    await page.getByLabel('Project MCP server name').fill('studio-fixture');
    await page.getByLabel('MCP executable').fill('inert-mcp-fixture');
    await page.getByLabel('MCP working directory').fill('.');
    await page.getByLabel('MCP argument list').fill('--mode\ninert');
    await page.getByLabel('MCP environment references').fill('MCP_STUDIO_FIXTURE_TOKEN');
    await page.getByLabel('Enable for new Codex sessions').check();
    await page.getByRole('button', { name: 'Save definition' }).click();
    await page.getByText('Connection: Not checked in an active session').waitFor();
    await page.getByRole('button', { name:'Edit', exact:true }).click();
    await page.getByLabel('MCP executable').fill('inert-mcp-fixture-v2');
    await page.getByRole('button', { name:'Save definition' }).click();
    await page.getByRole('button', { name: 'Review diff & impact' }).click();
    await page.getByRole('region', { name: 'Configuration diff and apply impact' }).waitFor({ state: 'visible' });
    await page.getByText('project.name', { exact: true }).waitFor({ state: 'visible' });
    const approval = page.getByLabel(/I reviewed the security changes/);
    await approval.waitFor({ state: 'visible' });
    await page.getByText('Use schema defaults', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Apply reviewed changes' }).isDisabled(), true, 'approval policy cannot be weakened without a separate explicit confirmation');
    assert.equal((await loadConfig(configPath, { loadEnv: false })).config.project.name, 'Demo app', 'reviewing a diff has no write side effects');
    assert.equal((await loadConfig(configPath, { loadEnv: false })).config.security?.high_risk.length, 1);
    await approval.check();
    await page.getByRole('button', { name: 'Apply reviewed changes' }).click();
    await page.getByText('Reviewed settings were saved.', { exact: false }).waitFor({ state: 'visible' });
    assert.equal((await loadConfig(configPath, { loadEnv: false })).config.project.name, 'Reviewed name');
    const saved = (await loadConfig(configPath, { loadEnv: false })).config;
    assert.equal(saved.security?.high_risk.length, 0);
    assert.equal(saved.server.port, newPort);
    assert.deepEqual(saved.mcp_servers, [{ name:'studio-fixture', enabled:true, transport:'stdio', command:'inert-mcp-fixture-v2', args:['--mode','inert'], cwd:'.', env_vars:['MCP_STUDIO_FIXTURE_TOKEN'] }]);
    assert.equal(JSON.stringify(saved.mcp_servers).includes('private-sentinel-value'), false, 'the config persists only environment references');
    await page.getByRole('button', { name:'Approve on this device' }).waitFor();
    await page.getByRole('button', { name:'Approve on this device' }).click();
    await page.getByText('studio-fixture is approved on this device for new Codex sessions.').waitFor();
    await page.getByText('Approved on this device', { exact:true }).waitFor();
    await page.getByRole('button', { name:'Disable', exact:true }).click();
    await page.getByRole('button', { name:'Review diff & impact' }).click();
    await page.getByRole('button', { name:'Apply reviewed changes' }).click();
    await page.getByText('Reviewed settings were saved.', { exact:false }).waitFor();
    const disabledConfig = await waitForSavedMcpConfig(configPath, value => Array.isArray(value) && value.length === 1 && value[0]?.enabled === false);
    assert.equal((disabledConfig as Array<{ enabled?: boolean }>)[0]?.enabled,false,'disabling in Studio persists before the test continues');

    assert.equal(config.server.port, port, 'saving does not rebind the listener');
    const portComparison = page.getByRole('row', { name: /server.port/ });
    await portComparison.getByText(/Listener restart · Pending/).waitFor();
    assert.deepEqual(await portComparison.getByRole('cell').allTextContents(), [String(port), String(newPort), 'Listener restart · Pending']);
    const screenshots = process.env.UMB_STUDIO_SCREENSHOT_DIR;
    if (screenshots) {
      await mkdir(screenshots, { recursive: true });
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({path: path.join(screenshots, 'runtime-config-desktop.png')});
    }
    for (const width of [900, 390]) {
      await page.setViewportSize({ width, height: 844 });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `No horizontal page overflow at ${width}px`);
    }
    if (screenshots) await page.screenshot({path: path.join(screenshots, 'runtime-config-mobile.png')});
    const mcpCard = page.locator('article[aria-label="Project MCP server studio-fixture"]');
    await mcpCard.getByRole('button', { name:'Remove', exact:true }).click();
    await page.getByText('No project MCP servers are configured.', { exact:false }).waitFor();
    await page.getByRole('button', { name:'Review diff & impact' }).click();
    await page.getByRole('button', { name:'Apply reviewed changes' }).click();
    await page.getByText('Reviewed settings were saved.', { exact:false }).waitFor();
    const removedConfig = await waitForSavedMcpConfig(configPath, value => Array.isArray(value) && value.length === 0);
    assert.deepEqual(removedConfig,[],'removing in Studio persists an empty project MCP list');

    const cli = spawnSync(process.execPath, [path.resolve('dist/src/cli/index.js'), 'knowledge', 'validate', '--config', configPath, '--json'], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr); assert.equal(JSON.parse(cli.stdout).ok, true, 'the updated config round-trips through the real CLI validation path');
    await page.close();
  } finally { await browser?.close(); await stop?.(); await rm(root, { recursive: true, force: true }); }
});
