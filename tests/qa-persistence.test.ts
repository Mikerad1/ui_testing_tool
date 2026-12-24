import { test } from 'node:test';
import { readStudioJiraStatuses, studioQaHistoryDetail } from '../src/studio/qa-history.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { CURRENT_SCHEMA_VERSION, Store } from '../src/memory/store.js';
import { migrateQaPersistenceV19 } from '../src/qa/schema-v19.js';
import { migrateQaPersistenceV20 } from '../src/qa/schema-v20.js';
import { QaPersistenceError, type QaExecutionResultInput } from '../src/qa/persistence.js';
import { studioJiraTestPublication } from '../src/studio/qa-jira-publish.js';
import {
  type ContextPack,
  type CoverageReport,
  type Decision,
  type ExecutionHandoffManifest,
  type ExecutionReference,
  type QaProjectIdentity,
  type QaRunRequest,
  type Scenario,
} from '../src/qa/contracts/index.js';
import {
  qaContractFixtures,
  qaContractFixtureContext,
  qaContractFixtureScenarios,
} from './fixtures/qa-contracts.js';

const project = qaContractFixtureContext.project as QaProjectIdentity;
const requestFixture = qaContractFixtures.QaRunRequestSchema.valid;
const contextFixture = qaContractFixtures.ContextPackSchema.valid as ContextPack;
const scenariosFixture = qaContractFixtureContext.scenarios as readonly Scenario[];
const coverageFixture = qaContractFixtures.CoverageReportSchema.valid as CoverageReport;
const referenceFixture = qaContractFixtures.ExecutionReferenceSchema.valid as ExecutionReference;

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'umb-qa-persistence-'));
  return { directory, filename: path.join(directory, 'memory.sqlite') };
}

function request(key: string): QaRunRequest {
  return { ...structuredClone(requestFixture), idempotency_key: key } as QaRunRequest;
}

function assertQaError(operation: () => unknown, code: string): void {
  assert.throws(operation, (error: unknown) => {
    assert(error instanceof QaPersistenceError);
    assert.equal(error.code, code);
    return true;
  });
}

function dropQaTables(database: Database.Database): void {
  database.exec('DROP TABLE IF EXISTS session_worktrees');
  database.exec('DROP TABLE IF EXISTS workflow_run_state');
  const tables = [
    'qa_execution_reconciliations',
    'qa_execution_results',
    'qa_execution_attempts',
    'qa_xray_imports',
    'qa_github_publications',
    'qa_jira_test_issues',
    'qa_forge_context',
    'qa_validated_references',
    'qa_decisions',
    'qa_scenario_sets',
    'qa_scenarios',
    'qa_run_stages',
    'qa_stage_dependencies',
    'qa_stage_results',
    'qa_evidence',
    'qa_run_sources',
    'qa_runs',
  ];
  for (const table of tables) database.exec('DROP TABLE IF EXISTS ' + table);
  database.exec('DROP TABLE IF EXISTS dev_history');
  database.prepare('DELETE FROM schema_migrations WHERE version IN (19,20,21,22,23,24,25,26,27,28)').run();
}

function decisionFor(runId: string, scenarios: readonly Scenario[], suffix: string): Decision {
  const base = structuredClone(qaContractFixtureScenarios.partialApproval) as Record<string, any>;
  return {
    ...base,
    decision_id: 'decision-' + suffix,
    project,
    generation_run_id: runId,
    scenario_set_revision: 'set:7',
    scenario_revisions: scenarios.map(scenario => ({
      scenario_id: scenario.scenario_id,
      revision: scenario.revision,
      content_hash: scenario.content_hash,
    })),
    selected_scenario_ids: [scenarios[0]!.scenario_id],
    idempotency_key: 'review-' + suffix,
    decided_at: '2026-12-03T12:05:00.000Z',
    host_authorization: {
      source: 'authenticated_host',
      explicit_human_approval: true,
      authorization_id: 'authorization-' + suffix,
      authorized_at: '2026-12-03T12:05:00.000Z',
    },
  } as Decision;
}

function handoffFor(
  runId: string,
  decision: Decision,
  reference: ExecutionReference,
  idempotencyKey: string,
): ExecutionHandoffManifest {
  const selected = new Set(decision.selected_scenario_ids);
  return {
    contract_version: 1,
    run_id: runId,
    project,
    target: project,
    idempotency_key: idempotencyKey,
    scenario_set_revision: decision.scenario_set_revision,
    selected_scenario_revisions: decision.scenario_revisions.filter(item => selected.has(item.scenario_id)),
    decision,
    validated_references: [reference],
    created_at: '2026-12-03T12:06:00.000Z',
  } as ExecutionHandoffManifest;
}

function resultFor(scenarioId: string, requestId: string, reference?: ExecutionReference): QaExecutionResultInput {
  return {
    request_id: requestId,
    scenario_id: scenarioId,
    outcome: 'passed',
    evidence_refs: reference ? [reference] : [],
  };
}

async function prepareApprovedRun(store: Store, suffix: string, input = request('start-' + suffix), beforeReview?: (runId: string, scenario: Scenario) => void) {
  const start = store.qa.startRun(input);
  const runId = start.run_id;
  const owner = 'generation-' + suffix;
  store.qa.claimGeneration(project, runId, owner);
  store.qa.saveContextPack(project, runId, owner, structuredClone(contextFixture), { input_tokens: 7, output_tokens: 2 });
  const scenarios = structuredClone(scenariosFixture) as Scenario[];
  store.qa.saveScenarioSet({
    project,
    run_id: runId,
    owner_id: owner,
    scenario_set_revision: 'set:7',
    scenarios,
    coverage: structuredClone(coverageFixture),
    summary: 'Scenarios are ready for review.',
  });
  beforeReview?.(runId, scenarios[0]!);
  const decision = decisionFor(runId, scenarios, suffix);
  store.qa.recordDecision(project, runId, decision);
  const reference = structuredClone(referenceFixture) as ExecutionReference;
  store.qa.recordValidatedReference(project, runId, reference);
  const manifest = handoffFor(runId, decision, reference, 'execute-' + suffix);
  return { runId, owner, scenarios, decision, reference, manifest };
}

test('schema v19 upgrades atomically and rolls back a failed QA migration', async () => {
  const f = await fixture();
  let store: Store | undefined;
  try {
    store = new Store(f.filename, 'storefront');
    assert.equal(CURRENT_SCHEMA_VERSION, 28);
    store.createRun('memory-run');
    const nodeCount = (store.db.prepare('SELECT count(*) count FROM nodes WHERE project_id=?').get('storefront') as { count: number }).count;
    store.close();
    store = undefined;

    const native = new Database(f.filename);
    dropQaTables(native);
    native.exec("CREATE TRIGGER fail_qa_v19 BEFORE INSERT ON schema_migrations WHEN NEW.version=19 BEGIN SELECT RAISE(ABORT,'forced QA migration failure'); END");
    assert.throws(() => migrateQaPersistenceV19(native), /forced QA migration failure/);
    const qaTableCount = (native.prepare("SELECT count(*) count FROM sqlite_master WHERE type='table' AND name LIKE 'qa_%'").get() as { count: number }).count;
    assert.equal(qaTableCount, 0);
    assert.equal((native.prepare('SELECT max(version) version FROM schema_migrations').get() as { version: number }).version, 18);
    assert.equal((native.prepare('SELECT count(*) count FROM nodes WHERE project_id=?').get('storefront') as { count: number }).count, nodeCount);
    native.exec('DROP TRIGGER fail_qa_v19');
    native.close();

    store = await Store.open(f.filename, 'storefront');
    assert.equal((store.db.prepare('SELECT max(version) version FROM schema_migrations').get() as { version: number }).version, 28);
    assert.equal((store.db.prepare('SELECT count(*) count FROM nodes WHERE project_id=?').get('storefront') as { count: number }).count, nodeCount);
    assert(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='qa_runs'").get());
  } finally {
    store?.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test('schema v20 host-generation and Xray migration is atomic and restart-safe', async () => {
  const f = await fixture();
  let store: Store | undefined;
  try {
    store = new Store(f.filename, 'storefront');
    store.close();
    store = undefined;
    const native = new Database(f.filename);
    native.exec('DROP TABLE qa_xray_imports; ALTER TABLE qa_runs DROP COLUMN host_generation_pending; DELETE FROM schema_migrations WHERE version=20');
    native.exec("CREATE TRIGGER fail_qa_v20 BEFORE INSERT ON schema_migrations WHEN NEW.version=20 BEGIN SELECT RAISE(ABORT,'forced QA v20 migration failure'); END");
    assert.throws(() => migrateQaPersistenceV20(native), /forced QA v20 migration failure/);
    assert.equal(native.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='qa_xray_imports'").get(), undefined);
    assert.equal((native.prepare("SELECT count(*) count FROM pragma_table_info('qa_runs') WHERE name='host_generation_pending'").get() as { count: number }).count, 0);
    assert.equal(native.prepare('SELECT 1 FROM schema_migrations WHERE version=20').get(), undefined);
    native.exec('DROP TRIGGER fail_qa_v20');
    native.close();

    store = await Store.open(f.filename, 'storefront');
    assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='qa_xray_imports'").get() !== undefined, true);
    assert.equal((store.db.prepare("SELECT count(*) count FROM pragma_table_info('qa_runs') WHERE name='host_generation_pending'").get() as { count: number }).count, 1);
    assert.equal((store.db.prepare('SELECT max(version) version FROM schema_migrations').get() as { version: number }).version, 28);
  } finally {
    store?.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test('schema v24 adds Playwright history to an existing v23 database', async () => {
  const { filename, directory } = await fixture();
  try {
    const store = new Store(filename, project.project_id, project.environment_id);
    const { runId } = await prepareApprovedRun(store, 'playwright-v23');
    store.close();
    const old = new Database(filename);
    old.exec('DROP TABLE session_worktrees; ALTER TABLE qa_execution_attempts DROP COLUMN playwright_followup_json; DROP TABLE dev_history; DROP TABLE qa_jira_test_issues; DROP TABLE qa_forge_context; DELETE FROM schema_migrations WHERE version IN (24,25,26,27,28)');
    old.close();
    const upgraded = await Store.open(filename, project.project_id, project.environment_id);
    try {
      assert.equal(upgraded.qa.getRun(project, runId).run_id, runId);
      assert(upgraded.db.prepare("SELECT 1 FROM pragma_table_info('qa_execution_attempts') WHERE name='playwright_followup_json'").get());
    } finally { upgraded.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('start and stage writes are idempotent, source revisions invalidate dependent stages, and ContextPack evidence stays in QA storage', async () => {
  const f = await fixture();
  let store: Store | undefined;
  try {
    store = new Store(f.filename, 'storefront');
    const run1 = store.qa.startRun(request('start-cache-one'));
    const duplicateStart = store.qa.startRun(request('start-cache-one'));
    assert.equal(duplicateStart.created, false);
    assert.equal(duplicateStart.run_id, run1.run_id);
    assert.equal(store.qa.getRun(project, run1.run_id).request.azure_devops_work_item_id, undefined, 'persisted requests from before the optional field remain readable without fabricated IDs');
    assertQaError(() => store!.qa.startRun({ ...request('start-cache-one'), requested_by: 'different-user' }), 'conflict');
    const adoBound = { ...request('start-ado-bound'), azure_devops_work_item_id: 12345 };
    const adoRun = store.qa.startRun(adoBound);
    assert.equal(store.qa.startRun(adoBound).created, false);
    assert.equal(store.qa.getRun(project, adoRun.run_id).request.azure_devops_work_item_id, 12345);
    assertQaError(() => store!.qa.startRun({ ...adoBound, azure_devops_work_item_id: 54321 }), 'conflict');

    const owner1 = 'worker-cache-one';
    store.qa.claimGeneration(project, run1.run_id, owner1);
    const pack = structuredClone(contextFixture) as ContextPack;
    const firstContext = store.qa.saveContextPack(project, run1.run_id, owner1, pack, { input_tokens: 7, output_tokens: 2 });
    assert.equal(firstContext.reused, false);
    assert.equal((store.db.prepare('SELECT count(*) count FROM qa_evidence WHERE project_id=? AND environment_id=? AND run_id=?').get(project.project_id, project.environment_id, run1.run_id) as { count: number }).count, 1);

    const sourceRef = requestFixture.source_refs[0];
    const dependency = { source_ref: sourceRef, content_hash: 'a'.repeat(64) };
    store.qa.writeStageResult({
      run_id: run1.run_id, project, owner_id: owner1, stage: 'lookup',
      input: { query: 'same source revision' }, dependencies: [dependency],
      payload: { selected: ['source-1'] }, token_usage: { input_tokens: 3, output_tokens: 1 },
    });
    store.qa.writeStageResult({
      run_id: run1.run_id, project, owner_id: owner1, stage: 'generation',
      input: { prompt_revision: 'p1' }, dependencies: [dependency],
      payload: { draft: 'draft one' }, token_usage: { input_tokens: 4, output_tokens: 5 },
    });

    const run2 = store.qa.startRun(request('start-cache-two'));
    const owner2 = 'worker-cache-two';
    store.qa.claimGeneration(project, run2.run_id, owner2);
    const cachedContext = store.qa.saveContextPack(project, run2.run_id, owner2, pack, { input_tokens: 7, output_tokens: 2 });
    assert.equal(cachedContext.reused, true);
    const cachedLookup = store.qa.writeStageResult({
      run_id: run2.run_id, project, owner_id: owner2, stage: 'lookup',
      input: { query: 'same source revision' }, dependencies: [dependency],
      payload: { selected: ['source-1'] }, token_usage: { input_tokens: 3, output_tokens: 1 },
    });
    assert.equal(cachedLookup.reused, true);
    assert.equal((store.db.prepare('SELECT count(*) count FROM qa_stage_results WHERE project_id=? AND environment_id=? AND stage=?').get(project.project_id, project.environment_id, 'lookup') as { count: number }).count, 1);

    const requirementRef = pack.source_refs.find(ref => ref.source_type === 'requirement')!;
    const changedRef = { ...requirementRef, revision: 'jira:44' };
    const changedPack: ContextPack = {
      ...pack,
      source_refs: pack.source_refs.map(ref => ref.source_id === requirementRef.source_id ? changedRef : ref),
      requirements: pack.requirements.map(requirement => ({
        ...requirement,
        source_refs: requirement.source_refs.map(ref => ref.source_id === requirementRef.source_id ? changedRef : ref),
      })),
    };
    const newContext = store.qa.saveContextPack(project, run1.run_id, owner1, changedPack, { input_tokens: 7, output_tokens: 2 });
    assert.equal(newContext.reused, false);
    assert.equal(store.qa.readStageResult(project, run1.run_id, 'generation'), null);
    assert.equal((store.db.prepare('SELECT count(*) count FROM qa_evidence WHERE project_id=? AND environment_id=? AND run_id=?').get(project.project_id, project.environment_id, run1.run_id) as { count: number }).count, 1);
    assert.equal((store.qa.getRun(project, run1.run_id).token_usage.input_tokens), 7);
  } finally {
    store?.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test('generation ownership and checkpoints survive restart, with project/environment scoped lookup and cancellation state', async () => {
  const f = await fixture();
  let store: Store | undefined;
  try {
    const input = request('restart-key');
    store = new Store(f.filename, 'storefront');
    const run = store.qa.startRun(input);
    store.qa.claimGeneration(project, run.run_id, 'before-restart');
    const dependency = { source_ref: input.source_refs[0], content_hash: 'b'.repeat(64) };
    store.qa.updateProgress(project, run.run_id, 'before-restart', { stage: 'retrieval', completed: 1, total: 3 });
    store.qa.writeStageResult({
      run_id: run.run_id, project, owner_id: 'before-restart', stage: 'retrieval',
      input: { source_revision: input.source_refs[0].revision }, dependencies: [dependency],
      payload: { cached: true }, token_usage: { input_tokens: 11, output_tokens: 2 },
    });
    store.close();
    store = new Store(f.filename, 'storefront');

    assert.deepEqual(store.qa.recoverInterrupted(project), { generation_released: 1, execution_interrupted: 0 });
    const resumed = store.qa.getRun(project, run.run_id);
    assert.equal(resumed.resumable, true);
    assert.equal(resumed.progress.resumed, 1);
    assert.deepEqual(store.qa.readStageResult(project, run.run_id, 'retrieval')?.payload, { cached: true });
    store.qa.claimGeneration(project, run.run_id, 'after-restart');
    const replayedStage = store.qa.writeStageResult({
      run_id: run.run_id, project, owner_id: 'after-restart', stage: 'retrieval',
      input: { source_revision: input.source_refs[0].revision }, dependencies: [dependency],
      payload: { cached: true }, token_usage: { input_tokens: 11, output_tokens: 2 },
    });
    assert.equal(replayedStage.reused, true);
    assert.equal((store.db.prepare('SELECT count(*) count FROM qa_stage_results WHERE project_id=? AND environment_id=? AND stage=?').get(project.project_id, project.environment_id, 'retrieval') as { count: number }).count, 1);

    assertQaError(() => store!.qa.getRun({ project_id: 'another-project', environment_id: project.environment_id }, run.run_id), 'environment_mismatch');
    assertQaError(() => store!.qa.getRun({ ...project, environment_id: 'another-environment' }, run.run_id), 'not_found');
    assert.equal(store.qa.requestCancel(project, run.run_id), true);
    assert.equal(store.qa.requestCancel(project, run.run_id), false);
    assert.equal(store.qa.getRun(project, run.run_id).cancel_requested, true);
    assertQaError(() => store!.qa.writeStageResult({
      run_id: run.run_id, project, owner_id: 'after-restart', stage: 'later',
      input: {}, payload: {},
    }), 'cancelled');
  } finally {
    store?.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test('reviews and execution claims reject stale revisions, preserve append-only decisions, and make results idempotent', async () => {
  const f = await fixture();
  let store: Store | undefined;
  try {
    store = new Store(f.filename, 'storefront');
    const prepared = await prepareApprovedRun(store, 'review-flow', {...request('start-review-flow'),requirement_ids:['QA-101']});
    const duplicateDecision = store.qa.recordDecision(project, prepared.runId, prepared.decision);
    assert.equal(duplicateDecision.created, false);
    assert.equal(duplicateDecision.decision.decision_id, prepared.decision.decision_id);
    const decisionAudit = store.db.prepare(
      'SELECT decision_json FROM qa_decisions WHERE project_id=? AND environment_id=? AND run_id=? AND decision_id=?',
    ).get(project.project_id, project.environment_id, prepared.runId, prepared.decision.decision_id) as { decision_json: string };
    const auditedDecision = JSON.parse(decisionAudit.decision_json) as Decision;
    assert.equal(auditedDecision.host_authorization?.source, 'authenticated_host');
    assert.equal(auditedDecision.host_authorization?.explicit_human_approval, true);
    assert.equal(auditedDecision.host_authorization?.authorization_id, prepared.decision.host_authorization?.authorization_id);

    const claim = store.qa.claimExecution(project, prepared.runId, prepared.manifest, 'browser-worker');
    assert.equal(claim.created, true);
    assert.equal(store.qa.getClaimedScreenshotTicket(project,'browser-worker'),'QA-101');
    assert.equal(store.qa.getClaimedScreenshotTicket(project,'other-browser-worker'),undefined);
    assert.equal(store.qa.getClaimedScreenshotTicket({...project,environment_id:'other'},'browser-worker'),undefined);
    const claimAudit = store.db.prepare(
      'SELECT status,manifest_json FROM qa_execution_attempts WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=?',
    ).get(project.project_id, project.environment_id, prepared.runId, claim.attempt_id) as { status: string; manifest_json: string };
    assert.equal(claimAudit.status, 'claimed');
    const auditedManifest = JSON.parse(claimAudit.manifest_json) as ExecutionHandoffManifest;
    assert.equal(auditedManifest.decision.host_authorization?.authorization_id, prepared.decision.host_authorization?.authorization_id);
    const duplicateClaim = store.qa.claimExecution(project, prepared.runId, prepared.manifest, 'browser-worker');
    assert.equal(duplicateClaim.created, false);
    assert.equal(duplicateClaim.attempt_id, claim.attempt_id);
    const competingManifest = { ...prepared.manifest, idempotency_key: 'competing-execution-key' };
    assertQaError(() => store!.qa.claimExecution(project, prepared.runId, competingManifest, 'other-browser-worker'), 'active_owner_conflict');

    const result = resultFor(prepared.decision.selected_scenario_ids[0]!, 'result-key', prepared.reference);
    assert.equal(store.qa.recordExecutionResult(project, prepared.runId, claim.attempt_id, 'browser-worker', result).created, true);
    assert.equal(store.qa.recordExecutionResult(project, prepared.runId, claim.attempt_id, 'browser-worker', result).created, false);
    assertQaError(() => store!.qa.recordExecutionResult(project, prepared.runId, claim.attempt_id, 'browser-worker', { ...result, outcome: 'failed' }), 'conflict');
    store.qa.finishExecution(project, prepared.runId, claim.attempt_id, 'browser-worker', 'completed', 'All approved scenarios completed.');
    store.qa.finishExecution(project, prepared.runId, claim.attempt_id, 'browser-worker', 'completed', 'All approved scenarios completed.');
    assert.equal(store.qa.getRun(project, prepared.runId).lifecycle.status, 'completed');
    assert.equal(store.qa.getClaimedScreenshotTicket(project,'browser-worker'),undefined);
    assertQaError(() => store!.qa.claimExecution(project, prepared.runId, { ...prepared.manifest, idempotency_key: 'retry-completed-run' }, 'retry-worker'), 'invalid_state');
    const reportSnapshot = store.qa.getReportSnapshot(project, prepared.runId);
    assert.equal(reportSnapshot.run.run_id, prepared.runId);
    assert.equal(reportSnapshot.latest_decision?.decision_id, prepared.decision.decision_id);
    assert.equal(reportSnapshot.execution_attempts.length, 1);
    assert.equal(reportSnapshot.execution_attempts[0]?.results[0]?.outcome, 'passed');
    assert.deepEqual(reportSnapshot.execution_attempts[0]?.results[0]?.evidence_refs, [prepared.reference]);
    assertQaError(() => store!.qa.getReportSnapshot({ ...project, environment_id: 'production' }, prepared.runId), 'not_found');

    const concurrent = await prepareApprovedRun(store, 'concurrent-claim');
    const competingClaims = await Promise.allSettled([
      Promise.resolve().then(() => store!.qa.claimExecution(project, concurrent.runId, { ...concurrent.manifest, idempotency_key: 'concurrent-claim-a' }, 'racer-a')),
      Promise.resolve().then(() => store!.qa.claimExecution(project, concurrent.runId, { ...concurrent.manifest, idempotency_key: 'concurrent-claim-b' }, 'racer-b')),
    ]);
    const successfulClaims = competingClaims.filter(result => result.status === 'fulfilled');
    const rejectedClaims = competingClaims.filter(result => result.status === 'rejected');
    assert.equal(successfulClaims.length, 1, 'one concurrent handoff owns the execution attempt');
    assert.equal(rejectedClaims.length, 1);
    const losingClaim = rejectedClaims[0];
    assert(losingClaim?.status === 'rejected');
    assertQaError(() => { throw losingClaim.reason; }, 'active_owner_conflict');
    assert.equal((store.db.prepare(
      'SELECT count(*) count FROM qa_execution_attempts WHERE project_id=? AND environment_id=? AND run_id=?',
    ).get(project.project_id, project.environment_id, concurrent.runId) as { count: number }).count, 1);

    const stale = await prepareApprovedRun(store, 'stale-approval');
    store.qa.claimGeneration(project, stale.runId, 'revision-worker');
    const revisedScenarios = stale.scenarios.map((scenario, index) => index === 0
      ? { ...scenario, revision: scenario.revision + 1, content_hash: 'c'.repeat(64), title: 'Revised approved scenario' }
      : scenario);
    store.qa.saveScenarioSet({
      project,
      run_id: stale.runId,
      owner_id: 'revision-worker',
      scenario_set_revision: 'set:8',
      scenarios: revisedScenarios,
      coverage: structuredClone(coverageFixture),
    });
    assertQaError(() => store!.qa.recordDecision(project, stale.runId, stale.decision), 'stale_revision');
    assertQaError(() => store!.qa.claimExecution(project, stale.runId, stale.manifest, 'stale-worker'), 'stale_revision');
  } finally {
    store?.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test('interrupted execution blocks automatic replay until explicit reconciliation', async () => {
  const f = await fixture();
  let store: Store | undefined;
  try {
    store = new Store(f.filename, 'storefront');
    const prepared = await prepareApprovedRun(store, 'interrupted');
    const first = store.qa.claimExecution(project, prepared.runId, prepared.manifest, 'first-executor');
    store.close();
    store = new Store(f.filename, 'storefront');

    assert.deepEqual(store.qa.recoverInterrupted(project), { generation_released: 0, execution_interrupted: 1 });
    assert.equal(store.qa.getRun(project, prepared.runId).lifecycle.status, 'blocked');
    assertQaError(() => store!.qa.claimExecution(project, prepared.runId, prepared.manifest, 'retry-worker'), 'execution_reconciliation_required');

    assert.deepEqual(
      store.qa.reconcileInterruptedExecution(project, prepared.runId, first.attempt_id, 'reconcile-key', 'retry', 'Verified that no browser action remains active.'),
      { created: true, resolution: 'retry' },
    );
    assert.equal(
      store.qa.reconcileInterruptedExecution(project, prepared.runId, first.attempt_id, 'reconcile-key', 'retry', 'Verified that no browser action remains active.').created,
      false,
    );
    const retryManifest = { ...prepared.manifest, idempotency_key: 'execute-after-reconcile' };
    const second = store.qa.claimExecution(project, prepared.runId, retryManifest, 'second-executor');
    assert.equal(second.attempt_number, 2);
    const result = resultFor(prepared.decision.selected_scenario_ids[0]!, 'result-after-reconcile');
    store.qa.recordExecutionResult(project, prepared.runId, second.attempt_id, 'second-executor', result);
    store.qa.finishExecution(project, prepared.runId, second.attempt_id, 'second-executor', 'completed', 'Reconciled retry completed.');
  } finally {
    store?.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test('finished partial, blocked, and cancelled executions can be retried as new attempts', async () => {
  const f = await fixture();
  let store: Store | undefined;
  try {
    store = new Store(f.filename, 'storefront');
    for (const outcome of ['partial', 'blocked', 'cancelled'] as const) {
      const prepared = await prepareApprovedRun(store, `retry-${outcome}`);
      const firstManifest = { ...prepared.manifest, idempotency_key: `first-${outcome}` };
      const first = store.qa.claimExecution(project, prepared.runId, firstManifest, 'first-executor');
      const firstResult = resultFor(prepared.decision.selected_scenario_ids[0]!, `first-result-${outcome}`);
      store.qa.recordExecutionResult(project, prepared.runId, first.attempt_id, 'first-executor', firstResult);
      if (outcome === 'blocked') {
        assert.deepEqual(store.qa.recoverInterrupted(project), { generation_released: 0, execution_interrupted: 1 });
        assertQaError(() => store!.qa.claimExecution(project, prepared.runId, { ...prepared.manifest, idempotency_key: 'before-reconcile' }, 'retry-executor'), 'execution_reconciliation_required');
        assert.deepEqual(
          store.qa.reconcileInterruptedExecution(project, prepared.runId, first.attempt_id, 'reconcile-blocked', 'blocked', 'First attempt was blocked.'),
          { created: true, resolution: 'blocked' },
        );
      } else {
        if (outcome === 'cancelled') assert.equal(store.qa.requestCancel(project, prepared.runId), true);
        store.qa.finishExecution(project, prepared.runId, first.attempt_id, 'first-executor', outcome, `First attempt ended ${outcome}.`);
      }

      const retryManifest = { ...prepared.manifest, idempotency_key: `retry-${outcome}` };
      const second = store.qa.claimExecution(project, prepared.runId, retryManifest, 'retry-executor');
      assert.equal(second.created, true);
      assert.equal(second.attempt_number, 2);
      const duplicate = store.qa.claimExecution(project, prepared.runId, retryManifest, 'retry-executor');
      assert.equal(duplicate.created, false);
      assert.equal(duplicate.attempt_id, second.attempt_id);
      assertQaError(() => store!.qa.claimExecution(project, prepared.runId, { ...prepared.manifest, idempotency_key: `competing-${outcome}` }, 'competing-executor'), 'active_owner_conflict');

      const retried = store.qa.getRun(project, prepared.runId);
      assert.equal(retried.lifecycle.execution_status, 'executing');
      assert.equal(retried.finished_at, undefined);
      assert.equal(retried.failure, undefined);
      assert.equal(retried.cancel_requested, false);
      assert.match(retried.summary, /Re-claimed \(attempt 2\)/);
      const report = store.qa.getReportSnapshot(project, prepared.runId);
      assert.equal(report.execution_attempts.length, 2);
      assert.equal(report.execution_attempts[0]?.status, outcome);
      assert.equal(report.execution_attempts[0]?.results[0]?.request_id, firstResult.request_id);
      assert.equal(report.execution_attempts[1]?.attempt_number, 2);
      assert.equal(report.execution_attempts[1]?.status, 'claimed');
      assert.equal(report.execution_attempts[1]?.results.length, 0);
      store.qa.finishExecution(project, prepared.runId, second.attempt_id, 'retry-executor', 'partial', 'Retry attempt ended for test cleanup.');
    }
  } finally {
    store?.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test('retention purges eligible QA records without deleting active runs or existing browser evidence', async () => {
  const f = await fixture();
  let store: Store | undefined;
  try {
    store = new Store(f.filename, 'storefront');
    const subject = store.applicationSubject()!.id;
    const browserRecord = store.recordAssertion({ session_id: 'retention-check', subject_node_id: subject, passed: true, observed_count: 1 });
    const completed = await prepareApprovedRun(store, 'retention-completed');
    const claim = store.qa.claimExecution(project, completed.runId, completed.manifest, 'retention-worker');
    const result = resultFor(completed.decision.selected_scenario_ids[0]!, 'retention-result');
    store.qa.recordExecutionResult(project, completed.runId, claim.attempt_id, 'retention-worker', result);
    store.qa.finishExecution(project, completed.runId, claim.attempt_id, 'retention-worker', 'completed', 'Retention fixture completed.');

    const active = store.qa.startRun(request('retention-active'));
    store.qa.claimGeneration(project, active.run_id, 'active-retention-worker');
    const purged = store.qa.purgeExpired(project, 1, new Date('2030-01-01T00:00:00.000Z'));
    assert.equal(purged.runs_deleted, 1);
    assertQaError(() => store!.qa.getRun(project, completed.runId), 'not_found');
    assert.equal(store.qa.getRun(project, active.run_id).lifecycle.status, 'generating');
    assert.equal((store.db.prepare('SELECT count(*) count FROM qa_evidence WHERE project_id=? AND environment_id=? AND run_id=?').get(project.project_id, project.environment_id, completed.runId) as { count: number }).count, 0);
    assert.equal(store.readEvidence(subject, browserRecord.id).length, 1);
    assert.equal((store.db.prepare('SELECT count(*) count FROM nodes WHERE project_id=?').get('storefront') as { count: number }).count, 1);
  } finally {
    store?.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test('Studio QA History preserves partial attempts, multiple stories and recorded Xray links within one project environment', async () => {
  const store = new Store(':memory:', project.project_id);
  try {
    const issueKeys = ['QA-101', 'QA-102'];
    const input = request('start-studio-history');
    const { runId, manifest, decision } = await prepareApprovedRun(store, 'studio-history', {
      ...input, requirement_ids: issueKeys,
      source_refs: [...input.source_refs,
        { source_type: 'implementation', source_id: 'github-pr:fixture', revision: 'abcdef', locator: 'https://github.com/example/web/pull/42' },
        { source_type: 'implementation', source_id: 'ado:fixture', revision: 'abcdef', locator: 'https://dev.azure.com/example/team/_git/api/pullrequest/24' },
        { source_type: 'implementation', source_id: 'github-pr:unsafe', revision: 'abcdef', locator: 'http://example.invalid/repo/pull/8' },
      ],
    }, (id, scenario) => {
      const selection = 'b'.repeat(64);
      assert.equal(store.qa.beginXrayImport(project, id, 'set:7', selection), true);
      store.qa.finishXrayImport(project, id, 'set:7', selection, 'completed', {
        response_status: 'duplicates_found', test_issues: [{ scenario_id: scenario.scenario_id, existing_issue_keys: ['QA-103'] }],
      });
    });
    store.qa.startRun({ ...input, idempotency_key: 'never-executed' });
    const previous = store.qa.claimExecution(project, runId, manifest, 'private-first-session');
    store.qa.recoverInterrupted(project);
    store.qa.reconcileInterruptedExecution(project, runId, previous.attempt_id, 'retry-history', 'retry', 'Fixture retry');
    const latest = store.qa.claimExecution(project, runId, { ...manifest, idempotency_key: 'next-attempt-history' }, 'private-second-session');
    assert.equal(store.qa.getClaimedScreenshotTicket(project,'private-second-session'),undefined,'multi-ticket claims never guess the ticket');
    const scenarioId = decision.selected_scenario_ids[0]!;
    store.qa.recordExecutionResult(project, runId, latest.attempt_id, 'private-second-session', {
      request_id: 'blocked-history', scenario_id: scenarioId, outcome: 'blocked', reason: 'Fixture blocked',
    });
    store.qa.finishExecution(project, runId, latest.attempt_id, 'private-second-session', 'partial', 'Fixture partial');
    const query = { key: 'QA-102', status: 'partial', offset: 0 };
    const page = store.qa.listStudioHistory(project, query);
    assert.equal(page.has_more, false);
    assert.deepEqual(page.runs.map(row => [row.run_id, row.issue_keys, row.execution_status]), [[runId, issueKeys, 'partial']]);
    assert.deepEqual(store.qa.listStudioHistory(project, { ...query, status: 'completed' }).runs, []);
    assert.deepEqual(store.qa.listStudioHistory({ ...project, environment_id: 'other' }, query).runs, []);
    assertQaError(() => store.qa.listStudioHistory({ ...project, project_id: 'other' }, query), 'environment_mismatch');
    assertQaError(() => store.qa.getStudioHistoryRun({ ...project, environment_id: 'other' }, runId), 'not_found');
    const read = () => studioQaHistoryDetail(store.qa.getStudioHistoryRun(project, runId), 'https://jira.example.invalid', Buffer.from('test-salt'));
    const detail = read();
    assert.deepEqual(studioQaHistoryDetail({ ...store.qa.getStudioHistoryRun(project, runId), xray_imports: [] }, undefined, Buffer.alloc(2)).xray, []);
    assert.deepEqual(detail.stories.map(story => story.url), issueKeys.map(key => 'https://jira.example.invalid/browse/' + key));
    assert.deepEqual(detail.pull_requests.map(pr => pr.url), ['https://github.com/example/web/pull/42', 'https://dev.azure.com/example/team/_git/api/pullrequest/24']);
    assert.equal(detail.xray[0]?.status, 'duplicates_found');
    assert.deepEqual(detail.xray[0]?.tests, [{ key: 'QA-103', url: 'https://jira.example.invalid/browse/QA-103', scenario_id: scenarioId }]);
    assert.deepEqual(detail.attempts.map(attempt => attempt.status), ['partial', 'reconciled_retry']);
    assert.equal(detail.attempts[0]?.scenarios[0]?.outcome, 'blocked');
    assert.equal(detail.attempts[1]?.scenarios[0]?.outcome, 'not_run');
    assert.notEqual(detail.attempts[0]?.session_ref, detail.attempts[1]?.session_ref);
    assert.doesNotMatch(JSON.stringify(detail), /private-(first|second)-session/);
    const checked: string[] = [];
    const result = await readStudioJiraStatuses(detail, 0, async key => {
      checked.push(key);
      if (key === 'QA-102') throw Error('Fixture unavailable');
      return 'Done';
    });
    assert.deepEqual(checked, ['QA-101', 'QA-102', 'QA-103']);
    assert.deepEqual(result, { statuses: [
      { key: 'QA-101', status: 'Done' }, { key: 'QA-102', status: null }, { key: 'QA-103', status: 'Done' },
    ], has_more: false });

  } finally { store.close(); }
});

test('v28 migrates without losing QA runs or Jira creation claims', async () => {
  const { filename, directory } = await fixture();
  let store: Store | undefined;
  try {
    store = new Store(filename, project.project_id, project.environment_id);
    const { runId } = await prepareApprovedRun(store, 'v27-jira-claim');
    store.close();
    store = undefined;
    const old = new Database(filename);
    try { old.exec('DROP TABLE session_worktrees; DELETE FROM schema_migrations WHERE version=28'); }
    finally { old.close(); }
    store = await Store.open(filename, project.project_id, project.environment_id);
    const destination = 'https://fixture.atlassian.net/SHOP';
    assert(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_worktrees'").get(), 'the v28 worktree table is installed');
    assert(store.qa.claimJiraTestIssue(project, runId, destination, 'first', '10001'));
    assert(store.qa.claimJiraTestIssue(project, runId, destination, 'rejected', '10002'));
    store.qa.settleJiraTestIssue(project, runId, destination, 'rejected', '10002', null);
    store.close();
    store = undefined;
    store = await Store.open(filename, project.project_id, project.environment_id);
    assert.equal(store.qa.getRun(project, runId).run_id, runId);
    assert.equal(store.qa.claimJiraTestIssue(project, runId, destination, 'first', '10002'), false);
    assert.equal(store.qa.jiraTestIssue(project, runId, destination, 'first')?.issue_key, null);
    assert.equal(store.qa.jiraTestIssue({ ...project, environment_id: 'different' }, runId, destination, 'first'), undefined);
    store.qa.settleJiraTestIssue(project, runId, destination, 'first', '10001', 'SHOP-100');
    assert.equal(store.qa.jiraTestIssue(project, runId, destination, 'first')?.issue_key, 'SHOP-100');
    assert(store.qa.claimJiraTestIssue(project, runId, destination, 'rejected', '10002'));
    assert.deepEqual(store.db.pragma('foreign_key_check'), []);
  } finally {
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('approved direct Jira publication previews exact fields and never repeats an uncertain create', async () => {
  const { filename, directory } = await fixture();
  let store: Store | undefined;
  try {
    store = new Store(filename, project.project_id, project.environment_id);
    const { runId } = await prepareApprovedRun(store, 'direct-jira-publish', {
      ...request('start-direct-jira-publish'), requirement_ids: ['SHOP-7'],
    });
    const calls: Array<{ method: string; url: string; body?: any }> = [];
    let created = false;
    const fetcher: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/issuetypes') && !parsed.pathname.includes('/issuetypes/')) {
        return Response.json({ startAt: 0, total: 1, issueTypes: [{ id: '10001', name: 'Test' }] });
      }
      if (parsed.pathname.endsWith('/issuetypes/10001')) {
        return Response.json({ startAt: 0, total: 3, fields: [
          { fieldId: 'summary', name: 'Summary', required: true, operations: ['set'] },
          { fieldId: 'description', name: 'Description', required: false, operations: ['set'] },
          { fieldId: 'labels', name: 'Labels', required: false, operations: ['set'] },
        ] });
      }
      if (parsed.pathname.endsWith('/search/jql') && method === 'POST') {
        return Response.json({ issues: [] });
      }
      if (parsed.pathname.endsWith('/issue') && method === 'POST') {
        assert.equal(created, false, 'the fixture accepts at most one create request');
        created = true;
        return Response.json({ key: 'SHOP-101' }, { status: 201 });
      }
      throw new Error('Unexpected synthetic Jira request: ' + method + ' ' + parsed.pathname);
    };
    const provider = { id: 'jira', endpoint: 'https://fixture.atlassian.net/rest/api/3', credential_env: 'JIRA_TOKEN' } as const;
    const base = { store: store.qa, identity: project, provider, sessionKey: 's'.repeat(64), fetcher,
      environment: { JIRA_EMAIL: 'qa-fixture@example.test', JIRA_TOKEN: 'synthetic-token' }, stillSelected: () => true };
    const destination = await studioJiraTestPublication({ ...base,
      input: { action: 'destinations', project_id: project.project_id, run_id: runId, revision: 'set:7' } });
    assert.equal('issue_types' in destination && destination.issue_types[0]?.id, '10001');
    const preview = await studioJiraTestPublication({ ...base,
      input: { action: 'preview', project_id: project.project_id, run_id: runId, revision: 'set:7', issue_type_id: '10001' } });
    assert('approval_token' in preview);
    assert.equal(preview.issues.length, 1);
    assert.equal(preview.issues[0]?.fields.project.key, 'SHOP');
    assert.equal(preview.issues[0]?.fields.summary, scenariosFixture[0]?.title);
    assert.equal(created, false, 'preview does not write to Jira');
    const result = await studioJiraTestPublication({ ...base,
      input: { action: 'publish', project_id: project.project_id, run_id: runId, revision: 'set:7', issue_type_id: '10001',
        approval_token: preview.approval_token, confirmed: true, offset: 0 } });
    assert('issues' in result);
    assert.deepEqual(result.issues, [{ scenario_id: scenariosFixture[0]?.scenario_id, state: 'created', issue_key: 'SHOP-101' }]);
    const createCount = calls.filter(call => call.method === 'POST' && new URL(call.url).pathname.endsWith('/issue')).length;
    assert.equal(createCount, 1);
    const retry = await studioJiraTestPublication({ ...base,
      input: { action: 'publish', project_id: project.project_id, run_id: runId, revision: 'set:7', issue_type_id: '10001',
        approval_token: preview.approval_token, confirmed: true, offset: 0 } });
    assert('issues' in retry);
    assert.deepEqual(retry.issues, result.issues);
    assert.equal(calls.filter(call => call.method === 'POST' && new URL(call.url).pathname.endsWith('/issue')).length, 1,
      'a saved receipt prevents a duplicate Jira create');
    assert.equal(calls.every(call => new URL(call.url).hostname === 'fixture.atlassian.net'), true);
  } finally {
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
