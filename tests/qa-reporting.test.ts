import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { QaExecutionAttemptSnapshot, QaReportRunSnapshot } from '../src/qa/persistence.js';
import {
  QaReportError,
  QaReportingService,
  buildQaReportPublicationSummary,
  buildQaReportDocument,
  renderQaReport,
  type QaReportDataPort,
  type QaReportSupplementPort,
} from '../src/qa/reporting.js';
import { parseGherkin } from '../src/qa/validation.js';
import type { QaProjectIdentity, QaRunRequest, Scenario, Decision, CoverageReport, ExecutionReference } from '../src/qa/contracts/index.js';
import { qaContractFixtureContext, qaContractFixtures, qaContractFixtureScenarios } from './fixtures/qa-contracts.js';

const project = qaContractFixtureContext.project as QaProjectIdentity;
const runRequest = structuredClone(qaContractFixtures.QaRunRequestSchema.valid) as QaRunRequest;
const scenarios = structuredClone(qaContractFixtureContext.scenarios) as Scenario[];
const coverage = structuredClone(qaContractFixtures.CoverageReportSchema.valid) as CoverageReport;
const reference = structuredClone(qaContractFixtures.ExecutionReferenceSchema.valid) as ExecutionReference;
const approval = structuredClone(qaContractFixtureScenarios.partialApproval) as Decision;

function reportSnapshot(overrides: Partial<QaReportRunSnapshot> = {}): QaReportRunSnapshot {
  const run = {
    run_id: 'qa-run-1',
    project,
    request: runRequest,
    lifecycle: { status: 'awaiting_review', generation_status: 'awaiting_review', execution_status: 'not_started' },
    scenario_set_revision: 'set:7',
    scenarios: structuredClone(scenarios),
    coverage: structuredClone(coverage),
    summary: 'Scenarios are ready for review.',
    progress: { stage: 'complete' },
    token_usage: { input_tokens: 123, output_tokens: 45 },
    cancel_requested: false,
    resumable: false,
    created_at: '2026-12-03T12:00:00.000Z',
    updated_at: '2026-12-03T12:05:00.000Z',
  } as QaReportRunSnapshot['run'];
  const base: QaReportRunSnapshot = { run, execution_attempts: [] };
  return { ...base, ...overrides, run: { ...run, ...overrides.run } };
}

function passedAttempt(): QaExecutionAttemptSnapshot {
  return {
    attempt_id: 'attempt-1',
    attempt_number: 1,
    status: 'completed',
    started_at: '2026-12-03T12:10:00.000Z',
    finished_at: '2026-12-03T12:11:00.000Z',
    summary: 'provider stack trace must not appear in the report',
    scenario_set_revision: 'set:7',
    selected_scenario_revisions: [{ scenario_id: 'scenario-search', revision: 3, content_hash: 'a'.repeat(64) }],
    results: [{ request_id: 'request-1', scenario_id: 'scenario-search', outcome: 'passed', evidence_refs: [reference] }],
  };
}

async function tempRoot(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'umb-qa-report-'));
}

function dataPort(snapshot: QaReportRunSnapshot): QaReportDataPort {
  return { getReportSnapshot: () => structuredClone(snapshot) };
}

test('QA report renderers are deterministic, include source and execution evidence, and emit valid Gherkin', () => {
  const fullApproval = { ...approval, selected_scenario_ids: scenarios.map(scenario => scenario.scenario_id) } as Decision;
  const snapshot = reportSnapshot({
    run: { ...reportSnapshot().run, lifecycle: { status: 'partial', generation_status: 'approved_for_execution', execution_status: 'partial' } },
    latest_decision: fullApproval,
    execution_attempts: [passedAttempt()],
  });
  const document = buildQaReportDocument(snapshot, {
    change_risks: { status: 'available', items: [{ risk_id: 'risk-1', category: 'auth', summary: 'Login behavior changed.' }] },
    context_omissions: { status: 'available', items: [{ item_id: 'evidence-omitted', reason: 'pack_budget_exceeded' }] },
    unresolved_questions: { status: 'available', items: [{ question_id: 'question-1', text: 'Should the session expire?', requirement_ids: ['req-search'] }] },
  });
  const first = renderQaReport(document);
  const second = renderQaReport(document);
  assert.deepEqual(first, second);
  assert.equal(document.state, 'executed');
  assert.equal(document.review?.scenario_set_revision, 'set:7');
  assert.equal(document.scenarios[0]?.status, 'passed');
  assert.deepEqual(document.scenarios[0]?.evidence_refs, [reference]);
  assert.equal(document.coverage.approved_only.coverage_percent, 100);
  assert.equal(document.coverage.observed_pass.coverage_percent, 50);
  for (const content of [first.markdown, first.json, first.gherkin]) assert.doesNotMatch(content, /provider stack trace/u);
  assert.match(first.markdown, /Observed pass/u);
  assert.match(first.markdown, /evidence:evidence-1@run:qa-1/u);
  assert.equal(JSON.parse(first.json).run_id, 'qa-run-1');
  assert.match(first.gherkin, /Scenario: Search for a matching record/u);
  assert.equal(parseGherkin(first.gherkin).ok, true);
});

test('report lifecycle distinguishes draft, reviewed, executed, failed, blocked, and cancelled', () => {
  const draft = buildQaReportDocument(reportSnapshot());
  assert.equal(draft.state, 'draft');
  assert.equal(draft.change_risks.status, 'unavailable');
  assert.equal(draft.context_omissions.status, 'unavailable');
  assert.equal(draft.unresolved_questions.status, 'unavailable');

  const reviewed = buildQaReportDocument(reportSnapshot({ latest_decision: { ...approval, decision: 'reject', selected_scenario_ids: [], host_authorization: undefined } as Decision }));
  assert.equal(reviewed.state, 'reviewed');
  assert.equal(reviewed.scenarios[0]?.status, 'rejected');

  const executed = buildQaReportDocument(reportSnapshot({
    run: { ...reportSnapshot().run, lifecycle: { status: 'partial', generation_status: 'approved_for_execution', execution_status: 'partial' } },
    latest_decision: approval,
    execution_attempts: [{ ...passedAttempt(), status: 'partial', results: [{ request_id: 'request-1', scenario_id: 'scenario-search', outcome: 'failed', reason: 'assertion failed' }] }],
  }));
  assert.equal(executed.state, 'executed');
  assert.equal(executed.scenarios[0]?.status, 'failed');
  assert.equal(executed.scenarios[1]?.status, 'not_run');
  assert.equal(executed.execution_attempts[0]?.results[0]?.outcome, 'failed');
  const executedRender = renderQaReport(executed);
  for (const content of [executedRender.markdown, executedRender.json, executedRender.gherkin]) assert.doesNotMatch(content, /provider stack trace|assertion failed/u);

  const failed = buildQaReportDocument(reportSnapshot({
    run: { ...reportSnapshot().run, lifecycle: { status: 'blocked', generation_status: 'blocked', execution_status: 'not_started' }, failure: { code: 'generation_failed', message: 'details omitted', retryable: false } },
  }));
  assert.equal(failed.state, 'failed');
  assert.deepEqual(failed.failure, { code: 'generation_failed' });

  const blocked = buildQaReportDocument(reportSnapshot({
    run: { ...reportSnapshot().run, lifecycle: { status: 'blocked', generation_status: 'approved_for_execution', execution_status: 'blocked' } },
    latest_decision: approval,
  }));
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.scenarios[0]?.status, 'blocked');

  const cancelled = buildQaReportDocument(reportSnapshot({
    run: { ...reportSnapshot().run, lifecycle: { status: 'cancelled', generation_status: 'cancelled', execution_status: 'not_started' } },
  }));
  assert.equal(cancelled.state, 'cancelled');

  const staleApproval = buildQaReportDocument(reportSnapshot({ latest_decision: { ...approval, scenario_set_revision: 'set:6' } as Decision }));
  assert.equal(staleApproval.review?.matches_current_revision, false);
  assert.equal(staleApproval.coverage.approved_only.coverage_percent, 0);
});

test('report sanitizes known and common secret forms and keeps missing supplement data explicit', () => {
  const secretScenario = structuredClone(scenarios[0]!) as Scenario;
  const modified = { ...secretScenario, title: 'Use secret-value', description: 'Authorization: abc123 Bearer super-token', steps: secretScenario.steps.map(step => ({ ...step, instruction: `Use secret-value and token=password123` })) } as Scenario;
  const document = buildQaReportDocument(reportSnapshot({ run: { ...reportSnapshot().run, scenarios: [modified] } }), {}, ['secret-value']);
  const output = renderQaReport(document);
  for (const value of [output.markdown, output.json, output.gherkin]) {
    assert.doesNotMatch(value, /secret-value|abc123|super-token|password123/u);
    assert.match(value, /REDACTED/u);
  }
  assert.equal(document.change_risks.status, 'unavailable');
});

test('publication summary exposes bounded metrics and local artifact refs without source or scenario prose', () => {
  const document = buildQaReportDocument(reportSnapshot());
  const summary = buildQaReportPublicationSummary(document, [{ format: 'markdown', path: '.umb/artifacts/.umb-managed/qa-reports/report.md', sha256: 'a'.repeat(64), byte_length: 120 }]);
  assert.match(summary, /Generated coverage:/u);
  assert.match(summary, /Observed pass coverage:/u);
  assert.match(summary, /report\.md/u);
  assert.doesNotMatch(summary, /Search returns matching records|Search for a matching record/u);
  assert.ok(Buffer.byteLength(summary, 'utf8') <= 6_000);
});

test('read-only result view pages scenarios with opaque cursors and never exports files', async () => {
  const root = await tempRoot();
  try {
    const service = new QaReportingService({ data: dataPort(reportSnapshot()), project_root: root });
    const first = await service.getResultView({ contract_version: 1, project, run_id: 'qa-run-1', page_size: 1 });
    assert.equal(first.scenarios.length, 1);
    assert.ok(first.next_cursor);
    assert.equal(first.artifact_refs.length, 0);
    const second = await service.getResultView({ contract_version: 1, project, run_id: 'qa-run-1', page_size: 1, cursor: first.next_cursor });
    assert.equal(second.scenarios.length, 1);
    assert.equal(second.next_cursor, undefined);
    await assert.rejects(service.getResultView({ contract_version: 1, project: { ...project, environment_id: 'production' }, run_id: 'qa-run-1' }), QaReportError);
    await assert.rejects(service.getResultView({ contract_version: 1, project, run_id: 'qa-run-1', cursor: Buffer.from('qa-run-other\0-1').toString('base64url') }), /cursor/u);
    await assert.rejects(service.getResultView({ contract_version: 1, project, run_id: 'qa-run-1', cursor: Buffer.from('qa-run-1\0').toString('base64url') }), /cursor/u);
    await assert.rejects(readFile(path.join(root, '.umb', 'artifacts')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('exports project-confined Markdown, JSON, and Gherkin with immutable version paths and explicit replacement', async () => {
  const root = await tempRoot();
  try {
    const service = new QaReportingService({ data: dataPort(reportSnapshot()), project_root: root, artifact_directory: './artifacts' });
    const first = await service.export(project, 'qa-run-1');
    assert.equal(first.artifact_refs.length, 3);
    assert.equal(first.reused, false);
    for (const ref of first.artifact_refs) assert.ok(ref.path.startsWith('artifacts/.umb-managed/qa-reports/'));
    const repeated = await service.export(project, 'qa-run-1');
    assert.equal(repeated.reused, true);
    const markdownPath = path.join(root, first.artifact_refs.find(ref => ref.format === 'markdown')!.path);
    await writeFile(markdownPath, 'edited', 'utf8');
    await assert.rejects(service.export(project, 'qa-run-1'), (error: unknown) => error instanceof QaReportError && error.code === 'path_conflict');
    const repaired = await service.export(project, 'qa-run-1', { overwrite: true });
    assert.equal(repaired.reused, false);
    assert.match(await readFile(markdownPath, 'utf8'), /^# QA Report/u);
    const view = await service.getResultView({ contract_version: 1, project, run_id: 'qa-run-1' });
    assert.equal(view.artifact_refs.length, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('export rejects artifact size overflow and symlink escapes', async () => {
  const root = await tempRoot();
  try {
    const tooSmall = new QaReportingService({ data: dataPort(reportSnapshot()), project_root: root, limits: { max_file_bytes: 10 } });
    await assert.rejects(tooSmall.export(project, 'qa-run-1'), (error: unknown) => error instanceof QaReportError && error.code === 'capacity_exceeded');

    const outside = await tempRoot();
    await mkdir(path.join(root, 'artifacts'), { recursive: true });
    await symlink(outside, path.join(root, 'artifacts', '.umb-managed'));
    const service = new QaReportingService({ data: dataPort(reportSnapshot()), project_root: root, artifact_directory: './artifacts' });
    await assert.rejects(service.export(project, 'qa-run-1'));
    await rm(outside, { recursive: true, force: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('export rejects artifact-directory traversal before creating files outside the project', async () => {
  const root = await tempRoot();
  const outsideName = `${path.basename(root)}-escaped`;
  const outside = path.resolve(root, '..', outsideName);
  try {
    const service = new QaReportingService({ data: dataPort(reportSnapshot()), project_root: root, artifact_directory: `../${outsideName}` });
    await assert.rejects(service.export(project, 'qa-run-1'));
    await assert.rejects(lstat(outside), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('supplement provider failures are represented as unavailable without leaking provider details', async () => {
  const failing: QaReportSupplementPort = { getSupplement: async () => { throw new Error('JIRA_API_TOKEN=do-not-leak'); } };
  const root = await tempRoot();
  try {
    const service = new QaReportingService({ data: dataPort(reportSnapshot()), project_root: root, supplement: failing });
    const preview = await service.preview(project, 'qa-run-1');
    assert.equal(preview.document.change_risks.status, 'unavailable');
    assert.doesNotMatch(preview.markdown, /do-not-leak|JIRA_API_TOKEN/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
