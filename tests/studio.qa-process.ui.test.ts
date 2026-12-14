import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { qaMcpAuthorizationScopeHash } from '../src/qa/mcp.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { parseConfigYaml } from '../src/config/config.js';
import { Store } from '../src/memory/store.js';
import { serve } from '../src/mcp/server.js';
import type { JiraTestPreview, JiraTestWriteFields } from '../src/studio/qa-jira-publish-contract.js';
import { ForgeContextRequestSchema } from '../src/qa/forge-context.js';

test('Studio QA runs uses one durable scoped Forge run, recovers from failure, and validates and approves only the reviewed scenario revision', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-studio-qa-process-'));
  const portServer = createServer(); portServer.listen(0, '127.0.0.1'); await once(portServer, 'listening');
  const port = (portServer.address() as { port: number }).port;
  await new Promise<void>(resolve => portServer.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const project = { project_id: 'demo', environment_id: 'staging' };
  const fixtureCredential = 'SyntheticBearer'.repeat(4);
  const settings = { UMB_FORGE_QA_CONNECTORS: JSON.stringify([
    { id: 'fixture', label: 'Sandbox Jira', ...project, jira_projects: ['DEMO'], endpoint: 'https://forge.example.test/context', credential_env: 'UMB_FORGE_FIXTURE_BEARER' },
    { id: 'hidden', label: 'Other Jira', ...project, environment_id: 'production', jira_projects: ['OTHER'], endpoint: 'https://forge.example.test/other', credential_env: 'UMB_FORGE_FIXTURE_BEARER' },
  ]), UMB_FORGE_FIXTURE_BEARER: fixtureCredential };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  const store = new Store(path.join(root, 'db.sqlite'), project.project_id, project.environment_id);
  const knowledgeRoot = path.join(root, 'knowledge');
  const configPath = path.join(root, 'umb.config.yaml');
  let stop: (() => Promise<void>) | undefined;
  let agent: Client | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const calls: string[] = [];
  const writes: JiraTestWriteFields[] = [];
  let searchVisible = false;
  const jira = 'https://umb-fixture.atlassian.net';
  const jiraEmail = 'fake@example.test', jiraToken = 'synthetic-jira-write-token';
  try {
    await mkdir(knowledgeRoot);
    const yaml = `version: 1
project:
  id: demo
  name: Demo
  base_url: ${origin}
server:
  host: 127.0.0.1
  port: ${port}
  auth: { mode: none, token_env: UMB_TOKEN }
browser:
  allowed_origins: [${origin}]
memory:
  database: ./db.sqlite
  environment: staging
knowledge: { path: ./knowledge }
qa:
  enabled: true
  sources:
    allowed_providers: [jira, azure_devops]
    providers:
      - { id: jira, endpoint: 'https://umb-fixture.atlassian.net', credential_env: JIRA_TOKEN }
      - { id: azure_devops, endpoint: 'https://dev.azure.com/example', credential_env: ADO_TOKEN }
    project_repository_mappings:
      - project_id: DEMO
        repositories:
          - { provider: azure_devops, project_id: demo, repository: repo }
  execution:
    environments:
      - { id: staging, base_url: '${origin}', classification: staging, safe_test_data: true }
`;
    await writeFile(configPath, yaml);
    const config = parseConfigYaml(yaml);
    const studioRoot = path.resolve('dist/studio/browser');
    try { await readFile(path.join(studioRoot, 'index.html')); }
    catch (error) {
      if (process.env.UMB_REQUIRE_STUDIO_BROWSER === '1') throw error;
      t.skip('Build Studio before running the browser test.'); return;
    }
    const fakeFetch: typeof fetch = async (url, init) => {
      const target = new URL(String(url));
      if (target.origin === jira) {
        assert.equal(new Headers(init?.headers).get('authorization'), 'Basic ' + Buffer.from(jiraEmail + ':' + jiraToken).toString('base64'));
        assert.equal(init?.redirect, 'manual');
        const issueTypes = '/rest/api/3/issue/createmeta/DEMO/issuetypes';
        if (target.pathname === issueTypes) {
          const startAt = Number(target.searchParams.get('startAt'));
          return Response.json({ startAt, total: 3, issueTypes: startAt === 0 ? [{ id: '10001', name: 'Task', subtask: false }] :
            [{ id: '10002', name: 'Needs environment', subtask: false }, { id: '10003', name: 'Subtask', subtask: true }] });
        }
        if (target.pathname === issueTypes + '/10001' || target.pathname === issueTypes + '/10002') {
          const fields = ['summary', 'description', 'labels', ...(target.pathname.endsWith('/10002') ? ['customfield_101'] : [])]
            .map(fieldId => ({ fieldId, name: fieldId === 'customfield_101' ? 'Environment code' : fieldId, required: fieldId !== 'labels', operations: ['set'] }));
          return Response.json({ startAt: 0, total: fields.length, fields });
        }
        if (target.pathname === '/rest/api/3/search/jql') {
          const search = JSON.parse(String(init?.body));
          assert.match(search.jql, /^project = "DEMO" AND labels = "umb-qa-[a-f0-9]{64}"$/);
          return Response.json({ isLast: true, issues: searchVisible && writes[0] ? [{ key: 'DEMO-901', fields: { labels: writes[0].labels } }] : [] });
        }
        assert.equal(target.pathname, '/rest/api/3/issue');
        assert.equal(init?.method, 'POST');
        writes.push(JSON.parse(String(init?.body)).fields);
        throw new Error('Synthetic Jira created the issue but the response was lost');
      }
      assert.equal(String(url), 'https://forge.example.test/context');
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${fixtureCredential}`);
      const input = ForgeContextRequestSchema.parse(JSON.parse(String(init?.body)));
      calls.push(input.operation);
      assert.equal(input.jira_issue_key, 'DEMO-42');
      assert.equal(input.azure_devops_work_item_id, 812);
      const { operation: _operation, correlation_id: _correlation, ...scope } = input;
      if (calls.length === 1) return Response.json(null, { status: 503 });
      if (input.operation === 'gather') return Response.json({ ...scope, status: 'pending', correlation_id: 'fixture-job', retry_after_ms: 100 }, { status: 202 });
      assert.equal(input.correlation_id, 'fixture-job');
      const collected_at = '2026-12-14T08:00:00Z';
      return Response.json({ ...scope, status: 'ready', correlation_id: 'fixture-job', context: {
        jira: { source_id: 'jira:DEMO-42', revision: 'jira-r1', collected_at, url: 'https://umb-fixture.atlassian.net/browse/DEMO-42',
          issue_key: 'DEMO-42', summary: 'Show invoice status', acceptance_criteria: 'Given an invoice exists, when the invoice is opened, then its status is displayed.', description: 'Private synthetic description, not returned to the UI' },
        azure_devops: { source_id: 'ado:812', revision: 'ado-r5', collected_at, url: 'https://dev.azure.com/example/_workitems/edit/812',
          work_item_id: 812, title: 'Implement status', description: '' },
        pull_requests: [{ source_id: 'pr:1', pull_request_id: 'pr-1', revision: 'd'.repeat(40), collected_at,
          url: 'https://dev.azure.com/example/demo/_git/repo/pullrequest/1', status: 'merged', title: 'Status UI', files: [{ path: '/src/invoice.ts', patch: '@@ -1,1 +1,1 @@\n-old\n+showStatus', truncated: false }] }],
        warnings: [], limits: { max_bytes: 262144, truncated: false, omitted_pull_requests: 0, omitted_diff_files: 0 },
      } });
    };
    stop = await serve(config, store, {} as never, { projectRoot: root, configPath, knowledgeRoot, studioRoot, studioOperatorCode: 'fixture-code',
      qaRuntimeOverrides: { fetch: fakeFetch, environment: { JIRA_EMAIL: jiraEmail, JIRA_TOKEN: jiraToken } },
      qaHostAuthorization: async request => request.action === 'context_read' ? {
        review_authorized: false, evidence_read_authorized: false, context_read_authorized: true,
        context_read_scope_hash: qaMcpAuthorizationScopeHash(request),
      } : undefined,
    });
    assert.equal((await fetch(`${origin}/studio/api/qa/process?project_id=demo`)).status, 401);
    try {
      browser = await chromium.launch({ headless: true, ...(process.env.UMB_CHROMIUM_PATH ? { executablePath: process.env.UMB_CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
    } catch (error) {
      if (process.env.UMB_REQUIRE_STUDIO_BROWSER === '1') throw error;
      t.skip('A Chromium executable is required for the QA Process entry-point test.'); return;
    }
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(10_000);
    const external: string[] = [];
    page.on('request', request => { if (!request.url().startsWith(origin)) external.push(request.url()); });
    await page.goto(`${origin}/studio/`);
    await page.getByLabel('Operator code').fill('fixture-code');
    await page.getByRole('button', { name: 'Open Studio' }).click();
    await page.getByRole('link', { name: 'QA runs', exact: true }).click();
    await page.getByRole('heading', { name: 'Start a QA run' }).waitFor();
    await page.getByText('Sandbox Jira', { exact: true }).waitFor({ state: 'attached' });
    assert.equal(await page.getByText('Other Jira').count(), 0);
    const authCookies = await page.context().cookies();
    const authCookie = authCookies.map(cookie => cookie.name + '=' + cookie.value).join('; ');
    const crossOrigin = await fetch(origin + '/studio/api/qa/process', {
      method: 'POST', headers: { Origin: 'http://another.example.test', Cookie: authCookie, 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(crossOrigin.status, 403);
    const otherProject = await fetch(origin + '/studio/api/qa/process?project_id=another', { headers: { Cookie: authCookie } });
    assert.equal(otherProject.status, 409);
    const screenshot = process.env.UMB_STUDIO_SCREENSHOT_DIR;
    if (screenshot) { await mkdir(screenshot, { recursive: true }); await page.screenshot({ path: path.join(screenshot, 'qa-intake.png') }); }
    await page.getByLabel('Jira issue key').fill('demo-42');
    await page.getByLabel('Azure DevOps work item ID').fill('812');
    await page.getByRole('button', { name: 'Gather Forge context' }).click();
    await page.getByRole('heading', { name: 'Context is incomplete' }).waitFor();
    const saved = store.qa.listForgeRuns(project);
    assert.equal(saved.length, 1);
    const runId = saved[0]!.run_id;
    await page.getByRole('button', { name: 'Retry collection' }).click();
    await page.getByRole('heading', { name: 'Forge context ready' }).waitFor();
    await page.getByRole('link', { name: 'Status UI', exact: true }).waitFor();
    assert.deepEqual(calls, ['gather', 'gather', 'status']);
    assert.equal(store.qa.listForgeRuns(project)[0]?.run_id, runId);
    assert.equal(store.qa.getRun(project, runId).lifecycle.execution_status, 'not_started');
    assert.equal(store.qa.getLatestDecision(project, runId), null);
    assert.equal(await page.getByText('Private synthetic description', { exact: false }).count(), 0);
    assert.deepEqual(external, []);
    if (screenshot) await page.screenshot({ path: path.join(screenshot, 'qa-ready.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    const narrow = page.getByRole('region', { name: 'QA Process' });
    assert(await narrow.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
    if (screenshot) await page.screenshot({ path: path.join(screenshot, 'qa-ready-mobile.png'), fullPage: true });
    agent = new Client({ name: 'fixture-agent', version: '1.0' });
    await agent.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp')));
    const call = async (name: string, args: Record<string, unknown>, ok = true) => {
      const response = await agent!.callTool({ name, arguments: args });
      const result = response.structuredContent as { ok: boolean; data: any };
      assert.equal(result.ok, ok, JSON.stringify(response));
      return result.data;
    };
    const run = store.qa.getRun(project, runId);
    assert.equal(run.lifecycle.generation_status, 'awaiting_generation');
    const status = await call('qa_status', { run_id: runId });
    assert.match(status.context_revision, /^[a-f0-9]{64}$/);
    const contextArgs = { run_id: runId, section: 'context', context_revision: status.context_revision };
    const context = await call('qa_result', contextArgs);
    const batch = context.context_batches[0].context;
    assert.ok(batch.requirements.length > 0);
    assert.ok(batch.evidence.some((item: { content: string }) => item.content.includes('showStatus')));
    await call('qa_request_clarification', { run_id: runId, context_revision: status.context_revision,
      questions: ['Which invoice statuses are in scope?'] });
    const requirementIds = batch.requirements.map((item: { requirement_id: string }) => item.requirement_id);
    const scenarios = [{
      scenario_id: 'show-status', title: 'Show invoice status', description: 'Read the status for an existing invoice.',
      requirement_ids: requirementIds, evidence_ids: [batch.evidence[0].evidence_id],
      steps: [
        { step_id: 'setup', keyword: 'given', instruction: 'An invoice exists', requirement_ids: requirementIds },
        { step_id: 'open', keyword: 'when', instruction: 'The invoice is opened', requirement_ids: requirementIds },
        { step_id: 'check', keyword: 'then', instruction: 'The invoice status is displayed', requirement_ids: requirementIds },
      ],
    }];
    const validate = (revision: string, selected = scenarios) => call('qa_validate', { run_id: runId,
      context_revision: status.context_revision, scenario_set_revision: revision, scenarios: selected });
    const early = await validate('initial');
    assert.equal(early.valid, false);
    assert.equal(early.diagnostics[0].code, 'error_pending_clarification');
    await page.getByRole('button', { name: 'Refresh run' }).click();
    await page.getByLabel('Which invoice statuses are in scope?').fill('Draft and approved.');
    await page.getByRole('button', { name: 'Save response' }).click();
    await page.getByText('Response saved to this run.').waitFor();
    const clarified = await call('qa_result', contextArgs);
    assert.deepEqual(clarified.forge_review_notes.clarifications, [{ question: 'Which invoice statuses are in scope?', answer: 'Draft and approved.' }]);
    assert.equal((await validate('first-reviewed')).valid, true);
    await page.getByRole('button', { name: 'Refresh run' }).click();
    await page.getByRole('heading', { name: 'Review scenarios' }).waitFor();
    await page.getByLabel('What should change?').fill('Make the draft status explicit.');
    await page.getByRole('button', { name: 'Request changes' }).click();
    await page.getByText('The prior revision is shown for reference.', { exact: false }).waitFor();
    assert.equal(store.qa.getRun(project, runId).lifecycle.generation_status, 'awaiting_generation');
    const revisionContext = await call('qa_result', contextArgs);
    assert.equal(revisionContext.forge_review_notes.feedback[0].comment, 'Make the draft status explicit.');
    const revised = structuredClone(scenarios);
    revised[0]!.steps[2]!.instruction = 'The invoice status is displayed as draft';
    assert.equal((await validate('second-reviewed', revised)).valid, true);
    const stale = await fetch(origin + '/studio/api/qa/process', {
      method: 'POST', headers: { Origin: origin, Cookie: authCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'review', project_id: 'demo', run_id: runId, revision: 'first-reviewed',
        request_id: crypto.randomUUID(), decision: 'approve_and_execute', scenario_ids: ['show-status'], confirmed: true }),
    });
    assert.equal(stale.status, 409);
    assert.equal(store.qa.getRun(project, runId).lifecycle.execution_status, 'not_started');
    await page.getByRole('button', { name: 'Refresh run' }).click();
    await page.getByText('second-reviewed', { exact: true }).waitFor();
    await page.getByLabel('Approve Show invoice status').check();
    await page.getByLabel('I reviewed this exact revision and approve the selected scenarios.').check();
    await page.getByRole('button', { name: 'Approve selected scenarios' }).click();
    await page.getByText('This selection is approved.', { exact: false }).waitFor();
    assert.equal(store.qa.getLatestDecision(project, runId)?.scenario_set_revision, 'second-reviewed');
    assert.equal(store.qa.getLatestDecision(project, runId)?.host_authorization?.explicit_human_approval, true);
    assert.equal(store.qa.getRun(project, runId).lifecycle.execution_status, 'not_started');
    assert.deepEqual(calls, ['gather', 'gather', 'status']);
    if (screenshot) await page.screenshot({ path: path.join(screenshot, 'qa-reviewed-mobile.png'), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    if (screenshot) await page.screenshot({ path: path.join(screenshot, 'qa-reviewed-desktop.png'), fullPage: true });
    const endpoint = origin + '/studio/api/qa/process/jira-publication';
    const publishApi = (value: Record<string, unknown>, requestOrigin = origin) => fetch(endpoint, {
      method: 'POST', headers: { Origin: requestOrigin, Cookie: authCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_id: 'demo', run_id: runId, revision: 'second-reviewed', ...value }),
    });
    assert.equal((await publishApi({ action: 'destinations' }, 'http://foreign.example.test')).status, 403);
    assert.equal((await publishApi({ action: 'destinations', project_id: 'other' })).status, 409);
    assert.equal((await publishApi({ action: 'destinations', revision: 'first-reviewed' })).status, 409);
    const unsuitable = await publishApi({ action: 'preview', issue_type_id: '10002' });
    assert.equal(unsuitable.status, 409);
    assert.match((await unsuitable.json()).message, /Environment code/);
    assert.equal((await publishApi({ action: 'preview', issue_type_id: '10003' })).status, 409);
    assert.equal((await publishApi({ action: 'publish', issue_type_id: '10001', confirmed: false })).status, 400);

    await page.getByRole('button', { name: 'Review Jira publication' }).click();
    await page.getByRole('heading', { name: 'Publish reviewed tests' }).waitFor();
    await page.getByLabel('Jira issue type').selectOption('10001');
    assert.equal(await page.getByRole('option', { name: 'Subtask' }).count(), 0);
    const previewResponse = page.waitForResponse(r => r.url() === endpoint && r.request().postDataJSON().action === 'preview');
    await page.getByRole('button', { name: 'Preview Jira fields' }).click();
    const planned = await (await previewResponse).json() as JiraTestPreview;
    await page.locator('summary').filter({ hasText: 'Show invoice status' }).click();
    await page.getByText('THEN The invoice status is displayed as draft', { exact: true }).waitFor();
    assert.deepEqual(writes, []);
    const invalid = await publishApi({ action: 'publish', issue_type_id: '10001', confirmed: true,
      approval_token: planned.approval_token.replace(/[a-f0-9]$/, c => c === 'a' ? 'b' : 'a') });
    assert.equal(invalid.status, 409);
    assert.deepEqual(writes, []);
    if (screenshot) await page.screenshot({ path: path.join(screenshot, 'qa-publish-desktop.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await narrow.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
    if (screenshot) await page.screenshot({ path: path.join(screenshot, 'qa-publish-mobile.png'), fullPage: true });
    const confirmWrite = page.getByLabel(/I approve this exact preview/);
    assert.equal(await page.getByRole('button', { name: 'Approve and publish to Jira' }).isDisabled(), true);
    await confirmWrite.check();
    await page.getByRole('button', { name: 'Approve and publish to Jira' }).click();
    await page.getByText('Jira did not confirm creation.', { exact: false }).waitFor();
    assert.deepEqual(writes, [planned.issues[0]!.fields]);
    assert.equal(store.qa.jiraTestIssue(project, runId, jira + '/DEMO', 'show-status')?.issue_key, null);

    await confirmWrite.check();
    await page.getByRole('button', { name: 'Retry or check Jira' }).click();
    await page.getByText('A prior attempt has no confirmed issue key yet.', { exact: false }).waitFor();
    assert.equal(writes.length, 1, 'delay in Jira search does not permit a duplicate');
    searchVisible = true;
    await confirmWrite.check();
    await page.getByRole('button', { name: 'Retry or check Jira' }).click();
    await page.getByRole('link', { name: 'DEMO-901' }).waitFor();
    assert.equal(store.qa.jiraTestIssue(project, runId, jira + '/DEMO', 'show-status')?.issue_key, 'DEMO-901');
    assert.equal(writes.length, 1);
    assert.deepEqual(external, []);
    assert.equal(store.qa.getRun(project, runId).lifecycle.execution_status, 'not_started');
    await page.getByRole('button', { name: 'Back to scenario review' }).click();
    await page.getByRole('button', { name: 'Edit work records' }).click();
    assert.equal(await page.getByLabel('Jira issue key').inputValue(), 'DEMO-42');
    await page.getByRole('button', { name: /Open DEMO-42/ }).click();
    await page.getByText('This selection is approved.', { exact: false }).waitFor();

  } finally {
    await agent?.close();
    await browser?.close();
    await stop?.();
    store.close();
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(root, { recursive: true, force: true });
  }
});
