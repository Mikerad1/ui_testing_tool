import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store } from '../src/memory/store.js';
import { BrowserController } from '../src/browser/controller.js';
import { serve } from '../src/mcp/server.js';
import { QA_REPORT_PUBLICATION_OPERATION } from '../src/qa/jira-report-publisher.js';
import { qaFixtureConfig, QA_ENVIRONMENT } from './fixtures/qa-mcp.js';
import { qaCompositionProviderFetch } from './fixtures/qa-composition-provider.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

function hostScenario(requirement: any, index: number, evidenceIds: string[] = [], suffix = '') {
  const scenarioId = `host-scenario-${index + 1}`;
  const requirementId = requirement.requirement_id as string;
  return {
    scenario_id: scenarioId,
    title: `Verify ${requirement.title}${suffix}`.slice(0, 300),
    description: 'Check the user-visible checkout outcome.',
    requirement_ids: [requirementId],
    ...(evidenceIds.length ? { evidence_ids: evidenceIds } : {}),
    steps: [
      { step_id: `${scenarioId}-given`, keyword: 'given', instruction: 'A valid checkout is ready to submit.', requirement_ids: [requirementId] },
      { step_id: `${scenarioId}-when`, keyword: 'when', instruction: 'The user completes the checkout.', requirement_ids: [requirementId] },
      { step_id: `${scenarioId}-then`, keyword: 'then', instruction: 'A confirmation is displayed.', requirement_ids: [requirementId] },
    ],
    test_type: 'positive',
    confidence: 0.9,
  };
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
  config.qa = (await import('../src/config/qa.js')).qaConfigSchema.parse({ ...config.qa, model: undefined, xray: { enabled: true, client_id_env: 'XRAY_FIXTURE_CLIENT_ID', api_key_env: 'XRAY_FIXTURE_API_KEY' } });
  const store = new Store(':memory:', config.project.id, QA_ENVIRONMENT);
  const browser = new BrowserController(config, root);
  const state = { issueReads: [] as string[], adoReads: [] as string[], writes: 0, generationCalls: 0, xrayCalls: [] as string[] };
  const environment = { ...process.env, JIRA_EMAIL: 'qa-fixture@example.test', QA_FIXTURE_JIRA_TOKEN: 'fixture-jira-token', QA_FIXTURE_ADO_TOKEN: 'fixture-ado-token', XRAY_FIXTURE_CLIENT_ID: 'fixture-client-id', XRAY_FIXTURE_API_KEY: 'fixture-api-key' };
  let explicitExecutionApproval = false;
  let declineNextXrayConfirmation = false;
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
      qaRuntimeOverrides: { fetch: qaCompositionProviderFetch(state), environment },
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
      if (declineNextXrayConfirmation && request.params.message.includes('Action: create_xray_tests')) {
        declineNextXrayConfirmation = false;
        return { action: 'decline' };
      }
      if (request.params.message.includes('Decision: approve_and_execute') && !explicitExecutionApproval) return { action: 'decline' };
      return { action: 'accept', content: { approved: true } };
    });
    await client.connect(transport);
    const call = (name: string, args: Record<string, unknown> = {}) => client!.callTool({ name, arguments: args }) as Promise<any>;
    const toolNames = new Set((await client.listTools()).tools.map(tool => tool.name));
    for (const name of ['qa_start', 'qa_status', 'qa_result', 'qa_validate', 'qa_xray_create_tests', 'qa_review', 'qa_execution_start', 'qa_execution_record', 'qa_report', 'qa_export', 'qa_publish_report', 'browser_navigate', 'test_assert']) {
      assert(toolNames.has(name), `${name} is exposed by the normal QA-enabled server composition`);
    }

    const started = await call('qa_start', { issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, request_id: 'default-composition-start' });
    assert.notEqual(started.structuredContent.data.lifecycle.generation_status, 'blocked');
    const duplicate = await call('qa_start', { issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, request_id: 'default-composition-start' });
    assert.equal(duplicate.structuredContent.data.run_id, started.structuredContent.data.run_id);
    assert.equal(duplicate.structuredContent.data.created, false);
    const runId = started.structuredContent.data.run_id as string;
    await waitForStatus(call, runId, 'awaiting_generation');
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
    const deniedContext = await call('qa_result', { run_id: runId, section: 'context', context_revision: initialSummary.structuredContent.data.context_revision });
    assert.equal(deniedContext.structuredContent.error.code, 'unauthorized', 'declined context elicitation prevents source evidence from being returned');
    const contextPages: any[] = [];
    let contextCursor: string | undefined;
    do {
      const page = await call('qa_result', { run_id: runId, section: 'context', context_revision: initialSummary.structuredContent.data.context_revision, ...(contextCursor ? { cursor: contextCursor } : {}) });
      contextPages.push(page.structuredContent.data);
      contextCursor = page.structuredContent.data.next_cursor;
    } while (contextCursor);
    assert(contextPages.length > 0);
    assert(contextPages.every(page => page.context_revision === initialSummary.structuredContent.data.context_revision));
    const contextRequirements = contextPages.flatMap(page => page.context_batches.flatMap((batch: any) => batch.context.requirements));
    const contextEvidenceIds = contextPages.flatMap(page => page.context_batches.flatMap((batch: any) => batch.context.evidence.map((item: any) => item.evidence_id)));
    const hostScenarios = contextRequirements.map((requirement: any, index: number) => hostScenario(requirement, index, contextEvidenceIds));
    const invalidScenarios = structuredClone(hostScenarios);
    invalidScenarios[0].evidence_ids = ['outside-authorized-context'];
    const invalidValidation = await call('qa_validate', { run_id: runId, context_revision: initialSummary.structuredContent.data.context_revision, scenario_set_revision: 'invalid-host-set', scenarios: invalidScenarios });
    assert.equal(invalidValidation.structuredContent.data.valid, false);
    assert(invalidValidation.structuredContent.data.diagnostics.some((item: any) => item.code === 'error_unknown_evidence'));
    assert.equal((await call('qa_status', { run_id: runId })).structuredContent.data.lifecycle.generation_status, 'awaiting_generation', 'invalid scenario submissions leave the run open for correction');
    const validated = await call('qa_validate', { run_id: runId, context_revision: initialSummary.structuredContent.data.context_revision, scenario_set_revision: 'host-scenario-set-1', scenarios: hostScenarios });
    assert.equal(validated.structuredContent.data.valid, true, JSON.stringify(validated.structuredContent));
    assert.equal(state.generationCalls, 0, 'the default composition never calls a server-side generation endpoint');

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
    assert(scenario.source_refs.some((reference: any) => reference.source_type === 'observed_evidence'), 'host scenarios retain references to selected evidence from the collected implementation diffs');
    const duplicateValidation = await call('qa_validate', { run_id: runId, context_revision: initialSummary.structuredContent.data.context_revision, scenario_set_revision: 'host-scenario-set-1', scenarios: hostScenarios });
    assert.equal(duplicateValidation.structuredContent.data.valid, true, 'retrying the exact host submission is idempotent');

    const xrayDryRun = await call('qa_xray_create_tests', { run_id: runId, source_issue_key: 'DEMO-1', scenario_set_revision: initialRevision, dry_run: true });
    assert.equal(xrayDryRun.structuredContent.data.status, 'dry_run');
    declineNextXrayConfirmation = true;
    const declinedXray = await call('qa_xray_create_tests', { run_id: runId, source_issue_key: 'DEMO-1', scenario_set_revision: initialRevision, scenario_ids: [scenario.scenario_id], dry_run: false });
    assert.equal(declinedXray.structuredContent.error.code, 'unauthorized', 'declined Xray confirmation cannot authorize a Jira write');
    const xrayCreated = await call('qa_xray_create_tests', { run_id: runId, source_issue_key: 'DEMO-1', scenario_set_revision: initialRevision, scenario_ids: [scenario.scenario_id], dry_run: false });
    assert.equal(xrayCreated.structuredContent.data.status, 'created', JSON.stringify(xrayCreated.structuredContent));
    assert.equal(xrayCreated.structuredContent.data.test_issues[0].issue_key, 'XRAY-10');
    assert.deepEqual(state.xrayCalls, [
      'POST /rest/api/3/search/jql', 'GET /rest/api/3/field', 'GET /rest/api/3/issue/DEMO-1',
      'POST /api/v2/authenticate', 'POST /api/v2/graphql',
      'PUT /rest/api/3/issue/XRAY-10', 'POST /rest/api/3/issueLink',
    ]);
    const xrayRetry = await call('qa_xray_create_tests', { run_id: runId, source_issue_key: 'DEMO-1', scenario_set_revision: initialRevision, scenario_ids: [scenario.scenario_id], dry_run: false });
    assert.equal(xrayRetry.structuredContent.data.status, 'created');
    assert.equal(xrayRetry.structuredContent.data.test_issues[0].issue_key, 'XRAY-10');
    assert.equal(state.xrayCalls.length, 7, 'a completed Xray Test creation is returned without replaying the external writes');
    assert(elicitationMessages.some(message => message.includes('Jira issue: DEMO-1') && message.includes('create_xray_tests') && message.includes(initialRevision)), 'Xray creation prompts for its exact source issue and scenario revision without requiring QA review approval');

    const revisionRequest = {
      run_id: runId,
      revision: initialRevision,
      decision: 'request_changes',
      scenario_ids: [scenario.scenario_id],
      feedback: [{ scenario_id: scenario.scenario_id, requirement_id: scenario.requirement_ids[0], comment: 'Make the confirmation assertion explicit.' }],
      request_id: 'default-composition-revision',
    };
    const requested = await call('qa_review', revisionRequest);
    assert.equal(requested.structuredContent.data.lifecycle.generation_status, 'awaiting_generation');
    const requestedAgain = await call('qa_review', revisionRequest);
    assert.equal(requestedAgain.structuredContent.data.created, false, 'review retries return the durable decision without replaying revision work');
    const revisedContext = await call('qa_result', { run_id: runId, section: 'context', context_revision: initialSummary.structuredContent.data.context_revision });
    const revisedRequirements = revisedContext.structuredContent.data.context_batches.flatMap((batch: any) => batch.context.requirements);
    const revisedInputs = revisedRequirements.map((requirement: any, index: number) => hostScenario(requirement, index, contextEvidenceIds, index === 0 ? ' revised' : ''));
    const revisedScenarioInput = revisedInputs.find((item: any) => item.scenario_id === scenario.scenario_id)!;
    revisedScenarioInput.title = `${revisedScenarioInput.title} revised`;
    revisedScenarioInput.description = `${revisedScenarioInput.description} Clarifies the confirmation assertion.`;
    const revisedValidation = await call('qa_validate', { run_id: runId, context_revision: initialSummary.structuredContent.data.context_revision, scenario_set_revision: 'host-scenario-set-2', scenarios: revisedInputs });
    assert.equal(revisedValidation.structuredContent.data.valid, true, JSON.stringify(revisedValidation.structuredContent));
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

    const playwright = { run_id: runId, execution_id: claim.structuredContent.data.execution_id,
      report: { status: 'generated', verification: 'discovered', files: [
        { path: 'e2e/checkout.spec.ts', change: 'added', scenario_ids: [revisedScenario.scenario_id] },
      ] } };
    const earlyPlaywright = await call('qa_record_playwright_followup', playwright);
    assert.equal(earlyPlaywright.structuredContent.error.code, 'invalid_state');

    const navigation = await call('browser_navigate', { url: config.project.base_url, wait_until: 'domcontentloaded' });
    assert.equal(navigation.structuredContent.ok, true, 'the existing browser tool performs the authorized host handoff');
    const assertion = await call('test_assert', { condition: 'text', target: { by: 'text', value: 'Checkout complete' }, expected: 'Checkout complete', match: 'exact' });
    assert.equal(assertion.structuredContent.data.status, 'PASS');
    const assertionRef = assertion.structuredContent.data.evidence_refs[0] as { run_id: string; evidence_id: string };
    const assertionReport = store.getRunReport(assertionRef.run_id) as { run: { created_at: string }; evidence: Array<{ id: string; kind: string }> };
    const evidence = assertionReport.evidence.find(item => item.id === assertionRef.evidence_id);
    assert(evidence && evidence.kind === 'assertion');
    const projectIdentity = { project_id: config.project.id, environment_id: QA_ENVIRONMENT };
    const evidenceRefs = assertion.structuredContent.data.qa_evidence_refs;
    assert.deepEqual(evidenceRefs.map((ref: any) => [ref.kind, ref.reference_id]), [
      ['run', assertionRef.run_id], ['assertion', assertionRef.evidence_id], ['evidence', assertionRef.evidence_id],
    ]);
    assert(evidenceRefs.every((ref: any) => ref.revision === `${assertionReport.run.created_at}:${assertionRef.evidence_id}`));
    const recordArgs = { run_id: runId, execution_id: claim.structuredContent.data.execution_id, scenario_id: revisedScenario.scenario_id, outcome: 'passed', request_id: 'default-composition-record' };
    const missingEvidence = await call('qa_execution_record', recordArgs);
    assert.equal(missingEvidence.isError, true, 'PASS cannot be recorded without a live UMB assertion');
    const wrongProject = await call('qa_execution_record', { ...recordArgs, evidence_refs: evidenceRefs.map((ref: any) => ({ ...ref, project: { ...projectIdentity, project_id: 'another-project' } })) });
    assert.equal(wrongProject.structuredContent.error.code, 'environment_mismatch');
    const wrongRevision = await call('qa_execution_record', { ...recordArgs, evidence_refs: evidenceRefs.map((ref: any) => ({ ...ref, revision: 'guessed-revision' })) });
    assert.equal(wrongRevision.structuredContent.error.code, 'invalid_reference');
    const failedAssertion = await call('test_assert', { condition: 'text', target: { by: 'text', value: 'Checkout complete' }, expected: 'Wrong text', match: 'exact', timeout_ms: 250 });
    assert.equal(failedAssertion.structuredContent.data.status, 'FAIL');
    const failedAsPass = await call('qa_execution_record', { ...recordArgs, evidence_refs: failedAssertion.structuredContent.data.qa_evidence_refs });
    assert.equal(failedAsPass.structuredContent.error.code, 'invalid_reference', 'a failed assertion must not be accepted as a pass');
    const recorded = await call('qa_execution_record', { ...recordArgs, evidence_refs: evidenceRefs });
    assert.equal(recorded.structuredContent.data.outcome, 'passed');
    const recordedRetry = await call('qa_execution_record', { ...recordArgs, evidence_refs: evidenceRefs });
    assert.equal(recordedRetry.structuredContent.data.created, false);

    const scoped = { project_id: config.project.id, environment_id: QA_ENVIRONMENT };
    const missingScenario = await call('qa_record_playwright_followup', { ...playwright, report: {
      ...playwright.report, files: [{ ...playwright.report.files[0], scenario_ids: ['not-passed-here'] }],
    } });
    assert.equal(missingScenario.structuredContent.error.code, 'invalid_reference');
    const unsafe = await call('qa_record_playwright_followup', { ...playwright, report: {
      ...playwright.report, files: [{ ...playwright.report.files[0], path: '../outside.spec.ts' }],
    } });
    assert.equal(unsafe.isError, true);
    const followup = await call('qa_record_playwright_followup', playwright);
    assert.deepEqual(followup.structuredContent.data, { reused: false });
    assert.deepEqual((await call('qa_record_playwright_followup', playwright)).structuredContent.data, { reused: true });
    assert.deepEqual(store.qa.getStudioHistoryRun(scoped, runId).attempts[0]?.playwright, playwright.report);
    assert.throws(() => store.qa.recordPlaywrightFollowup(scoped, playwright as Parameters<typeof store.qa.recordPlaywrightFollowup>[1], 'unrelated-session'), { code: 'unauthorized' });

    const report = await call('qa_report', { run_id: runId, limit: 1 });
    assert.equal(report.structuredContent.data.scenarios[0].status, 'passed');
    assert.equal(report.structuredContent.data.scenarios[0].evidence_count, 3);
    assert.equal(report.structuredContent.data.context_budget.batch_count, 1);
    assert(report.structuredContent.data.token_usage.context_input_tokens > 0, 'the read-only report retains context and provider token details');
    assert.equal(report.structuredContent.data.token_usage.host_input_tokens, undefined, 'host token usage remains absent when the caller does not provide it');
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

for (const recover of [false,true]) test(recover ? 'stdio recovers a saved PASS after reconnect, without replay' : 'default stdio composition uses host-generated scenarios and completes browser, evidence, and report workflow', { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-qa-composition-stdio-'));
  const app = createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Checkout fixture</title><h1>Checkout complete</h1>'));
  const appPort = await listen(app);
  const fixture = path.join(repo, 'tests/fixtures/qa-default-composition-stdio-server.ts');
  const browserCache = process.env.PLAYWRIGHT_BROWSERS_PATH;
  const createTransport = () => new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx/esm', fixture, root, String(appPort)], cwd: repo, stderr: 'pipe',
    ...(browserCache ? { env: { PLAYWRIGHT_BROWSERS_PATH: browserCache } } : {}),
  });
  const createClient = () => new Client({ name: 'qa-default-composition-stdio', version: '1.0.0' }, { capabilities: { elicitation: { form: {} } } });
  let transport=createTransport(), client=createClient();
  const elicitationMessages: string[] = [];
  let approveRecovery = false;
  let explicitlyApproveExecution = false;
  const connect = async () => {
    client.setRequestHandler(ElicitRequestSchema, async request => {
      elicitationMessages.push(request.params.message);
      if (request.params.message.includes('Decision: approve_and_execute') && !explicitlyApproveExecution) return { action: 'decline' };
      if (request.params.message.includes('Action: recover_pass') && !approveRecovery) return { action: 'decline' };
      return { action: 'accept', content: { approved: true } };
    });
    await client.connect(transport);
  };
  try {
    await connect();
    const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) as Promise<any>;
    const tools = new Set((await client.listTools()).tools.map(tool => tool.name));
    for (const name of ['qa_start', 'qa_status', 'qa_result', 'qa_validate', 'qa_review', 'qa_execution_start', 'qa_execution_record', 'qa_report', 'qa_export', 'browser_navigate', 'test_assert', 'test_report']) {
      assert(tools.has(name), `${name} is exposed over stdio by the normal QA-enabled server composition`);
    }

    const started = await call('qa_start', { issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, request_id: 'stdio-composition-start' });
    assert.equal(started.structuredContent.ok, true, JSON.stringify(started.structuredContent));
    const runId = started.structuredContent.data.run_id as string;
    await waitForStatus(call, runId, 'awaiting_generation');
    const summary = await call('qa_result', { run_id: runId, section: 'summary' });
    assert.equal(summary.structuredContent.data.result.context_budget.status, 'complete');
    assert.equal(summary.structuredContent.data.result.context_budget.batch_count, 1);
    assert.equal(summary.structuredContent.data.result.references.filter((reference: any) => reference.kind === 'implementation').length, 2, 'both verified merged PRs remain in the collected evidence');
    assert(!JSON.stringify(summary.structuredContent.data).includes('Checkout complete'), 'summary pages never return raw context packs');
    const contextRevision = summary.structuredContent.data.context_revision as string;
    const context = await call('qa_result', { run_id: runId, section: 'context', context_revision: contextRevision });
    const requirements = context.structuredContent.data.context_batches.flatMap((batch: any) => batch.context.requirements);
    const contextEvidenceIds = context.structuredContent.data.context_batches.flatMap((batch: any) => batch.context.evidence.map((item: any) => item.evidence_id));
    const scenarios = requirements.map((requirement: any, index: number) => hostScenario(requirement, index, contextEvidenceIds));
    const submitted = await call('qa_validate', { run_id: runId, context_revision: contextRevision, scenario_set_revision: 'stdio-host-set-1', scenarios });
    assert.equal(submitted.structuredContent.data.valid, true, JSON.stringify(submitted.structuredContent));
    const details = await call('qa_result', { run_id: runId, section: 'scenario_details', limit: 10 });
    const validatedScenarios = details.structuredContent.data.scenario_details;
    assert.equal(validatedScenarios.length, requirements.length);
    assert(validatedScenarios.every((scenario: any) => scenario.steps.length > 0 && scenario.source_refs.some((reference: any) => reference.source_type === 'observed_evidence')));
    const scenario = validatedScenarios[0];
    const initialRevision = details.structuredContent.data.scenario_set_revision as string;
    const revisionRequest = {
      run_id: runId,
      revision: initialRevision,
      decision: 'request_changes',
      scenario_ids: [scenario.scenario_id],
      feedback: [{ scenario_id: scenario.scenario_id, requirement_id: scenario.requirement_ids[0], comment: 'Make the confirmation assertion explicit.' }],
      request_id: 'stdio-composition-revision',
    };
    const requested = await call('qa_review', revisionRequest);
    assert.equal(requested.structuredContent.data.lifecycle.generation_status, 'awaiting_generation');
    const revisedInputs = structuredClone(scenarios);
    const revisedInput = revisedInputs.find((item: any) => item.scenario_id === scenario.scenario_id)!;
    revisedInput.title = `${revisedInput.title} revised`;
    revisedInput.description = `${revisedInput.description} Clarifies the confirmation assertion.`;
    const revisedValidation = await call('qa_validate', { run_id: runId, context_revision: contextRevision, scenario_set_revision: 'stdio-host-set-2', scenarios: revisedInputs });
    assert.equal(revisedValidation.structuredContent.data.valid, true, JSON.stringify(revisedValidation.structuredContent));
    const revisedDetails = await call('qa_result', { run_id: runId, section: 'scenario_details', limit: 10 });
    const revisedScenario = revisedDetails.structuredContent.data.scenario_details.find((item: any) => item.scenario_id === scenario.scenario_id);
    const revisedRevision = revisedDetails.structuredContent.data.scenario_set_revision as string;
    assert.notEqual(revisedRevision, initialRevision);
    assert.equal(revisedScenario.revision, scenario.revision + 1);
    assert.match(revisedScenario.title, /revised/u);

    const approval = { run_id: runId, revision: revisedRevision, decision: 'approve_and_execute', scenario_ids: [revisedScenario.scenario_id], request_id: 'stdio-composition-approval' };
    const declined = await call('qa_review', approval);
    assert.equal(declined.structuredContent.error.code, 'unauthorized', 'declined MCP elicitation cannot authorize execution');
    explicitlyApproveExecution = true;
    const approved = await call('qa_review', approval);
    assert.equal(approved.structuredContent.data.lifecycle.generation_status, 'approved_for_execution');
    const claim = await call('qa_execution_start', { run_id: runId, revision: revisedRevision, request_id: 'stdio-composition-claim' });
    assert.deepEqual(claim.structuredContent.data.approved_scenario_ids, [revisedScenario.scenario_id]);

    const navigation = await call('browser_navigate', { url: `http://127.0.0.1:${appPort}`, wait_until: 'domcontentloaded' });
    assert.equal(navigation.structuredContent.ok, true, 'stdio workflow uses the existing UMB browser session');
    const assertion = await call('test_assert', { condition: 'text', target: { by: 'text', value: 'Checkout complete' }, expected: 'Checkout complete', match: 'exact' });
    assert.equal(assertion.structuredContent.data.status, 'PASS');
    const assertionRef = assertion.structuredContent.data.evidence_refs[0] as { run_id: string; evidence_id: string };
    const testReport = await call('test_report', { run_id: assertionRef.run_id });
    const assertionEvidence = testReport.structuredContent.data.evidence.find((item: any) => item.id === assertionRef.evidence_id);
    assert.equal(assertionEvidence.kind, 'assertion');
    const evidence_refs = assertion.structuredContent.data.qa_evidence_refs;
    assert.equal(evidence_refs.length, 3);
    const recorded = await call('qa_execution_record', {
      run_id: runId,
      execution_id: claim.structuredContent.data.execution_id,
      scenario_id: revisedScenario.scenario_id,
      outcome: recover ? 'blocked' : 'passed',
      ...(recover ? { reason: 'Evidence handoff failed' } : { evidence_refs }),
      request_id: 'stdio-composition-record',
    });
    assert.equal(recorded.structuredContent.data.outcome, recover ? 'blocked' : 'passed');
    if (recover) {
      await client.close();
      await transport.close();
      transport=createTransport();
      client=createClient();
      await connect();
      const args = {run_id:runId,execution_id:claim.structuredContent.data.execution_id,scenario_id:revisedScenario.scenario_id,assertions:[{assertion_run_id:assertionRef.run_id,evidence_id:assertionRef.evidence_id}]};
      const wrongEvidence = await call('qa_execution_recover_pass', {...args,assertions:[{...args.assertions[0],evidence_id:'00000000-0000-4000-8000-000000000001'}]});
      assert.equal(wrongEvidence.structuredContent.error.code, 'invalid_reference');
      const dry = await call('qa_execution_recover_pass',args);
      assert.equal(dry.structuredContent.data?.status,'ready_for_confirmation',JSON.stringify(dry.structuredContent));
      const refused = await call('qa_execution_recover_pass',{...args,dry_run:false});
      assert.equal(refused.structuredContent.error.code,'unauthorized');
      const stillBlocked = await call('qa_report',{run_id:runId,limit:1});
      assert.equal(stillBlocked.structuredContent.data.scenarios[0].status,'blocked');
      approveRecovery=true;
      const restored=await call('qa_execution_recover_pass',{...args,dry_run:false});
      assert.equal(restored.structuredContent.data?.status,'recovered',JSON.stringify(restored.structuredContent));
      const duplicate = await call('qa_execution_recover_pass',{...args,dry_run:false});
      assert.equal(duplicate.structuredContent.data?.status,'already_recovered',JSON.stringify(duplicate.structuredContent));
      assert(elicitationMessages.some(message=>message.includes('Action: recover_pass')&&message.includes(assertionRef.evidence_id)&&message.includes(revisedScenario.scenario_id)));
    }

    const report = await call('qa_report', { run_id: runId, limit: 1 });
    assert.equal(report.structuredContent.data.scenarios[0].status, 'passed');
    assert.equal(report.structuredContent.data.context_budget.batch_count, 1);
    assert.equal(report.structuredContent.data.token_usage?.output_tokens, undefined, 'unknown host token usage is not fabricated as zero or reported');
    const exported = await call('qa_export', { run_id: runId });
    assert.equal(exported.structuredContent.data.artifact_refs.length, 3, 'stdio export writes bounded local Markdown, JSON, and Gherkin reports');
    assert(elicitationMessages.some(message => message.includes(`Project: qa-composition-stdio`) && message.includes(`Run: ${runId}`) && message.includes(`Decision: approve_and_execute`) && message.includes(revisedScenario.scenario_id)), 'execution consent is bound to the exact project, run, revision and selected scenario');
    assert((transport as any)._process?.stdout, 'the child process stdout is owned by MCP stdio');
  } finally {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
    await close(app);
    await rm(root, { recursive: true, force: true });
  }
});

test('default HTTP MCP accepts a GitHub Projects issue without Jira or Xray credentials', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-github-projects-http-'));
  const mcpPort = await freePort();
  const tokenEnv = 'UMB_GITHUB_PROJECTS_MCP_FIXTURE_TOKEN';
  const oldToken = process.env[tokenEnv];
  const token = process.env[tokenEnv] = 'github-projects-mcp-test';
  const config = qaFixtureConfig(root, 'github-projects-http', 31999, mcpPort, tokenEnv);
  const { qaConfigSchema } = await import('../src/config/qa.js');
  const board = { owner: 'acme', owner_type: 'user', number: 7, repositories: ['acme/shop'], report_credential_env: 'GH_REPORT_FIXTURE' };
  config.qa = qaConfigSchema.parse({
    enabled: true,
    sources: { allowed_providers: ['github'], providers: [{ id: 'github', endpoint: 'https://api.github.com', credential_env: 'GH_FIXTURE' }] },
    github_projects: board, execution: config.qa!.execution,
  });
  const store = new Store(':memory:', config.project.id, QA_ENVIRONMENT);
  const browser = new BrowserController(config, root);
  const client = new Client({ name: 'github-projects-fixture', version: '1.0.0' }, { capabilities: { elicitation: { form: {} } } });
  const destination = 'https://github.com/acme/shop/issues/42';
  const apiDestination = 'https://api.github.com/repos/acme/shop/issues/42';
  let writes = 0, publicationRequests = 0, acceptPublication = false, elicitedComment = '', postedComment = '';
  let commentText = 'Product clarification: use the receipt heading.', commentReads = 0, contextPrompts = 0;
  let acceptRefreshedContext = false;
  client.setRequestHandler(ElicitRequestSchema, async request => {
    if (request.params.message.includes('Action: context_read')) {
      contextPrompts += 1;
      if (contextPrompts > 1 && !acceptRefreshedContext) return { action: 'decline' };
    }
    if (request.params.message.includes('Action: publish_github_report')) {
      elicitedComment = request.params.message;
      if (!acceptPublication) return { action: 'decline' };
    }
    return { action: 'accept', content: { approved: true } };
  });
  let stop: (() => Promise<void>) | undefined;
  try {
    const auth = { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' };
    const pages = { hasNextPage: false, endCursor: null };
    const sha = 'a'.repeat(40);
    stop = await serve(config, store, browser, {
      projectRoot: root, knowledgeRoot: config.knowledge.path,
      qaRuntimeOverrides: { environment: { GH_FIXTURE: 'test-gh-secret', GH_REPORT_FIXTURE: 'fixture-issues-write' }, fetch: async (input, init) => {
        const url = new URL(String(input));
        assert.equal(url.hostname, 'api.github.com');
        if (url.pathname.startsWith('/repos/acme/shop/issues/42')) {
          publicationRequests += 1;
          assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-issues-write');
          assert.equal(init?.redirect, 'error');
          if (url.pathname.endsWith('/comments')) {
            if (init?.method === 'POST') {
              writes += 1;
              postedComment = JSON.parse(String(init.body)).body;
              // GitHub saved the comment, but the host did not receive a result.
              throw new Error('unconfirmed provider response');
            }
            return Response.json(postedComment ? [{ id: 99, body: postedComment, issue_url: apiDestination }] : []);
          }
          return Response.json({ number: 42, html_url: destination });
        }
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-gh-secret');
        if (url.pathname === '/graphql') {
          const { query, variables } = JSON.parse(String(init?.body));
          assert.equal(variables.issue, 42);
          if (query.includes('UmbProjectIssueDiscussion')) {
            commentReads += 1;
            return Response.json({ data: { repository: { nameWithOwner: 'acme/shop', issue: { number: 42, comments: {
              pageInfo: { hasPreviousPage: false },
              nodes: [{ url: 'https://github.com/acme/shop/issues/42#issuecomment-14', body: commentText, isMinimized: false }],
            } } } } });
          }
          return Response.json({ data:{repository:{nameWithOwner:'acme/shop',issue:{
            number:42, title:'Checkout', state:'CLOSED', body:'## Acceptance criteria\n- Checkout shows a receipt.',
            projectItems:{pageInfo:pages,nodes:[{isArchived:false,project:{number:7,owner:{__typename:'User',login:'acme'}}}]},
            closedByPullRequestsReferences:{pageInfo:pages,nodes:[{number:21,merged:true,mergeCommit:{oid:sha},repository:{nameWithOwner:'acme/shop'}}]},
          }}} });
        }
        if (url.pathname === '/repos/acme/shop/pulls/21') return Response.json({
          number:21, title:'Implement receipt', state:'closed', html_url:'https://github.com/acme/shop/pull/21',
          merged_at:'2026-12-02T10:00:00Z',merge_commit_sha:sha,base:{sha:'b'.repeat(40)},head:{sha:'c'.repeat(40),ref:'receipt'},
        });
        if (url.pathname === '/repos/acme/shop/pulls/21/files') return Response.json([]);
        assert.fail('Unexpected provider URL');
      } },
    });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp`), {
      requestInit: { headers: auth },
      fetch: (input, init) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...auth } }),
    });
    await client.connect(transport);
    const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) as Promise<any>;
    const started = await call('qa_start', { github_issue:{repository:'acme/shop',number:42},request_id:'fixture-gh-project' });
    assert.equal(started.structuredContent.ok, true, JSON.stringify(started));
    await waitForStatus(call, started.structuredContent.data.run_id, 'awaiting_generation');
    const mixed = await call('qa_start', { github_issue:{repository:'acme/shop',number:42},issue_key:'QA-42' });
    assert.equal(mixed.structuredContent.error.code, 'invalid_request');
    const run_id = started.structuredContent.data.run_id;
    const view = await call('qa_result', { run_id, section: 'summary' });
    const oldRevision = view.structuredContent.data.context_revision;
    const firstContext = await call('qa_result', { run_id, section: 'context', context_revision: oldRevision });
    assert.match(JSON.stringify(firstContext.structuredContent.data.context_batches), /use the receipt heading/);
    commentText = 'Edited product clarification: use the receipt number.';
    const refreshArgs = { run_id, request_id: 'refresh-after-ticket-edit' };
    const queued = await call('qa_refresh_context', refreshArgs);
    assert.equal(queued.structuredContent.data.run_id, run_id);
    assert.equal(queued.structuredContent.data.lifecycle.generation_status, 'generating');
    assert.equal(queued.structuredContent.data.context_revision, undefined);
    const refreshed = await waitForStatus(call, run_id, 'awaiting_generation');
    const context_revision = refreshed.structuredContent.data.context_revision;
    assert.notEqual(context_revision, oldRevision);
    assert.equal((await call('qa_refresh_context', refreshArgs)).structuredContent.data.context_revision, context_revision);
    assert.equal(commentReads, 2, 'the refresh collects comments again, but its duplicate does not');
    const oldPage = await call('qa_result', { run_id, section: 'context', context_revision: oldRevision });
    assert.equal(oldPage.structuredContent.error.code, 'stale_revision');
    const denied = await call('qa_result', { run_id, section: 'context', context_revision });
    assert.equal(denied.structuredContent.error.code, 'unauthorized', 'the old approval does not authorize the new revision');
    acceptRefreshedContext = true;
    const context = await call('qa_result', { run_id, section: 'context', context_revision });
    assert.equal(publicationRequests, 0, 'collecting issue discussion uses only the read credential');
    assert.match(JSON.stringify(context.structuredContent.data.context_batches), /use the receipt number/);
    assert.doesNotMatch(JSON.stringify(context.structuredContent.data.context_batches), /use the receipt heading/);
    const requirements = context.structuredContent.data.context_batches.flatMap((batch: any) => batch.context.requirements);
    const scenarios = requirements.map((req: any, i: number) => hostScenario(req, i, [], ' private scenario detail'));
    const revision = 'github-projects-report-v1';
    const validated = await call('qa_validate', { run_id, context_revision, scenario_set_revision: revision, scenarios });
    assert.equal(validated.structuredContent.data.valid, true, JSON.stringify(validated));
    const tooLate = await call('qa_refresh_context', { run_id, request_id: 'refresh-after-validation' });
    assert.equal(tooLate.structuredContent.error.code, 'invalid_state');
    const approved = await call('qa_review', { run_id, revision, decision: 'approve_and_execute', request_id: 'fixture-review', scenario_ids: scenarios.map((scenario: any) => scenario.scenario_id) });
    assert.equal(approved.structuredContent.ok, true, JSON.stringify(approved));
    const handoff = await call('qa_execution_start', { run_id, revision, request_id: 'fixture-claim' });
    assert.equal(handoff.structuredContent.ok, true, JSON.stringify(handoff));
    const execution_id = handoff.structuredContent.data.execution_id;
    const params = { run_id, execution_id, github_issue: { repository: 'acme/shop', number: 42 } };
    const early = await call('qa_publish_github_report', params);
    assert.equal(early.structuredContent.error.code, 'invalid_state');
    for (const scenario of scenarios) {
      const recorded = await call('qa_execution_record', { run_id, execution_id, scenario_id: scenario.scenario_id,
        outcome: 'blocked', request_id: 'fixture-blocked-' + scenario.scenario_id, reason: 'private test value at /workspace/never-publish.png' });
      assert.equal(recorded.structuredContent.ok, true, JSON.stringify(recorded));
    }

    const skip = await call('qa_record_playwright_followup', { run_id, execution_id, report: { status: 'skipped', reason: 'no_passing_scenarios' } });
    assert.deepEqual(skip.structuredContent.data, { reused: false });
    assert.deepEqual(store.qa.getStudioHistoryRun({ project_id: config.project.id, environment_id: QA_ENVIRONMENT }, run_id).attempts[0]?.playwright,
      { status: 'skipped', reason: 'no_passing_scenarios' });

    const wrong = await call('qa_publish_github_report', { ...params, github_issue: { ...params.github_issue, number: 43 } });
    assert.equal(wrong.structuredContent.error.code, 'invalid_request');
    const dryRun = await call('qa_publish_github_report', params);
    assert.equal(dryRun.structuredContent.ok, true, JSON.stringify(dryRun));
    const { markdown, preview_sha256, issue_url, write_available } = dryRun.structuredContent.data;
    assert.equal(issue_url, destination);
    assert.equal(write_available, true);
    assert.match(markdown, /Scenario 1: \*\*Blocked\*\*/);
    assert.match(markdown, /https:\/\/github.com\/acme\/shop\/pull\/21/);
    assert.doesNotMatch(markdown, /private scenario|private test|workspace|never-publish|fixture-issues-write|test-gh-secret/);

    const publishArgs = { ...params, mode: 'publish', preview_sha256 };
    const stale = await call('qa_publish_github_report', { ...publishArgs, preview_sha256: '0'.repeat(64) });
    assert.equal(stale.structuredContent.error.code, 'stale_revision');
    const declined = await call('qa_publish_github_report', publishArgs);
    assert.equal(declined.structuredContent.error.code, 'unauthorized');
    assert(elicitedComment.includes(destination) && elicitedComment.includes(markdown));
    assert.equal(publicationRequests, 0, 'preview and refusal make no publication requests');
    acceptPublication = true;
    const lost = await call('qa_publish_github_report', publishArgs);
    assert.equal(lost.structuredContent.data.status, 'ambiguous');
    assert.equal(postedComment, markdown);
    const retry = await call('qa_publish_github_report', publishArgs);
    assert.equal(retry.structuredContent.data.status, 'ambiguous');
    const reconciled = await call('qa_publish_github_report', { ...params, mode: 'reconcile' });
    assert.equal(reconciled.structuredContent.data.comment_url, destination + '#issuecomment-99');
    const again = await call('qa_publish_github_report', publishArgs);
    assert.equal(again.structuredContent.data.status, 'already_published');
    assert.equal(writes, 1);
  } finally {
    await client.close();
    await stop?.();
    await browser.close();
    store.close();
    if (oldToken === undefined) delete process.env[tokenEnv]; else process.env[tokenEnv] = oldToken;
    await rm(root, { recursive: true, force: true });
  }
});
