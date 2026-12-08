import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/memory/store.js';
import { reconcile } from '../src/knowledge/reconcile.js';
import {
  ContextPackSchema,
  EvidenceChunkSchema,
  type QaProjectIdentity,
  type Requirement,
  type SourceRef,
} from '../src/qa/contracts/index.js';
import { LocalUmbKnowledgeRetrievalAdapter, type LocalUmbKnowledgeReader } from '../src/qa/retrieval.js';
import {
  InMemoryQaLexicalIndex,
  InMemoryQaSourceProvider,
  QaLexicalRetriever,
  SqliteQaLexicalIndex,
  type QaRetrievalChunk,
  type QaSourceProvider,
} from '../src/qa/retrieval/index.js';
import {qaContractFixtures} from './fixtures/qa-contracts.js';
import { testWriter } from './helpers/learning.js';

const project = { project_id: 'qa-retrieval', environment_id: 'staging' } as const;
const requirement = {
  requirement_id: 'checkout-requirement',
  revision: 'jira:36',
  title: 'Checkout',
  description: 'A member can complete checkout from the checkout screen.',
  acceptance_criteria: ['The checkout submit action is available.'],
  source_refs: [{ source_id: 'jira-36', source_type: 'requirement', revision: 'jira:36', locator: 'QA-36' }],
};

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'qa-local-retrieval-'));
  const knowledge = path.join(root, 'knowledge');
  const database = path.join(root, 'memory.sqlite');
  await mkdir(knowledge);
  const documents = [
    { schema_version: 1, kind: 'application', id: 'checkout-app', name: 'Checkout app', base_url: 'http://127.0.0.1:3000', start_screen: 'checkout' },
    { schema_version: 1, kind: 'role', id: 'member', name: 'Member', permissions: ['checkout'] },
    {
      schema_version: 1,
      kind: 'screen',
      id: 'checkout',
      name: 'Checkout screen',
      route: '/checkout',
      elements: [{ id: 'submit', description: 'Submit checkout', locator: { by: 'test_id', value: 'checkout-submit' } }],
      actions: [{ id: 'submit-order', element: 'submit' }],
    },
    {
      schema_version: 1,
      kind: 'workflow',
      id: 'checkout-flow',
      name: 'Complete checkout',
      start_screen: 'checkout',
      requires: { role: 'member', environment: ['staging'] },
      steps: [{ id: 'submit', action: 'click', target: { screen: 'checkout', element: 'submit' } }],
    },
  ];
  for (const [index, document] of documents.entries()) await writeFile(path.join(knowledge, `${index}.yaml`), JSON.stringify(document));
  const store = new Store(database, project.project_id, project.environment_id);
  await reconcile(knowledge, store, testWriter(store));
  return {
    store,
    database,
    close: async () => {
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('local retrieval returns QA-valid bounded context for screens, actions, roles, and workflows', async () => {
  const f = await fixture();
  try {
    const adapter = new LocalUmbKnowledgeRetrievalAdapter(f.store);
    const result = await adapter.retrieveDetailed({ project, requirements: [requirement], source_refs: requirement.source_refs });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(ContextPackSchema.safeParse(result.value.context).success, true);
    assert.equal(result.value.context.project.project_id, project.project_id);
    assert.equal(result.value.context.project.environment_id, project.environment_id);
    assert(result.value.context.evidence.length > 0);
    assert.deepEqual(result.value.context.requirements, [requirement]);
    const types = new Set(result.value.records.map(record => record.node_type));
    for (const type of ['screen', 'action', 'role', 'workflow']) assert.equal(types.has(type), true, `retrieval should include ${type} context`);
    for (const record of result.value.records) {
      assert.equal(record.project.project_id, project.project_id);
      assert.equal(record.environment_id, project.environment_id);
      assert.match(record.evidence.evidence_id, /^umb-[a-f0-9]{64}$/);
      assert.equal(record.evidence.source_ref.source_type, 'observed_evidence');
      const content = JSON.parse(record.evidence.content) as Record<string, unknown>;
      assert.equal(content.project_id, project.project_id);
      assert.equal(content.environment_id, project.environment_id);
      assert.equal(content.trust_status, record.trust_status);
      assert.match(String(content.guidance_warning), /unverified|override/i);
      assert(Buffer.byteLength(record.evidence.content, 'utf8') <= 16 * 1024);
    }
  } finally {
    await f.close();
  }
});

test('unverified YAML is labeled and can be excluded without changing the graph', async () => {
  const f = await fixture();
  try {
    const before = f.store.stats() as { nodes: number; edges: number; evidence: number };
    const yamlOnly = new LocalUmbKnowledgeRetrievalAdapter(f.store, { include_unverified_yaml: false });
    const excluded = await yamlOnly.retrieveDetailed({ project, requirements: [requirement], source_refs: [] });
    assert.equal(excluded.ok, true);
    if (!excluded.ok) return;
    assert.equal(excluded.value.records.some(record => record.origin === 'yaml'), false);

    const included = await new LocalUmbKnowledgeRetrievalAdapter(f.store).retrieveDetailed({ project, requirements: [requirement], source_refs: [] });
    assert.equal(included.ok, true);
    if (!included.ok) return;
    assert(included.value.records.some(record => record.origin === 'yaml' && ['trusted_seed', 'authored_unverified'].includes(record.trust_status)));
    assert.deepEqual(f.store.stats(), before, 'retrieval must not write persistent memory');
  } finally {
    await f.close();
  }
});

test('adapter rejects foreign project/environment data and malformed requests', async () => {
  const reader: LocalUmbKnowledgeReader = {
    projectId: project.project_id,
    memoryEnvironment: project.environment_id,
    searchPage: () => ({ data: [{ id: 'foreign-node' }] }),
    getTrustedNode: () => ({
      id: 'foreign-node', project_id: 'other-project', environment: 'staging', type: 'screen', stable_key: 'foreign',
      display_name: 'Foreign screen', attributes_json: '{}', origin: 'yaml', verification_status: 'proposed', confidence: 0.5,
    }),
    neighbors: () => [],
    recallWorkflowCandidates: () => [],
  };
  const adapter = new LocalUmbKnowledgeRetrievalAdapter(reader);
  const foreign = await adapter.retrieve({ project: { ...project, environment_id: 'other' }, requirements: [requirement], source_refs: [] });
  assert.equal(foreign.ok, false);
  if (!foreign.ok) assert.equal(foreign.error.code, 'environment_mismatch');
  const invalid = await adapter.retrieve({ project, requirements: [{ ...requirement, acceptance_criteria: [] }], source_refs: [] });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.error.code, 'invalid_request');
  const foreignRecord = await adapter.retrieveDetailed({ project, requirements: [requirement], source_refs: [] });
  assert.equal(foreignRecord.ok, true);
  if (foreignRecord.ok) assert.equal(foreignRecord.value.records.length, 0);
});

test('real Store retrieval bounds normalized queries and skips tokenless input', async () => {
  const f = await fixture();
  try {
    for (const text of [
      Array.from({ length: 20 }, (_, i) => `inv_${i}-line`).join(' '),
      '界'.repeat(180),
      'ﷺ'.repeat(20),
      '___ ---',
    ]) {
      const input = { ...requirement, description: text, acceptance_criteria: [text] };
      const result = await new LocalUmbKnowledgeRetrievalAdapter(f.store).retrieve({
        project, requirements: [input], source_refs: requirement.source_refs,
      });
      assert(result.ok, JSON.stringify(result));
      assert.deepEqual(result.value.requirements, [input], 'search truncation does not truncate the source');
      assert(result.value.evidence.length > 0, 'the valid checkout query still retrieves memory');
    }
  } finally {
    await f.close();
  }
});

test('reader failures become bounded retrieval failures', async () => {
  const reader: LocalUmbKnowledgeReader = {
    projectId: project.project_id,
    memoryEnvironment: project.environment_id,
    searchPage: () => { throw new Error('database failure'); },
    getTrustedNode: () => null,
    neighbors: () => [],
    recallWorkflowCandidates: () => [],
  };
  const result = await new LocalUmbKnowledgeRetrievalAdapter(reader).retrieve({ project, requirements: [requirement], source_refs: [] });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.code, 'provider_unavailable');
    assert.equal(result.error.message, 'Local UMB memory retrieval is unavailable.');
  }
});

const lexicalRequirement: Requirement = {
  requirement_id: 'req-checkout',
  revision: 'jira:42',
  title: 'Checkout confirmation',
  description: 'The checkout flow shows a confirmation after a successful payment.',
  acceptance_criteria: ['A checkout confirmation is visible.'],
  source_refs: [{source_id: 'jira-REQ-1', source_type: 'requirement', revision: 'jira:42'}],
};

function source(source_id: string, source_type: SourceRef['source_type'] = 'implementation', revision = 'rev-1'): SourceRef {
  return {source_id, source_type, revision, locator: `source:${source_id}`};
}

function chunk(source_ref: SourceRef, content: string, chunkProject = project): QaRetrievalChunk {
  return {project: chunkProject, source_ref, content};
}

function retriever(chunks: readonly QaRetrievalChunk[], options: ConstructorParameters<typeof QaLexicalRetriever>[2] = {}): QaLexicalRetriever {
  return new QaLexicalRetriever(new InMemoryQaSourceProvider(chunks), new InMemoryQaLexicalIndex(), {
    clock: () => new Date('2026-12-03T12:00:00.000Z'),
    ...options,
  });
}

test('contract accepts optional retrieval metadata and bounded warnings', () => {
  const evidence = qaContractFixtures.EvidenceChunkSchema.valid;
  assert.equal(EvidenceChunkSchema.safeParse({...evidence, score: 42, selection_reasons: ['matched_changed_symbol']}).success, true);
  assert.equal(EvidenceChunkSchema.safeParse({...evidence, score: -1}).success, false);

  const context = qaContractFixtures.ContextPackSchema.valid;
  assert.equal(ContextPackSchema.safeParse({
    ...context,
    warnings: [{code: 'source_missing', message: 'Source was not available.', source_ref: context.source_refs[0]}],
  }).success, true);
  assert.equal(ContextPackSchema.safeParse({...context, warnings: [{code: 'unknown', message: 'bad'}]}).success, false);
});

test('ranking prefers relevant implementation and test evidence over unrelated documentation', async () => {
  const code = source('implementation-checkout');
  const testSource = source('test-checkout');
  const comment = source('comment-unrelated', 'documentation');
  const result = await retriever([
    chunk(code, 'export function CheckoutConfirmation() { return "checkout confirmation"; }'),
    chunk(testSource, 'test("checkout confirmation", () => expect(CheckoutConfirmation).toBeVisible())'),
    chunk(comment, '// checkout confirmation appears in an unrelated planning comment'),
  ]).retrieve({
    project,
    requirements: [lexicalRequirement],
    source_refs: [code, testSource, comment],
    changed_symbols: ['CheckoutConfirmation'],
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  const sourceIds = result.value.evidence.map(item => item.provenance.source_refs[0]?.source_id);
  assert.deepEqual(sourceIds.slice(0, 2).sort(), ['implementation-checkout', 'test-checkout'].sort());
  assert.equal(sourceIds.at(-1), 'comment-unrelated');
  assert(result.value.evidence[0]?.selection_reasons?.includes('matched_changed_symbol'));
});

test('exact duplicates merge all source references into one derived evidence chunk', async () => {
  const first = source('implementation-one');
  const second = source('implementation-two');
  const result = await retriever([
    chunk(first, 'The checkout confirmation is visible.'),
    chunk(second, 'The checkout confirmation is visible.'),
  ]).retrieve({project, requirements: [lexicalRequirement], source_refs: [first, second]});

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.evidence.length, 1);
  assert.deepEqual(result.value.evidence[0]?.provenance.source_refs.map(item => item.source_id), ['implementation-one', 'implementation-two']);
  assert(result.value.evidence[0]?.selection_reasons?.includes('merged_duplicate_provenance'));
});

test('conservative near-duplicate handling merges formatting changes but keeps distinct code literals', async () => {
  const formatted = source('implementation-formatted');
  const spaced = source('implementation-spaced');
  const distinct = source('implementation-distinct');
  const result = await retriever([
    chunk(formatted, 'expect(confirm).toBeVisible();'),
    chunk(spaced, 'expect (confirm).toBeVisible();'),
    chunk(distinct, 'expect(cancel).toBeVisible();'),
  ]).retrieve({
    project,
    requirements: [{...lexicalRequirement, title: 'confirm and cancel visible', description: 'The confirm and cancel controls are visible.', acceptance_criteria: ['confirm and cancel are visible']}],
    source_refs: [formatted, spaced, distinct],
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.evidence.length, 2);
  const merged = result.value.evidence.find(item => item.provenance.source_refs.some(ref => ref.source_id === 'implementation-spaced'));
  assert.deepEqual(merged?.provenance.source_refs.map(item => item.source_id), ['implementation-formatted', 'implementation-spaced']);
  assert.equal(result.value.evidence.some(item => item.provenance.source_refs.some(ref => ref.source_id === 'implementation-distinct')), true);
});

test('SQLite index returns stable bounded results', async () => {
  const database = new Database(':memory:');
  try {
    const chunks = Array.from({length: 60}, (_, index) => {
      const reference = source(`implementation-${String(index).padStart(2, '0')}`);
      return chunk(reference, `checkout confirmation implementation item ${index}`);
    });
    const index = new SqliteQaLexicalIndex(database);
    const provider = new InMemoryQaSourceProvider(chunks);
    const qaRetriever = new QaLexicalRetriever(provider, index, {clock: () => new Date('2026-12-03T12:00:00.000Z')});
    const input = {project, requirements: [lexicalRequirement], source_refs: chunks.map(item => item.source_ref)};
    const first = await qaRetriever.retrieve(input);
    const second = await qaRetriever.retrieve(input);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    if (!first.ok || !second.ok) return;
    assert.equal(first.value.evidence.length, 50);
    assert.deepEqual(first.value.evidence, second.value.evidence);
  } finally {
    database.close();
  }
});

test('missing sources return partial context with bounded warnings', async () => {
  const available = source('implementation-available');
  const missing = source('implementation-missing');
  const result = await retriever([chunk(available, 'checkout confirmation')]).retrieve({
    project,
    requirements: [lexicalRequirement],
    source_refs: [available, missing],
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.warnings?.length, 1);
  assert.equal(result.value.warnings?.[0]?.code, 'source_missing');
  assert.equal(result.value.warnings?.[0]?.source_ref?.source_id, 'implementation-missing');
});

test('project mismatch and stale revisions fail closed', async () => {
  const foreign = source('implementation-foreign');
  const foreignResult = await retriever([chunk(foreign, 'checkout confirmation', {project_id: 'other', environment_id: 'staging'})]).retrieve({
    project,
    requirements: [lexicalRequirement],
    source_refs: [foreign],
  });
  assert.equal(foreignResult.ok, false);
  if (foreignResult.ok) return;
  assert.equal(foreignResult.error.code, 'environment_mismatch');

  const requested = source('implementation-stale', 'implementation', 'rev-1');
  const stale = source('implementation-stale', 'implementation', 'rev-2');
  const staleResult = await retriever([chunk(stale, 'checkout confirmation')]).retrieve({
    project,
    requirements: [lexicalRequirement],
    source_refs: [requested],
  });
  assert.equal(staleResult.ok, false);
  if (staleResult.ok) return;
  assert.equal(staleResult.error.code, 'stale_revision');
});

test('provider failures are returned without leaking adapter details', async () => {
  const provider: QaSourceProvider = {
    async load() {
      return {ok: false, error: {code: 'provider_unavailable', message: 'Source adapter unavailable.', retryable: true, provider: 'retrieval'}};
    },
  };
  const qaRetriever = new QaLexicalRetriever(provider, new InMemoryQaLexicalIndex());
  const result = await qaRetriever.retrieve({project, requirements: [lexicalRequirement], source_refs: []});
  assert.deepEqual(result, {ok: false, error: {code: 'provider_unavailable', message: 'Source adapter unavailable.', retryable: true, provider: 'retrieval'}});
});
