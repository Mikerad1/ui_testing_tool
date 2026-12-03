import {test} from 'node:test';
import assert from 'node:assert/strict';

import {
  ContextPackSchema,
  ScenarioSchema,
  type ContextPack,
  type Scenario,
} from '../src/qa/contracts/index.js';
import {
  CucumberGherkinParser,
  parseGherkin,
  renderScenario,
  validateQa16,
  type GherkinParser,
  type Qa16ScenarioMetadata,
} from '../src/qa/validation.js';
import {qaContractFixtures} from './fixtures/qa-contracts.js';

const context = ContextPackSchema.parse(qaContractFixtures.ContextPackSchema.valid) as ContextPack;
const baseScenario = ScenarioSchema.parse(qaContractFixtures.ScenarioSchema.valid) as Scenario;

function scenario(overrides: Partial<Scenario> = {}): Scenario {
  return ScenarioSchema.parse({...baseScenario, ...overrides}) as Scenario;
}

function metadata(overrides: Partial<Qa16ScenarioMetadata> = {}): Qa16ScenarioMetadata {
  return {
    test_type: 'functional',
    expected_behavior: {kind: 'visible', description: 'The expected result is visible.'},
    evidence_ids: ['evidence-1'],
    ...overrides,
  };
}

test('Cucumber parser accepts valid features and scenario outlines and rejects syntax errors', () => {
  const valid = parseGherkin(`Feature: Search
  Scenario Outline: search by query
    Given a query <query>
    When the query is submitted
    Then a result is shown
    Examples:
      | query |
      | books |
`);
  assert.equal(valid.ok, true);
  if (valid.ok) {
    const feature = (valid.document as {feature?: {children: readonly {scenario?: {examples: readonly unknown[]} }[]}}).feature;
    assert.equal(feature?.children[0]?.scenario?.examples.length, 1);
  }
  const invalid = parseGherkin('Feature Search');
  assert.equal(invalid.ok, false);
});

test('rendering preserves explicit keywords and deterministically maps untyped steps', () => {
  const rendered = renderScenario(scenario({
    title: 'Keyword mapping',
    description: 'A description.\nWith two lines.',
    steps: [
      {step_id: 'one', instruction: 'Given the visitor is signed in.', requirement_ids: ['req-search']},
      {step_id: 'two', instruction: 'choose a result.', requirement_ids: ['req-search']},
      {step_id: 'three', instruction: 'open the result.', requirement_ids: ['req-search']},
      {step_id: 'four', instruction: 'Then the result is visible.', requirement_ids: ['req-search']},
    ],
  }), {feature_name: 'Search', metadata: metadata({tags: ['smoke']})});
  assert.deepEqual(rendered.steps.map(step => step.keyword), ['Given', 'When', 'And', 'Then']);
  assert.match(rendered.gherkin, /@smoke\n  Scenario: Keyword mapping/u);
  assert.match(rendered.gherkin, /# A description\./u);
  assert.equal(rendered.steps[3]?.instruction, 'the result is visible.');
  const oneStep = renderScenario(scenario({steps: [{step_id: 'only', instruction: 'The result is visible.', requirement_ids: ['req-search']}]}));
  assert.equal(oneStep.steps[0]?.keyword, 'Then');
  assert.equal(new CucumberGherkinParser().parse(rendered.gherkin) !== undefined, true);
});

test('validates references and uses a local QA-15 projection without changing QA-01 contracts', async () => {
  const result = await validateQa16({
    project: context.project,
    context,
    requirements: [context.requirements[0]!],
    scenarios: [baseScenario],
    metadata: {'scenario-search': metadata()},
  });
  assert.equal(result.valid, true);
  assert.equal(result.syntax_valid, true);
  assert.deepEqual(result.coverage_report.covered_requirement_ids, ['req-search']);
  assert.deepEqual(result.coverage_report.uncovered_requirement_ids, []);
  assert.equal(result.coverage.entries[0]?.lifecycle.execution_state, 'NOT_RUN');
  assert.equal(result.diagnostics.length, 0);
});

test('fails closed when QA-15 metadata is missing and reports targeted regeneration', async () => {
  const result = await validateQa16({
    project: context.project,
    context,
    requirements: [context.requirements[0]!],
    scenarios: [baseScenario],
  });
  assert.equal(result.valid, false);
  assert.ok(result.diagnostics.some(item => item.code === 'missing_metadata'));
  assert.ok(result.diagnostics.some(item => item.code === 'excluded_coverage'));
  assert.ok(result.regeneration_requests.some(item => item.scenario_ids.includes('scenario-search')));
  assert.deepEqual(result.coverage_report.covered_requirement_ids, []);
});

test('flags unknown evidence, unsupported expected behavior, and inapplicable test types', async () => {
  const result = await validateQa16({
    project: context.project,
    context,
    requirements: [context.requirements[0]!],
    scenarios: [baseScenario],
    metadata: {'scenario-search': metadata({
      test_type: 'contract',
      expected_behavior: {kind: 'telepathy', description: 'An unsupported assertion.'},
      evidence_ids: ['evidence-missing'],
    })},
    options: {supported_test_types: ['functional'], applicable_test_types_by_requirement: {'req-search': ['api']}},
  });
  assert.equal(result.valid, false);
  assert.ok(result.diagnostics.some(item => item.code === 'unknown_evidence'));
  assert.ok(result.diagnostics.some(item => item.code === 'unsupported_expected_behavior'));
  assert.ok(result.diagnostics.some(item => item.code === 'unsupported_test_type'));
  assert.ok(result.diagnostics.some(item => item.code === 'test_type_not_applicable'));
});

test('reports parser failures as syntax diagnostics distinct from semantic diagnostics', async () => {
  const parser: GherkinParser = {parse: () => { throw new Error('fixture syntax failure'); }};
  const result = await validateQa16({
    project: context.project,
    context,
    requirements: [context.requirements[0]!],
    scenarios: [baseScenario],
    metadata: {'scenario-search': metadata()},
    options: {parser},
  });
  const syntax = result.diagnostics.find(item => item.code === 'syntax_error');
  assert.equal(result.syntax_valid, false);
  assert.equal(syntax?.kind, 'syntax');
  assert.equal(result.diagnostics.some(item => item.code === 'missing_metadata'), false);
});

test('groups exact duplicates with a stable canonical scenario independent of input order', async () => {
  const first = scenario({scenario_id: 'scenario-z'});
  const second = scenario({scenario_id: 'scenario-a'});
  const result = await validateQa16({
    project: context.project,
    context,
    scenarios: [first, second],
    metadata: {'scenario-z': metadata(), 'scenario-a': metadata()},
  });
  assert.deepEqual(result.exact_duplicate_groups, [{kind: 'exact', canonical_scenario_id: 'scenario-a', scenario_ids: ['scenario-a', 'scenario-z']}]);
  assert.equal(result.coverage.entries.find(entry => entry.requirement_id === 'req-search')?.status, 'duplicate');
  assert.equal(result.coverage.entries.find(entry => entry.requirement_id === 'req-search')?.coverage_status, 'covered');
});

test('uses an injected near-duplicate comparator and preserves exact results when it fails', async () => {
  const left = scenario({scenario_id: 'scenario-left', title: 'Search records'});
  const right = scenario({scenario_id: 'scenario-right', title: 'Search matching records'});
  const comparatorCalls: string[] = [];
  const result = await validateQa16({
    project: context.project,
    context,
    scenarios: [left, right],
    metadata: {'scenario-left': metadata(), 'scenario-right': metadata()},
    options: {near_duplicate_comparator: {
      compare: async (a, b) => {
        comparatorCalls.push(`${a.scenario_id}:${b.scenario_id}`);
        return true;
      },
    }},
  });
  assert.deepEqual(comparatorCalls, ['scenario-left:scenario-right']);
  assert.deepEqual(result.near_duplicate_groups[0]?.scenario_ids, ['scenario-left', 'scenario-right']);

  const failed = await validateQa16({
    project: context.project,
    context,
    scenarios: [left, right],
    metadata: {'scenario-left': metadata(), 'scenario-right': metadata()},
    options: {near_duplicate_comparator: () => { throw new Error('comparator unavailable'); }},
  });
  assert.equal(failed.exact_duplicate_groups.length, 0);
  assert.equal(failed.near_duplicate_groups.length, 0);
  assert.ok(failed.diagnostics.some(item => item.code === 'near_duplicate_comparator_failed'));
});

test('keeps generated, approved, executed, passing, and NOT_RUN lifecycle axes separate', async () => {
  const checkout = scenario({
    scenario_id: 'scenario-checkout',
    title: 'Complete checkout',
    requirement_ids: ['req-checkout'],
    steps: [{step_id: 'submit-order', instruction: 'Complete a valid order.', requirement_ids: ['req-checkout']}],
  });
  const result = await validateQa16({
    project: context.project,
    context,
    scenarios: [baseScenario, checkout],
    metadata: {'scenario-search': metadata(), 'scenario-checkout': metadata()},
    options: {
      approved_scenario_ids: ['scenario-search'],
      execution_outcomes: {
        'scenario-search': {state: 'passed', assertion_count: 1, passed_assertion_count: 1},
        'scenario-checkout': {state: 'passed', assertion_count: 1, passed_assertion_count: 1},
      },
    },
  });
  const search = result.coverage.entries.find(entry => entry.requirement_id === 'req-search')!;
  const checkoutEntry = result.coverage.entries.find(entry => entry.requirement_id === 'req-checkout')!;
  assert.deepEqual(search.lifecycle, {generated: true, approved: true, executed: true, passing: true, execution_state: 'passed'});
  assert.deepEqual(checkoutEntry.lifecycle, {generated: true, approved: false, executed: false, passing: false, execution_state: 'NOT_RUN'});
  assert.ok(result.diagnostics.some(item => item.code === 'execution_without_approval'));
});

test('bounds regeneration requests and does not execute a generation provider', async () => {
  const result = await validateQa16({
    project: context.project,
    context,
    scenarios: [baseScenario],
    options: {regeneration_attempt: 1, max_regeneration_attempts: 1},
  });
  assert.deepEqual(result.regeneration_requests, []);
  assert.ok(result.diagnostics.some(item => item.code === 'regeneration_budget_exhausted'));
});

test('handles malformed input and project mismatches with targeted diagnostics', async () => {
  const foreign = scenario({project: {project_id: 'other-project', environment_id: 'staging'}});
  const result = await validateQa16({
    project: context.project,
    context,
    scenarios: [foreign, {} as Scenario],
    metadata: {'scenario-search': metadata()},
  });
  assert.ok(result.diagnostics.some(item => item.code === 'project_mismatch'));
  assert.ok(result.diagnostics.some(item => item.code === 'invalid_scenario'));
});
