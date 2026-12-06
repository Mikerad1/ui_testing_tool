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
    stop = await serve(config, { listBlockedWorkflowRuns: () => [] } as any, {} as any, { studioRoot, studioOperatorCode: operatorCode, projectRoot: root, configPath, knowledgeRoot });
    browser = await chromium.launch({ headless: true, ...(process.env.UMB_CHROMIUM_PATH ? { executablePath: process.env.UMB_CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    await page.goto(`${origin}/studio/`);
    await page.getByLabel('Operator code').fill(operatorCode);
    await page.getByRole('button', { name: 'Open Studio' }).click();
    await page.locator('.runtime-drawer > summary').filter({ hasText: 'Runtime configuration' }).click();
    const displayName = page.getByLabel('Display name');
    await displayName.waitFor({ state: 'visible' });
    assert.equal(await displayName.inputValue(), 'Demo app');
    await displayName.fill('Reviewed name');
    await page.getByRole('button', { name: 'Remove' }).click();
    await page.getByRole('button', { name: 'Review diff & impact' }).click();
    await page.getByRole('region', { name: 'Configuration diff and apply impact' }).waitFor({ state: 'visible' });
    await page.getByText('project.name', { exact: true }).waitFor({ state: 'visible' });
    const approval = page.getByLabel(/I reviewed the security changes/);
    await approval.waitFor({ state: 'visible' });
    assert.equal(await page.getByRole('button', { name: 'Apply reviewed changes' }).isDisabled(), true, 'approval policy cannot be weakened without a separate explicit confirmation');
    assert.equal((await loadConfig(configPath, { loadEnv: false })).config.project.name, 'Demo app', 'reviewing a diff has no write side effects');
    assert.equal((await loadConfig(configPath, { loadEnv: false })).config.security?.high_risk.length, 1);
    await approval.check();
    await page.getByRole('button', { name: 'Apply reviewed changes' }).click();
    await page.getByText('Reviewed settings were saved.', { exact: false }).waitFor({ state: 'visible' });
    assert.equal((await loadConfig(configPath, { loadEnv: false })).config.project.name, 'Reviewed name');
    assert.equal((await loadConfig(configPath, { loadEnv: false })).config.security?.high_risk.length, 0);
    const cli = spawnSync(process.execPath, [path.resolve('dist/src/cli/index.js'), 'knowledge', 'validate', '--config', configPath, '--json'], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr); assert.equal(JSON.parse(cli.stdout).ok, true, 'the updated config round-trips through the real CLI validation path');
    await page.close();
  } finally { await browser?.close(); await stop?.(); await rm(root, { recursive: true, force: true }); }
});
