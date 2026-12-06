import { test } from 'node:test';
import assert from 'node:assert/strict';
import { XrayCloudPublisher } from '../src/qa/xray-cloud.js';

const feature = (scenario_id: string) => ({
  scenario_id,
  summary: `[DEMO-1][UI] Scenario ${scenario_id}`,
  feature: `Feature: Scenario ${scenario_id}\n\n  Scenario: Scenario ${scenario_id}\n    Given a fixture\n    When I continue\n    Then it passes\n`,
});

function publisher(fetcher: typeof fetch) {
  return new XrayCloudPublisher({
    endpoint: 'https://xray.cloud.getxray.app',
    jira_endpoint: 'https://jira.example.test',
    jira_email: 'qa@example.test',
    jira_token: 'jira-secret',
    client_id: 'fixture-client',
    api_key: 'xray-secret',
    fetcher,
  });
}

function jiraJson(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

test('Xray creates one Cucumber Test per scenario and applies Jira metadata and links', async () => {
  const calls: Array<{ url: URL; method: string; headers: Headers; body?: any }> = [];
  let createdCount = 0;
  const result = await publisher((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
    calls.push({ url, method, headers, body });
    if (url.hostname === 'jira.example.test' && url.pathname.endsWith('/search/jql')) return jiraJson({ issues: [] });
    if (url.hostname === 'jira.example.test' && url.pathname.endsWith('/field')) return jiraJson([
      { id: 'customfield_10001', name: 'Team' }, { id: 'customfield_10002', name: 'Sprint' },
    ]);
    if (url.hostname === 'jira.example.test' && url.pathname.endsWith('/issue/DEMO-1')) return jiraJson({ fields: { customfield_10001: { id: 'team-9', name: 'Checkout' } } });
    if (url.hostname === 'jira.example.test' && method === 'PUT') return new Response(null, { status: 204 });
    if (url.hostname === 'jira.example.test' && url.pathname.endsWith('/issueLink')) return new Response(null, { status: 201 });
    if (url.hostname === 'xray.cloud.getxray.app' && url.pathname.endsWith('/authenticate')) return jiraJson('fixture-token');
    if (url.hostname === 'xray.cloud.getxray.app' && url.pathname.endsWith('/graphql')) {
      createdCount += 1;
      return jiraJson({ data: { createTest: { test: { issueId: String(createdCount), jira: { key: `XRAY-${100 + createdCount}` } }, warnings: [] } } });
    }
    throw new Error(`Unexpected fixture request: ${method} ${url}`);
  }) as typeof fetch).createTests('DEMO', 'DEMO-1', [feature('scenario-a'), feature('scenario-b')]);

  assert.deepEqual(result, {
    status: 'completed',
    test_issues: [
      { scenario_id: 'scenario-a', issue_key: 'XRAY-101' },
      { scenario_id: 'scenario-b', issue_key: 'XRAY-102' },
    ],
    summary: 'Created 2 Cucumber Test(s) in project DEMO. Team was copied, Sprint was cleared, and the source issue was linked as "is tested by".',
  });
  const graphqlCalls = calls.filter(call => call.url.hostname === 'xray.cloud.getxray.app' && call.url.pathname.endsWith('/graphql'));
  assert.equal(graphqlCalls.length, 2);
  assert(graphqlCalls.every(call => call.method === 'POST' && call.headers.get('authorization') === 'Bearer fixture-token'));
  assert.match(graphqlCalls[0]!.body.query, /createTest\(testType: \{ name: "Cucumber" \}/u);
  assert.equal(graphqlCalls[0]!.body.variables.gherkin, feature('scenario-a').feature);
  assert.deepEqual(graphqlCalls[0]!.body.variables.jira.fields, { summary: feature('scenario-a').summary, project: { key: 'DEMO' } });
  const searches = calls.filter(call => call.url.pathname.endsWith('/search/jql'));
  assert.equal(searches.length, 2, 'all scenario summaries are searched before creating any Test');
  assert(searches.every(call => call.method === 'POST' && call.headers.get('authorization')?.startsWith('Basic ')));
  const metadataUpdates = calls.filter(call => call.method === 'PUT');
  assert.equal(metadataUpdates.length, 2);
  assert.deepEqual(metadataUpdates[0]!.body, { fields: { customfield_10001: { id: 'team-9', name: 'Checkout' }, customfield_10002: null } });
  const links = calls.filter(call => call.url.pathname.endsWith('/issueLink'));
  assert.equal(links.length, 2);
  assert.deepEqual(links[0]!.body, { inwardIssue: { key: 'DEMO-1' }, outwardIssue: { key: 'XRAY-101' }, type: { id: '11000' } });
  assert.equal(calls.some(call => call.url.pathname.endsWith('/import/feature')), false);
});

test('duplicate summaries are reported and prevent all Test creation', async () => {
  let graphqlCalls = 0;
  const result = await publisher((async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname.endsWith('/search/jql')) return jiraJson({ issues: [
      { key: 'XRAY-22', fields: { summary: feature('scenario-a').summary, issuetype: { name: 'Test' } } },
      { key: 'XRAY-23', fields: { summary: 'Different summary', issuetype: { name: 'Test' } } },
    ] });
    graphqlCalls += 1;
    throw new Error('GraphQL should not be called when any exact duplicate exists.');
  }) as typeof fetch).createTests('DEMO', 'DEMO-1', [feature('scenario-a'), feature('scenario-b')]);
  assert.equal(result.status, 'duplicates_found');
  assert.deepEqual(result.test_issues, [{ scenario_id: 'scenario-a', existing_issue_keys: ['XRAY-22'] }]);
  assert.match(result.summary, /XRAY-22/u);
  assert.equal(graphqlCalls, 0);
});

test('metadata and link failures are reported without undoing a created Test', async () => {
  const result = await publisher((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname.endsWith('/search/jql')) return jiraJson({ issues: [] });
    if (url.pathname.endsWith('/field')) return jiraJson([{ id: 'customfield_10001', name: 'Team' }, { id: 'customfield_10002', name: 'Sprint' }]);
    if (url.pathname.endsWith('/issue/DEMO-1')) return jiraJson({ fields: { customfield_10001: { id: 'team-9', name: 'Checkout' } } });
    if (url.pathname.endsWith('/authenticate')) return jiraJson('token');
    if (url.pathname.endsWith('/graphql')) return jiraJson({ data: { createTest: { test: { issueId: '101', jira: { key: 'XRAY-101' } }, warnings: [] } } });
    if (init?.method === 'PUT' || url.pathname.endsWith('/issueLink')) return jiraJson({ message: 'permission denied' }, 403);
    throw new Error(`Unexpected fixture route ${url}`);
  }) as typeof fetch).createTests('DEMO', 'DEMO-1', [feature('scenario-a')]);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.test_issues, [{ scenario_id: 'scenario-a', issue_key: 'XRAY-101' }]);
  assert.match(result.summary, /Team\/Sprint update failed/u);
  assert.match(result.summary, /"is tested by" link failed/u);
});

test('auth failures do not write, while a partial GraphQL outcome is ambiguous', async () => {
  const authFailure = publisher((async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname.endsWith('/search/jql')) return jiraJson({ issues: [] });
    if (url.pathname.endsWith('/field')) return jiraJson([]);
    if (url.pathname.endsWith('/authenticate')) return jiraJson({ message: 'denied' }, 401);
    throw new Error('No GraphQL write should follow failed Xray authentication.');
  }) as typeof fetch);
  assert.equal((await authFailure.createTests('DEMO', 'DEMO-1', [feature('scenario-a')])).status, 'failed');

  let graphqlCalls = 0;
  const partial = publisher((async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname.endsWith('/search/jql')) return jiraJson({ issues: [] });
    if (url.pathname.endsWith('/field')) return jiraJson([]);
    if (url.pathname.endsWith('/authenticate')) return jiraJson('token');
    if (url.pathname.endsWith('/graphql')) {
      graphqlCalls += 1;
      if (graphqlCalls === 1) return jiraJson({ data: { createTest: { test: { issueId: '101', jira: { key: 'XRAY-101' } }, warnings: [] } } });
      throw new Error('fixture connection lost after the first external write');
    }
    throw new Error(`Unexpected fixture route ${url}`);
  }) as typeof fetch);
  const unknown = await partial.createTests('DEMO', 'DEMO-1', [feature('scenario-a'), feature('scenario-b')]);
  assert.equal(unknown.status, 'ambiguous');
  assert.deepEqual(unknown.test_issues, [{ scenario_id: 'scenario-a', issue_key: 'XRAY-101' }]);
  assert.match(unknown.summary, /will not be replayed automatically/u);
  assert.equal(graphqlCalls, 2);
});
