import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ContextPackSchema,
  type ContextPack,
  type QaPortResult,
  type QaProjectIdentity,
  type RetrievalPort,
  type SourceRef,
} from '../src/qa/contracts/index.js';
import {
  createLinkedContextRetriever,
  type LinkedContextDocument,
  type LinkedContextProviderInput,
  type LinkedContextProviders,
  type LinkedContextRetrievalPlan,
  type LinkedContextRetrievalResult,
} from '../src/qa/linked-context.js';
import { LinkedContextRetrievalAdapter } from '../src/qa/linked-context-retrieval.js';

const project: QaProjectIdentity = { project_id: 'storefront', environment_id: 'staging' };
const jiraOrigin = 'https://jira.example.test';
const confluenceOrigin = 'https://docs.example.test';
const ticketRef: SourceRef = { source_id: 'QA-1', source_type: 'requirement', revision: 'jira:1', locator: 'QA-1' };
const requirement = {
  requirement_id: 'checkout-requirement',
  revision: 'jira:1',
  title: 'Checkout',
  description: 'A member can complete checkout.',
  acceptance_criteria: ['A confirmation is displayed after checkout.'],
  source_refs: [ticketRef],
};

function jiraLink(source_id: string, revision: string, extra: Record<string, unknown> = {}) {
  return {
    source_id,
    provider: 'jira' as const,
    locator: source_id,
    origin: jiraOrigin,
    link_type: source_id === 'QA-1' ? 'mandatory_issue' as const : 'linked_issue' as const,
    source_ref: { source_id, source_type: 'requirement' as const, revision, locator: source_id },
    trust_classification: 'configured' as const,
    project_key: 'QA',
    ...extra,
  };
}

function confluenceLink(source_id: string, revision: string, extra: Record<string, unknown> = {}) {
  return {
    source_id,
    provider: 'confluence' as const,
    locator: source_id,
    origin: confluenceOrigin,
    link_type: 'confluence_page' as const,
    source_ref: { source_id, source_type: 'documentation' as const, revision, locator: source_id },
    trust_classification: 'trusted' as const,
    space_key: 'QA-DOCS',
    ...extra,
  };
}

function plan(links: LinkedContextRetrievalPlan['links'] = [], limits: Partial<LinkedContextRetrievalPlan['limits']> = {}): LinkedContextRetrievalPlan {
  return {
    project,
    mandatory_issue: jiraLink('QA-1', 'jira:1') as LinkedContextRetrievalPlan['mandatory_issue'],
    links,
    allowed_origins: [jiraOrigin, confluenceOrigin],
    approved_jira_projects: ['QA'],
    approved_confluence_spaces: ['QA-DOCS'],
    limits: { max_depth: 5, max_items: 20, max_bytes: 10_000, ...limits },
  };
}

function baseContext(): ContextPack {
  const timestamp = '2026-12-04T09:00:00.000Z';
  return ContextPackSchema.parse({
    project,
    created_at: timestamp,
    requirements: [requirement],
    evidence: [],
    source_refs: [ticketRef],
    confidence: 0.8,
    provenance: { method: 'derived', recorded_at: timestamp, source_refs: [ticketRef] },
  }) as ContextPack;
}

function baseProvider(result: QaPortResult<ContextPack> = { ok: true, value: baseContext() }): RetrievalPort {
  return { retrieve: async () => result };
}

function providerSet(
  jiraDocuments: Record<string, LinkedContextDocument | { ok: false; code: 'permission_denied' | 'not_found' | 'provider_unavailable' }>,
  confluenceDocuments: Record<string, LinkedContextDocument | { ok: false; code: 'permission_denied' | 'not_found' | 'provider_unavailable' }>,
) {
  const calls: Array<{ provider: 'jira' | 'confluence'; input: LinkedContextProviderInput }> = [];
  const read = (
    provider: 'jira' | 'confluence',
    documents: typeof jiraDocuments,
    input: LinkedContextProviderInput,
  ) => {
    calls.push({ provider, input });
    const item = documents[input.locator];
    if (!item) return { ok: false as const, code: 'not_found' as const };
    return 'ok' in item ? item : { ok: true as const, value: item };
  };
  const providers: LinkedContextProviders = {
    jira: { readIssue: async input => read('jira', jiraDocuments, input) },
    confluence: { readPage: async input => read('confluence', confluenceDocuments, input) },
  };
  return { providers, calls };
}

test('merges QA-09 Jira and Confluence excerpts while preserving refs, revisions, metadata, and identity', async () => {
  const docsRef = { source_id: 'page-42', source_type: 'documentation' as const, revision: 'docs:42', locator: 'page-42' };
  const linkedPlan = plan([
    confluenceLink('page-42', 'docs:42', { parent_source_id: 'QA-1' }) as LinkedContextRetrievalPlan['links'][number],
  ]);
  const { providers, calls } = providerSet(
    { 'QA-1': { content: 'Ticket issue excerpt', revision: 'jira:1' } },
    { 'page-42': { content: 'Configured documentation excerpt', revision: 'docs:42' } },
  );
  const adapter = new LinkedContextRetrievalAdapter(baseProvider(), createLinkedContextRetriever(providers));

  const result = await adapter.retrieve({ project, requirements: [requirement], source_refs: [ticketRef], linked_context_plan: linkedPlan });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const context = result.value;
  assert.equal(ContextPackSchema.safeParse(context).success, true);
  assert.deepEqual(context.project, project);
  assert.deepEqual(context.requirements, [requirement]);
  assert.deepEqual(calls.map(call => `${call.provider}:${call.input.locator}`), ['jira:QA-1', 'confluence:page-42']);
  assert.equal(context.evidence.length, 2);

  const mandatory = context.evidence.find(item => item.mandatory);
  const page = context.evidence.find(item => item.content.includes('Configured documentation excerpt'));
  assert(mandatory);
  assert(page);
  assert.match(mandatory.content, /link_type=mandatory_issue trust_classification=configured/);
  assert.match(page.content, /link_type=confluence_page trust_classification=trusted/);
  assert.equal(page.provenance.source_refs[0]?.source_id, docsRef.source_id);
  assert.equal(page.provenance.source_refs[0]?.revision, docsRef.revision);
  assert.equal(context.source_refs.some(ref => ref.source_id === docsRef.source_id && ref.revision === docsRef.revision), true);
  assert.equal(page.source_ref.source_type, 'observed_evidence');
  assert.equal(page.source_ref.revision, docsRef.revision);
  assert.deepEqual(context.provenance.source_refs.at(-1), docsRef);
  assert.equal(context.warnings, undefined);
});

test('keeps Jira requirements when permission, missing, stale, provider, and traversal-limit failures occur', async () => {
  const links = [
    jiraLink('QA-denied', 'jira:denied', { parent_source_id: 'QA-1' }),
    confluenceLink('missing-page', 'docs:missing', { parent_source_id: 'QA-1' }),
    jiraLink('QA-stale', 'jira:expected', { parent_source_id: 'QA-1' }),
    confluenceLink('offline-page', 'docs:offline', { parent_source_id: 'QA-1' }),
    jiraLink('QA-parent', 'jira:parent', { parent_source_id: 'QA-1' }),
    jiraLink('QA-grandchild', 'jira:grandchild', { parent_source_id: 'QA-parent' }),
  ] as LinkedContextRetrievalPlan['links'];
  const linkedPlan = plan(links, { max_depth: 1 });
  const { providers } = providerSet(
    {
      'QA-1': { content: 'Mandatory issue excerpt', revision: 'jira:1' },
      'QA-denied': { ok: false, code: 'permission_denied' },
      'QA-stale': { content: 'Stale issue excerpt', revision: 'jira:actual' },
      'QA-parent': { content: 'Parent issue excerpt', revision: 'jira:parent' },
      // QA-grandchild is beyond max_depth and must not be fetched.
    },
    {
      'offline-page': { ok: false, code: 'provider_unavailable' },
      // missing-page intentionally returns not_found.
    },
  );
  const adapter = new LinkedContextRetrievalAdapter(baseProvider(), createLinkedContextRetriever(providers));

  const result = await adapter.retrieve({ project, requirements: [requirement], source_refs: [ticketRef], linked_context_plan: linkedPlan });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value.requirements, [requirement]);
  assert(result.value.evidence.some(item => item.content.includes('Mandatory issue excerpt')));
  const warnings = result.value.warnings ?? [];
  for (const code of ['permission_denied', 'missing_source', 'stale_source', 'provider_unavailable', 'depth_limit_exceeded']) {
    assert(warnings.some(item => item.message.includes(`linked_context:${code}`)), `expected bounded warning for ${code}`);
  }
  assert.equal(warnings.every(item => item.message.length <= 500), true);
});

test('invalid plans and cross-project plans are rejected before linked providers are called', async () => {
  let calls = 0;
  const linkedReader = {
    retrieve: async () => {
      calls += 1;
      return { project, mandatory_issue_source_id: 'QA-1', excerpts: [], failures: [], stats: { included_items: 0, included_bytes: 0, truncated: false } } satisfies LinkedContextRetrievalResult;
    },
  };
  const adapter = new LinkedContextRetrievalAdapter(baseProvider(), linkedReader);

  const invalid = await adapter.retrieve({ project, requirements: [requirement], source_refs: [ticketRef], linked_context_plan: { invalid: true } });
  assert.equal(invalid.ok, true);
  if (invalid.ok) assert(invalid.value.warnings?.some(item => item.message.includes('invalid_plan')));
  assert.equal(calls, 0);

  const foreignPlan = plan();
  foreignPlan.project = { project_id: 'other-project', environment_id: 'staging' };
  const foreign = await adapter.retrieve({ project, requirements: [requirement], source_refs: [ticketRef], linked_context_plan: foreignPlan });
  assert.equal(foreign.ok, true);
  if (foreign.ok) assert(foreign.value.warnings?.some(item => item.message.includes('project_mismatch')));
  assert.equal(calls, 0);

  const foreignBase = ContextPackSchema.parse({
    ...baseContext(),
    project: { project_id: 'other-project', environment_id: 'staging' },
  }) as ContextPack;
  const foreignBaseResult = await new LinkedContextRetrievalAdapter(baseProvider({ ok: true, value: foreignBase }), linkedReader)
    .retrieve({ project, requirements: [requirement], source_refs: [ticketRef], linked_context_plan: plan() });
  assert.equal(foreignBaseResult.ok, false);
  if (!foreignBaseResult.ok) assert.equal(foreignBaseResult.error.code, 'environment_mismatch');
  assert.equal(calls, 0);
});

test('bounds evidence, source references, excerpt content, and warnings to QA-01 limits', async () => {
  const pageRef: SourceRef = { source_id: 'page-limit', source_type: 'documentation', revision: 'docs:limit', locator: 'page-limit' };
  const linkedPlan = plan([
    confluenceLink('page-limit', 'docs:limit', { parent_source_id: 'QA-1' }) as LinkedContextRetrievalPlan['links'][number],
  ]);
  const excerpt: LinkedContextRetrievalResult['excerpts'][number] = {
    source_id: 'page-limit',
    link_type: 'confluence_page',
    depth: 1,
    content: 'x'.repeat(25_000),
    bytes: 25_000,
    source_ref: pageRef,
    trust_classification: 'trusted',
  };
  const linkedResult: LinkedContextRetrievalResult = {
    project,
    mandatory_issue_source_id: 'QA-1',
    excerpts: [excerpt],
    failures: [],
    stats: { included_items: 1, included_bytes: excerpt.bytes, truncated: false },
  };
  const adapter = new LinkedContextRetrievalAdapter(baseProvider(), { retrieve: async () => linkedResult });
  const longContent = await adapter.retrieve({ project, requirements: [requirement], source_refs: [ticketRef], linked_context_plan: linkedPlan });
  assert.equal(longContent.ok, true);
  if (longContent.ok) {
    assert.equal(longContent.value.evidence[0]?.content.length, 20_000);
    assert(longContent.value.warnings?.some(item => item.message.includes('content_limit')));
  }

  const timestamp = '2026-12-04T09:00:00.000Z';
  const repeatedRef: SourceRef = { source_id: 'existing-evidence', source_type: 'observed_evidence', revision: 'memory:1', locator: 'umb:existing' };
  const fullEvidence = ContextPackSchema.parse({
    ...baseContext(),
    evidence: Array.from({ length: 500 }, (_, index) => ({
      evidence_id: `existing-${index}`,
      source_ref: repeatedRef,
      content: 'existing evidence',
      confidence: 0.8,
      provenance: { method: 'direct_observation', recorded_at: timestamp, source_refs: [repeatedRef] },
    })),
  }) as ContextPack;
  const fullEvidenceResult = await new LinkedContextRetrievalAdapter(baseProvider({ ok: true, value: fullEvidence }), { retrieve: async () => linkedResult })
    .retrieve({ project, requirements: [requirement], source_refs: [ticketRef], linked_context_plan: linkedPlan });
  assert.equal(fullEvidenceResult.ok, true);
  if (fullEvidenceResult.ok) {
    assert.equal(fullEvidenceResult.value.evidence.length, 500);
    assert(fullEvidenceResult.value.warnings?.some(item => item.message.includes('evidence_limit')));
  }

  const fullRefs = [ticketRef, ...Array.from({ length: 499 }, (_, index) => ({
    source_id: `existing-ref-${index}`,
    source_type: 'observed_evidence' as const,
    revision: `memory:${index}`,
    locator: `umb:${index}`,
  }))];
  const fullRefContext = ContextPackSchema.parse({ ...baseContext(), source_refs: fullRefs }) as ContextPack;
  const fullRefResult = await new LinkedContextRetrievalAdapter(baseProvider({ ok: true, value: fullRefContext }), { retrieve: async () => linkedResult })
    .retrieve({ project, requirements: [requirement], source_refs: [ticketRef], linked_context_plan: linkedPlan });
  assert.equal(fullRefResult.ok, true);
  if (fullRefResult.ok) {
    assert.equal(fullRefResult.value.source_refs.length, 500);
    assert.equal(fullRefResult.value.evidence.length, 0);
    assert(fullRefResult.value.warnings?.some(item => item.message.includes('source_ref_limit')));
  }

  const manyLinks = Array.from({ length: 101 }, (_, index) => confluenceLink(`page-${index}`, `docs:${index}`, { parent_source_id: 'QA-1' })) as LinkedContextRetrievalPlan['links'];
  const manyFailures: LinkedContextRetrievalResult = {
    project,
    mandatory_issue_source_id: 'QA-1',
    excerpts: [],
    failures: manyLinks.map(link => ({ source_id: link.source_id, link_type: link.link_type, code: 'provider_unavailable', message: 'provider unavailable' })),
    stats: { included_items: 0, included_bytes: 0, truncated: false },
  };
  const warningResult = await new LinkedContextRetrievalAdapter(baseProvider(), { retrieve: async () => manyFailures })
    .retrieve({ project, requirements: [requirement], source_refs: [ticketRef], linked_context_plan: plan(manyLinks) });
  assert.equal(warningResult.ok, true);
  if (warningResult.ok) {
    assert.equal(warningResult.value.warnings?.length, 100);
    assert(warningResult.value.warnings?.at(-1)?.message.includes('additional_warnings'));
  }
});

test('propagates a base retrieval failure and returns the untouched base result when no plan is supplied', async () => {
  let linkedCalls = 0;
  const linkedReader = {
    retrieve: async () => {
      linkedCalls += 1;
      return { project, mandatory_issue_source_id: 'QA-1', excerpts: [], failures: [], stats: { included_items: 0, included_bytes: 0, truncated: false } } satisfies LinkedContextRetrievalResult;
    },
  };
  const failure: QaPortResult<ContextPack> = {
    ok: false,
    error: { code: 'provider_unavailable', message: 'Base retrieval unavailable.', retryable: true, provider: 'retrieval' },
  };
  const failed = await new LinkedContextRetrievalAdapter(baseProvider(failure), linkedReader)
    .retrieve({ project, requirements: [requirement], source_refs: [ticketRef], linked_context_plan: plan() });
  assert.deepEqual(failed, failure);
  assert.equal(linkedCalls, 0);

  const untouched: QaPortResult<ContextPack> = { ok: true, value: baseContext() };
  const noPlan = await new LinkedContextRetrievalAdapter(baseProvider(untouched), linkedReader)
    .retrieve({ project, requirements: [requirement], source_refs: [ticketRef] });
  assert.equal(noPlan, untouched);
  assert.equal(linkedCalls, 0);
});
