import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitHubPullRequestProvider, type GitHubProviderResult } from '../src/qa/providers/github.js';
import type { QaProjectIdentity } from '../src/qa/contracts/index.js';

const project: QaProjectIdentity = { project_id: 'storefront', environment_id: 'staging' };
const repositories = [{
  project_id: 'SHOP',
  repositories: [
    { provider: 'github' as const, project_id: 'acme', repository: 'shop' },
    { provider: 'github' as const, project_id: 'acme', repository: 'admin' },
  ],
}];
const sha = (digit: string): string => digit.repeat(40);
const json = (value: unknown, status = 200, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(value), {
  status,
  headers: { 'content-type': 'application/json', ...headers },
});
const repoKey = (owner: string, name: string): string => `${owner.toLowerCase()}/${name.toLowerCase()}`;
const pullKey = (owner: string, name: string, number: number): string => `${repoKey(owner, name)}#${number}`;

type Pull = {
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  merged_at: string | null;
  merge_commit_sha: string | null;
  html_url: string;
  base: { sha: string };
  head: { sha: string; ref: string };
};
type FileItem = { filename: string; status: string; additions: number; deletions: number; previous_filename?: string; patch?: string };
type StubOptions = {
  pulls?: Record<string, Pull>;
  searchIssues?: Record<string, { total_count: number; items: unknown[] }>;
  branchPulls?: Record<string, Pull[]>;
  searchCommits?: Record<string, { total_count: number; items: unknown[] }>;
  associatedPulls?: Record<string, Pull[]>;
  files?: Record<string, FileItem[]>;
  contents?: Record<string, { type?: string; encoding?: string; content?: string; size?: number } | Response>;
  respond?: (url: URL, init: RequestInit | undefined) => Response | undefined;
};

function makePull(number: number, overrides: Partial<Pull> = {}, owner = 'acme', name = 'shop'): Pull {
  return {
    number,
    title: `Implement SHOP-${number}`,
    body: null,
    state: 'closed',
    merged_at: '2026-12-03T12:00:00Z',
    merge_commit_sha: sha('a'),
    html_url: `https://github.com/${owner}/${name}/pull/${number}`,
    base: { sha: sha('b') },
    head: { sha: sha('c'), ref: `feature/SHOP-${number}` },
    ...overrides,
  };
}

function makeStub(options: StubOptions = {}) {
  const requests: { url: URL; init: RequestInit | undefined }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push({ url, init });
    assert.equal(init?.method, 'GET', 'the GitHub adapter must remain read-only');
    const direct = options.respond?.(url, init);
    if (direct) return direct;
    const path = url.pathname;
    const repo = path.match(/\/repos\/([^/]+)\/([^/]+)/);
    const queryRepo = url.searchParams.get('q')?.match(/repo:([^\s]+)/);
    const repoParts = repo ? [decodeURIComponent(repo[1]!), decodeURIComponent(repo[2]!)] : queryRepo?.[1]?.split('/');
    const key = repoParts?.length === 2 ? repoKey(repoParts[0]!, repoParts[1]!) : '';
    const page = Number(url.searchParams.get('page') ?? '1');
    if (path.endsWith('/search/issues')) return json(options.searchIssues?.[key] ?? { total_count: 0, items: [] });
    if (path.endsWith('/search/commits')) return json(options.searchCommits?.[key] ?? { total_count: 0, items: [] });
    const associated = path.match(/\/commits\/([a-f0-9]+)\/pulls$/i);
    if (associated) return json(options.associatedPulls?.[associated[1]!] ?? []);
    const pullFile = path.match(/\/pulls\/(\d+)\/files$/);
    if (pullFile) return json(options.files?.[pullKey(repo![1]!, repo![2]!, Number(pullFile[1]))] ?? []);
    const pullDetails = path.match(/\/pulls\/(\d+)$/);
    if (pullDetails) {
      const pull = options.pulls?.[pullKey(repo![1]!, repo![2]!, Number(pullDetails[1]))];
      return pull ? json(pull) : json({ message: 'not found' }, 404);
    }
    if (path.includes('/contents/')) {
      const beforeQuery = path.slice(path.indexOf('/contents/') + '/contents/'.length);
      const filename = beforeQuery.split('/').map(part => decodeURIComponent(part)).join('/');
      const revision = url.searchParams.get('ref') ?? '';
      const content = options.contents?.[`${key}@${revision}:${filename}`];
      if (content instanceof Response) return content;
      if (!content) return json({ message: 'not found' }, 404);
      return json({ type: 'file', encoding: 'base64', size: 0, ...content });
    }
    if (path.endsWith('/pulls')) {
      const rows = options.branchPulls?.[key] ?? [];
      const start = (page - 1) * 100;
      const selected = rows.slice(start, start + 100);
      const headers = start + 100 < rows.length ? { link: `<${url.toString().replace(`page=${page}`, `page=${page + 1}`)}>; rel="next"` } : {};
      return json(selected, 200, headers);
    }
    return json({ message: 'unexpected fake API route' }, 500);
  };
  return { fetcher, requests };
}

function makeProvider(fetcher: typeof fetch, limits?: ConstructorParameters<typeof GitHubPullRequestProvider>[0]['limits'], token?: string): GitHubPullRequestProvider {
  return new GitHubPullRequestProvider({
    endpoint: 'https://api.github.com',
    project_repository_mappings: repositories,
    project,
    token,
    fetcher,
    limits,
    now: () => Date.parse('2026-12-03T12:00:00Z'),
  });
}

function value<T>(result: GitHubProviderResult<T>): T {
  assert.equal(result.ok, true, result.ok ? undefined : `${result.error.code}: ${result.error.message}`);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

function searchItem(pull: Pull) {
  return { number: pull.number, title: pull.title, body: pull.body, pull_request: { url: `https://api.github.com/repos/acme/shop/pulls/${pull.number}` } };
}

test('implements QA-01 PullRequestPort with immutable merge source, URL and revisions', async () => {
  const pull = makePull(12, { merge_commit_sha: sha('d'), base: { sha: sha('e') }, head: { sha: sha('f'), ref: 'feature/SHOP-12' } });
  const stub = makeStub({ pulls: { [pullKey('acme', 'shop', 12)]: pull }, files: { [pullKey('acme', 'shop', 12)]: [] } });
  const provider = makeProvider(stub.fetcher, undefined, 'test-token');
  const refs = await provider.getSourceRefs({ project, pull_request_id: 'acme/shop#12', revision: sha('d') });
  assert.equal(refs.ok, true, refs.ok ? undefined : JSON.stringify(refs.error));
  if (!refs.ok) return;
  assert.equal(refs.value.length, 1);
  assert.equal(refs.value[0]?.source_type, 'implementation');
  assert.equal(refs.value[0]?.revision, sha('d'));
  assert.equal(refs.value[0]?.locator, pull.html_url);
  assert.match(refs.value[0]?.source_id ?? '', /^github-pr:[a-f0-9]{40}$/);
  assert.equal(stub.requests.length, 1, 'the shared source-ref port does not fetch diff payloads');
  assert.ok(stub.requests.every(request => request.init?.method === 'GET'));
  assert.ok(stub.requests.every(request => new Headers(request.init?.headers).get('authorization') === 'Bearer test-token'));
});

test('discovers multiple merged PRs across configured repositories and preserves squash/rebase merge SHAs', async () => {
  const squash = makePull(14, { title: 'Update checkout for SHOP-42', merge_commit_sha: sha('d') });
  const rebase = makePull(27, { title: 'Handle SHOP-42 retry', merge_commit_sha: sha('e') }, 'acme', 'admin');
  const stub = makeStub({
    searchIssues: {
      'acme/shop': { total_count: 1, items: [searchItem(squash)] },
      'acme/admin': { total_count: 1, items: [{ ...searchItem(rebase), pull_request: { url: 'https://api.github.com/repos/acme/admin/pulls/27' } }] },
    },
    pulls: { [pullKey('acme', 'shop', 14)]: squash, [pullKey('acme', 'admin', 27)]: rebase },
    files: { [pullKey('acme', 'shop', 14)]: [], [pullKey('acme', 'admin', 27)]: [] },
  });
  const result = value(await makeProvider(stub.fetcher).discoverForIssue({ project, issue_key: 'shop-42' }));
  assert.equal(result.complete, true);
  assert.equal(result.ambiguous, true);
  assert.deepEqual(result.pull_requests.map(pr => pr.pull_request_id).sort(), ['acme/admin#27', 'acme/shop#14']);
  assert.equal(result.pull_requests.find(pr => pr.number === 14)?.merge_sha, sha('d'));
  assert.equal(result.pull_requests.find(pr => pr.number === 27)?.merge_sha, sha('e'));
  assert.ok(result.pull_requests.every(pr => pr.source_ref?.locator === pr.html_url));
});

test('exact issue-key matching is case-insensitive and rejects partial numeric or embedded collisions', async () => {
  const exact = makePull(12, { title: 'Fix shop-12 checkout', body: 'Details for SHOP-12.' });
  const longer = makePull(123, { title: 'Fix SHOP-123 checkout', head: { sha: sha('3'), ref: 'feature/SHOP-123' } });
  const embedded = makePull(44, { title: 'Fix XSHOP-12 checkout', head: { sha: sha('4'), ref: 'feature/XSHOP-12' } });
  const stub = makeStub({
    searchIssues: { 'acme/shop': { total_count: 3, items: [searchItem(exact), searchItem(longer), searchItem(embedded)] } },
    branchPulls: { 'acme/shop': [exact, longer, embedded] },
    pulls: { [pullKey('acme', 'shop', 12)]: exact, [pullKey('acme', 'shop', 123)]: longer, [pullKey('acme', 'shop', 44)]: embedded },
    files: { [pullKey('acme', 'shop', 12)]: [] },
  });
  const result = value(await makeProvider(stub.fetcher).discoverForIssue({ project, issue_key: 'SHOP-12' }));
  assert.deepEqual(result.pull_requests.map(pr => pr.number), [12]);
  assert.deepEqual(result.pull_requests[0]?.match_sources, ['body', 'head_branch', 'title']);
});

test('uses branch and commit-message matches, including commit-to-PR association', async () => {
  const branch = makePull(50, { title: 'Unrelated refactor', head: { sha: sha('5'), ref: 'feature/SHOP-50-improvements' } });
  const commit = makePull(51, { title: 'Routine cleanup', head: { sha: sha('6'), ref: 'cleanup' } });
  const commitSha = sha('7');
  const stub = makeStub({
    branchPulls: { 'acme/shop': [branch, commit] },
    searchCommits: { 'acme/shop': { total_count: 1, items: [{ sha: commitSha, commit: { message: 'SHOP-50 fix regression' } }] } },
    associatedPulls: { [commitSha]: [commit] },
    pulls: { [pullKey('acme', 'shop', 50)]: branch, [pullKey('acme', 'shop', 51)]: commit },
    files: { [pullKey('acme', 'shop', 50)]: [], [pullKey('acme', 'shop', 51)]: [] },
  });
  const result = value(await makeProvider(stub.fetcher).discoverForIssue({ project, issue_key: 'SHOP-50' }));
  assert.equal(result.pull_requests.length, 2);
  assert.deepEqual(result.pull_requests.find(pr => pr.number === 50)?.match_sources, ['head_branch']);
  assert.deepEqual(result.pull_requests.find(pr => pr.number === 51)?.match_sources, ['commit_message']);
});

test('explicit links add candidates and reject external or unconfigured repositories without fetching them', async () => {
  const pull = makePull(8, { title: 'No ticket key here' });
  const stub = makeStub({ pulls: { [pullKey('acme', 'shop', 8)]: pull }, files: { [pullKey('acme', 'shop', 8)]: [] } });
  const provider = makeProvider(stub.fetcher);
  const result = value(await provider.discoverForIssue({ project, issue_key: 'SHOP-8', explicit_pull_request_urls: [pull.html_url] }));
  assert.deepEqual(result.pull_requests[0]?.match_sources, ['explicit_link']);
  const before = stub.requests.length;
  const outside = await provider.discoverForIssue({ project, issue_key: 'SHOP-8', explicit_pull_request_urls: ['https://github.com/other/private/pull/1'] });
  assert.equal(outside.ok, false);
  if (!outside.ok) assert.equal(outside.error.code, 'repository_not_configured');
  assert.equal(stub.requests.length, before);
  const external = await provider.discoverForIssue({ project, issue_key: 'SHOP-8', explicit_pull_request_urls: ['https://example.invalid/acme/shop/pull/8'] });
  assert.equal(external.ok, false);
  if (!external.ok) assert.equal(external.error.code, 'invalid_request');
});

test('closed-unmerged PRs remain visible and are not emitted as implementation source refs', async () => {
  const unmerged = makePull(9, { title: 'SHOP-9 abandoned change', merged_at: null, merge_commit_sha: null });
  const stub = makeStub({
    searchIssues: { 'acme/shop': { total_count: 1, items: [searchItem(unmerged)] } },
    pulls: { [pullKey('acme', 'shop', 9)]: unmerged },
  });
  const discovered = value(await makeProvider(stub.fetcher).discoverForIssue({ project, issue_key: 'SHOP-9' }));
  assert.equal(discovered.pull_requests[0]?.state, 'closed');
  assert.equal(discovered.pull_requests[0]?.merged_at, null);
  assert.equal(discovered.pull_requests[0]?.merge_sha, null);
  assert.equal(discovered.pull_requests[0]?.source_ref, undefined);
  assert.equal(discovered.pull_requests[0]?.diff, null);
  const explicit = await makeProvider(stub.fetcher).getPullRequestEvidence({ project, pull_request_id: 'acme/shop#9' });
  assert.equal(explicit.ok, false);
  if (!explicit.ok) assert.equal(explicit.error.code, 'unmerged');
});

test('falls back to base/head content for absent and oversized patches at immutable SHAs', async () => {
  const pull = makePull(22);
  const files: FileItem[] = [
    { filename: 'src/no-patch.txt', status: 'modified', additions: 1, deletions: 1 },
    { filename: 'src/large-patch.txt', status: 'modified', additions: 1, deletions: 1, patch: `@@\n${'x'.repeat(20_001)}` },
  ];
  const content = (text: string) => ({ content: Buffer.from(text, 'utf8').toString('base64'), size: Buffer.byteLength(text) });
  const key = 'acme/shop';
  const stub = makeStub({
    pulls: { [pullKey('acme', 'shop', 22)]: pull },
    files: { [pullKey('acme', 'shop', 22)]: files },
    contents: {
      [`${key}@${pull.base.sha}:src/no-patch.txt`]: content('before'),
      [`${key}@${pull.head.sha}:src/no-patch.txt`]: content('after'),
      [`${key}@${pull.base.sha}:src/large-patch.txt`]: content('old'),
      [`${key}@${pull.head.sha}:src/large-patch.txt`]: content('new'),
    },
  });
  const record = value(await makeProvider(stub.fetcher).getPullRequestEvidence({ project, pull_request_id: 'acme/shop#22' }));
  assert.equal(record.diff?.complete, true);
  assert.equal(record.diff?.files[0]?.patch_state, 'base_head');
  assert.deepEqual([record.diff?.files[0]?.base_content, record.diff?.files[0]?.head_content], ['before', 'after']);
  assert.equal(record.diff?.files[1]?.patch_state, 'base_head');
  const contentRequests = stub.requests.filter(request => request.url.pathname.includes('/contents/'));
  assert.equal(contentRequests.length, 4);
  assert.ok(contentRequests.every(request => [pull.base.sha, pull.head.sha].includes(request.url.searchParams.get('ref') ?? '')));
});

test('marks binary, rename, addition and deletion details explicitly', async () => {
  const pull = makePull(24);
  const binary = Buffer.from([0, 255]).toString('base64');
  const text = (value: string) => ({ content: Buffer.from(value).toString('base64'), size: Buffer.byteLength(value) });
  const files: FileItem[] = [
    { filename: 'new-name.bin', previous_filename: 'old-name.bin', status: 'renamed', additions: 0, deletions: 0 },
    { filename: 'created.txt', status: 'added', additions: 1, deletions: 0 },
    { filename: 'removed.txt', status: 'removed', additions: 0, deletions: 1 },
  ];
  const key = 'acme/shop';
  const stub = makeStub({
    pulls: { [pullKey('acme', 'shop', 24)]: pull },
    files: { [pullKey('acme', 'shop', 24)]: files },
    contents: {
      [`${key}@${pull.base.sha}:new-name.bin`]: { content: binary, size: 2 },
      [`${key}@${pull.head.sha}:new-name.bin`]: { content: binary, size: 2 },
      [`${key}@${pull.head.sha}:created.txt`]: text('created'),
      [`${key}@${pull.base.sha}:removed.txt`]: text('removed'),
    },
  });
  const record = value(await makeProvider(stub.fetcher).getPullRequestEvidence({ project, pull_request_id: 'acme/shop#24' }));
  assert.equal(record.diff?.files[0]?.previous_filename, 'old-name.bin');
  assert.equal(record.diff?.files[0]?.patch_state, 'binary');
  assert.equal(record.diff?.files[1]?.status, 'added');
  assert.deepEqual([record.diff?.files[1]?.base_content, record.diff?.files[1]?.head_content], ['', 'created']);
  assert.equal(record.diff?.files[2]?.status, 'removed');
  assert.deepEqual([record.diff?.files[2]?.base_content, record.diff?.files[2]?.head_content], ['removed', '']);
});

test('reports file and character caps as incomplete instead of silently dropping diff evidence', async () => {
  const pull = makePull(25);
  const stub = makeStub({ pulls: { [pullKey('acme', 'shop', 25)]: pull }, files: {
    [pullKey('acme', 'shop', 25)]: [
      { filename: 'one.ts', status: 'modified', additions: 1, deletions: 0, patch: '1234' },
      { filename: 'two.ts', status: 'modified', additions: 1, deletions: 0, patch: '5678' },
    ],
  } });
  const record = value(await makeProvider(stub.fetcher, { max_files_per_pull_request: 1 }).getPullRequestEvidence({ project, pull_request_id: 'acme/shop#25' }));
  assert.equal(record.diff?.complete, false);
  assert.equal(record.diff?.reason, 'file_limit');
  assert.equal(record.diff?.files.length, 1);
  assert.equal(record.diff?.files[0]?.patch, '1234');

  const characterStub = makeStub({ pulls: { [pullKey('acme', 'shop', 26)]: makePull(26) }, files: {
    [pullKey('acme', 'shop', 26)]: [
      { filename: 'one.ts', status: 'modified', additions: 1, deletions: 0, patch: '1234' },
      { filename: 'two.ts', status: 'modified', additions: 1, deletions: 0, patch: '5678' },
    ],
  } });
  const characterRecord = value(await makeProvider(characterStub.fetcher, { max_diff_characters: 6 }).getPullRequestEvidence({ project, pull_request_id: 'acme/shop#26' }));
  assert.equal(characterRecord.diff?.complete, false);
  assert.equal(characterRecord.diff?.reason, 'character_limit');
  assert.equal(characterRecord.diff?.files[1]?.patch_state, 'truncated');
  assert.equal(characterRecord.diff?.files[1]?.omission_reason, 'diff_limit');
});

test('returns incomplete discovery when the five-page search cap is reached', async () => {
  const stub = makeStub({
    searchIssues: { 'acme/shop': { total_count: 200, items: [] } },
  });
  const result = value(await makeProvider(stub.fetcher, { max_pages: 1 }).discoverForIssue({ project, issue_key: 'SHOP-1' }));
  assert.equal(result.complete, false);
  assert.ok(result.incomplete_reasons.includes('title_body_search_page_limit'));
});

test('preserves typed permission and rate-limit outcomes without leaking provider response data', async () => {
  const secret = 'private-provider-body-token';
  const deniedStub = makeStub({ respond: url => url.pathname.endsWith('/search/issues') ? json({ message: secret }, 403) : undefined });
  const denied = value(await makeProvider(deniedStub.fetcher, undefined, secret).discoverForIssue({ project, issue_key: 'SHOP-4' }));
  assert.equal(denied.complete, false);
  assert.ok(denied.errors.some(error => error.code === 'permission_denied'));
  assert.equal(JSON.stringify(denied).includes(secret), false);
  assert.ok(deniedStub.requests.every(request => request.init?.method === 'GET'));

  const rateStub = makeStub({ respond: url => url.pathname.endsWith('/search/issues') ? json({ message: secret }, 429, { 'retry-after': '7' }) : undefined });
  const rateLimited = value(await makeProvider(rateStub.fetcher).discoverForIssue({ project, issue_key: 'SHOP-4' }));
  assert.equal(rateLimited.complete, false);
  assert.ok(rateLimited.errors.some(error => error.code === 'rate_limited' && error.retry_after_ms === 7000));
  assert.equal(rateStub.requests.length, 1, 'rate limiting stops further requests');
  assert.equal(JSON.stringify(rateLimited).includes(secret), false);

  const secondaryLimit = makeStub({ respond: url => url.pathname.endsWith('/search/issues') ? json({ message: 'You have exceeded a secondary rate limit.' }, 403) : undefined });
  const secondaryResult = value(await makeProvider(secondaryLimit.fetcher).discoverForIssue({ project, issue_key: 'SHOP-4' }));
  assert.ok(secondaryResult.errors.some(error => error.code === 'rate_limited' && error.retry_after_ms === 60_000));
  assert.equal(secondaryLimit.requests.length, 1);
});

test('maps rate limits and permissions to QA-01 typed port failures', async () => {
  const stub = makeStub({ respond: url => url.pathname.endsWith('/pulls/1') ? json({ message: 'private response' }, 429, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Date.parse('2026-12-03T12:01:00Z') / 1000) }) : undefined });
  const provider = makeProvider(stub.fetcher);
  const result = await provider.getSourceRefs({ project, pull_request_id: 'acme/shop#1' });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.provider, 'pull_request');
    assert.equal(result.error.code, 'provider_unavailable');
    assert.equal(result.error.retryable, true);
    assert.equal(result.error.retry_after_ms, 60_000);
  }
});

test('handles inaccessible repositories, timeout, stale revision, invalid IDs and project mismatch', async () => {
  const missingStub = makeStub({ respond: url => url.pathname.endsWith('/pulls/1') ? json({}, 404) : undefined });
  const missing = await makeProvider(missingStub.fetcher).getPullRequestEvidence({ project, pull_request_id: 'acme/shop#1' });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.error.code, 'not_found_or_inaccessible');

  const timeoutStub = makeStub({ respond: () => { const error = new Error('raw secret'); error.name = 'TimeoutError'; throw error; } });
  const timeout = await makeProvider(timeoutStub.fetcher).getPullRequestEvidence({ project, pull_request_id: 'acme/shop#1' });
  assert.equal(timeout.ok, false);
  if (!timeout.ok) {
    assert.equal(timeout.error.code, 'provider_unavailable');
    assert.equal(timeout.error.message.includes('raw secret'), false);
  }

  const pull = makePull(1);
  const revisionStub = makeStub({ pulls: { [pullKey('acme', 'shop', 1)]: pull } });
  const stale = await makeProvider(revisionStub.fetcher).getPullRequestEvidence({ project, pull_request_id: 'acme/shop#1', revision: sha('f') });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.error.code, 'stale_revision');

  const provider = makeProvider(revisionStub.fetcher);
  const invalidId = await provider.getSourceRefs({ project, pull_request_id: '../other#1' });
  assert.equal(invalidId.ok, false);
  if (!invalidId.ok) assert.equal(invalidId.error.code, 'invalid_request');
  const mismatch = await provider.getSourceRefs({ project: { ...project, environment_id: 'production' }, pull_request_id: 'acme/shop#1' });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.error.code, 'invalid_request');
});

test('bounds provider configuration and rejects malformed endpoints or repository identifiers', () => {
  assert.throws(() => new GitHubPullRequestProvider({ endpoint: 'http://api.github.com', project_repository_mappings: repositories, project }));
  assert.throws(() => new GitHubPullRequestProvider({ endpoint: 'https://user:pass@api.github.com', project_repository_mappings: repositories, project }));
  assert.throws(() => new GitHubPullRequestProvider({ endpoint: 'https://api.github.com', project_repository_mappings: [{ project_id: 'SHOP', repositories: [{ provider: 'github', project_id: '../acme', repository: 'shop' }] }], project }));
  assert.throws(() => makeProvider(async () => json([]), { max_pages: 6 }));
  const provider = makeProvider(async () => json({ total_count: 0, items: [] }));
  return provider.discoverForIssue({ project, issue_key: 'NOPE-1' }).then(result => {
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, 'repository_not_configured');
  });
});

test('marks discovery incomplete when the global request budget prevents remaining scans', async () => {
  const stub = makeStub({ searchIssues: { 'acme/shop': { total_count: 0, items: [] } } });
  const result = value(await makeProvider(stub.fetcher, { max_requests: 1 }).discoverForIssue({ project, issue_key: 'SHOP-90' }));
  assert.equal(result.complete, false);
  assert.ok(result.incomplete_reasons.includes('request_limit'));
  assert.equal(stub.requests.length, 1);
});

test('rejects unsafe changed-file paths before making immutable-content requests', async () => {
  const pull = makePull(91);
  const stub = makeStub({
    pulls: { [pullKey('acme', 'shop', 91)]: pull },
    files: { [pullKey('acme', 'shop', 91)]: [{ filename: '../private.txt', status: 'modified', additions: 1, deletions: 1 }] },
  });
  const result = await makeProvider(stub.fetcher).getPullRequestEvidence({ project, pull_request_id: 'acme/shop#91' });
  assert.equal(result.ok, true, 'a malformed diff is returned as an incomplete provider result');
  if (result.ok) {
    assert.equal(result.value.diff?.complete, false);
    assert.equal(result.value.diff?.reason, 'provider_error');
    assert.equal(result.value.diff?.files.length, 0);
  }
  assert.equal(stub.requests.some(request => request.url.pathname.includes('/contents/')), false);
});
