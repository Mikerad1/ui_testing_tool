import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Store } from '../src/memory/store.js';
import { BrowserController } from '../src/browser/controller.js';
import { serve, type ServeProject } from '../src/mcp/server.js';
import type { QaExecutionBridge, QaExecutionReportItem } from '../src/qa/runtime.js';
import { QA_ENVIRONMENT, qaFixtureConfig, qaFixtureOverrides } from './fixtures/qa-mcp.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as { port: number }).port;
}

async function close(server: Server): Promise<void> {
  if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function waitForReview(call: (name: string, args: Record<string, unknown>) => Promise<any>, runId: string): Promise<any> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const response = await call('qa_status', { run_id: runId, environment_id: QA_ENVIRONMENT });
    const status = response.structuredContent.data.lifecycle.status;
    if (status === 'awaiting_review' || status === 'blocked' || status === 'cancelled') return response;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('QA generation did not finish before the fixture deadline.');
}

function approval(input: { runId: string; projectId: string; revision: string; scenario: any; includeAttestation: boolean }): Record<string, unknown> {
  const now = '2026-12-03T10:15:00.000Z';
  return {
    decision_id: 'qa21-explicit-approval',
    project: { project_id: input.projectId, environment_id: QA_ENVIRONMENT },
    generation_run_id: input.runId,
    scenario_set_revision: input.revision,
    scenario_revisions: [{ scenario_id: input.scenario.scenario_id, revision: input.scenario.revision, content_hash: input.scenario.content_hash }],
    selected_scenario_ids: [input.scenario.scenario_id],
    decision: 'approve_and_execute',
    feedback: [],
    rationale: 'The exact reviewed fixture scenario is approved.',
    confidence: 1,
    provenance: { method: 'human_authored', recorded_at: now, source_refs: input.scenario.source_refs },
    idempotency_key: 'qa21-approval-idempotency',
    decided_at: now,
    ...(input.includeAttestation ? { host_authorization: { source: 'authenticated_host', explicit_human_approval: true, authorization_id: 'qa21-host-authorization', authorized_at: now } } : {}),
  };
}

test('authenticated HTTP MCP runs the approved QA workflow before handing off to existing browser assertions', { timeout: 90_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-qa21-http-'));
  const app = createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Checkout fixture</title><h1>Checkout complete</h1>'));
  const appPort = await listen(app);
  const mcpPort = await freePort();
  const tokenEnv = `UMB_QA21_HTTP_TOKEN_${process.pid}_${Date.now()}`;
  const token = `qa21-auth-${Date.now()}`;
  const priorToken = process.env[tokenEnv];
  process.env[tokenEnv] = token;
  const config = qaFixtureConfig(root, 'qa21-http', appPort, mcpPort, tokenEnv);
  const store = new Store(':memory:', config.project.id, QA_ENVIRONMENT);
  const initialNodeCount = store.stats().nodes;
  const browser = new BrowserController(config, root);
  let navigationCount = 0;
  const originalNavigate = browser.navigate.bind(browser);
  browser.navigate = async (...args: Parameters<BrowserController['navigate']>) => {
    navigationCount += 1;
    return originalNavigate(...args);
  };
  let approvedScenarioIds: string[] = [];
  let reportItems: QaExecutionReportItem[] = [];
  const bridge: QaExecutionBridge = {
    prepare: ({ manifest }) => {
      approvedScenarioIds = [...manifest.decision.selected_scenario_ids];
      return { handoff_id: 'qa21-fixture-handoff' };
    },
    report: () => reportItems,
  };
  let stop: (() => Promise<void>) | undefined;
  let transport: StreamableHTTPClientTransport | undefined;
  let client: Client | undefined;
  try {
    await mkdir(path.join(root, '.umb'), { recursive: true });
    await browser.start();
    stop = await serve(config, store, browser, { projectRoot: root, knowledgeRoot: config.knowledge.path, qaRuntimeOverrides: qaFixtureOverrides({ bridge }), qaProfile: 'legacy' });
    const endpoint = `http://127.0.0.1:${mcpPort}/mcp`;
    const unauthorized = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
    assert.equal(unauthorized.status, 401, 'HTTP fixture requires the configured Bearer token');
    transport = new StreamableHTTPClientTransport(new URL(endpoint), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: async (input, init) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), accept: 'application/json, text/event-stream' } }),
    });
    client = new Client({ name: 'qa21-http-fixture', version: '1.0.0' });
    await client.connect(transport);
    const call = (name: string, args: Record<string, unknown> = {}) => client!.callTool({ name, arguments: args }) as Promise<any>;
    const tools = await client.listTools();
    for (const name of ['qa_start', 'qa_status', 'qa_result', 'qa_scenario_page', 'qa_cancel', 'qa_review', 'qa_export', 'qa_report']) {
      assert(tools.tools.some(tool => tool.name === name), `${name} is registered for this QA-enabled project`);
    }

    const invalidKey = await call('qa_start', { issue_key: 'demo-1', environment_id: QA_ENVIRONMENT, idempotency_key: 'bad-key', requested_at: '2026-12-03T10:00:00.000Z' });
    assert.equal(invalidKey.isError, true, 'lowercase and inexact Jira keys are rejected by the adapter-local MCP schema');
    const args = { issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, environment_id: QA_ENVIRONMENT, idempotency_key: 'qa21-start-key', requested_at: '2026-12-03T10:00:00.000Z', max_scenarios: 5, max_evidence_chunks: 10 };
    const started = await call('qa_start', args);
    assert.equal(started.structuredContent.data.lifecycle.status, 'generating', 'start returns without awaiting generation');
    const duplicate = await call('qa_start', args);
    assert.equal(duplicate.structuredContent.data.run_id, started.structuredContent.data.run_id);
    assert.equal(duplicate.structuredContent.data.created, false);
    const conflict = await call('qa_start', { ...args, issue_key: 'DEMO-2' });
    assert.equal(conflict.isError, true, 'reusing the idempotency key for different input fails');

    const runId = started.structuredContent.data.run_id as string;
    const ready = await waitForReview(call, runId);
    assert.equal(ready.structuredContent.data.lifecycle.status, 'awaiting_review');
    const result = await call('qa_result', { run_id: runId, environment_id: QA_ENVIRONMENT, page_size: 1 });
    const summary = result.structuredContent.data;
    assert.equal(summary.scenarios.length, 1);
    assert.equal('evidence' in summary, false, 'bounded QA summaries never expose raw context packs');
    const scenarioId = summary.scenarios[0].scenario_id as string;
    const detail = await call('qa_scenario_page', { run_id: runId, environment_id: QA_ENVIRONMENT, scenario_ids: [scenarioId], page_size: 1 });
    const scenario = detail.structuredContent.data.scenarios[0];
    assert.equal(detail.structuredContent.data.scenario_set_revision, 'fixture-revision-1');

    const missingAttestation = await call('qa_review', { run_id: runId, environment_id: QA_ENVIRONMENT, decision: approval({ runId, projectId: config.project.id, revision: detail.structuredContent.data.scenario_set_revision, scenario, includeAttestation: false }) });
    assert.equal(missingAttestation.isError, true, 'the schema rejects an approval without the authenticated host attestation');
    assert.equal(navigationCount, 0, 'QA generation and review validation do not navigate or run browser actions before approval');

    const approved = await call('qa_review', { run_id: runId, environment_id: QA_ENVIRONMENT, decision: approval({ runId, projectId: config.project.id, revision: detail.structuredContent.data.scenario_set_revision, scenario, includeAttestation: true }) });
    assert.equal(approved.structuredContent.data.handoff.handoff_id, 'qa21-fixture-handoff');
    assert.deepEqual(approvedScenarioIds, [scenarioId]);
    assert.equal(navigationCount, 0, 'QA-19 preparation returns a handoff and does not start a second browser runner');

    const navigated = await call('browser_navigate', { url: config.project.base_url, wait_until: 'domcontentloaded' });
    assert.equal(navigated.structuredContent.ok, true, 'the host continues with UMB browser tools after approval');
    const assertion = await call('test_assert', { condition: 'text', target: { by: 'text', value: 'Checkout complete' }, expected: 'Checkout complete', match: 'exact' });
    assert.equal(assertion.structuredContent.data.status, 'PASS');
    const assertionRef = assertion.structuredContent.data.evidence_refs[0];
    reportItems = [{ scenario_id: scenarioId, status: 'passed', summary: 'Existing UMB text assertion passed.', evidence_refs: [{ run_id: assertionRef.run_id, evidence_id: assertionRef.evidence_id }] }];
    const finalReport = await call('qa_report', { run_id: runId, environment_id: QA_ENVIRONMENT });
    assert.equal(finalReport.structuredContent.data.scenarios[0].status, 'passed');
    assert.equal(finalReport.structuredContent.data.scenarios[0].evidence_refs[0].evidence_id, assertionRef.evidence_id);
    assert.equal(store.stats().nodes, initialNodeCount, 'generation and execution handoff do not write persistent learning nodes');
  } finally {
    await client?.close().catch(() => undefined);
    await transport?.close().catch(() => undefined);
    if (stop) await stop();
    await browser.close();
    store.close();
    await close(app);
    if (priorToken === undefined) delete process.env[tokenEnv]; else process.env[tokenEnv] = priorToken;
    await rm(root, { recursive: true, force: true });
  }
});

test('stdio MCP fixture exposes the same QA tools and completes an asynchronous provider-backed start', { timeout: 45_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-qa21-stdio-'));
  const childFixture = path.join(repo, 'tests/fixtures/qa-mcp-stdio-server.ts');
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx/esm', childFixture, root], cwd: repo, env: process.env, stderr: 'pipe' });
  const client = new Client({ name: 'qa21-stdio-fixture', version: '1.0.0' });
  let stderr = '';
  let childExit = '';
  let phase = 'connect';
  transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
  const originalStart = transport.start.bind(transport);
  transport.start = async () => {
    await originalStart();
    (transport as any)._process?.once('exit', (code: number | null, signal: NodeJS.Signals | null) => { childExit = `exit=${code} signal=${signal}`; });
  };
  try {
    await client.connect(transport);
    phase = 'list tools';
    const listed = await client.listTools();
    for (const name of ['qa_start', 'qa_status', 'qa_result', 'qa_validate', 'qa_cancel', 'qa_review', 'qa_execution_start', 'qa_execution_record', 'qa_export', 'qa_report', 'qa_publish_report', 'qa_xray_create_tests']) {
      assert(listed.tools.some(tool => tool.name === name), `${name} is registered over stdio`);
    }
    const args = { issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, request_id: 'stdio-start-key' };
    phase = 'start run';
    const started = await client.callTool({ name: 'qa_start', arguments: args }) as any;
    assert.equal(started.structuredContent.data.lifecycle.status, 'generating');
    const duplicate = await client.callTool({ name: 'qa_start', arguments: args }) as any;
    assert.equal(duplicate.structuredContent.data.run_id, started.structuredContent.data.run_id);
    let status: any;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      phase = 'poll status';
      status = await client.callTool({ name: 'qa_status', arguments: { run_id: started.structuredContent.data.run_id } }) as any;
      if (status.structuredContent.data.lifecycle.status !== 'generating') break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(status.structuredContent.data.lifecycle.status, 'awaiting_generation');
    assert.equal(JSON.stringify(status).includes('acceptanceCriteria'), false);
  } catch (error) {
    throw new Error(`stdio MCP fixture failed during ${phase}: ${error instanceof Error ? error.message : String(error)}${childExit ? `; child ${childExit}` : ''}${stderr ? `; child stderr: ${stderr}` : ''}`, { cause: error });
  } finally {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('multi-project QA runtime derives identity from selection and isolates enabled and disabled projects', { timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-qa21-isolation-'));
  const roots = ['project-a', 'project-b', 'project-disabled'].map(name => path.join(root, name));
  await Promise.all(roots.map(projectRoot => mkdir(path.join(projectRoot, 'knowledge'), { recursive: true })));
  const mcpPort = await freePort();
  const tokenEnv = `UMB_QA21_ISOLATION_TOKEN_${process.pid}_${Date.now()}`;
  const token = `qa21-isolation-${Date.now()}`;
  const priorToken = process.env[tokenEnv];
  process.env[tokenEnv] = token;
  const configA = qaFixtureConfig(roots[0]!, 'qa21-project-a', 9123, mcpPort, tokenEnv);
  const configB = qaFixtureConfig(roots[1]!, 'qa21-project-b', 9124, mcpPort, tokenEnv);
  const configDisabled = qaFixtureConfig(roots[2]!, 'qa21-project-disabled', 9125, mcpPort, tokenEnv);
  configDisabled.qa = { ...configDisabled.qa!, enabled: false };
  const storeA = new Store(':memory:', configA.project.id, QA_ENVIRONMENT);
  const storeB = new Store(':memory:', configB.project.id, QA_ENVIRONMENT);
  const storeDisabled = new Store(':memory:', configDisabled.project.id, QA_ENVIRONMENT);
  const browserStub = () => ({ start: async () => undefined, close: async () => undefined, revision: 0 }) as unknown as BrowserController;
  const projects: ServeProject[] = [
    { config: configA, store: storeA, projectRoot: roots[0]!, knowledgeRoot: configA.knowledge.path, createBrowser: browserStub },
    { config: configB, store: storeB, projectRoot: roots[1]!, knowledgeRoot: configB.knowledge.path, createBrowser: browserStub },
    { config: configDisabled, store: storeDisabled, projectRoot: roots[2]!, knowledgeRoot: configDisabled.knowledge.path, createBrowser: browserStub },
  ];
  const stop = await serve(configA, storeA, browserStub(), { projects, qaRuntimeOverrides: () => qaFixtureOverrides(), qaProfile: 'legacy' });
  let transport: StreamableHTTPClientTransport | undefined;
  let client: Client | undefined;
  try {
    transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
    client = new Client({ name: 'qa21-isolation-fixture', version: '1.0.0' });
    await client.connect(transport);
    const call = (name: string, args: Record<string, unknown> = {}) => client!.callTool({ name, arguments: args }) as Promise<any>;
    const projectsList = await call('project_list');
    assert.deepEqual(projectsList.structuredContent.data.map((project: any) => project.project_id), ['qa21-project-a', 'qa21-project-b', 'qa21-project-disabled']);
    await call('project_select', { project_id: configA.project.id });
    const args = { issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, environment_id: QA_ENVIRONMENT, idempotency_key: 'same-project-scoped-key', requested_at: '2026-12-03T10:00:00.000Z' };
    const runA = await call('qa_start', args);
    await waitForReview(call, runA.structuredContent.data.run_id);
    await call('project_select', { project_id: configB.project.id });
    const foreign = await call('qa_status', { run_id: runA.structuredContent.data.run_id, environment_id: QA_ENVIRONMENT });
    assert.equal(foreign.isError, true, 'another project store cannot read project A run IDs');
    const runB = await call('qa_start', args);
    assert.equal(runB.structuredContent.data.created, true, 'the same idempotency key is independent in project B');
    assert.notEqual(runB.structuredContent.data.run_id, runA.structuredContent.data.run_id);
    assert.equal(runB.structuredContent.data.project.project_id, configB.project.id, 'identity comes from the selected MCP project');
    await call('project_select', { project_id: configDisabled.project.id });
    const disabled = await call('qa_start', args);
    assert.equal(disabled.isError, true, 'a selected QA-disabled project has no QA runtime');
    assert.equal(disabled.structuredContent.error.code, 'invalid_state');
  } finally {
    await client?.close().catch(() => undefined);
    await transport?.close().catch(() => undefined);
    await stop();
    storeA.close();
    storeB.close();
    storeDisabled.close();
    if (priorToken === undefined) delete process.env[tokenEnv]; else process.env[tokenEnv] = priorToken;
    await rm(root, { recursive: true, force: true });
  }
});
