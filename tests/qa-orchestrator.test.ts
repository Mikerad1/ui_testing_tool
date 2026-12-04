import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/memory/store.js';
import {
  QaOrchestrator,
  QaPersistenceRunStore,
  type GenerationCoordinatorPort,
  type QaScheduler,
  type QaStageResponse,
  type TicketCollectionPort,
} from '../src/qa/orchestrator.js';
import type { RequirementTextSource } from '../src/qa/requirements.js';
import type {
  ContextPack,
  CoverageReport,
  Decision,
  QaProjectIdentity,
  QaRunRequest,
  RetrievalPort,
  Scenario,
  SourceRef,
} from '../src/qa/contracts/index.js';
import type { LinkedContextRetrievalPlan } from '../src/qa/linked-context.js';
import { qaContractFixtures } from './fixtures/qa-contracts.js';

const project = qaContractFixtures.QaProjectIdentitySchema.valid as QaProjectIdentity;
const requestFixture = qaContractFixtures.QaRunRequestSchema.valid as QaRunRequest;
const sourceRefs = structuredClone(requestFixture.source_refs) as SourceRef[];
const sources: RequirementTextSource[] = [{
  source_id: 'ticket-45',
  revision: 'ticket:1',
  kind: 'acceptance_criteria',
  text: 'Acceptance Criteria:\n- A matching record appears.\n- A confirmation is shown.',
}];

class ManualScheduler implements QaScheduler {
  readonly tasks: Array<{ runId: string; task: () => Promise<void> }> = [];

  enqueue(runId: string, task: () => Promise<void>): void {
    this.tasks.push({ runId, task });
  }

  async runNext(): Promise<void> {
    const next = this.tasks.shift();
    assert(next, 'expected a scheduled QA task');
    await next.task();
  }
}

function request(key: string): QaRunRequest {
  return { ...structuredClone(requestFixture), idempotency_key: key } as QaRunRequest;
}

function success<T>(value: T): QaStageResponse<T> {
  return { ok: true, value };
}

function failure(stage: 'collection' | 'context_pack' | 'generation', code: 'no_merged_pull_request' | 'missing_source' | 'provider_failure', retryable = false): QaStageResponse<never> {
  return { ok: false, error: { code, stage, message: `${code} from test provider`, retryable, provider: stage === 'collection' ? 'pull_request' : stage === 'context_pack' ? 'retrieval' : 'generation' } };
}

function makeCollector(result: QaStageResponse<{ requirement_sources: readonly RequirementTextSource[]; source_refs: readonly SourceRef[] }>): TicketCollectionPort {
  return { collect: async () => result };
}

function makeContext(requirements: readonly ContextPack['requirements'], refs: readonly SourceRef[]): ContextPack {
  return {
    project,
    created_at: '2026-12-03T12:00:00.000Z',
    requirements: structuredClone(requirements),
    evidence: [],
    source_refs: structuredClone(refs),
    confidence: 0.9,
    provenance: { method: 'derived', recorded_at: '2026-12-03T12:00:00.000Z', source_refs: structuredClone(refs) },
  };
}

function makeGenerationProvider(): { provider: GenerationCoordinatorPort; calls: Array<{ prior: readonly Scenario[]; feedback: Decision['feedback'] }>; } {
  const calls: Array<{ prior: readonly Scenario[]; feedback: Decision['feedback'] }> = [];
  let revision = 0;
  const provider: GenerationCoordinatorPort = {
    generate: async input => {
      revision += 1;
      calls.push({ prior: input.prior_scenarios, feedback: input.feedback });
      const requirementIds = input.context.requirements.map(requirement => requirement.requirement_id);
      const refs = input.context.source_refs;
      const scenario: Scenario = {
        scenario_id: 'scenario-qa-17',
        revision,
        content_hash: (revision === 1 ? 'a' : 'b').repeat(64),
        project,
        title: revision === 1 ? 'Verify ticket behavior' : 'Verify revised ticket behavior',
        description: 'Verify the collected acceptance criteria.',
        requirement_ids: requirementIds,
        source_refs: refs,
        steps: requirementIds.map((requirementId, index) => ({ step_id: `step-${revision}-${index}`, instruction: `Verify ${requirementId}.`, requirement_ids: [requirementId] })),
        confidence: 0.9,
        provenance: { method: 'derived', recorded_at: '2026-12-03T12:00:00.000Z', source_refs: refs },
      };
      const coverage: CoverageReport = {
        total_requirements: requirementIds.length,
        covered_requirement_ids: requirementIds,
        uncovered_requirement_ids: [],
        coverage_percent: 100,
      };
      return success({ scenario_set_revision: `set:${revision}`, scenarios: [scenario], coverage });
    },
  };
  return { provider, calls };
}

function makeRetrieval(): RetrievalPort {
  return {
    retrieve: async input => success(makeContext(input.requirements, input.source_refs)),
  };
}

function makeDecision(snapshot: ReturnType<QaOrchestrator['status']>, decision: 'approve_and_execute' | 'request_changes' | 'reject', suffix: string): Decision {
  const scenarios = snapshot.scenarios;
  const first = scenarios[0]!;
  return {
    decision_id: `decision-${suffix}`,
    project,
    generation_run_id: snapshot.run_id,
    scenario_set_revision: snapshot.scenario_set_revision!,
    scenario_revisions: scenarios.map(scenario => ({ scenario_id: scenario.scenario_id, revision: scenario.revision, content_hash: scenario.content_hash })),
    selected_scenario_ids: [first.scenario_id],
    decision,
    feedback: decision === 'request_changes' ? [{ scenario_id: first.scenario_id, requirement_id: first.requirement_ids[0], comment: 'Add an explicit confirmation assertion.' }] : [],
    rationale: decision === 'request_changes' ? 'The scenario needs one targeted revision.' : 'The scenario is ready to execute.',
    confidence: 0.95,
    provenance: { method: 'human_authored', recorded_at: '2026-12-03T12:05:00.000Z', source_refs: sourceRefs },
    idempotency_key: `decision-key-${suffix}`,
    decided_at: '2026-12-03T12:05:00.000Z',
    ...(decision === 'approve_and_execute' ? {
      host_authorization: { source: 'authenticated_host' as const, explicit_human_approval: true as const, authorization_id: `authorization-${suffix}`, authorized_at: '2026-12-03T12:05:00.000Z' },
    } : {}),
  } as Decision;
}

async function makeHarness(overrides: {
  collector?: TicketCollectionPort;
  retrieval?: ReturnType<typeof makeRetrieval>;
  generation?: GenerationCoordinatorPort;
  scheduler?: ManualScheduler;
  max_attempts?: number;
  stage_timeout_ms?: { context_pack?: number };
} = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'qa-17-orchestrator-'));
  const store = new Store(path.join(directory, 'memory.sqlite'), project.project_id);
  const scheduler = overrides.scheduler ?? new ManualScheduler();
  const generated = makeGenerationProvider();
  const orchestrator = new QaOrchestrator({
    store: new QaPersistenceRunStore(store.qa),
    collector: overrides.collector ?? makeCollector(success({ requirement_sources: sources, source_refs: sourceRefs })),
    retrieval: overrides.retrieval ?? makeRetrieval(),
    generation: overrides.generation ?? generated.provider,
    scheduler,
    max_attempts: overrides.max_attempts ?? 3,
    stage_timeout_ms: overrides.stage_timeout_ms,
    sleep: async () => undefined,
  });
  return { directory, store, scheduler, orchestrator, generated };
}

test('QA-17 start is durable and asynchronously produces a reviewable draft', async () => {
  const harness = await makeHarness();
  try {
    const started = harness.orchestrator.start(request('qa-17-start'));
    assert.equal(started.created, true);
    assert.equal(harness.scheduler.tasks.length, 1);
    assert.equal(harness.orchestrator.status(project, started.run_id).lifecycle.status, 'generating');

    await harness.scheduler.runNext();
    const snapshot = harness.orchestrator.status(project, started.run_id);
    assert.equal(snapshot.lifecycle.status, 'awaiting_review');
    assert.equal(snapshot.scenarios.length, 1);
    assert.equal(snapshot.coverage?.coverage_percent, 100);
    assert.equal(harness.orchestrator.getDraftResult(project, started.run_id).lifecycle.status, 'awaiting_review');

    const duplicate = harness.orchestrator.start(request('qa-17-start'));
    assert.equal(duplicate.created, false);
    assert.equal(harness.scheduler.tasks.length, 0);
  } finally {
    harness.store.close();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test('QA-17 forwards a policy-produced linked-context plan to the retrieval port', async () => {
  const linkedPlan: LinkedContextRetrievalPlan = {
    project,
    mandatory_issue: {
      source_id: 'QA-45',
      provider: 'jira',
      locator: 'QA-45',
      origin: 'https://jira.example.test',
      link_type: 'mandatory_issue',
      source_ref: { source_id: 'QA-45', source_type: 'requirement', revision: 'jira:45', locator: 'QA-45' },
      trust_classification: 'configured',
      project_key: 'QA',
    },
    links: [],
    allowed_origins: ['https://jira.example.test'],
    approved_jira_projects: ['QA'],
    approved_confluence_spaces: [],
    limits: { max_depth: 2, max_items: 10, max_bytes: 10_000 },
  };
  let receivedPlan: unknown;
  const retrieval: RetrievalPort = {
    retrieve: async input => {
      receivedPlan = input.linked_context_plan;
      return success(makeContext(input.requirements, input.source_refs));
    },
  };
  const collector = makeCollector(success({
    requirement_sources: sources,
    source_refs: sourceRefs,
    linked_context_plan: linkedPlan,
  }));
  const harness = await makeHarness({ collector, retrieval });
  try {
    const started = harness.orchestrator.start(request('qa-17-linked-context-plan'));
    await harness.scheduler.runNext();
    assert.equal(receivedPlan, linkedPlan);
    assert.equal(harness.orchestrator.status(project, started.run_id).lifecycle.status, 'awaiting_review');
  } finally {
    harness.store.close();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test('QA-17 routes targeted review feedback into a new generation revision and builds a validated handoff', async () => {
  const harness = await makeHarness();
  try {
    const started = harness.orchestrator.start(request('qa-17-review'));
    await harness.scheduler.runNext();
    const first = harness.orchestrator.status(project, started.run_id);

    const revision = harness.orchestrator.review(project, started.run_id, makeDecision(first, 'request_changes', 'revision'));
    assert.equal(revision.handoff, undefined);
    assert.equal(harness.scheduler.tasks.length, 1);
    assert.throws(
      () => harness.orchestrator.review(project, started.run_id, makeDecision(first, 'reject', 'decision-during-revision')),
      /not accepting/i,
      'a second decision cannot race the targeted generation stage',
    );
    await harness.scheduler.runNext();
    const revised = harness.orchestrator.status(project, started.run_id);
    assert.equal(revised.lifecycle.status, 'awaiting_review');
    assert.equal(revised.scenario_set_revision, 'set:2');
    assert.equal(harness.generated.calls[1]?.prior.length, 1);
    assert.equal(harness.generated.calls[1]?.feedback[0]?.comment, 'Add an explicit confirmation assertion.');

    const approved = harness.orchestrator.review(project, started.run_id, makeDecision(revised, 'approve_and_execute', 'approval'));
    assert.equal(approved.handoff?.scenario_set_revision, 'set:2');
    assert.deepEqual(approved.handoff?.selected_scenario_revisions.map(item => item.scenario_id), ['scenario-qa-17']);
    assert.equal(harness.scheduler.tasks.length, 0);
  } finally {
    harness.store.close();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test('review snapshots are immutable and targeted revisions preserve unaffected scenarios with recomputed coverage', async () => {
  let generationCount = 0;
  const generation: GenerationCoordinatorPort = {
    generate: async input => {
      generationCount += 1;
      const requirementIds = input.context.requirements.map(requirement => requirement.requirement_id);
      const refs = input.context.source_refs;
      const makeScenario = (scenarioId: string, requirementId: string, revision: number, title: string, hash: string): Scenario => ({
        scenario_id: scenarioId,
        revision,
        content_hash: hash.repeat(64),
        project,
        title,
        description: `Verify ${requirementId}.`,
        requirement_ids: [requirementId],
        source_refs: refs,
        steps: [{ step_id: `${scenarioId}-step-${revision}`, instruction: `Verify ${requirementId}.`, requirement_ids: [requirementId] }],
        confidence: 0.9,
        provenance: { method: 'derived', recorded_at: '2026-12-03T12:00:00.000Z', source_refs: refs },
      });
      const [firstRequirement, secondRequirement] = requirementIds;
      assert(firstRequirement && secondRequirement, 'the review fixture has two extracted requirements');
      const scenarios = generationCount === 1
        ? [
          makeScenario('scenario-targeted', firstRequirement, 1, 'Original targeted behavior', 'a'),
          makeScenario('scenario-unaffected', secondRequirement, 1, 'Unaffected behavior', 'b'),
        ]
        : [
          makeScenario('scenario-targeted', firstRequirement, 2, 'Revised targeted behavior', 'c'),
          input.prior_scenarios.find(scenario => scenario.scenario_id === 'scenario-unaffected')!,
        ];
      const covered = new Set(scenarios.flatMap(scenario => scenario.requirement_ids));
      const coveredIds = requirementIds.filter(id => covered.has(id));
      const uncoveredIds = requirementIds.filter(id => !covered.has(id));
      return success({
        scenario_set_revision: `set:${generationCount}`,
        scenarios,
        coverage: {
          total_requirements: requirementIds.length,
          covered_requirement_ids: coveredIds,
          uncovered_requirement_ids: uncoveredIds,
          coverage_percent: Math.round(coveredIds.length * 10_000 / requirementIds.length) / 100,
        },
      });
    },
  };
  const harness = await makeHarness({ generation });
  try {
    const started = harness.orchestrator.start(request('qa-24-targeted-preserve'));
    await harness.scheduler.runNext();
    const firstReview = harness.orchestrator.status(project, started.run_id);
    assert.equal(firstReview.lifecycle.generation_status, 'awaiting_review');
    assert.equal(firstReview.scenario_set_revision, 'set:1');
    assert.equal(firstReview.coverage?.coverage_percent, 66.67);
    assert.equal(Object.isFrozen(firstReview.scenarios), true);
    assert.equal(Object.isFrozen(firstReview.scenarios[0]), true);
    assert.equal(Object.isFrozen(firstReview.coverage), true);

    const changeRequest = makeDecision(firstReview, 'request_changes', 'targeted-preserve');
    changeRequest.selected_scenario_ids = ['scenario-targeted'];
    changeRequest.feedback = [{
      scenario_id: 'scenario-targeted',
      requirement_id: firstReview.scenarios[0]!.requirement_ids[0],
      comment: 'Clarify the confirmation behavior.',
    }];
    harness.orchestrator.review(project, started.run_id, changeRequest);
    await harness.scheduler.runNext();

    const revised = harness.orchestrator.status(project, started.run_id);
    assert.equal(revised.lifecycle.generation_status, 'awaiting_review');
    assert.equal(revised.scenario_set_revision, 'set:2');
    assert.deepEqual(revised.coverage, firstReview.coverage, 'coverage is recalculated from the complete revised set');
    assert.equal(revised.scenarios[0]?.revision, 2);
    assert.equal(revised.scenarios[0]?.content_hash, 'c'.repeat(64));
    assert.deepEqual(revised.scenarios[1], firstReview.scenarios[1]);

    const approved = harness.orchestrator.review(project, started.run_id, makeDecision(revised, 'approve_and_execute', 'targeted-subset'));
    assert.deepEqual(approved.handoff?.decision.selected_scenario_ids, ['scenario-targeted']);
    assert.equal(approved.handoff?.scenario_set_revision, 'set:2');
    assert.deepEqual(approved.handoff?.target, project);
    assert.equal(Object.isFrozen(approved), true);
    assert.equal(Object.isFrozen(approved.handoff), true);
    assert.equal(Object.isFrozen(approved.handoff?.selected_scenario_revisions), true);
    assert.equal(harness.scheduler.tasks.length, 0, 'approval prepares a handoff without starting browser execution');
    assert.equal(harness.orchestrator.status(project, started.run_id).lifecycle.execution_status, 'not_started');
    assert.equal((harness.store.db.prepare('SELECT count(*) count FROM qa_execution_attempts WHERE run_id=?').get(started.run_id) as { count: number }).count, 0);
  } finally {
    harness.store.close();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test('targeted revision fails closed when a provider changes an unrelated scenario or returns stale coverage', async () => {
  for (const invalidMode of ['unrelated_scenario', 'coverage'] as const) {
    let generationCount = 0;
    const generation: GenerationCoordinatorPort = {
      generate: async input => {
        generationCount += 1;
        const requirementIds = input.context.requirements.map(requirement => requirement.requirement_id);
        const refs = input.context.source_refs;
        const makeScenario = (scenarioId: string, requirementId: string, revision: number, title: string, hash: string): Scenario => ({
          scenario_id: scenarioId,
          revision,
          content_hash: hash.repeat(64),
          project,
          title,
          description: `Verify ${requirementId}.`,
          requirement_ids: [requirementId],
          source_refs: refs,
          steps: [{ step_id: `${scenarioId}-step-${revision}`, instruction: `Verify ${requirementId}.`, requirement_ids: [requirementId] }],
          confidence: 0.9,
          provenance: { method: 'derived', recorded_at: '2026-12-03T12:00:00.000Z', source_refs: refs },
        });
        const [firstRequirement, secondRequirement] = requirementIds;
        assert(firstRequirement && secondRequirement, 'the review fixture has two extracted requirements');
        const initial = [
          makeScenario('scenario-targeted', firstRequirement, 1, 'Original targeted behavior', 'a'),
          makeScenario('scenario-unaffected', secondRequirement, 1, 'Unaffected behavior', 'b'),
        ];
        const scenarios = generationCount === 1
          ? initial
          : [
            makeScenario('scenario-targeted', firstRequirement, 2, 'Revised targeted behavior', 'c'),
            invalidMode === 'unrelated_scenario'
              ? makeScenario('scenario-unaffected', secondRequirement, 2, 'Changed unrelated behavior', 'd')
              : input.prior_scenarios.find(scenario => scenario.scenario_id === 'scenario-unaffected')!,
          ];
        const covered = new Set(scenarios.flatMap(scenario => scenario.requirement_ids));
        const coveredIds = requirementIds.filter(id => covered.has(id));
        const uncoveredIds = requirementIds.filter(id => !covered.has(id));
        return success({
          scenario_set_revision: `set:${generationCount}`,
          scenarios,
          coverage: invalidMode === 'coverage' && generationCount > 1
            ? { total_requirements: requirementIds.length, covered_requirement_ids: [firstRequirement], uncovered_requirement_ids: requirementIds.filter(id => id !== firstRequirement), coverage_percent: Math.round(10_000 / requirementIds.length) / 100 }
            : { total_requirements: requirementIds.length, covered_requirement_ids: coveredIds, uncovered_requirement_ids: uncoveredIds, coverage_percent: Math.round(coveredIds.length * 10_000 / requirementIds.length) / 100 },
        });
      },
    };
    const harness = await makeHarness({ generation });
    try {
      const started = harness.orchestrator.start(request(`qa-24-invalid-targeted-${invalidMode}`));
      await harness.scheduler.runNext();
      const snapshot = harness.orchestrator.status(project, started.run_id);
      const changeRequest = makeDecision(snapshot, 'request_changes', `invalid-${invalidMode}`);
      changeRequest.selected_scenario_ids = ['scenario-targeted'];
      changeRequest.feedback = [{ scenario_id: 'scenario-targeted', comment: 'Revise only this scenario.' }];
      harness.orchestrator.review(project, started.run_id, changeRequest);
      await harness.scheduler.runNext();

      const failed = harness.orchestrator.status(project, started.run_id);
      assert.equal(failed.lifecycle.generation_status, 'blocked');
      assert.equal((failed.failure as { code: string }).code, 'invalid_output');
      assert.equal(failed.scenario_set_revision, 'set:1', 'invalid output never replaces the immutable reviewed revision');
      assert.throws(() => harness.orchestrator.review(project, started.run_id, makeDecision(failed, 'approve_and_execute', `blocked-${invalidMode}`)));
    } finally {
      harness.store.close();
      await rm(harness.directory, { recursive: true, force: true });
    }
  }
});

test('QA-17 cancellation is terminal and prevents an in-flight provider result from committing', async () => {
  let releaseRetrieval!: (value: { ok: true; value: ContextPack }) => void;
  let inputRequirements: ContextPack['requirements'] = [];
  let retrievalStarted!: () => void;
  const startedSignal = new Promise<void>(resolve => { retrievalStarted = resolve; });
  const retrieval = {
    retrieve: async (input: { requirements: readonly ContextPack['requirements']; source_refs: readonly SourceRef[] }) => {
      inputRequirements = input.requirements;
      retrievalStarted();
      return await new Promise<{ ok: true; value: ContextPack }>(resolve => { releaseRetrieval = resolve; });
    },
  };
  const harness = await makeHarness({ retrieval });
  try {
    const started = harness.orchestrator.start(request('qa-17-cancel'));
    const worker = harness.scheduler.runNext();
    await startedSignal;
    assert.equal(harness.orchestrator.status(project, started.run_id).lifecycle.status, 'generating');
    assert.equal(harness.orchestrator.cancel(project, started.run_id).lifecycle.status, 'cancelled');
    releaseRetrieval({ ok: true, value: makeContext(inputRequirements, sourceRefs) });
    await worker;
    assert.equal(harness.orchestrator.status(project, started.run_id).scenarios.length, 0);
  } finally {
    harness.store.close();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test('QA-17 rejects stale approvals after revision and makes rejection terminal', async () => {
  const harness = await makeHarness();
  try {
    const started = harness.orchestrator.start(request('qa-17-state-machine'));
    await harness.scheduler.runNext();
    const first = harness.orchestrator.status(project, started.run_id);
    harness.orchestrator.review(project, started.run_id, makeDecision(first, 'request_changes', 'state-revision'));
    await harness.scheduler.runNext();
    const revised = harness.orchestrator.status(project, started.run_id);

    assert.throws(() => harness.orchestrator.review(project, started.run_id, makeDecision(first, 'approve_and_execute', 'stale-approval')), /stale|current|scenario/i);
    const rejection = makeDecision(revised, 'reject', 'state-reject');
    const rejected = harness.orchestrator.review(project, started.run_id, rejection);
    assert.equal(rejected.handoff, undefined);
    assert.equal(harness.orchestrator.status(project, started.run_id).lifecycle.status, 'rejected');
    assert.equal(harness.scheduler.tasks.length, 0);
    assert.equal(harness.orchestrator.review(project, started.run_id, rejection).created, false, 'the same rejection is safely idempotent after terminalization');
    assert.throws(
      () => harness.orchestrator.review(project, started.run_id, makeDecision(revised, 'approve_and_execute', 'late-approval')),
      /not accepting/i,
      'a new approval cannot revive a rejected run',
    );
  } finally {
    harness.store.close();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

test('QA-17 gives missing-source, conflicting-evidence, and timeout outcomes their own durable failure codes', async () => {
  const missing = await makeHarness({ collector: makeCollector(success({ requirement_sources: [], source_refs: sourceRefs })) });
  try {
    const started = missing.orchestrator.start(request('qa-17-missing-source'));
    await missing.scheduler.runNext();
    assert.equal((missing.orchestrator.status(project, started.run_id).failure as { code: string }).code, 'missing_source');
  } finally {
    missing.store.close();
    await rm(missing.directory, { recursive: true, force: true });
  }

  const conflictSources: RequirementTextSource[] = [{
    source_id: 'ticket-conflict',
    revision: 'ticket:1',
    kind: 'acceptance_criteria',
    text: '- The user must be able to sign in.\n- The user must not be able to sign in.\n- Password must be at least 8 characters.\n- Password must be at most 6 characters.',
  }];
  const conflicting = await makeHarness({ collector: makeCollector(success({ requirement_sources: conflictSources, source_refs: sourceRefs })) });
  try {
    const started = conflicting.orchestrator.start(request('qa-17-conflict'));
    await conflicting.scheduler.runNext();
    assert.equal((conflicting.orchestrator.status(project, started.run_id).failure as { code: string }).code, 'conflicting_evidence');
  } finally {
    conflicting.store.close();
    await rm(conflicting.directory, { recursive: true, force: true });
  }

  const timedOut: RetrievalPort = { retrieve: async () => await new Promise<never>(() => undefined) };
  const timeoutHarness = await makeHarness({ retrieval: timedOut, max_attempts: 1, stage_timeout_ms: { context_pack: 10 } });
  try {
    const started = timeoutHarness.orchestrator.start(request('qa-17-timeout'));
    await timeoutHarness.scheduler.runNext();
    const snapshot = timeoutHarness.orchestrator.status(project, started.run_id);
    assert.equal(snapshot.lifecycle.status, 'blocked');
    assert.equal((snapshot.failure as { code: string }).code, 'timeout');
    assert.equal(timeoutHarness.store.qa.getLatestDecision(project, started.run_id), null, 'a generation timeout cannot create approval');
  } finally {
    timeoutHarness.store.close();
    await rm(timeoutHarness.directory, { recursive: true, force: true });
  }
});

test('QA-17 persists bounded source failures and exhausted retry failures without throwing from the worker', async () => {
  const noPr = await makeHarness({ collector: makeCollector(failure('collection', 'no_merged_pull_request')) });
  try {
    const started = noPr.orchestrator.start(request('qa-17-no-pr'));
    await noPr.scheduler.runNext();
    const snapshot = noPr.orchestrator.status(project, started.run_id);
    assert.equal(snapshot.lifecycle.status, 'blocked');
    assert.equal((snapshot.failure as { code: string }).code, 'no_merged_pull_request');
    assert.equal(noPr.orchestrator.getDraftResult(project, started.run_id).failure?.code, 'generation_failed');
  } finally {
    noPr.store.close();
    await rm(noPr.directory, { recursive: true, force: true });
  }

  const retrying = await makeHarness({
    max_attempts: 2,
    retrieval: { retrieve: async () => failure('context_pack', 'provider_failure', true) as never },
  });
  try {
    const started = retrying.orchestrator.start(request('qa-17-retry'));
    await retrying.scheduler.runNext();
    const snapshot = retrying.orchestrator.status(project, started.run_id);
    assert.equal(snapshot.lifecycle.status, 'blocked');
    assert.equal((snapshot.failure as { code: string }).code, 'retry_exhausted');
    assert.equal((snapshot.failure as { attempts: number }).attempts, 2);
  } finally {
    retrying.store.close();
    await rm(retrying.directory, { recursive: true, force: true });
  }

  let retrievalCalls = 0;
  const transient: RetrievalPort = {
    retrieve: async input => {
      retrievalCalls += 1;
      if (retrievalCalls === 1) return { ok: false, error: { code: 'provider_unavailable', message: 'temporary retrieval outage', retryable: true, provider: 'retrieval' } };
      return { ok: true, value: makeContext(input.requirements, input.source_refs) };
    },
  };
  const recovered = await makeHarness({ retrieval: transient, max_attempts: 2 });
  try {
    const started = recovered.orchestrator.start(request('qa-17-retry-success'));
    await recovered.scheduler.runNext();
    assert.equal(retrievalCalls, 2);
    assert.equal(recovered.orchestrator.status(project, started.run_id).lifecycle.status, 'awaiting_review');
    assert.equal((recovered.store.db.prepare('SELECT count(*) count FROM qa_scenario_sets WHERE run_id=?').get(started.run_id) as { count: number }).count, 1);
  } finally {
    recovered.store.close();
    await rm(recovered.directory, { recursive: true, force: true });
  }
});

test('QA-17 resume releases an interrupted generation lease and schedules exactly one recovery task', async () => {
  const harness = await makeHarness();
  try {
    const started = harness.orchestrator.start(request('qa-17-resume'));
    harness.store.qa.claimGeneration(project, started.run_id, 'crashed-worker');
    harness.scheduler.tasks.length = 0;
    const resumed = harness.orchestrator.resume(project, started.run_id);
    assert.equal(resumed.resumable, true);
    assert.equal(harness.scheduler.tasks.length, 1);
    await harness.scheduler.runNext();
    assert.equal(harness.orchestrator.status(project, started.run_id).lifecycle.status, 'awaiting_review');
  } finally {
    harness.store.close();
    await rm(harness.directory, { recursive: true, force: true });
  }
});
