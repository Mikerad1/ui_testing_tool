import {test} from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateDecisionGates,
  type DecisionGateInput,
  type DecisionProvider,
  type DecisionProviderResponse,
} from '../src/qa/decision-gates.js';

const project = {project_id: 'storefront', environment_id: 'staging'};
const requirement = {
  requirement_id: 'jira:QA-1',
  revision: 'jira-rev-1',
  title: 'Checkout requirement',
  description: 'The checkout must validate required fields.',
  acceptance_criteria: ['Submitting an empty checkout form shows validation errors.'],
  source_refs: [{source_id: 'jira:QA-1', source_type: 'requirement' as const, revision: 'jira-rev-1', locator: 'issue:QA-1'}],
};
const mergedPullRequest = {
  pull_request_id: 'github-acme-shop-12',
  merge_revision: 'sha-12',
  source_ref: {source_id: 'github-pr:12', source_type: 'implementation' as const, revision: 'sha-12', locator: 'https://github.example.test/acme/shop/pull/12'},
};
const context = [
  {evidence_id: 'evidence-mandatory', source_ref: {source_id: 'observed:1', source_type: 'observed_evidence' as const, revision: 'obs-1'}, content: 'The checkout form has a required email field.', mandatory: true},
  {evidence_id: 'evidence-optional', source_ref: {source_id: 'observed:2', source_type: 'observed_evidence' as const, revision: 'obs-2'}, content: 'The checkout form shows a confirmation banner.'},
];

function input(overrides: Partial<DecisionGateInput> = {}): DecisionGateInput {
  return {
    project,
    requirements: [requirement],
    merged_pull_requests: [mergedPullRequest],
    linked_context: context,
    candidate_test_types: ['ui', 'security'],
    ...overrides,
  };
}

function response(answers: DecisionProviderResponse['answers']): DecisionProviderResponse {
  return {
    provider: 'test-provider',
    model: 'laya:en',
    model_revision: 'laya:en@sha256:test',
    request_id: 'request-1',
    answers,
  };
}

function provider(value: DecisionProviderResponse | (() => DecisionProviderResponse)): DecisionProvider {
  return {
    metadata: {provider: 'test-provider', model: 'laya', model_revision: 'laya:v1'},
    decide: async () => ({ok: true, value: typeof value === 'function' ? value() : value}),
  };
}

test('missing mandatory Jira criteria or merged PR metadata falls back without calling a provider', async () => {
  let called = false;
  const result = await evaluateDecisionGates(input({requirements: []}), {
    provider: {
      decide: async () => {
        called = true;
        throw new Error('must not call the model');
      },
    },
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(called, false);
  assert.deepEqual(result.value.applicable_test_types, ['ui', 'security']);
  assert.equal(result.value.additional_evidence_required.decision, 'YES');
  assert.ok(result.value.audit.fallback_reasons.includes('mandatory_evidence_missing'));
});

test('confident model decisions narrow optional context and test types but preserve mandatory evidence', async () => {
  const model = provider(response({
    additional_evidence: {choice: 'no', confidence: 0.95},
    'context:evidence-mandatory': {choice: 'no', confidence: 0.99},
    'context:evidence-optional': {choice: 'no', confidence: 0.95},
    'test_type:ui': {choice: 'no', confidence: 0.95},
    'test_type:security': {choice: 'yes', confidence: 0.95},
  }));
  const result = await evaluateDecisionGates(input(), {provider: model, threshold: 0.8, now: () => new Date('2026-12-03T20:00:00.000Z')});

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value.selected_evidence_ids, ['evidence-mandatory']);
  assert.deepEqual(result.value.applicable_test_types, ['security']);
  assert.equal(result.value.context_relevance['evidence-mandatory']?.decision, 'YES');
  assert.equal(result.value.context_relevance['evidence-mandatory']?.model_decision, 'NO');
  assert.equal(result.value.additional_evidence_required.decision, 'NO');
  assert.equal(result.value.audit.recorded_at, '2026-12-03T20:00:00.000Z');
  assert.equal(result.value.audit.request_id, 'request-1');
});

test('UNSURE, threshold ties, and low confidence preserve all candidate coverage', async () => {
  const model = provider(response({
    additional_evidence: {choice: 'no', confidence: 0.8},
    'context:evidence-mandatory': {choice: 'no', confidence: 0.99},
    'context:evidence-optional': {choice: 'unsure', confidence: 0.95},
    'test_type:ui': {choice: 'no', confidence: 0.8},
    'test_type:security': {choice: 'no', confidence: 0.2},
  }));
  const result = await evaluateDecisionGates(input(), {provider: model, threshold: 0.8});

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value.selected_evidence_ids, ['evidence-mandatory', 'evidence-optional']);
  assert.deepEqual(result.value.applicable_test_types, ['ui', 'security']);
  assert.equal(result.value.additional_evidence_required.decision, 'YES');
  assert.ok(result.value.audit.fallback_reasons.includes('low_confidence'));
  assert.ok(result.value.audit.fallback_reasons.includes('unsure'));
});

test('provider failures return a conservative result and never suppress evidence', async () => {
  const result = await evaluateDecisionGates(input(), {
    provider: {
      metadata: {provider: 'test-provider', model: 'laya', model_revision: 'laya:v1'},
      decide: async () => ({ok: false, error: {reason: 'timeout', message: 'not exposed', retryable: true}}),
    },
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value.selected_evidence_ids, ['evidence-mandatory', 'evidence-optional']);
  assert.deepEqual(result.value.applicable_test_types, ['ui', 'security']);
  assert.equal(result.value.additional_evidence_required.decision, 'YES');
  assert.deepEqual(result.value.audit.fallback_reasons, ['timeout']);
});

test('malformed and incomplete provider responses fall back without leaking provider data', async () => {
  const incomplete = provider(response({additional_evidence: {choice: 'yes', confidence: 0.99}}));
  const result = await evaluateDecisionGates(input(), {provider: incomplete});
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.ok(result.value.audit.fallback_reasons.includes('missing_answer'));

  const unknown = provider(response({
    additional_evidence: {choice: 'yes', confidence: 0.99},
    'context:evidence-mandatory': {choice: 'yes', confidence: 0.99},
    'context:evidence-optional': {choice: 'yes', confidence: 0.99},
    'test_type:ui': {choice: 'yes', confidence: 0.99},
    'test_type:security': {choice: 'yes', confidence: 0.99},
    unexpected: {choice: 'yes', confidence: 0.99},
  }));
  const unknownResult = await evaluateDecisionGates(input(), {provider: unknown});
  assert.equal(unknownResult.ok, true);
  if (!unknownResult.ok) return;
  assert.ok(unknownResult.value.audit.fallback_reasons.includes('unknown_answer'));
});

test('oversized state is rejected before the provider call', async () => {
  let called = false;
  const result = await evaluateDecisionGates(input({linked_context: [{...context[0]!, content: 'x'.repeat(200)}]}), {
    max_state_bytes: 100,
    provider: {
      decide: async () => {
        called = true;
        throw new Error('must not call the model');
      },
    },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(called, false);
  assert.ok(result.value.audit.fallback_reasons.includes('input_too_large'));
});
