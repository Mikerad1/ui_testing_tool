import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stringify } from 'yaml';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chromium } from 'playwright';
import { BrowserController } from '../src/browser/controller.js';
import { Store } from '../src/memory/store.js';
import { reconcile } from '../src/knowledge/reconcile.js';
import { StudioDraftManager } from '../src/studio/drafts.js';
import { serve } from '../src/mcp/server.js';
import { testWriter } from './helpers/learning.js';
import type { Config } from '../src/config/config.js';

async function listen(server: Server) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return (server.address() as any).port as number; }
async function close(server: Server) { if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); }

const operatorNoteSentinel='OPERATOR_NOTE_MUST_NOT_REACH_AGENT_OR_RUNTIME';
const initialFlow = `schema_version: 1
kind: workflow
id: payment-flow
name: Payment flow
requires: {environment: [local]}
preconditions:
  - condition: visible
    target: {by: test_id, value: pay}
steps:
  - id: pay
    notes: ${operatorNoteSentinel}
    action: click
    target: {by: test_id, value: pay}
  - id: wait-for-confirmation
    action: wait
    condition: visible
    target: {by: test_id, value: confirmation}
  - id: assert-payment
    action: assert
    condition: text
    target: {by: test_id, value: payment-result}
    expected: Payment complete
  - id: verify-count
    action: assert
    condition: visible
    target: {by: test_id, value: payment-result}
`;
const refreshedFlow = initialFlow.replace('id: verify-count', 'id: refreshed-check');
const branchFlow = `schema_version: 1
kind: workflow
id: branch-refresh-flow
name: Branch refresh fixture
inputs:
  invoiceId: {type: string, required: false}
variables:
  invoiceId: {source: flow, type: string}
control_flow: {start: wait-for-confirmation}
steps:
  - id: wait-for-confirmation
    action: wait
    condition: visible
    target: {by: test_id, value: confirmation}
    next: invoice-choice
  - id: invoice-choice
    action: decision
    variable: invoiceId
    operator: present
    on_true: reuse-invoice
    on_false: create-invoice
  - id: reuse-invoice
    action: assert
    condition: visible
    target: {by: test_id, value: payment-result}
  - id: create-invoice
    label: Create invoice branch
    action: assert
    condition: visible
    target: {by: test_id, value: confirmation}
`;
const branchUpdatedFlow = branchFlow.replace('label: Create invoice branch', 'label: Updated missing-invoice path');

test('workflow guidance is read-only, drafts stay private, and an MCP refresh applies only after a safe checkpoint without replay', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-guidance-live-'));
  const knowledge = path.join(root, 'knowledge'); await mkdir(knowledge);
  let payments = 0;
  let paymentFinished: () => void = () => {};
  const waitSignals: Array<() => void> = [];
  const nextWaitStarted = () => new Promise<void>(resolve => waitSignals.push(resolve));
  const paymentDone = new Promise<void>(resolve => { paymentFinished = resolve; });
  const app = createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/pay') { payments++; paymentFinished(); res.writeHead(200, { 'content-type': 'text/plain' }).end('ok'); return; }
    res.writeHead(200, { 'content-type': 'text/html' }).end('<button data-testid="pay" onclick="fetch(\'/pay\',{method:\'POST\'}).then(async r=>{await r.text();const result=document.querySelector(\'[data-testid=payment-result]\');result.textContent=\'Payment complete\';result.hidden=false})">Pay</button><p data-testid="payment-result" hidden></p><p data-testid="confirmation" hidden>Continue</p>');
  });
  const appPort = await listen(app), probe = createServer(), mcpPort = await listen(probe); await close(probe);
  const tokenEnv = `UMB_GUIDANCE_${process.pid}_${Date.now()}`, token = `guide-${process.pid}-${Date.now()}`; process.env[tokenEnv] = token;
  const config: Config = {
    version: 1,
    project: { id: `guidance-${process.pid}`, name: 'Guidance fixture', base_url: `http://127.0.0.1:${appPort}` },
    server: { host: '127.0.0.1', port: mcpPort, auth: { mode: 'token', token_env: tokenEnv } },
    browser: { headless: true, viewport: { width: 800, height: 600 }, allowed_origins: [] },
    application_auth: { mode: 'workflow', workflow_id: 'payment-flow' },
    artifacts: { directory: './.umb/artifacts', max_file_bytes: 1024, max_total_bytes: 100000, max_count: 50, max_age_days: 30 },
    security: { high_risk: [] },
    memory: { database: path.join(root, 'memory.sqlite'), persistent_learning_writes: false, trust_yaml_seeds: false },
    knowledge: { path: './knowledge' },
  };
  const store = new Store(config.memory.database, config.project.id), browser = new BrowserController(config, root);
  const studioOperatorCode = `studio-${process.pid}-${Date.now()}`;
  let stop: (() => Promise<void>) | undefined, client: Client | undefined, transport: StreamableHTTPClientTransport | undefined, operatorClient: Client | undefined, operatorTransport: StreamableHTTPClientTransport | undefined, pendingRun: Promise<any> | undefined, pendingBranchRun: Promise<any> | undefined;
  try {
    await writeFile(path.join(knowledge, 'payment-flow.yaml'), initialFlow);
    await writeFile(path.join(knowledge, 'branch-refresh-flow.yaml'), branchFlow);
    await reconcile(knowledge, store, testWriter(store));
    const configPath = path.join(root, 'umb.config.yaml'); await writeFile(configPath, stringify(config));
    const drafts = new StudioDraftManager({ projectRoot: root, configPath, knowledgeRoot: knowledge });
    const draft = await drafts.get();
    const draftSentinel = 'OPERATOR_DRAFT_NOTE_SHOULD_NOT_REACH_AGENT';
    const draftDoc = `schema_version: 1\nkind: workflow\nid: draft-only\nname: ${draftSentinel}\nsteps: [{id: draft-step, action: assert, condition: visible, target: {by: test_id, value: pay}}]\n`;
    const saved = await drafts.save({ base_revision: draft.source_revision, draft_revision: draft.draft_revision, changes: [{ path: 'knowledge/draft-only.yaml', content: draftDoc }] });
    assert.equal(saved.validation.valid, true);

    await browser.start(); await browser.navigate('/', 'load', 10000);
    const signalConfirmationWait = (condition: string, target: any) => {
      if (condition === 'visible' && target?.by === 'test_id' && target?.value === 'confirmation') waitSignals.shift()?.();
    };
    const originalWaitFor = browser.waitFor.bind(browser);
    (browser as any).waitFor = async (condition: string, target: any, timeoutMs: number) => {
      signalConfirmationWait(condition, target);
      return originalWaitFor(condition as any, target, timeoutMs);
    };
    const originalWaitForWorkflow = browser.waitForWorkflow.bind(browser);
    (browser as any).waitForWorkflow = async (condition: string, target: any, timeoutMs: number) => {
      signalConfirmationWait(condition, target);
      return originalWaitForWorkflow(condition as any, target, timeoutMs);
    };
    stop = await serve(config, store, browser, { knowledgeRoot: knowledge, projectRoot: root, configPath, idleTimeoutMs: 30000, studioRoot: path.resolve('dist/studio/browser'), studioOperatorCode });
    const base = `http://127.0.0.1:${mcpPort}/mcp`;
    const makeTransport = () => new StreamableHTTPClientTransport(new URL(base), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: async (input, init) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), accept: 'application/json, text/event-stream' } }),
    });
    transport = makeTransport(); client = new Client({ name: 'workflow-guidance-test', version: '1' }); await client.connect(transport); 
    operatorTransport = makeTransport(); operatorClient = new Client({ name: 'workflow-guidance-operator', version: '1' }); await operatorClient.connect(operatorTransport); 
    const call = async (name: string, args: Record<string, unknown>) => client!.callTool({ name, arguments: args }) as Promise<any>;
    const operatorCall = async (name: string, args: Record<string, unknown>) => operatorClient!.callTool({ name, arguments: args }) as Promise<any>;

    const beforeRuns = Number((store.db.prepare('SELECT count(*) count FROM runs').get() as any).count);
    const beforeActions = browser.actionSequence(100), beforeUrl = browser.page.url();
    const guidance = await call('workflow_guidance', { workflow_id: 'payment-flow', step_id: 'pay' });
    const candidate = guidance.structuredContent.data.candidates[0];
    assert.equal(candidate.workflow_id, 'payment-flow'); assert.equal(candidate.step_id, 'pay');
    assert.equal(candidate.next_action.action, 'click'); assert.equal(candidate.next_action.target.locator_by, 'test_id');
    assert.deepEqual(candidate.blocking_prerequisite.workflow_preconditions.map((item: any) => item.condition), ['visible']);
    assert(!JSON.stringify(guidance).includes(draftSentinel)); assert(!JSON.stringify(guidance).includes(operatorNoteSentinel),'human notes are not exposed as agent workflow guidance');
    const draftLookup = await call('workflow_guidance', { workflow_id: 'draft-only' });
    assert.deepEqual(draftLookup.structuredContent.data.candidates, []);
    assert.equal(Number((store.db.prepare('SELECT count(*) count FROM runs').get() as any).count), beforeRuns, 'guidance must not create a run or mutate memory');
    assert.deepEqual(browser.actionSequence(100), beforeActions, 'guidance must not change browser actions'); assert.equal(browser.page.url(), beforeUrl);

    const firstWaitStarted = nextWaitStarted();
    pendingRun = call('test_run_workflow', { workflow_id: 'payment-flow', environment: 'local', expected_revision: browser.revision });
    let runWaitTimer: NodeJS.Timeout | undefined;
    try { await Promise.race([
      firstWaitStarted,
      pendingRun!.then(result => { throw new Error(`Workflow ended before reaching its deterministic wait: ${JSON.stringify(result.structuredContent?.data ?? result)}`); }),
      new Promise<never>((_, reject) => { runWaitTimer = setTimeout(() => reject(new Error('Workflow did not reach the wait checkpoint within 10 seconds')), 10000); }),
    ]); } finally { if (runWaitTimer) clearTimeout(runWaitTimer); }
    await paymentDone; 
    const row = store.db.prepare("SELECT id FROM runs WHERE status='running' AND workflow_id=(SELECT id FROM nodes WHERE project_id=? AND environment=? AND canonical_key='payment-flow' AND type='workflow' LIMIT 1) ORDER BY created_at DESC LIMIT 1").get(store.projectId, store.memoryEnvironment) as any;
    const runId = row?.id, state = runId ? store.getWorkflowRunState(runId) : undefined;
    assert(runId && state?.state === 'executing' && state.checkpointStepId === 'wait-for-confirmation', 'runner must expose an in-flight wait after the payment action');
    assert.equal(payments, 1, 'the payment side effect must already have happened once before refresh'); 
    await writeFile(path.join(knowledge, 'payment-flow.yaml'), refreshedFlow); await reconcile(knowledge, store, testWriter(store)); 

    const activeGuidance = await operatorCall('workflow_guidance', { run_id: runId });
    assert.equal(activeGuidance.structuredContent.data.source, 'pinned_run_snapshot');
    assert.equal(activeGuidance.structuredContent.data.candidates[0].step_id, 'wait-for-confirmation');
    assert.equal(activeGuidance.structuredContent.data.candidates[0].trust, 'pinned_run');
    const revision = activeGuidance.structuredContent.data.run_revision;
    assert.equal(revision.in_flight_step_id, 'wait-for-confirmation'); assert.equal(revision.refresh_target_step_ids[0], 'assert-payment'); assert.equal(revision.newer_published_revision_available, true);
    const beforeBadRequest = store.getWorkflowRunState(runId);
    const missingCheckpoint = await operatorCall('test_workflow_refresh', { run_id: runId, checkpoint_step_id: '', expected_revision: revision.published_revision });
    assert.equal(missingCheckpoint.isError, true, 'a missing checkpoint must be rejected at the MCP boundary');
    const wrongCheckpoint = await operatorCall('test_workflow_refresh', { run_id: runId, checkpoint_step_id: 'missing-checkpoint', expected_revision: revision.published_revision });
    assert.equal(wrongCheckpoint.structuredContent.data.accepted, false); assert.equal(wrongCheckpoint.structuredContent.data.reason, 'checkpoint_unmapped');
    assert.equal(store.getWorkflowRunState(runId).state, beforeBadRequest.state, 'invalid checkpoint must not stage a refresh');
    const staged = await operatorCall('test_workflow_refresh', { run_id: runId, checkpoint_step_id: revision.refresh_target_step_ids[0], expected_revision: revision.published_revision });
    assert.equal(staged.structuredContent.data.accepted, true);
    assert.equal(staged.structuredContent.data.checkpoint_step_id, 'assert-payment', 'the MCP receipt names the requested future checkpoint');
    assert.equal(staged.structuredContent.data.applied, false, 'a queue receipt is not a claim that the workflow already refreshed');
    await browser.page.getByTestId('confirmation').evaluate((element: any) => { element.hidden = false; });

    const result = await pendingRun!; const data = result.structuredContent.data;
    assert.equal(data.status, 'passed', JSON.stringify(data));
    assert.deepEqual(data.step_attempts.filter((step: any) => !step.stepId.startsWith('__')).map((step: any) => step.stepId), ['pay', 'wait-for-confirmation', 'assert-payment', 'refreshed-check']);
    assert.equal(payments, 1, 'a successfully completed payment must never be replayed by refresh');
    assert.equal(data.actions.filter((action: any) => action.action === 'click').length, 1); assert(!JSON.stringify(data.actions).includes(operatorNoteSentinel),'human notes are not executable/action telemetry');
    const applied = await call('workflow_guidance', { run_id: runId });
    assert.deepEqual(applied.structuredContent.data.run_revision.last_refresh, { status: 'applied', checkpoint_step_id: 'assert-payment' });
    assert.equal(applied.structuredContent.data.candidates[0].step_id, 'refreshed-check');
    assert.equal(applied.structuredContent.data.candidates[0].pinned_revision, revision.published_revision);

    const completedRefresh = await call('test_workflow_refresh', { run_id: runId, checkpoint_step_id: 'assert-payment', expected_revision: revision.published_revision });
    assert.equal(completedRefresh.structuredContent.data.accepted, false); assert.equal(completedRefresh.structuredContent.data.reason, 'run_not_active');

    await browser.page.getByTestId('confirmation').evaluate((element: any) => { element.hidden = true; });
    const branchWaitStarted = nextWaitStarted();
    pendingBranchRun = call('test_run_workflow', { workflow_id: 'branch-refresh-flow', inputs: { invoiceId: 'INV-EXISTING' }, expected_revision: browser.revision });
    let branchWaitTimer: NodeJS.Timeout | undefined;
    try { await Promise.race([
      branchWaitStarted,
      pendingBranchRun.then(result => { throw new Error(`Branch workflow ended before its wait: ${JSON.stringify(result.structuredContent?.data ?? result)}`); }),
      new Promise<never>((_, reject) => { branchWaitTimer = setTimeout(() => reject(new Error('Branch workflow did not reach its wait within 10 seconds')), 10000); }),
    ]); } finally { if (branchWaitTimer) clearTimeout(branchWaitTimer); }
    const branchRow = store.db.prepare("SELECT id FROM runs WHERE status='running' AND workflow_id=(SELECT id FROM nodes WHERE project_id=? AND environment=? AND canonical_key='branch-refresh-flow' AND type='workflow' LIMIT 1) ORDER BY created_at DESC LIMIT 1").get(store.projectId, store.memoryEnvironment) as any;
    const branchRunId = branchRow?.id;
    assert(branchRunId && store.getWorkflowRunState(branchRunId).checkpointStepId === 'wait-for-confirmation');
    await writeFile(path.join(knowledge, 'branch-refresh-flow.yaml'), branchUpdatedFlow); await reconcile(knowledge, store, testWriter(store));
    const branchGuidance = await operatorCall('workflow_guidance', { run_id: branchRunId });
    const branchRevision = branchGuidance.structuredContent.data.run_revision;
    assert(branchRevision.refresh_target_step_ids.includes('create-invoice'), 'guidance offers a reachable future branch checkpoint');
    const branchRefresh = await operatorCall('test_workflow_refresh', { run_id: branchRunId, checkpoint_step_id: 'create-invoice', expected_revision: branchRevision.published_revision });
    assert.equal(branchRefresh.structuredContent.data.accepted, true); assert.equal(branchRefresh.structuredContent.data.applied, false);
    await browser.page.getByTestId('confirmation').evaluate((element: any) => { element.hidden = false; });
    const branchResult = await pendingBranchRun; const branchData = branchResult.structuredContent.data;
    assert.equal(branchData.status, 'passed', JSON.stringify(branchData));
    assert.deepEqual(branchData.step_attempts.filter((step: any) => !step.stepId.startsWith('__')).map((step: any) => step.stepId), ['wait-for-confirmation', 'invoice-choice', 'reuse-invoice']);
    const skippedRefresh = await call('workflow_guidance', { run_id: branchRunId });
    assert.deepEqual(skippedRefresh.structuredContent.data.run_revision.last_refresh, { status: 'not_applied', reason: 'run_ended_before_queued_checkpoint', checkpoint_step_id: 'create-invoice' });

    const workflowNode = store.currentYamlWorkflow('payment-flow') as any;
    const evidenceSentinel = 'PRIVATE_EVIDENCE_SHOULD_NOT_REACH_STUDIO';
    const blockedRun = store.createRun('studio-fixture', workflowNode.id, { operator_note: draftSentinel }, store.workflowSnapshotHash('payment-flow') ?? undefined);
    store.createWorkflowStepAttempt({ runId: blockedRun, stepId: 'assert-payment', ordinal: 1, attempt: 1, action: 'assert' });
    store.finishWorkflowStepAttempt({ runId: blockedRun, stepId: 'assert-payment', attempt: 1, status: 'failed', durationMs: 1, errorCode: 'assertion_failed' });
    store.addEvidence({ run_id: blockedRun, subject_node_id: workflowNode.id, kind: 'workflow', outcome: 'failed', metadata: { evidence: evidenceSentinel }, artifact_ref: '/private/artifact.png' });
    store.finishRun(blockedRun, 'failed');
    const studioOrigin = `http://127.0.0.1:${mcpPort}`;
    const login = await fetch(`${studioOrigin}/studio/api/session`, { method: 'POST', headers: { origin: studioOrigin, 'content-type': 'application/json' }, body: JSON.stringify({ operator_code: studioOperatorCode }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')?.split(';', 1)[0]; assert(cookie);
    const blockedResponse = await fetch(`${studioOrigin}/studio/api/workflow-runs`, { headers: { cookie } });
    assert.equal(blockedResponse.status, 200);
    const listed = await blockedResponse.json() as any;
    const blocked = listed.runs.find((item: any) => item.run_id === blockedRun);
    assert.equal(blocked.workflow_id, 'payment-flow'); assert.equal(blocked.step_id, 'assert-payment'); assert.equal(blocked.error_code, 'assertion_failed');
    assert(!JSON.stringify(listed).includes(evidenceSentinel)); assert(!JSON.stringify(listed).includes(draftSentinel)); assert(!JSON.stringify(listed).includes('/private/artifact.png'));
    assert.deepEqual(Object.keys(blocked).sort(), ['action', 'error_code', 'pinned_revision', 'run_id', 'status', 'step_id', 'workflow_id']);
    const studioBrowser = await chromium.launch({ headless: true, ...(process.env.UMB_CHROMIUM_PATH ? { executablePath: process.env.UMB_CHROMIUM_PATH } : {}) });
    try {
      const studioPage = await studioBrowser.newPage(); await studioPage.goto(`${studioOrigin}/studio/`);
      await studioPage.locator('#operator-code').fill(studioOperatorCode);
      await studioPage.getByRole('button', { name: /Open Studio/ }).click();
      await studioPage.getByRole('heading', { name: 'Flows' }).waitFor();
      const attention = studioPage.getByRole('button', { name: 'Open payment-flow, step assert-payment, run failed' });
      await attention.waitFor(); assert(!await attention.innerText().then(text => text.includes(evidenceSentinel)));
      await attention.click();
      await studioPage.getByRole('status').filter({ hasText: 'Opened payment-flow at step assert-payment' }).waitFor();
      const selectedStep = studioPage.locator('nav[aria-label="Accessible step list"] button.active');
      assert.match(await selectedStep.innerText(), /assert-payment/);
      assert(!await studioPage.locator('body').innerText().then(text => text.includes(evidenceSentinel)));
      assert(!await studioPage.locator('body').innerText().then(text => text.includes(draftSentinel)), 'operator notes remain separate from runtime guidance');
    } finally { await studioBrowser.close(); }
  } finally {
    delete process.env[tokenEnv]; await browser.page.getByTestId('confirmation').evaluate((element: any) => { element.hidden = false; }).catch(() => {}); await pendingRun?.catch(() => {}); await pendingBranchRun?.catch(() => {}); await client?.close().catch(() => {}); await transport?.close().catch(() => {}); await operatorClient?.close().catch(() => {}); await operatorTransport?.close().catch(() => {}); if (stop) await stop().catch(() => {}); await browser.close().catch(() => {}); store.close(); await close(app); await rm(root, { recursive: true, force: true });
  }
});
