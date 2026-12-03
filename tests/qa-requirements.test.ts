import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RequirementSchema } from '../src/qa/contracts/index.js';
import { classifyAmbiguousCandidates, extractRequirements } from '../src/qa/requirements.js';
import { qaRequirementFixtures } from './fixtures/qa-requirements.js';

test('extracts markdown lists and checklists as exact, source-addressable v1 requirements', () => {
  const fixture = qaRequirementFixtures.markdown.sources[0]!;
  const result = extractRequirements(qaRequirementFixtures.markdown);
  assert.equal(result.requirements.length, 2);
  assert.deepEqual(result.requirements.map(item => item.acceptance_criteria[0]), [
    '**A user can sign in.**',
    'A user can reset a password.',
  ]);
  for (const criterion of result.criteria.filter(item => item.classification === 'explicit')) {
    assert.equal(fixture.text.slice(criterion.source_span.start, criterion.source_span.end), criterion.text);
    assert.equal(criterion.requirement_id, criterion.criterion_id);
  }
  for (const requirement of result.requirements) {
    assert.equal(RequirementSchema.safeParse(requirement).success, true);
    assert.match(requirement.source_refs[0]!.locator!, /#chars=\d+:\d+$/);
  }
  assert.equal(result.criteria.find(item => item.classification === 'inferred')?.text, 'The implementation should use the existing token service.');
  assert.equal(result.requirements.some(item => item.acceptance_criteria[0]?.includes('token service')), false);
});

test('keeps IDs stable across list markers, heading styles, and inline emphasis', () => {
  const left = extractRequirements({ sources: [{
    source_id: 'jira-QA-35', revision: 'jira:42', kind: 'description',
    text: 'Acceptance Criteria:\n- [ ] **A user can reset a password.**',
  }] });
  const right = extractRequirements({ sources: [{
    source_id: 'jira-QA-35', revision: 'jira:42', kind: 'description',
    text: '## Acceptance criteria\n1) A user can reset a password.',
  }] });
  assert.equal(left.requirements.length, 1);
  assert.equal(right.requirements.length, 1);
  assert.equal(left.requirements[0]!.requirement_id, right.requirements[0]!.requirement_id);
  assert.equal(left.requirements[0]!.acceptance_criteria[0], '**A user can reset a password.**');
  assert.equal(right.requirements[0]!.acceptance_criteria[0], 'A user can reset a password.');
});

test('extracts bold inline acceptance fields and warns about vague explicit criteria', () => {
  const text = '**Acceptance Criteria:** The page should load quickly.';
  const result = extractRequirements({ sources: [{
    source_id: 'jira-QA-35', revision: 'jira:42', kind: 'description', text,
  }] });
  assert.equal(result.requirements.length, 1);
  assert.equal(result.requirements[0]!.acceptance_criteria[0], 'The page should load quickly.');
  const criterion = result.criteria[0]!;
  assert.equal(text.slice(criterion.source_span.start, criterion.source_span.end), criterion.text);
  assert.ok(result.warnings.some(item => item.code === 'ambiguous_criterion' && item.criterion_ids.includes(criterion.criterion_id)));
  assert.equal(result.criteria.some(item => item.classification !== 'explicit'), false);
});

test('preserves explicit criterion lines containing a colon instead of treating them as section headers', () => {
  const result = extractRequirements({ sources: [{
    source_id: 'jira-QA-35', revision: 'jira:42', kind: 'description',
    text: '## Acceptance Criteria\n- The response must contain: an error code.\n## Notes\nInformational text.',
  }] });
  assert.deepEqual(result.requirements.map(item => item.acceptance_criteria[0]), ['The response must contain: an error code.']);
});

test('extracts structured acceptance fields and anchors their source spans to the field ID', () => {
  const fixture = qaRequirementFixtures.structuredField.sources[0]!;
  const result = extractRequirements(qaRequirementFixtures.structuredField);
  assert.equal(result.requirements.length, 2);
  assert.ok(result.requirements.every(item => item.source_refs[0]!.locator!.startsWith('field:customfield_12345#chars=')));
  for (const criterion of result.criteria.filter(item => item.classification === 'explicit')) {
    assert.equal(fixture.text.slice(criterion.source_span.start, criterion.source_span.end), criterion.text);
  }
});

test('extracts Gherkin scenarios and warns on incomplete steps without inventing behavior', () => {
  const fixture = qaRequirementFixtures.gherkin.sources[0]!;
  const result = extractRequirements(qaRequirementFixtures.gherkin);
  assert.equal(result.requirements.length, 2);
  assert.match(result.requirements[0]!.acceptance_criteria[0]!, /Scenario: valid credentials/);
  assert.equal(fixture.text.slice(result.criteria[0]!.source_span.start, result.criteria[0]!.source_span.end), result.criteria[0]!.text);
  const incomplete = result.warnings.find(item => item.code === 'incomplete_gherkin');
  assert.ok(incomplete);
  assert.match(incomplete.action, /observable expected result/);
  assert.equal(result.requirements[1]!.acceptance_criteria[0], 'Scenario: invalid credentials\n    Given an unknown account\n    When the user signs in');
});

test('reports missing and empty criteria without fabricating requirements', () => {
  const missing = extractRequirements({ sources: [{
    source_id: 'jira-QA-35', revision: 'jira:42', kind: 'description',
    text: 'The account should work quickly.\nThe page should be as expected.',
  }] });
  assert.equal(missing.requirements.length, 0);
  assert.ok(missing.warnings.some(item => item.code === 'missing_acceptance_criteria'));
  assert.ok(missing.criteria.every(item => item.classification === 'unknown'));
  assert.ok(missing.warnings.some(item => item.code === 'unlabeled_requirement_candidate' && item.action.includes('Move it into acceptance criteria')));

  const empty = extractRequirements({ sources: [{
    source_id: 'jira-QA-35', revision: 'jira:42', kind: 'acceptance_criteria', field_id: 'customfield_12345', text: '  \n',
  }] });
  assert.equal(empty.requirements.length, 0);
  assert.ok(empty.warnings.some(item => item.code === 'empty_acceptance_criteria_field'));
  assert.ok(empty.warnings.some(item => item.code === 'missing_acceptance_criteria'));
});

test('preserves duplicate criteria as separate requirements with distinct IDs', () => {
  const result = extractRequirements({ sources: [{
    source_id: 'jira-QA-35', revision: 'jira:42', kind: 'acceptance_criteria',
    text: '- A user can sign in.\n- A user can sign in.',
  }] });
  assert.equal(result.requirements.length, 2);
  assert.notEqual(result.requirements[0]!.requirement_id, result.requirements[1]!.requirement_id);
  assert.deepEqual(result.requirements.map(item => item.acceptance_criteria[0]), ['A user can sign in.', 'A user can sign in.']);
});

test('reports directly opposed criteria and incompatible comparable bounds while retaining both sides', () => {
  const result = extractRequirements({ sources: [{
    source_id: 'jira-QA-35', revision: 'jira:42', kind: 'acceptance_criteria', scope_id: 'account',
    text: [
      '- The user must be able to sign in.',
      '- The user must not be able to sign in.',
      '- Password must be at least 8 characters.',
      '- Password must be at most 6 characters.',
      '- Guests must be able to sign in.',
    ].join('\n'),
  }] });
  assert.equal(result.requirements.length, 5);
  assert.equal(result.conflicts.length, 2);
  assert.deepEqual(new Set(result.conflicts.map(item => item.kind)), new Set(['opposite_polarity', 'incompatible_bounds']));
  for (const conflict of result.conflicts) {
    assert.equal(conflict.criterion_ids.length, 2);
    assert.ok(conflict.criterion_ids.every(id => result.requirements.some(item => item.requirement_id === id)));
  }
  assert.equal(result.conflicts.some(item => item.criterion_ids.some(id => result.criteria.find(criteria => criteria.criterion_id === id)?.text.includes('Guests'))), false);
});

test('warns about opposite bounds with incompatible units and leaves near misses ungrouped', () => {
  const result = extractRequirements({ sources: [{
    source_id: 'jira-QA-35', revision: 'jira:42', kind: 'acceptance_criteria',
    text: '- Password must be at least 8 characters.\n- Password must be at most 6 seconds.',
  }] });
  assert.equal(result.conflicts.length, 0);
  assert.ok(result.warnings.some(item => item.code === 'possible_conflict' && item.criterion_ids.length === 2));
});

test('does not compare criteria across explicitly different scopes', () => {
  const result = extractRequirements({ sources: [
    { source_id: 'jira-QA-35', revision: 'jira:42', kind: 'acceptance_criteria', field_id: 'role-member', scope_id: 'member', text: 'The user must be able to sign in.' },
    { source_id: 'jira-QA-35', revision: 'jira:42', kind: 'acceptance_criteria', field_id: 'role-guest', scope_id: 'guest', text: 'The user must not be able to sign in.' },
  ] });
  assert.equal(result.requirements.length, 2);
  assert.equal(result.conflicts.length, 0);
});

test('retains over-limit criterion text in metadata and uses UTF-16 spans', () => {
  const criterion = `A value is accepted when ${'x'.repeat(1000)}.`;
  const text = `😀\n## Acceptance Criteria\n- ${criterion}`;
  const result = extractRequirements({ sources: [{
    source_id: 'jira-QA-35', revision: 'jira:42', kind: 'description', text,
  }] });
  const extracted = result.criteria[0]!;
  assert.equal(extracted.text, criterion);
  assert.equal(text.slice(extracted.source_span.start, extracted.source_span.end), criterion);
  assert.equal(result.requirements.length, 0);
  assert.ok(result.warnings.some(item => item.code === 'qa_contract_limit' && item.criterion_ids.includes(extracted.criterion_id)));
});

test('does not call an optional extractor during deterministic extraction; explicit classification cannot create requirements', async () => {
  const input = { sources: [{
    source_id: 'jira-QA-35', revision: 'jira:42', kind: 'description' as const,
    text: 'Expected behavior: The app should behave as expected.',
  }] };
  let calls = 0;
  const result = extractRequirements(input);
  assert.equal(calls, 0);
  const classified = await classifyAmbiguousCandidates(result, {
    async classify({ candidates }) {
      calls += 1;
      return candidates.map(candidate => ({ criterion_id: candidate.criterion_id, classification: 'inferred' as const }));
    },
  });
  assert.equal(calls, 1);
  assert.equal(classified.requirements.length, 0);
  assert.equal(classified.criteria[0]!.classification, 'inferred');
  assert.equal(result.criteria[0]!.classification, 'unknown', 'classification returns a new result and leaves its input untouched');
});

test('rejects malformed extraction input before parsing', () => {
  assert.throws(() => extractRequirements({ sources: [{
    source_id: '../ticket', revision: '', kind: 'description', text: 'Acceptance Criteria:\n- Something happens.',
  }] }));
  assert.throws(() => extractRequirements({ unknown: true, sources: [] } as never));
});
