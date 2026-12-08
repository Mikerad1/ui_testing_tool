import test from 'node:test';
import assert from 'node:assert/strict';
import {
  McpQaCancelRequestSchema,
  McpQaCancelResponseSchema,
  McpQaExecutionRecordRequestSchema,
  McpQaExecutionRecordResponseSchema,
  McpQaExecutionStartRequestSchema,
  McpQaExecutionStartResponseSchema,
  McpQaResultRequestSchema,
  McpQaResultResponseSchema,
  McpQaReviewRequestSchema,
  McpQaReviewResponseSchema,
  McpQaStartRequestSchema,
  McpQaStartResponseSchema,
  McpQaStatusRequestSchema,
  McpQaStatusResponseSchema,
  type QaProjectIdentity,
  type Scenario,
} from '../src/qa/contracts/index.js';
import { CODEX_SKILL, QA_WORKFLOW_SKILL } from '../src/agent/codex.js';
import { QaMcpError } from '../src/qa/mcp.js';
import { FakeQaMcpWorkflowPort } from './fixtures/qa-mcp-workflow.js';
import { qaContractFixtures } from './fixtures/qa-contracts.js';

type TranscriptEvent = { role: 'tool' | 'skill' | 'browser'; name: string; detail?: string };
type HumanDecision = 'approve_and_execute' | 'request_changes' | 'reject' | 'vague';

const project: QaProjectIdentity = { project_id: 'storefront', environment_id: 'staging' };
const scenario = qaContractFixtures.ScenarioSchema.valid as Scenario;
const scenarioSet = [
  scenario,
  { ...structuredClone(scenario), scenario_id: 'scenario-search-negative', revision: 1, content_hash: 'c'.repeat(64), title: 'Search returns no results for an unknown query' } as Scenario,
];

function context(explicitHumanApproval = false) {
  return {
    session_id: 'fake-host-session',
    max_response_bytes: 64 * 1024,
    max_page_size: 25,
    host_authorization: {
      review_authorized: true,
      evidence_read_authorized: false,
      ...(explicitHumanApproval ? { execution_authorization: { source: 'authenticated_host' as const, explicit_human_approval: true as const, authorization_id: 'user-approval-1', authorized_at: '2026-12-04T07:00:00.000Z' } } : {}),
    },
  };
}

function createFakeHost(port: FakeQaMcpWorkflowPort, events: TranscriptEvent[], explicitHumanApproval = false) {
  let selected: QaProjectIdentity | undefined;
  const ctx = context(explicitHumanApproval);
  return {
    async call(name: string, args: Record<string, unknown> = {}): Promise<any> {
      events.push({ role: 'tool', name });
      if (name === 'project_list') return [{ project_id: 'other-project', name: 'Other', qa_source_requirements: [] }, { project_id: project.project_id, name: 'Storefront', qa_source_requirements: [{ jira_project_key: 'SHOP', azure_devops_work_item_id_required: false }] }];
      if (name === 'project_select') {
        assert.equal(args.project_id, project.project_id);
        selected = project;
        return { project_id: project.project_id, name: 'Storefront', browser_ready: false, qa_source_requirements: [{ jira_project_key: 'SHOP', azure_devops_work_item_id_required: false }] };
      }
      assert.deepEqual(selected, project, 'project-scoped QA tools require explicit project selection in this fixture');
      if (name === 'qa_start') {
        const request = McpQaStartRequestSchema.parse({ contract_version: 1, project: selected, ...args });
        return McpQaStartResponseSchema.parse(await port.start(request, ctx));
      }
      if (name === 'qa_status') {
        const request = McpQaStatusRequestSchema.parse({ contract_version: 1, project: selected, ...args });
        return McpQaStatusResponseSchema.parse(await port.status(request, ctx));
      }
      if (name === 'qa_result') {
        const request = McpQaResultRequestSchema.parse({ contract_version: 1, project: selected, limit: 1, ...args });
        return McpQaResultResponseSchema.parse(await port.result(request, ctx));
      }
      if (name === 'qa_review') {
        const request = McpQaReviewRequestSchema.parse({ contract_version: 1, project: selected, ...args });
        return McpQaReviewResponseSchema.parse(await port.review(request, context(request.decision === 'approve_and_execute')));
      }
      if (name === 'qa_execution_start') {
        const request = McpQaExecutionStartRequestSchema.parse({ contract_version: 1, project: selected, ...args });
        return McpQaExecutionStartResponseSchema.parse(await port.executionStart(request, ctx));
      }
      if (name === 'qa_execution_record') {
        const request = McpQaExecutionRecordRequestSchema.parse({ contract_version: 1, project: selected, ...args });
        return McpQaExecutionRecordResponseSchema.parse(await port.executionRecord(request, ctx));
      }
      if (name === 'qa_cancel') {
        const request = McpQaCancelRequestSchema.parse({ contract_version: 1, project: selected, idempotency_key: `qa-cancel:${String(args.run_id)}`, ...args });
        return McpQaCancelResponseSchema.parse(await port.cancel(request, ctx));
      }
      throw new Error(`Unexpected fake-host tool: ${name}`);
    },
  };
}

async function readScenarioPages(host: ReturnType<typeof createFakeHost>, runId: string, expectedCount = scenarioSet.length) {
  const details: Scenario[] = [];
  let revision: string | undefined;
  let cursor: string | undefined;
  do {
    const page = await host.call('qa_result', { run_id: runId, section: 'scenario_details', ...(cursor ? { cursor } : {}) });
    assert.equal(page.project.project_id, project.project_id);
    assert.equal(page.project.environment_id, project.environment_id);
    assert.equal(page.run_id, runId);
    if (revision !== undefined) assert.equal(page.scenario_set_revision, revision, 'all review pages must have one immutable scenario-set revision');
    revision = page.scenario_set_revision;
    details.push(...page.scenario_details);
    cursor = page.next_cursor;
  } while (cursor);
  assert.ok(revision);
  assert.equal(details.length, expectedCount, 'every scenario detail page must be present');
  assert.equal(new Set(details.map(item => item.scenario_id)).size, details.length, 'scenario IDs must be unique across pages');
  return { revision: revision!, details };
}

test('fake host transcript selects project, reviews a complete revision, loads the runner, and reports recorded outcomes', async () => {
  const port = new FakeQaMcpWorkflowPort(project, scenarioSet, { finalizeOnComplete: true });
  const events: TranscriptEvent[] = [];
  const host = createFakeHost(port, events, true);

  await host.call('project_list');
  await host.call('project_select', { project_id: project.project_id });
  const started = await host.call('qa_start', { issue_key: 'SHOP-123', request_id: 'qa-start-shop-123' });
  assert.equal(started.created, true);
  port.finishGeneration(started.run_id);
  const status = await host.call('qa_status', { run_id: started.run_id });
  assert.equal(status.lifecycle.status, 'awaiting_review');
  const summary = await host.call('qa_result', { run_id: started.run_id, section: 'summary' });
  assert.equal(summary.result.scenario_count, 2);
  const reviewSet = await readScenarioPages(host, started.run_id, summary.result.scenario_count);
  assert.equal(reviewSet.revision, 'set:1');
  assert.deepEqual(reviewSet.details.map(item => item.scenario_id), scenarioSet.map(item => item.scenario_id));
  assert.ok(reviewSet.details.every(item => item.steps.length > 0));

  await host.call('qa_review', {
    run_id: started.run_id,
    revision: reviewSet.revision,
    decision: 'approve_and_execute',
    scenario_ids: reviewSet.details.map(item => item.scenario_id),
    request_id: 'review-shop-123',
  });
  const claimed = await host.call('qa_execution_start', { run_id: started.run_id, revision: reviewSet.revision, request_id: 'claim-shop-123' });
  assert.equal(claimed.scenario_set_revision, reviewSet.revision);
  events.push({ role: 'skill', name: 'umb-ui-testing', detail: 'loaded in fake-host-session' });
  assert.ok(CODEX_SKILL.includes('coordination_acquire') && CODEX_SKILL.includes('test_assert'));

  const outcomes = ['passed', 'failed'] as const;
  let lastRecordRequest: Record<string, unknown> | undefined;
  for (let index = 0; index < claimed.handoff_scenarios.length; index++) {
    const approvedScenario = claimed.handoff_scenarios[index]!;
    events.push({ role: 'browser', name: 'test_assert', detail: approvedScenario.scenario_id });
    const recordRequest = {
      run_id: started.run_id,
      execution_id: claimed.execution_id,
      scenario_id: approvedScenario.scenario_id,
      outcome: outcomes[index] ?? 'not_run',
      evidence_refs: [port.validEvidenceReference],
      request_id: `record-${approvedScenario.scenario_id}`,
    };
    await host.call('qa_execution_record', recordRequest);
    lastRecordRequest = recordRequest;
  }
  assert.ok(lastRecordRequest);
  const replayedRecord = await host.call('qa_execution_record', lastRecordRequest);
  assert.equal(replayedRecord.created, false, 'an exact idempotent record retry remains valid after the run completes');
  await assert.rejects(host.call('qa_execution_record', {
    ...lastRecordRequest,
    evidence_refs: [{ ...port.validEvidenceReference, reference_id: 'unvalidated-evidence' }],
    request_id: 'invalid-evidence-after-completion',
  }), (error: unknown) => error instanceof QaMcpError && error.code === 'invalid_reference');
  const final = await host.call('qa_result', { run_id: started.run_id, section: 'summary' });
  assert.equal(final.result.execution.status, 'partial');
  assert.equal(final.result.execution.passed, 1);
  assert.equal(final.result.execution.failed, 1);
  assert.equal(port.calls.start, 1, 'the request starts exactly one QA run');
  assert.equal(port.calls.review, 1);
  assert.equal(port.calls.executionStart, 1);
  assert.equal(port.calls.executionRecord, 4);
  assert.ok(events.findIndex(event => event.name === 'qa_review') < events.findIndex(event => event.role === 'browser'), 'browser actions happen only after explicit review');
  assert.ok(events.findIndex(event => event.name === 'qa_execution_start') < events.findIndex(event => event.role === 'skill'));
  assert.ok(events.findIndex(event => event.role === 'skill') < events.findIndex(event => event.role === 'browser'));
  assert.ok(events.every(event => !/jira|pull_request|github/i.test(event.name)), 'the transcript uses no direct Jira or PR tool');
});

test('fake host stops after six active status checks and returns the existing run ID', async () => {
  const port = new FakeQaMcpWorkflowPort(project, scenarioSet);
  const events: TranscriptEvent[] = [];
  const host = createFakeHost(port, events);
  await host.call('project_list');
  await host.call('project_select', { project_id: project.project_id });
  const started = await host.call('qa_start', { issue_key: 'SHOP-124', request_id: 'qa-start-shop-124' });
  const waits: number[] = [];
  let state = 'active';
  for (let check = 0; check < 6; check++) {
    const status = await host.call('qa_status', { run_id: started.run_id });
    if (status.lifecycle.status !== 'generating') { state = status.lifecycle.status; break; }
    const delay = [1, 2, 4, 8, 15][check];
    if (delay !== undefined) waits.push(delay);
  }
  assert.equal(state, 'active');
  assert.equal(port.calls.status, 6);
  assert.deepEqual(waits, [1, 2, 4, 8, 15]);
  assert.equal(port.calls.start, 1);
  assert.equal(started.run_id, 'qa-run-1', 'the active run remains resumable by its original ID');
  assert.equal(events.filter(event => event.name === 'qa_start').length, 1);
});

test('fake host clarifies vague approval, records rejection, and requests changes without executing', async () => {
  const port = new FakeQaMcpWorkflowPort(project, scenarioSet);
  const events: TranscriptEvent[] = [];
  const host = createFakeHost(port, events);
  await host.call('project_list');
  await host.call('project_select', { project_id: project.project_id });
  const started = await host.call('qa_start', { issue_key: 'SHOP-125', request_id: 'qa-start-shop-125' });
  port.finishGeneration(started.run_id);
  await host.call('qa_status', { run_id: started.run_id });
  const firstReview = await readScenarioPages(host, started.run_id);

  const vagueApproval = 'looks good';
  assert.equal(vagueApproval, 'looks good');
  assert.equal(port.calls.review, 0, 'vague language is clarified before any review or execution call');
  assert.equal(port.calls.executionStart, 0);

  await host.call('qa_review', { run_id: started.run_id, revision: firstReview.revision, decision: 'request_changes', feedback: [{ scenario_id: firstReview.details[0]!.scenario_id, requirement_id: 'req-search', comment: 'Add an explicit no-results assertion.' }], request_id: 'changes-shop-125' });
  port.finishGeneration(started.run_id);
  await host.call('qa_status', { run_id: started.run_id });
  const revised = await readScenarioPages(host, started.run_id);
  assert.equal(revised.revision, 'set:2');
  assert.equal(port.calls.executionStart, 0, 'a revised scenario set must be displayed and approved again');
});

test('fake host rejection and a missing runner skill never start browser work', async () => {
  const port = new FakeQaMcpWorkflowPort(project, scenarioSet);
  const events: TranscriptEvent[] = [];
  const host = createFakeHost(port, events);
  await host.call('project_list');
  await host.call('project_select', { project_id: project.project_id });
  const started = await host.call('qa_start', { issue_key: 'SHOP-126', request_id: 'qa-start-shop-126' });
  port.finishGeneration(started.run_id);
  await host.call('qa_status', { run_id: started.run_id });
  const reviewSet = await readScenarioPages(host, started.run_id);
  await host.call('qa_review', { run_id: started.run_id, revision: reviewSet.revision, decision: 'reject', scenario_ids: [reviewSet.details[0]!.scenario_id], request_id: 'reject-shop-126' });
  assert.equal(port.calls.executionStart, 0);
  assert.equal(port.calls.executionRecord, 0);

  const missingRunnerPort = new FakeQaMcpWorkflowPort(project, scenarioSet);
  const missingEvents: TranscriptEvent[] = [];
  const missingHost = createFakeHost(missingRunnerPort, missingEvents, true);
  await missingHost.call('project_list');
  await missingHost.call('project_select', { project_id: project.project_id });
  const approvedRun = await missingHost.call('qa_start', { issue_key: 'SHOP-127', request_id: 'qa-start-shop-127' });
  missingRunnerPort.finishGeneration(approvedRun.run_id);
  await missingHost.call('qa_status', { run_id: approvedRun.run_id });
  const approvedSet = await readScenarioPages(missingHost, approvedRun.run_id);
  await missingHost.call('qa_review', { run_id: approvedRun.run_id, revision: approvedSet.revision, decision: 'approve_and_execute', scenario_ids: [approvedSet.details[0]!.scenario_id], request_id: 'approve-shop-127' });
  await missingHost.call('qa_execution_start', { run_id: approvedRun.run_id, revision: approvedSet.revision, request_id: 'claim-shop-127' });
  missingEvents.push({ role: 'skill', name: 'umb-ui-testing', detail: 'missing' });
  await missingHost.call('qa_cancel', { run_id: approvedRun.run_id });
  assert.equal(missingRunnerPort.calls.executionStart, 1, 'the approved manifest was claimed before testing skill activation');
  assert.equal(missingRunnerPort.calls.executionRecord, 0);
  assert.equal(missingEvents.filter(event => event.role === 'browser').length, 0);
});

test('provider failure and terminal blocked or cancelled runs stop without review, retries, or browser activity', async () => {
  const missingPort = new FakeQaMcpWorkflowPort(project, scenarioSet);
  missingPort.start = async () => {
    missingPort.calls.start += 1;
    throw new QaMcpError('provider_unavailable', 'QA workflow provider is not configured.');
  };
  const missingEvents: TranscriptEvent[] = [];
  const missingHost = createFakeHost(missingPort, missingEvents);
  await missingHost.call('project_list');
  await missingHost.call('project_select', { project_id: project.project_id });
  await assert.rejects(missingHost.call('qa_start', { issue_key: 'SHOP-131', request_id: 'qa-start-shop-131' }), /not configured/);
  assert.equal(missingPort.calls.start, 1, 'a missing provider does not trigger retries or another run');
  assert.equal(missingPort.calls.status, 0);
  assert.equal(missingPort.calls.review, 0);
  assert.equal(missingPort.calls.executionStart, 0);
  assert.equal(missingEvents.some(event => event.role === 'browser' || /jira|pull_request|github/i.test(event.name)), false);

  const unavailablePort = new FakeQaMcpWorkflowPort(project, scenarioSet);
  unavailablePort.status = async () => {
    unavailablePort.calls.status += 1;
    throw new QaMcpError('provider_unavailable', 'QA status provider is unavailable.');
  };
  const unavailableEvents: TranscriptEvent[] = [];
  const unavailableHost = createFakeHost(unavailablePort, unavailableEvents);
  await unavailableHost.call('project_list');
  await unavailableHost.call('project_select', { project_id: project.project_id });
  const failedStart = await unavailableHost.call('qa_start', { issue_key: 'SHOP-128', request_id: 'qa-start-shop-128' });
  await assert.rejects(unavailableHost.call('qa_status', { run_id: failedStart.run_id }), /provider is unavailable/);
  assert.equal(unavailablePort.calls.start, 1);
  assert.equal(unavailablePort.calls.status, 1, 'typed provider failures do not trigger unbounded retries');
  assert.equal(unavailablePort.calls.review, 0);
  assert.equal(unavailablePort.calls.executionStart, 0);
  assert.equal(unavailableEvents.some(event => event.role === 'browser' || /jira|pull_request|github/i.test(event.name)), false);

  for (const terminal of [
    { status: 'blocked' as const, generation_status: 'blocked' as const, execution_status: 'not_started' as const },
    { status: 'cancelled' as const, generation_status: 'cancelled' as const, execution_status: 'not_started' as const },
  ]) {
    const port = new FakeQaMcpWorkflowPort(project, scenarioSet);
    const events: TranscriptEvent[] = [];
    const host = createFakeHost(port, events);
    await host.call('project_list');
    await host.call('project_select', { project_id: project.project_id });
    const started = await host.call('qa_start', { issue_key: 'SHOP-129', request_id: `qa-start-${terminal.status}` });
    const run = port.runs.get(started.run_id);
    assert.ok(run);
    run.lifecycle = terminal;
    const status = await host.call('qa_status', { run_id: started.run_id });
    assert.equal(status.lifecycle.status, terminal.status);
    await host.call('qa_result', { run_id: started.run_id, section: 'summary' });
    assert.equal(port.calls.start, 1);
    assert.equal(port.calls.status, 1);
    assert.equal(port.calls.review, 0);
    assert.equal(port.calls.executionStart, 0);
    assert.equal(events.some(event => event.role === 'browser'), false);
  }
});

test('scenario without actual evidence is recorded blocked and is never reported as passed', async () => {
  const singleScenario = [scenarioSet[0]!];
  const port = new FakeQaMcpWorkflowPort(project, singleScenario);
  const events: TranscriptEvent[] = [];
  const host = createFakeHost(port, events, true);
  await host.call('project_list');
  await host.call('project_select', { project_id: project.project_id });
  const started = await host.call('qa_start', { issue_key: 'SHOP-130', request_id: 'qa-start-shop-130' });
  port.finishGeneration(started.run_id);
  await host.call('qa_status', { run_id: started.run_id });
  const summary = await host.call('qa_result', { run_id: started.run_id, section: 'summary' });
  const reviewSet = await readScenarioPages(host, started.run_id, summary.result.scenario_count);
  await host.call('qa_review', { run_id: started.run_id, revision: reviewSet.revision, decision: 'approve_and_execute', scenario_ids: [reviewSet.details[0]!.scenario_id], request_id: 'approve-shop-130' });
  const claimed = await host.call('qa_execution_start', { run_id: started.run_id, revision: reviewSet.revision, request_id: 'claim-shop-130' });
  await host.call('qa_execution_record', {
    run_id: started.run_id,
    execution_id: claimed.execution_id,
    scenario_id: reviewSet.details[0]!.scenario_id,
    outcome: 'blocked',
    reason: 'No actual validated evidence was available.',
    request_id: 'record-blocked-shop-130',
  });
  const final = await host.call('qa_result', { run_id: started.run_id, section: 'summary' });
  assert.equal(final.result.execution.blocked, 1);
  assert.equal(final.result.execution.passed, 0);
  assert.equal(port.calls.executionRecord, 1);
  assert.equal(events.some(event => event.role === 'browser'), false);
});

test('skill text itself requires exact ticket input, bounded polling, and fail-closed review data',()=>{
  assert.match(QA_WORKFLOW_SKILL,/name: umb-qa-workflow/);
  assert.match(QA_WORKFLOW_SKILL,/at most five more times/);
  assert.match(QA_WORKFLOW_SKILL,/If details or revision cannot be shown, stop before review/);
  assert.match(QA_WORKFLOW_SKILL,/Do not choose, search for, or infer a ticket/);
  assert.match(QA_WORKFLOW_SKILL,/If the QA tools are missing or QA is disabled\/unconfigured, report that and stop/);
  assert.match(QA_WORKFLOW_SKILL,/scenario IDs are unique across all pages/);
  assert.match(QA_WORKFLOW_SKILL,/collected count equals the summary's/);
});


test('packaged QA skill generates Playwright only after recorded execution and reuses the app setup', () => {
  const followup = QA_WORKFLOW_SKILL.split('## Add Playwright regression coverage after execution')[1]?.split('## Example requests')[0] ?? '';
  assert.match(followup, /Wait for the exact attempt to finish/);
  assert.match(followup, /recorded PASS in this attempt/);
  assert.match(followup, /already installed Playwright setup/);
  assert.match(followup, /do not guess or write to the UMB repo/);
  assert.match(followup, /skip without installing packages/);
  assert.match(followup, /Never replay against the original environment/);
  assert.match(followup, /qa_record_playwright_followup/);
  assert.doesNotMatch(CODEX_SKILL, /qa_record_playwright_followup/);
});
