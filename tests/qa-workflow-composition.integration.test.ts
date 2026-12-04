import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store } from '../src/memory/store.js';
import { BrowserController } from '../src/browser/controller.js';
import { serve } from '../src/mcp/server.js';
import { QA_REPORT_PUBLICATION_OPERATION } from '../src/qa/jira-report-publisher.js';
import { qaFixtureConfig, qaFixtureOverrides, QA_ENVIRONMENT } from './fixtures/qa-mcp.js';

const MERGE_SHA = 'a'.repeat(40);
const SOURCE_SHA = 'b'.repeat(40);
const BASE_SHA = 'c'.repeat(40);
const SECOND_MERGE_SHA = 'd'.repeat(40);
const SECOND_SOURCE_SHA = 'e'.repeat(40);

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as { port: number }).port;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  return listen(probe).then(async port => { await close(probe); return port; });
}

async function close(server: Server): Promise<void> {
  if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function issue(key: string): unknown {
  const isPrimary = key === 'DEMO-1';
  return {
    id: isPrimary ? '10001' : '10002',
    key,
    fields: {
      summary: isPrimary ? 'Checkout confirmation' : 'Parent checkout story',
      description: isPrimary ? null : 'Parent context for checkout confirmation.',
      customfield_10000: isPrimary ? 'A valid checkout displays its confirmation.' : null,
      issuetype: { id: '1', name: 'Story' },
      status: { id: '100', name: 'Done' },
      created: '2026-01-01T00:00:00.000+0000',
      updated: '2026-01-02T00:00:00.000+0000',
      resolutiondate: null,
      parent: isPrimary ? { id: '10002', key: 'DEMO-2', fields: { summary: 'Parent checkout story' } } : null,
      subtasks: [],
      issuelinks: [],
    },
  };
}

function providerFetch(state: { issueReads: string[]; adoReads: string[]; writes: number }): typeof fetch {
  const pullRequest = {
    pullRequestId: 71,
    title: 'DEMO-1: show completed checkout confirmation',
    description: 'Implements the exact Jira requirement DEMO-1.',
    sourceRefName: 'refs/heads/DEMO-1-confirmation',
    targetRefName: 'refs/heads/main',
    status: 'completed',
    mergeStatus: 'succeeded',
    lastMergeCommit: { commitId: MERGE_SHA },
    lastMergeSourceCommit: { commitId: SOURCE_SHA },
    lastMergeTargetCommit: { commitId: BASE_SHA },
    commits: [],
  };
  const secondPullRequest = {
    ...pullRequest,
    pullRequestId: 72,
    title: 'DEMO-1: add checkout confirmation regression coverage',
    description: 'Adds the exact Jira requirement DEMO-1 to another merged change.',
    sourceRefName: 'refs/heads/DEMO-1-confirmation-regression',
    lastMergeCommit: { commitId: SECOND_MERGE_SHA },
    lastMergeSourceCommit: { commitId: SECOND_SOURCE_SHA },
  };
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href);
    const pathname = decodeURIComponent(url.pathname);
    if (url.hostname === 'jira.example.atlassian.net') {
      const issueMatch = pathname.match(/\/rest\/api\/3\/issue\/(DEMO-[12])$/u);
      if (issueMatch) {
        state.issueReads.push(issueMatch[1]!);
        return json(issue(issueMatch[1]!));
      }
      if (/\/rest\/api\/3\/issue\/DEMO-1\/comment$/u.test(pathname) && init?.method === 'POST') {
        state.writes += 1;
        return json({ id: 'fixture-comment-1' });
      }
      if (/\/rest\/api\/3\/issue\/DEMO-1\/comment$/u.test(pathname)) return json({ startAt: 0, total: 0, comments: [] });
      return json({ message: 'fixture Jira route not found' }, 404);
    }
    if (url.hostname === 'dev.azure.com') {
      state.adoReads.push(pathname);
      if (/\/pullrequests$/u.test(pathname)) return json({ value: [{ pullRequestId: 71, title: pullRequest.title }, { pullRequestId: 72, title: secondPullRequest.title }] });
      if (/\/pullrequests\/(71|72)$/u.test(pathname)) return json(pathname.endsWith('/72') ? secondPullRequest : pullRequest);
      if (pathname.endsWith(`/commits/${MERGE_SHA}`)) return json({ commitId: MERGE_SHA });
      if (pathname.endsWith(`/commits/${SECOND_MERGE_SHA}`)) return json({ commitId: SECOND_MERGE_SHA });
      if (/\/pullrequests\/(71|72)\/iterations$/u.test(pathname)) return json({ value: [{ id: 1, commonRefCommit: { commitId: BASE_SHA } }] });
      if (pathname.endsWith('/pullrequests/71/iterations/1/changes')) return json({ changeEntries: [{ changeType: 'add', item: { path: '/src/checkout.ts' } }] });
      if (pathname.endsWith('/pullrequests/72/iterations/1/changes')) return json({ changeEntries: [{ changeType: 'edit', item: { path: '/src/confirmation.ts' } }] });
      if (pathname.endsWith('/items')) return json({ contentMetadata: { isBinary: false }, content: `if (checkoutValid) return 'Checkout complete';` });
      if (/\/pullrequests\/(71|72)\/threads$/u.test(pathname)) return json({ value: [] });
      return json({ message: 'fixture Azure DevOps route not found' }, 404);
    }
    throw new Error(`Unexpected fixture request origin: ${url.origin}`);
  }) as typeof fetch;
}

async function waitForStatus(call: (name: string, args: Record<string, unknown>) => Promise<any>, runId: string, expected: string): Promise<any> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const response = await call('qa_status', { run_id: runId });
    const status = response.structuredContent.data.lifecycle.generation_status;
    if (status === expected) return response;
    if (status === 'blocked' || status === 'cancelled' || status === 'rejected') {
      throw new Error(`QA workflow stopped at ${status}: ${response.structuredContent.data.summary}`);
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`QA generation did not reach ${expected} before the fixture deadline.`);
}

test('default HTTP composition collects Jira and ADO evidence, revises, approves, records browser evidence, and reports safely', { timeout: 90_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-qa-composition-'));
  const app = createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Checkout fixture</title><h1>Checkout complete</h1>'));
  const appPort = await listen(app);
  const mcpPort = await freePort();
  const tokenEnv = `UMB_QA_COMPOSITION_TOKEN_${process.pid}_${Date.now()}`;
  const token = `qa-composition-${randomUUID()}`;
  const previousToken = process.env[tokenEnv];
  process.env[tokenEnv] = token;
  const config = qaFixtureConfig(root, 'qa-composition-http', appPort, mcpPort, tokenEnv);
  const store = new Store(':memory:', config.project.id, QA_ENVIRONMENT);
  const browser = new BrowserController(config, root);
  const state = { issueReads: [] as string[], adoReads: [] as string[], writes: 0 };
  const generation = qaFixtureOverrides().generation!;
  const environment = { ...process.env, JIRA_EMAIL: 'qa-fixture@example.test', QA_FIXTURE_JIRA_TOKEN: 'fixture-jira-token', QA_FIXTURE_ADO_TOKEN: 'fixture-ado-token' };
  let explicitExecutionApproval = false;
  let cancelNextElicitation = false;
  const elicitationMessages: string[] = [];
  let stop: (() => Promise<void>) | undefined;
  let transport: StreamableHTTPClientTransport | undefined;
  let client: Client | undefined;
  try {
    await mkdir(path.join(root, '.umb'), { recursive: true });
    await browser.start();
    stop = await serve(config, store, browser, {
      projectRoot: root,
      knowledgeRoot: config.knowledge.path,
      qaRuntimeOverrides: { fetch: providerFetch(state), environment, generation },
    });
    const endpoint = `http://127.0.0.1:${mcpPort}/mcp`;
    transport = new StreamableHTTPClientTransport(new URL(endpoint), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: async (input, init) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), accept: 'application/json, text/event-stream' } }),
    });
    client = new Client({ name: 'qa-default-composition-fixture', version: '1.0.0' }, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler(ElicitRequestSchema, async request => {
      elicitationMessages.push(request.params.message);
      if (cancelNextElicitation) {
        cancelNextElicitation = false;
        return { action: 'cancel' };
      }
      if (request.params.message.includes('Decision: approve_and_execute') && !explicitExecutionApproval) return { action: 'decline' };
      return { action: 'accept', content: { approved: true } };
    });
    await client.connect(transport);
    const call = (name: string, args: Record<string, unknown> = {}) => client!.callTool({ name, arguments: args }) as Promise<any>;
    const toolNames = new Set((await client.listTools()).tools.map(tool => tool.name));
    for (const name of ['qa_start', 'qa_status', 'qa_result', 'qa_review', 'qa_execution_start', 'qa_execution_record', 'qa_report', 'qa_export', 'qa_publish_report', 'browser_navigate', 'test_assert']) {
      assert(toolNames.has(name), `${name} is exposed by the normal QA-enabled server composition`);
    }

    const started = await call('qa_start', { issue_key: 'DEMO-1', request_id: 'default-composition-start' });
    assert.notEqual(started.structuredContent.data.lifecycle.generation_status, 'blocked');
    const duplicate = await call('qa_start', { issue_key: 'DEMO-1', request_id: 'default-composition-start' });
    assert.equal(duplicate.structuredContent.data.run_id, started.structuredContent.data.run_id);
    assert.equal(duplicate.structuredContent.data.created, false);
    const runId = started.structuredContent.data.run_id as string;
    await waitForStatus(call, runId, 'awaiting_review');
    const initialSummary = await call('qa_result', { run_id: runId, section: 'summary' });
    assert.equal(initialSummary.structuredContent.data.result.context_budget.status, 'complete');
    assert.equal(initialSummary.structuredContent.data.result.context_budget.batch_count, 1);
    assert(initialSummary.structuredContent.data.result.token_usage.context_input_tokens > 0, 'the compact workflow result retains the context budget accounting');
    assert.equal(initialSummary.structuredContent.data.result.references.filter((reference: any) => reference.kind === 'implementation').length, 2, 'both verified merged PR revisions are preserved through the normal collector');
    assert(!JSON.stringify(initialSummary.structuredContent.data).includes('Checkout complete'), 'the summary never returns raw context evidence');
    assert(state.issueReads.includes('DEMO-1'), 'Jira was read for the exact supplied key');
    assert(state.issueReads.includes('DEMO-2'), 'the default linked-context component read the linked Jira parent');
    assert(state.adoReads.some(value => value.includes('/pullrequests/71/iterations/1/changes')), 'the configured ADO provider supplied changed files');
    assert(state.adoReads.some(value => value.includes('/pullrequests/72/iterations/1/changes')), 'the collector preserved changed-code evidence from the second verified merged PR');
    assert(state.adoReads.some(value => value.endsWith('/items')), 'the provider read immutable content at the merge revision');

    cancelNextElicitation = true;
    const cancelledEvidenceRead = await call('qa_result', { run_id: runId, section: 'evidence', limit: 10 });
    assert.equal(cancelledEvidenceRead.structuredContent.error.code, 'unauthorized', 'cancelling the MCP consent prompt denies the read');
    const evidencePage = await call('qa_result', { run_id: runId, section: 'evidence', limit: 10 });
    assert.equal(evidencePage.structuredContent.data.section, 'evidence');
    assert(evidencePage.structuredContent.data.evidence.some((item: any) => item.excerpt.includes('Checkout complete')), 'bounded context includes evidence from the implementation diff');
    assert(evidencePage.structuredContent.data.evidence.some((item: any) => item.excerpt.includes('Parent checkout story')), 'bounded context includes the linked Jira parent');
    const initial = await call('qa_result', { run_id: runId, section: 'scenario_details', limit: 10 });
    const scenario = initial.structuredContent.data.scenario_details[0];
    const initialRevision = initial.structuredContent.data.scenario_set_revision;
    assert(scenario.steps.length > 0, 'the generated scenario passed schema and BDD validation');
    assert(scenario.source_refs.some((reference: any) => reference.source_type === 'implementation'), 'generated scenarios retain the collected implementation source');

    const revisionRequest = {
      run_id: runId,
      revision: initialRevision,
      decision: 'request_changes',
      scenario_ids: [scenario.scenario_id],
      feedback: [{ scenario_id: scenario.scenario_id, requirement_id: scenario.requirement_ids[0], comment: 'Make the confirmation assertion explicit.' }],
      request_id: 'default-composition-revision',
    };
    const requested = await call('qa_review', revisionRequest);
    assert.equal(requested.structuredContent.data.lifecycle.generation_status, 'revising');
    const requestedAgain = await call('qa_review', revisionRequest);
    assert.equal(requestedAgain.structuredContent.data.created, false, 'review retries return the durable decision without replaying revision work');
    await waitForStatus(call, runId, 'awaiting_review');
    const revisedPage = await call('qa_result', { run_id: runId, section: 'scenario_details', limit: 10 });
    const revisedScenario = revisedPage.structuredContent.data.scenario_details[0];
    const revisedRevision = revisedPage.structuredContent.data.scenario_set_revision;
    assert.notEqual(revisedRevision, initialRevision);
    assert.equal(revisedScenario.revision, scenario.revision + 1);
    assert.match(revisedScenario.title, /revised/u);

    const approval = { run_id: runId, revision: revisedRevision, decision: 'approve_and_execute', scenario_ids: [revisedScenario.scenario_id], request_id: 'default-composition-approval' };
    const denied = await call('qa_review', approval);
    assert.equal(denied.isError, true, 'approval fails while the trusted host has not attested to explicit user approval');
    assert.equal(denied.structuredContent.error.code, 'unauthorized');
    explicitExecutionApproval = true;
    const approved = await call('qa_review', approval);
    assert.equal(approved.structuredContent.data.lifecycle.generation_status, 'approved_for_execution');
    const approvedAgain = await call('qa_review', approval);
    assert.equal(approvedAgain.structuredContent.data.created, false);
    const claimArgs = { run_id: runId, revision: revisedRevision, request_id: 'default-composition-claim' };
    const claim = await call('qa_execution_start', claimArgs);
    assert.equal(claim.structuredContent.data.created, true);
    assert.deepEqual(claim.structuredContent.data.approved_scenario_ids, [revisedScenario.scenario_id]);
    const claimRetry = await call('qa_execution_start', claimArgs);
    assert.equal(claimRetry.structuredContent.data.created, false, 'a repeated handoff request cannot replay browser work');
    assert.equal(claimRetry.structuredContent.data.execution_id, claim.structuredContent.data.execution_id);

    const navigation = await call('browser_navigate', { url: config.project.base_url, wait_until: 'domcontentloaded' });
    assert.equal(navigation.structuredContent.ok, true, 'the existing browser tool performs the authorized host handoff');
    const assertion = await call('test_assert', { condition: 'text', target: { by: 'text', value: 'Checkout complete' }, expected: 'Checkout complete', match: 'exact' });
    assert.equal(assertion.structuredContent.data.status, 'PASS');
    const assertionRef = assertion.structuredContent.data.evidence_refs[0] as { run_id: string; evidence_id: string };
    const assertionReport = store.getRunReport(assertionRef.run_id) as { run: { created_at: string }; evidence: Array<{ id: string; kind: string }> };
    const evidence = assertionReport.evidence.find(item => item.id === assertionRef.evidence_id);
    assert(evidence && evidence.kind === 'assertion');
    const projectIdentity = { project_id: config.project.id, environment_id: QA_ENVIRONMENT };
    const revision = `${assertionReport.run.created_at}:${assertionRef.evidence_id}`;
    const evidenceRefs = (projectId = config.project.id) => (['run', 'assertion', 'evidence'] as const).map(kind => ({
      kind,
      reference_id: kind === 'run' ? assertionRef.run_id : assertionRef.evidence_id,
      project: { project_id: projectId, environment_id: QA_ENVIRONMENT },
      revision,
      validated_at: new Date().toISOString(),
      validated_by: 'umb-mcp',
    }));
    const recordArgs = { run_id: runId, execution_id: claim.structuredContent.data.execution_id, scenario_id: revisedScenario.scenario_id, outcome: 'passed', request_id: 'default-composition-record' };
    const missingEvidence = await call('qa_execution_record', recordArgs);
    assert.equal(missingEvidence.isError, true, 'PASS cannot be recorded without a live UMB assertion');
    const wrongProject = await call('qa_execution_record', { ...recordArgs, evidence_refs: evidenceRefs('another-project') });
    assert.equal(wrongProject.structuredContent.error.code, 'environment_mismatch');
    const recorded = await call('qa_execution_record', { ...recordArgs, evidence_refs: evidenceRefs() });
    assert.equal(recorded.structuredContent.data.outcome, 'passed');
    const recordedRetry = await call('qa_execution_record', { ...recordArgs, evidence_refs: evidenceRefs() });
    assert.equal(recordedRetry.structuredContent.data.created, false);

    const report = await call('qa_report', { run_id: runId, limit: 1 });
    assert.equal(report.structuredContent.data.scenarios[0].status, 'passed');
    assert.equal(report.structuredContent.data.scenarios[0].evidence_count, 3);
    assert.equal(report.structuredContent.data.context_budget.batch_count, 1);
    assert(report.structuredContent.data.token_usage.context_input_tokens > 0, 'the read-only report retains context and provider token details');
    const exported = await call('qa_export', { run_id: runId });
    assert.equal(exported.structuredContent.data.artifact_refs.length, 3);
    assert.deepEqual(new Set(exported.structuredContent.data.artifact_refs.map((item: any) => item.format)), new Set(['markdown', 'json', 'gherkin']));
    for (const artifact of exported.structuredContent.data.artifact_refs) {
      const absolute = path.join(root, artifact.path);
      const body = await readFile(absolute, 'utf8');
      assert(body.length > 0);
      assert.equal(Buffer.byteLength(body, 'utf8'), artifact.byte_length);
      if (artifact.format === 'json') {
        const exportedReport = JSON.parse(body);
        assert.equal(exportedReport.context_budget.batch_count, 1);
        assert.equal(exportedReport.token_usage.context_input_tokens, initialSummary.structuredContent.data.result.token_usage.context_input_tokens);
      }
    }
    const exportedAgain = await call('qa_export', { run_id: runId });
    assert.equal(exportedAgain.structuredContent.data.reused, true);
    const firstArtifactPath = path.join(root, exported.structuredContent.data.artifact_refs[0].path);
    const originalContent = await readFile(firstArtifactPath, 'utf8');
    await writeFile(firstArtifactPath, `${originalContent}\nlocal modification\n`);
    const noOverwrite = await call('qa_export', { run_id: runId });
    assert.equal(noOverwrite.isError, true, 'changed local files are not silently overwritten');
    assert.equal(noOverwrite.structuredContent.error.code, 'conflict');
    const explicitOverwrite = await call('qa_export', { run_id: runId, overwrite: true });
    assert.equal(explicitOverwrite.structuredContent.data.reused, false);

    const site = 'https://jira.example.atlassian.net';
    const dryRun = await call('qa_publish_report', { run_id: runId, issue_key: 'DEMO-1', site });
    assert(dryRun.structuredContent.data, JSON.stringify(dryRun.structuredContent));
    assert.equal(dryRun.structuredContent.data.status, 'dry_run', JSON.stringify(dryRun.structuredContent));
    assert.equal(state.writes, 0, 'publication defaults to dry-run and makes no Jira write');
    const published = await call('qa_publish_report', { run_id: runId, issue_key: 'DEMO-1', site, write: true });
    assert.equal(published.structuredContent.data.status, 'published');
    assert.equal(state.writes, 1, 'the fixture observed exactly one authorized Jira comment write');
    assert(elicitationMessages.some(message => message.includes('Jira issue: DEMO-1') && message.includes(`Jira site: ${site}`) && message.includes(`Operation: ${QA_REPORT_PUBLICATION_OPERATION}`)), 'publication confirmation names the exact issue, site, and operation');
    assert(elicitationMessages.some(message => message.includes(`Project: ${config.project.id}`) && message.includes(`Environment: ${QA_ENVIRONMENT}`) && message.includes(`Run: ${runId}`)), 'confirmations identify the project, environment, and run');
    assert.deepEqual(projectIdentity, approved.structuredContent.data.project);
  } finally {
    await client?.close().catch(() => undefined);
    await transport?.close().catch(() => undefined);
    if (stop) await stop();
    await browser.close();
    store.close();
    await close(app);
    if (previousToken === undefined) delete process.env[tokenEnv]; else process.env[tokenEnv] = previousToken;
    await rm(root, { recursive: true, force: true });
  }
});
