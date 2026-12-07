import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { parseConfigYaml } from '../src/config/config.js';
import { serve } from '../src/mcp/server.js';

const freePort = async () => { const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const port = (server.address() as { port: number }).port; await new Promise<void>(resolve => server.close(() => resolve())); return port; };

test('real Chromium can edit QA, coordination, and shared instance settings in the local workbench', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-advanced-ui-'));
  const studioRoot = path.resolve('dist/studio/browser'), operatorCode = 'advanced-ui-code';
  const port = await freePort(), origin = `http://127.0.0.1:${port}`, manifestPath = path.join(root, 'umb.instance.yaml');
  const priorQaSecret = process.env.STUDIO_UI_JIRA_TOKEN; process.env.STUDIO_UI_JIRA_TOKEN = 'test-secret-never-returned';
  const projects: any[] = []; let stop: (() => Promise<void>) | undefined, browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const mockStore = (projectId: string, screenId: string) => ({
    projectId, memoryEnvironment: 'test', listBlockedWorkflowRuns: () => [], currentYamlWorkflow: () => undefined,
    db: { prepare: (sql: string) => ({ all: () => sql.includes("type='screen'") ? [{ canonical_key: `screen:${screenId}`, attributes_json: JSON.stringify({ actions: [{ id: 'save' }] }) }] : [] }) },
  });
  try {
    for (const [id, name, screenId] of [['alpha', 'Alpha', 'home'], ['beta', 'Beta', 'beta-home']] as const) {
      const projectRoot = path.join(root, id), knowledgeRoot = path.join(projectRoot, 'knowledge'); await mkdir(knowledgeRoot, { recursive: true });
      const configPath = path.join(projectRoot, 'umb.config.yaml');
      const configYaml = `version: 1\nproject:\n  id: ${id}\n  name: ${name}\n  base_url: http://127.0.0.1:3000\nserver:\n  host: 127.0.0.1\n  port: ${port}\n  auth: { mode: none, token_env: UMB_TOKEN }\nbrowser:\n  allowed_origins: []\ncoordination:\n  path: ./umb-coordination.yaml\nqa:\n  enabled: false\nmemory:\n  database: ./.umb/memory.sqlite\n  environment: test\n  persistent_learning_writes: false\n  trust_yaml_seeds: false\nknowledge:\n  path: ./knowledge\n`;
      await writeFile(configPath, configYaml);
      await writeFile(path.join(projectRoot, 'umb-coordination.yaml'), 'version: 1\nresources: []\nscreens: {}\nactions: {}\nworkflows: {}\nscopes: {}\n');
      await writeFile(path.join(knowledgeRoot, 'app.yaml'), `schema_version: 1\nkind: application\nid: ${id}-app\nname: ${name} application\nbase_url: http://127.0.0.1:3000\nstart_screen: ${screenId}\n`);
      await writeFile(path.join(knowledgeRoot, 'screen.yaml'), `schema_version: 1\nkind: screen\nid: ${screenId}\nname: ${name} home\nroute: /\nelements:\n  - id: save-button\n    locator: { by: test_id, value: save }\nactions:\n  - id: save\n    element: save-button\n`);
      projects.push({ config: parseConfigYaml(configYaml), store: mockStore(id, screenId), projectRoot, configPath, knowledgeRoot, createBrowser: () => ({ start: async () => {}, close: async () => {} }) });
    }
    await writeFile(manifestPath, `version: 1\nserver:\n  host: 127.0.0.1\n  port: ${port}\n  auth: { mode: none, token_env: UMB_TOKEN }\nmax_browser_contexts: 4\nprojects:\n  - ./alpha/umb.config.yaml\n  - ./beta/umb.config.yaml\n`);
    stop = await serve(projects[0]!.config, projects[0]!.store, {} as any, {
      projects, instanceManifestPath: manifestPath, instanceProjectPaths: ['./alpha/umb.config.yaml', './beta/umb.config.yaml'],
      studioRoot, studioOperatorCode: operatorCode,
    });
    browser = await chromium.launch({ headless: true, ...(process.env.UMB_CHROMIUM_PATH ? { executablePath: process.env.UMB_CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
    const page = await browser.newPage(); page.setDefaultTimeout(6000);
    const externalRequests: string[] = [];
    page.on('request', request => { if (!request.url().startsWith(origin)) externalRequests.push(request.url()); });
    await page.goto(`${origin}/studio/`);
    await page.getByLabel('Operator code').fill(operatorCode);
    await page.getByRole('button', { name: 'Open Studio' }).click();
    await page.getByRole('button', { name: /Alpha/ }).click();

    await page.getByRole('link', { name: 'Coordination', exact: true }).click();
    await page.getByRole('button', { name: '+ Resource' }).click();
    await page.getByLabel('Resource ID').fill('invoice');
    await page.locator('umb-coordination-configuration summary').filter({ hasText: 'Screen resource rules' }).click();
    await page.getByRole('button', { name: '+ Screen rule' }).click();
    await page.getByRole('button', { name: '+ Claim' }).click();
    await page.getByRole('button', { name: 'Review impact' }).click();
    await page.getByRole('button', { name: 'Save reviewed rules' }).click();
    await page.getByText('Coordination YAML was saved', { exact: false }).waitFor({ state: 'visible' });
    const coordination = await readFile(path.join(root, 'alpha/umb-coordination.yaml'), 'utf8');
    assert.match(coordination, /resource: invoice/);
    assert.match(coordination, /home:/);

    await page.getByRole('link', { name: 'QA policy', exact: true }).click();
    await page.getByLabel('Jira', { exact: true }).check();
    await page.getByLabel('Credential environment-variable name').first().fill('STUDIO_UI_JIRA_TOKEN');
    await page.getByRole('button', { name: '+ Jira project mapping' }).click();
    await page.getByLabel('Jira project key').fill('DEMO');
    await page.getByLabel('Repository project / owner').fill('team');
    await page.getByLabel('Repository', { exact: true }).fill('app');
    await page.getByLabel('Enable project QA').check();
    await page.getByText(/Test environments/, { exact: false }).click();
    await page.getByRole('button', { name: '+ Test environment' }).click();
    await page.getByLabel('ID', { exact: true }).fill('qa-staging');
    await page.getByLabel('Base URL', { exact: true }).fill('https://staging.example.test');
    await page.getByRole('button', { name: 'Review impact' }).click();
    await page.getByLabel(/I reviewed the added\/changed external provider/).check();
    await page.getByRole('button', { name: 'Save reviewed QA settings' }).click();
    await page.getByText('Reviewed QA settings saved', { exact: false }).waitFor({ state: 'visible' });
    const alphaConfig = parseConfigYaml(await readFile(path.join(root, 'alpha/umb.config.yaml'), 'utf8'));
    assert.equal(alphaConfig.qa?.enabled, true);
    assert.equal(alphaConfig.qa?.sources?.providers.find(provider => provider.id === 'jira')?.credential_env, 'STUDIO_UI_JIRA_TOKEN');
    assert.deepEqual(alphaConfig.qa?.execution.environments[0], { id: 'qa-staging', base_url: 'https://staging.example.test', classification: 'test', safe_test_data: true });
    const qaResponse = await page.evaluate(async () => (await fetch('/studio/api/runtime-config')).json());
    assert.equal(JSON.stringify(qaResponse).includes('test-secret-never-returned'), false);
    assert.equal(JSON.stringify(qaResponse).includes('STUDIO_UI_JIRA_TOKEN'), true, 'the environment-variable name is an authored reference, not its resolved value');

    await page.getByRole('link', { name: 'Shared instance', exact: true }).click();
    const betaCheckbox = page.locator('.instance-panel .project input').nth(1);
    await betaCheckbox.uncheck();
    await page.getByRole('button', { name: 'Review shared impact' }).click();
    await page.getByLabel(/I reviewed the project access changes/).check();
    await page.getByRole('button', { name: 'Save reviewed manifest' }).click();
    await page.getByText('Shared settings were saved', { exact: false }).waitFor({ state: 'visible' });
    const manifest = (await readFile(manifestPath, 'utf8'));
    assert.match(manifest, /- \.\/alpha\/umb\.config\.yaml/);
    assert.doesNotMatch(manifest, /- \.\/beta\/umb\.config\.yaml/);
    assert.equal(await page.evaluate(async () => (await fetch('/studio/api/session', { credentials: 'same-origin' })).status), 200, 'the current local Studio listener remains active; manifest edits do not reset sessions');
    assert.deepEqual(externalRequests, [], 'the forms only used local Studio APIs; no provider/model endpoint was contacted');
    await page.close();
  } finally { await browser?.close(); await stop?.(); await rm(root, { recursive: true, force: true }); if (priorQaSecret === undefined) delete process.env.STUDIO_UI_JIRA_TOKEN; else process.env.STUDIO_UI_JIRA_TOKEN = priorQaSecret; }
});
