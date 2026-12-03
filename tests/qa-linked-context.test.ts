import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createLinkedContextRetriever,
  LinkedContextRetrievalPlanSchema,
  type LinkedContextDocument,
  type LinkedContextRetrievalPlan,
  type LinkedContextProviderInput,
  type LinkedContextProviders,
} from '../src/qa/linked-context.js';

const project = { project_id: 'storefront', environment_id: 'staging' };
const jiraOrigin = 'https://jira.example.test';
const confluenceOrigin = 'https://docs.example.test';

function sourceRef(source_id: string, source_type: 'requirement' | 'documentation', revision: string) {
  return { source_id, source_type, revision, locator: source_id };
}

function jiraLink(source_id: string, locator: string, revision: string, extra: Record<string, unknown> = {}) {
  return {
    source_id,
    provider: 'jira' as const,
    locator,
    origin: jiraOrigin,
    link_type: source_id === 'QA-1' ? 'mandatory_issue' as const : 'linked_issue' as const,
    source_ref: sourceRef(source_id, 'requirement', revision),
    trust_classification: 'configured' as const,
    project_key: 'QA',
    ...extra,
  };
}

function confluenceLink(source_id: string, locator: string, revision: string, extra: Record<string, unknown> = {}) {
  return {
    source_id,
    provider: 'confluence' as const,
    locator,
    origin: confluenceOrigin,
    link_type: 'confluence_page' as const,
    source_ref: sourceRef(source_id, 'documentation', revision),
    trust_classification: 'trusted' as const,
    space_key: 'QA-DOCS',
    ...extra,
  };
}

function plan(links: unknown[], limits: Partial<LinkedContextRetrievalPlan['limits']> = {}): LinkedContextRetrievalPlan {
  return {
    project,
    mandatory_issue: jiraLink('QA-1', 'QA-1', 'jira:1'),
    links: links as LinkedContextRetrievalPlan['links'],
    allowed_origins: [jiraOrigin, confluenceOrigin],
    approved_jira_projects: ['QA'],
    approved_confluence_spaces: ['QA-DOCS'],
    limits: { max_depth: 5, max_items: 20, max_bytes: 10_000, ...limits },
  };
}

function providers(
  jira: Record<string, LinkedContextDocument | { ok: false; code: 'permission_denied' | 'not_found' | 'provider_unavailable' }>,
  confluence: Record<string, LinkedContextDocument | { ok: false; code: 'permission_denied' | 'not_found' | 'provider_unavailable' }>,
) {
  const calls: { provider: string; input: LinkedContextProviderInput }[] = [];
  const read = (provider: string, values: typeof jira, input: LinkedContextProviderInput) => {
    calls.push({ provider, input });
    const value = values[input.locator];
    if (!value) return { ok: false as const, code: 'not_found' as const };
    return 'ok' in value ? value : { ok: true as const, value };
  };
  const result: LinkedContextProviders = {
    jira: {
      readIssue: async input => read('jira', jira, input),
    },
    confluence: {
      readPage: async input => read('confluence', confluence, input),
    },
  };
  return { result, calls };
}

test('retrieves the mandatory issue and only approved linked Jira and Confluence sources', async () => {
  const { result: providerSet, calls } = providers(
    {
      'QA-1': { content: 'Ticket requirements', revision: 'jira:1' },
      'QA-2': { content: 'Parent context', revision: 'jira:2' },
      'QA-3': { content: 'Epic context', revision: 'jira:3' },
    },
    { 'page-42': { content: 'Configured documentation', revision: 'docs:42' } },
  );
  const retriever = createLinkedContextRetriever(providerSet);
  const output = await retriever.retrieve(plan([
    jiraLink('QA-2', 'QA-2', 'jira:2', { link_type: 'parent', parent_source_id: 'QA-1' }),
    jiraLink('QA-3', 'QA-3', 'jira:3', { link_type: 'epic', parent_source_id: 'QA-2' }),
    confluenceLink('page-42', 'page-42', 'docs:42', { parent_source_id: 'QA-3', source_url: `${confluenceOrigin}/spaces/QA-DOCS/pages/42` }),
    jiraLink('QA-2-copy', 'QA-2', 'jira:2', { parent_source_id: 'QA-1' }),
  ]));

  assert.deepEqual(calls.map(call => `${call.provider}:${call.input.locator}`), ['jira:QA-1', 'jira:QA-2', 'jira:QA-3', 'confluence:page-42']);
  assert.equal(output.failures.length, 0);
  assert.equal(output.stats.included_items, 4);
  assert.equal(output.excerpts[1]?.link_type, 'parent');
  assert.equal(output.excerpts[2]?.source_ref.revision, 'jira:3');
  assert.equal(output.excerpts[3]?.trust_classification, 'trusted');
  assert.equal(output.excerpts[3]?.depth, 3);
});

test('keeps mandatory issue retrieval independent when linked sources are missing or denied', async () => {
  const { result: providerSet, calls } = providers(
    {
      'QA-1': { content: 'Mandatory issue', revision: 'jira:1' },
      'QA-403': { ok: false, code: 'permission_denied' },
    },
    {},
  );
  const output = await createLinkedContextRetriever(providerSet).retrieve(plan([
    jiraLink('QA-403', 'QA-403', 'jira:403', { parent_source_id: 'QA-1' }),
    confluenceLink('page-missing', 'page-missing', 'docs:missing', { parent_source_id: 'QA-1' }),
  ]));

  assert.deepEqual(calls.map(call => call.input.locator), ['QA-1', 'QA-403', 'page-missing']);
  assert.deepEqual(output.excerpts.map(excerpt => excerpt.source_id), ['QA-1']);
  assert.deepEqual(output.failures.map(failure => failure.code), ['permission_denied', 'missing_source']);
});

test('detects reachable cycles and deduplicates a source with multiple approved parents', async () => {
  const { result: providerSet, calls } = providers(
    {
      'QA-1': { content: 'Root', revision: 'jira:1' },
      'QA-2': { content: 'A', revision: 'jira:2' },
      'QA-3': { content: 'B', revision: 'jira:3' },
      'QA-4': { content: 'C', revision: 'jira:4' },
    },
    {},
  );
  const output = await createLinkedContextRetriever(providerSet).retrieve(plan([
    jiraLink('QA-2', 'QA-2', 'jira:2', { parent_source_id: 'QA-1' }),
    jiraLink('QA-3', 'QA-3', 'jira:3', { parent_source_ids: ['QA-2', 'QA-4'] }),
    jiraLink('QA-4', 'QA-4', 'jira:4', { parent_source_id: 'QA-3' }),
  ]));

  assert.deepEqual(calls.map(call => call.input.locator), ['QA-1', 'QA-2', 'QA-3', 'QA-4']);
  assert.equal(output.failures.some(failure => failure.code === 'cycle_detected'), true);
  assert.deepEqual(output.excerpts.map(excerpt => excerpt.source_id), ['QA-1', 'QA-2', 'QA-3', 'QA-4']);
});

test('enforces depth, item, and byte limits before adding more context', async () => {
  const fixture = {
    'QA-1': { content: 'root', revision: 'jira:1' },
    'QA-2': { content: 'child', revision: 'jira:2' },
    'QA-3': { content: 'grandchild', revision: 'jira:3' },
  };
  const links = [
    jiraLink('QA-2', 'QA-2', 'jira:2', { parent_source_id: 'QA-1' }),
    jiraLink('QA-3', 'QA-3', 'jira:3', { parent_source_id: 'QA-2' }),
  ];

  const depth = await createLinkedContextRetriever(providers(fixture, {}).result).retrieve(plan(links, { max_depth: 0 }));
  assert.deepEqual(depth.excerpts.map(excerpt => excerpt.source_id), ['QA-1']);
  assert.equal(depth.failures.some(failure => failure.code === 'depth_limit_exceeded'), true);

  const items = await createLinkedContextRetriever(providers(fixture, {}).result).retrieve(plan(links, { max_items: 1 }));
  assert.deepEqual(items.excerpts.map(excerpt => excerpt.source_id), ['QA-1']);
  assert.equal(items.failures.some(failure => failure.code === 'item_limit_exceeded'), true);

  const bytes = await createLinkedContextRetriever(providers(fixture, {}).result).retrieve(plan(links, { max_bytes: 6 }));
  assert.equal(bytes.stats.included_bytes, 4);
  assert.equal(bytes.failures.some(failure => failure.code === 'byte_limit_exceeded'), true);
  assert.equal(bytes.stats.included_bytes <= 6, true);
});

test('fails closed for unapproved origins, mappings, untrusted links, and stale provider revisions', async () => {
  const { result: providerSet, calls } = providers(
    {
      'QA-1': { content: 'Mandatory issue', revision: 'jira:1' },
      'QA-2': { content: 'Must not be read', revision: 'jira:2' },
    },
    { page: { content: 'Must not be read', revision: 'docs:1' } },
  );
  const output = await createLinkedContextRetriever(providerSet).retrieve(plan([
    jiraLink('QA-2', 'QA-2', 'jira:2', { origin: 'https://evil.example.test', parent_source_id: 'QA-1' }),
    jiraLink('QA-other', 'QA-2', 'jira:2', { project_key: 'OTHER', parent_source_id: 'QA-1' }),
    confluenceLink('page-private', 'page', 'docs:1', { space_key: 'PRIVATE', parent_source_id: 'QA-1' }),
    confluenceLink('page-untrusted', 'page', 'docs:1', { trust_classification: 'untrusted', parent_source_id: 'QA-1' }),
    jiraLink('QA-stale', 'QA-2', 'jira:expected', { parent_source_id: 'QA-1' }),
  ]));

  assert.deepEqual(calls.map(call => call.input.locator), ['QA-1', 'QA-2']);
  assert.deepEqual(output.excerpts.map(excerpt => excerpt.source_id), ['QA-1']);
  assert.deepEqual(output.failures.map(failure => failure.code), ['unapproved_origin', 'unapproved_project', 'unapproved_space', 'untrusted_source', 'stale_source']);
});

test('reports a missing parent without crawling an unrelated planned source', async () => {
  const { result: providerSet, calls } = providers(
    { 'QA-1': { content: 'Mandatory issue', revision: 'jira:1' }, 'QA-orphan': { content: 'Orphan', revision: 'jira:2' } },
    {},
  );
  const output = await createLinkedContextRetriever(providerSet).retrieve(plan([
    jiraLink('QA-orphan', 'QA-orphan', 'jira:2', { parent_source_id: 'QA-missing' }),
  ]));

  assert.deepEqual(calls.map(call => call.input.locator), ['QA-1']);
  assert.equal(output.failures[0]?.code, 'missing_source');
});

test('rejects malformed plans before a provider can be called', () => {
  const valid = plan([]);
  const invalidPlans = [
    { ...valid, mandatory_issue: { ...valid.mandatory_issue, source_ref: { ...valid.mandatory_issue.source_ref, source_id: 'QA-other' } } },
    { ...valid, mandatory_issue: { ...valid.mandatory_issue, provider: 'confluence', link_type: 'confluence_page', space_key: 'QA-DOCS', project_key: undefined } },
    { ...valid, links: [valid.mandatory_issue] },
    { ...valid, limits: { ...valid.limits, max_depth: -1 } },
    { ...valid, links: [{ ...jiraLink('QA-unsafe', '../secret', 'jira:2') }] },
  ];
  for (const invalid of invalidPlans) assert.equal(LinkedContextRetrievalPlanSchema.safeParse(invalid).success, false);
});
