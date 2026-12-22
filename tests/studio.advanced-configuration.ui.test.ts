import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { parseConfigYaml } from '../src/config/config.js';
import { serve } from '../src/mcp/server.js';

const freePort = async () => { const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const port = (server.address() as { port: number }).port; await new Promise<void>(resolve => server.close(() => resolve())); return port; };

test('real Chromium can edit QA, coordination, and shared instance settings in the local workbench', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-advanced-ui-'));
  const studioRoot = path.resolve('dist/studio/browser'), operatorCode = 'advanced-ui-code';
  const port = await freePort(), origin = `http://127.0.0.1:${port}`, manifestPath = path.join(root, 'umb.instance.yaml');
  const priorQaSecret = process.env.STUDIO_UI_JIRA_TOKEN; process.env.STUDIO_UI_JIRA_TOKEN = 'test-secret-never-returned';
  const clients: Client[] = [];
  const transports: StreamableHTTPClientTransport[] = [];
  let unblockBrowser: (() => void) | undefined;
  let enteredBrowser: (() => void) | undefined;
  const projects: any[] = []; let stop: (() => Promise<void>) | undefined, browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const mockStore = (projectId: string, screenId: string) => ({
    projectId, memoryEnvironment: 'test', listBlockedWorkflowRuns: () => [], currentYamlWorkflow: (id: string) => ({ attributes_json: JSON.stringify({ schema_version: 1, kind: 'workflow', id, name: 'Fixture flow', steps: [{ id: 'open', action: 'navigate', path: '/not-mapped' }] }) }),
    qa: {
      listStudioHistory: () => ({ runs: [{ run_id: 'test-run', issue_keys: ['QA-42'], execution_status: 'completed', created_at: '2026-12-08T08:00:00Z' }], has_more: false }),
      getRun: () => ({ request: { github_project_issue: undefined, requirement_ids: [] }, lifecycle: { generation_status: 'awaiting_review', execution_status: 'not_started' }, cancel_requested: false }),
      getLatestDecision: () => null,
      getQaClarifications: () => [],
      getStudioHistoryRun: () => ({
        issue_keys: ['QA-42'], sources: [], xray_imports: [],
        attempts: [
          { attempt_id: 'current', attempt_number: 2, status: 'completed', started_at: '2026-12-08T08:02:00Z',
            scenarios: [{ scenario_id: 'checkout', title: 'Checkout returns a receipt', outcome: 'passed' }],
            playwright: { status: 'generated', verification: 'discovered', files: [{ path: 'e2e/checkout.spec.ts', change: 'added', scenario_ids: ['checkout'] }] } },
          { attempt_id: 'previous', attempt_number: 1, status: 'partial', started_at: '2026-12-08T08:01:00Z', scenarios: [],
            playwright: { status: 'skipped', reason: 'playwright_not_installed' } },
        ],
      }),
    },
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
      projects.push({ config: parseConfigYaml(configYaml), store: mockStore(id, screenId), projectRoot, configPath, knowledgeRoot, createBrowser: () => ({
        page: { url: () => 'http://127.0.0.1:3000/' }, start: async () => {}, close: async () => {},
        suppressOperatorCapture: async <T>(fn: () => Promise<T>) => await fn(),
        status: async () => {
          if (enteredBrowser) await new Promise<void>(resolve => { unblockBrowser = resolve; enteredBrowser?.(); });
          return { url: 'http://127.0.0.1:3000/' };
        },
      }) });
    }
    await writeFile(manifestPath, `version: 1\nserver:\n  host: 127.0.0.1\n  port: ${port}\n  auth: { mode: token, token_env: STUDIO_UI_JIRA_TOKEN }\nmax_browser_contexts: 4\nprojects:\n  - ./alpha/umb.config.yaml\n  - ./beta/umb.config.yaml\n`);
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
    await page.getByRole('button', { name: 'Open project', exact: true }).click();

    await page.getByRole('link', { name: 'QA history', exact: true }).click();
    await page.getByRole('button', { name: /QA-42/ }).click();
    await page.getByText('e2e/checkout.spec.ts', { exact: true }).waitFor();
    await page.getByText('Discovery checked, not run', { exact: false }).waitFor();
    await page.getByText('Playwright was not installed in the app package.', { exact: false }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.getByRole('list', { name: 'Playwright test files' }).evaluate(element => element.scrollWidth <= element.clientWidth + 1));
    await page.setViewportSize({ width: 1280, height: 800 });

    const snapshots = process.env.UMB_STUDIO_SCREENSHOT_DIR;
    const coordinationShots = snapshots && process.env.UMB_STUDIO_SCREENSHOT_SCREEN === 'coordination' ? snapshots : undefined;
    if (coordinationShots) await mkdir(coordinationShots, { recursive: true });
    let finishInitialLeaseLoad!: () => void;
    const waitForLoading = new Promise<void>(resolve => { finishInitialLeaseLoad = resolve; });
    await page.route('**/studio/api/coordination/leases', async route => {
      await waitForLoading;
      await route.fulfill({status: 503, json: {message: 'Fixture refresh failure'}});
    }, { times: 1 });
    await page.getByRole('link', { name: 'Coordination', exact: true }).click();
    const panel = page.getByRole('region', { name: 'Active leases' });
    const refresh = panel.getByRole('button', { name: 'Refresh leases' });
    try {
      await panel.getByRole('status').filter({ hasText: 'Loading active leases' }).waitFor();
      assert.equal(await refresh.isEnabled(), false);
    } finally { finishInitialLeaseLoad(); }
    await panel.getByRole('alert').getByText(/Refresh to try again/).waitFor();
    await refresh.click();
    await panel.getByText('No active leases.', { exact: false }).waitFor();
    const connectAgent = async (clientName: string, projectId: string) => {
      const client = new Client({ name: clientName, version: '1.0.0' });
      const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`));
      clients.push(client); transports.push(transport);
      await client.connect(transport);
      const selected = await client.callTool({ name: 'project_select', arguments: { project_id: projectId } });
      assert.equal(selected.isError, undefined, JSON.stringify(selected));
      return client;
    };
    const alpha = await connectAgent('Fixture QA agent', 'alpha'), beta = await connectAgent('Private beta agent', 'beta');
    const runTool = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
      (await client.callTool({ name, arguments: args })).structuredContent as any;
    const lease = (await runTool(alpha, 'coordination_acquire', { workflow_id: 'invoice-tests' })).data;
    const betaLease = (await runTool(beta, 'coordination_acquire', { workflow_id: 'private-tests' })).data;
    assert.ok(lease.lease_id); assert.ok(betaLease.lease_id);
    const api = `${origin}/studio/api/coordination/leases`;
    assert.equal((await fetch(api)).status, 401);
    const exact = { project_id: 'alpha', lease_id: lease.lease_id, confirmed: true };
    assert.equal((await fetch(`${api}/end`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(exact) })).status, 401);
    const cookies = await page.context().cookies();
    const cookie = cookies.map(item => `${item.name}=${item.value}`).join('; ');
    const forged = await fetch(`${api}/end`, { method: 'POST', headers: { Origin: 'https://other.example.test', 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(exact) });
    assert.equal(forged.status, 403);
    const endAsOperator = async (input: Record<string, unknown>) => page.evaluate(async body => {
      const r = await fetch('/studio/api/coordination/leases/end', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    }, input);
    assert.equal((await endAsOperator({ ...exact, confirmed: false })).status, 400);
    assert.equal((await endAsOperator({ ...exact, lease_id: betaLease.lease_id })).status, 409, 'operator cannot end a lease outside the selected project');
    await panel.getByRole('button', { name: 'Refresh leases' }).click();
    await panel.getByText('Fixture QA agent', { exact: true }).waitFor();
    await panel.getByText('Exclusive', {exact: true}).waitFor();
    if (coordinationShots) {
      await page.setViewportSize({ width: 1760, height: 1120 });
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({path: path.join(coordinationShots, 'coordination-desktop.png')});
    }
    for (const width of [900, 390]) {
      await page.setViewportSize({ width, height: 844 });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `No horizontal page overflow at ${width}px`);
      assert(await panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
    }
    const coordinationEnd = panel.getByRole('button', { name: 'End lease', exact: true });
    await coordinationEnd.press('Enter');
    const mobileDialog = page.getByRole('dialog', { name: 'End this lease?' });
    await mobileDialog.waitFor();
    await mobileDialog.getByText(/It must explicitly acquire a new lease/).waitFor();
    if (coordinationShots) await page.screenshot({path: path.join(coordinationShots, 'coordination-mobile.png')});
    await page.keyboard.press('Escape');
    assert.equal(await mobileDialog.count(), 0);
    await page.setViewportSize({ width: 1280, height: 800 });
    assert.equal(await panel.getByText('Private beta agent').count(), 0);
    const view = await page.evaluate(async () => (await fetch('/studio/api/coordination/leases')).json());
    assert.equal(JSON.stringify(view).includes(transports[0]!.sessionId!), false, 'Studio does not return the MCP session credential');
    assert.equal(view.leases[0].holder_label, 'Fixture QA agent');
    assert.ok(view.leases[0].idle_deadline);
    const entered = new Promise<void>(resolve => { enteredBrowser = resolve; });
    const inFlight = runTool(alpha, 'browser_status');
    await entered;
    try {
      const busyEnd = await endAsOperator(exact);
      assert.equal(busyEnd.status, 409);
      assert.equal(busyEnd.body.error, 'lease_busy');
    } finally { unblockBrowser?.(); enteredBrowser = undefined; }
    assert.equal((await inFlight).ok, true);

    await panel.getByRole('button', { name: 'End lease', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'End this lease?' });
    await dialog.getByRole('button', { name: 'Keep lease' }).click();
    await panel.getByText('Fixture QA agent', { exact: true }).waitFor();
    await panel.getByRole('button', { name: 'End lease', exact: true }).click();
    await dialog.getByRole('button', { name: 'End this lease', exact: true }).click();
    await panel.getByText('No active leases.', { exact: false }).waitFor();
    assert.equal((await runTool(alpha, 'browser_status')).error.code, 'coordination_lease_ended', 'the old holder cannot silently reacquire or keep using the browser');
    const replacement = await runTool(alpha, 'coordination_acquire', { workflow_id: 'invoice-tests' });
    assert.notEqual(replacement.data.lease_id, lease.lease_id, 'explicit acquisition gets a new lease');
    assert.equal((await endAsOperator(exact)).body.error, 'stale_lease');
    assert.equal((await runTool(alpha, 'coordination_list')).data.active_leases[0].lease_id, replacement.data.lease_id);
    assert.equal((await runTool(beta, 'coordination_list')).data.active_leases[0].lease_id, betaLease.lease_id, 'another project is untouched');

    await page.getByRole('button', { name: '+ Resource' }).click();
    await page.getByLabel('Resource ID').fill('invoice');
    await page.locator('umb-coordination-configuration summary').filter({ hasText: 'Screen resource rules' }).click();
    await page.getByRole('button', { name: '+ Screen rule' }).click();
    await page.getByRole('button', { name: '+ Claim' }).click();
    assert.equal(await page.getByRole('combobox', { name: 'Claim mode' }).inputValue(), 'exclusive');
    await page.getByRole('button', { name: 'Review impact' }).click();
    const ruleReview = page.getByRole('region', { name: 'Review coordination changes' });
    await ruleReview.getByText(/active sessions and leases are left untouched/).waitFor();
    await page.getByRole('button', { name: 'Save reviewed rules' }).click();
    await page.getByText('Coordination YAML was saved', { exact: false }).waitFor({ state: 'visible' });
    const coordination = await readFile(path.join(root, 'alpha/umb-coordination.yaml'), 'utf8');
    assert.match(coordination, /resource: invoice/);
    assert.match(coordination, /home:/);
    assert.equal((await runTool(alpha, 'coordination_list')).data.active_leases[0].lease_id, replacement.data.lease_id, 'saving rules leaves the active lease untouched');

    await page.getByRole('link', { name: 'QA policy', exact: true }).click();
    await page.getByLabel('Jira', { exact: true }).check();
    await page.getByLabel('Credential environment-variable name').first().fill('STUDIO_UI_JIRA_TOKEN');
    await page.getByRole('button', { name: '+ Jira project mapping' }).click();
    await page.getByLabel('Jira project key').fill('DEMO');
    await page.getByLabel('Repository project / owner').fill('team');
    await page.getByLabel('Repository', { exact: true }).fill('app');
    await page.getByLabel('Enable project QA').check();
    await page.getByRole('button', { name: '+ Test environment' }).click();
    const environmentId = page.getByLabel('ID', { exact: true });
    const safeData = page.getByLabel('Safe test data confirmed', { exact: true });
    const reviewQa = page.getByRole('button', { name: 'Review impact' });
    const saveQa = page.getByRole('button', { name: 'Save reviewed QA settings' });
    const confirmQa = page.getByLabel(/I reviewed the added\/changed external provider/);
    const alphaConfigPath = path.join(root, 'alpha/umb.config.yaml');
    const yamlBeforeQa = await readFile(alphaConfigPath, 'utf8');
    await environmentId.fill('production');
    await page.getByLabel('Base URL', { exact: true }).fill('https://staging.example.test');
    assert.equal(await safeData.isChecked(), false);
    assert.equal(await reviewQa.isEnabled(), false, 'every new environment needs explicit safe-data acknowledgment');
    await safeData.check();
    await reviewQa.click();
    assert.equal(await saveQa.isEnabled(), false, 'scope changes require explicit confirmation');
    await confirmQa.check();
    const [rejectedProduction] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/studio/api/runtime-config/apply') && response.request().method() === 'POST'),
      saveQa.click(),
    ]);
    assert(!rejectedProduction.ok(), 'production is rejected by the actual Studio API');
    assert.equal((await rejectedProduction.json()).error, "validation_failed");
    assert.equal(await readFile(alphaConfigPath, 'utf8'), yamlBeforeQa);
    await environmentId.fill('qa-staging');
    await reviewQa.click();
    await confirmQa.check();
    await saveQa.click();
    await page.getByText('Reviewed QA settings saved', { exact: false }).waitFor({ state: 'visible' });
    const alphaConfig = parseConfigYaml(await readFile(path.join(root, 'alpha/umb.config.yaml'), 'utf8'));
    assert.equal(alphaConfig.qa?.enabled, true);
    assert.equal(alphaConfig.qa?.sources?.providers.find(provider => provider.id === 'jira')?.credential_env, 'STUDIO_UI_JIRA_TOKEN');
    assert.deepEqual(alphaConfig.qa?.execution.environments[0], { id: 'qa-staging', base_url: 'https://staging.example.test', classification: 'test', safe_test_data: true });
    const qaResponse = await page.evaluate(async () => (await fetch('/studio/api/runtime-config')).json());
    assert.equal(JSON.stringify(qaResponse).includes('test-secret-never-returned'), false);
    assert.equal(JSON.stringify(qaResponse).includes('STUDIO_UI_JIRA_TOKEN'), true, 'the environment-variable name is an authored reference, not its resolved value');

    const screenshots = !process.env.UMB_STUDIO_SCREENSHOT_SCREEN ? snapshots : undefined;
    if (screenshots) {
      await mkdir(screenshots, { recursive: true });
      await page.setViewportSize({ width: 1760, height: 1120 });
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({ path: path.join(screenshots, 'qa-policy-desktop.png') });
    }
    const githubSource = page.getByRole('button', { name: /GitHub Projects.*Use one project board/ });
    await githubSource.press('Enter');
    await page.getByRole('button', { name: /GitHub Projects.*Use one project board/, pressed: true }).waitFor();
    assert.equal(await page.getByLabel('Use a GitHub Projects board').isChecked(), false, 'opening its settings does not enable it');
    await page.getByLabel('Use a GitHub Projects board').check();
    await page.getByLabel('Board owner', { exact: true }).fill('acme');
    await page.getByRole('combobox', { name: /Owner type/ }).selectOption('user');
    await page.locator('umb-qa-configuration').getByRole('spinbutton', { name: /Board number/ }).fill('7');
    await page.getByLabel('Allowed repositories').fill('wrong-format');
    await page.getByLabel(/Evidence publishing credential variable/).fill('STUDIO_UI_GITHUB_WRITE_TOKEN');
    await page.getByRole('button', { name: 'Review impact' }).click();
    await page.getByLabel(/I reviewed the added\/changed external provider/).check();
    const [invalidBoard] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/studio/api/runtime-config/apply') && response.request().method() === 'POST'),
      saveQa.click(),
    ]);
    assert(!invalidBoard.ok(), 'invalid repository allowlist cannot be saved');
    assert.equal(parseConfigYaml(await readFile(alphaConfigPath, 'utf8')).qa?.github_projects, undefined);
    await page.getByLabel('Allowed repositories').fill('acme/app');
    await page.getByLabel('Allowed repositories').press('Tab');
    await reviewQa.click();
    await confirmQa.check();
    const [savedBoard] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/studio/api/runtime-config/apply') && response.request().method() === 'POST'),
      page.getByRole('button', { name: 'Save reviewed QA settings' }).click(),
    ]);
    assert.equal(savedBoard.status(), 200, await savedBoard.text());
    await page.getByText('Reviewed QA settings saved', { exact: false }).waitFor({ state: 'visible' });
    const boardConfig = parseConfigYaml(await readFile(path.join(root, 'alpha/umb.config.yaml'), 'utf8'));
    assert.deepEqual(boardConfig.qa?.github_projects, { owner: 'acme', owner_type: 'user', number: 7, repositories: ['acme/app'], report_credential_env: 'STUDIO_UI_GITHUB_WRITE_TOKEN' });

    for (const width of [900, 390]) {
      await page.setViewportSize({ width, height: 844 });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `No horizontal page overflow at ${width}px`);
    }
    if (screenshots) {
      await page.locator('#qa-issue-source').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(screenshots, 'qa-policy-mobile.png') });
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole('link', { name: 'Shared instance', exact: true }).click();
    const instance = page.getByRole('region', { name: 'Shared instance manifest settings' });
    const loadedProjects = instance.locator('.project input');
    await loadedProjects.nth(1).waitFor();
    assert.equal(await loadedProjects.count(), 2);
    const alphaCheckbox = loadedProjects.nth(0), betaCheckbox = loadedProjects.nth(1);
    const instanceReview = instance.getByRole('button', { name: 'Review shared impact' });
    const saveInstance = instance.getByRole('button', { name: 'Save reviewed manifest' });
    const originalManifest = await readFile(manifestPath, 'utf8');
    const instanceView = async () => page.evaluate(async () => (await fetch('/studio/api/instance-config')).json());
    const beforeInstance = await instanceView();
    const metrics = instance.getByRole('complementary', {name: 'Running instance status'});
    assert(beforeInstance.active_sessions >= 2);
    const sessionCount = metrics.locator('dt').filter({hasText: 'Active sessions'}).locator('..').locator('dd').first();
    assert.equal(await sessionCount.textContent(), String(beforeInstance.active_sessions), 'opening Shared Instance loads current counts');
    assert.equal(await instance.getByLabel('Token environment-variable name').inputValue(), 'STUDIO_UI_JIRA_TOKEN');
    assert.equal((await instance.innerHTML()).includes('test-secret-never-returned'), false);
    assert.equal(JSON.stringify(beforeInstance).includes('test-secret-never-returned'), false);
    const bind = instance.getByLabel('Loopback bind address');
    await bind.fill('0.0.0.0');
    await instanceReview.click();
    const [nonLoopback] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/studio/api/instance-config/apply')),
      saveInstance.click(),
    ]);
    assert(!nonLoopback.ok(), 'the API rejects non-loopback listener settings');
    assert.equal(await readFile(manifestPath, 'utf8'), originalManifest);
    await bind.fill('127.0.0.1');
    await alphaCheckbox.uncheck();
    await betaCheckbox.uncheck();
    await instance.getByText('Keep at least one loaded project in the manifest.').waitFor();
    assert.equal(await instanceReview.isEnabled(), false, 'the manifest must retain a loaded project');
    await alphaCheckbox.check();
    await instance.getByLabel('MCP authentication').selectOption('none');
    const savedPort = port === 7318 ? 7319 : 7318;
    await instance.getByLabel('Listener port').fill(String(savedPort));
    await instanceReview.click();
    await instance.getByRole('region', {name: 'Review restart-only changes'}).waitFor();
    const authConfirm = instance.getByLabel(/I intend to save this manifest/);
    const scopeConfirm = instance.getByLabel(/I reviewed the project access changes/);
    assert.equal(await saveInstance.isEnabled(), false);
    await scopeConfirm.check();
    assert.equal(await saveInstance.isEnabled(), false, 'scope confirmation does not substitute for authentication confirmation');
    await authConfirm.check();
    const instanceShots = process.env.UMB_STUDIO_SCREENSHOT_SCREEN === 'instance' ? snapshots : undefined;
    if (instanceShots) {
      await mkdir(instanceShots, {recursive: true});
      await page.setViewportSize({width: 1760, height: 1120});
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({path: path.join(instanceShots, 'shared-instance-desktop.png')});
    }
    for (const width of [900, 390]) {
      await page.setViewportSize({width, height: 844});
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth), `No horizontal page overflow at ${width}px`);
    }
    await saveInstance.click();
    await page.getByText('Shared settings were saved', { exact: false }).waitFor({ state: 'visible' });
    if (instanceShots) {
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({path: path.join(instanceShots, 'shared-instance-mobile.png')});
    }
    const manifest = await readFile(manifestPath, 'utf8');
    assert.match(manifest, /- \.\/alpha\/umb\.config\.yaml/);
    assert.doesNotMatch(manifest, /- \.\/beta\/umb\.config\.yaml/);
    const afterInstance = await instanceView();
    assert.deepEqual(afterInstance.listener_effective, beforeInstance.listener_effective);
    assert.equal(afterInstance.manifest.server.port, savedPort);
    assert.equal(afterInstance.active_sessions, beforeInstance.active_sessions);
    assert.equal(afterInstance.active_browser_contexts, beforeInstance.active_browser_contexts);
    assert.equal((await runTool(alpha, 'coordination_list')).data.active_leases[0].lease_id, replacement.data.lease_id);
    assert.equal((await runTool(beta, 'coordination_list')).data.active_leases[0].lease_id, betaLease.lease_id, 'the excluded project stays active until restart');
    assert.equal(await page.evaluate(async () => (await fetch('/studio/api/session', { credentials: 'same-origin' })).status), 200, 'the current local Studio listener remains active; manifest edits do not reset sessions');
    assert.deepEqual(externalRequests, [], 'the forms only used local Studio APIs; no provider/model endpoint was contacted');
    await page.close();
  } finally { unblockBrowser?.(); await Promise.all(clients.map(client => client.close())); await browser?.close(); await stop?.(); await rm(root, { recursive: true, force: true }); if (priorQaSecret === undefined) delete process.env.STUDIO_UI_JIRA_TOKEN; else process.env.STUDIO_UI_JIRA_TOKEN = priorQaSecret; }
});
