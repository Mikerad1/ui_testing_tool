import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/memory/store.js';
import { reconcile } from '../src/knowledge/reconcile.js';
import { ContextPackSchema } from '../src/qa/contracts/index.js';
import { LocalUmbKnowledgeRetrievalAdapter, type LocalUmbKnowledgeReader } from '../src/qa/retrieval.js';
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
