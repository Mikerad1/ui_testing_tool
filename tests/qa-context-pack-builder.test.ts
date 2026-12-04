import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  buildContextPacks,
  ContextPackBuilderError,
  type BuildContextPacksInput,
  type ContextPackTokenCounter,
} from '../src/qa/context-pack-builder.js';
import {ContextPackSchema, type EvidenceChunk, type Requirement} from '../src/qa/contracts/index.js';

const project = {project_id: 'context-builder', environment_id: 'staging'} as const;
const requirementRef = {source_id: 'jira-42', source_type: 'requirement' as const, revision: 'jira:42', locator: 'QA-42'};

function requirement(id: string, description = 'The requested behavior is available.'): Requirement {
  return {
    requirement_id: id,
    revision: `jira:${id}`,
    title: `Requirement ${id}`,
    description,
    acceptance_criteria: [`The ${id} acceptance criterion is satisfied.`],
    source_refs: [{...requirementRef, source_id: `jira-${id}`, revision: `jira:${id}`, locator: id}],
  };
}

function evidence(id: string, content: string, sourceId = id, rankingScore?: number): EvidenceChunk {
  const sourceRef = {source_id: sourceId, source_type: 'observed_evidence' as const, revision: `run:${id}`, locator: `assertion:${id}`};
  return {
    evidence_id: id,
    source_ref: sourceRef,
    content,
    confidence: 0.9,
    provenance: {method: 'direct_observation', recorded_at: '2026-12-03T12:00:00.000Z', source_refs: [sourceRef]},
    ...(rankingScore === undefined ? {} : {ranking_score: rankingScore}),
  };
}

function counter(mode: 'exact' | 'estimate' = 'exact'): ContextPackTokenCounter {
  return {
    measure: (text: string) => ({tokens: text.length, mode}),
  };
}

function input(overrides: Partial<BuildContextPacksInput> = {}): BuildContextPacksInput {
  return {
    project,
    instructions: 'Generate QA scenarios from the supplied context.',
    requirements: [requirement('one')],
    limits: {max_context_tokens: 10_000, reserved_output_tokens: 100, max_input_tokens_per_run: 10_000},
    token_counter: counter(),
    ...overrides,
  };
}

test('packs each requirement atomically and keeps QA-01 packs valid', () => {
  const result = buildContextPacks(input({
    requirements: [requirement('one', 'A'.repeat(700)), requirement('two', 'B'.repeat(700))],
    limits: {max_context_tokens: 2_000, reserved_output_tokens: 100, max_input_tokens_per_run: 10_000},
  }));

  assert.equal(result.status, 'complete');
  assert.equal(result.batches.length, 2);
  assert.deepEqual(result.batches.map(batch => batch.context.requirements.map(item => item.requirement_id)), [['one'], ['two']]);
  for (const batch of result.batches) {
    assert.ok(batch.budget.generator_input_tokens + batch.budget.reserved_output_tokens <= batch.budget.model_context_tokens);
    assert.equal(ContextPackSchema.safeParse(batch.context).success, true);
  }
});

test('returns feasible partial batches and a blocked report for an irreducible mandatory requirement', () => {
  const result = buildContextPacks(input({
    requirements: [requirement('small-a'), requirement('too-large', 'X'.repeat(2_000)), requirement('small-b')],
    limits: {max_context_tokens: 2_000, reserved_output_tokens: 100, max_input_tokens_per_run: 10_000},
  }));

  assert.equal(result.status, 'blocked');
  assert.deepEqual(result.batches.flatMap(batch => batch.context.requirements.map(item => item.requirement_id)), ['small-a', 'small-b']);
  assert.deepEqual(result.blocked_mandatory_items.map(item => item.item_id), ['too-large']);
  assert.equal(result.blocked_mandatory_items[0]?.reason, 'item_exceeds_pack_budget');
  assert.ok(result.blocked_mandatory_items[0]?.source_ids.includes('jira-too-large'));
});

test('deterministically prefixes an optional excerpt and omits duplicate content while merging references', () => {
  const mandatory = evidence('mandatory-observation', 'The checkout submit action is visible.', 'observation-primary');
  const duplicate = evidence('duplicate-observation', 'The checkout submit action is visible.', 'observation-duplicate', 10);
  const longOptional = evidence('ranked-excerpt', 'prefix '.repeat(200), 'observation-ranked', 1);
  const baseline = buildContextPacks(input({mandatory_evidence: [mandatory]}));
  const baselineInput = baseline.budget.per_batch[0]?.generator_input_tokens ?? 0;

  const result = buildContextPacks(input({
    mandatory_evidence: [mandatory],
    optional_excerpts: [duplicate, longOptional],
    limits: {max_context_tokens: baselineInput + 2_000, reserved_output_tokens: 100, max_input_tokens_per_run: 10_000},
  }));

  assert.equal(result.status, 'complete');
  assert.deepEqual(result.omitted_optional_items.map(item => item.evidence_id), ['duplicate-observation']);
  assert.equal(result.omitted_optional_items[0]?.reason, 'duplicate_content');
  assert.equal(result.omitted_optional_items[0]?.canonical_evidence_id, 'mandatory-observation');
  assert.equal(result.merged_evidence_references[0]?.canonical_evidence_id, 'mandatory-observation');
  assert.ok(result.merged_evidence_references[0]?.source_refs.some(ref => ref.source_id === 'observation-duplicate'));
  assert.equal(result.truncated_optional_items.length, 1);
  assert.ok((result.truncated_optional_items[0]?.included_content_length ?? 0) < (result.truncated_optional_items[0]?.original_content_length ?? 0));
  const packedOptional = result.batches[0]?.context.evidence.find(item => item.evidence_id === 'ranked-excerpt');
  assert.equal(packedOptional?.content, longOptional.content.slice(0, result.truncated_optional_items[0]?.included_content_length));
});

test('uses one injected estimate counter and reports separate model and MCP budget channels', () => {
  const result = buildContextPacks(input({token_counter: counter('estimate'), mcp_response_budget: {max_response_bytes: 4_096}}));

  assert.equal(result.budget.aggregate_input_measurement_mode, 'estimate');
  assert.equal(result.budget.per_batch[0]?.input_measurement_mode, 'estimate');
  assert.equal(result.budget.generator_output.measurement_mode, 'configured_reserve');
  assert.equal(result.budget.mcp_response.max_response_bytes, 4_096);
  assert.equal(result.budget.mcp_response.measured, false);
  assert.equal(result.budget.mcp_response.enforcement, 'transport_adapter');
});

test('measures the serialized per-batch generator request and complete context pack', () => {
  const generationRequest = {
    contract_version: 1 as const,
    project,
    requirement_ids: ['one', 'two'],
    source_refs: [requirement('one').source_refs[0]!],
    requested_by: 'builder-test',
    requested_at: '2026-12-03T12:00:00.000Z',
    idempotency_key: 'builder-exact-count',
    limits: {max_scenarios: 20, max_evidence_chunks: 50},
  };
  const instructions = 'Generate QA scenarios from the supplied context.';
  const result = buildContextPacks(input({generation_request: generationRequest, instructions}));
  const batch = result.batches[0]!;
  const measuredRequest = {
    ...generationRequest,
    requirement_ids: ['one'],
    limits: {max_scenarios: 20, max_evidence_chunks: 0},
  };
  const serializedGeneratorInput = JSON.stringify({contract_version: 1, request: measuredRequest, context: batch.context, instructions});
  assert.equal(batch.budget.generator_input_tokens, serializedGeneratorInput.length);
});

test('caps aggregate generator input across packs and blocks the next mandatory item', () => {
  const firstOnly = buildContextPacks(input({requirements: [requirement('one')]}));
  const firstInput = firstOnly.budget.aggregate_generator_input_tokens;
  const result = buildContextPacks(input({
    requirements: [requirement('one'), requirement('two')],
    limits: {max_context_tokens: 10_000, reserved_output_tokens: 100, max_input_tokens_per_run: firstInput},
  }));

  assert.equal(result.status, 'blocked');
  assert.deepEqual(result.batches.flatMap(batch => batch.context.requirements.map(item => item.requirement_id)), ['one']);
  assert.deepEqual(result.blocked_mandatory_items.map(item => item.item_id), ['two']);
  assert.ok(result.budget.aggregate_generator_input_tokens <= firstInput);
});

test('rejects a counter that does not provide a labeled non-negative integer measurement', () => {
  assert.throws(
    () => buildContextPacks(input({token_counter: {measure: () => ({tokens: -1, mode: 'exact'})}} as ContextPackTokenCounter)),
    (error: unknown) => error instanceof ContextPackBuilderError && /invalid token count/.test(error.message),
  );
});
