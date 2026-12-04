import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  QaBenchmarkReportSchema,
  parseQaBenchmarkManualTrace,
  qaBenchmarkAssertionId,
  runQaBenchmark,
  type QaBenchmarkFixture,
  type QaBenchmarkManualTrace,
} from '../src/qa/benchmark.js';
import type {ContextPackTokenCounter} from '../src/qa/context-pack-builder.js';
import type {DecisionProvider} from '../src/qa/decision-gates.js';
import type {GenerationOutput, GenerationPort} from '../src/qa/contracts/index.js';
import type {RerankingPort} from '../src/qa/contracts/index.js';
import {qaBenchmarkFixtures} from '../scripts/qa-benchmark-fixtures.js';

const timestamp = '2026-02-01T10:00:00.000Z';
const tokenCounter: ContextPackTokenCounter = {measure: value => ({tokens: value.length, mode: 'exact'})};
const fixedEnvironment = {node: 'v24.0.0', os: 'test-os', os_release: '1', architecture: 'test-arch', cpu_model: 'fixture cpu', cpu_cores: 4, ram_bytes: 16_000};

function cloneFixture(fixture: QaBenchmarkFixture, overrides: Partial<QaBenchmarkFixture> = {}): QaBenchmarkFixture {
  return structuredClone({...fixture, ...overrides});
}

function reportOptions(fixtures: readonly QaBenchmarkFixture[], extra: Partial<Parameters<typeof runQaBenchmark>[0]> = {}) {
  return {
    fixtures,
    token_counter: tokenCounter,
    clock: () => new Date(timestamp),
    environment: fixedEnvironment,
    ...extra,
  };
}

function coverage(scenarios: readonly {requirement_ids: readonly string[]}[], requirementIds: readonly string[]) {
  const covered = requirementIds.filter(id => scenarios.some(item => item.requirement_ids.includes(id)));
  const uncovered = requirementIds.filter(id => !covered.includes(id));
  return {total_requirements: requirementIds.length, covered_requirement_ids: covered, uncovered_requirement_ids: uncovered, coverage_percent: requirementIds.length ? Math.round(covered.length * 10_000 / requirementIds.length) / 100 : 0};
}

function fixtureGenerationProvider(fixtures: readonly QaBenchmarkFixture[]): GenerationPort {
  return {
    async generate(input) {
      const ticket = fixtures.find(item => item.requirements.some(requirement => input.request.requirement_ids.includes(requirement.requirement_id)));
      if (!ticket) return {ok: false, error: {code: 'invalid_request', message: 'Unknown synthetic request.', retryable: false, provider: 'generation'}};
      const evidence = new Set(input.context.evidence.map(item => item.evidence_id));
      const selected = input.selected_scenarios ? new Set(input.selected_scenarios.map(item => item.scenario_id)) : undefined;
      const scenarios = ticket.scenarios
        .filter(item => item.scenario.requirement_ids.every(id => input.request.requirement_ids.includes(id)))
        .filter(item => !selected || selected.has(item.scenario.scenario_id))
        .filter(item => item.required_evidence_ids.every(id => evidence.has(id)))
        .map(item => input.feedback?.length && item.revised_scenario ? item.revised_scenario : item.scenario);
      if (!scenarios.length) return {ok: false, error: {code: 'generation_failed', message: 'Fixture generation abstained.', retryable: false, provider: 'generation'}};
      const output: GenerationOutput = {
        scenario_set_revision: 'test-provider:v1', scenarios,
        coverage: coverage(scenarios, input.request.requirement_ids),
        token_usage: {input_tokens: 77, output_tokens: 22},
      };
      return {ok: true, value: output};
    },
  };
}

function selectionProviders(fixtures: readonly QaBenchmarkFixture[]) {
  const priorities = new Map(fixtures.flatMap(fixture => fixture.evidence.map(evidence => [evidence.content, fixture.semantic_priorities?.[evidence.evidence_id] ?? 0] as const)));
  const selected = new Set(fixtures.flatMap(fixture => fixture.decision_relevant_evidence_ids ?? []));
  const reranking: RerankingPort = {
    rerank: async input => ({ok: true, value: {model_revision: input.model_revision, scores: input.candidates.map(candidate => ({candidate_id: candidate.candidate_id, score: priorities.get(candidate.content) ?? 0}))}}),
  };
  const decision: DecisionProvider = {
    metadata: {provider: 'fixture-test', model: 'decision-mock', model_revision: 'decision-mock:v1'},
    async decide(input) {
      const answers = Object.fromEntries(input.questions.map(question => {
        if (question.kind !== 'context_relevance') return [question.question_id, {choice: 'yes' as const, confidence: 0.99}];
        const evidenceId = question.question_id.slice('context:'.length);
        return [question.question_id, {choice: selected.has(evidenceId) ? 'yes' as const : 'no' as const, confidence: 0.99}];
      }));
      return {ok: true, value: {provider: 'fixture-test', model: 'decision-mock', model_revision: 'decision-mock:v1', answers, usage: {input_tokens: 50, output_tokens: 12}}};
    },
  };
  return {reranking, decision, semantic_model_revision: 'reranker-mock:v1'};
}

function getStrategy(report: Awaited<ReturnType<typeof runQaBenchmark>>, ticketId: string, strategy: 'full_context'|'lexical'|'semantic'|'decision') {
  const ticket = report.tickets.find(item => item.ticket_id === ticketId);
  assert(ticket);
  const result = ticket.strategies.find(item => item.strategy === strategy);
  assert(result);
  return result;
}

test('fixture mode is offline, reports per-ticket and aggregate quality, and keeps optional providers unavailable', async () => {
  const fixtures = qaBenchmarkFixtures.slice(0, 2);
  const report = await runQaBenchmark(reportOptions(fixtures));
  assert.equal(QaBenchmarkReportSchema.safeParse(report).success, true);
  const serialized = JSON.parse(JSON.stringify(report)) as unknown;
  assert.equal(QaBenchmarkReportSchema.safeParse(serialized).success, true);
  assert.equal(report.mode, 'fixtures');
  assert.equal(report.tickets.length, 2);
  assert.equal(report.aggregate.strategies.length, 4);
  assert.equal(report.aggregate.manual_baseline.available_tickets, 0);
  assert.ok(report.aggregate.strategies.find(item => item.strategy === 'full_context')?.total_generation_input_tokens.value !== null);
  assert.equal(report.aggregate.strategies.find(item => item.strategy === 'full_context')?.total_selection_input_tokens.value, 0);
  assert.ok(report.aggregate.strategies.find(item => item.strategy === 'lexical')?.mean_omitted_evidence_count.value !== null);
  assert.equal(report.environment.cpu_model, fixedEnvironment.cpu_model);
  for (const fixture of fixtures) {
    const full = getStrategy(report, fixture.ticket_id, 'full_context');
    const lexical = getStrategy(report, fixture.ticket_id, 'lexical');
    assert.equal(full.status, 'completed');
    assert.equal(full.expected_scenario_coverage.coverage_percent, 100);
    assert.equal(full.approval_coverage.coverage_percent, 100);
    assert.equal(full.assertion_coverage.coverage_percent, 100);
    assert.equal(full.mandatory_evidence_retention_percent, 100);
    assert.equal(full.stages.revision?.provider_calls, 1);
    assert.equal(full.stages.execution?.status, 'simulated');
    assert.equal(full.stages.execution?.browser_tool_calls.quality, 'estimated');
    assert.equal(full.rollout_eligible, false);
    assert.equal(full.stages.host_context?.response_bytes.quality, 'exact');
    assert.equal(full.stages.host_context?.output_tokens.quality, 'exact');
    assert.equal(full.stages.host_context?.tool_calls.quality, 'unavailable');
    assert.equal(lexical.stages.selection_lexical?.local_compute_ms.quality, 'exact');
    assert.equal(getStrategy(report, fixture.ticket_id, 'semantic').status, 'unavailable');
    assert.equal(getStrategy(report, fixture.ticket_id, 'decision').status, 'unavailable');
  }
  assert.match(report.measurement_notes.join(' '), /not model quality or browser performance claims/u);
});

test('fixture reports are reproducible when machine details and clocks are fixed', async () => {
  const fixture = qaBenchmarkFixtures[0]!;
  const runWithFixedClock = () => {
    let tick = 0;
    return runQaBenchmark(reportOptions([fixture], {monotonic_clock: () => ++tick}));
  };
  const first = await runWithFixedClock();
  const second = await runWithFixedClock();
  assert.deepEqual(first, second);
});

test('injected semantic and decision providers are measured with model versions, tokens, and local compute kept separate', async () => {
  const report = await runQaBenchmark(reportOptions(qaBenchmarkFixtures, {providers: {...selectionProviders(qaBenchmarkFixtures), generation: fixtureGenerationProvider(qaBenchmarkFixtures), provider_identity: {generation: {provider: 'mock', model: 'fixture-qa', model_revision: 'fixture-qa:v2'}}}}));
  assert.equal(report.mode, 'injected_providers');
  for (const fixture of qaBenchmarkFixtures) {
    const semantic = getStrategy(report, fixture.ticket_id, 'semantic');
    const decision = getStrategy(report, fixture.ticket_id, 'decision');
    assert.equal(semantic.status, 'completed', JSON.stringify(semantic));
    assert.equal(semantic.stages.selection_semantic?.provider_calls, 1);
    assert.equal(semantic.stages.selection_semantic?.input_tokens.quality, 'exact');
    assert.equal(semantic.stages.selection_semantic?.local_compute_ms.quality, 'estimated');
    assert.ok(semantic.stages.selection_semantic?.model_versions.includes('fixture-reranker@reranker-mock:v1'));
    assert.equal(decision.status, 'completed');
    assert.equal(decision.stages.selection_decision?.input_tokens.value, 50);
    assert.equal(decision.stages.selection_decision?.input_tokens.quality, 'exact');
    assert.equal(decision.stages.selection_decision?.output_tokens.value, 12);
    assert.equal(decision.expected_scenario_coverage.coverage_percent, 100);
  }
  assert.equal(getStrategy(report, qaBenchmarkFixtures[0]!.ticket_id, 'full_context').stages.generation?.model_versions[0], 'fixture-qa@fixture-qa:v2');
});

test('lower input cost with missed coverage is reported as token reduction, never as a cost win', async () => {
  const fixture = qaBenchmarkFixtures[0]!;
  const report = await runQaBenchmark(reportOptions([fixture], {max_selected_evidence: 1}));
  const full = getStrategy(report, fixture.ticket_id, 'full_context');
  const lexical = getStrategy(report, fixture.ticket_id, 'lexical');
  assert.equal(full.expected_scenario_coverage.coverage_percent, 100);
  assert.ok(lexical.expected_scenario_coverage.coverage_percent < 100);
  assert.equal(lexical.mandatory_evidence_retention_percent, 100);
  assert.ok(lexical.token_reduction_vs_full_context_percent !== null && lexical.token_reduction_vs_full_context_percent > 0);
  assert.equal(lexical.quality_preserved_vs_full_context, false);
  assert.equal(lexical.cost_savings_vs_full_context_percent, null);
  assert.equal(lexical.token_reduction_quality, 'exact');
  assert.equal(lexical.cost_savings_quality, 'unavailable');
  assert.equal(lexical.rollout_eligible, false);
});

test('semantic and decision failures are recorded while conservative fallback preserves mandatory evidence', async () => {
  const fixture = qaBenchmarkFixtures[0]!;
  const report = await runQaBenchmark(reportOptions([fixture], {
    providers: {
      reranking: {rerank: async () => ({ok: false, error: {code: 'provider_unavailable', message: 'private detail', retryable: true, provider: 'retrieval'}})},
      semantic_model_revision: 'failed-reranker:v1',
      decision: {decide: async () => ({ok: false, error: {reason: 'timeout', message: 'private detail', retryable: true}})},
    },
  }));
  const semantic = getStrategy(report, fixture.ticket_id, 'semantic');
  const decision = getStrategy(report, fixture.ticket_id, 'decision');
  assert.equal(semantic.fallback_reason, 'reranker_unavailable');
  assert.equal(semantic.stages.selection_semantic?.failures, 1);
  assert.equal(decision.stages.selection_decision?.failures, 1);
  assert.equal(decision.mandatory_evidence_retention_percent, 100);
  assert.equal(JSON.stringify(report).includes('private detail'), false);
});

test('provider retries are counted individually and bounded failures omit private response bodies', async () => {
  const fixture = qaBenchmarkFixtures[0]!;
  const baseProvider = fixtureGenerationProvider([fixture]);
  let calls = 0;
  const retrying: GenerationPort = {
    async generate(input) {
      calls += 1;
      if (calls === 1) return {ok: false, error: {code: 'provider_unavailable', message: 'token=should-not-appear', retryable: true, provider: 'generation'}};
      return baseProvider.generate(input);
    },
  };
  const retried = await runQaBenchmark(reportOptions([fixture], {providers: {generation: retrying}, max_generation_attempts: 2}));
  const fullRetry = getStrategy(retried, fixture.ticket_id, 'full_context').stages.generation!;
  assert.equal(fullRetry.provider_calls, 2);
  assert.equal(fullRetry.retries, 1);
  assert.equal(fullRetry.retries_known, true);
  assert.equal(fullRetry.failures, 1, JSON.stringify(fullRetry));
  assert.equal(JSON.stringify(retried).includes('should-not-appear'), false);

  const failing: GenerationPort = {generate: async () => ({ok: true, value: {} as GenerationOutput})};
  const failed = await runQaBenchmark(reportOptions([fixture], {providers: {generation: failing}, max_generation_attempts: 2}));
  const fullFailure = getStrategy(failed, fixture.ticket_id, 'full_context');
  assert.equal(fullFailure.status, 'failed');
  assert.equal(fullFailure.stages.generation?.provider_calls, 2);
  assert.equal(fullFailure.stages.generation?.failures, 2);
  assert.ok(fullFailure.failure_count >= 2);
});

test('exact duplicates are surfaced and execution adapter telemetry is validated and separated', async () => {
  const {revision: _revision, ...fixtureWithoutRevision} = qaBenchmarkFixtures[0]!;
  const fixture = fixtureWithoutRevision as QaBenchmarkFixture;
  const duplicateTemplate = fixture.scenarios[0]!.scenario;
  const duplicate = {...duplicateTemplate, scenario_id: 'scenario-search-results-duplicate', steps: duplicateTemplate.steps.map((step, index) => ({...step, step_id: `scenario-search-results-duplicate-step-${index + 1}`}))};
  const provider: GenerationPort = {
    async generate(input) {
      const available = new Set(input.context.evidence.map(item => item.evidence_id));
      const selected = input.selected_scenarios ? new Set(input.selected_scenarios.map(item => item.scenario_id)) : undefined;
      const base = fixture.scenarios.filter(template => template.scenario.requirement_ids.every(id => input.request.requirement_ids.includes(id)) && template.required_evidence_ids.every(id => available.has(id)) && (!selected || selected.has(template.scenario.scenario_id))).map(template => input.feedback?.length && template.revised_scenario ? template.revised_scenario : template.scenario);
      const scenarios = input.feedback?.length ? base : [...base, duplicate];
      if (!scenarios.length) return {ok: false, error: {code: 'generation_failed', message: 'No fixture scenarios.', retryable: false, provider: 'generation'}};
      return {ok: true, value: {scenario_set_revision: 'duplicate-fixture', scenarios, coverage: coverage(scenarios, input.request.requirement_ids)}};
    },
  };
  const report = await runQaBenchmark(reportOptions([fixture], {providers: {
    generation: provider,
    execution: {execute: async input => ({executed_assertion_ids: input.expected_assertion_ids, browser_tool_calls: 8, input_tokens: 44, output_tokens: 11})},
  }}));
  const full = getStrategy(report, fixture.ticket_id, 'full_context');
  assert.ok(full.exact_duplicates >= 1, JSON.stringify(full));
  assert.equal(full.stages.execution?.status, 'measured');
  assert.equal(full.stages.execution?.input_tokens.value, 44);
  assert.equal(full.stages.execution?.input_tokens.quality, 'exact');
  assert.equal(full.stages.execution?.browser_tool_calls.value, 8);
  assert.equal(full.stages.execution?.tool_calls.value, 1);

  const invalidExecution = await runQaBenchmark(reportOptions([fixture], {providers: {execution: {execute: async () => ({executed_assertion_ids: ['private-unknown'], browser_tool_calls: 1})}}}));
  assert.equal(getStrategy(invalidExecution, fixture.ticket_id, 'full_context').stages.execution?.status, 'failed');
});

test('manual traces preserve exact and estimated values, tool counts, quality, and known retry/failure counters', async () => {
  const fixture = qaBenchmarkFixtures[0]!;
  const trace: QaBenchmarkManualTrace = {
    schema_version: 1,
    ticket_id: fixture.ticket_id,
    calls: [
      {stage: 'host_context', tool_calls: {value: 3, quality: 'exact'}, input_tokens: {value: 28, quality: 'estimated'}, response_bytes: {value: 800, quality: 'exact'}, retry: false, status: 'success'},
      {stage: 'generation', provider: 'manual-agent', model: 'synthetic-model', model_revision: 'model:v1', input_tokens: {value: 300, quality: 'exact'}, output_tokens: {value: 110, quality: 'estimated'}, latency_ms: {value: 45, quality: 'exact'}, retry: false, status: 'success'},
      {stage: 'revision', input_tokens: {value: 100, quality: 'estimated'}, output_tokens: {value: 30, quality: 'estimated'}, retry: true, status: 'failure'},
      {stage: 'execution', tool_calls: {value: 9, quality: 'exact'}, browser_tool_calls: {value: 7, quality: 'estimated'}, retry: false, status: 'success'},
    ],
    expected_scenario_ids: fixture.expected_scenario_ids,
    approved_scenario_ids: fixture.approved_scenario_ids,
    executed_assertion_ids: fixture.expected_assertion_ids,
  };
  const parsed = parseQaBenchmarkManualTrace(JSON.stringify(trace));
  const report = await runQaBenchmark(reportOptions([fixture], {manual_traces: [parsed]}));
  const baseline = report.tickets[0]!.manual_baseline;
  assert.equal(baseline.available, true);
  assert.equal(baseline.expected_scenario_coverage.coverage_percent, 100);
  assert.equal(baseline.stages.host_context.provider_calls, 0);
  assert.equal(baseline.stages.host_context.tool_calls.value, 3);
  assert.equal(baseline.stages.host_context.input_tokens.quality, 'estimated');
  assert.equal(baseline.stages.generation.input_tokens.value, 300);
  assert.equal(baseline.stages.generation.model_versions[0], 'synthetic-model@model:v1');
  assert.equal(baseline.stages.revision.retries, 1);
  assert.equal(baseline.stages.revision.retries_known, true);
  assert.equal(baseline.stages.revision.failures, 1);
  assert.equal(report.aggregate.manual_baseline.available_tickets, 1);
  assert.equal(report.aggregate.manual_baseline.stages.execution.browser_tool_calls.value, 7);
  assert.throws(() => parseQaBenchmarkManualTrace('{"ticket_id":"missing-version"}'), /trace schema/u);
  assert.rejects(() => runQaBenchmark(reportOptions([fixture], {manual_traces: [{...trace, ticket_id: 'unknown-ticket'}]})), /unknown ticket/u);
});

test('fixture schemas reject missing evidence and unknown baseline references', async () => {
  const fixture = qaBenchmarkFixtures[0]!;
  const invalid = cloneFixture(fixture, {mandatory_evidence_ids: ['missing-evidence']});
  await assert.rejects(() => runQaBenchmark(reportOptions([invalid])), /fixture is invalid/u);
  const badTrace = {...fixture, expected_assertion_ids: [qaBenchmarkAssertionId('scenario-unknown', 'missing')]};
  await assert.rejects(() => runQaBenchmark(reportOptions([fixture], {manual_traces: [{schema_version: 1, ticket_id: fixture.ticket_id, calls: [], executed_assertion_ids: badTrace.expected_assertion_ids}]})), /unknown expected assertion/u);
});
