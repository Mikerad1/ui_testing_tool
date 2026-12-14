import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createForgeContextClient, type ForgeContextResponse, type ForgeContextScope } from '../src/qa/forge-context.js';
import { createForgeContextProducer } from '../src/qa/forge-producer.js';

const projectId = '11111111-1111-1111-1111-111111111111';
const repoId = '22222222-2222-2222-2222-222222222222';
const foreignId = '33333333-3333-3333-3333-333333333333';
const merge = 'a'.repeat(40), base = 'b'.repeat(40), head = 'c'.repeat(40);
const credential = 'Z'.repeat(43);
const scope: ForgeContextScope = { contract_version: 1, project: { project_id: 'demo', environment_id: 'sandbox' }, run_id: 'synthetic-run',
  jira_issue_key: 'DEMO-41', azure_devops_work_item_id: 42, connector_id: 'fixture', context_revision: 'initial' };

function fixture(options: { jiraStatus?: number; workItemProject?: string; noLinks?: boolean; overSize?: boolean; unrelated?: boolean; wait?: Promise<void> } = {}) {
  const seen: string[] = [];
  const data = new Map<string, ForgeContextResponse>(), leases = new Set<string>();
  const handler = createForgeContextProducer({
    policy: { connector_id: 'fixture', project_id: 'demo', environment_id: 'sandbox', jira_site: 'https://synthetic.atlassian.net',
      jira_projects: ['DEMO'], jira_acceptance_field: 'customfield_12345', ado_organization: 'fabrikam',
      ado_project_id: projectId, ado_project_name: 'Sandbox', ado_repositories: [repoId] },
    bearer: credential, azureDevOpsToken: 'token-for-fixture',
  }, {
    receipts: {
      async get(key) { return data.get(key); },
      async claim(key) { if (leases.has(key)) return false; leases.add(key); return true; },
      async put(key, value) { data.set(key, value); },
      async release(key) { leases.delete(key); },
    },
    now: () => new Date('2026-12-14T06:20:00Z'),
    async requestJira(url) {
      seen.push(url);
      if (options.wait) await options.wait;
      if (options.jiraStatus) return new Response('private provider error', { status: options.jiraStatus });
      if (options.overSize) return new Response('€'.repeat(150_000));
      return Response.json({ key: 'DEMO-41', fields: {
        summary: 'Show invoice status', project: { key: 'DEMO' }, updated: 'revision-1',
        description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'The button shows invoice status.' }] }] },
        customfield_12345: 'Given an invoice, show its status.',
      } });
    },
    async adoFetch(input, init) {
      const url = new URL(String(input));
      seen.push(url.pathname);
      assert.equal(url.origin, 'https://dev.azure.com');
      assert.equal(init?.redirect, 'error');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Basic ' + Buffer.from(':token-for-fixture').toString('base64'));
      assert.ok(url.pathname.includes(projectId), url.pathname);
      assert.ok(!url.pathname.includes(foreignId), url.pathname);
      if (url.pathname.endsWith('/workitems/42')) return Response.json({
        id: 42, rev: 5, fields: {
          'System.TeamProject': options.workItemProject ?? 'Sandbox',
          'System.Title': options.unrelated ? 'DEMO-98 Private change' : 'DEMO-41 implementation',
          'System.Description': 'ADO description.',
        },
        relations: options.noLinks ? [] : [
          { rel: 'ArtifactLink', url: `vstfs:///Git/PullRequestId/${projectId}%2F${repoId}%2F7` },
          { rel: 'ArtifactLink', url: `vstfs:///Git/PullRequestId/${projectId}%2F${foreignId}%2F8` },
        ],
      });
      if (url.pathname.endsWith('/pullRequests/7')) return Response.json({
        pullRequestId: 7, title: options.unrelated ? 'DEMO-98 Unrelated' : 'DEMO-41 This changed',
        status: 'completed', mergeStatus: 'succeeded', repository: { id: repoId, project: { id: projectId } },
        workItemRefs: [{ id: '42' }], lastMergeSourceCommit: { commitId: head },
        lastMergeTargetCommit: { commitId: base }, lastMergeCommit: { commitId: merge },
      });
      if (url.pathname.endsWith('/commits/' + merge)) return Response.json({ commitId: merge });
      if (url.pathname.endsWith('/iterations')) return Response.json({ value: [{ id: 1 }] });
      if (url.pathname.endsWith('/iterations/1/changes')) return Response.json({
        changeEntries: [{ changeType: 'edit', item: { path: '/src/invoice.ts' } }],
      });
      if (url.pathname.endsWith('/items')) return Response.json({
        content: url.searchParams.get('versionDescriptor.version') === base ? 'old\n' : 'new\n',
      });
      assert.fail('Unexpected Azure DevOps request: ' + url.pathname);
    },
  });
  const client = createForgeContextClient({ endpoint: 'https://forge.example.test/gather', credential, fetch: async (_url, init) => {
    const res = await handler({ method: init?.method, body: String(init?.body), headers: { authorization: [new Headers(init?.headers).get('authorization')!] } });
    return new Response(res.body, { status: res.statusCode, headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, v.join(', ')])) });
  } });
  return { client, handler, seen };
}

test('collects exact Jira and ADO records with bounded immutable PR evidence; repeated gather reuses receipt', async () => {
  const { client, seen } = fixture();
  const response = await client(scope);
  assert.equal(response.status, 'ready', JSON.stringify(response));
  if (response.status !== 'ready') return;
  assert.equal(response.context.jira.acceptance_criteria, 'Given an invoice, show its status.');
  assert.equal(response.context.azure_devops.revision, 'ado-rev:5');
  assert.equal(response.context.pull_requests.length, 1);
  assert.equal(response.context.pull_requests[0]?.revision, merge);
  assert.match(response.context.pull_requests[0]?.files[0]?.patch ?? '', /-old\n\+new/);
  assert.equal(response.context.warnings[0]?.code, 'permission_denied');
  const count = seen.length;
  assert.deepEqual(await client(scope), response);
  assert.equal(seen.length, count);
  assert.equal(seen.filter(path => path.includes('/rest/api/3/issue/')).length, 1);
  assert.equal(seen.filter(path => path.includes('/_apis/wit/workitems/')).length, 1);
});

test('parallel collection returns a scoped correlation and polls the same result', async () => {
  let proceed!: () => void;
  const wait = new Promise<void>(resolve => { proceed = resolve; });
  const { client } = fixture({ wait });
  const inFlight = client(scope);
  try {
    const second = await client(scope);
    assert.equal(second.status, 'pending');
    if (second.status !== 'pending') return;
    assert.equal((await client({ ...scope, run_id: 'another-run' }, second.correlation_id)).status, 'failed');
    proceed();
    const complete = await inFlight;
    assert.equal(complete.status, 'ready');
    assert.deepEqual(await client(scope, second.correlation_id), complete);
  } finally { proceed(); await inFlight; }
});

test('rejects bad credentials and wrong scope before calling either provider', async () => {
  const { client, handler, seen } = fixture();
  assert.equal((await handler({ method: 'POST', headers: { Authorization: ['Bearer wrong'] }, body: '{}' })).statusCode, 401);
  assert.equal((await client({ ...scope, jira_issue_key: 'OTHER-999' })).status, 'failed');
  assert.equal((await client({ ...scope, project: { ...scope.project, environment_id: 'production' } })).status, 'failed');
  assert.deepEqual(seen, []);
  const wrongProject = fixture({ workItemProject: 'Production' });
  assert.equal((await wrongProject.client(scope)).status, 'failed');
  assert.ok(!wrongProject.seen.some(path => path.includes('/pullRequests/')));
});

test('missing, oversized and unrelated evidence retain actionable status', async () => {
  const missing = await fixture({ noLinks: true }).client(scope);
  assert.equal(missing.status === 'ready' ? missing.context.warnings[0]?.code : undefined, 'missing_links');
  for (const [options, code] of [
    [{ jiraStatus: 403 }, 'permission_denied'], [{ overSize: true }, 'capacity_exceeded'], [{ unrelated: true }, 'unverified_link'],
  ] as const) {
    const result = await fixture(options).client(scope);
    assert.equal(result.status === 'failed' ? result.errors[0]?.code : undefined, code, JSON.stringify(result));
    assert.doesNotMatch(JSON.stringify(result), /private provider error|Private change|token-for-fixture/);
  }
});
