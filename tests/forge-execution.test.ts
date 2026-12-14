import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forgeExecutionCanRequest, forgeExecutionScope, hasForgeExecutionApproval } from '../src/qa/forge-execution.js';

test('Forge execution approval is exact, expires, and cannot authorize a second attempt', () => {
  const project = { project_id: 'demo', environment_id: 'test' };
  const approval = { decision_id: 'decision-one', scenario_set_revision: 'reviewed-one', selected_scenario_ids: ['case-one', 'case-two'] };
  const target = 'a'.repeat(64);
  const scope = forgeExecutionScope(project, 'run-one', approval, target, 1);
  const permit = { forge_execution_approval: {
    scope, target_hash: target, attempt_number: 1, approved_at: '2026-12-01T05:00:00Z', expires_at: '2026-12-01T05:15:00Z',
  } };
  const now = '2026-12-01T05:14:00Z';
  assert(hasForgeExecutionApproval(permit, scope, target, 1, now));
  assert(!hasForgeExecutionApproval(permit, scope, target, 1, '2026-12-01T05:15:01Z'));
  assert(!hasForgeExecutionApproval(permit, scope, 'b'.repeat(64), 1, now));
  assert(!hasForgeExecutionApproval(permit, scope, target, 2, now));
  for (const differentScope of [
    forgeExecutionScope({ ...project, environment_id: 'staging' }, 'run-one', approval, target, 1),
    forgeExecutionScope(project, 'run-two', approval, target, 1),
    forgeExecutionScope(project, 'run-one', { ...approval, scenario_set_revision: 'reviewed-two' }, target, 1),
    forgeExecutionScope(project, 'run-one', { ...approval, selected_scenario_ids: ['case-two'] }, target, 1),
  ]) assert(!hasForgeExecutionApproval(permit, differentScope, target, 1, now));
});

test('an active or interrupted attempt is not eligible for another Forge execution authorization', () => {
  assert(forgeExecutionCanRequest('not_started'));
  assert(forgeExecutionCanRequest('partial', 'partial'));
  assert(forgeExecutionCanRequest('not_started', 'reconciled_retry'));
  assert(!forgeExecutionCanRequest('executing', 'claimed'));
  assert(!forgeExecutionCanRequest('blocked', 'interrupted'));
  assert(!forgeExecutionCanRequest('completed', 'completed'));
});
