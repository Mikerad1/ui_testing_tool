import { test } from 'node:test';
import assert from 'node:assert/strict';
import { qaConfigSchema } from '../src/config/qa.js';
import { AzureDevOpsAdapterError, AzureDevOpsPullRequestAdapter, formatAzureDevOpsPullRequestId } from '../src/qa/providers/azure-devops.js';
import { pullRequestFixture, qaAzureDevOpsFixtures, revisions } from './fixtures/qa-azure-devops.js';

const project = { project_id: 'qa-demo', environment_id: 'staging' };
const token = 'fixture-pat-must-not-leak';
const defaultRepo = { project_id: 'ADO Project', repository: 'sample-repo' };
const defaultLimits = { max_repository_pages: 4 };

function configured(repositories = [defaultRepo], credentialEnv = 'ADO_READ_TOKEN') {
  const qa = qaConfigSchema.parse({
    enabled: true,
    sources: {
      allowed_providers: ['jira', 'azure_devops'],
      providers: [
        { id: 'jira', endpoint: 'https://jira.example.test' },
        { id: 'azure_devops', endpoint: 'https://dev.azure.com/fabrikam', credential_env: credentialEnv },
      ],
      project_repository_mappings: [{
        project_id: 'DEMO',
        repositories: repositories.map(repo => ({ provider: 'azure_devops', ...repo })),
      }],
    },
  });
  return { project: { id: 'qa-demo', name: 'QA demo', base_url: 'https://app.example.test' }, qa };
}

type ServerOptions = {
  pullRequests?: Record<string, Array<Record<string, unknown>>>;
  workItems?: Record<number, Record<string, unknown>>;
  workItemRefs?: Array<Record<string, unknown>>;
  missingWorkItems?: number[];
  repositoryIds?: Record<string, { project_id: string; project_name: string; repository: string }>;
  changes?: Record<string, Array<Record<string, unknown>>>;
  contents?: Record<string, { content: string; isBinary?: boolean }>;
  threads?: Record<string, unknown[]>;
  maxStatus?: number;
};

function fakeAzureDevOps(options: ServerOptions = {}) {
  const calls: Array<{ url: URL; method: string; headers: Headers }> = [];
  const pullRequests = options.pullRequests ?? { 'sample-repo': [qaAzureDevOpsFixtures.squashMerge] };
  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    calls.push({ url, method, headers });
    if (options.maxStatus) return json({}, options.maxStatus);

    const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const apiIndex = segments.indexOf('_apis');
    const apiRoute = segments.slice(apiIndex + 1);
    if (apiRoute[0] === 'wit' && apiRoute[1] === 'workitems' && apiRoute[2]) {
      const id = Number(apiRoute[2]);
      if (options.missingWorkItems?.includes(id)) return json({ message: 'not found' }, 404);
      const workItem = options.workItems?.[id] ?? defaultWorkItem(id);
      return workItem ? json(workItem) : json({ message: 'not found' }, 404);
    }
    if (apiRoute[0] === 'git' && apiRoute[1] === 'repositories' && apiRoute[2] && apiRoute[3] === 'pullRequests' && apiRoute[4]) {
      const identity = options.repositoryIds?.[apiRoute[2]] ?? (apiRoute[2] === 'repo-guid' ? { project_id: 'project-guid', project_name: 'ADO Project', repository: 'sample-repo' } : undefined);
      if (!identity) return json({ message: 'not found' }, 404);
      const id = Number(apiRoute[4]);
      const pullRequest = (pullRequests[identity.repository] ?? []).find(item => item.pullRequestId === id);
      return pullRequest ? json({
        ...pullRequest,
        repository: { id: apiRoute[2], name: identity.repository, project: { id: identity.project_id, name: identity.project_name } },
        workItemRefs: options.workItemRefs ?? [{ id: Number(new URLSearchParams(url.search).get('workItemId') ?? 42) }],
      }) : json({ message: 'not found' }, 404);
    }
    const repo = apiIndex >= 0 ? segments[apiIndex + 3] ?? '' : '';
    const route = segments.slice(apiIndex + 4);

    if (route[0] === 'pullrequests' && route.length === 1) {
      const all = pullRequests[repo] ?? [];
      const skip = Number(url.searchParams.get('$skip') ?? 0);
      const top = Number(url.searchParams.get('$top') ?? 100);
      const value = all.slice(skip, skip + top);
      return json({ value, count: value.length });
    }
    if (route[0] === 'pullrequests' && route[1] && route[2] === 'iterations' && route.length === 3) {
      return json({ value: [{ id: 3, commonRefCommit: { commitId: revisions.base }, sourceRefCommit: { commitId: revisions.source }, targetRefCommit: { commitId: revisions.base } }] });
    }
    if (route[0] === 'pullrequests' && route[1] && route[2] === 'iterations' && route.at(-1) === 'changes') {
      const all = options.changes?.[repo] ?? qaAzureDevOpsFixtures.squashChangeEntries;
      const skip = Number(url.searchParams.get('$skip') ?? 0);
      const top = Number(url.searchParams.get('$top') ?? 100);
      const changeEntries = all.slice(skip, skip + top);
      const nextSkip = skip + changeEntries.length;
      const more = nextSkip < all.length;
      return json({ changeEntries, nextSkip: more ? nextSkip : 0, nextTop: more ? top : 0 });
    }
    if (route[0] === 'pullrequests' && route[1] && route[2] === 'threads') {
      return json({ value: options.threads?.[repo] ?? qaAzureDevOpsFixtures.comments });
    }
    if (route[0] === 'pullrequests' && /^\d+$/.test(route[1] ?? '') && route.length === 2) {
      const id = Number(route[1]);
      const pr = (pullRequests[repo] ?? []).find(item => item.pullRequestId === id);
      return pr ? json(pr) : json({ message: 'not found' }, 404);
    }
    if (route[0] === 'commits' && route[1]) return json({ commitId: route[1] });
    if (route[0] === 'items') {
      const path = url.searchParams.get('path') ?? '';
      const revision = url.searchParams.get('versionDescriptor.version') ?? '';
      const item = options.contents?.[`${path}@${revision}`] ?? { content: `text:${path}@${revision}` };
      return json({ content: item.content, contentMetadata: { isBinary: item.isBinary ?? false } });
    }
    return json({ message: 'not found' }, 404);
  };
  return { fetchImpl, calls };
}

function defaultWorkItem(id: number) {
  return {
    id,
    fields: { 'System.Title': 'DEMO-42: implement checkout behavior', 'System.Description': 'Implementation for DEMO-42.' },
    relations: [{ rel: 'ArtifactLink', attributes: { name: 'Pull Request' }, url: 'vstfs:///Git/PullRequestId/project-guid/repo-guid/101' }],
  };
}

function adapter(options: ServerOptions = {}, limits: Record<string, number> = {}, env: NodeJS.ProcessEnv = { ADO_READ_TOKEN: token }, repositories = [defaultRepo]) {
  const server = fakeAzureDevOps(options);
  const instance = new AzureDevOpsPullRequestAdapter({
    config: configured(repositories),
    env,
    fetch: server.fetchImpl,
    limits: { ...defaultLimits, ...limits },
  });
  return { instance, ...server };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

test('discovers a verified squash merge with immutable, bounded path and comment evidence', async () => {
  const entries = [
    { changeType: 'edit', item: { path: '/src/checkout.ts' } },
    { changeType: 'rename', originalPath: '/src/old.ts', item: { path: '/src/new.ts' } },
    { changeType: 'delete', item: { path: '/src/removed.ts' } },
    { changeType: 'add', item: { path: '/assets/logo.png' } },
  ];
  const { instance, calls } = adapter({
    changes: { 'sample-repo': entries },
    contents: {
      [`/assets/logo.png@${revisions.squash}`]: { content: 'base64-binary-placeholder', isBinary: true },
    },
  }, { max_comment_chars: 8 });

  const result = await instance.discover({ project, jira_key: 'demo-42' });
  assert.equal(result.merged_pull_requests.length, 1);
  const pr = result.merged_pull_requests[0]!;
  assert.equal(pr.status, 'merged');
  assert.equal(pr.merge_revision, revisions.squash);
  assert.equal(pr.source_revision, revisions.source);
  assert.equal(pr.target_revision, revisions.base);
  assert.match(pr.description, /bounded DEMO-42/);
  assert.deepEqual(pr.matched_by, ['jira_key_branch', 'jira_key_commit_message', 'jira_key_description', 'jira_key_title']);
  assert.equal(pr.changes.length, 4);
  assert.equal(pr.changes[0]?.before.revision, revisions.base);
  assert.equal(pr.changes[0]?.after.revision, revisions.squash);
  assert.equal(pr.changes[1]?.original_path, '/src/old.ts');
  assert.equal(pr.changes[2]?.after.status, 'not_applicable');
  assert.equal(pr.changes[3]?.after.status, 'binary');
  assert.equal(pr.completeness.comments_truncated, true);
  assert.equal(pr.completeness.content_truncated, false);
  assert.equal(pr.comments[0]?.content.length, 8);
  const itemRequests = calls.filter(call => call.url.pathname.endsWith('/items'));
  assert.ok(itemRequests.length > 0);
  assert.ok(itemRequests.every(call => call.url.searchParams.get('versionDescriptor.versionType') === 'commit'));
  assert.ok(itemRequests.some(call => call.url.searchParams.get('versionDescriptor.version') === revisions.squash));
  assert.ok(calls.every(call => call.method === 'GET'));
  assert.ok(calls.every(call => call.url.hostname === 'dev.azure.com'));
  assert.ok(calls.every(call => call.headers.get('authorization') === `Basic ${Buffer.from(`:${token}`).toString('base64')}`));
});

test('uses exact identifier boundaries and returns no match for partial Jira keys', async () => {
  const { instance } = adapter({ pullRequests: { 'sample-repo': [qaAzureDevOpsFixtures.partialKeyCollision] } });
  const result = await instance.discover({ project, jira_key: 'DEMO-42' });
  assert.deepEqual(result.merged_pull_requests, []);
  assert.deepEqual(result.alternatives, []);
  assert.ok(result.unresolved_references.some(item => item.kind === 'jira_key'));
  assert.equal(result.truncated, false);
});

test('returns PRs from multiple configured repositories and keeps open and abandoned matches visible', async () => {
  const repositories = [defaultRepo, { project_id: 'ADO Project', repository: 'second-repo' }];
  const { instance } = adapter({ pullRequests: {
    'sample-repo': [qaAzureDevOpsFixtures.openAlternative, qaAzureDevOpsFixtures.abandonedAlternative],
    'second-repo': [qaAzureDevOpsFixtures.secondRepositoryMerge],
  } }, {}, undefined, repositories);
  const result = await instance.discover({ project, jira_key: 'DEMO-42' });
  assert.equal(result.merged_pull_requests.length, 1);
  assert.equal(result.merged_pull_requests[0]?.repository, 'second-repo');
  assert.deepEqual(result.alternatives.map(item => item.status).sort(), ['abandoned', 'active']);
  assert.ok(result.alternatives.every(item => item.reason.length > 0));
});

test('no merged PR is returned when all exact matches are open or abandoned', async () => {
  const { instance } = adapter({ pullRequests: { 'sample-repo': [qaAzureDevOpsFixtures.openAlternative, qaAzureDevOpsFixtures.abandonedAlternative] } });
  const result = await instance.discover({ project, jira_key: 'DEMO-42' });
  assert.deepEqual(result.merged_pull_requests, []);
  assert.equal(result.alternatives.length, 2);
});

test('completed status without a verified merge revision remains an alternative', async () => {
  const { instance } = adapter({ pullRequests: { 'sample-repo': [qaAzureDevOpsFixtures.unverifiedCompleted] } });
  const result = await instance.discover({ project, jira_key: 'DEMO-42' });
  assert.equal(result.merged_pull_requests.length, 0);
  assert.equal(result.alternatives[0]?.status, 'completed_unverified');
});

test('follows pull request and change pagination and reports limits without hiding incompleteness', async () => {
  const prs = [
    pullRequestFixture({ id: 201, title: 'DEMO-42: first' }),
    pullRequestFixture({ id: 202, title: 'DEMO-42: second', mergeRevision: revisions.other }),
  ];
  const paged = adapter({ pullRequests: { 'sample-repo': prs } }, { page_size: 1, max_repository_pages: 4 });
  const complete = await paged.instance.discover({ project, jira_key: 'DEMO-42' });
  assert.equal(complete.merged_pull_requests.length, 2);
  const listCalls = paged.calls.filter(call => call.url.pathname.endsWith('/pullrequests'));
  assert.deepEqual(listCalls.map(call => call.url.searchParams.get('$skip')), ['0', '1', '2']);
  assert.equal(complete.truncated, false);
  const changeCalls = paged.calls.filter(call => /\/iterations\/\d+\/changes$/.test(call.url.pathname));
  assert.ok(changeCalls.length > 2);
  assert.ok(changeCalls.some(call => call.url.searchParams.get('$skip') === '1'));

  const bounded = adapter({ pullRequests: { 'sample-repo': prs } }, { page_size: 1, max_repository_pages: 1 });
  const partial = await bounded.instance.discover({ project, jira_key: 'DEMO-42' });
  assert.equal(partial.truncated, true);
  assert.equal(partial.merged_pull_requests.length, 1);
});

test('validates explicit links against configured repositories and keeps unmerged linked PRs visible', async () => {
  const linked = pullRequestFixture({ id: 303, title: 'Unrelated title', status: 'active', sourceRefName: 'refs/heads/unrelated', commits: [] });
  const { instance, calls } = adapter({ pullRequests: { 'sample-repo': [linked] } });
  const result = await instance.discover({
    project,
    jira_key: 'DEMO-42',
    explicit_pr_urls: [
      'https://dev.azure.com/fabrikam/ADO%20Project/_git/sample-repo/pullrequest/303?_a=overview',
      'https://attacker.invalid/org/project/_git/repo/pullrequest/1',
    ],
  });
  assert.equal(result.alternatives.length, 1);
  assert.equal(result.alternatives[0]?.pull_request_id, formatAzureDevOpsPullRequestId(defaultRepo, 303));
  assert.equal(result.alternatives[0]?.status, 'active');
  assert.ok(result.alternatives[0]?.matched_by.includes('explicit_pr_link'));
  assert.equal(result.unresolved_references.length, 2);
  assert.ok(result.unresolved_references.some(item => item.kind === 'pull_request_url' && item.reason === 'outside_configured_repositories'));
  assert.ok(result.unresolved_references.some(item => item.kind === 'jira_key' && item.reason === 'no_matching_pull_request'));
  assert.ok(calls.every(call => call.url.hostname === 'dev.azure.com'));
  assert.ok(!calls.some(call => call.url.hostname === 'attacker.invalid'));
  assert.ok(calls.every(call => call.url.pathname.includes('/_apis/git/')));
});

test('reports ambiguous branch and commit associations while returning every candidate', async () => {
  const sharedBranch = 'refs/heads/feature/DEMO-42-shared';
  const first = pullRequestFixture({ id: 401, title: 'DEMO-42: one', sourceRefName: sharedBranch });
  const second = pullRequestFixture({ id: 402, title: 'DEMO-42: two', sourceRefName: sharedBranch, mergeRevision: revisions.other });
  const { instance } = adapter({ pullRequests: { 'sample-repo': [first, second] } });
  const result = await instance.discover({ project, jira_key: 'DEMO-42', branch_names: ['feature/DEMO-42-shared'], commit_ids: [revisions.source] });
  assert.equal(result.merged_pull_requests.length, 2);
  assert.deepEqual(result.ambiguous_references.map(item => item.kind).sort(), ['branch', 'commit']);
});

test('reports change and content truncation when local bounds are reached', async () => {
  const { instance } = adapter({ changes: { 'sample-repo': [
    { changeType: 'edit', item: { path: '/src/large.ts' } },
    { changeType: 'edit', item: { path: '/src/second.ts' } },
  ] }, contents: {
    [`/src/large.ts@${revisions.base}`]: { content: 'abcdefghij' },
    [`/src/large.ts@${revisions.squash}`]: { content: 'abcdefghij' },
  } }, { max_content_bytes_per_file: 4, max_content_bytes_per_pull_request: 4, max_changes_per_pull_request: 1, max_description_chars: 5 });
  const result = await instance.discover({ project, jira_key: 'DEMO-42' });
  const pr = result.merged_pull_requests[0]!;
  assert.equal(pr.changes.length, 1);
  assert.equal(pr.completeness.changes_truncated, true);
  assert.equal(pr.completeness.content_truncated, true);
  assert.equal(pr.completeness.metadata_truncated, true);
  assert.equal(pr.changes[0]?.before.status, 'truncated');
  assert.ok((pr.changes[0]?.before.content?.length ?? 0) <= 4);
});

test('marks change pagination incomplete when the adapter page bound is reached', async () => {
  const { instance } = adapter({ changes: { 'sample-repo': [
    { changeType: 'edit', item: { path: '/src/first.ts' } },
    { changeType: 'edit', item: { path: '/src/second.ts' } },
  ] } }, { page_size: 1, max_change_pages: 1 });
  const result = await instance.discover({ project, jira_key: 'DEMO-42' });
  assert.equal(result.merged_pull_requests[0]?.changes.length, 1);
  assert.equal(result.merged_pull_requests[0]?.completeness.changes_truncated, true);
});

test('PullRequestPort emits stable immutable SourceRefs and rejects stale revisions', async () => {
  const { instance } = adapter();
  const pullRequestId = formatAzureDevOpsPullRequestId(defaultRepo, 101);
  const valid = await instance.getSourceRefs({ project, pull_request_id: pullRequestId });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.value[0]?.source_type, 'implementation');
    assert.equal(valid.value[0]?.revision, revisions.squash);
    assert.equal(valid.value[0]?.source_id.length, 68);
  }
  const stale = await instance.getSourceRefs({ project, pull_request_id: pullRequestId, revision: revisions.base });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.error.code, 'stale_revision');
  const malformed = await instance.getSourceRefs({ project, pull_request_id: '101' });
  assert.equal(malformed.ok, false);
});

test('missing credentials fail closed, and provider errors never echo tokens or response URLs', async () => {
  const missing = adapter({}, {}, {});
  await assert.rejects(missing.instance.discover({ project, jira_key: 'DEMO-42' }), error => {
    assert.ok(error instanceof AzureDevOpsAdapterError);
    assert.equal(error.code, 'authentication_failed');
    assert.equal(error.message.includes(token), false);
    return true;
  });
  assert.equal(missing.calls.length, 0);

  const deniedServer = fakeAzureDevOps({ maxStatus: 403 });
  const denied = new AzureDevOpsPullRequestAdapter({ config: configured(), env: { ADO_READ_TOKEN: token }, fetch: deniedServer.fetchImpl });
  await assert.rejects(denied.discover({ project, jira_key: 'DEMO-42' }), error => {
    assert.ok(error instanceof AzureDevOpsAdapterError);
    assert.equal(error.code, 'permission_denied');
    assert.equal(error.message.includes(token), false);
    assert.equal(error.message.includes('https://'), false);
    return true;
  });
});

test('surfaces authentication and rate-limit failures as typed, bounded errors', async () => {
  for (const [status, code, retryable] of [
    [401, 'authentication_failed', false],
    [429, 'rate_limited', true],
  ] as const) {
    const server = fakeAzureDevOps({ maxStatus: status });
    const instance = new AzureDevOpsPullRequestAdapter({ config: configured(), env: { ADO_READ_TOKEN: token }, fetch: server.fetchImpl });
    await assert.rejects(instance.discover({ project, jira_key: 'DEMO-42' }), error => {
      assert.ok(error instanceof AzureDevOpsAdapterError);
      assert.equal(error.code, code);
      assert.equal(error.retryable, retryable);
      assert.equal(error.message.includes(token), false);
      return true;
    });
  }
});

test('discovers only work-item-linked pull requests and avoids scanning unrelated repository history', async () => {
  const history = Array.from({ length: 251 }, (_, index) => pullRequestFixture({ id: index + 1000, title: `Unrelated history ${index}` }));
  const { instance, calls } = adapter({ pullRequests: { 'sample-repo': [qaAzureDevOpsFixtures.squashMerge, ...history] } }, { max_pull_requests_scanned: 1 });
  const result = await instance.discoverForWorkItem({ project, jira_key: 'DEMO-42', work_item_id: 42 });

  assert.equal(result.work_item_id, 42);
  assert.equal(result.work_item_source_ref.source_id, 'ado-work-item:42');
  assert.equal(result.work_item_source_ref.source_type, 'observed_evidence');
  assert.equal(result.work_item_source_ref.locator, 'https://dev.azure.com/fabrikam/_workitems/edit/42');
  assert.match(result.work_item_source_ref.revision, /^sha256:[a-f0-9]{64}$/);
  assert.equal(result.work_item_title_truncated, false);
  assert.equal(result.work_item_description_truncated, false);
  assert.equal(result.jira_key_evidence, true);
  assert.equal(result.linked_pull_request_count, 1);
  assert.equal(result.merged_pull_requests.length, 1);
  assert.equal(result.truncated, false);
  assert.equal(result.snapshot_truncated, false);
  assert.ok(calls.some(call => call.url.pathname.endsWith('/_apis/wit/workitems/42')));
  assert.ok(calls.every(call => call.method === 'GET'));
  assert.equal(calls.some(call => /\/pullrequests$/i.test(call.url.pathname)), false, 'no repository-wide pull-request list request is issued');
});

test('discovers only the selected Jira subset from a work item with many Jira mentions', async () => {
  const selectedKeys = ['DEMO-1', 'DEMO-2', 'DEMO-3'];
  const unselectedKeys = ['DEMO-4', 'DEMO-5', 'DEMO-6', 'DEMO-7', 'DEMO-8', 'DEMO-9'];
  const prs = [
    pullRequestFixture({ id: 101, title: 'DEMO-1: create the shared flow', description: 'DEMO-1 implementation details', commits: [{ commitId: revisions.source, comment: 'Implement DEMO-1' }] }),
    pullRequestFixture({ id: 102, title: 'Shared UI behavior', description: 'DEMO-2 controls', commits: [{ commitId: revisions.source, comment: 'Also supports DEMO-3' }] }),
    ...unselectedKeys.map((key, index) => pullRequestFixture({
      id: 103 + index,
      title: `Implementation for ${key}`,
      sourceRefName: `refs/heads/feature/${key}`,
      commits: [{ commitId: revisions.source, comment: `Implement ${key}` }],
    })),
    pullRequestFixture({ id: 109, title: 'Shared work-item cleanup', sourceRefName: 'refs/heads/feature/shared-cleanup', commits: [] }),
  ];
  const links = prs.map(pr => ({
    rel: 'ArtifactLink',
    attributes: { name: 'Pull Request' },
    url: `vstfs:///Git/PullRequestId/project-guid/repo-guid/${pr.pullRequestId}`,
  }));
  // Azure DevOps can return repeated artifact relations; count and reads should be deduplicated.
  links.push({ ...links[0]! });
  const allMentionedKeys = [...selectedKeys, ...unselectedKeys];
  const server = fakeAzureDevOps({
    pullRequests: { 'sample-repo': prs },
    workItems: { 42: {
      ...defaultWorkItem(42),
      fields: {
        'System.Title': `QA flow covering ${allMentionedKeys.join(', ')}`,
        'System.Description': `The work item references ${allMentionedKeys.join(', ')}; only the explicitly selected tickets belong to this run.`,
      },
      relations: links,
    } },
  });
  const instance = new AzureDevOpsPullRequestAdapter({ config: configured(), env: { ADO_READ_TOKEN: token }, fetch: server.fetchImpl });

  const result = await instance.discoverForWorkItem({ project, jira_key: selectedKeys[0]!, jira_keys: selectedKeys, work_item_id: 42 });

  assert.equal(result.linked_pull_request_count, 9);
  assert.equal(result.merged_pull_requests.length, 3, 'selected-ticket PRs and generic work-item PRs are retained');
  assert.deepEqual(result.merged_pull_requests.map(pr => pr.pull_request_id).sort(), [101, 102, 109].map(id => formatAzureDevOpsPullRequestId(defaultRepo, id)).sort());
  // IDs 101 and 102 cover all three selected Jira tickets; 103–108 are Jira-only PRs for unselected tickets.
  assert.deepEqual(result.matched_jira_keys, selectedKeys);
  assert.deepEqual(result.missing_jira_keys, []);
  assert.equal(result.jira_key_evidence, true);
  assert.deepEqual(result.conflicting_jira_keys, [], 'mentions of unselected Jira tickets are not conflicts in explicit-selection mode');
  assert.equal(result.out_of_scope_references, 0);
  assert.equal(result.conflicting_references, 0);
  assert.equal(result.incomplete_references, 0);
  assert.deepEqual(result.jira_keys_by_pull_request[formatAzureDevOpsPullRequestId(defaultRepo, 101)], ['DEMO-1']);
  assert.deepEqual(result.jira_keys_by_pull_request[formatAzureDevOpsPullRequestId(defaultRepo, 102)], ['DEMO-2', 'DEMO-3']);
  assert.deepEqual(result.jira_keys_by_pull_request[formatAzureDevOpsPullRequestId(defaultRepo, 109)], [], 'generic linked PRs remain available as implementation context');
  assert.equal(server.calls.filter(call => call.url.pathname.includes('/pullRequests/')).length, 9, 'each unique linked PR is resolved once, including excluded PRs for scope and relation validation');
});

test('reports missing selected Jira keys while ignoring other keys and preserving allowlist checks', async () => {
  const selectedKeys = ['DEMO-1', 'DEMO-2', 'DEMO-3'];
  const links = [101, 900].map(id => ({
    rel: 'ArtifactLink',
    attributes: { name: 'Pull Request' },
    url: id === 900
      ? 'vstfs:///Git/PullRequestId/other-project-guid/other-guid/900'
      : `vstfs:///Git/PullRequestId/project-guid/repo-guid/${id}`,
  }));
  const outsidePr = pullRequestFixture({ id: 900, title: 'DEMO-2: outside repository scope' });
  const server = fakeAzureDevOps({
    pullRequests: { 'sample-repo': [pullRequestFixture({ id: 101, title: 'DEMO-1: selected ticket only' })], 'other-repo': [outsidePr] },
    repositoryIds: { 'other-guid': { project_id: 'other-project-guid', project_name: 'Other Project', repository: 'other-repo' } },
    workItems: { 42: {
      ...defaultWorkItem(42),
      fields: { 'System.Title': 'QA request for DEMO-1, DEMO-4, and DEMO-9', 'System.Description': 'Additional context for DEMO-4, but no other selected tickets.' },
      relations: links,
    } },
  });
  const instance = new AzureDevOpsPullRequestAdapter({ config: configured(), env: { ADO_READ_TOKEN: token }, fetch: server.fetchImpl });

  const result = await instance.discoverForWorkItem({ project, jira_key: selectedKeys[0]!, jira_keys: selectedKeys, work_item_id: 42 });

  assert.deepEqual(result.matched_jira_keys, ['DEMO-1']);
  assert.deepEqual(result.missing_jira_keys, ['DEMO-2', 'DEMO-3']);
  assert.equal(result.jira_key_evidence, false, 'evidence is true only when every selected issue is evidenced');
  assert.deepEqual(result.conflicting_jira_keys, [], 'unselected mentions remain non-conflicting even when selected evidence is incomplete');
  assert.equal(result.out_of_scope_references, 1, 'out-of-scope linked PRs are counted even if they mention a selected Jira key');
  assert.deepEqual(result.merged_pull_requests.map(pr => pr.pull_request_id), [formatAzureDevOpsPullRequestId(defaultRepo, 101)]);
});

test('snapshot budget truncation is reported separately from linked pull-request list truncation', async () => {
  const snapshotLimited = adapter({}, { max_changes_per_pull_request: 1, max_comment_chars: 5, max_content_bytes_per_file: 2, max_description_chars: 5 });
  const snapshot = await snapshotLimited.instance.discoverForWorkItem({ project, jira_key: 'DEMO-42', work_item_id: 42 });
  assert.equal(snapshot.truncated, false, 'a complete linked pull-request list is not marked truncated');
  assert.equal(snapshot.snapshot_truncated, true);
  assert.equal(snapshot.incomplete_references, 0);
  assert.equal(snapshot.merged_pull_requests[0]?.completeness.changes_truncated, true);
  assert.equal(snapshot.merged_pull_requests[0]?.completeness.comments_truncated, true);
  assert.equal(snapshot.merged_pull_requests[0]?.completeness.content_truncated, true);
  assert.equal(snapshot.merged_pull_requests[0]?.completeness.metadata_truncated, true);

  const references = [101, 7].map(id => ({ rel: 'ArtifactLink', attributes: { name: 'Pull Request' }, url: `vstfs:///Git/PullRequestId/project-guid/repo-guid/${id}` }));
  const linkedListLimited = adapter({
    pullRequests: { 'sample-repo': [qaAzureDevOpsFixtures.squashMerge, qaAzureDevOpsFixtures.secondRepositoryMerge] },
    workItems: { 42: { ...defaultWorkItem(42), relations: references } },
  }, { max_linked_pull_requests: 1 });
  const linkedList = await linkedListLimited.instance.discoverForWorkItem({ project, jira_key: 'DEMO-42', work_item_id: 42 });
  assert.equal(linkedList.truncated, true, 'only a cut-short linked pull-request list raises the hard-stop flag');
  assert.equal(linkedList.snapshot_truncated, false);
});

test('resolves and deduplicates literal and encoded work-item PR links across allowlisted repositories', async () => {
  const secondRepo = { project_id: 'ADO Project', repository: 'second-repo' };
  const repositories = [defaultRepo, secondRepo];
  const links = [
    { rel: 'ArtifactLink', attributes: { name: 'Pull Request' }, url: 'vstfs:///Git/PullRequestId/project-guid/repo-guid/101' },
    { rel: 'ArtifactLink', attributes: { name: 'Pull Request' }, url: 'vstfs:///Git/PullRequestId/project-guid%2Frepo-guid%2F101' },
    { rel: 'ArtifactLink', attributes: { name: 'Pull Request' }, url: 'vstfs:///Git/PullRequestId/project-guid%2fsecond-guid%2f7' },
  ];
  const server = fakeAzureDevOps({
    pullRequests: {
      'sample-repo': [qaAzureDevOpsFixtures.squashMerge],
      'second-repo': [qaAzureDevOpsFixtures.secondRepositoryMerge],
    },
    repositoryIds: {
      'second-guid': { project_id: 'project-guid', project_name: 'ADO Project', repository: 'second-repo' },
    },
    workItems: { 42: { ...defaultWorkItem(42), relations: links } },
  });
  const instance = new AzureDevOpsPullRequestAdapter({ config: configured(repositories), env: { ADO_READ_TOKEN: token }, fetch: server.fetchImpl });
  const result = await instance.discoverForWorkItem({ project, jira_key: 'DEMO-42', work_item_id: 42 });

  assert.equal(result.linked_pull_request_count, 2);
  assert.equal(result.merged_pull_requests.length, 2);
  assert.deepEqual(result.merged_pull_requests.map(item => item.repository).sort(), ['sample-repo', 'second-repo']);
  assert.equal(result.out_of_scope_references, 0);
  assert.equal(result.incomplete_references, 0);
  assert.equal(server.calls.some(call => /\/pullrequests$/i.test(call.url.pathname)), false);
});

test('rejects malformed encoded work-item PR links before any PR request', async () => {
  const payloads = ['project-guid%252Frepo-guid%252F101', 'project-guid%2Frepo-guid%2F101%2Fextra', 'project-guid%2Frepo%252Fguid%2F101', 'project-guid%2Frepo%ZZ%2F101'];
  const relations = payloads.map(payload => ({ rel: 'ArtifactLink', attributes: { name: 'Pull Request' }, url: `vstfs:///Git/PullRequestId/${payload}` }));
  const { instance, calls } = adapter({ workItems: { 42: { ...defaultWorkItem(42), relations } } });
  const result = await instance.discoverForWorkItem({ project, jira_key: 'DEMO-42', work_item_id: 42 });

  assert.equal(result.linked_pull_request_count, 0);
  assert.equal(result.incomplete_references, payloads.length);
  assert.equal(calls.length, 1, 'only the work item was fetched');
});

test('reports absent, malformed, and out-of-scope work-item pull-request relations without fallback', async () => {
  const noLinks = adapter({ workItems: { 42: { ...defaultWorkItem(42), relations: [] } } });
  const empty = await noLinks.instance.discoverForWorkItem({ project, jira_key: 'DEMO-42', work_item_id: 42 });
  assert.equal(empty.linked_pull_request_count, 0);
  assert.equal(empty.incomplete_references, 0);
  assert.equal(noLinks.calls.some(call => /\/pullrequests$/i.test(call.url.pathname)), false);

  const malformed = adapter({ workItems: { 42: { ...defaultWorkItem(42), relations: [{ rel: 'ArtifactLink', attributes: { name: 'Pull Request' }, url: 'not-an-artifact' }] } } });
  const partial = await malformed.instance.discoverForWorkItem({ project, jira_key: 'DEMO-42', work_item_id: 42 });
  assert.equal(partial.incomplete_references, 1);
  assert.equal(malformed.calls.some(call => /\/pullrequests$/i.test(call.url.pathname)), false);

  const outOfScope = adapter({
    pullRequests: { 'other-repo': [pullRequestFixture({ id: 900, title: 'DEMO-42: outside scope' })] },
    repositoryIds: { 'other-guid': { project_id: 'other-project-guid', project_name: 'Other Project', repository: 'other-repo' } },
    workItems: { 42: { ...defaultWorkItem(42), relations: [{ rel: 'ArtifactLink', attributes: { name: 'Pull Request' }, url: 'vstfs:///Git/PullRequestId/other-project-guid/other-guid/900' }] } },
  });
  const outside = await outOfScope.instance.discoverForWorkItem({ project, jira_key: 'DEMO-42', work_item_id: 42 });
  assert.equal(outside.out_of_scope_references, 1);
  assert.equal(outside.merged_pull_requests.length, 0);
  assert.equal(outOfScope.calls.some(call => /\/pullrequests$/i.test(call.url.pathname)), false);
});

test('work-item read failures are reported as inaccessible and conflicting Jira keys remain visible', async () => {
  const missing = adapter({ missingWorkItems: [404] });
  await assert.rejects(missing.instance.discoverForWorkItem({ project, jira_key: 'DEMO-42', work_item_id: 404 }), error => {
    assert.ok(error instanceof AzureDevOpsAdapterError);
    assert.equal(error.code, 'work_item_unavailable');
    return true;
  });

  const conflicting = adapter({ workItems: { 42: { ...defaultWorkItem(42), fields: { 'System.Title': 'DEMO-43: unrelated work item', 'System.Description': 'The linked change also addresses DEMO-42.' } } } });
  const result = await conflicting.instance.discoverForWorkItem({ project, jira_key: 'DEMO-42', work_item_id: 42 });
  assert.equal(result.jira_key_evidence, true);
  assert.deepEqual(result.conflicting_jira_keys, ['DEMO-43']);

  const otherProjectKey = adapter({ workItems: { 42: { ...defaultWorkItem(42), fields: { 'System.Title': 'OTHER-43: unrelated work item', 'System.Description': 'The linked change also addresses DEMO-42.' } } } });
  const otherProjectConflict = await otherProjectKey.instance.discoverForWorkItem({ project, jira_key: 'DEMO-42', work_item_id: 42 });
  assert.deepEqual(otherProjectConflict.conflicting_jira_keys, ['OTHER-43'], 'any other Jira issue mention is contradictory, even when that project is not mapped');

  const wrongWorkItemRef = adapter({ pullRequests: { 'sample-repo': [pullRequestFixture({ id: 101, title: 'DEMO-42 linked PR' })] }, workItemRefs: [{ id: 43 }] });
  const mismatched = await wrongWorkItemRef.instance.discoverForWorkItem({ project, jira_key: 'DEMO-42', work_item_id: 42 });
  assert.equal(mismatched.conflicting_references, 1);
});

test('wrong QA project and disabled or unallowlisted QA fail before any provider request', async () => {
  const server = fakeAzureDevOps();
  const disabledQa = qaConfigSchema.parse({ enabled: false });
  const disabled = new AzureDevOpsPullRequestAdapter({
    config: { project: { id: 'qa-demo', name: 'QA demo', base_url: 'https://app.example.test' }, qa: disabledQa },
    env: { ADO_READ_TOKEN: token },
    fetch: server.fetchImpl,
  });
  await assert.rejects(disabled.discover({ project, jira_key: 'DEMO-42' }));
  await assert.rejects(disabled.discover({ project: { ...project, project_id: 'other-project' }, jira_key: 'DEMO-42' }));
  assert.equal(server.calls.length, 0);
});
