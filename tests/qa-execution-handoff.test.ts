import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/memory/store.js';
import { qaConfigSchema } from '../src/config/qa.js';
import {
  QaExecutionAdmissionError,
  QaExecutionHandoffBridge,
  QaPersistenceExecutionRecordAdapter,
  UMB_UI_TESTING_SKILL,
  UmbQaExecutionEvidenceVerifier,
  type QaExecutionPage,
  type QaExecutionRuntimePolicy,
  type QaExecutionEvidenceVerifier,
  type QaExistingTestingSkillPort,
  type QaExecutionLeasePort,
  type QaExecutionAssertionObservation,
} from '../src/qa/execution-handoff.js';
import type {
  Decision,
  ExecutionHandoffManifest,
  ExecutionReference,
  QaProjectIdentity,
  Scenario,
} from '../src/qa/contracts/index.js';
import { qaContractFixtureContext, qaContractFixtures, qaContractFixtureScenarios } from './fixtures/qa-contracts.js';

const project = qaContractFixtureContext.project as QaProjectIdentity;
const requestFixture = qaContractFixtures.QaRunRequestSchema.valid;
const contextFixture = qaContractFixtures.ContextPackSchema.valid;
const coverageFixture = qaContractFixtures.CoverageReportSchema.valid;
const baseScenarios = qaContractFixtureContext.scenarios as readonly Scenario[];
const baseReference = qaContractFixtureContext.known_references[0] as ExecutionReference;
const recordedAt = '2026-12-03T12:00:00.000Z';

function executionPolicy(options: { base_url?: string; allowed_origins?: string[]; page_size?: number; safe_test_data?: boolean } = {}): QaExecutionRuntimePolicy {
  return {
    project: { id: project.project_id, base_url: options.base_url ?? 'https://shop.example.test' },
    browser: { allowed_origins: options.allowed_origins ?? [] },
    qa: qaConfigSchema.parse({
      enabled: true,
      sources: {
        allowed_providers: ['jira', 'github'],
        providers: [
          { id: 'jira', endpoint: 'https://jira.example.test' },
          { id: 'github', endpoint: 'https://github.example.test' },
        ],
        project_repository_mappings: [{
          project_id: 'QA',
          repositories: [{ provider: 'github', project_id: 'Mikerad1', repository: 'ui_testing_tool' }],
        }],
      },
      limits: { max_result_page_size: options.page_size ?? 20 },
      execution: {
        environments: [{
          id: project.environment_id,
          base_url: 'https://shop.example.test',
          classification: 'staging',
          safe_test_data: options.safe_test_data ?? true,
        }],
      },
    }),
  };
}

function scenariosWithAssertions(): Scenario[] {
  return structuredClone(baseScenarios).map((scenario, index) => ({
    ...scenario,
    ...(index === 1 ? { test_type: 'negative' as const, title: 'Reject an invalid checkout' } : {}),
    steps: [
      ...scenario.steps.map(step => ({ ...step, keyword: step.keyword ?? 'when' as const })),
      {
        step_id: `assert-${index + 1}`,
        keyword: 'then',
        instruction: index === 0 ? 'A matching record is visible.' : 'The invalid order is rejected and no confirmation is shown.',
        requirement_ids: [...scenario.requirement_ids],
      },
    ],
  })) as Scenario[];
}

function decisionFor(runId: string, scenarios: readonly Scenario[], selectedIds: readonly string[], suffix: string): Decision {
  const fixture = structuredClone(qaContractFixtureScenarios.partialApproval) as Decision;
  return {
    ...fixture,
    decision_id: `decision-${suffix}`,
    project,
    generation_run_id: runId,
    scenario_set_revision: 'set:7',
    scenario_revisions: scenarios.map(scenario => ({
      scenario_id: scenario.scenario_id,
      revision: scenario.revision,
      content_hash: scenario.content_hash,
    })),
    selected_scenario_ids: [...selectedIds],
    decision: 'approve_and_execute',
    feedback: [],
    idempotency_key: `review-${suffix}`,
    decided_at: new Date().toISOString(),
    host_authorization: {
      source: 'authenticated_host',
      explicit_human_approval: true,
      authorization_id: `authorization-${suffix}`,
      authorized_at: new Date().toISOString(),
    },
  } as Decision;
}

function manifestFor(runId: string, decision: Decision, suffix: string): ExecutionHandoffManifest {
  const selected = new Set(decision.selected_scenario_ids);
  return {
    contract_version: 1,
    run_id: runId,
    project,
    target: project,
    idempotency_key: `execute-${suffix}`,
    scenario_set_revision: decision.scenario_set_revision,
    selected_scenario_revisions: decision.scenario_revisions.filter(item => selected.has(item.scenario_id)),
    decision,
    validated_references: [baseReference],
    created_at: new Date().toISOString(),
  } as ExecutionHandoffManifest;
}

async function makeHarness(options: {
  selectedCount?: number;
  policy?: QaExecutionRuntimePolicy;
  host?: QaExistingTestingSkillPort;
  leases?: QaExecutionLeasePort;
  evidence?: QaExecutionEvidenceVerifier;
} = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'qa-19-execution-'));
  const store = new Store(path.join(directory, 'memory.sqlite'), project.project_id, project.environment_id);
  const sessionId = 'qa-19-fixture-session';
  const subject = store.applicationSubject()!;
  const request = { ...structuredClone(requestFixture), idempotency_key: `qa-19-${path.basename(directory)}` };
  const started = store.qa.startRun(request);
  const generationOwner = `generation-${path.basename(directory)}`;
  store.qa.claimGeneration(project, started.run_id, generationOwner);
  store.qa.saveContextPack(project, started.run_id, generationOwner, structuredClone(contextFixture), { input_tokens: 9, output_tokens: 4 });
  const scenarios = scenariosWithAssertions();
  store.qa.saveScenarioSet({
    project,
    run_id: started.run_id,
    owner_id: generationOwner,
    scenario_set_revision: 'set:7',
    scenarios,
    coverage: structuredClone(coverageFixture),
  });
  store.qa.recordValidatedReference(project, started.run_id, baseReference);
  const selectedIds = scenarios.slice(0, options.selectedCount ?? 1).map(scenario => scenario.scenario_id);
  const decision = decisionFor(started.run_id, scenarios, selectedIds, path.basename(directory));
  store.qa.recordDecision(project, started.run_id, decision);
  const manifest = manifestFor(started.run_id, decision, path.basename(directory));

  const pages: QaExecutionPage[] = [];
  let hostCalls = 0;
  let leaseAcquires = 0;
  let leaseReleases = 0;
  const mockUmbTools = {
    test_assert: async (input: { session_id: string; step_id: string }) => {
      const assertion = store.recordAssertion({
        session_id: input.session_id,
        subject_node_id: subject.id,
        passed: true,
        observed_count: 1,
        actions: [{ tool: 'test_assert', step_id: input.step_id }],
      });
      const evidenceId = (assertion.evidence as { id: string }).id;
      return { status: 'PASS' as const, run_id: assertion.id, assertion_id: evidenceId, evidence_id: evidenceId };
    },
  };
  const defaultHost: QaExistingTestingSkillPort = {
    activate: async input => {
      hostCalls += 1;
      assert.equal(input.skill, UMB_UI_TESTING_SKILL);
      const approved: Array<{ scenario_id: string; expected_assertions: Array<{ step_id: string }> }> = [];
      for await (const page of input.pages) {
        pages.push(page);
        if (page.kind === 'approved_scenarios') approved.push(...page.scenarios);
      }
      return (async function* () {
        for (const scenario of approved) {
          const observations: QaExecutionAssertionObservation[] = [];
          for (const expected of scenario.expected_assertions) {
            const assertion = await mockUmbTools.test_assert({ session_id: input.session_id, step_id: expected.step_id });
            observations.push({
              execution_id: input.execution_id,
              step_id: expected.step_id,
              status: assertion.status,
              run_id: assertion.run_id,
              assertion_id: assertion.assertion_id,
              evidence_id: assertion.evidence_id,
            });
          }
          yield { scenario_id: scenario.scenario_id, outcome: 'passed' as const, assertions: observations };
        }
      })();
    },
  };
  const leases: QaExecutionLeasePort = options.leases ?? {
    withLease: async (_input, action) => {
      leaseAcquires += 1;
      try { return await action(); }
      finally { leaseReleases += 1; }
    },
  };
  const bridge = new QaExecutionHandoffBridge({
    persistence: store.qa,
    records: new QaPersistenceExecutionRecordAdapter(store.qa, 'qa-execution-bridge'),
    policy: options.policy ?? executionPolicy(),
    evidence: options.evidence ?? new UmbQaExecutionEvidenceVerifier(store),
    leases,
    host: options.host ?? defaultHost,
  });
  return {
    directory, store, bridge, manifest, scenarios, sessionId, pages,
    get hostCalls() { return hostCalls; },
    get leaseAcquires() { return leaseAcquires; },
    get leaseReleases() { return leaseReleases; },
  };
}

async function closeHarness(harness: Awaited<ReturnType<typeof makeHarness>>): Promise<void> {
  harness.store.close();
  await rm(harness.directory, { recursive: true, force: true });
}

test('approved handoff pages immutable BDD scenarios, activates the existing skill, and records real UMB assertion evidence', async () => {
  const harness = await makeHarness({ policy: executionPolicy({ page_size: 1 }) });
  try {
    const result = await harness.bridge.execute(harness.manifest, harness.sessionId);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.status, 'completed');
    assert.equal(result.value.assertion_count, 1);
    assert.equal(result.value.passed_assertion_count, 1);
    assert.equal(harness.hostCalls, 1);
    assert.equal(harness.leaseAcquires, 1);
    assert.equal(harness.leaseReleases, 1);
    const approved = harness.pages.find(page => page.kind === 'approved_scenarios');
    assert.equal(approved?.kind, 'approved_scenarios');
    if (approved?.kind === 'approved_scenarios') {
      assert.equal(approved.scenarios.length, 1);
      assert.equal(approved.scenarios[0]?.expected_assertions.length, 1);
      assert.equal(approved.target.id, project.environment_id);
    }
    const excluded = harness.pages.find(page => page.kind === 'excluded_scenarios');
    assert.equal(excluded?.kind, 'excluded_scenarios');
    if (excluded?.kind === 'excluded_scenarios') {
      assert.equal(excluded.scenarios[0]?.reason, 'not_approved');
    }
    assert.equal(harness.store.qa.getRun(project, harness.manifest.run_id).lifecycle.execution_status, 'completed');
    const stored = harness.store.db.prepare('SELECT outcome,result_json FROM qa_execution_results WHERE project_id=? AND environment_id=? AND run_id=?')
      .get(project.project_id, project.environment_id, harness.manifest.run_id) as { outcome: string; result_json: string };
    assert.equal(stored.outcome, 'passed');
    const saved = JSON.parse(stored.result_json) as { evidence_refs: ExecutionReference[] };
    assert.deepEqual(new Set(saved.evidence_refs.map(reference => reference.kind)), new Set(['run', 'assertion', 'evidence']));
  } finally {
    await closeHarness(harness);
  }
});

test('positive and negative BDD scenarios execute through mocked test_assert and retain distinct outcomes', async () => {
  const harness = await makeHarness({ selectedCount: 2, policy: executionPolicy({ page_size: 1 }) });
  try {
    const result = await harness.bridge.execute(harness.manifest, harness.sessionId);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.value.status, 'completed');
      assert.equal(result.value.assertion_count, 2);
      assert.equal(result.value.passed_assertion_count, 2);
    }
    const approvedPages = harness.pages.filter(page => page.kind === 'approved_scenarios');
    assert.equal(approvedPages.length, 2);
    assert.equal(approvedPages[0]?.kind === 'approved_scenarios' ? approvedPages[0].scenarios[0]?.test_type : undefined, 'positive');
    assert.equal(approvedPages[1]?.kind === 'approved_scenarios' ? approvedPages[1].scenarios[0]?.test_type : undefined, 'negative');
    const outcomes = harness.store.db.prepare('SELECT outcome FROM qa_execution_results WHERE project_id=? AND environment_id=? AND run_id=? ORDER BY scenario_id')
      .all(project.project_id, project.environment_id, harness.manifest.run_id) as Array<{ outcome: string }>;
    assert.deepEqual(outcomes.map(row => row.outcome), ['passed', 'passed']);
  } finally {
    await closeHarness(harness);
  }
});

test('unapproved, rejected, stale, and cross-environment handoffs fail before skill activation', async () => {
  const rejectedHarness = await makeHarness();
  try {
    const rejected = structuredClone(rejectedHarness.manifest) as unknown as Record<string, any>;
    rejected.decision.decision = 'reject';
    delete rejected.decision.host_authorization;
    const rejectedResult = await rejectedHarness.bridge.execute(rejected, rejectedHarness.sessionId);
    assert.equal(rejectedResult.ok, false);
    assert.equal(rejectedHarness.hostCalls, 0);
    assert.equal(rejectedHarness.leaseAcquires, 0);
    const noAuthorization = structuredClone(rejectedHarness.manifest) as unknown as Record<string, any>;
    delete noAuthorization.decision.host_authorization;
    assert.equal((await rejectedHarness.bridge.execute(noAuthorization, rejectedHarness.sessionId)).ok, false);
    assert.equal(rejectedHarness.hostCalls, 0);

    const stale = structuredClone(rejectedHarness.manifest) as ExecutionHandoffManifest;
    stale.scenario_set_revision = 'set:6';
    stale.decision.scenario_set_revision = 'set:6';
    const staleResult = await rejectedHarness.bridge.execute(stale, rejectedHarness.sessionId);
    assert.equal(staleResult.ok, false);
    assert.equal(rejectedHarness.hostCalls, 0);

    const wrongEnvironment = structuredClone(rejectedHarness.manifest) as unknown as Record<string, any>;
    wrongEnvironment.project.environment_id = 'development';
    wrongEnvironment.target.environment_id = 'development';
    wrongEnvironment.decision.project.environment_id = 'development';
    const wrongEnvironmentResult = await rejectedHarness.bridge.execute(wrongEnvironment, rejectedHarness.sessionId);
    assert.equal(wrongEnvironmentResult.ok, false);
    assert.equal(rejectedHarness.hostCalls, 0);
  } finally {
    await closeHarness(rejectedHarness);
  }

  const staleHarness = await makeHarness();
  try {
    staleHarness.store.qa.claimGeneration(project, staleHarness.manifest.run_id, 'revision-worker');
    const snapshot = staleHarness.store.qa.getRun(project, staleHarness.manifest.run_id);
    const revised = snapshot.scenarios.map((scenario, index) => index === 0
      ? { ...scenario, revision: scenario.revision + 1, content_hash: 'c'.repeat(64) }
      : scenario);
    staleHarness.store.qa.saveScenarioSet({
      project,
      run_id: staleHarness.manifest.run_id,
      owner_id: 'revision-worker',
      scenario_set_revision: 'set:8',
      scenarios: revised,
      coverage: structuredClone(coverageFixture),
    });
    const staleResult = await staleHarness.bridge.execute(staleHarness.manifest, staleHarness.sessionId);
    assert.equal(staleResult.ok, false);
    assert.equal(staleHarness.hostCalls, 0);
  } finally {
    await closeHarness(staleHarness);
  }
});

test('disallowed origins and unsafe test-data policy fail closed before an execution claim', async () => {
  const badOrigin = await makeHarness({ policy: executionPolicy({ base_url: 'https://other.example.test' }) });
  try {
    const result = await badOrigin.bridge.execute(badOrigin.manifest, badOrigin.sessionId);
    assert.equal(result.ok, false);
    assert.equal(badOrigin.hostCalls, 0);
    assert.equal(badOrigin.store.qa.getRun(project, badOrigin.manifest.run_id).lifecycle.execution_status, 'not_started');
  } finally {
    await closeHarness(badOrigin);
  }

  const unsafePolicy = executionPolicy();
  const invalidEnvironment = structuredClone(unsafePolicy.qa!) as unknown as Record<string, any>;
  invalidEnvironment.execution.environments[0].safe_test_data = false;
  const unsafe = await makeHarness({ policy: { ...unsafePolicy, qa: invalidEnvironment as any } });
  try {
    const result = await unsafe.bridge.execute(unsafe.manifest, unsafe.sessionId);
    assert.equal(result.ok, false);
    assert.equal(unsafe.hostCalls, 0);
    assert.equal(unsafe.store.qa.getRun(project, unsafe.manifest.run_id).lifecycle.execution_status, 'not_started');
  } finally {
    await closeHarness(unsafe);
  }
});

test('a PASS without every expected assertion is recorded as blocked, never passed', async () => {
  const host: QaExistingTestingSkillPort = {
    activate: async () => (async function* () {
      yield { scenario_id: 'scenario-search', outcome: 'passed' as const, assertions: [] };
    })(),
  };
  const harness = await makeHarness({ host });
  try {
    const result = await harness.bridge.execute(harness.manifest, harness.sessionId);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.status, 'blocked');
    assert.equal(result.value.passed_assertion_count, 0);
    const stored = harness.store.db.prepare('SELECT outcome,result_json FROM qa_execution_results WHERE project_id=? AND environment_id=? AND run_id=?')
      .get(project.project_id, project.environment_id, harness.manifest.run_id) as { outcome: string; result_json: string };
    assert.equal(stored.outcome, 'blocked');
    assert.match(stored.result_json, /expected assertion/i);
  } finally {
    await closeHarness(harness);
  }
});

test('an assertion for an unapproved scenario is rejected', async () => {
  const maliciousHost: QaExistingTestingSkillPort = {
    activate: async () => (async function* () {
      yield { scenario_id: 'scenario-checkout', outcome: 'passed' as const, assertions: [] };
    })(),
  };
  const harness = await makeHarness({ host: maliciousHost });
  try {
    const rejected = await harness.bridge.execute(harness.manifest, harness.sessionId);
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.error.code, 'invalid_scenario');
    assert.equal(harness.store.qa.getRun(project, harness.manifest.run_id).lifecycle.execution_status, 'executing');
  } finally {
    await closeHarness(harness);
  }
});

test('unsupported browser scenarios remain visible as NOT_RUN with a reason', async () => {
  const host: QaExistingTestingSkillPort = {
    activate: async () => (async function* () {
      yield { scenario_id: 'scenario-search', outcome: 'not_run' as const, assertions: [], reason_code: 'unsupported_by_browser' as const };
    })(),
  };
  const harness = await makeHarness({ host });
  try {
    const result = await harness.bridge.execute(harness.manifest, harness.sessionId);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.status, 'blocked');
    const stored = harness.store.db.prepare('SELECT outcome,result_json FROM qa_execution_results WHERE project_id=? AND environment_id=? AND run_id=?')
      .get(project.project_id, project.environment_id, harness.manifest.run_id) as { outcome: string; result_json: string };
    assert.equal(stored.outcome, 'not_run');
    assert.match(stored.result_json, /not supported by browser/i);
  } finally {
    await closeHarness(harness);
  }
});

test('an unsatisfied high-risk gate is recorded as BLOCKED without passing the scenario', async () => {
  const host: QaExistingTestingSkillPort = {
    activate: async () => (async function* () {
      yield { scenario_id: 'scenario-search', outcome: 'blocked' as const, assertions: [], reason_code: 'high_risk_denied' as const };
    })(),
  };
  const harness = await makeHarness({ host });
  try {
    const result = await harness.bridge.execute(harness.manifest, harness.sessionId);
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.value.status, 'blocked');
    const stored = harness.store.db.prepare('SELECT outcome,result_json FROM qa_execution_results WHERE project_id=? AND environment_id=? AND run_id=?')
      .get(project.project_id, project.environment_id, harness.manifest.run_id) as { outcome: string; result_json: string };
    assert.equal(stored.outcome, 'blocked');
    assert.match(stored.result_json, /high-risk action/i);
  } finally {
    await closeHarness(harness);
  }
});

test('cross-project or cross-environment evidence is rejected and cannot create a PASS result', async () => {
  const host: QaExistingTestingSkillPort = {
    activate: async input => {
      let scenario: QaExecutionPage | undefined;
      for await (const page of input.pages) if (page.kind === 'approved_scenarios') scenario = page;
      assert(scenario?.kind === 'approved_scenarios');
      return (async function* () {
        yield {
          scenario_id: 'scenario-search',
          outcome: 'passed' as const,
          assertions: scenario.scenarios[0]!.expected_assertions.map(expected => ({
            execution_id: input.execution_id,
            step_id: expected.step_id,
            status: 'PASS' as const,
            run_id: 'fixture-run', assertion_id: 'fixture-assertion', evidence_id: 'fixture-evidence',
          })),
        };
      })();
    },
  };
  const otherProject = { ...project, project_id: 'another-project' };
  const evidence: QaExecutionEvidenceVerifier = {
    verify: () => ['run', 'assertion', 'evidence'].map((kind, index) => ({
      kind,
      reference_id: ['fixture-run', 'fixture-assertion', 'fixture-evidence'][index],
      project: otherProject,
      revision: 'fixture:1',
      validated_at: recordedAt,
      validated_by: 'fixture-verifier',
    })) as ExecutionReference[],
  };
  const harness = await makeHarness({ host, evidence });
  try {
    const result = await harness.bridge.execute(harness.manifest, harness.sessionId);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, 'environment_mismatch');
    assert.equal(harness.store.qa.getRun(project, harness.manifest.run_id).lifecycle.execution_status, 'executing');
    const count = harness.store.db.prepare('SELECT count(*) count FROM qa_execution_results WHERE project_id=? AND environment_id=? AND run_id=?')
      .get(project.project_id, project.environment_id, harness.manifest.run_id) as { count: number };
    assert.equal(count.count, 0);
  } finally {
    await closeHarness(harness);
  }
});

test('lease conflict and missing skill block before browser actions and retain explicit not-run outcomes', async () => {
  for (const admission of ['lease_conflict', 'skill_unavailable'] as const) {
    let activationCount = 0;
    const host: QaExistingTestingSkillPort = {
      activate: async () => { activationCount += 1; throw new QaExecutionAdmissionError('skill_unavailable', 'unavailable'); },
    };
    const leases: QaExecutionLeasePort = {
      withLease: async (_input, action) => {
        if (admission === 'lease_conflict') throw new QaExecutionAdmissionError('lease_conflict', 'busy');
        return await action();
      },
    };
    const harness = await makeHarness({ host, leases });
    try {
      const result = await harness.bridge.execute(harness.manifest, harness.sessionId);
      assert.equal(result.ok, true);
      if (!result.ok) continue;
      assert.equal(result.value.status, 'blocked');
      assert.equal(activationCount, admission === 'skill_unavailable' ? 1 : 0);
      const row = harness.store.db.prepare('SELECT outcome FROM qa_execution_results WHERE project_id=? AND environment_id=? AND run_id=?')
        .get(project.project_id, project.environment_id, harness.manifest.run_id) as { outcome: string };
      assert.equal(row.outcome, 'not_run');
    } finally {
      await closeHarness(harness);
    }
  }
});

test('disconnect retains completed scenario results, releases the lease, and requires reconciliation before retry', async () => {
  let calls = 0;
  let firstExecutionId = '';
  const harnessRef: { store?: Store } = {};
  const host: QaExistingTestingSkillPort = {
    activate: async input => {
      calls += 1;
      if (calls === 1) firstExecutionId = input.execution_id;
      const store = harnessRef.store!;
      const pages: QaExecutionPage[] = [];
      const approved = [] as Array<{ scenario_id: string; expected_assertions: Array<{ step_id: string }> }>;
      for await (const page of input.pages) {
        pages.push(page);
        if (page.kind === 'approved_scenarios') approved.push(...page.scenarios);
      }
      return (async function* () {
        const scenario = approved[0]!;
        const assertion = store.recordAssertion({ session_id: input.session_id, subject_node_id: store.applicationSubject()!.id, passed: true, observed_count: 1 });
        const evidenceId = (assertion.evidence as { id: string }).id;
        yield {
          scenario_id: scenario.scenario_id,
          outcome: 'passed' as const,
          assertions: scenario.expected_assertions.map(expected => ({ execution_id: input.execution_id, step_id: expected.step_id, status: 'PASS' as const, run_id: assertion.id, assertion_id: evidenceId, evidence_id: evidenceId })),
        };
        if (calls === 1) throw new Error('host disconnected after first scenario');
        for (const next of approved.slice(1)) {
          const second = store.recordAssertion({ session_id: input.session_id, subject_node_id: store.applicationSubject()!.id, passed: true, observed_count: 1 });
          const secondEvidence = (second.evidence as { id: string }).id;
          yield { scenario_id: next.scenario_id, outcome: 'passed' as const, assertions: next.expected_assertions.map(expected => ({ execution_id: input.execution_id, step_id: expected.step_id, status: 'PASS' as const, run_id: second.id, assertion_id: secondEvidence, evidence_id: secondEvidence })) };
        }
      })();
    },
  };
  const harness = await makeHarness({ selectedCount: 2, host });
  harnessRef.store = harness.store;
  try {
    const first = await harness.bridge.execute(harness.manifest, harness.sessionId);
    assert.equal(first.ok, false);
    assert.equal(harness.leaseReleases, 1);
    assert.equal(harness.store.qa.getRun(project, harness.manifest.run_id).lifecycle.execution_status, 'executing');
    assert.deepEqual(harness.store.qa.recoverInterrupted(project), { generation_released: 0, execution_interrupted: 1 });
    const retained = harness.store.db.prepare('SELECT count(*) count FROM qa_execution_results WHERE project_id=? AND environment_id=? AND run_id=?')
      .get(project.project_id, project.environment_id, harness.manifest.run_id) as { count: number };
    assert.equal(retained.count, 1);
    const replay = await harness.bridge.execute(harness.manifest, harness.sessionId);
    assert.equal(replay.ok, false);
    if (!replay.ok) assert.equal(replay.error.code, 'conflict');
    assert.equal(calls, 1);

    harness.store.qa.reconcileInterruptedExecution(project, harness.manifest.run_id, firstExecutionId, 'retry-reconciliation', 'retry', 'Host disconnect was reviewed before retry.');
    const retryManifest = { ...harness.manifest, idempotency_key: 'execute-after-explicit-retry' };
    const retry = await harness.bridge.execute(retryManifest, harness.sessionId);
    assert.equal(retry.ok, true);
    if (retry.ok) assert.equal(retry.value.status, 'completed');
    assert.equal(calls, 2);
  } finally {
    await closeHarness(harness);
  }
});

test('cancel stops further handoff work, records remaining scenarios NOT_RUN, and releases its lease', async () => {
  let started!: () => void;
  const hostStarted = new Promise<void>(resolve => { started = resolve; });
  let executionId = '';
  const harnessRef: { store?: Store } = {};
  const host: QaExistingTestingSkillPort = {
    activate: async input => {
      executionId = input.execution_id;
      const pages: QaExecutionPage[] = [];
      const approved = [] as Array<{ scenario_id: string; expected_assertions: Array<{ step_id: string }> }>;
      for await (const page of input.pages) if (page.kind === 'approved_scenarios') {
        pages.push(page);
        approved.push(...page.scenarios);
      }
      return (async function* () {
        const store = harnessRef.store!;
        const scenario = approved[0]!;
        const assertion = store.recordAssertion({ session_id: input.session_id, subject_node_id: store.applicationSubject()!.id, passed: true, observed_count: 1 });
        const evidenceId = (assertion.evidence as { id: string }).id;
        yield { scenario_id: scenario.scenario_id, outcome: 'passed' as const, assertions: scenario.expected_assertions.map(expected => ({ execution_id: input.execution_id, step_id: expected.step_id, status: 'PASS' as const, run_id: assertion.id, assertion_id: evidenceId, evidence_id: evidenceId })) };
        started();
        await new Promise<void>(resolve => input.signal.addEventListener('abort', () => resolve(), { once: true }));
      })();
    },
  };
  const harness = await makeHarness({ selectedCount: 2, host });
  harnessRef.store = harness.store;
  try {
    const pending = harness.bridge.execute(harness.manifest, harness.sessionId);
    await hostStarted;
    assert.equal(harness.bridge.cancel({ project, run_id: harness.manifest.run_id, execution_id: executionId }), true);
    const result = await pending;
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.value.status, 'cancelled');
    assert.equal(harness.leaseReleases, 1);
    const rows = harness.store.db.prepare('SELECT scenario_id,outcome,result_json FROM qa_execution_results WHERE project_id=? AND environment_id=? AND run_id=? ORDER BY scenario_id')
      .all(project.project_id, project.environment_id, harness.manifest.run_id) as Array<{ scenario_id: string; outcome: string; result_json: string }>;
    assert.equal(rows.length, 2);
    assert.equal(rows.filter(row => row.outcome === 'passed').length, 1);
    assert.equal(rows.filter(row => row.outcome === 'not_run').length, 1);
    assert(rows.some(row => row.result_json.includes('cancelled')));
  } finally {
    await closeHarness(harness);
  }
});
