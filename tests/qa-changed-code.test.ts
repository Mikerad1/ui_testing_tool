import {test} from 'node:test';
import assert from 'node:assert/strict';

import {EvidenceChunkSchema, QaChangedCodeAnalysisSchema} from '../src/qa/contracts/index.js';
import {
  ChangedCodeInputError,
  analyzeChangedCode,
  type ChangedCodeFileInput,
} from '../src/qa/changed-code.js';

const now = () => '2026-12-03T18:00:00.000Z';

test('normalizes multi-hunk files and emits advisory category signals linked to evidence', () => {
  const result = analyzeChangedCode([
    {
      path: 'src/routes/users.ts',
      status: 'modified',
      revision_id: 'commit-1',
      source_ref: {source_id: 'github-pr-18', source_type: 'implementation', revision: 'commit-1'},
      hunks: [
        {old_range: {start: 10, count: 3}, new_range: {start: 10, count: 5}, added_content: 'return validateUser(input);', removed_content: 'return input;'},
        {old_range: {start: 30, count: 1}, new_range: {start: 32, count: 2}, patch: '@@ -30,1 +32,2 @@\n-export function listUsers() {}\n+export async function listUsers() {}'},
      ],
    },
    {
      path: 'src/components/LoginForm.tsx',
      status: 'modified',
      revision_id: 'commit-1',
      hunks: [{new_range: {start: 1, count: 2}, added_content: 'authorize(token);'}],
    },
    {
      path: 'tests/auth.spec.ts',
      status: 'modified',
      revision_id: 'commit-1',
      hunks: [{new_range: {start: 1, count: 1}, added_content: 'expect(login()).toBeTruthy();'}],
    },
    {
      path: 'db/migrations/001_add_users.sql',
      status: 'added',
      revision_id: 'commit-1',
      hunks: [{new_range: {start: 1, count: 1}, added_content: 'ALTER TABLE users ADD COLUMN name TEXT;'}],
    },
    {
      path: '.github/workflows/ci.yml',
      status: 'modified',
      revision_id: 'commit-1',
      hunks: [{new_range: {start: 1, count: 1}, added_content: 'runs-on: ubuntu-latest'}],
    },
  ], {now});

  assert.equal(result.files.length, 5);
  assert.equal(result.contract_version, 1);
  assert.equal(QaChangedCodeAnalysisSchema.safeParse(result).success, true);
  assert.equal(result.files[0]?.source_ref?.source_id, 'github-pr-18', 'analysis preserves the provider implementation source ref');
  assert.equal(result.files[0]?.hunks.length, 2);
  assert.equal(result.evidence_chunks.length, 6);
  for (const evidence of result.evidence_chunks) assert.equal(EvidenceChunkSchema.safeParse(evidence).success, true);
  assert.equal(result.evidence_chunks[0]?.source_ref.locator, undefined, 'diff metadata stays in structured fields');
  assert.ok(result.signals.some(signal => signal.category === 'api' && signal.evidence_status === 'available'));
  assert.ok(result.signals.some(signal => signal.category === 'ui'));
  assert.ok(result.signals.some(signal => signal.category === 'auth'));
  assert.ok(result.signals.some(signal => signal.category === 'tests'));
  assert.ok(result.signals.some(signal => signal.category === 'persistence'));
  assert.ok(result.signals.some(signal => signal.category === 'config'));
  for (const signal of result.signals) {
    assert.match(signal.hunk_id, /^hunk-/);
    assert.equal(signal.evidence_status, 'available');
    assert.ok(signal.evidence_id);
    assert.equal('expected_behavior' in signal, false);
  }
});

test('preserves renames, deletions, binaries, security files, and missing evidence', () => {
  const result = analyzeChangedCode([
    {
      path: 'src/new-auth.ts',
      old_path: 'src/old-auth.ts',
      status: 'renamed',
      revision_id: 'commit-2',
      hunks: [{old_range: {start: 1, count: 1}, new_range: {start: 1, count: 1}, removed_content: 'oldToken()', added_content: 'newToken()'}],
    },
    {
      path: 'src/security/policy.ts',
      status: 'deleted',
      revision_id: 'commit-2',
      hunks: [{old_range: {start: 1, count: 2}, removed_content: 'denyAnonymous();'}],
    },
    {
      path: 'assets/logo.png',
      status: 'modified',
      revision_id: 'commit-2',
      is_binary: true,
      hunks: [],
    },
  ], {now});

  assert.equal(result.files[0]?.old_path, 'src/old-auth.ts');
  assert.equal(result.files[0]?.status, 'renamed');
  assert.equal(result.files[1]?.status, 'deleted');
  assert.equal(result.files[2]?.is_binary, true);
  const binaryHunk = result.files[2]?.hunks[0];
  assert.equal(binaryHunk?.missing_evidence_reason, 'binary_file');
  assert.equal(binaryHunk?.missing_evidence_code, 'binary_file');
  assert.ok(result.signals.some(signal => signal.category === 'security' && signal.evidence_status === 'available'));
  assert.ok(result.signals.some(signal => signal.hunk_id === binaryHunk?.hunk_id && signal.evidence_status === 'missing'));
  assert.ok(result.signals.every(signal => signal.hunk_id.length > 0 || signal.missing_evidence_reason));
  assert.equal(QaChangedCodeAnalysisSchema.safeParse(result).success, true);
});

test('preserves provider missing-evidence and content-truncation reasons through QA-10', () => {
  const result = analyzeChangedCode([
    {
      path: 'src/removed.ts', status: 'deleted', revision_id: 'commit-2b',
      hunks: [{missing_evidence_code: 'missing_at_revision', missing_evidence_reason: 'The provider could not read the base revision.'}],
    },
    {
      path: 'src/partial.ts', status: 'modified', revision_id: 'commit-2b',
      hunks: [{added_content: 'partial();', content_truncated: true, truncation_reasons: ['provider_content_limit']}],
    },
  ], {now});

  const missing = result.files[0]?.hunks[0];
  const partial = result.files[1]?.hunks[0];
  assert.equal(missing?.missing_evidence_code, 'missing_at_revision');
  assert.equal(missing?.missing_evidence_reason, 'The provider could not read the base revision.');
  assert.equal(partial?.content_truncated, true);
  assert.ok(partial?.evidence_id, 'available partial content still becomes evidence');
  assert.ok(result.truncation.reasons.includes('provider_content_limit'));
  assert.equal(QaChangedCodeAnalysisSchema.safeParse(result).success, true);
});

test('supports injected language parser hooks without executing repository code', () => {
  let inspected = '';
  const result = analyzeChangedCode([
    {
      path: 'src/orders.ts',
      status: 'modified',
      revision_id: 'commit-3',
      hunks: [{added_content: 'repository.save(order);'}],
    },
  ], {
    now,
    parser_hooks: [{
      name: 'typescript-parser-double',
      supports: path => path.endsWith('.ts'),
      analyze: input => {
        inspected = input.content;
        return [{category: 'persistence', summary: 'Parser observed a repository write.', confidence: 0.95}];
      },
    }],
  });

  assert.match(inspected, /repository\.save/);
  const parserSignal = result.signals.find(signal => signal.source === 'language_parser');
  assert.deepEqual(parserSignal?.category, 'persistence');
  assert.equal(parserSignal?.confidence, 0.95);
});

test('bounds parser summaries to the shared contract limit', () => {
  const result = analyzeChangedCode([
    {path: 'src/orders.ts', status: 'modified', revision_id: 'commit-3b', hunks: [{added_content: 'repository.save(order);'}]},
  ], {
    now,
    parser_hooks: [{
      name: 'bounded-summary-parser',
      supports: () => true,
      analyze: () => [{category: 'persistence', summary: 'x'.repeat(1000), confidence: 0.9}],
    }],
  });
  const signal = result.signals.find(item => item.source === 'language_parser');
  assert.equal(signal?.summary.length, 500);
  assert.equal(QaChangedCodeAnalysisSchema.safeParse(result).success, true);
});

test('requires an explicit reason for exclusions and keeps excluded files visible', () => {
  const input: ChangedCodeFileInput = {
    path: 'package-lock.json',
    status: 'modified',
    revision_id: 'commit-4',
    hunks: [{added_content: '"lockfileVersion": 3'}],
  };
  const included = analyzeChangedCode([input], {now});
  assert.equal(included.exclusions.length, 0);
  assert.equal(included.evidence_chunks.length, 1);

  const excluded = analyzeChangedCode([input], {now, exclude: () => 'generated lockfile retained only for audit'});
  assert.deepEqual(excluded.exclusions[0]?.reason, 'generated lockfile retained only for audit');
  assert.equal(excluded.files[0]?.excluded_reason, 'generated lockfile retained only for audit');
  assert.equal(excluded.evidence_chunks.length, 0);
  assert.ok(excluded.signals.some(signal => signal.category === 'config' && signal.evidence_status === 'missing' && signal.missing_evidence_code === 'explicitly_excluded'));
});

test('bounds large diffs and reports omitted work and content truncation', () => {
  const result = analyzeChangedCode([
    {path: 'src/one.ts', status: 'modified', revision_id: 'commit-5', hunks: [{added_content: '1234567890'}, {added_content: 'second'}]},
    {path: 'src/two.ts', status: 'modified', revision_id: 'commit-5', hunks: [{added_content: 'third'}]},
  ], {now, limits: {max_files: 1, max_hunks: 2, max_chunk_chars: 5, max_total_chars: 5, max_signals: 1}});

  assert.equal(result.files.length, 1);
  assert.equal(result.truncation.truncated, true);
  assert.equal(result.truncation.omitted_files, 1);
  assert.equal(result.truncation.omitted_hunks, 1);
  assert.ok(result.truncation.reasons.includes('max_files'));
  assert.ok(result.truncation.reasons.includes('max_hunks'));
  assert.ok(result.truncation.reasons.includes('max_chunk_chars'));
  assert.ok(result.truncation.reasons.includes('max_total_chars'));
  assert.ok(result.truncation.reasons.includes('max_signals'));
  assert.ok((result.files[0]?.hunks[0]?.added_content.length ?? 0) <= 5);
});

test('rejects malformed paths, revisions, ranges, statuses, limits, and timestamps', () => {
  const valid: ChangedCodeFileInput = {path: 'src/a.ts', status: 'modified', revision_id: 'commit-6', hunks: []};
  assert.throws(() => analyzeChangedCode([{...valid, path: ''}], {now}), ChangedCodeInputError);
  assert.throws(() => analyzeChangedCode([{...valid, revision_id: ''}], {now}), ChangedCodeInputError);
  assert.throws(() => analyzeChangedCode([{...valid, source_ref: {source_id: 'source-1', source_type: 'implementation', revision: 'different-rev'}}], {now}), ChangedCodeInputError);
  assert.throws(() => analyzeChangedCode([{...valid, hunks: [{new_range: {start: -1, count: 1}}]}], {now}), ChangedCodeInputError);
  assert.throws(() => analyzeChangedCode([{...valid, status: 'unknown' as ChangedCodeFileInput['status']}], {now}), ChangedCodeInputError);
  assert.throws(() => analyzeChangedCode([valid], {now, limits: {max_hunks: 0}}), ChangedCodeInputError);
  assert.throws(() => analyzeChangedCode([valid], {now: () => 'not-a-date'}), ChangedCodeInputError);
});

test('parser failures become bounded warnings and do not hide the changed hunk', () => {
  const result = analyzeChangedCode([
    {path: 'src/a.ts', status: 'modified', revision_id: 'commit-7', hunks: [{added_content: 'const value = 1;'}]},
  ], {
    now,
    parser_hooks: [{
      name: 'broken-parser',
      supports: () => { throw new Error('not used'); },
      analyze: () => [],
    }],
  });

  assert.equal(result.evidence_chunks.length, 1);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0] ?? '', /broken-parser/);
});

test('caps parser warning output and records the warning truncation reason', () => {
  const parser_hooks = Array.from({length: 5_001}, (_, index) => ({
    name: `broken-parser-${index}`,
    supports: () => { throw new Error('provider detail must not escape'); },
    analyze: () => [],
  }));
  const result = analyzeChangedCode([
    {path: 'src/a.ts', status: 'modified', revision_id: 'commit-8', hunks: [{added_content: 'const value = 1;'}]},
  ], {now, parser_hooks});

  assert.equal(result.warnings.length, 5_000);
  assert.ok(result.truncation.reasons.includes('max_warnings'));
  assert.equal(QaChangedCodeAnalysisSchema.safeParse(result).success, true);
});
