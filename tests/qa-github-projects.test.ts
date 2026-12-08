import { test } from 'node:test';
import assert from 'node:assert/strict';
import { qaConfigSchema } from '../src/config/qa.js';
import { GitHubProjectsReader } from '../src/qa/providers/github-projects.js';
import { broadensQaAccess } from '../src/studio/runtime-config.js';

const board = { owner: 'Acme', owner_type: 'organization' as const, number: 7, repositories: ['Acme/Shop'] };
const source = { repository: 'acme/shop', number: 42, board_owner: 'acme', board_owner_type: 'organization' as const, board_number: 7 };
const emptyPage = { hasNextPage: false, endCursor: null };
const card = { isArchived: false, project: { number: 7, owner: { __typename: 'Organization', login: 'Acme' } } };
const pr = { number: 21, merged: true, mergeCommit: { oid: 'a'.repeat(40) }, repository: { nameWithOwner: 'acme/shop' } };

const body = (cards = [card], prs = [pr], nextBoards: { hasNextPage: boolean; endCursor: string | null } = emptyPage,
  nextPrs: { hasNextPage: boolean; endCursor: string | null } = emptyPage) => Response.json({
  data: { repository: { nameWithOwner:'acme/shop', issue: { number: 42, title:'Checkout', body:'Acceptance criteria', state:'CLOSED',
    projectItems:{nodes:cards,pageInfo:nextBoards},closedByPullRequestsReferences:{nodes:prs,pageInfo:nextPrs} } } },
});

test('GitHub-only QA accepts no Jira config; project additions and scope widenings require review', () => {
  const config = {
    enabled: true,
    sources: { allowed_providers: ['github'], providers: [{ id: 'github', endpoint: 'https://api.github.com', credential_env: 'GITHUB_TOKEN' }] },
    github_projects: board,
  };
  const qa = qaConfigSchema.parse(config);
  assert.deepEqual(qa.sources?.project_repository_mappings, []);
  assert(!qaConfigSchema.safeParse({ ...config, github_projects: undefined }).success);
  assert(!qaConfigSchema.safeParse({ ...config, xray: { enabled: true, client_id_env: 'XRAY_ID', api_key_env: 'XRAY_KEY' } }).success);
  assert(!qaConfigSchema.safeParse({ ...config, sources: { ...config.sources, providers: [{ id: 'github', endpoint: 'https://example.com', credential_env: 'GITHUB_TOKEN' }] } }).success);
  assert(broadensQaAccess(qa, { ...qa, github_projects: { ...board, owner_type: 'user' } }));
  assert(broadensQaAccess(qa, { ...qa, github_projects: { ...board, repositories: [...board.repositories, 'Acme/Admin'] } }));
  assert(!qaConfigSchema.safeParse({ ...config, github_projects: { ...board, report_credential_env: 'GITHUB_TOKEN' } }).success);
  assert(broadensQaAccess(qa, { ...qa, github_projects: { ...board, report_credential_env: 'GITHUB_WRITE_TOKEN' } }));
  assert(!broadensQaAccess(qa, qa));
});

test('checks exact board owner/type/number and follows bounded independent pagination', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const reader = new GitHubProjectsReader(board, 'fake-token', async (input, init) => {
    assert.equal(String(input), 'https://api.github.com/graphql');
    const parsed = JSON.parse(String(init?.body));
    assert.match(parsed.query, /includeArchived:false/);
    assert.match(parsed.query, /includeClosedPrs:true/);
    assert.doesNotMatch(parsed.query, /mutation/);
    calls.push(parsed.variables);
    if (calls.length === 1) return body([{ ...card, project: { ...card.project, owner: { __typename: 'User', login: 'Acme' } } }], [], { hasNextPage: true, endCursor: 'board-next' }, { hasNextPage: true, endCursor: 'pr-next' });
    return body();
  });
  const result = await reader.read(source);
  assert.deepEqual(calls[1], {owner:'acme',repo:'shop',issue:42,boardsAfter:'board-next',prsAfter:'pr-next'});
  assert.equal(result.sourceRef.locator, 'https://github.com/acme/shop/issues/42');
  assert.deepEqual(result.pullRequests, [{ pull_request_id:'acme/shop#21',revision:'a'.repeat(40) }]);
});

test('does not accept an archived or unrelated card, out-of-scope PR, incomplete results, or absent token', async () => {
  const cases = [
    { fetcher: async () => body([{...card,isArchived:true}]), code: 'missing_source' },
    { fetcher: async () => body([{...card,project:{...card.project,number:8}}]), code: 'missing_source' },
    { fetcher: async () => body([card], [{...pr,repository:{nameWithOwner:'other/shop'}}]), code: 'out_of_scope_pull_request' },
    { fetcher: async () => body([card], [pr], emptyPage, {hasNextPage:true,endCursor:'loop'}), code: 'incomplete_evidence' },
    { fetcher: async () => Response.json({ errors: [{ message: 'fake-token' }] }), code: 'provider_failure' },
  ];
  for (const c of cases) {
    await assert.rejects(new GitHubProjectsReader(board, 'fake-token', c.fetcher).read(source), (e: Error & {code?: string}) => {
      assert.equal(e.code, c.code);
      assert.doesNotMatch(e.message, /fake-token/);
      return true;
    });
  }
  const noNetwork = async () => { assert.fail('Unexpected outbound request'); };
  await assert.rejects(new GitHubProjectsReader(board, undefined, noNetwork).read(source), { code: 'provider_failure' });
  await assert.rejects(new GitHubProjectsReader(board, 'fake-token', noNetwork).read({ ...source, board_number: 8 }), { code: 'missing_source' });
  const withoutMerge = await new GitHubProjectsReader(board, 'fake-token', async () => body([card], [{...pr,merged:false}])).read(source);
  assert.deepEqual(withoutMerge.pullRequests, []);
});
